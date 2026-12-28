import { realpath, stat } from "node:fs/promises";

export type DriverEventKind = "progress" | "waiting" | "blocked" | "hold" | "complete";
export type DriverMode = "fresh" | "resume" | "returning";
export type DriverHold = "dns" | "enrollment" | "registration" | "delivery" | "health";
export type NativeGateKind =
  | "connect_wallet"
  | "register_community"
  | "install_server"
  | "enable_publishing"
  | "activate_activities";

export type DriverStep =
  | DriverHold
  | "startup"
  | "pair"
  | "classify"
  | "name"
  | "addresses"
  | "add_domain"
  | "domain_records"
  | "storage"
  | "speech"
  | "connect_wallet"
  | "approve_register"
  | "wait_install_prepare"
  | "approve_install"
  | "wait_install"
  | "wait_register"
  | "approve_publish"
  | "wait_publish"
  | "approve_activate"
  | "wait_activate"
  | "telegram"
  | "observe_returning"
  | "live";

export type BlockedReason =
  | "invalid_arguments"
  | "invalid_origin"
  | "invalid_stdin"
  | "invalid_tmpdir"
  | "browser_unavailable"
  | "pairing_form_unavailable"
  | "pairing_failed"
  | "session_ended"
  | "connection_lost"
  | "offline_upgrade_or_recovery"
  | "existing_approved_install"
  | "unconfirmed_installation_effect"
  | "unconfirmed_registration_effect"
  | "ambiguous_publishing_state"
  | "setup_stopped"
  | "transaction_reverted"
  | "funding_required"
  | "cant_continue"
  | "registration_service_outdated"
  | "mode_mismatch"
  | "handoff_unverified"
  | "identity_mismatch"
  | "missing_input"
  | "dns_not_verified"
  | "storage_rejected"
  | "speech_rejected"
  | "popup_blocked"
  | "prompt_timeout"
  | "step_timeout"
  | "runtime_error";

export interface ReturningObservation {
  hasSelection: boolean;
  installationRunning: boolean;
  publishingLive: boolean;
  hasRenewal: boolean;
  activationConfigured: boolean;
  activationLive: boolean;
  identityPresent: boolean;
  identityMatches: boolean;
  sessionRemainingKnown: boolean;
  observationOnly: true;
  renewalInferred: false;
  preservationInferred: false;
}

export interface DriverEvent {
  schema: "pirate.wizard-driver-event/1";
  event: DriverEventKind;
  timestamp: string;
  step: DriverStep;
  classification?: DriverMode;
  checkpoint?: string;
  gate?: NativeGateKind;
  approvalIndex?: number;
  approvalTotal?: number;
  purpose?: string;
  reason?: BlockedReason;
  observation?: ReturningObservation;
  soundRequested?: boolean;
  notificationSent?: boolean;
}

export interface DriverCliOptions {
  origin: string;
  sound: boolean;
  promptTimeoutMs: number;
  stepTimeoutMs: number;
  pollIntervalMs: number;
}

export interface DriverInput {
  pairingCode: string;
  mode: DriverMode;
  handoffDirectory?: string;
  checkpoint?: string;
  commitment?: string;
  communityName?: string;
  domain?: string;
  filebaseKey?: string;
  elevenLabsKey?: string;
  telegram?: { skip?: boolean; botToken?: string };
  upgradeHandoff?: { confirmed: true; expectedCommunityId: string; expectPractice?: boolean };
}

export interface PairedStateSnapshot {
  csrf: string;
  view: Record<string, unknown>;
  sessionRemainingSeconds?: number;
  serverTimeSeconds?: number;
}

export const APPROVAL_PURPOSES: Record<NativeGateKind, string> = {
  connect_wallet: "Connect the controller wallet that owns this community.",
  register_community: "Approve community registration and enrollment with your controller wallet.",
  install_server: "Approve installing this community on this server with your controller wallet.",
  enable_publishing: "Authorize this server to publish community content on behalf of your community.",
  activate_activities: "Approve Study, Karaoke, and Dance activity contracts with your controller wallet.",
};

