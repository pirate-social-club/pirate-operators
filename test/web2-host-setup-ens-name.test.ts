// Host setup prepares the ENS page and its admission from one name in the
// choices. Ways this can fail:
// 1. A wrong name, key or address in the choices is found only after signing.
// 2. The host signs for a name that already uses another key, or without an answer.
// 3. A changed packer or page of the release is run or signed.
// 4. A later run signs again, reuses the page of another choice, or trips over
//    an interrupted run.
// 5. The name can change after the reviewer got the files, or is fixed before.
// Every name and key is invented. The packer is a stand-in, so apps/web's own
// tests prove the page. The host key and its signature are real.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { sha256 } from "multiformats/hashes/sha2";
import { hash } from "../deploy/linux/backend-state.ts";
import { readSignedWeb2EnsMirrorAdmission } from "../deploy/linux/web2-ens-mirror.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import { initWeb2HostIssuer } from "../deploy/linux/web2-host-issuer.ts";
import { h } from "./fixtures/web2-directory.ts";

const run = promisify(execFile);
const program = fileURLToPath(new URL("../deploy/linux/web2-host-setup-cli.py", import.meta.url));
const ipns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(7)]))).toString(base36);
const hostname = "a.community.example", installationId = "a-community-example", ensName = "community-test.eth";
const sourceHead = "a".repeat(40), communityId = h("b");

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

/** Takes the real packer's options and gives its answer. It logs each run. */
const PACKER = `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
const at = name => process.argv[process.argv.indexOf("--" + name) + 1];
appendFileSync(new URL("../packed.log", import.meta.url), at("expected-community-id") + "\\n");
mkdirSync(at("out-dir"), { mode: 0o700 }); mkdirSync(at("out-dir") + "/car");
writeFileSync(at("out-dir") + "/car/site.car", "invented archive");
console.log(JSON.stringify({ schema: "pirate.listener-pack/1", canonicalOrigin: at("canonical-origin"), expectedCommunityId: at("expected-community-id"),
  version: at("version"), sourceCommit: at("source-commit"), inventorySha256: at("inventory-sha256"),
  rootCid: "ROOT", carSha256: "CAR", releaseManifestSha256: "${"d".repeat(64)}" }));
`;

async function host(t: TestContext) {
  const base = await root(t), at = (path: string) => join(base, path);
  await mkdir(at("release/listener"), { recursive: true });
  for (const name of ["keys", "keys/ens", "state"]) await mkdir(at(name), { mode: 0o700 });
  const rootCid = CID.createV1(0x70, await sha256.digest(new TextEncoder().encode("invented archive"))).toString();
  const packer = PACKER.replace('"ROOT"', JSON.stringify(rootCid))
    .replace('"CAR"', JSON.stringify(createHash("sha256").update("invented archive").digest("hex")));
  const inventory = JSON.stringify({ schema: "pirate.listener-bundle/1", version: "1.0.0", sourceCommit: sourceHead });
  await writeFile(at("release/listener/pack-listener.mjs"), packer);
  await writeFile(at("release/listener/inventory.json"), inventory);
  const { trust } = await initWeb2HostIssuer({ issuerDir: at("keys/issuer"), keyId: "host", excludeRoots: [at("state")] });
  const bootstrap = (files: Record<string, string>) => writeFile(at("bootstrap.json"), JSON.stringify({ sourceHead, files }), { mode: 0o600 });
  const files = { "listener/inventory.json": hash(inventory), "listener/pack-listener.mjs": hash(packer) };
  await bootstrap(files);
  const request = { installationId, hostname, ensName, communityId, release: at("release"), bootstrap: at("bootstrap.json"),
    issuerDir: at("keys/issuer"), directory: at("keys/ens") };
  const packed = () => readFile(at("release/packed.log"), "utf8").then(text => text.trim().split("\n").length, () => 0);
  return { at, trust, rootCid, packer, files, bootstrap, request, packed };
}
const points = (content: { kind: "none" } | { kind: "ipns"; ipns: string }) =>
  (request: Parameters<typeof hostEnsName>[0]) => hostEnsName(request, async () => content);

test("one page is packed and signed for the chosen name, and a later run finds it again", async t => {
  const f = await host(t), free = points({ kind: "none" });
  const made = await prepareHostEns(f.request, free);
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
  // The named key is kept, and no other key can be created.
  const kept = await prepareHostEns({ ...f.request, ensKey: { label: "my-listener", ipns } }, points({ kind: "ipns", ipns }));
  assert(kept.state === "ready" && kept.content === "ipns");
  const body = JSON.parse(await readFile(kept.admissionFile, "utf8")).body;
  assert.equal(body.ensConfig.allowCreate, false);
  assert.equal(body.ensConfig.expectedIpns, ipns);
  assert.equal(body.ensConfig.keyLabel, "my-listener");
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
