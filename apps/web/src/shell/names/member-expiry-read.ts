import { isAddress, zeroAddress, type Address } from "viem";
import { lookup, type Enrollment, type Pin } from "./member-store-reads.ts";
import { REMIND_DAYS } from "./names-model.ts";

export interface ReminderScope {
  /** Rotate on every community or authenticated session change. */
  memberKey: string;
  linkedWallets: readonly string[];
  enrollments: readonly (Enrollment & { retired?: boolean })[];
}

/** Identity only. Review must recheck ownership, expiry and all terms. */
export interface RenewalSelection extends Enrollment {
  label: string;
  owner: Address;
  tokenId: string;
  currentExpiry: string;
}

export function reminderScope(props: ReminderScope) {
  const { memberKey, linkedWallets, enrollments } = props;
  if (!memberKey.trim() || !linkedWallets.length || !enrollments.length) return;
  const wallets = new Set<string>();
  for (const wallet of linkedWallets) {
    if (!isAddress(wallet) || wallet === zeroAddress) return;
    wallets.add(wallet.toLowerCase());
  }
  const active = new Map<string, number>();
  const seen = new Set<string>();
  for (const { tld, enrollmentEpoch, retired = false } of enrollments) {
    if (seen.has(tld) || typeof retired !== "boolean" || !Number.isSafeInteger(enrollmentEpoch) ||
      enrollmentEpoch < 1 || lookup("a." + tld, enrollments, "")?.tld !== tld) return;
    seen.add(tld);
    if (!retired) active.set(tld, enrollmentEpoch);
  }
  if (active.size) return { wallets, active };
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid reminders");
}

function uint(value: unknown): bigint {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value));
  const n = BigInt(value);
  check(n < 2n ** 256n);
  return n;
}

type Scope = NonNullable<ReturnType<typeof reminderScope>>;
type Data = Record<string, unknown>;
const day = 86_400n;
const month = BigInt(REMIND_DAYS[0]) * day;
const week = BigInt(REMIND_DAYS[1]) * day;

// The v1 response has no partial-result flag. Unknown extensions must be
// understood before even an empty result can be trusted.
function fields(data: Data, names: string) {
  const keys = names.split(" ");
  check(Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key)));
}

function notice(data: Data, scope: Scope, at: bigint) {
  fields(data, "bucket tld label name shownName tokenId owner currentExpiry graceEndsAt secondsRemaining annualRenewalPrice availableYears");
  const { tld, label, name, shownName, owner, tokenId, currentExpiry } = data;
  check(typeof tld === "string" && typeof label === "string" && typeof shownName === "string");
  const enrollmentEpoch = scope.active.get(tld);
  check(enrollmentEpoch && name === label + "." + tld);
  const [part, suffix, extra] = shownName.split(".");
  const enrolled = [{ tld, enrollmentEpoch }];
  check(part && suffix && extra === undefined && shownName === shownName.trim().toLowerCase() &&
    !/\s/.test(shownName) && !part.startsWith("xn--") && part.slice(2, 4) !== "--" &&
    lookup(shownName, enrolled, tld)?.label === label);
  // URL mapping alone can silently remove invisible characters. Only emoji
  // spellings may differ from the canonical ASCII parts on the wire.
  check(label.startsWith("xn--") || part === label);
  check(suffix === tld || (tld.startsWith("xn--") && lookup(suffix, enrolled, tld)?.label === tld));
  check(typeof owner === "string" && isAddress(owner) && scope.wallets.has(owner.toLowerCase()));
  check(typeof tokenId === "string" && uint(tokenId) > 0n && typeof currentExpiry === "string");
  const expiry = uint(currentExpiry);
  const graceEnd = uint(data.graceEndsAt);
  const remaining = expiry - at;
  check(data.secondsRemaining === String(remaining) && remaining <= month && at < graceEnd);
  // SharedNameRegistryV5 has a 30-day grace and ten years of headroom.
  // Inside these windows the five-year per-renewal cap always binds.
  check(graceEnd === expiry + 30n * day && data.availableYears === 5);
  const bucket: "grace" | "7d" | "30d" = remaining <= 0n ? "grace" : remaining <= week ? "7d" : "30d";
  check(data.bucket === bucket);
  const boundary = bucket === "grace" ? graceEnd : bucket === "7d" ? expiry : expiry - week;
  const selection: RenewalSelection = { label, tld, enrollmentEpoch, owner, tokenId, currentExpiry };
  return { selection, shownName, name, bucket, expiry, graceEnd, boundary, price: uint(data.annualRenewalPrice) };
}

export async function readReminders(scope: Scope, signal: AbortSignal, previous?: Pin) {
  const response = await fetch("/api/pirate-names/member/reminders", {
    method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
  });
  check(response.status === 200);
  const data: Data = await response.json();
  fields(data, "schema paymentTokenDecimals checkedBlock checkedAt reminders");
  const { checkedBlock, reminders, paymentTokenDecimals: decimals } = data;
  check(data.schema === "pirate.v5-member-expiry-reminders/1" && Array.isArray(reminders));
  check(typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18);
  check(checkedBlock && typeof checkedBlock === "object" && "number" in checkedBlock && "hash" in checkedBlock);
  const block = uint(checkedBlock.number);
  const at = uint(data.checkedAt);
  const hash = checkedBlock.hash;
  check(typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) && !/^0x0{64}$/i.test(hash));
  const pin = { block, at, hash: hash.toLowerCase() };
  if (previous) check(block > previous.block ? at >= previous.at :
    block === previous.block && at === previous.at && pin.hash === previous.hash);

  let until = at + 300n;
  const names = new Set<string>();
  const tokens = new Set<string>();
  const rows = reminders.map(item => {
    const row = notice(item, scope, at);
    check(!names.has(row.name) && !tokens.has(row.selection.tokenId));
    names.add(row.name);
    tokens.add(row.selection.tokenId);
    if (row.boundary < until) until = row.boundary;
    return row;
  });
  const now = BigInt(Math.floor(Date.now() / 1000));
  check(at <= now && now < until);
  return { pin, rows, decimals, deadline: Number(until) * 1000 };
}
