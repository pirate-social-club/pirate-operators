import assert from "node:assert/strict";
import {
  encodeDeployData, erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode, getAddress, hashTypedData,
} from "viem";
import { dirname, join } from "node:path";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { backup, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import {
  videoPinRequest,
  videoPinScope,
} from "../packages/community-media/video-pin.ts";
import { signServiceRequest, type ManagedPairing } from "../packages/moderation/pairing.ts";
import { pinOperationId } from "../packages/release/artifacts.ts";
import {
  ownerGrantDigest,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import { ownerReleaseKey } from "../packages/release/owner-release.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { MEDIA_BUCKETS_FILE } from "../deploy/linux/community-media-storage.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { communityReleaseService, type CommunityReleaseInputs } from "../deploy/linux/community-release-service.ts";
import { LATE_ADD_MS } from "../deploy/linux/community-video-pins.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { filebaseMissing, filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { largeBucket } from "./fixtures/large-bucket.ts";
import {
  configuration,
  publisher,
  evaluator,
} from "./fixtures/release-admission.ts";

const policy = {
  version: CATALOG_OWNER_POLICY_VERSION,
  sha256: CATALOG_OWNER_POLICY_HASH,
};
const config = {
  ...configuration,
  schema: "pirate.community-config/4" as const,
  chainId: 6343 as const,
  installationId: hashText("video-install"),
  communityKey: hashText("video-key"),
  policies: { ...configuration.policies, admission: policy },
};
const installationId = "fixture-video-pin-recovery";
const post = hashText("post");
const second = hashText("other-post");
const bytes = new TextEncoder().encode("processed fixture");
const intent = await preparePin(bytes, "video/mp4");
const cid = intent.uri.slice(7);
const ownerWallet = evaluator.address.toLowerCase() as `0x${string}`;
function windowGrant(validFrom: number, expiresAt: number): OwnerBudgetGrant {
  const grant: OwnerBudgetGrant = {
    schema: "pirate.owner-publishing-grant/1",
    sha256: "",
    communityId: config.communityId,
    communityOrigin: config.app.origin,
    ownerWallet,
    policy,
    destination: {
      chainId: 6343,
      postsContract: config.postsContract,
      publisher: config.publisher,
    },
    validFrom,
    expiresAt,
    limits: {
      songs: 2,
      pinAdds: 6,
      pinBytes: "2000",
      recognitionRequests: 2,
      postFeeWei: "1",
    },
  };
  grant.sha256 = ownerGrantDigest(grant);
  return grant;
}
const request = (id: string, remove = false) =>
  videoPinRequest(
    config,
    publisher,
    id,
    "video",
    intent,
    remove ? undefined : bytes,
  );
const missing = (key = cid) => filebaseMissing(key);

// Only the storage provider and gateways are simulated. Reopen the same
// SQLite journal and encrypted fixture vault across interrupted calls.
async function setup(t: TestContext, content = bytes, token = "offline-fixture") {
  const cid = (
    content === bytes ? intent : await preparePin(content, "application/json")
  ).uri.slice(7);
  const host = await communityStorageHost(installationId);
  const now = Math.floor(Date.now() / 1000);
  const grant = windowGrant(now - 60, now + 60);
  const provider = {
    retained: false,
    corrupt: false,
    reads: 0,
    lookups: 0,
    adds: 0,
    removals: 0,
    offline: false,
    kept: [] as string[],
    elsewhere: "",
    accepted: token,
    asked: [] as string[],
    loseAdd: false,
    loseRemove: false,
    list: undefined as undefined | (() => Response),
    remove: undefined as undefined | (() => Response | Promise<Response>),
  };
  const send = async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/api/v0/add") {
      provider.adds++;
      provider.retained = true;
      if (provider.loseAdd) throw Error("lost add");
      return Response.json({ Hash: cid });
    }
    if (url.pathname === "/api/v0/pin/ls") {
      if (url.searchParams.has("arg")) {
        provider.lookups++;
        provider.asked.push(req.headers.get("authorization")!.slice("Bearer ".length));
        if (req.headers.get("authorization") === "Bearer wrong-bucket") {
          return filebasePinLs(url, [provider.elsewhere]);
        }
        if (req.headers.get("authorization") !== "Bearer " + provider.accepted)
          return new Response(null, { status: 403 });
      }
      if (provider.offline) return new Response(null, { status: 503 });
      if (url.searchParams.has("arg") && provider.list) return provider.list();
      return filebasePinLs(url, [...(provider.retained ? [cid] : []), ...provider.kept]);
    }
    if (url.pathname === "/api/v0/pin/rm") {
      assert.equal(url.searchParams.get("arg"), cid);
      if (req.headers.get("authorization") !== "Bearer " + provider.accepted) return new Response(null, { status: 403 });
      provider.removals++;
      if (provider.remove) return provider.remove();
      provider.retained = false;
      if (provider.loseRemove) throw Error("lost remove");
      return Response.json({ Pins: [cid] });
    }
    assert.equal(url.pathname, "/ipfs/" + cid);
    provider.reads++;
    return new Response(provider.corrupt ? new Uint8Array(content.length) : content);
  };
  const { lease, channel } = host;
  const vault = await openCommunityMediaVault({
    stateRoot: join(host.root, "pins"),
    lease,
    channel,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send,
  });
  await vault.checkAndSave({
    requestId: crypto.randomUUID().replaceAll("-", ""),
    token,
    baseGeneration: null,
  });
  const stateRoot = join(host.root, "pins");
  const journalPath = join(
    stateRoot,
    "community-pin-journal",
    "pin-journal.sqlite",
  );
  const open = () =>
    openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
  let pins = await open();
  t.after(async () => {
    await pins.close();
    await host.close();
  });
  return {
    grant,
    provider,
    get pins() {
      return pins;
    },
    async restart() {
      await pins.close();
      pins = await open();
    },
    async run(
      id = post,
      remove = false,
      budget = grant,
      authorize = async () => {},
    ) {
      return pins.video(await request(id, remove), config, budget, authorize);
    },
    async hidden(budget = grant, authorize = async () => {}, body = content) {
      const expected = await preparePin(body, "application/json");
      const req = await videoPinRequest(
        config,
        publisher,
        post,
        "hidden",
        expected,
        body,
      );
      return pins.video(req, config, budget, authorize);
    },
    async state(id = post) {
      return (await pins.journal(hashJson(videoPinScope(config, id, "video"))))
        ?.state;
    },
    journalPath,
    lease, channel, send, vault,
    reservations(budgets = false) {
      const db = new DatabaseSync(journalPath, { readOnly: true });
      try {
        return db
          .prepare(
            budgets
              ? "SELECT period,asset,reserved,spent FROM spending_budgets WHERE asset IN ('pin_adds','pin_bytes','ipfs_add_attempts') ORDER BY period,asset"
              : "SELECT period,asset,status,amount,actual FROM spending_reservations ORDER BY asset",
          )
          .all();
      } finally {
        db.close();
      }
    },
  };
}

