// Read-only outside observer for repeated host program restarts.
//
// Ways this can fail:
// 1. First look alerts on lifetime NRestarts instead of establishing a baseline.
// 2. One or two restarts warn, or three restarts within 1h fail to warn (even when Docker resets ExitCode).
// 3. A gap > 3 minutes between two looks counts changes across the gap instead of starting fresh.
// 4. Notice clears 1h after the first restart instead of 1h after the last counted restart.
// 5. close() leaves an in-flight query running, or a slow response bypasses the total wall-clock limit.
// 6. communityNotificationsApi leaks program_restarting to ordinary members or fails to round-trip over /v1/media-room.
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import {
  createProgramWatch,
  inspectContainerReadOnly,
  MAX_LOOK_GAP_MS,
  parseSystemctlShow,
  PROGRAM_QUIET_MS,
  type ContainerStateSample,
  type SystemdUnitSample,
} from "../deploy/linux/program-watch.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  bindMemberAction,
  loginChallenge,
  loginVerify,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { publicId } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { readMediaDisk, type ProgramRestartNotice } from "../packages/community-media/room.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ORIGIN = "https://owner-program-warning.test";
const COMMUNITY_ID = directoryInstanceId(6343, h("owner-program-warning-community"));
const controllerAccount = privateKeyToAccount(h("owner-program-controller"));
const memberAccount = privateKeyToAccount(h("owner-program-member"));

async function signIn(
  db: D1Database,
  context: AuthContext,
  account: ReturnType<typeof privateKeyToAccount>,
  now: number,
) {
  const challenge = await loginChallenge(db, context, account.address, now);
  const signature = await account.signMessage({ message: challenge.message });
  const verified = await loginVerify(
    db,
    context,
    challenge.id,
    signature,
    verifyLoginOffline,
    now,
  );
  return verified.cookie.split(";")[0]!;
}

