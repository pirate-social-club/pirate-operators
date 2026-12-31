import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { canonical, hashJson } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { web2NativeOriginal, web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody, type Web2PrivatePracticeActivation } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { collectorSelector, type CollectorRevisions } from "../../packages/recognition/collector-selection.ts";
import { selectionFor, type ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { siteStart, type SitePins, type SiteVerifier } from "../../services/linux-collector-start.ts";
import type { OperationLease } from "./backend-state.ts";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import { canonicalDigest, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { listenCollectorAuthority } from "./web2-collector-authority.ts";
import type { CollectorCustody } from "./web2-collector-custody.ts";
import { web2CollectorLifetime } from "./web2-collector-lifetime.ts";
import { compareSettledCollectorReceipts } from "./web2-collector-receipts.ts";
import type { Web2InstallationHostInputs } from "./web2-local-installation.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "./web2-private-practice-release.ts";
import { verifyWeb2HostAdmission, type Web2EnrollmentEvidence, type Web2HostAdmission } from "./web2-profile-authority.ts";

// In-process evidence for one independently inspected spawn. No installed
// producer yet. Never populate these from a child, socket or Wizard request.
export interface CollectorSource {
  socketPath: string;
  bootId: string;
  original: string;
  // Only from readVerifiedCompletedWeb2Upgrade for this guarded launch.
  activeUpgrade?: Web2InstallationHostInputs["activeUpgrade"];
  expectedLoaded: string;
  policy: SitePins["choice"];
  running: ContainerInstance[];
  trust: TrustAnchor;
  managedTrust: TrustAnchor;
  managedProfileHash: string;
  managedProfileGeneration: number;
  // Pair only the authenticated request and its private application binding.
  bind(verify: SiteVerifier | undefined): void;
  observe(expected: string, signal: AbortSignal): Promise<{ bootId: string; digest: string }>;
  // One guarded read. Invalidate lost before any change, including approval,
  // gate, recovery, storage repair, renewal, replacement or child exit.
  read(signal: AbortSignal): Promise<{
    lost: AbortSignal; bootId: string; running: ContainerInstance[];
    primary: boolean; retired: boolean; holds: string[]; storagePins: string[];
    admission: SignedRecord<Web2HostAdmission>;
    activation: string; applied: string;
    practice?: { record: SignedRecord<Web2PrivatePracticeActivation>; applied: string };
    registration: SignedRecord<ManagedPublishingRegistration>;
    slots: CollectorRevisions;
    configuration: CommunityConfig; transaction: string; safe: Web2EnrollmentEvidence;
  }>;
}

type Listener = Awaited<ReturnType<typeof listenCollectorAuthority>>;
type Source = (CollectorSource & { listen?: never }) |
  (Omit<CollectorSource, "bind"> & { listen(): Promise<Listener>; bind?: never });

type State = Omit<Awaited<ReturnType<CollectorSource["read"]>>, "lost" | "safe">;

// Signatures, receipts and policy. The result depends on these bytes alone,
// apart from the time bounds and safe head that inspect checks on every entry.
async function prove(lease: OperationLease, source: Source, state: State) {
  const { original, policy, trust, managedTrust, managedProfileHash, managedProfileGeneration, activeUpgrade } = source;
  const verified = activeUpgrade === undefined ? undefined : await web2NativeUpgrade(canonical(activeUpgrade.upgrade), original);
  const native = verified?.original ?? await web2NativeOriginal(original);
  const originalPlan = native.record.body, active = verified?.upgrade.record.body ?? originalPlan;
  if (verified) {
    assert(activeUpgrade && verified.originalDigest === activeUpgrade.originalNativeDigest &&
      verified.upgradeDigest === activeUpgrade.upgradeDigest &&
      canonicalDigest(native.trust) === canonicalDigest(trust) && canonicalDigest(active.draft) === canonicalDigest(originalPlan.draft),
      "collector_upgrade_changed");
  }
  const { installationId, generation, targetDigest, releaseArtifactDigest, hostFingerprint, planId } = active;
  assert(lease.installationId === installationId && generation === policy.generation && targetDigest === policy.targetDigest,
    "collector_spawn_changed");
  const current = verifyWeb2HostAdmission({ trust, now: Date.now, installationId, draft: active.draft,
    releaseArtifactDigest, targetDigest, hostFingerprint, minimumGeneration: generation, planId }, state.admission);
  assert(current.generation === generation, "collector_generation_changed");
  // Publishing, practice and both receipts retain their installation identity.
  const { draft, publishingAttachmentDigest } = originalPlan;
  const publishing = web2PublishingActivationBody(verifyRecord(JSON.parse(state.activation), native.trust), originalPlan);
  const practice = state.practice && web2PrivatePracticeActivationBody(verifyRecord(state.practice.record, trust), originalPlan);
  compareSettledCollectorReceipts({ originalPlan, running: state.running,
    publishing: { verified: publishing, applied: state.applied },
    practice: practice ? { verified: practice, applied: state.practice!.applied } : "unselected" });
  const { configuration, registration, slots } = state;
  const first = draft.configuration, originalSha256 = hashJson(first);
  const select = collectorSelector({ selected: true, registration, trust: managedTrust,
    collector: slots, expectedLearningRecords: policy.expectedLearningRecords });
  assert(select(first)?.body.configurationSha256 === originalSha256, "collector_original_changed");
  const slot = select(configuration);
  const { custody, registrationOriginal, grant } = registration.body;
  const { transactionHash: registrationTransaction } = registrationOriginal;
  const selectionDigest = selectionFor(registration.body).selectionDigest;
  assert(publishing.managedProfileHash === managedProfileHash &&
    publishing.managedProfileGeneration === managedProfileGeneration &&
    publishing.attachment.custodyBindingDigest === custody.custodyBindingDigest &&
    publishing.attachment.selection.selectionDigest === selectionDigest &&
    (publishingAttachmentDigest === undefined || publishingAttachmentDigest === publishing.attachmentDigest),
    "collector_activation_changed");
  assert(slot, "collector_unsettled");
  const { configurationSha256 } = slot.body;
  assert.deepEqual(state.storagePins, practice ? [originalSha256, practice.configurationSha256] : [originalSha256]);
  const pins: Omit<SitePins, "safe"> = { choice: policy, installationId, planDigest: canonicalDigest(active),
    originalSha256, registrationTransaction, managedProfileHash, managedProfileGeneration,
    attachmentDigest: publishing.attachmentDigest, custodyBindingDigest: custody.custodyBindingDigest, selectionDigest };
  let expiresAt = Math.min(current.expiresAt, grant.expiresAt * 1000);
  if (practice) {
    assert(practice.learningRecords === policy.expectedLearningRecords &&
      practice.privatePracticeDigest === policy.privatePracticeDigest &&
      practice.activationTransactionHash === state.transaction &&
      practice.configurationSha256 === configurationSha256, "collector_practice_changed");
    const built = buildWeb2PrivatePracticeFromPolicy(draft.deployment, native.durableScope, practice.privatePractice);
    pins.active = { configurationRevision: 2, learningRecords: practice.learningRecords,
      digest: practice.privatePracticeDigest, configurationSha256: practice.configurationSha256,
      profileHash: hashJson(built.profile) };
    if (practice.danceOwnerContextExpiresAtSeconds !== undefined)
      expiresAt = Math.min(expiresAt, practice.danceOwnerContextExpiresAtSeconds * 1000);
  } else {
    assert(state.transaction === registrationTransaction, "collector_registration_changed");
    assert(!("expectedLearningRecords" in policy) && !("privatePracticeDigest" in policy), "collector_practice_required");
  }
  const identity = canonicalDigest([state.admission, registration, slots, state.activation, state.applied,
    state.practice ?? null, state.transaction]);
  return { state, pins, expiresAt, identity, configurationSha256, startsAt: Math.max(current.issuedAt, grant.validFrom * 1000),
    maxSafeBlockAge: BigInt(active.registrationAuthority.maxSafeBlockAgeSeconds), upgraded: verified && active.enrollment };
}

type Proof = Awaited<ReturnType<typeof prove>>;

function checkSafe({ pins, state, configurationSha256, maxSafeBlockAge, upgraded }: Proof, safe: Web2EnrollmentEvidence) {
  const { registrationTransaction, originalSha256 } = pins, revision = pins.active ? 2 : 1;
  const now = BigInt(Math.floor(Date.now() / 1000));
  assert(safe.schema === "pirate.linux-web2-enrollment-evidence/1" &&
    "safeBlock" in safe && !("includedBlock" in safe) && safe.transactionHash === registrationTransaction &&
    /^0x[0-9a-f]{64}$/.test(safe.safeBlockHash) && /^0x[0-9a-f]{64}$/.test(safe.registrationBlockHash) &&
    /^\d+$/.test(safe.registrationBlock) && /^\d+$/.test(safe.safeBlock) &&
    BigInt(safe.registrationBlock) <= BigInt(safe.safeBlock) &&
    /^\d+$/.test(safe.observedAt) && BigInt(safe.observedAt) <= now && BigInt(safe.observedAt) + maxSafeBlockAge >= now &&
    safe.configurationRevision === revision && state.configuration.configurationRevision === revision &&
    "0x" + safe.configurationSha256 === configurationSha256, "collector_unsettled");
  // Practice may have been activated after this upgrade.
  if (upgraded) assert(upgraded.schema === "pirate.linux-web2-enrollment-evidence/1" &&
    upgraded.transactionHash === registrationTransaction && upgraded.registrationBlock === safe.registrationBlock &&
    upgraded.registrationBlockHash === safe.registrationBlockHash &&
    (upgraded.configurationRevision === 1 ? "0x" + upgraded.configurationSha256 === originalSha256 :
      upgraded.configurationRevision === 2 && pins.active && upgraded.configurationSha256 === safe.configurationSha256),
    "collector_registration_changed");
  return safe;
}

// Every entry reads the host again and decides again. A proof kept from this
// exchange's first inspection only spares verifying the very same bytes twice.
async function inspect(lease: OperationLease, source: Source, signal: AbortSignal, observe: boolean, kept?: Proof) {
  signal.throwIfAborted();
  await lease.assertHeld();
  const { lost, ...snapshot } = await source.read(signal);
  lost.throwIfAborted();
  const { safe: observed, ...state } = structuredClone(snapshot);
  const { bootId, expectedLoaded } = source;
  assert(state.bootId === bootId && recordedLifetime(source.running, state.running) === "same", "collector_spawn_changed");
  assert(state.primary === true && state.retired === true && Array.isArray(state.holds) && !state.holds.length,
    "collector_held");
  const proof = kept && isDeepStrictEqual(state, kept.state) ? kept : await prove(lease, source, state);
  const safe = checkSafe(proof, observed);
  if (observe) {
    const loaded = await source.observe(expectedLoaded, signal);
    assert(loaded.bootId === bootId && /^[0-9a-f]{64}$/.test(loaded.digest) &&
      JSON.stringify({ bootId, digest: loaded.digest }) === expectedLoaded, "collector_loaded_changed");
  }
  await lease.assertHeld();
  lost.throwIfAborted();
  signal.throwIfAborted();
  const { startsAt, expiresAt, identity } = proof;
  assert(Number.isSafeInteger(expiresAt) && startsAt <= Date.now() && Date.now() < expiresAt, "collector_expired");
  const pins: SitePins = { ...proof.pins, safe };
  return { pins, lost, expiresAt, identity, proof };
}

type Result = Awaited<ReturnType<ReturnType<typeof web2CollectorLifetime>["run"]>> | "disabled";

// Look up the current independently inspected spawn, or nothing for an
// unselected or unfinished installation. A lookup cannot grant admission.
export type CollectorSourceProvider = (signal: AbortSignal) => Promise<Source | undefined>;

function snapshot(source: Source): Source {
  const { read, observe, bind, listen, ...fixed } = source;
  const copy = { ...structuredClone(fixed), read: read.bind(source), observe: observe.bind(source) };
  if (listen) return { ...copy, listen: listen.bind(source) };
  assert(bind, "collector_pair_required");
  return { ...copy, bind: bind.bind(source) };
}

// Keep the original guarded lease. Reads do not restart a group. Changes
// close admission synchronously, before even a pending inspection can finish.
// With custody an unproven end can still be proven later. Until then neither a
// new exchange nor a change begins. Without it that end stays unproven for good.
export function foregroundCollector(lease: OperationLease, cancellation?: AbortSignal,
  input?: CollectorSource | CollectorSourceProvider, custody?: CollectorCustody) {
  const closed = new AbortController();
  const shutdown = cancellation ? AbortSignal.any([cancellation, closed.signal]) : closed.signal;
  let active: Promise<Result> | undefined, revoke: AbortController | undefined;
  let listenerFailed = false;
  let changes = 0, failed = false, started = false, uncertain = false;
  // A fixed source remains pinned at construction and requires explicit runs.
  const bound = input && typeof input !== "function" ? snapshot(input) : undefined;
  const provider = typeof input === "function" ? input : undefined;
  async function collect(source: Source, stop: AbortSignal): Promise<Result> {
    const { bootId, socketPath, expectedLoaded } = source;
    const first = await inspect(lease, source, AbortSignal.any([stop, AbortSignal.timeout(15_000)]), true).catch(error => {
      if (!stop.aborted || (!provider && error !== stop.reason)) throw error;
    });
    if (!first || stop.aborted) return "cancelled";
    const { pins, expiresAt, identity, lost: authority, proof } = first;
    const opening = siteStart(bootId, pins);
    const lost = AbortSignal.any([stop, authority]);
    const check = () => {
      lost.throwIfAborted();
      assert(Date.now() < expiresAt, "collector_expired");
    };
    let stage: "startup" | "application" | undefined = "startup";
    const verify: SiteVerifier = async (recipient, id, signal) => {
      check();
      assert(recipient === stage && id === bootId, "collector_pair_required");
      stage = recipient === "startup" ? "application" : undefined;
      async function refresh(observe: boolean) {
        check();
        const guard = AbortSignal.any([lost, signal, AbortSignal.timeout(5000)]);
        const current = await inspect(lease, source, guard, observe, proof);
        guard.throwIfAborted();
        check();
        // A fresh safe head may advance. The original registration and
        // selected configuration must remain the same throughout.
        const safe = current.pins.safe, prior = pins.safe;
        assert(current.identity === identity && current.lost === authority && current.expiresAt === expiresAt &&
          "safeBlock" in safe && "safeBlock" in prior && BigInt(safe.safeBlock) >= BigInt(prior.safeBlock) &&
          (safe.safeBlock !== prior.safeBlock || safe.safeBlockHash === prior.safeBlockHash) &&
          siteStart(bootId, { ...current.pins, safe: { ...safe, safeBlock: prior.safeBlock,
            safeBlockHash: prior.safeBlockHash, observedAt: prior.observedAt } }) === opening, "collector_changed");
      }
      await refresh(true);
      return { bootId, lost, expiresAt, check, expectedLoaded, pins: structuredClone(pins), beforeEnter: () => refresh(false) };
    };
    const generation = source.policy.generation;
    let listener: Listener | undefined;
    try {
      if (source.listen) listener = await source.listen();
    } catch (error) {
      listenerFailed = true;
      throw error;
    }
    try {
      let result: Result;
      try {
        if (lost.aborted) return "cancelled";
        check();
        await custody?.open(source);
        const callback = listener?.publish(bootId, opening, verify);
        if (!callback) {
          assert(source.bind, "collector_pair_required");
          source.bind(verify);
        }
        const lifetime = web2CollectorLifetime({ bootId, socketPath, generation,
          ...(callback && { exchangeId: callback.id }),
          signal: callback ? AbortSignal.any([lost, callback.signal]) : lost,
          async admit() { check(); return { applied: true, bootId, generation, lost, expiresAt, pins }; } });
        result = await lifetime.run();
      } finally {
        stage = undefined;
        // close retires this exchange and waits for outstanding reads.
        // Only the stream can prove application drain.
        if (listener) await listener.close();
        else source.bind?.(undefined);
      }
      await custody?.closed();
      return result;
    } catch (error) {
      uncertain = true;
      throw error;
    }
  }
  function run(): Promise<Result> {
    if (active) return active;
    if (!input || shutdown.aborted) return Promise.resolve("disabled");
    started = true;
    if (changes || (provider && failed)) return Promise.resolve("disabled");
    listenerFailed = false;
    const attempt = new AbortController();
    revoke = attempt;
    const stop = AbortSignal.any([shutdown, attempt.signal]);
    // Own the slot even while the provider is pending. A late result must
    // never reach inspection, let alone bind a verifier for the old boot.
    return active = Promise.resolve().then(async (): Promise<Result> => {
      if (stop.aborted) return "cancelled";
      if (bound) return collect(bound, stop);
      let source: Source | undefined;
      try {
        source = await provider?.(stop);
        // After the lookup, which also starts the retry that asks again.
        if (source) await custody?.settle(stop);
      } catch (error) {
        if (stop.aborted) return "cancelled";
        throw error;
      }
      if (stop.aborted) return "cancelled";
      return source ? collect(snapshot(source), stop) : "disabled";
    }).finally(() => {
      attempt.abort();
      if (!uncertain || custody) active = undefined;
    });
  }
  // A change or close may already be waiting when listen rejects. Report
  // that error to run(), but there is no exchange to drain in this case.
  async function drain() {
    try { await active; }
    catch (error) { if (!listenerFailed) throw error; }
  }
  function start() {
    void run().catch(() => console.error("web2_collector_unavailable"));
  }
  return {
    start, run,
    async change<T>(action: () => Promise<T>) {
      // A successful sibling cannot clear a failure in the same group.
      if (!changes) failed = false;
      changes++;
      let begun = !custody;
      try {
        revoke?.abort();
        if (custody) {
          // Only an open exchange stands in the way, however the attempt failed.
          await active?.catch(() => {});
          await custody.settle(AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]));
          await lease.assertHeld();
          begun = true;
        } else if (active) await drain();
        // Listener creation itself can fail because the lease was lost.
        if (listenerFailed) await lease.assertHeld();
        return await action();
      } catch (error) {
        // A change that never began has left nothing half done.
        if (begun) failed = true;
        throw error;
      } finally {
        changes--;
        if (!changes && !failed && started && provider && !shutdown.aborted) start();
      }
    },
    async close() {
      closed.abort();
      if (!custody) return drain();
      await active?.catch(() => {});
      if (custody.unproven()) throw Error("web2_collector_drain_unconfirmed");
    },
  };
}
