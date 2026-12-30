// Simplified C2 write + wallet flow controller: per-TLD Web Locks only (no stored wallet lease)
// and per-attempt { planId, transactionHash | null } records (Track Q2c-1).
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
  readonly tld: string;
  readonly planId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly createdAtMs: number;
  readonly transactionHash: string | null;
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
    for (const item of parsed) {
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
        out.push({
          tld: r.tld,
          planId: r.planId,
          stepIndex: r.stepIndex,
          totalSteps: r.totalSteps,
          createdAtMs: r.createdAtMs,
          transactionHash: r.transactionHash,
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

function parseExpiresAtSec(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function isTldGoneError(error: unknown): boolean {
  return (
    error instanceof OperatorNamesError &&
    ((error.status === 404 && error.code === "tld_not_found") ||
      (error.status === 409 && error.code === "tld_retired"))
  );
}

interface TldWriteSession {
  readonly tld: string;
  gen: number;
  phase: SavePhase;
  sheetOpen: boolean;
  planId: string | null;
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
  ownsLock: boolean;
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
  private readonly callbacks: OperatorWriteControllerOptions;
  private readonly sessions = new Map<string, TldWriteSession>();
  private nextGen = 0;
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
    if (session.phase === "preparing" && !this.hasPostSendActivity(session)) {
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
    if (this.hasPostSendActivity(session)) return;
    if (session.phase === "preparing") {
      this.clearSessionTimers(session);
      if (session.saved > 0) {
        session.phase = "next";
      } else {
        this.sessions.delete(tld);
      }
      this.callbacks.onStateChange();
    }
  }

  /** Restore any stored attempt(s) for `tld` on load/navigation without ever auto-sending. */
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
    const attempts = this.readAttempts(tld);
    if (attempts.length === 0) return;

    const withHash = [...attempts].reverse().find((a) => a.transactionHash !== null);
    if (withHash) {
      this.adoptAttempt(withHash, { openSheet: false, phase: "saving" });
      return;
    }

    const latestNull = attempts.at(-1)!;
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

    const attempts = this.readAttempts(tld);
    const withHash = [...attempts].reverse().find((a) => a.transactionHash !== null);
    if (withHash) {
      this.adoptAttempt(withHash, { openSheet: true, phase: "saving" });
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
   * Allowed only in the tab holding the lock or when the lock is free; preserves older attempt entries
   * so any late hash still lands on its own `planId` and gets delivered to `write-resume`. */
  startAgainFromUnsure(tld: string): void {
    if (this.disposed || this.forbidden || !this.lock) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "unsure") return;
    const originalRequest = session.initialRequest;
    const alreadyOwnsLock = session.ownsLock;
    if (!originalRequest) return;

    void (async () => {
      if (!alreadyOwnsLock && (await this.lock!.isHeld(writeStorageKey(tld)))) {
        // Another tab still holds the lock; wait for it instead of sending concurrently.
        this.waitForLockThenInspect(session, session.gen);
        return;
      }
      if (this.disposed || this.forbidden) return;

      this.clearSessionTimers(session);
      const nextSession = this.createOrResetSession(tld, originalRequest);
      nextSession.ownsLock = alreadyOwnsLock;
      const gen = nextSession.gen;
      this.callbacks.onStateChange();

      let nextRequest = originalRequest;
      if (this.callbacks.readFreshSnapshot) {
        try {
          const fresh = await this.callbacks.readFreshSnapshot(tld);
          const freshReview = buildWriteReview(fresh.policy);
          if (freshReview) {
            nextRequest = { review: freshReview, changes: originalRequest.changes };
          }
        } catch {
          // Fall back to originalRequest; C2 will return 409 if stale.
        }
      }
      if (!this.isCurrent(nextSession, gen)) return;
      nextSession.initialRequest = nextRequest;
      await this.runPreview(nextSession, gen);
    })();
  }

  retry(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || this.hasPostSendActivity(session)) return;
    this.clearSessionTimers(session);
    session.pollAttempt = 0;
    session.promptWithdrawn = false;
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

  /** Clear in-memory state for a TLD (e.g. retirement / 404 tld_not_found).
   * NEVER deletes stored attempt records (especially submitted hashes). */
  clearForTld(tld: string): void {
    const session = this.sessions.get(tld);
    if (session) {
      session.gen = ++this.nextGen;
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
      this.clearSessionTimers(session);
    }
    this.sessions.clear();
  }

  private hasPostSendActivity(session: TldWriteSession): boolean {
    return (
      session.pendingHash !== null ||
      session.unsureStepIndex !== null ||
      session.ownsLock ||
      session.phase === "wallet" ||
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
      ownsLock: false,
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

  private readAttempts(tld: string): OperatorWriteAttemptRecord[] {
    try {
      return parseAttemptList(this.storage.getItem(writeStorageKey(tld)));
    } catch {
      return [];
    }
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
    const current = this.readAttempts(attempt.tld);
    const idx = current.findIndex(
      (a) => a.planId === attempt.planId && a.stepIndex === attempt.stepIndex,
    );
    const next =
      idx >= 0
        ? current.map((a, i) => (i === idx ? attempt : a))
        : [...current, attempt];
    return this.writeAttemptsDurable(attempt.tld, next);
  }

  /** Write full-sized placeholder (66-char hash size) before signing so full storage fails early,
   * then store the `{ transactionHash: null }` attempt entry. */
  private reserveAttemptBeforeWallet(attempt: OperatorWriteAttemptRecord): boolean {
    const probe: OperatorWriteAttemptRecord = {
      ...attempt,
      transactionHash: FULL_HASH_PLACEHOLDER,
    };
    if (!this.upsertAttempt(probe)) {
      return false;
    }
    if (!this.upsertAttempt(attempt)) {
      this.removeAttempt(attempt.tld, attempt.planId, attempt.stepIndex);
      return false;
    }
    return true;
  }

  private removeAttempt(tld: string, planId: string, stepIndex?: number): void {
    const current = this.readAttempts(tld);
    const filtered = current.filter(
      (a) => a.planId !== planId || (stepIndex !== undefined && a.stepIndex !== stepIndex),
    );
    if (filtered.length !== current.length) {
      this.writeAttemptsDurable(tld, filtered);
    }
  }

  private clearAllAttemptsForTld(tld: string): void {
    this.writeAttemptsDurable(tld, []);
  }

  private async restoreNullHashAttempt(tld: string, attempt: OperatorWriteAttemptRecord): Promise<void> {
    if (!this.lock) {
      this.adoptAttempt(attempt, { openSheet: false, phase: "unsure" });
      return;
    }
    const held = await this.lock.isHeld(writeStorageKey(tld));
    if (this.disposed || this.forbidden) return;
    if (!held) {
      // Lock is free and stored attempt has hash: null -> nobody knows -> `unsure`.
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
      ownsLock: false,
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
   * stored attempts under the lock and NEVER auto-sends. */
  private waitForLockThenInspect(session: TldWriteSession, gen: number): void {
    if (!this.lock || !this.isCurrent(session, gen)) return;
    session.phase = "wallet";
    this.callbacks.onStateChange();
    void this.lock.acquire(writeStorageKey(session.tld), async () => {
      if (!this.isCurrent(session, gen)) return;
      const attempts = this.readAttempts(session.tld);
      const withHash = [...attempts].reverse().find((a) => a.transactionHash !== null);
      if (withHash) {
        this.adoptAttempt(withHash, { openSheet: session.sheetOpen, phase: "saving" });
        return;
      }
      const latestNull = attempts.at(-1);
      if (latestNull) {
        this.adoptAttempt(latestNull, { openSheet: session.sheetOpen, phase: "unsure" });
        return;
      }
      // No stored record -> idle (close sheet, form as before).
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
      if (session.phase === "wallet" || session.phase === "saving") {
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
          session.pendingHash = null;
          session.pendingStepIndex = null;
          session.unsureStepIndex = null;
          session.phase = "done";
          this.clearAllAttemptsForTld(session.tld);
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
      session.planId = response.planId;
      session.saved = response.completed;
      session.steps = Math.max(response.effects?.length ?? response.completed, 1);
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.unsureStepIndex = null;
      session.preSendWaiting = false;
      session.phase = "done";
      this.clearAllAttemptsForTld(session.tld);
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
      // NEVER remove stored attempt records on 409 conflict!
      this.clearSessionTimers(session);
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.unsureStepIndex = null;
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
      this.removeAttempt(session.tld, response.planId, session.pendingStepIndex);
      session.pendingHash = null;
      session.pendingStepIndex = null;
    }
    if (session.unsureStepIndex !== null && response.completed > session.unsureStepIndex) {
      this.removeAttempt(session.tld, response.planId, session.unsureStepIndex);
      session.unsureStepIndex = null;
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
    await this.executeWalletCall(session, gen, response, {
      switchCount: opts.switchCount,
      expiryRefreshCount: opts.expiryRefreshCount,
    });
  }

  private async executeWalletCall(
    session: TldWriteSession,
    gen: number,
    ready: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
    opts: { readonly switchCount: number; readonly expiryRefreshCount: number },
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

    // No Web Locks -> fail closed (no fallback!).
    if (!this.lock) {
      session.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    let needPostSwitchResume = false;
    let needExpiryResume = false;

    const runUnderLock = async () => {
      session.ownsLock = true;
      try {
        if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;

        // 1. Verify connected account matches expectedSigner.
        let connectedAccount: string | null = null;
        try {
          connectedAccount = await this.wallet.getAccount();
        } catch {
          connectedAccount = null;
        }
        if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;
        if (!connectedAccount || connectedAccount.toLowerCase() !== ready.expectedSigner.toLowerCase()) {
          session.walletLabel = formatShortAddress(ready.expectedSigner);
          session.phase = "wrong-wallet";
          this.callbacks.onStateChange();
          return;
        }

        // 2. Require verified chain match; re-verify & fetch fresh ready after EVERY switch.
        let currentChain: number | null = null;
        try {
          currentChain = await this.wallet.getChainId();
        } catch {
          currentChain = null;
        }
        if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;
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
          try {
            await this.wallet.switchChain(ready.call.chainId);
          } catch (error: unknown) {
            if (!this.isCurrent(session, gen)) return;
            session.phase =
              ready.completed > 0
                ? "part"
                : isWalletUserRejectedError(error)
                  ? "rejected"
                  : "failed";
            this.callbacks.onStateChange();
            return;
          }
          if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;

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
          if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;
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
          needPostSwitchResume = true;
          return;
        }

        // 3. Revalidate `expiresAt` right before signing.
        const expiresAtSec = parseExpiresAtSec(ready.expiresAt);
        if (expiresAtSec !== null && Math.floor(this.client.nowMs() / 1000) >= expiresAtSec) {
          if (opts.expiryRefreshCount >= MAX_EXPIRY_REFRESHES) {
            session.phase = ready.completed > 0 ? "part" : "failed";
            this.callbacks.onStateChange();
            return;
          }
          needExpiryResume = true;
          return;
        }

        // 4. Write full-sized attempt placeholder before opening wallet so full storage fails early.
        const attemptBase: OperatorWriteAttemptRecord = {
          tld: session.tld,
          planId: ready.planId,
          stepIndex: ready.completed,
          totalSteps: session.steps,
          createdAtMs: this.client.nowMs(),
          transactionHash: null,
          ...(session.initialRequest ? { request: session.initialRequest } : {}),
        };
        if (!this.reserveAttemptBeforeWallet(attemptBase)) {
          session.phase = ready.completed > 0 ? "part" : "failed";
          this.callbacks.onStateChange();
          return;
        }

        session.phase = "wallet";
        this.scheduleUnsureTimer(session, gen);
        this.callbacks.onStateChange();

        let sendResult: Awaited<ReturnType<OperatorWalletSigner["sendCall"]>>;
        try {
          sendResult = await this.wallet.sendCall(ready.call, {
            canStillPrompt: () => this.isCurrent(session, gen) && this.canPromptNow(session),
          });
        } catch (error: unknown) {
          sendResult = isWalletUserRejectedError(error)
            ? { status: "rejected" }
            : { status: "ambiguous", reason: error instanceof Error ? error.message : "wallet_error" };
        }

        if (sendResult.status === "sent") {
          // Update THIS attempt's entry with the returned hash. If storage write fails,
          // NEVER drop the hash and NEVER show "Nothing was changed": keep in memory & send at once!
          this.upsertAttempt({
            ...attemptBase,
            transactionHash: sendResult.transactionHash,
          });
          if (!this.isCurrent(session, gen)) {
            // Unmounted or superseded by Save again: still deliver this hash on its own planId!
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

        // Definite pre-send refusal/failure/cancel: remove THIS attempt entry while holding the lock,
        // even if the component has already unmounted!
        if (
          sendResult.status === "rejected" ||
          sendResult.status === "wrong-wallet" ||
          sendResult.status === "failed" ||
          sendResult.status === "cancelled"
        ) {
          this.removeAttempt(session.tld, ready.planId, ready.completed);
          if (!this.isCurrent(session, gen)) return;
          if (session.unsureTimer !== undefined) {
            clearTimeout(session.unsureTimer);
            session.unsureTimer = undefined;
          }
          if (sendResult.status === "cancelled") {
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
        if (!session.ownsLock) {
          // Already released or handed off.
        } else if (!needPostSwitchResume && !needExpiryResume) {
          session.ownsLock = false;
        }
      }
    };

    if (session.ownsLock) {
      // Already holding this TLD's Web Lock (e.g. Save again from an unanswered wallet in this tab).
      await runUnderLock();
    } else {
      const outcome = await this.lock.tryAcquire(writeStorageKey(session.tld), runUnderLock);
      if (outcome === "busy" && this.isCurrent(session, gen)) {
        // Second tab: show "Confirm in your wallet", wait for lock, then re-read and NEVER auto-send!
        this.waitForLockThenInspect(session, gen);
        return;
      }
    }

    if (needPostSwitchResume && this.isCurrent(session, gen)) {
      session.ownsLock = false;
      session.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(session, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount + 1,
        expiryRefreshCount: opts.expiryRefreshCount,
      });
      return;
    }

    if (needExpiryResume && this.isCurrent(session, gen)) {
      session.ownsLock = false;
      session.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(session, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
    }
  }
}
