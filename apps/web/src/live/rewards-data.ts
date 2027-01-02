import { CommunityRequestError, get, post } from "./api.ts";
import { earlyMemberAnswer } from "./early-read.ts";
import type { RewardCloseReadinessV1 } from "../wallet/contracts.ts";
import type {
  WalletSendAdapterV1,
  WalletSendIntentV1,
  WalletSendQuoteV1,
} from "../wallet/contracts.ts";
import {
  validateSendIntent,
  validateSendQuote,
} from "../wallet/quoted-send.ts";
import type {
  RewardCredit,
  RewardCreditList,
  RewardWalletView,
  RewardWinnerView,
  ClaimOutcome,
  VerificationIntent,
  RewardOffer,
  RewardPayment,
} from "../../../../packages/rewards/contracts.ts";

export interface RewardOperatorView {
  offers: RewardOffer[];
  payments: RewardPayment[];
  ready: {
    account_id: string;
    wallet: string;
    credit_id: string;
    amount_atomic: string;
  }[];
  /** Where the ready claims behind these start. */
  readyNext?: string | null;
  inventory: {
    received_atomic: string;
    reserved_atomic: string;
    paid_atomic: string;
    cost_atomic: string;
  };
  payoutWallet: string;
  liabilities: {
    total: string;
    unclaimed: string;
    held: string;
    accepted: string;
  };
  practiceOnly: boolean;
  funding: {
    funding_id: string;
    kind: string;
    amount_atomic: string;
    transaction_hash: string;
    log_index: number;
  }[];
  decimals: number;
  token: string;
  chainId: 6343;
  simulatedWinnings: boolean;
  rehearsal?:
    | import("../../../../packages/rewards/contracts.ts").RewardRehearsalTerms
    | null;
  /** The newest songs. The ones behind them start after `songsEnd`. */
  songs: { songKey: string; title: string }[];
  songsEnd?: string | null;
  unmatched: import("../../../../packages/rewards/contracts.ts").ConfirmedTransfer[];
  observedBalanceAtomic: string | null;
  closeReadiness?: RewardCloseReadinessV1;
  /** Present only when the service holds and sends the shared drawing. */
  managedDrawings?: true;
  /** Present only while the profile runs the test drawing, which takes no conversions. */
  mode?: "quicknet-6343";
}
import {
  assertRewardCreditOwner,
  rewardAccountId,
  RewardScopeError,
  assertRewardReadCurrent,
  type RewardReadLifetime,
} from "../wallet/private-reward-scope.ts";

const BUSY_TRIES = 5;
/** Others were writing. Both requests may be sent again: a claim was not saved,
 * and counts once. A scan may be saved without its session at Very; it then comes
 * back as "opening" until it runs out, 30 seconds after it was asked for. */
async function whileBusy<T>(send: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await send();
    } catch (error) {
      if (
        tries === BUSY_TRIES ||
        !(error instanceof CommunityRequestError) ||
        error.code !== "reward_program_busy"
      )
        throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 1000));
  }
}

