// Plain-variable C2 write + wallet flow controller with durable browser persistence,
// cross-tab exclusive locking, and `unsure` recovery (Track Q2c-1).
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

export interface PendingOperatorWriteRecord {
  readonly tld: string;
  readonly planId: string;
  readonly transactionHash: string | null;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly state: "wallet" | "pending" | "ambiguous";
  readonly tabId: string;
  readonly updatedAt: number;
}

export interface OperatorWriteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  subscribe?(listener: (key: string | null) => void): () => void;
}

export interface OperatorWriteLock {
  tryAcquire(key: string, fn: () => Promise<void>): Promise<"acquired" | "busy">;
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
  /** Cross-tab exclusive lock. Defaults to Web Locks API (`navigator.locks`); fails closed if unavailable. */
  readonly lock?: OperatorWriteLock | null;
  readonly tabId?: string;
  readonly pollBaseMs?: number;
  readonly maxPollMs?: number;
  /** Elapsed time without a hash before offering `phase: "unsure"` (default 2 minutes). */
  readonly unsureAfterMs?: number;
  /** Returns true only while the moderator is still on `tld` and eligible to open the wallet. */
  readonly canPromptWallet?: (tld: string) => boolean;
  /** Reads fresh policy + overrides for `tld` (used by `unsure` `onCheck` and `onAgain`). */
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

const STORAGE_PREFIX = "pirate:operator-names:write:";
const LEGACY_PLANS_PREFIX = "pirate:operator-names:legacy-plans:";
const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 15_000;
const DEFAULT_UNSURE_AFTER_MS = 120_000;
const MAX_SWITCH_RECHECKS = 2;
const MAX_EXPIRY_REFRESHES = 2;
const FULL_HASH_PLACEHOLDER = `0x${"f".repeat(64)}`;

export function writeStorageKey(tld: string): string {
  return `${STORAGE_PREFIX}${tld}`;
}

export function writeLegacyPlansKey(tld: string): string {
  return `${LEGACY_PLANS_PREFIX}${tld}`;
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
    subscribe(listener) {
      if (typeof globalThis.addEventListener !== "function") {
        return () => {};
      }
      const handler = (event: StorageEvent) => {
        listener(event.key);
      };
      globalThis.addEventListener("storage", handler);
      return () => globalThis.removeEventListener("storage", handler);
    },
  };
}

export function createMemoryWriteStorage(): OperatorWriteStorage & {
  readonly dump: () => ReadonlyMap<string, string>;
} {
  const map = new Map<string, string>();
  const listeners = new Set<(key: string | null) => void>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
      for (const listener of listeners) listener(key);
    },
    removeItem(key) {
      map.delete(key);
      for (const listener of listeners) listener(key);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dump() {
      return new Map(map);
    },
  };
}

/** Injectable cross-tab lock for tests where `navigator.locks` is not provided by jsdom. */
export function createMemoryWriteLock(): OperatorWriteLock {
  const held = new Set<string>();
  return {
    async tryAcquire(key, fn) {
      if (held.has(key)) return "busy";
      held.add(key);
      try {
        await fn();
      } finally {
        held.delete(key);
      }
      return "acquired";
    },
  };
}

/** Browser cross-tab exclusive lock backed by Web Locks API (`navigator.locks`).
 * Returns null when Web Locks is unavailable so the caller fails closed instead of faking exclusion. */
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
  };
}