/** Strict exact loopback: raw string must equal parsed.origin with explicit non-zero port. */
export function validateLoopbackOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("invalid_origin");
  }
  if (raw !== parsed.origin) throw new Error("invalid_origin");
  if (parsed.protocol !== "http:" || (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")) throw new Error("invalid_origin");
  if (!/^[1-9]\d{0,4}$/.test(parsed.port)) throw new Error("invalid_origin");
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("invalid_origin");
  return parsed.origin;
}

function parseBoundedInt(raw: string | undefined, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error("invalid_arguments");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("invalid_arguments");
  return value;
}

export const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000;

export function parseDriverArgs(argv: string[]): DriverCliOptions {
  let originRaw: string | undefined;
  let sound = false;
  let promptTimeoutMs = DEFAULT_PROMPT_TIMEOUT_MS;
  let stepTimeoutMs = 960_000;
  let pollIntervalMs = 1_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--origin") {
      if (originRaw !== undefined || i + 1 >= argv.length) throw new Error("invalid_arguments");
      originRaw = argv[++i];
    } else if (arg === "--sound") {
      sound = true;
    } else if (arg === "--prompt-timeout-ms") {
      promptTimeoutMs = parseBoundedInt(argv[++i], 50, 3_600_000);
    } else if (arg === "--step-timeout-ms") {
      stepTimeoutMs = parseBoundedInt(argv[++i], 50, 1_800_000);
    } else if (arg === "--poll-interval-ms") {
      pollIntervalMs = parseBoundedInt(argv[++i], 10, 30_000);
    } else {
      throw new Error("invalid_arguments");
    }
  }
  if (!originRaw) throw new Error("invalid_origin");
  return { origin: validateLoopbackOrigin(originRaw), sound, promptTimeoutMs, stepTimeoutMs, pollIntervalMs };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const ALLOWED_INPUT_KEYS = new Set([
  "pairingCode",
  "mode",
  "communityName",
  "domain",
  "filebaseKey",
  "elevenLabsKey",
  "telegram",
  "upgradeHandoff",
  "handoffDirectory",
  "checkpoint",
  "commitment",
]);

