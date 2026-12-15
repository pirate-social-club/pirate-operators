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

export interface DriverBrowserSession {
  allowMutations(allowed: boolean): void;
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
  clickButtonAndWaitPopup(label: string, timeoutMs: number): Promise<boolean>;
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

const HAZARD_HEADINGS = new Set([
  "Setup stopped",
  "Setup session ended",
  "Lost connection to your server",
  "Setup can’t continue",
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

  // 2. Classify returning vs fresh BEFORE enabling any mutations.
  const initialHazard = checkHazardState(initialView, initialHeading, await browser.hasStoppedAlert());
  if (initialHazard) return block("classify", initialHazard);

  const initialClassError = classifyInitialState(initialView, input.mode, input.upgradeHandoff?.expectPractice);
  if (initialClassError) return block("classify", initialClassError);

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

  // 4. Clean fresh state confirmed: allow Wizard UI POSTs for interactive setup.
  browser.allowMutations(true);

  const opened = new Set<NativeGateKind>();
  const waitNativeGate = async (
    step: DriverStep,
    gate: NativeGateKind,
    buttonLabel: string,
    isConfirmed: (view: ViewObj) => boolean,
    approvalIndex?: number,
    approvalTotal?: number,
  ): Promise<RunWizardDriverFlowResult | null> => {
    if (opened.has(gate)) return block(step, "setup_stopped");
    opened.add(gate);
    const popupOpened = await browser.clickButtonAndWaitPopup(buttonLabel, Math.min(stepTimeoutMs, 15_000));
    if (!popupOpened) return block(step, "popup_blocked");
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
        classification: "fresh",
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
      const hazard = checkHazardState(view, await browser.currentHeading(), await browser.hasStoppedAlert());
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
        emit(buildDriverEvent({ event: "progress", step: waiting, classification: "fresh" }));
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
      emit(buildDriverEvent({ event: "progress", step, classification: "fresh" }));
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
    const hazard = checkHazardState(view, heading, await browser.hasStoppedAlert());
    if (hazard) return block(lastStep ?? "classify", hazard);

    if (view.busy) {
      busySince ||= Date.now();
      if (Date.now() - busySince >= stepTimeoutMs) return block(lastStep ?? "classify", "step_timeout");
      await sleep(pollIntervalMs);
      continue;
    }
    busySince = 0;
    if (!view.selection) {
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
        if (!(await waitForHeadingChange("Name your community", ["Addresses", "Domains"])))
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
        const dnsDeadline = Date.now() + stepTimeoutMs;
        while (Date.now() < dnsDeadline) {
          const reply = await browser.clickButtonAndWaitAction("Check", "dns-check", stepTimeoutMs);
          if (!reply.ok) return block("domain_records", "dns_not_verified");
          const nextRes = await readStateOrBlock("domain_records");
          if (!nextRes.ok) return nextRes.result;
          const ctrl = (nextRes.snapshot.view as ViewObj).dns?.control;
          if (ctrl === "verified") {
            if (!(await waitForHeadingChange("Connect your domain", ["Addresses", "Domains"])))
              return block(lastStep ?? "classify", "step_timeout");
            break;
          }
          if (ctrl === "mismatch" || ctrl === "expired" || ctrl === "unavailable") {
            return block("domain_records", "dns_not_verified");
          }
          await sleep(Math.max(5000, pollIntervalMs));
        }
        const afterDns = await readStateOrBlock("domain_records");
        if (!afterDns.ok) return afterDns.result;
        if ((afterDns.snapshot.view as ViewObj).dns?.control !== "verified") {
          return block("domain_records", "step_timeout");
        }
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
        if (!(await waitForHeadingChange("Connect storage", ["Connect speech", "Connect your wallet"])))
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

    if (view.enrollmentStep === "approve" && heading === "Register your community") {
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
      !view.installationApproved &&
      view.installPlan &&
      view.observation?.state !== "running" &&
      heading === "Install on this server"
    ) {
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

    if ((!view.publishing || !view.publishing.authorized) && heading === "Turn on publishing") {
      markProgress("approve_publish");
      const gateErr = await waitNativeGate(
        "approve_publish",
        "enable_publishing",
        "Approve",
        (v) => v.publishing?.authorized === true,
        3,
        approvalTotal,
      );
      if (gateErr) return gateErr;
      continue;
    }

    if (view.publishing?.authorized && !view.publishing.live && !view.publishing.pending) {
      return block("wait_publish", "ambiguous_publishing_state");
    }

    if (
      view.activation &&
      !view.activation.live &&
      view.activation.prepared &&
      !view.activation.transactionHash &&
      heading === "Turn on Study, Karaoke, and Dance"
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

    if (heading === "Connect Telegram") {
      markProgress("telegram");
      if (input.telegram?.botToken) {
        await browser.fillField("Bot token", input.telegram.botToken);
        const reply = await browser.clickButtonAndWaitAction("Save", "telegram-connect", stepTimeoutMs);
        if (!reply.ok) return block("telegram", "setup_stopped");
        if (!(await waitForHeadingChange("Connect Telegram", ["Your community is live"])))
          return block(lastStep ?? "classify", "step_timeout");
      } else if (input.telegram?.skip !== false) {
        await browser.clickButton("Skip");
        if (!(await waitForHeadingChange("Connect Telegram", ["Your community is live"])))
          return block(lastStep ?? "classify", "step_timeout");
      } else {
        return block("telegram", "missing_input");
      }
      continue;
    }

    if (
      heading === "Your community is live" &&
      view.observation?.state === "running" &&
      view.publishing?.live === true &&
      view.publishing.authorized === true &&
      view.publishing.attached === true &&
      (!view.activation || view.activation.live === true)
    ) {
      emit(buildDriverEvent({ event: "complete", step: "live", classification: "fresh" }));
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
      emit(buildDriverEvent({ event: "progress", step: waitStep, classification: "fresh" }));
    } else if (waitStart !== null && Date.now() - waitStart >= stepTimeoutMs) {
      return block(waitStep, "step_timeout");
    }
    await sleep(pollIntervalMs);
  }

  return block(lastStep ?? "live", "step_timeout");
}
