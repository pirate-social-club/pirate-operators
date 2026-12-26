/** Secret-free view of the host's most recent check. Money is in whole US cents.
 * Round credit down and the combined cost of writing and checking one song up.
 * Unreadable account credit and an uncapped key have different meanings. */
export interface TriviaModel {
  id: string;
  name: string;
  maxCents: number;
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

export function dailyLimit(input: string): number | null {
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

export function budgetProblem(check: RouterCheck, model: TriviaModel | undefined, limit: number | null) {
  if (!model) return { message: "Choose a model.", href: undefined };
  if (limit === null) return { message: "Enter a positive amount with up to two decimal places.", href: undefined };
  if (limit < model.maxCents) return { message: "The daily limit must cover one song.", href: undefined };
  if (check.balanceCents !== null && check.balanceCents < model.maxCents) return { message: "Add credits on OpenRouter", href: "https://openrouter.ai/settings/credits" };
  if (check.allowanceCents !== null && check.allowanceCents < model.maxCents) return { message: "Raise the key limit on OpenRouter", href: "https://openrouter.ai/settings/keys" };
  return null;
}
