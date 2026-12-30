// C2 write + wallet flow controller implementing Q2C1-SAVE-RULES-FINAL.md (Track Q2c-1).
// One visible save per TLD, one Web Lock owned by the save (no fallback), one current attempt
// record per TLD, a small separate delivery-only queue for unacked hashes, one entry function
// (`startRun`) with a per-run object, calm background polling in `unsure`, and monotonic
// performance.now() freshness bounded by min(45s, floor(server expiresInSeconds)).
import type { SavePhase } from "./manage-names.tsx";
import {
  OperatorNamesError,
  formatShortAddress,
  type OperatorNamesClient,
  type OperatorOverridesResponse,
  type OperatorPolicyResponse,
  type OperatorWriteBlockedPrice,
  type OperatorWritePreviewRequest,
  type OperatorWritePricePair,
  type OperatorWriteResponse,
  type OperatorWriteReview,
} from "./operator-names-client.ts";
import { isWalletUserRejectedError, type OperatorWalletSigner } from "./operator-wallet.ts";
import { buildWriteReview, doesSafeSnapshotMatchRequest } from "./operator-write-codec.ts";

import {
  OperatorSaveStore,
  sameDelivery,
  hasPendingReceipt,
  hasDetachedEvidence,
  writeStorageKey,
  verifiedField,
  type WriteField,
  type ActiveSave,
  type HashDelivery,
} from "./operator-write-storage.ts";
export { writeStorageKey, writeDeliveryQueueKey } from "./operator-write-storage.ts";

export interface OperatorWriteBaseline {
  readonly royaltyBps?: number | null;
  readonly salesEnabled?: boolean | null;
  readonly tiers?: readonly {
    readonly length: number;
    readonly primaryPrice: string;
    readonly annualRenewalPrice: string;
  }[];
  readonly premiums?: readonly {
    readonly label: string;
    readonly hasPremiumPrice: boolean;
    readonly primaryPrice: string | null;
    readonly annualRenewalPrice: string | null;
    readonly isBlocked: boolean;
    readonly reservedFor: string | null;
  }[];
  readonly reservations?: readonly {
    readonly label: string;
    readonly isBlocked: boolean;
    readonly reservedFor: string | null;
    readonly hasPremiumPrice: boolean;
  }[];
}

export function buildWriteBaseline(
  changes: OperatorWritePreviewRequest["changes"],
  policy: OperatorPolicyResponse | null,
  overrides: OperatorOverridesResponse | null,
): OperatorWriteBaseline {
  const baseline: {
    royaltyBps?: number | null;
    salesEnabled?: boolean | null;
    tiers?: readonly {
      readonly length: number;
      readonly primaryPrice: string;
      readonly annualRenewalPrice: string;
    }[];
    premiums?: readonly {
      readonly label: string;
      readonly hasPremiumPrice: boolean;
      readonly primaryPrice: string | null;
      readonly annualRenewalPrice: string | null;
      readonly isBlocked: boolean;
      readonly reservedFor: string | null;
    }[];
    reservations?: readonly {
      readonly label: string;
      readonly isBlocked: boolean;
      readonly reservedFor: string | null;
      readonly hasPremiumPrice: boolean;
    }[];
  } = {};
  if (changes.royaltyBps !== undefined) {
    baseline.royaltyBps = policy?.royaltyBps ?? null;
  }
  if (changes.salesEnabled !== undefined) {
    baseline.salesEnabled = policy?.salesEnabled ?? null;
  }
  if (changes.tiers !== undefined && policy?.lengthPrices) {
    baseline.tiers = policy.lengthPrices.map((p) => ({
      length: p.length,
      primaryPrice: p.primaryPrice,
      annualRenewalPrice: p.annualRenewalPrice,
    }));
  }
  if (changes.premiums && changes.premiums.length > 0) {
    baseline.premiums = changes.premiums.map((p) => {
      const orig = overrides?.overrides.find(
        (o) => o.label.toLowerCase() === p.label.toLowerCase(),
      );
      return {
        label: p.label,
        hasPremiumPrice: orig?.hasPremiumPrice ?? false,
        primaryPrice: orig?.primaryPrice ?? null,
        annualRenewalPrice: orig?.annualRenewalPrice ?? null,
        isBlocked: orig?.isBlocked ?? false,
        reservedFor: orig?.reservedFor ?? null,
      };
    });
  }
  if (changes.reservations && changes.reservations.length > 0) {
    baseline.reservations = changes.reservations.map((r) => {
      const orig = overrides?.overrides.find(
        (o) => o.label.toLowerCase() === r.label.toLowerCase(),
      );
      return {
        label: r.label,
        isBlocked: orig?.isBlocked ?? false,
        reservedFor: orig?.reservedFor ?? null,
        hasPremiumPrice: orig?.hasPremiumPrice ?? false,
      };
    });
  }
  return baseline;
}

export interface OperatorCurrentAttemptRecord {
  readonly field?: WriteField;
  readonly attemptId: string;
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly binding: { readonly operator: string; readonly enrollmentEpoch: number };
  readonly request: OperatorWritePreviewRequest;
  readonly baseline?: OperatorWriteBaseline;
  readonly checkedBlockNumber?: string;
  readonly awaitingNextPart?: boolean;
  readonly createdAtMs: number;
  readonly transactionHash: string | null;
}

export interface OperatorPendingHashDelivery {
  readonly attemptId: string;
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly transactionHash: string;
  readonly conflict: boolean;
  readonly checkedBlockNumber?: string;
  readonly request?: OperatorWritePreviewRequest;
  readonly baseline?: OperatorWriteBaseline;
}

export interface OperatorWriteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OperatorWriteLock {
  tryAcquire(key: string, fn: () => Promise<void>): Promise<"acquired" | "busy">;
  acquire(key: string, fn: () => Promise<void>): Promise<void>;
  isHeld(key: string): Promise<boolean>;
}

export interface OperatorWriteViewState {
  readonly tld: string;
  readonly open: boolean;
  readonly phase: SavePhase;
  readonly steps: number;
  readonly saved: number;
  readonly wallet: string | undefined;
  readonly banner: "saving" | "next" | undefined;
  readonly canSaveAgain: boolean;
  readonly snapshotReadFailed: boolean;
  readonly waitingForDelivery: boolean;
}

export interface FreshTldSnapshot {
  readonly policy: OperatorPolicyResponse | null;
  readonly overrides: OperatorOverridesResponse | null;
}

export interface OperatorWriteControllerOptions {
  readonly client: OperatorNamesClient;
  readonly wallet: OperatorWalletSigner;
  readonly storage?: OperatorWriteStorage;
  /** Override Web Locks adapter (tests pass `createMemoryWriteLock()` or `null` to test fail-closed). */
  readonly lock?: OperatorWriteLock | null;
  readonly pollBaseMs?: number;
  readonly maxPollMs?: number;
  readonly unsureAfterMs?: number;
  readonly monotonicNowMs?: () => number;
  readonly readyFreshnessMs?: number;
  readonly canPromptWallet?: (tld: string) => boolean;
  readonly readFreshSnapshot?: (tld: string) => Promise<FreshTldSnapshot>;
  readonly onSnapshot?: (tld: string, snapshot: FreshTldSnapshot) => void;
  readonly onStateChange: () => void;
  readonly onSaveCompleted: (
    tld: string, request: OperatorWritePreviewRequest | null, confirmedBaseline?: OperatorWriteBaseline,
  ) => void;
  readonly onSaveConflict: (tld: string) => void;
  readonly onBlockedPrice: (
    tld: string,
    blockedPrice: OperatorWriteBlockedPrice,
    paymentTokenDecimals: number | null,
    submittedTiers: readonly OperatorWritePricePair[] | null,
  ) => void;
  readonly onForbidden: () => void;
  readonly onTldGone: (tld: string) => void;
}

const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 10_000;
const DEFAULT_UNSURE_AFTER_MS = 120_000;
const DEFAULT_READY_FRESHNESS_MS = 45_000;
const MAX_SWITCH_RECHECKS = 2;
const MAX_EXPIRY_REFRESHES = 2;
const MAX_POST_UNMOUNT_DELIVERY_RETRIES = 5;
const BROWSER_WRITE_STORAGE: OperatorWriteStorage = {
  getItem(key) {
    if (typeof globalThis.localStorage === "undefined") throw new Error("storage_unavailable");
    return globalThis.localStorage.getItem(key);
  },
  setItem(key, value) {
    if (typeof globalThis.localStorage === "undefined") throw new Error("storage_unavailable");
    globalThis.localStorage.setItem(key, value);
  },
  removeItem(key) {
    try {
      if (typeof globalThis.localStorage !== "undefined") globalThis.localStorage.removeItem(key);
    } catch {
      // Ignore removal errors when storage is unavailable.
    }
  },
};

type HashPostResult =
  | { readonly kind: "response"; readonly response: OperatorWriteResponse }
  | { readonly kind: "forbidden" }
  | { readonly kind: "conflict" }
  | { readonly kind: "error"; readonly error: unknown };

const inFlightHashPostsByStorage = new WeakMap<
  OperatorWriteStorage,
  Map<string, Promise<HashPostResult>>
>();

function getInFlightHashPosts(storage: OperatorWriteStorage): Map<string, Promise<HashPostResult>> {
  let map = inFlightHashPostsByStorage.get(storage);
  if (!map) {
    map = new Map<string, Promise<HashPostResult>>();
    inFlightHashPostsByStorage.set(storage, map);
  }
  return map;
}

function hashPostKey(tld: string, attemptId: string, transactionHash: string): string {
  return `${tld.toLowerCase()}::${attemptId}::${transactionHash.toLowerCase()}`;
}

export function createBrowserWriteStorage(): OperatorWriteStorage {
  return BROWSER_WRITE_STORAGE;
}

export function createMemoryWriteStorage(): OperatorWriteStorage & {
  readonly dump: () => ReadonlyMap<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    dump: () => new Map(map),
  };
}

export function createMemoryWriteLock(): OperatorWriteLock {
  const held = new Set<string>();
  const queues = new Map<string, Array<() => void>>();
  const release = (key: string) => {
    const next = queues.get(key)?.shift();
    if (next) next();
    else {
      held.delete(key);
      queues.delete(key);
    }
  };
  return {
    async tryAcquire(key, fn) {
      if (held.has(key)) return "busy";
      held.add(key);
      try {
        await fn();
      } finally {
        release(key);
      }
      return "acquired";
    },
    async acquire(key, fn) {
      if (held.has(key)) {
        await new Promise<void>((resolve) => {
          const q = queues.get(key) ?? [];
          q.push(resolve);
          queues.set(key, q);
        });
      } else {
        held.add(key);
      }
      try {
        await fn();
      } finally {
        release(key);
      }
    },
    async isHeld(key) {
      return held.has(key);
    },
  };
}

interface NavigatorLockLike {
  request(
    name: string,
    optionsOrCallback:
      | { mode?: "exclusive" | "shared"; ifAvailable?: boolean }
      | ((lock: unknown) => Promise<void> | void),
    callback?: (lock: unknown) => Promise<void> | void,
  ): Promise<void>;
  query?: () => Promise<{ held?: ReadonlyArray<{ name?: string }> }>;
}

