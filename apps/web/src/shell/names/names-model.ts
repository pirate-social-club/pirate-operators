// What the planned username screens work with. No server or contract types yet.

/** Prices by length: index 0 is 8 or more characters, index 7 is one character.
 * "" is Off, and only the first can be "Free". */
export type LengthPrices = readonly string[];

export const LENGTHS = [
  "8 or more characters",
  ...[7, 6, 5, 4, 3, 2].map((length) => `${length} characters`),
  "1 character",
] as const;

/** A dollar sign goes before a number, and never before Free. */
export const dollars = (price: string): string => (/^\s*[\d.]/u.test(price) ? `$${price.trim()}` : price);

/** What a name costs, in one line. The contract has one renewal price for each TLD. */
export const yearly = (first: string, renewal: string): string =>
  first === renewal ? `${dollars(first)} a year.` : `${dollars(first)}, then ${dollars(renewal)} a year.`;

const amount = (price: string): number | null => {
  const text = price.trim().replaceAll(",", "");
  if (/^free$/iu.test(text)) return 0;
  return /^\d+(\.\d+)?$/u.test(text) ? Number(text) : null;
};

/** The first price that can't be saved. The contract refuses a shorter name that
 * costs less than a longer one; a length that is Off is skipped. */
export function priceProblem(prices: LengthPrices, coin = false): { index: number; line: string } | null {
  let most = 0;
  let shown = "";
  for (const [index, price] of prices.entries()) {
    if (!price.trim() || /^off$/iu.test(price.trim())) continue;
    const value = amount(price);
    if (value === null || (value === 0 && index > 0)) return { index, line: "Enter a price, or leave it empty." };
    if (value < most) return { index, line: `At least ${coin ? shown : dollars(shown)}. Shorter names can’t cost less.` };
    most = value;
    shown = price.trim();
  }
  return null;
}

/** Such as "Free–$500". */
export function priceRange(prices: LengthPrices): string {
  const known = prices.filter((price) => amount(price) !== null);
  if (!known.length) return "Off";
  const [first, last] = [known[0]!, known.at(-1)!];
  if (first === last) return dollars(first);
  return `${dollars(first)}–${dollars(last)}`;
}

export type TldState = "working" | "confirming" | "not-working" | "off";

export interface UsernameTld {
  /** Without the dot. An emoji TLD is kept as the emoji. */
  readonly name: string;
  readonly state: TldState;
  readonly claimed: number;
}

export interface PricedName {
  readonly label: string;
  readonly price: string;
}
