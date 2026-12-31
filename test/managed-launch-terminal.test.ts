import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJSON } from "../deploy/linux/backend-state.ts";
import type { BreakPlan } from "../harness/launch-break-inputs.ts";
import { comparisons, migrations } from "../harness/launch-break-rules.ts";
import { checkLaunchWorkers, terminal } from "../harness/launch-break-terminal.ts";
import { buildManagedWeb2WorkerBundle, MANAGED_WEB2_WORKER_ENTRIES,
  managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { collectorEntry, saveWorkerBuild, workerSources } from "../harness/managed-worker-prebundle.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { a, hostServicesFixture, recognitionBinding } from "./fixtures/web2-host-setup.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

async function fixture(root: string, primary: boolean, dance = false) {
  const binding = { ...recognitionBinding(), schema: "pirate.managed-recognition-binding/1" as const };
  const f = await renewalFixture(undefined, { publisher: a("5"),
    recognition: { signer: a("7"), providerBindingSha256: hashJson(binding) } });
  const { hostInstallationId: site, origin, communityId, enrollmentId, installationId, controller, publisher } = f.scope;
  const config = f.draft.configuration, profile = config.policies.recognition!;
  const hostServices = await hostServicesFixture(communityId, dance ? ["dance"] : []);
  const practice = dance ? renewalPractice(f.draft, "/fixture") : undefined;
  if (dance) assert(practice?.dance && hostServices.dance);
  const source = practice?.dance?.source, target = source?.pin.learningRecords;
  const services = { ...hostServices, controller, recognition: profile,
    ...(source ? { dance: { ...hostServices.dance, source } } : {}) };
  const hostPolicy = f.host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId: site, origin,
    graph: { installationId: site }, target: { installationId: site }, issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
    ingress: registrationIngress(origin, primary), ...(practice ? { preassignedCommunityKey: config.communityKey,
      privatePracticeTemplate: { schema: practice.schema, dance: practice.dance } } : {}) });
  const proof = { hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(f.host.trust) };
  const installation = { hostPolicy, trust: f.host.trust, ...proof };
  const uri = f.directoryRecords[0].pin.uri;
  const request = { journal: root, selection: { hostInstallationId: site, hostPolicy, trust: f.host.trust,
    preparation: { config, uri } } };
  const preview = { binding: { ...proof, hostInstallationId: site, origin, communityId, communityKey: config.communityKey,
    enrollmentId, directoryInstallationId: installationId, controller, publisher, configUri: uri, configurationSha256: hashJson(config) } };
  await createJSON(root, "preview", preview);
  const pin = async (name: string, data: unknown) => {
    const { relativePath, sha256 } = await createJSON(root, name, data);
    return { path: join(root, relativePath), sha256 };
  };
  const prefix = "pirate-launch-test", review: string = hashJson(preview);
  const pins = { request: await pin("request", request), services: await pin("services", services),
    serviceTrust: await pin("trust", f.service.trust) };
  const plan = { site, prefix, review, pins } as BreakPlan;
  const publishing = f.config("offline", f.clock.now - 30, f.clock.now + 3600);
  const original = f.service.sign<CollectorSelection>({ schema: "pirate.recognition-collector/1",
    communityId, installationId, configurationSha256: hashJson(config), publisher, siteOrigin: origin,
    serviceOrigin: profile.origin, signer: profile.signer });
  const body = { schema: "pirate.shared-recognition-service/1" as const, profile, binding,
    journal: { epoch: hashText("epoch"), restoreAnchorSha256: hashText("anchor") },
    communities: publishing.registrations, quotas: { service: 8, community: 2 } };
  const ordinary = { ...migrations, prefix, planId: hashText("plan"), publishing,
    recognition: f.service.sign(body), trust: f.service.trust };
  function select(learningRecords?: typeof target) {
    const collector = { original, ...(learningRecords ? { practice: f.service.sign({ ...original.body,
      configurationSha256: hashJson({ ...config, configurationRevision: 2, learningRecords }) }) } : {}) };
    return { ...ordinary, installation, recognition: f.service.sign({ ...body, collector }),
      publishing: { ...publishing, ...(learningRecords ? { privatePracticeTargets: { [communityId]: learningRecords } } : {}) } };
  }
  return { plan, ordinary, selected: select(target), select, pin, preview, communityId };
}

async function workers(root: string, selected: boolean) {
  const bundles = await Promise.all(MANAGED_WEB2_WORKER_ENTRIES.map(({ kind, entry }) =>
    buildManagedWeb2WorkerBundle(selected && kind === "recognition" ? collectorEntry : entry)));
  const path = join(root, "workers.json");
  const [publishing, recognition] = bundles.map(bundle => bundle.outputFiles![0].text);
  const { sha256 } = await saveWorkerBuild(path, { publishing, recognition }, await workerSources(bundles), selected);
  return { path, sha256 };
}