function parsePendingRecord(raw: string | null): PendingOperatorWriteRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.tld !== "string" ||
      typeof record.planId !== "string" ||
      (record.transactionHash !== null && typeof record.transactionHash !== "string") ||
      typeof record.stepIndex !== "number" ||
      !Number.isSafeInteger(record.stepIndex) ||
      record.stepIndex < 0 ||
      typeof record.totalSteps !== "number" ||
      !Number.isSafeInteger(record.totalSteps) ||
      record.totalSteps < 1 ||
      (record.state !== "wallet" && record.state !== "pending" && record.state !== "ambiguous") ||
      typeof record.tabId !== "string" ||
      typeof record.updatedAt !== "number"
    ) {
      return null;
    }
    return {
      tld: record.tld,
      planId: record.planId,
      transactionHash: record.transactionHash,
      stepIndex: record.stepIndex,
      totalSteps: record.totalSteps,
      state: record.state,
      tabId: record.tabId,
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

function parseExpiresAtSec(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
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
  ambiguousStepIndex: number | null;
  initialRequest: OperatorWritePreviewRequest | null;
  submittedTiers: readonly OperatorWritePricePair[] | null;
  pollAttempt: number;
  pollTimer: ReturnType<typeof setTimeout> | undefined;
  unsureTimer: ReturnType<typeof setTimeout> | undefined;
  unsureSinceMs: number | null;
  controller: AbortController | undefined;
  walletInFlight: boolean;
  otherTabActive: boolean;
  observedOnlyWalletLock: boolean;
  preSendWaiting: boolean;
  promptWithdrawn: boolean;
}

export class OperatorWriteController {
  private readonly client: OperatorNamesClient;
  private readonly wallet: OperatorWalletSigner;
  private readonly storage: OperatorWriteStorage;
  private readonly lock: OperatorWriteLock | null;
  private readonly tabId: string;
  private readonly pollBaseMs: number;
  private readonly maxPollMs: number;
  private readonly unsureAfterMs: number;
  private readonly callbacks: OperatorWriteControllerOptions;
  private readonly sessions = new Map<string, TldWriteSession>();
  private readonly unsubscribeStorage: () => void;
  private nextGen = 0;
  private disposed = false;
  private forbidden = false;

  constructor(options: OperatorWriteControllerOptions) {
    this.client = options.client;
    this.wallet = options.wallet;
    this.storage = options.storage ?? createBrowserWriteStorage();
    this.lock = options.lock === undefined ? createWebWriteLock() : options.lock;
    this.tabId =
      options.tabId ?? `tab-${Math.random().toString(36).slice(2, 10)}-${options.client.nowMs()}`;
    this.pollBaseMs = options.pollBaseMs ?? DEFAULT_POLL_BASE_MS;
    this.maxPollMs = options.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    this.unsureAfterMs = options.unsureAfterMs ?? DEFAULT_UNSURE_AFTER_MS;
    this.callbacks = options;
    this.unsubscribeStorage =
      this.storage.subscribe?.((key) => {
        if (this.disposed || this.forbidden) return;
        if (key === null) {
          for (const tld of this.sessions.keys()) {
            this.syncFromStorage(tld);
          }
          return;
        }
        if (key.startsWith(STORAGE_PREFIX)) {
          const tld = key.slice(STORAGE_PREFIX.length);
          if (tld) this.syncFromStorage(tld);
        }
      }) ?? (() => {});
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

  /** Withdraw permission to auto-open the wallet on view departure, sheet close, or TLD retirement.
   * Preserves post-send hash recovery in the background once a transaction has already been sent. */
  withdrawPreSendPrompt(tld: string): void {
    const session = this.sessions.get(tld);
    if (!session) return;
    session.promptWithdrawn = true;
    if (this.hasPostSendActivity(session)) {
      return;
    }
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

  /** Restore any persisted pending/ambiguous/other-tab save for a TLD without opening the wallet. */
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
    const record = this.readRecord(tld);
    if (!record) return;
    if (record.state === "wallet" && record.tabId === this.tabId) {
      return;
    }
    this.adoptRecord(record, { openSheet: false });
  }

  /** Start a new C2 write flow for `tld`. */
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

    const otherRecord = this.readOtherActiveRecord(tld);
    if (otherRecord) {
      this.adoptRecord(otherRecord, { openSheet: true });
      return;
    }

    const session = this.createOrResetSession(tld, request);
    this.callbacks.onStateChange();
    void this.runPreview(session, session.gen);
  }

  /** User tapped "Confirm" for the next part in a multi-step save.
   * Always fetches a fresh `ready` response from `write-resume` before opening the wallet. */
  confirmNext(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "next" || !session.planId) return;

    const otherRecord = this.readOtherActiveRecord(tld);
    if (otherRecord) {
      this.adoptRecord(otherRecord, { openSheet: true });
      return;
    }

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

  /** User tapped "Check again" in `phase: "unsure"`.
   * Checks `write-resume` AND a fresh safe snapshot (`policy` + `overrides`).
   * If the newer safe snapshot of the same binding matches EVERY requested change, marks `done`.
   * NEVER uses snapshot match to unlock the next step of an old multi-step plan. */
  checkUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "unsure") return;
    const gen = session.gen;
    void this.runUnsureCheck(session, gen);
  }

  /** User explicitly confirmed nothing was sent/pending in their wallet and tapped "Save again".
   * Preserves the old `planId` in storage for late hash delivery and starts a NEW `write-preview`. */
  startAgainFromUnsure(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session || session.phase !== "unsure") return;
    const originalRequest = session.initialRequest;
    const oldPlanId = session.planId;

    if (oldPlanId) {
      this.recordLegacyPlanId(tld, oldPlanId);
    }

    this.clearSessionTimers(session);
    // Only remove the active ambiguous record if it had no submitted transaction hash.
    if (!this.hasSubmittedHash(tld, session)) {
      this.removeRecord(tld);
    }
    this.sessions.delete(tld);

    if (!originalRequest) {
      this.callbacks.onStateChange();
      return;
    }

    const gen = ++this.nextGen;
    const freshSession = this.createOrResetSession(tld, originalRequest);
    freshSession.gen = gen;
    this.callbacks.onStateChange();

    void (async () => {
      let nextRequest = originalRequest;
      if (this.callbacks.readFreshSnapshot) {
        try {
          const fresh = await this.callbacks.readFreshSnapshot(tld);
          const freshReview = buildWriteReview(fresh.policy);
          if (freshReview) {
            nextRequest = { review: freshReview, changes: originalRequest.changes };
          }
        } catch {
          // Fall back to originalRequest if snapshot refresh fails; C2 will report 409 if stale.
        }
      }
      if (!this.isCurrent(freshSession, gen)) return;
      freshSession.initialRequest = nextRequest;
      await this.runPreview(freshSession, gen);
    })();
  }

  /** User tapped "Try again" in SaveSheet (rejected, failed, part, wrong-wallet). */
  retry(tld: string): void {
    if (this.disposed || this.forbidden) return;
    const session = this.sessions.get(tld);
    if (!session) return;
    if (this.hasPostSendActivity(session)) return;

    const otherRecord = this.readOtherActiveRecord(tld);
    if (otherRecord) {
      this.adoptRecord(otherRecord, { openSheet: true });
      return;
    }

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
   * NEVER deletes a persisted recovery record that already has a submitted `transactionHash`. */
  clearForTld(tld: string): void {
    const session = this.sessions.get(tld);
    const keepRecord = this.hasSubmittedHash(tld, session);
    if (session) {
      session.gen = ++this.nextGen;
      this.clearSessionTimers(session);
      this.sessions.delete(tld);
    }
    if (!keepRecord) {
      this.removeRecord(tld);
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
    this.unsubscribeStorage();
    for (const session of this.sessions.values()) {
      session.gen = ++this.nextGen;
      this.clearSessionTimers(session);
    }
    this.sessions.clear();
  }

  private hasPostSendActivity(session: TldWriteSession): boolean {
    return (
      session.pendingHash !== null ||
      session.ambiguousStepIndex !== null ||
      session.walletInFlight ||
      session.otherTabActive
    );
  }

  private hasSubmittedHash(tld: string, session?: TldWriteSession): boolean {
    if (session?.pendingHash !== null && session?.pendingHash !== undefined) {
      return true;
    }
    const stored = this.readRecord(tld);
    return stored !== null && stored.transactionHash !== null;
  }

  private canPromptNow(session: TldWriteSession): boolean {
    if (session.promptWithdrawn || !session.sheetOpen) return false;
    if (this.callbacks.canPromptWallet && !this.callbacks.canPromptWallet(session.tld)) {
      return false;
    }
    return true;
  }

  private createOrResetSession(
    tld: string,
    request: OperatorWritePreviewRequest | null,
  ): TldWriteSession {
    const existing = this.sessions.get(tld);
    if (existing) {
      this.clearSessionTimers(existing);
    }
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
      ambiguousStepIndex: null,
      initialRequest: request,
      submittedTiers: request?.changes.tiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      unsureSinceMs: null,
      controller: undefined,
      walletInFlight: false,
      otherTabActive: false,
      observedOnlyWalletLock: false,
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

  private scheduleUnsureTimer(session: TldWriteSession, gen: number): void {
    if (session.pendingHash !== null || session.ambiguousStepIndex === null) return;
    if (session.phase === "unsure") return;
    const now = this.client.nowMs();
    session.unsureSinceMs ??= now;
    const remainingMs = Math.max(0, this.unsureAfterMs - (now - session.unsureSinceMs));
    if (session.unsureTimer !== undefined) {
      clearTimeout(session.unsureTimer);
    }
    session.unsureTimer = setTimeout(() => {
      session.unsureTimer = undefined;
      if (!this.isCurrent(session, gen)) return;
      if (session.pendingHash !== null || session.ambiguousStepIndex === null) return;
      if (session.phase === "saving") {
        session.phase = "unsure";
        this.callbacks.onStateChange();
      }
    }, remainingMs);
  }

  private async runUnsureCheck(session: TldWriteSession, gen: number): Promise<void> {
    if (!this.isCurrent(session, gen)) return;

    // 1. Check write-resume first if we have a planId.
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

    // 2. Check a fresh safe snapshot (`policy` + `overrides`) for full completion of EVERY requested change.
    // NEVER unlocks the next step of an old multi-step plan!
    if (session.initialRequest && this.callbacks.readFreshSnapshot) {
      try {
        const fresh = await this.callbacks.readFreshSnapshot(session.tld);
        if (!this.isCurrent(session, gen)) return;
        if (doesSafeSnapshotMatchRequest(session.initialRequest, fresh.policy, fresh.overrides)) {
          this.clearSessionTimers(session);
          session.pendingHash = null;
          session.pendingStepIndex = null;
          session.ambiguousStepIndex = null;
          session.otherTabActive = false;
          session.observedOnlyWalletLock = false;
          session.phase = "done";
          this.removeRecord(session.tld);
          this.callbacks.onStateChange();
          this.callbacks.onSaveCompleted(session.tld);
          return;
        }
      } catch {
        // Stay in unsure on transient read failure.
      }
    }
  }

  private recordLegacyPlanId(tld: string, planId: string): void {
    const key = writeLegacyPlansKey(tld);
    let existing: string[] = [];
    try {
      const raw = this.storage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          existing = parsed.filter((item): item is string => typeof item === "string");
        }
      }
    } catch {
      existing = [];
    }
    if (!existing.includes(planId)) {
      existing.push(planId);
      try {
        this.storage.setItem(key, JSON.stringify(existing));
      } catch {
        // Best-effort preservation of legacy plan IDs.
      }
    }
  }

  private readRecord(tld: string): PendingOperatorWriteRecord | null {
    try {
      return parsePendingRecord(this.storage.getItem(writeStorageKey(tld)));
    } catch {
      return null;
    }
  }

  /** Persist a record durably and verify read-back. Returns false if storage failed or did not persist. */
  private writeRecordDurable(record: PendingOperatorWriteRecord): boolean {
    const key = writeStorageKey(record.tld);
    const serialized = JSON.stringify(record);
    try {
      this.storage.setItem(key, serialized);
      const readBack = this.storage.getItem(key);
      return readBack === serialized;
    } catch {
      return false;
    }
  }

  /** Reserve storage quota for a FULL pending record (including a 66-char tx hash) BEFORE signing,
   * then store the `"wallet"` lease and verify read-back. Fails closed if quota cannot fit a full record. */
  private reserveFullQuotaAndWriteLease(leaseRecord: PendingOperatorWriteRecord): boolean {
    const fullProbe: PendingOperatorWriteRecord = {
      ...leaseRecord,
      state: "pending",
      transactionHash: FULL_HASH_PLACEHOLDER,
    };
    if (!this.writeRecordDurable(fullProbe)) {
      return false;
    }
    if (!this.writeRecordDurable(leaseRecord)) {
      this.removeRecord(leaseRecord.tld);
      return false;
    }
    return true;
  }

  private removeRecord(tld: string): void {
    try {
      this.storage.removeItem(writeStorageKey(tld));
    } catch {
      // Ignore removal errors.
    }
  }

  /** Never infer refusal from elapsed time: ANY active wallet/pending/ambiguous record blocks a second prompt. */
  private readOtherActiveRecord(tld: string): PendingOperatorWriteRecord | null {
    const record = this.readRecord(tld);
    if (!record) return null;
    if (record.state === "pending" || record.state === "ambiguous") {
      return record;
    }
    if (record.state === "wallet" && record.tabId !== this.tabId) {
      return record;
    }
    return null;
  }

  private recordMatchesSession(
    session: TldWriteSession,
    record: PendingOperatorWriteRecord,
  ): boolean {
    const sessionState =
      session.ambiguousStepIndex !== null
        ? "ambiguous"
        : session.pendingHash !== null
          ? "pending"
          : session.observedOnlyWalletLock
            ? "wallet"
            : null;
    return (
      session.planId === record.planId &&
      session.pendingHash === record.transactionHash &&
      sessionState === record.state &&
      (session.pendingStepIndex ?? session.ambiguousStepIndex ?? session.saved) === record.stepIndex
    );
  }

  private syncFromStorage(tld: string): void {
    const record = this.readRecord(tld);
    const session = this.sessions.get(tld);
    if (record) {
      if (record.tabId === this.tabId) return;
      if (session?.walletInFlight) return;
      if (session && this.recordMatchesSession(session, record)) {
        return;
      }
      this.adoptRecord(record, { openSheet: session?.sheetOpen ?? false });
      return;
    }
    if (session && session.otherTabActive) {
      session.otherTabActive = false;
      if (session.planId) {
        this.clearSessionTimers(session);
        void this.runResume(session, session.gen, {
          userTriggeredNext: false,
          switchCount: 0,
          expiryRefreshCount: 0,
        });
      }
    }
  }

  private adoptRecord(
    record: PendingOperatorWriteRecord,
    options: { readonly openSheet: boolean },
  ): void {
    const existing = this.sessions.get(record.tld);
    if (existing) {
      this.clearSessionTimers(existing);
    }
    const isOtherTab = record.tabId !== this.tabId;
    const isAmbiguous = record.state === "ambiguous";
    const session: TldWriteSession = {
      tld: record.tld,
      gen: ++this.nextGen,
      phase: "saving",
      sheetOpen: options.openSheet,
      planId: record.planId,
      steps: Math.max(record.totalSteps, 1),
      saved: record.stepIndex,
      expectedSigner: existing?.expectedSigner ?? null,
      walletLabel: existing?.walletLabel,
      pendingHash: record.transactionHash,
      pendingStepIndex: record.transactionHash ? record.stepIndex : null,
      ambiguousStepIndex: isAmbiguous ? record.stepIndex : null,
      initialRequest: existing?.initialRequest ?? null,
      submittedTiers: existing?.submittedTiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      unsureTimer: undefined,
      unsureSinceMs: isAmbiguous && record.transactionHash === null ? record.updatedAt : null,
      controller: undefined,
      walletInFlight: false,
      otherTabActive: isOtherTab,
      observedOnlyWalletLock: record.state === "wallet" && record.transactionHash === null,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(record.tld, session);
    if (isAmbiguous && record.transactionHash === null) {
      this.scheduleUnsureTimer(session, session.gen);
    }
    this.callbacks.onStateChange();
    void this.runResume(session, session.gen, {
      userTriggeredNext: false,
      switchCount: 0,
      expiryRefreshCount: 0,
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

  private schedulePoll(
    session: TldWriteSession,
    gen: number,
    mode: "resume" | "preview",
  ): void {
    if (!this.isCurrent(session, gen)) return;
    if (session.pollTimer !== undefined) {
      clearTimeout(session.pollTimer);
    }
    const delayMs = Math.min(
      this.pollBaseMs * 2 ** Math.min(session.pollAttempt, 3),
      this.maxPollMs,
    );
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
      if (session.controller === controller) {
        session.controller = undefined;
      }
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
      if (session.controller === controller) {
        session.controller = undefined;
      }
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

    // Observer polling an owner's pre-send wallet lease: keep cleanly distinct from post-send
    // ambiguous so when the owner refuses and clears its lease, this follower can exit cleanly!
    const observingPreSendLease =
      session.otherTabActive &&
      session.observedOnlyWalletLock &&
      session.pendingHash === null &&
      session.ambiguousStepIndex === null;
    if (observingPreSendLease) {
      session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    const hasUncertainOrPendingSubmission =
      session.pendingHash !== null ||
      session.ambiguousStepIndex !== null ||
      session.otherTabActive;

    // Once a transaction has been submitted (or is uncertain), NEVER delete the stored
    // recovery record and NEVER claim "Nothing was changed." on 404 plan_not_found,
    // unreadable HTTP 200 bodies, or other non-transient resume errors.
    if (hasUncertainOrPendingSubmission) {
      if (error instanceof OperatorNamesError && error.status === 401) {
        if (session.phase !== "unsure") session.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
      if (session.ambiguousStepIndex === null) {
        session.ambiguousStepIndex = session.pendingStepIndex ?? session.saved;
      }
      if (session.phase !== "unsure") {
        session.phase = "saving";
      }
      if (session.pendingHash === null) {
        this.scheduleUnsureTimer(session, gen);
      }
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    if (error instanceof OperatorNamesError && error.status === 404 && error.code === "plan_not_found") {
      this.removeRecord(session.tld);
      session.planId = null;
      session.phase = session.saved > 0 ? "changed" : "failed";
      this.callbacks.onStateChange();
      if (session.phase === "changed") {
        this.callbacks.onSaveConflict(session.tld);
      }
      return;
    }

    if (error instanceof OperatorNamesError && error.status === 401) {
      session.phase = session.saved > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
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
      session.ambiguousStepIndex = null;
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      session.phase = "done";
      this.removeRecord(session.tld);
      this.callbacks.onStateChange();
      this.callbacks.onSaveCompleted(session.tld);
      return;
    }

    if (response.status === "blocked") {
      this.clearSessionTimers(session);
      session.planId = response.planId;
      session.saved = response.completed;
      session.steps = Math.max(response.effects?.length ?? 1, 1);
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      session.phase = "owner";
      if (!this.hasSubmittedHash(session.tld, session)) {
        this.removeRecord(session.tld);
      }
      this.callbacks.onStateChange();
      return;
    }

    if (response.status === "conflict") {
      const keepSubmittedHash = this.hasSubmittedHash(session.tld, session);
      this.clearSessionTimers(session);
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.ambiguousStepIndex = null;
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      // Preserve submitted { planId, transactionHash } across 409 conflicts for reconciliation!
      if (!keepSubmittedHash) {
        this.removeRecord(session.tld);
      }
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
      if (response.planId) {
        session.planId = response.planId;
      }
      const isMissingHash =
        response.reason === "missing_transaction_hash" || response.httpStatus === 202;
      if (isMissingHash) {
        session.ambiguousStepIndex = session.saved;
        session.observedOnlyWalletLock = false;
        if (session.planId) {
          const existing = this.readRecord(session.tld);
          const alreadySame =
            existing !== null &&
            existing.planId === session.planId &&
            existing.state === "ambiguous" &&
            existing.stepIndex === session.saved &&
            existing.transactionHash === session.pendingHash;
          if (!alreadySame) {
            this.writeRecordDurable({
              tld: session.tld,
              planId: session.planId,
              transactionHash: session.pendingHash,
              stepIndex: session.saved,
              totalSteps: session.steps,
              state: "ambiguous",
              tabId: this.tabId,
              updatedAt: this.client.nowMs(),
            });
          }
        }
        if (session.phase !== "unsure") {
          session.phase = "saving";
        }
        if (session.pendingHash === null) {
          this.scheduleUnsureTimer(session, gen);
        }
      } else if (
        session.pendingHash !== null ||
        session.ambiguousStepIndex !== null ||
        session.otherTabActive ||
        session.saved > 0
      ) {
        if (session.phase !== "unsure") {
          session.phase = "saving";
        }
      } else {
        if (!this.canPromptNow(session)) {
          this.withdrawPreSendPrompt(session.tld);
          return;
        }
        session.preSendWaiting = true;
        session.phase = "preparing";
      }
      this.callbacks.onStateChange();
      if (session.planId !== null) {
        this.schedulePoll(session, gen, "resume");
      } else {
        this.schedulePoll(session, gen, "preview");
      }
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
      if (!this.hasSubmittedHash(session.tld, session)) {
        this.removeRecord(session.tld);
      }
      session.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    if (session.pendingStepIndex !== null && response.completed > session.pendingStepIndex) {
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      this.removeRecord(session.tld);
    }
    if (session.ambiguousStepIndex !== null && response.completed > session.ambiguousStepIndex) {
      session.ambiguousStepIndex = null;
      session.unsureSinceMs = null;
      if (session.unsureTimer !== undefined) {
        clearTimeout(session.unsureTimer);
        session.unsureTimer = undefined;
      }
      this.removeRecord(session.tld);
    }

    // Never offer the same call again after an ambiguous send / missing_transaction_hash.
    if (session.ambiguousStepIndex === response.completed) {
      if (session.phase !== "unsure") {
        session.phase = "saving";
      }
      if (session.pendingHash === null) {
        this.scheduleUnsureTimer(session, gen);
      }
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    const otherRecord = this.readOtherActiveRecord(session.tld);
    if (otherRecord && otherRecord.stepIndex === response.completed) {
      session.otherTabActive = true;
      session.observedOnlyWalletLock =
        otherRecord.state === "wallet" && otherRecord.transactionHash === null;
      session.pendingHash = otherRecord.transactionHash;
      session.pendingStepIndex = otherRecord.transactionHash ? otherRecord.stepIndex : null;
      session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }
    session.otherTabActive = false;

    if (response.completed > 0 && !opts.userTriggeredNext) {
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      session.phase = "next";
      this.callbacks.onStateChange();
      return;
    }

    if (
      response.completed === 0 &&
      !opts.allowImmediateWallet &&
      !opts.userTriggeredNext &&
      session.pendingHash === null &&
      session.ambiguousStepIndex === null
    ) {
      if (session.observedOnlyWalletLock) {
        this.clearSessionTimers(session);
        this.sessions.delete(session.tld);
        this.callbacks.onStateChange();
        return;
      }
      if (session.preSendWaiting) {
        session.preSendWaiting = false;
        if (!this.canPromptNow(session)) {
          this.clearSessionTimers(session);
          this.sessions.delete(session.tld);
          this.callbacks.onStateChange();
          return;
        }
        await this.executeWalletCall(session, gen, response, {
          switchCount: opts.switchCount,
          expiryRefreshCount: opts.expiryRefreshCount,
        });
        return;
      }
      session.phase = "saving";
      this.callbacks.onStateChange();
      return;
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

    // Fail closed if cross-tab exclusion is unavailable (never pretend a realm-local Map excludes tabs).
    if (!this.lock) {
      session.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    // Acquire cross-tab exclusive lock BEFORE any wallet reads or interactive network switch!
    let needPostSwitchResume = false;
    let needExpiryResume = false;

    const lockOutcome = await this.lock.tryAcquire(writeStorageKey(session.tld), async () => {
      if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;

      const otherRecord = this.readOtherActiveRecord(session.tld);
      if (otherRecord) {
        this.adoptRecord(otherRecord, { openSheet: session.sheetOpen });
        return;
      }

      // 1. Check connected wallet account matches expectedSigner.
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

      // 2. Require an explicitly verified chain match (NEVER treat null/thrown chainId as matching).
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

        // Re-verify BOTH chainId and account after EVERY interactive switch.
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

        // Always fetch a FRESH `ready` after EVERY interactive switch!
        needPostSwitchResume = true;
        return;
      }

      // 3. Revalidate `expiresAt` right before signing (re-fetch fresh `ready` if expired).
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

      // 4. Reserve full pending-record storage quota (with 66-char hash) and write `"wallet"` lease.
      const leaseRecord: PendingOperatorWriteRecord = {
        tld: session.tld,
        planId: ready.planId,
        transactionHash: null,
        stepIndex: ready.completed,
        totalSteps: session.steps,
        state: "wallet",
        tabId: this.tabId,
        updatedAt: this.client.nowMs(),
      };
      if (!this.reserveFullQuotaAndWriteLease(leaseRecord)) {
        session.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }

      const ownerRecord = this.readRecord(session.tld);
      if (!ownerRecord || ownerRecord.tabId !== this.tabId) {
        if (ownerRecord) this.adoptRecord(ownerRecord, { openSheet: session.sheetOpen });
        return;
      }

      session.walletInFlight = true;
      session.phase = "wallet";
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
      } finally {
        session.walletInFlight = false;
      }

      if (sendResult.status === "sent") {
        // CRITICAL: ALWAYS persist { planId, transactionHash } AND deliver to write-resume,
        // even if the component unmounted or started a new plan while the wallet was open!
        this.writeRecordDurable({
          tld: session.tld,
          planId: ready.planId,
          transactionHash: sendResult.transactionHash,
          stepIndex: ready.completed,
          totalSteps: session.steps,
          state: "pending",
          tabId: this.tabId,
          updatedAt: this.client.nowMs(),
        });
        if (!this.isCurrent(session, gen)) {
          // Detached / unmounted / superseded delivery so the server NEVER loses a returned hash.
          void this.client
            .writeResume(session.tld, {
              planId: ready.planId,
              transactionHash: sendResult.transactionHash,
            })
            .catch(() => {});
          return;
        }
        session.pendingHash = sendResult.transactionHash;
        session.pendingStepIndex = ready.completed;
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

      // Definite pre-send outcomes: ALWAYS release our owned wallet lease EVEN AFTER UNMOUNT!
      if (
        sendResult.status === "rejected" ||
        sendResult.status === "wrong-wallet" ||
        sendResult.status === "failed" ||
        sendResult.status === "cancelled"
      ) {
        this.clearOwnWalletLock(session.tld);
        if (!this.isCurrent(session, gen)) return;

        if (sendResult.status === "cancelled") {
          if (ready.completed > 0) {
            session.phase = "next";
          } else {
            this.clearSessionTimers(session);
            this.sessions.delete(session.tld);
          }
          this.callbacks.onStateChange();
          return;
        }

        if (sendResult.status === "rejected") {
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

      // Ambiguous send (wallet closed without answer, timeout, lost/uncertain send):
      // NEVER claim "Nothing was changed" and NEVER offer the same call again!
      const now = this.client.nowMs();
      this.writeRecordDurable({
        tld: session.tld,
        planId: ready.planId,
        transactionHash: null,
        stepIndex: ready.completed,
        totalSteps: session.steps,
        state: "ambiguous",
        tabId: this.tabId,
        updatedAt: now,
      });
      if (!this.isCurrent(session, gen)) return;
      session.ambiguousStepIndex = ready.completed;
      session.unsureSinceMs = now;
      session.pollAttempt = 0;
      session.phase = "saving";
      this.scheduleUnsureTimer(session, gen);
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
    });

    if (needPostSwitchResume && this.isCurrent(session, gen)) {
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
      session.phase = "preparing";
      this.callbacks.onStateChange();
      await this.runResume(session, gen, {
        userTriggeredNext: true,
        switchCount: opts.switchCount,
        expiryRefreshCount: opts.expiryRefreshCount + 1,
      });
      return;
    }

    if (lockOutcome === "busy" && this.isCurrent(session, gen)) {
      const otherRecord = this.readOtherActiveRecord(session.tld);
      if (otherRecord) {
        this.adoptRecord(otherRecord, { openSheet: session.sheetOpen });
      } else {
        session.otherTabActive = true;
        session.observedOnlyWalletLock = true;
        session.phase = "saving";
        this.callbacks.onStateChange();
        this.schedulePoll(session, gen, "resume");
      }
    }
  }

  private clearOwnWalletLock(tld: string): void {
    const record = this.readRecord(tld);
    if (record && record.tabId === this.tabId && record.state === "wallet") {
      this.removeRecord(tld);
    }
  }
}
