// Storage refusal and in-doubt pin recovery on the Linux pin executor, songs and videos.
//
// Ways this can fail:
// - a definite 4xx refusal with a body (402, 403, 429) leaves the pin stuck
//   in uncertain instead of returning to prepared with its receipt kept;
// - 408, 5xx, lost connection, empty-body refusal, broken body or wrong 2xx
//   returns to prepared immediately and sends a second upload within LATE_ADD_MS;
// - a stale 4xx receipt from an earlier refusal leaks onto a later lost
//   connection and authorizes a duplicate upload;
// - a hanging batch-30 row with a 4xx receipt is not freed immediately, or one
//   without a 4xx receipt is freed immediately;
// - an in-doubt upload is resent before LATE_ADD_MS (59 minutes), resent when
//   pin/ls is unavailable/cut/empty-list, resent when found late, resent after
//   withdrawal, or resent after key rotation / bucket loss;
// - a restart in the middle loses the send time;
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
import { pinRefusalStatus } from "../deploy/linux/pin-refusal.ts";
import { inspectPinJournal } from "../deploy/linux/web2-pin-status.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { videoPinRequest, videoPinScope } from "../packages/community-media/video-pin.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  ownerGrantDigest,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import { communityQueue } from "../services/community-application.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { configuration, evaluator, publisher } from "./fixtures/release-admission.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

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

