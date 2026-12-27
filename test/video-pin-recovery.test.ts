import assert from "node:assert/strict";
import {
  encodeDeployData, erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode, getAddress, hashTypedData,
} from "viem";
import { dirname, join } from "node:path";
import { mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { backup, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { signServiceRequest } from "../packages/moderation/pairing.ts";
import { OWNER_PIN_REMOVE_PATH, pinOperationId } from "../packages/release/artifacts.ts";
import { ownerReleaseKey } from "../packages/release/owner-release.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import {
  videoPinRequest,
  videoPinScope,
} from "../packages/community-media/video-pin.ts";
import {
  ownerGrantDigest,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { communityReleaseService, type CommunityReleaseInputs } from "../deploy/linux/community-release-service.ts";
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
    gatewayStatus: 200,
    reads: 0,
    lookups: 0,
    adds: 0,
    removals: 0,
    offline: false,
    kept: [] as string[],
    elsewhere: "",
    accepted: token,
    asked: [] as string[],
    refuseAdd: false,
    loseAdd: false,
    loseRemove: false,
    list: undefined as undefined | (() => Response),
    remove: undefined as undefined | (() => Response | Promise<Response>),
  };
  const send = async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/api/v0/add") {
      provider.adds++;
      if (provider.refuseAdd) return new Response("full", { status: 402 });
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
    return new Response(provider.corrupt ? new Uint8Array(content.length) : content, { status: provider.gatewayStatus });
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
async function comeBack(t: TestContext, f: Awaited<ReturnType<typeof setup>>, replaced: boolean, sharedOnly = false) {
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
  if (sharedOnly) {
    // Offline inspection validates all purchase results. Include one live
    // reference and no unrelated completed withdrawals in these cases.
    copied.prepare("INSERT INTO funded_pins VALUES(?,'r','g',?,'confirmed',NULL,?,1)")
      .run("shared", canonical(kept), canonical({ ...kept, retained: true, verifiedAt: 1, gateway: config.app.origin }));
    copied.prepare("INSERT INTO pin_credentials VALUES('shared',1)").run();
  } else {
    stored("gone", gone);
    copied.exec("INSERT OR IGNORE INTO video_pin_removals VALUES('gone',1)");
    if (!replaced) stored("kept", kept);
  }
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

// A matching file is portable across buckets. Only a saved bucket name
// identifies the destination of an old removal.
const returnedKey = (id: string, bucket: string) =>
  Buffer.from(`${id}:fixture-${id}:${bucket}`).toString("base64");

for (const giveUp of [false, true])
  test(`returned storage checks the bucket even with a shared file, ${giveUp ? "old storage gone" : "right key follows"}`, async t => {
    const original = returnedKey("original", "media-files");
    const replacement = returnedKey("replacement", "other-files");
    const f = await setup(t, bytes, original);
    assert.equal((await f.run()).status, 200);
    const site = await comeBack(t, f, false, true);
    f.provider.accepted = replacement;
    f.provider.retained = false; // Only the other file in provider.kept is present here.
    const rejected = await save(site.vault, replacement, null);
    assert.equal(rejected.state, "other-bucket");
    assert.equal(await site.vault.activeGeneration(), null);
    if (giveUp) {
      assert.equal((await save(site.vault, replacement, null, true)).state, "saved");
      assert.equal(await site.vault.goneThrough(), 1);
      const before = f.provider.lookups;
      assert.equal((await site.run(true)).status, 200);
      assert.deepEqual([f.provider.lookups, f.provider.removals], [before, 0]);
      const db = new DatabaseSync(join(site.stateRoot, "community-pin-journal/pin-journal.sqlite"), { readOnly: true });
      try {
        assert(db.prepare("SELECT 1 FROM pin_removals_impossible WHERE operation_id=?").get(hashJson(videoPinScope(config, post, "video"))));
      } finally { db.close(); }
    } else {
      const right = returnedKey("rotated", "media-files");
      f.provider.accepted = right;
      f.provider.retained = true;
      assert.equal((await save(site.vault, right, null)).state, "saved");
      assert.equal((await site.run(true)).status, 200);
      assert.deepEqual([f.provider.removals, f.provider.retained], [0, true]);
    }
  });

test("a second bucket keeps the same video even after loss of the first purchase", async t => {
  const f = await setup(t, bytes, returnedKey("original", "media-files"));
  assert.equal((await f.run()).status, 200);
  // The original manifest names the bucket. The held video lost its purchase and generation.
  const id = hashJson(videoPinScope(config, post, "video"));
  const db = new DatabaseSync(f.journalPath);
  try {
    db.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(id);
    db.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(id);
    db.prepare("DELETE FROM pin_storage_buckets WHERE operation_id=?").run(id);
    db.exec("INSERT INTO pin_storage_buckets VALUES('manifest','media-files'); INSERT INTO pin_credentials VALUES('manifest',1)");
    // Another purchase still names these bytes when the first one goes missing.
    db.prepare("INSERT INTO funded_pins VALUES(?,'r','g',?,'confirmed',NULL,?,1)")
      .run("original", canonical(intent), canonical({ ...intent, retained: true, verifiedAt: 1, gateway: config.app.origin }));
    db.prepare("INSERT INTO video_pin_removals(operation_id) VALUES(?)").run(id);
  } finally { db.close(); }
  const site = await comeBack(t, f, false, true);
  f.provider.accepted = returnedKey("replacement", "other-files");
  f.provider.retained = false;
  assert.equal((await save(site.vault, f.provider.accepted, null, true)).state, "saved");
  assert.equal(await site.vault.goneThrough(), 1);
  const run = async (remove: boolean) => site.pins.video(await request(second, remove), config, f.grant, async () => {});
  assert.equal((await run(false)).status, 200);
  assert.equal(f.provider.retained, true);
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await (await run(true)).json(), { kept: "community_return" });
  assert.deepEqual([f.provider.removals, f.provider.retained], [0, true]);
});

test("returned storage without the old bucket name keeps a withdrawal closed across restart despite a shared file", async t => {
  const f = await setup(t);
  assert.equal((await f.run()).status, 200);
  const site = await comeBack(t, f, false, true);
  f.provider.retained = false;
  f.provider.accepted = returnedKey("replacement", "other-files");
  assert.equal((await save(site.vault, f.provider.accepted, null)).state, "saved");
  const before = f.provider.lookups;
  assert.deepEqual(await (await site.run(true)).json(), { kept: "community_return" });
  await site.pins.close();
  const journalPath = join(site.stateRoot, "community-pin-journal/pin-journal.sqlite");
  const read = await statusReader({ ...f, journalPath });
  assert.partialDeepStrictEqual(await read(), {
    providerPresenceChecked: false, pendingRemovals: 0, completedRemovals: 0, protectedRemovals: 1,
  });
  const { lease, channel, send } = f, stateRoot = site.stateRoot;
  const vault = await openCommunityMediaVault({ stateRoot, lease, channel, keyRef: "community-media", keyGeneration: 1, installationId, send });
  const pins = await openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
  try {
    assert.deepEqual(await (await pins.video(await request(post, true), config, f.grant, async () => {})).json(), { kept: "community_return" });
  } finally { await pins.close(); }
  assert.deepEqual([f.provider.lookups, f.provider.removals], [before, 0]);
});

// Both purchases must be remembered regardless of which withdrawal came first.
// A second return must grow the inventory without forgetting the first post.
for (const olderFirst of [true, false]) for (const twice of [true, false])
  test(`returned shared video, older first=${olderFirst}, two returns=${twice}`, async t => {
    const key = returnedKey("original", "media-files");
    const f = await setup(t, bytes, key);
    assert.equal((await f.run()).status, 200);
    let site = await comeBack(t, f, false);
    assert.equal((await save(site.vault, key, null)).state, "saved");
    const ask = async (id: string, remove: boolean) =>
      site.pins.video(await request(id, remove), config, f.grant, async () => {});
    assert.equal((await ask(second, false)).status, 200);
    if (twice) {
      await site.pins.close();
      site = await comeBack(t, { ...f, journalPath: join(site.stateRoot, "community-pin-journal/pin-journal.sqlite") }, false);
    }
    const before = f.provider.lookups;
    for (const id of olderFirst ? [post, second] : [second, post]) {
      assert.deepEqual(await (await ask(id, true)).json(), { kept: "community_return" });
      assert.deepEqual([f.provider.lookups, f.provider.removals, f.provider.retained], [before, 0, true]);
    }
  });

test("a new address on a returned site still needs confirmation of removal", async t => {
  const f = await setup(t);
  const site = await comeBack(t, f, false);
  assert.equal((await save(site.vault, "offline-fixture", null)).state, "saved");
  assert.equal((await site.run()).status, 200);
  f.provider.loseRemove = true;
  await assert.rejects(site.run(true), /lost remove/);
  assert.deepEqual(await (await site.run(true)).json(), { removed: true });
  assert.deepEqual([f.provider.removals, f.provider.retained], [1, false]);
});

// Ways to fail: the new server has no token of the old number, so a file that was
// half sent and one that must go wait for ever; the old number means a later token
// of the new server; a file is sent and paid for twice; a site that never replaced
// its token starts at another number and loses its files; a token of another bucket
// is saved as the first one, or found right by a file that the lost site had removed.
for (const replaced of [true, false])
  test(`after a return ${replaced ? "the first new token stands in for the replaced ones of" : "the only token has the same number as on"} the lost server`, async (t) => {
    const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
    const firstKey = key("FIRST", "community-files");
    const secondKey = key("SECOND", "community-files");
    const otherBucketKey = key("OTHER", "other-files");
    const f = await setup(t, bytes, firstKey);
    if (replaced) await save(f.vault, firstKey, 1);
    f.provider.loseAdd = true;
    assert.equal((await f.run()).status, 202);

    const { vault, run } = await comeBack(t, f, replaced);
    const first = replaced ? 4 : 1;
    if (replaced) await assert.rejects(run(), /media_storage_credential_missing/);
    assert.deepEqual(await save(vault, "wrong-bucket", null), { state: "other-bucket" });
    assert.equal(await vault.activeGeneration(), null);
    assert.deepEqual(await save(vault, firstKey, null), { state: "saved", generation: first, recovered: false });
    assert.deepEqual(await save(vault, otherBucketKey, first), { state: "other-bucket", bucket: "community-files" });
    assert.deepEqual(await save(vault, secondKey, first), { state: "saved", generation: first + 1, recovered: false });
    assert.equal((await run()).status, 200);
    f.provider.accepted = secondKey;
    assert.deepEqual(await (await run(true)).json(), { kept: "community_return" });
    assert.deepEqual([f.provider.adds, f.provider.removals, f.provider.retained], [1, 0, true]);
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
  assert.deepEqual(await (await run(true)).json(), { kept: "community_return" });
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
    assert.deepEqual(await (await second.run(true)).json(), { kept: "community_return" });
    assert.deepEqual([f.provider.lookups, f.provider.removals, f.provider.retained], [...before, retained]);
    const journal = new DatabaseSync(join(second.stateRoot, "community-pin-journal/pin-journal.sqlite"), { readOnly: true });
    t.after(() => journal.close());
    assert.equal(journal.prepare("SELECT count(*) AS n FROM pin_removals_impossible").get()!.n, 1);
  });

test("a running site with stored files refuses another bucket with nothing written, accepts the same bucket, and says try again if the key agent is silent", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const firstKey = key("FIRST", "community-files");
  const sameBucketKey = key("SECOND", "community-files");
  const otherBucketKey = key("THIRD", "other-files");
  const f = await setup(t, bytes, firstKey);
  assert.equal((await f.run()).status, 200);
  const vaultDir = join(dirname(dirname(f.journalPath)), "community-media-vault");
  const beforeFiles = (await readdir(vaultDir)).sort();

  // Another bucket and an unparseable key are refused before beforeCommit or any disk write.
  let staged = 0;
  const checkRefused = async (candidate: string) => {
    const out = await f.vault.checkAndSave({
      requestId: crypto.randomUUID().replaceAll("-", ""),
      token: candidate,
      baseGeneration: 1,
      beforeCommit: async () => { staged++; },
    });
    assert.deepEqual(out, { state: "other-bucket", bucket: "community-files" });
  };
  await checkRefused(otherBucketKey);
  await checkRefused("a-key-of-another-shape");
  assert.equal(staged, 0, "beforeCommit must not run when another bucket is refused");
  assert.equal(await f.vault.activeGeneration(), 1);
  assert.deepEqual((await readdir(vaultDir)).sort(), beforeFiles, "nothing may be written to the vault");
  // oldStorageGone is refused on a running site.
  await assert.rejects(
    save(f.vault, otherBucketKey, 1, true),
    /media_storage_input_invalid/,
  );

  // When the key agent is silent, checking the active bucket returns unavailable ("try again"), not other-bucket.
  const silentVault = await openCommunityMediaVault({
    stateRoot: dirname(dirname(f.journalPath)),
    lease: f.lease,
    channel: { ...f.channel, withKey: async () => { throw new Error("key_agent_silent"); } },
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send: f.send,
  });
  t.after(() => silentVault.dispose());
  for (const candidate of [otherBucketKey, sameBucketKey]) {
    assert.deepEqual(
      await silentVault.checkAndSave({
        requestId: crypto.randomUUID().replaceAll("-", ""),
        token: candidate,
        baseGeneration: 1,
        beforeCommit: async () => { staged++; },
      }),
      { state: "unavailable", unreadable: true },
    );
  }
  assert.equal(staged, 0);
  assert.equal(await f.vault.activeGeneration(), 1);
  assert.deepEqual((await readdir(vaultDir)).sort(), beforeFiles);

  // A new key of the same bucket is accepted, and its answer after a return cannot prove removal.
  assert.deepEqual(await save(f.vault, sameBucketKey, 1), { state: "saved", generation: 2, recovered: false });
  assert.equal(await f.vault.activeGeneration(), 2);
  const ret = await comeBack(t, f, true);
  assert.deepEqual(await save(ret.vault, "wrong-bucket", null), { state: "other-bucket" });
  f.provider.accepted = sameBucketKey;
  assert.equal((await save(ret.vault, sameBucketKey, null)).state, "saved");
  f.provider.retained = false;
  assert.deepEqual(await (await ret.run(true)).json(), { kept: "community_return" });

  // When the saved key itself has an unreadable shape on a site with stored files, replacing refuses with unreadable ("try again").
  const opaque = await setup(t, bytes, "offline-fixture");
  assert.equal((await opaque.run()).status, 200);
  assert.deepEqual(await save(opaque.vault, otherBucketKey, 1), { state: "unavailable", unreadable: true });
  assert.deepEqual(await save(opaque.vault, sameBucketKey, 1), { state: "unavailable", unreadable: true });
  assert.equal(await opaque.vault.activeGeneration(), 1);
});

