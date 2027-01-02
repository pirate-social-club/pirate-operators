import {
  APPROVAL_PURPOSES,
  buildDriverEvent,
  buildReturningObservation,
  checkHazardState,
  classifyInitialState,
  exitCodeForReason,
  type BlockedReason,
  type DriverEvent,
  type DriverInput,
  type DriverStep,
  type NativeGateKind,
  type PairedStateSnapshot,
} from "./wizard-driver-protocol.ts";
import type { NotificationPayload } from "./wizard-driver-notify.ts";

import { activationIdle, driverHandoffs, verifiedDomain } from "./wizard-driver-handoff.ts";
import type { DriverScope } from "./wizard-driver-post.ts";

/** What the page shows in place of the second approval until arming. */
const REGISTRATION_CLOSED = "Waiting for registration to open";

export type PublishingCheckpoint = (stillReserved: () => boolean) => Promise<void>;

export interface DriverBrowserSession {
  allowMutations(scope: DriverScope, verify?: (view: ViewObj, action: string) => boolean): void;
  activationHeld(): boolean;
  preflightHeld?(): boolean;
  observeInstallation(snapshot: PairedStateSnapshot): Promise<boolean>;
  preparePublishing(snapshot: PairedStateSnapshot): Promise<boolean>;
  goto(url: string): Promise<void>;
  hasPairingForm(): Promise<boolean>;
  submitPairingCode(code: string): Promise<boolean>;
  readState(): Promise<{ ok: true; snapshot: PairedStateSnapshot } | { ok: false; status: number }>;
  currentHeading(): Promise<string | null>;
  hasStoppedAlert(): Promise<boolean>;
  fillField(label: string, value: string): Promise<void>;
  clickButton(label: string): Promise<void>;
  clickButtonAndWaitAction(
    label: string,
    action: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number }>;
  clickButtonAndWaitPopup(label: string, timeoutMs: number, checkpoint?: PublishingCheckpoint): Promise<boolean | "session_ended">;
  promptClosed(): boolean;
  close(): Promise<void>;
}

export interface RunWizardDriverFlowOptions {
  origin: string;
  input: DriverInput;
  sound: boolean;
  promptTimeoutMs: number;
  stepTimeoutMs: number;
  pollIntervalMs: number;
  browser: DriverBrowserSession;
  emit: (event: DriverEvent) => void;
  notify: (payload: NotificationPayload) => Promise<boolean>;
}

export interface RunWizardDriverFlowResult {
  exitCode: number;
  reason?: BlockedReason;
}

type ViewObj = Record<string, any>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Navigation checkpoints only. Older builds show the second heading.
 * The health handoff checks publishing, not permanent public access. */
const CHECKPOINT_HEADINGS = ["Check your community", "Your community is live", "Settings"];

const HAZARD_HEADINGS = new Set([
  "Setup stopped",
  "Setup session ended",
  "Lost connection to your server",
  "Setup can’t continue",
  "This server isn’t ready",
]);

