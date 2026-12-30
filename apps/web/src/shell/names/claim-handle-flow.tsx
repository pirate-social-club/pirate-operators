// Production free-handle claim sheet and persistent claim session backed by /api/pirate-names/*.
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { ChooseHandleOnTld, type NameAnswer } from "./claim-names.tsx";
import {
  MemberNamesError,
  claimForTld,
  formatAtomicPrice,
  inspectLocalLabel,
  type MemberHoldingsViewV5,
  type MemberNameClaimView,
  type MemberNameMineView,
  type MemberNameQuoteView,
  type MemberNameTld,
  type MemberNamesClient,
  type SubmitFreeClaimInput,
} from "./member-names-client.ts";

export type ClaimPhase = "waiting" | "slow" | "done" | "failed" | undefined;

export interface ActiveClaimDisplay {
  readonly label: string;
  readonly tld: string;
}

export interface MemberNamesSnapshot {
  readonly tlds: readonly MemberNameTld[];
  readonly mine: MemberNameMineView;
  readonly holdings: MemberHoldingsViewV5;
}

export type RefreshMemberNames = (options?: {
  readonly invalidate?: boolean;
  /** Start a fresh read for an explicit retry without scheduling write retries. */
  readonly fresh?: boolean;
  readonly idleOnly?: boolean;
}) => Promise<MemberNamesSnapshot>;

export interface MemberClaimSession {
  readonly phase: () => ClaimPhase;
  readonly activeDisplay: () => ActiveClaimDisplay | null;
  readonly isActive: () => boolean;
  /** The member's choice lasts until the sheet closes, including failure and retry. */
  explicitTld?: string;
  /** Include the default shown in the form before the member clicks a row. */
  draftTld?: Pick<MemberNameTld, "tld" | "shownTld">;
  readonly isObservedExpired: (tld: string, requestId: string) => boolean;
  readonly isSupersededPending: (claim: MemberNameClaimView) => boolean;
  readonly needsRecheck: (tld: string) => boolean;
  submit(input: SubmitFreeClaimInput, displayLabel: string, priorRequestId?: string | null): void;
  resumePending(claim: MemberNameClaimView, tlds: readonly MemberNameTld[]): void;
  observeMine?(mine: MemberNameMineView | null, forQuotes?: boolean): void;
  resetTerminal(): void;
  dispose(): void;
}

function claimsOpen(tld: string, tlds: readonly MemberNameTld[], mine: MemberNameMineView | null | undefined) {
  return tlds.some((entry) => entry.tld === tld && entry.claimsEnabled) &&
    !mine?.tlds?.some((entry) => entry.tld === tld && !entry.claimsEnabled);
}

/** The page and sheet must agree on which pending request can take over the form. */
export function pendingForSession(
  session: MemberClaimSession,
  mine: MemberNameMineView | null | undefined,
  sheetOpen: boolean,
) {
  if (!mine) return null;
  const displayed = session.isActive() || sheetOpen ? untrack(session.activeDisplay) : null;
  const tld = displayed?.tld ?? (sheetOpen ? session.explicitTld ?? session.draftTld?.tld : undefined);
  const recoverable = (claim: MemberNameClaimView | null) =>
    claim?.state === "pending" && !session.isObservedExpired(claim.tld, claim.requestId) &&
    !session.isSupersededPending(claim);

  // A bound request never falls through to another TLD. While idle, skip
  // stale rows before picking the first pending request in account order.
  // An empty wire TLD means the member started typing with no rows available.
  if (tld === "") return null;
  if (tld) {
    const claim = claimForTld(mine, tld);
    return recoverable(claim) ? claim : null;
  }
  for (const entry of mine.tlds ?? []) {
    if (recoverable(entry.claim)) return entry.claim;
  }
  return recoverable(mine.claim) ? mine.claim : null;
}

export interface MemberClaimSessionOptions {
  readonly client: MemberNamesClient;
  readonly tlds?: () => readonly MemberNameTld[];
  /** Single serialized page refresh() when mounted inside HandlesPage. */
  readonly refresh?: RefreshMemberNames;
  readonly onClaimed?: (holdings: MemberHoldingsViewV5) => void;
  readonly onTransferredAway?: () => void;
  readonly onMineObserved?: (mine: MemberNameMineView) => void;
  readonly onClaimExpired?: (claim: MemberNameClaimView) => void;
  readonly pollIntervalMs?: number;
  readonly slowAfterMs?: number;
}

export interface ClaimHandleFlowProps {
  readonly open: boolean;
  readonly client: MemberNamesClient;
  readonly tlds: readonly MemberNameTld[];
  readonly mine?: MemberNameMineView | null;
  readonly session?: MemberClaimSession;
  readonly refresh?: RefreshMemberNames;
  readonly onClose: () => void;
  readonly onClaimed?: (holdings: MemberHoldingsViewV5) => void;
  readonly onMineUpdated?: (mine: MemberNameMineView) => void;
  readonly quoteDebounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly slowAfterMs?: number;
  readonly forceMobile?: boolean;
}

interface TldQuoteState {
  readonly forLabel: string;
  readonly answer: NameAnswer;
  readonly renewal: string;
  readonly quote?: MemberNameQuoteView;
}

const TERMINAL_CLAIM_REFUSAL_CODES = new Set([
  "invalid_label",
  "name_taken",
  "name_reserved",
  "name_unavailable",
  "not_free",
  "claims_closed",
  "budget_exhausted",
  "request_conflict",
  "invalid_renewal_limit",
  "invalid_royalty_limit",
  "renewal_price_changed",
  "renewal_terms_changed",
  "royalty_above_max",
  "authority_changed",
  "invalid_tld",
  "unknown_tld",
]);

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2).padEnd(16, "0");
  return `claim_${Date.now().toString(36)}_${random}`;
}

export function displayTldOf(tlds: readonly MemberNameTld[], wireTld: string): string {
  return tlds.find((entry) => entry.tld === wireTld)?.shownTld ?? wireTld;
}

export function wireTldOf(tlds: readonly MemberNameTld[], shownOrWire: string): string {
  return (
    tlds.find((entry) => (entry.shownTld ?? entry.tld) === shownOrWire || entry.tld === shownOrWire)?.tld ??
    shownOrWire
  );
}

export function displayLabelFromClaim(
  claim: Pick<MemberNameClaimView, "tld" | "label" | "shownName">,
  tlds: readonly MemberNameTld[],
): string {
  const shownSuffix = `.${displayTldOf(tlds, claim.tld)}`;
  if (claim.shownName.endsWith(shownSuffix) && claim.shownName.length > shownSuffix.length) {
    return claim.shownName.slice(0, -shownSuffix.length);
  }
  const wireSuffix = `.${claim.tld}`;
  if (claim.shownName.endsWith(wireSuffix) && claim.shownName.length > wireSuffix.length) {
    return claim.shownName.slice(0, -wireSuffix.length);
  }
  return claim.label;
}

