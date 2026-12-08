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
  | "registering"
  | "activating"
  | "activating-activities"
  | "resuming";

export interface ProgressFacts {
  /** The last host observation the runner recorded. */
  observation?: { state: "prepared" | "starting" | "running" | "unavailable" } | null;
  /** Hosted enrollment operations, as the runner last recorded them. */
  operations?: ReadonlyArray<{ kind: "registration" | "topup"; state: string }>;
  /** Recipients the service funds with one top-up each; 0 when funding is unavailable. */
  fundedRecipients?: number;
}

export interface WaitProgress {
  steps: string[];
  /** Index of the current step; equal to steps.length when every step is done. */
  current: number;
}

const INSTALLING = ["Setting up the app", "Starting it"];
const REGISTERING = ["Recording your community", "Waiting for the network to confirm"];
const FUNDING = "Topping up network fees";

export function waitProgress(kind: WaitKind, facts: ProgressFacts): WaitProgress | undefined {
  if (kind === "installing")
    // Only a starting host places the install: the app is set up and starting.
    return facts.observation?.state === "starting" ? { steps: INSTALLING, current: 1 } : undefined;
  if (kind !== "registering") return undefined;
  const operations = facts.operations ?? [];
  const registration = operations.find((op) => op.kind === "registration");
  // No recorded registration: sending, lost or unconfirmed are indistinguishable.
  if (!registration || registration.state === "reverted") return undefined;
  const recipients = facts.fundedRecipients ?? 0;
  const steps = recipients > 0 ? [...REGISTERING, FUNDING] : REGISTERING;
  if (registration.state === "planned" || registration.state === "signed") return { steps, current: 0 };
  if (registration.state === "dispatched") return { steps, current: 1 };
  const topups = operations.filter((op) => op.kind === "topup");
  const funded = topups.length >= recipients && topups.every((op) => op.state === "consumed");
  return { steps, current: recipients > 0 && !funded ? 2 : steps.length };
}