export function createWebWriteLock(): OperatorWriteLock | null {
  const locks = (globalThis.navigator as { locks?: NavigatorLockLike } | undefined)?.locks;
  if (!locks || typeof locks.request !== "function") return null;
  return {
    async tryAcquire(key, fn) {
      let acquired = false;
      await locks.request(key, { mode: "exclusive", ifAvailable: true }, async (grant) => {
        if (!grant) return;
        acquired = true;
        await fn();
      });
      return acquired ? "acquired" : "busy";
    },
    async acquire(key, fn) {
      await locks.request(key, { mode: "exclusive" }, async () => {
        await fn();
      });
    },
    async isHeld(key) {
      if (typeof locks.query === "function") {
        try {
          const snapshot = await locks.query();
          return Boolean(snapshot.held?.some((item) => item.name === key));
        } catch {
          // Fall through to ifAvailable probe.
        }
      }
      let free = false;
      await locks.request(key, { mode: "exclusive", ifAvailable: true }, (grant) => {
        free = Boolean(grant);
      });
      return !free;
    },
  };
}

function defaultMonotonicNowMs(): number {
  if (typeof globalThis.performance?.now !== "function") {
    throw new Error("Monotonic clock (performance.now) is unavailable");
  }
  return globalThis.performance.now();
}

function isTldGoneError(error: unknown): boolean {
  return (
    error instanceof OperatorNamesError &&
    ((error.status === 404 && error.code === "tld_not_found") ||
      (error.status === 409 && error.code === "tld_retired"))
  );
}

function isStrictlyNewerBlock(freshBlock: string, oldBlock: string): boolean {
  try {
    return BigInt(freshBlock) > BigInt(oldBlock);
  } catch {
    return false;
  }
}

function maxBlockNumber(a: string | null | undefined, b: string): string {
  if (!a) return b;
  try {
    return BigInt(a) > BigInt(b) ? a : b;
  } catch {
    return b;
  }
}

function sameBinding(a: OperatorWriteReview, b: OperatorWriteReview): boolean {
  return a.operator.toLowerCase() === b.operator.toLowerCase() && a.enrollmentEpoch === b.enrollmentEpoch;
}

function requestNeedsOverridesPin(request: OperatorWritePreviewRequest): boolean {
  return (
    (request.changes.premiums?.length ?? 0) > 0 ||
    (request.changes.reservations?.length ?? 0) > 0
  );
}

type ReplacementSnapshotCheck =
  | {
      readonly status: "eligible";
      readonly review: OperatorWriteReview;
      readonly remainingChanges: OperatorWritePreviewRequest["changes"];
    }
  | { readonly status: "applied" }
  | { readonly status: "binding_changed" }
  | { readonly status: "unsupported" }
  | { readonly status: "not_newer" }
  | { readonly status: "incomplete" };

type TouchedFieldCompatibility = "compatible" | "incompatible" | "missing_baseline";

function areTouchedFieldsStillCompatible(
  request: OperatorWritePreviewRequest,
  fresh: FreshTldSnapshot,
  baseline: OperatorWriteBaseline | null | undefined,
): TouchedFieldCompatibility {
  if (!fresh.policy) return "incompatible";
  // Missing evidence never proves touched fields stayed the same.
  if (!baseline) return "missing_baseline";
  if (request.changes.royaltyBps !== undefined) {
    if (baseline.royaltyBps === undefined) return "missing_baseline";
    const cur = fresh.policy.royaltyBps;
    if (cur !== baseline.royaltyBps && cur !== request.changes.royaltyBps) return "incompatible";
  }
  if (request.changes.salesEnabled !== undefined) {
    if (baseline.salesEnabled === undefined) return "missing_baseline";
    const cur = fresh.policy.salesEnabled;
    if (cur !== baseline.salesEnabled && cur !== request.changes.salesEnabled) return "incompatible";
  }
  if (request.changes.tiers !== undefined) {
    if (!baseline.tiers || baseline.tiers.length === 0) return "missing_baseline";
    if (fresh.policy.lengthPrices?.length !== baseline.tiers.length) return "incompatible";
    for (const orig of baseline.tiers) {
      const cur = fresh.policy.lengthPrices.find((p) => p.length === orig.length);
      if (!cur) return "incompatible";
      const reqTier = request.changes.tiers[orig.length - 1];
      const matchesOrig =
        cur.primaryPrice === orig.primaryPrice && cur.annualRenewalPrice === orig.annualRenewalPrice;
      const matchesReq =
        reqTier !== undefined &&
        cur.primaryPrice === reqTier.primary &&
        cur.annualRenewalPrice === reqTier.renewal;
      if (!matchesOrig && !matchesReq) return "incompatible";
    }
  }
  if (request.changes.premiums && request.changes.premiums.length > 0) {
    if (!baseline.premiums) return "missing_baseline";
    if (!fresh.overrides) return "incompatible";
    for (const reqPrem of request.changes.premiums) {
      const orig = baseline.premiums.find(
        (b) => b.label.toLowerCase() === reqPrem.label.toLowerCase(),
      );
      if (!orig) return "missing_baseline";
      const cur = fresh.overrides.overrides.find(
        (o) => o.label.toLowerCase() === orig.label.toLowerCase(),
      );
      const curHasPremium = cur?.hasPremiumPrice ?? false;
      const curPrimary = cur?.primaryPrice ?? null;
      const curRenewal = cur?.annualRenewalPrice ?? null;
      const curBlocked = cur?.isBlocked ?? false;
      const curReserved = cur?.reservedFor?.toLowerCase() ?? null;
      const origReserved = orig.reservedFor?.toLowerCase() ?? null;
      const matchesOrig =
        curHasPremium === orig.hasPremiumPrice &&
        curPrimary === orig.primaryPrice &&
        curRenewal === orig.annualRenewalPrice &&
        curBlocked === orig.isBlocked &&
        curReserved === origReserved;
      if (matchesOrig) continue;
      const matchesReq =
        reqPrem.price === null
          ? !curHasPremium && !curBlocked && curReserved === origReserved
          : curHasPremium &&
            curPrimary === reqPrem.price.primary &&
            curRenewal === reqPrem.price.renewal &&
            curBlocked === (reqPrem.price.primary === "not_for_sale") &&
            curReserved === origReserved;
      if (!matchesReq) return "incompatible";
    }
  }
  if (request.changes.reservations && request.changes.reservations.length > 0) {
    if (!baseline.reservations) return "missing_baseline";
    if (!fresh.overrides) return "incompatible";
    for (const reqRes of request.changes.reservations) {
      const orig = baseline.reservations.find(
        (b) => b.label.toLowerCase() === reqRes.label.toLowerCase(),
      );
      if (!orig) return "missing_baseline";
      const cur = fresh.overrides.overrides.find(
        (o) => o.label.toLowerCase() === orig.label.toLowerCase(),
      );
      const curBlocked = cur?.isBlocked ?? false;
      const curReserved = cur?.reservedFor?.toLowerCase() ?? null;
      const origReserved = orig.reservedFor?.toLowerCase() ?? null;
      const curHasPremium = cur?.hasPremiumPrice ?? false;
      const matchesOrig =
        curBlocked === orig.isBlocked &&
        curReserved === origReserved &&
        curHasPremium === orig.hasPremiumPrice;
      if (matchesOrig) continue;
      const reqClaimant = reqRes.claimant?.toLowerCase() ?? null;
      // Removing a blocked operator hold clears the block before releasing the same label.
      if (reqClaimant === null && orig.isBlocked && orig.hasPremiumPrice &&
          origReserved === request.review.operator.toLowerCase() && curReserved === origReserved &&
          !curBlocked && !curHasPremium && cur?.primaryPrice === null && cur.annualRenewalPrice === null &&
          request.changes.premiums?.some((p) => p.label.toLowerCase() === orig.label.toLowerCase() && p.price === null)) {
        continue;
      }
      const matchesReq =
        curReserved === reqClaimant &&
        curHasPremium === orig.hasPremiumPrice &&
        (reqClaimant === null ? !curBlocked : true);
      if (!matchesReq) return "incompatible";
    }
  }
  return "compatible";
}

function omitAlreadyAppliedChanges(
  changes: OperatorWritePreviewRequest["changes"],
  fresh: FreshTldSnapshot,
): OperatorWritePreviewRequest["changes"] {
  const next: {
    royaltyBps?: number;
    salesEnabled?: boolean;
    tiers?: readonly OperatorWritePricePair[];
    premiums?: OperatorWritePreviewRequest["changes"]["premiums"];
    reservations?: OperatorWritePreviewRequest["changes"]["reservations"];
  } = {};
  if (changes.royaltyBps !== undefined && fresh.policy?.royaltyBps !== changes.royaltyBps) {
    next.royaltyBps = changes.royaltyBps;
  }
  if (changes.salesEnabled !== undefined && fresh.policy?.salesEnabled !== changes.salesEnabled) {
    next.salesEnabled = changes.salesEnabled;
  }
  if (changes.tiers !== undefined) {
    const lengthPrices = fresh.policy?.lengthPrices ?? [];
    const allTiersApplied =
      lengthPrices.length >= changes.tiers.length &&
      changes.tiers.every((tier, idx) => {
        const cur = lengthPrices.find((p) => p.length === idx + 1);
        return cur !== undefined && cur.primaryPrice === tier.primary && cur.annualRenewalPrice === tier.renewal;
      });
    if (!allTiersApplied) {
      next.tiers = changes.tiers;
    }
  }
  if (changes.premiums && changes.premiums.length > 0) {
    const remainingPremiums = changes.premiums.filter((reqPrem) => {
      const cur = fresh.overrides?.overrides.find(
        (o) => o.label.toLowerCase() === reqPrem.label.toLowerCase(),
      );
      const curHasPremium = cur?.hasPremiumPrice ?? false;
      const curPrimary = cur?.primaryPrice ?? null;
      const curRenewal = cur?.annualRenewalPrice ?? null;
      if (reqPrem.price === null) return curHasPremium || Boolean(cur?.isBlocked);
      return !(curHasPremium && curPrimary === reqPrem.price.primary && curRenewal === reqPrem.price.renewal);
    });
    if (remainingPremiums.length > 0) {
      next.premiums = remainingPremiums;
    }
  }
  if (changes.reservations && changes.reservations.length > 0) {
    const remainingReservations = changes.reservations.filter((reqRes) => {
      const cur = fresh.overrides?.overrides.find(
        (o) => o.label.toLowerCase() === reqRes.label.toLowerCase(),
      );
      const curReserved = cur?.reservedFor?.toLowerCase() ?? null;
      const reqClaimant = reqRes.claimant?.toLowerCase() ?? null;
      return curReserved !== reqClaimant;
    });
    if (remainingReservations.length > 0) {
      next.reservations = remainingReservations;
    }
  }
  return next;
}

/** Keep only explicit edits whose original values still match this review. */
export function remainingDraftChanges(
  request: OperatorWritePreviewRequest,
  fresh: FreshTldSnapshot,
  baseline: OperatorWriteBaseline,
): OperatorWritePreviewRequest["changes"] | null {
  const review = buildWriteReview(fresh.policy);
  if (!review || !sameBinding(review, request.review) ||
      areTouchedFieldsStillCompatible(request, fresh, baseline) !== "compatible") return null;
  return omitAlreadyAppliedChanges(request.changes, fresh);
}

