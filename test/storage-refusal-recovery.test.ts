// Storage refusal and in-doubt pin recovery on the Linux pin executor, songs and videos.
//
// Ways this can fail:
// - a definite 4xx refusal with a non-empty body (402, 403, 429) leaves the pin
//   stuck in uncertain forever, resends before the 10-minute pause, or fails to
//   use the site's active key after key rotation;
// - 408, 5xx, lost connection, empty-body 403 (null body OR zero-length stream),
//   broken body or wrong 2xx returns to prepared before DOUBT_WAIT_MS (70 minutes);
// - asking the storage and sending the upload happen in the same call instead of
//   two separate calls, letting a withdrawal during the lookup be bypassed;
// - two overlapping missing-pin lookups let an old negative reset a newer send;
// - a stale 4xx receipt from an earlier refusal leaks onto a later lost connection;
// - unfinished rows copied before a return are sent again instead of staying readback-only;
// - a launch-release (batch 30) hanging row without a receipt fails to reach a
//   public post for a song or a video;
// - repeated refusals or an in-doubt retry count any budget twice.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { sha256 } from "viem";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { LATE_ADD_MS } from "../deploy/linux/community-video-pins.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { reconcileVideoPurchase } from "../deploy/linux/reconcile-video-purchase.ts";
import { inspectPinJournal } from "../deploy/linux/web2-pin-status.ts";
import { pinReconciliationReport } from "../deploy/linux/web2-reconcile-pin.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { videoPinRequest, videoPinScope } from "../packages/community-media/video-pin.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { pinOperationId } from "../packages/release/artifacts.ts";
import {
  ownerBudgetCeiling,
  ownerBudgetKey,
  ownerGrantDigest,
  ownerLimitsDigest,
  type OwnerBudgetAsset,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import { ownerReleaseKey } from "../packages/release/owner-release.ts";
import { fundedPin } from "../packages/release/pin-operations.ts";
import { communityQueue } from "../services/community-application.ts";
import { publishVideo } from "../services/community-video-publication.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { operatorCheck } from "./fixtures/pin-operator.ts";
import { configuration, evaluator, publisher } from "./fixtures/release-admission.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const REFUSAL_PAUSE_MIN = 10;
const DOUBT_WAIT_MIN = 70;
const EMPTY_BODY_SHA256 =
  "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const OWNER_ASSETS: readonly OwnerBudgetAsset[] = [
  "songs",
  "pin_adds",
  "pin_bytes",
  "recognition_requests",
  "post_fee_wei",
];

function emptyStreamResponse(status: number) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    { status },
  );
}

function waitEntry(entered: Promise<void>, op: Promise<unknown>, label: string) {
  return Promise.race([
    entered,
    op.then(
      (value) => {
        throw new Error(`${label} finished before barrier: ${JSON.stringify(value)}`);
      },
      (err) => {
        throw err;
      },
    ),
  ]);
}

const policy = {
  version: CATALOG_OWNER_POLICY_VERSION,
  sha256: CATALOG_OWNER_POLICY_HASH,
};
const videoConfig = {
  ...configuration,
  schema: "pirate.community-config/4" as const,
  chainId: 6343 as const,
  installationId: hashText("storage-refusal-video-install"),
  communityKey: hashText("storage-refusal-video-key"),
  policies: { ...configuration.policies, admission: policy },
};
const ownerWallet = evaluator.address.toLowerCase() as `0x${string}`;

function videoGrant(validFrom: number, expiresAt: number): OwnerBudgetGrant {
  const grant: OwnerBudgetGrant = {
    schema: "pirate.owner-publishing-grant/1",
    sha256: "",
    communityId: videoConfig.communityId,
    communityOrigin: videoConfig.app.origin,
    ownerWallet,
    policy,
    destination: {
      chainId: 6343,
      postsContract: videoConfig.postsContract,
      publisher: videoConfig.publisher,
    },
    validFrom,
    expiresAt,
    limits: {
      songs: 2,
      pinAdds: 6,
      pinBytes: "200000",
      recognitionRequests: 2,
      postFeeWei: "1",
    },
  };
  grant.sha256 = ownerGrantDigest(grant);
  return grant;
}

const videoToken = (n: number) => Buffer.from(`video-${n}:secret-${n}:community-bucket`).toString("base64");

async function videoPinHost(t: TestContext) {
  const installationId = "fixture-storage-refusal-video";
  const host = await communityStorageHost(installationId);
  const nowSec = Math.floor(Date.now() / 1000);
  const grant = videoGrant(nowSec - 60, nowSec + 7200);
  let clockOffsetMs = 0;
  const pins = new Map<string, Uint8Array>();
  let activeToken = videoToken(1);
  const acceptedTokens = new Set<string>([activeToken]);
  let addCount = 0;
  let storageCalls = 0;
  let gatewayFetches = 0;
  let addOverride: ((req: Request) => Promise<Response> | Response) | undefined;
  let lsOverride: ((url: URL, req: Request) => Promise<Response> | Response) | undefined;
  let vaultStatusHook: (() => Promise<void> | void) | undefined;
  let leaseAssertHook: (() => Promise<void> | void) | undefined;
  const send = async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      storageCalls++;
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!acceptedTokens.has(bearer)) return new Response("forbidden", { status: 403 });
      if (url.pathname === "/api/v0/add") {
        addCount++;
        if (addOverride) return addOverride(req);
        const file = (await req.formData()).get("file") as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const cid = (await preparePin(bytes, file.type as "video/mp4" | "application/json")).uri.slice(7);
        pins.set(cid, bytes);
        return Response.json({ Hash: cid });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (url.searchParams.has("arg") && lsOverride) return lsOverride(url, req);
        return filebasePinLs(url, pins.keys());
      }
      if (url.pathname === "/api/v0/pin/rm") {
        const cid = url.searchParams.get("arg")!;
        pins.delete(cid);
        return Response.json({ Pins: [cid] });
      }
    }
    gatewayFetches++;
    const bytes = pins.get(url.pathname.slice(6));
    return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
  };
  const stateRoot = join(host.root, "pins");
  const vault = await openCommunityMediaVault({
    stateRoot,
    lease: host.lease,
    channel: host.channel,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send,
  });
  await vault.checkAndSave({
    requestId: crypto.randomUUID().replaceAll("-", ""),
    token: activeToken,
    baseGeneration: null,
  });
  const hookedVault = {
    ...vault,
    async status() {
      await vaultStatusHook?.();
      return vault.status();
    },
  };
  const hookedLease = {
    ...host.lease,
    async assertHeld() {
      await host.lease.assertHeld();
      await leaseAssertHook?.();
    },
  };
  const open = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: hookedLease,
      vault: hookedVault,
      installationId,
      send,
      now: () => Date.now() + clockOffsetMs,
    });
  let executor = await open();
  t.after(async () => {
    await executor.close();
    await host.close();
  });
  const journalPath = join(stateRoot, "community-pin-journal", "pin-journal.sqlite");
  return {
    installationId,
    grant,
    channel: host.channel,
    lease: host.lease,
    vault,
    pins,
    send,
    journalPath,
    get executor() {
      return executor;
    },
    get addCount(): number {
      return addCount;
    },
    get storageCalls(): number {
      return storageCalls;
    },
    get gatewayFetches(): number {
      return gatewayFetches;
    },
    setAdd(fn: typeof addOverride) {
      addOverride = fn;
    },
    setLs(fn: typeof lsOverride) {
      lsOverride = fn;
    },
    setVaultStatus(fn: typeof vaultStatusHook) {
      vaultStatusHook = fn;
    },
    setLeaseAssert(fn: typeof leaseAssertHook) {
      leaseAssertHook = fn;
    },
    advanceMinutes(minutes: number) {
      clockOffsetMs += minutes * 60_000;
    },
    async restart() {
      await executor.close();
      executor = await open();
    },
    async rotateKey() {
      const baseGeneration = await vault.activeGeneration();
      activeToken = videoToken((baseGeneration ?? 0) + 1);
      acceptedTokens.add(activeToken);
      const saved = await vault.checkAndSave({
        requestId: crypto.randomUUID().replaceAll("-", ""),
        token: activeToken,
        baseGeneration,
      });
      assert.equal(saved.state, "saved");
      return saved.generation;
    },
    budgets() {
      const db = new DatabaseSync(journalPath, { readOnly: true });
      try {
        return (
          db
            .prepare(
              "SELECT asset,reserved,spent FROM spending_budgets WHERE asset IN ('pin_adds','pin_bytes','ipfs_add_attempts') ORDER BY asset",
            )
            .all() as Array<{ asset: string; reserved: string; spent: string }>
        ).map((row) => ({ ...row }));
      } finally {
        db.close();
      }
    },
    reservations(asset: string) {
      const db = new DatabaseSync(journalPath, { readOnly: true });
      try {
        return (
          db
            .prepare(
              "SELECT reservation_id,status,amount,actual FROM spending_reservations WHERE asset=? ORDER BY reservation_id",
            )
            .all(asset) as Array<{
              reservation_id: string;
              status: string;
              amount: string;
              actual: string | null;
            }>
        ).map((row) => ({ ...row }));
      } finally {
        db.close();
      }
    },
    async readOfflineStatus() {
      const root = dirname(dirname(journalPath));
      const keys = generateKeyPairSync("ed25519");
      const trust = {
        keyId: "refusal-status",
        spki: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      };
      const save = async (name: string, data: unknown) => {
        const p = join(root, name);
        await writeFile(p, JSON.stringify(data), { mode: 0o600 });
        return p;
      };
      const runtimeProfileFile = await save("profile.json", {
        installationId,
        backendConfigurationFile: join(root, "unused"),
        wizardDirectory: root,
        pairingNonceDirectory: join(root, "unused"),
        frontPort: 12340,
        innerPort: 12341,
      });
      const serviceConfigurationFile = await save("service.json", {
        schema: "pirate.web2-local-installation/1",
        runtimeProfileFile,
        trust,
      });
      return inspectPinJournal(serviceConfigurationFile, installationId, trust);
    },
  };
}

