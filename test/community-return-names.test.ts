/** A site with both names is lost and comes back. Ways to fail: a name is gone without
 * a word; a name gets a new key, so its published record leads nowhere; an unused
 * certificate of the same name is taken for the published one; the page of the .eth
 * name is never renewed, or by a second key; setup asks the owner for a name that the
 * community has; a name that differs from the choices file is dropped in silence.
 * Filebase, Ethereum and the packer of the page are stand-ins. The issuer's signatures,
 * the certificates, the listener and the program of setup are real. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { create as digest } from "multiformats/hashes/digest";
import { identity } from "multiformats/hashes/identity";
import { createWeb2EnsMirrorSetup, type EnsMirrorRenewalTickResult } from "../apps/community-wizard/server/web2-ens-mirror.ts";
import type { EnsListenerProvider } from "../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { copiedNames, returnedRedirect } from "../deploy/linux/community-return-names.ts";
import { canonicalDigest, signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { extractConfiguredMirrors } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { startPublicIngress } from "../deploy/linux/public-ingress.ts";
import { openInstalledCommunityEnsMirror, readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "../deploy/linux/web2-ens-mirror.ts";
import { hostEnsMirror } from "../deploy/linux/web2-host-ens-mirror.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import { readWeb2HostIssuerPublic, withIssuerKey } from "../deploy/linux/web2-host-issuer.ts";
import { createRedirectLeaf, hostRedirect } from "../deploy/linux/web2-host-keys.ts";
import { permitHostReturn } from "../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { ipns as providerKey, syntheticProvider } from "./fixtures/web2-ens-provider.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";
import { communityId, ensHost, hostname, installationId, sourceHead } from "./fixtures/web2-host-ens.ts";

const run = promisify(execFile), program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const HNS = "club.18p", ENS = "community-test.eth", origin = "https://" + hostname, serverIpv4 = "203.0.113.10", DAY = 86_400;
const ipnsKey = (n: number) => CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(n)]))).toString(base36);

/** One Filebase account. It is not on the server, so its keys outlive the loss. */
function filebase() {
  const keys = new Map<string, string>(), renewed: string[] = [];
  const provider: EnsListenerProvider = {
    async publishEnsListener({ keyLabel, allowCreate, expectedIpns, onKeyCreated, rootCid }) {
      if (!keys.has(keyLabel)) {
        if (!allowCreate) throw new Error("ens_ipns_key_missing");
        keys.set(keyLabel, ipnsKey(keys.size + 1));
        await onKeyCreated?.(keys.get(keyLabel)!);
      }
      const ipns = keys.get(keyLabel)!;
      if (expectedIpns !== undefined) assert.equal(ipns, expectedIpns);
      return { ipns, rootCid };
    },
    async republishEnsListener({ keyLabel, expectedIpns, rootCid }) {
      assert.equal(keys.get(keyLabel), expectedIpns);
      renewed.push(expectedIpns);
      return { ipns: expectedIpns, rootCid };
    },
    checkEnsContent: async () => "found",
  };
  return { keys, renewed, provider };
}

/** The site's own part that publishes and renews the page. */
async function mirror(directory: string, admissionFile: string, trust: { keyId: string; spki: string }, provider: EnsListenerProvider, clock: () => number) {
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, trust, installationId, canonicalOrigin: origin });
  assert(admission);
  const setup = await createWeb2EnsMirrorSetup({ directory, provider, clock, ensConfig: admission.ensConfig,
    ipnsCredential: { isConfigured: async () => true, useIpnsToken: (use) => use("token") },
    checkedListener: { receipt: admission.receipt, loadCar: () => readAdmittedCar(admission) },
    mirrorAdmission: { checkAdmission: async () => ({ state: "admitted" }) } });
  const { rootCid: expectedRootCid, carSha256: expectedCarSha256 } = admission.receipt;
  return { setup, publish: () => setup.act("ens-publish", { confirmPublish: true, expectedEns: ENS, expectedRootCid, expectedCarSha256 }, { communityId, origin }) };
}

