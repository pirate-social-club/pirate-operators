// Setup wait progress from durable runner facts only (proposal C12). A wait
// lists steps only when a recorded fact places setup inside it: done rows
// come from facts and the current row is the first one not done. A step
// with no runner fact is not drawn. Without a placing fact (work in flight
// with nothing observed yet, a lost reply, an unavailable host, an
// unconfirmed registration) the wait stays a single title and line. Nothing
// here carries a time: no journal field or hosted operation records one.

export type WaitKind =
  | "preparing"
  | "installing"
  | "approval-renewal"
  | "registration-closed"
  | "registration-outdated"
  | "publishing-gap"
  | "registering"
  | "activating"
  | "activating-activities"
  | "resuming";

export interface ProgressFacts {
  /** The last host observation the runner recorded. */
  observation?: { state: "prepared" | "starting" | "running" | "unavailable" } | null;
  /** Hosted enrollment operations, as the runner last recorded them. */
  operations?: ReadonlyArray<{ kind: "registration" | "topup"; state: string; receipt?: unknown }>;
  /** Recipients the service funds with one top-up each; 0 when funding is unavailable. */
  fundedRecipients?: number;
  /** Durable post-enrollment activity activation facts from the runner sidecar. */
  activation?: {
    transactionHash?: string | null;
    confirmedOnChain?: boolean;
    waitingForSafeBlock?: boolean;
    pending?: boolean;
    live?: boolean;
  } | null;
}

export interface WaitProgress {
  steps: string[];
  /** Index of the current step; equal to steps.length when every step is done. */
  current: number;
}

const INSTALLING = ["Setting up the app", "Starting it"];
const REGISTERING = ["Recording your community", "Waiting for the network to confirm"];
const FUNDING = "Topping up network fees";
const ACTIVATING_ACTIVITIES = [
  "Transaction submitted",
  "Confirming the transaction on the network",
  "Turning on activities on your server",
];

export function fundingConfirmationPending(receipt: unknown) {
  return receipt !== null && typeof receipt === "object" &&
    "settlementPending" in receipt && receipt.settlementPending === true;
}

export function waitProgress(kind: WaitKind, facts: ProgressFacts): WaitProgress | undefined {
  if (kind === "installing")
    // Only a starting host places the install: the app is set up and starting.
    return facts.observation?.state === "starting" ? { steps: INSTALLING, current: 1 } : undefined;
  if (kind === "activating-activities") {
    const activation = facts.activation;
    // Only a durably saved activation transaction places the wait.
    if (!activation?.transactionHash) return undefined;
    if (activation.live) return { steps: ACTIVATING_ACTIVITIES, current: ACTIVATING_ACTIVITIES.length };
    if (activation.confirmedOnChain) return { steps: ACTIVATING_ACTIVITIES, current: 2 };
    return { steps: ACTIVATING_ACTIVITIES, current: 1 };
  }
  if (kind !== "registering") return undefined;
  const operations = facts.operations ?? [];
  const registration = operations.find((op) => op.kind === "registration");
  // No recorded registration: sending, lost or unconfirmed are indistinguishable.
  if (!registration || registration.state === "reverted") return undefined;
  const recipients = facts.fundedRecipients ?? 0;
  const steps = recipients > 0 ? [...REGISTERING, FUNDING] : REGISTERING;
  if (registration.state === "planned" || registration.state === "signed") return { steps, current: 0 };
  if (registration.state === "dispatched" || (recipients > 0 && fundingConfirmationPending(registration.receipt)))
    return { steps, current: 1 };
  const topups = operations.filter((op) => op.kind === "topup");
  const funded = topups.length >= recipients && topups.every((op) => op.state === "consumed");
  return { steps, current: recipients > 0 && !funded ? 2 : steps.length };
}

/** Formats non-negative elapsed wait seconds as m:ss; clamps negative or non-finite values to 0:00. */
export function formatWaitElapsed(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const remainder = safe % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}
