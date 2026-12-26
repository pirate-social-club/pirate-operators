import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import type { Setup } from "../../packages/community-coin/coin.ts";
import { dayOf as coinDayOf } from "../../packages/community-coin/days.ts";
import type { CoinNetworkName } from "../../packages/community-coin/network.ts";
import type { createCoinDeliveryController } from "./community-coin-delivery.ts";
import {
  classifyCoinError,
  isCoinNetworkUnavailable,
  liveCoinSummaryOf,
  type CoinFundsResult,
  type CoinOrderWaitOptions,
  type CoinOwnerChainView,
  type CoinReturnedLaunchFound,
  type CoinReturnMarkerState,
  type CommunityCoinOwnerPort,
  type Web2CoinView,
} from "./community-coin-port.ts";
import type {
  CoinEnqueueOptions,
  CoinQueueAssertFresh,
} from "./community-coin-service.ts";
import { COIN_MAX_FUTURE_SKEW_SECONDS } from "./community-coin-site-handlers.ts";
import type { CoinSiteSession } from "./community-coin-site-handlers.ts";
import type { CoinSkippedInput } from "./community-coin-storage.ts";

export interface CoinReturnLaunchSnapshot {
  kind: "unchecked" | "confirmed-absent" | "key-missing" | "chain-error";
  found?: CoinReturnedLaunchFound;
}

export interface CoinOwnerHandlersInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  clock: () => number;
  resolveOwner?: () => Promise<Address | null> | Address | null;
  enqueue: <T>(
    fn: (assertFresh: CoinQueueAssertFresh) => Promise<T>,
    options?: CoinEnqueueOptions,
  ) => Promise<T>;
  existingSession: () => Promise<CoinSiteSession | null>;
  ensureSession: (mayWrite?: () => void) => Promise<CoinSiteSession>;
  delivery: ReturnType<typeof createCoinDeliveryController>;
  readReturnMarker?: () => Promise<CoinReturnMarkerState>;
  readReturnLaunchState?: () => CoinReturnLaunchSnapshot;
  checkReturnedLaunch?: (force?: boolean) => Promise<CoinReturnLaunchSnapshot>;
  assertReturnCreationAllowed?: (mayWrite?: () => void) => Promise<void>;
  estimateWithoutStorage?: (
    dollars: number,
    perDay: number,
    streak: boolean,
  ) => Promise<{ coins: number; days: number }>;
}

const PICTURE_HASH_RE = /^[0-9a-f]{64}$/;

function hasSkippedEntry(input: CoinSkippedInput | undefined): boolean {
  if (!input) return false;
  return Boolean(
    input.name?.trim() ||
      input.symbol?.trim() ||
      input.pictureHash?.trim() ||
      input.dollars?.trim() ||
      input.perDay?.trim() ||
      input.streak !== undefined,
  );
}

function waitOpts(
  opts?: CoinOrderWaitOptions,
  defaultExpiry = true,
): CoinEnqueueOptions {
  return {
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
    ...(opts?.maxWaitMs !== undefined ? { maxWaitMs: opts.maxWaitMs } : {}),
    ...(defaultExpiry ? { defaultExpiry: true } : {}),
  };
}

