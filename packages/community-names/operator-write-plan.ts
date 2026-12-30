import { isDeepStrictEqual } from "node:util";
import { encodeFunctionData, zeroAddress } from "viem";
import { check, valid, WriteIssue, type Intent, type Pair } from "./operator-write-intent.ts";
import type { Binding, State } from "./operator-write-state.ts";
import { buildSafeLengthTiers, NOT_FOR_SALE } from "./tld-admission.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "./v4-codec.ts";
import { sharedRegistryV4Abi } from "./v4-source.ts";

type Method = "setLengthPrices" | "setPremiumPrices" | "clearPremiumPrices" | "setReservations"
  | "setRoyaltyBps" | "setSalesEnabled" | "setSeller" | "gift";
export type Step = {
  method: Method;
  args: unknown[];
  reduction: boolean;
  state: State;
  effect: { method: Method; before: unknown; after: unknown; policyRevision: bigint };
};

const primary = (price: bigint) => price === NOT_FOR_SALE ? "not_for_sale" : String(price);
const display = (p: Pair) => ({ primary: primary(p.primaryPrice), renewal: String(p.annualRenewalPrice) });

function describe(state: State, label: string) {
  const row = state.labels[label];
  const tier = state.tiers[Math.min(row.visibleLength, state.tiers.length) - 1];
  return { ...row, inherited: display(tier) };
}

function protectedEntrance(state: State, label: string | null) {
  if (!label) return true;
  const entry = state.labels[label];
  return entry.primary === "not_for_sale" && (!entry.claimant || !state.sellers.includes(entry.claimant)) &&
    (entry.status === 0 || entry.status === 3);
}

function giftTerms(state: State, scope: Binding, label: string) {
  const target = describe(state, label);
  const { recipient, policy, authority, sale } = state;
  check(recipient && authority.issuanceEnabled && policy.configured && policy.totalClaims < policy.totalClaimLimit,
    "gift_unavailable");
  check((target.status === 0 || target.status === 3) && target.generation < (1n << 64n) - 1n, "name_unavailable");
  check(!target.claimant || (target.claimant === recipient.wallet && !state.sellers.includes(target.claimant)),
    "reserved_name");
  if (target.primary === "not_for_sale") {
    const issue = new WriteIssue(409, "blocked_name");
    issue.blockedPrice = { primary: target.primary, renewal: target.renewal };
    throw issue;
  }
  const generation = target.generation + 1n;
  const tokenId = sharedTokenIdFor(sharedNameKeyFor(scope.namespaceId, label), generation);
  return { label, displayLabel: target.displayLabel, generation, tokenId, recipient, wallet: recipient.wallet,
    annualRenewalPrice: target.renewal ?? target.inherited.renewal, royaltyBps: sale.royaltyBps, years: 1 };
}

