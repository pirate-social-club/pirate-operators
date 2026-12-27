// A first installation can carry an ENS mirror from day one. Ways it can fail:
// 1. Setup drops the admission path or the mirror list, or invents either one.
// 2. A list the running site would refuse is signed, or an admission for another
//    host, community or archive passes, so daily renewal never starts.
// 3. An unsafe admission file is found only after the host has signed.
// 4. The reviewer cannot see which IPNS key this host would publish to.
// 5. Reusing an IPNS key creates another one or needs an Ethereum call.
// 6. The policy is signed for an archive of another commit, or for one that is
//    lost, unsafe or changed. The first publication would find that out.
// 7. That check runs again after signing, so a lost archive stops the site too.
// Every name, key, token and archive here is invented. Nothing uses a network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { EnsMirrorRenewalTickResult } from "../apps/community-wizard/server/web2-ens-mirror.ts";
import { ipns, keyLabel, syntheticProvider } from "./fixtures/web2-ens-provider.ts";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { ensRenewalOverdue } from "../deploy/linux/community-ens-overdue.ts";
import { ensPageState } from "../apps/community-wizard/src/setup/ens-mirror-model.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { issueWeb2EnsMirrorAdmission } from "../deploy/linux/web2-ens-mirror-admission-issuer.ts";
import { openInstalledCommunityEnsMirror, openProductionWeb2EnsMirror, openWeb2EnsMirrorOrDisable } from "../deploy/linux/web2-ens-mirror.ts";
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
const ens = "community-test.eth", rpcUrl = "https://ens-rpc.example";
const cid = async (text: string) => CID.createV1(0x70, await sha256.digest(new TextEncoder().encode(text))).toString();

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
  const admit = async (name: string, change: { community?: string; installationId?: string; sourceCommit?: string; ens?: string } = {}) => {
    const receipt = { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin,
      expectedCommunityId: change.community ?? identities.communityId, sourceCommit: change.sourceCommit ?? bootstrap.sourceHead, rootCid,
      carSha256: createHash("sha256").update(car).digest("hex"), releaseManifestSha256: "d".repeat(64) };
    await put("receipt.json", receipt);
    await issueWeb2EnsMirrorAdmission({ issuerDir: at("keys/issuer"), installationId: change.installationId ?? installationId,
      canonicalOrigin: origin, receiptFile: at("receipt.json"), carFile: at("keys/ens/site.car"),
      ensConfig: { rpcUrl, keyLabel, expectedIpns: ipns, allowCreate: false, ...(change.ens ? { ens: change.ens } : {}) }, outFile: at("keys/ens/" + name) });
    return at("keys/ens/" + name);
  };
  return { at, compose, admit, issuer, identities, rootCid, bootstrap };
}

