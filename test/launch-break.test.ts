import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../deploy/linux/backend-state.ts";
import { hashJson } from "../packages/community/common.ts";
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
for (const scenario of ["normal", "lost", "next-day", "old-look", "before", "after"]) test("attended handoff / " + scenario, async t => {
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
  if (scenario === "next-day") t.mock.timers.enable({ apis: ["Date"], now });
  const config = { app: { origin: "https://community.example" }, controller: "controller", publisher: "publisher", policies: { admission: "owner" } };
  const input = { plan: { config, uri: "ipfs://fixture" }, enrollment: { enrollmentId: id, communityId: id,
    operations: [{ kind: "registration", state: "consumed", transactionHash: id }] }, deployment: { rpcUrl: "https://rpc.example/chain" } };
  const preview = { binding: { hostInstallationId: site, communityId: id, enrollmentId: id, configUri: input.plan.uri, controller: config.controller, publisher: config.publisher, origin: config.app.origin } };
  await save(join(dir, "preview.json"), preview);
  const review = hashJson(preview);
  const tools = { sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), listSha256: "c".repeat(64) };
  const release = { ...tools, artifactDigest: "d".repeat(64), sourceDigest: "e".repeat(64),
    alchemy: id, publishing: id, recognition: id };
  const host = { schema: "pirate.linux-web2-install-plan/1", installationId: site, generation: 1,
    planId: "web2-" + id.slice(2), releaseArtifactDigest: release.artifactDigest, releaseSourceDigest: release.sourceDigest,
    draft: { name: site, origin: config.app.origin, configuration: config, enrollment: input.enrollment, deployment: input.deployment } };
  const files = { tools,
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
  const rules = { release, communityId: id, name: site, owner: config.controller, publisher: config.publisher, policy: "owner",
    origin: config.app.origin, learning: "learning", termsDigest: hashJson(files.terms), fixed, receiver, runtime, bootstrap, cloud,
    bindings, migrations, accounts: { clientId: "client", operatorAccount: "operator", identityId: "machine", operatorProfile: "profile" },
    machine: machinePolicy(prefix, base.automationProject, base.cloudTokenId),
    catalog: { binding: files.binding, bindingDigest: hashJson(files.binding), writer: prefix + "-recognition", others: files.others,
      exclusive: true, tracks: 0, seenAtMs: now, access: ["service_operator"], maxAgeMs: 900000 } };
  const plan = { ...base, rules };
  const path = join(dir, "plan.json"), pin = await save(path, plan);
  let look = join(dir, "look.json");
  const first = { schema: "pirate.launch-rights/1", pin, number: 1,
    previous: null, lookedAtMs: scenario === "old-look" ? now - 22 * 3600000 - 60000 : now, machine: { roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [],
      folderGrants: [], temporary: [] }, canCreate: true, role: "administrator" };
  let lookPin = await save(look, first);
  const events: string[] = [];
  const grants = new Map<string, string>();
  let commitment = "", seal = "", handback = "", exports = 0, reads = 0;
  let activated = false, losses = 3;
  const interruptions = new Set<string>();
  const ports: Ports = {
    wait: async () => {},
    notice(line) {
      const match = /^(Guide [0-9]+|Checked) ([a-z-]+)$/.exec(line);
      if (!match || interruptions.has(match[2]!)) return;
      if (scenario === "before" && line.startsWith("Guide ") || scenario === "after" && line.startsWith("Checked ")) {
        interruptions.add(match[2]!);
        throw Error("interruption");
      }
    },
    paste() { assert.fail(); },
    release: async () => ({ listSha256: tools.listSha256, publishing: id, recognition: id, alchemy: id }),
    hostPlan: original => original,
    registration: input => input,
    package: async (_, __, expected) => ({ inputs: structuredClone(expected), bundles: [id, id] }),
    packet: () => ({ profileHash: id, generation: 1, credential: receiver.credential, transaction: id }),
    activation: async () => {
      if (!activated && scenario === "next-day") t.mock.timers.setTime(now + 25 * 3600000);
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
        if (!await read(join(dir, "inclusion.json")).catch(() => null))
          await save(join(dir, "inclusion.json"), { transactionHash: id, communityId: id, review });
        return { phase: "included", review, inclusionFile: "inclusion.json" };
      }
      if (name === "launch-registration-export") {
        if (++exports === 1) return { error: "registration_export_observation_changed" };
        return { ok: true, transactionHash: id, communityId: id, rpcOrigin: plan.rpcOrigin, includedBlock: "1",
          fileSha256: await save(get("output"), { transactionHash: id }) };
      }
      if (name === "launch-key-custody" || name === "launch-managed-login") {
        const operation = name === "launch-key-custody" ? action : args[2];
        events.push(operation);
        if (operation === "seal") {
          const packet = { commitment, initialized: hashJson({}), record: { body: {
            schema: "pirate.linux-web2-managed-service-inputs/1", installationId: site, serviceTrust: trust, publisherPolicy: {},
            registration: await read(join(root, "signed-registration.json")), managedProfileHash: id, managedProfileGeneration: 1 } } };
          await save(join((await read(get("config"))).stateDir, "sealed.json"), packet);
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
        await save(get("output"), record);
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
        if (action === "names") return { ok: true, names: { workers: [], queues: [], databases: [], buckets: [] } };
        for (const field of action === "databases" ? ["publishing", "recognition"] : ["output"])
          await save(get(field), { reads: [{ capturedAtMs: Date.now() }], writer: prefix + "-recognition", otherCatalogs: [] });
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
        publishingWorker: { name: prefix, bindings: bindings.publishing, bundleSha256: id },
        recognitionWorker: { name: prefix + "-recognition", bindings: bindings.recognition, bundleSha256: id } });
      if (lost) throw Error("lost");
      return { action: "deploy", commitment, approval, planDigest };
    },
  };
  const run = () => runBreak(path, pin, ports, look, lookPin);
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
  if (scenario === "old-look" || scenario === "next-day") {
    await assert.rejects(run());
    assert.equal(events.includes("deploy"), scenario === "next-day");
    assert.equal(grants.size, scenario === "next-day" ? 2 : 0);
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
  assert.equal(grants.size, lost ? 5 : 4);
  assert.deepEqual(events.filter(x => ["disarm", "observe-inclusion", "registration", "recognition", "deploy",
    "recover", "journal", "init", "seal", "stage", "receipt", "activation", "attach", "health"].includes(x)),
    ["registration", "disarm", "observe-inclusion", "registration", "recognition", "deploy", ...(lost ? ["recover"] : []),
      "journal", "init", "seal", "stage", "receipt", "receipt", "activation", "attach", "health"]);
});