export function rewardsData(csrf: string) {
  const limit = 100;
  async function creditPage(
    accountId: string,
    cursor: string,
    lifetime?: RewardReadLifetime,
    fresh = false,
  ) {
    assertRewardReadCurrent(lifetime);
    const path: string = `/api/rewards/credits?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const early = fresh ? undefined : earlyMemberAnswer<RewardCreditList & { accountId?: unknown }>(
      path, csrf, (answer) => answer.accountId === accountId, lifetime?.signal,
    );
    const value: RewardCreditList & { accountId?: unknown } = (early && (await early)) ?? await get<
      RewardCreditList & { accountId?: unknown }
    >(
      path,
      {
        signal: lifetime?.signal,
        headers: {
          "x-csrf-token": csrf,
          "x-pirate-reward-owner": accountId,
        },
      },
    );
    assertRewardReadCurrent(lifetime);
    if (
      !value ||
      typeof value !== "object" ||
      value.object !== "reward_credit_list" ||
      rewardAccountId(value.accountId) !== accountId ||
      !Array.isArray(value.items)
    )
      throw new RewardScopeError();
    // A continuation means the service already saw another row.
    if (value.items.length > limit || (cursor && !value.items.length))
      throw Error("Couldn’t load the rewards.");
    assertRewardCreditOwner(value.items, accountId);
    // The store orders ASCII credit IDs strictly after the last row.
    for (const item of value.items) {
      const id = item.credit_id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(id))
        throw Error("Couldn’t load the rewards.");
      if (id <= cursor)
        throw Error("This changed. Refresh to check again.");
      cursor = id;
    }
    if (value.next_cursor !== null && (!value.items.length || value.next_cursor !== cursor))
      throw Error("Couldn’t load the rewards.");
    return value;
  }
  return {
    async wallet(lifetime?: RewardReadLifetime, fresh = false) {
      assertRewardReadCurrent(lifetime);
      const early = fresh ? undefined : earlyMemberAnswer<RewardWalletView>(
        "/api/rewards/wallet", csrf,
        (answer, member) => typeof answer.address === "string" && typeof member.mossAddress === "string" &&
          answer.address.toLowerCase() === member.mossAddress.toLowerCase(),
        lifetime?.signal,
      );
      const value = (early && (await early)) ?? await get<RewardWalletView>("/api/rewards/wallet", {
        headers: { "x-csrf-token": csrf },
        signal: lifetime?.signal,
      });
      assertRewardReadCurrent(lifetime);
      return value;
    },
    async credits(expectedAccountId?: string, lifetime?: RewardReadLifetime) {
      const accountId = rewardAccountId(expectedAccountId);
      const items: RewardCredit[] = [];
      let cursor = "";
      for (;;) {
        const page = await creditPage(accountId, cursor, lifetime);
        items.push(...page.items);
        if (page.next_cursor === null) return items;
        cursor = page.next_cursor;
      }
    },
    async claimRead(
      owner: string,
      lifetime: RewardReadLifetime,
      id: string,
      previous: RewardCredit[],
      answered: <T>(request: Promise<T>) => Promise<T>,
    ) {
      // IDs are ordered. Seek just before the prize in a long history, but
      // follow validated continuations if newer rows have filled the gap.
      const accountId = rewardAccountId(owner);
      const index = previous.findIndex((row) => row.credit_id === id);
      const after = index >= limit ? previous[index - 1]!.credit_id : "";
      let cursor = after;
      const items: RewardCredit[] = [];
      for (;;) {
        const page = await answered(creditPage(accountId, cursor, lifetime, true));
        items.push(...page.items);
        if (page.next_cursor === null || page.next_cursor >= id)
          return { items, complete: !after && page.next_cursor === null };
        cursor = page.next_cursor;
      }
    },
    claim: (id: string) =>
      whileBusy(() =>
        post<{ outcome: ClaimOutcome; credit: RewardCredit }>(
          `/api/rewards/credits/${encodeURIComponent(id)}/claim`,
          {},
          csrf,
        ),
      ),
    intent: (signal?: AbortSignal) =>
      whileBusy(() =>
        post<VerificationIntent>(
          "/api/rewards/claim-verification-intents",
          {},
          csrf,
          undefined,
          undefined,
          signal,
        ),
      ),
    poll: (id: string) =>
      post<VerificationIntent>(
        `/api/rewards/verification-intents/${encodeURIComponent(id)}/complete`,
        {},
        csrf,
      ),
    operator: () =>
      get<RewardOperatorView>("/api/operator/rewards", { timeoutMs: 15000 }),
    operation: <T>(path: string, body: unknown, signal?: AbortSignal) =>
      post<T>(`/api/operator/rewards${path}`, body, csrf, undefined, undefined, signal),
  };
}
// An adapter without pagination can still supply its full credit list.
type Adapter = ReturnType<typeof rewardsData>;
export type RewardsData = Omit<Adapter, "claimRead"> & { claimRead?: Adapter["claimRead"] };

const drawingPhases = ["idle", "opening", "open", "sealing", "sealed",
  "settled", "missed", "blocked"] as const;
const drawingSteps = ["open", "close", "recover", "settle", "wait"] as const;
const drawingReasons = ["seal_on_chain"] as const;
/** The current service-held drawing. Every time is in Unix milliseconds. */
export interface DrawingStatus {
  gas?: { address: string; remaining: number | null };
  phase: (typeof drawingPhases)[number];
  reason?: (typeof drawingReasons)[number];
  offerId?: string;
  songKey?: string;
  opensAt?: number;
  cutoffAt?: number;
  /** The seal must be on chain before this time. */
  sealBeforeMs?: number;
  next: (typeof drawingSteps)[number];
  retryAfterMs?: number;
}
export type DrawingAction =
  | {
      action: "open";
      offerId: string;
      songKey: string;
      opensAt: number;
      cutoffAt: number;
    }
  | { action: "close" | "recover" | "settle"; offerId: string };

/** Keeps only the public fields, and refuses a reply that cannot name its drawing. */
function drawingStatus(value: DrawingStatus): DrawingStatus {
  const text = (x: unknown) => x === undefined || (typeof x === "string" && !!x);
  const count = (x: unknown) =>
    x === undefined || (Number.isSafeInteger(x) && (x as number) >= 0);
  const { phase, reason, offerId, songKey, opensAt, cutoffAt, sealBeforeMs, next, retryAfterMs } =
    value ?? {};
  const gas = value?.gas;
  const active = ["opening", "open", "sealing"].includes(phase);
  if (
    !drawingPhases.includes(phase) ||
    (reason !== undefined && !drawingReasons.includes(reason)) ||
    (gas !== undefined &&
      (!gas || typeof gas.address !== "string" || !/^0x[0-9a-f]{40}$/.test(gas.address) ||
        /^0x0{40}$/.test(gas.address) || gas.remaining === undefined ||
        (gas.remaining !== null && !count(gas.remaining)))) ||
    !drawingSteps.includes(next) ||
    ![offerId, songKey].every(text) ||
    ![opensAt, cutoffAt, sealBeforeMs, retryAfterMs].every(count) ||
    (phase !== "idle" && !offerId && !(phase === "blocked" && next === "wait")) ||
    (active &&
      (!songKey || opensAt === undefined || cutoffAt === undefined ||
        sealBeforeMs === undefined || opensAt >= cutoffAt || cutoffAt >= sealBeforeMs))
  )
    throw Error("Couldn’t load the drawing.");
  return {
    phase, ...(reason ? { reason } : {}), offerId, songKey, opensAt, cutoffAt, sealBeforeMs, next, retryAfterMs,
    ...(gas && { gas: { address: gas.address, remaining: gas.remaining } }),
  };
}
export const olderRewardSongs = (after: string) =>
  get<{ songs: RewardOperatorView["songs"]; next: string | null }>(
    `/api/operator/rewards/songs?after=${encodeURIComponent(after)}`,
    { timeoutMs: 20000 },
  );
export const moreReadyRewards = (after: string) =>
  get<{ ready: RewardOperatorView["ready"]; next: string | null }>(
    `/api/operator/rewards/ready?after=${encodeURIComponent(after)}`,
    { timeoutMs: 15000 },
  );
/** Who won, newest drawing first. A long drawing goes on in the next page. */
export interface RewardWinnersPage {
  token: string;
  decimals: number;
  drawings: {
    offerId: string;
    songTitle: string | null;
    drawnAt: number;
    winners: RewardWinnerView[];
  }[];
  next: string | null;
}
export const rewardWinners = (after?: string) =>
  get<RewardWinnersPage>(
    `/api/operator/rewards/winners${after ? `?after=${encodeURIComponent(after)}` : ""}`,
    { timeoutMs: 15000 },
  );
export function drawingsData(csrf: string) {
  const path = "/api/operator/rewards/drawings";
  return {
    current: async () =>
      drawingStatus(await get<DrawingStatus>(path, { timeoutMs: 15000 })),
    act: async (body: DrawingAction) =>
      drawingStatus(await post<DrawingStatus>(path, body, csrf, undefined, 60000)),
  };
}
export type DrawingsData = ReturnType<typeof drawingsData>;

/** Mount only after lane 7's authenticated guarded-send capability is available. */
export function walletSendData(csrf: string): WalletSendAdapterV1 {
  const path = (id: string) => `/api/rewards/sends/${encodeURIComponent(id)}`;
  const write = <T>(route: string, body: unknown, key: string) =>
    post<T>(route, body, csrf, { "idempotency-key": key });
  return {
    schema: "pirate.wallet-send-adapter/1",
    async current(view) {
      const next = await get<WalletSendIntentV1 | null>(
        "/api/rewards/sends/current",
      );
      return next ? validateSendIntent(view, next) : null;
    },
    async quote(view, request) {
      return validateSendQuote(
        view,
        await post<WalletSendQuoteV1>(
          "/api/rewards/send-quotes",
          request,
          csrf,
        ),
      );
    },
    prepare: (quote) =>
      write<WalletSendIntentV1>(
        "/api/rewards/sends",
        { quoteId: quote.quoteId },
        quote.quoteId,
      ),
    begin: (id, attemptId, action = "pay") =>
      write<WalletSendIntentV1>(
        `${path(id)}/dispatch`,
        { action, attemptId },
        attemptId,
      ),
    outcome: (id, attemptId, result) =>
      write<WalletSendIntentV1>(
        `${path(id)}/outcome`,
        { attemptId, ...result },
        attemptId,
      ),
    reconcile: (id) =>
      post<WalletSendIntentV1>(`${path(id)}/reconcile`, {}, csrf),
    cancel: (id) => write<WalletSendIntentV1>(`${path(id)}/cancel`, {}, id),
  };
}
