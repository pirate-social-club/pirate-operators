import type {
  RewardCredit,
  RewardWalletView,
  VerificationIntent,
} from "../../../../packages/rewards/contracts.ts";
import type { RewardsData } from "../live/rewards-data.ts";

export type WalletStoryScenario =
  | "ready"
  | "loading"
  | "failure"
  | "zero"
  | "megapot-shares"
  | "claimable"
  | "verify-claim";

const address = `0x${"11".repeat(20)}`;
const token = `0x${"33".repeat(20)}`;
const accountId = "11111111-1111-4111-8111-111111111111";

const wallet: RewardWalletView & { accountId: string } = {
  accountId,
  schema: "pirate.learner-wallet/1",
  address,
  chainId: 6343,
  token,
  decimals: 18,
  balanceAtomic: "30000000000000000",
  operator: false,
  practiceOnly: true,
  drawings: [],
};

const megapotDrawings: RewardWalletView["drawings"] = [
  {
    offerId: "offer-open-1",
    drawingId: "draw-open-1",
    cutoffAt: Date.UTC(2026, 11, 7, 18, 0, 0),
    state: "open",
    qualified: true,
  },
  {
    offerId: "offer-checking-1",
    drawingId: "draw-checking-1",
    cutoffAt: Date.UTC(2026, 11, 6, 18, 0, 0),
    state: "closed",
    qualified: null,
  },
  {
    offerId: "offer-settled-1",
    drawingId: "draw-settled-1",
    cutoffAt: Date.UTC(2026, 11, 5, 18, 0, 0),
    state: "settled",
    qualified: true,
  },
  {
    offerId: "offer-no-prize-1",
    drawingId: "draw-no-prize-1",
    cutoffAt: Date.UTC(2026, 11, 4, 18, 0, 0),
    state: "no_prize",
    qualified: true,
  },
  {
    offerId: "offer-missed-1",
    drawingId: "draw-missed-1",
    cutoffAt: Date.UTC(2026, 11, 3, 18, 0, 0),
    state: "closed",
    qualified: false,
  },
];

const unclaimedCredit: RewardCredit = {
  credit_id: "credit-story-unclaimed",
  offer_id: "offer-settled-1",
  account_id: accountId,
  chain_id: 6343,
  token_address: token,
  token_decimals: 18,
  amount_atomic: "5000000000000000000",
  paid_atomic: "0",
  claim: { status: "unclaimed", payout_status: "awaiting_payment" },
  payment_id: null,
};

const claimableCredits: RewardCredit[] = [
  unclaimedCredit,
  {
    credit_id: "credit-story-awaiting",
    offer_id: "offer-settled-2",
    account_id: accountId,
    chain_id: 6343,
    token_address: token,
    token_decimals: 18,
    amount_atomic: "2500000000000000000",
    paid_atomic: "0",
    claim: { status: "accepted", payout_status: "awaiting_payment" },
    payment_id: null,
  },
  {
    credit_id: "credit-story-paid",
    offer_id: "offer-settled-3",
    account_id: accountId,
    chain_id: 6343,
    token_address: token,
    token_decimals: 18,
    amount_atomic: "1250000000000000000",
    paid_atomic: "1250000000000000000",
    claim: { status: "accepted", payout_status: "confirmed" },
    payment_id: "pay-story-1",
  },
  {
    credit_id: "credit-story-conflict",
    offer_id: "offer-settled-4",
    account_id: accountId,
    chain_id: 6343,
    token_address: token,
    token_decimals: 18,
    amount_atomic: "1000000000000000000",
    paid_atomic: "0",
    claim: { status: "subject_conflict", payout_status: "awaiting_payment" },
    payment_id: null,
  },
];

const pendingVerificationIntent: VerificationIntent = {
  intent_id: "intent-story-verify-1",
  state: "pending",
  expires_at: Date.UTC(2026, 11, 8, 12, 0, 0),
  launch_url: "https://verify.example/palm?intent=intent-story-verify-1",
};

const unavailable = async (): Promise<never> => {
  throw Error("This action is not available in the catalog fixture.");
};

/** Mock the route's data port, never WalletPortfolio's presentation props. */
export function createWalletStoryData(scenario: WalletStoryScenario): RewardsData {
  return {
    async wallet() {
      if (scenario === "loading") return new Promise(() => {});
      if (scenario === "failure") throw Error("Wallet service unavailable.");
      return {
        ...wallet,
        balanceAtomic:
          scenario === "zero"
            ? "0"
            : scenario === "claimable" || scenario === "verify-claim"
              ? "12400000000000000000"
              : wallet.balanceAtomic,
        drawings:
          scenario === "megapot-shares"
            ? megapotDrawings
            : scenario === "claimable" || scenario === "verify-claim"
              ? [megapotDrawings[0]!, megapotDrawings[2]!]
              : [],
      };
    },
    async credits() {
      if (scenario === "claimable") return claimableCredits;
      if (scenario === "verify-claim") return [unclaimedCredit];
      return [];
    },
    claim:
      scenario === "verify-claim"
        ? async () => ({
            outcome: "verification_missing" as const,
            credit: unclaimedCredit,
          })
        : unavailable,
    intent:
      scenario === "verify-claim"
        ? async () => pendingVerificationIntent
        : unavailable,
    poll:
      scenario === "verify-claim"
        ? async () => pendingVerificationIntent
        : unavailable,
    operator: unavailable,
    operation: unavailable,
  };
}