export function parseDriverInput(raw: string): DriverInput {
  if (Buffer.byteLength(raw, "utf8") > 65_536) throw new Error("invalid_stdin");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid_stdin");
  }
  if (!isRecord(parsed)) throw new Error("invalid_stdin");
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) throw new Error("invalid_stdin");
  }
  const pairingCode = typeof parsed.pairingCode === "string" ? parsed.pairingCode.trim() : "";
  if (!pairingCode || pairingCode.length > 256 || /\s/.test(pairingCode)) throw new Error("invalid_stdin");

  if (parsed.mode !== "fresh" && parsed.mode !== "resume" && parsed.mode !== "returning") throw new Error("invalid_stdin");
  const mode: DriverMode = parsed.mode;

  const optString = (key: string, maxLen: number): string | undefined => {
    const v = parsed[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error("invalid_stdin");
    const trimmed = v.trim();
    if (!trimmed || trimmed.length > maxLen) throw new Error("invalid_stdin");
    return trimmed;
  };

  const handoffDirectory = optString("handoffDirectory", 4096);
  if (mode !== "returning" && !handoffDirectory?.startsWith("/")) throw new Error("invalid_stdin");
  const checkpoint = optString("checkpoint", 66), commitment = optString("commitment", 66);
  if (mode === "resume") {
    if (!handoffDirectory || !checkpoint || !commitment ||
        ![checkpoint, commitment].every(v => /^0x[0-9a-f]{64}$/.test(v) && !/^0x0+$/.test(v)) ||
        Object.keys(parsed).some(k => !["pairingCode", "mode", "handoffDirectory", "checkpoint", "commitment", "telegram"].includes(k)))
      throw new Error("invalid_stdin");
  } else if (checkpoint || commitment) throw new Error("invalid_stdin");

  let telegram: DriverInput["telegram"];
  if (parsed.telegram !== undefined) {
    if (!isRecord(parsed.telegram)) throw new Error("invalid_stdin");
    for (const k of Object.keys(parsed.telegram)) {
      if (k !== "skip" && k !== "botToken") throw new Error("invalid_stdin");
    }
    if (parsed.telegram.skip !== undefined && typeof parsed.telegram.skip !== "boolean") {
      throw new Error("invalid_stdin");
    }
    if (parsed.telegram.botToken !== undefined) {
      if (typeof parsed.telegram.botToken !== "string" || !parsed.telegram.botToken.trim()) {
        throw new Error("invalid_stdin");
      }
    }
    telegram = {
      skip: parsed.telegram.skip as boolean | undefined,
      botToken: typeof parsed.telegram.botToken === "string" ? parsed.telegram.botToken.trim() : undefined,
    };
  }

  let upgradeHandoff: DriverInput["upgradeHandoff"];
  if (mode === "returning") {
    if (Object.keys(parsed).some((key) => !["pairingCode", "mode", "upgradeHandoff"].includes(key)))
      throw new Error("invalid_stdin");
    if (!isRecord(parsed.upgradeHandoff)) throw new Error("invalid_stdin");
    for (const k of Object.keys(parsed.upgradeHandoff)) {
      if (k !== "confirmed" && k !== "expectedCommunityId" && k !== "expectPractice")
        throw new Error("invalid_stdin");
    }
    if (parsed.upgradeHandoff.confirmed !== true) throw new Error("invalid_stdin");
    const expected = parsed.upgradeHandoff.expectedCommunityId;
    if (typeof expected !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(expected)) {
      throw new Error("invalid_stdin");
    }
    const expectPractice = parsed.upgradeHandoff.expectPractice ?? true;
    if (typeof expectPractice !== "boolean") throw new Error("invalid_stdin");
    upgradeHandoff = { confirmed: true, expectedCommunityId: expected.toLowerCase(), expectPractice };
  } else if (parsed.upgradeHandoff !== undefined) {
    throw new Error("invalid_stdin");
  }

  return {
    pairingCode,
    mode,
    handoffDirectory, checkpoint, commitment,
    communityName: optString("communityName", 128),
    domain: optString("domain", 253),
    filebaseKey: optString("filebaseKey", 512),
    elevenLabsKey: optString("elevenLabsKey", 512),
    telegram,
    upgradeHandoff,
  };
}

export async function validateExternalTmpdir(raw: string | undefined): Promise<string> {
  // Staging runs only on the external workspace volume. Reject an unmounted
  // directory on the internal drive as well as links and path aliases.
  const mount = raw?.match(/^(\/media\/[^/]+\/codedrive)\/Code\/pirate-scratch\/tmp$/)?.[1];
  if (!raw || !mount || (await realpath(raw)) !== raw) throw new Error("invalid_tmpdir");
  const [dir, device, parent] = await Promise.all([stat(raw), stat(mount), stat(mount + "/..")]);
  if (!dir.isDirectory() || dir.dev !== device.dev || device.dev === parent.dev)
    throw new Error("invalid_tmpdir");
  return raw;
}

type ViewObj = Record<string, any>;

export function checkHazardState(
  view: ViewObj,
  heading: string | null,
  stoppedAlert: boolean,
): BlockedReason | null {
  if (heading === "Setup session ended") return "session_ended";
  if (heading === "Lost connection to your server") return "connection_lost";
  if (heading === "Setup can’t continue" || heading === "This server isn’t ready") return "cant_continue";
  if (heading === "The registration service needs an update") return "registration_service_outdated";
  if (stoppedAlert || heading === "Setup stopped") return "setup_stopped";
  if (view.phase === "unknown" || view.approvalExpired) return "cant_continue";
  if (view.installationReselectionAvailable === true) return "offline_upgrade_or_recovery";
  if (view.installationUnconfirmed === true) return "unconfirmed_installation_effect";
  if (view.registrationRetryRequired === true) return "unconfirmed_registration_effect";
  const ops = Array.isArray(view.enrollment?.operations) ? view.enrollment.operations : [];
  if (ops.some((op: { state?: string }) => op?.state === "reverted")) return "transaction_reverted";
  const obsState = view.observation?.state;
  if (obsState === "unavailable" || obsState === "failed") return "offline_upgrade_or_recovery";
  return null;
}

