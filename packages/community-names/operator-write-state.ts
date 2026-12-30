import { isDeepStrictEqual } from "node:util";
import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import { observeLiveNameSafeAndLatestV5 } from "./holdings-indexer.ts";
import { parseNameLabel } from "./name-label.ts";
import { readOperatorOverrides } from "./operator-policy-index.ts";
import { enrollment, localPolicy, policyScope, readAuthority, readOverride,
  type PolicyOptions, type Verified } from "./operator-policy-read.ts";
import { checkLatestHistory } from "./operator-write-evidence.ts";
import { check, evidence, WriteIssue, type Intent, type Pair } from "./operator-write-intent.ts";
import type { StoredTldRecord } from "./tld-store.ts";
import type { ScopeStateV4 } from "./v4-claims.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "./v4-codec.ts";
import { PinnedV4Reader, readVerifiedPaymentTokenDecimals } from "./v4-source.ts";

export function localBinding(options: PolicyOptions, row: StoredTldRecord, intent: Intent) {
  const recipient = intent.gift?.recipient;
  let destination = null;
  if (recipient && typeof recipient !== "string") {
    const other = enrollment(options, recipient.tld);
    check(other && !other.retired, "recipient_unavailable");
    destination = { ...recipient, displayLabel: parseNameLabel(recipient.label)!.display,
      displayTld: parseNameLabel(recipient.tld)?.display ?? recipient.tld,
      namespaceId: other.namespaceId, enrollmentEpoch: other.enrollmentEpoch };
  }
  return { ...policyScope(options), ...localPolicy(options, row), destination,
    operator: intent.review.operator };
}

export type Binding = ReturnType<typeof localBinding>;

async function recipientState(options: PolicyOptions, binding: Binding, intent: Intent) {
  if (!intent.gift) return null;
  const recipient = intent.gift.recipient;
  if (typeof recipient === "string") return { wallet: recipient };
  const live = await observeLiveNameSafeAndLatestV5(options.sourceOptions, recipient.tld, recipient.label);
  evidence(!live.disagreement, "recipient_unsettled");
  check(live.active && live.holder && live.tokenId && live.generation && live.recordVersion !== undefined,
    "recipient_unavailable");
  return { ...binding.destination, wallet: live.holder, tokenId: live.tokenId,
    generation: live.generation, recordVersion: live.recordVersion };
}

type Sale = { operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number };
type Policy = { totalClaimLimit: bigint; totalClaims: bigint; revision: bigint; minFreeLabelLength: number; configured: boolean };
type Successor = { active: Address; pending: Address; activateAfter: bigint };

async function readState(v: Verified, row: StoredTldRecord, binding: Binding, intent: Intent, indexed: Address[]) {
  const ns = row.namespaceId;
  const read = <T>(method: string, ...args: unknown[]) =>
    v.reader.read(v.source.registry, v.abi, method, [ns, ...args]) as Promise<T>;
  const labels = new Set([...intent.premiums, ...intent.reservations].map(entry => entry.label));
  if (binding.entranceLabel) labels.add(binding.entranceLabel);
  if (intent.gift) labels.add(intent.gift.label);
  const sellers = new Set([...indexed, ...intent.sellers.map(s => s.address)]);
  const [authority, sale, policy, scope, successor, tiers, entries] = await Promise.all([
    readAuthority(v, row), read<Sale>("saleConfig"), read<Policy>("policy"),
    read<ScopeStateV4>("scope", binding.communityId), read<Successor>("successor"), read<Pair[]>("lengthPrices"),
    Promise.all([...labels].map(async label => {
      const [override, [tokenId, generation, status]] = await Promise.all([
        readOverride(v, ns, label), read<[bigint, bigint, number]>("currentToken", label),
      ]);
      if (override.claimant) sellers.add(override.claimant);
      if (generation > 0n) check(tokenId === sharedTokenIdFor(sharedNameKeyFor(ns, label), generation));
      const [holder, recordVersion] = generation === 0n ? [null, null] : await Promise.all([
        v.reader.read(v.source.registry, v.abi, "registrant", [tokenId]) as Promise<Address>,
        v.reader.read(v.source.registry, v.abi, "recordVersion", [tokenId]) as Promise<bigint>,
      ]);
      const parsed = parseNameLabel(label)!;
      return [label, { label, displayLabel: parsed.display, visibleLength: parsed.visualLength,
        ...override, tokenId, generation, status, recordVersion,
        holder: holder && holder !== zeroAddress ? getAddress(holder) : null }] as const;
    })),
  ]);
  check(authority && authority.bindingRevision > 0n && sale.operator !== zeroAddress, "namespace_unavailable");
  const enabled = await Promise.all([...sellers].map(async address =>
    await read<boolean>("isSeller", address) ? getAddress(address) : null));
  // A freshness renewal can change the evidence and deadline without a new binding.
  const { controller, authorizationHash, revision, bindingRevision, issuanceEnabled, paused } = authority;
  return {
    validUntil: authority.validUntil,
    state: {
      authority: { controller, authorizationHash, revision, bindingRevision, issuanceEnabled, paused },
      sale, policy, scope, successor, tiers, labels: Object.fromEntries(entries),
      sellers: enabled.filter((address): address is Address => !!address).sort(),
    },
  };
}

