// Early owner warnings: fee accounts before empty, and host programs restarting or OOM-killed.
//
// Ways this can fail:
// 1. effectivePostGasPrice ignores the 0.002 gwei floor, forgets 2x gasPrice, or exceeds cap.
// 2. checkOwnerFeeBalances drops songs, videos, hides, or Dance transactions from 7-day use,
//    ignores the new-site floor, warns when a chain call fails, flaps without 2x/top-up
//    hysteresis, or leaves stale rows in karaoke_state after clearing.
// 3. createProgramWatch counts planned stops/updates/reboots, forgets web2-service's own
//    systemd unit after a kill, fails when systemctl errors, or fails to clear after a quiet hour.
// 4. communityNotificationsApi leaks fee_balance_low or program_restarting to ordinary members,
//    doubles posting_funds_low/drawing_balance_low, or emits a stale address instead of live config.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress, keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import {
  createProgramWatch,
  ownSystemdUnitFromCgroup,
  parseSystemctlShow,
  PROGRAM_QUIET_MS,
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
import {
  freshSignedGasPrice,
  MAXIMUM_POST_GAS_PRICE,
  MINIMUM_FRESH_GAS_PRICE,
} from "../packages/community/post-limits.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { readMediaDisk, type ProgramRestartNotice } from "../packages/community-media/room.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import {
  checkOwnerFeeBalances,
  countRecentPublishingTransactions,
  feeWatchKey,
  POST_FLOOR_COUNT,
  readFeeWatchState,
  TYPICAL_POST_GAS,
} from "../services/owner-fee-watch.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const DAY = 86_400_000;
const HOUR = 60 * 60_000;
const ORIGIN = "https://owner-warnings.test";
const COMMUNITY_ID = directoryInstanceId(6343, h("owner-warnings-community"));
const OTHER_COMMUNITY = directoryInstanceId(6343, h("other-warnings-community"));
const PROGRAM_ID = h("owner-warnings-program");
const controllerAccount = privateKeyToAccount(h("owner-warnings-controller"));
const memberAccount = privateKeyToAccount(h("owner-warnings-member"));
const publisherAccount = privateKeyToAccount(h("owner-warnings-publisher"));
const drawingAccount = privateKeyToAccount(h("owner-warnings-drawing"));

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

test("freshSignedGasPrice enforces min(cap, max(2 * gasPrice, 0.002 gwei))", () => {
  assert.equal(freshSignedGasPrice(0n, MAXIMUM_POST_GAS_PRICE), MINIMUM_FRESH_GAS_PRICE);
  assert.equal(freshSignedGasPrice(500_000n, MAXIMUM_POST_GAS_PRICE), MINIMUM_FRESH_GAS_PRICE);
  assert.equal(freshSignedGasPrice(5_000_000n, MAXIMUM_POST_GAS_PRICE), 10_000_000n);
  assert.equal(freshSignedGasPrice(20_000_000n, MAXIMUM_POST_GAS_PRICE), MAXIMUM_POST_GAS_PRICE);
  assert.equal(freshSignedGasPrice(10_000_000n, 15_000_000n), 15_000_000n);
});

