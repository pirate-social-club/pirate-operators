// A pre-enrollment custody exception could hide lost delivery. A signed but
// unrelated packet could replace the attachment, or a return could start a
// second writer while the old installation still answers outbound questions.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { issue, trust as registrarTrust } from "./fixtures/primary-service-key.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";

// Link the host and its fixtures only after the disposable registrar hook is installed.
const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { requireRegistrarPins } = await import("../deploy/linux/primary-admission.ts");
const { permitHostReturn, placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { placeCommunityReturn } = await import("../deploy/linux/community-return-files.ts");
const { assertStartAllowed, RETURN_GUARD } = await import("../deploy/linux/maintenance-guard.ts");
const { nativeCanonical, nativeDigest } = await import("../packages/community/native-business-binding.ts");
const { hashJson, hashText } = await import("../packages/community/common.ts");
const { authenticateInstalledWeb2ManagedServiceInputs } = await import("../deploy/linux/web2-managed-service-inputs.ts");
const { preservedCollector } = await import("../deploy/linux/web2-state-preserving-upgrade.ts");
const { managedServicesFixture } = await import("./fixtures/managed-first-song-services.ts");

test("upgrade and copy require the installed route, attached custody and matching registration revision", async t => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  t.after(f.close);
  const { record, trust, installationId, provisionSigner: sign } = await f.linuxInputs();
  const { scope, registrationOriginal, custody, configurationSha256 } = f.registration;
  const { profile } = f.packageInputs().recognition.body;
  const original = sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
    publisher: scope.publisher, siteOrigin: scope.origin, configurationSha256,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const configuration = f.chain.current();
  const target = await f.chain.deployLearningResultsV5();
  const revision = { ...configuration, configurationRevision: 2, learningRecords: target };
  const practice = sign({ ...original.body, configurationSha256: hashJson(revision) });
  const packet = sign({ ...record.body, managedProfileGeneration: 1, collector: { original, practice } });
  const installed = authenticateInstalledWeb2ManagedServiceInputs(packet, trust, installationId);
  const ordinary = authenticateInstalledWeb2ManagedServiceInputs(record, trust, installationId);
  const activation = { managedProfileHash: record.body.managedProfileHash, managedProfileGeneration: 1,
    attachment: { selection: f.selection, custodyBindingDigest: custody.custodyBindingDigest } };
  const policy = { installationId, origin: scope.origin, publisherCustody: custody, ingress: { tls: { kind: "hns-primary" as const } } };
  const plain = { ...policy, ingress: { tls: { kind: "public-acme" as const } } };
  assert.equal(preservedCollector(configuration, plain, undefined, undefined), undefined);
  assert.equal(preservedCollector(configuration, plain, ordinary, activation), undefined);
  assert.throws(() => preservedCollector(configuration, plain, installed, activation), /collector_selection_unexpected/);
  assert.throws(() => preservedCollector(configuration, policy, undefined, activation), /managed_inputs_unavailable/);
  assert.throws(() => preservedCollector(configuration, policy, ordinary, activation), /collector_selection_required/);
  assert.throws(() => preservedCollector(configuration, policy, installed, activation), /invalid_fields/);
  assert.throws(() => preservedCollector(configuration, policy, installed, undefined, target), /collector_attachment_changed/);
  for (const change of [{ managedProfileGeneration: 2 }, { managedProfileHash: hashText("other profile") },
    { attachment: { ...activation.attachment, custodyBindingDigest: hashText("other publisher") } },
    { attachment: { ...activation.attachment, selection: { ...f.selection, admissionReference: "different" } } }])
    assert.throws(() => preservedCollector(configuration, policy, installed, { ...activation, ...change }, target), /collector_attachment_changed/);
  assert.throws(() => preservedCollector(configuration, { ...policy, publisherCustody: { ...custody, generation: 2 } },
    installed, activation, target), /collector_attachment_changed/);
  const verify = preservedCollector(configuration, policy, installed, activation, target);
  assert(verify);
  const first = { transactionHash: registrationOriginal.transactionHash, configurationRevision: 1,
    configurationSha256: configurationSha256.slice(2) };
  verify(first);
  verify({ ...first, configurationRevision: 2, configurationSha256: hashJson(revision).slice(2) });
  for (const change of [{ transactionHash: hashText("other registration") }, { configurationRevision: 2 },
    { configurationRevision: 3 }, { configurationSha256: "0".repeat(64) }])
    assert.throws(() => verify({ ...first, ...change }), /collector_registration_changed/);
  assert.equal(f.attachCalls(), 0);
  t.diagnostic(JSON.stringify({ original: configurationSha256, practice: practice.body.configurationSha256 }));
});

