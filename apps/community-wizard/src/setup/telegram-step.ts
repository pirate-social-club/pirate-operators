// Pure decisions for connecting the community's Telegram bot, shared by the
// Wizard and its unit tests: when the optional step is offered, and what a
// failed save shows and does next. A save never reads as saved unless the
// runner's own record says so.
import { stoppedFailureFromError } from "./setup-failure.ts";

/** Why a Telegram save did not finish, in the page's own words. */
export type TelegramError =
  | "empty"
  | "rejected"
  | "not-saved"
  | "unreachable"
  /** The runner keeps the token; its webhook is not confirmed. */
  | "unconfirmed"
  /** The reply was lost: the save may or may not have landed. */
  | "unknown";

/** Why the runner refused or failed a Telegram step, in its words. */
export interface TelegramRefusal {
  message: string;
  code?: string;
  /** Refused before any effect, so there is nothing to check. */
  settled: boolean;
}

/** The step between going live and the finish page: offered until a bot
 * connects or the operator skips it. The finish page adds one later. */
export function offersTelegramStep(input: {
  telegram: { state: string; generation: number } | null;
  skipped: boolean;
}): boolean {
  const { telegram, skipped } = input;
  return Boolean(
    !skipped &&
      telegram &&
      telegram.generation === 0 &&
      (telegram.state === "disconnected" || telegram.state === "pending"),
  );
}

/** A live page opens Telegram before the finish page for the optional step or
 * for work left unfinished. Skipping also covers a first bot left unfinished;
 * the finish page opens it again. */
export function opensTelegramFirst(input: {
  telegram: { state: string; generation: number; pendingReplacement?: unknown } | null;
  skipped: boolean;
  /** A save this browser sent is not finished, and the operator has not left
   * it for the finish page. */
  requested: boolean;
}): boolean {
  const { telegram, skipped, requested } = input;
  if (!telegram) return false;
  if (requested) return true;
  if (skipped && telegram.generation === 0) return false;
  return (
    telegram.state === "pending" || Boolean(telegram.pendingReplacement) || offersTelegramStep({ telegram, skipped })
  );
}

/** The runner's answer to a thrown Telegram step, or undefined when no whole
 * answer arrived. Only a complete, coded refusal settles the save: a cut-off
 * reply, even a 200, may follow a save that landed. */
export function telegramSaveError(error: unknown): TelegramRefusal | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== "number" || status < 400) return undefined;
  const { message, code } = stoppedFailureFromError(error);
  return { message, ...(code ? { code } : {}), settled: status < 500 && code !== undefined };
}

interface TelegramSaveState {
  busy: boolean;
  /** A token is in the field. */
  entered: boolean;
  /** A save this browser sent is not finished. */
  requested: boolean;
  /** The runner answered that same save: it keeps that token. */
  confirmed: boolean;
  /** The runner keeps a token whose webhook is not confirmed. It may be an
   * earlier bot's, not the requested one. */
  staged: boolean;
  /** What the last save or check reported. */
  error?: TelegramError | TelegramRefusal;
}

/** The next press checks the unfinished save. Otherwise it saves the token in
 * the field: a refused new token is never retried as the earlier one. */
export function confirmsTelegramSave(state: TelegramSaveState): boolean {
  const { busy, entered, requested, staged, error } = state;
  if (busy || entered || !(requested || staged)) return false;
  return error === undefined || (typeof error === "object" && !error.settled);
}

/** What the page shows: the last error, or else the unfinished save. */
export function telegramShownError(state: TelegramSaveState): TelegramError | TelegramRefusal | undefined {
  if (state.error) return state.error;
  if (!confirmsTelegramSave(state)) return undefined;
  return state.staged && (state.confirmed || !state.requested) ? "unconfirmed" : "unknown";
}
