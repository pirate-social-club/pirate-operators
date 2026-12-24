// The part of the launch sitting after the ready event, in the same held window.
//
// This module clicks nothing on the setup tab and nothing in a wallet. It reads
// the paired setup state, holds before each approval, and opens one second tab on
// the exact address of the verified plan, but only after the publisher is funded
// and the main unit runs. The launch drive then posts one song and ends. Dance is
// not enabled, and no recording is reviewed.
//
// A check that passes here never invites the owner. It only permits the reviewer
// to consider an invitation, after the safe-block age and the time left on the
// enrollment approval have been read again.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { activationIdle } from "./wizard-driver-handoff.ts";
import {
  LaunchStop,
  runLaunchDrive,
  type LaunchDriveOptions,
  type LaunchDriveResult,
  type OwnerPage,
  type StartHandoff,
} from "./wizard-operator-launch-drive.ts";
import type { LaunchPlan } from "./wizard-operator-launch-plan.ts";
import { PAIRING_UNCONFIRMED, type SecondPairing } from "./wizard-operator-pair-again.ts";
import type { OperatorSession } from "./wizard-operator-pair-browser.ts";
import type { OperatorEvent } from "./wizard-operator-pair-flow.ts";
import { digest, type Ask, type AskForCode, type QuestionStep } from "./wizard-operator-pair-record.ts";

type Row = Record<string, any>;

