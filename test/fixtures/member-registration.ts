// As in primary-admission, substitute only the public registrar pin inside
// this offline process. No approval is supplied and member access stays shut.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const trust = { keyId: "fixture", spki: generateKeyPairSync("ed25519").publicKey
  .export({ type: "spki", format: "der" }).toString("base64") };
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([trust])) };
  return resolve(name, context);
} });
const { directoryInstanceId } = await import("../../packages/community/shared-identity.ts");
const { signRecord } = await import("../../deploy/linux/installed-records.ts");
const { hash } = await import("../../deploy/linux/backend-state.ts");
const { openProductionWeb2EnsMirror } = await import("../../deploy/linux/web2-ens-mirror.ts");
const { publicIngressFrom } = await import("../../deploy/linux/public-ingress.ts");
const { ingressFixture } = await import("./linux-web2-installation.ts");
const { hostedOriginFixture, roles } = await import("./web2-hosted-origin.ts");
const { memberInstall, pageOrigin, ipv4, dashKey } = await import("./member-install.ts");
const cleanup: (() => Promise<void>)[] = [];
const t = { after(fn: () => Promise<void>) { cleanup.push(fn); } };
const f = await ingressFixture();
const results: string[] = [];
try {
  const hostname = "upstream.test", origin = "https://" + hostname;
  const primaryChoice = { hostnameMode: "hns-primary" as const, hostname };
  const entrance = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
  const phone = { ipv4, publicKey: dashKey, revision: 2, origins: [pageOrigin] };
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

  const installer = await memberInstall(t, communityId);
  const { admissionFile, rootCid, admission } = await installer.install();
  const installationId = installer.selected.installationId;
  const bindingPolicy = { installationId, origin, ingress: primaryIngress, preassignedCommunityKey,
    ensMirrorAdmissionSha256: hash(await readFile(admissionFile)),
    graph: { applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) }] },
  } as Web2RuntimeBindingPolicy;
  // Use the same signed-policy input as the installed host. A valid signature
  // alone cannot authorize an archive missing from the listed mirrors.
  const issuer = await readFile(join(installer.selected.issuerDir, "issuer-ed25519.pkcs8.der"));
  const openMirror = (policy: Web2RuntimeBindingPolicy) => openProductionWeb2EnsMirror({
    admissionFile, trust: installer.trust, installationId, signedPolicy: signRecord(policy, installer.trust, issuer),
    wizardDirectory: join(f.root, "config"), lease: f.lease,
    canonicalIngress: { port: 443, caFile: entrance.tlsCertFile },
    clientBootstrapTransport: async () => new Response(null, { status: 503 }) });
  await assert.rejects(openMirror({ ...bindingPolicy, graph: { ...bindingPolicy.graph, applicationBindings: [] } }),
    /web2_ens_mirror_admission_pin_mismatch/);
  const ensMirror = await openMirror(bindingPolicy);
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
} finally {
  await f.close();
  for (const remove of cleanup) await remove();
}
process.stdout.write(JSON.stringify(results));
