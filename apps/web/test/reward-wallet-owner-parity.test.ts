// Queued for the coordinator; this lane must not execute tests or other gates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { walletPortfolioView } from "../src/wallet/wallet-portfolio-view.ts";
import {
  activityViews,
  claimCard,
  claimStep,
} from "../src/wallet/established/winnings-model.ts";
import { buildWalletHubView } from "../src/wallet/established/wallet-hub-view-model.ts";
import { buildWalletReceiveSheetView } from "../src/wallet/established/wallet-receive-sheet-view-model.ts";
import {
  mossSponsoredSendDependencies,
  sendRecord,
} from "../src/wallet/moss-sponsored-send.ts";
import { rewardWalletIdentity } from "../src/wallet/hosted-send.ts";
import type {
  RewardCredit,
  RewardWalletView,
} from "../../../packages/rewards/contracts.ts";
import { PAY_ONCE } from "../../../packages/rewards/pay-once.ts";
import type { RewardMoss } from "../src/live/reward-wallet.ts";
import type { WalletSendAdapterV1 } from "../src/wallet/contracts.ts";
import {
  sourceIntent,
  sourceQuote,
  sourceWalletView,
  sourceSender,
  sourceToken,
} from "./reward-wallet-owner-flow-doubles.ts";

const closedCredit: RewardCredit = {
  credit_id: "credit_closed_001",
  offer_id: "offer_closed_001",
  account_id: "11111111-1111-4111-8111-111111111111",
  chain_id: 6343,
  token_address: sourceToken,
  token_decimals: 18,
  amount_atomic: "30000000000000000",
  paid_atomic: "30000000000000000",
  payment_id: "payment_closed_001",
  claim: { status: "accepted", payout_status: "confirmed" },
};
test("coordinator's fully paid 0.03 credit is earned, pending zero and never claimable again", () => {
  const view = {
    ...sourceWalletView,
    accountId: "11111111-1111-4111-8111-111111111111",
    balanceAtomic: "23204550198600016",
  };
  const port = walletPortfolioView(view, [closedCredit]);
  assert.equal(port.summary.earned, "30000000000000000");
  assert.equal(port.summary.pending, "0");
  assert.equal(port.summary.claimable, "0");
  assert.equal(port.balance, "$0.023204550198600016");
  const paid = { ...closedCredit, song_title: "Harbor Lights", won_at: Date.UTC(2026, 9, 9, 12) };
  const [row] = activityViews([paid]);
  assert.deepEqual([row!.state, row!.name, row!.end], ["paid", "Harbor Lights", "+$0.03"]);
  assert.equal(claimCard([paid]), null);
  assert.equal(port.sections.length, 1);
  assert.equal(port.sections[0].chainId, "megaeth");
  // Classified operator outgoing cost is not a learner gas charge or a balance adjustment.
  assert.equal(view.balanceAtomic, "23204550198600016");
});
test("unavailable balance stays unknown; exact sub-cent assets and source Receive model keep their own real identity", () => {
  const unavailable = walletPortfolioView(
    { ...sourceWalletView, balanceAtomic: null },
    [],
  );
  assert.equal(unavailable.balance, null);
  assert.equal(unavailable.sections[0].tokens[0].balance, "Unavailable");
  const port = walletPortfolioView(
    { ...sourceWalletView, balanceAtomic: "1" },
    [],
    { address: "0x" + "22".repeat(20), displayName: "Another account" },
  );
  assert.equal(port.wallet.address, sourceSender);
  assert.notEqual(port.wallet.displayName, "Another account");
  assert.equal(port.balance, "$0.000000000000000001");
  const receive = buildWalletReceiveSheetView({
    chainSections: port.sections,
    walletAddress: port.wallet.address,
    open: true,
    onOpenChange() {},
  });
  assert.equal(receive.addressLabel, sourceSender);
  assert.equal(receive.selectedChainId, "megaeth");
  assert.equal(
    buildWalletHubView({
      chainSections: port.sections,
      walletAddress: sourceSender,
      totalBalanceUsd: port.balance,
    }).totalBalanceLabel,
    port.balance,
  );
  assert.equal(claimStep("subject_conflict").kind, "unavailable");
  assert.equal(claimStep("expired").kind, "unavailable");
  // A prize that lapsed stays in Activity, without a plus and without a claim.
  const expiredCredit: RewardCredit = {
    ...closedCredit,
    credit_id: "credit_expired_001",
    paid_atomic: "0",
    payment_id: null,
    claim: { status: "expired", payout_status: "awaiting_payment" },
  };
  assert.equal(claimCard([expiredCredit]), null);
  assert.deepEqual(
    activityViews([expiredCredit, closedCredit]).map(({ name, line, end }) => [name, line, end]),
    [["Prize", "Expired", "$0.03"], ["Prize", "", "+$0.03"]],
  );
});
test("hosted MOSS is disjoint token-only navigation, with no guarded quote/prepare, fabricated record or standing permission", async () => {
  const requests: unknown[] = [];
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sourceSender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async () => ({ address: sourceSender, network: "testnet" }),
    open: async () => {},
    callContract: async () => {
      throw Error("unexpected guard call");
    },
    send: async (request) => {
      requests.push(request);
      return { status: "cancelled" };
    },
  };
  const dependencies = mossSponsoredSendDependencies({
    view: () => sourceWalletView,
    loadMoss: async () => moss,
  });
  assert.equal(
    await dependencies.data.read(rewardWalletIdentity(sourceWalletView)),
    null,
  );
  assert.equal(
    (await dependencies.hosted!.open(new AbortController().signal)).outcome,
    "unknown",
  );
  assert.deepEqual(requests, [{ token: sourceToken }]);
  await assert.rejects(
    dependencies.data.preview("0x" + "22".repeat(20), "max"),
  );
});
test("guarded adapter refuses changed nonce before MOSS; cancellation retains frozen identity and contains no transfer", async () => {
  const intent = sourceIntent(sourceQuote());
  let calls = 0,
    changeNonce = true;
  const adapter: WalletSendAdapterV1 = {
    schema: "pirate.wallet-send-adapter/1",
    current: async () => structuredClone(intent),
    quote: async () => intent.quote,
    prepare: async () => structuredClone(intent),
    begin: async (_id, attemptId, action = "pay") => {
      const next = structuredClone(intent);
      next.payment.state = "awaiting_signature";
      next.payment.latestAttemptId = attemptId;
      next.payment.everDispatched = true;
      if (changeNonce)
        next.payment.guardNonce = ((0x5053n << 240n) | 18n).toString();
      next.payment.attempts = [
        {
          attemptId,
          action,
          outcome: "opening",
          transactionHash: null,
          createdAt: 1,
        },
      ];
      return next;
    },
    outcome: async () => structuredClone(intent),
    reconcile: async () => structuredClone(intent),
    cancel: async () => structuredClone(intent),
  };
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sourceSender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async () => ({ address: sourceSender, network: "testnet" }),
    open: async () => {},
    callContract: async (request) => {
      calls++;
      // The member's own wallet is the payer, so no call may target it.
      assert.deepEqual(request, {
        address: PAY_ONCE.address,
        data: `0xc4d252f5${BigInt(intent.payment.guardNonce).toString(16).padStart(64, "0")}`,
        silent: false,
        silentUIApproveFallback: false,
        sponsor: false,
        maxGasAllowance: 500000000000n,
      });
      return { status: "cancelled" };
    },
  };
  const dependencies = mossSponsoredSendDependencies({
    view: () => sourceWalletView,
    adapter,
    loadMoss: async () => moss,
  });
  const wallet = await dependencies.openWallet(),
    record = sendRecord(sourceWalletView, intent);
  await assert.rejects(
    wallet.approveRecorded(record, "cancel"),
    /payment changed/,
  );
  assert.equal(calls, 0);
  changeNonce = false;
  const approval = await wallet.approveRecorded(record, "cancel");
  assert.equal(approval.intent.payment.guardNonce, intent.payment.guardNonce);
  assert.equal(calls, 1);
  wallet.dispose();
  await assert.rejects(wallet.approveRecorded(record), /wallet_session_closed/);
});
test("a send that may have been opened is unknown in every tab and is not opened again", async () => {
  const quote = sourceQuote(),
    prepared = sourceIntent(quote);
  const opened = (outcome: "opening" | "unknown" | "cancelled" | null, hash: string | null = null) => {
    const next = structuredClone(prepared);
    next.payment.state = "awaiting_signature";
    next.payment.everDispatched = true;
    next.payment.latestAttemptId = "attempt_other_tab";
    next.payment.attempts = outcome === null ? [] : [{
      attemptId: "attempt_other_tab", action: "pay", outcome, transactionHash: hash, createdAt: 1,
    }];
    return next;
  };
  let saved = prepared, begins = 0, calls = 0;
  const unused = async () => { throw Error("unexpected"); };
  const adapter: WalletSendAdapterV1 = {
    schema: "pirate.wallet-send-adapter/1",
    current: async () => structuredClone(saved),
    quote: async () => quote,
    prepare: unused,
    begin: async (_id, attemptId) => {
      begins++;
      const next = opened("opening");
      next.payment.latestAttemptId = attemptId;
      next.payment.attempts.push({ ...next.payment.attempts[0]!, attemptId });
      return next;
    },
    outcome: unused,
    reconcile: unused,
    cancel: unused,
  };
  const dependencies = mossSponsoredSendDependencies({
    view: () => sourceWalletView,
    adapter,
    loadMoss: async () => ({
      status: async () => ({ status: "connected", address: sourceSender, network: "testnet" }),
      initialise: async () => {},
      connect: async () => ({ address: sourceSender, network: "testnet" }),
      open: async () => {},
      callContract: async () => { calls++; return { status: "cancelled" }; },
    }),
  });
  const reserve = () => dependencies.data.reserve(
    rewardWalletIdentity(sourceWalletView), quote.recipient, quote.amountAtomic, "operation", quote);
  const wallet = await dependencies.openWallet();
  // This tab read the send before the other one opened it.
  const early = await reserve();
  assert.equal(early.status, "reserved");
  for (const other of [opened("opening"), opened("unknown"), opened(null), opened("cancelled", "0x" + "ab".repeat(32))]) {
    saved = other;
    assert.equal((await reserve()).status, "review_required");
    await assert.rejects(wallet.approveRecorded(early), /send_may_be_open/);
  }
  assert.deepEqual([begins, calls], [0, 0]);
  // Declined without a transaction: nothing was sent, so it can be tried again.
  saved = opened("cancelled");
  assert.equal((await reserve()).status, "reserved");
  await wallet.approveRecorded(early);
  assert.deepEqual([begins, calls], [1, 1]);
});

