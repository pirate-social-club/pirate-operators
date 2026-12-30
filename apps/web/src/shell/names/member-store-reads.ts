import { formatUnits } from "viem";
import { normalize } from "viem/ens";

export interface Enrollment {
  readonly tld: string;
  readonly enrollmentEpoch: number;
}

export interface Pin {
  block: bigint;
  hash: string;
  at: bigint;
}

export interface Price {
  firstYearPrice: bigint;
  decimals: number;
}

export interface Selection extends Enrollment {
  label: string;
  shownName: string;
  listed?: Price & Pin;
}

export function amount(value: bigint, decimals: number) {
  return "$" + formatUnits(value, decimals);
}

// Bind a displayed label to the DNS spelling sent to the service. The registry
// service still decides whether the label is admitted, including short names.
function wire(part: string) {
  if (!/^[a-zA-Z0-9\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u20e3\ufe0f-]+$/u.test(part)) return;
  try {
    // Like the terms service, check the original spelling before DNS mapping.
    // A symbol such as ™ must never turn into a lookup for two letters.
    const punycode = /^xn--[a-z0-9-]+$/i.test(part);
    const plain = part.toLowerCase().replace(/\ufe0f/g, "");
    if (!punycode && normalize(part) !== plain) return;
    const host = new URL("https://" + part + ".invalid").hostname;
    const label = host.split(".")[0]!;
    if (!label.startsWith("xn--") && label !== plain) return;
    if (host === label + ".invalid" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return label;
  } catch {
    return;
  }
}

// Enrolled TLDs may use international scripts outside the member label alphabet.
function suffixWire(part: string) {
  // Match parseTldLabel before URL conversion. Final sigma depends on context.
  const trimmed = part.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || /[\s./\\@:?#%\x00-\x1f\x7f]/.test(trimmed)) return;
  try {
    const url = new URL("https://a." + trimmed);
    if (url.pathname !== "/" || url.search || url.hash || !url.hostname.startsWith("a.")) return;
    const ascii = url.hostname.slice(2);
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(ascii)) return;
    if (ascii.slice(2, 4) === "--" && !ascii.startsWith("xn--")) return;
    return ascii;
  } catch {
    return;
  }
}

export function lookup(input: string, enrolled: readonly Enrollment[], selected: string): Selection | undefined {
  const [name, ...suffix] = input.trim().split(".");
  const label = wire(name);
  const tld = suffix.length ? suffixWire(suffix.join(".")) : selected;
  const target = enrolled.find(row => row.tld === tld);
  if (!target || !label) return;
  return { ...target, label, shownName: name.toLowerCase() + "." + tld };
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid Store response");
}

function uint(value: unknown) {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < 2n ** 256n);
  return BigInt(value);
}

type Data = Record<string, unknown>;
function identity(data: Data, target: Enrollment) {
  const { label, shownName } = data;
  check(typeof label === "string" && typeof shownName === "string");
  const [name, suffix, extra] = shownName.split(".");
  check(extra === undefined && name && suffix && wire(name) === label && suffixWire(suffix) === target.tld);
  return { label, shownName, tld: target.tld, enrollmentEpoch: target.enrollmentEpoch };
}

function price(data: Data, first: unknown): Price {
  const decimals = data.paymentTokenDecimals;
  const firstYearPrice = uint(first);
  check(firstYearPrice > 0n && typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18);
  return { decimals, firstYearPrice };
}

async function read(route: "listings" | "terms", target: Enrollment, params: Record<string, string>, signal: AbortSignal) {
  const query = new URLSearchParams({ tld: target.tld, ...params });
  const response = await fetch("/api/pirate-names/member/store/" + route + "?" + query, {
    method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
  });
  const data: Data = await response.json();
  if (response.status === 409 && data.error === "cursor_invalidated" && params.cursor) return null;
  check(response.ok && data.tld === target.tld && data.enrollmentEpoch === target.enrollmentEpoch);
  check(typeof data.safeBlockHash === "string" && /^0x[0-9a-f]{64}$/i.test(data.safeBlockHash));
  const pin = { block: uint(data.safeBlockNumber), hash: data.safeBlockHash.toLowerCase(), at: uint(data.safeBlockTimestamp) };
  check(pin.at <= BigInt(Math.floor(Date.now() / 1000)));
  return { data, pin };
}

export async function listings(target: Enrollment, cursor: string | null, signal: AbortSignal) {
  const result = await read("listings", target, { limit: "10", ...(cursor ? { cursor } : {}) }, signal);
  if (!result) return null;
  const { data, pin } = result;
  const { status, items, nextCursor } = data;
  check(status === "ready" || status === "incomplete" || status === "invalidated" || status === "disabled");
  check(Array.isArray(items) && items.length <= 10);
  check(nextCursor === null || (typeof nextCursor === "string" && /^[0-9a-f]{48}$/.test(nextCursor)));
  if (status === "disabled" || status === "invalidated") check(!items.length && !nextCursor);
  const rows = items.map(item => ({ ...identity(item, target), listed: { ...pin, ...price(data, item.firstYearPrice) } }));
  return { status, rows, nextCursor, hash: pin.hash };
}

export async function terms(target: Selection, signerWallet: string, years: number, signal: AbortSignal,
  previous: Pin | undefined = target.listed) {
  const result = await read("terms", target, { label: target.label, signerWallet, years: String(years) }, signal);
  check(result);
  const { data, pin } = result;
  if (previous) {
    check(pin.block > previous.block ? pin.at >= previous.at :
      pin.block === previous.block && pin.hash === previous.hash && pin.at === previous.at);
  }
  check(data.signerWallet === undefined || data.signerWallet === signerWallet);
  const { label, shownName } = identity(data, target);
  check(label === target.label);
  const { status } = data;
  if (status === "reserved" || status === "taken" || status === "disabled" || status === "not_for_sale") {
    return { status, shownName, pin } as const;
  }
  check(status === "for_sale" && data.years === years);
  const current = price(data, data.firstYearPrice);
  const renewal = uint(data.annualRenewalPrice);
  const balance = uint(data.balance);
  const total = uint(data.totalCost);
  check(total === current.firstYearPrice + BigInt(years - 1) * renewal);
  const at = pin.at;
  const until = uint(data.authorityValidUntil);
  const deadline = uint(data.deadline);
  const expiry = uint(data.proposedExpiry);
  check(expiry === at + BigInt(years) * 365n * 86400n);
  check(deadline === (until < at + 600n ? until : at + 600n) && Number(deadline) * 1000 > Date.now());
  return { status, shownName, pin, ...current, renewal, balance, total, deadline: Number(deadline) * 1000,
    expiry: Number(expiry) * 1000 } as const;
}