async function videoPinHost(t: TestContext) {
  const installationId = "fixture-storage-refusal-video";
  const host = await communityStorageHost(installationId);
  const nowSec = Math.floor(Date.now() / 1000);
  const grant = videoGrant(nowSec - 60, nowSec + 7200);
  let clockOffsetMs = 0;
  const pins = new Map<string, Uint8Array>();
  let activeToken = "video-token-1";
  const acceptedTokens = new Set<string>([activeToken]);
  let addCount = 0;
  let addOverride: ((req: Request) => Promise<Response> | Response) | undefined;
  let lsOverride: ((url: URL, req: Request) => Promise<Response> | Response) | undefined;
  const send = async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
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
  const open = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: host.lease,
      vault,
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
    vault,
    pins,
    journalPath,
    get executor() {
      return executor;
    },
    get addCount(): number {
      return addCount;
    },
    setAdd(fn: typeof addOverride) {
      addOverride = fn;
    },
    setLs(fn: typeof lsOverride) {
      lsOverride = fn;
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
      activeToken = `video-token-${(baseGeneration ?? 0) + 1}`;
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

test("Linux pin executor returns definite 4xx refusals to prepared, keeps in-doubt outcomes uncertain until LATE_ADD_MS, and frees batch-30 rows", async (t) => {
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
  const hasMeta = (op: string) => {
    const db = new DatabaseSync(h.journalPath, { readOnly: true });
    try {
      return {
        cred: !!db.prepare("SELECT 1 FROM pin_credentials WHERE operation_id=?").get(op),
        sent: !!db.prepare("SELECT 1 FROM pin_adds_sent WHERE operation_id=?").get(op),
      };
    } finally {
      db.close();
    }
  };

  // Three definite 4xx refusals with bodies (402, 403, 429) then 200 OK.
  const s1 = await sample("storage refusal unit fixture 1");
  const op1 = `0x${"1".repeat(64)}`;
  const grant = { sha256: `0x${"2".repeat(64)}`, period: "refusal-v1", maximumAdds: 1 };
  const replies: Array<() => Response> = [
    () => new Response("plan full", { status: 402 }),
    () => new Response("write denied", { status: 403 }),
    () => new Response("rate limited", { status: 429 }),
  ];
  h.setAdd(() => replies.shift()!());
  for (const expectedStatus of [402, 403, 429]) {
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "execute"),
      { state: "prepared" },
    );
    const view = await h.executor.journal(op1);
    assert.equal(view?.state, "prepared");
    assert.equal(
      pinRefusalStatus(view?.providerReceipt ? canonical(view.providerReceipt) : null),
      expectedStatus,
    );
    assert.deepEqual(hasMeta(op1), { cred: false, sent: false });
    assert.deepEqual(
      await h.executor.pin(op1, grant, s1.intent, s1.bytes, "reconcile"),
      { state: "absent" },
    );
    assert.deepEqual(readBudget(`release:pins:${grant.sha256}`), {
      reserved: "1",
      spent: "0",
    });
  }
  assert.equal(h.addCount, 3);
  h.setAdd(undefined);
  const confirmed = await h.executor.pin(op1, grant, s1.intent, s1.bytes, "execute");
  assert.equal(confirmed.state, "confirmed");
  assert.equal(h.addCount, 4);
  assert.deepEqual(readBudget(`release:pins:${grant.sha256}`), {
    reserved: "0",
    spent: "1",
  });

  // 408, 5xx, lost connection, empty-body 403, broken UTF-8 403 and wrong 2xx all stay uncertain.
  const grant2 = { sha256: `0x${"4".repeat(64)}`, period: "doubt-v1", maximumAdds: 10 };
  const uncertainCases: Array<[string, () => Response | Promise<Response>]> = [
    ["408", () => new Response("timeout", { status: 408 })],
    ["503", () => new Response("overloaded", { status: 503 })],
    ["lost", () => { throw new Error("connection lost"); }],
    ["empty-403", () => new Response(null, { status: 403 })],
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
    assert.deepEqual(
      await h.executor.pin(op, grant2, s.intent, s.bytes, "reconcile"),
      { state: "uncertain" },
      label,
    );
    assert.deepEqual(
      await h.executor.pin(op, grant2, s.intent, s.bytes, "execute"),
      { state: "uncertain" },
      label,
    );
    assert.equal(h.addCount, before + 1, `${label} must never trigger a second add within LATE_ADD_MS`);
  }

  // Empty-body 403 left no receipt and recovers after LATE_ADD_MS + pinMissing;
  // a second 503 on retry resets sent_at and waits a full new hour.
  const empty403 = savedOps.get("empty-403")!;
  const case503 = savedOps.get("503")!;
  h.advanceMinutes(61);
  await h.restart();
  h.setAdd(undefined);
  const addsBeforeEmpty = h.addCount;
  assert.equal(
    (await h.executor.pin(empty403.op, grant2, empty403.intent, empty403.bytes, "execute")).state,
    "confirmed",
  );
  assert.equal(h.addCount, addsBeforeEmpty + 1);
  h.setAdd(() => new Response("still down", { status: 503 }));
  const addsBefore503Retry = h.addCount;
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, addsBefore503Retry + 1);
  h.setAdd(undefined);
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, addsBefore503Retry + 1, "immediate second call after 503 retry sends nothing");
  h.advanceMinutes(59);
  await h.restart();
  assert.deepEqual(
    await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, addsBefore503Retry + 1, "59m after 503 retry sends nothing");
  h.advanceMinutes(2);
  assert.equal(
    (await h.executor.pin(case503.op, grant2, case503.intent, case503.bytes, "execute")).state,
    "confirmed",
  );
  assert.equal(h.addCount, addsBefore503Retry + 2);

  // A 4xx refusal followed by a lost connection must NOT leak the stale 4xx receipt.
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
    await h.executor.pin(opLeak, grant2, sLeak.intent, sLeak.bytes, "execute"),
    { state: "prepared" },
  );
  assert.deepEqual(
    await h.executor.pin(opLeak, grant2, sLeak.intent, sLeak.bytes, "execute"),
    { state: "uncertain" },
  );
  const leakedView = await h.executor.journal(opLeak);
  assert.equal(leakedView?.state, "uncertain");
  assert.equal(leakedView?.providerReceipt, null);
  assert.deepEqual(
    await h.executor.pin(opLeak, grant2, sLeak.intent, sLeak.bytes, "reconcile"),
    { state: "uncertain" },
  );
  assert.deepEqual(
    await h.executor.pin(opLeak, grant2, sLeak.intent, sLeak.bytes, "execute"),
    { state: "uncertain" },
  );
  assert.equal(h.addCount, addsBeforeLeak + 2, "stale 402 receipt must not authorize a third add");

  // Hanging batch-30 rows (no pin_adds_sent table): freed immediately with 4xx receipt, not without.
  const b30With4xx = `0x${"b".repeat(64)}`, b30Without = `0x${"c".repeat(64)}`;
  const sWith4xx = await sample("batch30 unit 402"), sWithout = await sample("batch30 unit 503");
  await h.executor.close();
  const db = new DatabaseSync(h.journalPath);
  try {
    for (const [op, s, receipt] of [
      [b30With4xx, sWith4xx, canonical({ status: 402, bodySha256: hashText("quota") })],
      [b30Without, sWithout, canonical({ status: 503, bodySha256: hashText("down") })],
    ] as const) {
      const reqHash = hashJson({ grant: grant2, intent: s.intent });
      db.prepare(
        "INSERT INTO funded_pins(operation_id,request_hash,grant_hash,intent_json,state,provider_receipt_json,result_json,created_at) VALUES(?,?,?,?,'uncertain',?,NULL,?)",
      ).run(op, reqHash, grant2.sha256, canonical(s.intent), receipt, Date.now());
      db.prepare("INSERT OR REPLACE INTO pin_credentials(operation_id,generation) VALUES(?,1)").run(op);
    }
    db.exec("DROP TABLE pin_adds_sent");
  } finally {
    db.close();
  }
  await h.restart();
  h.setAdd(undefined);
  assert.deepEqual(
    await h.executor.pin(b30With4xx, grant2, sWith4xx.intent, sWith4xx.bytes, "reconcile"),
    { state: "absent" },
  );
  assert.equal((await h.executor.journal(b30With4xx))?.state, "prepared");
  assert.deepEqual(hasMeta(b30With4xx), { cred: false, sent: false });
  assert.deepEqual(
    await h.executor.pin(b30Without, grant2, sWithout.intent, sWithout.bytes, "reconcile"),
    { state: "uncertain" },
  );
  assert.equal((await h.executor.journal(b30Without))?.state, "uncertain");
});