test("Linux pin executor pauses refusals 10m, keeps in-doubt and empty 403s uncertain 70m, separates ask from send, and guards sent_at", { timeout: 30_000 }, async (t) => {
  const h = await videoPinHost(t);
  const sample = async (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return { bytes, intent: await preparePin(bytes, "application/json") };
  };
  const readBudget = (scope: string) => {
    const db = new DatabaseSync(h.journalPath, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT reserved,spent FROM spending_budgets WHERE scope=?")
        .get(scope) as { reserved: string; spent: string } | undefined;
      return row ? { ...row } : null;
    } finally {
      db.close();
    }
  };
  const readMeta = (op: string) => {
    const db = new DatabaseSync(h.journalPath, { readOnly: true });
    try {
      const cred = db.prepare("SELECT generation FROM pin_credentials WHERE operation_id=?").get(op) as
        | { generation: number }
        | undefined;
      const sent = db.prepare("SELECT sent_at FROM pin_adds_sent WHERE operation_id=?").get(op) as
        | { sent_at: number }
        | undefined;
      return { generation: cred?.generation ?? null, sentAt: sent?.sent_at ?? null };
    } finally {
      db.close();
    }
  };

  // 1. Three definite 4xx refusals with non-empty bodies (402, 403, 429):
  //    each pauses 10 minutes before returning to prepared in one call and sending in the next.
  const s1 = await sample("storage refusal unit fixture 1");
  const op1 = `0x${"1".repeat(64)}`;
  const grant = { sha256: `0x${"2".repeat(64)}`, period: "refusal-v1", maximumAdds: 1 };
  const replies: Array<() => Response> = [
    () => new Response("plan full", { status: 402 }),
    () => new Response("write denied", { status: 403 }),
    () => new Response("rate limited", { status: 429 }),
  ];
  h.setAdd(() => replies.shift()!());
  for (const [index, expectedStatus] of ([402, 403, 429] as const).entries()) {
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "execute"),
      { state: "uncertain" },
    );
    assert.equal(h.addCount, index + 1);
    const viewMid = await h.executor.journal(op1);
    assert.equal(viewMid?.state, "uncertain");
    assert.equal((viewMid?.providerReceipt as { status?: number })?.status, expectedStatus);
    assert.notEqual(readMeta(op1).sentAt, null);

    // 9 minutes and a restart: still uncertain, sends nothing.
    h.advanceMinutes(REFUSAL_PAUSE_MIN - 1);
    await h.restart();
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "reconcile"),
      { state: "uncertain" },
    );
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "execute"),
      { state: "uncertain" },
    );
    assert.equal(h.addCount, index + 1, "before 10m refusal pause: nothing sent");

    // 10 minutes: Call 1 puts row back to prepared (no send!), clearing receipt, credential and sent_at.
    h.advanceMinutes(1);
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "reconcile"),
      { state: "absent" },
    );
    assert.equal(h.addCount, index + 1, "ask call never sends");
    const freedView = await h.executor.journal(op1);
    assert.equal(freedView?.state, "prepared");
    assert.equal(freedView?.providerReceipt, null);
    assert.deepEqual(readMeta(op1), { generation: null, sentAt: null });
    assert.deepEqual(readBudget(`release:pins:${grant.sha256}`), {
      reserved: "1",
      spent: "0",
    });
  }
  // Definite refusal may send with the site's new active key after rotation.
  assert.equal(await h.rotateKey(), 2);
  h.setAdd(undefined);
  const confirmed = await h.executor.pin(op1, grant, s1.intent, s1.bytes, "execute");
  assert.equal(confirmed.state, "confirmed");
  assert.equal(h.addCount, 4);
  assert.equal(readMeta(op1).generation, 2);
  assert.deepEqual(readBudget(`release:pins:${grant.sha256}`), {
    reserved: "0",
    spent: "1",
  });

  // 2. 408, 5xx, lost connection, BOTH empty-body 403 forms (null body and zero-length stream),
  //    broken UTF-8 403, and wrong 2xx all stay uncertain at 0m, 10m, and 69m.
  const grant2 = { sha256: `0x${"4".repeat(64)}`, period: "doubt-v1", maximumAdds: 10 };
  const uncertainCases: Array<[string, () => Response | Promise<Response>]> = [
    ["408", () => new Response("timeout", { status: 408 })],
    ["503", () => new Response("overloaded", { status: 503 })],
    ["lost", () => { throw new Error("connection lost"); }],
    ["empty-null-403", () => new Response(null, { status: 403 })],
    ["empty-stream-403", () => emptyStreamResponse(403)],
    ["broken-utf8", () => new Response(new Uint8Array([0xff, 0xfe]), { status: 403 })],
    ["wrong-2xx", () => Response.json({ Hash: "bafywrong" })],
  ];
  const savedOps = new Map<string, { op: string; bytes: Uint8Array; intent: Awaited<ReturnType<typeof preparePin>> }>();
  for (const [index, [label, reply]] of uncertainCases.entries()) {
    const op = `0x${(index + 5).toString(16).padStart(64, "0")}`;
    const s = await sample(`in-doubt case ${label}`);
    savedOps.set(label, { op, ...s });
    const before: number = h.addCount;
    h.setAdd(reply);
    assert.deepEqual(
      await h.executor.pin(op, grant2, s.intent, s.bytes, "execute"),
      { state: "uncertain" },
      label,
    );
    assert.equal(h.addCount, before + 1);
  }
  // Confirm zero-length stream 403 saved EMPTY_BODY_SHA256 and null-body 403 saved null.
  assert.deepEqual((await h.executor.journal(savedOps.get("empty-stream-403")!.op))?.providerReceipt, {
    bodySha256: EMPTY_BODY_SHA256,
    status: 403,
  });
  assert.equal((await h.executor.journal(savedOps.get("empty-null-403")!.op))?.providerReceipt, null);

  // At +10m and +69m (past LATE_ADD_MS=60m, still under DOUBT_WAIT_MS=70m): NONE of them reset or send.
  for (const delta of [REFUSAL_PAUSE_MIN, DOUBT_WAIT_MIN - REFUSAL_PAUSE_MIN - 1]) {
    h.advanceMinutes(delta);
    await h.restart();
    h.setAdd(undefined);
    const beforeCheck: number = h.addCount;
    for (const [label, item] of savedOps) {
      assert.deepEqual(
        await h.executor.pin(item.op, grant2, item.intent, item.bytes, "reconcile"),
        { state: "uncertain" },
        `${label} reconcile before 70m`,
      );
      assert.deepEqual(
        await h.executor.pin(item.op, grant2, item.intent, item.bytes, "execute"),
        { state: "uncertain" },
        `${label} execute before 70m`,
      );
    }
    assert.equal(h.addCount, beforeCheck, "nothing sent before DOUBT_WAIT_MS (70m)");
  }

  // At +71m: both empty-body 403 forms reset in Call 1 (no send!) and confirm in Call 2.
  h.advanceMinutes(2);
  await h.restart();
  h.setAdd(undefined);
  for (const label of ["empty-null-403", "empty-stream-403"] as const) {
    const item = savedOps.get(label)!;
    const beforeAsk: number = h.addCount;
    assert.deepEqual(
      await h.executor.pin(item.op, grant2, item.intent, item.bytes, "execute"),
      { state: "prepared" },
      `${label} ask call only resets to prepared`,
    );
    assert.equal(h.addCount, beforeAsk, `${label} ask call must not send`);
    assert.equal(
      (await h.executor.pin(item.op, grant2, item.intent, item.bytes, "execute")).state,
      "confirmed",
      `${label} second call sends and confirms`,
    );
    assert.equal(h.addCount, beforeAsk + 1);
  }

  // Second 503 on retry sets a fresh sent_at and waits a full new 70m.
  const case503 = savedOps.get("503")!;
  const before503Ask = h.addCount;
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.equal(h.addCount, before503Ask, "503 ask call sends nothing");
  h.setAdd(() => new Response("still down", { status: 503 }));
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, before503Ask + 1);
  h.setAdd(undefined);
  h.advanceMinutes(DOUBT_WAIT_MIN - 1);
  await h.restart();
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, before503Ask + 1, "69m after second 503 sends nothing");
  h.advanceMinutes(2);
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.equal(h.addCount, before503Ask + 1, "second ask call sends nothing");
  assert.equal(
    (await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute")).state,
    "confirmed",
  );
  assert.equal(h.addCount, before503Ask + 2);

  // 3. Stale 402 receipt cleared on claim: 402 -> 10m -> freed -> lost connection leaves receipt null.
  const grantLeak = { sha256: `0x${"6".repeat(64)}`, period: "2026-01", maximumAdds: 3 };
  const opLeak = `0x${"a".repeat(64)}`;
  const sLeak = await sample("stale 402 receipt must not leak");
  const addsBeforeLeak = h.addCount;
  let leakStep = 0;
  h.setAdd(() => {
    leakStep++;
    if (leakStep === 1) return new Response("plan full", { status: 402 });
    throw new Error("connection dropped after upload");
  });
  assert.deepEqual(
    await h.executor.pin(opLeak, grantLeak, sLeak.intent, sLeak.bytes, "execute"),
    { state: "uncertain" },
  );
  h.advanceMinutes(REFUSAL_PAUSE_MIN);
  assert.deepEqual(
    await h.executor.pin(opLeak, grantLeak, sLeak.intent, sLeak.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.deepEqual(
    await h.executor.pin(opLeak, grantLeak, sLeak.intent, sLeak.bytes, "execute"),
    { state: "uncertain" },
  );
  const leakedView = await h.executor.journal(opLeak);
  assert.equal(leakedView?.state, "uncertain");
  assert.equal(leakedView?.providerReceipt, null);
  h.advanceMinutes(REFUSAL_PAUSE_MIN);
  assert.deepEqual(
    await h.executor.pin(opLeak, grantLeak, sLeak.intent, sLeak.bytes, "reconcile"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, addsBeforeLeak + 2, "stale 402 receipt must not authorize a third add");

  // 4. Two overlapping missing-pin lookups use separate barriers; the older
  //    negative cannot reset a newer send.
  const opRace = `0x${"d".repeat(64)}`;
  const sRace = await sample("overlapping missing-pin lookups");
  h.setAdd(() => { throw new Error("first send lost"); });
  assert.deepEqual(
    await h.executor.pin(opRace, grant2, sRace.intent, sRace.bytes, "execute"),
    { state: "uncertain" },
  );
  h.advanceMinutes(DOUBT_WAIT_MIN + 1);
  let lsCalls = 0;
  let firstLsEntered!: () => void;
  let releaseFirstLs!: () => void;
  let secondLsEntered!: () => void;
  let releaseSecondLs!: () => void;
  const firstEntered = new Promise<void>((r) => { firstLsEntered = r; });
  const firstHold = new Promise<void>((r) => { releaseFirstLs = r; });
  const secondEntered = new Promise<void>((r) => { secondLsEntered = r; });
  const secondHold = new Promise<void>((r) => { releaseSecondLs = r; });
  t.after(() => {
    releaseFirstLs();
    releaseSecondLs();
  });
  h.setLs(async (url) => {
    lsCalls++;
    const call = lsCalls;
    if (call === 1) {
      firstLsEntered();
      await firstHold;
    } else if (call === 2) {
      secondLsEntered();
      await secondHold;
    }
    return filebasePinLs(url, []);
  });
  let firstLookup!: Promise<unknown>;
  let secondLookup!: Promise<unknown>;
  try {
    firstLookup = h.executor.pin(opRace, grant2, sRace.intent, sRace.bytes, "reconcile");
    await waitEntry(firstEntered, firstLookup, "first lookup");
    secondLookup = h.executor.pin(opRace, grant2, sRace.intent, sRace.bytes, "reconcile");
    await waitEntry(secondEntered, secondLookup, "second lookup");
    releaseFirstLs();
    assert.deepEqual(await firstLookup, { state: "absent" });
    assert.equal((await h.executor.journal(opRace))?.state, "prepared");
    assert.equal(readMeta(opRace).sentAt, null);
    // Next wake sends a second attempt that loses its connection and writes a newer sent_at.
    h.advanceMinutes(1);
    h.setLs(undefined);
    h.setAdd(() => { throw new Error("second send lost"); });
    const addsBeforeSecond: number = h.addCount;
    assert.deepEqual(
      await h.executor.pin(opRace, grant2, sRace.intent, sRace.bytes, "execute"),
      { state: "uncertain" },
    );
    assert.equal(h.addCount, addsBeforeSecond + 1);
    const newerSentAt = readMeta(opRace).sentAt;
    assert.notEqual(newerSentAt, null);
    // Now the older overlapping lookup finishes with its stale missing-pin answer.
    releaseSecondLs();
    assert.deepEqual(await secondLookup, { state: "uncertain" });
    assert.equal((await h.executor.journal(opRace))?.state, "uncertain");
    assert.equal(readMeta(opRace).sentAt, newerSentAt, "stale negative must leave newer send untouched");
    assert.equal(h.addCount, addsBeforeSecond + 1);
  } finally {
    releaseFirstLs();
    releaseSecondLs();
    h.setLs(undefined);
  }

  // 5. A stale observer paused during vault work (after reading the uncertain
  //    row and before its first timestamp insertion) must not recreate
  //    pin_adds_sent after another observer resets the row to prepared.
  const opStaleTime = `0x${"e".repeat(64)}`;
  const sStaleTime = await sample("stale observer timestamp guard");
  h.setAdd(() => { throw new Error("lost for stale observer"); });
  assert.deepEqual(
    await h.executor.pin(opStaleTime, grant2, sStaleTime.intent, sStaleTime.bytes, "execute"),
    { state: "uncertain" },
  );
  h.advanceMinutes(DOUBT_WAIT_MIN + 1);
  let statusEntered!: () => void;
  let releaseStatus!: () => void;
  const sEntered = new Promise<void>((r) => { statusEntered = r; });
  const sHold = new Promise<void>((r) => { releaseStatus = r; });
  t.after(() => {
    releaseStatus();
    h.setVaultStatus(undefined);
  });
  let pausedStatus = false;
  h.setVaultStatus(async () => {
    if (!pausedStatus) {
      pausedStatus = true;
      statusEntered();
      await sHold;
    }
  });
  try {
    const staleObserver = h.executor.pin(opStaleTime, grant2, sStaleTime.intent, sStaleTime.bytes, "reconcile");
    await waitEntry(sEntered, staleObserver, "stale observer vault.status");
    // Unhook vault.status so the faster observer finishes resetting the row to prepared.
    h.setVaultStatus(undefined);
    assert.deepEqual(
      await h.executor.pin(opStaleTime, grant2, sStaleTime.intent, sStaleTime.bytes, "reconcile"),
      { state: "absent" },
    );
    assert.equal((await h.executor.journal(opStaleTime))?.state, "prepared");
    assert.equal(readMeta(opStaleTime).sentAt, null);
    // Resume the delayed observer before its recordFirstLook() call.
    releaseStatus();
    assert.deepEqual(await staleObserver, { state: "absent" });
    assert.equal((await h.executor.journal(opStaleTime))?.state, "prepared");
    assert.equal(readMeta(opStaleTime).sentAt, null, "stale observer must not recreate sent_at on prepared row");
  } finally {
    releaseStatus();
    h.setVaultStatus(undefined);
  }
});

test("returned copy keeps rows untouched, never resends or resets marked rows, withdraws prepared/refused without storage, and confirms bound doubt", { timeout: 30_000 }, async (t) => {
  const { settlePinJournal } = await import("../deploy/linux/community-return-settle.ts");
  const h = await videoPinHost(t);
  const sample = async (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return { bytes, intent: await preparePin(bytes, "application/json") };
  };
  const readMeta = (op: string) => {
    const db = new DatabaseSync(h.journalPath, { readOnly: true });
    try {
      const cred = db
        .prepare("SELECT generation FROM pin_credentials WHERE operation_id=?")
        .get(op) as { generation: number } | undefined;
      const sent = db
        .prepare("SELECT sent_at FROM pin_adds_sent WHERE operation_id=?")
        .get(op) as { sent_at: number } | undefined;
      return { generation: cred?.generation ?? null, sentAt: sent?.sent_at ?? null };
    } finally {
      db.close();
    }
  };
  const grantReturn = { sha256: `0x${"7".repeat(64)}`, period: "2026-01", maximumAdds: 6 };
  const opConfirmed = `0x${"1".repeat(64)}`;
  const opPreparedUnbound = `0x${"2".repeat(64)}`;
  const opPreparedBound = `0x${"3".repeat(64)}`;
  const opRefused = `0x${"4".repeat(64)}`;
  const opInDoubt = `0x${"5".repeat(64)}`;
  const sConfirmed = await sample("confirmed before copy");
  const sPrepUnbound = await sample("prepared without binding before copy");
  const sPrepBound = await sample("prepared after doubt before copy");
  const sRefused = await sample("refused 402 before copy");
  const sDoubt = await sample("in doubt with binding before copy");

  // 1. Confirmed row stays confirmed across return.
  assert.equal(
    (await h.executor.pin(opConfirmed, grantReturn, sConfirmed.intent, sConfirmed.bytes, "execute")).state,
    "confirmed",
  );
  // 2. Prepared row WITHOUT a key binding (song + video): 402 -> 10m -> freed to prepared.
  const vPrepBytes = new TextEncoder().encode("prepared unbound video before copy");
  const vPrepIntent = await preparePin(vPrepBytes, "video/mp4");
  const vPrepPost = hashText("copied-prepared-unbound-video");
  const vPrepOp = hashJson(videoPinScope(videoConfig, vPrepPost, "video"));
  h.setAdd(() => new Response("plan full", { status: 402 }));
  assert.deepEqual(
    await h.executor.pin(opPreparedUnbound, grantReturn, sPrepUnbound.intent, sPrepUnbound.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(
    (await h.executor.video(
      await videoPinRequest(videoConfig, publisher, vPrepPost, "video", vPrepIntent, vPrepBytes),
      videoConfig,
      h.grant,
      async () => {},
    )).status,
    503,
  );
  h.advanceMinutes(REFUSAL_PAUSE_MIN);
  assert.deepEqual(
    await h.executor.pin(opPreparedUnbound, grantReturn, sPrepUnbound.intent, sPrepUnbound.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.equal(
    (await h.executor.video(
      await videoPinRequest(videoConfig, publisher, vPrepPost, "video", vPrepIntent, vPrepBytes),
      videoConfig,
      h.grant,
      async () => {},
    )).status,
    503,
  );
  assert.equal((await h.executor.journal(opPreparedUnbound))?.state, "prepared");
  assert.deepEqual(readMeta(opPreparedUnbound), { generation: null, sentAt: null });
  assert.equal((await h.executor.journal(vPrepOp))?.state, "prepared");
  assert.deepEqual(readMeta(vPrepOp), { generation: null, sentAt: null });

  // 3. Prepared row WITH a key binding (prepared after doubt): lost -> 71m -> freed.
  h.setAdd(() => { throw new Error("lost before copy"); });
  assert.deepEqual(
    await h.executor.pin(opPreparedBound, grantReturn, sPrepBound.intent, sPrepBound.bytes, "execute"),
    { state: "uncertain" },
  );
  h.advanceMinutes(DOUBT_WAIT_MIN + 1);
  assert.deepEqual(
    await h.executor.pin(opPreparedBound, grantReturn, sPrepBound.intent, sPrepBound.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.equal((await h.executor.journal(opPreparedBound))?.state, "prepared");
  assert.deepEqual(readMeta(opPreparedBound), { generation: 1, sentAt: null });

  // 4. Refused (402) rows (song + video) before copy.
  const vRefBytes = new TextEncoder().encode("refused video before copy");
  const vRefIntent = await preparePin(vRefBytes, "video/mp4");
  const vRefPost = hashText("copied-refused-video");
  const vRefOp = hashJson(videoPinScope(videoConfig, vRefPost, "video"));
  h.setAdd(() => new Response("plan full", { status: 402 }));
  assert.deepEqual(
    await h.executor.pin(opRefused, grantReturn, sRefused.intent, sRefused.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(
    (await h.executor.video(
      await videoPinRequest(videoConfig, publisher, vRefPost, "video", vRefIntent, vRefBytes),
      videoConfig,
      h.grant,
      async () => {},
    )).status,
    503,
  );
  const refusedReceiptBefore = (await h.executor.journal(opRefused))?.providerReceipt;
  const refusedMetaBefore = readMeta(opRefused);
  const vRefReceiptBefore = (await h.executor.journal(vRefOp))?.providerReceipt;
  const vRefMetaBefore = readMeta(vRefOp);
  assert.equal((refusedReceiptBefore as { status?: number })?.status, 402);
  assert.equal(refusedMetaBefore.generation, 1);
  assert.notEqual(refusedMetaBefore.sentAt, null);

  // 5. In-doubt row WITH a key binding before copy.
  h.setAdd(() => { throw new Error("lost in doubt before copy"); });
  assert.deepEqual(
    await h.executor.pin(opInDoubt, grantReturn, sDoubt.intent, sDoubt.bytes, "execute"),
    { state: "uncertain" },
  );
  const doubtMetaBefore = readMeta(opInDoubt);
  assert.equal(doubtMetaBefore.generation, 1);
  assert.notEqual(doubtMetaBefore.sentAt, null);

  // Return settlement ONLY writes marks; state, receipt, binding and time stay untouched.
  await h.executor.close();
  assert.equal(settlePinJournal(h.journalPath), 6);
  assert.equal(settlePinJournal(h.journalPath), 0, "settlePinJournal is idempotent");
  await h.restart();
  h.setAdd(undefined);

  assert.equal((await h.executor.journal(opConfirmed))?.state, "confirmed");
  assert.equal((await h.executor.journal(opPreparedUnbound))?.state, "prepared");
  assert.deepEqual(readMeta(opPreparedUnbound), { generation: null, sentAt: null });
  assert.equal((await h.executor.journal(vPrepOp))?.state, "prepared");
  assert.deepEqual(readMeta(vPrepOp), { generation: null, sentAt: null });
  assert.equal((await h.executor.journal(opPreparedBound))?.state, "prepared");
  assert.deepEqual(readMeta(opPreparedBound), { generation: 1, sentAt: null });
  assert.equal((await h.executor.journal(opRefused))?.state, "uncertain");
  assert.deepEqual((await h.executor.journal(opRefused))?.providerReceipt, refusedReceiptBefore);
  assert.deepEqual(readMeta(opRefused), refusedMetaBefore);
  assert.equal((await h.executor.journal(vRefOp))?.state, "uncertain");
  assert.deepEqual((await h.executor.journal(vRefOp))?.providerReceipt, vRefReceiptBefore);
  assert.deepEqual(readMeta(vRefOp), vRefMetaBefore);
  assert.equal((await h.executor.journal(opInDoubt))?.state, "uncertain");
  assert.equal((await h.executor.journal(opInDoubt))?.providerReceipt, null);
  assert.deepEqual(readMeta(opInDoubt), doubtMetaBefore);

  // Neither at once, nor after 10m/75m, nor after rotating to a new key is any marked row sent or reset.
  const songReturnOps = [
    ["prepared-unbound", opPreparedUnbound, sPrepUnbound, "prepared"],
    ["prepared-bound", opPreparedBound, sPrepBound, "prepared"],
    ["refused-402", opRefused, sRefused, "uncertain"],
    ["in-doubt-bound", opInDoubt, sDoubt, "uncertain"],
  ] as const;
  const addsBeforeReturn: number = h.addCount;
  const checkNoSend = async (stage: string) => {
    for (const [label, op, s, expectedState] of songReturnOps) {
      assert.deepEqual(
        await h.executor.pin(op, grantReturn, s.intent, s.bytes, "reconcile"),
        { state: "uncertain" },
        `${label} reconcile (${stage})`,
      );
      assert.deepEqual(
        await h.executor.pin(op, grantReturn, s.intent, s.bytes, "execute"),
        { state: "uncertain" },
        `${label} execute (${stage})`,
      );
      assert.equal((await h.executor.journal(op))?.state, expectedState, `${label} state unchanged (${stage})`);
    }
    assert.equal(
      (await h.executor.video(
        await videoPinRequest(videoConfig, publisher, vPrepPost, "video", vPrepIntent, vPrepBytes),
        videoConfig,
        h.grant,
        async () => {},
      )).status,
      202,
      `unbound prepared video never sends (${stage})`,
    );
    assert.equal(
      (await h.executor.video(
        await videoPinRequest(videoConfig, publisher, vRefPost, "video", vRefIntent, vRefBytes),
        videoConfig,
        h.grant,
        async () => {},
      )).status,
      503,
      `refused video never sends (${stage})`,
    );
    assert.equal(h.addCount, addsBeforeReturn, `no copied row sent (${stage})`);
  };
  await checkNoSend("at +0m");
  h.advanceMinutes(REFUSAL_PAUSE_MIN);
  await h.restart();
  await checkNoSend("at +10m");
  h.advanceMinutes(DOUBT_WAIT_MIN + 5);
  await h.restart();
  await checkNoSend("at +85m");
  assert.equal(await h.rotateKey(), 2);
  await h.restart();
  await checkNoSend("after new key gen 2");

  // Withdrawal of copied unbound prepared and refused videos finishes without asking storage.
  const storageBeforeWithdraw: number = h.storageCalls;
  for (const [label, post, intent] of [
    ["prepared-unbound", vPrepPost, vPrepIntent],
    ["refused-402", vRefPost, vRefIntent],
  ] as const) {
    const res = await h.executor.video(
      await videoPinRequest(videoConfig, publisher, post, "video", intent),
      videoConfig,
      h.grant,
      async () => {},
    );
    assert.equal(res.status, 200, `${label} withdrawal succeeds`);
  }
  assert.equal(
    h.storageCalls,
    storageBeforeWithdraw,
    "withdrawing copied prepared-without-binding and refused rows must not contact storage",
  );

  // Copied row in doubt with a key binding still confirms once storage has the file.
  h.pins.set(sDoubt.intent.uri.slice(7), sDoubt.bytes);
  const confirmed = await h.executor.pin(opInDoubt, grantReturn, sDoubt.intent, sDoubt.bytes, "reconcile");
  assert.equal(confirmed.state, "confirmed");
  assert.equal((await h.executor.journal(opInDoubt))?.state, "confirmed");
  assert.equal(h.addCount, addsBeforeReturn, "confirming copied in-doubt row sends nothing");
});

test("video 4xx refusals pause 10m, allow key rotation, recover to public with exact single-counted budgets, and work with offline status", async (t) => {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration: cfg, posts, ports } = owner;
  const postId = `0x${"12".repeat(32)}` as const;
  const media = await fixture(t, {
    communityId: cfg.communityId,
    songKey: songKeyOf({
      communityId: cfg.communityId,
      chainId: 6343,
      posts: cfg.postsContract,
      postId,
    }),
    publication: { postId, manifestSha256: "0x" + "34".repeat(32) },
  });
  await media.db
    .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, Date.now())
    .run();
  media.allowPublic();

  const host = await videoPinHost(t);
  const processed = new TextEncoder().encode("processed refusal video fixture");
  const baseRender = media.ports.processor!;
  media.ports.processor = {
    async render(...args) {
      const { facts } = await baseRender.render(...args);
      return {
        bytes: processed,
        facts: { ...facts, sha256: sha256(processed).slice(2), bytes: processed.length },
      };
    },
  };
  media.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (req) => {
        const bytes = host.pins.get(new URL(req.url).pathname.slice(6));
        return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
      },
    },
    pin: (req) => host.executor.video(req, cfg, owner.grant, async () => {}),
  };

  const enqueued: Array<{ id: string; delay?: number }> = [];
  media.ports.enqueue = async (id: string, delay?: number) => {
    enqueued.push({ id, delay });
  };

  // Three definite 4xx refusals with non-empty bodies (402, 403, 429) on the video upload.
  const refusals = [
    () => new Response("storage plan full", { status: 402 }),
    () => new Response("write denied", { status: 403 }),
    () => new Response("too many requests", { status: 429 }),
  ];
  host.setAdd(() => refusals.shift()!());

  const rec = await media.ready({
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
    requestId: "video_refused_three_times",
  });
  assert.equal(rec.state, "publishing");
  assert.equal(rec.storedAt, undefined, "refused video releases daily storage turn");
  assert.equal(host.addCount, 1);
  assert.deepEqual(
    enqueued.filter((e) => e.delay !== undefined),
    [],
    "refused video must not schedule PIN_WAKE_SECONDS quick wakes",
  );
  enqueued.length = 0;

  // Refusal 1 (402): 1m and 9m wakes send nothing and schedule no quick wakes;
  // 10m Call 1 puts back to prepared (no send); Call 2 gets 403.
  host.advanceMinutes(1);
  await media.service.process(rec.id);
  host.advanceMinutes(REFUSAL_PAUSE_MIN - 2);
  await media.service.process(rec.id);
  assert.equal(host.addCount, 1, "before 10m after 402: nothing sent");
  assert.deepEqual(enqueued, [], "during 10m pause: no quick wakes scheduled");
  host.advanceMinutes(1);
  await media.service.process(rec.id);
  assert.equal(host.addCount, 1, "10m ask call only frees to prepared");
  enqueued.length = 0;
  await media.service.process(rec.id);
  assert.equal(host.addCount, 2, "next wake sends attempt 2 (403)");
  assert.deepEqual(enqueued, [], "403 refusal schedules no quick wakes");

  // Refusal 2 (403): owner rotates to a writable key; 10m Call 1 frees; Call 2 gets 429.
  assert.equal(await host.rotateKey(), 2);
  host.advanceMinutes(REFUSAL_PAUSE_MIN);
  await media.service.process(rec.id);
  assert.equal(host.addCount, 2);
  enqueued.length = 0;
  await media.service.process(rec.id);
  assert.equal(host.addCount, 3, "attempt 3 (429) sent with rotated key");
  assert.deepEqual(enqueued, [], "429 refusal schedules no quick wakes");

  // Refusal 3 (429): 10m Call 1 puts back to prepared without a receipt or sending time.
  host.advanceMinutes(REFUSAL_PAUSE_MIN);
  await media.service.process(rec.id);
  assert.equal(host.addCount, 3);
  const videoPostId = (await media.repository.get(rec.id)).videoPost!.postId;
  const videoOpId = hashJson(videoPinScope(cfg, videoPostId, "video"));
  const manifestOpId = hashJson(videoPinScope(cfg, videoPostId, "manifest"));
  const journalMid = await host.executor.journal(videoOpId);
  assert.equal(journalMid?.state, "prepared");
  assert.equal(journalMid?.providerReceipt, null);

  // Offline status (unchanged batch-30 reader) accepts the cleared prepared row.
  await host.executor.close();
  const statusOk = await host.readOfflineStatus();
  assert.equal(statusOk.available, true, statusOk.available ? "" : statusOk.reason);
  if (statusOk.available) assert.equal(statusOk.prepared, 1);
  await host.restart();

  // Room returns -> video and manifest pin, post mines, video is public.
  host.setAdd(undefined);
  await media.service.process(rec.id);
  posts.mine();
  await media.service.process(rec.id);
  const published = await media.repository.get(rec.id);
  assert.equal(published.state, "ready");
  assert.ok(published.videoPost?.transactionHash);
  assert.equal((await media.service.feed()).items.length, 1);
  // 3 refused video adds + 1 confirmed video add + 1 confirmed manifest add = 5 adds total.
  assert.equal(host.addCount, 5);
  // Budgets count only the 2 confirmed pins (video + manifest), zero reserved.
  // Both video roles share one video-post ipfs_add_attempts budget row with spent='2'.
  const budgets = host.budgets();
  assert.deepEqual(
    budgets.filter((b) => b.asset === "pin_adds"),
    [{ asset: "pin_adds", reserved: "0", spent: "2" }],
  );
  assert.deepEqual(
    budgets.filter((b) => b.asset === "pin_bytes"),
    [
      {
        asset: "pin_bytes",
        reserved: "0",
        spent: String(published.videoPost!.video.byteLength + published.videoPost!.manifest.byteLength),
      },
    ],
  );
  assert.deepEqual(
    budgets.filter((b) => b.asset === "ipfs_add_attempts"),
    [{ asset: "ipfs_add_attempts", reserved: "0", spent: "2" }],
  );
  assert.deepEqual(
    host.reservations("ipfs_add_attempts"),
    [videoOpId, manifestOpId].sort().map((reservation_id) => ({
      reservation_id,
      status: "settled",
      amount: "1",
      actual: "1",
    })),
  );
});

test("video manifest refusal pauses 10m without quick wakes, uploads, or gateway re-fetches of the confirmed video", async (t) => {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration: cfg, posts, ports } = owner;
  const postId = `0x${"35".repeat(32)}` as const;
  const media = await fixture(t, {
    communityId: cfg.communityId,
    songKey: songKeyOf({
      communityId: cfg.communityId,
      chainId: 6343,
      posts: cfg.postsContract,
      postId,
    }),
    publication: { postId, manifestSha256: "0x" + "67".repeat(32) },
  });
  await media.db
    .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, Date.now())
    .run();
  media.allowPublic();

  const host = await videoPinHost(t);
  const processed = new TextEncoder().encode("manifest refusal pause video bytes");
  const baseRender = media.ports.processor!;
  media.ports.processor = {
    async render(...args) {
      const { facts } = await baseRender.render(...args);
      return {
        bytes: processed,
        facts: { ...facts, sha256: sha256(processed).slice(2), bytes: processed.length },
      };
    },
  };
  const enqueued: Array<{ id: string; delay?: number }> = [];
  media.ports.enqueue = async (id: string, delay?: number) => {
    enqueued.push({ id, delay });
  };
  media.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (req) => {
        const bytes = host.pins.get(new URL(req.url).pathname.slice(6));
        return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
      },
    },
    pin: (req) => host.executor.video(req, cfg, owner.grant, async () => {}),
  };

  // Let the video upload confirm (200), then refuse the manifest upload with 402.
  let refuseManifest = true;
  host.setAdd(async (req) => {
    const file = (await req.formData()).get("file") as File;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (file.type === "application/json" && refuseManifest)
      return new Response("plan full", { status: 402 });
    const cid = (await preparePin(bytes, file.type as "video/mp4" | "application/json")).uri.slice(7);
    host.pins.set(cid, bytes);
    return Response.json({ Hash: cid });
  });

  const rec = await media.ready({
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
    requestId: "video_manifest_refused",
  });
  assert.equal(rec.state, "publishing");
  assert.equal(host.addCount, 2, "1 confirmed video add + 1 refused manifest add");
  assert.deepEqual(
    enqueued.filter((e) => e.delay !== undefined),
    [],
    "manifest refusal must not schedule PIN_WAKE_SECONDS quick wakes",
  );
  enqueued.length = 0;

  const fetchesBeforePause: number = host.gatewayFetches;
  for (let minute = 1; minute <= REFUSAL_PAUSE_MIN - 1; minute++) {
    host.advanceMinutes(1);
    await media.service.process(rec.id);
  }
  assert.equal(host.addCount, 2, "during 10m manifest pause: zero uploads");
  assert.equal(
    host.gatewayFetches,
    fetchesBeforePause,
    "during 10m manifest pause: confirmed video must not be fetched from a gateway again",
  );
  assert.deepEqual(enqueued, [], "during 10m manifest pause: zero quick wakes");

  // At 10m with room restored: Call 1 frees manifest to prepared (no upload), Call 2 pins manifest and publishes.
  refuseManifest = false;
  host.advanceMinutes(1);
  await media.service.process(rec.id);
  assert.equal(host.addCount, 2, "10m ask call only returns manifest to prepared");
  await media.service.process(rec.id);
  assert.equal(host.addCount, 3, "next wake uploads manifest once");
  posts.mine();
  await media.service.process(rec.id);
  const ready = await media.repository.get(rec.id);
  assert.equal(ready.state, "ready");
  assert.ok(ready.videoPost?.transactionHash);
  assert.equal((await media.service.feed()).items.length, 1);
});

async function purchaseCheck(h: Awaited<ReturnType<typeof videoPinHost>>, post: string) {
  const { grant, installationId } = h;
  const { communityId, controller, chainId, postsContract, publisher, app } = videoConfig;
  const deployment = { origin: app.origin, posts: { address: postsContract } };
  const selection = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope: {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId: hashText("purchase-check"),
      installationId: videoConfig.installationId,
      hostInstallationId: installationId,
      deploymentDigest: hashJson(deployment),
      communityId, origin: app.origin, controller, ownerWallet, policy, chainId, postsContract, publisher,
    },
    grant,
    admissionReference: "fixture",
  };
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId, ownerWallet, policy,
    validFrom: grant.validFrom,
    expiresAt: grant.expiresAt,
  };
  const body = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection: { ...selection, selectionDigest: hashJson(selection) },
    authorization: {
      authorization,
      signature: await evaluator.signTypedData(ownerAuthorizationTypedData(authorization, videoConfig)),
    },
    custodyBindingDigest: hashText("fixture-custody"),
  };
  return operatorCheck(dirname(dirname(h.journalPath)), h, installationId,
    { configuration: videoConfig, deployment }, { ...body, digest: hashJson(body) }, post);
}