/** In-process owner port passed from web2-service.ts to the paired Wizard. */
export function createCommunityCoinOwnerPort(
  input: CoinOwnerHandlersInputs,
): CommunityCoinOwnerPort {
  const communityId = input.communityId.toLowerCase() as Hex;

  async function resolveOwnerRequired(): Promise<Address> {
    const resolved = input.resolveOwner ? await input.resolveOwner() : null;
    if (
      !resolved ||
      !isAddress(resolved) ||
      resolved.toLowerCase() === zeroAddress
    ) {
      throw new CommunityError("coin_owner_required", 409);
    }
    return resolved.toLowerCase() as Address;
  }

  async function getMarker(): Promise<CoinReturnMarkerState> {
    if (!input.readReturnMarker) return { state: "none" };
    try {
      return await input.readReturnMarker();
    } catch {
      return { state: "unreadable", error: "coin_return_marker_unreadable" };
    }
  }

  async function readViewInternal(): Promise<Web2CoinView> {
    const [marker, deliveryHoldReason] = await Promise.all([
      getMarker(),
      input.delivery.holdReason(),
    ]);
    const deliveryHeld = deliveryHoldReason !== null;
    if (marker.state === "unreadable") {
      return {
        available: false,
        error: marker.error,
        network: input.network,
        chainId: input.chainId,
        communityId,
        status: "not-set-up",
        stepSkipped: false,
        signerAddress: null,
        ownerAddress: null,
        draft: null,
        skippedInput: null,
        coin: null,
        deliveryPaused: false,
        deliveryHeld,
        deliveryHoldReason,
        lastDelivery: null,
      };
    }
    const returned = marker.state === "returned";
    const session = await input.existingSession();
    const retState = returned ? input.readReturnLaunchState?.() : undefined;
    if (!session) {
      if (returned && retState?.kind === "key-missing" && retState.found) {
        return {
          available: true,
          error: "coin_key_missing_on_return",
          network: input.network,
          chainId: input.chainId,
          communityId,
          status: "key-missing",
          stepSkipped: false,
          signerAddress: null,
          ownerAddress: null,
          draft: null,
          skippedInput: null,
          coin: null,
          foundOnChain: retState.found,
          returnCheckNeeded: false,
          deliveryPaused: false,
          deliveryHeld,
          deliveryHoldReason,
          lastDelivery: null,
        };
      }
      return {
        available: true,
        network: input.network,
        chainId: input.chainId,
        communityId,
        status: "not-set-up",
        stepSkipped: false,
        signerAddress: null,
        ownerAddress: null,
        draft: null,
        skippedInput: null,
        coin: null,
        ...(returned
          ? {
              foundOnChain: null,
              returnCheckNeeded: retState?.kind !== "confirmed-absent",
            }
          : {}),
        deliveryPaused: false,
        deliveryHeld,
        deliveryHoldReason,
        lastDelivery: null,
      };
    }
    const { storage, program } = session;
    const meta = storage.readMeta();
    const coin = program.coin();
    const draft = program.draft();
    const skippedInput = storage.readSkippedInput();
    if (
      coin?.state !== "live" &&
      returned &&
      retState?.kind === "key-missing" &&
      retState.found
    ) {
      return {
        available: true,
        error: "coin_key_missing_on_return",
        network: input.network,
        chainId: input.chainId,
        communityId,
        status: "key-missing",
        stepSkipped: meta.stepSkipped,
        signerAddress: storage.signerAddress,
        ownerAddress: coin ? (coin.owner.toLowerCase() as Address) : null,
        draft,
        skippedInput,
        coin: null,
        foundOnChain: retState.found,
        returnCheckNeeded: false,
        deliveryPaused: meta.deliveryPaused,
        deliveryHeld,
        deliveryHoldReason,
        lastDelivery: meta.lastDeliveryResult,
      };
    }
    const status: Web2CoinView["status"] =
      coin?.state === "live"
        ? "live"
        : draft !== null || skippedInput !== null || coin !== null
          ? "not-finished"
          : "not-set-up";
    const conflicts = program.conflicts();
    const viewError = conflicts.length > 0 ? "send_taken" : undefined;
    return {
      available: true,
      ...(viewError ? { error: viewError } : {}),
      network: input.network,
      chainId: input.chainId,
      communityId,
      status,
      stepSkipped: meta.stepSkipped,
      signerAddress: storage.signerAddress,
      ownerAddress: coin ? (coin.owner.toLowerCase() as Address) : null,
      draft,
      skippedInput,
      coin:
        coin?.state === "live" ? liveCoinSummaryOf(coin, program.rules()) : null,
      ...(returned && coin?.state !== "live"
        ? {
            foundOnChain: null,
            returnCheckNeeded: retState?.kind !== "confirmed-absent",
          }
        : {}),
      ...(conflicts.length > 0 ? { conflictingSends: conflicts } : {}),
      deliveryPaused: meta.deliveryPaused,
      deliveryHeld,
      deliveryHoldReason,
      lastDelivery: meta.lastDeliveryResult,
    };
  }

  return {
    read: () => readViewInternal(),

    readPicture: async (hash) => {
      if (typeof hash !== "string" || !PICTURE_HASH_RE.test(hash)) return null;
      const session = await input.existingSession();
      return session?.storage.readPicture(hash) ?? null;
    },

    refresh: () =>
      input.enqueue(async () => {
        const marker = await getMarker();
        if (marker.state === "unreadable") {
          const base = await readViewInternal();
          return {
            ...base,
            stock: null,
            came: 0,
            note: null,
            onChainPaused: null,
            onChainSigner: null,
            signerMatchesOnChain: null,
            signerEth: null,
            feeAccountEmpty: null,
            ownerFunds: null,
          };
        }
        const returned = marker.state === "returned";
        let session = await input.existingSession();
        if (returned && (!session || session.program.coin()?.state !== "live")) {
          await input.checkReturnedLaunch?.(true);
          session = await input.existingSession();
        }
        if (!session) {
          const base = await readViewInternal();
          return {
            ...base,
            stock: null,
            came: 0,
            note: null,
            onChainPaused: null,
            onChainSigner: null,
            signerMatchesOnChain: null,
            signerEth: null,
            feeAccountEmpty: null,
            ownerFunds: null,
          };
        }
        const { storage, program } = session;
        const resolvedOwner = input.resolveOwner
          ? await input.resolveOwner()
          : null;
        const ownerAddr =
          resolvedOwner && isAddress(resolvedOwner)
            ? (resolvedOwner.toLowerCase() as Address)
            : null;
        if (!returned && program.coin()?.state !== "live") {
          try {
            await program.confirmLaunch();
          } catch (error) {
            const { body } = classifyCoinError(error);
            if (
              !isCoinNetworkUnavailable(error) &&
              body.error !== "launch_time_missing"
            ) {
              throw error;
            }
          }
        }
        const base = await readViewInternal();
        let stock: { left: number; days: number; of: number } | null = null;
        let came = 0;
        let note: string | null = null;
        let chainInfo: CoinOwnerChainView | null = null;
        try {
          if (base.status === "live") {
            const [s, c] = await Promise.all([program.stock(), program.came()]);
            stock = s;
            came = c.came;
            note = c.note;
          }
          if (ownerAddr) {
            chainInfo = await program.ownerChainView(ownerAddr);
          }
        } catch (error) {
          if (!isCoinNetworkUnavailable(error)) throw error;
        }
        const onChainSigner = chainInfo?.onChainSigner
          ? (chainInfo.onChainSigner.toLowerCase() as Address)
          : null;
        return {
          ...base,
          stock,
          came,
          note,
          onChainPaused: chainInfo?.onChainPaused ?? null,
          onChainSigner,
          signerMatchesOnChain:
            onChainSigner === null
              ? null
              : onChainSigner === storage.signerAddress,
          signerEth: chainInfo?.signerEth ?? null,
          feeAccountEmpty: chainInfo?.feeAccountEmpty ?? null,
          ownerFunds: chainInfo?.ownerFunds ?? null,
        };
      }),

    estimate: async ({ dollars, perDay, streak }) => {
      const session = await input.existingSession();
      if (session) return session.program.estimate(dollars, perDay, streak);
      if (input.estimateWithoutStorage) {
        return input.estimateWithoutStorage(dollars, perDay, streak);
      }
      throw new CommunityError("coin_unavailable", 503);
    },

    keep: ({ draft, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const ownerAddress = await resolveOwnerRequired();
        await input.assertReturnCreationAllowed?.(assertFresh);
        const already = await input.existingSession();
        if (already?.program.coin()?.state === "live") {
          throw new CommunityError("coin_already_live", 409);
        }
        assertFresh();
        const { storage, program } = await input.ensureSession(assertFresh);
        if (program.coin()?.state === "live") {
          throw new CommunityError("coin_already_live", 409);
        }
        assertFresh();
        const pictureHash = storage.storePicture(draft.picture ?? "");
        const saved = program.keep({ ...draft, picture: pictureHash });
        storage.setStepSkipped(false);
        storage.clearSkippedInput();
        let funds: CoinFundsResult | null = null;
        try {
          funds = await program.funds(
            ownerAddress,
            saved.dollars,
            "launch",
            assertFresh,
          );
        } catch (error) {
          if (
            !isCoinNetworkUnavailable(error) &&
            !(error instanceof CommunityError && error.code === "coin_order_expired")
          ) {
            throw error;
          }
          funds = null;
        }
        return {
          draft: saved,
          owner: ownerAddress,
          communityId,
          signerAddress: storage.signerAddress,
          network: input.network,
          chainId: input.chainId,
          funds,
        };
      }, waitOpts(wait)),

    skip: (args) =>
      input.enqueue(async (assertFresh) => {
        await input.assertReturnCreationAllowed?.(assertFresh);
        const hasInput = hasSkippedEntry(args?.input);
        const existing = await input.existingSession();
        if (existing?.program.coin()?.state === "live") {
          throw new CommunityError("coin_already_live", 409);
        }
        if (!existing && !hasInput) {
          // Plain Skip without any entered input leaves zero files, key, or
          // chain client on disk.
          return { status: "not-set-up" as const, stepSkipped: true };
        }
        assertFresh();
        const { storage } = existing ?? (await input.ensureSession(assertFresh));
        assertFresh();
        if (hasInput && args?.input) {
          const next: CoinSkippedInput = { ...args.input };
          if (typeof next.pictureHash === "string" && next.pictureHash !== "") {
            next.pictureHash = storage.storePicture(next.pictureHash);
          }
          storage.saveSkippedInput(next);
        }
        storage.setStepSkipped(true);
        const view = await readViewInternal();
        return { status: view.status, stepSkipped: true };
      }, waitOpts(args)),

    funds: ({ dollars, what, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const ownerAddress = await resolveOwnerRequired();
        await input.assertReturnCreationAllowed?.(assertFresh);
        assertFresh();
        const { program } = await input.ensureSession(assertFresh);
        assertFresh();
        const result = await program.funds(
          ownerAddress,
          dollars,
          what,
          assertFresh,
        );
        return {
          ...result,
          address: ownerAddress,
          communityId,
          network: input.network,
          chainId: input.chainId,
        };
      }, waitOpts(wait, true)),

    forget: ({ what, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        assertFresh();
        session?.program.forget(what);
        return { ok: true as const };
      }, waitOpts(wait)),

    prepareLaunch: ({ wish, expected, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const ownerAddress = await resolveOwnerRequired();
        if (expected) {
          if (
            !isAddress(expected.owner) ||
            expected.owner.toLowerCase() !== ownerAddress
          ) {
            throw new CommunityError("wrong_wallet", 409);
          }
          if (
            typeof expected.communityId !== "string" ||
            expected.communityId.toLowerCase() !== communityId
          ) {
            throw new CommunityError("community_mismatch", 400);
          }
        }
        await input.assertReturnCreationAllowed?.(assertFresh);
        const already = await input.existingSession();
        if (already?.program.coin()?.state === "live") {
          throw new CommunityError("coin_already_live", 409);
        }
        assertFresh();
        const { storage, program } = await input.ensureSession(assertFresh);
        if (program.coin()?.state === "live") {
          throw new CommunityError("coin_already_live", 409);
        }
        assertFresh();
        const pictureHash = storage.storePicture(wish.picture ?? "");
        const cleanWish: Setup = { ...wish, picture: pictureHash };
        const prepared = await program.prepareLaunch(
          ownerAddress,
          cleanWish,
          assertFresh,
        );
        return {
          network: input.network,
          chainId: input.chainId,
          owner: ownerAddress,
          communityId,
          starter: prepared.starter,
          attempt: prepared.attempt,
          coins: prepared.coins,
          days: prepared.days,
          dollars: cleanWish.dollars,
          fee: prepared.fee,
          calls: prepared.calls,
        };
      }, waitOpts(wait)),

    confirmLaunch: (wait) =>
      input.enqueue(async (assertFresh) => {
        await resolveOwnerRequired();
        await input.assertReturnCreationAllowed?.(assertFresh);
        const session = await input.existingSession();
        if (!session) return { live: false, coin: null };
        const { program } = session;
        if (program.coin()?.state === "live") {
          const liveCoin = program.coin();
          return {
            live: true,
            coin:
              liveCoin?.state === "live"
                ? liveCoinSummaryOf(liveCoin, program.rules())
                : null,
          };
        }
        assertFresh();
        const confirmed = await program.confirmLaunch(assertFresh);
        return {
          live: confirmed.live,
          coin:
            confirmed.live && confirmed.coin
              ? liveCoinSummaryOf(confirmed.coin, program.rules())
              : null,
        };
      }, waitOpts(wait)),

    setRules: ({ perDay, streak, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        const now = input.clock();
        const chainTime = await session.program.chainTime().catch(() => null);
        const effectiveNow =
          chainTime !== null &&
          (Math.abs(now - chainTime) > COIN_MAX_FUTURE_SKEW_SECONDS ||
            coinDayOf(now) > coinDayOf(chainTime))
            ? chainTime
            : now;
        assertFresh();
        return session.program.setRules(perDay, streak, effectiveNow);
      }, waitOpts(wait)),

    prepareAddMore: ({ dollars, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const ownerAddress = await resolveOwnerRequired();
        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        assertFresh();
        const prepared = await session.program.prepareAddMore(
          ownerAddress,
          dollars,
          assertFresh,
        );
        return {
          came: prepared.calls.length === 0,
          network: input.network,
          chainId: input.chainId,
          coins: prepared.coins,
          calls: prepared.calls,
          note: prepared.note,
        };
      }, waitOpts(wait)),

    acknowledgeAdded: ({ note, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        assertFresh();
        session?.program.acknowledgeAdded(note);
        return { ok: true as const };
      }, waitOpts(wait)),

    setDeliveryPaused: ({ paused, ...wait }) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        if (!session || session.program.coin()?.state !== "live") {
          throw new CommunityError("coin_not_live", 409);
        }
        assertFresh();
        session.storage.setDeliveryPaused(Boolean(paused));
        return { deliveryPaused: session.storage.readMeta().deliveryPaused };
      }, waitOpts(wait)),

    deliverNow: (wait) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        if (!session) {
          return { started: false, running: false, lastDelivery: null };
        }
        const { storage, program } = session;
        await input.delivery.assertDeliveryAllowed(storage);
        assertFresh();
        const { started, running, lastDelivery } =
          input.delivery.startSweepIfEligible(storage, program, true);
        return { started, running, lastDelivery };
      }, waitOpts(wait)),

    reconcile: (wait) =>
      input.enqueue(async (assertFresh) => {
        const session = await input.existingSession();
        if (!session) {
          return {
            signerAddress: null,
            onChainSigner: null,
            signerMatchesOnChain: null,
            openSends: 0,
            settledCount: 0,
          };
        }
        const { storage, program } = session;
        assertFresh();
        const settled = await program.settle();
        const onChainSigner = settled.onChainSigner
          ? (settled.onChainSigner.toLowerCase() as Address)
          : null;
        return {
          signerAddress: storage.signerAddress,
          onChainSigner,
          signerMatchesOnChain:
            onChainSigner === null
              ? null
              : onChainSigner === storage.signerAddress,
          openSends: settled.openSends,
          settledCount: settled.settledCount,
        };
      }, waitOpts(wait)),
  };
}