test("the word of the owner does not count if the token sees the files of the lost site", async (t) => {
  const key = returnedKey("original", "media-files");
  const f = await setup(t, bytes, key);
  assert.equal((await f.run()).status, 200);
  const { vault, run } = await comeBack(t, f, false);
  assert.deepEqual(await save(vault, key, null, true), { state: "saved", generation: 1, recovered: false });
  assert.deepEqual(await (await run(true)).json(), { kept: "community_return" });
  assert.deepEqual([f.provider.removals, f.provider.retained], [0, true]);
});

// Ways to fail: the ended key is asked for ever, so the removal stays open and holds a
// place of the member; a key of another bucket is asked, and its "not pinned" ends the
// removal or its own file with the same content is removed; a key whose bucket cannot be
// read counts as one of the same bucket; a lost answer to the new key leaves it open.
test("a removal goes through the key that replaced an ended one, and another bucket is refused", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const old = key("FIRST", "community-files"), other = key("SECOND", "other-files"), next = key("THIRD", "community-files");
  const f = await setup(t, bytes, old);
  assert.equal((await f.run()).status, 200);
  // Another bucket and an unreadable shape are refused before saving.
  assert.deepEqual(await save(f.vault, other, 1), { state: "other-bucket", bucket: "community-files" });
  assert.deepEqual(await save(f.vault, "a-key-of-another-shape", 1), { state: "other-bucket", bucket: "community-files" });
  f.provider.asked = [];
  for (const retained of [true, false]) {
    Object.assign(f.provider, { accepted: other, retained });
    await assert.rejects(f.run(post, true));
  }
  assert.deepEqual([new Set(f.provider.asked), f.provider.removals], [new Set([old]), 0]);

  assert.deepEqual(await save(f.vault, next, 1), { state: "saved", generation: 2, recovered: false });
  Object.assign(f.provider, { accepted: next, retained: true, loseRemove: true });
  await assert.rejects(f.run(post, true), /lost remove/);
  await f.restart();
  assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
  assert.deepEqual([f.provider.removals, f.provider.retained], [1, false]);
});

// Ways to fail: a rotated key of the same bucket is ignored, or another bucket is saved after it.
test("a removal uses the newest key of its own bucket, and a later key for another bucket is refused", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const old = key("FIRST", "community-files"), next = key("SECOND", "community-files"), other = key("THIRD", "other-files");
  const f = await setup(t, bytes, old);
  assert.equal((await f.run()).status, 200);
  assert.deepEqual(await save(f.vault, next, 1), { state: "saved", generation: 2, recovered: false });
  assert.deepEqual(await save(f.vault, other, 2), { state: "other-bucket", bucket: "community-files" });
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
    await Promise.race([
      removal.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref()),
    ]);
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

// After a normal update only the older of two purchases lacks a bucket
// name. Either removal can get stuck, or remove the other owner's file.
for (const kind of ["song", "video"])
  for (const olderFirst of [true, false])
    test(`without a return, shared ${kind} survives an update and releases the ${olderFirst ? "older" : "newer"} reference first`, async t => {
      const f = await setup(t, bytes, returnedKey("active", "media-files"));
      const add = async (id: typeof post) => {
        if (kind === "video") return assert.equal((await f.run(id)).status, 200);
        const sha256 = ownerReleaseKey(f.grant, id);
        const result = await f.pins.pin(pinOperationId(sha256, "audio"), { sha256, period: "2026-12", maximumAdds: 3 },
          await preparePin(bytes, "audio/mpeg"), bytes, "execute");
        assert.equal(result.state, "confirmed");
      };
      const remove = async (id: typeof post) => {
        if (kind === "video") return f.run(id, true);
        const { communityId, configurationRevision, communityKey, installationId, directory, controller } = config;
        const origin = config.app.origin, issuedAt = Math.floor(Date.now() / 1000);
        const signed = await signServiceRequest(publisher, {
          action: "release_pin_remove", serviceOrigin: origin, communityOrigin: origin, communityId, configurationRevision,
          nonce: hashText(crypto.randomUUID()), issuedAt, expiresAt: issuedAt + 120,
        }, { jobId: id, role: "audio" });
        return f.pins.remove(new Request(origin + OWNER_PIN_REMOVE_PATH, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signed),
        }), {
          origin, ownerGrant: f.grant, currentConfiguration: async () => config,
          pairings: [{ schema: "pirate.managed-pairing/2", chainId: 6343, communityKey, installationId, communityId,
            directory, controller, communityOrigin: origin, serviceOrigin: origin, enabled: true, budgetPeriod: "test", requestCap: 10 }],
        });
      };
      await add(post);
      await f.pins.close();
      const old = new DatabaseSync(f.journalPath);
      try { old.exec("DROP TABLE pin_storage_buckets"); } finally { old.close(); }
      await f.restart();
      await add(second);
      const before = f.provider.lookups;
      assert.deepEqual(await (await remove(olderFirst ? post : second)).json(), { removed: true });
      assert.deepEqual([f.provider.lookups, f.provider.removals, f.provider.retained], [before, 0, true]);
      await f.restart();
      assert.deepEqual(await (await remove(olderFirst ? second : post)).json(), { removed: true });
      assert.deepEqual([f.provider.removals, f.provider.retained], [1, false]);
      const journal = new DatabaseSync(f.journalPath, { readOnly: true });
      try { assert.equal(journal.prepare("SELECT count(*) n FROM pin_returned_doubt").get()?.n, 0); }
      finally { journal.close(); }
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

