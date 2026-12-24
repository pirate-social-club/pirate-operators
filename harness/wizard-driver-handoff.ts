import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { bytes32 as digest, hashJson } from "../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { buildDriverEvent, type DriverHold } from "./wizard-driver-protocol.ts";
import type { RunWizardDriverFlowOptions } from "./wizard-driver-flow.ts";

type Row = Record<string, any>;

export function verifiedDomain(dns: Row | null, hostname: string | undefined, name: string | undefined) {
  return dns?.control === "verified" && dns.selection?.hostname === hostname && dns.selection?.name === name &&
    dns.verifiedHostname === hostname && dns.challenge?.txtName === "_pirate-challenge." + hostname &&
    dns.challenge.value && dns.challenge.expiresAt > Date.now() && isIPv4(dns.serverIpv4) &&
    dns.routing === "answers" && Array.isArray(dns.routingAddresses) && dns.routingAddresses.length > 0 &&
    dns.routingAddresses.every((ip: string) => ip === dns.serverIpv4);
}

function matches(actual: Row, expected: Row) {
  for (const [field, value] of Object.entries(expected)) {
    assert(value !== undefined && actual[field] === value);
  }
}

function host(v: Row) {
  const { installationId, planId, planDigest } = v.installPlan;
  assert(installationId && planId && /^[a-f0-9]{64}$/.test(planDigest));
  return { installationId, planId, planDigest };
}

function enrollment(v: Row) {
  const s = v.selection, p = v.installPlan, m = v.challenge.message;
  assert(v.schema === "pirate.web2-wizard-view/1" && v.installationAvailable === true);
  assert(v.communityAddress === null && v.controllerAuthorized === true && v.fundingAvailable === false &&
    !v.fundingAuthorized && v.policy.controllerInitialWei === "0" && v.policy.publisherInitialWei === "0");
  assert(v.policy.chainId === 6343 && v.challenge.domain.chainId === 6343);
  assert(s.origin === "https://" + v.dns.verifiedHostname &&
    verifiedDomain(v.dns, v.dns.verifiedHostname, s.name));
  assert(s.publisher === v.serverPublisher.address && s.controller !== s.publisher &&
    [s.controller, s.publisher].every(a => /^0x[a-f0-9]{40}$/.test(a)));
  const roles = { origin: s.origin, controller: s.controller, publisher: s.publisher };
  matches(m, { ...roles, installationId: digest(s.installationId), configurationUri: s.configurationUri });
  matches(p.summary, { ...roles, name: s.name, communityId: digest(s.communityId), registrationTransaction: null });
  assert(p.binding.generation === 1 && p.binding.planId === p.planId &&
    p.planId === "web2-" + digest(m.enrollmentId).slice(2));
  const binding = {
    scope: "service-wide", ...roles, serviceOrigin: v.policy.serviceOrigin,
    hostInstallationId: p.installationId, communityId: s.communityId, directoryInstallationId: s.installationId,
    chainId: 6343, directory: v.challenge.domain.verifyingContract, communityKey: digest(m.communityKey),
    enrollmentId: m.enrollmentId, configUri: s.configurationUri, commitment: digest(m.registrationCommitment),
    policyHash: digest(m.policyHash), noticeSha256: digest(m.noticeSha256),
  };
  return { ...host(v), binding, identity: hashJson({
    selection: s, plan: p, challenge: v.challenge, publisher: v.serverPublisher, signingOrigin: v.signingOrigin,
    policy: v.policy, practice: v.activation !== null, dns: v.dns,
  }) };
}

