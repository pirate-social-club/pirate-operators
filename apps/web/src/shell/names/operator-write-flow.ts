// Plain-variable C2 write + wallet flow controller with durable browser persistence and cross-tab safety (Track Q2c-1).
// Guarantees:
// 1. Verifies explicit account + chain match and durable storage BEFORE prompting the wallet, and
//    re-verifies chain/account + fetches a fresh `ready` call after an interactive chain switch.
// 2. Persists { tld, planId, transactionHash } BEFORE calling write-resume and NEVER deletes an
//    uncertain/submitted recovery record or claims "Nothing was changed." on 404/non-transient errors.
// 3. Serializes wallet prompts across tabs (in-process lock + navigator.locks + read-back ownership),
//    never infers refusal from elapsed time, and avoids cross-tab missing-hash rewrite loops.
// 4. Never auto-opens the wallet for a later step (completed > 0) or after view departure / sheet close.
// 5. Strict (wireTld, planId, gen) identity drops stale responses and never blocks other TLDs.
import type { SavePhase } from "./manage-names.tsx";
import {
  OperatorNamesError,
  formatShortAddress,
  type OperatorNamesClient,
  type OperatorWriteBlockedPrice,
  type OperatorWritePreviewRequest,
  type OperatorWritePricePair,
  type OperatorWriteResponse,
} from "./operator-names-client.ts";
import { isWalletUserRejectedError, type OperatorWalletSigner } from "./operator-wallet.ts";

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

export interface OperatorWriteViewState {
  readonly tld: string;
  readonly open: boolean;
  readonly phase: SavePhase;
  readonly steps: number;
  readonly saved: number;
  readonly wallet: string | undefined;
  readonly banner: "saving" | "next" | undefined;
}