test("setup takes an optional absolute admission path and hands exactly that to the composer", async t => {
  const base = await root(t), file = join(base, "choices.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10",
    shipment: { directory: base, sha256: "0".repeat(64) }, features: [], serviceUser: "pirate" };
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

  // A page that setup packed itself joins the list, once and at its end. The
  // operator could not know it. The reviewer sees the fixed ENS name.
  const packed = { ensMirrorAdmissionFile: await admit("packed.json", { ens }), ensMirrorRootCid: rootCid };
  for (const [list, all] of [[undefined, [rootCid]], [[older], mirrors], [mirrors, mirrors]] as const) {
    const made = await compose(list ? { mirrors: list } : {}, packed);
    assert.deepEqual(extractConfiguredMirrors(made.provision.bindingPolicyBody.graph), all);
    assert.equal((made.review.ensMirror as { ens?: string }).ens, ens);
  }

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

// Losing the signed policy at the installed boundary leaves no pin. A stale
// admission, different publisher or unproved predecessor must never reach IPNS.
async function installedPage(t: TestContext) {
  const { at, compose, admit, issuer, identities, rootCid } = await site(t);
  const admissionFile = await admit("installed.json", { ens });
  const { provision } = await compose({ mirrors: [rootCid] }, { ensMirrorAdmissionFile: admissionFile });
  const body = provision.bindingPolicyBody as Web2RuntimeBindingPolicy;
  const key = await readFile(at("keys/issuer/issuer-ed25519.pkcs8.der"));
  const sign = (policy: Web2RuntimeBindingPolicy) => signRecord(policy, issuer.trust, key);
  const policy = sign(body);
  const self = await processIdentity(process.pid);
  assert(self);
  const lease = await acquireOperation(at("state/plans"), "ens-open", installationId, {}, self.pidNamespace);
  const { fetcher, calls, target, dropReply, changeTarget, restore, fault } = syntheticProvider(rootCid, await cid("older"));
  const selection = { communityId: identities.communityId, origin };
  const path = at("state/wizard/ens-mirror/web2-ens-mirror-original.json");
  const journal = () => readFile(path, "utf8");
  const seed = (entry: object) => writeFile(path, JSON.stringify(entry) + "\n");
  let now = 1_797_900_000;
  async function tryOpen(signed = policy, file = admissionFile) {
    const tick = Promise.withResolvers<EnsMirrorRenewalTickResult>();
    const mirror = await openInstalledCommunityEnsMirror(provision.directories.wizardDirectory,
      { policy: signed, trust: issuer.trust, lease }, {
        admissionFile: file, canonicalIngress: { port: 443, caFile: provision.tls.canonicalIngressCaFile },
        fetcher, clock: () => now, renewal: { onTick: tick.resolve },
        clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
          canonicalOrigin: origin, communityId: identities.communityId, mirrors: extractConfiguredMirrors(signed.body.graph) }),
      });
    if (!mirror) return undefined;
    return {
      ...mirror,
      async startup() {
        mirror.start();
        try { return await tick.promise; } finally { await mirror.close(); }
      },
      publish: (expectedRootCid = rootCid, expectedCarSha256 = hash("invented archive")) =>
        mirror.setup.act("ens-publish", { confirmPublish: true, expectedEns: ens, expectedRootCid, expectedCarSha256 }, selection),
    };
  }
  async function open(signed = policy, file = admissionFile) {
    const mirror = await tryOpen(signed, file);
    assert(mirror, "installed ENS mirror must reopen");
    return mirror;
  }
  await mkdir(at("state/wizard/ens-mirror"), { mode: 0o700 });
  await writeFile(at("state/wizard/ens-mirror/filebase-ipns.token"), "invented-token", { mode: 0o600 });
  return { at, issuer, body, policy, sign, admissionFile, open, calls, target, selection, rootCid, journal,
    tryOpen, seed, dropReply, changeTarget, restore, fault, day: () => { now += 86_400; } };
}

test("installed ENS publication pins the signed page and the reopened scheduler renews only that page", async t => {
  const f = await installedPage(t);
  assert.deepEqual(await (await f.open()).startup(), { outcome: "skipped", reason: "not_published" });
  const first = await f.open();
  assert.equal((await first.setup.read(f.selection)).published, null);
  assert.deepEqual(f.calls, []);
  assert.equal((await first.publish()).state, "published");
  await first.close();
  assert.equal(f.target(), "/ipfs/" + f.rootCid);
  const identity = canonicalDigest({ trust: f.issuer.trust, installationId, origin, publisherCustody: f.body.publisherCustody });
  const pin = canonicalDigest({ identity, ensMirrorAdmissionSha256: hash(await readFile(f.admissionFile)), ipns });
  assert.equal(JSON.parse(await f.journal()).publicationPin, pin);
  f.day();
  f.calls.length = 0;
  const renewed = await (await f.open(f.sign({ ...f.body, generation: 2 }))).startup();
  assert.equal(renewed.outcome, "renewed");
  assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
  assert.equal(f.target(), "/ipfs/" + f.rootCid);
  const saved = JSON.parse(await f.journal());
  assert.equal(saved.publicationPin, pin);
  assert.equal(saved.published.publishedAt, 1_797_900_000 + 86_400);
});

