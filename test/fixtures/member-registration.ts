// As in primary-admission, substitute only the public registrar pin inside
// this offline process. The restart case adds a disposable primary approval.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import type { Web2WizardView } from "../../apps/community-wizard/server/web2-setup.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const registrar = generateKeyPairSync("ed25519");
const trust = { keyId: "fixture", spki: registrar.publicKey
  .export({ type: "spki", format: "der" }).toString("base64") };
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([trust])) };
  return resolve(name, context);
} });
const { directoryInstanceId } = await import("../../packages/community/shared-identity.ts");
const { hash } = await import("../../deploy/linux/backend-state.ts");
const { signRecord, verifyRecord } = await import("../../deploy/linux/installed-records.ts");
const { createPhoneKey } = await import("../../deploy/linux/phone-address.ts");
const { acceptPrimaryApproval } = await import("../../deploy/linux/primary-admission.ts");
const { startPairedOperator } = await import("../../deploy/linux/bootstrap-local-target.ts");
const { createWeb2WizardRuntime } = await import("../../apps/community-wizard/server/web2-runtime.ts");
const { openProductionWeb2EnsMirror, openWeb2EnsMirrorOrDisable, readMemberPageForRecovery } = await import("../../deploy/linux/web2-ens-mirror.ts");
const { publicIngressFrom, startPublicIngress, inspectCommunityIngress } = await import("../../deploy/linux/public-ingress.ts");
const { ingressFixture } = await import("./linux-web2-installation.ts");
const { hostedOriginFixture, roles } = await import("./web2-hosted-origin.ts");
const { memberInstall, pageOrigin, ipv4, dashKey } = await import("./member-install.ts");
const cleanup: (() => Promise<void>)[] = [];
const t = { after(fn: () => Promise<void>) { cleanup.push(fn); } };
const f = await ingressFixture();
const results: string[] = [];
async function run() {
  const hostname = "upstream.test", origin = "https://" + hostname;
  const primaryChoice = { hostnameMode: "hns-primary" as const, hostname };
  const entrance = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
  const publication = process.argv[2] === "publish";
  const recovery = publication || process.argv[2] === "restart";
  const publicKey = recovery ? await createPhoneKey(f.ingress.dataDirectory) : dashKey;
  const phone = { ipv4, publicKey, revision: 2, origins: [pageOrigin] };
  const primaryIngress = publicIngressFrom({ ...f.ingress, origin, httpPort: 80, httpsPort: 443, phone,
    tls: { kind: "hns-primary", entrance, placement: { ipv4, ipv6: null, hostFingerprint: "1".repeat(64) } } });
  const preassignedCommunityKey = ("0x" + "d".repeat(64)) as `0x${string}`;
  const communityId = directoryInstanceId(6343, preassignedCommunityKey);
  const inputs = { hostedOrigin: undefined, primaryChoice, primaryIngress, preassignedCommunityKey };
  const setup = await hostedOriginFixture(t);
  // Simulate the absent directory entry before the first registration.
  setup.inputs.checkCommunityUnregistered = async id => {
    assert.equal(id, communityId);
    assert.equal(setup.pins.length, 0);
  };
  const prepare = async (page: Awaited<ReturnType<typeof setup.open>>) => {
    const saved = await page.send("identity-save", { revision: page.snapshot().revision, name: "Studio" });
    return page.send("prepare", { revision: saved.revision, ...roles, ...primaryChoice });
  };
  await assert.rejects(async () => {
    await prepare(await setup.open({ ...inputs, memberOrigins: [pageOrigin] }));
    assert.fail("unapproved registration proceeded with " + JSON.stringify(JSON.parse(setup.preparations[0]).config.app));
  }, /named_member_page_required/);
  assert.deepEqual([setup.attempts, setup.pins, setup.preparations], [[], [], []]);
  results.push("closed");

  const installer = await memberInstall(t, communityId, publicKey);
  const { admissionFile, rootCid, admission } = await installer.install();
  const installationId = installer.selected.installationId;
  const bindingPolicy = { installationId, origin, ingress: primaryIngress, preassignedCommunityKey,
    ensMirrorAdmissionSha256: hash(await readFile(admissionFile)),
    graph: { applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) }] },
  } as Web2RuntimeBindingPolicy;
  // The signed binding must list the exact installed page, including on restart.
  const issuer = await readFile(join(installer.selected.issuerDir, "issuer-ed25519.pkcs8.der"));
  const mirrorInputs = { admissionFile, trust: installer.trust, installationId,
    wizardDirectory: join(f.root, "config"), lease: f.lease,
    canonicalIngress: { port: 443, caFile: join(f.root, "ingress-ca.pem") } };
  const unlisted = { ...bindingPolicy, graph: { ...bindingPolicy.graph, applicationBindings: [] } };
  await assert.rejects(openProductionWeb2EnsMirror({ ...mirrorInputs,
    signedPolicy: signRecord(unlisted, installer.trust, issuer) }), /web2_ens_mirror_admission_pin_mismatch/);
  const signedPolicy = signRecord(bindingPolicy, installer.trust, issuer);
  const ensMirror = await openProductionWeb2EnsMirror({ ...mirrorInputs, signedPolicy });
  assert(ensMirror);
  const selected = { ...inputs, ensMirror };
  for (const change of [{ publicKey: Buffer.alloc(32).toString("base64url") }, { ipv4: "192.0.2.2" },
    { revision: 3 }, { origins: ["https://other.eth"] }])
    await assert.rejects(setup.open({ ...selected, primaryIngress: { ...primaryIngress, phone: { ...phone, ...change } } }),
      /named_member_page_required/);
  await assert.rejects(setup.open({ ...selected, preassignedCommunityKey: undefined }), /named_member_page_required/);
  await assert.rejects(setup.open({ ...selected, memberOrigins: ["https://other.eth"] }), /named_member_page_required/);
  assert.deepEqual([setup.attempts, setup.pins, setup.preparations], [[], [], []]);
  // A previously good read cannot authorize a different archive at pin time.
  const interrupted = await hostedOriginFixture(t);
  interrupted.inputs.checkCommunityUnregistered = setup.inputs.checkCommunityUnregistered;
  const pending = await interrupted.open(selected);
  const car = await readFile(admission.carFile);
  await writeFile(admission.carFile, "replaced");
  await assert.rejects(prepare(pending), /ens_mirror_car_digest_mismatch/);
  assert.deepEqual([interrupted.attempts, interrupted.pins, interrupted.preparations], [[], [], []]);
  await writeFile(admission.carFile, car);
  const transport = setup.inputs.transport!;
  setup.inputs.transport = async (...args) => {
    assert.equal(setup.pins.length, 1);
    assert.deepEqual(JSON.parse(JSON.parse(setup.pins[0])[2]).app.memberOrigins, [pageOrigin]);
    results.push("pinned");
    return transport(...args);
  };
  await prepare(await setup.open(selected));
  const config = JSON.parse(setup.preparations[0]).config;
  assert.equal(config.communityId, communityId);
  assert.equal(config.configurationRevision, 1);
  assert.deepEqual(config.app, { label: "Studio", origin, memberOrigins: [pageOrigin] });
  assert.equal(setup.attempts.length, 0);
  results.push("prepared");
  const reopened = await setup.open(selected);
  assert.equal(reopened.snapshot().primaryApproval, "hns_primary_approval_missing");
  assert.equal(reopened.snapshot().primaryReady, false);
  assert.deepEqual((await setup.read()).plan.config.app, config.app);
  await assert.rejects(setup.open({ ...inputs, primaryIngress: { ...primaryIngress, phone: undefined } }));
  results.push("reopened");

  if (recovery) {
    await reopened.settled();
    const wizard = join(f.root, "config", "wizard");
    await mkdir(wizard, { mode: 0o700 });
    const plan = await setup.read();
    const ids = { communityId, installationId: config.installationId, enrollmentId: plan.prepared.enrollmentId };
    assert(primaryIngress.tls.kind === "hns-primary");
    await acceptPrimaryApproval(primaryIngress, ids, signRecord({
      schema: "pirate.hns-primary-approval/1", origin, ...ids, ...primaryIngress.tls.placement,
      spkiSha256: entrance.allowedSpkiSha256[0], sequence: 1, issuedAt: setup.state.now,
    }, trust, registrar.privateKey.export({ type: "pkcs8", format: "der" })));
    await writeFile(join(f.root, "server.crt"), await readFile(f.ingress.upstreamCaFile), { mode: 0o600 });
    f.setApplicationHandler((req, res) => {
      res.end(JSON.stringify(req.url === "/.well-known/pirate-client.json"
        ? { schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin } : { communityId }));
    });
    const resume = () => startPublicIngress(primaryIngress, f.lease, () => f.lease.assertHeld(),
      communityId, { kind: "client", identity: ids });
    const first = await resume();
    try {
      await inspectCommunityIngress(primaryIngress, communityId, true);
      results.push("approved");
      if (publication) {
        const { checkPublication } = await import("./member-publication.ts");
        results.push(...await checkPublication(f, installer, bindingPolicy, admissionFile, ids));
        return;
      }
    } finally { await first.stop(); }

    const journal = join(mirrorInputs.wizardDirectory, "ens-mirror", "web2-ens-mirror-original.json");
    await writeFile(journal, "{", { mode: 0o600 });
    let publications = 0;
    const unexpected = async (): Promise<never> => { publications++; throw Error("unexpected publication"); };
    const verified = { ...mirrorInputs, bindingPolicy: verifyRecord(signedPolicy, installer.trust) };
    const publisher = await openWeb2EnsMirrorOrDisable({ ...mirrorInputs, signedPolicy,
      provider: { publishEnsListener: unexpected, republishEnsListener: unexpected, checkEnsContent: unexpected } });
    assert.equal(publisher, undefined);
    const restart = { ...inputs, ensMirror: publisher, ensMirrorDown: true,
      readMemberPageForRecovery: () => readMemberPageForRecovery(verified) };
    const pairingSecret = randomBytes(32);
    const frontPort = f.ingress.httpPort, innerPort = f.ingress.httpsPort;
    const base = "http://127.0.0.1:" + frontPort;
    await writeFile(join(wizard, "index.html"), "Setup");
    let edge: Awaited<ReturnType<typeof resume>> | undefined;
    try {
      const owner = await startPairedOperator({
        installationId, frontPort, innerPort, setup: "linux-web2", pairingSecret, pairingNonceDirectory: wizard,
        assertHeld: () => f.lease.assertHeld(),
        createRuntime: authorization => createWeb2WizardRuntime({ ...setup.inputs, ...restart,
          directory: setup.directory, dist: wizard, custody: f.lease, authorization }),
        beforeListen: async () => { edge = await resume(); },
      });
      try {
        await inspectCommunityIngress(primaryIngress, communityId, true);
        const state = base + "/api/web2/state";
        assert.equal((await fetch(state)).status, 403);
        const paired = await fetch(base + "/pair", { method: "POST", redirect: "manual",
          headers: { origin: base }, body: new URLSearchParams({ code: pairingSecret.toString("base64url") }) });
        assert.equal(paired.status, 303);
        const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
        const response = await fetch(state, { headers: { cookie } });
        assert.equal(response.status, 200);
        const { view } = await response.json() as { view: Web2WizardView };
        assert.equal(view.primaryReady, true);
        assert.equal(view.ensMirrorDown, true);
        assert.equal(view.ensMirror, null);
        assert(view.selection);
        assert.deepEqual(view.selection.memberOrigins, [pageOrigin]);
        assert.equal(view.selection.configurationUri, plan.plan.uri);
        results.push("primary and paired owner");
      } finally { await owner.close(); }
    } finally { await edge?.stop(); }
    assert.equal(publications, 0);
    assert.equal(await readFile(journal, "utf8"), "{");
    assert.deepEqual(await setup.read(), plan);
    assert.deepEqual([setup.pins.length, setup.preparations.length], [1, 1]);
    const fresh = await hostedOriginFixture(t);
    await assert.rejects(fresh.open(restart), /named_member_page_required/);
    await assert.rejects(setup.open({ ...restart, primaryIngress: { ...primaryIngress,
      phone: { ...phone, origins: ["https://site.eth"] } } }), /named_member_page_required/);
    await writeFile(admission.carFile, "replaced");
    await assert.rejects(setup.open(restart), /ens_mirror_car_digest_mismatch/);
    await writeFile(admission.carFile, car);
    await rename(admissionFile, admissionFile + ".missing");
    await assert.rejects(setup.open(restart), { code: "ENOENT" });
    assert.deepEqual(await setup.read(), plan);
    results.push("missing page refused");
  }
}
try { await run(); } finally {
  await f.close();
  for (const remove of cleanup) await remove();
}
process.stdout.write(JSON.stringify(results));
