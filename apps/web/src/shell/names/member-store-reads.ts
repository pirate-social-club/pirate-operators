import { formatUnits } from "viem";

export interface Enrollment {
  readonly tld: string;
  readonly enrollmentEpoch: number;
}

interface Price {
  firstYearPrice: bigint;
  decimals: number;
  block: bigint;
  hash: string;
}

export interface Selection extends Enrollment {
  label: string;
  shownName: string;
  listed?: Price;
}

export function amount(value: bigint, decimals: number) {
  return "$" + formatUnits(value, decimals);
}

// Bind a displayed label to the DNS spelling sent to the service. The registry
// service still decides whether the label is admitted, including short names.
function wire(part: string) {
  if (!/^[a-zA-Z0-9\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u20e3\ufe0f-]+$/u.test(part)) return;
  try {
    const host = new URL("https://" + part + ".invalid").hostname;
    const label = host.split(".")[0]!;
    if (host === label + ".invalid" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return label;
  } catch {
    return;
  }
}

export function lookup(input: string, enrolled: readonly Enrollment[], selected: string): Selection | undefined {
  const parts = input.trim().split(".");
  const label = wire(parts[0]!);
  const tld = parts.length === 1 ? selected : wire(parts[1]!);
  const target = enrolled.find(row => row.tld === tld);
  if (parts.length > 2 || !target || !label) return;
  return { ...target, label, shownName: parts[0]!.toLowerCase() + "." + tld };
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
  check(extra === undefined && name && suffix && wire(name) === label && wire(suffix) === target.tld);
  return { label, shownName, tld: target.tld, enrollmentEpoch: target.enrollmentEpoch };
}

function price(data: Data, first: unknown): Price {
  const decimals = data.paymentTokenDecimals;
  const firstYearPrice = uint(first);
  check(firstYearPrice > 0n && typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18);
  return { decimals, firstYearPrice, block: uint(data.safeBlockNumber), hash: String(data.safeBlockHash) };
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
  uint(data.safeBlockNumber);
  check(uint(data.safeBlockTimestamp) <= BigInt(Math.floor(Date.now() / 1000)));
  return data;
}

export async function listings(target: Enrollment, cursor: string | null, signal: AbortSignal) {
  const data = await read("listings", target, { limit: "10", ...(cursor ? { cursor } : {}) }, signal);
  if (!data) return null;
  const { status, items, nextCursor } = data;
  check(status === "ready" || status === "incomplete" || status === "invalidated" || status === "disabled");
  check(Array.isArray(items) && items.length <= 10);
  check(nextCursor === null || (typeof nextCursor === "string" && /^[0-9a-f]{48}$/.test(nextCursor)));
  if (status === "disabled" || status === "invalidated") check(!items.length && !nextCursor);
  const rows = items.map(item => ({ ...identity(item, target), listed: price(data, item.firstYearPrice) }));
  return { status, rows, nextCursor, hash: data.safeBlockHash };
}

export async function terms(target: Selection, signerWallet: string, years: number, signal: AbortSignal) {
  const data = await read("terms", target, { label: target.label, signerWallet, years: String(years) }, signal);
  check(data && (data.signerWallet === undefined || data.signerWallet === signerWallet));
  const { label, shownName } = identity(data, target);
  check(label === target.label);
  const { status } = data;
  if (status === "reserved" || status === "taken" || status === "disabled" || status === "not_for_sale") {
    return { status, shownName } as const;
  }
  check(status === "for_sale" && data.years === years);
  const current = price(data, data.firstYearPrice);
  const renewal = uint(data.annualRenewalPrice);
  const balance = uint(data.balance);
  const total = uint(data.totalCost);
  check(total === current.firstYearPrice + BigInt(years - 1) * renewal);
  const at = uint(data.safeBlockTimestamp);
  const until = uint(data.authorityValidUntil);
  const deadline = uint(data.deadline);
  const expiry = uint(data.proposedExpiry);
  check(expiry === at + BigInt(years) * 365n * 86400n);
  check(deadline === (until < at + 600n ? until : at + 600n) && Number(deadline) * 1000 > Date.now());
  const listed = target.listed;
  if (listed) {
    check(current.block > listed.block || (current.block === listed.block && current.hash === listed.hash));
    if (listed.firstYearPrice !== current.firstYearPrice || listed.decimals !== current.decimals) {
      return { status: "changed", shownName } as const;
    }
  }
  return { status, shownName, ...current, renewal, balance, total, deadline: Number(deadline) * 1000,
    expiry: Number(expiry) * 1000 } as const;
}
