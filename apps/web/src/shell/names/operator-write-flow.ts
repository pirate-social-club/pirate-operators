// C2 write + wallet flow controller: per-TLD refcounted Web Locks (no stored wallet lease)
// and unique attemptId records with conflict isolation and `unsure` recovery (Track Q2c-1).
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

export interface OperatorWriteAttemptRecord {
  readonly attemptId: string;
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly createdAtMs: number;
  readonly transactionHash: string | null;
  readonly status: "active" | "conflict";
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
  /** Monotonic clock for 45s ready-response freshness (defaults to `performance.now`). */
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

const ATTEMPTS_PREFIX = "pirate:operator-names:attempts:";
const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 15_000;
const DEFAULT_UNSURE_AFTER_MS = 120_000;
const DEFAULT_READY_FRESHNESS_MS = 45_000;
const MAX_SWITCH_RECHECKS = 2;
const MAX_EXPIRY_REFRESHES = 2;
const FULL_HASH_PLACEHOLDER = `0x${"f".repeat(64)}`;

export function writeStorageKey(tld: string): string {
  return `${ATTEMPTS_PREFIX}${tld}`;
}

export function createBrowserWriteStorage(): OperatorWriteStorage {
  return {
    getItem(key) {
      if (typeof globalThis.localStorage === "undefined") {
        throw new Error("storage_unavailable");
      }
      return globalThis.localStorage.getItem(key);
    },
    setItem(key, value) {
      if (typeof globalThis.localStorage === "undefined") {
        throw new Error("storage_unavailable");
      }
      globalThis.localStorage.setItem(key, value);
    },
    removeItem(key) {
      try {
        if (typeof globalThis.localStorage !== "undefined") {
          globalThis.localStorage.removeItem(key);
        }
      } catch {
        // Ignore removal errors when storage is unavailable.
      }
    },
  };
}

export function createMemoryWriteStorage(): OperatorWriteStorage & {
  readonly dump: () => ReadonlyMap<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return new Map(map);
    },
  };
}