test("video 4xx refusals recover when room returns, keep budgets exact after three refusals, and work with offline status", async (t) => {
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

  // Three definite 4xx refusals (402, 403, 429) on the video upload.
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
  for (let i = 0; i < 2; i++) await media.service.process(rec.id);
  assert.equal(host.addCount, 3);
  const videoOpId = hashJson(
    videoPinScope(cfg, (await media.repository.get(rec.id)).videoPost!.postId, "video"),
  );
  const journalMid = await host.executor.journal(videoOpId);
  assert.equal(journalMid?.state, "prepared");
  assert.equal((journalMid?.providerReceipt as { status?: number })?.status, 429);

  // Offline status accepts prepared with a 4xx receipt, and rejects prepared with a 5xx receipt.
  await host.executor.close();
  const statusOk = await host.readOfflineStatus();
  assert.equal(statusOk.available, true);
  if (statusOk.available) assert.equal(statusOk.prepared, 1);
  const badDb = new DatabaseSync(host.journalPath);
  const savedReceipt = (
    badDb.prepare("SELECT provider_receipt_json FROM funded_pins WHERE operation_id=?").get(videoOpId) as {
      provider_receipt_json: string;
    }
  ).provider_receipt_json;
  try {
    badDb
      .prepare("UPDATE funded_pins SET provider_receipt_json=? WHERE operation_id=?")
      .run(canonical({ status: 503, bodySha256: hashText("down") }), videoOpId);
  } finally {
    badDb.close();
  }
  const statusBad = await host.readOfflineStatus();
  assert.deepEqual(statusBad, {
    available: false,
    providerPresenceChecked: false,
    reason: "journal_unavailable",
  });
  const restoreDb = new DatabaseSync(host.journalPath);
  try {
    restoreDb
      .prepare("UPDATE funded_pins SET provider_receipt_json=? WHERE operation_id=?")
      .run(savedReceipt, videoOpId);
  } finally {
    restoreDb.close();
  }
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
  const budgets = host.budgets();
  const addBudgets = budgets.filter((b) => b.asset === "pin_adds");
  const byteBudgets = budgets.filter((b) => b.asset === "pin_bytes");
  const attemptBudgets = budgets.filter((b) => b.asset === "ipfs_add_attempts");
  assert.deepEqual(addBudgets, [{ asset: "pin_adds", reserved: "0", spent: "2" }]);
  assert.equal(
    byteBudgets[0]!.spent,
    String(published.videoPost!.video.byteLength + published.videoPost!.manifest.byteLength),
  );
  assert.equal(byteBudgets[0]!.reserved, "0");
  assert.deepEqual(
    attemptBudgets,
    [
      { asset: "ipfs_add_attempts", reserved: "0", spent: "1" },
      { asset: "ipfs_add_attempts", reserved: "0", spent: "1" },
    ],
  );

  // Batch-30 hanging video row without a receipt (no pin_adds_sent table)
  // recovers after LATE_ADD_MS from the first look and reaches the public feed.
  const processed2 = new TextEncoder().encode("batch30 hanging video bytes");
  media.ports.processor = {
    async render(...args) {
      const { facts } = await baseRender.render(...args);
      return {
        bytes: processed2,
        facts: { ...facts, sha256: sha256(processed2).slice(2), bytes: processed2.length },
      };
    },
  };
  host.setAdd(() => { throw new Error("connection lost in batch 30"); });
  const b30 = await media.ready({
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
    requestId: "video_batch30_no_receipt",
  });
  assert.equal(b30.state, "publishing");
  const addsAfterB30 = host.addCount;
  // Simulate upgrading a batch-30 journal: no pin_adds_sent table, uncertain row with NULL receipt.
  await host.executor.close();
  const b30Db = new DatabaseSync(host.journalPath);
  try {
    const b30OpId = hashJson(videoPinScope(cfg, b30.videoPost!.postId, "video"));
    const b30Row = b30Db
      .prepare("SELECT state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?")
      .get(b30OpId) as { state: string; provider_receipt_json: string | null; result_json: string | null };
    assert.deepEqual({ ...b30Row }, { state: "uncertain", provider_receipt_json: null, result_json: null });
    assert.deepEqual(
      { ...(b30Db.prepare("SELECT generation FROM pin_credentials WHERE operation_id=?").get(b30OpId) as { generation: number }) },
      { generation: 1 },
    );
    b30Db.exec("DROP TABLE pin_adds_sent");
  } finally {
    b30Db.close();
  }
  await host.restart();
  host.setAdd(undefined);
  // First look by the new version stores sent_at and sends nothing.
  await media.service.process(b30.id);
  assert.equal(host.addCount, addsAfterB30);
  assert.equal((await media.repository.get(b30.id)).state, "publishing");
  // 59 minutes and a restart: still nothing sent.
  host.advanceMinutes(59);
  await host.restart();
  await media.service.process(b30.id);
  assert.equal(host.addCount, addsAfterB30);
  // 61 minutes with 503 pin/ls: still nothing sent.
  host.advanceMinutes(2);
  host.setLs(() => new Response("unavailable", { status: 503 }));
  await media.service.process(b30.id);
  assert.equal(host.addCount, addsAfterB30);
  // 61 minutes with exact pinMissing: retried once, manifest pinned, mined, public in feed.
  host.setLs(undefined);
  await media.service.process(b30.id);
  posts.mine();
  await media.service.process(b30.id);
  const b30Ready = await media.repository.get(b30.id);
  assert.equal(b30Ready.state, "ready");
  assert.ok(b30Ready.videoPost?.transactionHash);
  assert.equal((await media.service.feed()).items.length, 2);
  assert.equal(host.addCount, addsAfterB30 + 2, "1 video retry + 1 manifest add");
  assert.deepEqual(
    host.budgets().filter((b) => b.asset === "pin_adds"),
    [{ asset: "pin_adds", reserved: "0", spent: "4" }],
  );
});

