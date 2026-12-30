// C2 write + wallet flow controller implementing Q2C1-SAVE-RULES-FINAL.md (Track Q2c-1).
// One visible save per TLD, one Web Lock owned by the save (no fallback), one current attempt
// record per TLD, a small separate delivery-only queue for unacked hashes, and monotonic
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
} from "./operator-names-client.ts";
import { isWalletUserRejectedError, type OperatorWalletSigner } from "./operator-wallet.ts";
import { buildWriteReview, doesSafeSnapshotMatchRequest } from "./operator-write-codec.ts";

export interface OperatorCurrentAttemptRecord {
  readonly attemptId: string;
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly binding: { readonly operator: string; readonly enrollmentEpoch: number };
  readonly request: OperatorWritePreviewRequest;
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
  readonly request?: OperatorWritePreviewRequest;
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
}

export interface FreshTldSnapshot {
  readonly policy: OperatorPolicyResponse | null;
  readonly overrides: OperatorOverridesResponse | null;
}

export interface OperatorWriteControllerOptions {
  readonly client: OperatorNamesClient;
  readonly wallet: OperatorWalletSigner;
  readonly storage?: OperatorWriteStorage;
  /** Cross-tab exclusive Web Lock. Defaults to `navigator.locks`; fails closed if unavailable. */
  readonly lock?: OperatorWriteLock | null;
  readonly pollBaseMs?: number;
  readonly maxPollMs?: number;
  readonly unsureAfterMs?: number;
  readonly monotonicNowMs?: () => number;
  readonly readyFreshnessMs?: number;
  readonly canPromptWallet?: (tld: string) => boolean;
  readonly readFreshSnapshot?: (tld: string) => Promise<FreshTldSnapshot>;
  readonly onStateChange: () => void;
  readonly onSaveCompleted: (tld: string) => void;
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

const ATTEMPT_PREFIX = "pirate:operator-names:attempt:";
const DELIVERIES_PREFIX = "pirate:operator-names:deliveries:";
const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 15_000;
const DEFAULT_UNSURE_AFTER_MS = 120_000;
const DEFAULT_READY_FRESHNESS_MS = 45_000;
const MAX_SWITCH_RECHECKS = 2;
const MAX_EXPIRY_REFRESHES = 2;
const FULL_HASH_PLACEHOLDER = `0x${"f".repeat(64)}`;

export function writeStorageKey(tld: string): string {
  return `${ATTEMPT_PREFIX}${tld}`;
}

export function writeDeliveryQueueKey(tld: string): string {
  return `${DELIVERIES_PREFIX}${tld}`;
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

function getMemoryDeliveries(storage: OperatorWriteStorage): Map<string, OperatorPendingHashDelivery> {
  let map = memoryDeliveriesByStorage.get(storage);
  if (!map) {
    map = new Map<string, OperatorPendingHashDelivery>();
    memoryDeliveriesByStorage.set(storage, map);
  }
  return map;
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
      queues.delete(key);
      held.delete(key);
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
    isHeld: async (key) => held.has(key),
  };
}

export function createWebWriteLock(): OperatorWriteLock | null {
  const locks =
    typeof globalThis.navigator !== "undefined" && "locks" in globalThis.navigator
      ? globalThis.navigator.locks
      : undefined;
  if (!locks || typeof locks.request !== "function") return null;
  return {
    async tryAcquire(key, fn) {
      let acquired = false;
      await locks.request(key, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        acquired = true;
        await fn();
      });
      return acquired ? "acquired" : "busy";
    },
    async acquire(key, fn) {
      await locks.request(key, async () => {
        await fn();
      });
    },
    async isHeld(key) {
      let busy = true;
      await locks.request(key, { ifAvailable: true }, (lock) => {
        busy = !lock;
      });
      return busy;
    },
  };
}