// A timeout can leave a durable reservation. Neither successful path may
// make the next startup unreadable, forget the write or invent switch authority.
async function publishedInstalledPage(t: TestContext, pinned: boolean) {
  const f = await installedPage(t);
  const first = await f.open();
  assert.equal((await first.publish()).state, "published");
  await first.close();
  const original = JSON.parse(await f.journal());
  assert.equal(original.ens, ens);
  assert.ok(original.publicationPin);
  if (!pinned) {
    // Older installations saved the same named publication without a pin.
    delete original.publicationPin;
    await f.seed(original);
  }
  f.day();
  return { f, original };
}

test("an older signed single page without a policy digest renews and republishes without gaining a pin", async t => {
  const { f } = await publishedInstalledPage(t, false);
  const { ensMirrorAdmissionSha256, ...legacy } = f.body;
  assert(ensMirrorAdmissionSha256);
  const policy = f.sign(legacy);
  assert.equal((await (await f.open(policy)).startup()).outcome, "renewed");
  const owner = await f.open(policy);
  assert.equal((await owner.publish()).state, "published");
  await owner.close();
  assert.equal(JSON.parse(await f.journal()).publicationPin, undefined);
  assert.equal(f.calls.filter(call => call === "name/publish").length, 3);
});

test("losing the publication record rings the bell until the owner republishes the same target", async t => {
  const { f } = await publishedInstalledPage(t, true);
  const folder = f.at("state/wizard/ens-mirror");
  await rm(join(folder, "web2-ens-mirror-original.json"));
  assert.equal(await ensRenewalOverdue(folder), true);
  await (await f.open()).close();
  const owner = await f.open();
  const settings = ensPageState(await owner.setup.read(f.selection));
  assert.equal(settings?.attention, true);
  assert.match(settings?.renewal ?? "", /record.*missing/i);
  assert(settings?.publishInput);
  assert.equal(await ensRenewalOverdue(folder), true);
  f.calls.length = 0;
  f.changeTarget();
  assert.equal((await owner.publish()).state, "unavailable");
  assert(!f.calls.includes("name/publish") && !f.calls.includes("dag/import"));
  f.restore();
  assert.equal((await owner.publish()).state, "published");
  await owner.close();
  assert.equal(await ensRenewalOverdue(folder, 1_797_986_400), false);
  assert(!f.calls.includes("key/gen"));
});

async function lostInstalledReply(t: TestContext, pinned: boolean) {
  const { f, original } = await publishedInstalledPage(t, pinned);
  const owner = await f.open();
  f.calls.length = 0;
  f.dropReply();
  assert.equal((await owner.publish()).state, "unavailable");
  await owner.close();
  assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
  assert.equal(f.target(), "/ipfs/" + f.rootCid);
  const lost = JSON.parse(await f.journal());
  assert.deepEqual(lost.published, original.published);
  assert.equal(lost.publicationPin, original.publicationPin);
  assert.deepEqual(lost.pendingWrite, { ipns, rootCid: f.rootCid, startedAt: original.published.publishedAt + 86_400 });
  const pending = await f.open();
  assert.deepEqual((await pending.setup.read(f.selection)).published, original.published);
  await pending.close();
  f.calls.length = 0;
  return { f, lost };
}

for (const pinned of [false, true]) for (const action of ["Publish", "scheduler"]) {
  test(`installed ENS reopens a ${pinned ? "pinned" : "legacy"} page after a lost reply and successful ${action}`, async t => {
    const { f, lost } = await lostInstalledReply(t, pinned);
    f.day();
    const retry = await f.open();
    if (action === "Publish") {
      assert.equal((await retry.publish()).state, "published");
      await retry.close();
    } else {
      assert.equal((await retry.startup()).outcome, "renewed");
    }
    assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
    assert.equal(f.target(), "/ipfs/" + f.rootCid);
    const saved = JSON.parse(await f.journal());
    assert.equal(saved.publicationPin, lost.publicationPin);
    assert.equal(saved.transition, undefined);
    assert.deepEqual(saved.published, { ...lost.published, publishedAt: lost.pendingWrite.startedAt + 86_400 });
    const reopened = await f.open();
    assert.deepEqual((await reopened.setup.read(f.selection)).published, saved.published);
    assert.deepEqual(saved.pendingWrite, pinned ? { ...lost.pendingWrite, refreshed: true } : lost.pendingWrite);
    assert.equal((await reopened.startup()).outcome, "not_due");
  });
}

