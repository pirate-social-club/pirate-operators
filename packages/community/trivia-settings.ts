/** Secret-free view of the host's most recent check. Money is in whole US cents.
 * Round credit down and the combined cost of writing and checking one song up.
 * Unreadable account credit and an uncapped key have different meanings. */
export interface TriviaModel {
  id: string;
  name: string;
  maxCents: number;
  /** Standalone writer and verifier at the checked rates, rounded up. */
  questionCents?: number;
  recommended?: boolean;
}

export interface RouterCheck {
  allowanceCents: number | null;
  balanceCents: number | null;
  models: readonly TriviaModel[];
}

export interface TriviaPreferences {
  model: string;
  dailyCents: number;
}

export function dollars(cents: number): string {
  return "$" + (cents / 100).toFixed(2);
}

export function songEstimate(limit: number, price: number) {
  const count = Math.floor(limit / price);
  return count > 0 && Number.isFinite(count) ? "At least " + count + (count === 1 ? " song" : " songs") : "";
}

export function dailyLimit(input: string): number | null {
  input = input.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(input)) return null;
  const value = Math.round(Number(input) * 100);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function routerCredit({ allowanceCents, balanceCents }: RouterCheck) {
  const known = balanceCents !== null;
  const limited = allowanceCents !== null;
  const cents = known && limited ? Math.min(balanceCents, allowanceCents) : balanceCents ?? allowanceCents;
  const label = known && limited ? "Available on this key" : limited ? "Key allowance left" : "Account balance";
  return { cents, label, amount: cents === null ? "Unavailable" : dollars(Math.max(0, cents)) };
}

export function preferenceError(model: TriviaModel | undefined, limit: number | null, independent = false): string | null {
  if (!model) return "Choose a model.";
  if (!Number.isSafeInteger(model.maxCents) || model.maxCents < 0) return "Refresh model pricing.";
  if (limit === null) return "Enter a positive amount with up to two decimal places.";
  if (limit < model.maxCents) return independent
    ? "Set a daily limit of at least " + dollars(model.maxCents) + " for this model."
    : "The daily limit must cover one song.";
  return null;
}

export function creditProblem(check: RouterCheck, requiredCents: number) {
  if (check.balanceCents !== null && check.balanceCents < requiredCents) {
    return { action: "Add credits on OpenRouter", href: "https://openrouter.ai/settings/credits" };
  }
  if (check.allowanceCents !== null && check.allowanceCents < requiredCents) {
    return { action: "Raise the key limit", href: "https://openrouter.ai/settings/keys" };
  }
  return null;
}
