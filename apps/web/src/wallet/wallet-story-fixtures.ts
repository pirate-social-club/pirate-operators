import type {
  RewardCredit,
  RewardWalletView,
  VerificationIntent,
} from "../../../../packages/rewards/contracts.ts";
import { CommunityRequestError } from "../live/api.ts";
import type { RewardsData } from "../live/rewards-data.ts";
import type { WalletSendIntentV1, WalletSendQuoteV1 } from "./contracts.ts";
import type { HostedSendOutcome } from "./hosted-send.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { walletStatusMessage } from "./wallet-status-locale.ts";
import {
  WalletPortResponseValidationError,
  type WalletSponsoredSendDependencies,
  type WalletSponsoredSendRecord,
} from "./sponsored-send-ports.ts";

export type WalletStoryScenario =
  | "ready"
  | "loading"
  | "failure"
  | "zero"
  | "megapot-shares"
  | "claimable"
  | "claim-several"
  | "claim-ending"
  | "claiming"
  | "activity"
  | "verify-claim"
  | "claim-retry"
  | "claim-expired"
  | "claim-conflict"
  | "claim-opening"
  | "refresh-failure";

const address = `0x${"11".repeat(20)}`;
const recipientAddress = "0x9f2c4b7e1d3a5c6b8e0f2a4c6e8b0d2f4a6c3a1c";
const token = `0x${"33".repeat(20)}`;
const accountId = "11111111-1111-4111-8111-111111111111";

export const walletSendStoryAddresses = {
  accountId,
  personaId: `megaeth:${address}`,
  sender: address,
  recipient: recipientAddress,
  token,
} as const;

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
  song_title: "Harbor Lights",
  won_at: Date.UTC(2026, 9, 9, 18, 0, 0),
  account_id: accountId,
  chain_id: 6343,
  token_address: token,
  token_decimals: 18,
  amount_atomic: "5000000000000000000",
  paid_atomic: "0",
  claim: { status: "unclaimed", payout_status: "awaiting_payment", claim_by: Date.now() + 20 * 86_400_000 },
  payment_id: null,
};

const acceptedCredit: RewardCredit = {
  ...unclaimedCredit,
  claim: { status: "accepted", payout_status: "awaiting_payment" },
};

const expiredCredit: RewardCredit = {
  ...unclaimedCredit,
  claim: { status: "expired", payout_status: "awaiting_payment" },
};

const conflictedCredit: RewardCredit = {
  ...unclaimedCredit,
  claim: { status: "subject_conflict", payout_status: "awaiting_payment" },
};

/** Every row that Activity can have. */
const activityCredits: RewardCredit[] = ([
  ["Harbor Lights", "5000000000000000000", 9, { status: "accepted", payout_status: "sending" }],
  ["Night Ferry", "2000000000000000000", 8, { status: "accepted", payout_status: "awaiting_payment" }],
  ["Midnight Waves", "1000000000000000000", 7, { status: "accepted", payout_status: "unconfirmed" }],
  ["Harbor Lights", "5000000000000000000", 6, { status: "subject_conflict", payout_status: "awaiting_payment" }],
  [null, "5000000000000000000", 5, { status: "accepted", payout_status: "confirmed" }],
  ["Midnight Waves", "500000000000000", 4, { status: "accepted", payout_status: "confirmed" }],
  ["Harbor Lights", "5000000000000000000", 3, { status: "expired", payout_status: "awaiting_payment" }],
] as const).map(([song_title, amount_atomic, day, claim]) => ({
  ...unclaimedCredit,
  credit_id: `credit-story-row-${day}`,
  offer_id: `offer-row-${day}`,
  song_title,
  amount_atomic,
  won_at: Date.UTC(2026, 9, day, 18, 0, 0),
  claim,
}));

const secondCredit: RewardCredit = {
  ...unclaimedCredit,
  credit_id: "credit-story-second",
  offer_id: "offer-second",
  song_title: "Night Ferry",
  amount_atomic: "2000000000000000000",
};