// Identical bytes can exist without a second local purchase. A refusal must
// survive the check, while an accepted or ambiguous add still needs readback.
for (const [status, body] of [[402, "plan full"], [202, "accepted"], [408, "timeout"], [403, ""]] as const) {
  test(`purchase reconciliation with matching bytes after HTTP ${status}`, async (t) => {
    const h = await videoPinHost(t);
    const bytes = new TextEncoder().encode("independently retained video");
    const intent = await preparePin(bytes, "video/mp4");
    const post = hashText("purchase-check-post");
    const req = await videoPinRequest(videoConfig, publisher, post, "video", intent, bytes);
    h.setAdd(() => new Response(body, { status }));
    const response = await h.executor.video(req, videoConfig, h.grant, async () => {});
    assert.equal(response.status, status === 402 ? 503 : 202);
    await h.executor.close();

    const snapshot = () => {
      const db = new DatabaseSync(h.journalPath, { readOnly: true });
      try {
        const pins = db.prepare("SELECT * FROM funded_pins").all();
        assert.equal(pins.length, 1);
        const holds = db.prepare("SELECT * FROM spending_reservations ORDER BY asset").all();
        return { pin: pins[0]!, holds, budgets: h.budgets() };
      } finally {
        db.close();
      }
    };
    const before = snapshot();
    assert.equal(before.pin.state, "uncertain");
    assert.equal(before.pin.result_json, null);
    assert.deepEqual(JSON.parse(String(before.pin.provider_receipt_json)), { status, bodySha256: hashText(body) });
    assert.deepEqual(before.holds.map(r => [r.asset, r.status, r.actual]), [
      ["ipfs_add_attempts", "reserved", null], ["pin_adds", "reserved", null], ["pin_bytes", "reserved", null],
    ]);

    h.pins.set(intent.uri.slice(7), bytes);
    const check = await purchaseCheck(h, post);
    const { storageCalls, gatewayFetches } = h;
    const result = await check();
    const report = pinReconciliationReport(result.state);
    if (status === 402) {
      assert.deepEqual(result, { state: "refused" });
      assert.deepEqual([h.storageCalls, h.gatewayFetches], [storageCalls, gatewayFetches]);
      assert.deepEqual(snapshot(), before);
      assert.equal(report.exitCode, 1);
      const { state, next } = JSON.parse(report.line);
      assert.equal(state, "refused");
      assert.match(next, /preserve the holds/i);
      assert.match(next, /leave retry or withdrawal to the original publisher/i);
    } else {
      assert.deepEqual(result, { state: "confirmed" });
      assert.equal(report.exitCode, 0);
      assert.deepEqual([h.storageCalls, h.gatewayFetches], [storageCalls + 1, gatewayFetches + 1]);
      assert.deepEqual(snapshot().holds.map(r => r.actual), ["1", "1", String(bytes.length)]);
    }
    assert.equal(h.addCount, 1);
  });
}