function consumed(v: Row) {
  assert(v.phase === "running" && v.installationApproved === true && v.enrollmentStep === "registered");
  matches(v.observation, { ...host(v), state: "running" });
  const e = v.enrollment, s = v.selection;
  matches(e, { enrollmentId: v.challenge.message.enrollmentId, communityId: s.communityId,
    installationId: s.installationId, configurationUri: s.configurationUri });
  assert(Array.isArray(e.operations) && e.operations.length === 1);
  const op = e.operations[0];
  assert(op.kind === "registration" && op.state === "consumed");
  const { transactionHash, blockHash, blockNumber } = op.receipt;
  assert(transactionHash === digest(op.transactionHash) && typeof blockNumber === "string" &&
    /^[1-9][0-9]*$/.test(blockNumber));
  return { ...enrollment(v), transactionHash, blockHash: digest(blockHash), blockNumber,
    enrollmentDigest: hashJson(e) };
}

export function activationIdle(v: Row) {
  const a = v.activation;
  return a === null || (a?.live === false && a.pending === false && !a.waitingForSafeBlock &&
    a.transactionHash === null && a.prepared === false && a.confirmedOnChain === false &&
    !a.batch && !a.requestDigest);
}

function idle(v: Row) {
  return v.publishing === null && activationIdle(v);
}

function currentChallenge(v: Row) {
  const expiresAt = v.challenge?.message?.expiresAt;
  return typeof expiresAt === "string" && /^[1-9][0-9]*$/.test(expiresAt) &&
    Number.isSafeInteger(Number(expiresAt)) && Number(expiresAt) > Math.floor(Date.now() / 1000);
}

function checkArmed(report: Row, expected: Row) {
  assert(report.phase === "armed" && report.pending === null && report.originalHash === null && !report.registration);
  const b = report.binding;
  matches(b, expected);
  assert(b.target.prefix && b.target.accountId && b.target.workerId && b.target.databaseId &&
    /^0x[a-f0-9]{40}$/.test(b.registrar) && /^[1-9][0-9]*$/.test(b.registrarRevision));
  [report.review, b.hostPolicyHash, b.issuerHash, b.configurationSha256, b.target.packageDigest].forEach(digest);
}

function checkClosed(report: Row, armed: Row, current: ReturnType<typeof consumed>) {
  assert(report.phase === "closed" && report.originalHash === null && report.review === armed.review &&
    hashJson(report.binding) === hashJson(armed.binding));
  const r = report.registration;
  matches(r, { transactionHash: current.transactionHash, blockNumber: current.blockNumber,
    blockHash: current.blockHash, communityId: current.binding.communityId });
  assert(Number.isSafeInteger(r.nonce) && r.nonce >= 0 && r.nonce === report.pending.nonce);
  digest(report.pending.requestHash);
  digest(r.safeBlockHash);
  assert(typeof r.safeBlockNumber === "string" && /^[1-9][0-9]*$/.test(r.safeBlockNumber) &&
    BigInt(r.safeBlockNumber) >= BigInt(r.blockNumber));
  if (r.safeBlockNumber === r.blockNumber) assert(r.safeBlockHash === r.blockHash);
}

function checkDelivery(ready: Row, original: ReturnType<typeof consumed>, commitment: string) {
  const { handback, delivery, seal, restart, scope } = ready;
  matches(handback, { schema: "pirate.managed-install-handback/1", installationId: original.installationId,
    serviceStopped: true, agentStopped: true, leaseReleased: true });
  matches(seal, { action: "seal", commitment: digest(commitment) });
  matches(delivery, { commitment, sealDigest: digest(seal.sealDigest), handbackDigest: hashJson(handback) });
  matches(restart, { serviceRunning: true, agentRunning: true, agentStartedFirst: true,
    recordDigest: digest(delivery.recordDigest), credentialDigest: digest(delivery.credentialDigest) });
  matches(scope, { installationId: original.installationId, planId: original.planId, planDigest: original.planDigest,
    transactionHash: original.transactionHash, communityId: original.binding.communityId, pinCustody: "community" });
  [handback.evidenceDigest, restart.evidenceDigest, scope.grantSha256, scope.selectionDigest, scope.profileHash]
    .forEach(digest);
  assert(typeof scope.admissionReference === "string" && scope.admissionReference.trim());
  return scope as Row;
}