const claimableCredits: RewardCredit[] = [
  unclaimedCredit,
  {
    credit_id: "credit-story-awaiting",
    offer_id: "offer-settled-2",
    song_title: "Midnight Waves",
    won_at: Date.UTC(2026, 9, 9, 18, 0, 0),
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
    song_title: "Harbor Lights",
    won_at: Date.UTC(2026, 9, 8, 18, 0, 0),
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
    song_title: "Night Ferry",
    won_at: Date.UTC(2026, 9, 7, 18, 0, 0),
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
  let walletReads = 0;
  let claimAttempts = 0;
  let currentCredit: RewardCredit = unclaimedCredit;
  const hasClaimableBalance =
    scenario === "claimable" ||
    scenario === "claim-several" ||
    scenario === "claim-ending" ||
    scenario === "claiming" ||
    scenario === "verify-claim" ||
    scenario === "claim-retry" ||
    scenario === "claim-expired" ||
    scenario === "claim-conflict" ||
    scenario === "claim-opening" ||
    scenario === "refresh-failure";
  return {
    async wallet() {
      walletReads += 1;
      if (scenario === "loading") return new Promise(() => {});
      if (scenario === "failure") throw Error("Wallet service unavailable.");
      if (scenario === "refresh-failure" && walletReads === 2) {
        throw new TypeError("Failed to fetch");
      }
      return {
        ...wallet,
        balanceAtomic:
          scenario === "zero"
            ? "0"
            : hasClaimableBalance
              ? "12400000000000000000"
              : wallet.balanceAtomic,
        drawings:
          scenario === "megapot-shares" || scenario === "activity"
            ? megapotDrawings
            : hasClaimableBalance
              ? [megapotDrawings[0]!, megapotDrawings[2]!]
              : [],
      };
    },
    async credits() {
      if (scenario === "claimable") return claimableCredits;
      if (scenario === "activity") return activityCredits;
      if (scenario === "claim-several") return [currentCredit, secondCredit];
      if (scenario === "claim-ending")
        return [{ ...currentCredit, claim: { ...currentCredit.claim, claim_by: Date.now() + 3.5 * 86_400_000 } }];
      if (hasClaimableBalance) return [currentCredit];
      return [];
    },
    claim:
      scenario === "claiming"
        ? () => new Promise(() => {})
        : scenario === "verify-claim" ||
      scenario === "claim-conflict" ||
      scenario === "claim-opening"
        ? async () => ({
            outcome: "verification_missing" as const,
            credit: currentCredit,
          })
        : scenario === "claim-retry"
          ? async () => {
              claimAttempts += 1;
              if (claimAttempts === 1) {
                throw new CommunityRequestError(
                  "Service temporarily unavailable.",
                  503,
                  "service_unavailable",
                );
              }
              currentCredit = acceptedCredit;
              return { outcome: "accepted" as const, credit: acceptedCredit };
            }
          : scenario === "claim-expired"
            ? async () => {
                currentCredit = expiredCredit;
                throw new CommunityRequestError(
                  "That didn’t work. Try again.",
                  410,
                  "reward_credit_expired",
                );
              }
            : unavailable,
    intent:
      scenario === "verify-claim"
        ? async () => pendingVerificationIntent
        : scenario === "claim-conflict"
          ? async () => ({ ...pendingVerificationIntent, launch_url: null })
          : scenario === "claim-opening"
            ? async () => ({
                intent_id: "intent-story-opening-1",
                state: "opening" as const,
                expires_at: Date.UTC(2026, 11, 8, 12, 0, 0),
                launch_url: null,
              })
            : unavailable,
    poll:
      scenario === "verify-claim"
        ? async () => pendingVerificationIntent
        : scenario === "claim-conflict"
          ? async () => {
              currentCredit = conflictedCredit;
              return {
                intent_id: pendingVerificationIntent.intent_id,
                state: "subject_conflict" as const,
                expires_at: pendingVerificationIntent.expires_at,
                launch_url: null,
              };
            }
          : unavailable,
    operator: unavailable,
    operation: unavailable,
  };
}

export type WalletSendStoryScenario =
  | "details-review"
  | "prepare-failure"
  | "unresolved-reconcile"
  | "sending"
  | "check-stopped"
  | "declined"
  | "failed"
  | "unconfirmed"
  | "authorization-expired"
  | "palm-required"
  | "unavailable-reload"
  | "hosted-details"
  | "hosted-sent"
  | "hosted-failed"
  | "hosted-unknown";

const sendBalanceAtomic = 12_400_000_000_000_000_000n;
const sendReserveAtomic = "20000000000000000";
const sendEstimatedAtomic = "5000000000000000";

function buildQuote(recipient: string, amountAtomic: string): WalletSendQuoteV1 {
  return {
    schema: "pirate.wallet-send-quote/1",
    quoteId: "quote-story-send-1",
    chainId: 6343,
    sender: address,
    recipient,
    token,
    decimals: 18,
    amountAtomic,
    balanceAtomic: sendBalanceAtomic.toString(),
    fee: {
      token,
      decimals: 18,
      symbol: "test USDm",
      reserveAtomic: sendReserveAtomic,
      estimatedAtomic: sendEstimatedAtomic,
    },
    expiresAt: Date.UTC(2026, 11, 8, 12, 10, 0),
    maxGasAllowanceWei: "500000000000",
  };
}

function buildSendRecord(
  status: WalletSponsoredSendRecord["status"],
  options?: {
    amountAtomic?: string;
    recipient?: string;
    everDispatched?: boolean;
    outcome?: "cancelled" | "unknown";
    transactionHash?: string | null;
    verificationRequired?: boolean;
  },
): WalletSponsoredSendRecord {
  const recipient = options?.recipient ?? recipientAddress;
  const amountAtomic = options?.amountAtomic ?? "5000000000000000000";
  const quote = buildQuote(recipient, amountAtomic);
  const paymentState =
    status === "reserved"
      ? "prepared"
      : status === "submitted" || status === "confirmed" || status === "cancelled"
        ? status
        : "review_required";
  const intent: WalletSendIntentV1 = {
    schema: "pirate.wallet-send-intent/1",
    quote,
    payment: {
      paymentId: "send-story-1",
      accountId,
      sender: address,
      recipient,
      chainId: 6343,
      token,
      decimals: 18,
      amountAtomic,
      creditIds: [],
      state: paymentState,
      transactionHash: options?.transactionHash ?? null,
      preparedAt: Date.UTC(2026, 11, 8, 12, 0, 0),
      guardNonce: "7",
      everDispatched: options?.everDispatched ?? false,
      latestAttemptId: options?.everDispatched ? "attempt-story-1" : null,
      attempts: options?.outcome
        ? [
            {
              attemptId: "attempt-story-1",
              action: "pay",
              outcome: options.outcome,
              transactionHash: null,
              createdAt: Date.UTC(2026, 11, 8, 12, 1, 0),
            },
          ]
        : [],
    },
  };
  const terminal = status === "confirmed" || status === "cancelled";
  return {
    send_id: "send-story-1",
    persona_id: walletSendStoryAddresses.personaId,
    status,
    chain_id: 6343,
    token_address: token,
    sender_address: address,
    recipient_address: recipient,
    amount_atomic: amountAtomic,
    transaction_hash: options?.transactionHash ?? null,
    verification_required: options?.verificationRequired ?? false,
    authorization: terminal ? null : intent,
    intent,
  };
}

const hostedAnswers: Partial<Record<WalletSendStoryScenario, HostedSendOutcome>> = {
  "hosted-details": { outcome: "unknown" },
  "hosted-sent": { outcome: "approved", hash: `0x${"5a".repeat(32)}`, receipt: "success" },
  "hosted-failed": { outcome: "approved", hash: `0x${"5a".repeat(32)}`, receipt: "reverted" },
  "hosted-unknown": { outcome: "unknown" },
};

/** Local dependency doubles for WalletSponsoredSendSheet stories; never opens MOSS or submits transactions. */
export function createWalletSendStoryDependencies(
  scenario: WalletSendStoryScenario,
  onReload?: () => void,
): WalletSponsoredSendDependencies {
  let authorized = scenario !== "authorization-expired";
  const hostedAnswer = hostedAnswers[scenario];
  let recorded: WalletSponsoredSendRecord | null =
    scenario === "unresolved-reconcile" || scenario === "sending"
      ? buildSendRecord("submitted", {
          everDispatched: true,
          transactionHash: `0x${"5a".repeat(32)}`,
        })
      : scenario === "declined" || scenario === "unconfirmed" || scenario === "check-stopped"
        ? buildSendRecord("review_required", {
            everDispatched: true,
            outcome: scenario === "declined" ? "cancelled" : "unknown",
          })
      : scenario === "failed"
        ? buildSendRecord("reverted", {
            everDispatched: true,
            transactionHash: `0x${"5a".repeat(32)}`,
          })
      : scenario === "palm-required"
        ? buildSendRecord("reserved", { verificationRequired: true })
        : null;

  return {
    data: {
      network: {
        chainId: 6343,
        token,
        decimals: 18,
        symbol: "test USDm",
        label: "MegaETH testnet",
        explorerTransactionUrl: (hash) => `https://testnet-mega.etherscan.io/tx/${hash}`,
        feeDescription: hostedAnswer
          ? walletStatusMessage(liveStatusLocale(), "sendChoose")
          : "Your wallet uses the quoted fee reserve. Unused reserve returns to your wallet.",
      },
      async sender() {
        return { address };
      },
      async tokenBalance() {
        return sendBalanceAtomic;
      },
      async read() {
        if (scenario === "unavailable-reload") {
          throw new WalletPortResponseValidationError("Schema mismatch.");
        }
        return recorded;
      },
      async preview(recipient, amount) {
        const atomic =
          amount === "max"
            ? (sendBalanceAtomic - BigInt(sendReserveAtomic)).toString()
            : amount;
        return buildQuote(recipient, atomic);
      },
      async reserve(_identity, recipient, amount) {
        if (scenario === "prepare-failure") {
          recorded = buildSendRecord("reserved", {
            recipient,
            amountAtomic: amount,
          });
          throw new Error("prepare_response_lost");
        }
        return new Promise<WalletSponsoredSendRecord>(() => {});
      },
      async submit() {
        return new Promise<WalletSponsoredSendRecord>(() => {});
      },
      async reconcile() {
        if (scenario === "check-stopped") throw new Error("the read failed");
        if (scenario === "sending" || scenario === "unconfirmed") return recorded!;
        recorded = buildSendRecord("confirmed", {
          everDispatched: true,
          transactionHash: `0x${"5a".repeat(32)}`,
        });
        return recorded;
      },
      async cancel() {
        recorded = buildSendRecord("cancelled", {
          recipient: recorded?.recipient_address,
          amountAtomic: recorded?.amount_atomic,
        });
        return recorded;
      },
    },
    async openWallet() {
      return {
        async restoreAuthorization() {
          return authorized;
        },
        async approveRecorded() {
          return new Promise(() => {});
        },
        dispose() {},
      };
    },
    async reauthorize() {
      authorized = true;
      return true;
    },
    reload: onReload,
    ...(hostedAnswer
      ? {
          hosted: {
            open: async (_signal: AbortSignal, asking?: () => void) => {
              asking?.();
              return hostedAnswer;
            },
            asked: () => null,
            putAway() {},
            async history() {},
          },
        }
      : {}),
  };
}