test("createProgramWatch applies the single diff rule: 3 in 1h warns, >3m gap resets baseline, clears 1h after last restart, close() aborts in-flight work", async () => {
  const parsed = parseSystemctlShow([
    "Id=pirate-writer-bee.service",
    "LoadState=loaded",
    "ActiveState=active",
    "NRestarts=7",
    "ExecMainStartTimestampMonotonic=12345678",
    "ActiveEnterTimestampMonotonic=12345678",
    "",
    "Id=pirate-writer-proxy.service",
    "LoadState=loaded",
    "ActiveState=active",
    "NRestarts=2",
    "ExecMainStartTimestampMonotonic=0",
    "ActiveEnterTimestampMonotonic=98765432",
  ].join("\n"));
  assert.deepEqual(parsed, [
    { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 7, startMonotonicUs: 12345678 },
    { id: "pirate-writer-proxy.service", loadState: "loaded", activeState: "active", nRestarts: 2, startMonotonicUs: 98765432 },
  ]);

  let now = Date.UTC(2026, 11, 30, 12, 0, 0);
  let units: SystemdUnitSample[] = [
    { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 9, startMonotonicUs: 10_000_000 },
    { id: "pirate-writer-proxy.service", loadState: "loaded", activeState: "active", nRestarts: 4, startMonotonicUs: 10_000_000 },
  ];
  let container: ContainerStateSample | null = { startedAt: "2026-12-30T10:00:00Z" };
  let failQueries = false;

  const watch = createProgramWatch({
    writerBeside: true,
    now: () => now,
    pollMs: 0,
    queryUnits: async () => {
      if (failQueries) throw new Error("dbus_denied");
      return units;
    },
    queryContainer: async () => {
      if (failQueries) throw new Error("docker_denied");
      return container;
    },
  });

  try {
    // 1. First look establishes baseline only (high lifetime NRestarts does NOT warn).
    await watch.pollNow();
    assert.deepEqual(watch.active(), []);

    // 2. Two restarts of "site" (StartedAt changed twice) do NOT warn yet.
    now += MINUTE;
    container = { startedAt: "2026-12-30T12:00:30Z" };
    await watch.pollNow();
    now += MINUTE;
    container = { startedAt: "2026-12-30T12:01:30Z" };
    await watch.pollNow();
    assert.deepEqual(watch.active(), []);

    // 3. Gap > 3 minutes starts a new baseline: a StartedAt change across the gap is NOT counted.
    now += MAX_LOOK_GAP_MS + 1;
    container = { startedAt: "2026-12-30T12:04:00Z" };
    await watch.pollNow();
    assert.deepEqual(watch.active(), []);

    // 4. One more restart within 1h of the first two reaches 3 total -> warns for "site".
    now += MINUTE;
    container = { startedAt: "2026-12-30T12:05:30Z" };
    await watch.pollNow();
    const firstAlertAt = now;
    assert.deepEqual(watch.active(), [
      { program: "site", since: firstAlertAt, day: "2026-12-30" },
    ]);

    // 5. A 4th restart 10 minutes later extends the clear time to 1h after THAT last restart.
    now += 10 * MINUTE;
    // Also a gap > 3m: reset baseline first, then 1 minute later observe the 4th restart.
    await watch.pollNow();
    now += MINUTE;
    container = { startedAt: "2026-12-30T12:16:30Z" };
    await watch.pollNow();
    const lastRestartAt = now;

    // 1h after firstAlertAt (but < 1h after lastRestartAt): still active!
    now = firstAlertAt + PROGRAM_QUIET_MS + 1;
    assert.equal(watch.active().length, 1);

    // 1h after lastRestartAt: clears automatically!
    now = lastRestartAt + PROGRAM_QUIET_MS;
    assert.deepEqual(watch.active(), []);

    // 6. Storage node: start time change + NRestarts growth counts (3 within 1h warns).
    now += MINUTE;
    await watch.pollNow(); // fresh baseline after long jump
    now += MINUTE;
    units = [
      { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 0, startMonotonicUs: 20_000_000 },
      { id: "pirate-writer-proxy.service", loadState: "loaded", activeState: "active", nRestarts: 4, startMonotonicUs: 10_000_000 },
    ];
    await watch.pollNow(); // start time changed = 1 restart
    assert.deepEqual(watch.active(), []);

    now += MINUTE;
    units = [
      { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 2, startMonotonicUs: 25_000_000 },
      { id: "pirate-writer-proxy.service", loadState: "loaded", activeState: "active", nRestarts: 4, startMonotonicUs: 10_000_000 },
    ];
    await watch.pollNow(); // NRestarts grew by 2 -> total 3 in 1h -> warns!
    assert.deepEqual(watch.active(), [
      { program: "storage_node", since: now, day: "2026-12-30" },
    ]);

    // 7. Errors fail silently and never throw.
    failQueries = true;
    now += MINUTE;
    await watch.pollNow();
  } finally {
    watch.close();
  }

  // 8. close() aborts an in-flight query immediately via AbortSignal.
  let aborted = false;
  const inflight = createProgramWatch({
    writerBeside: true,
    pollMs: 0,
    queryUnits: (_units, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  });
  const pending = inflight.pollNow();
  inflight.close();
  await pending;
  assert.equal(aborted, true);
});

test("inspectContainerReadOnly enforces a total wall-clock timeout and aborts on signal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-docker-inspect-"));
  const socketPath = join(dir, "docker.sock");
  let trickleTimer: ReturnType<typeof setInterval> | undefined;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/containers/pirate-app/json") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ State: { StartedAt: "2026-12-30T12:05:00Z" } }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/containers/slow-trickle/json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
      trickleTimer = setInterval(() => {
        if (!res.destroyed) res.write(" ");
      }, 20);
      res.on("close", () => {
        if (trickleTimer) clearInterval(trickleTimer);
      });
      return;
    }
    res.writeHead(404).end();
  });
  try {
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const sample = await inspectContainerReadOnly(socketPath, "pirate-app");
    assert.deepEqual(sample, { startedAt: "2026-12-30T12:05:00Z" });

    // Slow trickle keeps socket active, but total wall-clock deadline cuts it off.
    const t0 = Date.now();
    const timedOut = await inspectContainerReadOnly(socketPath, "slow-trickle", undefined, 120);
    assert.equal(timedOut, null);
    assert.ok(Date.now() - t0 < 1_000);

    const badSocket = await inspectContainerReadOnly(join(dir, "missing.sock"), "pirate-app");
    assert.equal(badSocket, null);
  } finally {
    if (trickleTimer) clearInterval(trickleTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("communityNotificationsApi exposes program_restarting only to controller and round-trips over /v1/media-room", async () => {
  const runtime = await communityRuntime({ installed: true });
  const dir = await mkdtemp(join(tmpdir(), "pirate-program-sock-"));
  const restartItem: ProgramRestartNotice = {
    program: "storage_node",
    since: Date.UTC(2026, 11, 30, 8, 0, 0),
    day: "2026-12-30",
  };
  let listener: Awaited<ReturnType<typeof listenCommunityRelease>> | undefined;
  try {
    const db = runtime.db;
    const now = Date.UTC(2026, 11, 30, 9, 0, 0);
    const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };

    const keyFile = join(dir, "readback.key");
    listener = await listenCommunityRelease(
      keyFile,
      ORIGIN,
      async () => new Response("ok"),
      undefined,
      dir,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => [restartItem],
    );
    const socketPath = join(dir, "community-pin.sock");
    const hostFetch = (req: Request) =>
      new Promise<Response>((resolve, reject) => {
        const u = new URL(req.url);
        httpRequest(
          {
            socketPath,
            agent: false,
            method: req.method,
            path: u.pathname,
            headers: { host: u.host, connection: "close" },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500 })));
          },
        )
          .once("error", reject)
          .end();
      });
    const disk = await readMediaDisk({ fetch: hostFetch }, ORIGIN);
    assert.deepEqual(disk?.programRestarts, [restartItem]);

    const ownerCookie = await signIn(db, context, controllerAccount, now);
    const memberCookie = await signIn(db, context, memberAccount, now);

    // Ordinary member triggers 0 programRestarts calls and sees nothing.
    let calls = 0;
    const memberRes = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: memberCookie } }),
      {
        db,
        context,
        rewards: null,
        dance: false,
        knownController: () => controllerAccount.address,
        controller: async () => {
          calls++;
          return controllerAccount.address;
        },
        programRestarts: async () => {
          calls++;
          return [restartItem];
        },
        now: () => now,
      },
    );
    const memberBody = (await memberRes.json()) as CommunityNotifications;
    assert.equal(calls, 0);
    assert.equal(memberBody.items.some((i) => i.kind === "program_restarting"), false);

    // Controller sees program_restarting on .eth.
    const namedReq = new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: ownerCookie } });
    const ownerSession: AccountSession = {
      session_hash: h("owner-prog-sess"),
      account_id: "owner-acc",
      author_id: publicId(),
      binding_id: h("owner-prog-bind"),
      wallet: controllerAccount.address,
      csrf_token: "",
      expires_at: now + HOUR,
    };
    bindMemberAction(namedReq, context, ownerSession);
    const ownerRes = await communityNotificationsApi(namedReq, {
      db,
      context,
      rewards: null,
      dance: false,
      knownController: () => controllerAccount.address,
      controller: async () => controllerAccount.address,
      programRestarts: async () => [restartItem],
      now: () => now,
    });
    const ownerBody = (await ownerRes.json()) as CommunityNotifications;
    assert.deepEqual(ownerBody.items.find((i) => i.kind === "program_restarting"), {
      kind: "program_restarting",
      id: "storage_node:2026-12-30",
      at: restartItem.since,
      program: "storage_node",
    });
  } finally {
    await listener?.close();
    await rm(dir, { recursive: true, force: true });
    await runtime.dispose();
  }
});