// Member claims consume quota without revising the operator's policy. Only
// gift previews depend on that remaining capacity.
type ChainState = Awaited<ReturnType<typeof readState>>["state"];
type ComparableState = ChainState & { paymentToken?: Address; paymentTokenDecimals?: number };
export function matchesState(expected: ComparableState, actual: ComparableState, intent: Intent) {
  const normalizedExpected =
    expected.paymentTokenDecimals === undefined &&
    actual.paymentTokenDecimals !== undefined &&
    expected.paymentToken !== undefined &&
    expected.paymentToken === actual.paymentToken
      ? { ...expected, paymentTokenDecimals: actual.paymentTokenDecimals }
      : expected;
  if (intent.gift) return isDeepStrictEqual(normalizedExpected, actual);
  if (actual.policy.totalClaims < normalizedExpected.policy.totalClaims ||
      actual.scope.totalClaims < normalizedExpected.scope.totalClaims) return false;
  return isDeepStrictEqual(normalizedExpected, {
    ...actual,
    policy: { ...actual.policy, totalClaims: normalizedExpected.policy.totalClaims },
    scope: { ...actual.scope, totalClaims: normalizedExpected.scope.totalClaims },
  });
}

export async function observe(options: PolicyOptions, v: Verified, row: StoredTldRecord, binding: Binding, intent: Intent) {
  // V5 exposes the override epoch through events only. Require a complete
  // read-only C1b checkpoint at this exact safe block, including its seller set.
  const index = await readOperatorOverrides(options, row, new URLSearchParams("limit=1"));
  evidence(index.snapshotReady && index.safeBlockHash === v.reader.block.hash && index.overrideEpoch !== null &&
    index.sellers, "waiting_for_policy_index");
  const { rpcUrl, rpcRetry } = options.sourceOptions;
  const latest = await PinnedV4Reader.open(rpcUrl, "latest", BigInt(v.source.chainId), rpcRetry);
  const safe = v.reader.block;
  evidence(latest.block.number >= safe.number && latest.block.timestamp >= safe.timestamp &&
    (latest.block.number !== safe.number || latest.block.hash === safe.hash), "heads_unsettled");
  const [a, b, recipient, paymentTokenDecimals] = await Promise.all([
    readState(v, row, binding, intent, index.sellers),
    readState({ ...v, reader: latest }, row, binding, intent, index.sellers),
    recipientState(options, binding, intent),
    readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken),
  ]);
  if (!isDeepStrictEqual(a.state.sellers, index.sellers.sort())) throw new WriteIssue(503, "seller_index_mismatch");
  evidence(matchesState(a.state, b.state, intent), "heads_unsettled");
  await checkLatestHistory({ ...v, reader: latest }, row.namespaceId, safe);
  const validUntil = a.validUntil < b.validUntil ? a.validUntil : b.validUntil;
  return { latest, validUntil, state: { ...a.state, recipient, overrideEpoch: index.overrideEpoch,
    paymentToken: v.source.constructor.paymentToken, paymentTokenDecimals } };
}

export type State = Awaited<ReturnType<typeof observe>>["state"];
export type Pin = { number: bigint; hash: Hex };