// Identical bytes cannot prove which purchase succeeded. Only the closed
// refusal can be ruled out, and only while its evidence still agrees.
for (const fault of ["worker", "operator", "pending", "empty", "timeout", "missing", "damaged", "result", "intent", "request"])
  test(`ordinary restart after a refused add and a lost reply: ${fault}`, async t => {
    const f = await setup(t);
    f.provider.refuseAdd = true;
    assert.deepEqual(await (await f.run()).json(), { state: "refused" });
    if (fault !== "pending") assert.deepEqual(await (await f.run(post, true)).json(), { removed: true });
    assert.equal(f.provider.retained, false);
    f.provider.refuseAdd = false;
    f.provider.loseAdd = true;
    assert.equal((await f.run(second)).status, 202);
    const holds = f.reservations();
    await f.pins.close();
    const id = hashJson(videoPinScope(config, post, "video"));
    const db = new DatabaseSync(f.journalPath);
    try {
      const change = (field: string, value: string | null) =>
        assert.equal(db.prepare(`UPDATE funded_pins SET ${field}=? WHERE operation_id=?`).run(value, id).changes, 1);
      if (fault === "empty") change("provider_receipt_json", canonical({ status: 402, bodySha256: hashText("") }));
      if (fault === "timeout") change("provider_receipt_json", canonical({ status: 408, bodySha256: hashText("timeout") }));
      if (fault === "missing") change("provider_receipt_json", null);
      if (fault === "damaged") change("provider_receipt_json", "{");
      if (fault === "result") change("result_json", canonical({ ...intent, retained: true }));
      if (fault === "intent") change("intent_json", canonical({ ...intent, byteLength: bytes.length + 1 }));
      if (fault === "request") change("request_hash", hashText("another request"));
    } finally { db.close(); }
    const closed = fault === "worker" || fault === "operator";
    if (fault !== "worker") {
      const { attachment, deployment } = await mountedRelease(f, true);
      const { operatorCheck } = await import("./fixtures/pin-operator.ts");
      const check = await operatorCheck(dirname(dirname(f.journalPath)), f, installationId,
        { configuration: config, deployment }, attachment, second);
      assert.deepEqual(await check(), { state: closed ? "confirmed" : "shared_root" });
    }
    await f.restart();
    assert.equal((await f.run(second)).status, closed ? 200 : 202);
    if (closed) assert.equal(f.reservations().filter(r => r.status === "settled").length, 3);
    else assert.deepEqual(f.reservations(), holds);
    assert.equal(f.provider.adds, 2);
    assert.equal(f.provider.removals, 0);
  });

for (const pending of ["lookup", "gateway"])
  test(`ordinary worker requires a final ${pending} even with plausible 202 data`, async t => {
    const f = await setup(t);
    f.provider.loseAdd = true;
    assert.equal((await f.run()).status, 202);
    const holds = f.reservations();
    assert.deepEqual(holds.map(row => [row.status, row.actual]), Array(3).fill(["reserved", null]));
    await f.restart();
    if (pending === "lookup")
      f.provider.list = () => Response.json({ Keys: { [cid]: { Type: "recursive" } } }, { status: 202 });
    else f.provider.gatewayStatus = 202;
    assert.equal((await f.run()).status, 202);
    assert.equal(await f.state(), "uncertain");
    assert.deepEqual(f.reservations(), holds);
    f.provider.list = undefined;
    f.provider.gatewayStatus = 200;
    assert.equal((await f.run()).status, 200);
    assert.deepEqual(f.reservations().map(row => row.actual), ["1", "1", String(bytes.length)]);
    assert.equal(f.provider.adds, 1);
    assert.equal(f.provider.removals, 0);
  });