/** True while holdings has not yet indexed up to the consumed claim's receipt block. */
export function needsIndexCatchUp(
  holdings: MemberHoldingsViewV5,
  claim: MemberNameClaimView,
): boolean {
  if (claim.state !== "consumed") return false;
  if (!holdings.indexUpToDate) return true;
  const receiptBlock = claim.receipt?.blockNumber ? BigInt(claim.receipt.blockNumber) : null;
  if (receiptBlock === null) return false;
  const indexedBlock = holdings.indexedBlockNumber !== null ? BigInt(holdings.indexedBlockNumber) : null;
  return indexedBlock === null || indexedBlock < receiptBlock;
}

/** True when holdings is up to date AND actively contains the claimed active holding. */
export function hasClaimedHolding(
  holdings: MemberHoldingsViewV5,
  claim: MemberNameClaimView,
): boolean {
  if (!holdings.indexUpToDate) return false;
  const tokenId = claim.receipt?.tokenId;
  return holdings.holdings.some(
    (item) =>
      item.status === "active" &&
      ((item.tld === claim.tld && item.label === claim.label) ||
        (tokenId !== undefined && item.tld === claim.tld && item.tokenId === tokenId)),
  );
}

/** Return all consumed claims present in a /mine view. */
export function consumedClaimsFromMine(
  mine: MemberNameMineView | null | undefined,
): readonly MemberNameClaimView[] {
  if (!mine) return [];
  const seen = new Set<string>();
  const result: MemberNameClaimView[] = [];
  const push = (claim: MemberNameClaimView | null) => {
    if (claim?.state === "consumed" && !seen.has(claim.requestId)) {
      seen.add(claim.requestId);
      result.push(claim);
    }
  };
  push(mine.claim);
  if (mine.tlds) {
    for (const entry of mine.tlds) push(entry.claim);
  }
  return result;
}

/** Replace a pending claim in a cached /mine snapshot with an observed expired-unconsumed claim. */
export function markExpiredClaimInMine(
  mine: MemberNameMineView | null,
  expired: MemberNameClaimView,
): MemberNameMineView | null {
  if (!mine) return null;
  const nextRootClaim =
    mine.tld === expired.tld && mine.claim?.requestId === expired.requestId ? expired : mine.claim;
  const nextTlds = mine.tlds?.map((entry) =>
    entry.tld === expired.tld && entry.claim?.requestId === expired.requestId
      ? { ...entry, claim: expired }
      : entry,
  );
  return {
    ...mine,
    claim: nextRootClaim,
    ...(nextTlds !== undefined ? { tlds: nextTlds } : {}),
  };
}

function isClearClaimRefusal(error: unknown): boolean {
  return (
    error instanceof MemberNamesError &&
    error.status >= 400 &&
    error.status < 500 &&
    TERMINAL_CLAIM_REFUSAL_CODES.has(error.code)
  );
}

function isUnsignedPending(claim: MemberNameClaimView): boolean {
  return claim.state === "pending" && !claim.transactionHash;
}

function hasTransactionHash(claim: MemberNameClaimView): boolean {
  return typeof claim.transactionHash === "string" && claim.transactionHash.length > 0;
}

