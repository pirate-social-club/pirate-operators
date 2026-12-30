// A streamed page can disappear from the checks, a second folder can mask
// damage, and a clean old report can survive the loss of a published source.
// A lost renewal can need the historical source even after cancellation.
// A Wizard-selected name lacks a publication pin. Backup drives may be linked.
// A flat admission may still name its original generated archive. A duplicate
// there or at the Wizard default must never hide a misplaced signed destination.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { finished } from "node:stream/promises";
import test, { type TestContext } from "node:test";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { copyWriter, readPublicKey, REPORT } from "../deploy/linux/community-copy-format.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { web2HostIssuerPublic } from "../deploy/linux/web2-host-issuer.ts";
import { createKey, openCopy } from "../harness/community-copy.ts";
import { siteAddresses, siteIssuer, siteKeys } from "./fixtures/site-keys.ts";
import { ipns } from "./fixtures/web2-ens-provider.ts";

const backend = "state/service/service-secrets/backend.json", issuer = "keys/issuer/issuer-public.json";
const wizard = "state/wizard/web2-ens-mirror-admission.json", flatAdmission = "keys/ens/admission.json";
const journal = "state/wizard/ens-mirror/web2-ens-mirror-original.json";
const installationId = "page-copy", origin = "https://community.example", ens = "community-test.eth";
const communityId = "0x" + "b".repeat(64);
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "page-copy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (name: string) => join(root, name);
  async function put(name: string, body: Buffer | string) {
    await mkdir(dirname(at(name)), { recursive: true, mode: 0o700 });
    await writeFile(at(name), body, { mode: 0o600 });
  }
  const keys = siteIssuer(), { trust } = web2HostIssuerPublic(JSON.parse(keys[issuer]));
  const sign = (value: object) => signRecord(value, trust, keys["keys/issuer/issuer-ed25519.pkcs8.der"]);
  const publisherCustody = { publisher: siteAddresses.publisher, generation: 1, keyReference: "publisher" };
  const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
  const policy = { schema: "pirate.web2-runtime-binding-policy/1", installationId, origin, publisherCustody };
  // A CAR v1 with one raw block. Its CBOR header contains one CID tag and version 1.
  async function page(tag: string, block: Buffer, layout: "generated" | "flat" | "moved" = "generated", wizardSelects = false) {
    const dir = "keys/ens/" + tag.repeat(16) + "/";
    const admission = layout === "generated" ? dir + "admission.json" : flatAdmission;
    const car = layout === "flat" ? "keys/ens/site.car" : dir + "page/car/site.car";
    const root = CID.createV1(0x55, await sha256.digest(block)), rootCid = root.toString();
    const header = Buffer.concat([Buffer.of(0xa2, 0x65), Buffer.from("roots"), Buffer.of(0x81, 0xd8, 42, 0x58, 37, 0),
      root.bytes, Buffer.of(0x67), Buffer.from("version"), Buffer.of(1)]);
    const length = [];
    let rest = root.bytes.length + block.length;
    while (rest >= 128) { length.push((rest & 127) | 128); rest >>>= 7; }
    const body = Buffer.concat([Buffer.of(header.length), header, Buffer.of(...length, rest), root.bytes, block]);
    const carSha256 = digest(body), sourceCommit = tag.repeat(40), releaseManifestSha256 = digest(bytes(tag));
    const receipt = { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin,
      expectedCommunityId: communityId, rootCid, carSha256, sourceCommit, releaseManifestSha256 };
    const record = bytes(sign({ schema: "pirate.web2-ens-mirror-admission/1", installationId,
      canonicalOrigin: origin, carFile: at(car), receipt, ensConfig: { ...(wizardSelects ? {} : { ens }), keyLabel: "page-copy",
        rpcUrl: "https://rpc.example", allowCreate: false, expectedIpns: ipns } }));
    const ensMirrorAdmissionSha256 = digest(record);
    const pin = canonicalDigest({ identity, ensMirrorAdmissionSha256, ipns });
    const ref = { rootCid, carSha256, sourceCommit, releaseManifestSha256, sha256: ensMirrorAdmissionSha256, file: at(admission) };
    const published = { rootCid, carSha256, sourceCommit, ipns, publishedAt: 1800000000 };
    const binding = (target = {}) => ({ ...policy, ensMirrorAdmissionSha256, target });
    const service = (target = {}, file: string | null = ref.file) =>
      bytes({ bindingPolicy: sign(binding(target)), ...(file !== null && { ensMirrorAdmissionFile: file }) });
    const state = (extra = {}) => bytes({ schema: "pirate.web2-ens-mirror-original/1", revision: 1,
      canonicalOrigin: origin, communityId, ens, published, ...(wizardSelects ? {} : { publicationPin: pin }), check: null, ...extra });
    return { admission, car, record, body, ref, pin, binding, service, state, published };
  }
  const key = await createKey(at("recipient")), publicKey = readPublicKey(await readFile(key.publicKey));
  let run = 0;
  async function round(files?: Record<string, Buffer>, parent = root) {
    const copy = at("archive-" + ++run), folder = join(parent, "opened-" + run), out = createWriteStream(copy);
    let sent;
    try {
      if (files) {
        // A previous writer reported no problems. The opener must check the actual files.
        const writer = copyWriter(out, installationId, publicKey);
        for (const [name, body] of Object.entries({ [issuer]: Buffer.from(keys[issuer]), ...files,
          [REPORT]: bytes({ notComplete: [], leftOut: [] }) })) await writer.file(name, body.length, [body]);
        await writer.finish({});
      } else {
        sent = await writeCommunityCopy({ site: installationId, out, publicKey, state: at("state"), keys: at("keys"),
          setup: at("setup"), steps: bytes({}), policy: { keys: [], tokens: [] },
          readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
      }
    } finally { out.end(); await finished(out); }
    const opened = await openCopy({ copy, folder, privateKeyFile: key.privateKey });
    assert(Array.isArray(opened.notComplete));
    if (sent) assert.deepEqual(opened.notComplete, sent.notComplete);
    return { folder, problems: opened.notComplete.map(row => row.object) };
  }
  return { at, put, keys, page, round, legacy: bytes({ bindingPolicy: sign(policy) }) };
}

test("a streamed signed page is measured to its last byte in the encrypted copy", async t => {
  const f = await fixture(t), page = await f.page("a", Buffer.alloc(16 * 1024 ** 2 + 1, 0x35));
  // Only the page report is at issue. This minimal database has no installation.
  for (const [name, body] of Object.entries({ ...siteKeys, ...f.keys, [backend]: page.service(),
    [journal]: page.state(), [page.admission]: page.record, [page.car]: page.body,
    "state/inputs/upstream-ca.crt": "ca", "setup/public/identities.json": bytes({ addresses: siteAddresses }),
    "setup/public/host-0123456789abcdef/provision.json": "{}",
    "state/wizard/web2-wizard-original.json": bytes({ schema: "pirate.web2-wizard-original/1",
      revision: 1, enrollment: { operations: [{ kind: "registration", state: "consumed" }] } }) })) await f.put(name, body);
  await mkdir(f.at("state/data/db"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(f.at("state/data/db/community.sqlite"));
  try { db.exec("CREATE TABLE native_application_original(id INTEGER); CREATE TABLE application_identity(id INTEGER)"); }
  finally { db.close(); }
  assert(page.body.length > 16 * 1024 ** 2);
  const check = async (bad: boolean) => {
    const result = await f.round();
    assert.deepEqual(result.problems.filter(name => name.includes("/ens/")), bad ? [page.car] : []);
    return result.folder;
  };
  const folder = await check(false);
  assert.equal(digest(await readFile(join(folder, page.car))), page.ref.carSha256);
  if (process.getuid?.() !== 0) {
    await chmod(f.at(page.car), 0);
    try { await check(true); } finally { await chmod(f.at(page.car), 0o600); }
  }
  const wrong = Buffer.from(page.body);
  wrong[wrong.length - 1] ^= 1;
  await f.put(page.car, wrong);
  await check(true);
  await rm(f.at(page.car));
  await check(true);
  await symlink(join(folder, page.car), f.at(page.car));
  await check(true);
  const legacy = await f.page("b", Buffer.from("selected in the Wizard"), "flat", true);
  await f.put(backend, legacy.service());
  await f.put(journal, legacy.state());
  await f.put(legacy.admission, legacy.record);
  await f.put(legacy.car, legacy.body);
  await check(false);
  await rm(f.at(legacy.car));
  assert.deepEqual((await f.round()).problems.filter(name => name.includes("/ens/")), [legacy.car]);
  const moved = await f.page("d", Buffer.from("original archive"), "moved", true);
  await f.put(backend, moved.service());
  await f.put(journal, moved.state({ published: null }));
  await f.put(moved.admission, moved.record);
  await f.put(moved.car, moved.body);
  await check(false);
  await f.put(legacy.car, moved.body);
  await f.put(moved.car, legacy.body);
  assert.deepEqual((await f.round()).problems.filter(name => name.includes("/ens/")), [moved.car]);
  await rm(f.at(moved.car));
  assert.deepEqual((await f.round()).problems.filter(name => name.includes("/ens/")), [moved.car]);
  t.diagnostic(JSON.stringify({ archiveBytes: page.body.length, carSha256: page.ref.carSha256 }));
});

test("a Wizard-selected page needs its own signed archive even without a publication pin", async t => {
  const f = await fixture(t), page = await f.page("a", Buffer.from("manual"), "flat", true);
  const files = { [backend]: page.service(), [page.admission]: page.record };
  assert.deepEqual((await f.round(files)).problems, []);
  const selected = { ...files, [journal]: page.state() };
  const drive = f.at("drive");
  await symlink(f.at(""), drive, "dir");
  await f.put(page.car, page.body); // The signed absolute path still works outside the extraction.
  const opened = await f.round({ ...selected, [page.car]: page.body }, drive);
  assert.deepEqual(opened.problems, []);
  assert.deepEqual(await readFile(join(opened.folder, page.car)), page.body);
  assert.deepEqual((await f.round(selected, drive)).problems, [page.car]);
  assert.deepEqual((await f.round({ ...selected, [page.car]: bytes("changed") })).problems, [page.car]);
  const other = await f.page("b", Buffer.from("different"));
  for (const mismatch of [{ rootCid: other.ref.rootCid }, { carSha256: other.ref.carSha256 }]) {
    const state = page.state({ published: { ...page.published, ...mismatch } });
    assert.deepEqual((await f.round({ ...files, [journal]: state, [page.car]: page.body })).problems, [journal]);
  }
});

test("an older clean report must contain the archive at the signed path after moving just the admission", async t => {
  const f = await fixture(t), a = await f.page("a", Buffer.from("original"), "moved", true);
  const other = await f.page("b", Buffer.from("other"));
  await f.put(a.car, a.body);
  const copies = { "keys/ens/site.car": a.body, [other.car]: a.body, ["state/returned/" + a.car]: a.body };
  for (const [name, service] of [[a.admission, a.service()], [wizard, a.service({}, null)]] as const) {
    const files = { [backend]: service, [name]: a.record, ...copies };
    assert.deepEqual((await f.round(files)).problems, []);
    for (const state of [a.state({ published: null }), a.state()]) {
      const selected = { ...files, [journal]: state };
      assert.deepEqual((await f.round({ ...selected, [a.car]: a.body })).problems, []);
      assert.deepEqual((await f.round(selected)).problems, [a.car]);
      assert.deepEqual((await f.round({ ...selected, [a.car]: other.body })).problems, [a.car]);
    }
  }
  // Matching suffixes do not join two different ENS roots.
  const foreign = a.service({}, f.at("other/" + a.admission));
  assert.deepEqual((await f.round({ [backend]: foreign, [journal]: a.state(), [a.admission]: a.record,
    [a.car]: a.body })).problems, [a.admission]);
});

test("open checks the pinned upgrade and returned source until publication settles", async t => {
  const f = await fixture(t), a = await f.page("a", Buffer.from("published")), b = await f.page("b", Buffer.from("waiting"));
  await f.put(a.car, a.body); // The lost host path is still readable.
  const change = { action: "replace", generation: 2, priorPolicyDigest: canonicalDigest(a.binding()),
    communityId, ens, ipns, publicationPin: a.pin, from: a.ref, to: b.ref };
  const transition = { from: a.ref.rootCid, fromPin: a.pin, to: b.ref.rootCid, toPin: b.pin, startedAt: 1800000001 };
  const pending = { [backend]: b.service({ ensPageChange: change }), [journal]: a.state(),
    [a.admission]: a.record, [a.car]: a.body, [b.admission]: b.record, [b.car]: b.body };
  async function check(files: Record<string, Buffer>, ...expected: string[]) {
    assert.deepEqual((await f.round(files)).problems.sort(), expected.sort());
  }
  await check(pending);
  await check({ ...pending, [a.car]: b.body, [b.car]: a.body }, a.car, b.car);
  await check({ ...pending, [journal]: a.state({ transition: { ...transition, pending: true } }),
    [b.car]: a.body }, b.car);
  const observed = { ...pending, [a.car]: Buffer.alloc(0) };
  await check({ ...observed, [journal]: b.state({ transition: { ...transition, pending: true } }) }, a.car);
  await check({ ...observed, [journal]: b.state({ transition: { ...transition, pending: false } }) });
  const prefix = "state/returned/";
  const restored = { [backend]: b.service(), [journal]: a.state(), [b.admission]: b.record, [b.car]: b.body,
    [prefix + backend]: a.service(), [prefix + a.admission]: a.record, [prefix + a.car]: a.body };
  await check(restored);
  await check({ ...restored, [prefix + backend]: b.service({ ensPageChange: change }),
    [prefix + b.admission]: b.record, [prefix + b.car]: b.body, [prefix + a.car]: b.body }, prefix + a.car);
  const missing = { ...restored, [a.car]: a.body };
  delete missing[prefix + a.car];
  await check(missing, prefix + a.car);
  await check({ ...missing, [journal]: b.state() });
  const wrongFolder = { ...restored, [prefix + backend]: a.service({}, f.at(flatAdmission)),
    [prefix + flatAdmission]: a.record };
  await check(wrongFolder, prefix + flatAdmission);
  const moved = { ...a.ref, file: f.at(flatAdmission) };
  const replaced = { [backend]: b.service({ ensPageChange: { ...change, from: moved } }), [journal]: a.state(),
    [flatAdmission]: a.record, [b.admission]: b.record, [b.car]: b.body, "keys/ens/site.car": a.body };
  await check({ ...replaced, [a.car]: a.body });
  await check(replaced, a.car);
  const c = await f.page("c", Buffer.from("next return"));
  // A switched to B, then C was proposed and cancelled. A lost renewal of B
  // leaves the transition settled but still requires A for an explicit retry.
  const proposal = { ...change, generation: 3, priorPolicyDigest: canonicalDigest(b.binding({ ensPageChange: change })),
    from: b.ref, to: c.ref, publicationPin: b.pin };
  const cancel = { ...proposal, generation: 4, priorPolicyDigest: canonicalDigest(c.binding({ ensPageChange: proposal })),
    action: "previous", keepPublished: true, from: c.ref, to: b.ref };
  const kept = { [backend]: b.service({ ensPageChange: cancel }), [b.admission]: b.record, [b.car]: b.body,
    [c.admission]: c.record, [c.car]: c.body, [a.admission]: a.record };
  const settled = { ...transition, pending: false };
  const renewal = { ipns, rootCid: b.ref.rootCid, startedAt: 1800000002 };
  const lost = { ...kept, [journal]: b.state({ transition: settled, pendingWrite: renewal }) };
  await check({ ...lost, [a.car]: a.body });
  await check(lost, a.car);
  await check({ ...lost, [a.car]: c.body }, a.car);
  await check({ ...kept, [journal]: b.state({ transition: { ...settled, pending: true } }) }, a.car);
  await check({ ...kept, [journal]: b.state({ transition: settled, pendingWrite: { ...renewal, refreshed: true } }) });
  await check({ ...kept, [journal]: b.state({ transition: settled }) });
  // An older journal has no source locator. Move only A's admission and
  // keep exact duplicates of its archive outside the signed location.
  const history = { [flatAdmission]: a.record, "keys/ens/site.car": a.body, [prefix + a.car]: a.body,
    [c.admission]: c.record, [c.car]: c.body, [b.car]: b.body };
  const target = { ensPageChange: cancel };
  for (const state of [lost[journal], b.state({ transition: { ...settled, pending: true } })]) {
    const files = { ...history, [journal]: state, [backend]: kept[backend], [b.admission]: b.record };
    await check({ ...files, [a.car]: a.body });
    await check(files, a.car);
    await check({ ...files, [a.car]: b.body }, a.car);
    await check({ ...files, [a.car]: a.body, [c.car]: a.body }, c.car);
    await check({ ...files, [a.car]: a.body, [b.car]: a.body }, b.car);
    // Even the exact signed bytes at the Wizard default are not B at to.file.
    const misplaced = { ...history, [journal]: state, [a.car]: a.body, [wizard]: b.record };
    await check({ ...misplaced, [backend]: kept[backend] }, b.admission);
    await check({ ...misplaced, [backend]: b.service(target, null) }, backend);
    await check({ ...files, [a.car]: a.body, [backend]: b.service(target, f.at("other/" + b.admission)) }, backend);
    const wrongFile = { ...cancel, to: { ...cancel.to, file: f.at("other/" + b.admission) } };
    await check({ ...files, [a.car]: a.body, [backend]: b.service({ ensPageChange: wrongFile }) }, backend);
  }
  await check({ [backend]: kept[backend], [b.admission]: b.record, [b.car]: b.body,
    [journal]: b.state({ transition: settled, pendingWrite: { ...renewal, refreshed: true } }) });
  const nested = { [backend]: c.service(), [c.admission]: c.record, [c.car]: c.body, [journal]: a.state(),
    [prefix + backend]: b.service(), [prefix + b.admission]: b.record, [prefix + b.car]: b.body,
    [prefix + prefix + backend]: a.service(), [prefix + prefix + a.admission]: a.record, [prefix + prefix + a.car]: a.body };
  await check(nested);
  await check({ ...nested, [prefix + b.car]: a.body }, prefix + b.car);
  await check({ ...nested, [prefix + prefix + a.car]: b.body }, prefix + prefix + a.car);
  await check({ ...pending, [b.admission]: a.record }, b.admission);
  await check({ [backend]: b.service(), [b.admission]: b.record, [b.car]: b.body, [a.car]: Buffer.alloc(0) });
  await check({ [backend]: b.service(), [b.admission]: b.record, [a.car]: b.body }, b.car);
  const flat = await f.page("c", Buffer.from("manual"), "flat");
  await check({ [backend]: flat.service(), [flat.admission]: flat.record, [flat.car]: flat.body });
  await check({ [backend]: flat.service(), [flat.admission]: flat.record }, flat.car);
  await check({ [backend]: flat.service(), [flat.admission]: flat.record, [flat.car + "/other"]: flat.body }, flat.car);
  await check({ [backend]: f.legacy, [a.admission]: a.record });
  await check({ [backend]: f.legacy });
  t.diagnostic(JSON.stringify({ published: a.ref.rootCid, destination: b.ref.rootCid }));
});
