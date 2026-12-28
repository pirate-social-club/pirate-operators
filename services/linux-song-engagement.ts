import { CommunityError, hashText, insist, object } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ApplicationRelease } from "./application-native-readback.ts";
import type { SongDispatch } from "./community-application.ts";
import type { LinuxCommunityEnv } from "./linux-community.ts";
import {
  RESTORE_COMPLETED,
  RESTORE_JOURNAL,
  classifyUpgradeJournal,
  discussionRenewalFiles,
  discussionReturnFiles,
  discussionUpgradeStaging,
  mergeRenewalExpectation,
  renewalCutoverPinFromBytes,
  verifyBootActivationDigest,
  verifyPrivatePracticeRestartIntent,
  verifyPublishingActivationApplied,
  verifyPublishingRestartIntent,
  verifyRenewalPromotion,
  verifyStartupPriorRestoreReceipt,
  verifyUnopenedRestoreJournal,
  verifyUnopenedRestoreReceipt,
  type RenewalExpectation,
} from "./linux-discussion-policy.ts";
import { songEngagementVerifier, type SongServeAdmission } from "./song-engagement-verifier.ts";
import { UPGRADE_JOURNAL } from "./upgrade-hold.ts";

type Release = Awaited<ReturnType<typeof web2ApplicationRelease>>;
type Paused = "cutover" | "stale" | "unreachable";
type Hold = {
  admission: SongServeAdmission;
  admit?(): boolean | void;
  suspend?(): void;
  release(): void | Paused | Promise<void | Paused>;
};

// Only the serve owner can supply this, once per boot. It must bind the verified
// launch bytes and effective policy to the original store, exclude returns and
// recovery, and order stop, replacement and revocation after outstanding work.
// A refused acquisition gives no authority. Disconnect cannot release a hold.
export type LinuxSongBoot = Readonly<{
  admission: SongServeAdmission;
  originalDigest: string;
  launchDigest: string;
  profile: string;
  rewards?: string;
  activation?: string;
  plans: Fetcher;
  launch?: Fetcher;
  binding?: string;
  upgrade?: string;
  epoch?(): number;
  suspend?(): void;
  retire?(): void;
  acquire(): Promise<Hold | "starting" | Paused | undefined>;
}>;

type PlanCheck =
  | { state: "ready" }
  | { state: "starting" }
  | { state: "cutover"; renewal?: RenewalExpectation };

const unavailable = "verification_unavailable";