function isTerminalResume4xx(error: unknown): boolean {
  return (
    error instanceof MemberNamesError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 404 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

function isOtherReadable4xx(error: unknown): boolean {
  return (
    error instanceof MemberNamesError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 408 &&
    error.status !== 429 &&
    error.code !== "already_claimed" &&
    error.code !== "unavailable" &&
    error.code !== "aborted"
  );
}

function classifyInvalidLabel(label: string): NameAnswer {
  const local = inspectLocalLabel(label);
  if (local.kind === "empty") return { kind: "empty" };
  if (local.kind === "emoji") return { kind: "emoji" };
  if (local.kind === "hyphens") return { kind: "hyphens" };
  if (local.kind === "short") return { kind: "short" };
  if (local.kind === "invalid") return { kind: "invalid" };
  return local.hasEmoji ? { kind: "emoji" } : { kind: "invalid" };
}

function mapQuoteResponse(label: string, quote: MemberNameQuoteView): TldQuoteState {
  if (quote.eligible) {
    const renewal = formatAtomicPrice(quote.annualRenewalPriceAtomic, quote.paymentTokenDecimals);
    if (renewal === null) {
      return { forLabel: label, answer: { kind: "unchecked" }, renewal: "0" };
    }
    return { forLabel: label, answer: { kind: "available" }, renewal, quote };
  }
  switch (quote.reason) {
    case "name_taken":
      return { forLabel: label, answer: { kind: "taken" }, renewal: "0" };
    case "name_reserved":
      return { forLabel: label, answer: { kind: "reserved" }, renewal: "0" };
    case "not_free":
      return { forLabel: label, answer: { kind: "short" }, renewal: "0" };
    case "claims_closed":
    case "budget_exhausted":
      return { forLabel: label, answer: { kind: "paused" }, renewal: "0" };
    case "invalid_label":
      return { forLabel: label, answer: classifyInvalidLabel(label), renewal: "0" };
    default:
      return { forLabel: label, answer: { kind: "unchecked" }, renewal: "0" };
  }
}

/** Owns the active claim submission, lost-response recovery, and polling independent of sheet open state. */
export function createMemberClaimSession(options: MemberClaimSessionOptions): MemberClaimSession {
  const [phase, setPhase] = createSignal<ClaimPhase>(undefined);
  const [activeDisplay, setActiveDisplay] = createSignal<ActiveClaimDisplay | null>(null);

  let disposed = false;
  let active = false;
  let sessionRunId = 0;
  let followSeq = 0;
  let activeRequestId: string | null = null;
  let priorRequestId: string | null = null;
  let activeClaimTld: string | null = null;
  let followingUnsigned = false;
  let waitingForHoldings = false;
  let handlingExpired = false;
  let failedTerminalRequestId: string | null = null;
  let awaitingTerminalRefusalMine: ((mine: MemberNameMineView) => void) | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  const observedExpiredByTld = new Map<string, Set<string>>();
  const observedSignedClaimKeys = new Set<string>();
  const supersededKeys = new Set<string>();
  const [recheckTlds, setRecheckTlds] = createSignal<ReadonlySet<string>>(new Set());
  const observedConsumedByKey = new Map<string, MemberNameClaimView>();
  const claimKey = (tld: string, requestId: string) => `${tld}\0${requestId}`;

  const pollIntervalMs = () => options.pollIntervalMs ?? 1500;
  const resumeDelayMs = (attempt: number) => {
    const base = options.pollIntervalMs ?? 1000;
    return Math.min(base * 2 ** Math.min(attempt, 3), base * 8);
  };
  const slowAfterMs = () => options.slowAfterMs ?? 20_000;

  const recordExpired = (claim: MemberNameClaimView) => {
    let set = observedExpiredByTld.get(claim.tld);
    if (!set) {
      set = new Set<string>();
      observedExpiredByTld.set(claim.tld, set);
    }
    set.add(claim.requestId);
    options.onClaimExpired?.(claim);
  };

  const isObservedExpired = (tld: string, requestId: string): boolean =>
    observedExpiredByTld.get(tld)?.has(requestId) ?? false;

  const recordObservedClaim = (claim: MemberNameClaimView | null | undefined) => {
    if (!claim) return;
    const key = claimKey(claim.tld, claim.requestId);
    if (claim.state === "consumed") {
      observedSignedClaimKeys.add(key);
      observedConsumedByKey.set(key, claim);
    } else if (claim.state === "pending" && hasTransactionHash(claim)) {
      observedSignedClaimKeys.add(key);
    }
  };

  const isSupersededPending = (claim: MemberNameClaimView) => {
    const key = claimKey(claim.tld, claim.requestId);
    return isUnsignedPending(claim) && supersededKeys.has(key) && !observedSignedClaimKeys.has(key);
  };

  const recordObservedMine = (mine: MemberNameMineView | null, forQuotes: boolean) => {
    if (!mine) return;
    const rows = [mine.claim, ...(mine.tlds ?? []).map((entry) => entry.claim)];
    for (const claim of rows) {
      recordObservedClaim(claim);
      if (claim?.state === "superseded") supersededKeys.add(claimKey(claim.tld, claim.requestId));
    }
    // A failed policy lookup cannot revive the predecessor or authorize a fresh send.
    // Keep its quotes blocked until the form rechecks /mine, even if holdings lags.
    const recheck = new Set<string>(forQuotes ? [] : untrack(recheckTlds));
    for (const claim of rows) {
      if (!claim) continue;
      if (isSupersededPending(claim)) recheck.add(claim.tld);
      else if (claim.state === "consumed" || claim.state === "pending") recheck.delete(claim.tld);
    }
    setRecheckTlds(recheck);
  };

  const cancelFollowStep = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    controller?.abort();
    controller = undefined;
    awaitingTerminalRefusalMine = null;
    followSeq += 1;
  };

  const stopWork = () => {
    cancelFollowStep();
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
    }
    activeRequestId = null;
    priorRequestId = null;
    activeClaimTld = null;
    followingUnsigned = false;
    waitingForHoldings = false;
    handlingExpired = false;
    active = false;
    sessionRunId += 1;
  };

  const armSlowTimer = () => {
    if (slowTimer !== undefined) clearTimeout(slowTimer);
    slowTimer = setTimeout(() => {
      slowTimer = undefined;
      if (!disposed && active && untrack(phase) === "waiting") {
        setPhase("slow");
      }
    }, slowAfterMs());
  };

  const fail = (triggerRefresh = false) => {
    stopWork();
    setPhase("failed");
    if (triggerRefresh) {
      if (options.refresh) {
        void options.refresh({ invalidate: true }).catch(() => {});
      } else {
        void options.client
          .mine()
          .then((freshMine) => {
            if (!disposed) options.onMineObserved?.(freshMine);
          })
          .catch(() => {});
      }
    }
  };

  const waitForIndexedHoldings = (claim: MemberNameClaimView, invalidateFirst = true) => {
    cancelFollowStep();
    followingUnsigned = false;
    handlingExpired = false;
    waitingForHoldings = true;
    const runId = sessionRunId;
    const step = followSeq;
    let firstCheck = invalidateFirst;
    const checkHoldings = () => {
      if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
      const useInvalidate = firstCheck;
      firstCheck = false;

      const fetchHoldings = (): Promise<MemberHoldingsViewV5> => {
        if (options.refresh) {
          return options.refresh({ invalidate: useInvalidate }).then((snap) => snap.holdings);
        }
        controller?.abort();
        const current = new AbortController();
        controller = current;
        return options.client.holdings(current.signal);
      };

      void fetchHoldings()
        .then((holdings) => {
          if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
          if (hasClaimedHolding(holdings, claim)) {
            stopWork();
            setPhase("done");
            options.onClaimed?.(holdings);
            return;
          }
          // Index caught up to >= receipt.blockNumber but token is not in wallet (e.g. transferred away):
          // stop polling and close the sheet cleanly without "ready" or a failure text.
          if (!needsIndexCatchUp(holdings, claim)) {
            stopWork();
            setPhase(undefined);
            setActiveDisplay(null);
            options.onTransferredAway?.();
            return;
          }
          pollTimer = setTimeout(checkHoldings, pollIntervalMs());
        })
        .catch((error: unknown) => {
          if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
          if (error instanceof MemberNamesError && error.code === "aborted") return;
          pollTimer = setTimeout(checkHoldings, pollIntervalMs());
        });
    };
    checkHoldings();
  };

  const handleObservedExpired = (expired: MemberNameClaimView, runId: number) => {
    cancelFollowStep();
    followingUnsigned = false;
    waitingForHoldings = false;
    handlingExpired = true;
    const step = followSeq;
    recordExpired(expired);
    void readMineOnly()
      .then((mine) => {
        if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
        if (!options.refresh) {
          options.onMineObserved?.(mine);
        }
        const replacement = claimForTld(mine, expired.tld);
        if (
          replacement &&
          replacement.requestId !== expired.requestId &&
          replacement.label === expired.label &&
          (replacement.state === "pending" || replacement.state === "consumed")
        ) {
          followClaim(replacement);
          return;
        }
        fail(false);
      })
      .catch((error: unknown) => {
        if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        // Transient /mine read error: retry after a pause instead of reporting a possible replacement as failed.
        pollTimer = setTimeout(() => {
          handleObservedExpired(expired, runId);
        }, pollIntervalMs());
      });
  };

  const startStatusPolling = (claim: MemberNameClaimView, runId: number) => {
    cancelFollowStep();
    followingUnsigned = false;
    waitingForHoldings = false;
    handlingExpired = false;
    activeRequestId = claim.requestId;
    activeClaimTld = claim.tld;
    const step = followSeq;

    const pollOnce = () => {
      if (
        disposed ||
        !active ||
        runId !== sessionRunId ||
        step !== followSeq ||
        activeRequestId !== claim.requestId
      ) {
        return;
      }
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void options.client
        .claimStatus(claim.requestId, current.signal)
        .then((latest) => {
          if (
            disposed ||
            !active ||
            runId !== sessionRunId ||
            step !== followSeq ||
            activeRequestId !== claim.requestId ||
            controller !== current
          ) {
            return;
          }
          if (latest.state === "consumed") {
            waitForIndexedHoldings(latest);
            return;
          }
          if (latest.state === "expired-unconsumed") {
            handleObservedExpired(latest, runId);
            return;
          }
          pollTimer = setTimeout(pollOnce, pollIntervalMs());
        })
        .catch((error: unknown) => {
          if (
            disposed ||
            !active ||
            runId !== sessionRunId ||
            step !== followSeq ||
            activeRequestId !== claim.requestId ||
            controller !== current
          ) {
            return;
          }
          if (error instanceof MemberNamesError && error.code === "aborted") return;
          if (error instanceof MemberNamesError && error.status === 404) {
            const checkTlds = (): Promise<readonly MemberNameTld[]> =>
              options.refresh
                ? options.refresh({ invalidate: true }).then((snap) => snap.tlds)
                : options.client.tlds().then((view) => view.tlds);
            void checkTlds()
              .then((tldsList) => {
                if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
                if (!tldsList.some((entry) => entry.tld === claim.tld)) {
                  stopWork();
                  setPhase(undefined);
                  setActiveDisplay(null);
                  options.onTransferredAway?.();
                  return;
                }
                pollTimer = setTimeout(pollOnce, pollIntervalMs());
              })
              .catch(() => {
                if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
                pollTimer = setTimeout(pollOnce, pollIntervalMs());
              });
            return;
          }
          pollTimer = setTimeout(pollOnce, pollIntervalMs());
        });
    };
    pollTimer = setTimeout(pollOnce, pollIntervalMs());
  };

  const readMineOnly = (): Promise<MemberNameMineView> => {
    if (options.refresh) {
      return options.refresh({ invalidate: true }).then((snap) => snap.mine);
    }
    controller?.abort();
    const current = new AbortController();
    controller = current;
    return options.client.mine(current.signal);
  };

  // A policy refusal alone cannot release the request. Resolve it from /mine as
  // soon as that read succeeds, even if the page is still waiting on holdings.
  const checkMineAfterTerminalRefusal = (tld: string, requestId?: string) => {
    const runId = sessionRunId;
    const step = followSeq;
    const resolve = (mine: MemberNameMineView) => {
      if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
      if (!options.refresh) recordObservedMine(mine, false);
      const found = claimForTld(mine, tld);
      if (found && isSupersededPending(found)) {
        fail(false);
        return;
      }
      if (found && found.requestId !== requestId && (found.state === "consumed" || found.state === "pending")) {
        setActiveDisplay({ tld, label: displayLabelFromClaim(found, options.tlds?.() ?? []) });
      }
      if (found?.state === "consumed") {
        waitForIndexedHoldings(found, false);
        return;
      }
      if (found?.state === "pending") {
        // An initial POST refusal has no request ID. A distinct superseded
        // row beside this pending one identifies the winning account claim.
        const previous = requestId ?? [mine.claim, ...(mine.tlds ?? []).map((entry) => entry.claim)]
          .find((row) => row?.tld === tld && row.state === "superseded")?.requestId;
        if (hasTransactionHash(found) || (previous && found.requestId !== previous)) {
          followClaim(found);
          return;
        }
        failedTerminalRequestId = found.requestId;
      }
      if (found?.state === "expired-unconsumed") recordExpired(found);
      fail(false);
    };
    awaitingTerminalRefusalMine = resolve;
    void readMineOnly()
      .then((mine) => {
        if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
        if (!options.refresh) options.onMineObserved?.(mine);
        resolve(mine);
      })
      .catch((error: unknown) => {
        if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        pollTimer = setTimeout(() => checkMineAfterTerminalRefusal(tld, requestId), pollIntervalMs());
      });
  };

  const startUnsignedResume = (claim: MemberNameClaimView, runId: number) => {
    cancelFollowStep();
    followingUnsigned = true;
    waitingForHoldings = false;
    handlingExpired = false;
    activeRequestId = claim.requestId;
    activeClaimTld = claim.tld;
    const step = followSeq;
    let attempt = 0;

    const readMineAndTlds = (): Promise<{
      readonly mine: MemberNameMineView;
      readonly tlds?: readonly MemberNameTld[];
    }> => {
      if (options.refresh) {
        return options.refresh({ invalidate: true }).then((snap) => ({
          mine: snap.mine,
          tlds: snap.tlds,
        }));
      }
      controller?.abort();
      const current = new AbortController();
      controller = current;
      return Promise.all([
        options.client.mine(current.signal),
        options.client.tlds(current.signal),
      ]).then(([mine, tldsView]) => ({ mine, tlds: tldsView.tlds }));
    };

    // A late POST or recovery read can predate /mine. Check the same evidence
    // before arming each resume and again when its backoff ends.
    const canResume = () => {
      if (disposed || !active || runId !== sessionRunId || step !== followSeq || activeRequestId !== claim.requestId) {
        return false;
      }
      const key = claimKey(claim.tld, claim.requestId);
      const consumed = observedConsumedByKey.get(key);
      if (consumed) waitForIndexedHoldings(consumed);
      else if (observedSignedClaimKeys.has(key)) startStatusPolling(claim, runId);
      else if (isSupersededPending(claim) || isObservedExpired(claim.tld, claim.requestId)) fail(false);
      else return true;
      return false;
    };

    const scheduleNextResume = () => {
      if (!canResume()) return;
      const delay = resumeDelayMs(attempt);
      attempt += 1;
      pollTimer = setTimeout(resumeOnce, delay);
    };

    const resumeOnce = () => {
      if (!canResume()) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void options.client
        .resumeClaim(claim.requestId, claim.tld, current.signal)
        .then((latest) => {
          if (
            disposed ||
            !active ||
            runId !== sessionRunId ||
            step !== followSeq ||
            activeRequestId !== claim.requestId ||
            controller !== current
          ) {
            return;
          }
          if (latest.state === "consumed") {
            waitForIndexedHoldings(latest);
            return;
          }
          if (latest.state === "expired-unconsumed") {
            handleObservedExpired(latest, runId);
            return;
          }
          if (hasTransactionHash(latest)) {
            startStatusPolling(latest, runId);
            return;
          }
          scheduleNextResume();
        })
        .catch((error: unknown) => {
          if (
            disposed ||
            !active ||
            runId !== sessionRunId ||
            step !== followSeq ||
            activeRequestId !== claim.requestId ||
            controller !== current
          ) {
            return;
          }
          if (error instanceof MemberNamesError && error.code === "aborted") return;

          if (error instanceof MemberNamesError && error.status === 404) {
            void readMineAndTlds()
              .then(({ mine, tlds: tldsList }) => {
                if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
                if (!options.refresh) {
                  options.onMineObserved?.(mine);
                }
                if (tldsList && !tldsList.some((entry) => entry.tld === claim.tld)) {
                  stopWork();
                  setPhase(undefined);
                  setActiveDisplay(null);
                  options.onTransferredAway?.();
                  return;
                }
                const found = claimForTld(mine, claim.tld);
                if (found?.state === "superseded") {
                  fail(false);
                  return;
                }
                if (found && found.requestId === claim.requestId) {
                  if (found.state === "consumed") {
                    waitForIndexedHoldings(found);
                    return;
                  }
                  if (found.state === "expired-unconsumed") {
                    handleObservedExpired(found, runId);
                    return;
                  }
                  if (hasTransactionHash(found)) {
                    startStatusPolling(found, runId);
                    return;
                  }
                  scheduleNextResume();
                  return;
                }
                if (
                  found &&
                  found.label === claim.label &&
                  (found.state === "pending" || found.state === "consumed")
                ) {
                  followClaim(found);
                  return;
                }
                failedTerminalRequestId = claim.requestId;
                fail(false);
              })
              .catch((refreshError: unknown) => {
                if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
                if (refreshError instanceof MemberNamesError && refreshError.code === "aborted") return;
                scheduleNextResume();
              });
            return;
          }

          if (isTerminalResume4xx(error)) {
            checkMineAfterTerminalRefusal(claim.tld, claim.requestId);
            return;
          }

          // Transient / lost reply (0, 401, 408, 429, 5xx): refresh /mine first before retrying POST .../resume.
          void readMineOnly()
            .then((mine) => {
              if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
              if (!options.refresh) {
                options.onMineObserved?.(mine);
              }
              const found = claimForTld(mine, claim.tld);
              if (found?.state === "superseded") {
                fail(false);
                return;
              }
              if (found && found.requestId === claim.requestId) {
                if (found.state === "consumed") {
                  waitForIndexedHoldings(found);
                  return;
                }
                if (found.state === "expired-unconsumed") {
                  handleObservedExpired(found, runId);
                  return;
                }
                if (hasTransactionHash(found)) {
                  startStatusPolling(found, runId);
                  return;
                }
                scheduleNextResume();
                return;
              }
              if (
                found &&
                found.label === claim.label &&
                (found.state === "pending" || found.state === "consumed")
              ) {
                followClaim(found);
                return;
              }
              scheduleNextResume();
            })
            .catch((refreshError: unknown) => {
              if (disposed || !active || runId !== sessionRunId || step !== followSeq) return;
              if (refreshError instanceof MemberNamesError && refreshError.code === "aborted") return;
              scheduleNextResume();
            });
        });
    };

    scheduleNextResume();
  };

  const followClaim = (claim: MemberNameClaimView) => {
    if (claim.state === "superseded") {
      fail(false);
      return;
    }
    const runId = sessionRunId;
    activeRequestId = claim.requestId;
    activeClaimTld = claim.tld;
    recordObservedClaim(claim);
    if (claim.state === "consumed") {
      waitForIndexedHoldings(claim);
      return;
    }
    if (claim.state === "expired-unconsumed") {
      handleObservedExpired(claim, runId);
      return;
    }
    const key = claimKey(claim.tld, claim.requestId);
    const alreadyConsumed = observedConsumedByKey.get(key);
    if (alreadyConsumed) {
      waitForIndexedHoldings(alreadyConsumed);
      return;
    }
    if (isUnsignedPending(claim) && !observedSignedClaimKeys.has(key)) {
      startUnsignedResume(claim, runId);
      return;
    }
    startStatusPolling(claim, runId);
  };

  const isPriorUnsigned = (claim: MemberNameClaimView) =>
    claim.requestId === priorRequestId && isUnsignedPending(claim) &&
    !observedSignedClaimKeys.has(claimKey(claim.tld, claim.requestId));

  const recoverAfterAmbiguousSubmit = (
    input: SubmitFreeClaimInput,
    fromAlreadyClaimed: boolean,
    failIfMissingOnMine = false,
  ) => {
    if (disposed || !active) return;
    const runId = sessionRunId;
    let current: AbortController | undefined;
    const readMine = (): Promise<MemberNameMineView> => {
      if (options.refresh) {
        return options.refresh({ invalidate: true }).then((snap) => snap.mine);
      }
      controller?.abort();
      current = new AbortController();
      controller = current;
      return options.client.mine(current.signal);
    };

    void readMine()
      .then((mine) => {
        if (disposed || !active || runId !== sessionRunId || (current && controller !== current)) return;
        if (!options.refresh) {
          options.onMineObserved?.(mine);
        }
        const found = claimForTld(mine, input.tld);
        // During a policy lookup outage the old reservation can read pending
        // again. Keep the new submission while checking which request won.
        if (found && isPriorUnsigned(found)) {
          if (failIfMissingOnMine || fromAlreadyClaimed) {
            failedTerminalRequestId = found.requestId;
            fail(false);
            return;
          }
          pollTimer = setTimeout(() => recoverAfterAmbiguousSubmit(input, false), pollIntervalMs());
          return;
        }
        const isPrior =
          (found?.state === "superseded" && found.requestId === priorRequestId) ||
          (found?.state === "expired-unconsumed" &&
            (found.requestId === priorRequestId || isObservedExpired(input.tld, found.requestId)));
        const accountWinner = priorRequestId !== null && (found?.state === "consumed" || found?.state === "pending");
        if (found && !isPrior && (found.label === input.label || accountWinner)) {
          if (found.label !== input.label) {
            setActiveDisplay({ tld: found.tld, label: displayLabelFromClaim(found, options.tlds?.() ?? []) });
          }
          followClaim(found);
          return;
        }
        if (found && (found.state === "consumed" || found.state === "pending") && fromAlreadyClaimed) {
          fail(false);
          return;
        }
        // Any other readable 4xx (not 401/408/429/already_claimed) with no claim on /mine is a refusal.
        if (failIfMissingOnMine) {
          fail(false);
          return;
        }
        // No new claim recorded yet on /mine: retry the exact same request & idempotencyKey after a pause.
        pollTimer = setTimeout(() => {
          sendSubmit(input, true);
        }, pollIntervalMs());
      })
      .catch((error: unknown) => {
        if (disposed || !active || runId !== sessionRunId || (current && controller !== current)) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        pollTimer = setTimeout(() => {
          recoverAfterAmbiguousSubmit(input, fromAlreadyClaimed, failIfMissingOnMine);
        }, pollIntervalMs());
      });
  };

  const sendSubmit = (input: SubmitFreeClaimInput, isReplay = false) => {
    if (disposed || !active) return;
    const runId = sessionRunId;
    controller?.abort();
    const current = new AbortController();
    controller = current;

    void options.client
      .submitClaim(input, current.signal)
      .then((claim) => {
        if (disposed || !active || runId !== sessionRunId || controller !== current) return;
        followClaim(claim);
      })
      .catch((error: unknown) => {
        if (disposed || !active || runId !== sessionRunId || controller !== current) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        if (error instanceof MemberNamesError && error.status === 409 && error.code === "policy_changed") {
          checkMineAfterTerminalRefusal(input.tld);
          return;
        }
        if (isClearClaimRefusal(error)) {
          if (!isReplay) {
            fail(false);
            return;
          }
          // Replay refusal after a prior lost POST: check /mine once so a succeeded first POST is never reported failed.
          recoverAfterAmbiguousSubmit(input, false, true);
          return;
        }
        const fromAlreadyClaimed =
          error instanceof MemberNamesError && error.status === 409 && error.code === "already_claimed";
        recoverAfterAmbiguousSubmit(input, fromAlreadyClaimed, isOtherReadable4xx(error));
      });
  };

  return {
    phase,
    activeDisplay,
    isActive: () => active,
    isObservedExpired,
    isSupersededPending,
    needsRecheck: (tld) => recheckTlds().has(tld),
    submit(input, displayLabel, previous = null) {
      if (active) return;
      stopWork();
      priorRequestId = previous;
      failedTerminalRequestId = null;
      active = true;
      setActiveDisplay({ label: displayLabel, tld: input.tld });
      setPhase("waiting");
      armSlowTimer();
      sendSubmit(input);
    },
    resumePending(claim, tlds) {
      recordObservedClaim(claim);
      // The page applies pending rows before the submitting session receives the snapshot.
      if (active && isPriorUnsigned(claim)) return;
      if (
        !active &&
        untrack(phase) === "failed" &&
        failedTerminalRequestId === claim.requestId &&
        isUnsignedPending(claim)
      ) {
        return;
      }
      if (active && activeRequestId === claim.requestId) {
        if (followingUnsigned && claim.state === "pending" && hasTransactionHash(claim)) {
          startStatusPolling(claim, sessionRunId);
        }
        return;
      }
      // This session's own claim, found again after a lost answer: recovery follows it, the slow timer keeps running.
      const own = untrack(activeDisplay);
      if (active && activeRequestId === null && own?.tld === claim.tld && own.label === displayLabelFromClaim(claim, tlds)) return;
      stopWork();
      failedTerminalRequestId = null;
      active = true;
      setActiveDisplay({ label: displayLabelFromClaim(claim, tlds), tld: claim.tld });
      setPhase("waiting");
      armSlowTimer();
      followClaim(claim);
    },
    observeMine(mine, forQuotes = false) {
      recordObservedMine(mine, forQuotes);
      if (disposed || !active || !mine) return;
      if (awaitingTerminalRefusalMine) {
        awaitingTerminalRefusalMine(mine);
        return;
      }
      if (
        !activeRequestId ||
        !activeClaimTld ||
        waitingForHoldings ||
        handlingExpired
      ) {
        return;
      }
      const found = claimForTld(mine, activeClaimTld);
      if (found?.state === "superseded" && followingUnsigned) {
        fail(false);
        return;
      }
      if (!found || found.requestId !== activeRequestId) return;
      if (found.state === "consumed") {
        waitForIndexedHoldings(found, false);
        return;
      }
      if (found.state === "expired-unconsumed") {
        handleObservedExpired(found, sessionRunId);
        return;
      }
      if (found.state === "pending" && followingUnsigned && hasTransactionHash(found)) {
        startStatusPolling(found, sessionRunId);
      }
    },
    resetTerminal() {
      if (active) return;
      failedTerminalRequestId = null;
      setPhase(undefined);
      setActiveDisplay(null);
    },
    dispose() {
      disposed = true;
      stopWork();
    },
  };
}