// Each checkpoint directory belongs to one delivery. An incomplete write,
// a changed record or any possible prior click requires operator recovery.
async function pin(directory: string, name: string, value: Row) {
  try { await createJSON(directory, name, value); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const saved = await readPrivateJSON<Row>(join(directory, name + ".json"), 4096);
    assert(hashJson(saved) === hashJson(value));
  }
}

async function requireAbsent(directory: string, name: string) {
  try { await lstat(join(directory, name + ".json")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  assert.fail("prior_effect");
}

// The operator owns CLI execution and host process evidence. Only private,
// create-once requests and digest-matched responses cross that boundary.
export function driverHandoffs(options: RunWizardDriverFlowOptions) {
  const { input, browser, emit } = options;
  const directory = input.handoffDirectory!;
  let plan: ReturnType<typeof enrollment> | undefined;
  let armed: Row | undefined;
  let registered: ReturnType<typeof consumed> | undefined;
  let scope: Row | undefined;
  let activating = false;
  let healthy = false;
  let publishingIdentity: string | undefined;
  let admission: string | undefined;

  async function ready(step: DriverHold, checkpoint: string, wait = true) {
    const deadline = Date.now() + options.stepTimeoutMs;
    do {
      try {
        await privateDirectory(directory);
        const value = await readPrivateJSON<Row>(join(directory, step + "-ready.json"), 65_536);
        assert(value.checkpoint === checkpoint);
        return value;
      } catch (error) {
        if (!wait || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await delay(options.pollIntervalMs);
    } while (Date.now() < deadline);
    throw Error("handoff_timeout");
  }

  async function hold(step: DriverHold, fields: Row) {
    browser.allowMutations(false);
    const record = { schema: "pirate.wizard-driver-handoff/1", step, requestId: randomUUID(), ...fields };
    const checkpoint = hashJson(record);
    await createJSON(directory, step, record);
    emit(buildDriverEvent({ event: "hold", step, checkpoint, classification: input.mode }));
    return checkpoint;
  }

  /** Arming changes only what the view says about the registration service. */
  async function unchanged(view: Row) {
    const current = await browser.readState();
    const compared = ({ registrationService: _, ...rest }: Row) => hashJson(rest);
    assert(current.ok && compared(current.snapshot.view as Row) === compared(view));
  }

  function verifyOriginal(v: Row) {
    if (registered) return hashJson(consumed(v)) === hashJson(registered);
    if (!plan || !armed || hashJson(enrollment(v)) !== hashJson(plan)) return false;
    if (!idle(v)) return false;
    if (v.enrollmentStep === "registered") {
      registered = consumed(v);
      return true;
    }
    return !v.installationReselectionAvailable;
  }

  function verifyPublishing(v: Row) {
    const pub = v.publishing;
    assert(scope && !pub.renewal && pub.live === true);
    matches(pub.authorization, { communityId: scope.communityId, ownerWallet: v.selection.controller });
    matches(pub.selection, { selectionDigest: scope.selectionDigest });
    matches(pub.selection.grant, { sha256: scope.grantSha256, communityId: scope.communityId,
      ownerWallet: v.selection.controller, communityOrigin: v.selection.origin });
    const { sha256, ...grant } = pub.selection.grant;
    assert(hashJson(grant) === sha256);
    matches(grant.destination, { publisher: v.selection.publisher, chainId: 6343 });
    matches(pub.authorization, { validFrom: grant.validFrom, expiresAt: grant.expiresAt });
    assert(hashJson(pub.authorization.policy) === hashJson(grant.policy));
    // The remounted page passes these fields directly to the native wallet.
    // Reconstruct the Wizard wire message from the grant and original directory.
    assert(registered);
    const expected = ownerAuthorizationTypedData(pub.authorization, {
      schema: "pirate.community-config/4", chainId: 6343,
      directory: registered.binding.directory, communityId: registered.binding.communityId,
    });
    const requestDigest = hashJson({
      ...expected,
      message: { ...expected.message, validFrom: String(expected.message.validFrom),
        expiresAt: String(expected.message.expiresAt) },
    });
    assert(pub.requestDigest === requestDigest && hashJson(pub.typedData) === requestDigest);
    const identity = hashJson({ selection: pub.selection, authorization: pub.authorization, requestDigest });
    if (publishingIdentity) assert(publishingIdentity === identity);
    return identity;
  }

  function verifies(v: Row, action?: string) {
    try {
      if (!verifyOriginal(v)) return false;
      if (action === "install" && (!currentChallenge(v) || v.installationApproved ||
          v.observation !== null || v.enrollment !== null || v.enrollmentStep !== "install")) return false;
      if (publishingIdentity && !v.publishing) return false;
      if (v.publishing) verifyPublishing(v);
      if (!activating && !activationIdle(v)) return false;
      if ((activating || healthy) && !(v.publishing?.attached === true && v.publishing.authorized === true &&
        v.publishing.pending === false && v.publishing.grantAttached === true)) return false;
      return true;
    } catch { return false; }
  }

  function prepared(v: Row) {
    const pub = v.publishing;
    return verifies(v) && !!pub && pub.authorized === false && pub.pending === false &&
      pub.grantAttached === false && pub.attached === false && pub.activationPending === false;
  }

  async function rememberPrepared(v: Row) {
    assert(admission && prepared(v));
    publishingIdentity = verifyPublishing(v);
    await pin(directory, "publishing-prepared", { admission, publishingIdentity });
  }

  async function delivery(original: ReturnType<typeof consumed>) {
    assert(input.checkpoint && input.commitment);
    const reply = await ready("delivery", input.checkpoint, false);
    scope = checkDelivery(reply, original, input.commitment);
    const proof = hashJson(reply);
    if (admission) assert(admission === proof);
    admission = proof;
    return { checkpoint: input.checkpoint, commitment: input.commitment, proof };
  }

  return {
    get installed() { return !!armed || !!registered; },
    get activating() { return activating; },
    get healthy() { return healthy; },
    verifies,
    async preflight() {
      await privateDirectory(directory);
      if (input.mode === "resume") {
        const saved = await readPrivateJSON<Row>(join(directory, "delivery.json"), 65_536);
        assert(input.checkpoint && input.commitment && hashJson(saved) === input.checkpoint);
        assert(saved.schema === "pirate.wizard-driver-handoff/1" && saved.step === "delivery");
        await requireAbsent(directory, "publishing-prompt");
        await pin(directory, "delivery-admitted", await delivery(saved.original));
      }
    },
    async dns(v: Row) {
      const { challenge, selection, serverIpv4 } = v.dns;
      assert(selection.hostname === input.domain?.toLowerCase() && selection.name === input.communityName &&
        challenge.txtName === "_pirate-challenge." + selection.hostname && challenge.value &&
        isIPv4(serverIpv4) && challenge.expiresAt > Date.now());
      await ready("dns", await hold("dns", { challenge, selection, serverIpv4 }));
      await unchanged(v);
      assert(challenge.expiresAt > Date.now());
      browser.allowMutations("dns", activationIdle);
    },
    async arm(v: Row) {
      assert(idle(v) && v.phase === "prepared" && v.enrollmentStep === "install" &&
        v.installationApproved === false && v.enrollment === null && v.observation === null);
      plan = enrollment(v);
      const reply = await ready("enrollment", await hold("enrollment", plan));
      checkArmed(reply.report, plan.binding);
      await unchanged(v);
      assert(currentChallenge(v));
      armed = reply.report;
      browser.allowMutations("install", verifies);
    },
    async interrupt(v: Row) {
      assert(registered && armed && idle(v));
      const checkpoint = await hold("registration", { original: registered, review: armed.review });
      const { report } = await ready("registration", checkpoint);
      checkClosed(report, armed, registered);
      await unchanged(v);
      await hold("delivery", { original: registered, review: armed.review,
        registration: report.registration, pending: report.pending });
    },
    async resume(v: Row) {
      assert(activationIdle(v) && v.busy === false && input.checkpoint && input.commitment);
      await privateDirectory(directory);
      const saved = await readPrivateJSON<Row>(join(directory, "delivery.json"), 65_536);
      registered = consumed(v);
      assert(saved.schema === "pirate.wizard-driver-handoff/1" && saved.step === "delivery" &&
        hashJson(saved) === input.checkpoint && hashJson(saved.original) === hashJson(registered));
      await delivery(registered);
      if (v.publishing !== null) await rememberPrepared(v);
      else {
        await requireAbsent(directory, "publishing-prepare");
        await requireAbsent(directory, "publishing-prepared");
      }
    },
    prepared,
    rememberPrepared,
    async beginPrepare() {
      assert(admission && !publishingIdentity);
      await createJSON(directory, "publishing-prepare", { admission });
    },
    async beginPrompt(v: Row, stillReserved: () => boolean) {
      assert(registered && admission && publishingIdentity && prepared(v));
      await delivery(registered);
      const read = await browser.readState();
      if (read.ok ? read.snapshot.sessionRemainingSeconds === 0 : read.status === 401 || read.status === 403)
        return "session_ended" as const;
      assert(read.ok && hashJson(read.snapshot.view) === hashJson(v));
      const { validFrom, expiresAt } = v.publishing.authorization;
      const serverTime = read.snapshot.serverTimeSeconds;
      const capturedWallMs = Date.now();
      const capturedMonoMs = performance.now();
      const wallOffsetMs = serverTime !== undefined ? capturedWallMs - serverTime * 1000 : 0;
      const wallBaselineMs =
        serverTime !== undefined && wallOffsetMs > 0 && wallOffsetMs <= 2000
          ? serverTime * 1000
          : capturedWallMs;
      const nowSeconds = () => {
        if (serverTime === undefined) return Date.now() / 1000;
        const elapsedMs = Math.max(0, Date.now() - wallBaselineMs, performance.now() - capturedMonoMs);
        return serverTime + elapsedMs / 1000;
      };
      const current = () =>
        stillReserved() &&
        Number.isSafeInteger(validFrom) &&
        Number.isSafeInteger(expiresAt) &&
        validFrom <= nowSeconds() &&
        nowSeconds() < expiresAt;
      assert(current());
      // A lost commit after this exclusive, synced write is never replayable.
      await createJSON(directory, "publishing-prompt", { admission, publishingIdentity });
      assert(current());
      browser.allowMutations("publish", verifies);
    },
    async activate(v: Row) {
      verifyPublishing(v);
      assert(scope && v.activation && activationIdle(v) && v.publishing.authorized === true &&
        v.publishing.attached === true && v.publishing.grantAttached === true && v.publishing.pending === false);
      await unchanged(v);
      activating = true;
      browser.allowMutations("activate", verifies);
    },
    async health(v: Row) {
      verifyPublishing(v);
      assert(scope && v.publishing.authorized === true && v.publishing.attached === true &&
        v.publishing.grantAttached === true && v.publishing.pending === false);
      assert(!v.activation || (activating && v.activation.live === true && v.activation.confirmedOnChain === true));
      const commitment = input.commitment;
      const result = await ready("health", await hold("health", { scope, commitment, delivery: input.checkpoint }));
      matches(result.attach, { action: "attach", commitment });
      matches(result.health, { action: "health", commitment });
      assert(hashJson(result.scope) === hashJson(scope));
      await unchanged(v);
      healthy = true;
      browser.allowMutations("activate", verifies);
    },
  };
}
