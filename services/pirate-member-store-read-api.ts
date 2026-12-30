// Standalone authenticated reads. No order store or transaction preparation.
import { randomBytes } from "node:crypto";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { formatShownName, parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { readStoreCandidates } from "../packages/community-names/operator-policy-index.ts";
import {
  enrollment, localPolicy, stillEnrolled, type PolicyOptions, type Verified,
} from "../packages/community-names/operator-policy-read.ts";
import { storeAuthority, storeListing, storeTerms, type TermsQuery } from "../packages/community-names/store-read.ts";
import type { StoredTldRecord } from "../packages/community-names/tld-store.ts";
import { requireV4, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import { readVerifiedPaymentTokenDecimals, verifySharedSourceV4 } from "../packages/community-names/v4-source.ts";
import type { MemberPaymentApiOptions } from "./pirate-member-payment-api.ts";

export interface MemberStoreReadOptions extends Omit<PolicyOptions, "entranceLabel">, Pick<MemberPaymentApiOptions, "authenticate"> {
  entrancePolicy(tld: string): { enrollmentEpoch: number; label: string | null } | undefined;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, (_, x) => typeof x === "bigint" ? String(x) : x), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Cookie, Authorization", "x-content-type-options": "nosniff",
      ...(status === 405 ? { allow: "GET" } : {}) },
  });
}

function queryFor(url: URL, exact: boolean, wallets: readonly Address[]) {
  const params = url.searchParams;
  const keys = new Set(exact ? ["tld", "label", "signerWallet", "years"] : ["tld", "limit", "cursor"]);
  for (const key of params.keys()) requireV4(keys.delete(key), "invalid_request");
  const tld = parseTldLabel(params.get("tld") ?? "");
  requireV4(tld, "invalid_request");
  if (exact) {
    const label = parseNameLabel(params.get("label") ?? "");
    const wallet = params.get("signerWallet") ?? "";
    const years = params.get("years") ?? "1";
    requireV4(label && isAddress(wallet) && wallet !== zeroAddress && /^[1-5]$/.test(years), "invalid_request");
    const signerWallet = getAddress(wallet);
    requireV4(wallets.some(w => getAddress(w) === signerWallet), "wallet_not_linked");
    return { tld, terms: { label: label.ascii, signerWallet, years: Number(years) } satisfies TermsQuery };
  }
  const limit = params.get("limit") ?? "10";
  const cursor = params.get("cursor");
  requireV4(/^(?:[1-9]|1[0-9]|20)$/.test(limit) && (cursor === null || /^[a-f0-9]{48}$/.test(cursor)), "invalid_request");
  return { tld, page: { limit: Number(limit), cursor } };
}

// The last scanned key can be a private hold. Keep it out of the wire cursor,
// including on empty pages. Restart the scan after eviction or process restart.
interface Position {
  scope: string;
  after: string;
  epoch: string;
  blockNumber: bigint;
  blockHash: Hex;
  incomplete: boolean;
  expires: number;
}
const positions = new Map<string, Position>();

function remember(position: Position) {
  if (positions.size >= 1024) positions.delete(positions.keys().next().value!);
  const token = randomBytes(24).toString("hex");
  positions.set(token, position);
  return token;
}

async function canonical(v: Verified, number: bigint, hash: Hex) {
  const safe = v.reader.block;
  if (number > safe.number || number < BigInt(v.source.deployment.blockNumber)) return false;
  if (number === safe.number) return hash === safe.hash;
  const block = await v.reader.client.getBlock({ blockNumber: number });
  return block.number === number && block.hash === hash;
}

