// Production free-handle claim sheet backed by /api/pirate-names/*.
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { ChooseHandleOnTld, type NameAnswer } from "./claim-names.tsx";
import {
  MemberNamesError,
  claimForTld,
  formatAtomicPrice,
  inspectLocalLabel,
  pendingClaimFromMine,
  type MemberHoldingsViewV5,
  type MemberNameClaimView,
  type MemberNameMineView,
  type MemberNameQuoteView,
  type MemberNameTld,
  type MemberNamesClient,
} from "./member-names-client.ts";

export interface ClaimHandleFlowProps {
  readonly open: boolean;
  readonly client: MemberNamesClient;
  readonly tlds: readonly MemberNameTld[];
  readonly mine?: MemberNameMineView | null;
  readonly onClose: () => void;
  readonly onClaimed?: (holdings: MemberHoldingsViewV5) => void;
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

type ClaimPhase = "waiting" | "slow" | "done" | "failed" | undefined;

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2).padEnd(16, "0");
  return `claim_${Date.now().toString(36)}_${random}`;
}

function displayLabelFromClaim(claim: MemberNameClaimView): string {
  const suffix = `.${claim.tld}`;
  if (claim.shownName.endsWith(suffix) && claim.shownName.length > suffix.length) {
    return claim.shownName.slice(0, -suffix.length);
  }
  return claim.label;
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

export function ClaimHandleFlow(props: ClaimHandleFlowProps) {
  const [label, setLabel] = createSignal("");
  const [selectedTld, setSelectedTld] = createSignal("");
  const [phase, setPhase] = createSignal<ClaimPhase>(undefined);
  const [mineView, setMineView] = createSignal<MemberNameMineView | null>(untrack(() => props.mine ?? null));
  const [quoteStates, setQuoteStates] = createSignal<Record<string, TldQuoteState>>({});

  let disposed = false;
  let submitting = false;
  let userPickedTld = false;
  let currentTypedLabel = "";
  let quoteDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let activeClaimRequestId: string | null = null;
  let mineController: AbortController | undefined;
  let claimController: AbortController | undefined;
  const quoteSequences = new Map<string, number>();
  const quoteControllers = new Map<string, AbortController>();

  const tldNames = () => props.tlds.map((entry) => entry.tld);

  const isTldPaused = (tld: string): boolean => {
    const tldInfo = props.tlds.find((entry) => entry.tld === tld);
    if (tldInfo && !tldInfo.claimsEnabled) return true;
    const mineEntry = mineView()?.tlds?.find((entry) => entry.tld === tld);
    if (mineEntry && !mineEntry.claimsEnabled) return true;
    return false;
  };

  const isTldUsed = (tld: string): boolean => {
    const claim = claimForTld(mineView(), tld);
    return claim?.state === "consumed" || claim?.state === "pending";
  };

  const pickDefaultTld = (): string => {
    const list = props.tlds;
    const openUnused = list.find((entry) => !isTldPaused(entry.tld) && !isTldUsed(entry.tld));
    return openUnused?.tld ?? list[0]?.tld ?? "";
  };

  const abortAllQuotes = () => {
    if (quoteDebounceTimer !== undefined) {
      clearTimeout(quoteDebounceTimer);
      quoteDebounceTimer = undefined;
    }
    for (const [tld, controller] of quoteControllers) {
      quoteSequences.set(tld, (quoteSequences.get(tld) ?? 0) + 1);
      controller.abort();
    }
    quoteControllers.clear();
  };

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
    }
    claimController?.abort();
    claimController = undefined;
    activeClaimRequestId = null;
  };

  const stopEverything = () => {
    abortAllQuotes();
    stopPolling();
    mineController?.abort();
    mineController = undefined;
    submitting = false;
  };

  onCleanup(() => {
    disposed = true;
    stopEverything();
  });

  const answerFor = (tld: string): NameAnswer => {
    const current = label();
    if (current.length === 0) return { kind: "empty" };
    const local = inspectLocalLabel(current);
    if (local.kind === "invalid" || local.kind === "hyphens" || local.kind === "emoji") {
      return { kind: local.kind };
    }
    if (isTldPaused(tld)) return { kind: "paused" };
    if (isTldUsed(tld)) return { kind: "used" };
    if (local.kind === "short") return { kind: "short" };
    return quoteStates()[tld]?.answer ?? { kind: "checking" };
  };

  const renewalFor = (tld: string): string => quoteStates()[tld]?.renewal ?? "0";

  const maybeAutoSelectAvailableTld = (nextStates: Record<string, TldQuoteState>) => {
    if (userPickedTld) return;
    const currentTld = selectedTld();
    if (currentTld && nextStates[currentTld]?.answer.kind === "available") return;
    const availableTld = tldNames().find((tld) => nextStates[tld]?.answer.kind === "available");
    if (availableTld) setSelectedTld(availableTld);
  };

  const runQuotesForLabel = (targetLabel: string, immediate: boolean) => {
    abortAllQuotes();
    if (targetLabel.length === 0) {
      setQuoteStates({});
      return;
    }
    const local = inspectLocalLabel(targetLabel);
    if (local.kind !== "ok") {
      setQuoteStates({});
      return;
    }

    const queryableTlds = tldNames().filter((tld) => !isTldPaused(tld) && !isTldUsed(tld));
    if (queryableTlds.length === 0) {
      setQuoteStates({});
      return;
    }

    const checkingMap: Record<string, TldQuoteState> = {};
    for (const tld of queryableTlds) {
      checkingMap[tld] = { forLabel: targetLabel, answer: { kind: "checking" }, renewal: "0" };
    }
    setQuoteStates(checkingMap);

    const dispatch = () => {
      quoteDebounceTimer = undefined;
      if (disposed || !props.open || currentTypedLabel !== targetLabel) return;
      for (const tld of queryableTlds) {
        const seq = (quoteSequences.get(tld) ?? 0) + 1;
        quoteSequences.set(tld, seq);
        const controller = new AbortController();
        quoteControllers.set(tld, controller);

        void props.client
          .quote(tld, targetLabel, controller.signal)
          .then((quote) => {
            if (disposed || quoteSequences.get(tld) !== seq || currentTypedLabel !== targetLabel) return;
            const mapped = mapQuoteResponse(targetLabel, quote);
            setQuoteStates((prev) => {
              const next = { ...prev, [tld]: mapped };
              maybeAutoSelectAvailableTld(next);
              return next;
            });
          })
          .catch((error: unknown) => {
            if (disposed || quoteSequences.get(tld) !== seq || currentTypedLabel !== targetLabel) return;
            if (error instanceof MemberNamesError && error.code === "aborted") return;
            const answer: NameAnswer =
              error instanceof MemberNamesError && error.status === 422 && error.code === "invalid_label"
                ? classifyInvalidLabel(targetLabel)
                : { kind: "unchecked" };
            setQuoteStates((prev) => ({
              ...prev,
              [tld]: { forLabel: targetLabel, answer, renewal: "0" },
            }));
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

  const armSlowTimer = () => {
    if (slowTimer !== undefined) clearTimeout(slowTimer);
    const delay = props.slowAfterMs ?? 20_000;
    slowTimer = setTimeout(() => {
      slowTimer = undefined;
      if (!disposed && phase() === "waiting") {
        setPhase("slow");
      }
    }, delay);
  };

  const waitForIndexedHoldings = () => {
    const interval = props.pollIntervalMs ?? 1500;
    const pollHoldings = () => {
      if (disposed || !props.open) return;
      claimController?.abort();
      const controller = new AbortController();
      claimController = controller;
      void props.client
        .holdings(controller.signal)
        .then((holdings) => {
          if (disposed || !props.open) return;
          if (holdings.indexUpToDate) {
            stopPolling();
            submitting = false;
            setPhase("done");
            props.onClaimed?.(holdings);
            return;
          }
          pollTimer = setTimeout(pollHoldings, interval);
        })
        .catch((error: unknown) => {
          if (disposed || !props.open) return;
          if (error instanceof MemberNamesError && error.code === "aborted") return;
          pollTimer = setTimeout(pollHoldings, interval);
        });
    };
    pollHoldings();
  };

  const beginPollingClaim = (claim: MemberNameClaimView) => {
    if (claim.state === "consumed") {
      waitForIndexedHoldings();
      return;
    }
    if (claim.state === "expired-unconsumed") {
      stopPolling();
      submitting = false;
      setPhase("failed");
      return;
    }
    activeClaimRequestId = claim.requestId;
    const interval = props.pollIntervalMs ?? 1500;
    const pollOnce = () => {
      if (disposed || !props.open || activeClaimRequestId !== claim.requestId) return;
      claimController?.abort();
      const controller = new AbortController();
      claimController = controller;
      void props.client
        .claimStatus(claim.requestId, controller.signal)
        .then((latest) => {
          if (disposed || !props.open || activeClaimRequestId !== claim.requestId) return;
          if (latest.state === "consumed") {
            waitForIndexedHoldings();
            return;
          }
          if (latest.state === "expired-unconsumed") {
            stopPolling();
            submitting = false;
            setPhase("failed");
            return;
          }
          pollTimer = setTimeout(pollOnce, interval);
        })
        .catch((error: unknown) => {
          if (disposed || !props.open || activeClaimRequestId !== claim.requestId) return;
          if (error instanceof MemberNamesError && error.code === "aborted") return;
          pollTimer = setTimeout(pollOnce, interval);
        });
    };
    pollTimer = setTimeout(pollOnce, interval);
  };

  const resumePendingClaim = (pending: MemberNameClaimView) => {
    abortAllQuotes();
    stopPolling();
    submitting = true;
    currentTypedLabel = displayLabelFromClaim(pending);
    setLabel(currentTypedLabel);
    setSelectedTld(pending.tld);
    setPhase("waiting");
    armSlowTimer();
    beginPollingClaim(pending);
  };

  createEffect(
    () => props.mine,
    (nextMine) => {
      if (nextMine !== undefined) {
        setMineView(nextMine);
      }
    },
  );

  createEffect(
    () => [props.open, props.mine] as const,
    ([open, propMine]) => {
      if (!open) {
        stopEverything();
        setPhase(undefined);
        currentTypedLabel = "";
        setLabel("");
        setQuoteStates({});
        userPickedTld = false;
        return;
      }

      const currentMine = propMine ?? untrack(mineView);
      const pending = pendingClaimFromMine(currentMine);
      if (pending) {
        if (activeClaimRequestId !== pending.requestId) {
          resumePendingClaim(pending);
        }
        return;
      }

      const currentSelected = untrack(selectedTld);
      if (!currentSelected || !tldNames().includes(currentSelected)) {
        setSelectedTld(pickDefaultTld());
      }

      if (propMine === undefined) {
        mineController?.abort();
        const controller = new AbortController();
        mineController = controller;
        void props.client
          .mine(controller.signal)
          .then((fetched) => {
            if (disposed || !props.open) return;
            setMineView(fetched);
            const resumed = pendingClaimFromMine(fetched);
            if (resumed) {
              resumePendingClaim(resumed);
              return;
            }
            if (!userPickedTld) {
              setSelectedTld(pickDefaultTld());
            }
            const typed = untrack(label);
            if (typed) {
              runQuotesForLabel(typed, true);
            }
          })
          .catch(() => {
            // Keep current state; quote checks will still run or report unchecked.
          });
      }
    },
  );

  const handleLabelInput = (raw: string) => {
    const next = raw.toLowerCase();
    userPickedTld = false;
    currentTypedLabel = next;
    setLabel(next);
    runQuotesForLabel(next, false);
  };

  const handleTldSelect = (tld: string) => {
    userPickedTld = true;
    setSelectedTld(tld);
  };

  const handleRetryCheck = () => {
    if (currentTypedLabel) runQuotesForLabel(currentTypedLabel, true);
  };

  const handleSubmit = () => {
    if (submitting || phase() !== undefined) return;
    const tld = selectedTld() || tldNames()[0] || "";
    const state = quoteStates()[tld];
    if (!state || state.answer.kind !== "available" || !state.quote) return;
    if (state.quote.tld !== tld || state.forLabel !== currentTypedLabel) return;

    submitting = true;
    abortAllQuotes();
    setPhase("waiting");
    armSlowTimer();

    const idempotencyKey = generateIdempotencyKey();
    const controller = new AbortController();
    claimController = controller;

    void props.client
      .submitClaim(
        {
          idempotencyKey,
          tld: state.quote.tld,
          label: state.quote.label,
          maxAnnualRenewalPriceAtomic: state.quote.annualRenewalPriceAtomic,
          renewalToken: state.quote.renewalToken,
          maxRoyaltyBps: state.quote.royaltyBps,
          selectAsPrimary: true,
        },
        controller.signal,
      )
      .then((claim) => {
        if (disposed || !props.open) return;
        beginPollingClaim(claim);
      })
      .catch((error: unknown) => {
        if (disposed || !props.open) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        stopPolling();
        submitting = false;
        setPhase("failed");
      });
  };

  const handleRetryAfterFailure = () => {
    stopPolling();
    submitting = false;
    setPhase(undefined);
    const current = label();
    if (current) runQuotesForLabel(current, true);
  };

  return (
    <ChooseHandleOnTld
      open={props.open}
      label={label()}
      tld={selectedTld() || tldNames()[0] || ""}
      tlds={tldNames()}
      answer={answerFor}
      renewal={renewalFor}
      forceMobile={props.forceMobile}
      phase={phase()}
      onLabel={handleLabelInput}
      onTld={handleTldSelect}
      onSubmit={handleSubmit}
      onCheck={handleRetryCheck}
      onRetry={handleRetryAfterFailure}
      onClose={props.onClose}
    />
  );
}