async function freshPlans(
  boot: LinuxSongBoot,
  { original, generation }: Release,
  pendingRenewal: RenewalExpectation | undefined,
): Promise<PlanCheck> {
  const read = (name: string) => boot.plans.fetch("http://upgrade-hold/" + name, { redirect: "manual" });
  const optional = async (name: string, limit = 16 * 1024 ** 2) => {
    const result = await read(name);
    insist(!result.redirected, unavailable, 503);
    if (result.status === 404) {
      await result.body?.cancel();
      return null;
    }
    insist(result.status === 200, unavailable, 503);
    const bytes = await result.arrayBuffer();
    insist(bytes.byteLength <= limit, unavailable, 503);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  const required = async (name: string, limit = 16 * 1024 ** 2) => {
    const raw = await optional(name, limit);
    insist(raw !== null, unavailable, 503);
    return raw;
  };
  const absent = async (name: string) => {
    const answer = await read(name);
    await answer.body?.cancel();
    insist(!answer.redirected && answer.status === 404, unavailable, 503);
  };

  // A 404 from an empty or unrelated plans mount is insufficient.
  const plan = original.record.body;
  const planDigest = nativeDigest(plan);
  const raw = await required("web2-launch.json");
  insist(hashText(raw).slice(2) === boot.launchDigest, unavailable, 503);
  const launch = object(JSON.parse(raw));
  insist(launch.schema === "pirate.linux-web2-launch/1" && launch.minimumGeneration === generation &&
    nativeDigest(launch.trust) === nativeDigest(original.trust) &&
    nativeDigest(JSON.parse(await required("web2-original.json"))) === nativeDigest(original.record) &&
    nativeDigest(JSON.parse(await required("web2-start-intent.json"))) === nativeDigest({
      installationId: plan.installationId, targetDigest: plan.targetDigest, planId: plan.planId, planDigest,
    }), unavailable, 503);
  for (const name of discussionReturnFiles) await absent(name);
  const launchCanonicalDigest = nativeDigest(launch);
  const loadPredecessor = (priorDigest: string) =>
    optional("web2-upgrade-predecessor-" + priorDigest + ".json");
  const restoreJournalRaw = await optional(RESTORE_JOURNAL, Number.POSITIVE_INFINITY);

  let currentReleaseSha256: string | undefined;
  let currentUpgradeDigest: string | undefined;
  let journalRaw: string | null | undefined;
  if (generation === 1) {
    insist(!Object.hasOwn(launch, "upgradeDigest") &&
      nativeDigest(launch.applicationRelease) === nativeDigest(original.release), unavailable, 503);
    for (const name of ["web2-upgrade.json", "web2-upgrade-completed.json"]) await absent(name);
    const originalNativeRaw = await optional("web2-original-native.json");
    if (originalNativeRaw !== null) {
      insist(nativeDigest(object(JSON.parse(originalNativeRaw))) === boot.originalDigest, unavailable, 503);
    }
    if (restoreJournalRaw !== null) {
      insist(!pendingRenewal, unavailable, 503);
      for (const name of discussionRenewalFiles) await absent(name);
      const ujRaw = await optional(UPGRADE_JOURNAL);
      const rcRaw = await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY);
      if (ujRaw === null) {
        const restoreJournalAgain = await optional(RESTORE_JOURNAL, Number.POSITIVE_INFINITY);
        if (restoreJournalAgain === null) {
          insist(rcRaw !== null, unavailable, 503);
          await verifyUnopenedRestoreReceipt(rcRaw, {
            installationId: plan.installationId,
            durableScope: original.durableScope,
            original,
            originalDigest: boot.originalDigest,
            originalPlanDigest: planDigest,
            generation: 1,
            launchDigest: launchCanonicalDigest,
          });
          return { state: "starting" };
        }
        await verifyUnopenedRestoreJournal(restoreJournalAgain, null, rcRaw, {
          installationId: plan.installationId,
          durableScope: original.durableScope,
          original,
          originalDigest: boot.originalDigest,
          originalPlanDigest: planDigest,
          generation: 1,
          launchDigest: launchCanonicalDigest,
        });
        return { state: "starting" };
      }
      await verifyUnopenedRestoreJournal(restoreJournalRaw, ujRaw, rcRaw, {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        original,
        originalDigest: boot.originalDigest,
        originalPlanDigest: planDigest,
        generation: 1,
        launchDigest: launchCanonicalDigest,
      });
      return { state: "starting" };
    }
    const restoreCompletedRaw = await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY);
    if (restoreCompletedRaw !== null) {
      await verifyUnopenedRestoreReceipt(restoreCompletedRaw, {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        original,
        originalDigest: boot.originalDigest,
        originalPlanDigest: planDigest,
        generation: 1,
        launchDigest: launchCanonicalDigest,
      });
    }
  } else {
    // web2ApplicationRelease verified these exact signed bytes and the active
    // row together. Compare the independent plans view, including the receipt.
    const upgrade = JSON.parse(boot.upgrade!) as import("../packages/community/web2-native-business-binding.ts").Web2NativeUpgrade;
    const digest = nativeDigest(upgrade);
    currentReleaseSha256 = upgrade.releaseSha256;
    currentUpgradeDigest = digest;
    insist(boot.binding && upgrade.previousGeneration === generation - 1 &&
      upgrade.originalDigest === boot.originalDigest && upgrade.record.body.generation === generation &&
      launch.upgradeDigest === digest && nativeDigest(launch.applicationRelease) === nativeDigest(upgrade.release) &&
      nativeDigest(JSON.parse(await required("web2-original-native.json"))) === boot.originalDigest &&
      nativeDigest(JSON.parse(await required("web2-upgrade.json"))) === digest, unavailable, 503);
    journalRaw = await optional(UPGRADE_JOURNAL);
    if (restoreJournalRaw === null && journalRaw !== null) {
      const pending = object(JSON.parse(journalRaw));
      const kind = classifyUpgradeJournal(pending, {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        originalPlanDigest: planDigest,
        originalNativeDigest: boot.originalDigest,
        generation,
        upgradeDigest: digest,
        releaseSha256: currentReleaseSha256,
      });
      if (kind === "startup") {
        insist(!pendingRenewal, unavailable, 503);
        for (const name of discussionRenewalFiles) await absent(name);
        const restoreCompletedRaw = await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY);
        if (restoreCompletedRaw !== null) {
          const priorLaunchRaw = await optional("web2-upgrade-prior-launch.json");
          if (priorLaunchRaw === null) {
            // Stage-5 completion may remove RESTORE_COMPLETED and prior launch concurrently.
            insist((await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY)) === null, unavailable, 503);
            const completedNow = object(JSON.parse(await required("web2-upgrade-completed.json")));
            insist(
              completedNow.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
                completedNow.generation === generation &&
                completedNow.installationId === plan.installationId &&
                completedNow.durableScope === original.durableScope &&
                completedNow.originalDigest === boot.originalDigest &&
                completedNow.originalPlanDigest === planDigest &&
                completedNow.upgradeDigest === digest,
              unavailable,
              503,
            );
            return { state: "starting" };
          }
          await verifyStartupPriorRestoreReceipt(restoreCompletedRaw, priorLaunchRaw, {
            installationId: plan.installationId,
            durableScope: original.durableScope,
            original,
            originalDigest: boot.originalDigest,
            originalPlanDigest: planDigest,
            originalReleaseDigest: nativeDigest(original.release),
            trust: original.trust,
            generation,
            activeJournalSuccessorPolicyDigest:
              typeof pending.successorPolicyDigest === "string" ? pending.successorPolicyDigest : undefined,
            previousUpgradeDigest: upgrade.previousUpgradeDigest,
            activePredecessorDigest: pending.predecessorDigest,
            loadPredecessor,
          });
        }
        return { state: "starting" };
      }
    }
    const receipt = object(JSON.parse(await required("web2-upgrade-completed.json")));
    insist(receipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      receipt.generation === generation && receipt.previousGeneration === upgrade.previousGeneration &&
      receipt.installationId === plan.installationId && receipt.durableScope === original.durableScope &&
      receipt.originalDigest === boot.originalDigest && receipt.originalPlanDigest === planDigest &&
      receipt.releaseSha256 === upgrade.releaseSha256 && receipt.previousReleaseSha256 === upgrade.previousReleaseSha256 &&
      receipt.upgradeDigest === digest && receipt.targetDigest === upgrade.record.body.targetDigest &&
      [receipt.priorPolicyDigest, receipt.successorPolicyDigest, receipt.successorBootstrapDigest, receipt.controllerApprovalDigest]
        .every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)), unavailable, 503);
    let curReceipt: Record<string, unknown> = receipt;
    let curUpgrade: Record<string, unknown> = upgrade as unknown as Record<string, unknown>;
    let curGen = generation;
    const seen = new Set<string>();
    while (curGen > 2) {
      const prior = curReceipt.predecessorDigest;
      insist(typeof prior === "string" && /^[a-f0-9]{64}$/.test(prior) && !seen.has(prior), unavailable, 503);
      seen.add(prior);
      const saved = object(JSON.parse(await required("web2-upgrade-predecessor-" + prior + ".json")));
      const previous = object(saved.upgrade), completed = object(saved.receipt);
      insist(nativeDigest(saved) === prior &&
        saved.successorPolicyDigest === curReceipt.successorPolicyDigest &&
        completed.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
        completed.generation === curGen - 1 &&
        completed.previousGeneration === curGen - 2 &&
        completed.installationId === plan.installationId &&
        completed.durableScope === original.durableScope &&
        completed.originalDigest === boot.originalDigest &&
        completed.originalPlanDigest === planDigest &&
        completed.successorPolicyDigest === curReceipt.priorPolicyDigest &&
        completed.upgradeDigest === curUpgrade.previousUpgradeDigest &&
        completed.releaseSha256 === curUpgrade.previousReleaseSha256 &&
        nativeDigest(previous) === curUpgrade.previousUpgradeDigest &&
        previous.originalDigest === boot.originalDigest &&
        previous.previousGeneration === curGen - 2 &&
        previous.releaseSha256 === curUpgrade.previousReleaseSha256 &&
        nativeDigest(object(previous.record).body) === curUpgrade.previousPlanDigest, unavailable, 503);
      curReceipt = completed;
      curUpgrade = previous;
      curGen--;
    }
    insist(!Object.hasOwn(curReceipt, "predecessorDigest"), unavailable, 503);
    if (restoreJournalRaw !== null) {
      insist(!pendingRenewal, unavailable, 503);
      for (const name of discussionRenewalFiles) await absent(name);
      const rcRaw = await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY);
      const restoreExpectation = {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        original,
        originalDigest: boot.originalDigest,
        originalPlanDigest: planDigest,
        generation,
        launchDigest: launchCanonicalDigest,
        currentReceipt: receipt,
        currentUpgradeDigest: digest,
        loadPredecessor,
      };
      if (journalRaw === null) {
        const restoreJournalAgain = await optional(RESTORE_JOURNAL, Number.POSITIVE_INFINITY);
        if (restoreJournalAgain === null) {
          insist(rcRaw !== null, unavailable, 503);
          await verifyUnopenedRestoreReceipt(rcRaw, restoreExpectation);
          return { state: "starting" };
        }
        await verifyUnopenedRestoreJournal(restoreJournalAgain, null, rcRaw, restoreExpectation);
        return { state: "starting" };
      }
      await verifyUnopenedRestoreJournal(restoreJournalRaw, journalRaw, rcRaw, restoreExpectation);
      return { state: "starting" };
    }
    let rollbackPredecessorDigest: string | undefined;
    if (journalRaw !== null) {
      const pending = object(JSON.parse(journalRaw));
      const kind = classifyUpgradeJournal(pending, {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        originalPlanDigest: planDigest,
        originalNativeDigest: boot.originalDigest,
        generation,
        upgradeDigest: digest,
        releaseSha256: currentReleaseSha256,
      });
      if (kind === "rollback_startup" && typeof pending.predecessorDigest === "string") {
        rollbackPredecessorDigest = pending.predecessorDigest;
      }
    }
    const restoreCompletedRaw = await optional(RESTORE_COMPLETED, Number.POSITIVE_INFINITY);
    if (restoreCompletedRaw !== null) {
      await verifyUnopenedRestoreReceipt(restoreCompletedRaw, {
        installationId: plan.installationId,
        durableScope: original.durableScope,
        original,
        originalDigest: boot.originalDigest,
        originalPlanDigest: planDigest,
        generation,
        launchDigest: launchCanonicalDigest,
        currentReceipt: receipt,
        currentUpgradeDigest: digest,
        ...(rollbackPredecessorDigest ? { rollbackPredecessorDigest } : {}),
        loadPredecessor,
      });
    }
  }

  if (journalRaw === undefined) journalRaw = await optional(UPGRADE_JOURNAL);
  const cutoverRaw = await optional("web2-renewal-cutover.json", 4096);
  const promotionRaw = await optional("web2-renewal-promotion.json");
  const restartRaw = await optional("web2-publishing-activation-restart.json");
  const practiceRestartRaw = await optional("web2-private-practice-activation-restart.json");

  if (journalRaw === null) {
    let stagingPresent = false;
    for (const name of discussionUpgradeStaging) {
      const answer = await read(name);
      await answer.body?.cancel();
      insist(!answer.redirected, unavailable, 503);
      if (answer.status !== 404) {
        insist(answer.status === 200, unavailable, 503);
        stagingPresent = true;
        break;
      }
    }
    if (stagingPresent) {
      journalRaw = await optional(UPGRADE_JOURNAL);
      insist(journalRaw !== null, unavailable, 503);
    }
  }

  if (journalRaw !== null) {
    insist(cutoverRaw === null && promotionRaw === null && restartRaw === null && practiceRestartRaw === null && !pendingRenewal, unavailable, 503);
    const pending = object(JSON.parse(journalRaw));
    const kind = classifyUpgradeJournal(pending, {
      installationId: plan.installationId,
      durableScope: original.durableScope,
      originalPlanDigest: planDigest,
      originalNativeDigest: boot.originalDigest,
      generation,
      upgradeDigest: currentUpgradeDigest,
      releaseSha256: currentReleaseSha256,
    });
    if (kind === "startup" || kind === "rollback_startup") return { state: "starting" };
    insist(kind === "pre_stop", unavailable, 503);
    return { state: "cutover" };
  }

  if (practiceRestartRaw !== null) {
    insist(cutoverRaw === null && promotionRaw === null && restartRaw === null && !pendingRenewal, unavailable, 503);
    verifyPrivatePracticeRestartIntent(practiceRestartRaw, plan);
    return { state: "cutover" };
  }

  if (cutoverRaw !== null) {
    insist(restartRaw === null, unavailable, 503);
    const pin = renewalCutoverPinFromBytes(cutoverRaw);
    const archivedRaw = await required("renewal-archives/" + pin + "/web2-renewal-promotion.json");
    if (promotionRaw !== null) insist(promotionRaw === archivedRaw, unavailable, 503);
    const expected = await verifyRenewalPromotion(archivedRaw, plan, original.trust);
    const appliedRaw = await required("web2-publishing-activation-applied.json");
    verifyPublishingActivationApplied(appliedRaw, plan, expected);
    if (boot.binding !== undefined) {
      insist(boot.activation !== undefined, unavailable, 503);
      verifyBootActivationDigest(boot.activation, [expected.activationDigest]);
    }
    const renewal = mergeRenewalExpectation(pendingRenewal, {
      pin,
      activationDigest: expected.activationDigest,
      ...(expected.privatePracticeActivationDigest !== undefined
        ? { privatePracticeActivationDigest: expected.privatePracticeActivationDigest }
        : {}),
    });
    return { state: "cutover", renewal };
  }
  if (restartRaw !== null) {
    const expected = verifyPublishingRestartIntent(restartRaw, plan);
    if (promotionRaw !== null) {
      const promo = await verifyRenewalPromotion(promotionRaw, plan, original.trust);
      insist(promo.activationDigest === expected.activationDigest &&
        promo.privatePracticeActivationDigest === expected.privatePracticeActivationDigest, unavailable, 503);
    }
    return { state: "cutover", renewal: mergeRenewalExpectation(pendingRenewal, expected) };
  }
  if (promotionRaw !== null) {
    const expected = await verifyRenewalPromotion(promotionRaw, plan, original.trust);
    if (boot.activation !== undefined) {
      verifyBootActivationDigest(boot.activation, [expected.previousActivationDigest, expected.activationDigest]);
    }
    const preRestart = boot.activation !== undefined &&
      nativeDigest(object(JSON.parse(boot.activation)).body) === expected.previousActivationDigest;
    return {
      state: "cutover",
      renewal: mergeRenewalExpectation(pendingRenewal, {
        activationDigest: expected.activationDigest,
        ...(expected.privatePracticeActivationDigest !== undefined
          ? { privatePracticeActivationDigest: expected.privatePracticeActivationDigest }
          : {}),
        ...(preRestart ? { preRestart: true } : {}),
      }),
    };
  }
  if (pendingRenewal) {
    if (!pendingRenewal.preRestart) {
      const appliedRaw = await required("web2-publishing-activation-applied.json");
      verifyPublishingActivationApplied(appliedRaw, plan, pendingRenewal);
      if (pendingRenewal.pin) {
        const archivedRaw = await required("renewal-archives/" + pendingRenewal.pin + "/web2-renewal-promotion.json");
        const verified = await verifyRenewalPromotion(archivedRaw, plan, original.trust);
        insist(verified.activationDigest === pendingRenewal.activationDigest &&
          verified.privatePracticeActivationDigest === pendingRenewal.privatePracticeActivationDigest, unavailable, 503);
      }
      if (boot.binding !== undefined) {
        insist(boot.activation !== undefined, unavailable, 503);
        verifyBootActivationDigest(boot.activation, [pendingRenewal.activationDigest]);
      }
    } else {
      const appliedRaw = await optional("web2-publishing-activation-applied.json");
      if (appliedRaw !== null) {
        insist(object(JSON.parse(appliedRaw)).activationDigest !== pendingRenewal.activationDigest, unavailable, 503);
      }
    }
  }
  for (const name of discussionReturnFiles) await absent(name);
  await absent(RESTORE_JOURNAL);
  return { state: "ready" };
}

