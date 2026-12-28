// Focused proposed fixtures for the disabled shared arm-intent boundary guard.
// Exercises all five acceptance cases using fixture-only
// inputs for missing live evidence sources. First use remains disabled.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { runOrigin, type OriginPorts } from "../harness/enrollment-origin.ts";
import { verifyStockPackage } from "../harness/enrollment-origin-package.ts";
import {
  captureFirstOpening, FIRST_OPENING_MIN_REMAINING_SECONDS,
  type FirstOpeningCapture, type FirstOpeningGuard, type FirstOpeningReceipt, type FirstOpeningUseRequest,
} from "../harness/first-opening-guard.ts";
import type { BreakPlan } from "../harness/launch-break-inputs.ts";
import { serverScript } from "../harness/launch-break-server.ts";
import { conversation } from "../harness/launch-break-terminal.ts";
import { originCommands } from "../harness/launch-registration-window.ts";
import { canonical, CommunityError, hashJson } from "../packages/community/common.ts";
import { enrollmentDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { loadEnrollment, renewPreparation } from "../packages/community/hosted-enrollment-store.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";

const cliPath = fileURLToPath(new URL("../harness/enrollment-origin-cli.ts", import.meta.url));
const commonUrl = new URL("../packages/community/common.ts", import.meta.url).href;
const hostedUrl = new URL("../packages/community/hosted-enrollment.ts", import.meta.url).href;
const stateUrl = new URL("../deploy/linux/backend-state.ts", import.meta.url).href;

function durableFirstUse(storeDir: string, attemptId: string) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async claim(request: FirstOpeningUseRequest): Promise<FirstOpeningReceipt> {
      calls++;
      const name = "use-" + hashJson({ review: request.review, approved: request.approved }).slice(2, 26);
      const receipt: FirstOpeningReceipt = { schema: "pirate.first-opening-use/1", ...request, attemptId, firstUse: true };
      try { await createJSON(storeDir, name, receipt); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CommunityError("first_use_already_spent");
        throw error;
      }
      return receipt;
    },
  };
}