test("ordinary uncertain readback cannot settle from a later purchase of identical bytes", async t => {
  const f = await setup(t);
  f.provider.loseAdd = true;
  assert.equal((await f.run()).status, 202);
  f.provider.loseAdd = false;
  assert.equal((await f.run(second)).status, 200);
  const holds = f.reservations();
  await f.restart();
  assert.equal((await f.run()).status, 202);
  assert.deepEqual(f.reservations(), holds);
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
  const fbKey = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const firstKey = fbKey("FIRST", "community-files");
  const nextKey = fbKey("NEXT", "community-files");
  const f = await setup(t, bytes, firstKey);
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
    token: nextKey,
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

// Ways to fail: a returned site samples only the newest three rows so removing
// the two newest videos after the copy falsely refuses its own bucket; it asks
// for roots one by one or all at once; or an unanswered provider check is
// treated as "other-bucket" and offers "Old storage is gone".
test("after a return the site samples across kinds and ages, checks a few at a time, and treats an unanswered provider as try again", async (t) => {
  const f = await setup(t);
  const root = dirname(dirname(dirname(f.journalPath)));
  const at = (...parts: string[]) => join(root, "return-sampled", ...parts);
  for (const sub of [
    "opened/state/wizard/community-pin-journal",
    "opened/keys",
    "opened/setup/public",
    "state/maintenance",
    "state/data",
    "state/plans",
    "state/wizard",
    "state/service",
    "keys",
    "setup/public",
  ]) {
    await mkdir(at(sub), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(at("opened/state/wizard/community-pin-journal/pin-journal.sqlite"));
  db.exec(
    "CREATE TABLE funded_pins(operation_id TEXT PRIMARY KEY, intent_json TEXT, state TEXT, created_at INTEGER);" +
      "CREATE TABLE pin_credentials(operation_id TEXT PRIMARY KEY, generation INTEGER);" +
      "CREATE TABLE video_pin_removals(operation_id TEXT PRIMARY KEY, completed INTEGER);",
  );
  const videos: { videoCid: string; manifestCid: string }[] = [];
  for (let i = 1; i <= 6; i++) {
    const vid = await preparePin(new TextEncoder().encode(`video-bytes-${i}`), "video/mp4");
    const man = await preparePin(new TextEncoder().encode(JSON.stringify({ video: i })), "application/json");
    db.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run(`vid-${i}`, JSON.stringify(vid), "confirmed", i * 10);
    db.prepare("INSERT INTO pin_credentials VALUES(?,?)").run(`vid-${i}`, 1);
    db.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run(`man-${i}`, JSON.stringify(man), "confirmed", i * 10 + 1);
    db.prepare("INSERT INTO pin_credentials VALUES(?,?)").run(`man-${i}`, 1);
    videos.push({ videoCid: vid.uri.slice(7), manifestCid: man.uri.slice(7) });
  }
  db.close();
  await writeFile(
    at("opened/state/wizard/web2-wizard-original.json"),
    JSON.stringify({
      schema: "pirate.web2-wizard-original/1",
      revision: 1,
      phase: "running",
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }),
    { mode: 0o600 },
  );
  await writeFile(at("opened/setup/public/identities.json"), "{}", { mode: 0o600 });
  await placeCommunityReturn({
    opened: at("opened"),
    copySha256: "b".repeat(64),
    state: at("state"),
    keys: at("keys"),
    setup: at("setup"),
  });

  const returnedTokens = JSON.parse(
    await readFile(at("state/wizard/community-media-vault/returned-tokens.json"), "utf8"),
  ) as { roots: string[] };
  assert.equal(returnedTokens.roots.length, 12, "a fair number of files across kinds and ages must be sampled");
  assert.ok(returnedTokens.roots.includes(videos[0]!.videoCid), "oldest video must be sampled");
  assert.ok(returnedTokens.roots.includes(videos[0]!.manifestCid), "oldest manifest must be sampled");
  assert.ok(returnedTokens.roots.includes(videos[5]!.videoCid), "newest video must be sampled");
  assert.ok(returnedTokens.roots.includes(videos[5]!.manifestCid), "newest manifest must be sampled");

  // Simulate removing the two newest videos (4 pins) after the copy.
  const surviving = new Set(
    videos.slice(0, 4).flatMap((v) => [v.videoCid, v.manifestCid]),
  );
  let active = 0;
  let maxConcurrent = 0;
  let askedRoots: string[] = [];
  let failOnCall = 0;
  const resetTrace = (failAt = 0) => {
    active = 0;
    maxConcurrent = 0;
    askedRoots = [];
    failOnCall = failAt;
  };
  const send = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    if (url.pathname === "/api/v0/pin/ls" && !url.searchParams.has("arg")) {
      return filebasePinLs(url, []);
    }
    const arg = url.searchParams.get("arg") ?? "";
    askedRoots.push(arg);
    const callNo = askedRoots.length;
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      // Yield across a microtask + timer so concurrent batch calls overlap deterministically without waiting in real time.
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (failOnCall > 0 && callNo === failOnCall) {
        return new Response("provider down", { status: 503 });
      }
      if (token === "same-bucket" && surviving.has(arg)) {
        return filebasePinLs(url, [arg]);
      }
      return filebaseMissing(arg);
    } finally {
      active--;
    }
  };

  const vault = await openCommunityMediaVault({
    stateRoot: at("state/wizard"),
    lease: f.lease,
    channel: f.channel,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send,
  });
  t.after(() => vault.dispose());

  // Provider outage on a later batch (after batch 1 returned missing) must say "unavailable" (try again), never "other-bucket".
  resetTrace(5);
  assert.deepEqual(await save(vault, "wrong-bucket", null), { state: "unavailable" });
  assert.equal(askedRoots.length, 6, "must stop after the batch where the provider failed");
  assert.ok(maxConcurrent > 1 && maxConcurrent <= 3, `expected small batch concurrency 2..3, got ${maxConcurrent}`);

  // Even with oldStorageGone=true, an unanswered provider must never commit oldBucketGone.
  resetTrace(5);
  assert.deepEqual(await save(vault, "wrong-bucket", null, true), { state: "unavailable" });
  assert.equal(await vault.activeGeneration(), null);

  // Only when all 12 sampled files definitely report missing does the site return "other-bucket".
  resetTrace(0);
  assert.deepEqual(await save(vault, "wrong-bucket", null), { state: "other-bucket" });
  assert.equal(askedRoots.length, 12, "must check every sampled root before refusing as other-bucket");
  assert.ok(maxConcurrent > 1 && maxConcurrent <= 3, `expected small batch concurrency 2..3, got ${maxConcurrent}`);
  assert.equal(await vault.activeGeneration(), null);

  // The real bucket (missing the two newest videos removed after the copy) succeeds on the first small batch.
  resetTrace(0);
  assert.deepEqual(await save(vault, "same-bucket", null), { state: "saved", generation: 1, recovered: false });
  assert.equal(askedRoots.length, 3, "must stop after the first small batch finds a surviving file");
});

// Ways to fail: HTTP 402 on a video or song pin is hidden from /v1/media-room,
// flickers when freeRefusedPin resets the row after 10 minutes, disappears on
// restart, or stays stuck after Filebase accepts a pin or the post is removed.
test("Filebase HTTP 402 surfaces storagePlanFullAt over the host socket across restarts and refusal resets, and clears on success or removal", async (t) => {
  const { listenCommunityRelease } = await import("../deploy/linux/community-release-socket.ts");
  const { communityPinSocket } = await import("../deploy/linux/community-release-path.ts");
  const { readMediaDisk } = await import("../packages/community-media/room.ts");
  const { REFUSAL_PAUSE_MS } = await import("../deploy/linux/community-video-pins.ts");
  const { socketFetch } = await import("./fixtures/community-pin-socket.ts");

  const host = await communityStorageHost(installationId);
  t.after(() => host.close());
  let now = Date.now();
  let full = true;
  let retained = false;
  const send = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/api/v0/pin/ls") {
      return filebasePinLs(url, retained ? [cid] : []);
    }
    if (url.pathname === "/api/v0/add") {
      if (full) return new Response(JSON.stringify({ Message: "plan limit reached" }), { status: 402 });
      retained = true;
      return Response.json({ Hash: cid });
    }
    if (url.pathname === "/api/v0/pin/rm") {
      retained = false;
      return Response.json({ Pins: [cid] });
    }
    assert.equal(url.pathname, "/ipfs/" + cid);
    return new Response(bytes);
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
  t.after(() => vault.dispose());
  await vault.checkAndSave({
    requestId: crypto.randomUUID().replaceAll("-", ""),
    token: "plan-token",
    baseGeneration: null,
  });
  const openPins = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: host.lease,
      vault,
      installationId,
      send,
      now: () => now,
    });
  let pins = await openPins();
  t.after(() => pins.close());

  const key = join(host.root, "readback");
  const listener = await listenCommunityRelease(
    key,
    config.app.origin,
    async () => new Response(null, { status: 404 }),
    undefined,
    host.root,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    () => pins.storagePlanFull(),
  );
  t.after(() => listener.close());
  const askDisk = () =>
    readMediaDisk(
      { fetch: (req: Request) => socketFetch(communityPinSocket(key), req) } as Fetcher,
      config.app.origin,
    );

  // Healthy before any HTTP 402.
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // First video pin hits HTTP 402 -> storagePlanFullAt surfaces over /v1/media-room.
  const grant = windowGrant(Math.floor(now / 1000) - 60, Math.floor(now / 1000) + 7200);
  const fullAt = now;
  const first = await pins.video(await request(post), config, grant, async () => {});
  assert.equal(first.status, 503);
  assert.equal((await askDisk())?.storagePlanFullAt, fullAt);

  // Surviving a host process restart: re-seeded from funded_pins + pin_adds_sent without any new stored form.
  await pins.close();
  pins = await openPins();
  assert.equal((await askDisk())?.storagePlanFullAt, fullAt);

  // After 10 minutes freeRefusedPin resets the pin to prepared (503 { state: "absent" }), keeping the same timestamp (no flicker).
  now = fullAt + REFUSAL_PAUSE_MS + 1;
  const freed1 = await pins.video(await request(post), config, grant, async () => {});
  assert.equal(freed1.status, 503);
  assert.deepEqual(await freed1.json(), { state: "absent" });
  assert.equal((await askDisk())?.storagePlanFullAt, fullAt);

  // Resending while still full hits 402 again and keeps the original timestamp.
  const second402 = await pins.video(await request(post), config, grant, async () => {});
  assert.equal(second402.status, 503);
  assert.deepEqual(await second402.json(), { state: "refused" });
  assert.equal((await askDisk())?.storagePlanFullAt, fullAt);

  // Once the plan is raised and Filebase accepts the next retry, storagePlanFullAt clears immediately.
  now += REFUSAL_PAUSE_MS + 1;
  const freed2 = await pins.video(await request(post), config, grant, async () => {});
  assert.equal(freed2.status, 503);
  assert.deepEqual(await freed2.json(), { state: "absent" });
  full = false;
  assert.equal((await pins.video(await request(post), config, grant, async () => {})).status, 200);
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // If a second post hits 402 and is then removed, storagePlanFullAt clears without needing another add.
  full = true;
  now += 60_000;
  const secondFullAt = now;
  assert.equal((await pins.video(await request(second), config, grant, async () => {})).status, 503);
  assert.equal((await askDisk())?.storagePlanFullAt, secondFullAt);
  assert.equal((await pins.video(await request(second, true), config, grant, async () => {})).status, 200);
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);
});

// Ways to fail:
// 1. A deleted (404/400) or suspended/full (402) bucket maps to "unavailable"
//    ("Couldn't reach Filebase") instead of "declined" with its reason.
// 2. hasStoredFiles in community-media-bootstrap.ts counts old rows from a
//    given-up bucket, trapping an empty replacement bucket after oldStorageGone.
test("deleted or suspended buckets are declined (not unreachable) and given-up buckets do not lock an empty replacement", async (t) => {
  const key = (pair: string, bucket: string) => Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const keyA = key("KEYA", "bucket-alpha");
  const keyB = key("KEYB", "bucket-beta");
  const keyC = key("KEYC", "bucket-gamma");

  const host = await communityStorageHost(installationId);
  t.after(() => host.close());
  let pinLsStatus = 200;
  const send = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/api/v0/pin/ls") {
      if (pinLsStatus === 200) return filebasePinLs(url, []);
      if (pinLsStatus === 0) throw new Error("network_down");
      return new Response(JSON.stringify({ Message: `status ${pinLsStatus}` }), { status: pinLsStatus });
    }
    return new Response(null, { status: 404 });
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
  t.after(() => vault.dispose());

  // On save: 404/400 -> bucket-refused, 402 -> plan-full, 401/403 -> declined, 408/429/503/network -> unavailable.
  for (const [status, expected] of [
    [404, { state: "declined", reason: "bucket-refused" }],
    [400, { state: "declined", reason: "bucket-refused" }],
    [402, { state: "declined", reason: "plan-full" }],
    [401, { state: "declined" }],
    [403, { state: "declined" }],
    [408, { state: "unavailable" }],
    [429, { state: "unavailable" }],
    [503, { state: "unavailable" }],
    [0, { state: "unavailable" }],
  ] as const) {
    pinLsStatus = status;
    assert.deepEqual(await save(vault, keyA, null), expected, `checkAndSave status ${status}`);
  }

  // Save a healthy key, then recheck against deleted (404), full (402), and unreachable (503).
  pinLsStatus = 200;
  assert.deepEqual(await save(vault, keyA, null), { state: "saved", generation: 1, recovered: false });

  pinLsStatus = 404;
  assert.deepEqual(await vault.recheckActive(), { state: "declined", reason: "bucket-refused" });
  assert.equal((await vault.status())?.observation.outcome, "declined");

  pinLsStatus = 402;
  assert.deepEqual(await vault.recheckActive(), { state: "declined", reason: "plan-full" });
  assert.equal((await vault.status())?.observation.outcome, "unavailable");

  pinLsStatus = 503;
  assert.deepEqual(await vault.recheckActive(), { state: "unavailable" });
  assert.equal((await vault.status())?.observation.outcome, "unavailable");

  // Returned site gives up bucket 1 (which has confirmed rows in funded_pins and setup_pins):
  // the new empty bucket 2 must NOT be locked by gen 1's rows until gen 2 itself stores a file.
  const f = await setup(t, bytes, keyA);
  assert.equal((await f.run()).status, 200);
  const ret = await comeBack(t, f, false);
  // Seed gen 1 setup_pins in the returned state too, plus a gen 1 pin_credentials row for every funded_pins row.
  const setupDir = join(ret.stateRoot, "web2-configuration-pins");
  await mkdir(setupDir, { recursive: true, mode: 0o700 });
  const setupDb = new DatabaseSync(join(setupDir, "configuration-pins.sqlite"));
  setupDb.exec(
    "CREATE TABLE setup_pins(operation_id TEXT PRIMARY KEY, uri TEXT, generation INTEGER, state TEXT, provider_receipt_json TEXT, result_json TEXT, created_at INTEGER)",
  );
  setupDb
    .prepare("INSERT INTO setup_pins VALUES('rev1','ipfs://bafyrev1',1,'confirmed',NULL,'{\"retained\":true}',1)")
    .run();
  setupDb.close();
  // Give up old bucket -> saves gen 2 (keyB) with oldBucketGone.
  f.provider.retained = false;
  f.provider.kept = [];
  f.provider.accepted = keyB;
  assert.equal((await save(ret.vault, keyB, null, true)).state, "saved");
  assert.equal(await ret.vault.goneThrough(), 1);
  // Replacing empty gen 2 (keyB) with a different bucket (keyC) must succeed because gen 1 was given up.
  f.provider.accepted = keyC;
  assert.deepEqual(await save(ret.vault, keyC, 2), { state: "saved", generation: 3, recovered: false });

  // Once gen 3 actually stores a setup pin, the site locks to bucket-gamma (keyC) and refuses another bucket.
  const setupDb2 = new DatabaseSync(join(setupDir, "configuration-pins.sqlite"));
  setupDb2
    .prepare("INSERT INTO setup_pins VALUES('rev2','ipfs://bafyrev2',3,'confirmed',NULL,'{\"retained\":true}',2)")
    .run();
  setupDb2.close();
  f.provider.accepted = keyB;
  assert.deepEqual(await save(ret.vault, keyB, 3), { state: "other-bucket", bucket: "bucket-gamma" });
});