test("installed ENS refuses invalid pending history and holds a legacy write on a changed target", async t => {
  const { f, lost } = await lostInstalledReply(t, false);
  for (const change of [{ refreshed: true }, { startedAt: 0 }, { ipns: "invalid" }]) {
    await f.seed({ ...lost, pendingWrite: { ...lost.pendingWrite, ...change } });
    assert.equal(await f.tryOpen(), undefined);
  }
  assert.equal(f.calls.length, 0);
  await f.seed(lost);
  f.changeTarget();
  // The scheduler sees this conflict first, independently of owner Publish.
  assert.equal((await (await f.open()).startup()).outcome, "failed");
  assert.ok(f.calls.includes("name/resolve"));
  assert.ok(!f.calls.includes("name/publish"));
  const held = JSON.parse(await f.journal());
  assert.equal(held.targetConflict, true);
  assert.deepEqual(held.pendingWrite, lost.pendingWrite);
  assert.deepEqual(held.published, lost.published);
});

// A conflict seen only by Publish must outlast the outage. Checking again
// while the target is still wrong could mask a missing owner hold.
for (const stage of ["preflight", "readback"]) {
  test(`installed ENS holds a legacy Publish ${stage} conflict before any scheduler observation`, async t => {
    const { f, lost } = await lostInstalledReply(t, false);
    if (stage === "preflight") f.changeTarget();
    else f.fault.changeAfterWrite = true;
    const owner = await f.open();
    assert.equal((await owner.publish()).state, "unavailable");
    await owner.close();
    assert.ok(f.calls.includes("name/resolve"));
    assert.equal(f.calls.filter(call => call === "name/publish").length, stage === "preflight" ? 0 : 1);
    const held = JSON.parse(await f.journal());
    assert.deepEqual(held.pendingWrite, lost.pendingWrite);
    assert.deepEqual(held.published, lost.published);
    assert.equal(held.targetConflict, true);
    f.fault.changeAfterWrite = false;
    f.restore();
    f.day();
    f.calls.length = 0;
    assert.deepEqual(await (await f.open()).startup(), { outcome: "skipped", reason: "ens_mirror_write_unconfirmed_check_provider" });
    assert.ok(!f.calls.includes("name/publish"));
    assert.deepEqual(JSON.parse(await f.journal()), held);
    const retry = await f.open();
    assert.equal((await retry.publish()).state, "published");
    await retry.close();
    assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
    const confirmed = JSON.parse(await f.journal());
    assert.equal(confirmed.targetConflict, undefined);
    assert.equal(confirmed.publicationPin, undefined);
    assert.deepEqual(confirmed.pendingWrite, lost.pendingWrite);
    assert.equal((await (await f.open()).startup()).outcome, "not_due");
  });
}