/** Injectable FIFO Web Lock stand-in for unit/component tests. */
export function createMemoryWriteLock(): OperatorWriteLock {
  const held = new Set<string>();
  const queues = new Map<string, Array<() => void>>();

  const release = (key: string) => {
    const queue = queues.get(key);
    const next = queue?.shift();
    if (next) {
      next();
    } else {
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
          const queue = queues.get(key) ?? [];
          queue.push(resolve);
          queues.set(key, queue);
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

/** Browser cross-tab exclusive lock backed by Web Locks API (`navigator.locks`).
 * Returns null when Web Locks is unavailable so the caller fails closed (no fallback). */
export function createWebWriteLock(): OperatorWriteLock | null {
  const locks =
    typeof globalThis.navigator !== "undefined" && "locks" in globalThis.navigator
      ? globalThis.navigator.locks
      : undefined;
  if (!locks || typeof locks.request !== "function") {
    return null;
  }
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

function parseAttemptList(raw: string | null): OperatorWriteAttemptRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: OperatorWriteAttemptRecord[] = [];
    for (let idx = 0; idx < parsed.length; idx += 1) {
      const item = parsed[idx];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.tld === "string" &&
        typeof r.planId === "string" &&
        typeof r.stepIndex === "number" &&
        Number.isSafeInteger(r.stepIndex) &&
        r.stepIndex >= 0 &&
        typeof r.totalSteps === "number" &&
        Number.isSafeInteger(r.totalSteps) &&
        r.totalSteps >= 1 &&
        typeof r.createdAtMs === "number" &&
        (r.transactionHash === null || typeof r.transactionHash === "string")
      ) {
        const attemptId =
          typeof r.attemptId === "string" && r.attemptId
            ? r.attemptId
            : `${r.planId}:${r.stepIndex}:${r.createdAtMs}:${idx}`;
        const status: "active" | "conflict" = r.status === "conflict" ? "conflict" : "active";
        out.push({
          attemptId,
          tld: r.tld,
          planId: r.planId,
          stepIndex: r.stepIndex,
          totalSteps: r.totalSteps,
          createdAtMs: r.createdAtMs,
          transactionHash: r.transactionHash,
          status,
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
  return typeof globalThis.performance?.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}

function isTldGoneError(error: unknown): boolean {
  return (
    error instanceof OperatorNamesError &&
    ((error.status === 404 && error.code === "tld_not_found") ||
      (error.status === 409 && error.code === "tld_retired"))
  );
}

interface TabLockHandle {
  readonly owners: Set<string>;
  readonly release: () => void;
}

interface PromptCancelToken {
  cancelled: boolean;
}

interface TldWriteSession {
  readonly tld: string;
  gen: number;
  phase: SavePhase;
  sheetOpen: boolean;
  planId: string | null;
  activeAttemptId: string | null;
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
  controller: AbortController | undefined;
  hasInvokedSendTransaction: boolean;
  activePromptCancel: PromptCancelToken | null;
  explicitSaveAgain: boolean;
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
  private readonly sessions = new Map<string, TldWriteSession>();
  /** Per-TLD refcounted live Web Lock handles held by this tab (shared across Save again & switches). */
  private readonly activeLocks = new Map<string, TabLockHandle>();
  /** In-memory fallback for submitted hashes if storage writes fail (never dropped). */
  private readonly memoryFallback = new Map<string, OperatorWriteAttemptRecord>();
  private nextGen = 0;
  private nextAttemptSeq = 0;
  private disposed = false;
  private forbidden = false;

  constructor(options: OperatorWriteControllerOptions) {
    this.client = options.client;
    this.wallet = options.wallet;
    this.storage = options.storage ?? createBrowserWriteStorage();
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
    const session = this.sessions.get(tld);
    if (!session) return null;
    const banner: "saving" | "next" | undefined =
      session.phase === "next"
        ? "next"
        : session.phase === "saving" ||
            session.phase === "unsure" ||
            session.phase === "preparing" ||
            session.phase === "wallet"
          ? "saving"
          : undefined;
    return {
      tld: session.tld,
      open: session.sheetOpen,
      phase: session.phase,
      steps: session.steps,
      saved: session.saved,
      wallet: session.walletLabel,
      banner,
    };
  }

  openSheet(tld: string): void {
    const session = this.sessions.get(tld);
    if (!session) return;
    session.sheetOpen = true;
    this.callbacks.onStateChange();
  }

  closeSheet(tld: string): void {
    const session = this.sessions.get(tld);
    if (!session) return;
    session.sheetOpen = false;
    if (session.activePromptCancel) {
      session.activePromptCancel.cancelled = true;
    }
    // Closing during pre-send (preparing, switch, or pre-sendTransaction wallet reads) permanently cancels that prompt!
    if (!this.hasPostSendActivity(session)) {
      this.withdrawPreSendPrompt(tld);
      return;
    }
    if (
      session.phase === "done" ||
      session.phase === "changed" ||
      session.phase === "rejected" ||
      session.phase === "failed" ||
      session.phase === "owner" ||
      (session.phase === "wrong-wallet" && session.saved === 0)
    ) {
      this.clearSessionTimers(session);
      this.sessions.delete(tld);
    }
    this.callbacks.onStateChange();
  }

  withdrawPreSendPrompt(tld: string): void {
    const session = this.sessions.get(tld);
    if (!session) return;
    session.promptWithdrawn = true;
    if (session.activePromptCancel) {
      session.activePromptCancel.cancelled = true;
    }
    if (this.hasPostSendActivity(session)) return;
    if (session.phase === "preparing" || session.phase === "wallet") {
      this.clearSessionTimers(session);
      if (session.saved > 0) {
        session.phase = "next";
      } else {
        this.sessions.delete(tld);
      }
      this.callbacks.onStateChange();
    }
  }

  /** Restore active (non-conflict) stored attempts for `tld` without ever auto-sending. */
  restorePendingForTld(tld: string): void {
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
      return;
    }
    const activeAttempts = this.readActiveAttempts(tld);
    if (activeAttempts.length === 0) return;

    const withHash = [...activeAttempts].reverse().find((a) => a.transactionHash !== null);
    if (withHash) {
      this.adoptAttempt(withHash, { openSheet: false, phase: "saving" });
      return;
    }

    const latestNull = activeAttempts.at(-1)!;
    void this.restoreNullHashAttempt(tld, latestNull);
  }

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

    const activeAttempts = this.readActiveAttempts(tld);
    const withHash = [...activeAttempts].reverse().find((a) => a.transactionHash !== null);
    if (withHash) {
      this.adoptAttempt(withHash, { openSheet: true, phase: "saving" });
      return;
    }
    const latestNull = activeAttempts.at(-1);
    if (latestNull && !this.activeLocks.has(tld)) {
      this.adoptAttempt(latestNull, { openSheet: true, phase: "unsure" });
      return;
    }

    const session = this.createOrResetSession(tld, request);
    this.callbacks.onStateChange();
    void this.runPreview(session, session.gen);
  }

  confirmNext(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "next" || !session.planId) return;
    this.clearSessionTimers(session);
    session.promptWithdrawn = false;
    session.activePromptCancel = null;
    session.phase = "preparing";
    session.sheetOpen = true;
    this.callbacks.onStateChange();
    void this.runResume(session, session.gen, {
      userTriggeredNext: true,
      switchCount: 0,
      expiryRefreshCount: 0,
    });
  }

  checkUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "unsure") return;
    void this.runUnsureCheck(session, session.gen);
  }

  /** Explicit operator confirmation that nothing was sent/pending in their wallet.
   * Requires a fresh snapshot of the EXACT same binding (`operator` + `enrollmentEpoch`),
   * never falls back to a stale request, and keeps the live per-TLD Web Lock handle alive. */
  startAgainFromUnsure(tld: string): void {
    if (this.disposed || this.forbidden || !this.lock) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "unsure") return;
    const originalRequest = session.initialRequest;
    if (!originalRequest) {
      session.phase = "changed";
      this.callbacks.onStateChange();
      return;
    }

    // Reserve a refcount on this tab's live Web Lock handle (if already held) BEFORE async reads
    // so an earlier attempt's late refusal cannot release the real browser lock underneath us!
    const retryAttemptId = this.createAttemptId();
    const hadLiveLock = this.activeLocks.has(tld);
    if (hadLiveLock) {
      this.activeLocks.get(tld)!.owners.add(retryAttemptId);
    }

    void (async () => {
      if (!hadLiveLock && (await this.lock!.isHeld(writeStorageKey(tld)))) {
        this.waitForLockThenInspect(session, session.gen);
        return;
      }
      if (this.disposed || this.forbidden) {
        if (hadLiveLock) this.releaseForAttempt(tld, retryAttemptId);
        return;
      }

      if (!this.callbacks.readFreshSnapshot) {
        if (hadLiveLock) this.releaseForAttempt(tld, retryAttemptId);
        session.phase = "changed";
        this.callbacks.onStateChange();
        return;
      }

      let fresh: FreshTldSnapshot;
      try {
        fresh = await this.callbacks.readFreshSnapshot(tld);
      } catch {
        if (hadLiveLock) this.releaseForAttempt(tld, retryAttemptId);
        if (!this.disposed && !this.forbidden) {
          session.phase = "failed";
          this.callbacks.onStateChange();
        }
        return;
      }
      if (this.disposed || this.forbidden) {
        if (hadLiveLock) this.releaseForAttempt(tld, retryAttemptId);
        return;
      }

      const freshReview = buildWriteReview(fresh.policy);
      if (
        !freshReview ||
        freshReview.operator.toLowerCase() !== originalRequest.review.operator.toLowerCase() ||
        freshReview.enrollmentEpoch !== originalRequest.review.enrollmentEpoch
      ) {
        // Binding changed (e.g. retire + re-add or operator change): refuse to apply old edits!
        if (hadLiveLock) this.releaseForAttempt(tld, retryAttemptId);
        session.phase = "changed";
        this.callbacks.onStateChange();
        this.callbacks.onSaveConflict(tld);
        return;
      }

      this.clearSessionTimers(session);
      const nextRequest: OperatorWritePreviewRequest = {
        review: freshReview,
        changes: originalRequest.changes,
      };
      const nextSession = this.createOrResetSession(tld, nextRequest);
      nextSession.activeAttemptId = retryAttemptId;
      nextSession.explicitSaveAgain = true;
      const gen = nextSession.gen;
      this.callbacks.onStateChange();

      await this.runPreview(nextSession, gen);
      // If runPreview did not consume the pre-attached lock owner (e.g. error/conflict/noop), release it.
      if (
        hadLiveLock &&
        (!this.isCurrent(nextSession, gen) ||
          (nextSession.phase !== "wallet" && nextSession.phase !== "preparing"))
      ) {
        this.releaseForAttempt(tld, retryAttemptId);
      }
    })();
  }

  retry(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || this.hasPostSendActivity(session)) return;
    this.clearSessionTimers(session);
    session.pollAttempt = 0;
    session.promptWithdrawn = false;
    session.activePromptCancel = null;
    session.phase = "preparing";
    session.sheetOpen = true;
    this.callbacks.onStateChange();
    if (session.planId !== null) {
      void this.runResume(session, session.gen, {
        userTriggeredNext: true,
        switchCount: 0,
        expiryRefreshCount: 0,
      });
    } else if (session.initialRequest !== null) {
      void this.runPreview(session, session.gen);
    }
  }

  /** Clear in-memory UI state for a TLD (e.g. retirement / 404 tld_not_found).
   * NEVER deletes stored attempt records (especially submitted hashes). */
  clearForTld(tld: string): void {
    const session = this.sessions.get(tld);
    if (session) {
      session.gen = ++this.nextGen;
      if (session.activePromptCancel) session.activePromptCancel.cancelled = true;
      this.clearSessionTimers(session);
      this.sessions.delete(tld);
    }
    this.callbacks.onStateChange();
  }

  enterForbidden(): void {
    if (this.forbidden) return;
    this.forbidden = true;
    for (const session of this.sessions.values()) {
      session.gen = ++this.nextGen;
      if (session.activePromptCancel) session.activePromptCancel.cancelled = true;
      this.clearSessionTimers(session);
    }
    this.sessions.clear();
    this.callbacks.onStateChange();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const session of this.sessions.values()) {
      session.gen = ++this.nextGen;
      if (session.activePromptCancel) session.activePromptCancel.cancelled = true;
      this.clearSessionTimers(session);
    }
    this.sessions.clear();
  }

  private createAttemptId(): string {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    return `att-${++this.nextAttemptSeq}-${this.client.nowMs()}`;
  }

  /** Acquire (or attach to this tab's live) per-TLD Web Lock handle for `attemptId`. */
  private async tryAcquireForAttempt(
    tld: string,
    attemptId: string,
  ): Promise<"acquired" | "busy"> {
    const existing = this.activeLocks.get(tld);
    if (existing) {
      existing.owners.add(attemptId);
      return "acquired";
    }
    if (!this.lock) return "busy";

    return new Promise<"acquired" | "busy">((resolveOuter) => {
      let settled = false;
      void this.lock!.tryAcquire(writeStorageKey(tld), () => {
        return new Promise<void>((releaseLock) => {
          const handle: TabLockHandle = {
            owners: new Set([attemptId]),
            release: releaseLock,
          };
          this.activeLocks.set(tld, handle);
          if (!settled) {
            settled = true;
            resolveOuter("acquired");
          }
        });
      }).then((outcome) => {
        if (!settled) {
          settled = true;
          resolveOuter(outcome === "acquired" ? "acquired" : "busy");
        }
      });
    });
  }

  private releaseForAttempt(tld: string, attemptId: string): void {
    const handle = this.activeLocks.get(tld);
    if (!handle) return;
    handle.owners.delete(attemptId);
    if (handle.owners.size === 0) {
      this.activeLocks.delete(tld);
      handle.release();
    }
  }

  private hasPostSendActivity(session: TldWriteSession): boolean {
    return (
      session.pendingHash !== null ||
      session.unsureStepIndex !== null ||
      session.hasInvokedSendTransaction ||
      session.phase === "saving" ||
      session.phase === "unsure"
    );
  }

  private canPromptNow(session: TldWriteSession): boolean {
    if (session.promptWithdrawn || !session.sheetOpen) return false;
    return this.callbacks.canPromptWallet ? this.callbacks.canPromptWallet(session.tld) : true;
  }

  private createOrResetSession(
    tld: string,
    request: OperatorWritePreviewRequest | null,
  ): TldWriteSession {
    const existing = this.sessions.get(tld);
    if (existing) this.clearSessionTimers(existing);
    const session: TldWriteSession = {
      tld,
      gen: ++this.nextGen,
      phase: "preparing",
      sheetOpen: true,
      planId: null,
      activeAttemptId: null,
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
      controller: undefined,
      hasInvokedSendTransaction: false,
      activePromptCancel: null,
      explicitSaveAgain: false,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(tld, session);
    return session;
  }

  private clearSessionTimers(session: TldWriteSession): void {
    if (session.pollTimer !== undefined) {
      clearTimeout(session.pollTimer);
      session.pollTimer = undefined;
    }
    if (session.unsureTimer !== undefined) {
      clearTimeout(session.unsureTimer);
      session.unsureTimer = undefined;
    }
    session.controller?.abort();
    session.controller = undefined;
  }

  private readAllAttempts(tld: string): OperatorWriteAttemptRecord[] {
    let stored: OperatorWriteAttemptRecord[] = [];
    try {
      stored = parseAttemptList(this.storage.getItem(writeStorageKey(tld)));
    } catch {
      stored = [];
    }
    const byId = new Map<string, OperatorWriteAttemptRecord>();
    for (const item of stored) {
      byId.set(item.attemptId, item);
    }
    for (const item of this.memoryFallback.values()) {
      if (item.tld !== tld) continue;
      const prev = byId.get(item.attemptId);
      if (!prev || (item.transactionHash !== null && prev.transactionHash === null) || item.status === "conflict") {
        byId.set(item.attemptId, item);
      }
    }
    return [...byId.values()];
  }

  private readActiveAttempts(tld: string): OperatorWriteAttemptRecord[] {
    return this.readAllAttempts(tld).filter((a) => a.status === "active");
  }

  private writeAttemptsDurable(tld: string, attempts: readonly OperatorWriteAttemptRecord[]): boolean {
    const key = writeStorageKey(tld);
    if (attempts.length === 0) {
      try {
        this.storage.removeItem(key);
      } catch {
        // Ignore removal errors.
      }
      return true;
    }
    const serialized = JSON.stringify(attempts);
    try {
      this.storage.setItem(key, serialized);
      return this.storage.getItem(key) === serialized;
    } catch {
      return false;
    }
  }

  private upsertAttempt(attempt: OperatorWriteAttemptRecord): boolean {
    const current = this.readAllAttempts(attempt.tld);
    const idx = current.findIndex((a) => a.attemptId === attempt.attemptId);
    const next = idx >= 0 ? current.map((a, i) => (i === idx ? attempt : a)) : [...current, attempt];
    const ok = this.writeAttemptsDurable(attempt.tld, next);
    if (!ok && attempt.transactionHash !== null) {
      // Never lose a submitted hash if storage write fails!
      this.memoryFallback.set(attempt.attemptId, attempt);
    } else if (ok) {
      this.memoryFallback.delete(attempt.attemptId);
    }
    return ok;
  }

  private markAttemptConflict(tld: string, attemptId: string | null, fallback?: OperatorWriteAttemptRecord): void {
    const current = this.readAllAttempts(tld);
    const existing = attemptId ? current.find((a) => a.attemptId === attemptId) : undefined;
    const target = existing ?? fallback;
    if (!target) return;
    const updated: OperatorWriteAttemptRecord = { ...target, status: "conflict" };
    const next = existing
      ? current.map((a) => (a.attemptId === updated.attemptId ? updated : a))
      : [...current, updated];
    const ok = this.writeAttemptsDurable(tld, next);
    if (!ok && updated.transactionHash !== null) {
      this.memoryFallback.set(updated.attemptId, updated);
    } else if (ok) {
      this.memoryFallback.delete(updated.attemptId);
    }
  }

  /** Write full-sized placeholder (66-char hash size) before signing so full storage fails early,
   * then store the `{ transactionHash: null }` attempt entry under its unique `attemptId`. */
  private reserveAttemptBeforeWallet(attempt: OperatorWriteAttemptRecord): boolean {
    const probe: OperatorWriteAttemptRecord = {
      ...attempt,
      transactionHash: FULL_HASH_PLACEHOLDER,
    };
    const current = this.readAllAttempts(attempt.tld);
    const withProbe = [...current.filter((a) => a.attemptId !== attempt.attemptId), probe];
    if (!this.writeAttemptsDurable(attempt.tld, withProbe)) {
      return false;
    }
    const withNull = [...current.filter((a) => a.attemptId !== attempt.attemptId), attempt];
    if (!this.writeAttemptsDurable(attempt.tld, withNull)) {
      this.writeAttemptsDurable(attempt.tld, current);
      return false;
    }
    return true;
  }

  /** Remove ONLY the specified `attemptId` — NEVER wipe unrelated attempts/hashes! */
  private removeAttemptById(tld: string, attemptId: string | null): void {
    if (!attemptId) return;
    this.memoryFallback.delete(attemptId);
    const current = this.readAllAttempts(tld);
    const filtered = current.filter((a) => a.attemptId !== attemptId);
    if (filtered.length !== current.length) {
      this.writeAttemptsDurable(tld, filtered);
    }
  }

  private async restoreNullHashAttempt(tld: string, attempt: OperatorWriteAttemptRecord): Promise<void> {
    if (!this.lock) {
      this.adoptAttempt(attempt, { openSheet: false, phase: "unsure" });
      return;
    }
    const held = await this.lock.isHeld(writeStorageKey(tld));
    if (this.disposed || this.forbidden) return;
    if (!held) {
      this.adoptAttempt(attempt, { openSheet: false, phase: "unsure" });
    } else {
      const session = this.adoptAttempt(attempt, { openSheet: false, phase: "wallet" });
      this.waitForLockThenInspect(session, session.gen);
    }
  }

  private adoptAttempt(
    attempt: OperatorWriteAttemptRecord,
    options: { readonly openSheet: boolean; readonly phase: "saving" | "unsure" | "wallet" },
  ): TldWriteSession {
    const existing = this.sessions.get(attempt.tld);
    if (existing) this.clearSessionTimers(existing);
    const session: TldWriteSession = {
      tld: attempt.tld,
      gen: ++this.nextGen,
      phase: options.phase,
      sheetOpen: options.openSheet,
      planId: attempt.planId,
      activeAttemptId: attempt.attemptId,
      steps: Math.max(attempt.totalSteps, 1),
      saved: attempt.stepIndex,
      expectedSigner: existing?.expectedSigner ?? null,
      walletLabel: existing?.walletLabel,
      pendingHash: attempt.transactionHash,
      pendingStepIndex: attempt.transactionHash ? attempt.stepIndex : null,
      unsureStepIndex: attempt.transactionHash === null ? attempt.stepIndex : null,
      initialRequest: attempt.request ?? existing?.initialRequest ?? null,
      submittedTiers: attempt.request?.changes.tiers ?? existing?.submittedTiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      controller: undefined,
      hasInvokedSendTransaction: false,
      activePromptCancel: null,
      explicitSaveAgain: false,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(attempt.tld, session);
    this.callbacks.onStateChange();
    if (options.phase === "saving") {
      void this.runResume(session, session.gen, {
        userTriggeredNext: false,
        switchCount: 0,
        expiryRefreshCount: 0,
      });
    }
    return session;
  }

  /** Waiting tab: shows "Confirm in your wallet", waits for the per-TLD Web Lock, then re-reads
   * active stored attempts under the lock and NEVER auto-sends. */
  private waitForLockThenInspect(session: TldWriteSession, gen: number): void {
    if (!this.lock || !this.isCurrent(session, gen)) return;
    session.phase = "wallet";
    this.callbacks.onStateChange();
    void this.lock.acquire(writeStorageKey(session.tld), async () => {
      if (!this.isCurrent(session, gen)) return;
      const activeAttempts = this.readActiveAttempts(session.tld);
      const withHash = [...activeAttempts].reverse().find((a) => a.transactionHash !== null);
      if (withHash) {
        this.adoptAttempt(withHash, { openSheet: session.sheetOpen, phase: "saving" });
        return;
      }
      const latestNull = activeAttempts.at(-1);
      if (latestNull) {
        this.adoptAttempt(latestNull, { openSheet: session.sheetOpen, phase: "unsure" });
        return;
      }
      // No active stored record -> idle (close sheet, form as before).
      this.clearSessionTimers(session);
      this.sessions.delete(session.tld);
      this.callbacks.onStateChange();
    });
  }

  private isCurrent(session: TldWriteSession, gen: number): boolean {
    return (
      !this.disposed &&
      !this.forbidden &&
      session.gen === gen &&
      this.sessions.get(session.tld) === session
    );
  }

  private scheduleUnsureTimer(session: TldWriteSession, gen: number): void {
    if (session.unsureTimer !== undefined) {
      clearTimeout(session.unsureTimer);
    }
    session.unsureTimer = setTimeout(() => {
      session.unsureTimer = undefined;
      if (!this.isCurrent(session, gen)) return;
      if (session.pendingHash !== null) return;
      if (session.phase === "wallet" || session.phase === "saving" || session.phase === "preparing") {
        session.unsureStepIndex ??= session.saved;
        session.phase = "unsure";
        this.callbacks.onStateChange();
      }
    }, this.unsureAfterMs);
  }

  private schedulePoll(session: TldWriteSession, gen: number, mode: "resume" | "preview"): void {
    if (!this.isCurrent(session, gen)) return;
    if (session.pollTimer !== undefined) clearTimeout(session.pollTimer);
    const delayMs = Math.min(this.pollBaseMs * 2 ** Math.min(session.pollAttempt, 3), this.maxPollMs);
    session.pollAttempt += 1;
    session.pollTimer = setTimeout(() => {
      session.pollTimer = undefined;
      if (!this.isCurrent(session, gen)) return;
      if (mode === "resume" && session.planId) {
        void this.runResume(session, gen, {
          userTriggeredNext: false,
          switchCount: 0,
          expiryRefreshCount: 0,
        });
      } else if (mode === "preview" && session.initialRequest) {
        void this.runPreview(session, gen);
      }
    }, delayMs);
  }

  private async runUnsureCheck(session: TldWriteSession, gen: number): Promise<void> {
    if (!this.isCurrent(session, gen)) return;
    if (session.planId) {
      try {
        const res = await this.client.writeResume(session.tld, { planId: session.planId });
        if (!this.isCurrent(session, gen)) return;
        if (res.status === "complete" || res.status === "noop") {
          await this.handleServerResponse(session, gen, res, {
            allowImmediateWallet: false,
            userTriggeredNext: false,
            switchCount: 0,
            expiryRefreshCount: 0,
          });
          return;
        }
      } catch (error: unknown) {
        if (!this.isCurrent(session, gen)) return;
        if (error instanceof OperatorNamesError && error.status === 403) {
          this.enterForbidden();
          this.callbacks.onForbidden();
          return;
        }
      }
    }

    if (session.initialRequest && this.callbacks.readFreshSnapshot) {
      try {
        const fresh = await this.callbacks.readFreshSnapshot(session.tld);
        if (!this.isCurrent(session, gen)) return;
        if (doesSafeSnapshotMatchRequest(session.initialRequest, fresh.policy, fresh.overrides)) {
          this.clearSessionTimers(session);
          // Retire ONLY this attempt (and any null-hash attempts satisfied by the snapshot),
          // NEVER wiping unrelated unreconciled submitted hashes!
          const satisfiedIds = new Set<string>();
          if (session.activeAttemptId) satisfiedIds.add(session.activeAttemptId);
          for (const a of this.readActiveAttempts(session.tld)) {
            if (a.transactionHash === null && a.request && doesSafeSnapshotMatchRequest(a.request, fresh.policy, fresh.overrides)) {
              satisfiedIds.add(a.attemptId);
            }
          }
          for (const id of satisfiedIds) {
            this.removeAttemptById(session.tld, id);
          }
          session.pendingHash = null;
          session.pendingStepIndex = null;
          session.unsureStepIndex = null;
          session.hasInvokedSendTransaction = false;
          session.phase = "done";
          this.callbacks.onStateChange();
          this.callbacks.onSaveCompleted(session.tld);
        }
      } catch {
        // Stay in unsure on transient read failure.
      }
    }
  }

  private async runPreview(session: TldWriteSession, gen: number): Promise<void> {
    if (!this.isCurrent(session, gen) || !session.initialRequest) return;
    session.controller?.abort();
    const controller = new AbortController();
    session.controller = controller;
    try {
      const response = await this.client.writePreview(
        session.tld,
        session.initialRequest,
        controller.signal,
      );
      if (!this.isCurrent(session, gen)) return;
      await this.handleServerResponse(session, gen, response, {
        allowImmediateWallet: true,
        userTriggeredNext: false,
        switchCount: 0,
        expiryRefreshCount: 0,
      });
    } catch (error: unknown) {
      if (!this.isCurrent(session, gen)) return;
      this.handleTransportError(session, gen, error, "preview");
    } finally {
      if (session.controller === controller) session.controller = undefined;
    }
  }

  private async runResume(
    session: TldWriteSession,
    gen: number,
    opts: {
      readonly userTriggeredNext: boolean;
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
    },
  ): Promise<void> {
    if (!this.isCurrent(session, gen) || !session.planId) return;
    session.controller?.abort();
    const controller = new AbortController();
    session.controller = controller;
    const body =
      session.pendingHash !== null
        ? { planId: session.planId, transactionHash: session.pendingHash }
        : { planId: session.planId };
    try {
      const response = await this.client.writeResume(session.tld, body, controller.signal);
      if (!this.isCurrent(session, gen)) return;
      await this.handleServerResponse(session, gen, response, {
        allowImmediateWallet: opts.userTriggeredNext,
        userTriggeredNext: opts.userTriggeredNext,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount,
      });
    } catch (error: unknown) {
      if (!this.isCurrent(session, gen)) return;
      this.handleTransportError(session, gen, error, "resume");
    } finally {
      if (session.controller === controller) session.controller = undefined;
    }
  }

  private handleTransportError(
    session: TldWriteSession,
    gen: number,
    error: unknown,
    mode: "preview" | "resume",
  ): void {
    if (error instanceof OperatorNamesError && error.status === 403) {
      this.enterForbidden();
      this.callbacks.onForbidden();
      return;
    }
    if (isTldGoneError(error)) {
      this.clearForTld(session.tld);
      this.callbacks.onTldGone(session.tld);
      return;
    }

    // Once a transaction was submitted (or is uncertain), NEVER remove stored attempts
    // and NEVER claim "Nothing was changed." on 404 plan_not_found or non-transient errors.
    if (session.pendingHash !== null || session.unsureStepIndex !== null) {
      if (error instanceof OperatorNamesError && error.status === 401) {
        if (session.phase !== "unsure") session.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
      if (session.phase !== "unsure") session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    if (error instanceof OperatorNamesError && error.status === 404 && error.code === "plan_not_found") {
      session.planId = null;
      session.phase = session.saved > 0 ? "changed" : "failed";
      this.callbacks.onStateChange();
      if (session.phase === "changed") this.callbacks.onSaveConflict(session.tld);
      return;
    }

    if (mode === "preview" && error instanceof OperatorNamesError && error.status === 503) {
      if (!this.canPromptNow(session)) {
        this.withdrawPreSendPrompt(session.tld);
        return;
      }
      session.phase = "preparing";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "preview");
      return;
    }

    session.phase = session.saved > 0 ? "part" : "failed";
    this.callbacks.onStateChange();
  }

  private async handleServerResponse(
    session: TldWriteSession,
    gen: number,
    response: OperatorWriteResponse,
    opts: {
      readonly allowImmediateWallet: boolean;
      readonly userTriggeredNext: boolean;
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
    },
  ): Promise<void> {
    if (!this.isCurrent(session, gen)) return;

    if (response.status === "complete" || response.status === "noop") {
      this.clearSessionTimers(session);
      // Retire ONLY the confirmed attemptId — NEVER wipe unrelated stored/late hashes!
      this.removeAttemptById(session.tld, session.activeAttemptId);
      session.planId = response.planId;
      session.saved = response.completed;
      session.steps = Math.max(response.effects?.length ?? response.completed, 1);
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.unsureStepIndex = null;
      session.hasInvokedSendTransaction = false;
      session.preSendWaiting = false;
      session.phase = "done";
      this.callbacks.onStateChange();
      this.callbacks.onSaveCompleted(session.tld);
      return;
    }

    if (response.status === "blocked") {
      this.clearSessionTimers(session);
      session.planId = response.planId;
      session.saved = response.completed;
      session.steps = Math.max(response.effects?.length ?? 1, 1);
      session.preSendWaiting = false;
      session.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (response.status === "conflict") {
      this.clearSessionTimers(session);
      // Mark any submitted hash attempt as `status: "conflict"` so it is preserved WITHOUT auto-replaying!
      if (session.pendingHash !== null || session.activeAttemptId !== null) {
        const fallbackRecord: OperatorWriteAttemptRecord | undefined =
          session.pendingHash !== null && session.planId !== null
            ? {
                attemptId: session.activeAttemptId ?? this.createAttemptId(),
                tld: session.tld,
                planId: session.planId,
                stepIndex: session.pendingStepIndex ?? session.saved,
                totalSteps: session.steps,
                createdAtMs: this.client.nowMs(),
                transactionHash: session.pendingHash,
                status: "conflict",
                ...(session.initialRequest ? { request: session.initialRequest } : {}),
              }
            : undefined;
        this.markAttemptConflict(session.tld, session.activeAttemptId, fallbackRecord);
      }
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.unsureStepIndex = null;
      session.hasInvokedSendTransaction = false;
      session.preSendWaiting = false;
      if (response.blockedPrice) {
        session.sheetOpen = false;
        session.phase = "changed";
        this.callbacks.onBlockedPrice(
          session.tld,
          response.blockedPrice,
          response.paymentTokenDecimals ?? null,
          session.submittedTiers,
        );
      } else {
        session.phase = "changed";
      }
      this.callbacks.onStateChange();
      this.callbacks.onSaveConflict(session.tld);
      return;
    }

    if (response.status === "waiting") {
      if (response.planId) session.planId = response.planId;
      const isMissingHash =
        response.reason === "missing_transaction_hash" || response.httpStatus === 202;
      if (isMissingHash) {
        session.unsureStepIndex = session.saved;
        if (session.phase !== "unsure") session.phase = "saving";
        if (session.pendingHash === null && session.unsureTimer === undefined) {
          this.scheduleUnsureTimer(session, gen);
        }
      } else if (session.pendingHash !== null || session.unsureStepIndex !== null || session.saved > 0) {
        if (session.phase !== "unsure") session.phase = "saving";
      } else {
        if (!this.canPromptNow(session)) {
          this.withdrawPreSendPrompt(session.tld);
          return;
        }
        session.preSendWaiting = true;
        session.phase = "preparing";
      }
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, session.planId !== null ? "resume" : "preview");
      return;
    }

    // response.status === "ready"
    session.planId = response.planId;
    session.expectedSigner = response.expectedSigner;
    session.steps = Math.max(response.effects.length, response.completed + 1, 1);
    session.saved = response.completed;
    session.pollAttempt = 0;

    if (response.ownerApprovalRequired) {
      this.clearSessionTimers(session);
      session.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (session.pendingStepIndex !== null && response.completed > session.pendingStepIndex) {
      this.removeAttemptById(session.tld, session.activeAttemptId);
      session.activeAttemptId = null;
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.hasInvokedSendTransaction = false;
    }
    if (session.unsureStepIndex !== null && response.completed > session.unsureStepIndex) {
      this.removeAttemptById(session.tld, session.activeAttemptId);
      session.activeAttemptId = null;
      session.unsureStepIndex = null;
      session.hasInvokedSendTransaction = false;
      if (session.unsureTimer !== undefined) {
        clearTimeout(session.unsureTimer);
        session.unsureTimer = undefined;
      }
    }

    if (session.unsureStepIndex === response.completed) {
      if (session.phase !== "unsure") session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    if (response.completed > 0 && !opts.userTriggeredNext) {
      session.preSendWaiting = false;
      session.phase = "next";
      this.callbacks.onStateChange();
      return;
    }

    if (response.completed === 0 && !opts.allowImmediateWallet && !opts.userTriggeredNext) {
      if (session.preSendWaiting) {
        session.preSendWaiting = false;
        if (!this.canPromptNow(session)) {
          this.clearSessionTimers(session);
          this.sessions.delete(session.tld);
          this.callbacks.onStateChange();
          return;
        }
      } else {
        session.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
    }

    session.preSendWaiting = false;
    const readyArrivedAtMonoMs = this.monotonicNowMs();
    await this.executeWalletCall(session, gen, response, {
      switchCount: opts.switchCount,
      expiryRefreshCount: opts.expiryRefreshCount,
      readyArrivedAtMonoMs,
    });
  }

  private async executeWalletCall(
    session: TldWriteSession,
    gen: number,
    ready: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
    opts: {
      readonly switchCount: number;
      readonly expiryRefreshCount: number;
      readonly readyArrivedAtMonoMs: number;
    },
  ): Promise<void> {
    if (!this.isCurrent(session, gen)) return;

    if (!this.canPromptNow(session)) {
      if (ready.completed > 0) {
        session.phase = "next";
      } else {
        this.clearSessionTimers(session);
        this.sessions.delete(session.tld);
      }
      this.callbacks.onStateChange();
      return;
    }

    if (!this.lock) {
      session.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    const attemptId = session.activeAttemptId ?? this.createAttemptId();
    session.activeAttemptId = attemptId;

    const lockOutcome = await this.tryAcquireForAttempt(session.tld, attemptId);
    if (lockOutcome === "busy") {
      if (this.isCurrent(session, gen)) {
        this.waitForLockThenInspect(session, gen);
      }
      return;
    }

    // Create a persistent cancellation token for this pre-send attempt.
    const promptToken: PromptCancelToken = { cancelled: false };
    session.activePromptCancel = promptToken;
    const isPromptStillAllowed = () =>
      !promptToken.cancelled && this.isCurrent(session, gen) && this.canPromptNow(session);

    let keepLockForRefresh = false;
    let needPostSwitchResume = false;
    let needExpiryResume = false;

    try {
      if (!isPromptStillAllowed()) return;

      // 1. ALWAYS reconcile stored active attempts INSIDE the acquired Web Lock before ANY prompt!
      const activeAttempts = this.readActiveAttempts(session.tld).filter(
        (a) => a.attemptId !== attemptId,
      );
      const existingWithHash = [...activeAttempts].reverse().find((a) => a.transactionHash !== null);
      if (existingWithHash) {
        this.adoptAttempt(existingWithHash, { openSheet: session.sheetOpen, phase: "saving" });
        return;
      }
      const existingNull = activeAttempts.at(-1);
      if (existingNull && !session.explicitSaveAgain) {
        this.adoptAttempt(existingNull, { openSheet: session.sheetOpen, phase: "unsure" });
        return;
      }

      // 2. Verify connected account matches expectedSigner.
      let connectedAccount: string | null = null;
      try {
        connectedAccount = await this.wallet.getAccount();
      } catch {
        connectedAccount = null;
      }
      if (!isPromptStillAllowed()) return;
      if (!connectedAccount || connectedAccount.toLowerCase() !== ready.expectedSigner.toLowerCase()) {
        session.walletLabel = formatShortAddress(ready.expectedSigner);
        session.phase = "wrong-wallet";
        this.callbacks.onStateChange();
        return;
      }

      // 3. Require verified chain match; cover switchChain with the 2m unsure timer & re-fetch fresh ready!
      let currentChain: number | null = null;
      try {
        currentChain = await this.wallet.getChainId();
      } catch {
        currentChain = null;
      }
      if (!isPromptStillAllowed()) return;
      if (currentChain === null) {
        session.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }

      if (currentChain !== ready.call.chainId) {
        if (!this.wallet.switchChain || opts.switchCount >= MAX_SWITCH_RECHECKS) {
          session.phase = ready.completed > 0 ? "part" : "failed";
          this.callbacks.onStateChange();
          return;
        }
        // Start 2m unanswered-wallet timer BEFORE switchChain so a stalled switch shows `unsure`!
        this.scheduleUnsureTimer(session, gen);
        try {
          await this.wallet.switchChain(ready.call.chainId);
        } catch (error: unknown) {
          if (!this.isCurrent(session, gen) || promptToken.cancelled) return;
          if (session.unsureTimer !== undefined) {
            clearTimeout(session.unsureTimer);
            session.unsureTimer = undefined;
          }
          session.unsureStepIndex = null;
          session.phase =
            ready.completed > 0
              ? "part"
              : isWalletUserRejectedError(error)
                ? "rejected"
                : "failed";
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
          session.walletLabel = formatShortAddress(ready.expectedSigner);
          session.phase = "wrong-wallet";
          this.callbacks.onStateChange();
          return;
        }
        if (switchedChain === null || switchedChain !== ready.call.chainId) {
          session.phase = ready.completed > 0 ? "part" : "failed";
          this.callbacks.onStateChange();
          return;
        }
        keepLockForRefresh = true;
        needPostSwitchResume = true;
        return;
      }

      // 4. Revalidate monotonic 45s freshness (never compare server expiresAt with wall clock Date.now()).
      const isExpired = () =>
        this.monotonicNowMs() - opts.readyArrivedAtMonoMs >= this.readyFreshnessMs;
      if (isExpired()) {
        if (opts.expiryRefreshCount >= MAX_EXPIRY_REFRESHES) {
          session.phase = ready.completed > 0 ? "part" : "failed";
          this.callbacks.onStateChange();
          return;
        }
        keepLockForRefresh = true;
        needExpiryResume = true;
        return;
      }

      // 5. Write full-sized attempt placeholder under unique `attemptId` before opening wallet.
      const attemptBase: OperatorWriteAttemptRecord = {
        attemptId,
        tld: session.tld,
        planId: ready.planId,
        stepIndex: ready.completed,
        totalSteps: session.steps,
        createdAtMs: this.client.nowMs(),
        transactionHash: null,
        status: "active",
        ...(session.initialRequest ? { request: session.initialRequest } : {}),
      };
      if (!this.reserveAttemptBeforeWallet(attemptBase)) {
        session.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }

      session.phase = "wallet";
      session.hasInvokedSendTransaction = true;
      this.scheduleUnsureTimer(session, gen);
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
      }

      if (sendResult.status === "sent") {
        const sentRecord: OperatorWriteAttemptRecord = {
          ...attemptBase,
          transactionHash: sendResult.transactionHash,
        };
        // Persist (or retain in memoryFallback if storage fails!) — NEVER drop a returned hash!
        this.upsertAttempt(sentRecord);
        if (!this.isCurrent(session, gen)) {
          void this.client
            .writeResume(session.tld, {
              planId: ready.planId,
              transactionHash: sendResult.transactionHash,
            })
            .catch(() => {});
          return;
        }
        if (session.unsureTimer !== undefined) {
          clearTimeout(session.unsureTimer);
          session.unsureTimer = undefined;
        }
        session.pendingHash = sendResult.transactionHash;
        session.pendingStepIndex = ready.completed;
        session.unsureStepIndex = null;
        session.pollAttempt = 0;
        session.phase = "saving";
        this.callbacks.onStateChange();
        void this.runResume(session, gen, {
          userTriggeredNext: false,
          switchCount: 0,
          expiryRefreshCount: 0,
        });
        return;
      }

      // Definite pre-send refusal/failure/cancel: remove ONLY THIS attemptId even if unmounted!
      if (
        sendResult.status === "rejected" ||
        sendResult.status === "wrong-wallet" ||
        sendResult.status === "failed" ||
        sendResult.status === "cancelled"
      ) {
        this.removeAttemptById(session.tld, attemptId);
        if (!this.isCurrent(session, gen)) return;
        session.hasInvokedSendTransaction = false;
        session.unsureStepIndex = null;
        if (session.unsureTimer !== undefined) {
          clearTimeout(session.unsureTimer);
          session.unsureTimer = undefined;
        }
        if (sendResult.status === "cancelled" && expiredDuringWalletReads && isPromptStillAllowed()) {
          if (opts.expiryRefreshCount < MAX_EXPIRY_REFRESHES) {
            keepLockForRefresh = true;
            needExpiryResume = true;
            return;
          }
          session.phase = ready.completed > 0 ? "part" : "failed";
        } else if (sendResult.status === "cancelled") {
          if (ready.completed > 0) {
            session.phase = "next";
          } else {
            this.clearSessionTimers(session);
            this.sessions.delete(session.tld);
          }
        } else if (sendResult.status === "rejected") {
          session.phase = ready.completed > 0 ? "part" : "rejected";
        } else if (sendResult.status === "wrong-wallet") {
          session.walletLabel = formatShortAddress(ready.expectedSigner);
          session.phase = "wrong-wallet";
        } else {
          session.phase = ready.completed > 0 ? "part" : "failed";
        }
        this.callbacks.onStateChange();
        return;
      }

      // Ambiguous send (closed wallet without answer, timeout): keep { transactionHash: null } entry!
      if (!this.isCurrent(session, gen)) return;
      session.unsureStepIndex = ready.completed;
      session.pollAttempt = 0;
      if ((session.phase as SavePhase) !== "unsure") session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
    } finally {
      if (session.activePromptCancel === promptToken) {
        session.activePromptCancel = null;
      }
      if (!keepLockForRefresh) {
        this.releaseForAttempt(session.tld, attemptId);
      }
    }

    if (needPostSwitchResume && this.isCurrent(session, gen) && isPromptStillAllowed()) {
      session.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(session, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount + 1,
        expiryRefreshCount: opts.expiryRefreshCount,
      });
      if (!this.isCurrent(session, gen) || (session.phase !== "wallet" && session.phase !== "preparing")) {
        this.releaseForAttempt(session.tld, attemptId);
      }
      return;
    }

    if (needExpiryResume && this.isCurrent(session, gen) && isPromptStillAllowed()) {
      session.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(session, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      if (!this.isCurrent(session, gen) || (session.phase !== "wallet" && session.phase !== "preparing")) {
        this.releaseForAttempt(session.tld, attemptId);
      }
      return;
    }

    if (keepLockForRefresh) {
      this.releaseForAttempt(session.tld, attemptId);
    }
  }
}
