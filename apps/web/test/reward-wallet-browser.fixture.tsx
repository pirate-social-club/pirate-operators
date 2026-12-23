// Explicit presentation/provider simulation. These facts are not live chain, Very or MOSS evidence.
import { render } from "@solidjs/web";
import { createSignal, createMemo } from "solid-js";
import { WalletReceivePanel } from "../src/wallet/receive-panel.tsx";
import { LiveRewardOperator } from "../src/live/reward-operator.tsx";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import { RewardOfferPanel } from "../src/live/reward-offer-panel.tsx";
import { WalletSendPanel } from "../src/wallet/send-panel.tsx";
import { Show } from "solid-js";
import { WalletSponsoredSendSheet } from "../src/wallet/established/wallet-sponsored-send-sheet.tsx";
import { RewardWalletVerificationFixture } from "./reward-wallet-verification.fixture.tsx";
import {
  sourceSendFixture,
  sourceSender,
  sourceReviewStoryDependencies,
} from "./reward-wallet-owner-flow-doubles.ts";
import { rewardCloseReadiness } from "../src/wallet/close-readiness.ts";
import type {
  RewardsData,
  RewardOperatorView,
} from "../src/live/rewards-data.ts";
import type {
  RewardWalletView,
  RewardCredit,
  VerificationIntent,
} from "../../../packages/rewards/contracts.ts";
import type {
  WalletSendAdapterV1,
  WalletSendIntentV1,
  WalletSendQuoteV1,
} from "../src/wallet/contracts.ts";
import "./reward-wallet.fixture.css";

const address = `0x${"11".repeat(20)}`,
  token = `0x${"33".repeat(20)}`;
