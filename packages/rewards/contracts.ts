/** Owned pilot API: public learning results remain separate from private reward obligations. */
export interface RewardsProfile {
  schema: "pirate.manual-rewards/1";
  programId: string;
  mode: "simulated" | "live-testnet" | "quicknet-6343";
  quicknet?: import("./quicknet.ts").GroupPolicy;
  chainId: 6343;
  token: string;
  decimals: number;
  operatorWallet: string;
  payoutWallet: string;
  /** Opt-in for a new Quicknet program: the service-held sender of its draw
   * anchors. Never the sign-in or payout wallet. Absent, the operator sends. */
  drawingWallet?: string;
  ticketWallet: string;
  veryAppId: string;
  rpcUrl: string;
  resultSourceHash: string;
  /** One explicitly declared mock drawing; all other offers retain real provider evidence. */
  rehearsal?: RewardRehearsal;
  /**
   * Retired rehearsals, oldest first, each with its original terms. A rollover
   * appends the current rehearsal here and names a new one; nothing else changes.
   */
  rehearsalHistory?: RewardRehearsal[];
}
export interface RewardRehearsal {
  schema: "pirate.reward-rehearsal/1";
  offerId: string;
  prizeUsdcAtomic: string;
}
export interface RewardRehearsalTerms extends RewardRehearsal {
  drawingId: string;
  purchaseHash: string;
  ticketIds: string[];
}
export interface RewardPrincipal {
  accountId: string;
  wallet: string;
}
export type ClaimOutcome =
  | "accepted"
  | "verification_missing"
  | "verification_stale"
  | "subject_conflict"
  | "expired";
export type PaymentState =
  | "prepared"
  | "awaiting_signature"
  | "submitted"
  | "confirmed"
  | "review_required"
  | "cancelled";