export interface SitePage extends OwnerPage {
  goto(url: string, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
}
export interface SittingContext {
  pages(): readonly unknown[];
  newPage(): Promise<SitePage>;
}

// Setup checks --------------------------------------------------------------

const NOT_HERE = "setup_not_at_this_step";
const ENROLLMENT_ID = /^0x[0-9a-f]{64}$/;
/** What the activation batch cost on staging. The operator judges the margin above it. */
const RECORDED_GAS_WEI = 1_110_000_000_000n;
/** Seconds that must be left on the enrollment approval before each invitation. */
const BEFORE_APPROVAL_1 = 900;
const BEFORE_APPROVAL_2 = 600;

const operationsOf = (v: Row): Row[] => (Array.isArray(v.enrollment?.operations) ? v.enrollment.operations : []);

/** Nothing may fund a role, and every identity must be the one in the verified plan. */
function enrollmentRefusal(v: Row, plan: LaunchPlan): string | null {
  if (v.fundingAvailable !== false || v.fundingAuthorized || v.policy?.controllerInitialWei !== "0" ||
      v.policy?.publisherInitialWei !== "0" || operationsOf(v).some((op) => op?.kind === "topup")) return "funding_required";
  const s = v.selection;
  if (v.policy.chainId !== 6343 || v.signingOrigin !== plan.signingOrigin || !s || s.name !== plan.communityName ||
      s.origin !== plan.origin || s.communityId !== plan.communityId || !s.controller || s.publisher !== plan.publisher ||
      v.serverPublisher?.address !== plan.publisher || s.controller === s.publisher) return "identity_mismatch";
  return null;
}

interface Approval {
  enrollmentId: string;
  /** Seconds, exactly as the host states it. */
  expiresAt: number;
}
/** The enrollment approval the host holds, or null when its fields are not exact. */
function approvalOf(v: Row): Approval | null {
  const { enrollmentId, expiresAt } = v.challenge?.message ?? {};
  return typeof enrollmentId === "string" && ENROLLMENT_ID.test(enrollmentId) && typeof expiresAt === "string" &&
    /^[1-9][0-9]*$/.test(expiresAt) && Number.isSafeInteger(Number(expiresAt))
    ? { enrollmentId, expiresAt: Number(expiresAt) } : null;
}

const roles = (v: Row) => ({ selection: v.selection, publisher: v.serverPublisher, policy: v.policy, signingOrigin: v.signingOrigin });
/** What the owner approves must stay the same from the installation approval on. */
const approvedPlan = (v: Row) => digest({ ...roles(v), plan: v.installPlan });

const registered = (v: Row) => {
  const operations = operationsOf(v);
  return v.busy === false && operations.length === 1 && operations[0]!.kind === "registration" &&
    operations[0]!.state === "consumed" && v.observation?.state === "running";
};
/** Everything the publishing approval saved. */
const savedPublishing = ({ publishing: p }: Row) =>
  digest({ selection: p.selection, authorization: p.authorization, requestDigest: p.requestDigest });
/** Whether the saved approval carries exactly these terms, down to the request the owner signed. */
function signedTerms(v: Row, terms: string | undefined): boolean {
  const { selection, authorization, requestDigest } = v.publishing;
  const grant = selection?.grant;
  if (!grant || digest(grant) !== terms) return false;
  const { communityId, ownerWallet, policy, validFrom, expiresAt } = grant;
  const expected = { schema: "pirate.owner-publishing-authorization/2" as const, communityId, ownerWallet, policy, validFrom, expiresAt };
  try {
    return digest(authorization) === digest(expected) && requestDigest === digest(signingWire(ownerAuthorizationTypedData(expected, {
      schema: "pirate.community-config/4", chainId: v.policy.chainId, communityId: v.selection.communityId,
      directory: v.challenge.domain.verifyingContract,
    })));
  } catch {
    return false;
  }
}
const published = (v: Row) => {
  const p = v.publishing;
  return p?.live === true && p.authorized === true && p.attached === true && !p.pending;
};

/**
 * The state each approval needs. The checks keep the enrollment that was offered,
 * the plan seen before the installation approval, the registration seen before
 * delivery and the terms delivered before the publishing approval. `now` is never
 * earlier than the host's own clock.
 */
function setupChecks(launch: LaunchPlan) {
  let shown: { approval: Approval; controller: string; now: number } | undefined;
  let offered: { approval: Approval; roles: string } | undefined;
  let plan: string | undefined;
  let registration: string | undefined;
  let terms: string | undefined;
  let saved: string | undefined;
  const same = (v: Row) => enrollmentRefusal(v, launch) ?? (approvedPlan(v) === plan ? null : "identity_mismatch");
  const settled = (v: Row) =>
    same(v) ?? (registration === undefined || digest(v.enrollment) === registration ? null : "identity_mismatch");
  const sameTerms = (v: Row) => signedTerms(v, terms) ? null : "publishing_terms_changed";
  /** Registered and running, with no publishing prepared. Holds before and after the restart. */
  function delivery(v: Row) {
    const refused = settled(v);
    if (refused) return refused;
    if (v.publishing !== null) return "publishing_too_early";
    if (!registered(v) || !activationIdle(v)) return NOT_HERE;
    registration = digest(v.enrollment);
    return null;
  }

  /** Connected, with the enrollment approval offered, unsigned and still valid. */
  function connected(v: Row, now: number): string | null {
    const refused = enrollmentRefusal(v, launch);
    if (refused) return refused;
    if (v.busy !== false || v.enrollmentStep !== "approve" || v.controllerAuthorized !== false) return NOT_HERE;
    const approval = approvalOf(v);
    if (!approval) return NOT_HERE;
    shown = { approval, controller: v.selection.controller, now };
    if (v.approvalExpired || approval.expiresAt <= now) return renewing(v) ?? "approval_expired";
    return null;
  }
  /** The page is waiting for the end of an unsigned approval and renews it then. Ask again after that. */
  const renewing = (v: Row) =>
    v.approvalExpired === false && v.approvalRenewal ? "approval_renewing" : null;

  return {
    connected,
    /**
     * The signers are compared and the gas suffices. Approval 1 does not need the
     * registrar, which stays closed. Passing only permits the reviewer to
     * consider inviting Approval 1.
     */
    prepared(v: Row, now: number, gasWei: string) {
      const refused = connected(v, now);
      if (refused) return refused;
      if (BigInt(gasWei) < RECORDED_GAS_WEI) return "gas_too_low";
      if (shown!.approval.expiresAt - now < BEFORE_APPROVAL_1) return renewing(v) ?? "approval_time_short";
      offered = { approval: shown!.approval, roles: digest(roles(v)) };
      return null;
    },
    /**
     * The same enrollment is approved and planned, with nothing installed or
     * registered. The operator has armed exactly this one, and the page has read
     * that registration is open. Passing only permits the reviewer to consider inviting Approval 2.
     */
    install(v: Row, now: number, enrollmentId: string) {
      const refused = enrollmentRefusal(v, launch);
      if (refused) return refused;
      if (v.busy !== false || v.enrollmentStep !== "install" || v.controllerAuthorized !== true || !v.installPlan ||
          v.installationApproved !== false || operationsOf(v).length > 0 ||
          v.observation !== null || v.publishing !== null || !activationIdle(v)) return NOT_HERE;
      const approval = approvalOf(v);
      // The page may have renewed the approval before the owner signed it. That
      // changes only its time, and always to a later one.
      if (!approval || approval.enrollmentId !== offered?.approval.enrollmentId ||
          approval.expiresAt < offered.approval.expiresAt || digest(roles(v)) !== offered.roles ||
          enrollmentId !== approval.enrollmentId ||
          v.installPlan.installationId !== launch.installationId ||
          v.installPlan.planId !== "web2-" + approval.enrollmentId.slice(2)) return "identity_mismatch";
      shown = { approval, controller: v.selection.controller, now };
      // The host clears its own flag once the approval is signed, so compare the time itself.
      if (v.approvalExpired || approval.expiresAt <= now) return "approval_expired";
      if (approval.expiresAt - now < BEFORE_APPROVAL_2) return "approval_time_short";
      if (v.registrationService === "outdated") return "registration_service_outdated";
      if (v.registrationService !== "open") return "registration_closed";
      plan = approvedPlan(v);
      return null;
    },
    delivery,
    /**
     * The delivered terms are the ones the page shows under Details, and they are
     * valid now. The owner's one press fixes and signs them, so they are kept here.
     */
    publishing(v: Row, now: number) {
      const refused = delivery(v);
      if (refused) return refused;
      const grant = v.publishingTerms;
      if (v.publishingDelivery !== "ready" || !grant) return "publishing_not_delivered";
      if (grant.communityId !== launch.communityId || grant.ownerWallet !== v.selection.controller ||
          grant.destination?.publisher !== launch.publisher) return "identity_mismatch";
      if (!(grant.validFrom <= now && now < grant.expiresAt)) return "publishing_not_valid_now";
      terms = digest(grant);
      return null;
    },
    /** The delivered terms are approved and live, and the owner has not sent the activation. */
    activation(v: Row) {
      const a = v.activation;
      const refused = settled(v) ?? (registered(v) && published(v) && a && a.live === false && a.confirmedOnChain === false &&
        !a.transactionHash && !a.pending ? sameTerms(v) : NOT_HERE);
      if (refused === null) saved = savedPublishing(v);
      return refused;
    },
    /** The same end state as the stock driver's live check, with registration confirmed. */
    finished(v: Row) {
      const a = v.activation;
      return settled(v) ?? (registered(v) && published(v) && a?.live === true && a.confirmedOnChain === true && !a.pending
        ? sameTerms(v) ?? (savedPublishing(v) === saved ? null : "publishing_terms_changed") : "setup_not_finished");
    },
    /** For the operator's signer comparison, balance read and later arming. The host's publisher is already the planned one. */
    enrollment: (): Row => shown ? { enrollmentId: shown.approval.enrollmentId, controller: shown.controller,
      publisher: launch.publisher, ...timeLeft() } : {},
    /** Shows the operator what was left at the check. The answer tool counts it again. */
    timeLeft,
  };
  function timeLeft(): Row {
    return shown ? { expiresAt: shown.approval.expiresAt, secondsLeft: shown.approval.expiresAt - shown.now } : {};
  }
}

// Answers -------------------------------------------------------------------

const allTrue = (a: Row, ...fields: string[]) => fields.every((field) => a[field] === true);

const START_ANSWER = ["handle", "intendedOwnerSignedIn", "noEarlierAttempt", "publisherFunded"];
const HANDLES = ["names_not_configured", "handle_already_settled"];
/** The drive ends its only run on a wrong value, so a mistyped one is asked again here. */
const startAnswer = (a: Row) => Object.keys(a).sort().join() === START_ANSWER.join() &&
  allTrue(a, "intendedOwnerSignedIn", "noEarlierAttempt", "publisherFunded") && HANDLES.includes(a.handle);

const ENDINGS = {
  // Arming opens the whole enrollment service, so no stop may leave it open.
  // Never having been armed counts as disarmed, and never posted counts as settled.
  hard_stop: (a: Row) => allTrue(a, "ownerAgreed", "songSettled", "verdictSettled", "enrollmentDisarmed") &&
    typeof a.signedOut === "boolean",
  song_posted: (a: Row) => allTrue(a, "ownerAgreed", "songPublished", "signedOut") &&
    a.danceEnabled === false && a.verdictStored === false,
};
type Ending = keyof typeof ENDINGS;
const isEnding = (a: Row, allowed: Ending[]) => allowed.some((ending) => a.ending === ending && ENDINGS[ending](a));
const isHardStop = (a: Row) => isEnding(a, ["hard_stop"]);

class SittingOver extends Error {}

/** Returns only when one of the agreed endings has been recorded. */
export async function runLaunchSitting(options: {
  plan: LaunchPlan;
  context: SittingContext;
  session: Pick<OperatorSession, "readState">;
  directory: string;
  files: LaunchDriveOptions["files"];
  ask: Ask;
  askForCode: AskForCode;
  pairing: SecondPairing;
  emit: (event: OperatorEvent) => void;
  drive?: typeof runLaunchDrive;
}): Promise<void> {
  const { plan, context, session, directory, files, ask, askForCode, pairing, emit, drive = runLaunchDrive } = options;
  const setup = setupChecks(plan);
  const communityPage = plan.origin + "/#/community";

  async function hold(step: QuestionStep, facts: Row, valid: (answer: Row) => boolean): Promise<Row> {
    const answer = await ask(step, facts, (a) => isHardStop(a) || valid(a));
    if (isHardStop(answer)) throw new SittingOver();
    return answer;
  }
  /** Ask until the operator says it is done and the check agrees. */
  async function confirm(step: QuestionStep, valid: (answer: Row) => boolean,
    check: (answer: Row) => Promise<string | null>, facts: () => Row = () => ({})) {
    for (let refused: Row = {}; ; ) {
      const answer = await hold(step, { ...facts(), ...refused }, valid);
      const reason = await check(answer).catch(() => "connection_lost");
      if (reason === null) return;
      refused = { refused: reason };
      emit({ event: "recheck", step, reason });
    }
  }
  async function setupState(refusal: (v: Row, now: number) => string | null): Promise<string | null> {
    if (context.pages().length !== 1) return "unexpected_window";
    const read = await session.readState();
    if (!read.ok) return read.status === 401 || read.status === 403 ? "session_ended" : "connection_lost";
    // Of the host's clock and this one, the later decides. A slow clock cannot extend an approval.
    return refusal(read.snapshot.view, Math.max(read.snapshot.serverTimeSeconds ?? 0, Math.ceil(Date.now() / 1000)));
  }
  /**
   * The restart ended the setup session, the boot terminal and the SSH forward.
   * Pair the same tab once more. Until the forward is open again on the same
   * port, this reports connection_lost and the code stays unused.
   */
  async function reconnect() {
    for (let facts: Row = {}; ; ) {
      const given = await askForCode(facts, isHardStop);
      if (!("code" in given)) throw new SittingOver();
      const reason = await pairing.pair(given.code, () => setupState(setup.delivery));
      if (reason === null) return;
      facts = { refused: reason };
      emit({ event: "recheck", step: "pair-again", reason });
      if (reason === PAIRING_UNCONFIRMED) {
        // The operator may only stop here. Never ask for another code.
        await ask("finish", { endings: ["hard_stop"], refused: reason }, isHardStop);
        throw new SittingOver();
      }
    }
  }

  /** The owner's connection and four setup approvals, with the operator's pauses between them. */
  async function approvals() {
    await confirm("connected", (a) => a.ownerConnected === true, () => setupState(setup.connected));
    await confirm("prepared",
      // Arming now would leave registration open while the owner decides.
      (a) => a.signersCompared === true && !("enrollmentArmed" in a) &&
        typeof a.gasBalanceWei === "string" && /^[0-9]{1,30}$/.test(a.gasBalanceWei),
      (a) => setupState((v, now) => setup.prepared(v, now, a.gasBalanceWei)), setup.enrollment);
    await confirm("before-install", (a) => a.enrollmentArmed === true && ENROLLMENT_ID.test(String(a.enrollmentId)),
      (a) => setupState((v, now) => setup.install(v, now, a.enrollmentId)), setup.timeLeft);
    // The services may stop only after this check has seen the registration and the tab is locked.
    // The owner may step away from here, so this asks about the window and not the owner.
    await confirm("before-delivery", (a) => allTrue(a, "windowLeftOpen", "enrollmentClosed"), async () => {
      const refused = await setupState(setup.delivery);
      if (refused) return refused;
      await pairing.lock();
      // A click just before the lock could still have prepared publishing.
      return setupState(setup.delivery);
    }, setup.timeLeft);
    await reconnect();
    // One press fixes the limits and dates and asks for the signature. So a person compares
    // the delivered ones with the accepted terms before the owner is invited to Approval 3.
    await confirm("before-publishing", (a) => allTrue(a, "deliveryRecorded", "agentStartedFirst", "termsCompared"),
      () => setupState(setup.publishing));
    // Passing only permits the reviewer to consider Approval 4, so its saved batch must already match the launch plan.
    await confirm("before-activation", (a) => allTrue(a, "batchCompared"),
      () => setupState(setup.activation));
    await confirm("setup-finished", (a) => allTrue(a, "setupFinished", "walletWindowsClosed", "attachPassed", "healthPassed"),
      () => setupState(setup.finished));
  }

  // True unless the last drive proved that its final Post was never clicked.
  let mayBePosted = false;

  async function exercise() {
    await approvals();
    // The attended service has stopped by now, so the setup tab can no longer be read.
    // The step name comes from the record module. Here it is asked before the site opens.
    await hold("confirm-top-up", {}, (a) => allTrue(a, "publisherFunded", "siteStarted"));
    const site = await context.newPage();
    // A slow first load can be reloaded by hand. The next check requires the exact address.
    await site.goto(communityPage, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});

    for (let run = 1; run <= 2; run++) {
      await confirm("signed-in", (a) => allTrue(a, "ownerSignedIn", "noPromptOpen"), async () => {
        if (site.isClosed()) return "page_closed";
        if (context.pages().length !== 2) return "unexpected_window";
        if (site.url() !== communityPage) return "wrong_address";
        return (await site.evaluate(() => (globalThis as any).innerWidth as number)) >= 1024 ? null : "window_too_narrow";
      });

      let startAnswered = false;
      const human: StartHandoff = {
        async ask(facts, signal) {
          const answer = await ask("confirm-start", facts, (a) => a.stop === true || startAnswer(a), { signal });
          if (answer.stop !== true) startAnswered = true;
          return answer as never;
        },
      };
      const evidenceDirectory = join(directory, "drive-" + run);
      await mkdir(evidenceDirectory, { mode: 0o700 });
      const result: Omit<LaunchDriveResult, "actions"> & { actions: LaunchDriveResult["actions"] | null } =
        await drive({ origin: plan.origin, song: plan.song, page: site, human, files, evidenceDirectory })
          .catch((error) => ({
            outcome: "stopped" as const,
            code: error instanceof LaunchStop ? error.code : "unexpected_error",
            actions: null, submissionId: null, postId: null, evidencePath: evidenceDirectory,
          }));
      // A drive that could not keep its evidence reports no actions. Post may then have been clicked.
      mayBePosted = result.actions === null || result.actions.post !== "not_attempted";
      await createJSON(directory, `drive-${run}-result`, result);
      emit({ event: "drive", step: "drive", outcome: result.outcome, code: result.code });

      // The one case where a person may approve a new run. The files may be
      // uploaded once the start was answered, except when Post was never offered.
      const mayRepeat = run === 1 && result.outcome === "stopped" && result.actions?.post === "not_attempted" &&
        (!startAnswered || result.code === "post_not_available");
      if (!mayRepeat) return;
      if ((await hold("after-drive", { code: result.code }, (a) => typeof a.again === "boolean")).again !== true) return;
    }
  }

  try {
    await exercise();
  } catch (error) {
    if (error instanceof SittingOver) return;
    // Closing now could lose the owner's work, so a person decides from here.
    emit({ event: "recheck", step: "finish", reason: "runtime_error" });
  }
  // Offering song_posted does not say the song was published. The operator checks that separately.
  const endings: Ending[] = mayBePosted ? ["hard_stop", "song_posted"] : ["hard_stop"];
  await ask("finish", { endings }, (a) => isEnding(a, endings));
}