test("checkOwnerFeeBalances counts 7-day songs, videos, hides, Dance txs, and drawings with floor, hysteresis, and silent chain failures", async () => {
  const runtime = await communityRuntime({ installed: true });
  try {
    const db = runtime.db;
    let now = Date.UTC(2026, 11, 30, 10, 0, 0);
    const gasPrice = 5_000_000n; // effective = 10_000_000n
    const unitCost = TYPICAL_POST_GAS * freshSignedGasPrice(gasPrice, MAXIMUM_POST_GAS_PRICE);

    // 1. Chain failure produces no warning.
    const failed = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        async readBalanceAndGasPrice() {
          throw new Error("rpc_down");
        },
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        async readBudget() {
          throw new Error("rpc_down");
        },
      },
    });
    assert.deepEqual(failed, {});

    // 2. New site without use uses floor (10 posts, 7 drawings).
    const floorLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 4n, gasPrice }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        readBudget: async () => ({ balance: 3_000_000n * 3n, unitCost: 3_000_000n }),
      },
    });
    assert.equal(floorLow.posting?.remaining, 4);
    assert.equal(floorLow.posting?.since, now);
    assert.equal(floorLow.drawing?.remaining, 3);
    assert.equal(floorLow.drawing?.since, now);

    // 3. Hysteresis: staying between 1x and 2x floor (10..19) without a top-up keeps the notice;
    //    a top-up (balance > previous) clears immediately.
    now += HOUR;
    const stillLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        // Same balance, cheaper gas (effective 4e6 -> 10 posts left, still < 2 * 10 = 20, not filled)
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 4n, gasPrice: 2_000_000n }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        // Balance filled above previous: clears immediately!
        readBudget: async () => ({ balance: 3_000_000n * 4n, unitCost: 3_000_000n }),
      },
    });
    assert.ok(stillLow.posting, "posting notice must stay until 2x need or top-up");
    assert.equal(stillLow.posting!.since, now - HOUR, "since stays stable while active");
    assert.equal(stillLow.drawing, undefined, "drawing clears when account was filled");

    // Reaching >= 2x need clears posting and deletes the karaoke_state row.
    now += HOUR;
    const cleared = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * BigInt(POST_FLOOR_COUNT * 2), gasPrice }),
      },
    });
    assert.deepEqual(cleared, {});
    const rawRow = await db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(feeWatchKey(COMMUNITY_ID))
      .first();
    assert.equal(rawRow, null, "karaoke_state key deleted when no account is low");

    // 4. Real 7-day usage across songs, videos, video hides, and Dance transactions exceeds floor (10).
    // Seed 4 confirmed songs, 4 ready videos, 3 hidden videos, 4 Dance txs = 15 total (> floor 10),
    // plus older (>7d) and other-community rows that must NOT be counted.
    await db
      .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acc','author-acc',?)")
      .bind(now - 10 * DAY)
      .run();
    const insertSong = async (suffix: string, completedAt: number) => {
      await db
        .prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,created_at
          ) VALUES(?,'acc','author-acc',?,?,'rh','{}','0x1','{}','sha',100,?,'sealed',?)`,
        )
        .bind(`sub-${suffix}`, `post-${suffix}`, `idem-${suffix}`, `obj-${suffix}`, completedAt)
        .run();
      await db
        .prepare(
          `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
           VALUES(?,?,'h',?,'published',?,?,?)`,
        )
        .bind(`job-${suffix}`, `sub-${suffix}`, JSON.stringify({ communityId: COMMUNITY_ID }), now, completedAt, completedAt)
        .run();
      await db
        .prepare(
          `INSERT INTO external_operations(operation_id,job_id,step,request_hash,request_json,status,completed_at)
           VALUES(?,?,'publication','rh','{}','confirmed',?)`,
        )
        .bind(`op-${suffix}`, `job-${suffix}`, completedAt)
        .run();
    };
    for (let i = 0; i < 4; i++) {
      await insertSong(String(i), now - DAY);
    }
    // Older song (>7d) must be excluded.
    await insertSong("old", now - 8 * DAY);

    for (let i = 0; i < 4; i++) {
      await db
        .prepare(
          `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
           VALUES(?,?,'acc',?,1,'ready','public-feed',?,?,'{}')`,
        )
        .bind(`vid-${i}`, COMMUNITY_ID, `vreq-${i}`, now + DAY, now - 2 * DAY)
        .run();
    }
    for (let i = 0; i < 3; i++) {
      await db
        .prepare(
          `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
           VALUES(?,?,'acc',?,2,'withdrawn','public-feed',?,0,?)`,
        )
        .bind(`hide-${i}`, COMMUNITY_ID, `hreq-${i}`, now + DAY, JSON.stringify({ removedAt: now - 3 * DAY }))
        .run();
    }
    // Other community video must be excluded.
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES('vid-other',?,'acc','vreq-o',1,'ready','public-feed',?,?,'{}')`,
      )
      .bind(OTHER_COMMUNITY, now + DAY, now - DAY)
      .run();

    for (let i = 0; i < 4; i++) {
      await db
        .prepare(
          `INSERT INTO dance_outbox(command_id,community_id,subject_id,kind,payload_json,local_integrity_hash,status)
           VALUES(?,?,'subj','verdict','{}','lh','safe')`,
        )
        .bind(`dcmd-${i}`, COMMUNITY_ID)
        .run();
      await db
        .prepare(
          `INSERT INTO dance_chain_observations(observation_id,review_id,command_id,evidence_json,observed_at_ms)
           VALUES(?,?,?,'{}',?)`,
        )
        .bind(`dobs-${i}`, `rev-${i}`, `dcmd-${i}`, now - DAY)
        .run();
    }

    const recentCount = await countRecentPublishingTransactions(db, COMMUNITY_ID, now - 7 * DAY);
    assert.equal(recentCount, 15);

    // Balance for 12 posts is above floor (10) but below 7-day usage (15), so it warns!
    const usageLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 12n, gasPrice }),
      },
    });
    assert.equal(usageLow.posting?.remaining, 12);
    const persisted = await readFeeWatchState(db, COMMUNITY_ID);
    assert.equal(persisted.posting?.remaining, 12);
  } finally {
    await runtime.dispose();
  }
});

