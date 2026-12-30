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

export interface OperatorCurrentAttemptRecord {
  readonly attemptId: string;
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly binding: { readonly operator: string; readonly enrollmentEpoch: number };
  readonly request: OperatorWritePreviewRequest;
  readonly baseline?: OperatorWriteBaseline;
  readonly replacesConflictId?: string;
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
  readonly replacesConflictId?: string;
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
  readonly onSaveCompleted: (tld: string, request: OperatorWritePreviewRequest | null) => void;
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

const STORAGE_PREFIX = "pirate:names:operator-write:v1:";
const DELIVERY_PREFIX = "pirate:names:operator-write-delivery:v1:";
const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 10_000;
const DEFAULT_UNSURE_AFTER_MS = 120_000;
const DEFAULT_READY_FRESHNESS_MS = 45_000;
const MAX_SWITCH_RECHECKS = 2;
const MAX_EXPIRY_REFRESHES = 2;
const MAX_POST_UNMOUNT_DELIVERY_RETRIES = 5;
const FULL_HASH_PLACEHOLDER = `0x${"f".repeat(64)}`;

export function writeStorageKey(tld: string): string {
  return `${STORAGE_PREFIX}${tld.toLowerCase()}`;
}

export function writeDeliveryQueueKey(tld: string): string {
  return `${DELIVERY_PREFIX}${tld.toLowerCase()}`;
}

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

const memoryDeliveriesByStorage = new WeakMap<
  OperatorWriteStorage,
  Map<string, OperatorPendingHashDelivery>
>();

type HashPostResult =
  | { readonly kind: "response"; readonly response: OperatorWriteResponse }
  | { readonly kind: "forbidden" }
  | { readonly kind: "conflict" }
  | { readonly kind: "error"; readonly error: unknown };

const inFlightHashPostsByStorage = new WeakMap<
  OperatorWriteStorage,
  Map<string, Promise<HashPostResult>>
>();

function getMemoryDeliveries(storage: OperatorWriteStorage): Map<string, OperatorPendingHashDelivery> {
  let map = memoryDeliveriesByStorage.get(storage);
  if (!map) {
    map = new Map<string, OperatorPendingHashDelivery>();
    memoryDeliveriesByStorage.set(storage, map);
  }
  return map;
}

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

function parseCurrentAttempt(raw: string | null): OperatorCurrentAttemptRecord | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    if (
      typeof p.attemptId !== "string" ||
      typeof p.tld !== "string" ||
      typeof p.planId !== "string" ||
      typeof p.stepIndex !== "number" ||
      typeof p.totalSteps !== "number" ||
      typeof p.createdAtMs !== "number"
    ) {
      return null;
    }
    const tx = p.transactionHash;
    if (tx !== null && typeof tx !== "string") return null;
    const binding = p.binding as Record<string, unknown> | undefined;
    const request = p.request as OperatorWritePreviewRequest | undefined;
    if (
      !binding ||
      typeof binding.operator !== "string" ||
      typeof binding.enrollmentEpoch !== "number" ||
      !request ||
      typeof request !== "object"
    ) {
      return null;
    }
    return {
      attemptId: p.attemptId,
      tld: p.tld,
      planId: p.planId,
      stepIndex: p.stepIndex,
      totalSteps: p.totalSteps,
      binding: { operator: binding.operator, enrollmentEpoch: binding.enrollmentEpoch },
      request,
      ...(typeof p.replacesConflictId === "string" ? { replacesConflictId: p.replacesConflictId } : {}),
      ...(p.baseline && typeof p.baseline === "object"
        ? { baseline: p.baseline as OperatorWriteBaseline }
        : {}),
      ...(typeof p.checkedBlockNumber === "string" && /^\d+$/u.test(p.checkedBlockNumber)
        ? { checkedBlockNumber: p.checkedBlockNumber }
        : {}),
      ...(p.awaitingNextPart === true ? { awaitingNextPart: true } : {}),
      createdAtMs: p.createdAtMs,
      transactionHash: tx,
    };
  } catch {
    return null;
  }
}