export function ClaimHandleFlow(props: ClaimHandleFlowProps) {
  const ownedSession = props.session
    ? undefined
    : createMemberClaimSession({
        client: props.client,
        tlds: () => props.tlds,
        refresh: props.refresh,
        onClaimed: (holdings) => props.onClaimed?.(holdings),
        onTransferredAway: () => props.onClose(),
        onMineObserved: (mine) => {
          setMineView(mine);
          props.onMineUpdated?.(mine);
        },
        onClaimExpired: (expired) => {
          setMineView((prev) => markExpiredClaimInMine(prev, expired));
        },
        pollIntervalMs: props.pollIntervalMs,
        slowAfterMs: props.slowAfterMs,
      });
  const session = props.session ?? ownedSession!;

  let currentTypedLabel = "";
  const [label, setLabel] = createSignal("");
  const [selectedTld, setWireTld] = createSignal("");
  const [retiredTld, setRetiredTld] = createSignal("");
  const rememberDraft = (tld: string) => {
    session.draftTld = currentTypedLabel
      ? props.tlds.find((entry) => entry.tld === tld) ?? { tld }
      : undefined;
  };
  const setSelectedTld = (tld: string) => {
    rememberDraft(tld);
    setWireTld(tld);
  };
  const [mineView, setMineView] = createSignal<MemberNameMineView | null>(untrack(() => props.mine ?? null));
  const [mineOpenState, setMineOpenState] = createSignal<"loading" | "ready" | "failed">("loading");
  const [quoteStates, setQuoteStates] = createSignal<Record<string, TldQuoteState>>({});

  let disposed = false;
  let openRefreshSeq = 0;
  let quoteDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let mineController: AbortController | undefined;
  const quoteSequences = new Map<string, number>();
  const quoteControllers = new Map<string, AbortController>();

  const wireTldNames = () => props.tlds.map((entry) => entry.tld);
  const shownTldNames = () => props.tlds.map((entry) => entry.shownTld ?? entry.tld);

  const isTldPaused = (wireTld: string) => !claimsOpen(wireTld, props.tlds, mineView());

  const isTldUsed = (wireTld: string, freshMine?: MemberNameMineView): boolean => {
    if (!freshMine && session.needsRecheck(wireTld)) return true;
    const claim = claimForTld(freshMine ?? mineView(), wireTld);
    if (!claim) return false;
    if (session.isObservedExpired(wireTld, claim.requestId)) return false;
    return claim.state === "consumed" || claim.state === "pending";
  };

  const pickDefaultWireTld = (): string => {
    const list = props.tlds;
    const openUnused = list.find((entry) => !isTldPaused(entry.tld) && !isTldUsed(entry.tld));
    return openUnused?.tld ?? list[0]?.tld ?? "";
  };

  const abortQuotes = () => {
    if (quoteDebounceTimer !== undefined) {
      clearTimeout(quoteDebounceTimer);
      quoteDebounceTimer = undefined;
    }
    for (const [wireTld, controller] of quoteControllers) {
      quoteSequences.set(wireTld, (quoteSequences.get(wireTld) ?? 0) + 1);
      controller.abort();
    }
    quoteControllers.clear();
  };

  onCleanup(() => {
    disposed = true;
    abortQuotes();
    mineController?.abort();
    mineController = undefined;
    ownedSession?.dispose();
  });

  const answerForDisplayTld = (displayTld: string): NameAnswer => {
    const wireTld = wireTldOf(props.tlds, displayTld);
    const current = label();
    if (current.length === 0) return { kind: "empty" };
    const local = inspectLocalLabel(current);
    if (local.kind === "invalid" || local.kind === "hyphens" || local.kind === "emoji") {
      return { kind: local.kind };
    }
    if (isTldPaused(wireTld)) return { kind: "paused" };
    if (local.kind === "short") return { kind: "short" };
    if (mineOpenState() === "failed") return { kind: "unchecked" };
    if (mineOpenState() === "loading") return { kind: "checking" };
    if (session.needsRecheck(wireTld)) return { kind: "unchecked" };
    if (isTldUsed(wireTld)) return { kind: "used" };
    return quoteStates()[wireTld]?.answer ?? { kind: "checking" };
  };

  const renewalForDisplayTld = (displayTld: string): string => {
    const wireTld = wireTldOf(props.tlds, displayTld);
    return quoteStates()[wireTld]?.renewal ?? "0";
  };

  const maybeAutoSelectAvailableTld = (nextStates: Record<string, TldQuoteState>) => {
    const currentTld = untrack(selectedTld);
    if (session.explicitTld || untrack(retiredTld) || isTldPaused(currentTld)) return;
    // Stay until this TLD has answered: the fastest answer must not move the choice.
    const current = nextStates[currentTld]?.answer.kind;
    if (current === "available" || current === "checking") return;
    const availableTld = wireTldNames().find((wireTld) => nextStates[wireTld]?.answer.kind === "available");
    if (availableTld) setSelectedTld(availableTld);
  };

  const quoteTargets = (freshMine?: MemberNameMineView) =>
    wireTldNames().filter((tld) => !isTldPaused(tld) && !isTldUsed(tld, freshMine));

  const runQuotesForLabel = (
    targetLabel: string,
    immediate: boolean,
    freshMine?: MemberNameMineView,
    existing?: Record<string, TldQuoteState>,
  ) => {
    const queryableTlds = inspectLocalLabel(targetLabel).kind === "ok" ? quoteTargets(freshMine) : [];
    if (existing && queryableTlds.every((tld) => existing[tld]?.forLabel === targetLabel)) {
      // A transient unverified predecessor blocks its own row until a fresh
      // account check. It does not change the other TLDs' terms.
      const unchanged = Object.keys(existing).every((tld) =>
        queryableTlds.includes(tld) || (session.needsRecheck(tld) && !isTldPaused(tld)),
      );
      if (unchanged) return;
    }
    abortQuotes();
    const checkingMap: Record<string, TldQuoteState> = {};
    for (const wireTld of queryableTlds) {
      checkingMap[wireTld] = { forLabel: targetLabel, answer: { kind: "checking" }, renewal: "0" };
    }
    setQuoteStates(checkingMap);
    if (!queryableTlds.length) return;

    const dispatch = () => {
      quoteDebounceTimer = undefined;
      if (disposed || !props.open || currentTypedLabel !== targetLabel) return;
      for (const wireTld of queryableTlds) {
        if (!freshMine && session.needsRecheck(wireTld)) continue;
        const seq = (quoteSequences.get(wireTld) ?? 0) + 1;
        quoteSequences.set(wireTld, seq);
        const controller = new AbortController();
        quoteControllers.set(wireTld, controller);

        void props.client
          .quote(wireTld, targetLabel, controller.signal)
          .then((quote) => {
            if (disposed || quoteSequences.get(wireTld) !== seq || currentTypedLabel !== targetLabel) return;
            const mapped = mapQuoteResponse(targetLabel, quote);
            setQuoteStates((prev) => {
              const next = { ...prev, [wireTld]: mapped };
              maybeAutoSelectAvailableTld(next);
              return next;
            });
          })
          .catch((error: unknown) => {
            if (disposed || quoteSequences.get(wireTld) !== seq || currentTypedLabel !== targetLabel) return;
            if (error instanceof MemberNamesError && error.code === "aborted") return;
            const answer: NameAnswer =
              error instanceof MemberNamesError && error.status === 422 && error.code === "invalid_label"
                ? classifyInvalidLabel(targetLabel)
                : { kind: "unchecked" };
            setQuoteStates((prev) => {
              const next = { ...prev, [wireTld]: { forLabel: targetLabel, answer, renewal: "0" } };
              maybeAutoSelectAvailableTld(next);
              return next;
            });
          });
      }
    };

    const delay = immediate ? 0 : (props.quoteDebounceMs ?? 220);
    if (delay <= 0) {
      dispatch();
    } else {
      quoteDebounceTimer = setTimeout(dispatch, delay);
    }
  };

  createEffect(
    () => props.mine,
    (nextMine) => {
      if (nextMine !== undefined) {
        setMineView(nextMine);
        session.observeMine?.(nextMine);
      }
    },
  );

  const refreshMineForOpen = (options: Parameters<RefreshMemberNames>[0] = { invalidate: true }) => {
    setMineOpenState("loading");
    const seq = ++openRefreshSeq;
    mineController?.abort();

    const loadMine = (): Promise<MemberNameMineView> => {
      if (props.refresh) {
        return props.refresh(options).then((snap) => snap.mine);
      }
      const controller = new AbortController();
      mineController = controller;
      return props.client.mine(controller.signal);
    };

    void loadMine()
      .then((fetched) => {
        if (disposed || !props.open || seq !== openRefreshSeq) return;
        session.observeMine?.(fetched, true);
        setMineView(fetched);
        props.onMineUpdated?.(fetched);
        setMineOpenState("ready");
        const resumed = pendingForSession(session, fetched, props.open);
        if (resumed) {
          abortQuotes();
          session.resumePending(resumed, props.tlds);
          return;
        }
        let choice = session.explicitTld ?? session.draftTld?.tld;
        if (choice === undefined) {
          const candidates = currentTypedLabel ? [] : wireTldNames().filter(
            (tld) => !isTldPaused(tld) && claimForTld(fetched, tld)?.state === "superseded",
          );
          choice = candidates.length === 1 ? candidates[0] : pickDefaultWireTld();
          setSelectedTld(choice);
        }
        const previous = claimForTld(fetched, choice);
        if (!currentTypedLabel && previous?.state === "superseded") {
          currentTypedLabel = displayLabelFromClaim(previous, props.tlds);
          rememberDraft(choice);
          setLabel(currentTypedLabel);
        }
        if (currentTypedLabel) {
          runQuotesForLabel(currentTypedLabel, true, fetched);
        }
      })
      .catch((error: unknown) => {
        if (disposed || !props.open || seq !== openRefreshSeq) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        // Fail closed: never allow submission against a stale mine snapshot.
        setMineOpenState("failed");
      });
  };

  createEffect(
    () => props.open,
    (open) => {
      if (!open) {
        openRefreshSeq += 1;
        abortQuotes();
        mineController?.abort();
        mineController = undefined;
        setMineOpenState("loading");
        session.explicitTld = undefined;
        session.draftTld = undefined;
        setWireTld("");
        setRetiredTld("");
        if (!session.isActive()) {
          session.resetTerminal();
          currentTypedLabel = "";
          setLabel("");
          setQuoteStates({});
        }
        return;
      }

      // If an active claim is already running in the session, keep displaying it without resetting.
      if (session.isActive()) {
        setMineOpenState("ready");
        return;
      }

      // Clear any terminal phase (e.g. background 'done' or 'failed' while sheet was closed)
      // so reopening Add handle never shows a stale "Your handle is ready".
      if (untrack(session.phase) !== undefined) {
        session.resetTerminal();
        currentTypedLabel = "";
        setLabel("");
        setQuoteStates({});
      }

      // An unsigned page snapshot can predate a supersession already seen
      // on /mine while holdings is outstanding. Revalidate before resuming.
      const knownPending = pendingForSession(session, props.mine ?? untrack(mineView), open);
      if (knownPending && hasTransactionHash(knownPending)) {
        setMineOpenState("ready");
        session.resumePending(knownPending, props.tlds);
        return;
      }

      const currentSelected = untrack(selectedTld);
      if (!currentSelected || !wireTldNames().includes(currentSelected)) {
        setSelectedTld(pickDefaultWireTld());
      }

      // Read /mine (via page's serialized refresh() when mounted) on every sheet opening.
      refreshMineForOpen();
    },
  );

  createEffect(
    () => [props.tlds, mineView(), selectedTld(), session.phase(), props.open] as const,
    ([tlds, mine, selected, phase, open]) => {
      if (!open || phase) return;
      const newlyUnavailable = !!selected && !untrack(retiredTld) && !claimsOpen(selected, tlds, mine);
      if (newlyUnavailable && (currentTypedLabel || !tlds.some((entry) => entry.tld === selected))) {
        setRetiredTld(session.draftTld?.shownTld ?? selected);
      }
      if (!currentTypedLabel || untrack(mineOpenState) !== "ready") return;
      // Losing the choice invalidates every quote. Later eligibility changes
      // still matter after the member has switched to another TLD.
      runQuotesForLabel(currentTypedLabel, true, undefined, newlyUnavailable ? undefined : untrack(quoteStates));
    },
  );

  const handleLabelInput = (raw: string) => {
    const next = raw.toLowerCase();
    const clearedDraft = !next && !!currentTypedLabel && !session.explicitTld;
    currentTypedLabel = next;
    const selected = selectedTld();
    rememberDraft(selected);
    if (next && selected && !retiredTld() && isTldPaused(selected)) {
      setRetiredTld(session.draftTld?.shownTld ?? selected);
    }
    if (clearedDraft) {
      const fallback = pickDefaultWireTld();
      if (fallback) {
        setSelectedTld(fallback);
        setRetiredTld("");
      }
    }
    setLabel(next);
    if (mineOpenState() === "ready") {
      runQuotesForLabel(next, false);
      // Only the fresh page snapshot may resume a deferred claim. A read-only
      // refresh joins any outstanding read and does not schedule write retries.
      if (clearedDraft && !session.isActive() && pendingForSession(session, mineView(), false)) {
        void props.refresh?.({ idleOnly: true }).catch(() => {});
      }
    }
  };

  const handleTldSelect = (displayTld: string) => {
    session.explicitTld = wireTldOf(props.tlds, displayTld);
    setSelectedTld(session.explicitTld);
    setRetiredTld("");
  };

  const handleRetryCheck = (uncheckedTlds: readonly string[]) => {
    const recheck = uncheckedTlds.some((tld) => session.needsRecheck(wireTldOf(props.tlds, tld)));
    if (mineOpenState() !== "ready" || recheck) {
      refreshMineForOpen({ fresh: true });
      return;
    }
    if (currentTypedLabel) runQuotesForLabel(currentTypedLabel, true);
  };

  const handleSubmit = () => {
    if (session.isActive() || session.phase() !== undefined) return;
    if (mineOpenState() !== "ready") return;
    const wireTld = selectedTld();
    if (retiredTld() || isTldPaused(wireTld) || isTldUsed(wireTld)) return;
    const state = quoteStates()[wireTld];
    if (!state || state.answer.kind !== "available" || !state.quote) return;
    if (state.quote.tld !== wireTld || state.forLabel !== currentTypedLabel) return;

    const existing = claimForTld(untrack(mineView), wireTld);
    const priorRequestId =
      existing?.state === "expired-unconsumed" || existing?.state === "superseded" ? existing.requestId : null;

    session.explicitTld = wireTld;
    abortQuotes();
    session.submit(
      {
        idempotencyKey: generateIdempotencyKey(),
        tld: state.quote.tld,
        label: state.quote.label,
        maxAnnualRenewalPriceAtomic: state.quote.annualRenewalPriceAtomic,
        renewalToken: state.quote.renewalToken,
        maxRoyaltyBps: state.quote.royaltyBps,
        selectAsPrimary: true,
      },
      currentTypedLabel,
      priorRequestId,
    );
  };

  const handleRetryAfterFailure = () => {
    const previous = session.activeDisplay();
    if (previous) {
      session.explicitTld = previous.tld;
      setSelectedTld(previous.tld);
      if (!currentTypedLabel) {
        currentTypedLabel = previous.label;
        setLabel(previous.label);
      }
    }
    session.resetTerminal();
    // /mine may have settled before the rest of the page snapshot. Never
    // re-enable a stale quote while the current account claim is unknown.
    refreshMineForOpen();
  };

  const shownLabel = () => session.activeDisplay()?.label ?? label();
  const shownActiveTld = () => {
    const activeTld = session.activeDisplay()?.tld;
    if (activeTld) return displayTldOf(props.tlds, activeTld);
    return displayTldOf(props.tlds, selectedTld());
  };

  return (
    <ChooseHandleOnTld
      open={props.open}
      label={shownLabel()}
      tld={shownActiveTld()}
      tlds={shownTldNames()}
      retiredTld={retiredTld()}
      answer={answerForDisplayTld}
      renewal={renewalForDisplayTld}
      forceMobile={props.forceMobile}
      phase={session.phase()}
      onLabel={handleLabelInput}
      onTld={handleTldSelect}
      onSubmit={handleSubmit}
      onCheck={handleRetryCheck}
      onRetry={handleRetryAfterFailure}
      onClose={props.onClose}
    />
  );
}