test("rows returned to prepared match batch-30 readers (web2-pin-status, reconcile-video-purchase, fundedPin)", async (t) => {
  const h = await videoPinHost(t);
  const bytesA = new TextEncoder().encode("rollback-refusal-video");
  const bytesB = new TextEncoder().encode("rollback-doubt-video");
  const intentA = await preparePin(bytesA, "video/mp4");
  const intentB = await preparePin(bytesB, "video/mp4");
  const postA = hashText("rollback-refusal-post");
  const postB = hashText("rollback-doubt-post");
  const scopeA = videoPinScope(videoConfig, postA, "video");
  const scopeB = videoPinScope(videoConfig, postB, "video");
  const opA = hashJson(scopeA);
  const opB = hashJson(scopeB);
  const reqA = () => videoPinRequest(videoConfig, publisher, postA, "video", intentA, bytesA);
  const reqB = () => videoPinRequest(videoConfig, publisher, postB, "video", intentB, bytesB);

  // Row A: definite 402 refusal -> after 10m, returned to prepared (no receipt, no sent_at, no credential).
  h.setAdd(() => new Response("plan full", { status: 402 }));
  assert.equal((await h.executor.video(await reqA(), videoConfig, h.grant, async () => {})).status, 503);
  // Row B: lost connection -> after 70m + pinMissing, returned to prepared (no receipt, no sent_at, credential kept).
  h.setAdd(() => { throw new Error("lost connection"); });
  assert.equal((await h.executor.video(await reqB(), videoConfig, h.grant, async () => {})).status, 202);

  h.advanceMinutes(DOUBT_WAIT_MIN + 1);
  h.setAdd(undefined);
  assert.equal((await h.executor.video(await reqA(), videoConfig, h.grant, async () => {})).status, 503);
  assert.equal((await h.executor.video(await reqB(), videoConfig, h.grant, async () => {})).status, 503);

  await h.executor.close();
  // 1. Batch-30 offline status reader (web2-pin-status.ts) runs before opening
  //    the WAL journal read-only, which would create a -shm sidecar.
  const offline = await h.readOfflineStatus();
  assert.equal(offline.available, true, offline.available ? "" : offline.reason);
  if (offline.available) {
    assert.equal(offline.prepared, 2);
    assert.equal(offline.uncertain, 0);
    assert.equal(offline.running, 0);
  }

  // Verify exact on-disk shape matches batch 30.
  const inspectDb = new DatabaseSync(h.journalPath, { readOnly: true });
  try {
    for (const [op, expectedGen] of [[opA, null], [opB, 1]] as const) {
      const row = inspectDb
        .prepare("SELECT state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?")
        .get(op) as { state: string; provider_receipt_json: string | null; result_json: string | null };
      assert.deepEqual({ ...row }, { state: "prepared", provider_receipt_json: null, result_json: null });
      const cred = inspectDb
        .prepare("SELECT generation FROM pin_credentials WHERE operation_id=?")
        .get(op) as { generation: number } | undefined;
      assert.equal(cred?.generation ?? null, expectedGen);
      assert.equal(inspectDb.prepare("SELECT 1 FROM pin_adds_sent WHERE operation_id=?").get(op), undefined);
    }
  } finally {
    inspectDb.close();
  }

  // 2. Batch-30 offline video reconciler (reconcile-video-purchase.ts) and
  // 3. Batch-30 fundedPin (packages/release/pin-operations.ts).
  const ownerScope = ownerBudgetKey(h.grant, "pin_adds").scope;
  const period = ownerBudgetKey(h.grant, "pin_adds").period;
  const d1 = openSqliteD1(h.journalPath);
  try {
    assert.deepEqual(
      await reconcileVideoPurchase(d1 as unknown as D1Database, scopeA, ownerScope, h.vault, h.lease, h.send),
      { state: "prepared" },
    );
    assert.deepEqual(
      await reconcileVideoPurchase(d1 as unknown as D1Database, scopeB, ownerScope, h.vault, h.lease, h.send),
      { state: "prepared" },
    );
    const grantA = { sha256: hashJson({ ...scopeA, role: "video-post" }), period, maximumAdds: 3 };
    const grantB = { sha256: hashJson({ ...scopeB, role: "video-post" }), period, maximumAdds: 3 };
    assert.deepEqual(
      await fundedPin(d1 as unknown as D1Database, opA, grantA, intentA, bytesA, videoToken(1), h.send, "reconcile"),
      { state: "absent" },
    );
    assert.deepEqual(
      await fundedPin(d1 as unknown as D1Database, opB, grantB, intentB, bytesB, videoToken(1), h.send, "reconcile"),
      { state: "absent" },
    );
    // Batch-30 fundedPin execute on the cleared prepared row succeeds cleanly without receipt conflict.
    const resA = await fundedPin(
      d1 as unknown as D1Database,
      opA,
      grantA,
      intentA,
      bytesA,
      videoToken(1),
      h.send,
      "execute",
    );
    assert.equal(resA.state, "confirmed");
  } finally {
    d1.close();
  }
});