export interface OperatorWriteControllerOptions {
  readonly client: OperatorNamesClient;
  readonly wallet: OperatorWalletSigner;
  readonly storage?: OperatorWriteStorage;
  readonly tabId?: string;
  readonly pollBaseMs?: number;
  readonly maxPollMs?: number;
  /** Returns true only while the moderator is still on `tld` and eligible to open the wallet. */
  readonly canPromptWallet?: (tld: string) => boolean;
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
const DEFAULT_POLL_BASE_MS = 2_000;
const DEFAULT_MAX_POLL_MS = 15_000;

// Synchronous in-realm prompt serialization for concurrent same-window tabs / tests.
const activePromptLocks = new Map<string, string>();

export function writeStorageKey(tld: string): string {
  return `${STORAGE_PREFIX}${tld}`;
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
  private readonly tabId: string;
  private readonly pollBaseMs: number;
  private readonly maxPollMs: number;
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
    this.tabId =
      options.tabId ?? `tab-${Math.random().toString(36).slice(2, 10)}-${options.client.nowMs()}`;
    this.pollBaseMs = options.pollBaseMs ?? DEFAULT_POLL_BASE_MS;
    this.maxPollMs = options.maxPollMs ?? DEFAULT_MAX_POLL_MS;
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
        : session.phase === "saving" || session.phase === "preparing" || session.phase === "wallet"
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
    // Closing the sheet during pre-send preparation withdraws wallet-prompt permission.
    if (session.phase === "preparing" && !this.hasPostSendActivity(session)) {
      this.withdrawPreSendPrompt(tld);
      return;
    }
    // Terminal states can be cleared once the moderator dismisses the sheet.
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
    void this.runResume(session, session.gen, { userTriggeredNext: true, postSwitchRechecked: false });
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
      void this.runResume(session, session.gen, { userTriggeredNext: true, postSwitchRechecked: false });
    } else if (session.initialRequest !== null) {
      void this.runPreview(session, session.gen);
    }
  }

  clearForTld(tld: string): void {
    const session = this.sessions.get(tld);
    if (session) {
      session.gen = ++this.nextGen;
      this.clearSessionTimers(session);
      this.sessions.delete(tld);
    }
    this.releaseInMemoryLock(tld);
    this.removeRecord(tld);
    this.callbacks.onStateChange();
  }

  enterForbidden(): void {
    if (this.forbidden) return;
    this.forbidden = true;
    for (const session of this.sessions.values()) {
      session.gen = ++this.nextGen;
      this.clearSessionTimers(session);
      this.releaseInMemoryLock(session.tld);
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
      this.releaseInMemoryLock(session.tld);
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
    session.controller?.abort();
    session.controller = undefined;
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

  private removeRecord(tld: string): void {
    try {
      this.storage.removeItem(writeStorageKey(tld));
    } catch {
      // Ignore removal errors.
    }
  }

  private releaseInMemoryLock(tld: string): void {
    const key = writeStorageKey(tld);
    if (activePromptLocks.get(key) === this.tabId) {
      activePromptLocks.delete(key);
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
      // Leave unchanged records alone so observers never cancel backoff or loop across tabs.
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
          postSwitchRechecked: false,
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
      ambiguousStepIndex: record.state === "ambiguous" ? record.stepIndex : null,
      initialRequest: existing?.initialRequest ?? null,
      submittedTiers: existing?.submittedTiers ?? null,
      pollAttempt: 0,
      pollTimer: undefined,
      controller: undefined,
      walletInFlight: false,
      otherTabActive: isOtherTab,
      observedOnlyWalletLock: record.state === "wallet" && record.transactionHash === null,
      preSendWaiting: false,
      promptWithdrawn: false,
    };
    this.sessions.set(record.tld, session);
    this.callbacks.onStateChange();
    void this.runResume(session, session.gen, {
      userTriggeredNext: false,
      postSwitchRechecked: false,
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
          postSwitchRechecked: false,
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
        postSwitchRechecked: false,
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
    opts: { readonly userTriggeredNext: boolean; readonly postSwitchRechecked: boolean },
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
        postSwitchRechecked: opts.postSwitchRechecked,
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

    const hasUncertainOrPendingSubmission =
      session.pendingHash !== null ||
      session.ambiguousStepIndex !== null ||
      session.otherTabActive;

    // Once a transaction has been submitted (or is uncertain), NEVER delete the stored
    // recovery record and NEVER claim "Nothing was changed." on 404 plan_not_found,
    // unreadable HTTP 200 bodies, or other non-transient resume errors.
    if (hasUncertainOrPendingSubmission) {
      if (error instanceof OperatorNamesError && error.status === 401) {
        session.phase = "saving";
        this.callbacks.onStateChange();
        return;
      }
      if (session.ambiguousStepIndex === null) {
        session.ambiguousStepIndex = session.pendingStepIndex ?? session.saved;
      }
      session.phase = "saving";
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
      readonly postSwitchRechecked: boolean;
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
      this.releaseInMemoryLock(session.tld);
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
      this.removeRecord(session.tld);
      this.releaseInMemoryLock(session.tld);
      this.callbacks.onStateChange();
      return;
    }

    if (response.status === "conflict") {
      this.clearSessionTimers(session);
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.ambiguousStepIndex = null;
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      this.removeRecord(session.tld);
      this.releaseInMemoryLock(session.tld);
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
      // A `waiting` answer NEVER allows another wallet transaction.
      if (response.planId) {
        session.planId = response.planId;
      }
      const isMissingHash =
        response.reason === "missing_transaction_hash" || response.httpStatus === 202;
      if (isMissingHash) {
        session.ambiguousStepIndex = session.saved;
        session.observedOnlyWalletLock = false;
        if (session.planId) {
          // Only write if no identical ambiguous record is already persisted, preventing cross-tab ping-pong.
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
        session.phase = "saving";
      } else if (
        session.pendingHash !== null ||
        session.ambiguousStepIndex !== null ||
        session.otherTabActive ||
        session.saved > 0
      ) {
        session.phase = "saving";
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
      this.removeRecord(session.tld);
      session.phase = "owner";
      this.callbacks.onStateChange();
      return;
    }

    // If the server confirmed past our previous pending/ambiguous step, clear that step's lock.
    if (session.pendingStepIndex !== null && response.completed > session.pendingStepIndex) {
      session.pendingHash = null;
      session.pendingStepIndex = null;
      session.otherTabActive = false;
      session.observedOnlyWalletLock = false;
      this.removeRecord(session.tld);
    }
    if (session.ambiguousStepIndex !== null && response.completed > session.ambiguousStepIndex) {
      session.ambiguousStepIndex = null;
      this.removeRecord(session.tld);
    }

    // Never offer the same call again after an ambiguous send / missing_transaction_hash.
    if (session.ambiguousStepIndex === response.completed) {
      session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
      return;
    }

    // Check cross-tab storage right before opening the wallet.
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

    // Never auto-open the wallet for a later part (completed > 0). Wait for one user tap.
    if (response.completed > 0 && !opts.userTriggeredNext) {
      session.observedOnlyWalletLock = false;
      session.preSendWaiting = false;
      session.phase = "next";
      this.callbacks.onStateChange();
      return;
    }

    // Follower tab observing a clear pre-send refusal from Tab 1 (no hash ever sent, step 0 ready):
    // exit cleanly instead of getting trapped in `saving`.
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
          postSwitchRechecked: opts.postSwitchRechecked,
        });
        return;
      }
      session.phase = "saving";
      this.callbacks.onStateChange();
      return;
    }

    session.preSendWaiting = false;
    await this.executeWalletCall(session, gen, response, {
      postSwitchRechecked: opts.postSwitchRechecked,
    });
  }

  private async runWithPromptLock(
    tld: string,
    fn: () => Promise<void>,
  ): Promise<"acquired" | "busy"> {
    const key = writeStorageKey(tld);
    const existingHolder = activePromptLocks.get(key);
    if (existingHolder !== undefined && existingHolder !== this.tabId) {
      return "busy";
    }
    activePromptLocks.set(key, this.tabId);
    try {
      const webLocks =
        typeof globalThis.navigator !== "undefined" && "locks" in globalThis.navigator
          ? globalThis.navigator.locks
          : undefined;
      if (webLocks && typeof webLocks.request === "function") {
        let ran = false;
        await webLocks.request(key, { ifAvailable: true }, async (lock) => {
          if (!lock) return;
          ran = true;
          await fn();
        });
        return ran ? "acquired" : "busy";
      }
      await fn();
      return "acquired";
    } finally {
      this.releaseInMemoryLock(tld);
    }
  }

  private async executeWalletCall(
    session: TldWriteSession,
    gen: number,
    ready: Extract<OperatorWriteResponse, { readonly status: "ready" }>,
    opts: { readonly postSwitchRechecked: boolean },
  ): Promise<void> {
    if (!this.isCurrent(session, gen)) return;

    // 0. Check that the moderator is still on this TLD with the sheet active.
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

    // 1. Check connected wallet account matches expectedSigner before opening wallet.
    let connectedAccount: string | null = null;
    try {
      connectedAccount = await this.wallet.getAccount();
    } catch {
      connectedAccount = null;
    }
    if (!this.isCurrent(session, gen)) return;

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
    if (!this.isCurrent(session, gen)) return;

    if (currentChain === null) {
      session.phase = ready.completed > 0 ? "part" : "failed";
      this.callbacks.onStateChange();
      return;
    }

    if (currentChain !== ready.call.chainId) {
      if (!this.wallet.switchChain) {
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
      if (!this.isCurrent(session, gen)) return;

      // Re-verify BOTH chainId and account after interactive switch.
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
      if (!this.isCurrent(session, gen)) return;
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

      // Interactive switch can outlive C2's 60s expiry: fetch a FRESH `ready` before signing!
      if (!opts.postSwitchRechecked && this.canPromptNow(session)) {
        session.phase = "preparing";
        this.callbacks.onStateChange();
        await this.runResume(session, gen, {
          userTriggeredNext: true,
          postSwitchRechecked: true,
        });
        return;
      }
    }

    // 3. Serialize prompt ownership across tabs and verify durable storage BEFORE signing.
    const lockOutcome = await this.runWithPromptLock(session.tld, async () => {
      if (!this.isCurrent(session, gen) || !this.canPromptNow(session)) return;

      const otherRecord = this.readOtherActiveRecord(session.tld);
      if (otherRecord) {
        this.adoptRecord(otherRecord, { openSheet: session.sheetOpen });
        return;
      }

      const persistedLease = this.writeRecordDurable({
        tld: session.tld,
        planId: ready.planId,
        transactionHash: null,
        stepIndex: ready.completed,
        totalSteps: session.steps,
        state: "wallet",
        tabId: this.tabId,
        updatedAt: this.client.nowMs(),
      });
      if (!persistedLease) {
        // Storage unavailable/failed: fail closed BEFORE signing so we never risk losing a tx hash.
        session.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }

      // Confirm our tab still owns the lease after read-back.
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
        sendResult = await this.wallet.sendCall(ready.call);
      } catch (error: unknown) {
        sendResult = isWalletUserRejectedError(error)
          ? { status: "rejected" }
          : { status: "ambiguous", reason: error instanceof Error ? error.message : "wallet_error" };
      } finally {
        session.walletInFlight = false;
      }

      if (sendResult.status === "sent") {
        // CRITICAL: Persist { planId, transactionHash } BEFORE calling write-resume, even if
        // the component is about to unload or navigate away.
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
        if (!this.isCurrent(session, gen)) return;
        session.pendingHash = sendResult.transactionHash;
        session.pendingStepIndex = ready.completed;
        session.pollAttempt = 0;
        session.phase = "saving";
        this.callbacks.onStateChange();
        void this.runResume(session, gen, {
          userTriggeredNext: false,
          postSwitchRechecked: false,
        });
        return;
      }

      if (!this.isCurrent(session, gen)) {
        if (sendResult.status === "ambiguous") {
          this.writeRecordDurable({
            tld: session.tld,
            planId: ready.planId,
            transactionHash: null,
            stepIndex: ready.completed,
            totalSteps: session.steps,
            state: "ambiguous",
            tabId: this.tabId,
            updatedAt: this.client.nowMs(),
          });
        }
        return;
      }

      if (sendResult.status === "rejected") {
        this.clearOwnWalletLock(session.tld);
        session.phase = ready.completed > 0 ? "part" : "rejected";
        this.callbacks.onStateChange();
        return;
      }

      if (sendResult.status === "wrong-wallet") {
        this.clearOwnWalletLock(session.tld);
        session.walletLabel = formatShortAddress(ready.expectedSigner);
        session.phase = "wrong-wallet";
        this.callbacks.onStateChange();
        return;
      }

      if (sendResult.status === "failed") {
        this.clearOwnWalletLock(session.tld);
        session.phase = ready.completed > 0 ? "part" : "failed";
        this.callbacks.onStateChange();
        return;
      }

      // Ambiguous send (wallet closed without answer, timeout, lost/uncertain send):
      // NEVER claim "Nothing was changed" and NEVER offer the same call again!
      this.writeRecordDurable({
        tld: session.tld,
        planId: ready.planId,
        transactionHash: null,
        stepIndex: ready.completed,
        totalSteps: session.steps,
        state: "ambiguous",
        tabId: this.tabId,
        updatedAt: this.client.nowMs(),
      });
      session.ambiguousStepIndex = ready.completed;
      session.pollAttempt = 0;
      session.phase = "saving";
      this.callbacks.onStateChange();
      this.schedulePoll(session, gen, "resume");
    });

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
