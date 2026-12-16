// The part of the sitting after the ready event, in the same held window.
//
// This module clicks nothing on the setup tab and nothing in a wallet. It reads
// the paired setup state, holds before each approval, opens one second tab on
// the exact rehearsal site and hands that tab to the approved r2 drive once the
// owner has signed in. The drive always ends after Enable Dance. No learner
// recording is reviewed in this sitting.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createJSON } from "../deploy/linux/backend-state.ts";
import {
  REHEARSAL_ORIGIN,
  RehearsalStop,
  runOwnerRehearsal,
  type HumanHandoff,
  type HumanStep,
  type OwnerPage,
  type OwnerRehearsalOptions,
} from "./rehearsal-owner-attended-r2.ts";
import { activationIdle } from "./wizard-driver-handoff.ts";
import type { SecondPairing } from "./wizard-operator-pair-again.ts";
import type { OperatorSession } from "./wizard-operator-pair-browser.ts";
import type { OperatorEvent } from "./wizard-operator-pair-flow.ts";
import { digest, type Ask, type AskForCode, type QuestionStep } from "./wizard-operator-pair-record.ts";

type Row = Record<string, any>;

export const COMMUNITY_PAGE = REHEARSAL_ORIGIN + "/#/community";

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

const operationsOf = (v: Row): Row[] => (Array.isArray(v.enrollment?.operations) ? v.enrollment.operations : []);

