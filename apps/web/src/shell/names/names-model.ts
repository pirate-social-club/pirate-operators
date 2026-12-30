// What the planned username screens work with. No server or contract types yet.
import { expiresInText, nameText } from "./names-locale.ts";

/** What a name costs. 0 is free. */
export interface NamePrice {
  /** The first year, and every year when `after` is missing. */
  readonly first: string;
  /** Every year after the first, when that is a different price. */
  readonly after?: string;
  /** Nobody can get a name of this length. */
  readonly off?: boolean;
  /** Set outside this app in a way one price can't say. Only ever shown. */
  readonly varies?: boolean;
}

/** Prices by length: index 0 is 8 or more characters, index 7 is one character. */
export type LengthPrices = readonly NamePrice[];

export const LENGTHS = [
  "8 or more characters",
  ...[7, 6, 5, 4, 3, 2].map((length) => `${length} characters`),
  "1 character",
] as const;

/** A percentage from 0 to 100. The contract keeps two decimals. */
export const isPercent = (text: string): boolean => /^\d{1,3}(\.\d{1,2})?$/u.test(text.trim()) && Number(text) <= 100;

/** A price as a whole number, exact to 36 decimals: $USDm has 18, too many for a JavaScript number. */
const amount = (price: string): bigint | null => {
  const text = price.trim();
  if (/^free$/iu.test(text)) return 0n;
  const [, whole, part = ""] = /^(\d+)(?:\.(\d{1,36}))?$/u.exec(text) ?? [];
  return whole === undefined ? null : BigInt(whole + part.padEnd(36, "0"));
};

/** Editable USDm amounts must fit the token's 18 decimals, without rounding. */
export const tokenAmount = (text: string): bigint | null =>
  /^\d+(\.\d{1,18})?$/u.test(text) ? amount(text) : null;

/** Grouping must be explicit. A lone comma in 1,234 could mean either
 * a decimal point or a thousands separator, regardless of how it arrived. */
export function typedAmount(typed: string, kind: "price" | "percent" | "days"): {
  value: string | null;
  choices?: { whole: string; decimal: string };
} {
  const digits = typed.trim()
    .replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  if (kind === "days") return { value: /^\d+$/u.test(digits) ? digits : null };

  const text = (kind === "price" ? digits.replace(/^\$/u, "") : digits).replaceAll("٫", ".");
  if (/^[1-9]\d{0,2},\d{3}$/u.test(text)) {
    return { value: null, choices: { whole: text.replace(",", ""), decimal: text.replace(",", ".") } };
  }
  const grouped = /^[1-9]\d{0,2}(?:(?:,\d{3})+|(?:٬\d{3})+)(?:\.\d+)?$/u.test(text);
  const value = grouped ? text.replace(/[,٬]/gu, "") : /^\d+,\d+$/u.test(text) ? text.replace(",", ".") : text;
  const valid = kind === "percent" ? isPercent(value) : tokenAmount(value) !== null;
  return { value: valid ? value : null };
}

/** Whether two prices cost the same, however they are written. */
export const samePrice = (a: NamePrice, b: NamePrice): boolean =>
  Boolean(a.off) === Boolean(b.off) && Boolean(a.varies) === Boolean(b.varies)
  && (Boolean(a.off) || (amount(a.first) === amount(b.first) && amount(a.after ?? a.first) === amount(b.after ?? b.first)));

/** Costs nothing, written as 0 or as Free. */
export const isFree = (price: string): boolean => amount(price) === 0n;

/** A dollar sign goes before a number, 0 is Free, 7.5 is $7.50 and 1000 is $1,000. */
export function dollars(price: string): string {
  if (isFree(price)) return nameText("free");
  if (amount(price) === null) return price.trim();
  const shown = price.trim()
    .replace(/\.(\d{2})0+$/u, ".$1")
    .replace(/\.\d$/u, "$&0")
    .replace(/^\d+/u, (whole) => whole.replace(/\B(?=(\d{3})+$)/gu, ","));
  return "$" + shown;
}