function parseDeliveryList(raw: string | null): OperatorPendingHashDelivery[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: OperatorPendingHashDelivery[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.attemptId === "string" &&
        typeof r.tld === "string" &&
        typeof r.planId === "string" &&
        typeof r.stepIndex === "number" &&
        typeof r.transactionHash === "string"
      ) {
        out.push({
          attemptId: r.attemptId,
          tld: r.tld,
          planId: r.planId,
          stepIndex: r.stepIndex,
          transactionHash: r.transactionHash,
          conflict: r.conflict === true,
          ...(typeof r.checkedBlockNumber === "string" && /^\d+$/u.test(r.checkedBlockNumber)
            ? { checkedBlockNumber: r.checkedBlockNumber }
            : {}),
          ...(r.request && typeof r.request === "object"
            ? { request: r.request as OperatorWritePreviewRequest }
            : {}),
          ...(typeof r.replacesConflictId === "string" ? { replacesConflictId: r.replacesConflictId } : {}),
          ...(r.baseline && typeof r.baseline === "object"
            ? { baseline: r.baseline as OperatorWriteBaseline }
            : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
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

/** Clarification B: Every run owns its own object. An older run can ONLY put a returned hash
 * onto the delivery list — it can never touch phase, timer, lock, or the current record. */
interface SaveRun {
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
  /** Exact ID of the superseded null-hash attempt, kept until replacement has a final outcome. */
  supersededAttemptId: string | null;
  /** Non-null only for a restored conflict-only view so it can clear ONLY its own delivery entry. */
  conflictDeliveryId: string | null;
  /** Plan ID that Save again must NOT reuse (Rule 4). */
  supersededPlanId: string | null;
  /** Fresh review on a strictly newer safe block of the same binding, enabling Save again (Clarification A). */
  newerReviewForAgain: OperatorWriteReview | null;
  newerChangesForAgain: OperatorWritePreviewRequest["changes"] | null;
  /** Actual server checkedBlock.number for the current/uncertain step (floor for Save again). */
  stepCheckedBlock: string | null;
  snapshotReadFailed: boolean;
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
  private readonly storage: OperatorWriteStorage;
  private readonly lock: OperatorWriteLock | null;
  private readonly pollBaseMs: number;
  private readonly maxPollMs: number;
  private readonly unsureAfterMs: number;
  private readonly monotonicNowMs: () => number;
  private readonly readyFreshnessMs: number;
  private readonly callbacks: OperatorWriteControllerOptions;
  private readonly sessions = new Map<string, TldSaveSession>();
  /** Module-scoped in-memory mirror of delivery-only hashes when storage fails (Rule 7). */
  private readonly memoryDeliveries: Map<string, OperatorPendingHashDelivery>;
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
    this.storage = options.storage ?? createBrowserWriteStorage();
    this.memoryDeliveries = getMemoryDeliveries(this.storage);
    this.inFlightHashPosts = getInFlightHashPosts(this.storage);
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
      canSaveAgain: s.phase === "unsure" && s.newerReviewForAgain !== null && s.initialRequest !== null,
      snapshotReadFailed: s.phase === "unsure" && s.snapshotReadFailed,
    };
  }

  openSheet(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.sheetOpen = true;
    this.callbacks.onStateChange();
    if (s.phase === "unsure" && s.newerReviewForAgain === null && s.unsureSnapshotTimer === undefined) {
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
        this.removeCurrentAttempt(s.tld, unsentId);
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
    const deliveries = this.readDeliveries(tld);
    const existing = this.sessions.get(tld);
    const canRestoreSession =
      !existing ||
      (!existing.sheetOpen &&
        existing.phase !== "saving" &&
        existing.phase !== "unsure" &&
        existing.phase !== "wallet" &&
        existing.phase !== "preparing" &&
        existing.phase !== "next");

    if (canRestoreSession) {
      const current = this.readCurrentAttempt(tld);
      if (current) {
        const matchingDelivery = deliveries.find((d) => d.attemptId === current.attemptId);
        if (matchingDelivery?.conflict) {
          this.removeCurrentAttempt(tld, current.attemptId);
          this.adoptConflictDelivery(matchingDelivery, { openSheet: false });
        } else if (current.awaitingNextPart === true) {
          this.adoptCurrentAttempt(current, { openSheet: false, phase: "next" });
        } else if (current.transactionHash !== null) {
          this.adoptCurrentAttempt(current, { openSheet: false, phase: "saving" });
        } else if (matchingDelivery && !matchingDelivery.conflict) {
          this.reconcileCurrentAttemptHash(tld, current.attemptId, matchingDelivery.transactionHash);
          this.adoptCurrentAttempt(
            { ...current, transactionHash: matchingDelivery.transactionHash },
            { openSheet: false, phase: "saving" },
          );
        } else {
          void this.restoreNullHashAttempt(tld, current);
        }
      } else {
        const conflictDelivery = deliveries.find((d) => d.conflict);
        if (conflictDelivery) {
          this.adoptConflictDelivery(conflictDelivery, { openSheet: false });
        }
      }
    }

    // Drain any remaining unacked delivery-only hashes NOT already owned by the active saving session.
    if (deliveries.some((d) => !d.conflict)) {
      void this.drainDeliveries(tld);
    }
  }

  /** Returns true if storage holds an unresolved attempt or conflict for `tld`. */
  hasPersistedPending(tld: string): boolean {
    if (this.readCurrentAttempt(tld) !== null) return true;
    return this.readDeliveries(tld).some((entry) => entry.conflict);
  }

  private getPendingRequestForTld(tld: string): OperatorWritePreviewRequest | null {
    const live = this.sessions.get(tld)?.initialRequest;
    if (live) return live;
    const stored = this.readCurrentAttempt(tld);
    if (stored?.request) return stored.request;
    const conflict = this.readDeliveries(tld).find((entry) => entry.conflict);
    return conflict?.request ?? null;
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
        this.removeCurrentAttempt(s.tld, unsentId);
        if (s.activeAttemptId === unsentId) s.activeAttemptId = null;
      }
      this.endSession(s);
    }
    for (const t of this.deliveryTimers.values()) clearTimeout(t);
    this.deliveryTimers.clear();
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
        if (s.phase === "unsure" && s.newerReviewForAgain === null && s.unsureSnapshotTimer === undefined) {
          void this.pollUnsureSnapshot(s, s.run, 0);
        }
        return;
      }
      s = this.createSession(tld, action.request, action.baseline ?? null);
    } else if (action.kind === "confirm") {
      if (!s || s.phase !== "next" || !s.planId) return;
    } else if (action.kind === "again") {
      if (!s || s.phase !== "unsure" || !s.newerReviewForAgain || !s.initialRequest) return;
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
    const expectedSupersededId = action.kind === "again" ? (expectedAttemptId ?? s.supersededAttemptId) : s.supersededAttemptId;
    const againReview = action.kind === "again" ? s.newerReviewForAgain : null;
    const againChanges = action.kind === "again" ? s.newerChangesForAgain : null;
    const uncertainReq = s.initialRequest;
    const uncertainPlanId = s.planId;
    const confirmedStep = s.saved;

    // Immediately supersede any previous run (cancels old prompt, switch, Check again, and poll).
    const run = this.newRun(s);
    this.clearTimers(s);
    s.walletDeadlineMonoMs = null;
    s.pollAttempt = 0;
    s.promptWithdrawn = false;
    s.sheetOpen = true;
    s.phase = "preparing";
    if (action.kind === "again") {
      s.supersededAttemptId = expectedSupersededId;
      s.newerReviewForAgain = null;
      s.unsureStepIndex = null;
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.hasInvokedSendTransaction = false;
    }
    this.callbacks.onStateChange();

    void (async () => {
      let newlyAcquiredLock = false;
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
        newlyAcquiredLock = true;
      }

      // First step under the lock: read storage & delivery evidence and reconcile (Rule 2).
      const stored = this.readCurrentAttempt(tld);
      const deliveries = this.readDeliveries(tld);
      if (!stored) {
        const conflict = deliveries.find((d) => d.conflict);
        if (conflict && (action.kind !== "again" || conflict.attemptId !== s.conflictDeliveryId)) {
          this.adoptConflictDelivery(conflict, { openSheet: true });
          return;
        }
        if ((action.kind === "again" && s.conflictDeliveryId && !conflict) ||
            (action.kind === "confirm" && newlyAcquiredLock)) {
          // A different editor finished or removed the work this sheet displayed.
          this.endSession(s);
          this.callbacks.onStateChange();
          this.callbacks.onSaveConflict(tld);
          return;
        }
      } else {
        const matchingDelivery = deliveries.find((d) => d.attemptId === stored.attemptId);
        if (matchingDelivery?.conflict) {
          this.removeCurrentAttempt(tld, stored.attemptId);
          this.releaseSaveLock(s);
          this.adoptConflictDelivery(matchingDelivery, { openSheet: true });
          return;
        }
        if (stored.awaitingNextPart === true) {
          if (action.kind === "confirm" && uncertainPlanId === stored.planId && confirmedStep === stored.stepIndex) {
            // Proceeding to confirm the persisted next part under the acquired lock!
            s.supersededAttemptId = stored.attemptId;
          } else {
            this.adoptCurrentAttempt(stored, { openSheet: true, phase: "next", keepReleaseLock: s.releaseLock });
            return;
          }
        } else if (stored.transactionHash !== null) {
          this.adoptCurrentAttempt(stored, { openSheet: true, phase: "saving", keepReleaseLock: s.releaseLock });
          return;
        } else if (matchingDelivery && !matchingDelivery.conflict) {
          this.reconcileCurrentAttemptHash(tld, stored.attemptId, matchingDelivery.transactionHash);
          this.adoptCurrentAttempt(
            { ...stored, transactionHash: matchingDelivery.transactionHash },
            { openSheet: true, phase: "saving", keepReleaseLock: s.releaseLock },
          );
          return;
        } else if (action.kind !== "again") {
          this.adoptCurrentAttempt(stored, { openSheet: true, phase: "unsure", keepReleaseLock: s.releaseLock });
          return;
        } else if (expectedSupersededId === null || (newlyAcquiredLock && stored.attemptId !== expectedSupersededId)) {
          // Conflict-only tab (expectedSupersededId === null) NEVER replaces another tab's unresolved attempt!
          this.adoptCurrentAttempt(stored, { openSheet: true, phase: "unsure", keepReleaseLock: s.releaseLock });
          return;
        } else if (againReview) {
          if (!sameBinding(againReview, stored.request.review)) {
            const conflictId = s.conflictDeliveryId;
            this.newRun(s);
            this.removeCurrentAttempt(tld, stored.attemptId);
            this.removeDelivery(tld, stored.attemptId);
            if (conflictId !== null) this.removeDelivery(tld, conflictId);
            s.conflictDeliveryId = null;
            s.supersededAttemptId = null;
            this.releaseSaveLock(s);
            s.phase = "changed";
            this.callbacks.onStateChange();
            this.callbacks.onSaveConflict(tld);
            return;
          }
          const storedFloor = maxBlockNumber(stored.checkedBlockNumber, stored.request.review.safeBlockNumber);
          if (!isStrictlyNewerBlock(againReview.safeBlockNumber, storedFloor)) {
            this.adoptCurrentAttempt(stored, { openSheet: true, phase: "unsure", keepReleaseLock: s.releaseLock });
            return;
          }
        }
      }

      if (action.kind === "again") {
        if (!againReview || !uncertainReq) {
          this.releaseSaveLock(s);
          s.phase = "changed";
          this.callbacks.onStateChange();
          return;
        }
        s.initialRequest = { review: againReview, changes: againChanges ?? uncertainReq.changes };
        s.supersededPlanId = uncertainPlanId ?? s.supersededPlanId;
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
    return { id: ++this.nextRunId, cancelled: false, promptCancelled: false, unissuedReservationId: null };
  }

  private newRun(s: TldSaveSession): SaveRun {
    s.run.cancelled = true;
    s.run.promptCancelled = true;
    s.activeAttemptId = null;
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
      supersededAttemptId: null,
      conflictDeliveryId: null,
      supersededPlanId: null,
      newerReviewForAgain: null,
      newerChangesForAgain: null,
      stepCheckedBlock: null,
      snapshotReadFailed: false,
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

  // --- Storage: one current attempt per TLD + separate delivery-only queue ---

  private readCurrentAttempt(tld: string): OperatorCurrentAttemptRecord | null {
    try {
      return parseCurrentAttempt(this.storage.getItem(writeStorageKey(tld)));
    } catch {
      return null;
    }
  }

  private writeCurrentAttemptDurable(record: OperatorCurrentAttemptRecord): boolean {
    const key = writeStorageKey(record.tld);
    const serialized = JSON.stringify(record);
    try {
      this.storage.setItem(key, serialized);
      return this.storage.getItem(key) === serialized;
    } catch {
      return false;
    }
  }

  private reserveCurrentAttemptBeforeWallet(record: OperatorCurrentAttemptRecord): boolean {
    const probe: OperatorCurrentAttemptRecord = { ...record, transactionHash: FULL_HASH_PLACEHOLDER };
    if (!this.writeCurrentAttemptDurable(probe)) return false;
    if (!this.writeCurrentAttemptDurable(record)) {
      this.removeCurrentAttempt(record.tld, record.attemptId);
      return false;
    }
    return true;
  }

  private removeCurrentAttempt(tld: string, expectedAttemptId: string): void {
    const current = this.readCurrentAttempt(tld);
    if (!current || current.attemptId !== expectedAttemptId) return;
    try {
      this.storage.removeItem(writeStorageKey(tld));
    } catch {
      // Ignore removal errors.
    }
  }

  /** Reconcile a matching null-hash current attempt with its returned hash without ever touching another attempt.
   * Returns true if no matching null record exists or the hash is now durably written; false if storage failed. */
  private reconcileCurrentAttemptHash(
    tld: string,
    expectedAttemptId: string,
    transactionHash: string,
  ): boolean {
    const current = this.readCurrentAttempt(tld);
    if (!current || current.attemptId !== expectedAttemptId) return true;
    if (current.transactionHash !== null) return true;
    return this.writeCurrentAttemptDurable({ ...current, transactionHash });
  }

  private readDeliveries(tld: string): OperatorPendingHashDelivery[] {
    let stored: OperatorPendingHashDelivery[] = [];
    try {
      stored = parseDeliveryList(this.storage.getItem(writeDeliveryQueueKey(tld)));
    } catch {
      stored = [];
    }
    const byId = new Map<string, OperatorPendingHashDelivery>();
    for (const d of stored) byId.set(d.attemptId, d);
    for (const d of this.memoryDeliveries.values()) {
      if (d.tld === tld) byId.set(d.attemptId, d);
    }
    return [...byId.values()];
  }

  private saveDeliveries(tld: string, list: readonly OperatorPendingHashDelivery[]): boolean {
    const key = writeDeliveryQueueKey(tld);
    if (list.length === 0) {
      try {
        this.storage.removeItem(key);
      } catch {
        // Ignore removal errors.
      }
      return true;
    }
    const serialized = JSON.stringify(list);
    try {
      this.storage.setItem(key, serialized);
      return this.storage.getItem(key) === serialized;
    } catch {
      return false;
    }
  }

  private enqueueDelivery(
    entry: OperatorPendingHashDelivery,
    options: { readonly drain?: boolean } = {},
  ): void {
    const list = this.readDeliveries(entry.tld);
    const next = [...list.filter((d) => d.attemptId !== entry.attemptId), entry];
    const ok = this.saveDeliveries(entry.tld, next);
    if (!ok) this.memoryDeliveries.set(entry.attemptId, entry);
    else this.memoryDeliveries.delete(entry.attemptId);
    if (!entry.conflict && options.drain !== false) {
      const prevTimer = this.deliveryTimers.get(entry.tld);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
        this.deliveryTimers.delete(entry.tld);
      }
      void this.drainDeliveries(entry.tld);
    }
  }

  private removeDelivery(tld: string, attemptId: string): void {
    this.memoryDeliveries.delete(attemptId);
    const list = this.readDeliveries(tld);
    const next = list.filter((d) => d.attemptId !== attemptId);
    if (next.length !== list.length) this.saveDeliveries(tld, next);
  }

  private retireConflict(tld: string, id: string): void {
    if (this.readDeliveries(tld).some((delivery) => delivery.attemptId === id && delivery.conflict)) {
      this.removeDelivery(tld, id);
    }
  }

  /** Single reconciliation path across mounted, late, and restored delivery responses (Review 6/7).
   * Rechecks permanent conflict AFTER awaits so a delayed 200 can NEVER erase a marked conflict. */
  private reconcileDeliveryOutcome(
    item: OperatorPendingHashDelivery,
    outcome: "complete" | "noop" | "receipt_unconfirmed" | "step_advanced" | "conflict",
    advancedReady?: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
  ): void {
    if (outcome === "conflict") {
      this.enqueueDelivery({ ...item, conflict: true }, { drain: false });
      this.removeCurrentAttempt(item.tld, item.attemptId);
      return;
    }
    // Never let a late non-conflict response erase an already-marked permanent conflict!
    const existing = this.readDeliveries(item.tld).find((d) => d.attemptId === item.attemptId);
    if (existing?.conflict) {
      this.removeCurrentAttempt(item.tld, item.attemptId);
      return;
    }
    if (outcome === "receipt_unconfirmed") {
      const savedToCurrent = this.reconcileCurrentAttemptHash(
        item.tld,
        item.attemptId,
        item.transactionHash,
      );
      if (savedToCurrent) {
        this.removeDelivery(item.tld, item.attemptId);
      }
      return;
    }
    if (outcome === "step_advanced" && advancedReady) {
      // R9: Persist next-part continuation across unmount/remount so Confirm the next part is never lost!
      this.removeDelivery(item.tld, item.attemptId);
      const current = this.readCurrentAttempt(item.tld);
      const baseRequest = current?.attemptId === item.attemptId ? current.request : item.request;
      if (current && current.attemptId !== item.attemptId) {
        return;
      }
      if (baseRequest) {
        this.writeCurrentAttemptDurable({
          attemptId: item.attemptId,
          tld: item.tld,
          planId: advancedReady.planId,
          stepIndex: advancedReady.completed,
          totalSteps: Math.max(advancedReady.effects.length, advancedReady.completed + 1, 1),
          binding: {
            operator: baseRequest.review.operator,
            enrollmentEpoch: baseRequest.review.enrollmentEpoch,
          },
          request: baseRequest,
          baseline: current?.baseline ?? item.baseline,
          replacesConflictId: current?.replacesConflictId ?? item.replacesConflictId,
          ...(advancedReady.checkedBlock?.number
            ? { checkedBlockNumber: advancedReady.checkedBlock.number }
            : item.checkedBlockNumber
              ? { checkedBlockNumber: item.checkedBlockNumber }
              : {}),
          awaitingNextPart: true,
          createdAtMs: current?.createdAtMs ?? this.client.nowMs(),
          transactionHash: null,
        });
      } else {
        this.removeCurrentAttempt(item.tld, item.attemptId);
      }
      return;
    }
    // A replacement can finish after its page has gone away.
    if (item.replacesConflictId && (outcome === "complete" || outcome === "noop")) {
      this.retireConflict(item.tld, item.replacesConflictId);
    }
    this.removeCurrentAttempt(item.tld, item.attemptId);
    this.removeDelivery(item.tld, item.attemptId);
  }

  /** Single shared per-attempt hash POST operation across runResume, mounted drain, and post-unmount retries (R8).
   * Joins any in-flight promise for the same (tld, attemptId, transactionHash) and propagates retry/conflict to all callers. */
  private postAttemptHashOnce(item: OperatorPendingHashDelivery): Promise<HashPostResult> {
    if (this.forbidden) return Promise.resolve({ kind: "forbidden" });
    const key = hashPostKey(item.tld, item.attemptId, item.transactionHash);
    const existingPromise = this.inFlightHashPosts.get(key);
    if (existingPromise) return existingPromise;

    const existingDelivery = this.readDeliveries(item.tld).find((d) => d.attemptId === item.attemptId);
    if (existingDelivery?.conflict) {
      this.removeCurrentAttempt(item.tld, item.attemptId);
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
        if (res.status === "conflict") {
          this.reconcileDeliveryOutcome(item, "conflict");
          return { kind: "response", response: res };
        }
        if (res.status === "complete" || res.status === "noop") {
          this.reconcileDeliveryOutcome(item, res.status);
          return { kind: "response", response: res };
        }
        if (res.status === "waiting" && res.httpStatus !== 503 && res.reason === "receipt_unconfirmed") {
          this.reconcileDeliveryOutcome(item, "receipt_unconfirmed");
          return { kind: "response", response: res };
        }
        if (res.status === "ready" && res.completed > item.stepIndex) {
          this.reconcileDeliveryOutcome(item, "step_advanced", res);
          return { kind: "response", response: res };
        }
        return { kind: "response", response: res };
      } catch (error: unknown) {
        if (error instanceof OperatorNamesError && error.status === 403) {
          return { kind: "forbidden" };
        }
        if (error instanceof OperatorNamesError && error.status === 409) {
          this.reconcileDeliveryOutcome(item, "conflict");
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

  /** Shared delivery response handler backed by `postAttemptHashOnce` so remounts join in-flight POSTs and propagate retries. */
  private async deliverOneEntry(item: OperatorPendingHashDelivery): Promise<"done" | "conflict" | "retry"> {
    if (this.forbidden) return "done";
    const stillPending = this.readDeliveries(item.tld).find(
      (d) => d.attemptId === item.attemptId && !d.conflict,
    );
    if (!stillPending) return "done";

    const result = await this.postAttemptHashOnce(stillPending);
    if (this.forbidden) return "done";
    if (result.kind === "forbidden") {
      if (!this.disposed) {
        this.enterForbidden();
        this.callbacks.onForbidden();
      }
      return "done";
    }
    if (result.kind === "conflict" || (result.kind === "response" && result.response.status === "conflict")) {
      if (!this.disposed) {
        const active = this.sessions.get(item.tld);
        if (active && active.activeAttemptId === item.attemptId) {
          this.clearTimers(active);
          active.pendingHash = null;
          active.walletDeadlineMonoMs = null;
          active.conflictDeliveryId = item.attemptId;
          this.enterUnsure(active, active.run);
        } else if (!active) {
          this.adoptConflictDelivery({ ...stillPending, conflict: true }, { openSheet: false });
        }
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

  private async deliverPostUnmount(item: OperatorPendingHashDelivery, attempt: number): Promise<void> {
    if (this.forbidden) return;
    const outcome = await this.deliverOneEntry(item);
    if (outcome !== "retry" || attempt >= MAX_POST_UNMOUNT_DELIVERY_RETRIES || this.forbidden) return;
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
    setTimeout(() => {
      void this.deliverPostUnmount(item, attempt + 1);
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
    const active = this.sessions.get(tld);
    const activeOwnedAttemptId =
      active && active.pendingHash !== null && active.activeAttemptId !== null
        ? active.activeAttemptId
        : null;
    const pending = this.readDeliveries(tld).filter(
      (d) => !d.conflict && d.attemptId !== activeOwnedAttemptId,
    );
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

  private async restoreNullHashAttempt(tld: string, record: OperatorCurrentAttemptRecord): Promise<void> {
    if (!this.lock) {
      this.adoptCurrentAttempt(record, { openSheet: false, phase: "unsure" });
      return;
    }
    const held = await this.lock.isHeld(writeStorageKey(tld));
    if (this.disposed || this.forbidden) return;
    if (!held) {
      this.adoptCurrentAttempt(record, { openSheet: false, phase: "unsure" });
    } else {
      const s = this.adoptCurrentAttempt(record, { openSheet: false, phase: "wallet" });
      this.waitForLockThenInspect(s, s.run);
    }
  }

  private adoptCurrentAttempt(
    record: OperatorCurrentAttemptRecord,
    opts: {
      readonly openSheet: boolean;
      readonly phase: "saving" | "unsure" | "wallet" | "next";
      readonly keepReleaseLock?: (() => void) | null;
    },
  ): TldSaveSession {
    const prev = this.sessions.get(record.tld);
    if (prev) {
      prev.run.cancelled = true;
      prev.run.promptCancelled = true;
      this.clearTimers(prev);
      if (prev.releaseLock && prev.releaseLock !== opts.keepReleaseLock) {
        this.releaseSaveLock(prev);
      }
    }
    const s: TldSaveSession = {
      tld: record.tld,
      run: this.createRun(),
      phase: opts.phase,
      sheetOpen: opts.openSheet,
      planId: record.planId,
      activeAttemptId: opts.phase === "next" ? null : record.attemptId,
      supersededAttemptId: null,
      conflictDeliveryId: record.replacesConflictId ?? null,
      supersededPlanId: null,
      newerReviewForAgain: null,
      newerChangesForAgain: null,
      stepCheckedBlock: record.checkedBlockNumber ?? record.request.review.safeBlockNumber,
      snapshotReadFailed: false,
      steps: Math.max(record.totalSteps, 1),
      saved: record.stepIndex,
      expectedSigner: prev?.expectedSigner ?? null,
      walletLabel: prev?.walletLabel,
      pendingHash: opts.phase === "next" ? null : record.transactionHash,
      pendingStepIndex: opts.phase !== "next" && record.transactionHash ? record.stepIndex : null,
      unsureStepIndex: opts.phase === "unsure" && record.transactionHash === null ? record.stepIndex : null,
      initialRequest: record.request,
      baseline: record.baseline ?? null,
      submittedTiers: record.request.changes.tiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      unsureSnapshotTimer: undefined,
      walletDeadlineMonoMs: null,
      controller: undefined,
      releaseLock: opts.keepReleaseLock ?? null,
      hasInvokedSendTransaction: false,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(record.tld, s);
    if (opts.phase === "unsure") {
      this.enterUnsure(s, s.run);
    } else {
      this.callbacks.onStateChange();
      if (opts.phase === "saving") {
        void this.runResume(s, s.run, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
      }
    }
    return s;
  }

  private adoptConflictDelivery(
    entry: OperatorPendingHashDelivery,
    opts: { readonly openSheet: boolean },
  ): TldSaveSession {
    const s = this.createSession(entry.tld, entry.request ?? null, entry.baseline ?? null);
    s.sheetOpen = opts.openSheet;
    s.planId = entry.planId;
    s.activeAttemptId = null;
    s.conflictDeliveryId = entry.attemptId;
    s.stepCheckedBlock = entry.checkedBlockNumber ?? entry.request?.review.safeBlockNumber ?? null;
    s.steps = Math.max(entry.stepIndex + 1, 1);
    s.saved = entry.stepIndex;
    s.unsureStepIndex = entry.stepIndex;
    this.enterUnsure(s, s.run);
    return s;
  }

  /** Revalidate storage & memory evidence for `attemptId` after an async read; if a hash arrived
   * (e.g. from a disposed controller), adopt it into `saving` instead of clearing or offering Save again. */
  private adoptLatePersistedHashIfPresent(s: TldSaveSession, attemptId: string | null): boolean {
    if (attemptId === null) return false;
    const latestCurrent = this.readCurrentAttempt(s.tld);
    const latestDelivery = this.readDeliveries(s.tld).find((d) => d.attemptId === attemptId);
    if (latestCurrent?.attemptId === attemptId && latestCurrent.awaitingNextPart) {
      this.adoptCurrentAttempt(latestCurrent, { openSheet: s.sheetOpen, phase: "next", keepReleaseLock: s.releaseLock });
      return true;
    }
    if (latestDelivery?.conflict) {
      s.conflictDeliveryId = attemptId;
      return false;
    }
    const hash =
      latestCurrent && latestCurrent.attemptId === attemptId && latestCurrent.transactionHash !== null
        ? latestCurrent.transactionHash
        : latestDelivery && !latestDelivery.conflict
          ? latestDelivery.transactionHash
          : null;
    if (!hash) return false;
    if (latestCurrent && latestCurrent.attemptId === attemptId) {
      this.reconcileCurrentAttemptHash(s.tld, attemptId, hash);
      this.adoptCurrentAttempt(
        { ...latestCurrent, transactionHash: hash },
        { openSheet: s.sheetOpen, phase: "saving", keepReleaseLock: s.releaseLock },
      );
      return true;
    }
    if (latestDelivery && s.initialRequest) {
      this.adoptCurrentAttempt(
        {
          attemptId,
          tld: s.tld,
          planId: latestDelivery.planId,
          stepIndex: latestDelivery.stepIndex,
          totalSteps: s.steps,
          binding: {
            operator: s.initialRequest.review.operator,
            enrollmentEpoch: s.initialRequest.review.enrollmentEpoch,
          },
          request: latestDelivery.request ?? s.initialRequest,
          baseline: latestDelivery.baseline ?? s.baseline ?? undefined,
          replacesConflictId: latestDelivery.replacesConflictId,
          ...(latestDelivery.checkedBlockNumber ? { checkedBlockNumber: latestDelivery.checkedBlockNumber } : {}),
          createdAtMs: this.client.nowMs(),
          transactionHash: hash,
        },
        { openSheet: s.sheetOpen, phase: "saving", keepReleaseLock: s.releaseLock },
      );
      return true;
    }
    return false;
  }

  /** Clarification A: Enter `unsure` and calmly poll policy/overrides while the sheet is open
   * until a strictly newer safe block of the same binding is read (`canSaveAgain = true`). */
  private enterUnsure(s: TldSaveSession, run: SaveRun): void {
    s.phase = "unsure";
    s.newerReviewForAgain = null;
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
    // Legacy data may still be checked explicitly, but never authorizes a new wallet call.
    const applied = check.status === "applied" && (manual || Boolean(s.baseline));
    s.newerReviewForAgain = check.status === "eligible" ? check.review : null;
    s.newerChangesForAgain = check.status === "eligible" ? check.remainingChanges : null;
    s.snapshotReadFailed = check.status === "incomplete";
    if (!applied && check.status !== "binding_changed") {
      this.callbacks.onStateChange();
      return;
    }
    const checkedId = s.activeAttemptId;
    this.newRun(s);
    this.clearTimers(s);
    if (checkedId) this.removeCurrentAttempt(s.tld, checkedId);
    if (s.supersededAttemptId) this.removeCurrentAttempt(s.tld, s.supersededAttemptId);
    if (s.conflictDeliveryId) this.retireConflict(s.tld, s.conflictDeliveryId);
    s.supersededAttemptId = null;
    s.conflictDeliveryId = null;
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
      s.newerReviewForAgain = null;
      s.snapshotReadFailed = true;
      this.callbacks.onStateChange();
      scheduleNext();
      return;
    }
    if (!isSameUnsureOwner()) return;
    if (this.adoptLatePersistedHashIfPresent(s, checkedAttemptId)) return;

    this.applyUnsureSnapshot(s, fresh, false);
    if (!s.newerReviewForAgain) scheduleNext();
  }

  /** Rule 2: Waiting tab shows "Confirm in your wallet", waits for lock, reconciles storage & delivery
   * with the exact same logic as restore, and NEVER opens the wallet by itself (empty -> idle). */
  private waitForLockThenInspect(s: TldSaveSession, run: SaveRun): void {
    if (!this.lock || !this.isActiveRun(s, run)) return;
    s.phase = "wallet";
    this.callbacks.onStateChange();
    void this.lock.acquire(writeStorageKey(s.tld), async () => {
      if (!this.isActiveRun(s, run)) return;
      const deliveries = this.readDeliveries(s.tld);
      const stored = this.readCurrentAttempt(s.tld);
      if (stored) {
        const matchingDelivery = deliveries.find((d) => d.attemptId === stored.attemptId);
        if (matchingDelivery?.conflict) {
          this.removeCurrentAttempt(s.tld, stored.attemptId);
          this.adoptConflictDelivery(matchingDelivery, { openSheet: s.sheetOpen });
          return;
        }
        if (stored.awaitingNextPart === true) {
          this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen, phase: "next" });
          return;
        }
        if (stored.transactionHash !== null) {
          this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen, phase: "saving" });
          return;
        }
        if (matchingDelivery && !matchingDelivery.conflict) {
          this.reconcileCurrentAttemptHash(s.tld, stored.attemptId, matchingDelivery.transactionHash);
          this.adoptCurrentAttempt(
            { ...stored, transactionHash: matchingDelivery.transactionHash },
            { openSheet: s.sheetOpen, phase: "saving" },
          );
          return;
        }
        this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen, phase: "unsure" });
        return;
      }
      const conflictDelivery = deliveries.find((d) => d.conflict);
      if (conflictDelivery) {
        this.adoptConflictDelivery(conflictDelivery, { openSheet: s.sheetOpen });
        return;
      }
      this.endSession(s);
      this.callbacks.onStateChange();
    });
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
        if (!s.newerReviewForAgain) restartBoundedPoll();
      } catch (error: unknown) {
        if (error instanceof OperatorNamesError && error.status === 403) {
          this.enterForbidden();
          this.callbacks.onForbidden();
          return;
        }
        if (!isSameUnsureOwner()) return;
        s.newerReviewForAgain = null;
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
          if (preSendAttemptId !== null) this.removeCurrentAttempt(s.tld, preSendAttemptId);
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
        conflict: false,
        ...(s.stepCheckedBlock ? { checkedBlockNumber: s.stepCheckedBlock } : {}),
        ...(s.initialRequest ? { request: s.initialRequest } : {}),
        ...(s.baseline ? { baseline: s.baseline } : {}),
        ...(s.conflictDeliveryId ? { replacesConflictId: s.conflictDeliveryId } : {}),
      });
      if (!this.isActiveRun(s, run)) return;
      if (result.kind === "forbidden") {
        this.enterForbidden();
        this.callbacks.onForbidden();
        return;
      }
      if (result.kind === "conflict") {
        this.clearTimers(s);
        this.releaseSaveLock(s);
        s.pendingHash = null;
        s.pendingStepIndex = null;
        s.walletDeadlineMonoMs = null;
        s.conflictDeliveryId = attemptId;
        this.enterUnsure(s, run);
        this.callbacks.onSaveConflict(s.tld);
        return;
      }
      if (result.kind === "error") {
        this.handleTransportError(s, run, result.error, "resume");
        return;
      }
      // Recheck conflict state before continuing a waiting response so a marked conflict is NEVER replayed!
      const markedConflict = this.readDeliveries(s.tld).some(
        (d) => d.attemptId === attemptId && d.conflict,
      );
      if (markedConflict && result.response.status === "waiting") {
        this.clearTimers(s);
        this.releaseSaveLock(s);
        s.pendingHash = null;
        s.pendingStepIndex = null;
        s.walletDeadlineMonoMs = null;
        s.conflictDeliveryId = attemptId;
        this.enterUnsure(s, run);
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
      const completedAttemptId = s.activeAttemptId;
      const completedSupersededId = s.supersededAttemptId;
      const completedConflictId = s.conflictDeliveryId;
      this.newRun(s);
      this.clearTimers(s);
      if (completedAttemptId !== null) {
        this.removeCurrentAttempt(s.tld, completedAttemptId);
        this.removeDelivery(s.tld, completedAttemptId);
      }
      if (completedSupersededId !== null) {
        this.removeCurrentAttempt(s.tld, completedSupersededId);
        this.removeDelivery(s.tld, completedSupersededId);
      }
      if (completedConflictId !== null) {
        this.removeDelivery(s.tld, completedConflictId);
      }
      s.supersededAttemptId = null;
      s.conflictDeliveryId = null;
      this.releaseSaveLock(s);
      s.planId = response.planId;
      s.saved = response.completed;
      s.steps = Math.max(response.effects?.length ?? response.completed, 1);
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.unsureStepIndex = null;
      s.newerReviewForAgain = null;
      s.walletDeadlineMonoMs = null;
      s.hasInvokedSendTransaction = false;
      s.preSendWaiting = false;
      s.phase = "done";
      this.callbacks.onStateChange();
      this.callbacks.onSaveCompleted(s.tld, s.initialRequest);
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
      if (hadSubmittedHash && s.planId && s.activeAttemptId) {
        this.reconcileDeliveryOutcome(
          {
            attemptId: s.activeAttemptId,
            tld: s.tld,
            planId: s.planId,
            stepIndex: s.pendingStepIndex ?? s.saved,
            transactionHash: s.pendingHash!,
            conflict: true,
            ...(s.stepCheckedBlock ? { checkedBlockNumber: s.stepCheckedBlock } : {}),
            ...(s.initialRequest ? { request: s.initialRequest } : {}),
            ...(s.baseline ? { baseline: s.baseline } : {}),
          },
          "conflict",
        );
        s.conflictDeliveryId = s.activeAttemptId;
      }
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
      if (!hadSubmittedHash && !response.blockedPrice && s.supersededPlanId !== null) {
        // Permanent replacement refusal (e.g. protected_hold): clear only our own matching stuck null-hash record
        // under ownership so a later unrelated save is permitted without losing any returned hash.
        if (s.supersededAttemptId !== null) {
          this.removeCurrentAttempt(s.tld, s.supersededAttemptId);
          this.removeDelivery(s.tld, s.supersededAttemptId);
          s.supersededAttemptId = null;
        }
        const current = this.readCurrentAttempt(s.tld);
        if (
          current &&
          current.transactionHash === null &&
          (current.attemptId === s.activeAttemptId || current.planId === s.supersededPlanId)
        ) {
          this.removeCurrentAttempt(s.tld, current.attemptId);
        }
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
      if (
        s.activeAttemptId &&
        s.pendingHash !== null &&
        s.planId !== null &&
        response.httpStatus !== 503 &&
        response.reason === "receipt_unconfirmed"
      ) {
        this.reconcileDeliveryOutcome(
          {
            attemptId: s.activeAttemptId,
            tld: s.tld,
            planId: s.planId,
            stepIndex: s.pendingStepIndex ?? s.saved,
            transactionHash: s.pendingHash,
            conflict: false,
            ...(s.initialRequest ? { request: s.initialRequest } : {}),
            ...(s.baseline ? { baseline: s.baseline } : {}),
          },
          "receipt_unconfirmed",
        );
      }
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
    if (opts.userTriggeredNext && !confirmedStep && s.supersededAttemptId) {
      const continuation = this.readCurrentAttempt(s.tld);
      if (continuation?.awaitingNextPart && continuation.attemptId === s.supersededAttemptId &&
          continuation.planId === response.planId && response.completed > continuation.stepIndex) {
        this.writeCurrentAttemptDurable({
          ...continuation,
          stepIndex: response.completed,
          totalSteps: response.effects.length,
          checkedBlockNumber: response.checkedBlock?.number ?? continuation.checkedBlockNumber,
        });
      }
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
      // Next-part continuation (`awaitingNextPart: true`) was already persisted by `reconcileDeliveryOutcome`.
      if (s.activeAttemptId !== null) this.removeDelivery(s.tld, s.activeAttemptId);
      s.activeAttemptId = null;
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.hasInvokedSendTransaction = false;
    }
    if (s.unsureStepIndex !== null && response.completed > s.unsureStepIndex) {
      const current = this.readCurrentAttempt(s.tld);
      if (current && current.transactionHash === null && current.attemptId === s.activeAttemptId && current.planId === response.planId) {
        this.writeCurrentAttemptDurable({
          ...current,
          awaitingNextPart: true,
          stepIndex: response.completed,
          totalSteps: s.steps,
          checkedBlockNumber: response.checkedBlock?.number ?? current.checkedBlockNumber,
          transactionHash: null,
        });
      }
      s.activeAttemptId = null;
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
    const isPromptAllowed = () => !run.promptCancelled && this.isActiveRun(s, run) && this.canPromptNow(s);
    if (!isPromptAllowed()) {
      if (ready.completed > 0) s.phase = "next";
      else this.endSession(s);
      this.callbacks.onStateChange();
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
      attemptId,
      tld: s.tld,
      planId: ready.planId,
      stepIndex: ready.completed,
      totalSteps: s.steps,
      binding: { operator: request.review.operator, enrollmentEpoch: request.review.enrollmentEpoch },
      request,
      ...(s.baseline ? { baseline: s.baseline } : {}),
      ...(s.conflictDeliveryId ? { replacesConflictId: s.conflictDeliveryId } : {}),
      ...(checkedBlockNumber ? { checkedBlockNumber } : {}),
      createdAtMs: this.client.nowMs(),
      transactionHash: null,
    };
    if (!this.reserveCurrentAttemptBeforeWallet(attemptBase)) {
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
    if (!this.wallet.reportsSendBoundary) {
      run.unissuedReservationId = null;
      s.hasInvokedSendTransaction = true;
    }
    this.ensureUnsureDeadlineTimer(s, run);
    this.callbacks.onStateChange();

    let expiredDuringWalletReads = false;
    let sendResult: Awaited<ReturnType<OperatorWalletSigner["sendCall"]>>;
    try {
      sendResult = await this.wallet.sendCall(ready.call, {
        canStillPrompt: () => {
          if (!isPromptAllowed()) return false;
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
        onBeforeSendTransaction: () => {
          run.unissuedReservationId = null;
          s.hasInvokedSendTransaction = true;
        },
      });
    } catch (error: unknown) {
      sendResult = isWalletUserRejectedError(error)
        ? { status: "rejected" }
        : { status: "ambiguous", reason: error instanceof Error ? error.message : "wallet_error" };
    }
    run.unissuedReservationId = null;

    const isStillActiveRun = this.isActiveRun(s, run) && s.activeAttemptId === attemptId;

    if (sendResult.status === "sent") {
      const deliveryEntry: OperatorPendingHashDelivery = {
        attemptId,
        tld: s.tld,
        planId: ready.planId,
        stepIndex: ready.completed,
        transactionHash: sendResult.transactionHash,
        conflict: false,
        checkedBlockNumber,
        request,
        baseline: attemptBase.baseline,
        replacesConflictId: attemptBase.replacesConflictId,
      };
      if (!isStillActiveRun) {
        this.reconcileCurrentAttemptHash(s.tld, attemptId, sendResult.transactionHash);
        if (this.disposed && !this.forbidden) {
          this.enqueueDelivery(deliveryEntry, { drain: false });
          void this.deliverPostUnmount(deliveryEntry, 0);
        } else {
          this.enqueueDelivery(deliveryEntry);
        }
        return;
      }

      const storedOk = this.writeCurrentAttemptDurable({
        ...attemptBase,
        transactionHash: sendResult.transactionHash,
      });
      if (!storedOk) this.enqueueDelivery(deliveryEntry, { drain: false });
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

    // Golden invariant: an older run's non-sent answer NEVER touches phase, timer, lock, or current record.
    if (!isStillActiveRun) {
      if (
        this.disposed &&
        (sendResult.status === "rejected" ||
          sendResult.status === "wrong-wallet" ||
          sendResult.status === "failed" ||
          sendResult.status === "cancelled")
      ) {
        this.removeCurrentAttempt(s.tld, attemptId);
      }
      return;
    }

    if (
      sendResult.status === "rejected" ||
      sendResult.status === "wrong-wallet" ||
      sendResult.status === "failed" ||
      sendResult.status === "cancelled"
    ) {
      this.removeCurrentAttempt(s.tld, attemptId);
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
