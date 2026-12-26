// Pure decisions for connecting the community's Telegram bot, shared by the
// Wizard and its unit tests: when the optional step is offered, and what a
// failed save shows and does next. A save never reads as saved unless the
// runner's own record says so.
import { saveRefusal, type SaveRefusal } from "./save-refusal.ts";

export { saveRefusal as telegramSaveError };
export type TelegramRefusal = SaveRefusal & { otherWebhook?: string };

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

/** The step between going live and the finish page: offered until a bot
 * connects or the operator skips it. The finish page adds one later. */
export function offersTelegramStep(input: {
  telegram: { state: string; generation: number } | null;
  skipped: boolean;
  returned?: boolean;
}): boolean {
  const { telegram, skipped, returned } = input;
  return Boolean(
    !skipped &&
      telegram &&
      (telegram.generation === 0 || returned) &&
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
  returned?: boolean;
}): boolean {
  const { telegram, skipped, requested, returned } = input;
  if (!telegram) return false;
  if (requested) return true;
  if (skipped && (telegram.generation === 0 || (returned && !telegram.pendingReplacement))) return false;
  return (
    telegram.state === "pending" || Boolean(telegram.pendingReplacement) || offersTelegramStep({ telegram, skipped, returned })
  );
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