// Ways to fail:
// 1. An "unavailable" observation from Settings Check during an outage halts
//    songs and videos forever instead of re-probing when storage returns.
// 2. Ten waiting posts send ten probes or write new observation files while
//    Filebase stays down, or hold the add/remove or video serialization locks
//    during the probe.
// 3. A "declined" observation (wrong key / wrong bucket) or a wrong-bucket
//    replacement stops staying refused.
// 4. Waiting posts on unavailable/declined storage stay silent instead of
//    surfacing storageWaitingAt and clearing when they move on.
test("unavailable observation probes at most once a minute outside locks, writes no file while down, recovers waiting songs and videos without restart, and keeps wrong buckets and declined keys refused", async (t) => {
  const { listenCommunityRelease } = await import("../deploy/linux/community-release-socket.ts");
  const { communityPinSocket } = await import("../deploy/linux/community-release-path.ts");
  const { readMediaDisk } = await import("../packages/community-media/room.ts");
  const { socketFetch } = await import("./fixtures/community-pin-socket.ts");

  const key = (pair: string, bucket: string) =>
    Buffer.from(`${pair}:secret-of-${pair}:${bucket}`).toString("base64");
  const keyAlpha = key("ALPHA", "bucket-alpha");
  const keyBeta = key("BETA", "bucket-beta");

  const host = await communityStorageHost(installationId);
  t.after(() => host.close());

  let nowMs = Date.now();
  let pinLsStatus = 200;
  let pinLsCalls = 0;
  let probeBarrier: { entered: () => void; release: Promise<void> } | undefined;
  const storedPins = new Map<string, Uint8Array>();

  const send = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (url.pathname === "/api/v0/pin/ls") {
        if (!url.searchParams.has("arg")) {
          pinLsCalls++;
          if (probeBarrier) {
            const current = probeBarrier;
            probeBarrier = undefined;
            current.entered();
            await current.release;
          }
        }
        if (pinLsStatus !== 200) {
          return new Response(JSON.stringify({ Message: `status ${pinLsStatus}` }), { status: pinLsStatus });
        }
        return filebasePinLs(url, storedPins.keys());
      }
      if (url.pathname === "/api/v0/add") {
        const file = (await req.formData()).get("file") as File;
        const buf = new Uint8Array(await file.arrayBuffer());
        const mediaType = (file.type || "application/json") as "audio/mpeg" | "video/mp4" | "application/json";
        const computed = await preparePin(buf, mediaType);
        const addedCid = computed.uri.slice(7);
        storedPins.set(addedCid, buf);
        return Response.json({ Hash: addedCid });
      }
      if (url.pathname === "/api/v0/pin/rm") {
        const target = url.searchParams.get("arg")!;
        storedPins.delete(target);
        return Response.json({ Pins: [target] });
      }
    }
    const target = url.pathname.slice(6);
    const data = storedPins.get(target);
    return data ? new Response(Uint8Array.from(data)) : new Response(null, { status: 404 });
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
    now: () => Math.floor(nowMs / 1000),
  });
  t.after(() => vault.dispose());

  const observationFiles = async () =>
    (await readdir(join(stateRoot, "community-media-vault"))).filter((name) =>
      name.includes("-observation-"),
    );

  assert.deepEqual(await save(vault, keyAlpha, null), { state: "saved", generation: 1, recovered: false });

  const openPins = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: host.lease,
      vault,
      installationId,
      send,
      now: () => nowMs,
    });
  let pins = await openPins();
  t.after(() => pins.close());

  const socketKey = join(host.root, "readback-outage");
  const listener = await listenCommunityRelease(
    socketKey,
    config.app.origin,
    async () => new Response(null, { status: 404 }),
    undefined,
    host.root,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    () => pins.storagePlanFull(),
    () => pins.storageWaiting(),
  );
  t.after(() => listener.close());
  const askDisk = () =>
    readMediaDisk(
      { fetch: (req: Request) => socketFetch(communityPinSocket(socketKey), req) } as Fetcher,
      config.app.origin,
    );

  // Store one song first so bucket-alpha is locked as the site's bucket.
  const seedAudio = new TextEncoder().encode("seed-song-audio");
  const seedIntent = await preparePin(seedAudio, "audio/mpeg");
  const seedGrant = { sha256: hashText("seed-song-grant"), period: "2026-12", maximumAdds: 4 };
  assert.equal(
    (await pins.pin(hashText("seed-song-op"), seedGrant, seedIntent, seedAudio, "execute")).state,
    "confirmed",
  );

  // Settings "Check again" during a Filebase outage saves outcome: "unavailable".
  pinLsStatus = 503;
  assert.deepEqual(await vault.recheckActive(), { state: "unavailable" });
  assert.equal((await vault.status())?.observation.outcome, "unavailable");
  assert.equal((await observationFiles()).length, 1);
  assert.equal((await askDisk())?.storageWaitingAt, undefined, "no waiting post yet");

  const realNowSec = Math.floor(Date.now() / 1000);
  const bigGrant: OwnerBudgetGrant = {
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
    validFrom: realNowSec - 60,
    expiresAt: realNowSec + 7200,
    limits: {
      songs: 10,
      pinAdds: 30,
      pinBytes: "200000",
      recognitionRequests: 10,
      postFeeWei: "1",
    },
  };
  bigGrant.sha256 = ownerGrantDigest(bigGrant);

  // Prepare 5 waiting songs + 5 waiting videos (10 waiting posts total).
  const waitingSongs = await Promise.all(
    Array.from({ length: 5 }, async (_, i) => {
      const data = new TextEncoder().encode(`waiting-song-${i}`);
      return {
        op: hashText(`waiting-song-op-${i}`),
        grant: { sha256: hashText(`waiting-song-grant-${i}`), period: "2026-12", maximumAdds: 4 },
        bytes: data,
        intent: await preparePin(data, "audio/mpeg"),
      };
    }),
  );
  const waitingVideos = await Promise.all(
    Array.from({ length: 5 }, async (_, i) => {
      const data = new TextEncoder().encode(`waiting-video-${i}`);
      return {
        postId: hashText(`waiting-video-post-${i}`),
        bytes: data,
        intent: await preparePin(data, "video/mp4"),
      };
    }),
  );

  // Pause the single automatic Filebase probe mid-flight to verify locks are NOT held.
  let enteredProbe!: () => void;
  let releaseProbe!: () => void;
  const probeEntered = new Promise<void>((resolve) => { enteredProbe = resolve; });
  probeBarrier = {
    entered: enteredProbe,
    release: new Promise<void>((resolve) => { releaseProbe = resolve; }),
  };
  t.after(() => releaseProbe());

  pinLsCalls = 0;
  const waitStartedAt = nowMs;
  const attemptAllTen = async () => {
    const videoReqs = await Promise.all(
      waitingVideos.map((v) =>
        videoPinRequest(config, publisher, v.postId, "video", v.intent, v.bytes),
      ),
    );
    return Promise.allSettled([
      ...waitingVideos.map((_v, index) =>
        pins.video(videoReqs[index]!, config, bigGrant, async () => {}),
      ),
      ...waitingSongs.map((s) => pins.pin(s.op, s.grant, s.intent, s.bytes, "execute")),
    ]);
  };

  const firstWave = attemptAllTen();
  await probeEntered;

  // While the outage probe is paused, video removals do not wait behind videoPins' tail
  // and song removals do not fail with early_pin_removal_busy.
  const removeWhileProbing = await pins.video(
    await request(hashText("remove-during-probe"), true),
    config,
    bigGrant,
    async () => {},
  );
  assert.equal(removeWhileProbing.status, 200);
  assert.deepEqual(await removeWhileProbing.json(), { removed: true });
  await assert.rejects(
    pins.remove(
      new Request(config.app.origin + "/v1/owner-releases/pin/remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      {
        origin: config.app.origin,
        ownerGrant: bigGrant,
        pairings: [],
        currentConfiguration: async () => config,
      },
    ),
    (error: unknown) => !(error instanceof CommunityError && error.code === "early_pin_removal_busy"),
    "outage probe must run outside the add/remove gate",
  );

  releaseProbe();
  const firstResults = await firstWave;
  assert.equal(firstResults.length, 10);
  for (const res of firstResults) {
    assert.equal(res.status, "rejected");
    assert.match(String(res.reason), /community_storage_access_unconfirmed/);
  }
  assert.equal(pinLsCalls, 1, "ten concurrent waiting posts must ask Filebase at most once");
  assert.equal((await observationFiles()).length, 1, "repeated unavailable answer writes no new file");
  assert.equal((await askDisk())?.storageWaitingAt, waitStartedAt);
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // Within the same minute (59s later): ten more attempts ask Filebase zero times.
  nowMs += 59_000;
  const midResults = await attemptAllTen();
  for (const res of midResults) assert.equal(res.status, "rejected");
  assert.equal(pinLsCalls, 1, "no second probe before one full minute has passed");
  assert.equal((await observationFiles()).length, 1);

  // After one full minute (60s) while still down: exactly one probe, still no new file.
  nowMs += 1_000;
  const minuteResults = await attemptAllTen();
  for (const res of minuteResults) assert.equal(res.status, "rejected");
  assert.equal(pinLsCalls, 2, "exactly one probe per minute across ten waiting posts");
  assert.equal((await observationFiles()).length, 1, "still no new file while unavailable persists");

  // Filebase comes back WITHOUT restarting and WITHOUT pressing Check again:
  // waiting song and video recover by themselves and clear storageWaitingAt.
  nowMs += 60_000;
  pinLsStatus = 200;
  const recoveredSong = await pins.pin(
    waitingSongs[0]!.op,
    waitingSongs[0]!.grant,
    waitingSongs[0]!.intent,
    waitingSongs[0]!.bytes,
    "execute",
  );
  assert.equal(recoveredSong.state, "confirmed");
  const recoveredVideo = await pins.video(
    await videoPinRequest(
      config,
      publisher,
      waitingVideos[0]!.postId,
      "video",
      waitingVideos[0]!.intent,
      waitingVideos[0]!.bytes,
    ),
    config,
    bigGrant,
    async () => {},
  );
  assert.equal(recoveredVideo.status, 200);
  assert.equal((await vault.status())?.observation.outcome, "ok");
  assert.equal((await observationFiles()).length, 2, "changed answer saves one new observation file");
  assert.equal((await askDisk())?.storageWaitingAt, undefined, "storageWaitingAt clears once storage recovers");

  // Wrong bucket replacement is still refused.
  assert.deepEqual(await save(vault, keyBeta, 1), { state: "other-bucket", bucket: "bucket-alpha" });

  // One 403 and one 404 between two 503 outages during automatic probing must
  // write NO observation file and leave "unavailable" (posting stays blocked
  // meanwhile), so returning to 200 recovers without a Check press or restart.
  pinLsStatus = 503;
  assert.deepEqual(await vault.recheckActive(), { state: "unavailable" });
  assert.equal((await observationFiles()).length, 3);

  pinLsCalls = 0;
  const transientWaitAt = nowMs;
  for (const [index, status] of ([403, 404, 503] as const).entries()) {
    pinLsStatus = status;
    if (index > 0) nowMs += 60_000;
    await assert.rejects(
      pins.pin(
        waitingSongs[1]!.op,
        waitingSongs[1]!.grant,
        waitingSongs[1]!.intent,
        waitingSongs[1]!.bytes,
        "execute",
      ),
      /community_storage_access_unconfirmed/,
      `status ${status} must stay refused during auto-probe`,
    );
    assert.equal(pinLsCalls, index + 1);
    assert.equal((await vault.status())?.observation.outcome, "unavailable", `status ${status} must not write declined`);
    assert.equal((await observationFiles()).length, 3, `status ${status} must write no observation file`);
    assert.equal((await askDisk())?.storageWaitingAt, transientWaitAt);
  }
  // Storage answers 200 again after 503 -> 403 -> 404 -> 503: waiting song recovers automatically.
  nowMs += 60_000;
  pinLsStatus = 200;
  assert.equal(
    (
      await pins.pin(
        waitingSongs[1]!.op,
        waitingSongs[1]!.grant,
        waitingSongs[1]!.intent,
        waitingSongs[1]!.bytes,
        "execute",
      )
    ).state,
    "confirmed",
  );
  assert.equal((await vault.status())?.observation.outcome, "ok");
  assert.equal((await observationFiles()).length, 4);
  assert.equal((await askDisk())?.storageWaitingAt, undefined);

  // Explicit owner "Check again" on 404 DOES save "declined", and "declined"
  // stays refused with ZERO auto-probes even after 2 minutes and a restart.
  pinLsStatus = 404;
  assert.deepEqual(await vault.recheckActive(), { state: "declined", reason: "bucket-refused" });
  assert.equal((await vault.status())?.observation.outcome, "declined");
  assert.equal((await observationFiles()).length, 5);

  pinLsStatus = 200;
  pinLsCalls = 0;
  const declinedWaitAt = nowMs;
  await assert.rejects(
    pins.pin(
      waitingSongs[2]!.op,
      waitingSongs[2]!.grant,
      waitingSongs[2]!.intent,
      waitingSongs[2]!.bytes,
      "execute",
    ),
    /community_storage_access_unconfirmed/,
  );
  assert.equal((await askDisk())?.storageWaitingAt, declinedWaitAt);

  nowMs += 120_000;
  await pins.close();
  pins = await openPins();
  assert.equal((await askDisk())?.storageWaitingAt, declinedWaitAt);
  await assert.rejects(
    pins.pin(
      waitingSongs[2]!.op,
      waitingSongs[2]!.grant,
      waitingSongs[2]!.intent,
      waitingSongs[2]!.bytes,
      "execute",
    ),
    /community_storage_access_unconfirmed/,
  );
  await assert.rejects(
    pins.video(
      await videoPinRequest(
        config,
        publisher,
        waitingVideos[1]!.postId,
        "video",
        waitingVideos[1]!.intent,
        waitingVideos[1]!.bytes,
      ),
      config,
      bigGrant,
      async () => {},
    ),
    /community_storage_access_unconfirmed/,
  );
  assert.equal(pinLsCalls, 0, "declined observation must never auto-probe Filebase");
});