// A lost scheduled reply on a legacy page must not permit another write
// after backoff without a positive read of the original target.
test("installed ENS guards an unresolved legacy renewal after a lost scheduled reply", async t => {
  const { f, original } = await publishedInstalledPage(t, false);
  f.calls.length = 0;
  f.dropReply();
  assert.equal((await (await f.open()).startup()).outcome, "failed");
  assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
  const lost = JSON.parse(await f.journal());
  assert.deepEqual(lost.published, original.published);
  f.day();
  f.fault.unresolved = true;
  f.calls.length = 0;
  const retry = await (await f.open()).startup();
  assert.ok(f.calls.includes("name/resolve"));
  assert.ok(!f.calls.includes("name/publish"), "unresolved retry must not publish");
  assert.equal(retry.outcome, "failed");
  assert.deepEqual(lost.pendingWrite, { ipns, rootCid: f.rootCid, startedAt: original.published.publishedAt + 86_400 });
  const failed = JSON.parse(await f.journal());
  assert.deepEqual(failed.pendingWrite, lost.pendingWrite);
  assert.deepEqual(failed.published, original.published);
  f.day();
  f.fault.unresolved = false;
  assert.equal((await (await f.open()).startup()).outcome, "renewed");
  assert.equal(f.calls.filter(call => call === "name/publish").length, 1);
  const saved = JSON.parse(await f.journal());
  assert.deepEqual(saved.pendingWrite, lost.pendingWrite);
  assert.equal(saved.publicationPin, undefined);
  assert.equal((await (await f.open()).startup()).outcome, "not_due");
});

test("installed ENS rejects replaced admission bytes and a changed policy before provider access", async t => {
  const f = await installedPage(t);
  const { ensMirrorAdmissionSha256, ...unbound } = f.body;
  assert(ensMirrorAdmissionSha256);
  const missing = await f.open(f.sign(unbound));
  await assert.rejects(missing.publish(), /ens_mirror_verify_published_admission/);
  await missing.close();
  const first = await f.open();
  const original = await readFile(f.admissionFile, "utf8");
  await writeFile(f.admissionFile, original + " ");
  await assert.rejects(first.publish(), /web2_ens_mirror_admission_digest_mismatch/);
  await rm(f.admissionFile);
  await assert.rejects(first.publish(), { code: "ENOENT" });
  await writeFile(f.admissionFile, original, { mode: 0o600 });
  f.policy.body.generation++;
  await assert.rejects(first.publish(), /ens_mirror_verify_published_admission/);
  await first.close();
  assert.deepEqual(f.calls, []);
  assert.equal(JSON.parse(await f.journal()).published, null);
});

test("installed ENS refuses publisher drift and a second page without retained installation evidence", async t => {
  const f = await installedPage(t);
  const first = await f.open();
  assert.equal((await first.publish()).state, "published");
  await first.close();
  f.day();
  f.calls.length = 0;
  const saved = await f.journal();
  const changed = f.sign({ ...f.body, publisherCustody: { ...f.body.publisherCustody!, generation: 2 } });
  const refuse = async (policy: typeof changed, file: string, rootCid: string, digest: string) => {
    const owner = await f.open(policy, file);
    await assert.rejects(owner.publish(rootCid, digest), /ens_mirror_verify_published_admission/);
    await owner.close();
    assert.deepEqual(await (await f.open(policy, file)).startup(), { outcome: "skipped", reason: "admission_invalid" });
    assert.deepEqual(f.calls, []);
    assert.equal(await f.journal(), saved);
  };
  await refuse(changed, f.admissionFile, f.rootCid, hash("invented archive"));

  // Both pages are listed and the first files still exist. The installed
  // policy alone cannot designate them as the approved predecessor.
  const second = await cid("second"), car = "second archive";
  const carFile = f.at("keys/ens/second.car"), file = f.at("keys/ens/second.json");
  await writeFile(carFile, car, { mode: 0o600 });
  const receiptFile = f.at("receipt.json");
  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  await writeFile(receiptFile, JSON.stringify({ ...receipt, rootCid: second, carSha256: hash(car) }));
  await issueWeb2EnsMirrorAdmission({ issuerDir: f.at("keys/issuer"), installationId, canonicalOrigin: origin,
    receiptFile, carFile, ensConfig: { rpcUrl, keyLabel, expectedIpns: ipns, allowCreate: false, ens }, outFile: file });
  const next = structuredClone(f.body);
  next.generation++;
  next.ensMirrorAdmissionSha256 = hash(await readFile(file));
  next.graph.applicationBindings.find(b => b.name === "COMMUNITY_MIRRORS_JSON")!.text = JSON.stringify([f.rootCid, second]);
  await refuse(f.sign(next), file, second, hash(car));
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
    let now = start;
    const { fetcher, calls, target } = syntheticProvider(rootCid, older);
    const mirror = await openProductionWeb2EnsMirror({
      wizardDirectory: provision.directories.wizardDirectory, admissionFile: provision.ensMirrorAdmissionFile!, trust: issuer.trust,
      installationId, bindingPolicy: policy, canonicalIngress: { port: 443, caFile: provision.tls.canonicalIngressCaFile },
      lease: { async assertHeld() {} } as unknown as OperationLease, fetcher, clock: () => now,
      // What the site serves comes from the composed policy.
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1", canonicalOrigin: origin,
        communityId: identities.communityId, mirrors: extractConfiguredMirrors(policy.graph) }),
    });
    const selection = { communityId: identities.communityId, origin };
    return { mirror: mirror!, calls, selection, target, later: (seconds: number) => { now += seconds; } };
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

  // Without the root the same host must refuse before contacting storage.
  // A published page that later loses admission must still stop renewing.
  await rename(at("state/wizard/ens-mirror"), at("state/first"));
  await mkdir(at("state/wizard/ens-mirror"), { mode: 0o700 });
  await writeFile(at("state/wizard/ens-mirror/filebase-ipns.token"), token, { mode: 0o600 });
  const without = await open([older]);
  await without.mirror.act("ens-select", { ens }, without.selection);
  await assert.rejects(without.mirror.act("ens-publish", confirm, without.selection), /ens_mirror_admission_required/);
  assert.deepEqual(without.calls, []);
  assert.equal(without.target(), "/ipfs/" + older);
  const admitted = await open([older, rootCid]);
  assert.equal((await admitted.mirror.act("ens-publish", confirm, admitted.selection)).state, "published");
  const lost = await open([older]);
  assert.equal((await lost.mirror.read(lost.selection)).mirrorAdmission, "pending");
  lost.later(day);
  assert.deepEqual(await lost.mirror.renewIfDue(), { outcome: "skipped", reason: "mirror_pending" });
  assert.deepEqual(lost.calls, []);
});