const view: RewardWalletView & { accountId: string } = {
  accountId: "11111111-1111-4111-8111-111111111111",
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
const increment = (key: string) =>
  localStorage.setItem(
    key,
    String(Number(localStorage.getItem(key) ?? "0") + 1),
  );
const credit = (): RewardCredit => ({
  credit_id: "credit_0001",
  offer_id: "offer_0001",
  account_id: "11111111-1111-4111-8111-111111111111",
  chain_id: 6343,
  token_address: token,
  token_decimals: 18,
  amount_atomic: "30000000000000000",
  paid_atomic: localStorage.getItem("fixture_paid") ? "30000000000000000" : "0",
  payment_id: null,
  claim: {
    status: localStorage.getItem("fixture_claimed") ? "accepted" : "unclaimed",
    payout_status: localStorage.getItem("fixture_paid")
      ? "confirmed"
      : localStorage.getItem("fixture_unconfirmed")
        ? "unconfirmed"
        : "awaiting_payment",
    claim_by: Number(localStorage.getItem("fixture_claim_by")) || null,
  },
});
const verification = (): VerificationIntent => ({
  intent_id: "intent_0001",
  state: localStorage.getItem("fixture_verified") ? "verified" : "pending",
  expires_at: Date.now() + 300000,
  launch_url: "https://verify.example/fixture",
});
const data: RewardsData = {
  wallet: async () => {
    // fixture_hold_wallet holds the next read open until releaseWalletRead().
    if (localStorage.getItem("fixture_hold_wallet")) {
      localStorage.removeItem("fixture_hold_wallet");
      await new Promise<void>((resolve) =>
        Object.assign(window, { releaseWalletRead: resolve }),
      );
    }
    return {
      ...view,
      balanceAtomic: localStorage.getItem("fixture_paid")
        ? "23204550198600016"
        : (localStorage.getItem("fixture_balance") ?? view.balanceAtomic),
      address: localStorage.getItem("fixture_account") ?? view.address,
    };
  },
  credits: async () => [credit()],
  claim: async () => {
    increment("fixture_claims");
    if (localStorage.getItem("fixture_verified"))
      localStorage.setItem("fixture_claimed", "true");
    return {
      outcome: localStorage.getItem("fixture_claimed")
        ? "accepted"
        : "verification_missing",
      credit: credit(),
    };
  },
  intent: async () => {
    increment("fixture_intents");
    return verification();
  },
  poll: async () => {
    if (localStorage.getItem("fixture_poll_failure"))
      throw Error("simulated offline verification");
    return verification();
  },
  operator: async () => {
    throw Error("not used");
  },
  operation: async () => {
    throw Error("not used");
  },
};
function readIntent(): WalletSendIntentV1 | null {
  return JSON.parse(localStorage.getItem("fixture_intent") ?? "null");
}
function save(intent: WalletSendIntentV1) {
  localStorage.setItem("fixture_intent", JSON.stringify(intent));
  return intent;
}
const adapter: WalletSendAdapterV1 = {
  schema: "pirate.wallet-send-adapter/1",
  current: async () => readIntent(),
  quote: async (_view, request) => {
    increment("fixture_quotes");
    localStorage.setItem("fixture_quote_request", JSON.stringify(request));
    return {
      schema: "pirate.wallet-send-quote/1",
      quoteId: "quote_0001",
      chainId: 6343,
      sender: address,
      recipient: request.recipient,
      token,
      decimals: 18,
      amountAtomic:
        request.amountAtomic === "max"
          ? "28000000000000000"
          : request.amountAtomic,
      balanceAtomic: view.balanceAtomic!,
      fee: {
        token,
        decimals: 18,
        symbol: "USDm",
        reserveAtomic: "2000000000000000",
        estimatedAtomic: "1120649801400000",
      },
      expiresAt: Date.now() + 60000,
      maxGasAllowanceWei: "500000000000",
    };
  },
  prepare: async (quote: WalletSendQuoteV1) => {
    increment("fixture_prepares");
    if (
      readIntent() &&
      !["confirmed", "cancelled"].includes(readIntent()!.payment.state)
    )
      throw Error("send already active");
    const next = save({
      schema: "pirate.wallet-send-intent/1",
      quote,
      payment: {
        paymentId: "send_0001",
        accountId: "11111111-1111-4111-8111-111111111111",
        sender: address,
        recipient: quote.recipient,
        token,
        decimals: 18,
        chainId: 6343,
        amountAtomic: quote.amountAtomic,
        creditIds: [],
        state: "prepared",
        transactionHash: null,
        preparedAt: Date.now(),
        guardNonce: ((0x5053n << 240n) | 17n).toString(),
        everDispatched: false,
        latestAttemptId: null,
        attempts: [],
      },
    });
    if (localStorage.getItem("fixture_prepare_failure"))
      throw Error("simulated lost prepare response");
    return next;
  },
  begin: async (_id, attemptId, action = "pay") => {
    increment("fixture_begins");
    const next = readIntent()!;
    next.payment.state = "awaiting_signature";
    next.payment.everDispatched = true;
    next.payment.latestAttemptId = attemptId;
    next.payment.attempts.push({
      attemptId,
      action,
      outcome: "opening",
      transactionHash: null,
      createdAt: Date.now(),
    });
    return save(next);
  },
  outcome: async (_id, _attempt, result) => {
    const next = readIntent()!;
    if (localStorage.getItem("fixture_declined")) {
      next.payment.state = "review_required";
      next.payment.attempts.at(-1)!.outcome = "cancelled";
      return save(next);
    }
    next.payment.state = "submitted";
    next.payment.transactionHash = result.hash ?? null;
    return save(next);
  },
  reconcile: async () => {
    increment("fixture_reconciles");
    const next = readIntent()!;
    if (!localStorage.getItem("fixture_settled")) return next;
    next.payment.state = "confirmed";
    return save(next);
  },
  cancel: async () => {
    const next = readIntent()!;
    if (next.payment.everDispatched)
      throw Error("cannot release dispatched send");
    next.payment.state = "cancelled";
    return save(next);
  },
};
function OperatorFixture(props: { stalled?: boolean }) {
  const cutoffAt = 1000000;
  const offer = {
    offerId: "offer_0001",
    drawingId: "1",
    songKey: token,
    cutoffAt,
    opensAt: 1,
    purchaseHash: token,
    ticketIds: ["1"],
    evidenceMode: "live-testnet" as const,
    state: "open" as const,
    entries: null,
    winningsUsdcAtomic: null,
    payoutAtomic: null,
    remainderAtomic: null,
  };
  const [confirmed, setConfirmed] = createSignal(!!props.stalled);
  window.addEventListener("fixture-confirm", () => setConfirmed(true));
  const current = createMemo(
    () =>
      ({
        offers: [offer],
        songs: [],
        payments: [],
        ready: [],
        funding: [],
        unmatched: [],
        inventory: {
          received_atomic: "0",
          reserved_atomic: "0",
          paid_atomic: localStorage.getItem("fixture_paid")
            ? "30000000000000000"
            : "0",
          cost_atomic: "0",
        },
        liabilities: { total: "0", unclaimed: "0", held: "0", accepted: "0" },
        payoutWallet: address,
        observedBalanceAtomic: "0",
        decimals: 18,
        token,
        chainId: 6343,
        simulatedWinnings: false,
        practiceOnly: true,
        closeReadiness: rewardCloseReadiness(
          [offer],
          Date.now(),
          confirmed() ? cutoffAt : cutoffAt - 1,
        ),
      }) as unknown as RewardOperatorView,
  );
  let reads = 0;
  if (props.stalled)
    return (
      <LiveRewardOperator
        csrf="fixture"
        onExit={() => {}}
        data={{
          ...data,
          operator: async () => {
            increment("fixture_operator_reads");
            if (reads++ === 0) return current();
            return new Promise<RewardOperatorView>(() => {});
          },
        }}
      />
    );
  return (
    <RewardOfferPanel
      view={current()}
      data={data}
      busy={false}
      run={async () => {
        increment("fixture_closes");
      }}
    />
  );
}
function ReceiveSwitchFixture() {
  const [wallet, setWallet] = createSignal(view);
  window.addEventListener("fixture-account-switch", () =>
    setWallet({ ...view, address: "0x" + "22".repeat(20) }),
  );
  return <WalletReceivePanel view={wallet()} onClose={() => {}} />;
}
function SourceFlowFixture() {
  const scenario = new URL(location.href).searchParams.get("case");
  const fixture = sourceSendFixture({
    reserveFails: scenario === "reserve-lost",
    submitFails: scenario === "submit-lost",
    changed: scenario === "changed",
    wrongChain: scenario === "wrong-chain",
    restoreAllowed: scenario !== "authorization",
    suspendRestore: scenario === "deferred",
  });
  const [shown, setShown] = createSignal(true);
  Object.assign(window, {
    walletSourceSnapshot: () => ({ ...fixture.calls }),
    unmountOwnerFixture: () => setShown(false),
    reopenOwnerFixture: () => setShown(true),
    releaseOwnerRestore: fixture.releaseRestore,
  });
  return (
    <Show when={shown()}>
      <WalletSponsoredSendSheet
        accountId={sourceSender}
        personaId={fixture.identity}
        walletAddress={sourceSender}
        dependencies={
          scenario === "review-story"
            ? sourceReviewStoryDependencies()
            : fixture.dependencies
        }
        onClose={() => {
          fixture.calls.close++;
          setShown(false);
        }}
        onConfirmed={() => {
          fixture.calls.confirmed++;
        }}
      />
    </Show>
  );
}
const mode = new URL(location.href).searchParams.get("fixture");
render(
  () =>
    mode === "verification-race" ? (
      <RewardWalletVerificationFixture />
    ) : mode === "source-flow" ? (
      <SourceFlowFixture />
    ) : mode === "receive-switch" ? (
      <ReceiveSwitchFixture />
    ) : mode === "operator-stall" ? (
      <OperatorFixture stalled />
    ) : mode === "operator" ? (
      <OperatorFixture />
    ) : mode === "quoted" ? (
      <WalletSendPanel view={view} adapter={adapter} onClose={() => {}} />
    ) : (
      <div class="p-5">
        <LiveRewardWallet csrf="fixture-only" onExit={() => {}} data={data} />
      </div>
    ),
  document.getElementById("app")!,
);
