import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../deploy/linux/backend-state.ts";
import { hashJson } from "../packages/community/common.ts";
import type { Ports } from "../harness/launch-break-inputs.ts";
import { runBreak } from "../harness/launch-break.ts";

// A host may lag the chain, a command may return an ambiguous receipt,
// or the operator may restart during either review or after dispatch.
// Use the real file and resume paths.
// Only the command, provider and terminal boundaries are simulated.
test("a lost deployment is recovered once, and admission precedes attachment", async t => {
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
  const config = { controller: "controller", publisher: "publisher", policies: { admission: "owner" } };
  const input = { plan: { config, uri: "ipfs://fixture" }, enrollment: { enrollmentId: id,
    operations: [{ kind: "registration", state: "consumed", transactionHash: id }] }, deployment: { rpcUrl: "https://rpc.example/chain" } };
  const preview = { binding: { hostInstallationId: site, communityId: id, enrollmentId: id, configUri: input.plan.uri } };
  await save(join(dir, "preview.json"), preview);
  const review = hashJson(preview);
  const files = {
    request: { journal: dir, selection: { hostInstallationId: site, trust, preparation: input.plan } },
    policy: {}, rolePlan: { prefix, projectId: "11111111-1111-1111-1111-111111111111",
      automationProjectId: "22222222-2222-2222-2222-222222222222" }, identities: {}, serviceTrust: trust, inputsTrust: trust,
    credential: { ref: "service-auth", generation: 1, sha256: id },
    services: { recognition: {}, learning: { contract: "learning" } },
    binding: { projectId: "1", bucketId: "2" }, values: { recognition: { epoch: id, restoreAnchorSha256: id },
      publishing: { epoch: id, restoreAnchorSha256: id } },
    terms: { limits: {}, quotas: {}, requestCap: 1, validFrom: 1, expiresAt: 2 },
    others: { otherCatalogs: [] }, catalog: {}, workers: {},
  };
  const pins = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, value]) => {
    const path = join(dir, key + ".json");
    return [key, { path, sha256: await save(path, value) }];
  })));
  const plan = { schema: "pirate.launch-break/1", pins, site, prefix, review,
    admin: "fixture", state: "/state", admission: "registration", period: "first",
    publishingOrigin: "https://" + prefix + ".example", rpcOrigin: "https://rpc.example",
    projectId: "11111111-1111-1111-1111-111111111111", automationProject: "22222222-2222-2222-2222-222222222222",
    accountId: "a".repeat(32), cloudTokenId: "b".repeat(32), bootstrapTokenId: "c".repeat(32) };
  const path = join(dir, "plan.json"), pin = await save(path, plan);
  const events: string[] = [];
  const grants = new Map<string, string>();
  let commitment = "", seal = "", handback = "", exports = 0, reads = 0;
  let deployApproved = false, receiverApproved = false;
  const ports: Ports = {
    wait: async () => {}, notice() {},
    approve: async (label, digest, review) => {
      events.push(label);
      assert.equal(digest, hashJson(review));
      if (label === "deployment-review" && !deployApproved) return "refused";
      if (label === "receiver-review" && !receiverApproved) return "refused";
      return digest;
    },
    approvals: async () => ({
      has: async at => grants.has(at.secretName),
      read: async at => ({ value: grants.get(at.secretName)!, version: 1 }),
      create: async (at, value) => { assert(!grants.has(at.secretName)); grants.set(at.secretName, value); },
    }),
    host: async (_, action, data) => {
      events.push(action);
      if (action === "registration") return { state: "consumed", enrollmentId: id, transactionHash: id };
      if (action === "records") return { input: { schema: "pirate.public-registration-input/1", ...input },
        plan: { planId: "plan", planDigest: "a".repeat(64) }, original: {} };
      if (action === "stage") {
        handback = hashJson(data!.receiver);
        return { sealDigest: seal, admitted: false };
      }
      if (action === "receipt") {
        if (++reads === 1) return { error: "install_receipt_unavailable" };
        return { handbackDigest: handback, sealDigest: seal, commitment, recordDigest: hashJson({}),
          credentialDigest: hashJson({ keyReference: "service-auth", generation: 1, sha256: id }) };
      }
      if (action === "before-approval") return { pending: true };
      assert.equal(action, "activation");
      return { activation: {}, applied: {} };
    },
    command: async (name, args) => {
      const get = (key: string) => args[args.indexOf("--" + key) + 1]!;
      const action = args.includes("--action") ? get("action") : args[0];
      if (name === "enrollment-origin-cli") {
        events.push(action);
        if (action === "disarm") return { phase: "contained", review };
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
          const packet = { commitment, record: {}, initialized: id };
          await save(join((await read(get("config"))).stateDir, "sealed.json"), packet);
          seal = hashJson(packet);
          return { ok: true, command: operation, digest: seal, keyRemoved: true, commandProcesses: "stopped" };
        }
        if (name === "launch-managed-login") return { action: operation, commitment, targetDigest: id };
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
        if (action === "package") return { action, profileHash: id,
          registrationDigest: hashJson(cfg.inputs.publishing.registrations[0]), bindingDigest: hashJson(files.binding) };
        assert.equal(action, "intent");
        commitment = hashJson(cfg);
        const intent = { commitment, planDigest: id, plan: { stack: prefix,
          resources: Array.from({ length: 9 }, () => ({ action: "create" })) } };
        await save(join(cfg.stateDir, "installation.json"), intent);
        return { action, commitment, planDigest: id };
      }
      if (name === "launch-evidence-capture") {
        for (const field of action === "databases" ? ["publishing", "recognition"] : ["output"])
          await save(get(field), {});
        return { ok: true, phase: "before_deploy" };
      }
      if (name === "launch-journal-values") {
        events.push(action);
        return { ok: true, phase: "before_deploy", evidenceDigest: id, ...files.values };
      }
      assert.equal(name, "launch-deploy");
      events.push("deploy");
      const cfg = await read((await read(get("plan"))).config);
      await save(join(cfg.stateDir, "bootstrap-dispatch.json"), { commitment, approval: get("approval"), planDigest: id });
      throw Error("lost");
    },
  };
  await assert.rejects(runBreak(path, pin, ports));
  assert.equal(events.at(-1), "deployment-review");
  assert.equal(grants.size, 0);
  deployApproved = true;
  await assert.rejects(runBreak(path, pin, ports));
  assert.equal(events.at(-1), "deploy");
  await assert.rejects(runBreak(path, pin, ports));
  assert.equal(events.at(-1), "receiver-review");
  assert.equal(events.includes("stage"), false);
  receiverApproved = true;
  await runBreak(path, pin, ports);
  const before = events.slice();
  await runBreak(path, pin, ports);
  assert.deepEqual(events, before);
  assert.equal(exports, 2);
  assert.equal(grants.size, 5);
  assert.deepEqual(events.filter(x => ["disarm", "observe-inclusion", "registration", "recognition", "deploy",
    "recover", "journal", "init", "seal", "stage", "receipt", "activation", "attach", "health"].includes(x)),
    ["registration", "disarm", "observe-inclusion", "registration", "recognition", "deploy", "recover",
      "journal", "init", "seal", "stage", "receipt", "receipt", "activation", "attach", "health"]);
});