test("ordinary launch compares the real delivered pair and rejects repinned or changed inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { plan, ordinary, selected, pin, preview } = await fixture(root, false);
  plan.pins.workers = await workers(root, false);
  await checkLaunchWorkers(plan.pins.workers);
  const pkg = await managedWeb2ServicesPackage(ordinary, "owned", plan.pins.workers);
  const dir = await writeManagedWeb2ServicesPackage(join(root, "package"), pkg);
  const load = (expected: Record<string, unknown>) => terminal.package(plan, dir, expected, pkg.profileHash);
  const result = await load(ordinary);
  comparisons().compare("inputs", "launch", ordinary, "package", result.inputs);
  assert.deepEqual(result.bundles, pkg.profile.bundles.map(b => b.sha256));
  const withProof = { ...ordinary, installation: selected.installation };
  comparisons().compare("inputs", "launch", withProof, "package", (await load(withProof)).inputs);
  await assert.rejects(load({ ...withProof, installation: { ...selected.installation, issuerHash: hashJson({}) } }), /break_unconfirmed/);
  await assert.rejects(load({ ...ordinary, recognition: selected.recognition }), /break_unconfirmed/);
  const artifact = JSON.parse(await readFile(plan.pins.workers.path, "utf8"));
  const changed = await pin("changed", { ...artifact,
    workers: { ...artifact.workers, recognition: artifact.workers.recognition + "\n" } });
  await assert.rejects(checkLaunchWorkers(changed), /reviewed_application_bundle_changed/);
  await assert.rejects(terminal.package({ ...plan, pins: { ...plan.pins, workers: changed } }, dir, ordinary, pkg.profileHash),
    /reviewed_application_bundle_changed/);
  await writeFile(join(root, "preview.json"), JSON.stringify({ ...preview, pending: true }));
  await assert.rejects(load(ordinary), /break_unconfirmed/);
  t.diagnostic(JSON.stringify({ profile: pkg.profileHash, bundles: result.bundles }));
});

test("a verified primary installation cannot lose both proof and records on reload", async t => {
  const root = await mkdtemp(join(tmpdir(), "terminal-primary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { plan, ordinary, selected } = await fixture(root, true);
  plan.pins.workers = await workers(root, false);
  const pkg = await managedWeb2ServicesPackage(ordinary, "owned", plan.pins.workers);
  const dir = await writeManagedWeb2ServicesPackage(join(root, "ordinary"), pkg);
  await assert.rejects(terminal.package(plan, dir, ordinary, pkg.profileHash), /break_unconfirmed/);
  await assert.rejects(terminal.package(plan, dir, { ...ordinary, installation: selected.installation }, pkg.profileHash),
    /break_unconfirmed/);
});

// Requires the reviewed selected bundle and its real delivery wrapper.
for (const dance of [false, true]) test("primary launch verifies " + (dance ? "both Dance revisions" : "the original alone"), async t => {
  const root = await mkdtemp(join(tmpdir(), "terminal-selected-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { plan, selected, select, communityId } = await fixture(root, true, dance);
  plan.pins.workers = await workers(root, true);
  await checkLaunchWorkers(plan.pins.workers);
  const pkg = await managedWeb2ServicesPackage(selected, "owned", plan.pins.workers);
  const dir = await writeManagedWeb2ServicesPackage(join(root, "selected"), pkg);
  const load = (expected: Record<string, unknown>) => terminal.package(plan, dir, expected, pkg.profileHash);
  const result = await load(selected);
  comparisons().compare("inputs", "launch", selected, "package", result.inputs);
  assert.deepEqual(result.bundles, pkg.profile.bundles.map(b => b.sha256));
  // Even a self-consistent publishing pin and signed pair cannot replace the host's target.
  const other = select(a("e"));
  const replaced = await managedWeb2ServicesPackage(other, "owned", plan.pins.workers);
  const wrong = await writeManagedWeb2ServicesPackage(join(root, "other"), replaced);
  await assert.rejects(terminal.package(plan, wrong, other, replaced.profileHash), /break_unconfirmed/);
  const file = join(dir, "managed-web2-package.json");
  const changed = { ...pkg.profile, recognitionPolicy: { ...pkg.profile.recognitionPolicy, hostPolicyHash: hashJson({}) } };
  await writeFile(file, JSON.stringify(changed));
  await assert.rejects(terminal.package(plan, dir, selected, hashJson(changed)), /break_unconfirmed/);
  t.diagnostic(JSON.stringify({ communityId, profile: pkg.profileHash, bundles: result.bundles }));
});
