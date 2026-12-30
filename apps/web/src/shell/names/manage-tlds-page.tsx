// Isolated Moderator TLD List, TLD Detail + Claim Switch, Handshake Records,
// and Read-Only Prices, Premium, and Reserved Names pages (Tracks Q2a + Q2b).
// Architecture: one serialized refresh() reader & writer for Q2a, independent policy & overrides
// readers for Q2b, plain `applied` / `appliedPolicy` / `appliedOverrides` variables for all
// non-render control flow, and action-scoped claim-switch responses.
import { Match, Show, Switch as SolidSwitch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { Button } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { PageActions } from "../management/page-actions.tsx";
import {
  NoTld,
  PremiumNamesPage,
  PricePage,
  RecordsPage,
  ReservedNamesPage,
  SaveSheet,
  TldList,
  TldPage,
  type NamePercents,
  type TldRecord,
} from "./manage-names.tsx";
import type { LengthPrices, PremiumName, UsernameTld } from "./names-model.ts";
import {
  DEFAULT_MIN_CONFIRMATIONS,
  OperatorNamesError,
  isTldClaimsRefusalError,
  mapOperatorOverridesToScreen,
  mapOperatorPolicyToScreen,
  mapOperatorRecordsToTldRecords,
  mapOperatorTldToUsernameTld,
  type MappedOperatorOverrides,
  type MappedOperatorPolicy,
  type OperatorClaimsEnabledResponse,
  type OperatorNamesClient,
  type OperatorOverridesResponse,
  type OperatorPolicyResponse,
  type OperatorWritePreviewRequest,
  type OperatorTldRecordsResponse,
  type OperatorTldSummary,
} from "./operator-names-client.ts";
import type { OperatorWalletSigner } from "./operator-wallet.ts";
import {
  buildEntranceRepairChanges,
  buildPremiumChanges,
  buildPriceChanges,
  buildReservedChanges,
  buildWriteReview,
  snapshotContainsChanges,
  isPricePolicyEditable,
  mapBlockedPriceToLengthRow,
} from "./operator-write-codec.ts";
import {
  OperatorWriteController,
  remainingDraftChanges,
  type OperatorWriteBaseline,
  type OperatorWriteLock,
  type OperatorWriteStorage,
  type OperatorWriteViewState,
} from "./operator-write-flow.ts";

export type ManageTldsView =
  | { readonly page: "list" }
  | { readonly page: "tld"; readonly tld: string }
  | { readonly page: "records"; readonly tld: string }
  | { readonly page: "prices"; readonly tld: string }
  | { readonly page: "premium"; readonly tld: string }
  | { readonly page: "reserved"; readonly tld: string };

export interface OperatorTldDetailSnapshot {
  readonly summary: OperatorTldSummary;
  readonly claims: OperatorClaimsEnabledResponse | null;
  readonly records: OperatorTldRecordsResponse | null;
}

export interface OperatorNamesSnapshot {
  readonly tlds: readonly OperatorTldSummary[];
  readonly selectedTld: string | null;
  readonly detail: OperatorTldDetailSnapshot | null;
}

export interface ManageTldsPageProps {
  readonly client: OperatorNamesClient;
  readonly wallet?: OperatorWalletSigner;
  readonly writeStorage?: OperatorWriteStorage;
  readonly writeLock?: OperatorWriteLock | null;
  readonly writePollBaseMs?: number;
  readonly writeMaxPollMs?: number;
  readonly unsureAfterMs?: number;
  readonly monotonicNowMs?: () => number;
  readonly readyFreshnessMs?: number;
  readonly view?: ManageTldsView;
  readonly initialTld?: string;
  readonly initialView?: ManageTldsView;
  readonly onAddTld?: () => void;
  readonly onNotFound?: () => void;
  readonly onViewChange?: (view: ManageTldsView) => void;
  readonly minConfirmations?: number;
  readonly retryBaseMs?: number;
  readonly maxRetryMs?: number;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_MAX_RETRY_MS = 8_000;
const CLAIM_REFUSED_MESSAGE = "Couldn’t turn on claiming.";
const CLAIM_SAVE_FAILED_MESSAGE = "Couldn’t save. Try again.";

function firstForbiddenOrError(results: readonly PromiseSettledResult<unknown>[]): unknown | null {
  let firstError: unknown = null;
  for (const result of results) {
    if (result.status !== "rejected") continue;
    if (result.reason instanceof OperatorNamesError && result.reason.status === 403) {
      return result.reason;
    }
    firstError ??= result.reason;
  }
  return firstError;
}

function isTldGoneError(error: unknown): boolean {
  return (
    error instanceof OperatorNamesError &&
    ((error.status === 404 && error.code === "tld_not_found") ||
      (error.status === 409 && error.code === "tld_retired"))
  );
}

function hasUsableRecords(records: OperatorTldRecordsResponse | null | undefined): boolean {
  return Boolean(records && !(records.records.length === 0 && records.recordsStatus === "unknown"));
}

/** Settle sibling reads concurrently; if ANY sibling rejects with HTTP 403, immediately abort
 * remaining siblings and reject with that 403 without waiting for a stalled sibling. */
function settleSiblingsAbortOn403<T extends readonly Promise<unknown>[]>(
  controller: AbortController,
  promises: T,
): Promise<{ [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> }> {
  return new Promise((resolve, reject) => {
    let settled403 = false;
    const on403 = (reason: unknown) => {
      if (settled403) return;
      settled403 = true;
      controller.abort();
      reject(reason);
    };
    const tracked = promises.map((promise) =>
      promise.then(
        (value): PromiseSettledResult<unknown> => ({ status: "fulfilled", value }),
        (reason): PromiseSettledResult<unknown> => {
          if (reason instanceof OperatorNamesError && reason.status === 403) {
            on403(reason);
          }
          return { status: "rejected", reason };
        },
      ),
    );
    void Promise.all(tracked).then((results) => {
      if (!settled403) {
        resolve(results as { [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> });
      }
    });
  });
}

function viewsEqual(a: ManageTldsView, b: ManageTldsView): boolean {
  if (a.page !== b.page) return false;
  if (a.page === "list" || b.page === "list") return true;
  return a.tld === b.tld;
}

function overridesMatchPolicySnapshot(
  policy: OperatorPolicyResponse | null | undefined,
  overrides: OperatorOverridesResponse | null | undefined,
): boolean {
  if (!policy || !overrides) return false;
  if (policy.tld !== overrides.tld || policy.retired || overrides.retired) return false;
  if (!overrides.snapshotReady) return false;
  if (
    typeof policy.enrollmentEpoch !== "number" ||
    typeof overrides.enrollmentEpoch !== "number" ||
    overrides.enrollmentEpoch !== policy.enrollmentEpoch
  ) {
    return false;
  }
  if (
    policy.safeBlockHash === null ||
    policy.safeBlockNumber === null ||
    overrides.safeBlockHash !== policy.safeBlockHash ||
    overrides.safeBlockNumber !== policy.safeBlockNumber
  ) {
    return false;
  }
  return true;
}

function formatWriteCodecError(error: string): string {
  switch (error) {
    case "too_many_changes":
      return "Save at most 16 changes at a time.";
    case "duplicate_label":
      return "Remove duplicate usernames before saving.";
    case "invalid_royalty":
      return "Enter a royalty up to 100% with at most two decimal places.";
    case "invalid_primary_price":
    case "invalid_renewal_price":
      return "Enter a valid price.";
    case "protected_hold":
      return "Names held for another wallet or an auction can’t be changed here.";
    case "protected_entrance":
      return "The community’s address can’t be changed here.";
    case "invalid_label":
      return "Enter a valid username.";
    default:
      return "Check your changes and try again.";
  }
}

export function ManageTldsPage(props: ManageTldsPageProps) {
  const startView: ManageTldsView = untrack(
    () =>
      props.view ??
      props.initialView ??
      (props.initialTld ? ({ page: "tld", tld: props.initialTld } as const) : ({ page: "list" } as const)),
  );
  const minConfirmations = () => props.minConfirmations ?? DEFAULT_MIN_CONFIRMATIONS;

  // Render-only Solid 2 signals. All control-flow decisions read from the plain variables below.
  const [loadPhase, setLoadPhase] = createSignal<"loading" | "ready" | "failed" | "not-found">("loading");
  const [viewSignal, setViewSignal] = createSignal<ManageTldsView>(startView);
  const [tldsSignal, setTldsSignal] = createSignal<readonly OperatorTldSummary[]>([]);
  const [detailSignal, setDetailSignal] = createSignal<OperatorTldDetailSnapshot | null>(null);
  const [recordsPhase, setRecordsPhase] = createSignal<"loading" | "ready" | "failed">("loading");
  const [recordsChecking, setRecordsChecking] = createSignal(false);
  const [claimsPendingTld, setClaimsPendingTld] = createSignal<string | null>(null);
  const [optimisticClaims, setOptimisticClaims] = createSignal<{ readonly tld: string; readonly value: boolean } | null>(
    null,
  );
  const [claimsError, setClaimsError] = createSignal<string | null>(null);
  const [policySignal, setPolicySignal] = createSignal<{
    readonly tld: string;
    readonly data: OperatorPolicyResponse;
  } | null>(null);
  const [policyPhase, setPolicyPhase] = createSignal<"idle" | "loading" | "ready" | "failed">("idle");
  const [overridesSignal, setOverridesSignal] = createSignal<{
    readonly tld: string;
    readonly data: OperatorOverridesResponse;
  } | null>(null);
  const [overridesPhase, setOverridesPhase] = createSignal<"idle" | "loading" | "checking" | "ready" | "failed">(
    "idle",
  );
  const [writeTick, setWriteTick] = createSignal(0);
  const [blockedPriceAlert, setBlockedPriceAlert] = createSignal<{
    readonly tld: string;
    readonly message: string;
  } | null>(null);
  const [saveFormError, setSaveFormError] = createSignal<{
    readonly tld: string;
    readonly page: ManageTldsView["page"];
    readonly message: string;
    readonly showPendingAction?: boolean;
  } | null>(null);
  const [policyRevisionTick, setPolicyRevisionTick] = createSignal(0);
  const [overridesRevisionTick, setOverridesRevisionTick] = createSignal(0);

  // Plain state for all non-render control flow (never read Solid 2 signals inside async logic).
  let disposed = false;
  let forbidden = false;
  let readOwed = false;
  let retryAttempt = 0;
  let currentView: ManageTldsView = startView;
  let applied: OperatorNamesSnapshot | null = null;
  let inFlightRun: { invalidated: boolean; promise: Promise<OperatorNamesSnapshot> } | null = null;
  let queuedFollowUp: Deferred<OperatorNamesSnapshot> | null = null;
  let refreshController: AbortController | undefined;
  let toggleController: AbortController | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let toggleSequence = 0;
  let actionGen = 0;
  let activeToggle: { readonly id: number; readonly gen: number; readonly tld: string; readonly target: boolean } | null = null;
  let writeController: OperatorWriteController | null = null;

  // Separate plain state for Q2b policy & overrides reads (strictly isolated from Q2a refresh/switch).
  let policyGen = 0;
  let policyController: AbortController | undefined;
  let policyRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let policyRetryAttempt = 0;
  let appliedPolicy: { readonly tld: string; readonly data: OperatorPolicyResponse } | null = null;

  let overridesGen = 0;
  let overridesController: AbortController | undefined;
  let overridesRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let overridesRetryAttempt = 0;
  let appliedOverrides: { readonly tld: string; readonly data: OperatorOverridesResponse } | null = null;

  // A dirty form keeps its starting values even while the latest review pin advances.
  type Draft = {
    key: string;
    policy: OperatorPolicyResponse;
    overrides: OperatorOverridesResponse | null;
    completed?: OperatorWritePreviewRequest;
  };
  let draft: Draft | null = null;
  let submittedDraft: Draft | null = null;
  const [formDraft, setFormDraft] = createSignal<Draft | null>(null);
  const trackDraft = (key: string, dirty: boolean) => {
    if (!dirty) {
      if (draft?.key === key) {
        draft = null;
        setFormDraft(null);
      }
      return;
    }
    if (!draft && appliedPolicy && currentView.page !== "list" && appliedPolicy.tld === currentView.tld) {
      draft = { key, policy: appliedPolicy.data, overrides: appliedOverrides?.data ?? null };
      setFormDraft(draft);
    }
  };

  // Advance only the fields that this save actually changed. Other rows still
  // belong to the original form, including rows added elsewhere during the save.
  const reconcileDraft = () => {
    const request = draft?.completed;
    const policy = appliedPolicy?.data;
    const overrides = appliedOverrides?.data;
    if (!draft || !request || !policy || draft.policy.tld !== policy.tld ||
        policy.operator?.toLowerCase() !== request.review.operator.toLowerCase() ||
        policy.enrollmentEpoch !== request.review.enrollmentEpoch ||
        !snapshotContainsChanges(request.changes, policy, overrides)) return;
    const { tiers, royaltyBps, premiums, reservations } = request.changes;
    const labels = new Set([...(premiums ?? []), ...(reservations ?? [])].map((item) => item.label));
    const before = draft.overrides;
    draft = {
      key: draft.key,
      policy: {
        ...draft.policy,
        ...(tiers ? { lengthPrices: policy.lengthPrices } : {}),
        ...(royaltyBps !== undefined ? { royaltyBps: policy.royaltyBps } : {}),
      },
      overrides: before && overrides && labels.size ? {
        ...before,
        overrides: [
          ...before.overrides.filter((item) => !labels.has(item.label)),
          ...overrides.overrides.filter((item) => labels.has(item.label)),
        ],
      } : before,
    };
    setFormDraft(draft);
  };

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const clearPolicyRetryTimer = () => {
    if (policyRetryTimer !== undefined) {
      clearTimeout(policyRetryTimer);
      policyRetryTimer = undefined;
    }
  };

  const clearOverridesRetryTimer = () => {
    if (overridesRetryTimer !== undefined) {
      clearTimeout(overridesRetryTimer);
      overridesRetryTimer = undefined;
    }
  };

  const abortPolicyAndOverrides = () => {
    clearPolicyRetryTimer();
    clearOverridesRetryTimer();
    policyGen += 1;
    overridesGen += 1;
    policyController?.abort();
    policyController = undefined;
    overridesController?.abort();
    overridesController = undefined;
  };

  const applySnapshot = (snapshot: OperatorNamesSnapshot) => {
    const prevTlds = applied?.tlds ?? [];
    const activeSet = new Set(snapshot.tlds.map((item) => item.tld));
    for (const prev of prevTlds) {
      if (!activeSet.has(prev.tld)) {
        writeController?.withdrawPreSendPrompt(prev.tld);
      }
    }
    applied = snapshot;
    readOwed = false;
    retryAttempt = 0;
    setTldsSignal(snapshot.tlds);
    setDetailSignal(snapshot.detail);
    setLoadPhase("ready");
    if (snapshot.detail?.records) {
      setRecordsPhase(hasUsableRecords(snapshot.detail.records) ? "ready" : "failed");
    }
    if (activeToggle === null) {
      setOptimisticClaims(null);
    }
    // Replay persisted pending hashes for any enrolled TLD even when loaded into the default "list" view.
    for (const item of snapshot.tlds) {
      writeController?.restorePendingForTld(item.tld);
    }
  };

  const enterForbidden = () => {
    if (forbidden) return;
    clearRetryTimer();
    abortPolicyAndOverrides();
    writeController?.enterForbidden();
    forbidden = true;
    readOwed = false;
    applied = null;
    appliedPolicy = null;
    appliedOverrides = null;
    activeToggle = null;
    refreshController?.abort();
    refreshController = undefined;
    toggleController?.abort();
    toggleController = undefined;
    if (queuedFollowUp) {
      const abandoned = queuedFollowUp;
      queuedFollowUp = null;
      abandoned.reject(new OperatorNamesError("forbidden", 403));
    }
    setClaimsPendingTld(null);
    setOptimisticClaims(null);
    setClaimsError(null);
    setBlockedPriceAlert(null);
    setSaveFormError(null);
    setRecordsChecking(false);
    setTldsSignal([]);
    setDetailSignal(null);
    setPolicySignal(null);
    setPolicyPhase("idle");
    setOverridesSignal(null);
    setOverridesPhase("idle");
    setLoadPhase("not-found");
    props.onNotFound?.();
  };

  const handleTldGone = (wireTld: string, options: { readonly triggerRefresh?: boolean } = {}) => {
    if (disposed || forbidden) return;
    writeController?.clearForTld(wireTld);
    if (appliedPolicy?.tld === wireTld) {
      appliedPolicy = null;
      setPolicySignal(null);
      setPolicyPhase("idle");
    }
    if (appliedOverrides?.tld === wireTld) {
      appliedOverrides = null;
      setOverridesSignal(null);
      setOverridesPhase("idle");
    }
    if (blockedPriceAlert()?.tld === wireTld) {
      setBlockedPriceAlert(null);
    }
    if (saveFormError()?.tld === wireTld) {
      setSaveFormError(null);
    }
    if (applied) {
      const remaining = applied.tlds.filter((item) => item.tld !== wireTld);
      const clearingDetail = applied.detail?.summary.tld === wireTld;
      const nextDetail = clearingDetail ? null : applied.detail;
      const nextSelected = applied.selectedTld === wireTld ? null : applied.selectedTld;
      applied = { tlds: remaining, selectedTld: nextSelected, detail: nextDetail };
      setTldsSignal(remaining);
      if (clearingDetail) {
        setDetailSignal(null);
      }
    }
    const latestView = currentView as ManageTldsView;
    if (latestView.page !== "list" && latestView.tld === wireTld) {
      actionGen += 1;
      abortPolicyAndOverrides();
      setClaimsError(null);
      currentView = { page: "list" };
      setViewSignal(currentView);
      props.onViewChange?.(currentView);
    }
    if (options.triggerRefresh) {
      void refresh({ invalidate: true }).catch(() => {});
    }
  };

  const schedulePolicyRetry = (wireTld: string, expectedGen: number) => {
    clearPolicyRetryTimer();
    if (disposed || forbidden || policyGen !== expectedGen) return;
    const baseMs = props.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    const maxMs = props.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
    const delayMs = Math.min(baseMs * 2 ** Math.min(policyRetryAttempt, 3), maxMs);
    policyRetryAttempt += 1;
    policyRetryTimer = setTimeout(() => {
      policyRetryTimer = undefined;
      if (
        !disposed &&
        !forbidden &&
        policyGen === expectedGen &&
        currentView.page !== "list" &&
        currentView.tld === wireTld
      ) {
        void loadPolicyForTld(wireTld, { resetRetry: false });
      }
    }, delayMs);
  };

  const loadPolicyForTld = async (
    wireTld: string,
    options: { readonly resetRetry?: boolean } = {},
  ) => {
    if (disposed || forbidden) return;
    clearPolicyRetryTimer();
    if (options.resetRetry) {
      policyRetryAttempt = 0;
    }
    policyController?.abort();
    const controller = new AbortController();
    policyController = controller;
    const myGen = ++policyGen;

    if (appliedPolicy?.tld !== wireTld) {
      appliedPolicy = null;
      setPolicySignal(null);
      setPolicyPhase("loading");
    }

    try {
      const response = await props.client.getPolicy(wireTld, controller.signal);
      if (disposed || forbidden) return;
      if (policyGen !== myGen || currentView.page === "list" || currentView.tld !== wireTld) return;
      if (response.retired) {
        handleTldGone(wireTld, { triggerRefresh: true });
        return;
      }
      // Treat a 200 policy response whose chain fields are unavailable as a failed read so
      // it never wipes a previously good reading of the same TLD and always retries.
      if (
        response.lengthPrices === null ||
        response.paymentTokenDecimals === null ||
        response.authorityStatus === "unknown"
      ) {
        if (appliedPolicy?.tld !== wireTld) {
          setPolicyPhase("failed");
        }
        schedulePolicyRetry(wireTld, myGen);
        return;
      }
      policyRetryAttempt = 0;
      const prevPolicy = appliedPolicy;
      appliedPolicy = { tld: wireTld, data: response };
      reconcileDraft();
      setPolicySignal(appliedPolicy);
      setPolicyPhase("ready");
      if (
        prevPolicy?.tld !== wireTld ||
        prevPolicy.data.safeBlockHash !== response.safeBlockHash ||
        prevPolicy.data.royaltyBps !== response.royaltyBps ||
        prevPolicy.data.salesEnabled !== response.salesEnabled
      ) {
        setPolicyRevisionTick((n) => n + 1);
      }
      if (policyController === controller) {
        policyController = undefined;
      }
      reconcilePolicyOverridesPins(wireTld);
    } catch (error: unknown) {
      if (disposed || forbidden) return;
      if (error instanceof OperatorNamesError && error.status === 403) {
        enterForbidden();
        return;
      }
      if (policyGen !== myGen || currentView.page === "list" || currentView.tld !== wireTld) return;
      if (isTldGoneError(error)) {
        handleTldGone(wireTld, { triggerRefresh: true });
        return;
      }
      if (appliedPolicy?.tld !== wireTld) {
        setPolicyPhase("failed");
      }
      if (!(error instanceof OperatorNamesError && error.status === 401)) {
        schedulePolicyRetry(wireTld, myGen);
      }
    } finally {
      if (policyController === controller) {
        policyController = undefined;
      }
    }
  };

  const scheduleOverridesRetry = (wireTld: string, expectedGen: number) => {
    clearOverridesRetryTimer();
    if (disposed || forbidden || overridesGen !== expectedGen) return;
    const baseMs = props.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    const maxMs = props.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
    const delayMs = Math.min(baseMs * 2 ** Math.min(overridesRetryAttempt, 3), maxMs);
    overridesRetryAttempt += 1;
    overridesRetryTimer = setTimeout(() => {
      overridesRetryTimer = undefined;
      if (
        !disposed &&
        !forbidden &&
        overridesGen === expectedGen &&
        currentView.page !== "list" &&
        currentView.tld === wireTld
      ) {
        void loadOverridesForTld(wireTld, { resetRetry: false });
      }
    }, delayMs);
  };

  const loadOverridesForTld = async (
    wireTld: string,
    options: { readonly resetRetry?: boolean } = {},
  ) => {
    if (disposed || forbidden) return;
    clearOverridesRetryTimer();
    if (options.resetRetry) {
      overridesRetryAttempt = 0;
    }
    overridesController?.abort();
    const controller = new AbortController();
    overridesController = controller;
    const myGen = ++overridesGen;

    if (appliedOverrides?.tld !== wireTld) {
      appliedOverrides = null;
      setOverridesSignal(null);
      setOverridesPhase("loading");
    }

    try {
      const response = await props.client.getAllOverrides(wireTld, controller.signal);
      if (disposed || forbidden) return;
      if (overridesGen !== myGen || currentView.page === "list" || currentView.tld !== wireTld) return;
      if (response.retired) {
        handleTldGone(wireTld, { triggerRefresh: true });
        return;
      }
      if (!response.snapshotReady) {
        if (appliedOverrides?.tld === wireTld && appliedOverrides.data.snapshotReady) {
          // Keep the last good reading shown and retry with bounded pauses.
          scheduleOverridesRetry(wireTld, myGen);
        } else if (response.indexedBlockNumber !== null) {
          setOverridesPhase("checking");
          scheduleOverridesRetry(wireTld, myGen);
        } else {
          setOverridesPhase("failed");
          scheduleOverridesRetry(wireTld, myGen);
        }
        return;
      }
      overridesRetryAttempt = 0;
      const prevOverrides = appliedOverrides;
      appliedOverrides = { tld: wireTld, data: response };
      reconcileDraft();
      setOverridesSignal(appliedOverrides);
      setOverridesPhase("ready");
      if (
        prevOverrides?.tld !== wireTld ||
        prevOverrides.data.safeBlockHash !== response.safeBlockHash ||
        prevOverrides.data.overrideEpoch !== response.overrideEpoch ||
        prevOverrides.data.overrides.length !== response.overrides.length
      ) {
        setOverridesRevisionTick((n) => n + 1);
      }
      if (overridesController === controller) {
        overridesController = undefined;
      }
      reconcilePolicyOverridesPins(wireTld);
    } catch (error: unknown) {
      if (disposed || forbidden) return;
      if (error instanceof OperatorNamesError && error.status === 403) {
        enterForbidden();
        return;
      }
      if (overridesGen !== myGen || currentView.page === "list" || currentView.tld !== wireTld) return;
      if (isTldGoneError(error)) {
        handleTldGone(wireTld, { triggerRefresh: true });
        return;
      }
      if (appliedOverrides?.tld !== wireTld) {
        setOverridesPhase("failed");
      }
      if (!(error instanceof OperatorNamesError && error.status === 401)) {
        scheduleOverridesRetry(wireTld, myGen);
      }
    } finally {
      if (overridesController === controller) {
        overridesController = undefined;
      }
    }
  };

  /** When policy and overrides are both loaded for the active TLD but disagree on safe block pin,
   * schedule a bounded backoff retry of the lagging side (or both) so they converge automatically. */
  const reconcilePolicyOverridesPins = (wireTld: string) => {
    if (disposed || forbidden || !props.wallet) return;
    if (currentView.page === "list" || currentView.tld !== wireTld) return;
    if (appliedPolicy?.tld !== wireTld || appliedOverrides?.tld !== wireTld) return;
    const pol = appliedPolicy.data;
    const ov = appliedOverrides.data;
    if (!ov.snapshotReady || pol.retired || ov.retired) return;
    if (overridesMatchPolicySnapshot(pol, ov)) return;
    if (pol.safeBlockNumber === null || ov.safeBlockNumber === null) return;
    try {
      const pNum = BigInt(pol.safeBlockNumber);
      const oNum = BigInt(ov.safeBlockNumber);
      if (pNum < oNum) {
        if (policyRetryTimer === undefined && !policyController) {
          schedulePolicyRetry(wireTld, policyGen);
        }
      } else if (oNum < pNum) {
        if (overridesRetryTimer === undefined && !overridesController) {
          scheduleOverridesRetry(wireTld, overridesGen);
        }
      } else {
        if (policyRetryTimer === undefined && !policyController) {
          schedulePolicyRetry(wireTld, policyGen);
        }
        if (overridesRetryTimer === undefined && !overridesController) {
          scheduleOverridesRetry(wireTld, overridesGen);
        }
      }
    } catch {
      // Ignore malformed block numbers.
    }
  };

  const syncPolicyAndOverridesForView = (view: ManageTldsView) => {
    if (disposed || forbidden) return;
    if (view.page === "list") {
      abortPolicyAndOverrides();
      return;
    }
    const wireTld = view.tld;
    if (appliedPolicy?.tld !== wireTld) {
      appliedPolicy = null;
      setPolicySignal(null);
      setPolicyPhase("idle");
    }
    if (appliedOverrides?.tld !== wireTld) {
      appliedOverrides = null;
      setOverridesSignal(null);
      setOverridesPhase("idle");
    }
    if (view.page === "tld") {
      void loadPolicyForTld(wireTld, { resetRetry: true });
      void loadOverridesForTld(wireTld, { resetRetry: true });
    } else if (view.page === "prices") {
      clearOverridesRetryTimer();
      overridesGen += 1;
      overridesController?.abort();
      overridesController = undefined;
      void loadPolicyForTld(wireTld, { resetRetry: true });
    } else if (view.page === "premium" || view.page === "reserved") {
      if (props.wallet) {
        void loadPolicyForTld(wireTld, { resetRetry: true });
      } else {
        clearPolicyRetryTimer();
        policyGen += 1;
        policyController?.abort();
        policyController = undefined;
      }
      void loadOverridesForTld(wireTld, { resetRetry: true });
    } else {
      abortPolicyAndOverrides();
    }
    writeController?.restorePendingForTld(wireTld);
  };

  const scheduleRetryIfOwed = () => {
    clearRetryTimer();
    if (disposed || forbidden || !readOwed) return;
    const baseMs = props.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    const maxMs = props.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
    const delayMs = Math.min(baseMs * 2 ** Math.min(retryAttempt, 3), maxMs);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!disposed && !forbidden && readOwed) {
        void refresh({ invalidate: false }).catch(() => {});
      }
    }, delayMs);
  };

  const startRefreshRun = (targetDeferred?: Deferred<OperatorNamesSnapshot>): Promise<OperatorNamesSnapshot> => {
    clearRetryTimer();
    const controller = new AbortController();
    refreshController = controller;
    const run = { invalidated: false, promise: null as unknown as Promise<OperatorNamesSnapshot> };

    const execute = async (): Promise<OperatorNamesSnapshot> => {
      let appliedSnapshot: OperatorNamesSnapshot | null = null;
      let runError: unknown = null;
      const checkingRecords = currentView.page === "records";
      if (checkingRecords) {
        setRecordsChecking(true);
      }

      try {
        const snapshotView = currentView;
        const requestedTld = snapshotView.page === "list" ? null : snapshotView.tld;
        const listResponse = await props.client.listTlds(controller.signal);
        if (disposed || forbidden) {
          throw new OperatorNamesError(forbidden ? "forbidden" : "aborted", forbidden ? 403 : 0);
        }

        let activeTlds = listResponse.tlds.filter((item) => !item.retired);
        let selectedTld: string | null = requestedTld;
        let detail: OperatorTldDetailSnapshot | null = null;
        let returnedToList = false;

        if (requestedTld !== null) {
          const matchedSummary = activeTlds.find((item) => item.tld === requestedTld) ?? null;
          if (!matchedSummary) {
            selectedTld = null;
            detail = null;
            returnedToList = true;
          } else {
            const settled = await settleSiblingsAbortOn403(controller, [
              props.client.getClaimsEnabled(requestedTld, controller.signal),
              snapshotView.page === "records"
                ? props.client.getRecords(requestedTld, controller.signal)
                : Promise.resolve(
                    applied?.detail?.summary.tld === requestedTld ? applied.detail.records : null,
                  ),
            ] as const);
            if (disposed || forbidden) {
              throw new OperatorNamesError(forbidden ? "forbidden" : "aborted", forbidden ? 403 : 0);
            }

            if (settled.some((res) => res.status === "rejected" && isTldGoneError(res.reason))) {
              // TLD retired or disappeared between listTlds() and detail reads: drop it and return to list.
              activeTlds = activeTlds.filter((item) => item.tld !== requestedTld);
              selectedTld = null;
              detail = null;
              returnedToList = true;
            } else {
              const err = firstForbiddenOrError(settled);
              if (err !== null) throw err;

              const claims = (settled[0] as PromiseFulfilledResult<OperatorClaimsEnabledResponse>).value;
              const records = (settled[1] as PromiseFulfilledResult<OperatorTldRecordsResponse | null>).value;
              const syncedSummary: OperatorTldSummary = { ...matchedSummary, claimsEnabled: claims.claimsEnabled };
              activeTlds = activeTlds.map((item) => (item.tld === requestedTld ? syncedSummary : item));
              detail = { summary: syncedSummary, claims, records };
            }
          }
        }

        if (!run.invalidated && !forbidden) {
          if (returnedToList && currentView.page !== "list" && currentView.tld === requestedTld) {
            actionGen += 1;
            abortPolicyAndOverrides();
            if (appliedPolicy?.tld === requestedTld) {
              appliedPolicy = null;
              setPolicySignal(null);
              setPolicyPhase("idle");
            }
            if (appliedOverrides?.tld === requestedTld) {
              appliedOverrides = null;
              setOverridesSignal(null);
              setOverridesPhase("idle");
            }
            setClaimsError(null);
            currentView = { page: "list" };
            setViewSignal(currentView);
            props.onViewChange?.(currentView);
          }
          appliedSnapshot = { tlds: activeTlds, selectedTld, detail };
          applySnapshot(appliedSnapshot);
        }
      } catch (error: unknown) {
        runError = error;
        if (!disposed) {
          if (error instanceof OperatorNamesError && error.status === 403) {
            enterForbidden();
          } else if (!run.invalidated && !forbidden) {
            if (applied !== null) {
              readOwed = true;
              if (
                currentView.page === "records" &&
                (applied.detail?.summary.tld !== currentView.tld || !hasUsableRecords(applied.detail?.records))
              ) {
                setRecordsPhase("failed");
              }
            } else {
              setLoadPhase("failed");
            }
          }
        }
      } finally {
        if (inFlightRun === run) {
          inFlightRun = null;
          setRecordsChecking(false);
        }
        if (refreshController === controller) {
          refreshController = undefined;
        }

        if (disposed || forbidden) {
          if (queuedFollowUp) {
            const abandoned = queuedFollowUp;
            queuedFollowUp = null;
            abandoned.reject(new OperatorNamesError(forbidden ? "forbidden" : "aborted", forbidden ? 403 : 0));
          }
        } else if (queuedFollowUp) {
          const next = queuedFollowUp;
          queuedFollowUp = null;
          void startRefreshRun(next).catch(() => {});
        } else {
          scheduleRetryIfOwed();
        }
      }

      if (disposed) {
        const err = new OperatorNamesError("aborted", 0);
        targetDeferred?.reject(err);
        throw err;
      }

      if (run.invalidated) {
        const replacement = inFlightRun?.promise;
        if (replacement) {
          return replacement.then(
            (snap) => {
              targetDeferred?.resolve(snap);
              return snap;
            },
            (err) => {
              targetDeferred?.reject(err);
              throw err;
            },
          );
        }
      }

      if (appliedSnapshot) {
        targetDeferred?.resolve(appliedSnapshot);
        return appliedSnapshot;
      }

      const finalError = runError ?? new OperatorNamesError("unknown_error", 0);
      targetDeferred?.reject(finalError);
      throw finalError;
    };

    run.promise = execute();
    inFlightRun = run;
    return run.promise;
  };

  const refresh = (options: { readonly invalidate?: boolean } = {}): Promise<OperatorNamesSnapshot> => {
    if (disposed) return Promise.reject(new OperatorNamesError("aborted", 0));
    if (forbidden) return Promise.reject(new OperatorNamesError("forbidden", 403));

    if (options.invalidate) {
      readOwed = true;
      if (inFlightRun) {
        inFlightRun.invalidated = true;
        queuedFollowUp ??= createDeferred<OperatorNamesSnapshot>();
        return queuedFollowUp.promise;
      }
      return startRefreshRun();
    }

    if (inFlightRun) {
      if (inFlightRun.invalidated && queuedFollowUp) {
        return queuedFollowUp.promise;
      }
      return inFlightRun.promise;
    }

    return startRefreshRun();
  };

  const setView = (next: ManageTldsView, options: { readonly notifyHost?: boolean } = {}) => {
    if (disposed || forbidden) return;
    if (viewsEqual(next, currentView)) return;
    const prevView = currentView;
    if (prevView.page !== "list" && (next.page === "list" || next.tld !== prevView.tld)) {
      // Withdraw pre-send wallet-prompt permission when leaving the initiating TLD (preserves post-send recovery).
      writeController?.withdrawPreSendPrompt(prevView.tld);
    }
    actionGen += 1;
    draft = null;
    submittedDraft = null;
    setFormDraft(null);
    currentView = next;
    // Do NOT abort an in-flight claim-switch POST when changing views; let the save finish and refresh.
    setClaimsError(null);
    setSaveFormError(null);
    setViewSignal(next);
    if (options.notifyHost !== false) {
      props.onViewChange?.(next);
    }

    // Seed detail from plain `applied` ONLY when it matches `next.tld`; otherwise clear unmatched detail
    // so a previous TLD's rows/records are never displayed under a different TLD.
    if (next.page !== "list") {
      const existingSummary = applied?.tlds.find((item) => item.tld === next.tld) ?? null;
      if (existingSummary) {
        const sameTld = applied?.detail?.summary.tld === next.tld;
        const seededRecords = sameTld ? applied!.detail!.records : null;
        const seeded: OperatorTldDetailSnapshot = {
          summary: existingSummary,
          claims: sameTld ? applied!.detail!.claims : null,
          records: seededRecords,
        };
        if (applied) {
          applied = { ...applied, selectedTld: next.tld, detail: seeded };
        }
        setDetailSignal(seeded);
        if (next.page === "records") {
          setRecordsPhase(hasUsableRecords(seededRecords) ? "ready" : "loading");
        }
      } else {
        if (applied) {
          applied = { ...applied, selectedTld: next.tld, detail: null };
        }
        setDetailSignal(null);
        if (next.page === "records") {
          setRecordsPhase("loading");
        }
      }
    }

    void refresh({ invalidate: true }).catch(() => {});
    syncPolicyAndOverridesForView(next);
  };

  const applyLocalClaimsUpdate = (wireTld: string, claimsEnabled: boolean, version?: number) => {
    if (!applied) return;
    const nextTlds = applied.tlds.map((item) =>
      item.tld === wireTld ? { ...item, claimsEnabled } : item,
    );
    const nextDetail =
      applied.detail && applied.detail.summary.tld === wireTld
        ? {
            ...applied.detail,
            summary: { ...applied.detail.summary, claimsEnabled },
            claims:
              applied.detail.claims && version !== undefined
                ? { ...applied.detail.claims, claimsEnabled, version }
                : applied.detail.claims
                  ? { ...applied.detail.claims, claimsEnabled }
                  : null,
          }
        : applied.detail;
    applied = { ...applied, tlds: nextTlds, detail: nextDetail };
    setTldsSignal(nextTlds);
    setDetailSignal(nextDetail);
  };

  const handleClaimsToggle = async (desired: boolean) => {
    if (disposed || forbidden || activeToggle !== null) return;
    if (currentView.page !== "tld") return;
    const wireTld = currentView.tld;
    const currentDetail = applied?.detail;
    if (!currentDetail || currentDetail.summary.tld !== wireTld || !currentDetail.claims) {
      void refresh({ invalidate: true }).catch(() => {});
      return;
    }

    const reviewedVersion = currentDetail.claims.version;
    const toggleId = ++toggleSequence;
    const myGen = actionGen;
    const controller = new AbortController();
    toggleController = controller;
    activeToggle = { id: toggleId, gen: myGen, tld: wireTld, target: desired };

    setClaimsPendingTld(wireTld);
    setOptimisticClaims({ tld: wireTld, value: desired });
    setClaimsError(null);

    const isShowingActionTld = () =>
      !disposed &&
      !forbidden &&
      currentView.page === "tld" &&
      currentView.tld === wireTld;

    const isCurrentAction = () =>
      isShowingActionTld() &&
      actionGen === myGen &&
      activeToggle?.id === toggleId;

    const releaseAction = () => {
      if (toggleController === controller) toggleController = undefined;
      if (activeToggle?.id === toggleId) {
        activeToggle = null;
        setClaimsPendingTld(null);
        setOptimisticClaims(null);
      }
    };

    try {
      const response = await props.client.setClaimsEnabled(
        wireTld,
        { claimsEnabled: desired, reviewedVersion },
        controller.signal,
      );
      if (disposed || forbidden) return;
      if (activeToggle?.id === toggleId) {
        applyLocalClaimsUpdate(wireTld, response.claimsEnabled, response.version);
      }
      if (isCurrentAction()) {
        setClaimsError(null);
      }
      releaseAction();
      void refresh({ invalidate: true }).catch(() => {});
    } catch (error: unknown) {
      if (disposed || forbidden) return;

      if (error instanceof OperatorNamesError && error.status === 401) {
        releaseAction();
        return;
      }

      if (error instanceof OperatorNamesError && error.status === 403) {
        enterForbidden();
        return;
      }

      if (isTldGoneError(error)) {
        releaseAction();
        handleTldGone(wireTld, { triggerRefresh: true });
        return;
      }

      if (error instanceof OperatorNamesError && error.status === 409 && error.code === "version_changed") {
        let fresh: OperatorNamesSnapshot | null = null;
        try {
          fresh = await refresh({ invalidate: true });
        } catch {
          fresh = null;
        }
        const showAlertHere = isCurrentAction();
        releaseAction();
        if (showAlertHere) {
          setClaimsError(fresh ? null : CLAIM_SAVE_FAILED_MESSAGE);
        }
        return;
      }

      if (isTldClaimsRefusalError(error)) {
        const showAlertHere = isCurrentAction();
        if (activeToggle?.id === toggleId) {
          applyLocalClaimsUpdate(wireTld, false);
        }
        releaseAction();
        if (showAlertHere) {
          setClaimsError(CLAIM_REFUSED_MESSAGE);
        }
        void refresh({ invalidate: true }).catch(() => {});
        return;
      }

      if (error instanceof OperatorNamesError && error.status === 409 && error.code === "heads_unsettled") {
        const showAlertHere = isCurrentAction();
        releaseAction();
        if (showAlertHere) {
          setClaimsError(CLAIM_SAVE_FAILED_MESSAGE);
        }
        void refresh({ invalidate: true }).catch(() => {});
        return;
      }

      // Lost answer (network drop, timeout, 503/5xx, invalid JSON): NEVER auto-retry POST.
      // Read first: if server already shows the picked value, done with no alert.
      let fresh: OperatorNamesSnapshot | null = null;
      try {
        fresh = await refresh({ invalidate: true });
      } catch {
        fresh = null;
      }
      const showAlertHere = isCurrentAction();
      releaseAction();
      if (!showAlertHere) return;
      const serverValue =
        fresh?.detail?.summary.tld === wireTld
          ? fresh.detail.claims?.claimsEnabled ?? fresh.detail.summary.claimsEnabled
          : undefined;
      if (serverValue === desired) {
        setClaimsError(null);
      } else {
        setClaimsError(CLAIM_SAVE_FAILED_MESSAGE);
      }
    }
  };

  const reloadTldAfterWrite = (wireTld: string) => {
    if (disposed || forbidden) return;
    void refresh({ invalidate: true }).catch(() => {});
    if (currentView.page !== "list" && currentView.tld === wireTld) {
      void loadPolicyForTld(wireTld, { resetRetry: true });
      void loadOverridesForTld(wireTld, { resetRetry: true });
    }
  };

  const buildWriteBaseline = (
    changes: Parameters<typeof props.client.writePreview>[1]["changes"],
    policy: OperatorPolicyResponse | null,
    overrides: OperatorOverridesResponse | null,
  ): OperatorWriteBaseline => {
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
  };

  const startWriteForCurrentTld = (
    changes: Parameters<typeof props.client.writePreview>[1]["changes"],
  ) => {
    if (disposed || forbidden || !writeController) return;
    if (currentView.page === "list") return;
    const wireTld = currentView.tld;
    const hasPendingBanner =
      writeController.getViewState(wireTld)?.banner !== undefined ||
      writeController.hasPersistedPending(wireTld);
    if (hasPendingBanner && !writeController.matchesPendingChanges(wireTld, changes)) {
      const pendingDesc = writeController.describePendingChanges(wireTld);
      setSaveFormError({
        tld: wireTld,
        page: currentView.page,
        message: `A save for ${pendingDesc} is still in progress. Check or finish it before saving different changes.`,
        showPendingAction: true,
      });
      return;
    }
    const policy = appliedPolicy?.tld === wireTld ? appliedPolicy.data : null;
    const summary =
      applied?.detail?.summary.tld === wireTld
        ? applied.detail.summary
        : applied?.tlds.find((item) => item.tld === wireTld) ?? null;
    const review = buildWriteReview(policy, summary);
    if (!review) return;
    const overrides = appliedOverrides?.tld === wireTld ? appliedOverrides.data : null;
    if (draft && (draft.policy !== policy || draft.overrides !== overrides)) {
      const original = buildWriteReview(draft.policy);
      const remaining = original && policy?.paymentTokenDecimals === draft.policy.paymentTokenDecimals && remainingDraftChanges(
        { review: original, changes },
        { policy, overrides },
        buildWriteBaseline(changes, draft.policy, draft.overrides),
      );
      if (!remaining || !Object.keys(remaining).length) {
        setSaveFormError({ tld: wireTld, page: currentView.page, message: "Something changed. Reopen the page and review the changes." });
        return;
      }
      changes = remaining;
    }
    const baseline = buildWriteBaseline(changes, policy, overrides);
    if (!hasPendingBanner) submittedDraft = draft;
    writeController.startSave(wireTld, { review, changes }, baseline);
  };

  const handleSavePrices = (nextPrices: LengthPrices, nextPercents: NamePercents) => {
    if (disposed || forbidden || !writeController || currentView.page === "list") return;
    const wireTld = currentView.tld;
    const policy = draft?.policy ?? (appliedPolicy?.tld === wireTld ? appliedPolicy.data : null);
    if (!policy) return;
    setBlockedPriceAlert(null);
    setSaveFormError(null);
    const built = buildPriceChanges(nextPrices, nextPercents, policy);
    if (!built.changes) {
      if (built.error) {
        setSaveFormError({ tld: wireTld, page: "prices", message: formatWriteCodecError(built.error) });
      }
      return;
    }
    startWriteForCurrentTld(built.changes);
  };

  const handleSavePremium = (nextNames: readonly PremiumName[]) => {
    if (disposed || forbidden || !writeController || currentView.page === "list") return;
    const wireTld = currentView.tld;
    const policy = appliedPolicy?.tld === wireTld ? appliedPolicy.data : null;
    const overrides = appliedOverrides?.tld === wireTld ? appliedOverrides.data : null;
    if (!overridesMatchPolicySnapshot(policy, overrides)) {
      reloadTldAfterWrite(wireTld);
      return;
    }
    setSaveFormError(null);
    const built = buildPremiumChanges(nextNames, draft?.overrides ?? overrides!, draft?.policy ?? policy!);
    if (!built.changes) {
      if (built.error) {
        setSaveFormError({ tld: wireTld, page: "premium", message: formatWriteCodecError(built.error) });
      }
      return;
    }
    startWriteForCurrentTld(built.changes);
  };

  const handleSaveReserved = (nextNames: readonly string[]) => {
    if (disposed || forbidden || !writeController || currentView.page === "list") return;
    const wireTld = currentView.tld;
    const policy = appliedPolicy?.tld === wireTld ? appliedPolicy.data : null;
    const overrides = appliedOverrides?.tld === wireTld ? appliedOverrides.data : null;
    if (!overridesMatchPolicySnapshot(policy, overrides)) {
      reloadTldAfterWrite(wireTld);
      return;
    }
    setSaveFormError(null);
    const built = buildReservedChanges(nextNames, draft?.overrides ?? overrides!, draft?.policy ?? policy!);
    if (!built.changes) {
      if (built.error) {
        setSaveFormError({ tld: wireTld, page: "reserved", message: formatWriteCodecError(built.error) });
      }
      return;
    }
    startWriteForCurrentTld(built.changes);
  };

  const handleReserveOwn = () => {
    if (disposed || forbidden || !writeController || currentView.page === "list") return;
    const wireTld = currentView.tld;
    const policy = appliedPolicy?.tld === wireTld ? appliedPolicy.data : null;
    const overrides = appliedOverrides?.tld === wireTld ? appliedOverrides.data : null;
    if (!overridesMatchPolicySnapshot(policy, overrides)) {
      reloadTldAfterWrite(wireTld);
      return;
    }
    setSaveFormError(null);
    const changes = buildEntranceRepairChanges(policy!, overrides);
    if (!changes) return;
    startWriteForCurrentTld(changes);
  };

  const handleToggleSales = (enabled: boolean) => {
    if (disposed || forbidden || !writeController || currentView.page === "list") return;
    startWriteForCurrentTld({ salesEnabled: enabled });
  };

  createEffect(
    () => [props.client, props.wallet] as const,
    ([client, wallet]) => {
      writeController?.dispose();
      writeController = wallet
        ? new OperatorWriteController({
            client,
            wallet,
            storage: props.writeStorage,
            lock: props.writeLock,
            pollBaseMs: props.writePollBaseMs,
            maxPollMs: props.writeMaxPollMs,
            unsureAfterMs: props.unsureAfterMs,
            monotonicNowMs: props.monotonicNowMs,
            readyFreshnessMs: props.readyFreshnessMs,
            canPromptWallet: (wireTld) =>
              !disposed &&
              !forbidden &&
              currentView.page !== "list" &&
              currentView.tld === wireTld,
            readFreshSnapshot: async (wireTld) => {
              const [policyResult, overridesResult] = await Promise.allSettled([
                client.getPolicy(wireTld),
                client.getAllOverrides(wireTld),
              ]);
              if (
                (policyResult.status === "rejected" &&
                  policyResult.reason instanceof OperatorNamesError &&
                  policyResult.reason.status === 403) ||
                (overridesResult.status === "rejected" &&
                  overridesResult.reason instanceof OperatorNamesError &&
                  overridesResult.reason.status === 403)
              ) {
                enterForbidden();
                writeController?.enterForbidden();
                throw new OperatorNamesError("forbidden", 403);
              }
              const policy = policyResult.status === "fulfilled" ? policyResult.value : null;
              const overrides = overridesResult.status === "fulfilled" ? overridesResult.value : null;
              // Use the same policy validation as initial load so an unknown/null policy never erases a live draft!
              const isValidPolicy =
                policy !== null &&
                !policy.retired &&
                policy.authorityStatus !== "unknown" &&
                mapOperatorPolicyToScreen(policy) !== null;
              const isValidOverrides =
                overrides !== null && !overrides.retired && overrides.snapshotReady;
              return { policy: isValidPolicy ? policy : null, overrides: isValidOverrides ? overrides : null };
            },
            onSnapshot: (wireTld, { policy, overrides }) => {
              if (disposed || forbidden || currentView.page === "list" || currentView.tld !== wireTld) return;
              if (policy) {
                const policyChanged =
                  !appliedPolicy ||
                  appliedPolicy.tld !== wireTld ||
                  appliedPolicy.data.safeBlockNumber !== policy.safeBlockNumber ||
                  appliedPolicy.data.safeBlockHash !== policy.safeBlockHash ||
                  appliedPolicy.data.enrollmentEpoch !== policy.enrollmentEpoch;
                appliedPolicy = { tld: wireTld, data: policy };
                setPolicySignal(appliedPolicy);
                setPolicyPhase("ready");
                if (policyChanged) {
                  setPolicyRevisionTick((n) => n + 1);
                }
              }
              if (overrides) {
                const overridesChanged =
                  !appliedOverrides ||
                  appliedOverrides.tld !== wireTld ||
                  appliedOverrides.data.safeBlockNumber !== overrides.safeBlockNumber ||
                  appliedOverrides.data.safeBlockHash !== overrides.safeBlockHash ||
                  appliedOverrides.data.enrollmentEpoch !== overrides.enrollmentEpoch;
                appliedOverrides = { tld: wireTld, data: overrides };
                setOverridesSignal(appliedOverrides);
                setOverridesPhase("ready");
                if (overridesChanged) {
                  setOverridesRevisionTick((n) => n + 1);
                }
              }
              reconcileDraft();
              reconcilePolicyOverridesPins(wireTld);
            },
            onStateChange: () => setWriteTick((n) => n + 1),
            onSaveCompleted: (wireTld, request) => {
              if (draft && draft === submittedDraft && draft.policy.tld === wireTld && request) {
                draft.completed = request;
                reconcileDraft();
              }
              if (submittedDraft?.policy.tld === wireTld) submittedDraft = null;
              if (blockedPriceAlert()?.tld === wireTld) {
                setBlockedPriceAlert(null);
              }
              if (saveFormError()?.tld === wireTld) {
                setSaveFormError(null);
              }
              reloadTldAfterWrite(wireTld);
            },
            onSaveConflict: (wireTld) => {
              reloadTldAfterWrite(wireTld);
            },
            onBlockedPrice: (wireTld, blockedPrice, paymentTokenDecimals, submittedTiers) => {
              const policy = appliedPolicy?.tld === wireTld ? appliedPolicy.data : null;
              const route = mapBlockedPriceToLengthRow(
                blockedPrice,
                paymentTokenDecimals ?? policy?.paymentTokenDecimals ?? null,
                submittedTiers,
                policy?.lengthPrices ?? null,
              );
              setBlockedPriceAlert({ tld: wireTld, message: route.message });
            },
            onForbidden: () => enterForbidden(),
            onTldGone: (wireTld) => handleTldGone(wireTld, { triggerRefresh: true }),
          })
        : null;
      setWriteTick((n) => n + 1);
      void refresh({ invalidate: false }).catch(() => {});
      syncPolicyAndOverridesForView(currentView);
    },
  );

  createEffect(
    () => props.view,
    (nextView) => {
      if (nextView) {
        setView(nextView, { notifyHost: false });
      }
    },
  );

  onCleanup(() => {
    disposed = true;
    clearRetryTimer();
    abortPolicyAndOverrides();
    writeController?.dispose();
    writeController = null;
    refreshController?.abort();
    toggleController?.abort();
    if (queuedFollowUp) {
      const abandoned = queuedFollowUp;
      queuedFollowUp = null;
      abandoned.reject(new OperatorNamesError("aborted", 0));
    }
  });

  const displayTlds = createMemo<readonly UsernameTld[]>(() =>
    tldsSignal().map((summary) =>
      mapOperatorTldToUsernameTld(summary, {
        minConfirmations: minConfirmations(),
        stateMode: "list",
      }),
    ),
  );

  const openTldByDisplayName = (displayName: string) => {
    const matched = applied?.tlds.find((item) => item.displayTld === displayName) ??
      applied?.tlds.find((item) => item.tld === displayName);
    if (!matched) return;
    setView({ page: "tld", tld: matched.tld });
  };

  // Only expose detail/records that match the active view's TLD.
  const matchedDetail = createMemo<OperatorTldDetailSnapshot | null>(() => {
    const view = viewSignal();
    const detail = detailSignal();
    if (view.page === "list" || !detail || detail.summary.tld !== view.tld) return null;
    return detail;
  });

  // Only expose policy/overrides that match the active view's TLD.
  const matchedPolicy = createMemo<OperatorPolicyResponse | null>(() => {
    const view = viewSignal();
    const entry = policySignal();
    if (view.page === "list" || !entry || entry.tld !== view.tld) return null;
    return entry.data;
  });

  const mappedPolicy = createMemo<MappedOperatorPolicy | null>(() => {
    const policy = formDraft()?.policy ?? matchedPolicy();
    if (!policy) return null;
    return mapOperatorPolicyToScreen(policy);
  });

  const matchedOverrides = createMemo<OperatorOverridesResponse | null>(() => {
    const view = viewSignal();
    const entry = overridesSignal();
    if (view.page === "list" || !entry || entry.tld !== view.tld) return null;
    return entry.data;
  });

  const mappedOverrides = createMemo<MappedOperatorOverrides | null>(() => {
    const overrides = formDraft()?.overrides ?? matchedOverrides();
    if (!overrides) return null;
    return mapOperatorOverridesToScreen(overrides, {
      operator: (formDraft()?.policy ?? matchedPolicy())?.operator ?? null,
    });
  });

  const currentTldModel = createMemo<UsernameTld | null>(() => {
    const detail = matchedDetail();
    if (!detail) return null;
    const optimistic = optimisticClaims();
    const claimsOverride =
      optimistic && optimistic.tld === detail.summary.tld ? optimistic.value : undefined;
    const policy = matchedPolicy();
    const salesOverride =
      policy && policy.salesEnabled !== null ? policy.salesEnabled : undefined;
    return mapOperatorTldToUsernameTld(detail.summary, {
      claimsOverride,
      salesOverride,
      minConfirmations: minConfirmations(),
      stateMode: "records",
    });
  });

  const currentDisplayTld = createMemo<string>(() => {
    const view = viewSignal();
    if (view.page === "list") return "";
    return (
      matchedOverrides()?.displayTld ??
      matchedPolicy()?.displayTld ??
      matchedDetail()?.summary.displayTld ??
      view.tld
    );
  });

  const currentRecords = createMemo<readonly TldRecord[]>(() => {
    const detail = matchedDetail();
    if (!detail || !hasUsableRecords(detail.records)) return [];
    return mapOperatorRecordsToTldRecords(detail.records!);
  });

  const activeTld = createMemo<string | null>(() => {
    const view = viewSignal();
    return view.page === "list" ? null : view.tld;
  });

  const canSaveCurrentTld = createMemo<boolean>(() => {
    if (!props.wallet) return false;
    const policy = matchedPolicy();
    const detail = matchedDetail();
    return buildWriteReview(policy, detail?.summary) !== null;
  });

  const canSaveOverridesCurrentTld = createMemo<boolean>(() => {
    if (!canSaveCurrentTld()) return false;
    return overridesMatchPolicySnapshot(matchedPolicy(), matchedOverrides());
  });

  const entranceOpen = createMemo<boolean>(() => {
    const policy = matchedPolicy();
    return Boolean(policy && policy.entranceProtectionDrift === true && policy.entranceLabel);
  });

  const entranceDisplayLabel = createMemo<string | undefined>(() => {
    const overrides = matchedOverrides();
    const fromOverrides = overrides?.overrides.find((item) => item.isCommunityEntrance)?.displayLabel;
    if (fromOverrides) return fromOverrides;
    return matchedPolicy()?.entranceLabel ?? undefined;
  });

  const activeWriteState = createMemo<OperatorWriteViewState | null>(() => {
    writeTick();
    return writeController?.getViewState(activeTld()) ?? null;
  });

  const hasPendingWriteForActiveTld = createMemo<boolean>(() => {
    writeTick();
    const tld = activeTld();
    if (!tld) return false;
    return (
      writeController?.getViewState(tld)?.banner !== undefined ||
      Boolean(writeController?.hasPersistedPending(tld))
    );
  });

  const canSavePriceCurrentTld = createMemo<boolean>(() => {
    return canSaveCurrentTld() && isPricePolicyEditable(matchedPolicy());
  });

  const priceFormKey = createMemo<string | null>(() => {
    if (!mappedPolicy()) return null;
    return formDraft()?.key ?? `${activeTld() ?? ""}:${policyRevisionTick()}`;
  });

  // R9: Include coherent operator identity so a slow policy read arriving after overrides
  // re-baselines operator-owned Premium/Reserved rows cleanly instead of turning holds into deletions.
  const operatorBaselineKey = createMemo<string>(() => matchedPolicy()?.operator?.toLowerCase() ?? "");

  const premiumFormKey = createMemo<string | null>(() => {
    const overrides = mappedOverrides();
    if (!overrides || overrides.premium === null) return null;
    return formDraft()?.key ?? `${activeTld() ?? ""}:${overridesRevisionTick()}:${operatorBaselineKey()}`;
  });

  const reservedFormKey = createMemo<string | null>(() => {
    if (!mappedOverrides()) return null;
    return formDraft()?.key ?? `${activeTld() ?? ""}:${overridesRevisionTick()}:${operatorBaselineKey()}:${entranceOpen() ? "open" : "ok"}`;
  });

  return (
    <>
    <SolidSwitch>
      <Match when={loadPhase() === "not-found"}>
        <ErrorState page tone="calm" title="Page not found" />
      </Match>
      <Match when={loadPhase() === "loading"}>
        <ErrorState page tone="waiting" title="Loading…" />
      </Match>
      <Match when={loadPhase() === "failed"}>
        <ErrorState
          page
          error
          tone="failed"
          title="Couldn’t load usernames"
          primaryAction={{
            label: "Try again",
            onClick: () => {
              setLoadPhase("loading");
              void refresh({ invalidate: true }).catch(() => {});
            },
          }}
        />
      </Match>
      <Match when={displayTlds().length === 0}>
        <NoTld onAdd={() => props.onAddTld?.()} />
      </Match>
      <Match when={viewSignal().page === "list"}>
        <TldList
          tlds={displayTlds()}
          onOpen={openTldByDisplayName}
          onAdd={() => props.onAddTld?.()}
        />
      </Match>
      <Match when={viewSignal().page === "records"}>
        <SolidSwitch>
          <Match when={hasUsableRecords(matchedDetail()?.records)}>
            <div class="contents" aria-busy={recordsChecking() ? "true" : undefined}>
              <Show when={recordsChecking()}>
                <p role="status" class="text-muted-foreground">Checking…</p>
              </Show>
              <RecordsPage
                records={currentRecords()}
                onCheck={() => void refresh({ invalidate: true }).catch(() => {})}
              />
            </div>
          </Match>
          <Match
            when={
              recordsPhase() === "failed" ||
              (matchedDetail()?.records != null && !hasUsableRecords(matchedDetail()?.records))
            }
          >
            <>
              <p role="status" class="text-muted-foreground">Couldn’t check the records.</p>
              <PageActions>
                <Button
                  size="lg"
                  class="w-full md:w-auto md:px-7"
                  disabled={recordsChecking()}
                  aria-busy={recordsChecking() ? "true" : undefined}
                  onClick={() => void refresh({ invalidate: true }).catch(() => {})}
                >
                  {recordsChecking() ? "Checking…" : "Check"}
                </Button>
              </PageActions>
            </>
          </Match>
          <Match when={true}>
            <ErrorState page tone="waiting" title="Loading…" />
          </Match>
        </SolidSwitch>
      </Match>
      <Match when={viewSignal().page === "prices"}>
        <SolidSwitch>
          <Match when={priceFormKey()}>
            <>
              <Show when={blockedPriceAlert()?.tld === activeTld()}>
                <p role="alert" class="text-destructive-text">{blockedPriceAlert()!.message}</p>
              </Show>
              <Show when={saveFormError()?.tld === activeTld() && saveFormError()?.page === "prices"}>
                <div class="flex flex-wrap items-center gap-2">
                  <p role="alert" class="text-destructive-text">{saveFormError()!.message}</p>
                  <Show when={saveFormError()?.showPendingAction && hasPendingWriteForActiveTld()}>
                    <Button
                      size="sm"
                      onClick={() => {
                        const tld = activeTld();
                        if (tld) {
                          writeController?.restorePendingForTld(tld);
                          writeController?.openSheet(tld);
                        }
                      }}
                    >
                      Open pending save
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show when={priceFormKey()} keyed>
                {(_key) => (
                  <PricePage
                    prices={mappedPolicy()!.prices}
                    percents={mappedPolicy()!.percents}
                    onDirtyChange={(dirty) => trackDraft(_key, dirty)}
                    onSave={canSavePriceCurrentTld() ? handleSavePrices : undefined}
                  />
                )}
              </Show>
            </>
          </Match>
          <Match when={policyPhase() === "loading" || policyPhase() === "idle"}>
            <ErrorState page tone="waiting" title="Checking…" />
          </Match>
          <Match when={true}>
            <ErrorState
              page
              tone="recoverable"
              title="Couldn’t check"
              primaryAction={{
                label: "Try again",
                onClick: () => {
                  const view = currentView;
                  if (view.page !== "list") {
                    void loadPolicyForTld(view.tld, { resetRetry: true });
                  }
                },
              }}
            />
          </Match>
        </SolidSwitch>
      </Match>
      <Match when={viewSignal().page === "premium"}>
        <SolidSwitch>
          <Match when={premiumFormKey()}>
            <>
              <Show when={saveFormError()?.tld === activeTld() && saveFormError()?.page === "premium"}>
                <div class="flex flex-wrap items-center gap-2">
                  <p role="alert" class="text-destructive-text">{saveFormError()!.message}</p>
                  <Show when={saveFormError()?.showPendingAction && hasPendingWriteForActiveTld()}>
                    <Button
                      size="sm"
                      onClick={() => {
                        const tld = activeTld();
                        if (tld) {
                          writeController?.restorePendingForTld(tld);
                          writeController?.openSheet(tld);
                        }
                      }}
                    >
                      Open pending save
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show when={premiumFormKey()} keyed>
                {(_key) => (
                  <PremiumNamesPage
                    tld={currentDisplayTld()}
                    names={mappedOverrides()!.premium!}
                    onDirtyChange={(dirty) => trackDraft(_key, dirty)}
                    onSave={canSaveOverridesCurrentTld() ? handleSavePremium : undefined}
                  />
                )}
              </Show>
            </>
          </Match>
          <Match when={overridesPhase() === "loading" || overridesPhase() === "idle" || overridesPhase() === "checking"}>
            <ErrorState page tone="waiting" title="Checking…" />
          </Match>
          <Match when={true}>
            <ErrorState
              page
              tone="recoverable"
              title="Couldn’t check"
              primaryAction={{
                label: "Try again",
                onClick: () => {
                  const view = currentView;
                  if (view.page !== "list") {
                    void loadOverridesForTld(view.tld, { resetRetry: true });
                  }
                },
              }}
            />
          </Match>
        </SolidSwitch>
      </Match>
      <Match when={viewSignal().page === "reserved"}>
        <SolidSwitch>
          <Match when={reservedFormKey()}>
            <>
              <Show when={saveFormError()?.tld === activeTld() && saveFormError()?.page === "reserved"}>
                <div class="flex flex-wrap items-center gap-2">
                  <p role="alert" class="text-destructive-text">{saveFormError()!.message}</p>
                  <Show when={saveFormError()?.showPendingAction && hasPendingWriteForActiveTld()}>
                    <Button
                      size="sm"
                      onClick={() => {
                        const tld = activeTld();
                        if (tld) {
                          writeController?.restorePendingForTld(tld);
                          writeController?.openSheet(tld);
                        }
                      }}
                    >
                      Open pending save
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show when={reservedFormKey()} keyed>
                {(_key) => (
                  <ReservedNamesPage
                    tld={currentDisplayTld()}
                    own={mappedOverrides()!.own ?? (entranceOpen() ? entranceDisplayLabel() : undefined)}
                    ownOpen={entranceOpen() ? true : undefined}
                    onReserveOwn={canSaveOverridesCurrentTld() && entranceOpen() ? handleReserveOwn : undefined}
                    names={mappedOverrides()!.reserved}
                    held={mappedOverrides()!.held}
                    onDirtyChange={(dirty) => trackDraft(_key, dirty)}
                    onSave={canSaveOverridesCurrentTld() ? handleSaveReserved : undefined}
                  />
                )}
              </Show>
            </>
          </Match>
          <Match when={overridesPhase() === "loading" || overridesPhase() === "idle" || overridesPhase() === "checking"}>
            <ErrorState page tone="waiting" title="Checking…" />
          </Match>
          <Match when={true}>
            <ErrorState
              page
              tone="recoverable"
              title="Couldn’t check"
              primaryAction={{
                label: "Try again",
                onClick: () => {
                  const view = currentView;
                  if (view.page !== "list") {
                    void loadOverridesForTld(view.tld, { resetRetry: true });
                  }
                },
              }}
            />
          </Match>
        </SolidSwitch>
      </Match>
      <Match when={viewSignal().page === "tld" && currentTldModel()}>
        {(tldModel) => {
          const authorityPausedOrExpired = () => {
            const status = matchedDetail()?.summary.authorityStatus;
            return status === "paused" || status === "expired";
          };
          const switchDisabled = () =>
            claimsPendingTld() !== null || matchedDetail()?.claims === null;
          return (
            <>
              <Show when={claimsError()}>
                {(message) => <p role="alert" class="text-destructive-text">{message()}</p>}
              </Show>
              <Show when={saveFormError()?.tld === activeTld() && saveFormError()?.page === "tld"}>
                <div class="flex flex-wrap items-center gap-2">
                  <p role="alert" class="text-destructive-text">{saveFormError()!.message}</p>
                  <Show when={saveFormError()?.showPendingAction && hasPendingWriteForActiveTld()}>
                    <Button
                      size="sm"
                      onClick={() => {
                        const tld = activeTld();
                        if (tld) {
                          writeController?.restorePendingForTld(tld);
                          writeController?.openSheet(tld);
                        }
                      }}
                    >
                      Open pending save
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show when={authorityPausedOrExpired()}>
                <p role="status" class="text-muted-foreground">Claiming is paused.</p>
              </Show>
              <TldPage
                tld={tldModel()}
                price={mappedPolicy()?.priceSummary}
                premium={mappedOverrides()?.pricedCount}
                reserved={mappedOverrides()?.reservedCount}
                openAddress={entranceOpen() ? entranceDisplayLabel() : undefined}
                saving={activeWriteState()?.banner}
                onSaving={() => {
                  const tld = activeTld();
                  if (tld) writeController?.openSheet(tld);
                }}
                checking={{
                  price: policyPhase() === "loading" || policyPhase() === "idle",
                  names:
                    overridesPhase() === "loading" ||
                    overridesPhase() === "idle" ||
                    overridesPhase() === "checking",
                }}
                claimsBusy={switchDisabled()}
                onClaims={(on: boolean) => void handleClaimsToggle(on)}
                onSales={canSaveCurrentTld() ? handleToggleSales : undefined}
                onPrice={() => {
                  const view = currentView;
                  if (view.page !== "list") setView({ page: "prices", tld: view.tld });
                }}
                onPremium={() => {
                  const view = currentView;
                  if (view.page !== "list") setView({ page: "premium", tld: view.tld });
                }}
                onReserved={() => {
                  const view = currentView;
                  if (view.page !== "list") setView({ page: "reserved", tld: view.tld });
                }}
                onRecords={() => {
                  const view = currentView;
                  if (view.page !== "list") setView({ page: "records", tld: view.tld });
                }}
              />
            </>
          );
        }}
      </Match>
      <Match when={viewSignal().page === "tld" && !currentTldModel()}>
        <ErrorState page tone="waiting" title="Loading…" />
      </Match>
    </SolidSwitch>
    <Show when={activeWriteState()?.snapshotReadFailed}>
      <p role="alert" class="text-destructive-text">Couldn’t check for updates. Retrying…</p>
    </Show>
    <Show when={activeWriteState()}>
      {(state) => (
        <SaveSheet
          open={state().open}
          phase={state().phase}
          steps={state().steps}
          saved={state().saved}
          wallet={state().wallet}
          onNext={() => writeController?.confirmNext(state().tld)}
          onCheck={() => writeController?.checkUnsure(state().tld)}
          onAgain={state().canSaveAgain ? () => writeController?.startAgainFromUnsure(state().tld) : undefined}
          onRetry={() => writeController?.retry(state().tld)}
          onClose={() => writeController?.closeSheet(state().tld)}
        />
      )}
    </Show>
    </>
  );
}