const consumed = new WeakSet<SongServeAdmission>();
const refused: SongDispatch = (_now, run) => run(undefined);

export function linuxDiscussion(boot?: LinuxSongBoot) {
  let retired = false, opened = false, localEpoch = 0, losses = 0;
  let pendingRenewal: RenewalExpectation | undefined;
  let activeServe: { epoch: number; serve: SongServeAdmission } | undefined;
  let transition: Promise<void> = Promise.resolve();
  const currentEpoch = () => (boot?.epoch ? boot.epoch() : localEpoch);
  const advanceEpoch = () => {
    if (boot?.suspend) boot.suspend();
    else localEpoch++;
    activeServe = undefined;
  };
  const retire = () => {
    retired = true;
    boot?.retire?.();
    if (!boot?.epoch) localEpoch++;
    pendingRenewal = undefined;
    activeServe = undefined;
  };
  // Before the first opening there is no authority to end, so the start-up
  // answer stays usable.
  const loseContact = (from: number) => {
    losses++;
    if (activeServe && currentEpoch() === from) advanceEpoch();
    else activeServe = undefined;
  };
  const runTransition = <T>(work: () => Promise<T>): Promise<T> => {
    const next = transition.then(work, work);
    transition = next.then(() => undefined, () => undefined);
    return next;
  };
  const admission = boot?.admission;
  if (!boot || !admission || typeof admission !== "object" || !Object.isFrozen(boot) || !Object.isFrozen(admission) || consumed.has(admission))
    return { retire, observe: () => {}, bind: () => refused };
  const host: SongServeAdmission = admission;
  consumed.add(host);

  const matches = (env: LinuxCommunityEnv) => env.DB === host.database && env.UPGRADE_HOLD !== undefined &&
    env.UPGRADE_HOLD === boot.plans && env.NATIVE_APPLICATION_UPGRADE_JSON === boot.upgrade &&
    env.NATIVE_DISCUSSION_JSON === boot.binding && env.DISCUSSION_LAUNCH === boot.launch &&
    (boot.binding === undefined || env.WEB2_PUBLISHING_ACTIVATION_JSON === boot.activation) &&
    env.SONG_ENGAGEMENT_PROFILE_JSON === boot.profile && env.REWARDS_PROFILE_JSON === boot.rewards &&
    env.SONG_ENGAGEMENT === undefined && env.SONG_ENGAGEMENT_VERY === undefined;

  function bind(env: LinuxCommunityEnv, release?: Release,
    keep?: (work: Promise<unknown>) => void): SongDispatch {
    if (retired || !boot || !release || release.generation !== host.generation || release.original.record.body.generation !== 1 ||
        (host.generation === 1 ? boot.upgrade !== undefined : !boot.upgrade || !boot.binding) ||
        host.installationId !== release.original.record.body.installationId ||
        host.communityId !== release.original.record.body.draft.enrollment.communityId || !matches(env)) {
      retire();
      return refused;
    }
    const serveOnce: SongDispatch = async (now, run) => {
      const known = losses;
      let hold: Hold | undefined;
      let myEpoch = currentEpoch();
      try {
        const admitted = await runTransition(async () => {
          const startEpoch = currentEpoch();
          myEpoch = startEpoch;
          const opening = !opened && startEpoch === 0;
          const defer = Symbol();
          try {
            insist(!retired && matches(env) && nativeDigest(release.original) === boot.originalDigest, unavailable, 503);
            // Whoever waited behind a lost check shares its failure. Otherwise each
            // would spend a whole time limit in turn on a launcher that hangs.
            if (losses !== known) throw defer;
            const acquired = await boot.acquire();
            if (acquired === "starting") {
              insist(opening, unavailable, 503);
              throw defer;
            }
            if (acquired === "stale" || acquired === "unreachable") {
              insist(!retired && matches(env), unavailable, 503);
              if (acquired === "unreachable") loseContact(startEpoch);
              throw defer;
            }
            if (acquired === "cutover") {
              if (currentEpoch() === startEpoch) advanceEpoch();
              else activeServe = undefined;
              const active = await web2ApplicationRelease(env);
              insist(active.generation === host.generation && nativeDigest(active.original) === boot.originalDigest, unavailable, 503);
              const checked = await freshPlans(boot, active, pendingRenewal);
              insist((checked.state === "cutover" || checked.state === "ready") && !retired && matches(env), unavailable, 503);
              if (checked.state === "cutover" && checked.renewal) {
                pendingRenewal = mergeRenewalExpectation(pendingRenewal, checked.renewal);
              }
              throw defer;
            }
            hold = acquired;
            insist(hold && hold.admission === host && typeof hold.release === "function", unavailable, 503);
            // The entry read happened before acquisition. Repeat it under custody.
            const active = await web2ApplicationRelease(env);
            insist(active.generation === host.generation && nativeDigest(active.original) === boot.originalDigest, unavailable, 503);
            const checked = await freshPlans(boot, active, pendingRenewal);
            if (checked.state === "starting") {
              insist(opening, unavailable, 503);
              throw defer;
            }
            if (checked.state === "cutover") {
              insist(!retired && matches(env), unavailable, 503);
              if (checked.renewal) pendingRenewal = mergeRenewalExpectation(pendingRenewal, checked.renewal);
              advanceEpoch();
              throw defer;
            }
            insist(!retired && matches(env), unavailable, 503);
            if (currentEpoch() !== startEpoch) throw defer;
            if (hold.admit && hold.admit() === false) throw defer;
            pendingRenewal = undefined;
            opened = true;
            if (!activeServe || activeServe.epoch !== myEpoch) {
              activeServe = {
                epoch: myEpoch,
                serve: Object.freeze({ ...host, current: () => !retired && currentEpoch() === myEpoch && host.current() === true }),
              };
            }
            const serve = activeServe.serve;
            const verify = songEngagementVerifier(env, serve, now);
            insist(verify, unavailable, 503);
            return { serve, verify };
          } catch (error) {
            if (error !== defer) retire();
            return undefined;
          }
        });
        if (!admitted) return await run(undefined);
        // Never retry the handler on failure. It may have committed already.
        const answer = await run(admitted.verify);
        if (currentEpoch() !== myEpoch || admitted.verify.available?.(admitted.serve.communityId) !== true) {
          if (currentEpoch() === myEpoch) retire();
          throw new CommunityError(unavailable, 503);
        }
        return answer;
      } finally {
        if (hold) {
          const held = hold;
          await runTransition(async () => {
            let released: void | Paused;
            try { released = await held.release(); }
            catch { retire(); insist(false, unavailable, 503); }
            if (released === "cutover") {
              if (currentEpoch() === myEpoch) advanceEpoch();
              else activeServe = undefined;
              let valid = false;
              try {
                const active = await web2ApplicationRelease(env);
                insist(active.generation === host.generation && nativeDigest(active.original) === boot.originalDigest, unavailable, 503);
                const checked = await freshPlans(boot, active, pendingRenewal);
                insist((checked.state === "cutover" || checked.state === "ready") && !retired && matches(env), unavailable, 503);
                if (checked.state === "cutover" && checked.renewal) {
                  pendingRenewal = mergeRenewalExpectation(pendingRenewal, checked.renewal);
                }
                valid = true;
              } catch { /* retire below */ }
              if (!valid) retire();
              insist(false, unavailable, 503);
            }
            if (released === "stale" || released === "unreachable") {
              if (released === "unreachable") loseContact(myEpoch);
              insist(false, unavailable, 503);
            }
          });
        }
      }
    };
    return (now, run) => {
      const work = serveOnce(now, run);
      // Others wait behind this check and its release. Register it before it
      // starts, so that a visitor who leaves cannot stop it half-way.
      keep?.(work.then(() => {}, () => {}));
      return work;
    };
  }
  function observe(env: LinuxCommunityEnv) {
    if (!matches(env)) retire();
  }
  return { retire, observe, bind };
}