test("launch-release (batch 30) hanging video row without a receipt recovers after DOUBT_WAIT_MS across restart to the public feed", async (t) => {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration: cfg, posts, ports } = owner;
  const postId = `0x${"23".repeat(32)}` as const;
  const media = await fixture(t, {
    communityId: cfg.communityId,
    songKey: songKeyOf({
      communityId: cfg.communityId,
      chainId: 6343,
      posts: cfg.postsContract,
      postId,
    }),
    publication: { postId, manifestSha256: "0x" + "45".repeat(32) },
  });
  await media.db
    .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, Date.now())
    .run();
  media.allowPublic();

  const host = await videoPinHost(t);
  const processed = new TextEncoder().encode("launch release hanging video bytes");
  const baseRender = media.ports.processor!;
  media.ports.processor = {
    async render(...args) {
      const { facts } = await baseRender.render(...args);
      return {
        bytes: processed,
        facts: { ...facts, sha256: sha256(processed).slice(2), bytes: processed.length },
      };
    },
  };
  // Leave the video in publishing WITHOUT ever invoking the new pin executor.
  media.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (req) => {
        const bytes = host.pins.get(new URL(req.url).pathname.slice(6));
        return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
      },
    },
    pin: async () => Response.json({ state: "uncertain" }, { status: 202 }),
  };

  const b30 = await media.ready({
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
    requestId: "launch_video_no_receipt",
  });
  assert.equal(b30.state, "publishing");
  assert.equal(host.addCount, 0);

  // Hand-write batch 30's exact on-disk state into pin-journal.sqlite (no pin_adds_sent table).
  const videoPost = b30.videoPost!;
  const scope = videoPinScope(cfg, videoPost.postId, "video");
  const videoOpId = hashJson(scope);
  const manifestOpId = hashJson(videoPinScope(cfg, videoPost.postId, "manifest"));
  const ownerKey = ownerBudgetKey(owner.grant, "pin_adds");
  const pinGrant = {
    sha256: hashJson({ ...scope, role: "video-post" }),
    period: ownerKey.period,
    maximumAdds: 3,
  };
  const reservation = hashJson({ scope, intent: videoPost.video });
  const reqHash = hashJson({ grant: pinGrant, intent: videoPost.video });
  await host.executor.close();
  const db = new DatabaseSync(host.journalPath);
  try {
    db.exec("DROP TABLE IF EXISTS pin_adds_sent");
    db.prepare(
      "INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)",
    ).run(ownerKey.scope, owner.grant.validFrom, owner.grant.expiresAt, ownerLimitsDigest(owner.grant));
    for (const asset of OWNER_ASSETS) {
      const reserved =
        asset === "pin_adds"
          ? "1"
          : asset === "pin_bytes"
            ? String(videoPost.video.byteLength)
            : "0";
      db.prepare(
        "INSERT INTO spending_budgets(scope,period,asset,ceiling,reserved,spent,version) VALUES(?,?,?,?,?,'0',1)",
      ).run(ownerKey.scope, ownerKey.period, asset, ownerBudgetCeiling(owner.grant, asset), reserved);
    }
    db.prepare(
      "INSERT INTO spending_budgets(scope,period,asset,ceiling,reserved,spent,version) VALUES(?,?,?,'3','1','0',1)",
    ).run(`release:pins:${pinGrant.sha256}`, ownerKey.period, "ipfs_add_attempts");
    db.prepare(
      "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
    ).run(`${videoOpId}:adds`, ownerKey.scope, ownerKey.period, "pin_adds", reservation, "1");
    db.prepare(
      "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
    ).run(
      `${videoOpId}:bytes`,
      ownerKey.scope,
      ownerKey.period,
      "pin_bytes",
      reservation,
      String(videoPost.video.byteLength),
    );
    db.prepare(
      "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
    ).run(videoOpId, `release:pins:${pinGrant.sha256}`, ownerKey.period, "ipfs_add_attempts", reqHash, "1");
    db.prepare(
      "INSERT INTO funded_pins(operation_id,request_hash,grant_hash,intent_json,state,provider_receipt_json,result_json,created_at) VALUES(?,?,?,?,'uncertain',NULL,NULL,?)",
    ).run(videoOpId, reqHash, pinGrant.sha256, canonical(videoPost.video), Date.now() - 86_400_000);
    db.prepare("INSERT INTO pin_credentials(operation_id,generation) VALUES(?,1)").run(videoOpId);
  } finally {
    db.close();
  }

  // Upgrade to the new executor.
  await host.restart();
  media.service.ports.video.pin = (req) => host.executor.video(req, cfg, owner.grant, async () => {});

  // First look stores sent_at and sends nothing (old created_at is ignored).
  await media.service.process(b30.id);
  assert.equal(host.addCount, 0);
  assert.equal((await media.repository.get(b30.id)).state, "publishing");

  // 69 minutes and a restart: still nothing sent.
  host.advanceMinutes(DOUBT_WAIT_MIN - 1);
  await host.restart();
  await media.service.process(b30.id);
  assert.equal(host.addCount, 0);

  // 71 minutes with 503 pin/ls: still nothing sent.
  host.advanceMinutes(2);
  host.setLs(() => new Response("unavailable", { status: 503 }));
  await media.service.process(b30.id);
  assert.equal(host.addCount, 0);

  // 71 minutes with exact pinMissing: Call 1 ONLY resets to prepared (no send in ask call).
  host.setLs(undefined);
  await media.service.process(b30.id);
  assert.equal(host.addCount, 0, "ask call must not send");
  assert.equal((await host.executor.journal(videoOpId))?.state, "prepared");

  // Next ordinary wake sends video + manifest, broadcasts, mines, and reaches the public feed.
  await media.service.process(b30.id);
  assert.equal(host.addCount, 2, "1 video retry + 1 manifest add");
  posts.mine();
  await media.service.process(b30.id);
  const b30Ready = await media.repository.get(b30.id);
  assert.equal(b30Ready.state, "ready");
  assert.ok(b30Ready.videoPost?.transactionHash);
  assert.equal((await media.service.feed()).items.length, 1);
  assert.deepEqual(
    host.budgets().filter((b) => b.asset === "pin_adds"),
    [{ asset: "pin_adds", reserved: "0", spent: "2" }],
  );
  assert.deepEqual(
    host.budgets().filter((b) => b.asset === "ipfs_add_attempts"),
    [{ asset: "ipfs_add_attempts", reserved: "0", spent: "2" }],
  );
  assert.deepEqual(
    host.reservations("ipfs_add_attempts"),
    [videoOpId, manifestOpId].sort().map((reservation_id) => ({
      reservation_id,
      status: "settled",
      amount: "1",
      actual: "1",
    })),
  );
});