// Ways to fail:
// 1. HTTP 402 at Check saves "declined" on disk so raising the plan never
//    resumes posting without pressing Check again, with or without a restart.
// 2. When owner Check or startup saw 402 first, waiting posts get plan_full = 0
//    instead of 1 and never surface storagePlanFullAt.
// 3. Clearing a storage wait on /api/v0/add HTTP 200 before confirmation resets
//    or drops the wait when reconcilePin fails, or misses 404/408/429 on pin/ls.
test("HTTP 402 at Check saves unavailable, surfaces storagePlanFullAt when Check saw it first, resumes posting after plan raise with and without restart, and keeps waits until confirmation", async (t) => {
  const { listenCommunityRelease } = await import("../deploy/linux/community-release-socket.ts");
  const { communityPinSocket } = await import("../deploy/linux/community-release-path.ts");
  const { readMediaDisk } = await import("../packages/community-media/room.ts");
  const { socketFetch } = await import("./fixtures/community-pin-socket.ts");

  const host = await communityStorageHost(installationId);
  t.after(() => host.close());

  let nowMs = Date.now();
  let pinLsStatus = 200;
  let pinLsArgStatus = 200;
  let pinLsCalls = 0;
  const storedPins = new Map<string, Uint8Array>();

  const send = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (url.pathname === "/api/v0/pin/ls") {
        if (url.searchParams.has("arg")) {
          if (pinLsArgStatus !== 200) {
            return new Response(JSON.stringify({ Message: `reconcile ${pinLsArgStatus}` }), { status: pinLsArgStatus });
          }
          return filebasePinLs(url, storedPins.keys());
        }
        pinLsCalls++;
        if (pinLsStatus !== 200) {
          return new Response(JSON.stringify({ Message: `pin/ls ${pinLsStatus}` }), { status: pinLsStatus });
        }
        return filebasePinLs(url, storedPins.keys());
      }
      if (url.pathname === "/api/v0/add") {
        const file = (await req.formData()).get("file") as File;
        const buf = new Uint8Array(await file.arrayBuffer());
        const mediaType = (file.type || "application/json") as "audio/mpeg" | "video/mp4" | "application/json";
        const addedCid = (await preparePin(buf, mediaType)).uri.slice(7);
        storedPins.set(addedCid, buf);
        return Response.json({ Hash: addedCid });
      }
    }
    const target = url.pathname.slice(6);
    const data = storedPins.get(target);
    return data ? new Response(Uint8Array.from(data)) : new Response(null, { status: 404 });
  };

  const stateRoot = join(host.root, "pins");
  const openVault = () =>
    openCommunityMediaVault({
      stateRoot,
      lease: host.lease,
      channel: host.channel,
      keyRef: "community-media",
      keyGeneration: 1,
      installationId,
      send,
      now: () => Math.floor(nowMs / 1000),
    });
  let vault = await openVault();
  t.after(() => vault.dispose());
  assert.deepEqual(await save(vault, "check-402-token", null), { state: "saved", generation: 1, recovered: false });

  const openPins = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: host.lease,
      vault,
      installationId,
      send,
      now: () => nowMs,
    });
  let pins = await openPins();
  t.after(() => pins.close());

  const socketKey = join(host.root, "readback-check-402");
  const listener = await listenCommunityRelease(
    socketKey,
    config.app.origin,
    async () => new Response(null, { status: 404 }),
    undefined,
    host.root,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    () => pins.storagePlanFull(),
    () => pins.storageWaiting(),
  );
  t.after(() => listener.close());
  const askDisk = () =>
    readMediaDisk(
      { fetch: (req: Request) => socketFetch(communityPinSocket(socketKey), req) } as Fetcher,
      config.app.origin,
    );

  const realNowSec = Math.floor(Date.now() / 1000);
  const bigGrant: OwnerBudgetGrant = {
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
    validFrom: realNowSec - 60,
    expiresAt: realNowSec + 7200,
    limits: {
      songs: 10,
      pinAdds: 30,
      pinBytes: "200000",
      recognitionRequests: 10,
      postFeeWei: "1",
    },
  };
  bigGrant.sha256 = ownerGrantDigest(bigGrant);

  // 1. Owner presses Check first when Filebase answers 402: reply says plan-full,
  //    saved observation is "unavailable", and waiting posts get plan_full = 1.
  pinLsStatus = 402;
  assert.deepEqual(await vault.recheckActive(), { state: "declined", reason: "plan-full" });
  assert.equal((await vault.status())?.observation.outcome, "unavailable");

  pinLsCalls = 0;
  const fullCheckAt = nowMs;
  const song1Bytes = new TextEncoder().encode("check-402-song-1");
  const song1Intent = await preparePin(song1Bytes, "audio/mpeg");
  const song1Op = hashText("check-402-song-1-op");
  const song1Grant = { sha256: hashText("check-402-song-1-grant"), period: "2026-12", maximumAdds: 4 };
  await assert.rejects(
    pins.pin(song1Op, song1Grant, song1Intent, song1Bytes, "execute"),
    /community_storage_access_unconfirmed/,
  );
  assert.equal(pinLsCalls, 1);
  assert.equal((await askDisk())?.storagePlanFullAt, fullCheckAt, "waiting post after Check 402 must surface storagePlanFullAt");
  assert.equal((await askDisk())?.storageWaitingAt, undefined);

  // A second post within the same minute also gets plan_full = 1 without another probe.
  const vid1Bytes = new TextEncoder().encode("check-402-video-1");
  const vid1Intent = await preparePin(vid1Bytes, "video/mp4");
  const vid1Post = hashText("check-402-video-1-post");
  await assert.rejects(
    pins.video(
      await videoPinRequest(config, publisher, vid1Post, "video", vid1Intent, vid1Bytes),
      config,
      bigGrant,
      async () => {},
    ),
    /community_storage_access_unconfirmed/,
  );
  assert.equal(pinLsCalls, 1);
  assert.equal((await askDisk())?.storagePlanFullAt, fullCheckAt);

  // Plan is raised WITHOUT restart and WITHOUT pressing Check again: within a minute, posts go on.
  pinLsStatus = 200;
  nowMs += 60_000;
  assert.equal((await pins.pin(song1Op, song1Grant, song1Intent, song1Bytes, "execute")).state, "confirmed");
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, vid1Post, "video", vid1Intent, vid1Bytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    200,
  );
  assert.equal((await vault.status())?.observation.outcome, "ok");
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // 2. Check sees 402, service restarts while still 402 (startup probe runs first),
  //    waiting post still gets plan_full = 1 during cooldown, then plan is raised + restart -> recovers.
  nowMs += 60_000;
  pinLsStatus = 402;
  assert.deepEqual(await vault.recheckActive(), { state: "declined", reason: "plan-full" });
  assert.equal((await vault.status())?.observation.outcome, "unavailable");

  await pins.close();
  vault.dispose();
  vault = await openVault();
  pins = await openPins();

  // Startup probe runs before any waiting post arrives and sees 402 (discards reason like repairWeb2ConfigurationPins).
  pinLsCalls = 0;
  await vault.recheckIfUnavailable(nowMs);
  assert.equal(pinLsCalls, 1);
  assert.equal((await vault.status())?.observation.outcome, "unavailable");

  const fullAfterStartupAt = nowMs;
  const vid2Bytes = new TextEncoder().encode("check-402-video-2");
  const vid2Intent = await preparePin(vid2Bytes, "video/mp4");
  const vid2Post = hashText("check-402-video-2-post");
  await assert.rejects(
    pins.video(
      await videoPinRequest(config, publisher, vid2Post, "video", vid2Intent, vid2Bytes),
      config,
      bigGrant,
      async () => {},
    ),
    /community_storage_access_unconfirmed/,
  );
  assert.equal(pinLsCalls, 1, "post within cooldown must reuse startup probe's plan-full reason");
  assert.equal((await askDisk())?.storagePlanFullAt, fullAfterStartupAt);
  assert.equal((await askDisk())?.storageWaitingAt, undefined);

  // Plan is raised and host restarts: startup recheckIfUnavailable recovers to "ok" and post goes on without Check.
  pinLsStatus = 200;
  await pins.close();
  vault.dispose();
  vault = await openVault();
  pins = await openPins();
  await vault.recheckIfUnavailable(nowMs);
  assert.equal((await vault.status())?.observation.outcome, "ok");
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, vid2Post, "video", vid2Intent, vid2Bytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    200,
  );
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // 3. Note 1: a wait clears ONLY on confirmation (not on /api/v0/add 200 before reconcilePin),
  //    and 404, 408, 429 on reconcilePin's pin/ls count as waiting.
  nowMs += 60_000;
  const keepWaitAt = nowMs;
  const keepBytes = new TextEncoder().encode("reconcile-keeps-original-wait-at");
  const keepIntent = await preparePin(keepBytes, "audio/mpeg");
  const keepOp = hashText("reconcile-keeps-original-wait-op");
  const keepGrant = { sha256: hashText("reconcile-keeps-original-wait-grant"), period: "2026-12", maximumAdds: 4 };
  pinLsStatus = 503;
  await assert.rejects(
    pins.pin(keepOp, keepGrant, keepIntent, keepBytes, "execute"),
    /community_storage_access_unconfirmed/,
  );
  assert.equal((await askDisk())?.storageWaitingAt, keepWaitAt);

  // Add succeeds with HTTP 200, but reconcilePin fails with 404: wait must NOT clear or reset its timestamp.
  nowMs += 60_000;
  pinLsStatus = 200;
  pinLsArgStatus = 404;
  assert.deepEqual(await pins.pin(keepOp, keepGrant, keepIntent, keepBytes, "execute"), { state: "uncertain" });
  assert.equal((await askDisk())?.storageWaitingAt, keepWaitAt, "add 200 before confirmation must not clear or reset wait timestamp");

  pinLsArgStatus = 200;
  assert.equal((await pins.pin(keepOp, keepGrant, keepIntent, keepBytes, "reconcile")).state, "confirmed");
  assert.equal((await askDisk())?.storageWaitingAt, undefined);

  for (const status of [404, 408, 429] as const) {
    nowMs += 60_000;
    const waitAt = nowMs;
    const recBytes = new TextEncoder().encode(`reconcile-status-${status}`);
    const recIntent = await preparePin(recBytes, "audio/mpeg");
    const recOp = hashText(`reconcile-status-op-${status}`);
    const recGrant = { sha256: hashText(`reconcile-status-grant-${status}`), period: "2026-12", maximumAdds: 4 };
    pinLsArgStatus = status;
    assert.deepEqual(await pins.pin(recOp, recGrant, recIntent, recBytes, "execute"), { state: "uncertain" });
    assert.equal((await askDisk())?.storageWaitingAt, waitAt, `reconcilePin HTTP ${status} must count as waiting`);

    // A later retry that still fails keeps the original timestamp.
    nowMs += 60_000;
    assert.deepEqual(await pins.pin(recOp, recGrant, recIntent, recBytes, "reconcile"), { state: "uncertain" });
    assert.equal((await askDisk())?.storageWaitingAt, waitAt);

    // Confirming clears the wait.
    pinLsArgStatus = 200;
    assert.equal((await pins.pin(recOp, recGrant, recIntent, recBytes, "reconcile")).state, "confirmed");
    assert.equal((await askDisk())?.storageWaitingAt, undefined);
  }
});