test("placing a primary copy retains delivery and registration but cannot authorize a former writer's replacement", async t => {
  assert.deepEqual(requireRegistrarPins(), [registrarTrust], "host admission must use the disposable fixture registrar");
  const f = await closedCopy(t, false);
  const { opened, state, keys, setup, copySha256 } = f.request;
  const managed = "service/service-secrets/managed-inputs.json", wizard = "wizard/web2-wizard-original.json";
  const signing = "wizard/web2-signing-sidecar.json";
  const read = async (path: string) => JSON.parse(await readFile(join(state, path), "utf8"));
  const before = JSON.parse(await readFile(join(opened, "state", wizard), "utf8"));
  // The historical copy fixture predates catalog admission. Use the catalog
  // policy from its actual host setup for the signed installation in the copy.
  const original = JSON.parse(f.nativePlan(f.policy.hostFingerprint));
  const provisioned = JSON.parse(await readFile(f.savedProvision, "utf8"));
  original.record.body.draft.configuration.policies = provisioned.wizard.configuration.policies;
  original.record = f.sign(original.record.body);
  const db = new DatabaseSync(join(opened, "state/data/db/community.sqlite"));
  try {
    db.prepare("UPDATE native_application_original SET original_json=?,original_digest=? WHERE singleton=1")
      .run(nativeCanonical(original), nativeDigest(original));
  } finally { db.close(); }
  // Placement transports opaque bytes. A damaged packet must never turn this into an ordinary site.
  const delivery = [managed, managed + ".attended-request", managed + ".attended-proof", "admission/web2-publishing-activation.json"];
  for (const path of delivery) await f.put(join(opened, "state", path), "retained " + path);
  await f.put(join(opened, "state", signing), { schema: "pirate.web2-signing-sidecar/1",
    attachment: { digest: hashText("prior permission") }, attachmentPending: false });
  const place = () => placeCommunityReturn({ opened, state, keys, setup, copySha256 });
  await place();
  const journal = await read(wizard);
  assert.deepEqual(journal.enrollment, before.enrollment);
  assert.equal(journal.phase, "registered");
  assert.equal(journal.installPlan, null);
  assert.deepEqual(await read(signing), { schema: "pirate.web2-signing-sidecar/1",
    attachment: { digest: hashText("prior permission") }, attachmentPending: true });
  for (const path of delivery) {
    const target = path === delivery.at(-1) ? join(state, "returned/state", path) : join(state, path);
    assert.equal(await readFile(target, "utf8"), "retained " + path);
  }
  const plans = join(state, "plans"), provision = join(setup, "provision.json");
  await f.put(provision, { bindingPolicyBody: f.policy });
  const permit = () => permitHostReturn({ state, plans, issuerDir: join(keys, "issuer"), provision });
  await assert.rejects(permit(), { message: "community_return_not_placed" });
  await rm(join(state, managed));
  await f.put(provision, { bindingPolicyBody: { ...f.policy, ingress: { tls: { kind: "public-acme" } } } });
  await place();
  await assert.rejects(readFile(join(state, managed)), { code: "ENOENT" });
  await assert.rejects(permit(), { message: "community_return_not_placed" });
  assert.deepEqual(await read(wizard), journal);
  assert.deepEqual(await readdir(plans), []);
  assert.deepEqual(await read("maintenance/maintenance-guard.json"), { schema: RETURN_GUARD, copySha256 });
  t.diagnostic(JSON.stringify({ phase: journal.phase, registrationCount: journal.enrollment.operations.length, held: true }));
});

