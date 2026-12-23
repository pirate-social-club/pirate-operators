import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../deploy/linux/backend-state.ts";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import type { Ports } from "../harness/launch-break-inputs.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { SECRET_ROLES } from "../harness/launch-deploy.ts";
import { resourcesFor, runtime, bindings, migrations } from "../harness/launch-break-rules.ts";
import { machinePolicy } from "../harness/launch-break-approvals.ts";
import { runBreak } from "../harness/launch-break.ts";

// A host may lag the chain, a command may return an ambiguous receipt,
// or the operator may restart during either review or after dispatch.
// Use the real file and resume paths.
// Only the command, provider and terminal boundaries are simulated.
const forbidden: Record<string, string> = {
  swapped: "sign", tested: "sign", wrongFolder: "sign", owner: "sign", publisher: "sign", policy: "sign", origin: "sign", learning: "sign", terms: "sign",
  folder: "sign", binding: "sign", tracks: "sign", capture: "sign", others: "sign", name: "sign",
  release: "sign", trust: "sign", package: "deploy", occupied: "deploy", stale: "deploy",
  extraBinding: "init", bundle: "init", generation: "stage", credential: "stage", profile: "stage",
  foreign: "attach", signature: "recognition", activation: "attach",
};
for (const scenario of ["normal", "lost", "next-day", "old-look", "before", "after", "paste-next-day",
  "lost-registration", "lost-recognition", "lost-seal", "absent-registration", "absent-recognition", "absent-seal",
  ...Object.keys(forbidden)]) test("attended handoff / " + scenario, async t => {
  const lost = scenario === "lost";
  const dir = await mkdtemp(join(tmpdir(), "launch-break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = async (path: string, body: unknown) => {
    const value = JSON.stringify(body) + "\n";
    await writeFile(path, value, { mode: 0o600, flag: "wx" });
    return hash(value);
  };
  const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
  const id = "0x" + "1".repeat(64), site = "pirate-example", prefix = site + "-publish";
  const trust = { keyId: "issuer", spki: "fixture" };
  const now = Date.now(), seconds = Math.floor(now / 1000);
  const delayed = scenario.endsWith("next-day");
  if (delayed) t.mock.timers.enable({ apis: ["Date"], now });
  const config = { app: { origin: "https://community.example" }, controller: "controller", publisher: "publisher", policies: { admission: "owner" } };
  const input = { plan: { config, uri: "ipfs://fixture" }, enrollment: { enrollmentId: id, communityId: id,
    operations: [{ kind: "registration", state: "consumed", transactionHash: id }] }, deployment: { rpcUrl: "https://rpc.example/chain" } };
  const preview = { binding: { hostInstallationId: site, communityId: id, enrollmentId: id, configUri: input.plan.uri, controller: config.controller, publisher: config.publisher, origin: config.app.origin } };
  await save(join(dir, "preview.json"), preview);
  const review = hashJson(preview);
  const tools = { sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), listSha256: "c".repeat(64) };
  const release = { sourceHead: "d".repeat(40), sourceTree: "e".repeat(40),
    artifactDigest: "0x" + "d".repeat(64), sourceDigest: "0x" + "e".repeat(64) };
  const folders = { tested: "/tested/operator-tools", handoff: "/handoff/operator-tools" };
  const testedTools = { schema: "pirate.operator-tools/1", sourceHead: release.sourceHead,
    sourceTree: release.sourceTree, listSha256: "f".repeat(64) };
  const workers = { alchemy: id, publishing: id, recognition: id };
  const host = { schema: "pirate.linux-web2-install-plan/1", installationId: site, generation: 1,
    planId: "web2-" + id.slice(2), releaseArtifactDigest: release.artifactDigest, releaseSourceDigest: release.sourceDigest,
    draft: { name: site, origin: config.app.origin, configuration: config, enrollment: input.enrollment, deployment: input.deployment } };
  const files = {
    testedTools: scenario === "tested" ? { ...testedTools, sourceHead: tools.sourceHead } : testedTools,
    tools: { schema: "pirate.operator-tools/1", ...tools },
    release: { schema: "pirate.linux-web2-release-build-manifest/1", profile: "web2-first-song/1", ...release },
    request: { journal: dir, selection: { hostInstallationId: site, trust, preparation: input.plan } },
    policy: {}, rolePlan: { prefix, projectId: "11111111-1111-1111-1111-111111111111",
      automationProjectId: "22222222-2222-2222-2222-222222222222" }, identities: {}, serviceTrust: trust, inputsTrust: trust,
    credential: { ref: "service-auth", generation: 1, sha256: id },
    services: { recognition: {}, learning: { contract: "learning" } },
    binding: { catalogOrigin: "https://catalog.example", projectId: "1", bucketId: "2" }, values: { recognition: { epoch: id, restoreAnchorSha256: id },
      publishing: { epoch: id, restoreAnchorSha256: id } },
    terms: { limits: {}, quotas: {}, requestCap: 1, validFrom: seconds - 60, expiresAt: seconds + 86400 * 7 },
    others: { otherCatalogs: [] }, catalog: { reads: [{ url: "https://catalog.example/api/buckets/2",
      capturedAtMs: now, response: { data: { num: 0 } } }] }, workers: {},
  };
  const pins = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, value]) => {
    const path = join(dir, key + ".json");
    return [key, { path, sha256: await save(path, value) }];
  })));
  const base = { schema: "pirate.launch-break/1", pins, site, prefix, review,
    admin: "fixture", state: "/state", admission: "registration", period: "first",
    publishingOrigin: "https://" + prefix + ".example", rpcOrigin: "https://rpc.example",
    projectId: "11111111-1111-1111-1111-111111111111", automationProject: "22222222-2222-2222-2222-222222222222",
    accountId: "a".repeat(32), cloudTokenId: "b".repeat(32), bootstrapTokenId: "c".repeat(32) };
  const root = join(dir, "publishing-break"), folder = "/services/" + prefix;
  const fixed = { packageDir: join(root, "package", "deployment"), stateDir: join(root, "state"),
    accountId: base.accountId, cloudTokenId: base.cloudTokenId, bootstrapTokenId: base.bootstrapTokenId, installationId: site,
    serviceTrust: trust, hostTrust: trust, inputsTrust: trust, publisherPolicy: {}, confirmation: "included" };
  const receiver = { schema: "pirate.attended-managed-import/1", installationId: site,
    managedInputsFile: "/state/service/service-secrets/managed-inputs.json", inputsTrust: trust,
    credential: { keyReference: "service-auth", generation: 1, sha256: id } };
  const locations = Object.fromEntries(SECRET_ROLES.map(name => [name, {
    secretName: name === "CLOUDFLARE_API_TOKEN" ? "CLOUDFLARE_CREATE_TOKEN" : name,
    secretPath: folder + (["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"].includes(name) ? "/automation" : "/bootstrap"),
  }]));
  const bootstrap = { schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: join(root, "config.json"),
    target: { accountId: base.accountId, bootstrapTokenId: base.bootstrapTokenId, prefix, packageDir: fixed.packageDir,
      stateDir: fixed.stateDir, bindingDigest: hashJson(files.binding) },
    secrets: { siteUrl: "https://app.infisical.com", projectId: base.projectId,
      automationProjectId: base.automationProject, environment: "staging", locations } };
  const cloud = resourcesFor(prefix);
  const rules = { tools, release, workers, folders, communityId: id, name: site, owner: config.controller, publisher: config.publisher, policy: "owner",
    origin: config.app.origin, learning: "learning", termsDigest: hashJson(files.terms), fixed, receiver, runtime, bootstrap, cloud,
    bindings, migrations, accounts: { clientId: "client", operatorAccount: "operator", identityId: "machine", operatorProfile: "profile" },
    machine: machinePolicy(prefix, base.automationProject, base.cloudTokenId),
    catalog: { binding: files.binding, bindingDigest: hashJson(files.binding), writer: prefix + "-recognition", others: files.others,
      exclusive: true, tracks: 0, seenAtMs: now, access: ["service_operator"], maxAgeMs: 900000 } };
  const plan = { ...base, rules: structuredClone(rules) };
  const wrong = "0x" + "2".repeat(64);
  const r = plan.rules;
  if (scenario === "swapped") {
    [r.tools.sourceHead, r.release.sourceHead] = [r.release.sourceHead, r.tools.sourceHead];
    [r.tools.sourceTree, r.release.sourceTree] = [r.release.sourceTree, r.tools.sourceTree];
  }
  if (scenario === "wrongFolder") r.folders.tested = r.folders.handoff;
  if (scenario === "owner") r.owner = "other";
  if (scenario === "publisher") r.publisher = "other";
  if (scenario === "policy") r.policy = "other";
  if (scenario === "origin") r.origin = "https://other.example";
  if (scenario === "learning") r.learning = "changed";
  if (scenario === "terms") r.termsDigest = bytes32(wrong);
  if (scenario === "folder") r.machine.secretPath += "/other";
  if (scenario === "binding") r.bindings.publishing.push("EXTRA");
  if (scenario === "tracks") r.catalog.tracks++;
  if (scenario === "capture") r.catalog.seenAtMs--;
  if (scenario === "others") Object.assign(r.catalog.others, { otherCatalogs: [{ worker: "other" }] });
  if (scenario === "name") host.draft.name = "different";
  if (scenario === "release") host.releaseSourceDigest = "0x" + "f".repeat(64);
  if (scenario === "trust") r.fixed.hostTrust.spki = "another";
  const path = join(dir, "plan.json"), pin = await save(path, plan);
  let look = join(dir, "look.json");
  const first = { schema: "pirate.launch-rights/1", pin, number: 1,
    previous: null, lookedAtMs: scenario === "old-look" ? now - 22 * 3600000 - 60000 : now, machine: { roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [],
      folderGrants: [], temporary: [] }, canCreate: scenario !== "paste-next-day", role: "administrator" };
  let lookPin = await save(look, first);
  const events: string[] = [];
  const grants = new Map<string, string>();
  let commitment = "", seal = "", handback = "", exports = 0, reads = 0;
  let activated = false, losses = 10, pastes = 0, observations = 0;
  let restore: (() => Promise<string>) | undefined;
  const output = async (operation: string, file: string, data: unknown) => {
    if (scenario === "absent-" + operation) {
      restore = () => save(file, data);
      throw Error("absent");
    }
    await save(file, data);
    if (scenario === "lost-" + operation) throw Error("lost");
  };
  const interruptions = new Set<string>();
  const ports: Ports = {
    wait: async () => {},
    notice(line) {
      if (/registration may be open|containment/i.test(line))
        assert(line.includes('node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"'));
      const match = /^(Starting|Checked) ([a-z-]+)/.exec(line);
      if (!match || interruptions.has(match[2]!)) return;
      if (scenario === "before" && line.startsWith("Starting ") || scenario === "after" && line.startsWith("Checked ")) {
        interruptions.add(match[2]!);
        throw Error("interruption");
      }
    },
    paste(_, values, digest) {
      assert.equal(scenario, "paste-next-day");
      assert.equal(digest, hash(JSON.stringify(values)));
      assert.equal(activated, pastes++ === 1);
      for (const [key, value] of Object.entries(values)) {
        assert(!grants.has(key));
        grants.set(key, value);
      }
    },
    release: async () => ({ folders, testedListSha256: testedTools.listSha256, listSha256: tools.listSha256, publishing: id, recognition: id, alchemy: id }),
    hostPlan: original => original,
    registration: input => input,
    package: async (_, __, expected) => {
      const inputs = structuredClone(expected);
      if (scenario === "package") Object.assign(object(inputs.publishing), { privatePracticeTargets: { [id]: "wrong" } });
      return { inputs, bundles: [id, id] };
    },
    packet: () => ({ profileHash: id, generation: 1, credential: receiver.credential, transaction: id }),
    activation: async () => {
      if (scenario === "activation") throw Error("no authenticated activation");
      if (scenario === "foreign") grants.set(r.machine.names[3]!, "foreign");
      if (!activated && delayed) t.mock.timers.setTime(now + 25 * 3600000);
      activated = true;
    },
    approvals: async () => ({
      has: async at => grants.has(at.secretName),
      read: async at => ({ value: grants.get(at.secretName)!, version: 1 }),
      create: async (at, value) => { if (/ATTACH|HEALTH/.test(at.secretName)) assert(activated);
        assert(!grants.has(at.secretName)); grants.set(at.secretName, value); },
    }),
    host: async (_, action, data) => {
      if (action === "registration" && losses-- > 0) return { connectionLost: true };
      events.push(action);
      if (action === "registration") return { state: "consumed", enrollmentId: id, transactionHash: id };
      if (action === "records") return { input: { schema: "pirate.public-registration-input/1", ...input },
        plan: { planId: host.planId, planDigest: canonicalDigest(host) }, original: host };
      if (action === "stage") {
        handback = hashJson(data!.receiver);
        return { sealDigest: seal, admitted: false };
      }
      if (action === "receipt") {
        if (++reads === 1) return { error: "install_receipt_unavailable" };
        return { handbackDigest: handback, sealDigest: seal, commitment, recordDigest: hashJson((await read(join(fixed.stateDir, "sealed.json"))).record),
          credentialDigest: hashJson({ keyReference: "service-auth", generation: 1, sha256: id }) };
      }
      if (action === "before-approval") return { pending: false };
      assert.equal(action, "activation");
      return { activation: {}, applied: {} };
    },
    command: async (name, args) => {
      const get = (key: string) => args[args.indexOf("--" + key) + 1]!;
      const action = args.includes("--action") ? get("action") : args[0];
      if (name === "enrollment-origin-cli") {
        events.push(action);
        if (action === "disarm") return { phase: "contained", review };
        const inclusionFile = ++observations === 1 ? "inclusion.json" : "inclusion-2.json";
        if (!await read(join(dir, inclusionFile)).catch(() => null))
          await save(join(dir, inclusionFile), { transactionHash: id, communityId: id, review, blockHash: observations === 1 ? id : wrong });
        return { phase: "included", review, inclusionFile };
      }
      if (name === "launch-registration-export") {
        if (++exports === 1) return { error: "registration_export_observation_changed" };
        assert.equal((await read(get("observation"))).blockHash, wrong);
        return { ok: true, transactionHash: id, communityId: id, rpcOrigin: plan.rpcOrigin, includedBlock: "1",
          fileSha256: await save(get("output"), { transactionHash: id }) };
      }
      if (name === "launch-key-custody" || name === "launch-managed-login") {
        const operation = name === "launch-key-custody" ? action : args[2];
        events.push(operation);
        if (operation === "registration") events.push("sign");
        if (operation === "seal") {
          const packet = { commitment, initialized: hashJson({}), record: { body: {
            schema: "pirate.linux-web2-managed-service-inputs/1", installationId: site, serviceTrust: trust, publisherPolicy: {},
            registration: await read(join(root, "signed-registration.json")), managedProfileHash: scenario === "profile" ? wrong : id, managedProfileGeneration: scenario === "generation" ? 2 : 1 } } };
          if (scenario === "credential") packet.record.body.registration.body.credential.sha256 = wrong;
          await output(operation, join((await read(get("config"))).stateDir, "sealed.json"), packet);
          seal = hashJson(packet);
          return { ok: true, command: operation, digest: seal, keyRemoved: true, commandProcesses: "stopped" };
        }
        if (name === "launch-managed-login") {
          if (operation === "init" && !await read(join(fixed.stateDir, "initialized.json")).catch(() => null))
            await save(join(fixed.stateDir, "initialized.json"), {});
          return { action: operation, commitment, targetDigest: hashJson({ accountId: base.accountId, prefix, profileHash: id,
            packageDir: fixed.packageDir, bindingDigest: hashJson(files.binding), operation }) };
        }
        const record = { body: await read(get(operation === "registration" ? "input" : "body")) };
        if (scenario === "signature") record.body.admissionReference = "changed";
        await output(operation, get("output"), record);
        return { ok: true, command: operation, digest: hashJson(record), keyRemoved: true, commandProcesses: "stopped" };
      }
      if (name === "managed-registration-cli") return { ok: true, command: "verify", communityId: id,
        recordDigest: hashJson(await read(get("record"))) };
      if (name === "launch-digest") return { ok: true, canonicalDigest: hashJson(await read(get("file"))), draftDigest: id };
      if (name === "launch-terms") return { ok: true, termsDigest: hashJson(files.terms) };
      if (name === "launch-recognition-check") return { ok: true, recordDigest: get("record-digest") };
      if (name === "managed-install-cli") {
        const cfg = await read(get("config"));
        if (action === "package") {
          await mkdir(cfg.directory, { mode: 0o700 });
          return { action, profileHash: id,
          registrationDigest: hashJson(cfg.inputs.publishing.registrations[0]), bindingDigest: hashJson(files.binding) };
        }
        assert.equal(action, "intent");
        commitment = hashJson(cfg);
        const intent = { commitment, planDigest: hashJson(cloud), plan: cloud };
        await save(join(cfg.stateDir, "installation.json"), intent);
        return { action, commitment, planDigest: intent.planDigest };
      }
      if (name === "launch-evidence-capture") {
        if (action === "names") return { ok: true, names: { workers: scenario === "occupied" ? [prefix] : [], queues: [], databases: [], buckets: [] } };
        for (const field of action === "databases" ? ["publishing", "recognition"] : ["output"])
          await save(get(field), { reads: [{ capturedAtMs: Date.now() - (scenario === "stale" ? 901000 : 0) }], writer: prefix + "-recognition", otherCatalogs: [] });
        return { ok: true, phase: "before_deploy" };
      }
      if (name === "launch-journal-values") {
        events.push(action);
        return { ok: true, phase: "before_deploy", evidenceDigest: id, otherCatalogs: [], ...files.values };
      }
      assert.equal(name, "launch-deploy");
      events.push("deploy");
      const cfg = await read((await read(get("plan"))).config);
      const planDigest = hashJson(cloud), approval = get("approval");
      await save(join(cfg.stateDir, "bootstrap-dispatch.json"), { commitment, approval, planDigest });
      await save(join(cfg.stateDir, "deployment-verified.json"), { profileHash: id, planDigest,
        publishingWorker: { name: prefix, bindings: scenario === "extraBinding" ? [...bindings.publishing, "OTHER"] : bindings.publishing, bundleSha256: scenario === "bundle" ? wrong : id },
        recognitionWorker: { name: prefix + "-recognition", bindings: bindings.recognition, bundleSha256: id } });
      if (lost) throw Error("lost");
      return { action: "deploy", commitment, approval, planDigest };
    },
  };
  const run = () => runBreak(path, pin, ports, look, lookPin);
  if (scenario === "normal") {
    const checks: string[] = [];
    const probe = (state: string) => runBreak(path, pin, { ...ports, host: async (_, action) => {
      checks.push(action);
      return { state };
    } }, look, lookPin, true);
    await probe("waiting");
    await assert.rejects(probe("consumed"));
    await assert.rejects(probe("unknown"));
    assert.deepEqual(checks, ["registration", "registration", "registration"]);
    assert.equal(events.length, 0);
    await assert.rejects(lstat(root), { code: "ENOENT" });
  }
  if (forbidden[scenario]) {
    await assert.rejects(run());
    assert(!events.includes(forbidden[scenario]!));
    if (scenario === "activation") assert.equal(grants.size, 2);
    return;
  }
  if (/^(lost|absent)-/.test(scenario)) {
    await assert.rejects(run());
    if (restore) {
      await assert.rejects(run());
      await restore();
    }
  }
  if (scenario === "before" || scenario === "after") {
    for (let i = 0; i < 80; i++) {
      try { await run(); break; }
      catch (error) { assert.equal((error as Error).message, "interruption"); }
    }
    assert(interruptions.size >= 25);
    for (const action of ["deploy", "seal", "recognition"]) assert.equal(events.filter(x => x === action).length, 1);
    assert.equal(grants.size, 4);
    assert(events.includes("health"));
    return;
  }
  if (scenario === "old-look" || delayed) {
    await assert.rejects(run());
    assert.equal(events.includes("deploy"), delayed);
    assert.equal(grants.size, delayed ? 2 : 0);
    look = join(dir, "look-2.json");
    lookPin = await save(look, { ...first, lookedAtMs: Date.now(), previous: lookPin, number: 2 });
  }
  if (lost) {
    await assert.rejects(run());
    assert.equal(events.at(-1), "deploy");
  }
  await run();
  const before = events.slice();
  await run();
  assert.deepEqual(events, before);
  assert.equal(exports, 2);
  assert.equal(pastes, scenario === "paste-next-day" ? 2 : 0);
  assert.equal(grants.size, lost ? 5 : 4);
  assert.deepEqual(events.filter(x => ["disarm", "observe-inclusion", "registration", "recognition", "deploy",
    "recover", "journal", "init", "seal", "stage", "receipt", "activation", "attach", "health"].includes(x)),
    ["registration", "disarm", "observe-inclusion", "observe-inclusion", "registration", "recognition", "deploy", ...(lost ? ["recover"] : []),
      "journal", "init", "seal", "stage", "receipt", "receipt", "activation", "attach", "health"]);
});
