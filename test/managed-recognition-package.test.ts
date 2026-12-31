import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { migrations } from "../harness/launch-break-rules.ts";
import { buildManagedWeb2WorkerBundle, managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { loadManagedWeb2Package } from "../harness/managed-web2-operations.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { a, recognitionBinding } from "./fixtures/web2-host-setup.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

async function installation() {
  const binding = { ...recognitionBinding(), schema: "pirate.managed-recognition-binding/1" as const };
  const f = await renewalFixture(undefined, { publisher: a("5"),
    recognition: { signer: a("7"), providerBindingSha256: hashJson(binding) } });
  const publishing = f.config("offline", f.clock.now - 30, f.clock.now + 3600);
  const { origin, hostInstallationId: installationId, communityId, publisher } = f.scope;
  const profile = f.draft.configuration.policies.recognition!;
  const original = f.service.sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId, installationId: f.scope.installationId,
    publisher, siteOrigin: origin, configurationSha256: publishing.registrations[0].body.configurationSha256,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const policy = { schema: "pirate.web2-runtime-binding-policy/1", installationId, origin,
    graph: { installationId }, target: { installationId }, issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER };
  function installation(primary: boolean) {
    const hostPolicy = f.host.sign({ ...policy, ingress: registrationIngress(origin, primary) });
    return { hostPolicy, trust: f.host.trust, hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(f.host.trust) };
  }
  const body = { schema: "pirate.shared-recognition-service/1" as const, profile, binding,
    journal: { epoch: hashText("epoch"), restoreAnchorSha256: hashText("anchor") },
    communities: publishing.registrations, quotas: { service: 8, community: 2 } };
  const ordinary = { ...migrations, prefix: "pirate-package-test", planId: hashText("plan"), publishing,
    recognition: f.service.sign(body), trust: f.service.trust };
  const selected = { ...ordinary, installation: installation(true),
    recognition: f.service.sign({ ...body, collector: { original } }) };
  const target = a("9");
  const practice = f.service.sign({ ...original.body, configurationSha256: hashJson({
    ...f.draft.configuration, configurationRevision: 2, learningRecords: target,
  }) });
  const withPractice = { ...publishing, privatePracticeTargets: { [communityId]: target } };
  return { ordinary, selected, other: installation(false), communityId,
    successor: { ...selected, publishing: withPractice, recognition: f.service.sign({ ...body, collector: { original, practice } }) } };
}

test("installed policy and signed slots must agree before reusing a Worker", async () => {
  const { ordinary, selected, other, communityId } = await installation();
  const build = (input: Parameters<typeof managedWeb2ServicesPackage>[0]) => managedWeb2ServicesPackage(input, "owned");
  await assert.rejects(build({ ...ordinary, installation: selected.installation }), /collector_selection_required/);
  await assert.rejects(build({ ...selected, installation: other }), /collector_selection_unexpected/);
  await assert.rejects(build({ ...selected, installation: undefined }), /collector_selection_unexpected/);
  await assert.rejects(build({ ...selected, installation: { ...selected.installation, hostPolicyHash: other.hostPolicyHash } }),
    /managed_host_policy_changed/);
  await assert.rejects(build({ ...selected, publishing: { ...selected.publishing,
    privatePracticeTargets: { [communityId]: a("9") } } }), /invalid_fields/);
});

test("the selected release exports a mailbox and retains a separately reviewable application identity", async t => {
  const bundle = await buildManagedWeb2WorkerBundle("services/managed-recognition-entry.ts");
  assert.equal(bundle.outputFiles.length, 1);
  const output = Object.values(bundle.metafile.outputs)[0];
  assert.deepEqual(output.exports.sort(), ["Mailbox", "default"]);
  assert(output.imports.some(i => i.external && i.path === "cloudflare:workers"));
  const raw = bundle.outputFiles[0].text;
  const symbol = /([a-zA-Z_$][\w$]*) as default\b/.exec(raw.slice(raw.lastIndexOf("export{")))?.[1];
  assert(symbol);
  t.diagnostic(JSON.stringify({ recognition: hashText(raw), symbol }));
});

// Collect the generated stack without running a provider or opening a state store.
function resources(cwd: string, pkg: Awaited<ReturnType<typeof managedWeb2ServicesPackage>>) {
  const driver = `
    import * as Effect from "effect/Effect";
    import * as ConfigProvider from "effect/ConfigProvider";
    import { StackContext } from "alchemy/StackContext";
    import app, { selectedManagedResources } from "./alchemy.run.ts";
    const stack = { name: app.stackName, stage: "fixture", resources: {}, bindings: {}, actions: {} };
    // Resolve only the managed profile's declared configuration with offline fixture strings.
    const values = Object.fromEntries([
      "ACRCLOUD_ACCESS_KEY", "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN",
      "MODERATION_SIGNER_PRIVATE_KEY", "RECOGNITION_SIGNER_PRIVATE_KEY", "FILEBASE_IPFS_TOKEN",
    ].map(name => [name, "public-profile-fixture:" + name]));
    await Effect.runPromise(selectedManagedResources.pipe(Effect.provideService(StackContext, stack),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(values))));
    console.log(JSON.stringify(Object.fromEntries(Object.values(stack.resources).map(r =>
      [r.LogicalId, Object.keys(r.Props?.env ?? {}).sort()]))));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", driver], { cwd,
    encoding: "utf8", timeout: 30000, env: { PATH: process.env.PATH, NO_COLOR: "1",
      SERVICE_ORIGIN: "https://managed.invalid", SERVICE_PROFILE_HASH: hashText("offline fixture service profile"),
      PAIRINGS_JSON: "[]", DIRECTORY_PROFILES_JSON: "[]", SERVICE_BUDGET_PERIOD: "fixture", SERVICE_REQUEST_CAP: "8",
      ACRCLOUD_HOST: "identify.invalid",
      MANAGED_SERVICE_PACKAGE_PROFILE: "managed-web2", MANAGED_WEB2_PREFIX: pkg.profile.prefix,
      MANAGED_WEB2_PLAN_ID: pkg.profile.identity.planId, MANAGED_WEB2_PACKAGE_DIGEST: pkg.profileHash },
  }).trim().split("\n").at(-1)!) as Record<string, string[]>;
}

test("fresh and prebuilt recognition agree and only the selected recognition script gains a binding", async t => {
  const { ordinary: first, successor: selected } = await installation();
  const ordinary = { ...first, publishing: selected.publishing };
  const root = await mkdtemp(join(tmpdir(), "recognition-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "workers.json");
  const { sha256 } = JSON.parse(execFileSync(process.execPath, ["harness/managed-install-cli.ts",
    "--action", "prebundle-collector", "--workers", path], { encoding: "utf8" }));
  const pin = { path, sha256 };
  await assert.rejects(managedWeb2ServicesPackage(ordinary, "owned", pin), /install_prebundle_entry_changed/);
  const artifact = JSON.parse(await readFile(path, "utf8"));
  delete artifact.sourceHashes["services/recognition-mailbox.ts"];
  const damaged = join(root, "incomplete.json"), body = JSON.stringify(artifact);
  await writeFile(damaged, body, { mode: 0o600 });
  await assert.rejects(managedWeb2ServicesPackage(selected, "owned", { path: damaged, sha256: hashText(body).slice(2) }),
    /install_prebundle_source_changed/);
  const fresh = await managedWeb2ServicesPackage(selected, "owned");
  const reused = await managedWeb2ServicesPackage(selected, "owned", pin);
  assert.equal(reused.profileHash, fresh.profileHash);
  assert.deepEqual(reused.recognitionBytes, fresh.recognitionBytes);
  const base = await managedWeb2ServicesPackage(ordinary, "owned");
  assert.deepEqual(fresh.bytes, base.bytes);
  const plain = await writeManagedWeb2ServicesPackage(join(root, "plain"), base);
  const dir = await writeManagedWeb2ServicesPackage(join(root, "selected"), reused);
  const loaded = await loadManagedWeb2Package(dir, fresh.profileHash);
  assert.deepEqual(loaded.recognition, selected.recognition.body);
  const expected = resources(plain, base);
  assert.equal(Object.keys(expected).length, 9);
  assert(!Object.values(expected).flat().includes("RECOGNITION_MAILBOX"));
  expected.RecognitionApp.push("RECOGNITION_MAILBOX");
  expected.RecognitionApp.sort();
  assert.deepEqual(resources(dir, reused), expected);
  const file = join(dir, "managed-web2-package.json");
  const changed = JSON.parse(await readFile(file, "utf8"));
  changed.recognition = ordinary.recognition;
  await writeFile(file, canonical(changed));
  await assert.rejects(loadManagedWeb2Package(dir, hashJson(changed)), /collector_selection_required/);
  t.diagnostic(JSON.stringify({ prebundle: sha256, profile: fresh.profileHash, bundles: fresh.profile.bundles }));
});