test("an aborted hosted open, changed account or production chain never dispatches", async () => {
  let view: RewardWalletView = sourceWalletView,
    calls = 0;
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sourceSender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async () => ({ address: sourceSender, network: "testnet" }),
    open: async () => {},
    callContract: async () => {
      calls++;
    },
    send: async () => {
      calls++;
    },
  };
  const dependencies = mossSponsoredSendDependencies({
    view: () => view,
    loadMoss: async () => moss,
  });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(dependencies.hosted!.open(abort.signal));
  view = { ...sourceWalletView, address: "0x" + "22".repeat(20) };
  await assert.rejects(dependencies.hosted!.open(new AbortController().signal));
  assert.throws(() =>
    mossSponsoredSendDependencies({
      view: () =>
        ({ ...sourceWalletView, chainId: 4326 }) as unknown as RewardWalletView,
    }),
  );
  assert.equal(calls, 0);
});

// How this page can mislead about money:
// 1. a tiny prize reads as nothing, or a sum counts what cannot be claimed now;
// 2. a prize seems to lapse that cannot, or its last week passes in silence, or
//    more time is named than is left;
// 3. a payment that is not certain has a plus, or its row says it is paid;
// 4. a drawing is missing although no prize stands for it, or is there twice.
test("the claim card counts what can be claimed now, and names the time only when it runs out", () => {
  const now = Date.UTC(2026, 11, 1, 12), day = 86_400_000;
  const prize = (id: string, amount: string, claim_by: number | null, status: RewardCredit["claim"]["status"] = "unclaimed"): RewardCredit => ({
    ...closedCredit, credit_id: id, offer_id: `offer_${id}`, song_title: "Harbor Lights", token_decimals: 6,
    amount_atomic: amount, paid_atomic: "0", payment_id: null,
    claim: { status, payout_status: "awaiting_payment", claim_by },
  });
  const card = (...credits: RewardCredit[]) => {
    const found = claimCard(credits, "en", now);
    return found && [found.amount, found.line, found.ending];
  };
  assert.deepEqual(card(prize("a", "500", null)), ["$0.0005", "Harbor Lights", false]);
  assert.deepEqual(card(prize("a", "5000000", now + 20 * day)), ["$5.00", "Harbor Lights", false]);
  assert.deepEqual(card(prize("a", "5000000", now + 20 * day), prize("b", "2000000", null),
    prize("c", "9000000", now + day, "subject_conflict"), prize("d", "9000000", null, "expired")), ["$7.00", "2 prizes", false]);
  assert.deepEqual(card(prize("a", "5000000", now + 20 * day), prize("b", "2000000", now + 3.9 * day)), ["$7.00", "3 days left", true]);
  assert.deepEqual(card(prize("a", "1", now + 1.5 * day)), ["$0.000001", "1 day left", true]);
  assert.deepEqual(card(prize("a", "1", now + 0.3 * day)), ["$0.000001", "7 hours left", true]);
  assert.deepEqual(card(prize("a", "1", now + 60_000)), ["$0.000001", "Less than an hour left", true]);
});
test("Activity has a plus for a confirmed payment only, and each drawing once", () => {
  const at = (day: number) => Date.UTC(2026, 9, day, 12);
  const credit = (id: string, day: number, claim: RewardCredit["claim"]): RewardCredit => ({
    ...closedCredit, credit_id: id, offer_id: `offer_${id}`, won_at: at(day), song_title: id, claim,
  });
  const drawing = (
    offerId: string,
    day: number,
    state: "open" | "settled" | "no_prize",
    qualified: boolean | null,
    sung?: boolean,
    takeDidNotCount?: boolean,
  ) => ({
    offerId,
    drawingId: offerId,
    cutoffAt: at(day),
    state,
    qualified,
    ...(sung === undefined ? {} : { sung }),
    ...(takeDidNotCount === undefined ? {} : { takeDidNotCount }),
  });
  const rows = activityViews([
    credit("paid", 1, { status: "accepted", payout_status: "confirmed" }),
    credit("sending", 2, { status: "accepted", payout_status: "sending" }),
    credit("waiting", 3, { status: "accepted", payout_status: "awaiting_payment" }),
    credit("unconfirmed", 4, { status: "accepted", payout_status: "unconfirmed" }),
    credit("held", 5, { status: "subject_conflict", payout_status: "awaiting_payment" }),
    credit("open", 6, { status: "unclaimed", payout_status: "awaiting_payment" }),
  ], [
    // Won: the prize stands for it, also while it waits on the card.
    drawing("offer_paid", 1, "settled", true), drawing("offer_open", 6, "settled", true),
    drawing("settled", 7, "settled", true), drawing("none", 8, "no_prize", true),
    drawing("missed", 9, "open", false), drawing("unknown", 10, "open", null, true),
    drawing("not-sung", 11, "open", null, false), drawing("running", 12, "open", true),
    drawing("cut-off", 13, "open", null, false, true),
  ]);
  assert.deepEqual(rows.map(({ id, state, end, more }) => [id, state, end, more ?? ""]), [
    ["cut-off", "notEntered", "Not entered", ""],
    ["running", "entered", "Entered", ""], ["unknown", "checking", "Checking", ""], ["missed", "notEntered", "Not entered", ""],
    ["none", "noPrize", "No prize", ""], ["settled", "entered", "Entered", ""],
    ["unconfirmed", "notConfirmed", "$0.03", "The payment may already be on its way."],
    ["waiting", "notPaid", "$0.03", "The community pays each prize by hand."],
    ["sending", "sending", "$0.03", ""], ["paid", "paid", "+$0.03", ""],
  ]);
  const arabic = activityViews([], [drawing("cut-off", 13, "open", null, false, true)], "ar");
  assert.equal(arabic[0]?.end, "غير مشارك");
});
