// A first installation can carry an ENS mirror from day one. Ways it can fail:
// 1. Setup drops the admission path or the mirror list, or invents either one.
// 2. A list the running site would refuse is signed, or an admission for another
//    host, community or archive passes, so daily renewal never starts.
// 3. An unsafe admission file is found only after the host has signed.
// 4. The reviewer cannot see which IPNS key this host would publish to.
// 5. Reusing an IPNS key creates another one or needs an Ethereum call.
// Every name, key, token and archive here is invented. Nothing uses a network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { sha256 } from "multiformats/hashes/sha2";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { hash } from "../deploy/linux/backend-state.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { issueWeb2EnsMirrorAdmission } from "../deploy/linux/web2-ens-mirror-admission-issuer.ts";
import { openProductionWeb2EnsMirror } from "../deploy/linux/web2-ens-mirror.ts";
import { runHostCompose } from "../deploy/linux/web2-host-compose-cli.ts";
import { initWeb2HostIssuer } from "../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createRedirectLeaf, redirectRecords } from "../deploy/linux/web2-host-keys.ts";
import type { Web2HostProvisionConfig } from "../deploy/linux/web2-host-provision.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { extractConfiguredMirrors } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";

const run = promisify(execFile), program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const hostname = "a.community.example", origin = "https://" + hostname, installationId = "a-community-example";
const ens = "community-test.eth", keyLabel = "rehearsal-listener", rpcUrl = "https://ens-rpc.example";
const cid = async (text: string) => CID.createV1(0x70, await sha256.digest(new TextEncoder().encode(text))).toString();
const ipns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(7)]))).toString(base36);

async function root(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "ens-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

async function site(t: TestContext) {
  const base = await root(t), at = (path: string) => join(base, path);
  for (const name of ["public", "state/inputs", "state/plans", "state/wizard", "keys/roles", "keys/ens", "tools", "bin"])
    await mkdir(at(name), { recursive: true, mode: 0o700 });
  await chmod(at("keys"), 0o700);
  const identities = await createHostIdentities({ record: at("public"), inputs: at("state/inputs"), roles: at("keys/roles"),
    hostname, communityKey: h("a") });
  const issuer = await initWeb2HostIssuer({ issuerDir: at("keys/issuer"), keyId: "host", excludeRoots: [at("state")] });
  for (const name of ["docker", "caddy", "ca"]) await writeFile(at("bin/" + name), name);
  const put = async (path: string, value: unknown) => {
    const text = JSON.stringify(value);
    await writeFile(at(path), text, { mode: 0o600 });
    return hash(text);
  };
  const bootstrap = { schema: "pirate.linux-web2-bootstrap-release/1", root: at("release"), sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40), files: Object.fromEntries(["application.mjs", "source/services/community-application.ts"].map(n => [n, hash(n)])),
    artifactDigest: h("1"), sourceDigest: h("2"), imageId: "sha256:" + "3".repeat(64) };
  await put("bootstrap.json", bootstrap);
  const facts = {
    schema: "pirate.web2-host-facts/1", installationId, hostname, serverIpv4: "203.0.113.10", serviceUser: "pirate", features: [],
    paths: { state: at("state"), plans: at("state/plans"), keys: at("keys"), runtime: "/run/pirate-test", issuer: at("keys/issuer"),
      signed: at("keys/signed"), systemd: "/etc/systemd/system", canonicalCa: at("bin/ca"), caddy: at("bin/caddy"),
      docker: at("bin/docker"), dockerSocket: "/run/docker.sock", tools: at("tools") },
    ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
    containerName: "pirate-a", network: "n".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
  };
  const services = await hostServicesFixture(identities.communityId, []);
  let runs = 0;
  /** The packaged command that setup runs, with its real files. */
  const compose = async (moreServices: object = {}, moreFacts: object = {}) => {
    const output = at("public/host-" + ++runs);
    const servicesSha256 = await put("services.json", { ...services, ...moreServices });
    // Setup measures the file just before this command, as in the last test below.
    const named = (moreFacts as { ensMirrorAdmissionFile?: string }).ensMirrorAdmissionFile;
    const measured = named && await readFile(named).then(hash, () => h("0").slice(2));
    await put("request.json", { facts: { ...facts, ...(measured ? { ensMirrorAdmissionSha256: measured } : {}), ...moreFacts }, services: at("services.json"), servicesSha256,
      identities: at("public/identities.json"), issuer: { issuerDigest: issuer.issuerDigest, trust: issuer.trust },
      bootstrap: at("bootstrap.json"), output });
    const { review } = await runHostCompose("compose", at("request.json")) as { review: Record<string, unknown> };
    return { review, provision: JSON.parse(await readFile(join(output, "provision.json"), "utf8")) as Web2HostProvisionConfig };
  };
  const rootCid = await cid("checked listener"), car = "invented archive";
  await writeFile(at("keys/ens/site.car"), car, { mode: 0o600 });
  /** The stock issuer signs it on the host, as the operator does at awaiting_services. */
  const admit = async (name: string, change: { community?: string; installationId?: string } = {}) => {
    const receipt = { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin,
      expectedCommunityId: change.community ?? identities.communityId, sourceCommit: "c".repeat(40), rootCid,
      carSha256: createHash("sha256").update(car).digest("hex"), releaseManifestSha256: "d".repeat(64) };
    await put("receipt.json", receipt);
    await issueWeb2EnsMirrorAdmission({ issuerDir: at("keys/issuer"), installationId: change.installationId ?? installationId,
      canonicalOrigin: origin, receiptFile: at("receipt.json"), carFile: at("keys/ens/site.car"),
      ensConfig: { rpcUrl, keyLabel, expectedIpns: ipns, allowCreate: false }, outFile: at("keys/ens/" + name) });
    return at("keys/ens/" + name);
  };
  return { at, compose, admit, issuer, identities, rootCid, bootstrap };
}