export function planSteps(scope: Binding, baseline: State, intent: Intent) {
  const state = structuredClone(baseline);
  const { sale, policy, labels } = state;
  const { entranceLabel: entrance, namespaceId: ns } = scope;
  const steps: Step[] = [];
  function add(method: Method, args: unknown[], before: unknown, after: unknown, reduction = false) {
    if (method !== "setSeller" && method !== "gift") policy.revision++;
    const effect = { method, before, after, policyRevision: policy.revision };
    if (!reduction) check(protectedEntrance(state, entrance), "entrance_exposed");
    steps.push({ method, args: [ns, ...args], reduction, effect, state: structuredClone(state) });
  }

  function sales(enabled: boolean) {
    if (intent.salesEnabled !== enabled || sale.salesEnabled === enabled) return;
    sale.salesEnabled = enabled;
    add("setSalesEnabled", [enabled], !enabled, enabled, !enabled);
  }

  function sellers(allowed: boolean) {
    for (const entry of intent.sellers) {
      const { address } = entry;
      if (entry.allowed !== allowed) continue;
      if (allowed) check(!entrance || labels[entrance].claimant !== address, "entrance_claimant");
      if (state.sellers.includes(address) === allowed) continue;
      state.sellers = allowed ? [...state.sellers, address].sort() : state.sellers.filter(a => a !== address);
      add("setSeller", [address, allowed], { address, allowed: !allowed },
        { address, allowed, maySetZeroSalePrice: allowed }, !allowed);
    }
  }

  function editable(label: string) {
    const { claimant } = labels[label];
    check(!claimant || (claimant === sale.operator && !baseline.sellers.includes(claimant)), "protected_hold");
  }

  function reservations(release: boolean) {
    const rows = intent.reservations.filter(({ label, claimant }) => {
      check(label !== entrance, "protected_entrance");
      return (claimant === null) === release && labels[label].claimant !== claimant;
    });
    if (!rows.length) return;
    const names = rows.map(row => row.label);
    const before = names.map(label => describe(state, label));
    for (const { label, claimant } of rows) {
      editable(label);
      labels[label] = { ...labels[label], claimant };
    }
    add("setReservations", [names, rows.map(r => r.claimant ?? zeroAddress)], before,
      names.map(label => describe(state, label)));
  }

  function premiums(mode: "block" | "price" | "clear") {
    const rows = intent.premiums.filter(({ label, price }) => {
      const kind = price === null ? "clear" : price.primaryPrice === NOT_FOR_SALE ? "block" : "price";
      if (kind !== mode) return false;
      if (label === entrance) check(kind === "block", "protected_entrance");
      else editable(label);
      const old = labels[label];
      return price ? old.primary !== primary(price.primaryPrice) || old.renewal !== String(price.annualRenewalPrice)
        : old.primary !== null;
    });
    if (!rows.length) return;
    const names = rows.map(r => r.label);
    const before = names.map(label => describe(state, label));
    for (const { label, price } of rows) {
      labels[label] = { ...labels[label], ...(price ? display(price) : { primary: null, renewal: null }) };
    }
    const after = names.map(label => describe(state, label));
    if (mode === "clear") add("clearPremiumPrices", [names], before, after);
    else add("setPremiumPrices", [rows.map(({ label, price }) => ({ label, ...price! }))], before, after);
  }

  if (intent.gift) {
    const { label } = intent.gift;
    check(label !== entrance, "protected_entrance");
    const before = describe(state, label);
    const terms = giftTerms(state, scope, label);
    policy.totalClaims++;
    labels[label] = { ...labels[label], tokenId: terms.tokenId, generation: terms.generation,
      status: 1, holder: terms.wallet, recordVersion: 0n };
    add("gift", [label, terms.wallet], before, terms);
    return steps;
  }

  // Never assume atomicity across calls. In particular, revoke a bypassing
  // seller before installing a block, and defer releases and new powers.
  sales(false);
  sellers(false);
  premiums("block");
  reservations(false);
  if (intent.tiers) {
    valid(intent.tiers.length >= state.tiers.length);
    try {
      buildSafeLengthTiers({ minFreeLabelLength: policy.minFreeLabelLength, defaultAnnualRenewalPrice: 0n,
        lengthTiers: intent.tiers });
    } catch {
      valid(false);
    }
    if (!isDeepStrictEqual(intent.tiers, state.tiers)) {
      const before = state.tiers.map(display);
      state.tiers = intent.tiers;
      add("setLengthPrices", [intent.tiers], before, state.tiers.map(display));
    }
  }
  if (intent.royaltyBps !== null && sale.royaltyBps !== intent.royaltyBps) {
    const before = sale.royaltyBps;
    sale.royaltyBps = intent.royaltyBps;
    add("setRoyaltyBps", [sale.royaltyBps], before, sale.royaltyBps);
  }
  premiums("price");
  premiums("clear");
  reservations(true);
  sellers(true);
  sales(true);
  valid(steps.length <= 24);
  return steps;
}

export function unsignedCall(scope: Binding, step: Step) {
  const data = encodeFunctionData({ abi: sharedRegistryV4Abi, functionName: step.method, args: step.args });
  valid(data.length <= 2 + 8192 * 2);
  return { chainId: scope.chainId, from: scope.operator, to: scope.registry, value: "0",
    method: step.method, args: step.args, data };
}