test("an archive of another commit, or a lost, unsafe or changed one, is refused until the policy is signed and never after", async t => {
  const { at, compose, admit, issuer, identities, rootCid } = await site(t);
  const mirrors = [rootCid], car = at("keys/ens/site.car"), bytes = await readFile(car);
  const ensMirrorAdmissionFile = await admit("admission.json");
  const restore = async () => {
    await rm(car, { recursive: true, force: true });
    await writeFile(car, bytes, { mode: 0o600 });
  };
  const faults: [string, string, () => Promise<unknown>][] = [
    ["missing", "host_setup_ens_mirror_archive_missing", () => rm(car)],
    ["a link", "host_setup_ens_mirror_archive_unreadable", async () => {
      await rename(car, at("keys/ens/real.car"));
      await symlink(at("keys/ens/real.car"), car);
    }],
    ["a folder", "host_setup_ens_mirror_archive_unreadable", async () => { await rm(car); await mkdir(car, { mode: 0o700 }); }],
    ["readable by others", "host_setup_ens_mirror_archive_unreadable", () => chmod(car, 0o644)],
    ["changed", "host_setup_ens_mirror_archive_digest_mismatch", () => writeFile(car, "Invented archive")],
  ];
  /** The same request again, as setup sends it on every run. */
  const again = () => runHostCompose("compose", at("request.json"));

  await t.test("another commit is refused", async () => {
    const other = await admit("other-commit.json", { sourceCommit: "c".repeat(40) });
    await assert.rejects(compose({ mirrors }, { ensMirrorAdmissionFile: other }), { message: "host_setup_ens_mirror_source_commit_mismatch" });
  });
  for (const [label, message, damage] of faults) await t.test(`an archive that is ${label} is refused`, async () => {
    await restore();
    await damage();
    await assert.rejects(compose({ mirrors }, { ensMirrorAdmissionFile }), { message });
    await assert.rejects(readFile(join(JSON.parse(await readFile(at("request.json"), "utf8")).output, "receipt.json")), { code: "ENOENT" });
  });
  await t.test("the release's own archive is accepted", async () => {
    await restore();
    const { review } = await compose({ mirrors }, { ensMirrorAdmissionFile });
    assert.equal((review.ensMirror as { rootCid: string }).rootCid, rootCid);
  });
  for (const [label, message, damage] of faults) await t.test(`an archive that is ${label} during review is refused`, async () => {
    await restore();
    const { review } = await compose({ mirrors }, { ensMirrorAdmissionFile });
    assert.deepEqual((await again() as { review: unknown }).review, review);
    await damage();
    await assert.rejects(again(), { message });
  });
  await t.test("after signing the finished set is reused without the archive or the admission", async () => {
    await restore();
    const { review, provision } = await compose({ mirrors }, { ensMirrorAdmissionFile });
    await mkdir(at("keys/signed"), { mode: 0o700 });
    await writeFile(at("keys/signed/binding-policy.json"), "{}", { mode: 0o600 });
    for (const [label, , damage] of faults) {
      await restore();
      await damage();
      assert.deepEqual((await again() as { review: unknown }).review, review, label);
    }
    // A start opens the mirror or switches it off. Neither fault is thrown.
    await restore();
    await rm(car);
    const records: unknown[] = [];
    const start = () => openWeb2EnsMirrorOrDisable({
      wizardDirectory: provision.directories.wizardDirectory, admissionFile: provision.ensMirrorAdmissionFile!, trust: issuer.trust,
      installationId, bindingPolicy: provision.bindingPolicyBody as Web2RuntimeBindingPolicy,
      canonicalIngress: { port: 443, caFile: provision.tls.canonicalIngressCaFile },
      lease: { async assertHeld() {}, async record(...row: unknown[]) { records.push(row); } } as unknown as OperationLease,
      fetcher: async () => assert.fail("nothing is published"),
      clientBootstrapTransport: async () => assert.fail("nothing is read"),
    });
    const mirror = await start(), selection = { communityId: identities.communityId, origin };
    assert(mirror);
    assert.deepEqual(records, [["ens-mirror-enabled", {}]]);
    await writeFile(at("state/wizard/ens-mirror/filebase-ipns.token"), "invented-token", { mode: 0o600 });
    await mirror.act("ens-select", { ens }, selection);
    await assert.rejects(mirror.act("ens-publish", { confirmPublish: true, expectedEns: ens, expectedRootCid: rootCid,
      expectedCarSha256: hash(bytes) }, selection), { code: "ENOENT" });
    await rm(ensMirrorAdmissionFile);
    assert.deepEqual((await again() as { review: unknown }).review, review);
    assert.equal(await start(), undefined);
    assert.deepEqual(records, [["ens-mirror-enabled", {}], ["ens-mirror-disabled", { reason: "ENOENT" }]]);
  });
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
    shipment: { directory: at("."), sha256: "0".repeat(64) }, serviceUser: "pirate", hnsHostname: "club.18p", ensMirrorAdmissionFile,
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

// A second run after provisioning. Ways it can fail:
// 1. A lost or damaged file of an optional name stops the setup of the site.
// 2. The files are composed again, so they are not the ones that were approved.
// 3. Changed services or choices pass because the host is already provisioned.
test("after provisioning, a repeated run keeps the approved files without either name's file and still refuses other inputs", async t => {
  const { at, admit, issuer, rootCid, bootstrap, identities } = await site(t);
  const id = installationId, setup = `setup/${id}`;
  for (const name of [`${setup}/requests`, `${setup}/public`, `${setup}/inbox`, "keys/redirect"]) await mkdir(at(name), { recursive: true, mode: 0o700 });
  const redirect = await createRedirectLeaf(at("keys/redirect"), "club.18p"), ensMirrorAdmissionFile = await admit("admission.json");
  await writeFile(at("state/inputs/ingress-ca.pem"), "ca");
  await writeFile(at(`${setup}/public/identities.json`), await readFile(at("public/identities.json")), { mode: 0o600 });
  await writeFile(at(`${setup}/inbox/bootstrap-body.json`), JSON.stringify(bootstrap), { mode: 0o600 });
  const choose = async (name: string, services: object, chosen: object = {}) => {
    await writeFile(at(name + "-services.json"), JSON.stringify({ ...await hostServicesFixture(identities.communityId, []), mirrors: [rootCid], ...services }));
    await writeFile(at(name + ".json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10", features: [],
      shipment: { directory: at("."), sha256: "0".repeat(64) }, serviceUser: "pirate", hnsHostname: "club.18p", ensMirrorAdmissionFile,
      services: { file: at(name + "-services.json"), sha256: hash(await readFile(at(name + "-services.json"))) }, ...chosen }));
  };
  await choose("choices", {});
  await choose("changed", { notice: "Another notice" });
  await choose("redirect-only", {}, { ensMirrorAdmissionFile: undefined });
  /** The shipped compose step, its own node() and the packaged command. Only the machine is a stand-in. */
  const step = async (done: object = {}, choices = "choices") => JSON.parse((await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base = Path(sys.argv[3])
class Machine(m.Host):
    setup, keys, docker = base / "setup", base / "keys", str(base / "bin/docker")
    def tools(self, release): return [sys.argv[4]], Path(sys.argv[1]).parent
    def identity(self): return {}
    def own(self, path): pass
try:
    setup = m.Setup(Machine(), m.load_choices(sys.argv[2]))
    setup.done = {"verify": {"release": str(base / "release"), "plans": str(base / "state/plans")}, "caddy": str(base / "bin/caddy"),
                  "tools": str(base / "tools"), "engine": {"daemonId": "ENGINE"}, "measure": {"network": "n" * 64, "config": {"User": "1000:1000"}},
                  **json.loads(sys.argv[5])}
    setup.place(setup.done["verify"])
    print(json.dumps({"saved": setup.compose(), "host": str(setup.host)}))
except m.Stop as stop: print(json.dumps(stop.report))
`, program, at(choices + ".json"), at("."), process.execPath, JSON.stringify({ issuer: { issuerDigest: issuer.issuerDigest, trust: issuer.trust },
    identities: { redirect: { tls: redirect, records: redirectRecords(redirect, "203.0.113.10") } }, ...done })])).stdout) as
    { saved: { files: Record<string, string> }; host: string; error?: string; reason?: string };

  // The first composition is strict about both files.
  const leaf = await readFile(redirect.tlsCertFile), admission = await readFile(ensMirrorAdmissionFile);
  await rm(redirect.tlsCertFile);
  assert.equal((await step()).error, "command_failed");
  await writeFile(redirect.tlsCertFile, leaf, { mode: 0o600 });
  await rm(ensMirrorAdmissionFile);
  assert.deepEqual(await step(), { error: "host_setup_ens_mirror_admission_missing" });
  await writeFile(ensMirrorAdmissionFile, admission, { mode: 0o600 });
  const first = await step();
  assert.equal(hash(await readFile(join(first.host, "provision.json"))), first.saved.files["provision.json"]);

  const provisioned = { prepare: { host: first.host }, provisioned: true };
  await rm(redirect.tlsCertFile);
  await rm(ensMirrorAdmissionFile);
  assert.deepEqual(await step(provisioned), first);
  assert.deepEqual(await step(provisioned, "changed"), { error: "inputs_changed_after_prepare" });
  // A lost approved set is refused. Composing it again would give it a new time
  // window. Both names are sound here, so only that rule can refuse.
  await writeFile(redirect.tlsCertFile, leaf, { mode: 0o600 });
  await writeFile(ensMirrorAdmissionFile, admission, { mode: 0o600 });
  const { host } = await step({}, "redirect-only");
  await rm(host, { recursive: true });
  assert.equal((await step({ prepare: { host }, provisioned: true }, "redirect-only")).reason, "host_setup_approved_files_missing");
});