async function listings(v: Verified, options: PolicyOptions, row: StoredTldRecord, entrance: string | null,
  validUntil: bigint, subject: string, page: { limit: number; cursor: string | null }) {
  const scope = JSON.stringify([v.selectionSha256, options.communityId, row.namespaceId, row.enrollmentEpoch, entrance, subject]);
  const previous = page.cursor ? positions.get(page.cursor) : undefined;
  if (page.cursor) requireV4(previous && previous.scope === scope && previous.expires > Date.now() &&
    await canonical(v, previous.blockNumber, previous.blockHash), "cursor_invalidated");
  const candidates = readStoreCandidates(options, row, previous?.after ?? "", page.limit);
  if (!candidates) {
    requireV4(!previous, "cursor_invalidated");
    return { status: "incomplete", items: [], nextCursor: null };
  }
  const { tip, labels, more } = candidates;
  const height = BigInt(tip.block_number);
  if (tip.enrollment_epoch !== row.enrollmentEpoch || !await canonical(v, height, tip.block_hash)) {
    requireV4(!previous, "cursor_invalidated");
    return { status: "invalidated", items: [], nextCursor: null };
  }
  const safe = v.reader.block;
  requireV4(!previous || previous.epoch === tip.override_epoch, "cursor_invalidated");
  const incomplete = tip.ready !== 1 || height !== safe.number ||
    (!!previous && (previous.incomplete || previous.blockHash !== safe.hash));
  const items = [];
  for (let i = 0; i < labels.length; i += 4) {
    const group = await Promise.all(labels.slice(i, i + 4).map(async label => {
      if (label === entrance || parseNameLabel(label)?.ascii !== label) return null;
      return storeListing(v, row, label, validUntil);
    }));
    for (const item of group) if (item) items.push(item);
  }
  const nextCursor = more ? remember({ scope, after: labels.at(-1)!, epoch: tip.override_epoch,
    blockNumber: safe.number, blockHash: safe.hash, incomplete, expires: Date.now() + 300_000 }) : null;
  return { status: incomplete ? "incomplete" : "ready", items, nextCursor };
}

export async function memberStoreReadApi(request: Request, options: MemberStoreReadOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const exact = url.pathname === "/api/pirate-names/member/store/terms";
  if (!exact && url.pathname !== "/api/pirate-names/member/store/listings") return null;
  try {
    const auth = await options.authenticate(request);
    if (auth.status === "unauthenticated") return json({ error: "unauthenticated" }, 401);
    if (auth.status !== "authenticated" || !auth.subject) return json({ error: "forbidden" }, 403);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    requireV4(url.search.length <= 2048 && !request.body, "invalid_request");
    const { tld, terms, page } = queryFor(url, exact, auth.linkedWallets);
    const policy = options.entrancePolicy(tld);
    requireV4(policy && (policy.label === null || typeof policy.label === "string"), "invalid_config");
    const label = policy.label;
    const scoped: PolicyOptions = { ...options, entranceLabel: () => label };
    const row = enrollment(scoped, tld);
    if (!row) return json({ error: "tld_not_found" }, 404);
    if (row.retired) return json({ error: "tld_retired" }, 409);
    requireV4(Number.isSafeInteger(row.enrollmentEpoch) && row.enrollmentEpoch > 0 &&
      policy.enrollmentEpoch === row.enrollmentEpoch, "invalid_config");
    const entrance = localPolicy(scoped, row).entranceLabel;
    const v = await verifySharedSourceV4(options.sourceOptions);
    const authority = await storeAuthority(v, row);
    const pin = { tld, enrollmentEpoch: row.enrollmentEpoch, safeBlockNumber: v.reader.block.number,
      safeBlockHash: v.reader.block.hash, safeBlockTimestamp: v.reader.block.timestamp };
    const name = terms && { label: terms.label, shownName: formatShownName(terms.label, tld) };
    let result;
    if (!authority) {
      result = { status: "disabled", ...(page ? { items: [], nextCursor: null } : {}) };
    } else if (terms && terms.label === entrance) {
      result = { status: "not_for_sale" };
    } else {
      const paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken);
      const data = terms ? await storeTerms(v, row, terms, authority.validUntil)
        : await listings(v, scoped, row, entrance, authority.validUntil, auth.subject, page);
      result = { ...data, paymentTokenDecimals };
    }
    await v.finish();
    const current = options.entrancePolicy(tld);
    requireV4(stillEnrolled(scoped, row) && current?.enrollmentEpoch === row.enrollmentEpoch &&
      current.label === label, "enrollment_changed");
    if (authority) requireV4(authority.validUntil > v.checkTime(), "stale_state");
    if ("deadline" in result && typeof result.deadline === "bigint") requireV4(result.deadline > v.checkTime(), "stale_state");
    return json({ ...pin, ...name, ...result });
  } catch (error) {
    if (error instanceof V4RegistryError) {
      const code = error.code;
      if (code === "invalid_request") return json({ error: code }, 400);
      if (code === "wallet_not_linked") return json({ error: code }, 403);
      if (code === "cursor_invalidated" || code === "enrollment_changed") return json({ error: code }, 409);
      if (code === "invalid_config" || code === "indexer_scope_mismatch") return json({ error: code }, 503);
    }
    return json({ error: "source_unavailable" }, 503);
  }
}