test("createProgramWatch tracks restarts, OOM, own systemd unit, quiet-hour clear, and ignores planned stops/reboots/systemctl errors", async () => {
  assert.equal(
    ownSystemdUnitFromCgroup("0::/system.slice/pirate-web2-demo.service\n"),
    "pirate-web2-demo.service",
  );
  assert.equal(ownSystemdUnitFromCgroup("0::/user.slice/user-1000.slice/session-1.scope\n"), null);

  const parsed = parseSystemctlShow([
    "Id=pirate-web2-demo.service",
    "LoadState=loaded",
    "ActiveState=active",
    "NRestarts=4",
    "Result=success",
    "ExecMainStartTimestampMonotonic=50000000",
    "ActiveEnterTimestampMonotonic=50000000",
    "",
    "Id=pirate-writer-bee.service",
    "LoadState=loaded",
    "ActiveState=active",
    "NRestarts=0",
    "Result=oom-kill",
    "ExecMainStartTimestampMonotonic=55000000",
    "ActiveEnterTimestampMonotonic=55000000",
  ].join("\n"));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.nRestarts, 4);
  assert.equal(parsed[1]!.result, "oom-kill");

  let now = Date.UTC(2026, 11, 30, 12, 0, 0);
  let uptimeMs = 100_000;
  let units = [
    { id: "pirate-web2-demo.service", loadState: "loaded", activeState: "active", nRestarts: 0, result: "success", startMonotonicUs: 10_000_000 },
    { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 2, result: "success", startMonotonicUs: 10_000_000 },
  ];
  let failQuery = false;

  const watch = createProgramWatch({
    writerBeside: true,
    ownUnit: "pirate-web2-demo.service",
    now: () => now,
    uptimeMs: () => uptimeMs,
    pollMs: 0,
    queryUnits: async () => {
      if (failQuery) throw new Error("dbus_denied");
      return units;
    },
  });

  try {
    // 2 restarts in 1h do not warn yet.
    watch.recordRestart("web_server");
    watch.recordRestart("web_server");
    assert.deepEqual(watch.active(), []);

    // 3rd restart within 1h triggers warning with UTC day.
    now += 60_000;
    watch.recordRestart("web_server");
    assert.deepEqual(watch.active(), [
      { program: "web_server", reason: "restarting", since: now, day: "2026-12-30" },
    ]);

    // Single OOM kill triggers immediately.
    watch.recordRestart("dance_renderer", { oom: true });
    assert.equal(watch.active().find((n) => n.program === "dance_renderer")?.reason, "oom");

    // Own unit killed & restarted by systemd (NRestarts=3, recent start).
    uptimeMs = 200_000;
    units = [
      { id: "pirate-web2-demo.service", loadState: "loaded", activeState: "active", nRestarts: 3, result: "success", startMonotonicUs: 190_000_000 },
      { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 0, result: "success", startMonotonicUs: 190_000_000 },
    ];
    await watch.pollNow();
    assert.equal(watch.active().find((n) => n.program === "site")?.reason, "restarting");
    // Storage node NRestarts dropped from 2 -> 0 (planned stop/update/reboot): must NOT warn.
    assert.equal(watch.active().find((n) => n.program === "storage_node"), undefined);

    // systemctl failure/timeout shows nothing and does not throw.
    failQuery = true;
    await watch.pollNow();
    failQuery = false;

    // Storage node OOM kill triggers storage_node notice.
    units = [
      { id: "pirate-web2-demo.service", loadState: "loaded", activeState: "active", nRestarts: 0, result: "success", startMonotonicUs: 190_000_000 },
      { id: "pirate-writer-bee.service", loadState: "loaded", activeState: "active", nRestarts: 1, result: "oom-kill", startMonotonicUs: 195_000_000 },
    ];
    await watch.pollNow();
    assert.equal(watch.active().find((n) => n.program === "storage_node")?.reason, "oom");

    // After 1 quiet hour, all notices clear automatically.
    now += PROGRAM_QUIET_MS + 1;
    assert.deepEqual(watch.active(), []);
  } finally {
    watch.close();
  }
});