/** The site of `f` comes back from its copy on a new server, without its tokens. */
async function comeBack(t: TestContext, f: Awaited<ReturnType<typeof setup>>, replaced: boolean) {
  const root = dirname(dirname(dirname(f.journalPath))), at = (...path: string[]) => join(root, "return", ...path);
  for (const path of ["opened/state/wizard/community-pin-journal", "opened/state/wizard/web2-configuration-pins", "opened/keys", "opened/setup/public",
    "state/maintenance", "state/data", "state/plans", "state/wizard", "state/service", "keys", "setup/public"])
    await mkdir(at(path), { recursive: true, mode: 0o700 });
  const live = new DatabaseSync(f.journalPath, { readOnly: true }), journal = at("opened/state/wizard/community-pin-journal/pin-journal.sqlite");
  await backup(live, journal);
  live.close();
  const [kept, gone] = await Promise.all(["kept", "gone"].map(async (name) => preparePin(new TextEncoder().encode(name), "application/json")));
  f.provider.kept = [kept!.uri.slice(7)];
  f.provider.elsewhere = gone!.uri.slice(7);
  const copied = new DatabaseSync(journal);
  copied.exec("PRAGMA journal_mode=DELETE"); // As the copy does.
  const stored = (id: string, pin: typeof kept) => copied.prepare("INSERT OR IGNORE INTO funded_pins VALUES(?,'r','g',?,'confirmed',NULL,NULL,1)").run(id, JSON.stringify(pin));
  stored("gone", gone);
  copied.exec("INSERT OR IGNORE INTO video_pin_removals VALUES('gone',1)");
  if (!replaced) stored("kept", kept);
  copied.close();
  if (replaced) {
    const setupPins = new DatabaseSync(at("opened/state/wizard/web2-configuration-pins/configuration-pins.sqlite"));
    setupPins.exec("CREATE TABLE setup_pins(operation_id TEXT, uri TEXT, generation INTEGER, state TEXT, created_at INTEGER)");
    const row = setupPins.prepare("INSERT INTO setup_pins VALUES(?,?,?,?,1)");
    row.run("prepared", gone!.uri, null, "prepared");
    row.run("confirmed", kept!.uri, 3, "confirmed");
    setupPins.close();
  }
  await writeFile(at("opened/state/wizard/web2-wizard-original.json"), JSON.stringify({ schema: "pirate.web2-wizard-original/1", revision: 1,
    phase: "running", enrollment: { operations: [{ kind: "registration", state: "consumed" }] } }), { mode: 0o600 });
  await writeFile(at("opened/setup/public/identities.json"), "{}", { mode: 0o600 });
  await placeCommunityReturn({ opened: at("opened"), copySha256: "a".repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") });

  const { lease, channel, send } = f, stateRoot = at("state/wizard");
  const vault = await openCommunityMediaVault({ stateRoot, lease, channel, keyRef: "community-media", keyGeneration: 1, installationId, send });
  const pins = await openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
  t.after(() => pins.close());
  const run = async (remove = false) => pins.video(await request(post, remove), config, f.grant, async () => {});
  return { vault, pins, run, stateRoot };
}
const save = (vault: Awaited<ReturnType<typeof setup>>["vault"], token: string, baseGeneration: number | null, oldStorageGone?: boolean) =>
  vault.checkAndSave({ requestId: crypto.randomUUID().replaceAll("-", ""), token, baseGeneration, ...(oldStorageGone ? { oldStorageGone } : {}) });

// Ways to fail: the new server has no token of the old number, so a file that was
// half sent and one that must go wait for ever; the old number means a later token
// of the new server; a file is sent and paid for twice; a site that never replaced
// its token starts at another number and loses its files; a token of another bucket
// is saved as the first one, or found right by a file that the lost site had removed.
for (const replaced of [true, false])
  test(`after a return ${replaced ? "the first new token stands in for the replaced ones of" : "the only token has the same number as on"} the lost server`, async (t) => {
    const f = await setup(t);
    if (replaced) await save(f.vault, "offline-fixture", 1);
    f.provider.loseAdd = true;
    assert.equal((await f.run()).status, 202);

    const { vault, run } = await comeBack(t, f, replaced);
    const first = replaced ? 4 : 1;
    if (replaced) await assert.rejects(run(), /media_storage_credential_missing/);
    assert.deepEqual(await save(vault, "wrong-bucket", null), { state: "other-bucket" });
    assert.equal(await vault.activeGeneration(), null);
    assert.deepEqual(await save(vault, "offline-fixture", null), { state: "saved", generation: first, recovered: false });
    // The provider refuses this one for the files of the community.
    assert.deepEqual(await save(vault, "another-bucket", first), { state: "saved", generation: first + 1, recovered: false });
    assert.equal((await run()).status, 200);
    assert.deepEqual(await (await run(true)).json(), { removed: true });
    assert.deepEqual([f.provider.adds, f.provider.removals, f.provider.retained], [1, 1, false]);
  });

// Ways to fail: the word of the owner is taken although the token sees the files; the
// new token gets the number of an old one, so the new bucket is asked to remove an old
// file; the removal waits for ever, or is noted as if the file were gone; the owner
// never reads which file stays; a restart forgets the choice; after a second return
// a token gets the number that was given up.
test("an owner without the old bucket goes on with another one, and a removal there ends as impossible", async (t) => {
  const f = await setup(t);
  assert.equal((await f.run()).status, 200);
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  const { vault, pins, run, stateRoot } = await comeBack(t, f, false);
  assert.deepEqual(await save(vault, "wrong-bucket", null), { state: "other-bucket" });
  assert.equal(await vault.activeGeneration(), null);
  const requestId = "a".repeat(32), asked = { requestId, token: "wrong-bucket", baseGeneration: null, oldStorageGone: true };
  const left = { state: "saved", generation: 2, notRemoved: [intent.uri] };
  assert.deepEqual(await vault.checkAndSave(asked), { ...left, recovered: false });
  assert.deepEqual(await vault.checkAndSave(asked), { ...left, recovered: true }, "the reply was lost");
  assert.deepEqual(await vault.reconcile({ requestId }), left);

  const before = [f.provider.lookups, f.provider.removals];
  assert.deepEqual(await (await run(true)).json(), { removed: true });
  assert.deepEqual([f.provider.lookups, f.provider.removals], before, "the new bucket is not asked");
  const journal = new DatabaseSync(join(stateRoot, "community-pin-journal/pin-journal.sqlite"), { readOnly: true });
  t.after(() => journal.close());
  assert.equal(journal.prepare(`SELECT count(*) AS n FROM pin_removals_impossible i JOIN video_pin_removals r
    ON r.operation_id=i.operation_id AND r.completed=1`).get()!.n, 1);
  await pins.close();
  const again = await openCommunityMediaVault({ stateRoot, lease: f.lease, channel: f.channel, keyRef: "community-media", keyGeneration: 1, installationId, send: f.send });
  assert.equal(await again.goneThrough(), 1);
  await assert.rejects(again.useToken(async () => {}, 1), /media_storage_bucket_gone/);

  // Lost once more, before the new bucket had a file. Number 1 stays given up.
  await (await openCommunityPinExecutor({ stateRoot, lease: f.lease, vault: again, installationId, send: f.send })).close();
  const second = await comeBack(t, { ...f, journalPath: join(stateRoot, "community-pin-journal/pin-journal.sqlite") }, false);
  assert.deepEqual(await save(second.vault, "offline-fixture", null), { state: "saved", generation: 3, recovered: false });
});

// Ways to fail: the second bucket, which says nothing about the file, is asked for it.
// Its "not pinned" is noted as removed, or a file of the same content is removed there.
for (const retained of [true, false])
  test(`after a second return a file of the first bucket is asked of no other: ${retained ? "with" : "without"} the same content there`, async (t) => {
    const f = await setup(t);
    assert.equal((await f.run()).status, 200);
    f.provider.offline = true;
    await assert.rejects(f.run(post, true));
    f.provider.offline = false;
    const first = await comeBack(t, f, false);
    assert.equal((await save(first.vault, "wrong-bucket", null, true)).state, "saved");
    await first.pins.close();
    // The next start notes the choice, before the site is lost once more.
    await (await openCommunityPinExecutor({ stateRoot: first.stateRoot, lease: f.lease, vault: first.vault, installationId, send: f.send })).close();
    const journalPath = join(first.stateRoot, "community-pin-journal/pin-journal.sqlite"),
      second = await comeBack(t, { ...f, journalPath }, false);
    assert.equal((await save(second.vault, "offline-fixture", null)).state, "saved");
    assert.equal(await second.vault.goneThrough(), 0);
    f.provider.retained = retained;
    const before = [f.provider.lookups, f.provider.removals];
    assert.deepEqual(await (await second.run(true)).json(), { removed: true });
    assert.deepEqual([f.provider.lookups, f.provider.removals, f.provider.retained], [...before, retained]);
    const journal = new DatabaseSync(join(second.stateRoot, "community-pin-journal/pin-journal.sqlite"), { readOnly: true });
    t.after(() => journal.close());
    assert.equal(journal.prepare("SELECT count(*) AS n FROM pin_removals_impossible").get()!.n, 1);
  });

test("after a multi-storage return, removing an older file absent from the connected bucket stays pending instead of reporting success", async (t) => {
  const f = await setup(t);
  // Pin in bucket A (gen 1), then switch to bucket B (gen 2) so last > 1 in the copy.
  assert.equal((await f.run()).status, 200);
  await save(f.vault, "offline-fixture", 1);
  // Record an unattempted pending removal (completed=0, no attempt row) for a gen-2 file in bucket B
  // so placeCommunityReturn keeps unattempted pending removals as bucket evidence.
  const pending = await preparePin(new TextEncoder().encode("pending-removal-file"), "application/json");
  const preCopy = new DatabaseSync(f.journalPath);
  preCopy.prepare("INSERT INTO funded_pins VALUES('pending-rm','r','g',?,'confirmed',NULL,NULL,?)").run(JSON.stringify(pending), Date.now() + 10_000);
  preCopy.prepare("INSERT INTO pin_credentials VALUES('pending-rm',2)").run();
  preCopy.prepare("INSERT INTO video_pin_removals VALUES('pending-rm',0)").run();
  preCopy.close();

  // Bucket B holds its own file (`pending`) and does NOT hold the gen-1 post (`retained=false`).
  const ret = await comeBack(t, f, true);
  f.provider.kept.push(pending.uri.slice(7));
  const returnedTokens = JSON.parse(
    await readFile(join(ret.stateRoot, "community-media-vault/returned-tokens.json"), "utf8"),
  ) as { last: number; roots?: string[] };
  assert.ok(returnedTokens.last > 1, "multi-generation site must record last > 1");
  assert.ok(
    returnedTokens.roots?.includes(pending.uri.slice(7)),
    "unattempted pending removal must remain eligible as bucket evidence",
  );
  f.provider.retained = false;
  assert.equal((await save(ret.vault, "offline-fixture", null)).state, "saved");

  // With the file absent from the connected bucket, removal MUST NOT report success!
  await assert.rejects(ret.run(true), /video_pin_outcome_unknown/);
  const db = new DatabaseSync(join(ret.stateRoot, "community-pin-journal/pin-journal.sqlite"), { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT completed FROM video_pin_removals WHERE operation_id=?").get(hashJson(videoPinScope(config, post, "video")))?.completed,
      0,
    );
  } finally {
    db.close();
  }

  // Only once the file is actually found in the connected bucket does removal succeed.
  f.provider.retained = true;
  assert.deepEqual(await (await ret.run(true)).json(), { removed: true });
});

test("bucket names survive copies and returns, bind removals to their own bucket, and fall back when unknown", async (t) => {
  const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
  const tokenA1 = b64("ak1:as1:bucket-a");
  const tokenA2 = b64("ak2:as2:bucket-a");
  const tokenA3 = b64("ak3:as3:bucket-a");
  const tokenB1 = b64("bk1:bs1:bucket-b");
  const tokenB2 = b64("bk2:bs2:bucket-b");
  const tokenC1 = b64("ck1:cs1:bucket-c");

  const makeMultiBucketSend = () => {
    const bucketA = new Map<string, Uint8Array>();
    const bucketB = new Map<string, Uint8Array>();
    const bucketC = new Map<string, Uint8Array>();
    const tokens = new Map<string, Map<string, Uint8Array>>([
      [tokenA1, bucketA], [tokenA2, bucketA], [tokenA3, bucketA],
      [tokenB1, bucketB], [tokenB2, bucketB],
      [tokenC1, bucketC],
    ]);
    const lsBuckets: string[] = [];
    const rmBuckets: string[] = [];
    let failRmOn: string | undefined;
    let loseRmOn: string | undefined;
    let loseAddOn: string | undefined;
    const send = async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/ipfs/")) {
        const key = url.pathname.slice(6);
        const data = bucketA.get(key) ?? bucketB.get(key) ?? bucketC.get(key);
        return data ? new Response(data.slice()) : new Response("missing", { status: 404 });
      }
      const auth = req.headers.get("authorization")?.slice("Bearer ".length) ?? "";
      const bucket = tokens.get(auth);
      if (!bucket) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      const name = bucket === bucketA ? "bucket-a" : bucket === bucketB ? "bucket-b" : "bucket-c";
      if (url.pathname === "/api/v0/add") {
        if (loseAddOn === name) throw new Error("lost add reply");
        const raw = new Uint8Array(await ((await req.formData()).get("file") as File).arrayBuffer());
        const pinned = await preparePin(raw, raw.length > 0 ? "video/mp4" : "application/json");
        const hash = pinned.uri.slice(7);
        bucket.set(hash, raw);
        return Response.json({ Hash: hash });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (url.searchParams.has("arg")) lsBuckets.push(name);
        return filebasePinLs(url, bucket.keys());
      }
      if (url.pathname === "/api/v0/pin/rm") {
        const target = url.searchParams.get("arg")!;
        rmBuckets.push(name);
        if (failRmOn === name) return new Response(JSON.stringify({ error: "refused" }), { status: 503 });
        bucket.delete(target);
        if (loseRmOn === name) throw new Error("lost remove reply");
        return Response.json({ Pins: [target] });
      }
      throw new Error(`unexpected ${url.pathname}`);
    };
    return {
      bucketA, bucketB, bucketC, lsBuckets, rmBuckets,
      revoke: (tok: string) => tokens.delete(tok),
      setFailRmOn: (name: string | undefined) => { failRmOn = name; },
      setLoseRmOn: (name: string | undefined) => { loseRmOn = name; },
      setLoseAddOn: (name: string | undefined) => { loseAddOn = name; },
      send,
    };
  };

  let clockOffsetMs = 0;
  const now = () => Date.now() + clockOffsetMs;
  const serviceOrigin = "https://release.example";
  const pairing: ManagedPairing = {
    schema: "pirate.managed-pairing/2",
    chainId: 6343,
    communityId: config.communityId,
    communityKey: config.communityKey,
    installationId: config.installationId,
    directory: config.directory,
    controller: config.controller,
    communityOrigin: config.app.origin,
    serviceOrigin,
    enabled: true,
    budgetPeriod: "test",
    requestCap: 10,
  };
  let nonceSeq = 0;
  const removeAudioReq = async (jobId: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const signed = await signServiceRequest(
      publisher,
      {
        action: "release_pin_remove",
        communityId: config.communityId,
        communityOrigin: config.app.origin,
        serviceOrigin,
        configurationRevision: config.configurationRevision,
        nonce: hashText(`song-rm-${++nonceSeq}`),
        issuedAt: nowSec - 5,
        expiresAt: nowSec + 120,
      },
      { jobId, role: "audio" },
    );
    return new Request(`${serviceOrigin}/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed),
    });
  };
  const authorityFor = (grant: OwnerBudgetGrant) => ({
    origin: serviceOrigin,
    ownerGrant: grant,
    pairings: [pairing],
    currentConfiguration: async () => config,
  });

  const stageReturn = async (
    setupOld: (ctx: {
      vault: Awaited<ReturnType<typeof openCommunityMediaVault>>;
      pins: Awaited<ReturnType<typeof openCommunityPinExecutor>>;
      mb: ReturnType<typeof makeMultiBucketSend>;
      grant: OwnerBudgetGrant;
    }) => Promise<void>,
    options: { omitBucketsFile?: boolean } = {},
  ) => {
    const mb = makeMultiBucketSend();
    const host = await communityStorageHost(installationId);
    t.after(() => host.close());
    const grant = windowGrant(Math.floor(Date.now() / 1000) - 60, Math.floor(Date.now() / 1000) + 3600);
    const oldRoot = join(host.root, "old");
    await mkdir(oldRoot, { mode: 0o700 });
    const oldVault = await openCommunityMediaVault({
      stateRoot: oldRoot, lease: host.lease, channel: host.channel,
      keyRef: "community-media", keyGeneration: 1, installationId, send: mb.send,
    });
    const oldPins = await openCommunityPinExecutor({
      stateRoot: oldRoot, lease: host.lease, vault: oldVault, installationId, send: mb.send, now,
    });
    await save(oldVault, tokenA1, null);
    await setupOld({ vault: oldVault, pins: oldPins, mb, grant });
    await oldPins.close();
    oldVault.dispose();

    const dir = join(host.root, "returned");
    const at = (p: string) => join(dir, p);
    for (const sub of [
      "", "opened", "opened/state", "opened/state/wizard", "opened/state/wizard/community-pin-journal",
      "opened/keys", "opened/setup", "opened/setup/public",
      "state", "state/data", "state/maintenance", "state/plans", "state/wizard", "state/service",
      "keys", "setup", "setup/public",
    ]) await mkdir(at(sub), { mode: 0o700 });
    const copiedJournal = at("opened/state/wizard/community-pin-journal/pin-journal.sqlite");
    const oldDb = new DatabaseSync(join(oldRoot, "community-pin-journal/pin-journal.sqlite"));
    try { await backup(oldDb, copiedJournal); } finally { oldDb.close(); }
    const cleanCopy = new DatabaseSync(copiedJournal);
    cleanCopy.exec("PRAGMA journal_mode=DELETE");
    cleanCopy.close();
    if (!options.omitBucketsFile) {
      await copyFile(join(oldRoot, MEDIA_BUCKETS_FILE), at("opened/state/wizard/" + MEDIA_BUCKETS_FILE));
    }
    await writeFile(at("opened/state/wizard/web2-wizard-original.json"), JSON.stringify({
      schema: "pirate.web2-wizard-original/1", revision: 1, phase: "running",
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }), { mode: 0o600 });
    await writeFile(at("opened/setup/public/identities.json"), "{}", { mode: 0o600 });
    await placeCommunityReturn({
      opened: at("opened"), copySha256: "a".repeat(64),
      state: at("state"), keys: at("keys"), setup: at("setup"),
    });

    const stateRoot = at("state/wizard");
    const returnedTokens = JSON.parse(
      await readFile(join(stateRoot, "community-media-vault/returned-tokens.json"), "utf8"),
    ) as { last: number; buckets?: string[]; roots?: string[] };
    const vault = await openCommunityMediaVault({
      stateRoot, lease: host.lease, channel: host.channel,
      keyRef: "community-media", keyGeneration: 1, installationId, send: mb.send,
    });
    const pins = await openCommunityPinExecutor({
      stateRoot, lease: host.lease, vault, installationId, send: mb.send, now,
    });
    t.after(async () => { await pins.close(); vault.dispose(); });
    return { mb, vault, pins, grant, stateRoot, host, returnedTokens };
  };

  // Case 1: Single bucket with rotated keys + lost rm reply + unconfirmed failed song's 1-hour exit + startup backfill.
  const audioBytes = new TextEncoder().encode("failed-song-audio-bytes");
  const audioIntent = await preparePin(audioBytes, "audio/mpeg");
  const audioCid = audioIntent.uri.slice(7);
  const rotated = await stageReturn(async ({ vault, pins, mb, grant }) => {
    assert.equal((await pins.video(await request(post, false), config, grant, async () => {})).status, 200);
    await save(vault, tokenA2, 1); // Rotate key in the SAME bucket-a (gen 2).
    // Lost rm reply on video (deleted from bucket-a, copied attempt row present, completed=0).
    mb.setLoseRmOn("bucket-a");
    await assert.rejects(pins.video(await request(post, true), config, grant, async () => {}), /lost remove reply/);
    mb.setLoseRmOn(undefined);
    // Unconfirmed failed song audio whose upload never arrived.
    mb.setLoseAddOn("bucket-a");
    const opId = pinOperationId(ownerReleaseKey(grant, "song-1h"), "audio");
    assert.equal((await pins.pin(opId, { sha256: ownerReleaseKey(grant, "song-1h"), period: "test", maximumAdds: 4 }, audioIntent, audioBytes, "execute")).state, "uncertain");
    mb.setLoseAddOn(undefined);
    await assert.rejects(pins.remove(await removeAudioReq("song-1h"), authorityFor(grant)), /video_pin_outcome_unknown/);
    // Keep one live file in bucket-a.
    const keptBytes = new TextEncoder().encode("kept-video-a");
    assert.equal((await pins.video(await videoPinRequest(config, publisher, second, "video", await preparePin(keptBytes, "video/mp4"), keptBytes), config, grant, async () => {})).status, 200);
  });
  assert.deepEqual(rotated.returnedTokens.buckets, ["bucket-a"]);
  assert.equal(rotated.returnedTokens.roots, undefined, "known bucket names need no file sample");
  assert.deepEqual(await save(rotated.vault, tokenB1, null), { state: "other-bucket", expectedBuckets: ["bucket-a"] });
  assert.equal((await save(rotated.vault, tokenA3, null)).state, "saved");
  // Copied attempt in the SAME bucket finishes the already-deleted video cleanly.
  assert.deepEqual(await (await rotated.pins.video(await request(post, true), config, rotated.grant, async () => {})).json(), { removed: true });
  // Failed song's 1-hour exit works on the same bucket after return.
  clockOffsetMs = LATE_ADD_MS + 1000;
  try {
    assert.deepEqual(await (await rotated.pins.remove(await removeAudioReq("song-1h"), authorityFor(rotated.grant))).json(), { removed: true });
  } finally {
    clockOffsetMs = 0;
  }
  // Startup backfill rewrites community-media-buckets.json once for existing keys when missing.
  await rm(join(rotated.stateRoot, MEDIA_BUCKETS_FILE));
  const reopened = await openCommunityMediaVault({
    stateRoot: rotated.stateRoot, lease: rotated.host.lease, channel: rotated.host.channel,
    keyRef: "community-media", keyGeneration: 1, installationId, send: rotated.mb.send,
  });
  reopened.dispose();
  assert.deepEqual(
    JSON.parse(await readFile(join(rotated.stateRoot, MEDIA_BUCKETS_FILE), "utf8")),
    { schema: "pirate.community-media-buckets/1", buckets: { "3": "bucket-a" } },
  );

  // Case 2: Two buckets (A & B): returning with B keeps A's video (with copied attempt) and failed song audio pending
  // with ZERO calls to B; reconnecting A (even after switching back to B) removes only from A.
  const multi = await stageReturn(async ({ vault, pins, mb, grant }) => {
    assert.equal((await pins.video(await request(post, false), config, grant, async () => {})).status, 200);
    mb.setFailRmOn("bucket-a");
    await assert.rejects(pins.video(await request(post, true), config, grant, async () => {}), /video_unpin_pending/);
    mb.setFailRmOn(undefined);
    const opId = pinOperationId(ownerReleaseKey(grant, "song-a"), "audio");
    assert.equal((await pins.pin(opId, { sha256: ownerReleaseKey(grant, "song-a"), period: "test", maximumAdds: 4 }, audioIntent, audioBytes, "execute")).state, "confirmed");
    await save(vault, tokenB1, 1);
    const bytesB = new TextEncoder().encode("video-in-bucket-b");
    assert.equal((await pins.video(await videoPinRequest(config, publisher, second, "video", await preparePin(bytesB, "video/mp4"), bytesB), config, grant, async () => {})).status, 200);
  });
  assert.deepEqual(multi.returnedTokens.buckets, ["bucket-b", "bucket-a"]);
  assert.equal(multi.returnedTokens.roots, undefined);
  assert.deepEqual(await save(multi.vault, tokenC1, null), { state: "other-bucket", expectedBuckets: ["bucket-b", "bucket-a"] });
  assert.equal((await save(multi.vault, tokenB1, null)).state, "saved");
  multi.mb.lsBuckets.length = 0;
  multi.mb.rmBuckets.length = 0;
  await assert.rejects(multi.pins.video(await request(post, true), config, multi.grant, async () => {}), /video_pin_outcome_unknown/);
  await assert.rejects(multi.pins.remove(await removeAudioReq("song-a"), authorityFor(multi.grant)), /video_pin_outcome_unknown/);
  assert.deepEqual([multi.mb.lsBuckets, multi.mb.rmBuckets], [[], []], "bucket B must never be asked about bucket A's files");
  assert.equal(multi.mb.bucketA.has(cid), true);
  assert.equal(multi.mb.bucketA.has(audioCid), true);
  // Reconnect A (gen 4), then switch back to B (gen 5): removals ask only A.
  assert.equal((await save(multi.vault, tokenA1, 3)).state, "saved");
  assert.equal((await save(multi.vault, tokenB2, 4)).state, "saved");
  assert.deepEqual(await (await multi.pins.video(await request(post, true), config, multi.grant, async () => {})).json(), { removed: true });
  assert.deepEqual(await (await multi.pins.remove(await removeAudioReq("song-a"), authorityFor(multi.grant))).json(), { removed: true });
  assert.deepEqual([multi.mb.bucketA.has(cid), multi.mb.bucketA.has(audioCid)], [false, false]);
  assert.deepEqual(multi.mb.rmBuckets, ["bucket-a", "bucket-a"]);

  // Case 3 (SECOND 2 & SECOND 3): Failed song removal open in A (attempted!) before copy;
  // after the copy, A finishes deleting it and the exact same recording is published in B.
  // Returning with A FIRST succeeds (even with only an attempted removal in A), and after
  // connecting B, completing A's removal NEVER touches B's kept copy!
  const sharedAfterCopy = await stageReturn(async ({ vault, pins, mb, grant }) => {
    const opId = pinOperationId(ownerReleaseKey(grant, "song-copied"), "audio");
    assert.equal((await pins.pin(opId, { sha256: ownerReleaseKey(grant, "song-copied"), period: "test", maximumAdds: 4 }, audioIntent, audioBytes, "execute")).state, "confirmed");
    mb.setFailRmOn("bucket-a");
    await assert.rejects(pins.remove(await removeAudioReq("song-copied"), authorityFor(grant)), /video_unpin_pending/);
    mb.setFailRmOn(undefined);
    await save(vault, tokenB1, 1);
    const bytesB = new TextEncoder().encode("other-video-in-b");
    assert.equal((await pins.video(await videoPinRequest(config, publisher, second, "video", await preparePin(bytesB, "video/mp4"), bytesB), config, grant, async () => {})).status, 200);
  });
  // After the copy: A finished deleting audioCid, and the same audioCid was published in B.
  sharedAfterCopy.mb.bucketA.delete(audioCid);
  sharedAfterCopy.mb.bucketB.set(audioCid, audioBytes);
  assert.deepEqual(sharedAfterCopy.returnedTokens.buckets, ["bucket-b", "bucket-a"]);
  // Return with A first (SECOND 3: not blocked even though A's only file had an attempted removal), then connect B.
  assert.equal((await save(sharedAfterCopy.vault, tokenA1, null)).state, "saved");
  assert.equal((await save(sharedAfterCopy.vault, tokenB1, 3)).state, "saved");
  sharedAfterCopy.mb.lsBuckets.length = 0;
  sharedAfterCopy.mb.rmBuckets.length = 0;
  assert.deepEqual(
    await (await sharedAfterCopy.pins.remove(await removeAudioReq("song-copied"), authorityFor(sharedAfterCopy.grant))).json(),
    { removed: true },
  );
  assert.equal(sharedAfterCopy.mb.bucketB.has(audioCid), true, "kept recording in bucket B must never be removed");
  assert.deepEqual(sharedAfterCopy.mb.rmBuckets, [], "rm must never be sent to bucket B");
  assert.deepEqual(sharedAfterCopy.mb.lsBuckets, ["bucket-a"], "only bucket A may be asked");

  // Case 4 (unknown fallback): Pre-upgrade copy without community-media-buckets.json still keeps copied attempts pending under another bucket.
  const unknownCopy = await stageReturn(async ({ vault, pins, mb, grant }) => {
    assert.equal((await pins.video(await request(post, false), config, grant, async () => {})).status, 200);
    mb.setFailRmOn("bucket-a");
    await assert.rejects(pins.video(await request(post, true), config, grant, async () => {}), /video_unpin_pending/);
    mb.setFailRmOn(undefined);
    await save(vault, tokenB1, 1);
    const bytesB = new TextEncoder().encode("video-in-b-unknown-copy");
    assert.equal((await pins.video(await videoPinRequest(config, publisher, second, "video", await preparePin(bytesB, "video/mp4"), bytesB), config, grant, async () => {})).status, 200);
  }, { omitBucketsFile: true });
  assert.equal(unknownCopy.returnedTokens.buckets, undefined);
  assert.ok((unknownCopy.returnedTokens.roots?.length ?? 0) > 0);
  assert.equal((await save(unknownCopy.vault, tokenB1, null)).state, "saved");
  await assert.rejects(unknownCopy.pins.video(await request(post, true), config, unknownCopy.grant, async () => {}), /video_pin_outcome_unknown/);
  assert.equal(unknownCopy.mb.bucketA.has(cid), true);
});

test("the word of the owner does not count if the token sees the files of the lost site", async (t) => {
  const f = await setup(t);
  assert.equal((await f.run()).status, 200);
  const { vault, run } = await comeBack(t, f, false);
  assert.deepEqual(await save(vault, "offline-fixture", null, true), { state: "saved", generation: 1, recovered: false });
  assert.deepEqual(await (await run(true)).json(), { removed: true });
  assert.equal(f.provider.removals, 1);
});

// Ways to fail: the ended key is asked for ever, so the removal stays open and holds a
// place of the member; a key of another bucket is asked, and its "not pinned" ends the
// removal or its own file with the same content is removed; a key whose bucket cannot be
// read counts as one of the same bucket; a lost answer to the new key leaves it open.
test("a removal goes through the key that replaced an ended one, and never through one of another bucket", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const old = key("FIRST", "community-files"), other = key("SECOND", "other-files"), next = key("THIRD", "community-files");
  const f = await setup(t, bytes, old);
  assert.equal((await f.run()).status, 200);
  // The account's pair was rotated, and every bucket now answers only to its new key.
  await save(f.vault, other, 1);
  f.provider.asked = [];
  for (const retained of [true, false]) {
    Object.assign(f.provider, { accepted: other, retained });
    await assert.rejects(f.run(post, true));
  }
  await save(f.vault, "a-key-of-another-shape", 2);
  f.provider.accepted = "a-key-of-another-shape";
  await assert.rejects(f.run(post, true));
  assert.deepEqual([new Set(f.provider.asked), f.provider.removals], [new Set([old]), 0]);

  await save(f.vault, next, 3);
  Object.assign(f.provider, { accepted: next, retained: true, loseRemove: true });
  await assert.rejects(f.run(post, true), /lost remove/);
  await f.restart();
  assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
  assert.deepEqual([f.provider.removals, f.provider.retained], [1, false]);
});

// Ways to fail: only the newest key is compared, so the one between it and the ended key,
// which still opens the bucket, is passed over.
test("a removal uses the newest key of its own bucket, also when a later key names another", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const old = key("FIRST", "community-files"), next = key("SECOND", "community-files"), other = key("THIRD", "other-files");
  const f = await setup(t, bytes, old);
  assert.equal((await f.run()).status, 200);
  await save(f.vault, next, 1);
  await save(f.vault, other, 2);
  f.provider.asked = [];
  Object.assign(f.provider, { accepted: next, retained: true });
  assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
  assert.deepEqual([new Set(f.provider.asked), f.provider.removals], [new Set([next]), 1]);
});

test("a prepared copy cannot keep the last dispatched root pinned", async (t) => {
  const f = await setup(t);
  assert.equal((await f.run()).status, 200);
  f.provider.offline = true;
  await assert.rejects(f.run(second), /community_storage_access_unconfirmed/);
  assert.equal(await f.state(second), "prepared");
  f.provider.offline = false;
  const requests = await Promise.all([
    request(post, true),
    request(second, true),
  ]);
  await Promise.all(
    requests.map((req) => f.pins.video(req, config, f.grant, async () => {})),
  );
  assert.equal(f.provider.removals, 1);
  assert.equal(f.provider.retained, false);
  await assert.rejects(f.run(second), /video_pin_withdrawn/);
  assert.equal(f.provider.adds, 1);
});

test("an unseen uncertain add stays pending until visible, then survives a lost rm and restart", async (t) => {
  const f = await setup(t);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  f.provider.retained = false;
  await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/);
  await assert.rejects(f.run(), /video_pin_withdrawn/);
  f.provider.retained = true;
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  assert.equal(f.provider.retained, false);
  await f.restart();
  assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.removals, 1);
});

// Ways this can fail: the site asks for ever; the hour counts from the upload's
// record, which can be much older than its sending; a restart begins the hour
// again; another answer than "not there" ends it; or an upload that arrives
// within the hour, or was only seen after it, stays stored.
test("the removal of a video whose upload never arrived ends an hour after it was asked for", async (t) => {
  const f = await setup(t), minute = 60_000, start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const grant = windowGrant(Math.floor(start / 1000) - 60, Math.floor(start / 1000) + 5 * 3600);
  f.provider.offline = true;
  await assert.rejects(f.run(post, false, grant), /community_storage_access_unconfirmed/);
  assert.equal(await f.state(), "prepared");
  t.mock.timers.tick(120 * minute);
  f.provider.offline = false;
  f.provider.loseAdd = true;
  assert.equal((await f.run(post, false, grant)).status, 202);
  f.provider.retained = false;
  await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/, "sent a moment ago, prepared two hours ago");
  t.mock.timers.tick(59 * minute);
  await f.restart();
  await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/);
  await assert.rejects(f.run(post, false, grant), /video_pin_withdrawn/);
  t.mock.timers.tick(2 * minute);
  f.provider.list = () => Response.json({ Keys: {} });
  await assert.rejects(f.run(post, true), /video_unpin_pending/);
  f.provider.list = undefined;
  assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
  const lookups = f.provider.lookups;
  assert.equal((await f.run(post, true)).status, 200);
  assert.deepEqual([f.provider.lookups, f.provider.adds, f.provider.removals], [lookups, 1, 0]);
});

for (const minutes of [30, 90])
  test(`an upload that is seen ${minutes} minutes after the removal was asked for is removed`, async (t) => {
    const f = await setup(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    f.provider.loseAdd = true;
    assert.equal((await f.run()).status, 202);
    f.provider.retained = false;
    await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/);
    t.mock.timers.tick(minutes * 60_000);
    f.provider.retained = true;
    assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
    assert.deepEqual([f.provider.retained, f.provider.removals], [false, 1]);
  });

test("a lost removal reply can be reconciled against a nonempty bucket after restart", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  await f.restart();
  const other = (await preparePin(new Uint8Array([7]), "video/mp4")).uri.slice(7);
  f.provider.list = () => Response.json({ Keys: { [other]: { Type: "direct" } } });
  await assert.rejects(f.run(post, true), /video_unpin_pending/, "an answer about other files says nothing about this one");
  f.provider.list = undefined;
  f.provider.kept = [other];
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.removals, 1);
});

test("a file is removed from a bucket whose whole list is longer than 1 MiB, and a list without it proves nothing", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.list = () => largeBucket(f.provider.retained ? [cid] : []);
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  f.provider.list = () => largeBucket([], 40);
  await assert.rejects(f.run(post, true));
  f.provider.list = () => largeBucket();
  await assert.rejects(f.run(post, true), /video_unpin_pending/);
  f.provider.list = missing;
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.removals, 1);
});

test("only a specific missing root can complete withdrawal after a lost reply", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  for (const response of [
    () => Response.json({ Keys: {} }, { status: 500 }),
    () =>
      Response.json(
        { Type: "error", Code: 0, Message: "backend unavailable" },
        { status: 500 },
      ),
    () => missing(cid + "x"),
    () => Response.json({ Keys: {}, error: "lookup failed" }),
    () => Response.json({ Keys: { other: { Type: "recursive" } } }),
    () => Response.json({ Keys: {} }, { status: 202 }),
    () => Response.json({ Keys: { [cid]: { Type: "indirect" } } }),
    () => new Response("x".repeat(65537)),
  ]) {
    f.provider.list = response;
    await assert.rejects(f.run(post, true));
  }
  f.provider.list = missing;
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.removals, 1);
});

test("wrong removal acknowledgment and continued retention both keep cleanup retryable", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.remove = () => Response.json({ Pins: [cid] });
  await assert.rejects(f.run(post, true));
  f.provider.remove = () => {
    f.provider.retained = false;
    return Response.json({ Pins: ["wrong"] });
  };
  await assert.rejects(f.run(post, true));
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.removals, 2);
});

test("lost add reconciles after rollover using only the original budget and no new purchase", async (t) => {
  const f = await setup(t);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  await f.restart();
  const { validFrom, expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 });
  const next = windowGrant(expiresAt, expiresAt + 3600);
  const noBuy = async () => {
    assert.fail("unexpected purchase authorization");
  };
  f.provider.retained = false;
  assert.equal((await f.run(post, false, next, noBuy)).status, 202);
  f.provider.retained = true;
  assert.equal((await f.run(post, false, next, noBuy)).status, 200);
  assert.equal((await f.run(post, false, f.grant, noBuy)).status, 200);
  assert.equal(f.provider.adds, 1);
  assert.equal(await f.state(), "confirmed");
  const rows = f.reservations();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.period, `${validFrom}-${expiresAt}`);
    assert.equal(row.status, "settled");
    assert.equal(row.actual, row.amount);
  }
});

test("prepared retries require a live original window even after reservations exist", async (t) => {
  const f = await setup(t);
  f.provider.offline = true;
  await assert.rejects(f.run(), /community_storage_access_unconfirmed/);
  f.provider.offline = false;
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 });
  await assert.rejects(f.run(), /owner_grant_outside_window/);
  await assert.rejects(
    f.run(post, false, windowGrant(expiresAt, expiresAt + 3600)),
  );
  assert.equal(f.reservations().length, 3);
  assert.equal(f.provider.adds, 0);
});

const hidden = new TextEncoder().encode('{"revision":2,"visibility":"hidden"}');
const hiddenId = hashJson(videoPinScope(config, post, "hidden"));

function checkPurchase(
  f: Awaited<ReturnType<typeof setup>>,
  grant: OwnerBudgetGrant,
) {
  const period = `${grant.validFrom}-${grant.expiresAt}`;
  const costs = ["1", "1", String(hidden.length)];
  const rows = f.reservations();
  assert.deepEqual(
    rows.filter((r) => r.period === period).map((r) => r.actual),
    costs,
  );
  for (const row of rows) {
    assert.equal(row.status, "settled");
    assert.equal(row.actual, row.period === period ? row.amount : "0");
  }
  const budgets = f.reservations(true);
  assert.deepEqual(
    budgets.filter((r) => r.period === period).map((r) => r.spent),
    costs,
  );
  for (const row of budgets) {
    assert.equal(row.reserved, "0");
    if (row.period !== period) assert.equal(row.spent, "0");
  }
  assert.equal(f.provider.adds, 1);
}

test("an unclaimed hidden manifest resumes once under an authorized successor", async (t) => {
  const f = await setup(t, hidden);
  f.provider.offline = true;
  await assert.rejects(f.hidden(), /community_storage_access_unconfirmed/);
  const original = await f.pins.journal(hiddenId);
  assert.equal(original?.state, "prepared");
  await f.restart();
  f.provider.offline = false;
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 });
  const next = windowGrant(expiresAt, expiresAt + 3600);
  await assert.rejects(f.hidden(), /owner_grant_outside_window/);
  await assert.rejects(
    f.hidden(next, async () => {
      throw Error("inactive");
    }),
    /inactive/,
  );
  await assert.rejects(f.hidden(next, undefined, hidden.slice(1)));
  assert.deepEqual(await f.pins.journal(hiddenId), original);
  assert.equal(f.provider.adds, 0);
  assert.equal(f.reservations().length, 3);

  const limited = windowGrant(expiresAt, expiresAt + 60);
  limited.limits.pinBytes = "1";
  limited.sha256 = ownerGrantDigest(limited);
  await assert.rejects(f.hidden(limited), /funding_cap_exhausted/);
  assert.deepEqual(await f.pins.journal(hiddenId), original);
  assert.equal(f.provider.adds, 0);
  await f.restart();
  t.mock.timers.tick(60000);
  const successor = windowGrant(limited.expiresAt, limited.expiresAt + 3600);
  let checks = 0;
  const buy = () =>
    f.hidden(successor, async () => {
      checks++;
    });
  const replies = await Promise.all([buy(), buy()]);
  assert.deepEqual(
    replies.map((r) => r.status),
    [200, 200],
  );
  assert.equal(checks, 2);
  const confirmed = await f.pins.journal(hiddenId);
  assert.equal(confirmed?.state, "confirmed");
  assert.deepEqual(confirmed?.intent, original?.intent);
  assert.equal(confirmed?.grantHash, original?.grantHash);
  await f.restart();
  assert.equal((await f.hidden(successor)).status, 200);
  checkPurchase(f, successor);
});

// Ways this can fail: the page of later settings is refused for good, because the
// first one was reserved and never stored; it takes the first one's record or
// budget; a retry buys it twice; or any other page gets in the same way.
test("a removal's page of later settings is stored beside an unfinished first one", async (t) => {
  const page = (configurationRevision: number) =>
    new TextEncoder().encode(canonical({ configurationRevision, revision: 2, visibility: "hidden" }));
  const present = config.configurationRevision, later = { ...config, configurationRevision: present + 1 },
    f = await setup(t, page(present + 1));
  const store = async (bytes: Uint8Array) =>
    f.pins.video(await videoPinRequest(later, publisher, post, "hidden", await preparePin(bytes, "application/json"), bytes),
      later, f.grant, async () => {});
  f.provider.offline = true;
  await assert.rejects(f.hidden(f.grant, undefined, page(present)), /community_storage_access_unconfirmed/);
  const first = await f.pins.journal(hiddenId), held = f.reservations();
  assert.equal(first?.state, "prepared");
  f.provider.offline = false;
  await f.restart();
  for (const other of [page(present + 2), hidden])
    await assert.rejects(store(other), /funded_pin_intent_changed/);
  assert.deepEqual(f.reservations(), held, "another page reserves nothing");
  assert.equal(f.provider.adds, 0);
  assert.equal((await store(page(present + 1))).status, 200);
  await f.restart();
  assert.equal((await store(page(present + 1))).status, 200);
  assert.equal(f.provider.adds, 1);
  assert.deepEqual(await f.pins.journal(hiddenId), first);
  assert.deepEqual(f.reservations().filter((r) => r.status === "settled").map((r) => r.asset).sort(), ["ipfs_add_attempts", "pin_adds", "pin_bytes"]);
});

test("a partial reservation binds the hidden bytes and owner across expired budgets", async (t) => {
  const f = await setup(t, hidden);
  f.grant.limits.pinBytes = "1";
  f.grant.sha256 = ownerGrantDigest(f.grant);
  await assert.rejects(f.hidden(), /funding_cap_exhausted/);
  assert.equal(await f.pins.journal(hiddenId), null);
  assert.deepEqual(
    f.reservations().map((r) => r.asset),
    ["pin_adds"],
  );
  await f.restart();
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 });
  const next = windowGrant(expiresAt, expiresAt + 3600);
  const other = { ...next, ownerWallet: config.controller };
  other.sha256 = ownerGrantDigest(other);
  await assert.rejects(f.hidden(other));
  await assert.rejects(f.hidden(next, undefined, hidden.slice().reverse()));
  assert.equal(f.reservations().length, 1);
  assert.equal(f.provider.adds, 0);
  f.provider.loseAdd = true;
  assert.equal((await f.hidden(next)).status, 202);
  const pending = f.reservations();
  await f.restart();
  t.mock.timers.tick(3600 * 1000);
  const later = windowGrant(next.expiresAt, next.expiresAt + 3600);
  const noBuy = async () => assert.fail("unexpected purchase authorization");
  f.provider.retained = false;
  assert.equal((await f.hidden(later, noBuy)).status, 202);
  assert.deepEqual(f.reservations(), pending);
  f.provider.retained = true;
  assert.equal((await f.hidden(later, noBuy)).status, 200);
  checkPurchase(f, next);
});

test("expiry after claiming a hidden add leaves an unsent purchase retryable after restart", async (t) => {
  const f = await setup(t, hidden);
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 - 500 });
  let checks = 0;
  await assert.rejects(
    f.hidden(f.grant, async () => {
      if (++checks === 2) t.mock.timers.tick(500);
    }),
    /owner_grant_outside_window/,
  );
  assert.equal(checks, 2);
  assert.equal(f.provider.adds, 0);
  assert.equal((await f.pins.journal(hiddenId))?.state, "prepared");
  await f.restart();
  const next = windowGrant(expiresAt, expiresAt + 3600);
  assert.equal((await f.hidden(next)).status, 200);
  checkPurchase(f, next);
});

test("a hidden preparation with a recorded claim cannot move to a new window", async (t) => {
  const f = await setup(t, hidden);
  f.provider.offline = true;
  await assert.rejects(f.hidden(), /community_storage_access_unconfirmed/);
  f.provider.offline = false;
  assert.equal((await f.pins.journal(hiddenId))?.state, "prepared");
  // A legacy journal can retain a claim without proof of a transport refusal.
  const db = new DatabaseSync(f.journalPath);
  try {
    db.prepare(
      "INSERT INTO pin_credentials(operation_id,generation) VALUES(?,1)",
    ).run(hiddenId);
  } finally {
    db.close();
  }
  const prior = f.reservations();
  await f.restart();
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 });
  await assert.rejects(f.hidden(windowGrant(expiresAt, expiresAt + 3600)));
  assert.deepEqual(f.reservations(), prior);
  assert.equal(f.provider.adds, 0);
});

test("expiry during the final authority check prevents dispatch", async (t) => {
  const f = await setup(t);
  const { expiresAt } = f.grant;
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt * 1000 - 500 });
  let checks = 0;
  await assert.rejects(
    f.run(post, false, f.grant, async () => {
      if (++checks === 2) t.mock.timers.tick(500);
    }),
    /owner_grant_outside_window/,
  );
  assert.equal(f.provider.adds, 0);
  assert.equal(await f.state(), "prepared");
});

async function mountedRelease(
  f: Awaited<ReturnType<typeof setup>>,
  stable = false,
  chain: Partial<Pick<CommunityReleaseInputs, "currentAttachment" | "currentConfiguration">> = {},
) {
  const { grant, provider } = f;
  const {
    communityId,
    controller,
    chainId,
    postsContract,
    publisher: address,
    communityKey,
    directory,
  } = config;
  const origin = config.app.origin;
  const deployment = {
    origin,
    directoryProfile: {
      communityId,
      installationId: config.installationId,
      communityKey,
      directory,
    },
    // As a deployment may name it: not in lower case.
    posts: { address: getAddress(postsContract) },
  };
  const scope = {
    schema: "pirate.web2-owner-grant-scope/1" as const,
    enrollmentId: hashText("enrollment"),
    installationId: config.installationId,
    hostInstallationId: installationId,
    deploymentDigest: hashJson(deployment),
    communityId,
    origin,
    controller,
    ownerWallet,
    policy,
    chainId,
    postsContract,
    publisher: address,
  };
  const selection = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant,
    admissionReference: "fixture",
  };
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId,
    ownerWallet,
    policy,
    validFrom: grant.validFrom,
    expiresAt: grant.expiresAt,
  };
  const body = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection: { ...selection, selectionDigest: hashJson(selection) },
    authorization: {
      authorization,
      signature: await evaluator.signTypedData(
        ownerAuthorizationTypedData(authorization, config),
      ),
    },
    custodyBindingDigest: hashText("fixture-custody"),
  };
  let revision = 0;
  let purchase = false;
  const expected = encodeDeployData({
    abi: erc6492SignatureValidatorAbi,
    bytecode: erc6492SignatureValidatorByteCode,
    args: [config.controller, hashTypedData(ownerAuthorizationTypedData(authorization, config)), body.authorization.signature],
  });
  const client = {
    getChainId: async () => 6343,
    getBlock: async () => ({
      hash: hashText("safe"), number: 1n, timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }),
    call: async ({ data }: {data: string}) => ({ data: data === expected ? "0x01" : "0x00" }),
  };
  const service = communityReleaseService({
    installationId,
    get pins() { return f.pins; },
    deployment: deployment as never,
    currentAttachment: async () => ({ ...body, digest: hashJson(body) }),
    currentConfiguration: async () => {
      revision++;
      return { ...config, configurationRevision: stable || (purchase && !provider.adds) ? 1 : revision };
    },
    managedGrant: { reconcile: async () => {
      assert(stable || purchase);
      return {
        selectionDigest: body.selection.selectionDigest,
        grantDigest: grant.sha256,
        admissionReference: selection.admissionReference,
        state: "attached" as const,
      };
    } },
    ...chain,
    source: { signer: publisher, chain: {
      ownerVerification: { client, now: () => Math.floor(Date.now() / 1000), maxSafeBlockAgeSeconds: 180n },
    } as never },
  });
  return {
    service, deployment, attachment: { ...body, digest: hashJson(body) },
    setPurchase(value: boolean) { purchase = value; revision = 0; },
  };
}

test("the service checks closing configuration even for a signed no-cost removal", async (t) => {
  const f = await setup(t);
  const { pins, grant, provider } = f;
  const { service, setPurchase } = await mountedRelease(f);
  const response = await service(await request(post, true));
  assert.deepEqual(await response.json(), {
    error: "community_authority_changed",
  });
  assert.equal(response.status, 403);
  await assert.rejects(
    pins.video(await request(post), config, grant, async () => {}),
    /video_pin_withdrawn/,
  );

  // Opening and both purchase checks see one configuration. A later change
  // must not mask a paid result. A no-cost replay still checks on return.
  setPurchase(true);
  const paid = await service(await request(second));
  assert.equal(paid.status, 200, JSON.stringify(await paid.json()));
  assert.equal(provider.adds, 1);
  setPurchase(false);
  const replay = await service(await request(second));
  assert.equal(replay.status, 403);
  assert.deepEqual(await replay.json(), { error: "community_authority_changed" });
});

// Ways to fail: the question waits behind a slow removal, or a removal behind the
// question; the installed service does not know the question; it adds or removes.
test("whether the storage has a video is answered while a removal is under way", { timeout: 60_000 }, async (t) => {
  const f = await setup(t), { provider } = f;
  await f.run();
  const { service } = await mountedRelease(f, true);
  const begun = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  provider.remove = () => (begun.resolve(), finish.promise);
  const removal = f.run(post, true);
  t.after(async () => {
    finish.resolve(Response.json({ Pins: [cid] }));
    await removal.catch(() => {});
  });
  await Promise.race([
    begun.promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(Error("removal did not begin in time")), 10_000).unref()),
  ]);
  const held = await service(await videoPinRequest(config, publisher, post, "video", intent, undefined, "held"));
  assert.deepEqual([held.status, await held.json()], [200, { storage: "held" }]);
  provider.retained = false;
  finish.resolve(Response.json({ Pins: [cid] }));
  assert.deepEqual(await (await removal).json(), { removed: true });
  const gone = await service(await videoPinRequest(config, publisher, post, "video", intent, undefined, "held"));
  assert.deepEqual(await gone.json(), { storage: "missing" });
  assert.deepEqual([provider.adds, provider.removals], [1, 1]);
});

// Ways to fail: the answer waits for the chain, which can take longer than the site
// waits; without the chain anyone may ask; a refused question reaches the storage.
test("whether the storage has a video is answered without the chain, to the publisher only", { timeout: 60_000 }, async (t) => {
  const f = await setup(t), { provider } = f;
  await f.run();
  const never = () => new Promise<never>(() => {});
  const { service } = await mountedRelease(f, true, { currentAttachment: never, currentConfiguration: never });
  const ask = async (signer = publisher) => {
    const response = await Promise.race([
      service(await videoPinRequest(config, signer, post, "video", intent, undefined, "held")),
      new Promise<never>((_, reject) => setTimeout(() => reject(Error("no answer without the chain")), 10_000).unref()),
    ]);
    return [response.status, await response.json()];
  };
  assert.deepEqual(await ask(), [200, { storage: "held" }]);
  const { lookups } = provider;
  assert.deepEqual(await ask(evaluator), [403, { error: "video_pin_unauthorized" }]);
  assert.equal(provider.lookups, lookups, "a refused question asks nothing");
  assert.deepEqual([provider.adds, provider.removals], [1, 0]);
  await f.run(post, true);
  assert.deepEqual(await ask(), [200, { storage: "missing" }]);
  assert.deepEqual([provider.adds, provider.removals], [1, 1]);
});

test("a failed add cannot be charged to another owner or exclude a live shared reference", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.loseAdd = true;
  assert.equal((await f.run(second)).status, 202);
  const other = { ...f.grant, ownerWallet: config.controller };
  other.sha256 = ownerGrantDigest(other);
  await assert.rejects(f.run(second, false, other));
  assert.equal(f.reservations().length, 6);
  await f.run(post, true);
  assert.equal(f.provider.removals, 0);
  await f.run(second, true);
  assert.equal(f.provider.removals, 1);
  assert.equal(f.provider.adds, 2);
});

test("no dispatch without both reservations and current authorization", async (t) => {
  const f = await setup(t);
  await assert.rejects(
    f.run(post, false, f.grant, async () => {
      throw Error("inactive");
    }),
    /inactive/,
  );
  assert.equal(f.reservations().length, 0);
  f.grant.limits.pinBytes = "1";
  f.grant.sha256 = ownerGrantDigest(f.grant);
  await assert.rejects(f.run(), /funding_cap_exhausted/);
  assert.equal(f.provider.adds, 0);
});

test("a missing rm reply needs an independent negative lookup", async (t) => {
  const f = await setup(t);
  await f.run();
  f.provider.remove = () => missing();
  await assert.rejects(f.run(post, true));
  f.provider.remove = () => {
    f.provider.retained = false;
    return missing();
  };
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.removals, 2);
});

// Exercise the same signed status operation used by the installed CLI. The
// disposable host owns the only journal and the provider has no network.
async function statusReader(f: Awaited<ReturnType<typeof setup>>) {
  const { generateKeyPairSync } = await import("node:crypto");
  const { signRecord } = await import("../deploy/linux/installed-records.ts");
  const { runWeb2UpgradeOperation } = await import("../deploy/linux/web2-upgrade-cli.ts");
  const root = dirname(dirname(f.journalPath));
  const keys = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "test-status",
    spki: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const priorPolicy = signRecord({
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    bindingDirectory: root,
    graph: { stateRoots: { readiness: root, jobs: join(root, "jobs") } },
  }, trust, keys.privateKey.export({ type: "pkcs8", format: "der" }));
  const save = async (name: string, data: unknown) => {
    const path = join(root, name);
    await writeFile(path, JSON.stringify(data), { mode: 0o600 });
    return path;
  };
  const runtimeProfileFile = await save("profile.json", {
    installationId, backendConfigurationFile: join(root, "unused"),
    wizardDirectory: root, pairingNonceDirectory: join(root, "unused"),
    frontPort: 12340, innerPort: 12341,
  });
  const serviceConfigurationFile = await save("service.json", {
    schema: "pirate.web2-local-installation/1", runtimeProfileFile, trust,
  });
  return async (service = true) => {
    const path = await save("operation.json", {
      schema: "pirate.linux-web2-upgrade-operation/1", controlDirectory: root,
      priorPolicy, trust, installationId, ...(service ? { serviceConfigurationFile } : {}),
    });
    const result = await runWeb2UpgradeOperation(path, "status");
    assert.ok("offline" in result && result.offline && result.state === "idle");
    assert.ok("pinJournalState" in result, "missing local pin status");
    return result.pinJournalState;
  };
}

const emptyJournal = {
  available: true, providerPresenceChecked: false, prepared: 0, running: 0,
  uncertain: 0, confirmed: 0, completedRemovals: 0, pendingRemovals: 0, reservedHolds: 0,
};

test("offline pin status distinguishes a lost purchase from a completed removal without touching storage", async t => {
  const f = await setup(t);
  const read = await statusReader(f);
  assert.deepEqual(await read(false), {
    available: false, providerPresenceChecked: false, reason: "service_configuration_absent",
  });
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  f.provider.retained = false;
  await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/);
  // The service is still using SQLite. A main-file-only read could miss
  // the entire purchase. Status must refuse rather than report zero.
  assert.deepEqual(await read(), {
    available: false, providerPresenceChecked: false, reason: "journal_not_quiescent",
  });
  await f.pins.close();
  const dir = dirname(f.journalPath);
  const snapshot = async () => ({
    files: await readdir(dir), body: await readFile(f.journalPath),
    modified: (await stat(f.journalPath, { bigint: true })).mtimeNs,
    directory: (await stat(dir, { bigint: true })).mtimeNs,
  });
  const before = await snapshot();
  assert.deepEqual(await read(), {
    ...emptyJournal, uncertain: 1, pendingRemovals: 1, reservedHolds: 3,
  });
  assert.deepEqual(await snapshot(), before);
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.removals, 0);
  await f.restart();
  f.provider.retained = true;
  assert.equal((await f.run(post, true)).status, 200);
  await f.pins.close();
  assert.deepEqual(await read(), {
    ...emptyJournal, completedRemovals: 1, reservedHolds: 3,
  });
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.removals, 1);
});

test("offline pin status separates confirmed and prepared pins and refuses a mismatched or damaged journal", async t => {
  const f = await setup(t);
  const read = await statusReader(f);
  assert.equal((await f.run()).status, 200);
  f.provider.offline = true;
  await assert.rejects(f.run(second), /community_storage_access_unconfirmed/);
  await f.pins.close();
  assert.deepEqual(await read(), { ...emptyJournal, confirmed: 1, prepared: 1, reservedHolds: 3 });
  const invalid = { available: false, providerPresenceChecked: false, reason: "journal_unavailable" };
  const db = new DatabaseSync(f.journalPath);
  try {
    db.exec("UPDATE pin_installation SET installation_id='unrelated-private-value'");
  } finally { db.close(); }
  assert.deepEqual(await read(), invalid);
  await writeFile(f.journalPath, "invalid-private-data");
  assert.deepEqual(await read(), invalid);
  const moved = f.journalPath + ".old";
  await rename(f.journalPath, moved);
  await symlink(moved, f.journalPath);
  assert.deepEqual(await read(), invalid);
  assert.equal(f.provider.adds, 1);
});

test("offline pin status reports claimed pins after shutdown and never treats missing or invalid state as zero", async t => {
  const f = await setup(t);
  const read = await statusReader(f);
  assert.equal((await f.run()).status, 200);
  await f.pins.close();
  const change = (sql: string) => {
    const db = new DatabaseSync(f.journalPath);
    try { db.exec(sql); } finally { db.close(); }
  };
  change("UPDATE funded_pins SET state='running', provider_receipt_json=NULL, result_json=NULL");
  assert.deepEqual(await read(), { ...emptyJournal, running: 1 });
  change("UPDATE funded_pins SET state='confirmed'");
  const invalid = { available: false, providerPresenceChecked: false, reason: "journal_unavailable" };
  assert.deepEqual(await read(), invalid);
  await rename(f.journalPath, f.journalPath + ".old");
  assert.deepEqual(await read(), invalid);
  await rename(dirname(f.journalPath), dirname(f.journalPath) + ".old");
  assert.deepEqual(await read(), {
    available: false, providerPresenceChecked: false, reason: "journal_absent",
  });
  await assert.rejects(stat(dirname(f.journalPath)), { code: "ENOENT" });
});

test("offline pin status reads a pre-video Song journal without migrating it", async t => {
  const f = await setup(t);
  const read = await statusReader(f);
  const result = await f.pins.pin(
    hashText("song-pin"),
    { sha256: hashText("song-grant"), period: "test", maximumAdds: 2 },
    await preparePin(bytes, "audio/mpeg"), bytes, "execute",
  );
  assert.equal(result.state, "confirmed");
  await f.pins.close();
  const db = new DatabaseSync(f.journalPath);
  try {
    db.exec("DROP TABLE video_pin_removals; DROP TABLE video_pin_removal_attempts");
  } finally { db.close(); }
  const before = await readFile(f.journalPath);
  assert.deepEqual(await read(), { ...emptyJournal, confirmed: 1 });
  assert.deepEqual(await readFile(f.journalPath), before);
});

test("operator reconciles one mounted 202 across restart without another buy", async t => {
  const { listenCommunityRelease } = await import("../deploy/linux/community-release-socket.ts");
  const { communityPinSocket } = await import("../deploy/linux/community-release-path.ts");
  const { socketFetch } = await import("./fixtures/community-pin-socket.ts");
  const f = await setup(t);
  const { service, attachment, deployment } = await mountedRelease(f, true);
  const root = dirname(dirname(f.journalPath));
  const key = join(root, "readback");
  const dispatch = async () => {
    const socket = await listenCommunityRelease(key, config.app.origin, service);
    try {
      return await socketFetch(communityPinSocket(key), await request(post));
    } finally {
      await socket.close();
    }
  };
  const status = await statusReader(f);
  f.provider.loseAdd = true;
  assert.equal((await dispatch()).status, 202);
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.retained, true);
  await f.pins.close();
  assert.deepEqual(await status(), { ...emptyJournal, uncertain: 1, reservedHolds: 3 });
  const { operatorCheck } = await import("./fixtures/pin-operator.ts");
  const check = await operatorCheck(root, f, installationId, { configuration: config, deployment }, attachment, post);
  const pending = f.reservations();
  const rotated = await f.vault.checkAndSave({
    requestId: crypto.randomUUID().replaceAll("-", ""),
    token: "next-offline-fixture",
    baseGeneration: 1,
  });
  assert.equal(rotated.state, "saved");
  t.mock.timers.enable({ apis: ["Date"], now: f.grant.expiresAt * 1000 });
  assert.deepEqual(await check(second), { state: "absent" });
  f.provider.retained = false;
  assert.deepEqual(await check(), { state: "pending" });
  assert.equal(f.provider.reads, 0);
  f.provider.retained = true;
  f.provider.list = () => Response.json({ Keys: { [cid]: { Type: "recursive" } } }, {status: 202});
  assert.deepEqual(await check(), { state: "pending" });
  f.provider.list = undefined;
  f.provider.corrupt = true;
  assert.deepEqual(await check(), { state: "pending" });
  assert.deepEqual(f.reservations(), pending);
  f.provider.corrupt = false;
  const reads = f.provider.reads;
  assert.deepEqual(await check(), { state: "confirmed" });
  assert.equal(f.provider.reads, reads + 1);
  assert.deepEqual(await status(), { ...emptyJournal, confirmed: 1 });
  const settled = f.reservations();
  assert.equal(settled.length, 3);
  assert.deepEqual(settled.map(r => r.actual), ["1", "1", String(bytes.length)]);
  const lookups = f.provider.lookups;
  assert.deepEqual(await check(), { state: "already_confirmed" });
  assert.equal(f.provider.lookups, lookups);
  await f.restart();
  assert.equal((await dispatch()).status, 200);
  assert.deepEqual(f.reservations(), settled);
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.removals, 0);
  t.diagnostic("Mounted 202, three holds, confirmed after readback, mounted 200 after restart, one add and zero removals.");
});

test("operator leaves prepared, shared and withdrawing purchases alone", async t => {
  const f = await setup(t);
  const { attachment, deployment } = await mountedRelease(f, true);
  const { operatorCheck } = await import("./fixtures/pin-operator.ts");
  const root = dirname(dirname(f.journalPath));
  const check = await operatorCheck(root, f, installationId, { configuration: config, deployment }, attachment, post);
  f.provider.offline = true;
  await assert.rejects(f.run(), /community_storage_access_unconfirmed/);
  await f.pins.close();
  assert.deepEqual(await check(), { state: "prepared" });
  f.provider.offline = false;
  await f.restart();
  await f.run(second);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  await f.pins.close();
  const holds = f.reservations();
  assert.deepEqual(await check(), { state: "shared_root" });
  await f.restart();
  f.provider.retained = false;
  await f.run(second, true);
  await assert.rejects(f.run(post, true), /video_pin_outcome_unknown/);
  await f.pins.close();
  f.provider.retained = true;
  assert.deepEqual(await check(), { state: "withdrawn" });
  assert.deepEqual(f.reservations(), holds);
  assert.equal(f.provider.adds, 2);
  assert.equal(f.provider.removals, 0);
});

test("operator refuses a changed hold before contacting the provider", async t => {
  const f = await setup(t);
  const { attachment, deployment } = await mountedRelease(f, true);
  const { operatorCheck } = await import("./fixtures/pin-operator.ts");
  const root = dirname(dirname(f.journalPath));
  const check = await operatorCheck(root, f, installationId, { configuration: config, deployment }, attachment, post);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  await f.pins.close();
  const db = new DatabaseSync(f.journalPath);
  try {
    db.exec("UPDATE spending_reservations SET amount='1' WHERE asset='pin_bytes'");
  } finally { db.close(); }
  const holds = f.reservations();
  const lookups = f.provider.lookups;
  await assert.rejects(check(), /pin_hold_changed/);
  assert.equal(f.provider.lookups, lookups);
  assert.deepEqual(f.reservations(), holds);
  assert.equal(f.provider.reads, 0);
  assert.equal(f.provider.adds, 1);
});

test("operator completes only outstanding settlements after an interrupted confirmation", async t => {
  const f = await setup(t);
  const { attachment, deployment } = await mountedRelease(f, true);
  const root = dirname(dirname(f.journalPath));
  const { operatorCheck } = await import("./fixtures/pin-operator.ts");
  const check = await operatorCheck(root, f, installationId, { configuration: config, deployment }, attachment, post);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  await f.pins.close();
  const change = (sql: string) => {
    const db = new DatabaseSync(f.journalPath);
    try { db.exec(sql); } finally { db.close(); }
  };
  change(`UPDATE funded_pins SET state='running';
    CREATE TRIGGER interrupt BEFORE UPDATE ON spending_reservations
    WHEN OLD.asset='pin_bytes' BEGIN SELECT RAISE(ABORT,'fixture_interruption'); END;`);
  await assert.rejects(check(), /fixture_interruption/);
  assert.deepEqual(f.reservations().map(r => r.actual), ["1", "1", null]);
  change("DROP TRIGGER interrupt");
  assert.deepEqual(await check(), { state: "confirmed" });
  const expected = ["1", "1", String(bytes.length)];
  assert.deepEqual(f.reservations().map(r => r.actual), expected);
  assert.deepEqual(f.reservations(true).map(r => r.spent), expected);
  assert.equal(f.provider.adds, 1);
  assert.equal(f.provider.removals, 0);
});

// A removal of 2026-12-24: sent once, the file is gone, and the site asked for ever.
test("a removal that was already sent ends by itself with the real answer for a missing file, and with no other", async (t) => {
  const message = `path '${cid}' is not pinned`;
  const f = await setup(t);
  await f.run();
  f.provider.loseRemove = true;
  await assert.rejects(f.run(post, true));
  await f.restart();
  for (const [answer, status] of [
    [{ Message: "bad request", Code: 1, Type: "error" }, 400],
    [{ Message: `invalid path "${cid}"`, Code: 1, Type: "error" }, 400],
    [{ Message: `path '${second}' is not pinned`, Code: 1, Type: "error" }, 400],
    [{ Message: message, Code: 0, Type: "error" }, 400],
    [{ Message: message, Code: 1, Type: "warning" }, 400],
    [{ Message: message, Code: 1, Type: "error", Extra: true }, 400],
    [{ Message: message, Code: 1, Type: "error" }, 429],
    [{ Message: message, Code: 1, Type: "error" }, 500],
    [{ Keys: {} }, 200],
  ] as const) {
    f.provider.list = () => Response.json(answer, { status });
    await assert.rejects(
      () => f.run(post, true),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "video_unpin_pending" &&
        err.status === 503,
    );
  }
  f.provider.list = () => Response.json({ Message: message, Code: 1, Type: "error" }, { status: 400 });
  const removed = await f.run(post, true);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { removed: true });
  assert.equal(f.provider.removals, 1);
  // It is over: the provider is not asked again.
  const lookups = f.provider.lookups;
  assert.equal((await f.run(post, true)).status, 200);
  assert.equal(f.provider.lookups, lookups);
});