// Stop the real setup between recording the placement and removing the opened
// directory. Only the machine, terminal and earlier shipment steps are simulated.
async function setupReturn(request: Awaited<ReturnType<typeof closedCopy>>["request"], shipment: string,
  mode: "place" | "resume" | "permit" | "unsynced" | "interrupted" | "receipt" | "space" | "short", answer = "It is gone") {
  const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, os, sys
from pathlib import Path
linux, node, hook, mode, answer, shipment = sys.argv[1:7]
r = json.loads(sys.argv[7])
spec = importlib.util.spec_from_file_location("setup", Path(linux) / "web2-host-setup-cli.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
class Machine(m.Host):
    setup = keys = library = Path(r["setup"]).parent
    docker = str(setup / "no-docker")
    updates = type(m.Host.updates)(setup / "system")
    def discard_mounts(self, devices): return []
    def space(self, path):
        if Path(path) != Path(r["state"]): return 1, 100 << 30
        spare = {"space": 1 << 20, "short": 0, "unsynced": 1 << 20}.get(mode, 1 << 30)
        return 2, (13 << 30) + spare
    def account(self, *args): pass
    def own(self, path): pass
    def interactive(self): return True
    def ask(self, prompt):
        if mode not in ("place", "unsynced", "receipt"): raise RuntimeError("asked twice")
        return answer if "It is gone" in prompt else r["oldServer"]
    def tools(self, release): return [node, "--import", hook], Path(linux)
    def identity(self): return {}
    def environment(self, home):
        return {**super().environment(home), "TEST_REGISTRAR_SPKI": os.environ["TEST_REGISTRAR_SPKI"]}
class Setup(m.Setup):
    def together(self, *args): pass
    def place(self, *args): self.state = Path(r["state"])
    def directory(self, *args): pass
    def save(self, name, value):
        if mode == "receipt" and name == "returned": raise m.Stop("receipt_only")
        if mode == "unsynced" and name == "returned":
            sync = os.fsync
            def interrupt(fd):
                if os.path.samestat(os.fstat(fd), self.root.stat()): raise m.Stop("directory_sync_failed")
                sync(fd)
            os.fsync = interrupt
        super().save(name, value)
        if name == "returned": raise m.Stop("placed")
    def issuer(self): raise m.Stop("cleaned")
s = Setup(Machine(), dict(hostname=r["hostname"], hostnameMode="hns-primary", serverIpv4=r["serverIpv4"],
    returning=dict(directory=r["opened"], copySha256=r["copySha256"]), shipment=dict(sha256=shipment),
    features=[], ports={}, drawingSender=False, serviceUser="u"))
s.root, s.keys = Path(r["setup"]), Path(r["keys"])
s.inbox, s.release = s.root / "inbox", Path(r["migrationPlan"]).parent
s.host = s.root / "public/host-0123456789abcdef"
(s.root / "requests").mkdir(mode=0o700, exist_ok=True)
s.done = dict(verify=dict(plans=str(Path(r["state"]) / "plans")), clear=True, tools=str(s.release), engine=r["machine"],
              shipment=shipment, image=True, folders=True)
try:
    s.recorded()
    if mode in ("space", "short"):
        s.space()
        raise m.Stop("room")
    if mode == "interrupted":
        unlink = os.unlink
        def interrupt(path, *, dir_fd=None):
            unlink(path, dir_fd=dir_fd)
            if Path(path).name == "copy-sha256": raise m.Stop("marker_removed")
        os.unlink = interrupt
    if mode == "permit": print(json.dumps(s.step("return_permit", s.permit_return)))
    else: s.steps()
except m.Stop as stop: print(json.dumps(stop.report.get("reason", stop.report["error"])))
`, join(import.meta.dirname, "../deploy/linux"), process.execPath, join(import.meta.dirname, "fixtures/primary-service-key.ts"),
    mode, answer, shipment, JSON.stringify(request)], { env: { ...process.env, TEST_REGISTRAR_SPKI: registrarTrust.spki } });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

for (const upgraded of [false, true]) test(`guarded catalog setup after ${upgraded ? "upgrade at reused address" : "first install at new address"}`, async t => {
  const { composeHost } = await import("../deploy/linux/web2-host-compose.ts");
  const { selectionFor } = await import("../packages/release/managed-publishing-admission.ts");
  const { ownerAuthorizationTypedData } = await import("../packages/community/owner-authorization-typed-data.ts");
  const { web2PublishingActivationBodyFor } = await import("../packages/community/web2-publishing-activation.ts");
  const { canonicalDigest, verifyRecord } = await import("../deploy/linux/installed-records.ts");
  const { acceptPrimaryApproval, primaryAdmission } = await import("../deploy/linux/primary-admission.ts");
  const { renewalFixture } = await import("./fixtures/web2-publishing-renewal.ts");
  const { runHostCompose } = await import("../deploy/linux/web2-host-compose-cli.ts");
  const f = await closedCopy(t, false);
  const { opened, setup, state, keys, copySha256 } = f.request;
  const backend = "service/service-secrets/backend.json", managed = "service/service-secrets/managed-inputs.json";
  const journal = "wizard/web2-wizard-original.json";
  const put = (name: string, value: unknown) => f.put(join(opened, "state", name), value);
  const read = async (name: string) => JSON.parse(await readFile(join(state, name), "utf8"));

  // Use the fixture's original catalog registration, with this host label,
  // copied publisher and registrar enrollment. No renewal is performed.
  const credential = "c".repeat(43);
  const m = await renewalFixture(credential, { publisher: f.original.addresses.publisher as `0x${string}`,
    attendedInstallationId: f.policy.installationId });
  const { body } = m.installed(m.config("return", m.clock.now - 30, m.clock.now + 3600));
  const { scope, configurationSha256 } = body.registration.body;
  const enrollment = { ...m.draft.enrollment, enrollmentId: f.ids.enrollmentId };
  const draft = { ...m.draft, enrollment };
  const profile = draft.configuration.policies.recognition!;
  const custody = { keyReference: "publisher", generation: 1, installationId: body.installationId, publisher: scope.publisher };
  const registration = m.service.sign({ ...body.registration.body, scope: { ...scope, enrollmentId: enrollment.enrollmentId },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) } });
  const original = m.service.sign<CollectorSelection>({ schema: "pirate.recognition-collector/1", configurationSha256,
    communityId: scope.communityId, installationId: scope.installationId, publisher: scope.publisher,
    siteOrigin: scope.origin, serviceOrigin: profile.origin, signer: profile.signer });
  const packet = m.host.sign({ ...body, registration, collector: { original } });
  const services = { ...f.fresh.services, controller: scope.controller, recognition: profile, managedInputsTrust: m.host.trust };
  const { files } = f.bootstrap, sourceHashes = { "services/community-application.ts": files["source/services/community-application.ts"]! };
  const bootstrap = { ...f.bootstrap, sourceHashes, artifactDigest: "0x" + canonicalDigest(files),
    sourceDigest: "0x" + canonicalDigest(sourceHashes), sourceRoot: join(f.bootstrap.root, "source") };
  const priorRoot = join(opened, upgraded ? "successor" : "first");
  const prior = { ...bootstrap, root: priorRoot, sourceRoot: join(priorRoot, "source") };
  // The attended receiver names an absolute file on each machine. The
  // opened directory is a transport location, never that installed path.
  const oldFacts = { ...f.fresh.facts, daemonId: "PRIOR",
    paths: { ...f.fresh.facts.paths, state, plans: join(state, "plans") } };
  // Use the original upstream CA at the installed path only while composing the prior host.
  const priorCa = join(state, "inputs/upstream-ca.crt");
  await f.put(priorCa, await readFile(f.policy.ingress.upstreamCaFile));
  const old = { ...(await composeHost({ ...f.fresh, facts: oldFacts, services, bootstrap: prior })).provision.bindingPolicyBody,
    generation: upgraded ? 2 : 1 };
  await rm(priorCa);
  await acceptPrimaryApproval({ ...old.ingress, configurationFile: f.policy.ingress.configurationFile }, f.ids,
    issue({ ...f.approval, sequence: f.approval.sequence + 1, hostFingerprint: old.hostFingerprint }));
  const local = "service/web2-local-installation.json", trust = f.fresh.issuer.trust;
  const installed = { schema: "pirate.web2-local-installation/1", trust, release: f.sign(prior),
    runtimeProfileFile: join(opened, "state/service/web2-runtime-profile.json") };
  const gate = { managedInputsFile: join(state, managed), inputsTrust: m.host.trust };
  await put(backend, { bindingPolicy: f.sign(old), bootstrap: installed.release, trust, managedInputsTrust: m.host.trust,
    managedInputsFile: gate.managedInputsFile });
  await put(local, installed);
  const { firstImport, acceptImport, verifyAttendedRole } = await import("../deploy/linux/web2-attended-import.ts");
  const delivery = { commitment: hashText("install"), initialized: hashText("initialized"), record: packet };
  const receiver = { ...gate, schema: "pirate.attended-managed-import/1", installationId: body.installationId,
    credential: registration.body.credential, planDigest: "3".repeat(64), registrationHash: m.transactionHash,
    sealDigest: hashJson(delivery) };
  await f.put(gate.managedInputsFile + ".attended-request", { receiver, packet: delivery, approval: hashJson(receiver) });
  await f.put(join(opened, "keys/roles/service-auth.txt"), credential);
  await acceptImport((await firstImport(gate, body.installationId))!, { async assertHeld() {} },
    async approval => (await verifyAttendedRole(gate, body.installationId, Buffer.from(credential), approval))!);
  for (const suffix of ["", ".attended-proof", ".attended-request"])
    await rename(gate.managedInputsFile + suffix, join(opened, "state", managed + suffix));
  await put(journal, { schema: "pirate.web2-wizard-original/1", revision: 2, enrollment });
  const native = JSON.parse(f.nativePlan(old.hostFingerprint));
  const plan = { ...native.record.body, draft, releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest, enrollment: { ...native.record.body.enrollment,
      transactionHash: m.transactionHash, configurationSha256: configurationSha256.slice(2) } };
  const release = { ...native.release.body, artifactDigest: bootstrap.artifactDigest, sourceDigest: bootstrap.sourceDigest,
    graph: { ...native.release.body.graph, directoryRuntimeBinding: nativeCanonical(draft.deployment) } };
  native.record = f.sign(upgraded ? { ...plan, releaseArtifactDigest: hashText("first release") } : plan);
  native.release = f.sign(upgraded ? { ...release, artifactDigest: hashText("first release") } : release);
  const selection = selectionFor(registration.body);
  const { communityId, ownerWallet, policy: grantPolicy, validFrom, expiresAt } = selection.grant;
  const authorization = { schema: "pirate.owner-publishing-authorization/2" as const,
    communityId, ownerWallet, policy: grantPolicy, validFrom, expiresAt };
  const attachment = { schema: "pirate.web2-publishing-attachment/1" as const, selection,
    authorization: { authorization, signature: await m.controller.signTypedData(ownerAuthorizationTypedData(authorization, draft.configuration)) },
    custodyBindingDigest: registration.body.custody.custodyBindingDigest };
  const activation = f.sign(web2PublishingActivationBodyFor({ plan: native.record.body,
    managedProfileHash: body.managedProfileHash as `0x${string}`, managedProfileGeneration: body.managedProfileGeneration,
    attachment: { ...attachment, digest: hashJson(attachment) } }));
  await put("admission/web2-publishing-activation.json", activation);
  const snapshot = `UPDATE _pirate_web2_schema SET schema_json=(
    SELECT json_group_array(json_array(type,name,tbl_name,sql))
    FROM (SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name))`;
  const db = new DatabaseSync(join(opened, "state/data/db/community.sqlite"));
  try {
    db.prepare("UPDATE native_application_original SET original_json=?,original_digest=? WHERE singleton=1")
      .run(nativeCanonical(native), nativeDigest(native));
    db.exec("ALTER TABLE application_identity ADD community_id TEXT; ALTER TABLE application_identity ADD community_origin TEXT");
    db.prepare("INSERT INTO application_identity VALUES(1,?,?)").run(enrollment.communityId, draft.origin);
    for (const table of ["_pirate_web2_schema", "_pirate_linux_migrations"]) {
      db.exec("ALTER TABLE " + table + " ADD release_sha256 TEXT");
      db.prepare("UPDATE " + table + " SET release_sha256=?").run(f.plan.releaseSha256);
    }
    if (upgraded) {
      db.exec("CREATE TABLE _pirate_web2_active_release(singleton INTEGER,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)");
      const upgrade = {
        schema: "pirate.web2-native-application-upgrade/1", trust, durableScope: native.durableScope,
        originalDigest: nativeDigest(native), previousGeneration: 1, previousPlanDigest: nativeDigest(native.record.body),
        previousReleaseSha256: "1".repeat(64), releaseSha256: f.plan.releaseSha256,
        record: f.sign({ ...plan, generation: 2 }), release: f.sign(release),
      };
      db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,2,?,?,?)")
        .run(nativeDigest(native), nativeDigest(upgrade), f.plan.releaseSha256, nativeCanonical(upgrade));
    }
    db.exec(`CREATE TABLE native_business_bindings(original_digest TEXT);
      CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER native_business_no_update BEFORE UPDATE ON native_business_bindings
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      ALTER TABLE _pirate_web2_schema ADD schema_json TEXT;`);
    db.prepare("INSERT INTO native_business_bindings VALUES(?)").run(nativeDigest(native));
    db.exec(snapshot);
  } finally { db.close(); }

  const { hash } = await import("../deploy/linux/backend-state.ts");
  const inbox = join(setup, "inbox"), head = bootstrap.sourceHead;
  const ship = async (value: object) => {
    const manifest = { sourceHead: head, oci: { planDirectory: join(state, "plans") } };
    const entry = (text: string) => ({ size: Buffer.byteLength(text), sha256: hash(text) });
    const index = { schema: "pirate.web2-release-shipment/1", files: {
      "bootstrap-body.json": entry(JSON.stringify(value)), "release-build-manifest.json": entry(JSON.stringify(manifest)),
      "release-primary.tar": entry("archive"), "image.tar": entry("image"), "web2-release-shipment-cli.py": entry("receiver"),
    } };
    await f.put(join(inbox, "release-build-manifest.json"), manifest);
    await f.put(join(inbox, "bootstrap-body.json"), value);
    await f.put(join(inbox, "shipment.json"), index);
    return hash(JSON.stringify(index));
  };
  const requestHost = { ...f.request, hostnameMode: "hns-primary" as const,
    serverIpv4: upgraded ? f.request.oldServer : f.request.serverIpv4 };
  const place = (shipmentSha256: string) => placeHostReturn({ ...requestHost, shipmentSha256 }, f.look);
  const before = async () => {
    assert.deepEqual(await readdir(join(state, "maintenance")), []);
    assert.deepEqual(await readdir(join(state, "data")), []);
    assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
    assert.deepEqual(f.reads, []);
  };
  const rebuiltFiles = { ...files, "application.mjs": hash("other build") };
  const rebuilt = { ...bootstrap, files: rebuiltFiles, artifactDigest: "0x" + canonicalDigest(rebuiltFiles) };
  const otherSources = { ...sourceHashes, "services/community-application.ts": hash("other source") };
  for (const other of [rebuilt, { ...bootstrap, sourceHashes: otherSources, sourceDigest: "0x" + canonicalDigest(otherSources) }]) {
    await assert.rejects(place(await ship(other)), /community_return_release_unverified/);
    await before();
  }
  const shipment = await ship(bootstrap);
  await f.put(join(inbox, "bootstrap-body.json"), rebuilt);
  await assert.rejects(place(shipment), /community_return_release_unverified/);
  await f.put(join(inbox, "bootstrap-body.json"), bootstrap);
  await rm(join(opened, "state", local));
  assert.equal(await setupReturn(requestHost, shipment, "place"), "community_return_release_unverified");
  await before();
  for (const damaged of ["{", { ...installed, release: { body: prior } },
    { ...installed, release: { ...installed.release, body: rebuilt } }, { ...installed, release: f.sign(rebuilt) }]) {
    await put(local, damaged);
    await assert.rejects(place(shipment), /community_return_release_unverified/);
    await before();
  }
  await put(local, installed);
  await assert.rejects(placeHostReturn({ ...requestHost, shipmentSha256: shipment, state: join(state, "other") }, f.look),
    /community_return_delivery_changed/);
  await before();
  const activationPath = "admission/web2-publishing-activation.json";
  for (const path of [managed, activationPath, managed + ".attended-proof"]) {
    const file = join(opened, "state", path), bytes = await readFile(file);
    await rm(file);
    await assert.rejects(place(shipment), { code: "ENOENT" });
    await before();
    await f.put(file, bytes);
  }
  if (upgraded) assert.equal(await setupReturn(requestHost, shipment, "place", "no"), "return_not_confirmed");
  else await assert.rejects(place(shipment), /community_return_old_site_answers/);
  await before();
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  // The state disk has room for the remaining records but not a second media copy.
  // A partial placement, stale receipt, changed guard or damaged files cannot earn that space.
  await put("data/objects/song", Buffer.alloc(2 << 20));
  const room = () => setupReturn(requestHost, shipment, "space");
  assert.equal(await room(), "disk_space_insufficient");
  // A durable receipt without a saved step must not bless a damaged destination on retry.
  assert.equal(await setupReturn(requestHost, shipment, "receipt"), "receipt_only");
  const baseline = await read("returned/site.json");
  const receiptFile = join(state, "returned/placed.json"), siteFile = join(state, "returned/site.json");
  const guardFile = join(state, "maintenance/maintenance-guard.json");
  const savedReceipt = await read("returned/placed.json");
  assert.equal(await room(), "room");
  assert.equal(await setupReturn(requestHost, shipment, "short"), "disk_space_insufficient");
  await rm(siteFile); // The receipt can reach disk before the account baseline.
  assert.equal(await room(), "room");
  await assert.rejects(readFile(siteFile), { code: "ENOENT" });
  await f.put(siteFile, baseline);
  await rm(receiptFile);
  assert.equal(await room(), "disk_space_insufficient");
  await f.put(receiptFile, { ...savedReceipt, copySha256: "0".repeat(64) });
  assert.equal(await room(), "disk_space_insufficient");
  await f.put(receiptFile, { ...savedReceipt, pinsSha256: "0".repeat(64) });
  assert.equal(await room(), "disk_space_insufficient");
  await f.put(receiptFile, savedReceipt);
  await f.put(join(opened, "copy-sha256"), "0".repeat(64));
  assert.equal(await room(), "disk_space_insufficient");
  await f.put(join(opened, "copy-sha256"), copySha256);
  await f.put(guardFile, { schema: RETURN_GUARD, copySha256: "0".repeat(64) });
  assert.equal(await room(), "disk_space_insufficient");
  await f.put(guardFile, { schema: RETURN_GUARD, copySha256 });
  assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
  assert.equal(JSON.parse(await readFile(join(setup, "steps.json"), "utf8")).returned, undefined);
  const packetBytes = await readFile(join(opened, "state", managed));
  await rm(join(state, managed));
  await assert.rejects(place(shipment), { code: "ENOENT" });
  await f.put(join(state, managed), packetBytes);
  // A same-size substitution must not become the baseline on receipt replay.
  const media = join(keys, "roles/media.bin"), otherRole = await readFile(join(keys, "roles/channel.bin"));
  const savedMedia = await readFile(join(opened, "keys/roles/media.bin"));
  await f.put(media, otherRole);
  assert.equal(await room(), "disk_space_insufficient");
  await assert.rejects(place(shipment), /community_return_placement_changed/);
  assert((await readFile(media)).equals(otherRole));
  await f.put(media, savedMedia);
  assert.equal(await setupReturn(requestHost, shipment, "unsynced"), "directory_sync_failed");
  assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
  assert.deepEqual(await read("returned/site.json"), baseline);
  // Keep the nanosecond directory timestamp exact across these corruptions.
  const steps = join(setup, "steps.json"), rawSteps = await readFile(steps), savedSteps = JSON.parse(rawSteps.toString());
  const placed = savedSteps.returned;
  assert.match(placed.placementDigest, /^[a-f0-9]{64}$/);
  for (const placementDigest of [undefined, "0".repeat(64)]) {
    await f.put(steps, { ...savedSteps, returned: { ...placed, placementDigest } });
    assert.equal(await setupReturn(requestHost, shipment, "resume"), "return_placement_unconfirmed");
    assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
  }
  await f.put(steps, rawSteps);
  const archived = join(state, "returned/state", local);
  await f.put(archived, { ...installed, release: f.sign(rebuilt) });
  assert.equal(await setupReturn(requestHost, shipment, "resume"), "community_return_release_unverified");
  assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
  await f.put(archived, installed);
  const heldBeforeCleanup = async (reason: string) => {
    assert.equal(await setupReturn(requestHost, shipment, "resume"), reason);
    assert.equal(await readFile(join(opened, "copy-sha256"), "utf8"), copySha256);
    assert.deepEqual(await read("maintenance/maintenance-guard.json"), { schema: RETURN_GUARD, copySha256 });
    assert.deepEqual(await read("returned/site.json"), baseline);
    assert.deepEqual(await readdir(join(state, "plans")), []);
  };
  for (const file of [join(state, managed), join(state, "returned/state", activationPath),
    join(state, managed + ".attended-request"), join(keys, "roles/service-auth.txt")]) {
    const bytes = await readFile(file);
    await rm(file);
    await heldBeforeCleanup("host_setup_fs_enoent");
    await f.put(file, bytes);
  }
  // A saved step is no proof that the replacement still has usable keys or
  // the prior registrar decision. Verification must leave each gap untouched.
  for (const [root, path, reason] of [
    ["keys", "roles/publisher.bin", "host_setup_fs_enoent"],
    ["keys", "issuer/issuer-ed25519.pkcs8.der", "host_setup_fs_enoent"],
    ["state", "wizard/primary-approval.json", "hns_primary_approval_missing"],
  ] as const) {
    const source = join(opened, root, path), file = join(requestHost[root], path);
    const bytes = await readFile(source);
    await rm(file);
    await heldBeforeCleanup(reason);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert((await readFile(source)).equals(bytes));
    await f.put(file, bytes);
  }
  await f.put(media, otherRole);
  await heldBeforeCleanup("community_return_placement_changed");
  assert((await readFile(join(opened, "keys/roles/media.bin"))).equals(savedMedia));
  await f.put(media, savedMedia);
  const proof = managed + ".attended-proof", savedProof = await read(proof);
  await f.put(join(state, proof), { ...savedProof, mac: "0".repeat(64) });
  await heldBeforeCleanup("community_return_delivery_changed");
  await f.put(join(state, proof), await readFile(join(opened, "state", proof)));
  const migration = await readFile(f.request.migrationPlan);
  await f.put(f.request.migrationPlan, Buffer.concat([migration, Buffer.from("\n")]));
  await heldBeforeCleanup("community_return_release_unverified");
  await f.put(f.request.migrationPlan, migration);
  const sourceDb = join(opened, "state/data/db/community.sqlite"), placedFile = join(state, "data/db/community.sqlite");
  const intact = await readFile(sourceDb);
  // Even a matching snapshot cannot substitute for the trigger cutover requires.
  for (const sql of ["DROP TRIGGER native_business_no_update; " + snapshot,
    "UPDATE _pirate_web2_schema SET schema_json='[]'"]) {
    const placedDb = new DatabaseSync(placedFile);
    try { placedDb.exec(sql); } finally { placedDb.close(); }
    await heldBeforeCleanup("community_return_release_unverified");
    assert((await readFile(sourceDb)).equals(intact));
    await f.put(placedFile, intact);
  }
  const changes = ["_pirate_web2_schema.manifest_sha256", "_pirate_linux_migrations.sha256",
    ...(upgraded ? ["_pirate_web2_active_release.upgrade_digest"] : [])];
  for (const change of changes) {
    const [table, column] = change.split(".");
    const placedDb = new DatabaseSync(join(state, "data/db/community.sqlite"));
    try {
      const previous = placedDb.prepare(`SELECT ${column} AS value FROM ${table} WHERE rowid=1`).get()!;
      const update = placedDb.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=1`);
      update.run("0".repeat(64));
      await heldBeforeCleanup("community_return_release_unverified");
      assert.equal(typeof previous.value, "string");
      update.run(String(previous.value));
    } finally { placedDb.close(); }
  }
  // Reversing an UPDATE still changes SQLite's file header.
  await f.put(placedFile, intact);
  assert.equal(await setupReturn(requestHost, shipment, "interrupted"), "marker_removed");
  const pending = join(dirname(opened), ".return-cleanup-" + placed.cleanup.tag);
  await assert.rejects(readFile(join(pending, "copy-sha256")), { code: "ENOENT" });
  await rm(join(state, managed));
  assert.equal(await setupReturn(requestHost, shipment, "resume"), "host_setup_fs_enoent");
  await readdir(pending);
  await f.put(join(state, managed), packetBytes);
  await f.put(media, otherRole);
  assert.equal(await setupReturn(requestHost, shipment, "resume"), "community_return_placement_changed");
  await readdir(pending);
  await f.put(media, savedMedia);
  assert.equal(await setupReturn(requestHost, shipment, "resume"), "cleaned");
  await assert.rejects(readdir(pending), { code: "ENOENT" });
  await assert.rejects(readdir(opened), { code: "ENOENT" });
  assert.equal(f.reads.length, Object.keys(f.original.addresses).length);
  const moved = await f.moved(placed.names.hns.primary.tls);
  const { provision } = await composeHost({ ...moved, services, bootstrap,
    facts: { ...moved.facts, serverIpv4: requestHost.serverIpv4 } });
  const policy = provision.bindingPolicyBody, plans = moved.facts.paths.plans;
  const file = join(setup, "public/host-0123456789abcdef/provision.json");
  await f.put(file, provision);
  await f.put(policy.graph.migrationPlanFile, migration);
  await f.put(join(keys, "signed/binding-policy.json"), f.sign(policy));
  await f.put(join(keys, "signed/bootstrap.json"), f.sign(provision.bootstrapBody));
  const request = { state, plans, issuerDir: moved.facts.paths.issuer, provision: file,
    copySha256, placementDigest: placed.placementDigest };
  const permit = async (change = {}) => {
    const path = join(setup, "requests/return-permit.json");
    await f.put(path, { ...request, ...change });
    return runHostCompose("return-permit", path);
  };
  const held = async () => {
    await assert.rejects(assertStartAllowed(join(state, "maintenance")), /deployment_in_maintenance/);
    assert.equal(await primaryAdmission(policy.ingress, f.ids, true), "hns_primary_approval_mismatch");
    assert.deepEqual(await read("maintenance/maintenance-guard.json"), { schema: RETURN_GUARD, copySha256 });
    await assert.rejects(readFile(join(state, "admission/web2-publishing-activation.json")), { code: "ENOENT" });
  };
  await assert.rejects(permit({ placementDigest: undefined }), /community_return_not_placed/);
  await assert.rejects(permit({ copySha256: "0".repeat(64) }), /community_return_other_copy/);
  await assert.rejects(permit({ placementDigest: "0".repeat(64) }), /community_return_placement_changed/);
  await f.put(archived, { ...installed, release: { body: prior } });
  await assert.rejects(permit(), /community_return_release_unverified/);
  await f.put(archived, installed);
  await f.put(join(keys, "signed/bootstrap.json"), f.sign(rebuilt));
  await assert.rejects(permit(), /community_return_release_unverified/);
  await f.put(join(keys, "signed/bootstrap.json"), f.sign(bootstrap));
  await f.put(file, { ...provision, bindingPolicyBody: old });
  await assert.rejects(permit(), /community_return_policy_changed/);
  await f.put(file, provision);
  const saved = await read(journal);
  await f.put(join(state, journal), { ...saved, enrollment: { ...enrollment, operations: [] } });
  await assert.rejects(permit(), /community_return_other_community/);
  await f.put(join(state, journal), { ...saved, installPlan: native.record.body });
  await assert.rejects(permit(), /community_return_registration_changed/);
  await f.put(join(state, journal), saved);
  await f.put(join(state, managed), { ...packet, body: { ...packet.body, collector: {} } });
  await assert.rejects(permit(), /record_signature_invalid/);
  await rm(join(state, managed));
  await assert.rejects(permit(), { code: "ENOENT" });
  const other = m.service.sign({ ...registration.body, scope: { ...registration.body.scope, enrollmentId: hashText("other") } });
  await f.put(join(state, managed), m.host.sign({ ...packet.body, registration: other }));
  await assert.rejects(permit(), /community_return_registration_changed/);
  await f.put(join(state, managed), packet);
  const archivedActivation = join(state, "returned/state/admission/web2-publishing-activation.json");
  await rm(archivedActivation);
  await assert.rejects(permit(), { code: "ENOENT" });
  await f.put(archivedActivation, activation);
  assert.deepEqual(await readdir(plans), []);
  await held();

  const result = { copySha256, originalDigest: nativeDigest(native), hostFingerprint: policy.hostFingerprint };
  await f.put(join(state, "plans/web2-return.json"), f.sign({ ...result, originalDigest: "0".repeat(64) }));
  await assert.rejects(permit(), /community_return_permit_changed/);
  await held();
  await rm(join(state, "plans/web2-return.json"));
  assert.deepEqual(await setupReturn(requestHost, shipment, "permit"), result);
  assert.deepEqual(await permit(), result);
  const signed = await read("plans/web2-return.json");
  assert.deepEqual(verifyRecord(signed, moved.issuer.trust), { schema: "pirate.web2-community-return/1",
    installationId: body.installationId, durableScope: f.original.durableScope, communityId: scope.communityId, ...result });
  assert.deepEqual(await permit(), result);
  const receipt = await read("returned/placed.json");
  await f.put(join(state, "returned/placed.json"), { copySha256 });
  await assert.rejects(permit(), /community_return_placement_changed/);
  await f.put(join(state, "returned/placed.json"), receipt);
  const site = await read("returned/site.json");
  await f.put(join(state, "returned/site.json"), { ...site, readAt: site.readAt - 1 });
  await assert.rejects(permit(), /community_return_placement_changed/);
  await f.put(join(state, "returned/site.json"), site);
  const guard = join(state, "maintenance/maintenance-guard.json");
  await f.put(guard, { schema: RETURN_GUARD, copySha256: "0".repeat(64) });
  await assert.rejects(permit(), /community_return_guard_changed/);
  await f.put(guard, { schema: RETURN_GUARD, copySha256 });
  assert.deepEqual(await read("plans/web2-return.json"), signed);
  assert.deepEqual(await read(journal), saved);
  assert.deepEqual(await readdir(plans), ["web2-return.json"]);
  await held();
  t.diagnostic(JSON.stringify({ ...result, phase: saved.phase, guarded: true }));
});

test("a pre-catalog primary keeps the missing release warning", async t => {
  const f = await closedCopy(t, false);
  await rm(join(f.request.opened, "state/service/web2-local-installation.json"));
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const placed = await placeHostReturn({ ...f.request, hostnameMode: "hns-primary" }, f.look);
  assert("placed" in placed);
  assert.equal(placed.releaseWarning?.copyRelease, "missing");
  assert(placed.placed && !placed.placementDigest);
});