test("in-doubt video upload waits LATE_ADD_MS across restart, obeys pinMissing, late arrival, withdrawal, key rotation, and batch-30 rows", async (t) => {
  const bytes = new TextEncoder().encode("in-doubt video fixture bytes");
  const intent = await preparePin(bytes, "video/mp4");
  const cid = intent.uri.slice(7);
  const req = (postId: string, remove = false) =>
    videoPinRequest(videoConfig, publisher, postId, "video", intent, remove ? undefined : bytes);

  // 1. Lost connection: 59m (with restart) nothing sent; 61m + unavailable list nothing sent; 61m + pinMissing sent once more and confirmed.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-lost-conn");
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);

    h.advanceMinutes(59);
    await h.restart();
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1, "59 minutes: nothing is sent");

    h.advanceMinutes(2); // 61 minutes total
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

    h.setLs(undefined); // returns exact Filebase 400 pinMissing
    h.setAdd(undefined); // now Filebase accepts the retry
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 2, "61 minutes and absent: sent once more");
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
    h.advanceMinutes(61);
    await h.restart();
    h.pins.set(cid, bytes);
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 1, "found late must never send a second upload");
  }

  // 3. Withdrawn meanwhile: removal always wins, nothing is sent after 61 minutes.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-withdrawn");
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    await assert.rejects(
      h.executor.video(await req(postId, true), videoConfig, h.grant, async () => {}),
      /video_pin_outcome_unknown/,
    );
    h.advanceMinutes(61);
    await h.restart();
    h.setAdd(undefined);
    await assert.rejects(
      h.executor.video(await req(postId), videoConfig, h.grant, async () => {}),
      /video_pin_withdrawn/,
    );
    assert.equal(h.addCount, 1, "withdrawn post never sends again");
    assert.equal((await h.executor.video(await req(postId, true), videoConfig, h.grant, async () => {})).status, 200);
  }

  // 4. Older generation of the key: rotated while in doubt -> stays uncertain at 61m, never sent into newer key.
  {
    const h = await videoPinHost(t);
    const postId = hashText("in-doubt-rotated-key");
    h.setAdd(() => new Response("server error", { status: 503 }));
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(await h.rotateKey(), 2);
    h.advanceMinutes(61);
    await h.restart();
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postId), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1, "older generation in-doubt upload never sends into newer key");
  }

  // 5. Batch-30 hanging row without pin_adds_sent:
  //    (a) with 4xx receipt -> freed immediately;
  //    (b) without 4xx receipt -> hour starts at first look, 59m across restart sends nothing, 61m + pinMissing sends once more.
  {
    const h = await videoPinHost(t);
    const post4xx = hashText("batch30-with-4xx");
    const postNull = hashText("batch30-without-receipt");
    h.setAdd(() => new Response("quota full", { status: 402 }));
    assert.equal((await h.executor.video(await req(post4xx), videoConfig, h.grant, async () => {})).status, 503);
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postNull), videoConfig, h.grant, async () => {})).status, 202);
    // Simulate batch-30 state on disk: both rows uncertain, pin_credentials=1, no pin_adds_sent.
    await h.executor.close();
    const db = new DatabaseSync(h.journalPath);
    try {
      const id4xx = hashJson(videoPinScope(videoConfig, post4xx, "video"));
      db.prepare("UPDATE funded_pins SET state='uncertain' WHERE operation_id=?").run(id4xx);
      db.prepare("INSERT OR REPLACE INTO pin_credentials(operation_id,generation) VALUES(?,1)").run(id4xx);
      db.exec("DELETE FROM pin_adds_sent");
    } finally {
      db.close();
    }
    await h.restart();
    h.setAdd(undefined);
    const addsBefore = h.addCount;
    // Batch-30 4xx row is freed immediately on first look.
    assert.equal((await h.executor.video(await req(post4xx), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, addsBefore + 1);
    // Batch-30 null-receipt row is NOT freed immediately; first look stores the start time.
    h.pins.delete(cid);
    assert.equal((await h.executor.video(await req(postNull), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, addsBefore + 1);
    h.advanceMinutes(59);
    await h.restart();
    assert.equal((await h.executor.video(await req(postNull), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, addsBefore + 1);
    h.advanceMinutes(2);
    assert.equal((await h.executor.video(await req(postNull), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, addsBefore + 2);
  }

  // 6. Crashed while sending (state='running', NULL receipt, no pin_adds_sent) and hidden manifest role.
  {
    const h = await videoPinHost(t);
    const postCrash = hashText("batch30-crash-running");
    h.setAdd(() => { throw new Error("lost connection"); });
    assert.equal((await h.executor.video(await req(postCrash), videoConfig, h.grant, async () => {})).status, 202);
    await h.executor.close();
    const db = new DatabaseSync(h.journalPath);
    try {
      const idCrash = hashJson(videoPinScope(videoConfig, postCrash, "video"));
      db.prepare("UPDATE funded_pins SET state='running',provider_receipt_json=NULL WHERE operation_id=?").run(idCrash);
      db.exec("DROP TABLE pin_adds_sent");
    } finally {
      db.close();
    }
    await h.restart();
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await req(postCrash), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);
    h.advanceMinutes(59);
    await h.restart();
    assert.equal((await h.executor.video(await req(postCrash), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, 1);
    h.advanceMinutes(2);
    assert.equal((await h.executor.video(await req(postCrash), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, 2);

    // Hidden withdrawal manifest: lost connection -> 59m nothing -> 61m + pinMissing -> 200 in same window.
    const hiddenBytes = new TextEncoder().encode('{"configurationRevision":1,"revision":2,"visibility":"hidden"}');
    const hiddenIntent = await preparePin(hiddenBytes, "application/json");
    const hiddenReq = () =>
      videoPinRequest(videoConfig, publisher, hashText("hidden-lost-conn"), "hidden", hiddenIntent, hiddenBytes);
    const beforeHidden = h.addCount;
    h.setAdd(() => { throw new Error("hidden line lost"); });
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, beforeHidden + 1);
    h.advanceMinutes(59);
    await h.restart();
    h.setAdd(undefined);
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 202);
    assert.equal(h.addCount, beforeHidden + 1);
    h.advanceMinutes(2);
    assert.equal((await h.executor.video(await hiddenReq(), videoConfig, h.grant, async () => {})).status, 200);
    assert.equal(h.addCount, beforeHidden + 2);
  }
});

test("song recovers from three 4xx refusals (and key rotation) to public, and a lost-connection song waits LATE_ADD_MS across restart before retrying once", { timeout: 300_000 }, async (t) => {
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

  // Part 1: Three 4xx refusals on the audio file (402, 403 read-only key, 429),
  // then owner rotates to a writable key and room returns -> song becomes public
  // with budgets counted exactly once.
  let audioAddAttempts = 0;
  let audioCid = "";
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
        const bytes = new Uint8Array(await file.arrayBuffer());
        audioCid = (await preparePin(bytes, "audio/mpeg")).uri.slice(7);
        const refuse = audioRefusals.shift();
        if (refuse) return refuse();
      }
    }
    return forward(request);
  };

  let song1JobId = "";
  let rotated = false;
  const song1 = await f.publish(owner, {
    deliver: async (jobId, run) => {
      song1JobId = jobId;
      await f.application.db
        .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
        .bind(jobId)
        .run();
      if (!rotated && audioAddAttempts === 2) {
        rotated = true;
        // Owner replaces the read-only key with a writable generation.
        await f.rotateStorage();
      }
      await run();
    },
  });
  assert.equal(song1.job.phase, "published");
  assert.equal(audioAddAttempts, 4, "3 refused audio uploads + 1 confirmed audio upload");
  assert.ok(audioCid.length > 0);
  await f.assertPublicSong(song1);
  // Verify exact single-counted pin budgets for all three roles of song1.
  const song1Budgets = f.pinJournal((journal) =>
    journal
      .prepare(
        "SELECT asset,reserved,spent FROM spending_budgets WHERE asset IN ('pin_adds','pin_bytes') ORDER BY asset",
      )
      .all() as Array<{ asset: string; reserved: string; spent: string }>,
  );
  assert.equal(song1Budgets.find((b) => b.asset === "pin_adds")?.spent, "3");
  assert.equal(song1Budgets.find((b) => b.asset === "pin_adds")?.reserved, "0");
  assert.equal(song1Budgets.find((b) => b.asset === "pin_bytes")?.reserved, "0");

  // Part 2: Song 2 loses connection on its lyrics upload (unique per postId, never cached).
  // 59m + restart sends nothing; 61m + unavailable pin/ls sends nothing; 61m + pinMissing sends once more and publishes.
  let lyricsAdds = 0;
  let dropLyrics = true;
  let lsFail = false;
  f.pinner.transport = async (request, forward) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/add") {
      const clone = request.clone();
      const file = (await clone.formData()).get("file") as File;
      if (file.type === "application/json") {
        const text = await file.text();
        if (text.includes("sourceText")) {
          lyricsAdds++;
          if (dropLyrics) {
            dropLyrics = false;
            throw new Error("connection lost during lyrics upload");
          }
        }
      }
    }
    if (url.pathname === "/api/v0/pin/ls" && url.searchParams.has("arg") && lsFail) {
      return new Response("provider outage", { status: 503 });
    }
    return forward(request);
  };

  let song2JobId = "";
  const stopOnUncertainLyrics = new Error("reached_uncertain_lyrics");
  await assert.rejects(
    f.publish(owner, {
      deliver: async (jobId, run) => {
        song2JobId = jobId;
        await f.application.db
          .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
          .bind(jobId)
          .run();
        await run();
        const cur = await loadJob(f.application.db, jobId);
        if (
          cur.phase === "uncertain" &&
          JSON.parse(cur.progress_json).resumePhase === "pin_lyrics" &&
          lyricsAdds === 1
        )
          throw stopOnUncertainLyrics;
      },
    }),
    stopOnUncertainLyrics,
  );
  assert.equal(lyricsAdds, 1);

  // Convert pin-journal.sqlite to a batch-30 journal without pin_adds_sent and
  // verify the hanging uncertain lyrics row has NULL receipt.
  const song2Lyrics = await f.localPin(song2JobId, "lyrics");
  assert.equal(song2Lyrics?.state, "uncertain");
  assert.equal(song2Lyrics?.providerReceipt, null);
  f.pinJournal((journal) => {
    assert.deepEqual(
      { ...(journal.prepare("SELECT generation FROM pin_credentials WHERE operation_id=?").get(song2Lyrics!.operationId) as { generation: number }) },
      { generation: 2 },
    );
    journal.exec("DROP TABLE pin_adds_sent");
  });
  await f.restartLocalPinner!();
  // First look by the new version records sent_at and sends nothing.
  assert.equal((await deliver(song2JobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 1, "first look on batch-30 row without receipt sends nothing");

  // 59 minutes and a pinner restart: exhaust fast status checks plus an
  // ordinary cron delivery; nothing is sent.
  f.pinnerClock(59);
  await f.restartLocalPinner!();
  for (let i = 0; i < 5; i++)
    assert.equal((await deliver(song2JobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 1, "59 minutes after first look: no second upload");

  // 61 minutes with unavailable pin/ls (on an ordinary cron delivery): nothing is sent.
  f.pinnerClock(61);
  lsFail = true;
  assert.equal((await deliver(song2JobId)).phase, "uncertain");
  assert.equal(lyricsAdds, 1, "61 minutes with 503 pin/ls: no second upload");

  // 61 minutes with exact pinMissing: lyrics is resent once and song becomes public.
  lsFail = false;
  for (let round = 0; round < 12 && (await loadJob(f.application.db, song2JobId)).phase !== "published"; round++) {
    await f.chain.mine();
    await deliver(song2JobId);
  }
  const finished2 = await loadJob(f.application.db, song2JobId);
  assert.equal(finished2.phase, "published");
  assert.equal(lyricsAdds, 2, "61 minutes and missing: lyrics sent once more");
  const feed = await f.application.fetch("/api/feed");
  assert.equal(feed.status, 200);
  assert.equal(((await feed.json()) as { posts: unknown[] }).posts.length, 2);
  assert.notEqual(song1JobId, song2JobId);
  assert.equal(LATE_ADD_MS, 60 * 60_000);
  assert.equal((await f.localPin(song1JobId, "audio"))?.state, "confirmed");
  assert.equal((await f.localPin(song2JobId, "lyrics"))?.state, "confirmed");

  // Part 3: Hanging batch-30 song row WITH a 4xx receipt is freed immediately
  // (no 1-hour wait) and becomes public with exact single-counted budgets.
  f.pinnerClock(0);
  let song3LyricsAdds = 0;
  let blockSong3Lyrics = true;
  f.pinner.transport = async (request, forward) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/add") {
      const clone = request.clone();
      const file = (await clone.formData()).get("file") as File;
      if (file.type === "application/json" && (await file.text()).includes("sourceText")) {
        song3LyricsAdds++;
        if (blockSong3Lyrics) return new Response("plan limit reached", { status: 402 });
      }
    }
    return forward(request);
  };
  let song3JobId = "";
  const stopOnSong3Refusal = new Error("reached_song3_refusal");
  await assert.rejects(
    f.publish(owner, {
      deliver: async (jobId, run) => {
        song3JobId = jobId;
        await f.application.db
          .prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?")
          .bind(jobId)
          .run();
        await run();
        const cur = await loadJob(f.application.db, jobId);
        if (
          cur.phase === "uncertain" &&
          JSON.parse(cur.progress_json).resumePhase === "pin_lyrics" &&
          song3LyricsAdds >= 1
        )
          throw stopOnSong3Refusal;
      },
    }),
    stopOnSong3Refusal,
  );
  const addsBeforeFree = song3LyricsAdds;
  const song3Lyrics = await f.localPin(song3JobId, "lyrics");
  assert.equal(song3Lyrics?.state, "prepared");
  assert.equal((song3Lyrics?.providerReceipt as { status?: number })?.status, 402);
  const song3LyricsOp = song3Lyrics!.operationId;
  // Rewrite row into batch-30 hanging state (uncertain + 402 receipt + gen 2, no pin_adds_sent).
  f.pinJournal((journal) => {
    journal.prepare("UPDATE funded_pins SET state='uncertain' WHERE operation_id=?").run(song3LyricsOp);
    journal.prepare("INSERT OR REPLACE INTO pin_credentials(operation_id,generation) VALUES(?,2)").run(song3LyricsOp);
    journal.exec("DROP TABLE pin_adds_sent");
  });
  await f.restartLocalPinner!();
  blockSong3Lyrics = false;
  // Without advancing the clock, the 402 receipt frees the hanging row immediately.
  for (let round = 0; round < 16 && (await loadJob(f.application.db, song3JobId)).phase !== "published"; round++) {
    await f.chain.mine();
    await deliver(song3JobId);
  }
  assert.equal((await loadJob(f.application.db, song3JobId)).phase, "published");
  assert.equal(song3LyricsAdds, addsBeforeFree + 1, "batch-30 4xx row freed immediately without waiting an hour");
  const finalFeed = await f.application.fetch("/api/feed");
  assert.equal(finalFeed.status, 200);
  assert.equal(((await finalFeed.json()) as { posts: unknown[] }).posts.length, 3);
  const finalAdds = f.pinJournal((journal) => ({
    ...(journal
      .prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'")
      .get() as { reserved: string; spent: string }),
  }));
  assert.deepEqual(finalAdds, { reserved: "0", spent: "9" });
});