/** What a name costs, in one line. */
export const yearly = (first: string, after: string): string => {
  if (amount(first) === amount(after)) return isFree(first) ? nameText("freeLine") : nameText("perYear", { price: dollars(first) });
  return isFree(after) ? nameText("thenFree", { first: dollars(first) }) : nameText("thenPerYear", { first: dollars(first), after: dollars(after) });
};

/** Under a price in a list, only when later years cost something else. */
export const thenPrice = (price: NamePrice): string | undefined =>
  price.off || price.after === undefined || amount(price.after) === amount(price.first) ? undefined
    : `then ${amount(price.after) === 0n ? "free" : dollars(price.after)}`;

/** Whether one price can be kept. Only names of 8 or more characters can be free. */
export const complete = (price: NamePrice, canBeFree: boolean): boolean =>
  Boolean(price.off) || (amount(price.first) !== null && (canBeFree || amount(price.first)! > 0n)
    && (price.after === undefined || amount(price.after) !== null));

/** The first price that can't be saved. The contract refuses a shorter name that
 * costs less than a longer one; a length that is off is skipped. */
export function priceProblem(prices: LengthPrices): { index: number; line: string } | null {
  let most = 0n;
  let shown = "";
  for (const [index, price] of prices.entries()) {
    if (price.off) continue;
    const value = amount(price.first);
    if (value === null) return { index, line: "Enter a price." };
    if (value < most) return { index, line: `At least ${dollars(shown)}. Shorter names can’t cost less.` };
    most = value;
    shown = price.first;
  }
  return null;
}

/** Such as "Free–$500". */
export function priceRange(prices: LengthPrices): string {
  if (prices.some((price) => price.varies)) return "Varies";
  const known = prices.filter((price) => !price.off);
  if (!known.length) return "Off";
  const [first, last] = [dollars(known[0]!.first), dollars(known.at(-1)!.first)];
  return first === last ? first : `${first}–${last}`;
}

/** What the Handshake records are like. Whether members can claim is separate: a TLD
 * can be off and have a wrong record. */
export type TldState = "working" | "confirming" | "not-working" | "unknown";

export interface UsernameTld {
  /** Without the dot. An emoji TLD is kept as the emoji. */
  readonly name: string;
  readonly state: TldState;
  /** Members can claim names on it. */
  readonly claims: boolean;
  /** Names with a price are for sale. Missing when none has one, or it couldn't be read. */
  readonly sales?: boolean;
  /** Missing while it could not be counted, which is not 0. */
  readonly claimed?: number;
}

/** A name with its own price, whatever its length costs. */
export interface PremiumName {
  readonly label: string;
  readonly price: NamePrice;
  /** Kept for a wallet or an auction, such as "For an auction". Only shown. */
  readonly by?: string;
}

/** A name in the member's wallet. */
export interface OwnedName {
  readonly name: string;
  /** Such as "28 Dec 2027". */
  readonly expires: string;
  /** Whole days until then. Below 0 it has expired. */
  readonly days: number;
  /** An expired name can still be renewed until this day, such as "19 Jan". */
  readonly renewBy: string;
}

export const REMIND_DAYS = [30, 7] as const;

/** Under a name in Handles. */
export function expiryLine(owned: OwnedName): string {
  if (owned.days < 0) return nameText("expired", { date: owned.renewBy });
  if (owned.days === 0) return nameText("expiresToday");
  if (owned.days === 1) return nameText("expiresTomorrow");
  return owned.days <= REMIND_DAYS[0] ? expiresInText(owned.days) : nameText("expiresOn", { date: owned.expires });
}

/** A long Handshake record, short enough to read. Copy always takes the whole one. */
export const shortRecord = (value: string): string =>
  value.length > 72 ? `${value.slice(0, 28)}…${value.slice(-8)}` : value;