test("setup takes an optional absolute admission path and hands exactly that to the composer", async t => {
  const base = await root(t), file = join(base, "choices.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10",
    shipment: { directory: base, sha256: "0".repeat(64) }, features: [] };
  const facts = async (change: object) => {
    await writeFile(file, JSON.stringify({ ...chosen, ...change }));
    return JSON.parse((await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
try:
    setup = m.Setup(m.Host(), m.load_choices(sys.argv[2]))
    setup.done = {"verify": {"release": "/r", "plans": "/s/plans"}, "caddy": "/c", "tools": "/t", "engine": {"daemonId": "E"},
                  "measure": {"network": "n", "config": {}}}
    setup.place(setup.done["verify"])
    print(json.dumps(setup.facts()))
except m.Stop as stop: print(json.dumps(stop.report))
`, program, file])).stdout) as Record<string, unknown>;
  };
  const plain = await facts({}), path = "/srv/keys/ens/admission.json";
  assert.equal(plain.schema, "pirate.web2-host-facts/1");
  assert(!("ensMirrorAdmissionFile" in plain));
  assert.deepEqual(await facts({ ensMirrorAdmissionFile: path }), { ...plain, ensMirrorAdmissionFile: path });
  for (const bad of ["relative.json", "/srv/../etc/x", "/srv/x/", "/srv/\n", "/" + "a".repeat(1024), "", null, { path }])
    assert.deepEqual(await facts({ ensMirrorAdmissionFile: bad }), { error: "choices_path_invalid" }, JSON.stringify(bad));
});

test("the mirror list and the signed admission reach the host file, and unusable ones are refused before signing", async t => {
  const { at, compose, admit, issuer, identities, rootCid, bootstrap } = await site(t);
  const older = await cid("older"), mirrors = [older, rootCid];
  const bindings = (file: Web2HostProvisionConfig) => file.bindingPolicyBody.graph.applicationBindings;
  const plain = await compose();
  assert(!("ensMirrorAdmissionFile" in plain.provision) && !("ensMirror" in plain.review));
  assert(!bindings(plain.provision).some(b => b.name === "COMMUNITY_MIRRORS_JSON"));

  const ensMirrorAdmissionFile = await admit("admission.json");
  const { provision, review } = await compose({ mirrors }, { ensMirrorAdmissionFile });
  assert.equal(provision.ensMirrorAdmissionFile, ensMirrorAdmissionFile);
  assert.deepEqual(extractConfiguredMirrors(provision.bindingPolicyBody.graph), mirrors);
  // The signed policy names the exact file, so the commitment covers it.
  assert.equal(provision.bindingPolicyBody.ensMirrorAdmissionSha256, hash(await readFile(ensMirrorAdmissionFile)));
  assert(!("ensMirrorAdmissionSha256" in plain.provision.bindingPolicyBody));
  await assert.rejects(compose({ mirrors }, { ensMirrorAdmissionFile, ensMirrorAdmissionSha256: undefined }), /admission_digest_required/);
  await assert.rejects(compose({ mirrors }, { ensMirrorAdmissionFile, ensMirrorAdmissionSha256: "0".repeat(64) }), /admission_digest_mismatch/);
  assert.deepEqual(bindings(provision).slice(0, -1), bindings(plain.provision));
  // The reviewer sees which key this host would publish to.
  assert.deepEqual(review.ensMirror, { mirrors, admissionFile: ensMirrorAdmissionFile,
    admissionSha256: hash(await readFile(ensMirrorAdmissionFile)), rootCid, keyLabel, expectedIpns: ipns, allowCreate: false });
  // Without an admission the list alone is accepted, for one added later.
  assert.deepEqual((await compose({ mirrors })).review.ensMirror, { mirrors });

  // The service's own check accepts the configuration that provisioning writes.
  const key = await readFile(at("keys/issuer/issuer-ed25519.pkcs8.der")), p = provision;
  await validateProductionWeb2BootstrapConfiguration({
    schema: "pirate.production-web2-bootstrap/1", installationId, controlDirectory: p.directories.controlDirectory,
    bootstrap: signRecord(bootstrap, issuer.trust, key), trust: p.trust, bindingPolicy: signRecord(p.bindingPolicyBody, issuer.trust, key),
    keyAuthenticationFile: p.keyAuthenticationFile, keyAgent: { socket: p.keyAgentSocket, web2SigningDirectory: p.directories.web2SigningDirectory },
    managedInputsFile: p.managedInputsFile, managedInputsTrust: p.managedInputsTrust, rpcTransportUrl: p.rpcTransportUrl,
    signingOrigin: p.signingOrigin, wizardDirectory: p.directories.wizardDirectory, media: p.roles.media, speech: p.roles.speech, dns: p.dns,
    canonicalIngress: { port: p.tls.canonicalIngressPort, caFile: p.tls.canonicalIngressCaFile },
    ensMirrorAdmissionFile: p.ensMirrorAdmissionFile, wizard: p.wizard,
  });

  const many = await Promise.all(Array.from({ length: 17 }, (_, i) => cid("mirror " + i)));
  for (const bad of [[], [older, older], ["ipfs://" + older], ["not-a-cid"], [older.toUpperCase()], [7], many, older, null])
    await assert.rejects(compose({ mirrors: bad }), /^(Community)?Error: host_setup_mirrors_invalid$/, JSON.stringify(bad));

  const refused = (file: string, reason: RegExp, list: unknown = mirrors) =>
    assert.rejects(compose(list === undefined ? {} : { mirrors: list }, { ensMirrorAdmissionFile: file }), reason);
  await assert.rejects(compose({}, { ensMirrorAdmissionFile }), /host_setup_ens_mirror_root_not_listed/);
  await refused(ensMirrorAdmissionFile, /host_setup_ens_mirror_root_not_listed/, [older]);
  await refused(at("keys/ens/absent.json"), /host_setup_ens_mirror_admission_missing/);
  await symlink(ensMirrorAdmissionFile, at("keys/ens/link.json"));
  await refused(at("keys/ens/link.json"), /backend_file_not_canonical/);
  await refused(at("keys/ens"), /backend_private_file_required/);
  await refused(await admit("other-community.json", { community: h("b") }), /host_setup_ens_mirror_community_mismatch/);
  await refused(await admit("other-host.json", { installationId: "b-community-example" }), /admission_pin_mismatch/);
  const signed = JSON.parse(await readFile(ensMirrorAdmissionFile, "utf8"));
  await writeFile(at("keys/ens/changed.json"), JSON.stringify({ ...signed, body: { ...signed.body, ensConfig: { ...signed.body.ensConfig,
    keyLabel: "another-listener" } } }), { mode: 0o600 });
  await refused(at("keys/ens/changed.json"), /record_signature_invalid/);
  await chmod(ensMirrorAdmissionFile, 0o644);
  await refused(ensMirrorAdmissionFile, /backend_private_file_required/);
  assert.equal(identities.communityId, signed.body.receipt.expectedCommunityId);
});

test("the first signed policy renews an existing IPNS key from day one with no Ethereum request", async t => {
  const { at, compose, admit, issuer, identities, rootCid } = await site(t);
  const older = await cid("older"), admissionFile = await admit("admission.json");
  const day = 86_400, start = 1_797_900_000, token = "invented-token";
  await mkdir(at("state/wizard/ens-mirror"), { mode: 0o700 });

  async function open(mirrors: string[]) {
    // Setup refuses a list without the root, so that case is edited in below. It
    // models what every new host had before this field.
    const { provision } = await compose({ mirrors: [older, rootCid] }, { ensMirrorAdmissionFile: admissionFile });
    const policy = provision.bindingPolicyBody as Web2RuntimeBindingPolicy;
    if (!mirrors.includes(rootCid)) policy.graph.applicationBindings.find(b => b.name === "COMMUNITY_MIRRORS_JSON")!.text = JSON.stringify(mirrors);
    const calls: string[] = [];
    let now = start, target = "/ipfs/" + older, pinned = false;
    // A synthetic provider. Any other address, including the ENS RPC, fails.
    const fetcher: typeof fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, "https://rpc.filebase.io", "unexpected request to " + url.origin);
      const call = url.pathname.replace("/api/v0/", "");
      calls.push(call);
      if (call === "key/list") return Response.json({ Keys: [{ Name: keyLabel, Id: ipns }] });
      if (call === "pin/ls") return pinned ? Response.json({ Keys: { [rootCid]: { Type: "recursive" } } })
        : Response.json({ Message: "path is not pinned", Type: "error" }, { status: 500 });
      if (call === "dag/import") {
        pinned = true;
        return new Response(JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } }) + "\n");
      }
      if (call === "name/resolve") return Response.json({ Path: target });
      assert.equal(call, "name/publish");
      assert.equal(url.searchParams.get("key"), keyLabel);
      target = url.searchParams.get("arg")!;
      return Response.json({ Name: ipns, Value: target });
    };
    const mirror = await openProductionWeb2EnsMirror({
      wizardDirectory: provision.directories.wizardDirectory, admissionFile: provision.ensMirrorAdmissionFile!, trust: issuer.trust,
      installationId, bindingPolicy: policy, canonicalIngress: { port: 443, caFile: provision.tls.canonicalIngressCaFile },
      lease: { async assertHeld() {} } as unknown as OperationLease, fetcher, clock: () => now,
      // What the site serves comes from the composed policy.
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1", canonicalOrigin: origin,
        communityId: identities.communityId, mirrors: extractConfiguredMirrors(policy.graph) }),
    });
    const selection = { communityId: identities.communityId, origin };
    return { mirror: mirror!, calls, selection, target: () => target, later: (seconds: number) => { now += seconds; } };
  }

  // Setup installs no token and publishes nothing by itself.
  const first = await open([older, rootCid]);
  assert.equal((await first.mirror.renewIfDue()).outcome, "skipped");
  assert.deepEqual(first.calls, []);
  await writeFile(at("state/wizard/ens-mirror/filebase-ipns.token"), token, { mode: 0o600 });
  await first.mirror.act("ens-select", { ens }, first.selection);
  const confirm = { confirmPublish: true, expectedEns: ens, expectedRootCid: rootCid,
    expectedCarSha256: createHash("sha256").update("invented archive").digest("hex") };
  const published = await first.mirror.act("ens-publish", confirm, first.selection);
  assert.deepEqual(published, { action: "ens-publish", state: "published", ens, ipns, rootCid, mirrorAdmission: "admitted" });
  assert.equal(first.target(), "/ipfs/" + rootCid);
  first.later(day);
  first.calls.length = 0;
  assert.equal((await first.mirror.renewIfDue()).outcome, "renewed");
  assert.deepEqual([...new Set(first.calls)].sort(), ["key/list", "name/publish", "name/resolve", "pin/ls"]);

  // The same host without its root in the policy publishes once and then never renews.
  await rename(at("state/wizard/ens-mirror"), at("state/first"));
  await mkdir(at("state/wizard/ens-mirror"), { mode: 0o700 });
  await writeFile(at("state/wizard/ens-mirror/filebase-ipns.token"), token, { mode: 0o600 });
  const without = await open([older]);
  await without.mirror.act("ens-select", { ens }, without.selection);
  await without.mirror.act("ens-publish", confirm, without.selection);
  without.later(day);
  assert.deepEqual(await without.mirror.renewIfDue(), { outcome: "skipped", reason: "mirror_pending" });
});

// One choices file and one services file can select both names. Ways it can fail:
// 1. One selection hides or changes the other on its way to the signed policy.
// 2. The digest is not that of the file, or a later swap is accepted.
// 3. A fault in the file after provisioning stops the setup program itself.
test("both names from one choices file reach one signed policy, and a file swapped during review is refused", async t => {
  const { at, compose, admit, rootCid } = await site(t);
  await mkdir(at("keys/redirect"), { mode: 0o700 });
  const redirect = await createRedirectLeaf(at("keys/redirect"), "club.18p");
  const records = redirectRecords(redirect, "203.0.113.10");
  const ensMirrorAdmissionFile = await admit("admission.json"), approved = await readFile(ensMirrorAdmissionFile);
  await writeFile(at("chosen-services.json"), JSON.stringify({ mirrors: [rootCid] }));
  await writeFile(at("choices.json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10", features: [],
    shipment: { directory: at("."), sha256: "0".repeat(64) }, hnsHostname: "club.18p", ensMirrorAdmissionFile,
    services: { file: at("chosen-services.json"), sha256: hash(await readFile(at("chosen-services.json"))) } }));
  /** The real choices and compose step. Only the program it starts is replaced. */
  const step = async (done: object = {}) => JSON.parse((await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
class Checked(m.Setup):
    def node(self, script, *args, **options): return json.loads(Path(args[3]).read_text())
    def write(self, path, data, *args, **options): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data if type(data) is bytes else data.encode())
class Machine(m.Host): setup = keys = Path(sys.argv[3])
try:
    setup = Checked(Machine(), m.load_choices(sys.argv[2]))
    setup.done = {"verify": {"release": "/r", "plans": "/s/plans"}, "caddy": "/c", "tools": "/t", "engine": {"daemonId": "E"}, "issuer": {},
                  "measure": {"network": "n", "config": {}}, "identities": {"redirect": json.loads(sys.argv[4])}, **json.loads(sys.argv[5])}
    setup.place(setup.done["verify"])
    print(json.dumps(setup.compose()))
except m.Stop as stop: print(json.dumps(stop.report))
`, program, at("choices.json"), at("setup"), JSON.stringify({ tls: redirect, records }), JSON.stringify(done)])).stdout) as
    { facts: Record<string, unknown>; output: string; error?: string };
  await mkdir(at("setup"), { mode: 0o700 });

  const request = await step();
  assert.equal(request.facts.ensMirrorAdmissionSha256, hash(approved));
  assert.deepEqual(request.facts.redirect, redirect);
  const chosen = Object.fromEntries(["redirect", "ensMirrorAdmissionFile", "ensMirrorAdmissionSha256"].map(key => [key, request.facts[key]]));
  const { provision, review } = await compose({ mirrors: [rootCid] }, chosen), policy = provision.bindingPolicyBody;
  assert.deepEqual(policy.ingress.hnsRedirect, redirect);
  assert.equal(policy.ensMirrorAdmissionSha256, hash(approved));
  assert.deepEqual(extractConfiguredMirrors(policy.graph), [rootCid]);
  assert.deepEqual(review.hnsRecords, records);
  assert.match(records[0]!, /^club\.18p\. A 203\.0\.113\.10$/);
  assert.match(records[1]!, /^_443\._tcp\.club\.18p\. TLSA 3 1 1 [0-9a-f]{64}$/);
  assert.equal((review.ensMirror as { admissionSha256: string }).admissionSha256, hash(approved));

  // The same host signs another valid record. Setup measured the first one.
  const prepared = { prepare: { host: request.output } };
  assert.equal((await step(prepared)).output, request.output);
  await writeFile(ensMirrorAdmissionFile, JSON.stringify(JSON.parse(approved.toString()), null, 1));
  assert.deepEqual(await step(prepared), { error: "inputs_changed_after_prepare" });
  await assert.rejects(compose({ mirrors: [rootCid] }, chosen), /admission_digest_mismatch/);
  await rm(ensMirrorAdmissionFile);
  assert.deepEqual(await step(prepared), { error: "host_setup_ens_mirror_admission_missing" });
  await symlink(at("choices.json"), ensMirrorAdmissionFile);
  assert.deepEqual(await step(prepared), { error: "host_setup_ens_mirror_admission_unreadable" });
  // After provisioning only the mirror depends on the file, not this program.
  await mkdir(request.output, { recursive: true, mode: 0o700 });
  await writeFile(join(request.output, "provision.json"), JSON.stringify(provision), { mode: 0o600 });
  assert.equal((await step({ ...prepared, provisioned: true })).output, request.output);
});