export async function runWizardDriverFlow(
  options: RunWizardDriverFlowOptions,
): Promise<RunWizardDriverFlowResult> {
  const { origin, input, sound, promptTimeoutMs, stepTimeoutMs, pollIntervalMs, browser, emit, notify } =
    options;

  const block = (step: DriverStep, reason: BlockedReason): RunWizardDriverFlowResult => {
    browser.allowMutations(false);
    emit(buildDriverEvent({ event: "blocked", step, reason, classification: input.mode }));
    return { exitCode: exitCodeForReason(reason), reason };
  };

  const readStateOrBlock = async (step: DriverStep) => {
    const res = await browser.readState();
    if (!res.ok) {
      return {
        ok: false as const,
        result: block(step, res.status === 401 || res.status === 403 ? "session_ended" : "connection_lost"),
      };
    }
    return { ok: true as const, snapshot: res.snapshot };
  };

  const waitForHeadingChange = async (
    fromHeading: string | null,
    expected?: string[],
  ): Promise<string | null> => {
    const deadline = Date.now() + Math.min(stepTimeoutMs, 30_000);
    while (Date.now() < deadline) {
      const h = await browser.currentHeading();
      if (h && HAZARD_HEADINGS.has(h)) return h;
      if (!fromHeading && h === "Picking up where setup stopped") {
        await sleep(100);
        continue;
      }
      if (expected ? h !== null && expected.includes(h) : h !== null && h !== fromHeading) return h;
      await sleep(Math.min(pollIntervalMs, 100));
    }
    return null;
  };

  // 1. All page POSTs except single /pair are blocked before goto.
  browser.allowMutations(false);
  const handoffs = driverHandoffs(options);
  if (input.mode !== "returning") {
    try { await handoffs.preflight(); }
    catch { return block("startup", "handoff_unverified"); }
  }
  emit(buildDriverEvent({ event: "progress", step: "pair", classification: input.mode }));
  await browser.goto(`${origin}/`);
  if (!(await browser.hasPairingForm())) return block("pair", "pairing_form_unavailable");

  const paired = await browser.submitPairingCode(input.pairingCode);
  input.pairingCode = "";
  if (!paired) return block("pair", "pairing_failed");

  const initialStateRes = await browser.readState();
  if (!initialStateRes.ok) return block("pair", "pairing_failed");

  // Wait briefly for the SPA to mount its initial heading after redirect.
  const initialHeading = await waitForHeadingChange(null);
  if (!initialHeading) return block("classify", "step_timeout");
  const initialSnapshot = initialStateRes.snapshot;
  const initialView = initialSnapshot.view as ViewObj;

  const hazardFor = async (view: ViewObj, heading: string | null): Promise<BlockedReason | null> => {
    const supervised = handoffs.installed;
    if (!supervised && input.mode === "fresh" && !activationIdle(view)) return "identity_mismatch";
    if (supervised && !handoffs.verifies(view)) return "identity_mismatch";
    // An ordinary consumed generation also advertises offline reselection.
    // Only the original above may pass. No scope permits the reselect action.
    const preflightBlocked =
      Boolean(browser.preflightHeld?.()) &&
      input.mode === "fresh" &&
      heading === "Connect your wallet" &&
      !view.selection &&
      view.phase === "empty";
    const held =
      (browser.activationHeld() && view.publishing?.attached && heading === "Setup stopped") ||
      preflightBlocked;
    const alert = !held && await browser.hasStoppedAlert();
    const hazard = checkHazardState(supervised ? { ...view, installationReselectionAvailable: false } : view,
      held ? null : heading, alert);
    // The paired page can switch to the session-ended alert between the
    // heading and alert reads. Refine only this generic publishing stop.
    if (alert && hazard === "setup_stopped" && input.mode === "resume" && view.publishing?.authorized === false) {
      const latest = await browser.currentHeading().catch(() => null);
      if (latest === "Setup session ended") return "session_ended";
    }
    return hazard;
  };
  if (input.mode === "resume") {
    try { await handoffs.resume(initialView); }
    catch { return block("delivery", "handoff_unverified"); }
  } else {
    const mismatch = classifyInitialState(initialView, input.mode, input.upgradeHandoff?.expectPractice);
    if (mismatch) return block("classify", mismatch);
  }
  const initialHazard = await hazardFor(initialView, initialHeading);
  if (initialHazard) return block("classify", initialHazard);

  emit(buildDriverEvent({ event: "progress", step: "classify", classification: input.mode }));

  // 3. Returning mode: observation-only throughout; mutations stay forbidden.
  if (input.mode === "returning") {
    const observation = buildReturningObservation(initialSnapshot, input.upgradeHandoff!.expectedCommunityId);
    if (!observation.identityMatches) return block("observe_returning", "identity_mismatch");
    emit(
      buildDriverEvent({
        event: "complete",
        step: "observe_returning",
        classification: "returning",
        observation,
      }),
    );
    return { exitCode: 0 };
  }

  const mountedUrl = origin + "/?setup=linux-web2";
  let publishingRevision: number | undefined;
  if (input.mode === "resume") {
    // Observe the live host, not the last observation cached in the journal.
    // This increments the revision. Remount with UI mutations still closed.
    if (initialHeading !== "Turn on publishing" || !(await browser.observeInstallation(initialSnapshot)))
      return block("delivery", "handoff_unverified");
    await browser.goto(mountedUrl);
    const heading = await waitForHeadingChange(null);
    const state = await readStateOrBlock("delivery");
    if (!state.ok) return state.result;
    const current = state.snapshot.view as ViewObj;
    if (heading !== "Turn on publishing" || current.revision !== initialView.revision + 1 ||
        current.busy !== false || await hazardFor(current, heading))
      return block("delivery", "identity_mismatch");
    if (initialView.publishing !== null) {
      if (!handoffs.prepared(current)) return block("delivery", "identity_mismatch");
      publishingRevision = current.revision;
    } else {
      // Prepare once outside the SPA, then remount the verified original.
      if (current.publishing !== null) return block("delivery", "identity_mismatch");
      try { await handoffs.beginPrepare(); }
      catch { return block("delivery", "handoff_unverified"); }
      if (!(await browser.preparePublishing(state.snapshot))) return block("delivery", "handoff_unverified");
      const prepared = await readStateOrBlock("delivery");
      if (!prepared.ok) return prepared.result;
      const next = prepared.snapshot.view as ViewObj;
      if (next.revision !== current.revision + 1 || next.busy !== false || await hazardFor(next, heading))
        return block("delivery", "identity_mismatch");
      try { await handoffs.rememberPrepared(next); }
      catch { return block("delivery", "identity_mismatch"); }
      publishingRevision = next.revision;
      await browser.goto(mountedUrl);
      if (await waitForHeadingChange(null) !== "Turn on publishing") return block("delivery", "setup_stopped");
    }
  } else {
    const remountPreConnect =
      Boolean(browser.preflightHeld?.()) &&
      input.mode === "fresh" &&
      initialHeading === "Connect your wallet" &&
      !initialView.selection;
    browser.allowMutations("setup", activationIdle);
    if (remountPreConnect) {
      await browser.goto(mountedUrl);
      if ((await waitForHeadingChange(null)) !== "Connect your wallet") {
        return block("connect_wallet", "step_timeout");
      }
    }
  }

  const opened = new Set<NativeGateKind>();
  const waitNativeGate = async (
    step: DriverStep,
    gate: NativeGateKind,
    buttonLabel: string,
    isConfirmed: (view: ViewObj) => boolean,
    approvalIndex?: number,
    approvalTotal?: number,
    publishing?: ViewObj,
  ): Promise<RunWizardDriverFlowResult | null> => {
    if (opened.has(gate)) return block(step, "setup_stopped");
    opened.add(gate);
    // A reservation can close while the independent read or exclusive write
    // is pending. Retain its diagnosis even when the browser cancels the route.
    let refused: BlockedReason | undefined;
    let admitted = false;
    const checkpoint: PublishingCheckpoint | undefined = publishing && (async stillReserved => {
      refused = "handoff_unverified";
      const reason = await handoffs.beginPrompt(publishing, stillReserved);
      if (reason) {
        refused = reason;
        throw Error(reason);
      }
      admitted = true;
      refused = undefined;
    });
    const popupOpened = await browser.clickButtonAndWaitPopup(buttonLabel, Math.min(stepTimeoutMs, 15_000), checkpoint);
    if (popupOpened === "session_ended") return block(step, "session_ended");
    if (refused) return block(step, refused);
    if (!popupOpened) {
      if (publishing || gate === "connect_wallet") {
        const heading = await browser.currentHeading();
        if (heading === "Setup session ended") return block(step, "session_ended");
        if (heading === "Setup stopped" || (gate === "connect_wallet" && await browser.hasStoppedAlert())) {
          return block(step, "setup_stopped");
        }
      }
      return block(step, "popup_blocked");
    }
    if (gate === "enable_publishing" && !admitted) return block(step, "handoff_unverified");
    const purpose = APPROVAL_PURPOSES[gate];
    const title =
      approvalIndex !== undefined && approvalTotal !== undefined
        ? `Pirate Wizard: approval ${approvalIndex} of ${approvalTotal}`
        : "Pirate Wizard: wallet action needed";
    const notificationSent = await notify({ title, body: purpose, sound });
    emit(
      buildDriverEvent({
        event: "waiting",
        step,
        classification: input.mode,
        gate,
        approvalIndex,
        approvalTotal,
        purpose,
        soundRequested: sound,
        notificationSent,
      }),
    );
    let deadline = Date.now() + promptTimeoutMs;
    let settling = false;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      const stateRes = await readStateOrBlock(step);
      if (!stateRes.ok) return stateRes.result;
      const view = stateRes.snapshot.view as ViewObj;
      const hazard = await hazardFor(view, await browser.currentHeading());
      if (hazard) return block(step, hazard);
      if (!view.busy && isConfirmed(view)) return null;
      // Closing the native window ends the human wait. It does not establish
      // approval. Allow the server its own full budget to confirm the effect.
      if (!settling && browser.promptClosed()) {
        settling = true;
        deadline = Date.now() + stepTimeoutMs;
        const waiting: DriverStep =
          gate === "install_server"
            ? "wait_install"
            : gate === "activate_activities"
              ? "wait_activate"
              : gate === "enable_publishing"
                ? "wait_publish"
                : "wait_register";
        emit(buildDriverEvent({ event: "progress", step: waiting, classification: input.mode }));
      }
    }
    return block(step, settling ? "step_timeout" : "prompt_timeout");
  };

  let waitStart: number | null = null;
  let lastStep: DriverStep | null = null;
  const markProgress = (step: DriverStep) => {
    if (lastStep !== step) {
      lastStep = step;
      waitStart = null;
      emit(buildDriverEvent({ event: "progress", step, classification: input.mode }));
    }
  };

  // Registration and activation can legitimately take 10 and 15 minutes.
  // Use elapsed time, independent of the polling interval.
  const sessionEnd = Date.now() + 1000 * (initialSnapshot.sessionRemainingSeconds ?? 3600);
  let busySince = 0;
  while (Date.now() < sessionEnd) {
    const stateRes = await readStateOrBlock(lastStep ?? "name");
    if (!stateRes.ok) return stateRes.result;
    const view = stateRes.snapshot.view as ViewObj;
    const heading = await browser.currentHeading();
    const hazard = await hazardFor(view, heading);
    if (hazard) return block(lastStep ?? "classify", hazard);

    if (view.busy) {
      busySince ||= Date.now();
      if (Date.now() - busySince >= stepTimeoutMs) return block(lastStep ?? "classify", "step_timeout");
      await sleep(pollIntervalMs);
      continue;
    }
    busySince = 0;
    if (input.mode === "fresh" && view.enrollmentStep === "registered") {
      try { await handoffs.interrupt(view); }
      catch { return block("registration", "handoff_unverified"); }
      return { exitCode: 5 };
    }
    if (input.mode === "fresh" && !view.selection) {
      if ((view.dns?.control === "verified" || heading === "Connect your wallet") &&
          !verifiedDomain(view.dns, input.domain?.toLowerCase(), input.communityName))
        return block("domain_records", "dns_not_verified");
      if (view.dns?.selection && input.domain && view.dns.selection.hostname !== input.domain.toLowerCase())
        return block("addresses", "identity_mismatch");
      if (view.identity?.name && input.communityName && view.identity.name !== input.communityName)
        return block("name", "identity_mismatch");
      if (heading === "Name your community") {
        markProgress("name");
        if (!input.communityName) return block("name", "missing_input");
        await browser.fillField("Community name", input.communityName);
        const reply = await browser.clickButtonAndWaitAction("Continue", "identity-save", stepTimeoutMs);
        if (!reply.ok) return block("name", "setup_stopped");
        if (!(await waitForHeadingChange("Name your community", ["Connect storage", "Addresses", "Domains"])))
          return block(lastStep ?? "classify", "step_timeout");
        continue;
      }
      if (heading === "Addresses" || heading === "Domains") {
        markProgress("addresses");
        if (view.dns?.control === "verified") {
          await browser.clickButton("Continue");
          if (
            !(await waitForHeadingChange(heading, ["Connect storage", "Connect speech", "Connect your wallet"]))
          )
            return block(lastStep ?? "classify", "step_timeout");
        } else {
          await browser.clickButton(heading === "Domains" ? "Add Web2 domain" : "Add domain");
          if (!(await waitForHeadingChange(heading, ["Add a domain", "Connect your domain"])))
            return block(lastStep ?? "classify", "step_timeout");
        }
        continue;
      }
      if (heading === "Add a domain") {
        markProgress("add_domain");
        if (!input.domain) return block("add_domain", "missing_input");
        await browser.fillField("Domain", input.domain);
        const reply = await browser.clickButtonAndWaitAction("Continue", "dns-select", stepTimeoutMs);
        if (!reply.ok) return block("add_domain", "dns_not_verified");
        if (!(await waitForHeadingChange("Add a domain", ["Connect your domain"])))
          return block(lastStep ?? "classify", "step_timeout");
        continue;
      }
      if (heading === "Connect your domain") {
        markProgress("domain_records");
        try { await handoffs.dns(view); }
        catch { return block("domain_records", "handoff_unverified"); }
        const reply = await browser.clickButtonAndWaitAction("Check", "dns-check", stepTimeoutMs);
        browser.allowMutations(false);
        if (!reply.ok) return block("domain_records", "dns_not_verified");
        const next = await readStateOrBlock("domain_records");
        if (!next.ok) return next.result;
        const dns = (next.snapshot.view as ViewObj).dns;
        if (!verifiedDomain(dns, input.domain?.toLowerCase(), input.communityName) ||
            dns.challenge.value !== view.dns.challenge.value || dns.serverIpv4 !== view.dns.serverIpv4)
          return block("domain_records", "dns_not_verified");
        if (!(await waitForHeadingChange("Connect your domain", ["Addresses", "Domains"])))
          return block(lastStep ?? "classify", "step_timeout");
        browser.allowMutations("setup", activationIdle);
        continue;
      }
      if (heading === "Connect storage") {
        markProgress("storage");
        if (!input.filebaseKey) return block("storage", "missing_input");
        await browser.fillField("Filebase key", input.filebaseKey);
        const reply = await browser.clickButtonAndWaitAction("Save", "storage-save", stepTimeoutMs);
        if (!reply.ok) return block("storage", "storage_rejected");
        const nextRes = await readStateOrBlock("storage");
        if (!nextRes.ok) return nextRes.result;
        if ((nextRes.snapshot.view as ViewObj).mediaStorage?.state !== "saved") {
          return block("storage", "storage_rejected");
        }
        if (!(await waitForHeadingChange("Connect storage",
          ["Addresses", "Domains", "Connect speech", "Connect your wallet"])))
          return block(lastStep ?? "classify", "step_timeout");
        continue;
      }
      if (heading === "Connect speech") {
        markProgress("speech");
        if (!input.elevenLabsKey) return block("speech", "missing_input");
        await browser.fillField("ElevenLabs key", input.elevenLabsKey);
        const reply = await browser.clickButtonAndWaitAction("Save", "speech-save", stepTimeoutMs);
        if (!reply.ok) return block("speech", "speech_rejected");
        const nextRes = await readStateOrBlock("speech");
        if (!nextRes.ok) return nextRes.result;
        if ((nextRes.snapshot.view as ViewObj).speechCredential?.state !== "saved") {
          return block("speech", "speech_rejected");
        }
        if (!(await waitForHeadingChange("Connect speech", ["Connect your wallet"])))
          return block(lastStep ?? "classify", "step_timeout");
        continue;
      }
      if (heading === "Connect your wallet") {
        markProgress("connect_wallet");
        const gateErr = await waitNativeGate("connect_wallet", "connect_wallet", "Connect wallet", (v) =>
          Boolean(v.selection),
        );
        if (gateErr) return gateErr;
        continue;
      }
    }

    const approvalTotal = view.activation ? 4 : 3;

    if (input.mode === "fresh" && view.selection &&
        (view.selection.name !== input.communityName || view.selection.origin !== "https://" + input.domain?.toLowerCase()))
      return block("approve_register", "identity_mismatch");
    if (input.mode === "fresh" && view.enrollmentStep === "approve" && heading === "Register your community") {
      if (!opened.has("connect_wallet") || !verifiedDomain(view.dns, input.domain?.toLowerCase(), input.communityName))
        return block("approve_register", "identity_mismatch");
      markProgress("approve_register");
      const gateErr = await waitNativeGate(
        "approve_register",
        "register_community",
        "Approve",
        (v) => Boolean(v.controllerAuthorized) && v.enrollmentStep !== "approve",
        1,
        approvalTotal,
      );
      if (gateErr) return gateErr;
      continue;
    }

    if (
      input.mode === "fresh" && !view.installationApproved &&
      view.installPlan &&
      view.observation?.state !== "running" &&
      (heading === "Install on this server" || heading === REGISTRATION_CLOSED)
    ) {
      if (!opened.has("register_community")) return block("enrollment", "identity_mismatch");
      try { await handoffs.arm(view); }
      catch { return block("enrollment", "handoff_unverified"); }
      // The page offers the approval once it has read that registration is open.
      if (heading === REGISTRATION_CLOSED) {
        const next = await waitForHeadingChange(REGISTRATION_CLOSED);
        if (next !== "Install on this server")
          return block("enrollment", checkHazardState(view, next, false) ?? "step_timeout");
      }
      markProgress("approve_install");
      const gateErr = await waitNativeGate(
        "approve_install",
        "install_server",
        "Approve",
        (v) => Boolean(v.installationApproved) || v.observation?.state === "running",
        2,
        approvalTotal,
      );
      if (gateErr) return gateErr;
      continue;
    }

    if (input.mode === "resume" && !opened.has("enable_publishing") && heading === "Turn on publishing") {
      if (view.revision !== publishingRevision || !handoffs.prepared(view))
        return block("approve_publish", "identity_mismatch");
      markProgress("approve_publish");
      const gateErr = await waitNativeGate(
        "approve_publish",
        "enable_publishing",
        "Approve",
        (v) => v.publishing?.authorized === true,
        3,
        approvalTotal,
        view,
      );
      if (gateErr) return gateErr;
      continue;
    }

    if (view.publishing?.authorized && !view.publishing.live && !view.publishing.pending) {
      return block("wait_publish", "ambiguous_publishing_state");
    }

    if (input.mode === "resume" && view.publishing?.attached && !handoffs.healthy) {
      if (!opened.has("enable_publishing")) return block("health", "identity_mismatch");
      if (!view.activation || view.activation.live) {
        // The restart of the last approval proves publishing, so the operator checks it after that.
        try { await handoffs.health(view); }
        catch { return block("health", "handoff_unverified"); }
        waitStart = null;
        continue;
      }
      if (!handoffs.activating) {
        if (!browser.activationHeld()) {
          if (waitStart === null) waitStart = Date.now();
          if (Date.now() - waitStart >= stepTimeoutMs) return block("approve_activate", "step_timeout");
          await sleep(pollIntervalMs);
          continue;
        }
        try { await handoffs.activate(view); }
        catch { return block("approve_activate", "handoff_unverified"); }
        // The refused automatic preparation left no request in flight.
        await browser.goto(mountedUrl);
        if (!(await waitForHeadingChange(null))) return block("approve_activate", "step_timeout");
        waitStart = null;
        continue;
      }
    }

    if (
      handoffs.activating && view.activation &&
      !view.activation.live &&
      view.activation.prepared && !view.activation.pending && !view.activation.confirmedOnChain &&
      view.activation.requestDigest && view.activation.batch &&
      !view.activation.transactionHash &&
      heading === "Turn on Study, Karaoke and Dance"
    ) {
      markProgress("approve_activate");
      const gateErr = await waitNativeGate(
        "approve_activate",
        "activate_activities",
        "Approve",
        (v) => Boolean(v.activation?.live || v.activation?.transactionHash),
        4,
        4,
      );
      if (gateErr) return gateErr;
      continue;
    }

    if (handoffs.healthy && heading === "Connect Telegram") {
      markProgress("telegram");
      if (input.telegram?.botToken) {
        await browser.fillField("Bot token", input.telegram.botToken);
        const reply = await browser.clickButtonAndWaitAction("Save", "telegram-connect", stepTimeoutMs);
        if (!reply.ok) return block("telegram", "setup_stopped");
        if (!(await waitForHeadingChange("Connect Telegram", CHECKPOINT_HEADINGS)))
          return block(lastStep ?? "classify", "step_timeout");
      } else if (input.telegram?.skip !== false) {
        await browser.clickButton("Skip");
        if (!(await waitForHeadingChange("Connect Telegram", CHECKPOINT_HEADINGS)))
          return block(lastStep ?? "classify", "step_timeout");
      } else {
        return block("telegram", "missing_input");
      }
      continue;
    }

    if (
      handoffs.healthy && heading !== null && CHECKPOINT_HEADINGS.includes(heading) &&
      view.observation?.state === "running" &&
      view.publishing?.live === true &&
      view.publishing.authorized === true &&
      view.publishing.attached === true &&
      (view.activation === null || (opened.has("activate_activities") && view.activation.live === true &&
        view.activation.confirmedOnChain === true && view.activation.transactionHash && !view.activation.pending))
    ) {
      emit(buildDriverEvent({ event: "complete", step: "health", classification: input.mode }));
      return { exitCode: 0 };
    }

    const waitStep: DriverStep = !view.installPlan
      ? "wait_install_prepare"
      : view.observation?.state !== "running"
        ? "wait_install"
        : !view.publishing?.live
          ? "wait_publish"
          : view.activation && !view.activation.live
            ? "wait_activate"
            : "wait_register";
    if (lastStep !== waitStep) {
      lastStep = waitStep;
      waitStart = Date.now();
      emit(buildDriverEvent({ event: "progress", step: waitStep, classification: input.mode }));
    } else if (waitStart !== null && Date.now() - waitStart >= stepTimeoutMs) {
      return block(waitStep, "step_timeout");
    }
    await sleep(pollIntervalMs);
  }

  return block(lastStep ?? "health", "step_timeout");
}