export interface RewardCredit {
  credit_id: string;
  offer_id: string;
  account_id: string;
  chain_id: 6343;
  token_address: string;
  token_decimals: number;
  amount_atomic: string;
  paid_atomic: string;
  song_key?: string;
  /** Null when the song is no longer shown, or cannot be read just now. */
  song_title?: string | null;
  /** The end of the drawing that was won. */
  won_at?: number;
  claim: {
    status: "unclaimed" | "accepted" | "subject_conflict" | "expired";
    /** `unconfirmed`: opened in a wallet, and nobody can say yet how it ended. */
    payout_status: "awaiting_payment" | "sending" | "unconfirmed" | "confirmed";
    /** When a prize that is not claimed, or is on hold, lapses. */
    claim_by?: number | null;
  };
  payment_id: string | null;
}
export interface RewardCreditList {
  object: "reward_credit_list";
  items: RewardCredit[];
  next_cursor: string | null;
}
export interface RewardAvailableOffers {
  practiceOnly: true;
  offers: {
    offerId: string;
    postId: string | null;
    drawingId: string;
    opensAt: number;
    cutoffAt: number;
    ticketCount: number;
    mode?: "quicknet-6343";
    /** How likely the song is to win this draw. */
    chance?: { numerator: string; denominator: string };
  }[];
}
export interface RewardWalletView {
  schema: "pirate.learner-wallet/1";
  address: string;
  chainId: 6343;
  token: string;
  decimals: number;
  balanceAtomic: string | null;
  operator: boolean;
  practiceOnly: boolean;
  drawings: {
    offerId: string;
    drawingId: string;
    cutoffAt: number;
    state: RewardOffer["state"];
    qualified: boolean | null;
    /** While `qualified` is null: whether this member sang the song in time,
     * as far as is known. Absent where something else than singing counts. */
    sung?: boolean;
    /** While `qualified` is null and `sung` is false: whether this member has
     * an in-window take that cannot enter (cut off or without scored lines). */
    takeDidNotCount?: boolean;
  }[];
}
export interface RewardPayment {
  paymentId: string;
  accountId: string;
  sender: string;
  recipient: string;
  chainId: 6343;
  token: string;
  decimals: number;
  amountAtomic: string;
  creditIds: string[];
  state: PaymentState;
  transactionHash: string | null;
  preparedAt: number;
  guardNonce: string;
  everDispatched: boolean;
  latestAttemptId: string | null;
  attempts: RewardPaymentAttempt[];
}
export interface RewardPaymentAttempt {
  attemptId: string;
  action: "pay" | "cancel";
  outcome: "opening" | "approved" | "cancelled" | "error" | "unknown";
  transactionHash: string | null;
  createdAt: number;
}
/** The one PayOnce event for a payment ID, with the token transfers of its transaction. */
export interface RewardGuardEvidence {
  chainId: 6343;
  /** The account that used the ID. For a payment it can differ from the payout account. */
  account: string;
  nonce: string;
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  logIndex: number;
  /** The PayOnce contract that emitted the event. */
  contract: string;
  /** The values in the Paid event. Null means that the event was Cancelled. */
  paid: { token: string; recipient: string; amountAtomic: string } | null;
  transfers: ConfirmedTransfer[];
}
/** An exact canonical transfer; a transaction hash alone is never a payment. */
export interface ConfirmedTransfer {
  chainId: number;
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  logIndex: number;
  sender: string;
  recipient: string;
  token: string;
  amountAtomic: string;
  /** Set when PayOnce made this transfer: it is a prize payment, whoever still knows it. */
  payOnce?: true;
}
export interface RewardOfferInput {
  offerId: string;
  drawingId: string;
  songKey: string;
  cutoffAt: number;
  purchaseHash: string;
  ticketIds: string[];
  opensAt: number;
  /**
   * Hashes of the result sources this offer accepts, fixed at attachment
   * before its window opens. Absent only on offers attached before source
   * succession, which accept the profile's original source alone.
   */
  resultSources?: string[];
}
export interface QualificationEntry {
  accountId: string;
  wallet: string;
  evidenceHash: string;
  completedAt: number;
}
export interface RewardOffer extends RewardOfferInput {
  evidenceMode: RewardsProfile["mode"];
  state: "open" | "closed" | "settled" | "no_prize";
  entries: QualificationEntry[] | null;
  winningsUsdcAtomic: string | null;
  payoutAtomic: string | null;
  remainderAtomic: string | null;
  settledAt?: number | null;
}
export interface VerificationIntent {
  intent_id: string;
  state: "opening" | "pending" | "verified" | "subject_conflict" | "expired";
  expires_at: number;
  launch_url: string | null;
}
/** Public shape only: keep client contracts independent of the Worker store. */
export interface RewardClosureEvidence {
  chainId: 6343;
  cutoffNumber: string;
  cutoffHash: string;
  cutoffTimestampSeconds: string;
  sources: { sourceHash: string; policyEvidenceHash: string }[];
}
/** Provider ports must validate original chain/proof evidence before returning these values. */
export interface RewardSources {
  readonly quicknet?: import("./quicknet.ts").GroupSource;
  readonly mode: RewardsProfile["mode"];
  /**
   * Live result sources, in append order, and the one the community currently
   * publishes to. A new offer must pin a subset that includes the current one.
   * Absent for sources that read no public results.
   */
  readonly resultSources?: {
    accepted: readonly string[];
    current: string;
    /** Categorical admissions can require an explicit pin on the new offer. */
    defaults?: readonly string[];
  };
  purchase(
    offer: RewardOfferInput,
    profile: RewardsProfile,
  ): Promise<{ receiptHash: string; mode: RewardsProfile["mode"] }>;
  qualifiers(offer: RewardOfferInput): Promise<QualificationEntry[]>;
  /** The longest a new offer may stay open, in milliseconds, or undefined when
   * its results are not read block by block. Offers already open are not asked. */
  longestWindow?(offer: RewardOfferInput): Promise<number | undefined>;
  /** Opted in at attachment. Closed entries and this evidence share a transaction. */
  closure?: {
    requires(offer: RewardOfferInput): boolean;
    admit?(offer: RewardOfferInput): Promise<void>;
    scan(
      offer: RewardOfferInput,
      inputHash: string,
    ): Promise<{
      entries: QualificationEntry[];
      // Only candidates authenticated against the retained capture can bypass
      // the mutable current-credential lookup used by older result sources.
      captured: ReadonlySet<string>;
      evidence: RewardClosureEvidence;
    }>;
    verify(
      offer: RewardOfferInput,
      evidence: RewardClosureEvidence,
    ): Promise<void>;
  };
  winnings(
    offer: RewardOfferInput,
    profile: RewardsProfile,
    claimHash?: string,
  ): Promise<{
    usdcAtomic: string;
    receiptHash: string;
    transactionHash?: string;
    blockHash?: string;
    blockNumber?: string;
    mode: RewardsProfile["mode"];
  }>;
}
/** What a payment pays. Its token is always the program's token. */
export type RewardPaymentTerms = { recipient: string; amountAtomic: string };
export interface RewardChain {
  /**
   * Null means the payment ID is unused at the safe block, not that an open request cannot still land.
   * With terms, a payment of the same ID, recipient and amount from any other account counts as paid.
   * Without them only the payout account is read: use that for an ID that was never sent.
   */
  guard(
    profile: RewardsProfile,
    nonce: string,
    minimumBlock: string,
    terms: RewardPaymentTerms | null,
  ): Promise<RewardGuardEvidence | null>;
  balanceAt?(profile: RewardsProfile, owner: string, block: string): Promise<string>;
  balance(profile: RewardsProfile, owner: string): Promise<string>;
  position(profile: RewardsProfile): Promise<string>;
  confirmedPosition(profile: RewardsProfile): Promise<string>;
  transfer(
    profile: RewardsProfile,
    hash: string,
    /** Without a log index, two equal transfers in one transaction are refused. */
    expected: {
      sender: string;
      recipient: string;
      amountAtomic: string;
      logIndex?: number;
    },
  ): Promise<ConfirmedTransfer | null>;
  /** Confirmed incoming transfers only, never a client assertion about a reserve balance. */
  incoming(
    profile: RewardsProfile,
    hash: string,
    logIndex: number,
  ): Promise<ConfirmedTransfer>;
  outgoing(
    profile: RewardsProfile,
    fromBlock: string,
    toBlock: string,
  ): Promise<ConfirmedTransfer[]>;
}
export interface RewardVerificationProvider {
  /** Optional preflight check that refuses known missing configuration before creating or returning an intent. */
  assertConfigured?(): void;
  open(
    appId: string,
    scope: string,
    challenge: string,
    key: Uint8Array,
    expiresAt: number,
  ): Promise<{ id: string; launchUrl: string }>;
  /** Must perform hosted cryptographic verification and all pinned scope/challenge checks. */
  subject(
    id: string,
    key: Uint8Array,
    scope: string,
    challenge: string,
    expiresAt: number,
  ): Promise<string | null>;
}
/** One winner as the wallet that pays sees them. */
export interface RewardWinnerView {
  id: string;
  /** The name of their profile, or null. */
  name: string | null;
  /** Their own address, shortened: enough to find their ready claim. */
  wallet: string;
  amountAtomic: string;
  /** "finish": in a payment that is set up and not on its way. It holds up all others. */
  state: "unclaimed" | "ready" | "finish" | "paying" | "paid" | "expired";
  /** When the time to claim ends or ended, while nothing was claimed. */
  claimBy: number | null;
}