test("shared arm-intent guard enforces freshness, durability, interrupted saves and recovery", async t => {
  const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE", serviceId: randomUUID() };
  const configuration = { ...signer("approval").trust, routes: [route] };
  const f = await hostedFixture(
    { maxBroadcastAttempts: 1, challengeSeconds: 172_800, inviteMaxSeconds: 172_800 },
    { packaged: true, primary: { configuration, keys: "{}", async check() { throw Error("unexpected verifier request"); } } },
  );
  t.after(() => f.close());
  const worker = f.worker!;
  await worker.restart({ registrar: null, funder: null, primaryKeys: null });
  const pkg = await verifyStockPackage(worker.cwd, worker.pkg.profileHash, true, worker.pkg.dependencyInput);
  const host = signer("host"), installationId = "host-one";
  const root = await realpath(await mkdtemp(join(tmpdir(), "arm-intent-guard-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { body } = await f.permissionless({ origin: route.origin });
  const hostPolicy = host.sign({
    schema: "pirate.web2-runtime-binding-policy/1", installationId, origin: route.origin,
    graph: { installationId }, target: { installationId }, issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
    ingress: registrationIngress(route.origin, true),
  });
  const input = { hostInstallationId: installationId, trust: host.trust, preparation: body, hostPolicy };
  const target = { prefix: pkg.prefix, accountId: "fixture", databaseId: "db", workerId: "worker", packageDigest: worker.pkg.profileHash };

  const prepared = await f.post("/prepare", { ...body, hostnameMode: "hns-primary" });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));

  let state = { versionId: "before", armed: false };
  const changes: boolean[] = [];
  let queryCount = 0;
  const basePorts: OriginPorts = {
    primary: pkg.configuration.primary ?? null, policy: f.policy, now: f.runtime.now, client: f.runtime.client, target,
    inspect: async () => state,
    query: async (sql, params) => { queryCount++; return (await f.db.prepare(sql).bind(...params).all()).results; },
    async change(armed, before, authorize) {
      await authorize();
      assert.deepEqual(before, state);
      changes.push(armed);
      state = { versionId: randomUUID(), armed };
    },
  };

  const journal = await mkdtemp(join(root, "journal-"));
  const preview = await runOrigin(journal, input, basePorts, "plan");
  const original = await loadEnrollment(f.db, preview.binding.enrollmentId);
  const boundary = original.expiresAt - FIRST_OPENING_MIN_REMAINING_SECONDS;
  // Advance Anvil so live setupView freshness checks succeed at the 86,400s boundary.
  await f.rpc("evm_setNextBlockTimestamp", [boundary]);
  await f.rpc("anvil_mine", ["0x1", "0x0"]);
  const existingJournal = await mkdtemp(join(root, "existing-"));
  const existingPreview = await runOrigin(existingJournal, input, { ...basePorts, now: () => boundary }, "plan");

  const { profile, config, uri } = body;
  const approval: Record<string, unknown> = {
    name: original.plan.config.app.label, preparation: { profile, config, uri },
    hostPolicy: input.hostPolicy, hostTrust: input.trust, credential: { ref: "service" },
    signed: {
      primary: true, registrar: preview.binding.registrar, registrarRevision: preview.binding.registrarRevision,
      commitment: preview.binding.commitment, policyHash: preview.binding.policyHash,
      noticeSha256: preview.binding.noticeSha256, challenge: prepared.body,
    },
  };
  const capture: FirstOpeningCapture = captureFirstOpening(installationId, approval);

  // Case 1: matched settled capture, durable first-use proof, clean primary row
  // and 86,400s remaining at the final sample passes once and stops before intent.
  await t.test("case 1: passes comparison once at 86,400s and stops before intent or apply", async () => {
    const durable = durableFirstUse(await mkdtemp(join(root, "use-c1-")), "attempt-1");
    let reads = 0;
    const guard: FirstOpeningGuard = { capture, readApproval: async () => { reads++; return approval; }, claimFirstUse: durable.claim };
    queryCount = 0;
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary, firstOpening: guard }, "arm-service", preview.review),
      /first_opening_disabled/,
    );
    assert.deepEqual([durable.calls, reads, queryCount, changes.length], [1, 1, 2, 0]);
    await assert.rejects(lstat(join(journal, "arm-intent.json")), { code: "ENOENT" });
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary, firstOpening: guard }, "arm-service", preview.review),
      /first_opening_already_checked/,
    );
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary, firstOpening: { ...guard } }, "arm-service", preview.review),
      /first_use_already_spent/,
    );
    assert.deepEqual([durable.calls, reads, changes.length], [2, 1, 0]);
    await assert.rejects(lstat(join(journal, "arm-intent.json")), { code: "ENOENT" });
  });

  // Case 4: interrupted installation saves from the host projection refuse at
  // the shared boundary even when the prior original looks clean; all files stay intact.
  await t.test("case 4: interrupted installation saves refuse at arm-intent and preserve evidence", async () => {
    const home = await mkdtemp(join(root, "host-c4-")), at = (name: string) => join(home, name);
    for (const dir of ["bin", "state", "state/wizard", "keys", "keys/signed", "setup"]) await mkdir(at(dir));
    await writeFile(at("bin/sudo"), '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
    await writeFile(at("server.env"), `SITE=${installationId}\nSTATE=${at("state")}\nKEYS=${at("keys")}\nSETUP=${at("setup")}\n`);
    const save = (name: string, value: unknown) => writeFile(at(name), JSON.stringify(value));
    await save("keys/signed/binding-policy.json", input.hostPolicy);
    await save("setup/steps.json", { issuer: { trust: input.trust }, credential: { ref: "service" } });
    const wizard = "state/wizard/web2-wizard-original.json", marker = "state/wizard/web2-wizard-initialized.json";
    const doc = enrollmentDocument(original);
    const cleanJournal = {
      schema: "pirate.web2-wizard-original/1", phase: "prepared", pending: null, enrollment: null,
      installDraft: null, installPlan: null, installationCommitment: null, observation: null,
      controllerSignature: "0xab", policyHash: preview.binding.policyHash, plan: doc.plan,
      prepared: { ...prepared.body, enrollment: doc },
      request: {
        name: original.plan.config.app.label, controller: original.plan.config.controller,
        publisher: original.plan.config.publisher, origin: original.plan.config.app.origin,
        hostnameMode: "hns-primary", hostname: new URL(original.plan.config.app.origin).hostname,
        hostInstallationId: installationId,
      },
    };
    const readFromHost = async () => {
      const script = serverScript({ site: installationId, state: at("state") } as BreakPlan, "first-approval");
      const { status, stdout } = spawnSync("/bin/bash", ["-c", script], { encoding: "utf8", env: { HOME: home, PATH: at("bin") + ":/usr/bin:/bin" } });
      if (status !== 0) throw new Error("host_first_approval_refused");
      return JSON.parse(stdout);
    };
    await save(wizard, cleanJournal);
    await save(marker, { schema: "pirate.web2-wizard-initialized/1", policyHash: preview.binding.policyHash });
    const hostCapture = captureFirstOpening(installationId, await readFromHost());

    const tmpFile = "state/wizard/.web2-interrupted.tmp";
    const draftPending = { ...cleanJournal, installDraft: { draft: 1 }, pending: "installation-prepare" };
    await save(tmpFile, draftPending);
    const storeA = durableFirstUse(await mkdtemp(join(root, "use-c4a-")), "c4-a");
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary,
        firstOpening: { capture: hostCapture, readApproval: readFromHost, claimFirstUse: storeA.claim } }, "arm-service", preview.review),
      /first_approval_unavailable/,
    );
    assert.equal(await readFile(at(wizard), "utf8"), JSON.stringify(cleanJournal));
    assert.equal(await readFile(at(tmpFile), "utf8"), JSON.stringify(draftPending));
    await unlink(at(tmpFile));

    const pendingPlan = { ...cleanJournal, installDraft: { draft: 1 }, installPlan: { planId: "p1" }, pending: "installation-prepare" };
    await save(wizard, pendingPlan);
    const storeB = durableFirstUse(await mkdtemp(join(root, "use-c4b-")), "c4-b");
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary,
        firstOpening: { capture: hostCapture, readApproval: readFromHost, claimFirstUse: storeB.claim } }, "arm-service", preview.review),
      /first_approval_unavailable/,
    );
    assert.equal(await readFile(at(wizard), "utf8"), JSON.stringify(pendingPlan));
    assert.deepEqual(changes, []);
    await assert.rejects(lstat(join(journal, "arm-intent.json")), { code: "ENOENT" });
  });

  // Cases 2 and 5: real enrollment-origin-cli.ts held child (plan-and-arm) and
  // standalone/fallback (arm-service) through originCommands.
  await t.test("cases 2 & 5: held child and fallback refuse missing, ambiguous or spent proof", async () => {
    const dirCode = await f.runtime.client.getCode({ address: f.policy.deployment.directory });
    assert(dirCode && dirCode.length > 2);
    const ledgerRow = {
      version: 1, budget_namespace: f.policy.pilotId, body: JSON.stringify(enrollmentDocument(original)),
      policy: canonical(policyDocument(f.policy)),
      preparation_hash: hashJson({ plan: preview.binding.commitment, policy: preview.binding.policyHash,
        notice: preview.binding.noticeSha256, hostnameMode: "hns-primary" }),
      invite_id: null, community_id: null, installation_id: null, allowance_id: null, redeemed_invite: null,
      id: null, state: null, kind: null, sender: null, chain_id: null, payload: null, nonce: null, attempts: null,
      request_hash: null, reservation: null, raw: null, tx_hash: null, receipt: null, ceiling: null, reserved: null,
      spent: null, amount: null, status: null, reservation_hash: null, competing: 0, previous: null, conflicts: 0,
    };

    async function childLab(mode: string, existingJournalDir?: string, existingStoreDir?: string) {
      const dir = await mkdtemp(join(root, "cli-")), at = (name: string) => join(dir, name);
      const serviceDir = at("service"), jDir = existingJournalDir ?? at("journal"), useStoreDir = existingStoreDir ?? at("use-store");
      await mkdir(serviceDir, { mode: 0o700 });
      if (!existingJournalDir) await mkdir(jDir, { mode: 0o700 });
      if (!existingStoreDir) await mkdir(useStoreDir, { mode: 0o700 });
      const stateFile = at("state.json"), eventsFile = at("events.log"), requestFile = at("request.json"), configFile = at("config.json");
      await writeFile(stateFile, JSON.stringify({ versionId: "before", armed: false }), { mode: 0o600 });
      await writeFile(eventsFile, "", { mode: 0o600 });
      await writeFile(requestFile, JSON.stringify({ deployment: serviceDir, journal: jDir, target, selection: input }), { mode: 0o600 });
      await writeFile(configFile, JSON.stringify({
        mode, policyDocument: policyDocument(f.policy), primary: pkg.configuration.primary ?? null, target,
        directoryCode: dirCode, communityId: preview.binding.communityId, ledgerRow, now: boundary,
        stateFile, eventsFile, useStoreDir, attemptId: "cli-" + mode, capture, approval,
      }), { mode: 0o600 });
      await writeFile(at("provider.mjs"), `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { CommunityError, hashJson } from ${JSON.stringify(commonUrl)};
import { parsePolicyDocument } from ${JSON.stringify(hostedUrl)};
import { createJSON } from ${JSON.stringify(stateUrl)};
const cfg = JSON.parse(readFileSync(${JSON.stringify(configFile)}, "utf8"));
const policy = parsePolicyDocument(cfg.policyDocument);
const note = line => appendFileSync(cfg.eventsFile, line + "\\n");
const blockHash = "0x" + "1".repeat(64);
async function claimFirstUse(request) {
  note("claim");
  const key = "use-" + hashJson({ review: request.review, approved: request.approved }).slice(2, 26);
  const receipt = { schema: "pirate.first-opening-use/1", ...request, attemptId: cfg.attemptId, firstUse: true };
  try { await createJSON(cfg.useStoreDir, key, receipt); }
  catch (error) {
    if (error && error.code === "EEXIST") throw new CommunityError("first_use_already_spent");
    throw error;
  }
  return receipt;
}
async function readApproval() { note("read-approval"); return cfg.approval; }
function buildGuard() {
  if (cfg.mode === "complete") return { capture: cfg.capture, readApproval, claimFirstUse };
  if (cfg.mode === "no-reader") return { capture: cfg.capture, claimFirstUse };
  if (cfg.mode === "waiting") return { capture: cfg.capture, readApproval: async () => { note("read-approval"); return { waiting: true }; }, claimFirstUse };
  if (cfg.mode === "lost") return { capture: cfg.capture, readApproval: async () => { note("read-approval"); return { connectionLost: true }; }, claimFirstUse };
  if (cfg.mode === "reader-throws") return { capture: cfg.capture, readApproval: async () => { note("read-approval"); throw new Error("lost"); }, claimFirstUse };
  if (cfg.mode === "no-capture") return { readApproval, claimFirstUse };
  if (cfg.mode === "no-proof") return { capture: cfg.capture, readApproval };
  if (cfg.mode === "ambiguous-proof") return { capture: cfg.capture, readApproval, claimFirstUse: async () => { note("claim"); return { ambiguous: true }; } };
  throw new Error("unknown_mode");
}
export async function originProvider() {
  return {
    policy, primary: cfg.primary, target: cfg.target, now: () => cfg.now,
    client: {
      getChainId: async () => policy.deployment.chainId,
      getBlock: async () => ({ number: BigInt(policy.deployment.deploymentBlock), hash: blockHash, timestamp: BigInt(cfg.now), baseFeePerGas: 0n }),
      getCode: async () => cfg.directoryCode,
      getTransactionCount: async () => 0,
      readContract: async () => ({ account: policy.registrar, revision: BigInt(policy.registrarRevision), totalRegistered: 0n, totalLimit: 10n, validUntil: BigInt(cfg.now + 1000000) }),
      getBalance: async () => BigInt(policy.globalCeiling),
      call: async () => ({ data: cfg.communityId }),
    },
    inspect: async () => JSON.parse(readFileSync(cfg.stateFile, "utf8")),
    query: async () => { note("query"); return [cfg.ledgerRow]; },
    async change(armed, before, authorize) {
      await authorize();
      note("apply:" + armed);
      writeFileSync(cfg.stateFile, JSON.stringify({ versionId: armed ? "armed-1" : "disarmed-2", armed }));
    },
    firstOpening: buildGuard(),
  };
}
`, { mode: 0o600 });
      await writeFile(at("hooks.mjs"), `import { registerHooks } from "node:module";
registerHooks({ resolve: (name, context, next) => /\\/enrollment-origin-provider\\.ts$/.test(name)
  ? { url: ${JSON.stringify("file://" + at("provider.mjs"))}, shortCircuit: true } : next(name, context) });
`, { mode: 0o600 });
      const env = { PATH: "/usr/bin:/bin", TMPDIR: dir };
      const cliArgs = (cmdArgs: string[]) => ["--import", at("hooks.mjs"), cliPath, ...cmdArgs];
      const runStandalone = (cmdArgs: string[]) => { const talk = conversation(cliArgs(cmdArgs), env); talk.drop(); return talk.planned; };
      const events = async () => (await readFile(eventsFile, "utf8")).trim().split("\n").filter(Boolean);
      return { requestFile, jDir, useStoreDir, env, cliArgs, runStandalone, events };
    }

    const missingModes: ReadonlyArray<readonly [string, RegExp]> = [
      ["no-reader", /first_opening_reader_missing/],
      ["waiting", /first_approval_unavailable/],
      ["lost", /first_approval_unavailable/],
      ["reader-throws", /first_approval_unavailable/],
      ["no-capture", /first_opening_capture_missing/],
      ["no-proof", /first_use_proof_missing/],
    ];
    for (const [mode, expectedCode] of missingModes) {
      const heldLab = await childLab(mode);
      const held = conversation(heldLab.cliArgs(["plan-and-arm", heldLab.requestFile]), heldLab.env);
      const planned = await held.planned;
      assert.equal(planned.phase, "disarmed");
      let fallbackCalls = 0, waits = 0;
      const send = originCommands({ notice() {}, async wait() { waits++; },
        async command(_name, cmdArgs) { fallbackCalls++; return heldLab.runStandalone(cmdArgs); } });
      await assert.rejects(send(["arm-service", heldLab.requestFile, String(planned.review)], () => held.arm(String(planned.review))), expectedCode);
      assert.deepEqual([fallbackCalls, waits], [0, 0]);
      assert(!(await heldLab.events()).some(e => e.startsWith("apply:")));
      await assert.rejects(lstat(join(heldLab.jDir, "arm-intent.json")), { code: "ENOENT" });

      const fallbackLab = await childLab(mode, heldLab.jDir);
      let standaloneCalls = 0, standaloneWaits = 0;
      const sendFallback = originCommands({ notice() {}, async wait() { standaloneWaits++; },
        async command(_name, cmdArgs) { standaloneCalls++; return fallbackLab.runStandalone(cmdArgs); } });
      await assert.rejects(sendFallback(["arm-service", fallbackLab.requestFile, String(planned.review)]), expectedCode);
      assert.deepEqual([standaloneCalls, standaloneWaits], [1, 0]);
      assert(!(await fallbackLab.events()).some(e => e.startsWith("apply:")));
      await assert.rejects(lstat(join(heldLab.jDir, "arm-intent.json")), { code: "ENOENT" });
    }

    // Case 5a: lose confirmation in held child; fallback fresh process refuses ambiguous proof.
    const lostConfLab = await childLab("complete");
    const heldLost = conversation(lostConfLab.cliArgs(["plan-and-arm", lostConfLab.requestFile]), lostConfLab.env);
    const plannedLost = await heldLost.planned;
    assert.equal(plannedLost.phase, "disarmed");
    const ambiguousFallback = await childLab("ambiguous-proof", lostConfLab.jDir, lostConfLab.useStoreDir);
    let lostFallbackCalls = 0, lostWaits = 0;
    const sendAfterLost = originCommands({ notice() {}, async wait() { lostWaits++; },
      async command(_name, cmdArgs) { lostFallbackCalls++; return ambiguousFallback.runStandalone(cmdArgs); } });
    await assert.rejects(
      sendAfterLost(["arm-service", ambiguousFallback.requestFile, String(plannedLost.review)], () => heldLost.arm("0x" + "b".repeat(64))),
      /first_use_unconfirmed/,
    );
    assert.deepEqual([lostFallbackCalls, lostWaits], [1, 1]);
    await assert.rejects(lstat(join(lostConfLab.jDir, "arm-intent.json")), { code: "ENOENT" });

    // Case 5b: interrupt after comparison before intent; fresh process reentering refuses spent use.
    const spentLab = await childLab("complete");
    const heldSpent = conversation(spentLab.cliArgs(["plan-and-arm", spentLab.requestFile]), spentLab.env);
    const plannedSpent = await heldSpent.planned;
    assert.equal(plannedSpent.phase, "disarmed");
    await assert.rejects(heldSpent.arm(String(plannedSpent.review)), /first_opening_disabled/);
    await assert.rejects(lstat(join(spentLab.jDir, "arm-intent.json")), { code: "ENOENT" });
    const reentryLab = await childLab("complete", spentLab.jDir, spentLab.useStoreDir);
    await assert.rejects(reentryLab.runStandalone(["arm-service", reentryLab.requestFile, String(plannedSpent.review)]), /first_use_already_spent/);
    assert(!(await reentryLab.events()).includes("read-approval"));
    assert(!(await reentryLab.events()).some(e => e.startsWith("apply:")));
    await assert.rejects(lstat(join(spentLab.jDir, "arm-intent.json")), { code: "ENOENT" });
  });

  // Case 3: fixed review and ID; refuse 86,399s drop, ledger-only renewal,
  // journal+ledger renewal with old capture, and a new claim after preflight.
  await t.test("case 3: refuses 86,399s drop, renewals under same ID and post-preflight claim", async () => {
    let afterApproval = false, checkSamples = 0;
    const dropStore = durableFirstUse(await mkdtemp(join(root, "use-c3-drop-")), "c3-drop");
    await assert.rejects(
      runOrigin(journal, input, {
        ...basePorts,
        now: () => (!afterApproval ? boundary : ++checkSamples === 1 ? boundary : boundary + 1),
        firstOpening: { capture, claimFirstUse: dropStore.claim, async readApproval() { afterApproval = true; return approval; } },
      }, "arm-service", preview.review),
      /first_preparation_inactive/,
    );
    assert.equal(checkSamples, 2);

    const renewed = await renewPreparation(f.db, original, original.expiresAt + 86_400, original.expiresAt);
    assert.equal(renewed.id, original.id);
    const ledgerOnlyStore = durableFirstUse(await mkdtemp(join(root, "use-c3-ledger-")), "c3-ledger");
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary,
        firstOpening: { capture, readApproval: async () => approval, claimFirstUse: ledgerOnlyStore.claim } }, "arm-service", preview.review),
      /first_preparation_inactive/,
    );

    const refreshed = await f.post("/prepare", { ...body, hostnameMode: "hns-primary" });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.enrollmentId, original.id);
    const latestApproval: Record<string, unknown> = {
      ...approval, signed: { ...(approval.signed as Record<string, unknown>), challenge: refreshed.body },
    };
    const oldCaptureStore = durableFirstUse(await mkdtemp(join(root, "use-c3-oldcap-")), "c3-oldcap");
    await assert.rejects(
      runOrigin(journal, input, { ...basePorts, now: () => boundary,
        firstOpening: { capture, readApproval: async () => latestApproval, claimFirstUse: oldCaptureStore.claim } }, "arm-service", preview.review),
      /first_approval_changed/,
    );

    const latestCapture = captureFirstOpening(installationId, latestApproval);
    const claimStore = durableFirstUse(await mkdtemp(join(root, "use-c3-claim-")), "c3-claim");
    await assert.rejects(
      runOrigin(journal, input, {
        ...basePorts, now: () => boundary,
        firstOpening: {
          capture: latestCapture, claimFirstUse: claimStore.claim,
          async readApproval() {
            await f.db.prepare("INSERT INTO hosted_enrollments(id,community_id,installation_id) VALUES(?,?,?)")
              .bind(preview.binding.enrollmentId, preview.binding.communityId, preview.binding.directoryInstallationId).run();
            return latestApproval;
          },
        },
      }, "arm-service", preview.review),
      /registration_work_unresolved/,
    );
    assert.deepEqual(changes, []);
    await assert.rejects(lstat(join(journal, "arm-intent.json")), { code: "ENOENT" });
  });

  // Case 5c: existing arm-intent preserves readback, observation, removal and
  // post-disarm diagnosis without any new comparison or arm apply.
  await t.test("case 5c: existing arm-intent preserves readback and removal without comparison", async () => {
    await createJSON(existingJournal, "arm-intent", { review: existingPreview.review });
    state = { versionId: "armed-existing", armed: true };
    const hostileGuard: FirstOpeningGuard = {
      capture,
      readApproval: async () => { throw new Error("unexpected_approval_read"); },
      claimFirstUse: async () => { throw new Error("unexpected_first_use_claim"); },
    };
    const guardedPorts: OriginPorts = { ...basePorts, now: () => boundary, firstOpening: hostileGuard };
    assert.equal((await runOrigin(existingJournal, input, guardedPorts, "arm-service", existingPreview.review)).phase, "armed");
    assert.deepEqual(changes, []);
    assert.equal((await runOrigin(existingJournal, input, guardedPorts, "observe", existingPreview.review)).phase, "claim-unresolved");
    assert.equal((await runOrigin(existingJournal, input, guardedPorts, "disarm", existingPreview.review)).phase, "contained");
    assert.deepEqual(changes, [false]);
    const diagnosed = await runOrigin(existingJournal, input, guardedPorts, "diagnose", existingPreview.review);
    assert.equal(diagnosed.phase, "unresolved");
    assert.equal(diagnosed.diagnostic?.state, "claim-unresolved");
  });

  assert.equal(f.state.sendCount, 0);
  assert.equal(await f.db.prepare("SELECT count(*) FROM hosted_operations").first("count(*)"), 0);
});