function parseCurrentAttempt(raw: string | null): OperatorCurrentAttemptRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    const b = r.binding as Record<string, unknown> | undefined;
    if (
      typeof r.attemptId !== "string" ||
      typeof r.tld !== "string" ||
      typeof r.planId !== "string" ||
      typeof r.stepIndex !== "number" ||
      typeof r.totalSteps !== "number" ||
      typeof r.createdAtMs !== "number" ||
      (r.transactionHash !== null && typeof r.transactionHash !== "string") ||
      !b ||
      typeof b.operator !== "string" ||
      typeof b.enrollmentEpoch !== "number" ||
      !r.request ||
      typeof r.request !== "object"
    ) {
      return null;
    }
    return {
      attemptId: r.attemptId,
      tld: r.tld,
      planId: r.planId,
      stepIndex: r.stepIndex,
      totalSteps: r.totalSteps,
      binding: { operator: b.operator, enrollmentEpoch: b.enrollmentEpoch },
      request: r.request as OperatorWritePreviewRequest,
      createdAtMs: r.createdAtMs,
      transactionHash: r.transactionHash,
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
          ...(r.request && typeof r.request === "object"
            ? { request: r.request as OperatorWritePreviewRequest }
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

interface PromptCancelToken {
  cancelled: boolean;
}

interface TldSaveSession {
  readonly tld: string;
  gen: number;
  phase: SavePhase;
  sheetOpen: boolean;
  planId: string | null;
  activeAttemptId: string | null;
  /** Plan ID that Save again must NOT reuse (Rule 4). */
  supersededPlanId: string | null;
  steps: number;
  saved: number;
  expectedSigner: string | null;
  walletLabel: string | undefined;
  pendingHash: string | null;
  pendingStepIndex: number | null;
  unsureStepIndex: number | null;
  initialRequest: OperatorWritePreviewRequest | null;
  submittedTiers: readonly OperatorWritePricePair[] | null;
  pollAttempt: number;
  pollTimer: ReturnType<typeof setTimeout> | undefined;
  unsureTimer: ReturnType<typeof setTimeout> | undefined;
  walletDeadlineMonoMs: number | null;
  saveAgainRetryTimer: ReturnType<typeof setTimeout> | undefined;
  waitingForNewerBlock: boolean;
  saveAgainReadFailed: boolean;
  controller: AbortController | undefined;
  /** One Web Lock handle owned by this save from Save press until the save ends (Rule 1). */
  releaseLock: (() => void) | null;
  hasInvokedSendTransaction: boolean;
  activePromptCancel: PromptCancelToken | null;
  preSendWaiting: boolean;
  promptWithdrawn: boolean;
}

const MAX_POST_UNMOUNT_DELIVERY_RETRIES = 5;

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
  private nextGen = 0;
  private nextAttemptSeq = 0;
  private disposed = false;
  private forbidden = false;

  constructor(options: OperatorWriteControllerOptions) {
    this.client = options.client;
    this.wallet = options.wallet;
    this.storage = options.storage ?? createBrowserWriteStorage();
    this.memoryDeliveries = getMemoryDeliveries(this.storage);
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
    return { tld: s.tld, open: s.sheetOpen, phase: s.phase, steps: s.steps, saved: s.saved, wallet: s.walletLabel, banner };
  }

  openSheet(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.sheetOpen = true;
    this.callbacks.onStateChange();
  }

  closeSheet(tld: string): void {
    const s = this.sessions.get(tld);
    if (!s) return;
    s.sheetOpen = false;
    if (s.activePromptCancel) {
      s.activePromptCancel.cancelled = true;
      s.activePromptCancel = null;
    }
    if (s.waitingForNewerBlock) {
      s.waitingForNewerBlock = false;
      s.promptWithdrawn = true;
      s.gen = ++this.nextGen;
      this.clearTimers(s);
      this.releaseSaveLock(s);
      s.phase = "unsure";
      this.callbacks.onStateChange();
      return;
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
    if (s.activePromptCancel) {
      s.activePromptCancel.cancelled = true;
      s.activePromptCancel = null;
    }
    if (s.waitingForNewerBlock) {
      s.waitingForNewerBlock = false;
      s.gen = ++this.nextGen;
      this.clearTimers(s);
      this.releaseSaveLock(s);
      s.phase = "unsure";
      this.callbacks.onStateChange();
      return;
    }
    if (this.hasPostSendActivity(s)) return;
    if (s.phase === "preparing" || s.phase === "wallet") {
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
    // Drain any unacked delivery-only hashes first (Rule 5).
    const deliveries = this.readDeliveries(tld);
    if (deliveries.some((d) => !d.conflict)) {
      void this.drainDeliveries(tld);
    }
    const existing = this.sessions.get(tld);
    if (
      existing &&
      (existing.sheetOpen ||
        existing.phase === "saving" ||
        existing.phase === "unsure" ||
        existing.phase === "wallet" ||
        existing.phase === "preparing" ||
        existing.phase === "next")
    ) {
      return;
    }
    const current = this.readCurrentAttempt(tld);
    if (current) {
      if (current.transactionHash !== null) {
        this.adoptCurrentAttempt(current, { openSheet: false, phase: "saving" });
        return;
      }
      void this.restoreNullHashAttempt(tld, current);
      return;
    }
    // Finding 6: persisted permanent 409 conflict stays visible as `unsure` across reload without auto-replay.
    const conflictDelivery = deliveries.find((d) => d.conflict);
    if (conflictDelivery) {
      this.adoptConflictDelivery(conflictDelivery, { openSheet: false });
    }
  }

  /** Rule 1 & 2: Acquire the per-TLD Web Lock on Save press BEFORE preview; read storage first under lock. */
  startSave(tld: string, request: OperatorWritePreviewRequest): void {
    if (this.disposed || this.forbidden) return;
    const existing = this.sessions.get(tld);
    if (
      existing &&
      (existing.phase === "saving" ||
        existing.phase === "unsure" ||
        existing.phase === "wallet" ||
        existing.phase === "preparing" ||
        existing.phase === "next")
    ) {
      existing.sheetOpen = true;
      this.callbacks.onStateChange();
      return;
    }

    const session = this.createSession(tld, request);
    const gen = session.gen;
    if (!this.lock) {
      // No Web Locks -> fail closed (Rule 1).
      session.phase = "failed";
      this.callbacks.onStateChange();
      return;
    }
    this.callbacks.onStateChange();

    void (async () => {
      const release = await this.tryAcquireSaveLock(tld);
      if (!this.isCurrent(session, gen)) {
        release?.();
        return;
      }
      if (!release) {
        // Another tab holds the lock: show "Confirm in your wallet", wait, re-read, NEVER auto-send (Rule 2).
        this.waitForLockThenInspect(session, gen);
        return;
      }
      session.releaseLock = release;

      // First step under the lock: read storage (Rule 2).
      const stored = this.readCurrentAttempt(tld);
      if (stored) {
        if (stored.transactionHash !== null) {
          this.adoptCurrentAttempt(stored, { openSheet: true, phase: "saving", keepReleaseLock: release });
        } else {
          this.adoptCurrentAttempt(stored, { openSheet: true, phase: "unsure", keepReleaseLock: release });
        }
        return;
      }

      // Only empty storage goes on to preview!
      await this.runPreview(session, gen);
    })();
  }

  confirmNext(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const s = this.sessions.get(tld);
    if (!s || s.phase !== "next" || !s.planId) return;
    if (!this.lock) {
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }
    this.clearTimers(s);
    s.gen = ++this.nextGen;
    s.walletDeadlineMonoMs = null;
    s.promptWithdrawn = false;
    s.activePromptCancel = null;
    s.phase = "preparing";
    s.sheetOpen = true;
    const gen = s.gen;
    this.callbacks.onStateChange();

    void (async () => {
      if (!s.releaseLock) {
        const release = await this.tryAcquireSaveLock(tld);
        if (!this.isCurrent(s, gen)) {
          release?.();
          return;
        }
        if (!release) {
          this.waitForLockThenInspect(s, gen);
          return;
        }
        s.releaseLock = release;
        // Finding 1: reconcile storage FIRST under newly acquired lock before prompting for step 2!
        const stored = this.readCurrentAttempt(tld);
        if (stored) {
          this.adoptCurrentAttempt(stored, {
            openSheet: true,
            phase: stored.transactionHash !== null ? "saving" : "unsure",
            keepReleaseLock: release,
          });
          return;
        }
      }
      await this.runResume(s, gen, { userTriggeredNext: true, switchCount: 0, expiryRefreshCount: 0 });
    })();
  }

  checkUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const s = this.sessions.get(tld);
    if (!s || s.phase !== "unsure") return;
    void this.runUnsureCheck(s, s.gen, s.activeAttemptId);
  }

  /** Rule 4: Save again needs moderator press + same operator & enrollment + STRICTLY newer safe block
   * + distinct planId. Until newer safe block arrives, stays on `unsure` and keeps reading (no preview). */
  startAgainFromUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const s = this.sessions.get(tld);
    if (!s || s.phase !== "unsure") return;
    if (s.waitingForNewerBlock) return;
    if (!this.lock) {
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    // Findings 3/4/5: IMMEDIATELY cancel old promptToken, bump gen, and clear activeAttemptId so
    // any late 4001 / switch / Check again is a NO-OP and late hashes go strictly to delivery list.
    const expectedAttemptId = s.activeAttemptId;
    let uncertainReq = s.initialRequest;
    let uncertainPlanId = s.planId;
    if (s.activePromptCancel) {
      s.activePromptCancel.cancelled = true;
      s.activePromptCancel = null;
    }
    this.clearTimers(s);
    s.gen = ++this.nextGen;
    s.activeAttemptId = null;
    s.walletDeadlineMonoMs = null;
    s.waitingForNewerBlock = true;
    s.saveAgainReadFailed = false;
    s.promptWithdrawn = false;
    const gen = s.gen;

    void (async () => {
      // Ensure this save owns the per-TLD Web Lock (keeps existing lock if already held!).
      if (!s.releaseLock) {
        const release = await this.tryAcquireSaveLock(tld);
        if (!this.isCurrent(s, gen)) {
          release?.();
          return;
        }
        if (!release) {
          s.waitingForNewerBlock = false;
          this.waitForLockThenInspect(s, gen);
          return;
        }
        s.releaseLock = release;
        // Finding 2: ALWAYS re-read storage FIRST under a newly acquired lock!
        const stored = this.readCurrentAttempt(tld);
        if (stored) {
          if (stored.transactionHash !== null) {
            s.waitingForNewerBlock = false;
            this.adoptCurrentAttempt(stored, { openSheet: true, phase: "saving", keepReleaseLock: release });
            return;
          }
          if (expectedAttemptId !== null && stored.attemptId !== expectedAttemptId) {
            s.waitingForNewerBlock = false;
            this.adoptCurrentAttempt(stored, { openSheet: true, phase: "unsure", keepReleaseLock: release });
            return;
          }
          uncertainReq = stored.request;
          uncertainPlanId = stored.planId;
        }
      }
      if (!uncertainReq) {
        s.waitingForNewerBlock = false;
        this.releaseSaveLock(s);
        s.phase = "changed";
        this.callbacks.onStateChange();
        return;
      }
      await this.trySaveAgainOnNewerBlock(s, gen, uncertainReq, uncertainPlanId, 0);
    })();
  }

  retry(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const s = this.sessions.get(tld);
    if (!s) return;
    // Finding 8: failed fresh read during Save again lets Try again retry Save again (never reuses old plan).
    if (s.saveAgainReadFailed) {
      s.saveAgainReadFailed = false;
      s.phase = "unsure";
      s.sheetOpen = true;
      this.callbacks.onStateChange();
      this.startAgainFromUnsure(tld);
      return;
    }
    if (this.hasPostSendActivity(s)) return;
    if (!this.lock) {
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }
    this.clearTimers(s);
    s.gen = ++this.nextGen;
    s.walletDeadlineMonoMs = null;
    s.pollAttempt = 0;
    s.promptWithdrawn = false;
    s.activePromptCancel = null;
    s.phase = "preparing";
    s.sheetOpen = true;
    const gen = s.gen;
    this.callbacks.onStateChange();

    void (async () => {
      if (!s.releaseLock) {
        const release = await this.tryAcquireSaveLock(tld);
        if (!this.isCurrent(s, gen)) {
          release?.();
          return;
        }
        if (!release) {
          this.waitForLockThenInspect(s, gen);
          return;
        }
        s.releaseLock = release;
        // Finding 2: ALWAYS re-read storage FIRST under a newly acquired lock!
        const stored = this.readCurrentAttempt(tld);
        if (stored) {
          this.adoptCurrentAttempt(stored, {
            openSheet: true,
            phase: stored.transactionHash !== null ? "saving" : "unsure",
            keepReleaseLock: release,
          });
          return;
        }
      }
      if (s.planId !== null) {
        await this.runResume(s, gen, { userTriggeredNext: true, switchCount: 0, expiryRefreshCount: 0 });
      } else if (s.initialRequest !== null) {
        await this.runPreview(s, gen);
      }
    })();
  }

  clearForTld(tld: string): void {
    const s = this.sessions.get(tld);
    if (s) {
      if (s.activePromptCancel) s.activePromptCancel.cancelled = true;
      this.endSession(s);
    }
    this.callbacks.onStateChange();
  }

  enterForbidden(): void {
    if (this.forbidden) return;
    this.forbidden = true;
    for (const s of [...this.sessions.values()]) {
      if (s.activePromptCancel) s.activePromptCancel.cancelled = true;
      this.endSession(s);
    }
    for (const t of this.deliveryTimers.values()) clearTimeout(t);
    this.deliveryTimers.clear();
    this.callbacks.onStateChange();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of [...this.sessions.values()]) {
      if (s.activePromptCancel) s.activePromptCancel.cancelled = true;
      this.endSession(s);
    }
    for (const t of this.deliveryTimers.values()) clearTimeout(t);
    this.deliveryTimers.clear();
  }

  // --- Private helpers ---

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
    s.gen = ++this.nextGen;
    this.clearTimers(s);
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

  private createSession(tld: string, request: OperatorWritePreviewRequest | null): TldSaveSession {
    const prev = this.sessions.get(tld);
    if (prev) this.endSession(prev);
    const s: TldSaveSession = {
      tld,
      gen: ++this.nextGen,
      phase: "preparing",
      sheetOpen: true,
      planId: null,
      activeAttemptId: null,
      supersededPlanId: null,
      steps: 1,
      saved: 0,
      expectedSigner: null,
      walletLabel: undefined,
      pendingHash: null,
      pendingStepIndex: null,
      unsureStepIndex: null,
      initialRequest: request,
      submittedTiers: request?.changes.tiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      walletDeadlineMonoMs: null,
      saveAgainRetryTimer: undefined,
      waitingForNewerBlock: false,
      saveAgainReadFailed: false,
      controller: undefined,
      releaseLock: null,
      hasInvokedSendTransaction: false,
      activePromptCancel: null,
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
    if (s.saveAgainRetryTimer !== undefined) {
      clearTimeout(s.saveAgainRetryTimer);
      s.saveAgainRetryTimer = undefined;
    }
    s.controller?.abort();
    s.controller = undefined;
  }

  private isCurrent(s: TldSaveSession, gen: number): boolean {
    return !this.disposed && !this.forbidden && s.gen === gen && this.sessions.get(s.tld) === s;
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

  private removeCurrentAttempt(tld: string, expectedAttemptId?: string | null): void {
    const current = this.readCurrentAttempt(tld);
    if (!current) return;
    if (expectedAttemptId && current.attemptId !== expectedAttemptId) return;
    try {
      this.storage.removeItem(writeStorageKey(tld));
    } catch {
      // Ignore removal errors.
    }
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
    if (!ok) {
      // Rule 7: storage failed -> keep in memory in the same delivery list and deliver at once!
      this.memoryDeliveries.set(entry.attemptId, entry);
    } else {
      this.memoryDeliveries.delete(entry.attemptId);
    }
    if (!entry.conflict && options.drain !== false) {
      void this.drainDeliveries(entry.tld);
    }
  }

  private removeDelivery(tld: string, attemptId: string): void {
    this.memoryDeliveries.delete(attemptId);
    const list = this.readDeliveries(tld);
    const next = list.filter((d) => d.attemptId !== attemptId);
    if (next.length !== list.length) this.saveDeliveries(tld, next);
  }

  private clearConflictDeliveries(tld: string): void {
    const list = this.readDeliveries(tld);
    const next = list.filter((d) => !d.conflict);
    for (const d of list) {
      if (d.conflict) this.memoryDeliveries.delete(d.attemptId);
    }
    if (next.length !== list.length) this.saveDeliveries(tld, next);
  }

  /** Shared delivery response handler used both while mounted and after unmount (Finding 6). */
  private async deliverOneEntry(
    item: OperatorPendingHashDelivery,
    options: { readonly allowAfterDispose: boolean },
  ): Promise<"done" | "conflict" | "retry"> {
    if (this.forbidden || (!options.allowAfterDispose && this.disposed)) return "done";
    try {
      const res = await this.client.writeResume(item.tld, {
        planId: item.planId,
        transactionHash: item.transactionHash,
      });
      if (this.forbidden || (!options.allowAfterDispose && this.disposed)) return "done";
      if (res.status === "conflict") {
        this.enqueueDelivery({ ...item, conflict: true }, { drain: false });
        if (!this.disposed) {
          const active = this.sessions.get(item.tld);
          if (active && active.activeAttemptId === item.attemptId) {
            this.clearTimers(active);
            active.pendingHash = null;
            active.walletDeadlineMonoMs = null;
            active.phase = "unsure";
            this.callbacks.onStateChange();
          } else if (!active) {
            this.adoptConflictDelivery({ ...item, conflict: true }, { openSheet: false });
          }
        }
        return "conflict";
      }
      if (
        res.status === "complete" ||
        res.status === "noop" ||
        (res.status === "waiting" && res.reason !== "source_unavailable") ||
        (res.status === "ready" && res.completed > item.stepIndex)
      ) {
        this.removeDelivery(item.tld, item.attemptId);
        this.deliveryAttempts.delete(item.tld);
        return "done";
      }
      return "retry";
    } catch (error: unknown) {
      if (error instanceof OperatorNamesError && error.status === 403) {
        if (!this.disposed) {
          this.enterForbidden();
          this.callbacks.onForbidden();
        }
        return "done";
      }
      return "retry";
    }
  }

  private async deliverPostUnmount(item: OperatorPendingHashDelivery, attempt: number): Promise<void> {
    if (this.forbidden) return;
    const outcome = await this.deliverOneEntry(item, { allowAfterDispose: true });
    if (outcome !== "retry" || attempt >= MAX_POST_UNMOUNT_DELIVERY_RETRIES || this.forbidden) return;
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
    setTimeout(() => {
      void this.deliverPostUnmount(item, attempt + 1);
    }, delayMs);
  }

  /** Rule 5: Delivery-only worker for unacked hashes (with pauses, never triggers a wallet call). */
  private async drainDeliveries(tld: string): Promise<void> {
    if (this.disposed || this.forbidden) return;
    const pending = this.readDeliveries(tld).filter((d) => !d.conflict);
    if (pending.length === 0) return;

    let needsRetry = false;
    for (const item of pending) {
      if (this.disposed || this.forbidden) return;
      const outcome = await this.deliverOneEntry(item, { allowAfterDispose: false });
      if (outcome === "retry") needsRetry = true;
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

  private adoptConflictDelivery(
    entry: OperatorPendingHashDelivery,
    opts: { readonly openSheet: boolean },
  ): TldSaveSession {
    const s = this.createSession(entry.tld, entry.request ?? null);
    s.phase = "unsure";
    s.sheetOpen = opts.openSheet;
    s.planId = entry.planId;
    s.activeAttemptId = null;
    s.steps = Math.max(entry.stepIndex + 1, 1);
    s.saved = entry.stepIndex;
    s.unsureStepIndex = entry.stepIndex;
    this.callbacks.onStateChange();
    return s;
  }

  // --- Adoption, waiting tab, Save again, Check again ---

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
      this.waitForLockThenInspect(s, s.gen);
    }
  }

  private adoptCurrentAttempt(
    record: OperatorCurrentAttemptRecord,
    opts: { readonly openSheet: boolean; readonly phase: "saving" | "unsure" | "wallet"; readonly keepReleaseLock?: (() => void) | null },
  ): TldSaveSession {
    const prev = this.sessions.get(record.tld);
    if (prev) {
      prev.gen = ++this.nextGen;
      this.clearTimers(prev);
      if (prev.releaseLock && prev.releaseLock !== opts.keepReleaseLock) {
        this.releaseSaveLock(prev);
      }
    }
    const s: TldSaveSession = {
      tld: record.tld,
      gen: ++this.nextGen,
      phase: opts.phase,
      sheetOpen: opts.openSheet,
      planId: record.planId,
      activeAttemptId: record.attemptId,
      supersededPlanId: null,
      steps: Math.max(record.totalSteps, 1),
      saved: record.stepIndex,
      expectedSigner: prev?.expectedSigner ?? null,
      walletLabel: prev?.walletLabel,
      pendingHash: record.transactionHash,
      pendingStepIndex: record.transactionHash ? record.stepIndex : null,
      unsureStepIndex: record.transactionHash === null ? record.stepIndex : null,
      initialRequest: record.request,
      submittedTiers: record.request.changes.tiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      walletDeadlineMonoMs: null,
      saveAgainRetryTimer: undefined,
      waitingForNewerBlock: false,
      saveAgainReadFailed: false,
      controller: undefined,
      releaseLock: opts.keepReleaseLock ?? null,
      hasInvokedSendTransaction: false,
      activePromptCancel: null,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(record.tld, s);
    this.callbacks.onStateChange();
    if (opts.phase === "saving") {
      void this.runResume(s, s.gen, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
    }
    return s;
  }

  /** Rule 2: A waiting tab shows "Confirm in your wallet", waits for the lock, re-reads storage,
   * and NEVER opens the wallet by itself (empty storage -> idle). */
  private waitForLockThenInspect(s: TldSaveSession, gen: number): void {
    if (!this.lock || !this.isCurrent(s, gen)) return;
    s.phase = "wallet";
    this.callbacks.onStateChange();
    void this.lock.acquire(writeStorageKey(s.tld), async () => {
      if (!this.isCurrent(s, gen)) return;
      const stored = this.readCurrentAttempt(s.tld);
      if (stored) {
        if (stored.transactionHash !== null) {
          this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen, phase: "saving" });
        } else {
          this.adoptCurrentAttempt(stored, { openSheet: s.sheetOpen, phase: "unsure" });
        }
        return;
      }
      // Empty storage -> idle (close sheet, form as before).
      this.endSession(s);
      this.callbacks.onStateChange();
    });
  }

  private async trySaveAgainOnNewerBlock(
    s: TldSaveSession,
    gen: number,
    uncertainReq: OperatorWritePreviewRequest,
    uncertainPlanId: string | null,
    attempt: number,
  ): Promise<void> {
    if (!this.isCurrent(s, gen)) return;
    if (!this.callbacks.readFreshSnapshot) {
      s.waitingForNewerBlock = false;
      s.saveAgainReadFailed = true;
      this.releaseSaveLock(s);
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    let fresh: FreshTldSnapshot;
    try {
      fresh = await this.callbacks.readFreshSnapshot(s.tld);
    } catch {
      if (!this.isCurrent(s, gen)) return;
      s.waitingForNewerBlock = false;
      s.saveAgainReadFailed = true;
      this.releaseSaveLock(s);
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }
    if (!this.isCurrent(s, gen)) return;

    const freshReview = buildWriteReview(fresh.policy);
    if (!freshReview) {
      s.waitingForNewerBlock = false;
      s.saveAgainReadFailed = true;
      this.releaseSaveLock(s);
      s.phase = s.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    // Rule 4: Require EXACT same operator & enrollmentEpoch.
    if (
      freshReview.operator.toLowerCase() !== uncertainReq.review.operator.toLowerCase() ||
      freshReview.enrollmentEpoch !== uncertainReq.review.enrollmentEpoch
    ) {
      s.waitingForNewerBlock = false;
      s.saveAgainReadFailed = false;
      this.removeCurrentAttempt(s.tld, s.activeAttemptId);
      this.clearConflictDeliveries(s.tld);
      this.releaseSaveLock(s);
      s.phase = "changed";
      this.callbacks.onStateChange();
      this.callbacks.onSaveConflict(s.tld);
      return;
    }

    // Rule 4: Require STRICTLY newer safeBlockNumber before asking C2 for a preview!
    let isStrictlyNewer = false;
    try {
      isStrictlyNewer = BigInt(freshReview.safeBlockNumber) > BigInt(uncertainReq.review.safeBlockNumber);
    } catch {
      isStrictlyNewer = false;
    }
    if (!isStrictlyNewer) {
      // Stay on `unsure` and keep reading with pauses; do NOT ask server for a plan yet!
      const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(attempt, 3), this.maxPollMs);
      s.saveAgainRetryTimer = setTimeout(() => {
        s.saveAgainRetryTimer = undefined;
        void this.trySaveAgainOnNewerBlock(s, gen, uncertainReq, uncertainPlanId, attempt + 1);
      }, delayMs);
      return;
    }

    // Strictly newer safe block arrived -> prepare new preview (preserving the save's ONE Web Lock!).
    s.waitingForNewerBlock = false;
    s.saveAgainReadFailed = false;
    this.clearTimers(s);
    s.initialRequest = { review: freshReview, changes: uncertainReq.changes };
    s.supersededPlanId = uncertainPlanId;
    s.activeAttemptId = null;
    s.planId = null;
    s.pendingHash = null;
    s.pendingStepIndex = null;
    s.unsureStepIndex = null;
    s.walletDeadlineMonoMs = null;
    s.hasInvokedSendTransaction = false;
    s.activePromptCancel = null;
    s.promptWithdrawn = false;
    s.phase = "preparing";
    this.callbacks.onStateChange();
    await this.runPreview(s, gen);
  }

  private async runUnsureCheck(
    s: TldSaveSession,
    gen: number,
    checkedAttemptId: string | null,
  ): Promise<void> {
    if (!this.isCurrent(s, gen)) return;
    if (s.planId) {
      try {
        const res = await this.client.writeResume(s.tld, { planId: s.planId });
        if (!this.isCurrent(s, gen)) return;
        if (res.status === "complete" || res.status === "noop") {
          await this.handleServerResponse(s, gen, res, {
            allowImmediateWallet: false,
            userTriggeredNext: false,
            switchCount: 0,
            expiryRefreshCount: 0,
            requestStartedAtMonoMs: this.monotonicNowMs(),
          });
          return;
        }
      } catch (error: unknown) {
        if (!this.isCurrent(s, gen)) return;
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
        if (!this.isCurrent(s, gen)) return;
        if (doesSafeSnapshotMatchRequest(s.initialRequest, fresh.policy, fresh.overrides)) {
          // Finding 5: IMMEDIATELY cancel promptToken, bump gen, clear activeAttemptId, and remove
          // matched record BEFORE releasing the lock so late hashes go strictly to the delivery list.
          if (s.activePromptCancel) {
            s.activePromptCancel.cancelled = true;
            s.activePromptCancel = null;
          }
          s.gen = ++this.nextGen;
          s.activeAttemptId = null;
          s.waitingForNewerBlock = false;
          s.saveAgainReadFailed = false;
          this.clearTimers(s);
          this.removeCurrentAttempt(s.tld, checkedAttemptId);
          this.clearConflictDeliveries(s.tld);
          this.releaseSaveLock(s);
          s.pendingHash = null;
          s.pendingStepIndex = null;
          s.unsureStepIndex = null;
          s.walletDeadlineMonoMs = null;
          s.hasInvokedSendTransaction = false;
          s.phase = "done";
          this.callbacks.onStateChange();
          this.callbacks.onSaveCompleted(s.tld);
        }
      } catch {
        // Stay in unsure on transient read failure.
      }
    }
  }

  // --- Network & state machine ---

  /** Finding 7: Single non-resetting monotonic 2m deadline per prompt (never extended after a switch). */
  private ensureUnsureDeadlineTimer(s: TldSaveSession, gen: number): void {
    const now = this.monotonicNowMs();
    if (s.walletDeadlineMonoMs === null) {
      s.walletDeadlineMonoMs = now + this.unsureAfterMs;
    }
    if (s.unsureTimer !== undefined) return;
    const remainingMs = Math.max(0, s.walletDeadlineMonoMs - now);
    s.unsureTimer = setTimeout(() => {
      s.unsureTimer = undefined;
      if (!this.isCurrent(s, gen) || s.pendingHash !== null) return;
      if (s.phase === "wallet" || s.phase === "saving" || s.phase === "preparing") {
        s.unsureStepIndex ??= s.saved;
        s.phase = "unsure";
        this.callbacks.onStateChange();
      }
    }, remainingMs);
  }

  private schedulePoll(s: TldSaveSession, gen: number, mode: "resume" | "preview"): void {
    if (!this.isCurrent(s, gen)) return;
    if (s.pollTimer !== undefined) clearTimeout(s.pollTimer);
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(s.pollAttempt, 3), this.maxPollMs);
    s.pollAttempt += 1;
    s.pollTimer = setTimeout(() => {
      s.pollTimer = undefined;
      if (!this.isCurrent(s, gen)) return;
      if (mode === "resume" && s.planId) {
        void this.runResume(s, gen, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
      } else if (mode === "preview" && s.initialRequest) {
        void this.runPreview(s, gen);
      }
    }, delayMs);
  }

  private async runPreview(s: TldSaveSession, gen: number): Promise<void> {
    if (!this.isCurrent(s, gen) || !s.initialRequest) return;
    s.controller?.abort();
    const controller = new AbortController();
    s.controller = controller;
    // Rule 9: capture monotonic timestamp at REQUEST START!
    const requestStartedAtMonoMs = this.monotonicNowMs();
    try {
      const response = await this.client.writePreview(s.tld, s.initialRequest, controller.signal);
      if (!this.isCurrent(s, gen)) return;
      await this.handleServerResponse(s, gen, response, {
        allowImmediateWallet: true,
        userTriggeredNext: false,
        switchCount: 0,
        expiryRefreshCount: 0,
        requestStartedAtMonoMs,
      });
    } catch (error: unknown) {
      if (!this.isCurrent(s, gen)) return;
      this.handleTransportError(s, gen, error, "preview");
    } finally {
      if (s.controller === controller) s.controller = undefined;
    }
  }

  private async runResume(
    s: TldSaveSession,
    gen: number,
    opts: { readonly userTriggeredNext: boolean; readonly switchCount: number; readonly expiryRefreshCount: number },
  ): Promise<void> {
    if (!this.isCurrent(s, gen) || !s.planId) return;
    s.controller?.abort();
    const controller = new AbortController();
    s.controller = controller;
    const requestStartedAtMonoMs = this.monotonicNowMs();
    const body =
      s.pendingHash !== null
        ? { planId: s.planId, transactionHash: s.pendingHash }
        : { planId: s.planId };
    try {
      const response = await this.client.writeResume(s.tld, body, controller.signal);
      if (!this.isCurrent(s, gen)) return;
      await this.handleServerResponse(s, gen, response, {
        allowImmediateWallet: opts.userTriggeredNext,
        userTriggeredNext: opts.userTriggeredNext,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount,
        requestStartedAtMonoMs,
      });
    } catch (error: unknown) {
      if (!this.isCurrent(s, gen)) return;
      this.handleTransportError(s, gen, error, "resume");
    } finally {
      if (s.controller === controller) s.controller = undefined;
    }
  }

  private handleTransportError(s: TldSaveSession, gen: number, error: unknown, mode: "preview" | "resume"): void {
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
      this.schedulePoll(s, gen, "resume");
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
      this.schedulePoll(s, gen, "preview");
      return;
    }
    this.releaseSaveLock(s);
    s.phase = s.saved > 0 ? "part" : "failed";
    this.callbacks.onStateChange();
  }

  private async handleServerResponse(
    s: TldSaveSession,
    gen: number,
    response: OperatorWriteResponse,
    opts: {
      readonly allowImmediateWallet: boolean;
      readonly userTriggeredNext: boolean;
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
      readonly requestStartedAtMonoMs: number;
    },
  ): Promise<void> {
    if (!this.isCurrent(s, gen)) return;

    if (response.status === "complete" || response.status === "noop") {
      if (s.activePromptCancel) {
        s.activePromptCancel.cancelled = true;
        s.activePromptCancel = null;
      }
      s.gen = ++this.nextGen;
      const completedAttemptId = s.activeAttemptId;
      s.activeAttemptId = null;
      this.clearTimers(s);
      this.removeCurrentAttempt(s.tld, completedAttemptId);
      if (completedAttemptId) this.removeDelivery(s.tld, completedAttemptId);
      this.clearConflictDeliveries(s.tld);
      this.releaseSaveLock(s);
      s.planId = response.planId;
      s.saved = response.completed;
      s.steps = Math.max(response.effects?.length ?? response.completed, 1);
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.unsureStepIndex = null;
      s.walletDeadlineMonoMs = null;
      s.hasInvokedSendTransaction = false;
      s.preSendWaiting = false;
      s.phase = "done";
      this.callbacks.onStateChange();
      this.callbacks.onSaveCompleted(s.tld);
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
        // Rule 5 & Finding 6: permanent conflict on a stored hash -> move to delivery list as conflict=true,
        // clear current attempt so it doesn't auto-replay, and show `unsure` (also across reload)!
        this.enqueueDelivery(
          {
            attemptId: s.activeAttemptId,
            tld: s.tld,
            planId: s.planId,
            stepIndex: s.pendingStepIndex ?? s.saved,
            transactionHash: s.pendingHash!,
            conflict: true,
            ...(s.initialRequest ? { request: s.initialRequest } : {}),
          },
          { drain: false },
        );
        this.removeCurrentAttempt(s.tld, s.activeAttemptId);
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
      } else {
        s.phase = hadSubmittedHash ? "unsure" : "changed";
      }
      this.callbacks.onStateChange();
      this.callbacks.onSaveConflict(s.tld);
      return;
    }

    if (response.status === "waiting") {
      if (response.planId) s.planId = response.planId;
      if (s.activeAttemptId && s.pendingHash !== null && response.reason !== "source_unavailable") {
        this.removeDelivery(s.tld, s.activeAttemptId);
      }
      const isMissingHash = response.reason === "missing_transaction_hash" || response.httpStatus === 202;
      if (isMissingHash) {
        s.unsureStepIndex = s.saved;
        if (s.phase !== "unsure") s.phase = "saving";
        if (s.pendingHash === null && s.unsureTimer === undefined) this.ensureUnsureDeadlineTimer(s, gen);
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
      this.schedulePoll(s, gen, s.planId !== null ? "resume" : "preview");
      return;
    }

    // response.status === "ready"
    // Rule 4: Save again MUST produce a planId different from the uncertain attempt's planId!
    if (s.supersededPlanId !== null && response.planId === s.supersededPlanId) {
      s.phase = "unsure";
      this.callbacks.onStateChange();
      return;
    }
    s.supersededPlanId = null;

    s.planId = response.planId;
    s.expectedSigner = response.expectedSigner;
    s.steps = Math.max(response.effects.length, response.completed + 1, 1);
    s.saved = response.completed;
    s.pollAttempt = 0;

    if (response.ownerApprovalRequired) {
      this.clearTimers(s);
      this.releaseSaveLock(s);
      s.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (s.pendingStepIndex !== null && response.completed > s.pendingStepIndex) {
      this.removeCurrentAttempt(s.tld, s.activeAttemptId);
      if (s.activeAttemptId) this.removeDelivery(s.tld, s.activeAttemptId);
      s.activeAttemptId = null;
      s.pendingHash = null;
      s.pendingStepIndex = null;
      s.hasInvokedSendTransaction = false;
    }
    if (s.unsureStepIndex !== null && response.completed > s.unsureStepIndex) {
      this.removeCurrentAttempt(s.tld, s.activeAttemptId);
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
      this.schedulePoll(s, gen, "resume");
      return;
    }

    if (response.completed > 0 && !opts.userTriggeredNext) {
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
    await this.executeWalletCall(s, gen, response, {
      switchCount: opts.switchCount,
      expiryRefreshCount: opts.expiryRefreshCount,
      requestStartedAtMonoMs: opts.requestStartedAtMonoMs,
    });
  }

  private async executeWalletCall(
    s: TldSaveSession,
    gen: number,
    ready: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
    opts: {
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
      readonly requestStartedAtMonoMs: number;
    },
  ): Promise<void> {
    if (!this.isCurrent(s, gen)) return;
    if (!this.canPromptNow(s)) {
      if (ready.completed > 0) s.phase = "next";
      else this.endSession(s);
      this.callbacks.onStateChange();
      return;
    }

    // Rule 9: monotonic performance.now() from REQUEST START, bounded by min(45s, floor(server expiresInSeconds)).
    // Unknown/missing expiresInSeconds -> refresh!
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
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      s.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(s, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      return;
    }

    const promptToken: PromptCancelToken = { cancelled: false };
    s.activePromptCancel = promptToken;
    const isPromptStillAllowed = () => !promptToken.cancelled && this.isCurrent(s, gen) && this.canPromptNow(s);

    // Finding 7: Start the single non-resetting 2m deadline ONCE before eth_accounts / getChainId / switchChain / send!
    this.ensureUnsureDeadlineTimer(s, gen);

    // 1. Verify connected account matches expectedSigner.
    let connectedAccount: string | null = null;
    try {
      connectedAccount = await this.wallet.getAccount();
    } catch {
      connectedAccount = null;
    }
    if (!isPromptStillAllowed()) return;
    if (!connectedAccount || connectedAccount.toLowerCase() !== ready.expectedSigner.toLowerCase()) {
      this.clearTimers(s);
      s.walletDeadlineMonoMs = null;
      this.releaseSaveLock(s);
      s.walletLabel = formatShortAddress(ready.expectedSigner);
      s.phase = "wrong-wallet";
      this.callbacks.onStateChange();
      return;
    }

    // 2. Verify chain match; single 2m deadline is already running and never resets after switchChain!
    let currentChain: number | null = null;
    try {
      currentChain = await this.wallet.getChainId();
    } catch {
      currentChain = null;
    }
    if (!isPromptStillAllowed()) return;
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
        if (!this.isCurrent(s, gen) || promptToken.cancelled) return;
        if (s.unsureTimer !== undefined) {
          clearTimeout(s.unsureTimer);
          s.unsureTimer = undefined;
        }
        s.walletDeadlineMonoMs = null;
        s.unsureStepIndex = null;
        this.releaseSaveLock(s);
        s.phase =
          ready.completed > 0 ? "part" : isWalletUserRejectedError(error) ? "rejected" : "failed";
        this.callbacks.onStateChange();
        return;
      }
      if (!isPromptStillAllowed()) return;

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
      if (!isPromptStillAllowed()) return;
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
      // Always fetch a fresh ready after EVERY switch (preserving the save's ONE Web Lock & 2m deadline!).
      s.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(s, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount + 1,
        expiryRefreshCount: opts.expiryRefreshCount,
      });
      return;
    }

    // 3. Recheck monotonic budget before reserving storage.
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
      await this.runResume(s, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      return;
    }

    // 4. Write the single current attempt record with full-hash placeholder probe before wallet (Rule 3).
    const attemptId = this.createAttemptId();
    const request = s.initialRequest ?? {
      review: { operator: ready.expectedSigner, enrollmentEpoch: 0, safeBlockNumber: "0", safeBlockHash: `0x${"0".repeat(64)}` },
      changes: {},
    };
    const attemptBase: OperatorCurrentAttemptRecord = {
      attemptId,
      tld: s.tld,
      planId: ready.planId,
      stepIndex: ready.completed,
      totalSteps: s.steps,
      binding: { operator: request.review.operator, enrollmentEpoch: request.review.enrollmentEpoch },
      request,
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
    s.phase = "wallet";
    s.hasInvokedSendTransaction = true;
    this.ensureUnsureDeadlineTimer(s, gen);
    this.callbacks.onStateChange();

    let expiredDuringWalletReads = false;
    let sendResult: Awaited<ReturnType<OperatorWalletSigner["sendCall"]>>;
    try {
      sendResult = await this.wallet.sendCall(ready.call, {
        canStillPrompt: () => {
          if (!isPromptStillAllowed()) return false;
          if (isExpired()) {
            expiredDuringWalletReads = true;
            return false;
          }
          return true;
        },
      });
    } catch (error: unknown) {
      sendResult = isWalletUserRejectedError(error)
        ? { status: "rejected" }
        : { status: "ambiguous", reason: error instanceof Error ? error.message : "wallet_error" };
    } finally {
      if (s.activePromptCancel === promptToken) s.activePromptCancel = null;
    }

    const isStillActiveAttempt = this.isCurrent(s, gen) && s.activeAttemptId === attemptId;

    if (sendResult.status === "sent") {
      // Rule 6 & Finding 6: Late hash of an older/unmounted attempt goes to the delivery-only list ONLY!
      if (!isStillActiveAttempt) {
        const deliveryEntry: OperatorPendingHashDelivery = {
          attemptId,
          tld: s.tld,
          planId: ready.planId,
          stepIndex: ready.completed,
          transactionHash: sendResult.transactionHash,
          conflict: false,
          request,
        };
        if (this.disposed && !this.forbidden) {
          this.enqueueDelivery(deliveryEntry, { drain: false });
          void this.deliverPostUnmount(deliveryEntry, 0);
        } else {
          this.enqueueDelivery(deliveryEntry);
        }
        return;
      }

      // Update current attempt record; Rule 7: if storage fails, keep in delivery list in memory & deliver at once!
      const storedOk = this.writeCurrentAttemptDurable({
        ...attemptBase,
        transactionHash: sendResult.transactionHash,
      });
      if (!storedOk) {
        this.enqueueDelivery(
          {
            attemptId,
            tld: s.tld,
            planId: ready.planId,
            stepIndex: ready.completed,
            transactionHash: sendResult.transactionHash,
            conflict: false,
            request,
          },
          { drain: false },
        );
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
      void this.runResume(s, gen, { userTriggeredNext: false, switchCount: 0, expiryRefreshCount: 0 });
      return;
    }

    // Rule 6: Late refusal of an older attempt changes NOTHING!
    if (!isStillActiveAttempt) {
      if (
        (sendResult.status === "rejected" ||
          sendResult.status === "wrong-wallet" ||
          sendResult.status === "failed" ||
          sendResult.status === "cancelled") &&
        this.disposed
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
      s.walletDeadlineMonoMs = null;
      if (s.unsureTimer !== undefined) {
        clearTimeout(s.unsureTimer);
        s.unsureTimer = undefined;
      }
      if (sendResult.status === "cancelled" && expiredDuringWalletReads && isPromptStillAllowed()) {
        if (opts.expiryRefreshCount < MAX_EXPIRY_REFRESHES) {
          s.phase = "preparing";
          this.callbacks.onStateChange();
          await this.runResume(s, gen, {
            userTriggeredNext: true,
            switchCount: opts.switchCount,
            expiryRefreshCount: opts.expiryRefreshCount + 1,
          });
          return;
        }
        this.releaseSaveLock(s);
        s.phase = ready.completed > 0 ? "part" : "failed";
      } else if (sendResult.status === "cancelled") {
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
      this.callbacks.onStateChange();
      return;
    }

    // Ambiguous send: keep { transactionHash: null } record and stay on saving/unsure (holding the save's lock!).
    s.unsureStepIndex = ready.completed;
    s.pollAttempt = 0;
    if ((s.phase as SavePhase) !== "unsure") s.phase = "saving";
    this.callbacks.onStateChange();
    this.schedulePoll(s, gen, "resume");
  }
}