// Ways to fail:
// 1. HTTP 402 on /api/v0/pin/ls fails without setting storagePlanFullAt.
// 2. A smaller file succeeding clears storagePlanFullAt while a refused post still waits.
// 3. Restarting after the 10-minute refusal reset loses storagePlanFullAt (provider_receipt_json was cleared).
// 4. A non-402 add refusal (e.g. HTTP 400 on a full plan) stays silent instead of setting storageWaitingAt.
// 5. pin_storage_waits breaks 088d140a's inspectPinJournal reader.
test("HTTP 402 on pin/ls and add persists storagePlanFullAt over restart, ten-minute reset and smaller files, and non-402 add refusals surface storageWaitingAt", async (t) => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { listenCommunityRelease } = await import("../deploy/linux/community-release-socket.ts");
  const { communityPinSocket } = await import("../deploy/linux/community-release-path.ts");
  const { readMediaDisk } = await import("../packages/community-media/room.ts");
  const { REFUSAL_PAUSE_MS } = await import("../deploy/linux/community-video-pins.ts");
  const { inspectPinJournal } = await import("../deploy/linux/web2-pin-status.ts");
  const { socketFetch } = await import("./fixtures/community-pin-socket.ts");

  const host = await communityStorageHost(installationId);
  t.after(() => host.close());

  let nowMs = Date.now();
  let pinLsStatus = 200;
  let maxAllowedBytes = Infinity;
  let refusalStatus = 402;
  const storedPins = new Map<string, Uint8Array>();

  const send = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (url.pathname === "/api/v0/pin/ls") {
        if (pinLsStatus !== 200) {
          return new Response(JSON.stringify({ Message: `pin/ls ${pinLsStatus}` }), { status: pinLsStatus });
        }
        return filebasePinLs(url, storedPins.keys());
      }
      if (url.pathname === "/api/v0/add") {
        const file = (await req.formData()).get("file") as File;
        const buf = new Uint8Array(await file.arrayBuffer());
        if (buf.byteLength > maxAllowedBytes) {
          return new Response(JSON.stringify({ Message: "quota reached" }), { status: refusalStatus });
        }
        const mediaType = (file.type || "application/json") as "audio/mpeg" | "video/mp4" | "application/json";
        const addedCid = (await preparePin(buf, mediaType)).uri.slice(7);
        storedPins.set(addedCid, buf);
        return Response.json({ Hash: addedCid });
      }
    }
    const target = url.pathname.slice(6);
    const data = storedPins.get(target);
    return data ? new Response(Uint8Array.from(data)) : new Response(null, { status: 404 });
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
    now: () => Math.floor(nowMs / 1000),
  });
  t.after(() => vault.dispose());
  assert.deepEqual(await save(vault, "plan-full-token", null), { state: "saved", generation: 1, recovered: false });

  const openPins = () =>
    openCommunityPinExecutor({
      stateRoot,
      lease: host.lease,
      vault,
      installationId,
      send,
      now: () => nowMs,
    });
  let pins = await openPins();
  t.after(() => pins.close());

  const socketKey = join(host.root, "readback-full");
  const listener = await listenCommunityRelease(
    socketKey,
    config.app.origin,
    async () => new Response(null, { status: 404 }),
    undefined,
    host.root,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    () => pins.storagePlanFull(),
    () => pins.storageWaiting(),
  );
  t.after(() => listener.close());
  const askDisk = () =>
    readMediaDisk(
      { fetch: (req: Request) => socketFetch(communityPinSocket(socketKey), req) } as Fetcher,
      config.app.origin,
    );

  const realNowSec = Math.floor(Date.now() / 1000);
  const bigGrant: OwnerBudgetGrant = {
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
    validFrom: realNowSec - 60,
    expiresAt: realNowSec + 7200,
    limits: {
      songs: 10,
      pinAdds: 30,
      pinBytes: "200000",
      recognitionRequests: 10,
      postFeeWei: "1",
    },
  };
  bigGrant.sha256 = ownerGrantDigest(bigGrant);

  // 1. HTTP 402 on /api/v0/pin/ls sets storagePlanFullAt, survives restart, and clears when that post succeeds.
  const pinLsBytes = new TextEncoder().encode("pin-ls-402-video-bytes");
  const pinLsIntent = await preparePin(pinLsBytes, "video/mp4");
  const pinLsPost = hashText("pin-ls-402-post");
  const pinLs402At = nowMs;
  pinLsStatus = 402;
  await assert.rejects(
    pins.video(
      await videoPinRequest(config, publisher, pinLsPost, "video", pinLsIntent, pinLsBytes),
      config,
      bigGrant,
      async () => {},
    ),
    /community_storage_access_unconfirmed/,
  );
  assert.equal((await askDisk())?.storagePlanFullAt, pinLs402At);
  assert.equal((await askDisk())?.storageWaitingAt, undefined);
  await pins.close();
  pins = await openPins();
  assert.equal((await askDisk())?.storagePlanFullAt, pinLs402At, "pin/ls 402 survives restart");

  pinLsStatus = 200;
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, pinLsPost, "video", pinLsIntent, pinLsBytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    200,
  );
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // 2. Larger file hits 402 on /api/v0/add; smaller file succeeds, 10-minute reset runs,
  //    host restarts after the 10-minute reset, and another smaller file succeeds -> notice stays throughout.
  nowMs += 60_000;
  const bigBytes = new TextEncoder().encode("L".repeat(200));
  const bigIntent = await preparePin(bigBytes, "video/mp4");
  const bigPost = hashText("big-402-post");
  const smallBytes1 = new TextEncoder().encode("small-1");
  const smallIntent1 = await preparePin(smallBytes1, "audio/mpeg");
  const smallBytes2 = new TextEncoder().encode("small-2");
  const smallIntent2 = await preparePin(smallBytes2, "audio/mpeg");
  maxAllowedBytes = 50;
  refusalStatus = 402;
  const add402At = nowMs;

  const bigRefused = await pins.video(
    await videoPinRequest(config, publisher, bigPost, "video", bigIntent, bigBytes),
    config,
    bigGrant,
    async () => {},
  );
  assert.equal(bigRefused.status, 503);
  assert.equal((await askDisk())?.storagePlanFullAt, add402At);

  // Smaller file succeeds while bigPost waits -> storagePlanFullAt MUST NOT clear.
  const small1 = await pins.pin(
    hashText("small-op-1"),
    { sha256: hashText("small-grant-1"), period: "2026-12", maximumAdds: 4 },
    smallIntent1,
    smallBytes1,
    "execute",
  );
  assert.equal(small1.state, "confirmed");
  assert.equal((await askDisk())?.storagePlanFullAt, add402At, "smaller file must not clear full-plan notice");

  // After 10 minutes freeRefusedPin resets bigPost to prepared (provider_receipt_json=NULL),
  // and a restart happens BEFORE bigPost retries -> storagePlanFullAt MUST STILL stay.
  nowMs += REFUSAL_PAUSE_MS + 1;
  const freed = await pins.video(
    await videoPinRequest(config, publisher, bigPost, "video", bigIntent, bigBytes),
    config,
    bigGrant,
    async () => {},
  );
  assert.equal(freed.status, 503);
  assert.deepEqual(await freed.json(), { state: "absent" });

  await pins.close();
  // Verify 088d140a's inspectPinJournal reads the stopped journal cleanly with pin_storage_waits present.
  const inspectKeys = generateKeyPairSync("ed25519");
  const inspectTrust = {
    keyId: "plan-full-inspect",
    spki: inspectKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const profileFile = join(stateRoot, "inspect-profile.json");
  const serviceFile = join(stateRoot, "inspect-service.json");
  await writeFile(
    profileFile,
    JSON.stringify({
      installationId,
      backendConfigurationFile: join(stateRoot, "unused"),
      wizardDirectory: stateRoot,
      pairingNonceDirectory: join(stateRoot, "unused"),
      frontPort: 12340,
      innerPort: 12341,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    serviceFile,
    JSON.stringify({
      schema: "pirate.web2-local-installation/1",
      runtimeProfileFile: profileFile,
      trust: inspectTrust,
    }),
    { mode: 0o600 },
  );
  const inspected = await inspectPinJournal(serviceFile, installationId, inspectTrust);
  assert.equal(inspected.available, true);

  pins = await openPins();
  assert.equal(
    (await askDisk())?.storagePlanFullAt,
    add402At,
    "full-plan notice must survive restart after 10-minute refusal reset",
  );

  // Another smaller file succeeds after the 10-minute reset and restart -> still stays.
  const small2 = await pins.pin(
    hashText("small-op-2"),
    { sha256: hashText("small-grant-2"), period: "2026-12", maximumAdds: 4 },
    smallIntent2,
    smallBytes2,
    "execute",
  );
  assert.equal(small2.state, "confirmed");
  assert.equal((await askDisk())?.storagePlanFullAt, add402At);

  // Once the plan is raised and the refused post itself succeeds, the notice clears.
  maxAllowedBytes = Infinity;
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, bigPost, "video", bigIntent, bigBytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    200,
  );
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);

  // 3. Non-402 add refusal (e.g. HTTP 400 on a full plan) must not stay silent:
  //    it sets storageWaitingAt across 10-minute reset, restart and smaller files, and clears when it goes on.
  nowMs += 60_000;
  const non402At = nowMs;
  maxAllowedBytes = 50;
  refusalStatus = 400;
  const otherBigBytes = new TextEncoder().encode("M".repeat(200));
  const otherBigIntent = await preparePin(otherBigBytes, "video/mp4");
  const otherBigPost = hashText("big-400-post");
  const smallBytes3 = new TextEncoder().encode("small-3");
  const smallIntent3 = await preparePin(smallBytes3, "audio/mpeg");

  const refused400 = await pins.video(
    await videoPinRequest(config, publisher, otherBigPost, "video", otherBigIntent, otherBigBytes),
    config,
    bigGrant,
    async () => {},
  );
  assert.equal(refused400.status, 503);
  assert.equal((await askDisk())?.storagePlanFullAt, undefined);
  assert.equal((await askDisk())?.storageWaitingAt, non402At);

  assert.equal(
    (
      await pins.pin(
        hashText("small-op-3"),
        { sha256: hashText("small-grant-3"), period: "2026-12", maximumAdds: 4 },
        smallIntent3,
        smallBytes3,
        "execute",
      )
    ).state,
    "confirmed",
  );
  assert.equal((await askDisk())?.storageWaitingAt, non402At);

  nowMs += REFUSAL_PAUSE_MS + 1;
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, otherBigPost, "video", otherBigIntent, otherBigBytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    503,
  );
  await pins.close();
  pins = await openPins();
  assert.equal((await askDisk())?.storageWaitingAt, non402At);

  maxAllowedBytes = Infinity;
  assert.equal(
    (
      await pins.video(
        await videoPinRequest(config, publisher, otherBigPost, "video", otherBigIntent, otherBigBytes),
        config,
        bigGrant,
        async () => {},
      )
    ).status,
    200,
  );
  assert.equal((await askDisk())?.storageWaitingAt, undefined);
});