export function classifyInitialState(
  view: ViewObj,
  mode: DriverMode,
  expectPractice = true,
): BlockedReason | null {
  const isReturning =
    view.busy === false &&
    ["registered", "funded", "running"].includes(view.phase) &&
    view.selection &&
    view.observation?.state === "running" &&
    view.publishing?.authorized === true &&
    view.publishing.attached === true &&
    view.publishing.live === true &&
    !view.publishing.pending &&
    (expectPractice ? view.activation?.live === true && !view.activation.pending : view.activation === null);
  const isCleanFresh =
    view.busy === false &&
    view.phase === "empty" &&
    view.selection === null &&
    view.communityAddress === null &&
    view.observation === null &&
    view.publishing === null &&
    view.installPlan === null &&
    view.enrollment === null &&
    !view.installationApproved &&
    !view.installationUnconfirmed &&
    !view.registrationRetryRequired;

  if (mode === "returning") {
    if (!view.selection && !view.observation) return "mode_mismatch";
    if (!view.installationAvailable || !isReturning) return "offline_upgrade_or_recovery";
    return null;
  }
  if (mode !== "fresh") return "mode_mismatch";
  if (view.installationApproved === true) return "existing_approved_install";
  if (!isCleanFresh) return "mode_mismatch";
  // An existing allowance can survive a completed installation. Only fresh
  // setup might dispatch a top-up, which this driver cannot authorize.
  if (
    view.fundingAvailable ||
    [view.policy?.controllerInitialWei, view.policy?.publisherInitialWei].some((v) => v != null && v !== "0")
  )
    return "funding_required";
  return null;
}

export function buildReturningObservation(
  snapshot: PairedStateSnapshot,
  expectedCommunityId: string,
): ReturningObservation {
  const view = snapshot.view as ViewObj;
  const actual =
    typeof view.selection?.communityId === "string" ? view.selection.communityId.toLowerCase() : "";
  return {
    hasSelection: Boolean(view.selection),
    installationRunning: view.observation?.state === "running",
    publishingLive: Boolean(view.publishing?.live),
    hasRenewal: Boolean(view.publishing?.renewal),
    activationConfigured: view.activation !== null && view.activation !== undefined,
    activationLive: Boolean(view.activation?.live),
    identityPresent: Boolean(view.identity?.name || view.selection?.name),
    identityMatches: actual === expectedCommunityId.toLowerCase(),
    sessionRemainingKnown: typeof snapshot.sessionRemainingSeconds === "number",
    observationOnly: true,
    renewalInferred: false,
    preservationInferred: false,
  };
}

export function buildDriverEvent(fields: Omit<DriverEvent, "schema" | "timestamp">): DriverEvent {
  const out: DriverEvent = {
    schema: "pirate.wizard-driver-event/1",
    event: fields.event,
    timestamp: new Date().toISOString(),
    step: fields.step,
  };
  if (fields.checkpoint !== undefined) out.checkpoint = fields.checkpoint;
  if (fields.classification !== undefined) out.classification = fields.classification;
  if (fields.gate !== undefined) out.gate = fields.gate;
  if (fields.approvalIndex !== undefined) out.approvalIndex = fields.approvalIndex;
  if (fields.approvalTotal !== undefined) out.approvalTotal = fields.approvalTotal;
  if (fields.purpose !== undefined) out.purpose = fields.purpose;
  if (fields.reason !== undefined) out.reason = fields.reason;
  if (fields.observation !== undefined) out.observation = fields.observation;
  if (fields.soundRequested !== undefined) out.soundRequested = fields.soundRequested;
  if (fields.notificationSent !== undefined) out.notificationSent = fields.notificationSent;
  return out;
}

export function exitCodeForReason(reason: BlockedReason): number {
  if (
    reason === "invalid_arguments" ||
    reason === "invalid_origin" ||
    reason === "invalid_stdin" ||
    reason === "invalid_tmpdir"
  ) {
    return 2;
  }
  if (reason === "prompt_timeout" || reason === "step_timeout") return 4;
  if (reason === "runtime_error" || reason === "browser_unavailable") return 1;
  return 3;
}
