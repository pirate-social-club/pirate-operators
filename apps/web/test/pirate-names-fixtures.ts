import type {
  PirateNameClaimView, PirateNameMineView, PirateNameQuoteView, PirateNameSuggestionView,
} from "../src/shell/pirate-names.ts";

/** Synthetic fixtures with exactly the claim service's response shapes
 * (`services/pirate-name-claim-service.ts`). No value here is a real chain
 * record; hashes and addresses are filler. */
const hash = (byte: string) => "0x" + byte.repeat(32);
const address = (byte: string) => "0x" + byte.repeat(20);

export function fixtureQuote(label: string, reason?: string): PirateNameQuoteView {
  return {
    schema: "pirate.v4-name-quote/1", tld: "pirate", label, name: label + ".pirate",
    eligible: reason === undefined, ...(reason ? { reason } : {}),
    generation: "0", initialPriceAtomic: "0", renewalToken: address("22"),
    annualRenewalPriceAtomic: "0", minFreeLabelLength: 8,
    namespaceClaimsRemaining: "1000", scopeClaimsRemaining: "1000",
    blockNumber: "100", blockHash: hash("33"),
  };
}

export function fixtureSuggestion(label = "quiet-harbor-4821"): PirateNameSuggestionView {
  return {
    schema: "pirate.v4-name-suggestion/1", tld: "pirate", label, name: label + ".pirate",
    quote: fixtureQuote(label),
  };
}

export function fixtureClaim(
  label: string, state: PirateNameClaimView["state"], requestByte = "44",
): PirateNameClaimView {
  return {
    schema: "pirate.v4-name-claim/1", requestId: hash(requestByte), requestHash: hash("55"),
    tld: "pirate", label, name: label + ".pirate", recipient: address("11"), state,
    ...(state === "expired-unconsumed" ? {} : { transactionHash: hash("66") }),
    ...(state === "consumed" ? {
      receipt: {
        tokenId: "1", generation: "0", expiry: "1830000000", annualRenewalPriceAtomic: "0",
        renewalToken: address("22"), blockNumber: "101", blockHash: hash("77"),
        transactionHash: hash("66"),
      },
    } : {}),
    automaticReissueAllowed: false,
  };
}

export function fixtureMine(claim: PirateNameClaimView | null = null): PirateNameMineView {
  return { schema: "pirate.v4-name-mine/1", tld: "pirate", claim };
}