test("communityNotificationsApi exposes fee_balance_low and program_restarting only to controller, suppresses when empty notice is active, and round-trips over /v1/media-room", async () => {
  const runtime = await communityRuntime({ installed: true });
  const dir = await mkdtemp(join(tmpdir(), "pirate-warnings-sock-"));
  const restartItem: ProgramRestartNotice = {
    program: "storage_node",
    reason: "oom",
    since: Date.UTC(2026, 11, 30, 8, 0, 0),
    day: "2026-12-30",
  };
  let listener: Awaited<ReturnType<typeof listenCommunityRelease>> | undefined;
  try {
    const db = runtime.db;
    const now = Date.UTC(2026, 11, 30, 9, 0, 0);
    const context: AuthContext = {
      communityId: COMMUNITY_ID,
      origin: ORIGIN,
    };

    // Round-trip programRestarts over the real Unix socket /v1/media-room.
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
    const { request: httpRequest } = await import("node:http");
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

    // Seed low fee state in karaoke_state.
    await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now - HOUR,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: TYPICAL_POST_GAS * MINIMUM_FRESH_GAS_PRICE * 2n, gasPrice: 500_000n }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        readBudget: async () => ({ balance: 1_000_000n * 2n, unitCost: 1_000_000n }),
      },
    });

    const ownerCookie = await signIn(db, context, controllerAccount, now);
    const memberCookie = await signIn(db, context, memberAccount, now);
    const rewards: RewardsProfile = {
      schema: "pirate.manual-rewards/1",
      mode: "quicknet-6343",
      programId: PROGRAM_ID,
      chainId: 6343,
      rpcUrl: "https://rewards-rpc.test",
      token: "0x0000000000000000000000000000000000000001",
      symbol: "test USDm",
      decimals: 6,
      operatorWallet: controllerAccount.address,
      payoutWallet: controllerAccount.address,
      drawingWallet: drawingAccount.address,
      ticketPriceAtomic: "1000000",
      minReserveAtomic: "1000000",
      claimExpiryMs: 30 * DAY,
    };

    // Ordinary member sees neither notice and triggers 0 owner port calls.
    let ownerPortsCalled = 0;
    const memberRes = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: memberCookie } }),
      {
        db,
        context,
        rewards,
        dance: false,
        knownController: () => controllerAccount.address,
        controller: async () => {
          ownerPortsCalled++;
          return controllerAccount.address;
        },
        publisher: async () => {
          ownerPortsCalled++;
          return publisherAccount.address;
        },
        programRestarts: async () => {
          ownerPortsCalled++;
          return [restartItem];
        },
        now: () => now,
      },
    );
    const memberBody = (await memberRes.json()) as CommunityNotifications;
    assert.equal(ownerPortsCalled, 0);
    assert.equal(
      memberBody.items.some((i) => i.kind === "fee_balance_low" || i.kind === "program_restarting"),
      false,
    );

    // Controller sees both at own address and at .eth, with live checksummed addresses.
    const namedReq = new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: ownerCookie } });
    const ownerSession: AccountSession = {
      session_hash: h("owner-named-sess"),
      account_id: "owner-acc",
      author_id: publicId(),
      binding_id: h("owner-named-bind"),
      wallet: controllerAccount.address,
      csrf_token: "",
      expires_at: now + HOUR,
    };
    bindMemberAction(namedReq, context, ownerSession);
    const ownerRes = await communityNotificationsApi(namedReq, {
      db,
      context,
      rewards,
      dance: false,
      knownController: () => controllerAccount.address,
      controller: async () => controllerAccount.address,
      publisher: async () => publisherAccount.address,
      programRestarts: async () => [restartItem],
      now: () => now,
    });
    const ownerBody = (await ownerRes.json()) as CommunityNotifications;
    const postingFee = ownerBody.items.find((i) => i.kind === "fee_balance_low" && i.role === "posting");
    const drawingFee = ownerBody.items.find((i) => i.kind === "fee_balance_low" && i.role === "drawing");
    const prog = ownerBody.items.find((i) => i.kind === "program_restarting");
    assert.ok(postingFee && postingFee.kind === "fee_balance_low");
    assert.equal(postingFee.account, getAddress(publisherAccount.address));
    assert.equal(postingFee.remaining, 2);
    assert.ok(drawingFee && drawingFee.kind === "fee_balance_low");
    assert.equal(drawingFee.account, getAddress(drawingAccount.address));
    assert.equal(drawingFee.remaining, 2);
    assert.deepEqual(prog, {
      kind: "program_restarting",
      id: "storage_node:2026-12-30",
      at: restartItem.since,
      program: "storage_node",
      reason: "oom",
    });

    // When drawing_balance_low is already failing, drawing fee_balance_low is suppressed (no doubling).
    const suppressedRes = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: ownerCookie } }),
      {
        db,
        context,
        rewards,
        dance: false,
        failing: () => [{ job: "drawing", since: now - 120_000, code: "drawing_balance_low" }],
        knownController: () => controllerAccount.address,
        controller: async () => controllerAccount.address,
        publisher: async () => publisherAccount.address,
        now: () => now,
      },
    );
    const suppressedBody = (await suppressedRes.json()) as CommunityNotifications;
    assert.equal(
      suppressedBody.items.some((i) => i.kind === "fee_balance_low" && i.role === "drawing"),
      false,
    );
  } finally {
    await listener?.close();
    await rm(dir, { recursive: true, force: true });
    await runtime.dispose();
  }
});