/** Single validated snapshot gate for BOTH automatic unsure polling and manual Check again. */
function validateReplacementSnapshot(
  request: OperatorWritePreviewRequest,
  fresh: FreshTldSnapshot,
  stepCheckedBlock: string | null,
  baseline: OperatorWriteBaseline | null | undefined,
): ReplacementSnapshotCheck {
  if (!fresh.policy || fresh.policy.retired) return { status: "incomplete" };
  const freshReview = buildWriteReview(fresh.policy);
  if (!freshReview) return { status: "incomplete" };
  if (!sameBinding(freshReview, request.review)) return { status: "binding_changed" };
  const floorBlock = maxBlockNumber(stepCheckedBlock, request.review.safeBlockNumber);
  if (!isStrictlyNewerBlock(freshReview.safeBlockNumber, floorBlock)) {
    return { status: "not_newer" };
  }
  if (requestNeedsOverridesPin(request)) {
    const ov = fresh.overrides;
    if (
      !ov ||
      ov.retired ||
      !ov.snapshotReady ||
      ov.enrollmentEpoch !== freshReview.enrollmentEpoch ||
      ov.safeBlockNumber !== freshReview.safeBlockNumber ||
      ov.safeBlockHash !== freshReview.safeBlockHash
    ) {
      return { status: "incomplete" };
    }
  }
  if (doesSafeSnapshotMatchRequest(request, fresh.policy, fresh.overrides)) return { status: "applied" };
  const compat = areTouchedFieldsStillCompatible(request, fresh, baseline);
  if (compat === "incompatible") return { status: "binding_changed" };
  if (compat === "missing_baseline") return { status: "unsupported" };
  const remainingChanges = omitAlreadyAppliedChanges(request.changes, fresh);
  if (Object.keys(remainingChanges).length === 0) return { status: "unsupported" };
  return { status: "eligible", review: freshReview, remainingChanges };
}

/** Only the current run can prompt. A wallet answer still settles its exact stored attempt. */
interface SaveRun {
  prior: ActiveSave | null;
  readonly id: number;
  cancelled: boolean;
  promptCancelled: boolean;
  /** Run-local capability for an unissued pre-send reservation; cleared synchronously at provider call. */
  unissuedReservationId: string | null;
}

type StartRunAction =
  | { readonly kind: "save"; readonly request: OperatorWritePreviewRequest; readonly baseline?: OperatorWriteBaseline }
  | { readonly kind: "confirm" }
  | { readonly kind: "again" }
  | { readonly kind: "retry" };

interface TldSaveSession {
  readonly tld: string;
  run: SaveRun;
  phase: SavePhase;
  sheetOpen: boolean;
  planId: string | null;
  activeAttemptId: string | null;
  /** Plan ID that Save again must NOT reuse (Rule 4). */
  supersededPlanId: string | null;
  /** Fresh review on a strictly newer safe block of the same binding, enabling Save again (Clarification A). */
  replacement: (OperatorWritePreviewRequest & { baseline: OperatorWriteBaseline }) | null;
  /** Actual server checkedBlock.number for the current/uncertain step (floor for Save again). */
  stepCheckedBlock: string | null;
  snapshotReadFailed: boolean;
  waitingForDelivery: boolean;
  steps: number;
  saved: number;
  expectedSigner: string | null;
  walletLabel: string | undefined;
  pendingHash: string | null;
  pendingStepIndex: number | null;
  unsureStepIndex: number | null;
  initialRequest: OperatorWritePreviewRequest | null;
  baseline: OperatorWriteBaseline | null;
  submittedTiers: readonly OperatorWritePricePair[] | null;
  pollAttempt: number;
  pollTimer: ReturnType<typeof setTimeout> | undefined;
  unsureTimer: ReturnType<typeof setTimeout> | undefined;
  unsureSnapshotTimer: ReturnType<typeof setTimeout> | undefined;
  walletDeadlineMonoMs: number | null;
  controller: AbortController | undefined;
  /** One Web Lock handle owned by this save from Save press until the save ends (Rule 1). */
  releaseLock: (() => void) | null;
  hasInvokedSendTransaction: boolean;
  preSendWaiting: boolean;
  promptWithdrawn: boolean;
}

export class OperatorWriteController {
  private readonly client: OperatorNamesClient;
  private readonly wallet: OperatorWalletSigner;
  private readonly store: OperatorSaveStore;
  private readonly lock: OperatorWriteLock | null;
  private readonly pollBaseMs: number;
  private readonly maxPollMs: number;
  private readonly unsureAfterMs: number;
  private readonly monotonicNowMs: () => number;
  private readonly readyFreshnessMs: number;
  private readonly callbacks: OperatorWriteControllerOptions;
  private readonly sessions = new Map<string, TldSaveSession>();
  private readonly receiptReads = new Map<string, ReturnType<typeof setTimeout> | null>();
  private readonly deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deliveryAttempts = new Map<string, number>();
  private readonly drainingTlds = new Set<string>();
  private readonly drainAgainTlds = new Set<string>();
  private readonly inFlightHashPosts: Map<string, Promise<HashPostResult>>;
  private nextRunId = 0;
  private nextAttemptSeq = 0;
  private disposed = false;
  private forbidden = false;

  constructor(options: OperatorWriteControllerOptions) {
    this.client = options.client;
    this.wallet = options.wallet;
    const storage = options.storage ?? createBrowserWriteStorage();
    this.store = new OperatorSaveStore(storage);
    this.inFlightHashPosts = getInFlightHashPosts(storage);
    this.lock = options.lock === undefined ? createWebWriteLock() : options.lock;
    this.pollBaseMs = options.pollBaseMs ?? DEFAULT_POLL_BASE_MS;
    this.maxPollMs = options.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    this.unsureAfterMs = options.unsureAfterMs ?? DEFAULT_UNSURE_AFTER_MS;
    this.monotonicNowMs = options.monotonicNowMs ?? defaultMonotonicNowMs;
    this.readyFreshnessMs = options.readyFreshnessMs ?? DEFAULT_READY_FRESHNESS_MS;
    this.callbacks = options;
  }

  getViewState(tld: string | null): OperatorWriteViewState | null {
    if (!tld) return null;
    const s = this.sessions.get(tld);
    if (!s) return null;
    const banner: "saving" | "next" | undefined =
      s.phase === "next"
        ? "next"
        : s.phase === "saving" || s.phase === "unsure" || s.phase === "preparing" || s.phase === "wallet"
          ? "saving"
          : undefined;
    return {
      tld: s.tld,
      open: s.sheetOpen,
      phase: s.phase,
      steps: s.steps,
      saved: s.saved,
      wallet: s.walletLabel,
      banner,
      canSaveAgain: s.phase === "unsure" && s.replacement !== null && s.initialRequest !== null,
      snapshotReadFailed: s.phase === "unsure" && s.snapshotReadFailed,
      waitingForDelivery: s.phase === "unsure" && s.waitingForDelivery,
    };
  }

  openSheet(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.sheetOpen = true;
    this.callbacks.onStateChange();
    if (s.phase === "unsure" && s.replacement === null && s.unsureSnapshotTimer === undefined) {
      void this.pollUnsureSnapshot(s, s.run, 0);
    }
  }

  closeSheet(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.sheetOpen = false;
    s.run.promptCancelled = true;
    if (s.unsureSnapshotTimer !== undefined) {
      clearTimeout(s.unsureSnapshotTimer);
      s.unsureSnapshotTimer = undefined;
    }
    if (
      s.phase === "done" ||
      s.phase === "changed" ||
      s.phase === "rejected" ||
      s.phase === "failed" ||
      s.phase === "owner" ||
      (s.phase === "wrong-wallet" && s.saved === 0)
    ) {
      this.endSession(s);
      this.callbacks.onStateChange();
      return;
    }
    if (!this.hasPostSendActivity(s)) {
      this.withdrawPreSendPrompt(tld);
      this.callbacks.onStateChange();
      return;
    }
    this.callbacks.onStateChange();
  }

  withdrawPreSendPrompt(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.promptWithdrawn = true;
    s.run.promptCancelled = true;
    if (this.hasPostSendActivity(s)) return;
    if (s.phase === "preparing" || s.phase === "wallet") {
      // R8: Only clear THIS run's unissued reservation capability (never inferred from !hasInvokedSendTransaction!).
      if (s.run.unissuedReservationId !== null) {
        const unsentId = s.run.unissuedReservationId;
        s.run.unissuedReservationId = null;
        this.store.apply(s.tld, { kind: "decline", id: unsentId });
        if (s.activeAttemptId === unsentId) s.activeAttemptId = null;
      }
      this.clearTimers(s);
      s.walletDeadlineMonoMs = null;
      if (s.saved > 0) {
        s.phase = "next";
      } else {
        this.endSession(s);
      }
      this.callbacks.onStateChange();
    }
  }

  /** Restore persisted state for `tld` on load/list without ever auto-sending. */
  restorePendingForTld(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const { active, unacked } = this.store.inspect(tld);
    const existing = this.getViewState(tld);
    if (active && !existing?.open && !existing?.banner) {
      if (active.state === "pending_send" && this.lock) {
        void this.restoreNullHashAttempt(tld, active);
      } else {
        this.adoptCurrentAttempt(active, { openSheet: false });
      }
    }
    if (unacked.length) void this.drainDeliveries(tld);
    this.checkDetachedReceipts(tld, true);
  }

  hasPersistedPending(tld: string): boolean {
    return this.store.inspect(tld).active !== null;
  }

  private getPendingRequestForTld(tld: string): OperatorWritePreviewRequest | null {
    const s = this.sessions.get(tld);
    return this.getViewState(tld)?.banner ? s?.initialRequest ?? null : this.store.inspect(tld).active?.request ?? null;
  }

  /** Returns true if `changes` matches the active or persisted pending save's exact changes for `tld`. */
  matchesPendingChanges(tld: string, changes: OperatorWritePreviewRequest["changes"]): boolean {
    const req = this.getPendingRequestForTld(tld);
    if (!req) return false;
    return JSON.stringify(req.changes) === JSON.stringify(changes);
  }

  /** Human-readable summary of the active or persisted pending save for `tld`, used when another draft is blocked. */
  describePendingChanges(tld: string): string {
    const changes = this.getPendingRequestForTld(tld)?.changes;
    if (!changes) return "other changes";
    if (changes.royaltyBps !== undefined && changes.tiers !== undefined) return "prices and royalty";
    if (changes.royaltyBps !== undefined) return "royalty";
    if (changes.tiers !== undefined) return "prices";
    if (changes.premiums && changes.premiums.length > 0) return "premium names";
    if (changes.reservations && changes.reservations.length > 0) return "reserved names";
    if (changes.salesEnabled !== undefined) return "sales";
    return "other changes";
  }

  /** Clarification B: All four wallet-capable actions enter through ONE `startRun` function. */
  startSave(tld: string, request: OperatorWritePreviewRequest, baseline?: OperatorWriteBaseline): void {
    this.startRun(tld, { kind: "save", request, baseline });
  }

  confirmNext(tld: string): void {
    this.startRun(tld, { kind: "confirm" });
  }

  startAgainFromUnsure(tld: string): void {
    this.startRun(tld, { kind: "again" });
  }

  retry(tld: string): void {
    this.startRun(tld, { kind: "retry" });
  }

  checkUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const s = this.sessions.get(tld);
    if (!s || s.phase !== "unsure") return;
    void this.runUnsureCheck(s, s.run, s.activeAttemptId);
  }

  clearForTld(tld: string): void {
    const s = this.sessions.get(tld);
    if (s) this.endSession(s);
    this.callbacks.onStateChange();
  }

  enterForbidden(): void {
    if (this.forbidden) return;
    this.forbidden = true;
    for (const s of [...this.sessions.values()]) this.endSession(s);
    for (const t of this.deliveryTimers.values()) clearTimeout(t);
    this.deliveryTimers.clear();
    for (const timer of this.receiptReads.values()) if (timer !== null) clearTimeout(timer);
    this.receiptReads.clear();
    this.callbacks.onStateChange();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of [...this.sessions.values()]) {
      // R8: Only clear THIS run's unissued reservation capability — NEVER remove adopted null or known-hash work!
      if (s.run.unissuedReservationId !== null) {
        const unsentId = s.run.unissuedReservationId;
        s.run.unissuedReservationId = null;
        this.store.apply(s.tld, { kind: "decline", id: unsentId });
        if (s.activeAttemptId === unsentId) s.activeAttemptId = null;
      }
      this.endSession(s);
    }
    for (const t of this.deliveryTimers.values()) clearTimeout(t);
    this.deliveryTimers.clear();
    for (const timer of this.receiptReads.values()) if (timer !== null) clearTimeout(timer);
    this.receiptReads.clear();
  }

  // --- Single entry point for Save, Confirm, Save again, Try again (Clarification B) ---

  private startRun(tld: string, action: StartRunAction): void {
    if (this.disposed || this.forbidden) return;
    let s = this.sessions.get(tld);

    if (action.kind === "save") {
      if (
        s &&
        (s.phase === "saving" ||
          s.phase === "unsure" ||
          s.phase === "wallet" ||
          s.phase === "preparing" ||
          s.phase === "next")
      ) {
        s.sheetOpen = true;
        this.callbacks.onStateChange();
        if (s.phase === "unsure" && s.replacement === null && s.unsureSnapshotTimer === undefined) {
          void this.pollUnsureSnapshot(s, s.run, 0);
        }
        return;
      }
      s = this.createSession(tld, action.request, action.baseline ?? null);
    } else if (action.kind === "confirm") {
      if (!s || s.phase !== "next" || !s.planId) return;
    } else if (action.kind === "again") {
      if (!s || s.phase !== "unsure" || !s.replacement || !s.initialRequest) return;
    } else {
      if (!s || this.hasPostSendActivity(s)) return;
    }

    if (!this.lock) {
      s.phase = s.saved > 0 ? "part" : "failed";
      s.sheetOpen = true;
      this.callbacks.onStateChange();
      return;
    }

    const expectedAttemptId = s.activeAttemptId;
    const replacement = action.kind === "again" ? s.replacement : null;
    const againReview = replacement?.review;
    const uncertainPlanId = s.planId ?? s.supersededPlanId;
    const confirmedStep = s.saved;
    const reviewedAttempt = s.run.prior;

    // Immediately supersede any previous run (cancels old prompt, switch, Check again, and poll).
    const run = this.newRun(s);
    this.clearTimers(s);
    s.walletDeadlineMonoMs = null;
    s.pollAttempt = 0;
    s.promptWithdrawn = false;
    s.sheetOpen = true;
    s.phase = "preparing";
    if (action.kind === "again") {
      s.replacement = null;
      s.unsureStepIndex = null;
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.hasInvokedSendTransaction = false;
    }
    this.callbacks.onStateChange();

    void (async () => {
      if (!s.releaseLock) {
        const release = await this.tryAcquireSaveLock(tld);
        if (!this.isActiveRun(s, run)) {
          release?.();
          return;
        }
        if (!release) {
          this.waitForLockThenInspect(s, run);
          return;
        }
        s.releaseLock = release;
      }

      // Confirm and Save again apply only to the exact attempt shown before the lock.
      const record = this.store.inspect(tld);
      const stored = record.active;
      const fields = Object.keys(replacement?.changes ?? s.initialRequest?.changes ?? {});
      // Confirm must re-read the plan to identify the precise remaining call.
      if (action.kind !== "confirm" && hasDetachedEvidence(record, fields)) {
        this.checkDetachedReceipts(tld, true);
        this.showChanged(s);
        return;
      }
      run.prior = stored;
      const reviewedReplacement = action.kind === "again" && reviewedAttempt &&
        reviewedAttempt.attemptId === expectedAttemptId && reviewedAttempt.planId === uncertainPlanId &&
        reviewedAttempt.stepIndex === confirmedStep && this.store.canPrompt(record, reviewedAttempt, fields);
      if (stored) {
        const sameStep = stored.attemptId === expectedAttemptId && stored.planId === uncertainPlanId &&
          stored.stepIndex === confirmedStep;
        const confirm = action.kind === "confirm" && sameStep && stored.state === "next_part";
        const replace = reviewedReplacement && againReview && stored.request &&
          (stored.state === "pending_send" || stored.state === "conflict") &&
          sameBinding(againReview, stored.request.review) &&
          isStrictlyNewerBlock(againReview.safeBlockNumber,
            maxBlockNumber(stored.checkedBlockNumber, stored.request.review.safeBlockNumber));
        if (!confirm && !replace) {
          if (action.kind === "again" && sameStep && stored.state === "pending_send" &&
              !hasPendingReceipt(stored) && !reviewedReplacement) {
            this.showChanged(s);
            return;
          }
          this.adoptCurrentAttempt(stored, { openSheet: true, keepReleaseLock: s.releaseLock });
          return;
        }
      } else if (expectedAttemptId && (action.kind === "confirm" || (action.kind === "again" && !reviewedReplacement))) {
        this.showChanged(s);
        return;
      }

      if (action.kind === "again") {
        if (!againReview || !replacement) {
          this.releaseSaveLock(s);
          s.phase = "changed";
          this.callbacks.onStateChange();
          return;
        }
        s.initialRequest = { review: againReview, changes: replacement.changes };
        s.baseline = replacement.baseline;
        s.activeAttemptId = stored?.attemptId ?? null;
        s.supersededPlanId = stored?.planId ?? uncertainPlanId;
        s.saved = stored?.stepIndex ?? s.saved;
        s.planId = null;
        await this.runPreview(s, run);
      } else if (action.kind === "confirm") {
        await this.runResume(s, run, { userTriggeredNext: true, switchCount: 0, expiryRefreshCount: 0 });
      } else if (action.kind === "retry") {
        if (s.planId !== null) {
          await this.runResume(s, run, { userTriggeredNext: true, switchCount: 0, expiryRefreshCount: 0 });
        } else if (s.initialRequest !== null) {
          await this.runPreview(s, run);
        }
      } else {
        await this.runPreview(s, run);
      }
    })();
  }

  // --- Run & session helpers ---

  private createRun(): SaveRun {
    return { prior: null, id: ++this.nextRunId, cancelled: false, promptCancelled: false, unissuedReservationId: null };
  }

  private newRun(s: TldSaveSession): SaveRun {
    this.store.detach(s.run);
    s.run.cancelled = true;
    s.run.promptCancelled = true;
    const next = this.createRun();
    s.run = next;
    return next;
  }

  private isActiveRun(s: TldSaveSession, run: SaveRun): boolean {
    return !this.disposed && !this.forbidden && !run.cancelled && s.run === run && this.sessions.get(s.tld) === s;
  }

  private createAttemptId(): string {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    return `att-${++this.nextAttemptSeq}-${this.monotonicNowMs()}`;
  }

  private tryAcquireSaveLock(tld: string): Promise<(() => void) | null> {
    if (!this.lock) return Promise.resolve(null);
    return new Promise<(() => void) | null>((resolveOuter) => {
      let settled = false;
      void this.lock!.tryAcquire(writeStorageKey(tld), () => {
        return new Promise<void>((release) => {
          if (!settled) {
            settled = true;
            resolveOuter(release);
          } else {
            release();
          }
        });
      }).then((outcome) => {
        if (!settled) {
          settled = true;
          resolveOuter(outcome === "acquired" ? () => {} : null);
        }
      });
    });
  }

  private releaseSaveLock(s: TldSaveSession): void {
    const fn = s.releaseLock;
    s.releaseLock = null;
    fn?.();
  }

  private stopForDelivery(s: TldSaveSession): void {
    this.checkDetachedReceipts(s.tld, true);
    const current = this.store.inspect(s.tld).active;
    if (current && (current.state === "pending_send" || current.state === "conflict")) {
      this.adoptCurrentAttempt(current, { openSheet: s.sheetOpen, keepReleaseLock: s.releaseLock });
    } else this.showChanged(s);
  }

  private showChanged(s: TldSaveSession): void {
    this.clearTimers(s);
    this.releaseSaveLock(s);
    s.phase = "changed";
    this.callbacks.onStateChange();
    this.callbacks.onSaveConflict(s.tld);
  }

  private endSession(s: TldSaveSession): void {
    this.newRun(s);
    this.clearTimers(s);
    s.walletDeadlineMonoMs = null;
    this.releaseSaveLock(s);
    if (this.sessions.get(s.tld) === s) this.sessions.delete(s.tld);
  }

  private hasPostSendActivity(s: TldSaveSession): boolean {
    return (
      s.pendingHash !== null ||
      s.unsureStepIndex !== null ||
      s.hasInvokedSendTransaction ||
      s.phase === "saving" ||
      s.phase === "unsure"
    );
  }

  private canPromptNow(s: TldSaveSession): boolean {
    if (s.promptWithdrawn || !s.sheetOpen) return false;
    return this.callbacks.canPromptWallet ? this.callbacks.canPromptWallet(s.tld) : true;
  }

  private createSession(
    tld: string,
    request: OperatorWritePreviewRequest | null,
    baseline: OperatorWriteBaseline | null = null,
  ): TldSaveSession {
    const prev = this.sessions.get(tld);
    if (prev) this.endSession(prev);
    const s: TldSaveSession = {
      tld,
      run: this.createRun(),
      phase: "preparing",
      sheetOpen: true,
      planId: null,
      activeAttemptId: null,
      supersededPlanId: null,
      replacement: null,
      stepCheckedBlock: null,
      snapshotReadFailed: false,
      waitingForDelivery: false,
      steps: 1,
      saved: 0,
      expectedSigner: null,
      walletLabel: undefined,
      pendingHash: null,
      pendingStepIndex: null,
      unsureStepIndex: null,
      initialRequest: request,
      baseline,
      submittedTiers: request?.changes.tiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      unsureSnapshotTimer: undefined,
      walletDeadlineMonoMs: null,
      controller: undefined,
      releaseLock: null,
      hasInvokedSendTransaction: false,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(tld, s);
    return s;
  }

  private clearTimers(s: TldSaveSession): void {
    if (s.pollTimer !== undefined) {
      clearTimeout(s.pollTimer);
      s.pollTimer = undefined;
    }
    if (s.unsureTimer !== undefined) {
      clearTimeout(s.unsureTimer);
      s.unsureTimer = undefined;
    }
    if (s.unsureSnapshotTimer !== undefined) {
      clearTimeout(s.unsureSnapshotTimer);
      s.unsureSnapshotTimer = undefined;
    }
    s.controller?.abort();
    s.controller = undefined;
  }

  // A hash POST and a later read of its acknowledged receipt use the same transition.
  private reconcileDeliveryOutcome(item: HashDelivery, response: OperatorWriteResponse): void {
    if (response.planId && response.planId !== item.planId) return;
    if (response.status === "ready" && response.completed > item.stepIndex) {
      this.store.apply(item.tld, {
        kind: "advance", id: item.attemptId, planId: response.planId, step: response.completed,
        total: response.effects.length, block: response.checkedBlock?.number, item,
      });
    } else if (response.status === "complete" || response.status === "noop" || response.status === "conflict") {
      this.store.apply(item.tld, { kind: "ack", item, outcome: response.status });
    } else if (response.status === "waiting" && response.httpStatus !== 503 && response.reason === "receipt_unconfirmed") {
      this.store.apply(item.tld, { kind: "ack", item, outcome: "receipt_unconfirmed" });
    }
  }

  /** Single shared per-attempt hash POST operation across runResume, mounted drain, and post-unmount retries (R8).
   * Joins any in-flight promise for the same (tld, attemptId, transactionHash) and propagates retry/conflict to all callers. */
  private postAttemptHashOnce(item: HashDelivery): Promise<HashPostResult> {
    if (this.forbidden) return Promise.resolve({ kind: "forbidden" });
    const key = hashPostKey(item.tld, item.attemptId, item.transactionHash);
    const existingPromise = this.inFlightHashPosts.get(key);
    if (existingPromise) return existingPromise;

    const current = this.store.inspect(item.tld).active;
    if (current?.attemptId === item.attemptId && current.state === "conflict") {
      return Promise.resolve({ kind: "conflict" });
    }

    let promise!: Promise<HashPostResult>;
    promise = (async () => {
      try {
        const res = await this.client.writeResume(item.tld, {
          planId: item.planId,
          transactionHash: item.transactionHash,
        });
        if (this.forbidden) return { kind: "forbidden" };
        this.reconcileDeliveryOutcome(item, res);
        return { kind: "response", response: res };
      } catch (error: unknown) {
        if (error instanceof OperatorNamesError && error.status === 403) {
          return { kind: "forbidden" };
        }
        if (error instanceof OperatorNamesError && error.status === 409) {
          this.reconcileDeliveryOutcome(item, { status: "conflict", error: error.code });
          return { kind: "conflict" };
        }
        return { kind: "error", error };
      } finally {
        if (this.inFlightHashPosts.get(key) === promise) {
          this.inFlightHashPosts.delete(key);
        }
      }
    })();

    this.inFlightHashPosts.set(key, promise);
    return promise;
  }

  // Receipts without a visible save are read independently, without a lock or wallet.
  private checkDetachedReceipts(tld: string, immediate = false, late?: HashDelivery): void {
    if (this.disposed || this.forbidden) return;
    const outstanding = () => {
      const { active, receipts } = this.store.inspect(tld);
      const session = this.sessions.get(tld);
      if (late && (!session || session.phase === "changed") && active?.state === "confirming" &&
          active.transactionHash && sameDelivery({ ...active, transactionHash: active.transactionHash }, late)) {
        return [...receipts, late];
      }
      return receipts;
    };
    for (const item of outstanding()) {
      const key = hashPostKey(tld, item.attemptId, item.transactionHash);
      if (this.receiptReads.has(key)) continue;
      const pending = () => outstanding().some((entry) => sameDelivery(entry, item));
      const read = async (attempt: number) => {
        this.receiptReads.set(key, null);
        try {
          if (pending()) {
            const response = await this.client.writeResume(tld, { planId: item.planId });
            if (!this.forbidden && pending()) this.reconcileDeliveryOutcome(item, response);
          }
        } catch (error: unknown) {
          if (error instanceof OperatorNamesError && error.status === 403 && !this.disposed && !this.forbidden) {
            this.enterForbidden();
            this.callbacks.onForbidden();
          }
        }
        if (this.disposed || this.forbidden || !pending()) {
          this.receiptReads.delete(key);
          return;
        }
        const delay = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
        this.receiptReads.set(key, setTimeout(() => void read(attempt + 1), delay));
      };
      if (immediate) void read(0);
      else this.receiptReads.set(key, setTimeout(() => void read(1), this.pollBaseMs));
    }
  }

  /** Shared delivery response handler backed by `postAttemptHashOnce` so remounts join in-flight POSTs and propagate retries. */
  private async deliverOneEntry(item: HashDelivery): Promise<"done" | "conflict" | "retry"> {
    if (this.forbidden) return "done";
    const stillPending = this.store.inspect(item.tld).unacked.find(
      (d) => sameDelivery(d, item),
    );
    if (!stillPending) return "done";

    const result = await this.postAttemptHashOnce(stillPending);
    this.checkDetachedReceipts(item.tld, false, item);
    if (this.forbidden) return "done";
    if (result.kind === "forbidden") {
      if (!this.disposed) {
        this.enterForbidden();
        this.callbacks.onForbidden();
      }
      return "done";
    }
    if (result.kind === "conflict" || (result.kind === "response" && result.response.status === "conflict")) {
      const stored = this.store.inspect(item.tld).active;
      const session = this.sessions.get(item.tld);
      if (!this.disposed && stored?.state === "conflict" && stored.attemptId === item.attemptId &&
          session?.activeAttemptId === item.attemptId && session.phase === "unsure") {
        this.adoptCurrentAttempt(stored, { openSheet: session.sheetOpen });
      }
      return "conflict";
    }
    if (result.kind === "error") {
      return "retry";
    }
    const res = result.response;
    if (
      res.status === "complete" ||
      res.status === "noop" ||
      (res.status === "waiting" && res.httpStatus !== 503 && res.reason === "receipt_unconfirmed") ||
      (res.status === "ready" && res.completed > stillPending.stepIndex)
    ) {
      this.deliveryAttempts.delete(item.tld);
      return "done";
    }
    return "retry";
  }

  private async deliverLateHash(item: HashDelivery, attempt: number): Promise<void> {
    if (this.forbidden) return;
    const outcome = await this.deliverOneEntry(item);
    if (outcome !== "retry" || this.forbidden || (this.disposed && attempt >= MAX_POST_UNMOUNT_DELIVERY_RETRIES)) return;
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
    setTimeout(() => {
      void this.deliverLateHash(item, attempt + 1);
    }, delayMs);
  }

  private async drainDeliveries(tld: string): Promise<void> {
    if (this.disposed || this.forbidden) return;
    if (this.drainingTlds.has(tld)) {
      // R7: Service any newly queued hash as soon as the current drain finishes!
      this.drainAgainTlds.add(tld);
      return;
    }
    if (this.deliveryTimers.has(tld)) return;
    const { active, unacked } = this.store.inspect(tld);
    // Restore handles the active save separately. An observer must not steal its POST.
    const pending = unacked.filter((item) => item.attemptId !== active?.attemptId);
    if (pending.length === 0) return;

    this.drainingTlds.add(tld);
    let needsRetry = false;
    try {
      for (const item of pending) {
        if (this.disposed || this.forbidden) return;
        const outcome = await this.deliverOneEntry(item);
        if (outcome === "retry") needsRetry = true;
      }
    } finally {
      this.drainingTlds.delete(tld);
    }

    if (this.drainAgainTlds.delete(tld) && !this.disposed && !this.forbidden) {
      void this.drainDeliveries(tld);
      return;
    }

    if (needsRetry && !this.disposed && !this.forbidden) {
      const attempt = this.deliveryAttempts.get(tld) ?? 0;
      const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
      this.deliveryAttempts.set(tld, attempt + 1);
      const prev = this.deliveryTimers.get(tld);
      if (prev !== undefined) clearTimeout(prev);
      this.deliveryTimers.set(
        tld,
        setTimeout(() => {
          this.deliveryTimers.delete(tld);
          void this.drainDeliveries(tld);
        }, delayMs),
      );
    }
  }

  // --- Adoption, waiting tab, calm unsure polling, Check again ---

  private async restoreNullHashAttempt(tld: string, expected: ActiveSave): Promise<void> {
    const held = await this.lock?.isHeld(writeStorageKey(tld));
    if (this.disposed || this.forbidden || this.getViewState(tld)?.banner) return;
    const current = this.store.inspect(tld).active;
    if (!current) return;
    const waiting = held && current.attemptId === expected.attemptId && current.state === "pending_send";
    const s = this.adoptCurrentAttempt(current, { openSheet: false, waiting });
    if (waiting) this.waitForLockThenInspect(s, s.run);
  }

  private adoptCurrentAttempt(
    record: ActiveSave,
    opts: { openSheet: boolean; waiting?: boolean; keepReleaseLock?: (() => void) | null },
  ): TldSaveSession {
    const prev = this.sessions.get(record.tld);
    if (prev?.releaseLock && prev.releaseLock === opts.keepReleaseLock) prev.releaseLock = null;
    const s = this.createSession(record.tld, record.request, record.baseline ?? null);
    s.releaseLock = opts.keepReleaseLock ?? null;
    s.sheetOpen = opts.openSheet;
    s.planId = record.planId;
    // Adopt the whole chain before opening the sheet can start a policy read.
    s.run.prior = record;
    this.store.follow(s.run);
    s.activeAttemptId = record.attemptId;
    s.stepCheckedBlock = record.checkedBlockNumber ?? record.request?.review.safeBlockNumber ?? null;
    s.steps = Math.max(record.totalSteps, 1);
    s.saved = record.stepIndex;
    if (opts.waiting) s.phase = "wallet";
    else if (record.state === "next_part") s.phase = "next";
    else if (record.state === "delivering" || record.state === "confirming") {
      s.pendingHash = record.transactionHash;
      s.pendingStepIndex = record.stepIndex;
      s.phase = "saving";
    } else {
      s.unsureStepIndex = record.stepIndex;
      this.enterUnsure(s, s.run);
      return s;
    }
    this.callbacks.onStateChange();
    if (s.phase === "saving") {
      void this.runResume(s, s.run, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
    }
    return s;
  }

  private adoptLatePersistedHashIfPresent(s: TldSaveSession, attemptId: string | null): boolean {
    if (!attemptId) return false;
    const current = this.store.inspect(s.tld).active;
    if (!current) return false;
    if (current.attemptId !== attemptId && (s.run.prior?.attemptId !== attemptId ||
        this.store.afterDeclines(s.run.prior)?.attemptId !== current.attemptId)) return false;
    if (current.state === "pending_send" || current.state === "conflict") return false;
    this.adoptCurrentAttempt(current, { openSheet: s.sheetOpen, keepReleaseLock: s.releaseLock });
    return true;
  }

  /** Clarification A: Enter `unsure` and calmly poll policy/overrides while the sheet is open
   * until a strictly newer safe block of the same binding is read (`canSaveAgain = true`). */
  private enterUnsure(s: TldSaveSession, run: SaveRun): void {
    s.phase = "unsure";
    s.replacement = null;
    s.snapshotReadFailed = false;
    if (s.unsureSnapshotTimer !== undefined) {
      clearTimeout(s.unsureSnapshotTimer);
      s.unsureSnapshotTimer = undefined;
    }
    this.callbacks.onStateChange();
    if (s.sheetOpen) {
      void this.pollUnsureSnapshot(s, run, 0);
    }
  }

  /** Only an up-to-date read may refresh the editor or authorize a replacement. */
  private applyUnsureSnapshot(s: TldSaveSession, fresh: FreshTldSnapshot, manual: boolean): void {
    const request = s.initialRequest;
    if (!request) return;
    this.callbacks.onSnapshot?.(s.tld, fresh);
    const check = validateReplacementSnapshot(request, fresh, s.stepCheckedBlock, s.baseline);
    const record = this.store.inspect(s.tld);
    if (record.receipts.length) this.checkDetachedReceipts(s.tld, true);
    const { active } = record;
    const fields = Object.keys(check.status === "eligible" ? check.remainingChanges : request.changes);
    s.waitingForDelivery = hasDetachedEvidence(record, fields);
    const awaitingReceipt = s.waitingForDelivery ||
      (active && active.attemptId === s.activeAttemptId && hasPendingReceipt(active));
    const applied = check.status === "applied" && !awaitingReceipt && (manual || Boolean(s.baseline));
    const eligible = check.status === "eligible" && !awaitingReceipt;
    s.replacement = eligible ? {
      review: check.review,
      changes: check.remainingChanges,
      baseline: buildWriteBaseline(check.remainingChanges, fresh.policy, fresh.overrides),
    } : null;
    s.snapshotReadFailed = check.status === "incomplete";
    if (!applied && check.status !== "binding_changed") {
      this.callbacks.onStateChange();
      return;
    }
    this.newRun(s);
    this.clearTimers(s);
    if (s.activeAttemptId) this.store.apply(s.tld, { kind: "finish", id: s.activeAttemptId });
    this.releaseSaveLock(s);
    s.pendingHash = null;
    s.pendingStepIndex = null;
    s.unsureStepIndex = null;
    s.walletDeadlineMonoMs = null;
    s.hasInvokedSendTransaction = false;
    s.phase = applied ? "done" : "changed";
    this.callbacks.onStateChange();
    if (applied) this.callbacks.onSaveCompleted(s.tld, request);
    else this.callbacks.onSaveConflict(s.tld);
  }

  private async pollUnsureSnapshot(s: TldSaveSession, run: SaveRun, attempt: number): Promise<void> {
    const checkedAttemptId = s.activeAttemptId;
    const isSameUnsureOwner = () =>
      this.isActiveRun(s, run) &&
      s.activeAttemptId === checkedAttemptId &&
      s.phase === "unsure" &&
      s.pendingHash === null;

    if (!isSameUnsureOwner() || !s.sheetOpen) return;
    const req = s.initialRequest;
    if (!req || !this.callbacks.readFreshSnapshot) return;

    const scheduleNext = () => {
      if (!isSameUnsureOwner() || !s.sheetOpen) return;
      const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
      s.unsureSnapshotTimer = setTimeout(() => {
        s.unsureSnapshotTimer = undefined;
        void this.pollUnsureSnapshot(s, run, attempt + 1);
      }, delayMs);
    };

    let fresh: FreshTldSnapshot;
    try {
      fresh = await this.callbacks.readFreshSnapshot(s.tld);
    } catch (error: unknown) {
      if (error instanceof OperatorNamesError && error.status === 403) {
        this.enterForbidden();
        this.callbacks.onForbidden();
        return;
      }
      if (!isSameUnsureOwner()) return;
      s.replacement = null;
      s.snapshotReadFailed = true;
      this.callbacks.onStateChange();
      scheduleNext();
      return;
    }
    if (!isSameUnsureOwner()) return;
    if (this.adoptLatePersistedHashIfPresent(s, checkedAttemptId)) return;

    this.applyUnsureSnapshot(s, fresh, false);
    if (!s.replacement) scheduleNext();
  }

  /** Rule 2: Waiting tab shows "Confirm in your wallet", waits for lock, reconciles storage & delivery
   * with the exact same logic as restore, and NEVER opens the wallet by itself (empty -> idle). */
  private waitForLockThenInspect(s: TldSaveSession, run: SaveRun): void {
    if (!this.lock || !this.isActiveRun(s, run)) return;
    s.phase = "wallet";
    this.callbacks.onStateChange();
    void this.lock.acquire(writeStorageKey(s.tld), async () => {
      if (!this.isActiveRun(s, run)) return;
      const stored = this.store.inspect(s.tld).active;
      if (stored) {
        this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen });
        return;
      }
      this.endSession(s);
      this.callbacks.onStateChange();
    });
  }

  // The earlier wallet can return a hash after its replacement was prompted.
  // Read that receipt by plan only, keeping the unanswered prompt in charge.
  private async checkFallbackReceipt(s: TldSaveSession, stillCurrent: () => boolean): Promise<void> {
    const current = this.store.inspect(s.tld).active;
    if (!current || current.attemptId !== s.activeAttemptId) return;
    let prior = current.fallback;
    while (prior && prior.state !== "confirming") prior = prior.fallback;
    if (!prior?.transactionHash) return;
    const response = await this.client.writeResume(s.tld, { planId: prior.planId });
    if (!stillCurrent() || this.store.inspect(s.tld).active?.attemptId !== current.attemptId) return;
    this.reconcileDeliveryOutcome({ ...prior, transactionHash: prior.transactionHash }, response);
  }

  private async runUnsureCheck(
    s: TldSaveSession,
    run: SaveRun,
    checkedAttemptId: string | null,
  ): Promise<void> {
    const isSameUnsureOwner = () =>
      this.isActiveRun(s, run) &&
      s.activeAttemptId === checkedAttemptId &&
      s.phase === "unsure" &&
      s.pendingHash === null;

    const restartBoundedPoll = () => {
      if (!isSameUnsureOwner() || !s.sheetOpen || s.unsureSnapshotTimer !== undefined) return;
      s.unsureSnapshotTimer = setTimeout(() => {
        s.unsureSnapshotTimer = undefined;
        void this.pollUnsureSnapshot(s, run, 1);
      }, this.pollBaseMs);
    };

    if (!isSameUnsureOwner()) return;
    if (s.planId) {
      try {
        await this.checkFallbackReceipt(s, isSameUnsureOwner);
        if (!isSameUnsureOwner() || this.adoptLatePersistedHashIfPresent(s, checkedAttemptId)) return;
        const res = await this.client.writeResume(s.tld, { planId: s.planId });
        if (!isSameUnsureOwner()) return;
        if (res.status === "complete" || res.status === "noop") {
          await this.handleServerResponse(s, run, res, {
            allowImmediateWallet: false,
            userTriggeredNext: false,
            switchCount: 0,
            expiryRefreshCount: 0,
            requestStartedAtMonoMs: this.monotonicNowMs(),
          });
          return;
        }
      } catch (error: unknown) {
        if (!isSameUnsureOwner()) return;
        if (error instanceof OperatorNamesError && error.status === 403) {
          this.enterForbidden();
          this.callbacks.onForbidden();
          return;
        }
      }
    }

    if (s.initialRequest && this.callbacks.readFreshSnapshot) {
      try {
        const fresh = await this.callbacks.readFreshSnapshot(s.tld);
        if (!isSameUnsureOwner()) return;
        if (this.adoptLatePersistedHashIfPresent(s, checkedAttemptId)) return;
        this.applyUnsureSnapshot(s, fresh, true);
        if (!s.replacement) restartBoundedPoll();
      } catch (error: unknown) {
        if (error instanceof OperatorNamesError && error.status === 403) {
          this.enterForbidden();
          this.callbacks.onForbidden();
          return;
        }
        if (!isSameUnsureOwner()) return;
        s.replacement = null;
        s.snapshotReadFailed = true;
        this.callbacks.onStateChange();
        restartBoundedPoll();
      }
    }
  }

  // --- Timers & C2 network calls ---

  /** Findings 3 & 7 & R6 Rule 1: Single non-resetting monotonic 2m deadline per prompt.
   * If 2m elapses BEFORE `eth_sendTransaction` was actually issued (`!s.hasInvokedSendTransaction`),
   * immediately invalidate the pre-send run, remove any pre-reserved null attempt, & release the lock. */
  private ensureUnsureDeadlineTimer(s: TldSaveSession, run: SaveRun): void {
    const now = this.monotonicNowMs();
    if (s.walletDeadlineMonoMs === null) {
      s.walletDeadlineMonoMs = now + this.unsureAfterMs;
    }
    if (s.unsureTimer !== undefined) return;
    const remainingMs = Math.max(0, s.walletDeadlineMonoMs - now);
    s.unsureTimer = setTimeout(() => {
      s.unsureTimer = undefined;
      if (!this.isActiveRun(s, run) || s.pendingHash !== null) return;
      if (s.phase === "wallet" || s.phase === "saving" || s.phase === "preparing") {
        if (!s.hasInvokedSendTransaction) {
          const preSendAttemptId = run.unissuedReservationId;
          run.unissuedReservationId = null;
          const nextRun = this.newRun(s);
          this.clearTimers(s);
          if (preSendAttemptId !== null) {
            this.store.apply(s.tld, { kind: "decline", id: preSendAttemptId });
            s.activeAttemptId = null;
          }
          s.walletDeadlineMonoMs = null;
          s.unsureStepIndex = null;
          this.releaseSaveLock(s);
          this.enterUnsure(s, nextRun);
        } else {
          s.unsureStepIndex ??= s.saved;
          this.enterUnsure(s, run);
        }
      }
    }, remainingMs);
  }

  private schedulePoll(s: TldSaveSession, run: SaveRun, mode: "resume" | "preview"): void {
    if (!this.isActiveRun(s, run)) return;
    if (s.pollTimer !== undefined) clearTimeout(s.pollTimer);
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(s.pollAttempt, 3), this.maxPollMs);
    s.pollAttempt += 1;
    s.pollTimer = setTimeout(() => {
      s.pollTimer = undefined;
      if (!this.isActiveRun(s, run)) return;
      if (mode === "resume" && s.planId) {
        void this.runResume(s, run, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
      } else if (mode === "preview" && s.initialRequest) {
        void this.runPreview(s, run);
      }
    }, delayMs);
  }

  private async runPreview(s: TldSaveSession, run: SaveRun): Promise<void> {
    if (!this.isActiveRun(s, run) || !s.initialRequest) return;
    s.controller?.abort();
    const controller = new AbortController();
    s.controller = controller;
    const requestStartedAtMonoMs = this.monotonicNowMs();
    try {
      const response = await this.client.writePreview(s.tld, s.initialRequest, controller.signal);
      if (!this.isActiveRun(s, run)) return;
      await this.handleServerResponse(s, run, response, {
        allowImmediateWallet: true,
        userTriggeredNext: false,
        switchCount: 0,
        expiryRefreshCount: 0,
        requestStartedAtMonoMs,
      });
    } catch (error: unknown) {
      if (!this.isActiveRun(s, run)) return;
      this.handleTransportError(s, run, error, "preview");
    } finally {
      if (s.controller === controller) s.controller = undefined;
    }
  }

  private async runResume(
    s: TldSaveSession,
    run: SaveRun,
    opts: { readonly userTriggeredNext: boolean; readonly switchCount: number; readonly expiryRefreshCount: number },
  ): Promise<void> {
    if (!this.isActiveRun(s, run) || !s.planId) return;
    const requestStartedAtMonoMs = this.monotonicNowMs();

    // R8: Every route posting a hash uses the ONE shared `postAttemptHashOnce` operation!
    if (s.pendingHash !== null && s.activeAttemptId !== null) {
      const attemptId = s.activeAttemptId;
      const result = await this.postAttemptHashOnce({
        attemptId,
        tld: s.tld,
        planId: s.planId,
        stepIndex: s.pendingStepIndex ?? s.saved,
        transactionHash: s.pendingHash,
      });
      if (!this.isActiveRun(s, run)) return;
      if (result.kind === "forbidden") {
        this.enterForbidden();
        this.callbacks.onForbidden();
        return;
      }
      const current = this.store.inspect(s.tld).active;
      if (current?.attemptId === attemptId && current.state === "conflict") {
        this.adoptCurrentAttempt(current, { openSheet: s.sheetOpen });
        this.callbacks.onSaveConflict(s.tld);
        return;
      }
      if (result.kind === "conflict") return;
      if (result.kind === "error") {
        this.handleTransportError(s, run, result.error, "resume");
        return;
      }
      await this.handleServerResponse(s, run, result.response, {
        allowImmediateWallet: opts.userTriggeredNext,
        userTriggeredNext: opts.userTriggeredNext,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount,
        requestStartedAtMonoMs,
      });
      return;
    }

    s.controller?.abort();
    const controller = new AbortController();
    s.controller = controller;
    try {
      const response = await this.client.writeResume(s.tld, { planId: s.planId }, controller.signal);
      if (!this.isActiveRun(s, run)) return;
      await this.handleServerResponse(s, run, response, {
        allowImmediateWallet: opts.userTriggeredNext,
        userTriggeredNext: opts.userTriggeredNext,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount,
        requestStartedAtMonoMs,
      });
    } catch (error: unknown) {
      if (!this.isActiveRun(s, run)) return;
      this.handleTransportError(s, run, error, "resume");
    } finally {
      if (s.controller === controller) s.controller = undefined;
    }
  }

  private handleTransportError(s: TldSaveSession, run: SaveRun, error: unknown, mode: "preview" | "resume"): void {
    if (error instanceof OperatorNamesError && error.status === 403) {
      this.enterForbidden();
      this.callbacks.onForbidden();
      return;
    }
    if (isTldGoneError(error)) {
      this.clearForTld(s.tld);
      this.callbacks.onTldGone(s.tld);
      return;
    }
    if (s.pendingHash !== null || s.unsureStepIndex !== null) {
      if (error instanceof OperatorNamesError && error.status === 401) {
        if (s.phase !== "unsure") s.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
      if (s.phase !== "unsure") s.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(s, run, "resume");
      return;
    }
    if (error instanceof OperatorNamesError && error.status === 404 && error.code === "plan_not_found") {
      this.releaseSaveLock(s);
      s.planId = null;
      s.phase = s.saved > 0 ? "changed" : "failed";
      this.callbacks.onStateChange();
      if (s.phase === "changed") this.callbacks.onSaveConflict(s.tld);
      return;
    }
    if (mode === "preview" && error instanceof OperatorNamesError && error.status === 503) {
      if (!this.canPromptNow(s)) {
        this.withdrawPreSendPrompt(s.tld);
        return;
      }
      s.phase = "preparing";
      this.callbacks.onStateChange();
      this.schedulePoll(s, run, "preview");
      return;
    }
    this.releaseSaveLock(s);
    s.walletDeadlineMonoMs = null;
    s.phase = s.saved > 0 ? "part" : "failed";
    this.callbacks.onStateChange();
  }

  private async handleServerResponse(
    s: TldSaveSession,
    run: SaveRun,
    response: OperatorWriteResponse,
    opts: {
      readonly allowImmediateWallet: boolean;
      readonly userTriggeredNext: boolean;
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
      readonly requestStartedAtMonoMs: number;
    },
  ): Promise<void> {
    if (!this.isActiveRun(s, run)) return;

    if (response.status === "complete" || response.status === "noop") {
      const confirmedBaseline = response.status === "complete" && response.planId === s.planId &&
        s.pendingHash && response.completed > s.saved ? s.baseline ?? undefined : undefined;
      this.newRun(s);
      this.clearTimers(s);
      if (!s.pendingHash && s.activeAttemptId) {
        this.store.apply(s.tld, { kind: "finish", id: s.activeAttemptId });
      }
      this.releaseSaveLock(s);
      s.planId = response.planId;
      s.saved = response.completed;
      s.steps = Math.max(response.effects?.length ?? response.completed, 1);
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.unsureStepIndex = null;
      s.replacement = null;
      s.walletDeadlineMonoMs = null;
      s.hasInvokedSendTransaction = false;
      s.preSendWaiting = false;
      s.phase = "done";
      this.callbacks.onStateChange();
      this.callbacks.onSaveCompleted(s.tld, s.initialRequest, confirmedBaseline);
      return;
    }

    if (response.status === "blocked") {
      this.clearTimers(s);
      this.releaseSaveLock(s);
      s.walletDeadlineMonoMs = null;
      s.planId = response.planId;
      s.saved = response.completed;
      s.steps = Math.max(response.effects?.length ?? 1, 1);
      s.preSendWaiting = false;
      s.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (response.status === "conflict") {
      this.clearTimers(s);
      const hadSubmittedHash = s.pendingHash !== null;
      const isStaleSaveAgainSnapshot =
        !hadSubmittedHash &&
        !response.blockedPrice &&
        s.supersededPlanId !== null &&
        response.error === "snapshot_changed";
      if (isStaleSaveAgainSnapshot) {
        s.pendingHash = null;
        s.pendingStepIndex = null;
        s.walletDeadlineMonoMs = null;
        s.hasInvokedSendTransaction = false;
        s.preSendWaiting = false;
        this.enterUnsure(s, run);
        return;
      }
      const refusedContinuation = run.prior?.state === "next_part" && run.prior.planId === s.planId &&
        run.prior.stepIndex === s.saved && (!response.planId || response.planId === s.planId);
      // A replacement preview can retire a terminal conflict, but says
      // nothing about an earlier prompt that might still return a hash.
      const refusedConflictRetry = s.supersededPlanId !== null && run.prior?.state === "conflict";
      if (!hadSubmittedHash && s.activeAttemptId && (refusedConflictRetry || refusedContinuation)) {
        this.store.apply(s.tld, { kind: "finish", id: s.activeAttemptId, expected: run.prior });
      }
      this.releaseSaveLock(s);
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.unsureStepIndex = null;
      s.walletDeadlineMonoMs = null;
      s.hasInvokedSendTransaction = false;
      s.preSendWaiting = false;
      if (response.blockedPrice) {
        s.sheetOpen = false;
        s.phase = "changed";
        this.callbacks.onBlockedPrice(
          s.tld,
          response.blockedPrice,
          response.paymentTokenDecimals ?? null,
          s.submittedTiers,
        );
        this.callbacks.onStateChange();
        this.callbacks.onSaveConflict(s.tld);
      } else if (hadSubmittedHash) {
        this.enterUnsure(s, run);
        this.callbacks.onSaveConflict(s.tld);
      } else {
        s.phase = "changed";
        this.callbacks.onStateChange();
        this.callbacks.onSaveConflict(s.tld);
      }
      return;
    }

    if (response.status === "waiting") {
      if (response.planId) s.planId = response.planId;
      const isMissingHash = response.reason === "missing_transaction_hash" || response.httpStatus === 202;
      if (isMissingHash) {
        s.unsureStepIndex = s.saved;
        if (s.phase !== "unsure") s.phase = "saving";
        if (s.pendingHash === null && s.unsureTimer === undefined) this.ensureUnsureDeadlineTimer(s, run);
      } else if (s.pendingHash !== null || s.unsureStepIndex !== null || s.saved > 0) {
        if (s.phase !== "unsure") s.phase = "saving";
      } else {
        if (!this.canPromptNow(s)) {
          this.withdrawPreSendPrompt(s.tld);
          return;
        }
        s.preSendWaiting = true;
        s.phase = "preparing";
      }
      this.callbacks.onStateChange();
      this.schedulePoll(s, run, s.planId !== null ? "resume" : "preview");
      return;
    }

    // response.status === "ready"
    // Rule 4: Save again MUST produce a planId different from the uncertain attempt's planId!
    if (s.supersededPlanId !== null && response.planId === s.supersededPlanId) {
      this.enterUnsure(s, run);
      return;
    }
    s.supersededPlanId = null;

    const confirmedStep = opts.userTriggeredNext && s.planId === response.planId && s.saved === response.completed;
    if (!s.pendingHash && s.activeAttemptId && response.completed > s.saved) {
      this.store.apply(s.tld, {
        kind: "advance", id: s.activeAttemptId, planId: response.planId,
        step: response.completed, total: response.effects.length, block: response.checkedBlock?.number,
      });
    }
    s.planId = response.planId;
    s.expectedSigner = response.expectedSigner;
    s.steps = Math.max(response.effects.length, response.completed + 1, 1);
    s.saved = response.completed;
    if (s.unsureStepIndex !== response.completed) s.pollAttempt = 0;

    if (response.ownerApprovalRequired) {
      this.clearTimers(s);
      this.releaseSaveLock(s);
      s.walletDeadlineMonoMs = null;
      s.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (s.pendingStepIndex !== null && response.completed > s.pendingStepIndex) {
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.hasInvokedSendTransaction = false;
    }
    if (s.unsureStepIndex !== null && response.completed > s.unsureStepIndex) {
      s.unsureStepIndex = null;
      s.hasInvokedSendTransaction = false;
      if (s.unsureTimer !== undefined) {
        clearTimeout(s.unsureTimer);
        s.unsureTimer = undefined;
      }
    }

    if (s.unsureStepIndex === response.completed) {
      if (s.phase !== "unsure") s.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(s, run, "resume");
      return;
    }

    // Pin stepCheckedBlock to the issued request / newly advanced step; never let same-step
    // polling above keep raising the Save again threshold on a moving safe head.
    if (response.checkedBlock) {
      s.stepCheckedBlock = maxBlockNumber(s.stepCheckedBlock, response.checkedBlock.number);
    }

    if ((response.completed > 0 || opts.userTriggeredNext) && !confirmedStep) {
      s.preSendWaiting = false;
      s.phase = "next";
      this.callbacks.onStateChange();
      return;
    }

    if (response.completed === 0 && !opts.allowImmediateWallet && !opts.userTriggeredNext) {
      if (s.preSendWaiting) {
        s.preSendWaiting = false;
        if (!this.canPromptNow(s)) {
          this.endSession(s);
          this.callbacks.onStateChange();
          return;
        }
      } else {
        s.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
    }

    s.preSendWaiting = false;
    await this.executeWalletCall(s, run, response, {
      switchCount: opts.switchCount,
      expiryRefreshCount: opts.expiryRefreshCount,
      requestStartedAtMonoMs: opts.requestStartedAtMonoMs,
    });
  }

  private async executeWalletCall(
    s: TldSaveSession,
    run: SaveRun,
    ready: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
    opts: {
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
      readonly requestStartedAtMonoMs: number;
    },
  ): Promise<void> {
    if (!this.isActiveRun(s, run)) return;
    const lock = s.releaseLock;
    const isPromptAllowed = () => lock !== null && s.releaseLock === lock &&
      !run.promptCancelled && this.isActiveRun(s, run) && this.canPromptNow(s);
    if (!isPromptAllowed()) {
      if (ready.completed > 0) s.phase = "next";
      else this.endSession(s);
      this.callbacks.onStateChange();
      return;
    }

    const field = verifiedField(ready, s.initialRequest);
    const fields = field && [field];
    if (hasDetachedEvidence(this.store.inspect(s.tld), fields)) {
      this.stopForDelivery(s);
      return;
    }

    // Rule 9: monotonic performance.now() from REQUEST START, bounded by min(45s, floor(expiresInSeconds)).
    const serverSec = ready.expiresInSeconds;
    const hasKnownLifetime =
      typeof serverSec === "number" && Number.isFinite(serverSec) && Math.floor(serverSec) > 0;
    const budgetMs = hasKnownLifetime
      ? Math.min(this.readyFreshnessMs, Math.floor(serverSec) * 1000)
      : 0;
    const isExpired = () =>
      !hasKnownLifetime || this.monotonicNowMs() - opts.requestStartedAtMonoMs >= budgetMs;

    if (isExpired()) {
      if (opts.expiryRefreshCount >= MAX_EXPIRY_REFRESHES) {
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      s.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(s, run, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      return;
    }

    // Finding 7: Start the single non-resetting 2m deadline ONCE before eth_accounts/getChainId/switchChain/send.
    this.ensureUnsureDeadlineTimer(s, run);

    let connectedAccount: string | null = null;
    try {
      connectedAccount = await this.wallet.getAccount();
    } catch {
      connectedAccount = null;
    }
    if (!isPromptAllowed()) return;
    if (!connectedAccount || connectedAccount.toLowerCase() !== ready.expectedSigner.toLowerCase()) {
      this.clearTimers(s);
      s.walletDeadlineMonoMs = null;
      s.unsureStepIndex = null;
      this.releaseSaveLock(s);
      s.walletLabel = formatShortAddress(ready.expectedSigner);
      s.phase = "wrong-wallet";
      this.callbacks.onStateChange();
      return;
    }

    let currentChain: number | null = null;
    try {
      currentChain = await this.wallet.getChainId();
    } catch {
      currentChain = null;
    }
    if (!isPromptAllowed()) return;
    if (currentChain === null) {
      this.clearTimers(s);
      s.walletDeadlineMonoMs = null;
      this.releaseSaveLock(s);
      s.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    if (currentChain !== ready.call.chainId) {
      if (!this.wallet.switchChain || opts.switchCount >= MAX_SWITCH_RECHECKS) {
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      try {
        const record = this.store.inspect(s.tld);
        if (!this.store.canPrompt(record, run.prior, fields)) {
          if (hasDetachedEvidence(record, fields)) return this.stopForDelivery(s);
          const current = record.active;
          if (current) this.adoptCurrentAttempt(current, { openSheet: s.sheetOpen, keepReleaseLock: s.releaseLock });
          else this.showChanged(s);
          return;
        }
        await this.wallet.switchChain(ready.call.chainId);
      } catch (error: unknown) {
        if (!this.isActiveRun(s, run) || run.promptCancelled) return;
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        s.unsureStepIndex = null;
        this.releaseSaveLock(s);
        s.phase =
          ready.completed > 0 ? "part" : isWalletUserRejectedError(error) ? "rejected" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      if (!isPromptAllowed()) return;

      let switchedChain: number | null = null;
      let switchedAccount: string | null = null;
      try {
        [switchedChain, switchedAccount] = await Promise.all([
          this.wallet.getChainId(),
          this.wallet.getAccount(),
        ]);
      } catch {
        switchedChain = null;
        switchedAccount = null;
      }
      if (!isPromptAllowed()) return;
      if (!switchedAccount || switchedAccount.toLowerCase() !== ready.expectedSigner.toLowerCase()) {
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        this.releaseSaveLock(s);
        s.walletLabel = formatShortAddress(ready.expectedSigner);
        s.phase = "wrong-wallet";
        this.callbacks.onStateChange();
        return;
      }
      if (switchedChain === null || switchedChain !== ready.call.chainId) {
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      s.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(s, run, {
        userTriggeredNext: true,
        switchCount: opts.switchCount + 1,
        expiryRefreshCount: opts.expiryRefreshCount,
      });
      return;
    }

    if (isExpired()) {
      if (opts.expiryRefreshCount >= MAX_EXPIRY_REFRESHES) {
        this.clearTimers(s);
        s.walletDeadlineMonoMs = null;
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      s.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(s, run, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      return;
    }

    // Reserve the single current attempt record with full-hash placeholder probe before wallet (Rule 3).
    const attemptId = this.createAttemptId();
    const request = s.initialRequest ?? {
      review: { operator: ready.expectedSigner, enrollmentEpoch: 0, safeBlockNumber: "0", safeBlockHash: `0x${"0".repeat(64)}` },
      changes: {},
    };
    const checkedBlockNumber = ready.checkedBlock?.number ?? s.stepCheckedBlock ?? undefined;
    if (checkedBlockNumber) s.stepCheckedBlock = maxBlockNumber(s.stepCheckedBlock, checkedBlockNumber);
    const attemptBase: OperatorCurrentAttemptRecord = {
      attemptId, field,
      tld: s.tld,
      planId: ready.planId,
      stepIndex: ready.completed,
      totalSteps: s.steps,
      binding: { operator: request.review.operator, enrollmentEpoch: request.review.enrollmentEpoch },
      request,
      ...(s.baseline ? { baseline: s.baseline } : {}),
      ...(checkedBlockNumber ? { checkedBlockNumber } : {}),
      createdAtMs: this.client.nowMs(),
      transactionHash: null,
    };
    const prior = run.prior;
    if (!this.store.apply(s.tld, { kind: "reserve", expected: prior, attempt: attemptBase }, run)) {
      const record = this.store.inspect(s.tld);
      if (hasDetachedEvidence(record, fields)) return this.stopForDelivery(s);
      const current = record.active;
      if (current) {
        this.adoptCurrentAttempt(current, { openSheet: s.sheetOpen, keepReleaseLock: s.releaseLock });
        return;
      }
      this.clearTimers(s);
      s.walletDeadlineMonoMs = null;
      this.releaseSaveLock(s);
      s.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    s.activeAttemptId = attemptId;
    run.unissuedReservationId = attemptId;
    s.phase = "wallet";
    // R6/R8: Clear unissuedReservationId synchronously at the exact eth_sendTransaction boundary!
    const markSent = () => {
      run.unissuedReservationId = null;
      s.hasInvokedSendTransaction = true;
      this.store.follow(run);
    };
    if (!this.wallet.reportsSendBoundary) markSent();
    this.ensureUnsureDeadlineTimer(s, run);
    this.callbacks.onStateChange();

    let expiredDuringWalletReads = false;
    let sendResult: Awaited<ReturnType<OperatorWalletSigner["sendCall"]>>;
    try {
      sendResult = await this.wallet.sendCall(ready.call, {
        canStillPrompt: () => {
          if (!isPromptAllowed()) return false;
          const record = this.store.inspect(s.tld);
          if (record.active?.attemptId !== attemptId || !this.store.canPrompt(record, run.prior, fields)) return false;
          if (s.phase === "unsure") return false;
          if (s.walletDeadlineMonoMs !== null && this.monotonicNowMs() >= s.walletDeadlineMonoMs) {
            return false;
          }
          if (isExpired()) {
            expiredDuringWalletReads = true;
            return false;
          }
          return true;
        },
        onBeforeSendTransaction: markSent,
      });
    } catch (error: unknown) {
      sendResult = isWalletUserRejectedError(error)
        ? { status: "rejected" }
        : { status: "ambiguous", reason: error instanceof Error ? error.message : "wallet_error" };
    }
    run.unissuedReservationId = null;

    const isStillActiveRun = this.isActiveRun(s, run) && s.activeAttemptId === attemptId;

    if (sendResult.status === "sent") {
      const item: HashDelivery = {
        attemptId, field, tld: s.tld, planId: ready.planId, stepIndex: ready.completed,
        transactionHash: sendResult.transactionHash,
      };
      this.store.apply(s.tld, { kind: "hash", item });
      this.checkDetachedReceipts(s.tld);
      if (!isStillActiveRun) {
        // The wallet callback owns exactly this delivery, even after dismissal.
        void this.deliverLateHash(item, 0);
        return;
      }

      if (s.unsureTimer !== undefined) {
        clearTimeout(s.unsureTimer);
        s.unsureTimer = undefined;
      }
      s.walletDeadlineMonoMs = null;
      s.pendingHash = sendResult.transactionHash;
      s.pendingStepIndex = ready.completed;
      s.unsureStepIndex = null;
      s.pollAttempt = 0;
      s.phase = "saving";
      this.callbacks.onStateChange();
      void this.runResume(s, run, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
      return;
    }

    const declined = sendResult.status === "rejected" || sendResult.status === "wrong-wallet" ||
      sendResult.status === "failed" || sendResult.status === "cancelled";
    if (declined) this.store.apply(s.tld, {
      kind: "decline", id: attemptId, expected: attemptBase, rejected: sendResult.status === "rejected",
    });

    if (!isStillActiveRun) {
      const owner = this.sessions.get(s.tld);
      // A newer prompt can decline first, leaving this attempt adopted by a
      // different run. Only that exact owner may dismiss its now-empty recovery.
      if (declined && owner?.phase === "unsure" && owner.activeAttemptId === attemptId &&
          owner.planId === ready.planId && !this.store.inspect(s.tld).active) {
        this.endSession(owner);
        this.callbacks.onStateChange();
      }
      return;
    }

    if (declined) {
      run.prior = prior;
      const record = this.store.inspect(s.tld);
      if (sendResult.status === "cancelled" && isPromptAllowed() && hasDetachedEvidence(record, fields)) {
        return this.stopForDelivery(s);
      }
      const previous = record.active;
      s.activeAttemptId = previous?.attemptId ?? null;
      if (previous && (previous.state !== "next_part" || sendResult.status === "cancelled")) {
        this.adoptCurrentAttempt(previous, { openSheet: s.sheetOpen });
        return;
      }
      s.hasInvokedSendTransaction = false;
      s.unsureStepIndex = null;
      // Finding 4: Expiry refresh inside the wallet adapter MUST NOT reset or extend the 2-minute deadline!
      if (sendResult.status === "cancelled" && expiredDuringWalletReads && isPromptAllowed()) {
        if (opts.expiryRefreshCount < MAX_EXPIRY_REFRESHES) {
          s.phase = "preparing";
          this.callbacks.onStateChange();
          await this.runResume(s, run, {
            userTriggeredNext: true,
            switchCount: opts.switchCount,
            expiryRefreshCount: opts.expiryRefreshCount + 1,
          });
          return;
        }
        s.walletDeadlineMonoMs = null;
        if (s.unsureTimer !== undefined) {
          clearTimeout(s.unsureTimer);
          s.unsureTimer = undefined;
        }
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
      } else {
        s.walletDeadlineMonoMs = null;
        if (s.unsureTimer !== undefined) {
          clearTimeout(s.unsureTimer);
          s.unsureTimer = undefined;
        }
        if (sendResult.status === "cancelled") {
          if (ready.completed > 0) s.phase = "next";
          else if (isPromptAllowed()) this.showChanged(s);
          else this.endSession(s);
        } else if (sendResult.status === "rejected") {
          this.releaseSaveLock(s);
          s.phase = ready.completed > 0 ? "part" : "rejected";
        } else if (sendResult.status === "wrong-wallet") {
          this.releaseSaveLock(s);
          s.walletLabel = formatShortAddress(ready.expectedSigner);
          s.phase = "wrong-wallet";
        } else {
          this.releaseSaveLock(s);
          s.phase = ready.completed > 0 ? "part" : "failed";
        }
      }
      this.callbacks.onStateChange();
      return;
    }

    // Ambiguous send: keep { transactionHash: null } record and stay on saving/unsure (holding the save's lock!).
    s.unsureStepIndex = ready.completed;
    s.pollAttempt = 0;
    if ((s.phase as SavePhase) !== "unsure") s.phase = "saving";
    this.callbacks.onStateChange();
    this.schedulePoll(s, run, "resume");
  }
}
