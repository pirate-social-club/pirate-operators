// Host setup prepares the ENS page and its admission from one name in the
// choices. Ways this can fail:
// 1. A wrong name, key or address in the choices is found only after signing.
// 2. The host signs for a name that already uses another key, or without an answer.
// 3. A changed packer or page of the release is run or signed.
// 4. A later run signs again, reuses the page of another choice, or trips over
//    an interrupted run.
// 5. The name can change after the reviewer got the files, or is fixed before.
// 6. An upgrade moves the site to another name or key, trusts the server's own
//    record blindly, or touches the page that the server still renews.
// Every name and key is invented. The packer is a stand-in, so apps/web's own
// tests prove the page. The host key and its signature are real.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { identity } from "multiformats/hashes/identity";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { readSignedWeb2EnsMirrorAdmission } from "../deploy/linux/web2-ens-mirror.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { ownEnsPages, prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import { ensHost as host, hostname, installationId, communityId, sourceHead } from "./fixtures/web2-host-ens.ts";

const run = promisify(execFile);
const program = fileURLToPath(new URL("../deploy/linux/web2-host-setup-cli.py", import.meta.url));
const ipns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(7)]))).toString(base36);
const ensName = "community-test.eth";

async function root(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "ens-name-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

/** The last line, because setup also prints the name of each step. */
async function python(code: string, ...args: string[]) {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
${code}`, program, ...args]);
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

test("the choices accept one ENS name with an optional key and address, and refuse anything else", async t => {
  const file = join(await root(t), "choices.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10", features: [],
    shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) } };
  const load = async (change: object) => {
    await writeFile(file, JSON.stringify({ ...chosen, ...change }));
    return python(`
try: print(json.dumps(m.load_choices(sys.argv[2])))
except m.Stop as stop: print(json.dumps(stop.report))`, file);
  };
  const plain = await load({}), ensKey = { label: "my-listener", ipns };
  for (const good of [{ ensName }, { ensName: "a.community-test.eth" }, { ensName, ensKey }, { ensName, ensKey, ensRpcUrl: "https://ens-rpc.example/v1" }])
    assert.deepEqual(await load(good), { ...plain, ...good });
  for (const bad of [null, 7, "", "eth", ".eth", "community-test", "community-test.com", "Community-Test.eth", " community-test.eth",
    "community-test.eth\n", "community-test.eth.", "-a.eth", "https://community-test.eth", "a".repeat(64) + ".eth"])
    assert.deepEqual(await load({ ensName: bad }), { error: "choices_ens_name_invalid" }, String(bad));
  assert.deepEqual(await load({ ensName, ensMirrorAdmissionFile: "/srv/a.json" }), { error: "choices_ens_name_and_admission_file" });
  for (const alone of [{ ensKey }, { ensRpcUrl: "https://ens-rpc.example" }])
    assert.deepEqual(await load(alone), { error: "choices_ens_name_missing" });
  for (const bad of [{ label: "", ipns }, { label: "a b", ipns }, { label: "a", ipns: "ipns://" + ipns }, { label: "a", ipns: "" }, { label: 7, ipns }])
    assert.deepEqual(await load({ ensName, ensKey: bad }), { error: "choices_ens_key_invalid" }, JSON.stringify(bad));
  assert.deepEqual(await load({ ensName, ensKey: { ...ensKey, token: "x" } }), { error: "choices_fields_invalid" });
  for (const ensRpcUrl of ["http://ens-rpc.example", "https://user:pass@ens-rpc.example", 7])
    assert.deepEqual(await load({ ensName, ensRpcUrl }), { error: "download_url_invalid" }, String(ensRpcUrl));
});

const points = (content: { kind: "none" | "other" } | { kind: "ipns"; ipns: string }) =>
  (request: Parameters<typeof hostEnsName>[0]) => hostEnsName(request, async () => content);

test("one page is packed and signed for the chosen name, and a later run finds it again", async t => {
  const f = await host(t), free = points({ kind: "none" });
  const made = await prepareHostEns({ ...f.request, ensName }, free);
  assert(made.state === "ready");
  assert.deepEqual({ ...made, admissionFile: "" }, { state: "ready", ensName, content: "none", admissionFile: "", rootCid: f.rootCid });
  const signed = await readSignedWeb2EnsMirrorAdmission({ admissionFile: made.admissionFile, optional: false, trust: f.trust, installationId,
    canonicalOrigin: "https://" + hostname });
  assert.deepEqual(signed!.ensConfig, { rpcUrl: "https://ethereum-rpc.publicnode.com", keyLabel: "pirate-" + installationId, allowCreate: true, ens: ensName });
  assert.equal(signed!.receipt.sourceCommit, sourceHead);
  assert.equal(signed!.receipt.expectedCommunityId, communityId);
  assert.equal((await stat(signed!.carFile)).mode & 0o777, 0o600);

  const bytes = await readFile(made.admissionFile);
  assert.deepEqual(await prepareHostEns(f.request, free), made);
  assert.deepEqual(await readFile(made.admissionFile), bytes);
  assert.equal(await f.packed(), 1);

  // Another name gets its own folder, and the first one stays as it was.
  const other = await prepareHostEns({ ...f.request, ensName: "other-test.eth" }, free);
  assert(other.state === "ready" && other.admissionFile !== made.admissionFile);
  assert.deepEqual(await readFile(made.admissionFile), bytes);
  // A run that stopped before the signature starts that folder again.
  await rm(made.admissionFile);
  assert.deepEqual(await prepareHostEns(f.request, free), made);
  assert.equal(await f.packed(), 3);
  // A signed page that is lost or changed is refused, never replaced unseen.
  await writeFile(signed!.carFile, "another archive");
  await assert.rejects(prepareHostEns(f.request, free), /ens_mirror_car_digest_mismatch/);
  await rm(signed!.carFile);
  await assert.rejects(prepareHostEns(f.request, free), { code: "ENOENT" });
  assert.equal(await f.packed(), 3);
});

test("nothing is packed or signed without a clear answer, for another key, or from a changed release", async t => {
  const f = await host(t), unchanged = async () => {
    assert.equal(await f.packed(), 0);
    assert.deepEqual(await readdir(f.at("keys/ens")), []);
  };
  assert.deepEqual(await prepareHostEns(f.request, points({ kind: "ipns", ipns })), { state: "key_not_named", ensName, ipns });
  assert.deepEqual(await prepareHostEns(f.request, request => hostEnsName(request, async () => { throw new Error("ens_rpc_unavailable"); })),
    { state: "rpc_unavailable", ensName, reason: "ens_rpc_unavailable" });
  await unchanged();

  await f.bootstrap({});
  await assert.rejects(prepareHostEns(f.request, async () => assert.fail("the name is not read")), /host_setup_ens_page_not_in_release/);
  await f.bootstrap(f.files);
  const free = points({ kind: "none" });
  for (const name of ["pack-listener.mjs", "inventory.json"]) {
    const path = f.at("release/listener/" + name), before = await readFile(path);
    await writeFile(path, Buffer.concat([before, Buffer.from("\n")]));
    await assert.rejects(prepareHostEns(f.request, free), /host_setup_ens_page_changed/, name);
    assert.equal(await f.packed(), 0);
    await writeFile(path, before);
  }
  const packer = f.at("release/listener/pack-listener.mjs");
  await rename(packer, f.at("moved.mjs"));
  await symlink(f.at("moved.mjs"), packer);
  await assert.rejects(prepareHostEns(f.request, free), /host_setup_ens_page_changed/, "a link to the same bytes");
  await rm(packer);
  await rename(f.at("moved.mjs"), packer);
  await assert.rejects(prepareHostEns({ ...f.request, release: f.at("other") }, free), /host_setup_ens_page_changed/);
  assert.equal(await f.packed(), 0);
  // The named key is kept, and no other key can be created.
  const kept = await prepareHostEns({ ...f.request, ensKey: { label: "my-listener", ipns } }, points({ kind: "ipns", ipns }));
  assert(kept.state === "ready" && kept.content === "ipns");
  const body = JSON.parse(await readFile(kept.admissionFile, "utf8")).body;
  assert.equal(body.ensConfig.allowCreate, false);
  assert.equal(body.ensConfig.expectedIpns, ipns);
  assert.equal(body.ensConfig.keyLabel, "my-listener");
});

/** A site after its first installation, and the same host with the next release. */
async function installedSite(t: TestContext, key?: { label: string; ipns: string }) {
  const f = await host(t);
  const made = await prepareHostEns({ ...f.request, ...(key ? { ensKey: key } : {}) }, points({ kind: "none" }));
  assert(made.state === "ready");
  await f.bootstrap(f.files, "e".repeat(40));
  const { ensName: _name, communityId: _community, ...request } = f.request;
  const upgrade = (change: object, answer: (request: Parameters<typeof hostEnsName>[0]) => ReturnType<typeof hostEnsName>, publishedIpns?: string) =>
    prepareHostEns({ ...request, installed: { admissionFile: made.admissionFile, ...(publishedIpns ? { publishedIpns } : {}) }, ...change }, answer);
  const admitted = async (admissionFile: string) => (await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, trust: f.trust,
    installationId, canonicalOrigin: "https://" + hostname }))!;
  return { ...f, made, upgrade, admitted };
}
const unasked = async () => assert.fail("Ethereum is not asked");
const otherIpns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(9)]))).toString(base36);

test("an upgrade packs the new page for the installed name and leaves the installed page alone", async t => {
  const key = { label: "my-listener", ipns }, f = await installedSite(t, key), before = await f.admitted(f.made.admissionFile);
  const bytes = () => Promise.all([f.made.admissionFile, before.carFile].map(path => readFile(path)));
  const kept = await bytes();
  const next = await f.upgrade({}, unasked, ipns);
  assert(next.state === "ready" && next.admissionFile !== f.made.admissionFile);
  assert.deepEqual({ ...next, admissionFile: "" }, { state: "ready", ensName, admissionFile: "", rootCid: f.rootCid, ownPages: [f.rootCid] });
  const after = await f.admitted(next.admissionFile);
  assert.deepEqual(after.ensConfig, before.ensConfig);
  assert.equal(after.receipt.sourceCommit, "e".repeat(40));
  assert.equal(after.receipt.expectedCommunityId, communityId);
  assert.notEqual(after.carFile, before.carFile);
  assert.deepEqual(await bytes(), kept);
  assert.deepEqual(await f.upgrade({ ensName, ensKey: key, communityId }, unasked), next, "the same choices find it again");
  assert.equal(await f.packed(), 2);

  // Another address for Ethereum is allowed, another name or key is not.
  const moved = await f.upgrade({ ensRpcUrl: "https://ens-rpc.example/v1" }, unasked);
  assert(moved.state === "ready");
  assert.deepEqual((await f.admitted(moved.admissionFile)).ensConfig, { ...before.ensConfig, rpcUrl: "https://ens-rpc.example/v1" });
  const refused: [object, RegExp, string?][] = [
    [{ ensName: "other-test.eth" }, /host_setup_ens_name_installed/],
    [{ ensKey: { ...key, ipns: otherIpns } }, /host_setup_ens_key_installed/],
    [{ ensKey: { ...key, label: "other" } }, /host_setup_ens_key_installed/],
    [{}, /host_setup_ens_key_installed/, otherIpns],
    [{}, /host_setup_ens_key_invalid/, "ipns://" + ipns],
    [{ communityId: "0x" + "c".repeat(64) }, /host_setup_ens_admission_changed/],
    [{ hostname: "b.community.example" }, /web2_ens_mirror_admission_pin_mismatch/],
  ];
  for (const [change, code, recorded] of refused) await assert.rejects(f.upgrade(change, unasked, recorded), code, JSON.stringify(change));
  assert.equal(await f.packed(), 3);
  assert.deepEqual(await bytes(), kept);
});

test("an upgrade fixes the key that the server made, unless the owner's name uses another", async t => {
  const f = await installedSite(t), before = (await f.admitted(f.made.admissionFile)).ensConfig;
  assert.equal(before.allowCreate, true);
  // Nothing was published yet, so the owner can still create the key.
  const open = await f.upgrade({}, unasked);
  assert(open.state === "ready" && !("newlyFixedIpns" in open));
  assert.deepEqual((await f.admitted(open.admissionFile)).ensConfig, before);

  await assert.rejects(f.upgrade({}, points({ kind: "ipns", ipns: otherIpns }), ipns), /host_setup_ens_key_installed/);
  assert.equal(await f.packed(), 2, "nothing is packed for a refused key");
  const silent = (request: Parameters<typeof hostEnsName>[0]) => hostEnsName(request, async () => { throw new Error("ens_rpc_unavailable"); });
  for (const [answer, told] of [
    [points({ kind: "ipns", ipns }), { content: "ipns", ipnsChecked: true }],
    [points({ kind: "none" }), { content: "none", ipnsChecked: false }],
    [points({ kind: "other" }), { content: "other", ipnsChecked: false }],
    [silent, { ipnsChecked: false }],
  ] as const) {
    const made = await f.upgrade({}, answer, ipns);
    assert(made.state === "ready");
    assert.deepEqual({ ...made, admissionFile: "" }, { state: "ready", ensName, admissionFile: "", rootCid: f.rootCid, ownPages: [f.rootCid], newlyFixedIpns: ipns, ...told });
    assert.deepEqual((await f.admitted(made.admissionFile)).ensConfig, { ...before, expectedIpns: ipns, allowCreate: false });
  }
  assert.equal(await f.packed(), 3, "each answer finds the same page");
});

test("a page is the host's own only by a valid signature of this host for this site", async t => {
  const f = await installedSite(t), body = JSON.parse(await readFile(f.made.admissionFile, "utf8")).body;
  const page = (seed: number) => CID.createV1(0x70, createDigest(0x12, new Uint8Array(32).fill(seed))).toString();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const stranger: TrustAnchor = { keyId: f.trust.keyId, spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const hostKey = await readFile(f.at("keys/issuer/issuer-ed25519.pkcs8.der"));
  const save = async (seed: number, change: object, trust = f.trust, key: Uint8Array = hostKey) => {
    const signed = signRecord({ ...body, receipt: { ...body.receipt, rootCid: page(seed) }, ...change }, trust, key);
    await mkdir(f.at("keys/ens/" + seed), { mode: 0o700 });
    await writeFile(f.at("keys/ens/" + seed + "/admission.json"), JSON.stringify(signed), { mode: 0o600 });
  };
  await save(1, {});
  await save(2, { installationId: "another-site" });
  await save(3, {}, stranger, privateKey.export({ format: "der", type: "pkcs8" }));
  await save(4, {});
  const damaged = f.at("keys/ens/4/admission.json");
  await writeFile(damaged, (await readFile(damaged, "utf8")).replace(page(4), page(5)));
  await mkdir(f.at("keys/ens/6"), { mode: 0o700 });
  const own = await ownEnsPages({ directory: f.at("keys/ens"), trust: f.trust, installationId, canonicalOrigin: "https://" + hostname });
  assert.deepEqual(own.sort(), [page(1), f.rootCid].sort());
});

test("setup can change the name until the policy is prepared, and names the way on when it stops", async t => {
  const base = await root(t);
  /** The shipped step. Only the program that it starts is replaced. */
  const step = (chosen: object, done: object, answer: object) => python(`
class Checked(m.Setup):
    def node(self, script, *args, **options): asked.append(json.loads(Path(args[3]).read_text())); return json.loads(sys.argv[5])
    def write(self, path, data, *args, **options): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data if type(data) is bytes else data.encode())
    def directory(self, path, *args, **options): return Path(path)
class Machine(m.Host): setup = keys = Path(sys.argv[2])
asked, s = [], Checked(Machine(), {"hostname": "${hostname}", **json.loads(sys.argv[3])})
s.done, s.release = json.loads(sys.argv[4]), Path("/r")
try:
    s.ens()
    print(json.dumps({"ens": s.done.get("ens"), "file": s.admission_file(), "asked": len(asked), "name": asked[0]["ensName"] if asked else None}))
except m.Stop as stop: print(json.dumps({**stop.report, "asked": len(asked)}))
`, base, JSON.stringify(chosen), JSON.stringify(done), JSON.stringify(answer));
  const ready = { state: "ready", ensName, content: "none", admissionFile: "/k/admission.json", rootCid: "root" };
  const ens = { chosen: { ensName }, ...ready }, prepare = { host: "/h" };

  assert.deepEqual(await step({}, {}, {}), { ens: null, file: null, asked: 0, name: null });
  assert.deepEqual(await step({ ensName }, {}, ready), { ens, file: "/k/admission.json", asked: 1, name: ensName });
  // Read again on each run, changed and removed: all still open.
  assert.equal((await step({ ensName }, { ens }, ready)).asked, 1);
  assert.equal((await step({ ensName: "other-test.eth" }, { ens }, ready)).name, "other-test.eth");
  assert.deepEqual(await step({}, { ens }, {}), { ens: null, file: null, asked: 0, name: null });
  assert(!("ens" in JSON.parse(await readFile(join(base, "a-community-example/steps.json"), "utf8"))), "the removal is saved at once");
  // The reviewer has the files now, so nothing is read or changed any more.
  assert.deepEqual(await step({ ensName }, { ens, prepare }, {}), { ens, file: "/k/admission.json", asked: 0, name: null });
  for (const [chosen, done] of [[{ ensName: "other-test.eth" }, { ens, prepare }], [{}, { ens, prepare }], [{ ensName }, { prepare }]] as const)
    assert.deepEqual(await step(chosen, done, ready), { error: "inputs_changed_after_prepare", asked: 0 });

  const silent = await step({ ensName }, {}, { state: "rpc_unavailable", ensName, reason: "ens_rpc_unavailable" });
  assert.equal(silent.error, "ens_name_unread");
  assert.match(silent.next, /again.*remove ensName/);
  for (const state of ["key_not_named", "key_differs"]) {
    const stopped = await step({ ensName }, {}, { state, ensName, ipns });
    assert.equal(stopped.error, "ens_" + state);
    assert.equal(stopped.ipns, ipns);
    assert.match(stopped.next, /ensKey.*remove ensName/);
  }
});