/** The shipped setup program after the copy is in place, up to what the reviewer sees. */
async function setup(base: string, returned: object, change: { choices?: object; review?: object; ens?: object; low?: boolean } = {}) {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, io, json, sys
from contextlib import redirect_stdout
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
returned, change = json.loads(sys.argv[3]), json.loads(sys.argv[4])
class Checked(m.Setup):
    def node(self, script, *args, **options): return change["ens"] if args[1] == "ens" else json.loads(Path(args[3]).read_text())
    def write(self, path, data, *args, **options): path.parent.mkdir(parents=True, exist_ok=True); path.write_text(data)
    def directory(self, path, *args, **options): return Path(path)
class Machine(m.Host):
    setup = keys = Path(sys.argv[2])
    def low_ports_restricted(self): return change.get("low", False)
s = Checked(Machine(), {"hostname": "${hostname}", "serverIpv4": "${serverIpv4}", "features": [], "drawingSender": False, "serviceUser": "u",
    "ports": {"front": 1, "inner": 2, "upstream": 3}, "shipment": {"sha256": "1"}, "returning": {"copySha256": "2"}, **change.get("choices", {})})
s.inbox = s.root / "inbox"; s.inbox.mkdir(parents=True, exist_ok=True)
(s.inbox / "bootstrap-body.json").write_text(json.dumps({"files": {"listener/inventory.json": "1"}}))
s.state, s.release = Path("/s"), Path("/r")
s.done = {"returned": {**returned, "chosen": s.c.get("hnsHostname")}}
said = io.StringIO()
try:
    s.recorded()
    s.check_names()
    out = {"choice": s.ens_choice(), "offered": s.offered(), "redirect": s.redirect(), "identities": s.identities()}
    if "ens" in change: s.ens()
    if "review" in change:
        s.saved = {"review": change["review"]}
        with redirect_stdout(said): s.names_back()
        out["said"] = json.loads(said.getvalue())
except m.Stop as stop: out = stop.report
print(json.dumps(out))`, program, base, JSON.stringify(returned), JSON.stringify(change)]);
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

async function lostSite(t: TestContext) {
  const f = await ensHost(t), account = filebase(), opened = f.at("opened");
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  };
  // The names page made the published certificate. Another one was made and never used.
  for (const name of ["redirect", "redirects"]) await mkdir(f.at("keys/" + name), { mode: 0o700 });
  await createRedirectLeaf(f.at("keys/redirect"), HNS);
  const leaf = await hostRedirect(f.at("keys/redirects"), HNS);
  const page = await prepareHostEns(f.request, (request) => hostEnsName(request, async () => ({ kind: "none" })));
  assert(page.state === "ready");
  const begun = 1_800_000_000, running = await mirror(f.at("state/wizard/ens-mirror"), page.admissionFile, f.trust, account.provider, () => begun);
  assert.equal((await running.publish()).state, "published");
  const [ipns] = account.keys.values();

  const issuer = await readWeb2HostIssuerPublic(f.at("keys/issuer"));
  const policy = { installationId, origin, ingress: { hnsRedirect: leaf }, ensMirrorAdmissionSha256: hash(await readFile(page.admissionFile)) };
  const sign = async (body: object, more: object = {}) => {
    await withIssuerKey(f.at("keys/issuer"), issuer, async (key) =>
      put(f.at("state/service/service-secrets/backend.json"), { bindingPolicy: signRecord(body, issuer.trust, key), ...more }));
  };
  await sign(policy);
  await put(f.at("state/wizard/web2-wizard-original.json"), { schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  await put(join(opened, "setup/public/identities.json"), { hostname });
  for (const root of ["state", "keys"]) await cp(f.at(root), join(opened, root), { recursive: true });
  await run("chmod", ["-R", "go-rwx", opened]);
  for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys", "setup/public"])
    await mkdir(f.at("new/" + path), { recursive: true, mode: 0o700 });
  return { f, account, opened, leaf, ipns: ipns!, begun, policy, sign, page, put };
}

test("both names come back with their old keys, and both answer", { timeout: 120_000 }, async (t) => {
  const { f, account, opened, leaf, ipns, begun, page } = await lostSite(t);
  const names = await copiedNames(opened);
  const label = "pirate-" + installationId;
  assert.deepEqual(names, { hns: { name: HNS, folder: "redirects/" + HNS },
    ens: { ensName: ENS, ensKey: { label, ipns }, ensRpcUrl: "https://ethereum-rpc.publicnode.com", publishedRootCid: f.rootCid } });
  await placeCommunityReturn({ opened, copySha256: "a".repeat(64), state: f.at("new/state"), keys: f.at("new/keys"), setup: f.at("new/setup") });
  const hns = await returnedRedirect(f.at("new/keys"), names.hns!, serverIpv4);
  await rm(opened, { recursive: true });
  assert.equal(hns.newKey, false);
  assert.deepEqual(hns.redirect.records, [`${HNS}. A ${serverIpv4}`, `_443._tcp.${HNS}. TLSA 3 1 1 ${leaf.allowedSpkiSha256[0]}`]);

  // Setup takes them without a line in the choices file and offers the owner neither.
  const returned = { names: { hns, ens: names.ens } }, first = await setup(f.at("run"), returned);
  assert.deepEqual([first.offered, first.redirect, "redirect" in first.identities], [[], hns.redirect, false]);
  const { publishedRootCid: _, ...choice } = names.ens!;
  assert.deepEqual(first.choice, choice);

  // The new page is signed for the old key alone.
  await mkdir(f.at("new/keys/ens"), { mode: 0o700 });
  const next = await prepareHostEns({ ...f.request, ...first.choice, issuerDir: f.at("new/keys/issuer"), directory: f.at("new/keys/ens") },
    (request) => hostEnsName(request, async () => ({ kind: "ipns", ipns })));
  assert(next.state === "ready");
  const admissionSha256 = hash(await readFile(next.admissionFile));
  const ensMirror = await hostEnsMirror({ mirrors: [next.rootCid], admissionFile: next.admissionFile, admissionSha256, trust: f.trust,
    installationId, origin, communityId, sourceHead });
  assert.deepEqual([ensMirror!.expectedIpns, ensMirror!.keyLabel, ensMirror!.allowCreate], [ipns, label, false]);
  const { said } = await setup(f.at("run"), returned, { review: { ensMirror } });
  assert.deepEqual([said.hns, said.ens, said.hnsRecords], [HNS, ENS, hns.redirect.records]);
  assert.match(said.next, /leave the TLSA record as it is.*is then renewed by itself/);

  // The .eth name: nobody presses anything, and the old key renews the page a day later.
  let now = begun + 3 * DAY;
  const site = await mirror(f.at("new/state/wizard/ens-mirror"), next.admissionFile, f.trust, account.provider, () => now);
  const renewal = await site.setup.renewIfDue();
  assert.deepEqual([renewal.outcome, "ipns" in renewal && renewal.ipns], ["renewed", ipns]);
  now += 60;
  const again = await site.publish();
  assert.equal("ipns" in again && again.ipns, ipns);
  assert.deepEqual([[...account.keys], account.renewed], [[[label, ipns]], [ipns]], "Filebase still has one key");

  // The Handshake name: the listener of the site answers with the key in the old TLSA record.
  const ingress = await ingressFixture();
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
  try {
    const { tls } = hns.redirect;
    edge = await startPublicIngress({ ...ingress.ingress, hnsRedirect: tls }, ingress.lease, () => ingress.lease.assertHeld());
    await ingress.ready();
    let seen = "";
    const answer = await ingress.call("/", { servername: HNS, ca: await readFile(tls.tlsCertFile), minVersion: "TLSv1.3",
      headers: { Host: `${HNS}:${ingress.ingress.httpsPort}` },
      checkServerIdentity(_host, peer) {
        seen = createHash("sha256").update(new X509Certificate(peer.raw).publicKey.export({ type: "spki", format: "der" })).digest("hex");
        return undefined;
      } });
    assert.deepEqual([answer.status, answer.headers.location, seen], [302, ingress.ingress.origin + "/", leaf.allowedSpkiSha256[0]]);
  } finally {
    try { await edge?.stop(); } finally { await ingress.close(); }
  }
  assert.equal(page.rootCid, next.rootCid);
});

test("a name that would be missing, or needs a new record, is said before anybody signs", async (t) => {
  const { f, opened, leaf, ipns, policy, sign, page } = await lostSite(t), names = await copiedNames(opened);
  const hns = { name: HNS, newKey: false, redirect: { tls: leaf, records: ["r"] } }, returned = { names: { hns, ens: names.ens } };
  const admissionFile = "/k/admission.json", review = { ensMirror: { ens: ENS, rootCid: f.rootCid, admissionFile } };

  // The choices file says something else.
  const other = await setup(f.at("run"), returned, { choices: { ensName: "other-test.eth" }, review: { ensMirror: { ens: "other-test.eth", rootCid: "r" } } });
  assert.deepEqual([other.error, other.old, other.now], ["return_name_missing", ENS, "other-test.eth"]);
  assert.match(other.next, new RegExp(`had the \\.eth name ${ENS}, and the new site would not have it`));
  assert.equal((await setup(f.at("run"), returned, { review: {} })).error, "return_name_missing");
  const unknown = { names: { hns: null, ens: { ensName: null } } };
  assert.match((await setup(f.at("run"), unknown, { review: {} })).next, /does not say which/);
  assert.equal((await setup(f.at("run"), unknown, { choices: { ensName: ENS }, review })).said.ens, ENS);
  // The name was published after the copy was made. Its key is not in the copy.
  const later = await setup(f.at("run"), { names: { hns: null, ens: { ensName: ENS } } }, { ens: { state: "key_not_named", ensName: ENS, ipns } });
  assert.deepEqual([later.error, later.ipns], ["ens_key_not_named", ipns]);
  assert.match(later.next, new RegExp("ensKey.*pirate-" + installationId));

  // A page of another release is a new one, and the renewal does not take it by itself.
  const newer = await setup(f.at("run"), returned, { review: { ensMirror: { ...review.ensMirror, rootCid: "another" } } });
  assert.match(newer.said.next, /publishes it once in the Wizard/);

  // Without the old key, or with one that does not fit, the name needs a new record, and setup says so.
  const pair = (file: string) => join(opened, `keys/redirects/${HNS}`, file), key = await readFile(pair("leaf.key")), pem = await readFile(pair("leaf.pem"));
  await mkdir(f.at("other-leaf"), { mode: 0o700 });
  await createRedirectLeaf(f.at("other-leaf"), HNS);
  for (const [file, whole, texts] of [["leaf.key", key, [await readFile(f.at("other-leaf/leaf.key")), key.subarray(0, 90), ""]],
    ["leaf.pem", pem, [pem.subarray(0, 90)]]] as const) {
    for (const text of texts) {
      await writeFile(pair(file), text);
      assert.deepEqual((await copiedNames(opened)).hns, { name: HNS, folder: null }, file);
    }
    await writeFile(pair(file), whole);
  }
  assert.deepEqual((await copiedNames(opened)).hns, names.hns);
  await writeFile(pair("leaf.key"), key.subarray(0, 90));
  const without = (await copiedNames(opened)).hns!;
  assert.deepEqual(without, { name: HNS, folder: null }, "the unused certificate is not taken for it");
  await placeCommunityReturn({ opened, copySha256: "a".repeat(64), state: f.at("new/state"), keys: f.at("new/keys"), setup: f.at("new/setup") });
  const made = await returnedRedirect(f.at("new/keys"), without, serverIpv4);
  assert.equal(made.newKey, true);
  assert.notDeepEqual(made.redirect.tls.allowedSpkiSha256, leaf.allowedSpkiSha256);
  assert.match((await setup(f.at("run"), { names: { hns: made, ens: null } }, { review: {} })).said.next, /publish the new TLSA record/);

  // A name that is added to a return meets the same check of the ports.
  assert.equal((await setup(f.at("run"), { names: { hns: null, ens: null } }, { choices: { hnsHostname: HNS }, low: true })).error, "hns_unprivileged_ports_required");

  // A policy from before 22 December does not name the digest, only the service's own file does.
  const older = { installationId, origin, ingress: {} }, file = "state/service/service-secrets/backend.json";
  for (const [ensMirrorAdmissionFile, ens] of [[page.admissionFile, names.ens],
    ["/srv/elsewhere/admission.json", { ensName: ENS, publishedRootCid: f.rootCid }]] as const) {
    await sign(older, { ensMirrorAdmissionFile });
    await cp(f.at(file), join(opened, file));
    assert.deepEqual((await copiedNames(opened)).ens, ens, ensMirrorAdmissionFile);
  }

  // The operator signed the file and put it where the setup guide says.
  await cp(join(opened, "keys", page.admissionFile.slice(f.at("keys/").length)), join(opened, "keys/ens/admission.json"));
  await rm(join(opened, "keys", page.admissionFile.slice(f.at("keys/").length)));
  for (const [body, more] of [[policy, {}], [older, { ensMirrorAdmissionFile: "/srv/keys/ens/admission.json" }]] as const) {
    await sign(body, more);
    await cp(f.at(file), join(opened, file));
    assert.deepEqual((await copiedNames(opened)).ens, names.ens);
  }

  // A site without names stays without, and only what its own host signed counts.
  const backend = "state/service/service-secrets/backend.json";
  await sign({ installationId, origin, ingress: {} });
  await cp(f.at(backend), join(opened, backend));
  assert.deepEqual(await copiedNames(opened), { hns: null, ens: null });
  const saved = JSON.parse(await readFile(join(opened, backend), "utf8"));
  await writeFile(join(opened, backend), JSON.stringify({ bindingPolicy: { ...saved.bindingPolicy, body: policy } }));
  await assert.rejects(copiedNames(opened), /record_signature_invalid/);
  await rm(join(opened, backend));
  await assert.rejects(copiedNames(opened), /community_return_copy_incomplete/);
});

// The older two-name case has no installed policy. A real first Publish pins
// the creation admission. Return must prove its one change, never mint a new
// approval from a matching root, a different publisher or an unsettled write.
const returns = ["created", "explicit", "custody", "archive", "pending", "rpc", "missing key", "second return",
  "old digest", "new digest", "old signature", "conflict", "label", "new archive", "published receipt"] as const;

const upgrades = ["two returns", "key missing", "lost switch", "third target", "damaged A", "changed custody",
  "unconfirmed A", "missing signed policy", "different receipt", "unlisted A", "explicit A"] as const;

async function returnPublished(t: TestContext, change: typeof returns[number], upgrade?: typeof upgrades[number]) {
  const { at, request, trust, rootCid, files, packer } = await ensHost(t);
  const label = "pirate-" + installationId, explicit = change === "explicit";
  const provider = syntheticProvider(rootCid, rootCid, label, !explicit);
  const { calls, fetcher, dropReply, fault } = provider;
  const selection = { communityId, origin }, opened = at("opened");
  const put = async (file: string, value: unknown) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  };
  async function sign<T>(body: T) {
    let record!: SignedRecord<T>;
    await withIssuerKey(request.issuerDir, await readWeb2HostIssuerPublic(request.issuerDir),
      async key => { record = signRecord(body, trust, key); });
    return record;
  }
  const bootstrap = { schema: "pirate.linux-web2-bootstrap-release/1", root: request.release, sourceHead, files,
    artifactDigest: "0x" + canonicalDigest(files), sourceHashes: {}, sourceDigest: "0x" + canonicalDigest({}) };
  const custody = { publisher: "0x" + "1".repeat(40), keyReference: "publisher", generation: 1 };
  const bytesB = "second archive", b = CID.createV1(0x70, digest(0x12, Buffer.from(hash(bytesB), "hex"))).toString();
  const policy = async (admissionFile: string, round: number) => sign({
    schema: "pirate.web2-runtime-binding-policy/1", installationId, origin, generation: 1,
    publisherCustody: round && change === "custody" ? { ...custody, generation: 2 } : custody,
    hostFingerprint: String(round + 1).repeat(64), bindingDirectory: at("state/plans"),
    bootstrapArtifactDigest: bootstrap.artifactDigest, bootstrapSourceDigest: bootstrap.sourceDigest,
    graph: { installationId, durableScope: "e".repeat(64), applicationBindings: [
      { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) }] },
    ensMirrorAdmissionSha256: hash(await readFile(admissionFile)),
  } as unknown as Web2RuntimeBindingPolicy);
  const page = await prepareHostEns({ ...request, ...(explicit ? { ensKey: { label, ipns: providerKey } } : {}) },
    input => hostEnsName(input, async () => ({ kind: "none" })));
  assert(page.state === "ready");
  let old = await policy(page.admissionFile, 0);
  const self = await processIdentity(process.pid);
  assert(self);
  let now = 1_800_000_000, connected = true;
  async function open(signed: typeof old, admissionFile: string, phase: string, nextPage = false) {
    await mkdir(at(phase), { mode: 0o700 });
    const lease = await acquireOperation(at(phase), phase, installationId, {}, self!.pidNamespace);
    const tick = Promise.withResolvers<EnsMirrorRenewalTickResult>();
    const mirror = await openInstalledCommunityEnsMirror(at("state/wizard"), { policy: signed, trust, lease }, {
      admissionFile, canonicalIngress: { port: 443, caFile: at("unused") }, fetcher, clock: () => now,
      renewal: { onTick: tick.resolve }, clientBootstrapTransport: async () => Response.json({
        schema: "pirate.community-client-config/1", canonicalOrigin: origin, communityId, mirrors: extractConfiguredMirrors(signed.body.graph) }),
    }, {
      status: async () => connected ? { generation: 1, savedAt: now, check: { checkedAt: now },
        observation: { outcome: "ok", checkedAt: now } } : null,
      async useToken(use) { assert(connected); return use("synthetic-token"); },
    });
    assert(mirror);
    return { ...mirror, tick: tick.promise, publish: (confirmPublish = true) => mirror.setup.act("ens-publish", {
      confirmPublish, expectedEns: ENS, expectedRootCid: nextPage ? b : rootCid, expectedCarSha256: hash(nextPage ? bytesB : "invented archive"),
    }, selection) };
  }
  await put(at("state/wizard/web2-wizard-original.json"), { schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  const first = await open(old, page.admissionFile, "first");
  assert.equal((await first.publish()).state, "published");
  assert.equal(calls.filter(call => call === "key/gen").length, explicit ? 0 : 1);
  if (change === "pending" || upgrade === "unconfirmed A") {
    dropReply();
    assert.equal((await first.publish()).state, "unavailable");
  }
  await first.close();
  const journal = () => readFile(at("state/wizard/ens-mirror/web2-ens-mirror-original.json"), "utf8");
  await mkdir(at("state/data/db"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(at("state/data/db/community.sqlite"));
  db.exec("CREATE TABLE application_identity(id INTEGER); CREATE TABLE native_application_original(singleton INTEGER,original_digest TEXT,original_json TEXT)");
  db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run("d".repeat(64),
    JSON.stringify({ record: { body: { draft: { enrollment: { communityId } } } } }));
  db.close();
  if (upgrade) {
    // The installed site moved to B without changing its page. The original
    // issuer records and both archives have to survive the loss of that site.
    const signedA = await sign(bootstrap);
    if (upgrade !== "missing signed policy") await put(at("keys/signed/binding-policy.json"), old);
    await put(at("keys/signed/bootstrap.json"), signedA);
    const headB = "b".repeat(40), packB = packer.replace(rootCid, b).replace(hash("invented archive"), hash(bytesB))
      .replace("invented archive", bytesB);
    const inventory = JSON.stringify({ version: "2.0.0", sourceCommit: headB });
    await writeFile(at("release/listener/pack-listener.mjs"), packB);
    await writeFile(at("release/listener/inventory.json"), inventory);
    const filesB = { "listener/pack-listener.mjs": hash(packB), "listener/inventory.json": hash(inventory) };
    const release = { ...bootstrap, files: filesB, artifactDigest: "0x" + canonicalDigest(filesB), sourceHead: headB };
    await put(request.bootstrap, release);
    old = await sign({ ...old.body, generation: 2, bootstrapArtifactDigest: release.artifactDigest });
    let file = page.admissionFile;
    provider.nextArchive(b);
    for (let round = 1; round <= (upgrade === "two returns" ? 2 : 1); round++) {
      if (round === 1) await put(at("opened/setup/public/identities.json"), { hostname, communityId });
      else {
        await mkdir(opened, { mode: 0o700 });
        await rename(at("setup"), join(opened, "setup"));
        // No evidence from an older placement may be needed on the next one.
        await rm(at("state/returned"), { recursive: true });
      }
      const original = at("state/wizard/ens-mirror/web2-ens-mirror-original.json");
      if (upgrade === "different receipt") {
        const changed = JSON.parse(await journal());
        changed.published.carSha256 = "f".repeat(64);
        await put(original, changed);
      }
      const before = await journal();
      calls.length = 0;
      await put(at("state/service/service-secrets/backend.json"), { bindingPolicy: old, ensMirrorAdmissionFile: file });
      await put(at("state/service/web2-local-installation.json"), { release: await sign(release) });
      for (const root of ["keys", "state"]) await rename(at(root), join(opened, root));
      const names = await copiedNames(opened);
      const { choice } = await setup(at("run"), { names });
      assert.deepEqual(choice.ensKey, { label, ipns: providerKey });
      for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys", "setup/public"])
        await mkdir(at(path), { recursive: true, mode: 0o700 });
      await placeCommunityReturn({ opened, copySha256: String(round).repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") });
      await rm(opened, { recursive: true });
      await mkdir(request.directory, { mode: 0o700 });
      if (upgrade === "damaged A") {
        const folder = dirname(page.admissionFile).split("/").at(-1)!;
        await writeFile(at("state/returned/keys/ens/" + folder + "/page/car/site.car"), "changed");
      }
      const next = await prepareHostEns({ ...request, ...choice }, input => hostEnsName(input, async () => ({ kind: "ipns", ipns: providerKey })));
      assert(next.state === "ready" && next.rootCid === b);
      file = next.admissionFile;
      const admissionSha256 = hash(await readFile(file));
      const returning = { state: at("state"), keys: at("keys"), bootstrap: release,
        durableScope: old.body.graph.durableScope, publisherCustody: custody };
      const reviewed = await hostEnsMirror({ mirrors: [b], admissionFile: file, admissionSha256, trust,
        installationId, origin, communityId, sourceHead: headB, ...{ returning } });
      assert(reviewed);
      const mirrors: string[] = upgrade === "unlisted A" ? [b] : reviewed.mirrors;
      const current = await sign({ ...old.body, generation: 1, hostFingerprint: String(round + 1).repeat(64),
        publisherCustody: upgrade === "changed custody" ? { ...custody, generation: 2 } : custody,
        graph: { ...old.body.graph, applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(mirrors) }] },
        ensMirrorAdmissionSha256: admissionSha256,
        ...("previous" in reviewed ? { ensPrevious: reviewed.previous } : {}) } as Web2RuntimeBindingPolicy);
      await put(at("keys/signed/binding-policy.json"), current);
      await put(at("keys/signed/bootstrap.json"), await sign(release));
      await put(at("provision.json"), { bindingPolicyBody: current.body, bootstrapBody: release, ensMirrorAdmissionFile: file });
      const permit = () => permitHostReturn({ state: at("state"), plans: at("state/plans"), issuerDir: request.issuerDir, provision: at("provision.json") });
      await permit();
      await permit();
      assert.equal(await journal(), before);
      assert.deepEqual(calls, []);
      fault.missingKey = upgrade === "key missing";
      now += DAY * 3;
      connected = false;
      const site = await open(current, file, "returned-" + round, true);
      assert.equal((await site.setup.read(selection)).storageReady, false);
      connected = true;
      await site.setup.act("ens-refresh", {}, selection);
      await assert.rejects(site.publish(false), /confirmation_required/);
      site.start();
      const renewal = await site.tick;
      await site.close();
      if (!["two returns", "lost switch", "third target", "explicit A"].includes(upgrade)) {
        assert.notEqual(renewal.outcome, "renewed");
        const again = await open(current, file, "held", true);
        const result = await again.publish().catch((e: Error) => e.message);
        await again.close();
        assert(typeof result === "string" ? /ens_mirror_/.test(result) : result.state === "unavailable");
        assert.deepEqual(calls, upgrade === "key missing" ? ["key/list", "key/list"] : []);
        if (upgrade !== "key missing") assert.equal(await journal(), before);
        return;
      }
      assert.equal(renewal.outcome, "renewed", JSON.stringify(renewal));
      assert.deepEqual(new Set(mirrors), new Set([rootCid, b]));
      assert.equal(provider.target(), "/ipfs/" + rootCid);
      assert.equal(JSON.parse(await journal()).publicationPin, JSON.parse(before).publicationPin);
      assert.deepEqual(calls.filter(call => call === "name/publish" || call === "key/gen"), ["name/publish"]);
      old = current;
    }
    if (upgrade === "third target") fault.targetOnImport = CID.createV1(0x70, digest(0x12, Buffer.from(hash("other"), "hex"))).toString();
    if (upgrade === "lost switch") dropReply();
    const owner = await open(old, file, "owner", true);
    const result = await owner.publish();
    await owner.close();
    const success = upgrade === "two returns" || upgrade === "explicit A";
    assert.equal(result.state, success ? "published" : "unavailable");
    const writes = () => calls.filter(call => call === "name/publish" || call === "key/gen").length;
    const count = upgrade === "third target" ? 1 : 2;
    assert.equal(writes(), count);
    const saved = JSON.parse(await journal());
    assert.equal(saved.published.rootCid, success ? b : rootCid);
    if (upgrade === "lost switch") assert(saved.transition.pending);
    now += 3 * DAY;
    const restart = await open(old, file, "restart", true);
    const tick = await restart.setup.renewIfDue();
    await restart.close();
    assert.equal(tick.outcome, success ? "renewed" : "skipped");
    assert.equal(writes(), count + Number(success));
    assert.equal(provider.target(), "/ipfs/" + (fault.targetOnImport || b));
    return;
  }
  let file = page.admissionFile;
  for (let round = 1; round <= (change === "second return" ? 2 : 1); round++) {
    if (round === 2) {
      await mkdir(opened, { mode: 0o700 });
      await rename(at("setup"), join(opened, "setup"));
    }
    if (change === "conflict" || change === "published receipt") {
      const prior = JSON.parse(await journal());
      if (change === "conflict") prior.targetConflict = true;
      else prior.published.carSha256 = "f".repeat(64);
      await put(at("state/wizard/ens-mirror/web2-ens-mirror-original.json"), prior);
    }
    const before = await journal(), saved = JSON.parse(before);
    assert(saved.publicationPin);
    if (!explicit) assert.equal(saved.createdIpns, providerKey);
    if (change === "pending") assert(saved.pendingWrite);
    calls.length = 0;
    if (change === "old digest") {
      // Valid signature and identical body, but these bytes never pinned the publication.
      await writeFile(file, (await readFile(file, "utf8")) + " ");
      old = await policy(file, 0);
    }
    if (change === "old signature") old.signature = "A".repeat(86);
    await put(at("state/service/service-secrets/backend.json"), { bindingPolicy: old, ensMirrorAdmissionFile: file });
    await put(at("state/service/web2-local-installation.json"), { release: await sign(bootstrap) });
    if (round === 1) await put(at("opened/setup/public/identities.json"), { hostname, communityId });
    for (const root of ["keys", "state"]) await rename(at(root), join(opened, root));
    if (change === "old signature") {
      await assert.rejects(copiedNames(opened), /record_signature_invalid/);
      return;
    }
    const names = await copiedNames(opened);
    const { choice } = await setup(at("run"), { names });
    assert.deepEqual(choice.ensKey, { label, ipns: providerKey });
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys", "setup/public"])
      await mkdir(at(path), { recursive: true, mode: 0o700 });
    await placeCommunityReturn({ opened, copySha256: String(round).repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") });
    await rm(opened, { recursive: true });
    assert.equal(await journal(), before);
    await mkdir(request.directory, { mode: 0o700 });
    if (change === "label") choice.ensKey.label = "other-label";
    const next = await prepareHostEns({ ...request, ...choice, ...(change === "rpc" ? { ensRpcUrl: "https://other.example" } : {}) },
      input => hostEnsName(input, async () => ({ kind: "ipns", ipns: providerKey })));
    assert(next.state === "ready");
    if (change === "new digest") await writeFile(next.admissionFile, (await readFile(next.admissionFile, "utf8")) + " ");
    const current = await policy(next.admissionFile, round);
    assert.equal(current.body.ensMirrorAdmissionSha256 === old.body.ensMirrorAdmissionSha256, explicit || round === 2);
    const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile: next.admissionFile, optional: false, trust,
      installationId, canonicalOrigin: origin, expectedSha256: current.body.ensMirrorAdmissionSha256 });
    assert(admission && !admission.ensConfig.allowCreate && admission.ensConfig.expectedIpns === providerKey);
    if (change === "new archive") await writeFile(admission.carFile, "changed");
    if (change === "archive") await writeFile(join(at("state/returned/keys/ens"), dirname(page.admissionFile).split("/").at(-1)!,
      "page/car/site.car"), "changed");
    await put(at("keys/signed/binding-policy.json"), current);
    await put(at("keys/signed/bootstrap.json"), await sign(bootstrap));
    await put(at("provision.json"), { bindingPolicyBody: current.body, bootstrapBody: bootstrap, ensMirrorAdmissionFile: next.admissionFile });
    const permit = () => permitHostReturn({ state: at("state"), plans: at("state/plans"), issuerDir: request.issuerDir, provision: at("provision.json") });
    await permit();
    const placed = await journal();
    await permit();
    assert.equal(await journal(), placed);
    assert.deepEqual(calls, []);
    fault.missingKey = change === "missing key";
    connected = false;
    now += 3 * DAY;
    const site = await open(current, next.admissionFile, "returned-" + round);
    assert.equal((await site.setup.read(selection)).storageReady, false);
    connected = true;
    assert.deepEqual(await site.setup.act("ens-refresh", {}, selection), { action: "ens-refresh", state: "refreshed", storageReady: true });
    assert.deepEqual(calls, []);
    site.start();
    const renewal = await site.tick;
    await site.close();
    const again = await open(current, next.admissionFile, "reopened-" + round);
    const publish = await again.publish().catch((error: Error) => error.message);
    await again.close();
    if (change === "missing key") {
      assert.equal(renewal.outcome === "failed" && renewal.errorCode, "ens_mirror_ipns_key_missing");
      assert.deepEqual(publish, { action: "ens-publish", state: "unavailable", errorCode: "ens_mirror_ipns_key_missing" });
      assert.deepEqual(calls, ["key/list", "key/list"]);
      return;
    }
    if (change !== "created" && change !== "second return" && !explicit) {
      assert.equal(await journal(), before);
      assert.deepEqual(calls, []);
      if (change === "conflict") {
        assert.deepEqual(renewal, { outcome: "skipped", reason: "ens_mirror_write_unconfirmed_check_provider" });
        assert.equal(publish, "ens_mirror_write_unconfirmed_check_provider");
        return;
      }
      if (change === "published receipt") assert.deepEqual(renewal, { outcome: "skipped", reason: "receipt_mismatch" });
      else assert.deepEqual(renewal, { outcome: "skipped", reason: "admission_invalid" });
      assert.equal(publish, "ens_mirror_verify_published_admission");
      return;
    }
    assert.deepEqual([renewal.outcome === "renewed" ? renewal.ipns : renewal,
      typeof publish === "string" || !("ipns" in publish) ? publish : publish.ipns], [providerKey, providerKey]);
    assert.deepEqual(calls.filter(call => call === "name/publish" || call === "key/gen"), ["name/publish", "name/publish"]);
    const identity = canonicalDigest({ trust, installationId, origin, publisherCustody: custody });
    const pin = canonicalDigest({ identity, ensMirrorAdmissionSha256: current.body.ensMirrorAdmissionSha256, ipns: providerKey });
    assert.equal(JSON.parse(await journal()).publicationPin, pin);
    if (explicit || round === 2) assert.equal(placed, before);
    else assert.deepEqual(JSON.parse(placed), { ...saved, revision: saved.revision + 1, publicationPin: pin });
    old = current;
    file = next.admissionFile;
  }
}

for (const change of returns)
  test("installed ENS same-release return with " + change, t => returnPublished(t, change));


for (const upgrade of upgrades)
  test("installed ENS page return after site upgrade with " + upgrade, t => returnPublished(t, upgrade === "explicit A" ? "explicit" : "created", upgrade));