test("withdrawing a video while storage is being asked or during authorization never sends", { timeout: 30_000 }, async (t) => {
  const makeCase = async (requestId: string) => {
    const owner = await ownerSongFixture();
    t.after(owner.dispose);
    const { configuration: cfg, posts, ports } = owner;
    const postId = hashText(`withdraw-during-ask-${requestId}`) as `0x${string}`;
    const media = await fixture(t, {
      communityId: cfg.communityId,
      songKey: songKeyOf({
        communityId: cfg.communityId,
        chainId: 6343,
        posts: cfg.postsContract,
        postId,
      }),
      publication: { postId, manifestSha256: "0x" + "56".repeat(32) },
    });
    await media.db
      .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
      .bind(actor.accountId, owner.session.author_id, Date.now())
      .run();
    media.allowPublic();
    const bgWork: Promise<unknown>[] = [];
    (media.service.ports as { background?: (work: Promise<unknown>) => void }).background = (work) => {
      bgWork.push(work);
    };
    const host = await videoPinHost(t);
    const processed = new TextEncoder().encode(`withdraw-during-ask-bytes-${requestId}`);
    const baseRender = media.ports.processor!;
    media.ports.processor = {
      async render(...args) {
        const { facts } = await baseRender.render(...args);
        return {
          bytes: processed,
          facts: { ...facts, sha256: sha256(processed).slice(2), bytes: processed.length },
        };
      },
    };
    media.service.ports.video = {
      currentConfiguration: ports.posting.currentConfiguration,
      posting: () => ports.posting,
      reads: {
        client: posts.client,
        profile: posts.profile,
        transport: async (req) => {
          const bytes = host.pins.get(new URL(req.url).pathname.slice(6));
          return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
        },
      },
      pin: (req) => host.executor.video(req, cfg, owner.grant, async () => {}),
    };
    host.setAdd(() => { throw new Error("lost connection"); });
    const rec = await media.ready({
      purpose: "public-feed",
      publicConsent: true,
      publicationConsent: VIDEO_CONSENT,
      requestId,
    });
    assert.equal(rec.state, "publishing");
    assert.equal(host.addCount, 1);
    host.advanceMinutes(DOUBT_WAIT_MIN + 1);
    host.setAdd(undefined);
    return { owner, cfg, media, host, rec, bgWork };
  };

  // Case A: member withdraws while holdsPin is in flight; background cleanup
  // automatically sends remove, whose tombstone lands before tail.
  {
    const { owner, cfg, media, host, rec, bgWork } = await makeCase("case_a_tombstone_during_ls");
    let lsStarted!: () => void;
    let releaseLs!: () => void;
    const entered = new Promise<void>((r) => { lsStarted = r; });
    const hold = new Promise<void>((r) => { releaseLs = r; });
    t.after(() => releaseLs());
    let pausedOnce = false;
    host.setLs(async (url) => {
      if (!pausedOnce) {
        pausedOnce = true;
        lsStarted();
        await hold;
      }
      return filebasePinLs(url, []);
    });
    const opId = hashJson(videoPinScope(cfg, rec.videoPost!.postId, "video"));
    try {
      const askPromise = media.service.process(rec.id);
      await waitEntry(entered, askPromise, "case A holdsPin");
      // With ports.background set (as in production), withdraw returns immediately
      // while erasure dispatches removeVideo in the background.
      await media.service.withdraw(rec.id, actor);
      assert.equal(bgWork.length, 1);
      // Wait for the real background removal to write video_pin_removals.
      const deadline = Date.now() + 5000;
      let tombstoned = false;
      while (!tombstoned && Date.now() < deadline) {
        const db = new DatabaseSync(host.journalPath, { readOnly: true });
        try {
          tombstoned = !!db.prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?").get(opId);
        } finally {
          db.close();
        }
        if (!tombstoned) await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(tombstoned, true, "background remove must write video_pin_removals while lookup is paused");
      releaseLs();
      await askPromise;
      await Promise.allSettled(bgWork);
      assert.equal(host.addCount, 1, "withdrawal during storage lookup must never trigger a second upload");
      assert.equal((await host.executor.journal(opId))?.state, "uncertain");
      const stalePin = await videoPinRequest(
        cfg,
        publisher,
        rec.videoPost!.postId,
        "video",
        rec.videoPost!.video,
        new TextEncoder().encode("withdraw-during-ask-bytes-case_a_tombstone_during_ls"),
      );
      await assert.rejects(
        host.executor.video(stalePin, cfg, owner.grant, async () => {}),
        /video_pin_withdrawn/,
      );
      assert.equal(host.addCount, 1);
    } finally {
      releaseLs();
      host.setLs(undefined);
    }
  }

  // Case B: member withdraws in D1 while holdsPin is in flight, with automatic
  // background removal delivery held until after the lookup completes.
  {
    const { cfg, owner, media, host, rec, bgWork } = await makeCase("case_b_withdraw_before_next_wake");
    const snapshotBeforeWithdraw = await media.repository.get(rec.id);
    let lsStarted!: () => void;
    let releaseLs!: () => void;
    let releaseRemove!: () => void;
    const entered = new Promise<void>((r) => { lsStarted = r; });
    const holdLs = new Promise<void>((r) => { releaseLs = r; });
    const holdRemove = new Promise<void>((r) => { releaseRemove = r; });
    t.after(() => {
      releaseLs();
      releaseRemove();
    });
    let holdNextRemoval = true;
    media.service.ports.video!.pin = async (req) => {
      // Distinguish pin (has bytes after JSON header) vs remove (no bytes).
      const clone = new Uint8Array(await req.clone().arrayBuffer());
      const headerLen = new DataView(clone.buffer, clone.byteOffset, clone.byteLength).getUint32(0);
      const isRemove = clone.length === 4 + headerLen;
      if (isRemove && holdNextRemoval) await holdRemove;
      return host.executor.video(req, cfg, owner.grant, async () => {});
    };
    host.setLs(async (url) => {
      lsStarted();
      await holdLs;
      return filebasePinLs(url, []);
    });
    try {
      const askPromise = media.service.process(rec.id);
      await waitEntry(entered, askPromise, "case B holdsPin");
      await media.service.withdraw(rec.id, actor);
      releaseLs();
      await askPromise;
      // Call 1 only moved the row to prepared and sent nothing.
      assert.equal(host.addCount, 1, "ask call must not send even before removeVideo arrives");
      // Next wake sees withdrawn and sends nothing; even a stale publishVideo snapshot fails current().
      host.setLs(undefined);
      await media.service.process(rec.id);
      await assert.rejects(publishVideo(media.service, snapshotBeforeWithdraw), /media_state_changed/);
      assert.equal(host.addCount, 1);
      holdNextRemoval = false;
      releaseRemove();
      await Promise.all(bgWork);
      const after = await media.repository.get(rec.id);
      assert.equal(after.videoPost?.removed, true);
      assert.equal(host.addCount, 1);
    } finally {
      releaseLs();
      releaseRemove();
      host.setLs(undefined);
    }
  }

  // Case C (Findings #1 & #4): removal recorded during paused beforeAdd/beforePurchase
  // aborts right before sending (songs & videos), and expired signed video requests abort.
  {
    const h = await videoPinHost(t);
    const vBytes = new TextEncoder().encode("paused-auth-video-bytes");
    const vIntent = await preparePin(vBytes, "video/mp4");
    const vPost = hashText("paused-auth-video-post");
    const vPinReq = await videoPinRequest(videoConfig, publisher, vPost, "video", vIntent, vBytes);
    const vRemReq = await videoPinRequest(videoConfig, publisher, vPost, "video", vIntent);
    let authCalls = 0;
    let authEntered!: () => void;
    let releaseAuth!: () => void;
    const entered = new Promise<void>((r) => { authEntered = r; });
    const hold = new Promise<void>((r) => { releaseAuth = r; });
    t.after(() => releaseAuth());
    try {
      const pinPromise = h.executor.video(vPinReq, videoConfig, h.grant, async () => {
        authCalls++;
        // Call 1 is prepareExecute; Call 2 is authorizeAdd (inside fundedPin after claimPrepared).
        if (authCalls === 2) {
          authEntered();
          await hold;
        }
      });
      await waitEntry(entered, pinPromise, "video authorizeAdd");
      const removePromise = h.executor.video(vRemReq, videoConfig, h.grant, async () => {});
      const vOpId = hashJson(videoPinScope(videoConfig, vPost, "video"));
      const deadline = Date.now() + 5000;
      let tombstoned = false;
      while (!tombstoned && Date.now() < deadline) {
        const db = new DatabaseSync(h.journalPath, { readOnly: true });
        try {
          tombstoned = !!db.prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?").get(vOpId);
        } finally {
          db.close();
        }
        if (!tombstoned) await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(tombstoned, true);
      releaseAuth();
      await assert.rejects(pinPromise, /video_pin_withdrawn/);
      assert.equal(h.addCount, 0, "removal during beforePurchase must abort right before sending");
      assert.equal((await removePromise).status, 200);
      assert.equal((await h.executor.journal(vOpId))?.state, "prepared");
    } finally {
      releaseAuth();
    }

    // Same synchronous pre-send removal check for a song pin.
    const sBytes = new TextEncoder().encode("paused-auth-song-bytes");
    const sIntent = await preparePin(sBytes, "application/json");
    const sOp = hashText("paused-auth-song-op");
    const sGrant = { sha256: hashText("paused-auth-song-grant"), period: "auth-v1", maximumAdds: 1 };
    let songEntered!: () => void;
    let releaseSong!: () => void;
    const sE = new Promise<void>((r) => { songEntered = r; });
    const sH = new Promise<void>((r) => { releaseSong = r; });
    t.after(() => releaseSong());
    try {
      const songPromise = h.executor.pin(sOp, sGrant, sIntent, sBytes, "execute", async () => {
        songEntered();
        await sH;
      });
      await waitEntry(sE, songPromise, "song beforeAdd");
      const db = new DatabaseSync(h.journalPath);
      try {
        db.prepare("INSERT INTO video_pin_removals(operation_id) VALUES(?) ON CONFLICT DO NOTHING").run(sOp);
      } finally {
        db.close();
      }
      releaseSong();
      await assert.rejects(songPromise, /community_pin_removed/);
      assert.equal(h.addCount, 0, "song removal during beforeAdd must abort right before sending");
      assert.equal((await h.executor.journal(sOp))?.state, "prepared");
    } finally {
      releaseSong();
    }
  }
});

test("signed video requests expiring while queued on tail or during authorization never send", { timeout: 30_000 }, async (t) => {
  const h = await videoPinHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  try {
    // 1. Expires while waiting behind another request on tail (caught at run() entry).
    const queuedPost = hashText("queued-expiring-video-post");
    const queuedBytes = new TextEncoder().encode("queued-expiring-bytes");
    const queuedIntent = await preparePin(queuedBytes, "video/mp4");
    const queuedOpId = hashJson(videoPinScope(videoConfig, queuedPost, "video"));
    const queuedReq = await videoPinRequest(videoConfig, publisher, queuedPost, "video", queuedIntent, queuedBytes);

    // Advance 60s before signing blockerReq so blockerReq outlives queuedReq when we tick 65s more.
    t.mock.timers.tick(60_000);
    const blockerPost = hashText("queue-blocker-video-post");
    const blockerBytes = new TextEncoder().encode("queue-blocker-video-bytes");
    const blockerIntent = await preparePin(blockerBytes, "video/mp4");
    const blockerReq = await videoPinRequest(videoConfig, publisher, blockerPost, "video", blockerIntent, blockerBytes);

    let blockerEntered!: () => void;
    let releaseBlocker!: () => void;
    const bE = new Promise<void>((r) => { blockerEntered = r; });
    const bH = new Promise<void>((r) => { releaseBlocker = r; });
    t.after(() => {
      releaseBlocker();
      h.setLeaseAssert(undefined);
    });
    let queuedPurchaseCalled = false;
    let queuedRunEntered = false;
    try {
      const blockerPromise = h.executor.video(blockerReq, videoConfig, h.grant, async () => {
        blockerEntered();
        await bH;
      });
      await waitEntry(bE, blockerPromise, "queue blocker");
      // Observe queuedPromise's pre-queue assertHeld() while Date.now() is frozen at +60s
      // (60s before queuedReq expires), then advance Date right when queuedPromise gets its
      // turn in run() on tail (the first executor assertHeld() after blocker's /api/v0/add).
      let preQueueSeen!: () => void;
      const preQueueEntered = new Promise<void>((r) => { preQueueSeen = r; });
      let sawPreQueue = false;
      h.setLeaseAssert(() => {
        if (!sawPreQueue) {
          sawPreQueue = true;
          preQueueSeen();
          return;
        }
        if (h.addCount === 1 && !queuedRunEntered) {
          queuedRunEntered = true;
          t.mock.timers.tick(65_000);
        }
      });
      const queuedPromise = h.executor.video(queuedReq, videoConfig, h.grant, async () => {
        queuedPurchaseCalled = true;
      });
      const queuedReject = assert.rejects(queuedPromise, /video_pin_unauthorized/);
      await waitEntry(preQueueEntered, queuedPromise, "queued pre-queue assertHeld");
      releaseBlocker();
      assert.equal((await blockerPromise).status, 200);
      await queuedReject;
      assert.equal(queuedRunEntered, true, "queued request must expire when its turn starts in run()");
      assert.equal(queuedPurchaseCalled, false, "queued expired request must abort before prepareExecute");
      assert.equal(await h.executor.journal(queuedOpId), null);
    } finally {
      releaseBlocker();
      h.setLeaseAssert(undefined);
    }

    const addsAfterBlocker: number = h.addCount;
    // 2. Expires during paused authorizeAdd (caught by synchronous pre-send check).
    const expPost = hashText("expiring-video-request-post");
    const expBytes = new TextEncoder().encode("expiring-video-request-bytes");
    const expIntent = await preparePin(expBytes, "video/mp4");
    const expOpId = hashJson(videoPinScope(videoConfig, expPost, "video"));
    const expReq = await videoPinRequest(videoConfig, publisher, expPost, "video", expIntent, expBytes);
    let expCalls = 0;
    await assert.rejects(
      h.executor.video(expReq, videoConfig, h.grant, async () => {
        expCalls++;
        if (expCalls === 2) t.mock.timers.tick(121_000);
      }),
      /video_pin_unauthorized/,
    );
    assert.equal(expCalls, 2);
    assert.equal(h.addCount, addsAfterBlocker, "expired video request must never send");
    assert.equal((await h.executor.journal(expOpId))?.state, "prepared");
  } finally {
    t.mock.timers.reset();
  }
});

test("in-doubt video upload waits DOUBT_WAIT_MS across restart, obeys pinMissing, late arrival, withdrawal, key rotation, and hand-crafted batch-30 rows", async (t) => {
  const bytes = new TextEncoder().encode("in-doubt video fixture bytes");
  const intent = await preparePin(bytes, "video/mp4");
  const cid = intent.uri.slice(7);
  const req = (postId: string, remove = false) =>
    videoPinRequest(videoConfig, publisher, postId, "video", intent, remove ? undefined : bytes);

  // 1. Lost connection: 69m (with restart) nothing sent; 71m + bad pin/ls nothing sent;
  //    71m + pinMissing Call 1 returns 503 (no send), Call 2 sends once and returns 200.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-lost-conn");
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);

    h.advanceMinutes(DOUBT_WAIT_MIN - 1);
    await h.restart();
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1, "69 minutes: nothing is sent");

    h.advanceMinutes(2); // 71 minutes total
    for (const badLs of [
      () => new Response("unavailable", { status: 503 }),
      () => Response.json({ Keys: {} }),
      () => new Response(`{"Keys":{"${cid}":{"Type":"recursive"},`),
      () => new Response("forbidden", { status: 403 }),
    ]) {
      h.setLs(badLs);
      assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
      assert.equal(h.addCount, 1, "unavailable/cut/empty/refused list sends nothing");
    }

    h.setLs(undefined);
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal(h.addCount, 1, "71 minutes Call 1 only puts row back to prepared");
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 2, "Call 2 sends once more and confirms");
    assert.deepEqual(h.budgets(), [
      { asset: "ipfs_add_attempts", reserved: "0", spent: "1" },
      { asset: "pin_adds", reserved: "0", spent: "1" },
      { asset: "pin_bytes", reserved: "0", spent: String(bytes.length) },
    ]);
  }

  // 2. Found late: confirmed with NO second upload.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-found-late");
    h.setAdd(() => { throw new Error("lost reply after provider stored"); });
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);
    h.advanceMinutes(DOUBT_WAIT_MIN + 1);
    await h.restart();
    h.pins.set(cid, bytes);
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 1, "found late must never send a second upload");
  }

  // 3. Withdrawn meanwhile: removal always wins, nothing is sent after 71 minutes.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-withdrawn");
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    await assert.rejects(
      h.executor.video(await req(postId, true), videoConfig, h.grant, async () => {}),
      /video_pin_outcome_unknown/,
    );
    h.advanceMinutes(DOUBT_WAIT_MIN + 1);
    await h.restart();
    h.setAdd(undefined);
    await assert.rejects(
      h.executor.video(await req(postId), videoConfig, h.grant, async () => {}),
      /video_pin_withdrawn/,
    );
    assert.equal(h.addCount, 1, "withdrawn post never sends again");
    assert.equal((await h.executor.video(await req(postId, true), videoConfig, h.grant, async () => {})).status, 200);
  }

  // 4. Older generation of the key: rotated while in doubt -> stays uncertain at 71m, never sent into newer key.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-rotated-key");
    h.setAdd(() => new Response("server error", { status: 503 }));
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(await h.rotateKey(), 2);
    h.advanceMinutes(DOUBT_WAIT_MIN + 1);
    await h.restart();
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1, "older generation in-doubt upload never sends into newer key");
  }

  // 5. Hand-crafted launch rows (no pin_adds_sent table):
  //    (a) 402 with body -> 10m pause from first look, then freed in Call 1 and sent in Call 2 (even on rotated key);
  //    (b) 403 with EMPTY_BODY_SHA256 -> in doubt (70m from first look + pinMissing);
  //    (c) crashed state='running' with NULL receipt -> in doubt (70m from first look + pinMissing).
  {
    const h = await videoPinHost(t);
    const ownerKey = ownerBudgetKey(h.grant, "pin_adds");
    const seedRow = async (
      db: DatabaseSync,
      postId: string,
      state: "uncertain" | "running",
      receipt: string | null,
      rowBytes: Uint8Array,
    ) => {
      const rowIntent = await preparePin(rowBytes, "video/mp4");
      const scope = videoPinScope(videoConfig, postId, "video");
      const id = hashJson(scope);
      const pinGrant = {
        sha256: hashJson({ ...scope, role: "video-post" }),
        period: ownerKey.period,
        maximumAdds: 3,
      };
      const resHash = hashJson({ scope, intent: rowIntent });
      const reqHash = hashJson({ grant: pinGrant, intent: rowIntent });
      const existingAdds = db
        .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='pin_adds'")
        .get(ownerKey.scope, ownerKey.period) as { reserved: string } | undefined;
      if (!existingAdds) {
        db.prepare(
          "INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)",
        ).run(ownerKey.scope, h.grant.validFrom, h.grant.expiresAt, ownerLimitsDigest(h.grant));
        for (const asset of OWNER_ASSETS) {
          db.prepare(
            "INSERT INTO spending_budgets(scope,period,asset,ceiling,reserved,spent,version) VALUES(?,?,?,?,'0','0',1)",
          ).run(ownerKey.scope, ownerKey.period, asset, ownerBudgetCeiling(h.grant, asset));
        }
      }
      const curAdds = (
        db
          .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='pin_adds'")
          .get(ownerKey.scope, ownerKey.period) as { reserved: string }
      ).reserved;
      const curBytes = (
        db
          .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='pin_bytes'")
          .get(ownerKey.scope, ownerKey.period) as { reserved: string }
      ).reserved;
      db.prepare("UPDATE spending_budgets SET reserved=? WHERE scope=? AND period=? AND asset='pin_adds'").run(
        String(BigInt(curAdds) + 1n),
        ownerKey.scope,
        ownerKey.period,
      );
      db.prepare("UPDATE spending_budgets SET reserved=? WHERE scope=? AND period=? AND asset='pin_bytes'").run(
        String(BigInt(curBytes) + BigInt(rowBytes.length)),
        ownerKey.scope,
        ownerKey.period,
      );
      db.prepare(
        "INSERT INTO spending_budgets(scope,period,asset,ceiling,reserved,spent,version) VALUES(?,?,?,'3','1','0',1)",
      ).run(`release:pins:${pinGrant.sha256}`, ownerKey.period, "ipfs_add_attempts");
      db.prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      ).run(`${id}:adds`, ownerKey.scope, ownerKey.period, "pin_adds", resHash, "1");
      db.prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      ).run(`${id}:bytes`, ownerKey.scope, ownerKey.period, "pin_bytes", resHash, String(rowBytes.length));
      db.prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      ).run(id, `release:pins:${pinGrant.sha256}`, ownerKey.period, "ipfs_add_attempts", reqHash, "1");
      db.prepare(
        "INSERT INTO funded_pins(operation_id,request_hash,grant_hash,intent_json,state,provider_receipt_json,result_json,created_at) VALUES(?,?,?,?,?,?,NULL,?)",
      ).run(id, reqHash, pinGrant.sha256, canonical(rowIntent), state, receipt, Date.now() - 86_400_000);
      db.prepare("INSERT INTO pin_credentials(operation_id,generation) VALUES(?,1)").run(id);
      return {
        req: () => videoPinRequest(videoConfig, publisher, postId, "video", rowIntent, rowBytes),
      };
    };

    await h.executor.close();
    const db = new DatabaseSync(h.journalPath);
    let r402!: { req: () => Promise<Request> };
    let rEmpty403!: { req: () => Promise<Request> };
    let rCrash!: { req: () => Promise<Request> };
    try {
      db.exec("DROP TABLE IF EXISTS pin_adds_sent");
      r402 = await seedRow(
        db,
        hashText("b30-hand-402"),
        "uncertain",
        canonical({ status: 402, bodySha256: hashText("quota") }),
        new TextEncoder().encode("hand-402-video-bytes"),
      );
      rEmpty403 = await seedRow(
        db,
        hashText("b30-hand-empty-403"),
        "uncertain",
        canonical({ status: 403, bodySha256: EMPTY_BODY_SHA256 }),
        new TextEncoder().encode("hand-empty-403-video-bytes"),
      );
      rCrash = await seedRow(
        db,
        hashText("b30-hand-crash"),
        "running",
        null,
        new TextEncoder().encode("hand-crash-video-bytes"),
      );
    } finally {
      db.close();
    }
    await h.restart();

    // First look on all three: stores sent_at, sends nothing.
    assert.equal((await h.executor.video(await r402.req(), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal((await h.executor.video(await rEmpty403.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal((await h.executor.video(await rCrash.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 0);

    // At 10m: 402 frees in Call 1 and succeeds in Call 2; empty-403 and crash stay uncertain.
    h.advanceMinutes(REFUSAL_PAUSE_MIN);
    assert.equal((await h.executor.video(await r402.req(), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal(h.addCount, 0);
    assert.equal((await h.executor.video(await r402.req(), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 1);
    assert.equal((await h.executor.video(await rEmpty403.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal((await h.executor.video(await rCrash.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);

    // At 69m total: empty-403 and crash still send nothing.
    h.advanceMinutes(DOUBT_WAIT_MIN - REFUSAL_PAUSE_MIN - 1);
    await h.restart();
    assert.equal((await h.executor.video(await rEmpty403.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal((await h.executor.video(await rCrash.req(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);

    // At 71m total: Call 1 resets each to prepared (503, no send); Call 2 confirms each (200).
    h.advanceMinutes(2);
    assert.equal((await h.executor.video(await rEmpty403.req(), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal((await h.executor.video(await rCrash.req(), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal(h.addCount, 1);
    assert.equal((await h.executor.video(await rEmpty403.req(), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal((await h.executor.video(await rCrash.req(), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 3);
  }

  // 6. Hidden withdrawal manifest: lost connection -> 69m nothing -> 71m Call 1 (503) -> Call 2 (200).
  {
    const h = await videoPinHost(t);
    const hiddenBytes = new TextEncoder().encode('{"configurationRevision":1,"revision":2,"visibility":"hidden"}');
    const hiddenIntent = await preparePin(hiddenBytes, "application/json");
    const hiddenReq = () =>
      videoPinRequest(videoConfig, publisher, hashText("hidden-lost-conn"), "hidden", hiddenIntent, hiddenBytes);
    const beforeHidden = h.addCount;
    h.setAdd(() => { throw new Error("hidden line lost"); });
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, beforeHidden + 1);
    h.advanceMinutes(DOUBT_WAIT_MIN - 1);
    await h.restart();
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, beforeHidden + 1);
    h.advanceMinutes(2);
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 503);
    assert.equal(h.addCount, beforeHidden + 1);
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, beforeHidden + 2);
  }
});

test("song recovers from three 4xx refusals (with 10m pause and key rotation) to public with exact single-counted budgets", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login();

  let audioAddAttempts = 0;
  const audioRefusals = [
    () => new Response("plan full", { status: 402 }),
    () => new Response("write denied", { status: 403 }),
    () => new Response("rate limit", { status: 429 }),
  ];
  f.pinner.transport = async (request, forward) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/add") {
      const clone = request.clone();
      const file = (await clone.formData()).get("file") as File;
      if (file.type === "audio/mpeg") {
        audioAddAttempts++;
        const refuse = audioRefusals.shift();
        if (refuse) return refuse();
      }
    }
    return forward(request);
  };

  let pauseStep = 0;
  let pinnerMin = 0;
  const clearDue = (jobId: string) =>
    f.application.db
      .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
      .bind(jobId)
      .run();

  const song = await f.publish(owner, {
    deliver: async (jobId, run) => {
      await clearDue(jobId);
      await run();
      const cur = await loadJob(f.application.db, jobId);
      if (
        cur.phase === "uncertain" &&
        JSON.parse(cur.progress_json).resumePhase === "pin_audio"
      ) {
        if (audioAddAttempts === 1 && pauseStep === 0) {
          pauseStep = 1;
          // At +9m: exhaust fast checks + an ordinary delivery; nothing is sent.
          f.pinnerClock(REFUSAL_PAUSE_MIN - 1);
          for (let i = 0; i < 5; i++) {
            await clearDue(jobId);
            await run();
          }
          assert.equal(audioAddAttempts, 1, "9m after 402 refusal: nothing sent");
          pinnerMin = REFUSAL_PAUSE_MIN;
          f.pinnerClock(pinnerMin);
        } else if (audioAddAttempts === 2 && pauseStep === 1) {
          pauseStep = 2;
          // Owner replaces the read-only key with a writable generation.
          await f.rotateStorage();
          pinnerMin += REFUSAL_PAUSE_MIN;
          f.pinnerClock(pinnerMin);
        } else if (audioAddAttempts === 3 && pauseStep === 2) {
          pauseStep = 3;
          pinnerMin += REFUSAL_PAUSE_MIN;
          f.pinnerClock(pinnerMin);
        }
      }
    },
  });
  assert.equal(song.job.phase, "published");
  assert.equal(audioAddAttempts, 4, "3 refused audio uploads + 1 confirmed audio upload");
  await f.assertPublicSong(song);
  const audioOp = (await f.localPin(song.jobId, "audio"))!;
  assert.equal(audioOp.state, "confirmed");
  const audioGen = f.pinJournal((journal) => ({
    ...(journal
      .prepare("SELECT generation FROM pin_credentials WHERE operation_id=?")
      .get(audioOp.operationId) as { generation: number }),
  }));
  assert.equal(audioGen.generation, 2, "definite refusal retried with the rotated key");
  const pinAdds = f.pinJournal((journal) => ({
    ...(journal
      .prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'")
      .get() as { reserved: string; spent: string }),
  }));
  assert.deepEqual(pinAdds, { reserved: "0", spent: "3" });
});

test("launch-release (batch 30) hanging song row without a receipt recovers after DOUBT_WAIT_MS across restart to the public feed", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login();

  const deliver = async (jobId: string) => {
    await f.application.db
      .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
      .bind(jobId)
      .run();
    await communityQueue(
      { messages: [{ body: { jobId }, ack() {}, retry() {} } as Message<{ jobId: string }>] },
      f.application.env,
    );
    return loadJob(f.application.db, jobId);
  };

  // Intercept lyrics before the new pin service so the new executor never creates its journal row.
  const realPinService = f.application.env.COMMUNITY_PIN_SERVICE!;
  let lyricsPayload: unknown = null;
  f.application.env.COMMUNITY_PIN_SERVICE = {
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/owner-releases/pin" || url.pathname === "/v1/owner-releases/pin/status") {
        const wire = (await request.clone().json()) as {
          body?: { role?: string; context?: { lyrics?: unknown } };
        };
        if (wire.body?.role === "lyrics") {
          lyricsPayload = wire.body.context?.lyrics ?? null;
          throw new Error("launch-era lost connection on lyrics");
        }
      }
      return realPinService.fetch(request);
    },
  } as Fetcher;

  let songJobId = "";
  const stopOnUncertainLyrics = new Error("reached_uncertain_lyrics");
  await assert.rejects(
    f.publish(owner, {
      deliver: async (jobId, run) => {
        songJobId = jobId;
        await f.application.db
          .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
          .bind(jobId)
          .run();
        await run();
        const cur = await loadJob(f.application.db, jobId);
        if (
          cur.phase === "uncertain" &&
          JSON.parse(cur.progress_json).resumePhase === "pin_lyrics"
        )
          throw stopOnUncertainLyrics;
      },
    }),
    stopOnUncertainLyrics,
  );
  assert.ok(lyricsPayload, "captured sealed lyrics context");
  assert.equal(await f.localPin(songJobId, "lyrics"), null, "new executor never touched lyrics");

  // Hand-write batch 30's exact hanging lyrics row in pin-journal.sqlite (no pin_adds_sent table).
  const lyricsBytes = new TextEncoder().encode(canonical(lyricsPayload));
  const lyricsIntent = await preparePin(lyricsBytes, "application/json");
  const releaseKey = ownerReleaseKey(f.application.grant, songJobId);
  const lyricsOpId = pinOperationId(releaseKey, "lyrics");
  const ownerKey = ownerBudgetKey(f.application.grant, "pin_adds");
  const pinGrant = {
    sha256: releaseKey,
    period: ownerBudgetKey(f.application.grant, "songs").period,
    maximumAdds: 5,
  };
  const reservation = hashJson({ operationId: lyricsOpId, intent: lyricsIntent });
  const reqHash = hashJson({ grant: pinGrant, intent: lyricsIntent });
  f.pinJournal((journal) => {
    journal.exec("DROP TABLE IF EXISTS pin_adds_sent");
    const addRow = journal
      .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='pin_adds'")
      .get(ownerKey.scope, ownerKey.period) as { reserved: string };
    const byteRow = journal
      .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='pin_bytes'")
      .get(ownerKey.scope, ownerKey.period) as { reserved: string };
    const attemptRow = journal
      .prepare("SELECT reserved FROM spending_budgets WHERE scope=? AND period=? AND asset='ipfs_add_attempts'")
      .get(`release:pins:${releaseKey}`, pinGrant.period) as { reserved: string };
    journal
      .prepare("UPDATE spending_budgets SET reserved=?,version=version+1 WHERE scope=? AND period=? AND asset='pin_adds'")
      .run(String(BigInt(addRow.reserved) + 1n), ownerKey.scope, ownerKey.period);
    journal
      .prepare("UPDATE spending_budgets SET reserved=?,version=version+1 WHERE scope=? AND period=? AND asset='pin_bytes'")
      .run(String(BigInt(byteRow.reserved) + BigInt(lyricsBytes.length)), ownerKey.scope, ownerKey.period);
    journal
      .prepare("UPDATE spending_budgets SET reserved=?,version=version+1 WHERE scope=? AND period=? AND asset='ipfs_add_attempts'")
      .run(String(BigInt(attemptRow.reserved) + 1n), `release:pins:${releaseKey}`, pinGrant.period);
    journal
      .prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      )
      .run(`${lyricsOpId}:adds`, ownerKey.scope, ownerKey.period, "pin_adds", reservation, "1");
    journal
      .prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      )
      .run(
        `${lyricsOpId}:bytes`,
        ownerKey.scope,
        ownerKey.period,
        "pin_bytes",
        reservation,
        String(lyricsBytes.length),
      );
    journal
      .prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,actual,status) VALUES(?,?,?,?,?,?,NULL,'reserved')",
      )
      .run(lyricsOpId, `release:pins:${releaseKey}`, pinGrant.period, "ipfs_add_attempts", reqHash, "1");
    journal
      .prepare(
        "INSERT INTO funded_pins(operation_id,request_hash,grant_hash,intent_json,state,provider_receipt_json,result_json,created_at) VALUES(?,?,?,?,'uncertain',NULL,NULL,?)",
      )
      .run(lyricsOpId, reqHash, releaseKey, canonical(lyricsIntent), Date.now() - 86_400_000);
    journal.prepare("INSERT INTO pin_credentials(operation_id,generation) VALUES(?,1)").run(lyricsOpId);
  });

  // Restore pin service, record call order, and restart the upgraded local pinner.
  const lyricsCalls: Array<{ path: string; status: number }> = [];
  f.application.env.COMMUNITY_PIN_SERVICE = {
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      let isLyrics = false;
      if (url.pathname === "/v1/owner-releases/pin" || url.pathname === "/v1/owner-releases/pin/status") {
        const wire = (await request.clone().json()) as { body?: { role?: string } };
        isLyrics = wire.body?.role === "lyrics";
      }
      const response = await realPinService.fetch(request);
      if (isLyrics) lyricsCalls.push({ path: url.pathname, status: response.status });
      return response;
    },
  } as Fetcher;
  await f.restartLocalPinner!();

  let lyricsAdds = 0;
  let lsFail = false;
  f.pinner.transport = async (request, forward) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/add") {
      const clone = request.clone();
      const file = (await clone.formData()).get("file") as File;
      if (file.type === "application/json" && (await file.text()).includes("sourceText")) {
        lyricsAdds++;
      }
    }
    if (url.pathname === "/api/v0/pin/ls" && url.searchParams.has("arg") && lsFail) {
      return new Response("provider outage", { status: 503 });
    }
    return forward(request);
  };

  // First look by the new version stores sent_at and sends nothing.
  assert.equal((await deliver(songJobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 0, "first look on batch-30 song row sends nothing");

  // 69 minutes and a pinner restart: exhaust fast checks plus an ordinary delivery; nothing sent.
  f.pinnerClock(DOUBT_WAIT_MIN - 1);
  await f.restartLocalPinner!();
  for (let i = 0; i < 5; i++)
    assert.equal((await deliver(songJobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 0, "69 minutes after first look: no upload sent");

  // 71 minutes with 503 pin/ls: nothing sent.
  f.pinnerClock(DOUBT_WAIT_MIN + 1);
  lsFail = true;
  assert.equal((await deliver(songJobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 0, "71 minutes with 503 pin/ls: no upload sent");

  // 71 minutes with exact pinMissing: status call returns 404 absent (ask), pin call sends once (send),
  // and song reaches the public feed with exact single-counted budgets.
  lsFail = false;
  for (let round = 0; round < 12 && (await loadJob(f.application.db, songJobId)).phase !== "published"; round++) {
    await f.chain.mine();
    await deliver(songJobId);
  }
  assert.equal((await loadJob(f.application.db, songJobId)).phase, "published");
  assert.equal(lyricsAdds, 1, "71 minutes and missing: lyrics sent once");
  assert.deepEqual(lyricsCalls.slice(-2), [
    { path: "/v1/owner-releases/pin/status", status: 404 },
    { path: "/v1/owner-releases/pin", status: 200 },
  ]);
  const feed = await f.application.fetch("/api/feed");
  assert.equal(feed.status, 200);
  assert.equal(((await feed.json()) as { posts: unknown[] }).posts.length, 1);
  assert.equal(LATE_ADD_MS, 60 * 60_000);
  assert.equal((await f.localPin(songJobId, "lyrics"))?.state, "confirmed");
  const finalAdds = f.pinJournal((journal) => ({
    ...(journal
      .prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'")
      .get() as { reserved: string; spent: string }),
  }));
  assert.deepEqual(finalAdds, { reserved: "0", spent: "3" });
});