/** Nothing may fund a role, and the enrolled site and roles must be right. */
function enrollmentRefusal(v: Row, name: string): string | null {
  if (v.fundingAvailable !== false || v.fundingAuthorized || v.policy?.controllerInitialWei !== "0" ||
      v.policy?.publisherInitialWei !== "0" || operationsOf(v).some((op) => op?.kind === "topup")) return "funding_required";
  const s = v.selection;
  if (v.policy.chainId !== 6343 || !s || s.name !== name || s.origin !== REHEARSAL_ORIGIN || !s.controller ||
      s.publisher !== v.serverPublisher?.address || s.controller === s.publisher) return "identity_mismatch";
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
const published = (v: Row) => {
  const p = v.publishing;
  return p?.live === true && p.authorized === true && p.attached === true && !p.pending;
};

/**
 * The state each approval needs. The checks keep the enrollment that was armed,
 * the plan seen before the installation approval and the registration seen
 * before delivery. `now` is never earlier than the host's own clock.
 */
function setupChecks(name: string) {
  let shown: { approval: Approval; controller: string; now: number } | undefined;
  let armed: { approval: string; roles: string } | undefined;
  let plan: string | undefined;
  let registration: string | undefined;
  const same = (v: Row) => enrollmentRefusal(v, name) ?? (approvedPlan(v) === plan ? null : "identity_mismatch");
  const settled = (v: Row) =>
    same(v) ?? (registration === undefined || digest(v.enrollment) === registration ? null : "identity_mismatch");

  /** Connected, with the enrollment approval offered, unsigned and still valid. */
  function connected(v: Row, now: number): string | null {
    const refused = enrollmentRefusal(v, name);
    if (refused) return refused;
    if (v.busy !== false || v.enrollmentStep !== "approve" || v.controllerAuthorized !== false) return NOT_HERE;
    const approval = approvalOf(v);
    if (!approval) return NOT_HERE;
    shown = { approval, controller: v.selection.controller, now };
    return v.approvalExpired || approval.expiresAt <= now ? "approval_expired" : null;
  }

  return {
    connected,
    /** Armed for exactly the enrollment the owner is about to approve. */
    armed(v: Row, now: number, enrollmentId: string, gasWei: string) {
      const refused = connected(v, now);
      if (refused) return refused;
      if (enrollmentId !== shown!.approval.enrollmentId) return "identity_mismatch";
      if (BigInt(gasWei) < RECORDED_GAS_WEI) return "gas_too_low";
      armed = { approval: digest(shown!.approval), roles: digest(roles(v)) };
      return null;
    },
    /** The same enrollment is approved, planned and still valid, with nothing installed or registered. */
    install(v: Row, now: number) {
      const refused = enrollmentRefusal(v, name);
      if (refused) return refused;
      if (v.busy !== false || v.enrollmentStep !== "install" || v.controllerAuthorized !== true || !v.installPlan ||
          v.installationApproved !== false || operationsOf(v).length > 0 ||
          v.observation !== null || v.publishing !== null || !activationIdle(v)) return NOT_HERE;
      const approval = approvalOf(v);
      if (!approval || digest(approval) !== armed?.approval || digest(roles(v)) !== armed.roles ||
          v.installPlan.planId !== "web2-" + approval.enrollmentId.slice(2)) return "identity_mismatch";
      shown = { approval, controller: v.selection.controller, now };
      // The host clears its own flag once the approval is signed, so compare the time itself.
      if (v.approvalExpired || approval.expiresAt <= now) return "approval_expired";
      plan = approvedPlan(v);
      return null;
    },
    /** Registered and running, with no publishing prepared. Holds before and after the restart. */
    delivery(v: Row) {
      const refused = settled(v);
      if (refused) return refused;
      if (v.publishing !== null) return "publishing_too_early";
      if (!registered(v) || !activationIdle(v)) return NOT_HERE;
      registration = digest(v.enrollment);
      return null;
    },
    /** Publishing is live and the owner has not sent the activation. */
    activation(v: Row) {
      const a = v.activation;
      return settled(v) ?? (registered(v) && published(v) && a && a.live === false && a.confirmedOnChain === false &&
        !a.transactionHash && !a.pending ? null : NOT_HERE);
    },
    /** The same end state as the stock driver's live check, with registration confirmed. */
    finished(v: Row) {
      const a = v.activation;
      return settled(v) ?? (registered(v) && published(v) && a?.live === true && a.confirmedOnChain === true && !a.pending
        ? null : "setup_not_finished");
    },
    /** For the operator's arming and balance read. */
    enrollment: (): Row => shown ? { enrollmentId: shown.approval.enrollmentId, controller: shown.controller, ...timeLeft() } : {},
    /** For the operator's decision to let the owner approve. */
    timeLeft,
  };
  function timeLeft(): Row {
    return shown ? { expiresAt: shown.approval.expiresAt, secondsLeft: shown.approval.expiresAt - shown.now } : {};
  }
}

// Answers -------------------------------------------------------------------

// A mistyped answer is asked again here. The drive would end its only run on it.
const DRIVE_ANSWERS = {
  "confirm-start": ["handle", "intendedOwnerSignedIn", "noEarlierAttempt", "publisherEmpty"],
  "confirm-top-up": ["coversSongAndFirstVerdict", "submissionId", "toppedUpBySeparateProcess"],
};

const allTrue = (a: Row, ...fields: string[]) => fields.every((field) => a[field] === true);
const ENDINGS = {
  // Arming opens the whole enrollment service, so no stop may leave it open.
  // Never having been armed counts as disarmed.
  hard_stop: (a: Row) => allTrue(a, "ownerAgreed", "songSettled", "verdictSettled", "enrollmentDisarmed") &&
    typeof a.signedOut === "boolean",
  review_deferred: (a: Row) => allTrue(a, "ownerAgreed", "songPublished", "danceEnabled", "signedOut") &&
    a.verdictStored === false,
};
type Ending = keyof typeof ENDINGS;
const isEnding = (a: Row, allowed: Ending[]) => allowed.some((ending) => a.ending === ending && ENDINGS[ending](a));
const isHardStop = (a: Row) => isEnding(a, ["hard_stop"]);

class SittingOver extends Error {}

/** Returns only when one of the agreed endings has been recorded. */
export async function runSitting(options: {
  context: SittingContext;
  session: Pick<OperatorSession, "readState">;
  communityName: string;
  directory: string;
  files: OwnerRehearsalOptions["files"];
  ask: Ask;
  askForCode: AskForCode;
  pairing: SecondPairing;
  emit: (event: OperatorEvent) => void;
  drive?: typeof runOwnerRehearsal;
}): Promise<void> {
  const { context, session, communityName, directory, files, ask, askForCode, pairing, emit,
    drive = runOwnerRehearsal } = options;
  const setup = setupChecks(communityName);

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
  /** The restart ended the setup session. Pair the same tab once more. */
  async function reconnect() {
    for (let facts: Row = {}; ; ) {
      const given = await askForCode(facts, isHardStop);
      if (!("code" in given)) throw new SittingOver();
      const reason = await pairing.pair(given.code, () => setupState(setup.delivery));
      if (reason === null) return;
      facts = { refused: reason };
      emit({ event: "recheck", step: "pair-again", reason });
    }
  }

  /** The owner's connection and four setup approvals, with the operator's pauses between them. */
  async function approvals() {
    await confirm("connected", (a) => a.ownerConnected === true, () => setupState(setup.connected));
    await confirm("prepared",
      (a) => a.enrollmentArmed === true && ENROLLMENT_ID.test(String(a.enrollmentId)) &&
        typeof a.gasBalanceWei === "string" && /^[0-9]{1,30}$/.test(a.gasBalanceWei),
      (a) => setupState((v, now) => setup.armed(v, now, a.enrollmentId, a.gasBalanceWei)), setup.enrollment);
    await confirm("before-install", (a) => a.enrollmentStillArmed === true, () => setupState(setup.install), setup.timeLeft);
    // The services may stop only after this check has seen the registration and the tab is locked.
    await confirm("before-delivery", (a) => allTrue(a, "ownerWaiting", "enrollmentClosed"), async () => {
      const refused = await setupState(setup.delivery);
      if (refused) return refused;
      await pairing.lock();
      // A click just before the lock could still have prepared publishing.
      return setupState(setup.delivery);
    }, setup.timeLeft);
    await reconnect();
    await confirm("before-publishing", (a) => allTrue(a, "deliveryRecorded", "agentStartedFirst"),
      () => setupState(setup.delivery));
    await confirm("before-activation", (a) => allTrue(a, "attachPassed", "healthPassed"), () => setupState(setup.activation));
    await confirm("setup-finished", (a) => allTrue(a, "setupFinished", "walletWindowsClosed"),
      () => setupState(setup.finished));
  }

  // True only while every drive reports that it never clicked a verdict.
  let verdictUntouched = false;

  async function exercise() {
    await approvals();
    const site = await context.newPage();
    // A slow first load can be reloaded by hand. The next check requires the exact address.
    await site.goto(COMMUNITY_PAGE, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});

    for (let run = 1; run <= 2; run++) {
      await confirm("signed-in", (a) => allTrue(a, "ownerSignedIn", "noPromptOpen"), async () => {
        if (site.isClosed()) return "page_closed";
        if (context.pages().length !== 2) return "unexpected_window";
        if (site.url() !== COMMUNITY_PAGE) return "wrong_address";
        return (await site.evaluate(() => (globalThis as any).innerWidth as number)) >= 1024 ? null : "window_too_narrow";
      });

      let startAnswered = false;
      const human: HumanHandoff = {
        async ask(asked, facts, signal) {
          const step: HumanStep = asked;
          // The drive asks for a review right after Enable Dance and before any
          // other click. This sitting has no learner, so it always stops there.
          if (step !== "confirm-start" && step !== "confirm-top-up") return { stop: true } as never;
          const answer = await ask(step, facts, (a) => a.stop === true ||
            Object.keys(a).sort().join() === DRIVE_ANSWERS[step].join(), { signal });
          if (step === "confirm-start" && answer.stop !== true) startAnswered = true;
          return answer as never;
        },
      };
      const evidenceDirectory = join(directory, "drive-" + run);
      await mkdir(evidenceDirectory, { mode: 0o700 });
      verdictUntouched = false;
      const result = await drive({ origin: REHEARSAL_ORIGIN, page: site, human, files, evidenceDirectory })
        .catch((error) => ({
          outcome: "stopped" as const,
          code: error instanceof RehearsalStop ? error.code : "unexpected_error",
          actions: null,
        }));
      verdictUntouched = result.actions?.verdict === "not_attempted";
      await createJSON(directory, `drive-${run}-result`, result);
      emit({ event: "drive", step: "drive", outcome: result.outcome, code: result.code });

      // The one case where the r3 guide lets a person approve a new run.
      const mayRepeat = run === 1 && result.outcome === "stopped" && result.actions?.post === "not_attempted" &&
        (!startAnswered || result.code === "post_not_available");
      if (!mayRepeat) return;
      if ((await hold("after-drive", { code: result.code }, (a) => typeof a.again === "boolean")).again !== true) return;
    }
  }

  const endings: Ending[] = ["hard_stop"];
  try {
    await exercise();
    if (verdictUntouched) endings.push("review_deferred");
  } catch (error) {
    if (error instanceof SittingOver) return;
    // Closing now could lose the owner's work, so a person decides from here.
    emit({ event: "recheck", step: "finish", reason: "runtime_error" });
  }
  await ask("finish", { endings }, (a) => isEnding(a, endings));
}
