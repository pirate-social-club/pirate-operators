// Production Handles page backed by /api/pirate-names/* (English and Arabic).
// One serialized refresh() reads /mine then /holdings sequentially and is the ONLY writer of page state.
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { HandlesList } from "./claim-names.tsx";
import {
  ClaimHandleFlow,
  consumedClaimsFromMine,
  createMemberClaimSession,
  needsIndexCatchUp,
  type MemberNamesSnapshot,
  type RefreshMemberNames,
} from "./claim-handle-flow.tsx";
import {
  MemberNamesError,
  claimForTld,
  pendingClaimFromMine,
  type MemberHoldingItemV5,
  type MemberHoldingsViewV5,
  type MemberNameMineView,
  type MemberNameTld,
  type MemberNamesClient,
} from "./member-names-client.ts";
import { nameDay, nameText } from "./names-locale.ts";
import type { OwnedName } from "./names-model.ts";
import { NamesPage } from "./names-parts.tsx";

const DAY_MS = 86_400_000;
/** Default growing pauses (~15 s total) when rechecking a lost PUT /primary answer. */
const DEFAULT_LOST_PUT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000];
/** After those: one read every 8 s for about a minute, in case the lost PUT is saved very late. */
const LATE_READS = 8;

export interface HandlesPageProps {
  readonly client: MemberNamesClient;
  readonly market: string;
  readonly onBack: () => void;
  readonly quoteDebounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly slowAfterMs?: number;
  readonly lostPutBackoffMs?: readonly number[];
  readonly forceMobile?: boolean;
}

export function holdingToOwnedName(holding: MemberHoldingItemV5, nowMs: number): OwnedName {
  const expiresMs = Number(holding.expiresAt) * 1000;
  const graceEndsMs = Number(holding.graceEndsAt) * 1000;
  const rawDays = Math.floor((expiresMs - nowMs) / DAY_MS);
  const days =
    holding.status === "grace" || !holding.selectable || expiresMs <= nowMs
      ? Math.min(-1, rawDays)
      : rawDays;

  return {
    name: holding.shownName,
    expires: nameDay(expiresMs, true),
    days,
    renewBy: nameDay(graceEndsMs, false),
  };
}

function chosenNameOf(holdings: MemberHoldingsViewV5 | null): string {
  if (!holdings) return "";
  return holdings.holdings.find((item) => item.isChosen)?.shownName ?? holdings.primary?.shownName ?? "";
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

export function HandlesPage(props: HandlesPageProps) {
  const [loadState, setLoadState] = createSignal<"loading" | "failed" | undefined>("loading");
  const [holdingsView, setHoldingsView] = createSignal<MemberHoldingsViewV5 | null>(null);
  const [tlds, setTlds] = createSignal<readonly MemberNameTld[]>([]);
  const [mineView, setMineView] = createSignal<MemberNameMineView | null>(null);
  const [shown, setShown] = createSignal("");
  const [notKept, setNotKept] = createSignal(false);
  const [claimOpen, setClaimOpen] = createSignal(false);

  let disposed = false;
  let switching = false;
  let readOwed = false;
  let retryAttempt = 0;
  let lastAppliedSnapshot: MemberNamesSnapshot | null = null;
  let optimisticShown: string | null = null;
  let lastNotKeptTarget: string | null = null;
  // Reads left after a lost choice was shown as failed: the server can still save it for a while.
  let lateReads = 0;
  let lateReadPrePutRevision: number | null = null;
  let settlePendingSwitchIfConfirmed: ((holdings: MemberHoldingsViewV5) => void) | null = null;
  let inFlightRun: { invalidated: boolean; promise: Promise<MemberNamesSnapshot> } | null = null;
  let queuedFollowUp: Deferred<MemberNamesSnapshot> | null = null;
  let refreshController: AbortController | undefined;
  let switchController: AbortController | undefined;
  let catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveRecheckWait: (() => void) | undefined;

  const clearCatchUpTimer = () => {
    if (catchUpTimer !== undefined) {
      clearTimeout(catchUpTimer);
      catchUpTimer = undefined;
    }
  };

  const clearRecheckTimer = () => {
    if (recheckTimer !== undefined) {
      clearTimeout(recheckTimer);
      recheckTimer = undefined;
    }
    const wake = resolveRecheckWait;
    resolveRecheckWait = undefined;
    wake?.();
  };

  const waitDelay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      clearRecheckTimer();
      resolveRecheckWait = resolve;
      recheckTimer = setTimeout(() => {
        recheckTimer = undefined;
        resolveRecheckWait = undefined;
        resolve();
      }, ms);
    });

  const scheduleCatchUpIfNeeded = (lastRunFailed: boolean) => {
    clearCatchUpTimer();
    if (disposed) return;
    const trailing =
      lastAppliedSnapshot !== null &&
      (!lastAppliedSnapshot.holdings.indexUpToDate ||
        consumedClaimsFromMine(lastAppliedSnapshot.mine).some((claim) =>
          needsIndexCatchUp(lastAppliedSnapshot!.holdings, claim),
        ));
    const late = lateReads > 0;
    if (!readOwed && !trailing && !late) return;
    const baseMs = props.pollIntervalMs ?? (lastRunFailed ? 1000 : trailing ? 1500 : 8_000);
    const delayMs = lastRunFailed
      ? Math.min(baseMs * 2 ** Math.min(retryAttempt, 3), 8_000)
      : baseMs;
    if (lastRunFailed) {
      retryAttempt += 1;
    }
    catchUpTimer = setTimeout(() => {
      catchUpTimer = undefined;
      if (!disposed) {
        void refresh({ invalidate: false }).catch(() => {});
      }
    }, delayMs);
  };

  const startRefreshRun = (targetDeferred?: Deferred<MemberNamesSnapshot>): Promise<MemberNamesSnapshot> => {
    clearCatchUpTimer();
    const controller = new AbortController();
    refreshController = controller;
    const run = { invalidated: false, promise: null as unknown as Promise<MemberNamesSnapshot> };

    const execute = async (): Promise<MemberNamesSnapshot> => {
      let appliedSnapshot: MemberNamesSnapshot | null = null;
      let runError: unknown = null;
      let failed = false;

      try {
        // Read /tlds and /mine BEFORE /holdings sequentially so /holdings sees any primary
        // committed by /mine on the server.
        const [tldsResult, mineResult] = await Promise.allSettled([
          props.client.tlds(controller.signal),
          props.client.mine(controller.signal).then((fetchedMine) => {
            if (!disposed && !run.invalidated && !controller.signal.aborted) {
              claimSession.observeMine?.(fetchedMine);
            }
            return fetchedMine;
          }),
        ]);
        if (disposed) throw new MemberNamesError("aborted", 0);
        if (tldsResult.status === "rejected") throw tldsResult.reason;
        if (mineResult.status === "rejected") throw mineResult.reason;
        const tldsView = tldsResult.value;
        const mine = mineResult.value;
        const holdings = await props.client.holdings(controller.signal);
        if (disposed) throw new MemberNamesError("aborted", 0);

        if (!run.invalidated) {
          appliedSnapshot = { tlds: tldsView.tlds, mine, holdings };
          lastAppliedSnapshot = appliedSnapshot;
          readOwed = false;
          retryAttempt = 0;
          setTlds(tldsView.tlds);
          setMineView(mine);
          setHoldingsView(holdings);
          settlePendingSwitchIfConfirmed?.(holdings);
          if (optimisticShown === null) {
            const serverChosen = chosenNameOf(holdings);
            setShown(serverChosen);
            if (lastNotKeptTarget !== null && serverChosen === lastNotKeptTarget) {
              lastNotKeptTarget = null;
              lateReads = 0;
              lateReadPrePutRevision = null;
              setNotKept(false);
            } else if (
              lateReads > 0 &&
              holdings.indexUpToDate &&
              lateReadPrePutRevision !== null &&
              holdings.selectionRevision > lateReadPrePutRevision
            ) {
              lateReads = 0;
              lateReadPrePutRevision = null;
            } else if (
              lateReads > 0 &&
              holdings.indexUpToDate &&
              !consumedClaimsFromMine(mine).some((claim) => needsIndexCatchUp(holdings, claim))
            ) {
              lateReads -= 1;
              if (lateReads === 0) lateReadPrePutRevision = null;
            }
          }
          // A lost submission still owns its TLD before it has a request ID.
          // Only an idle session can pick up a pending claim from another TLD.
          const activeTld = claimSession.isActive() ? untrack(claimSession.activeDisplay)?.tld : undefined;
          const pending = activeTld ? claimForTld(mine, activeTld) : pendingClaimFromMine(mine);
          if (pending?.state === "pending" && !claimSession.isObservedExpired(pending.tld, pending.requestId)) {
            claimSession.resumePending(pending, tldsView.tlds);
          }
        }
      } catch (error: unknown) {
        failed = true;
        runError = error;
      } finally {
        controller.abort();
        if (inFlightRun === run) {
          inFlightRun = null;
        }
        if (refreshController === controller) {
          refreshController = undefined;
        }

        if (disposed) {
          if (queuedFollowUp) {
            const abandoned = queuedFollowUp;
            queuedFollowUp = null;
            abandoned.reject(new MemberNamesError("aborted", 0));
          }
        } else if (queuedFollowUp) {
          const next = queuedFollowUp;
          queuedFollowUp = null;
          void startRefreshRun(next).catch(() => {});
        } else {
          // Reschedule whenever a state-change read is still owed or a consumed claim trails the index.
          scheduleCatchUpIfNeeded(failed);
        }
      }

      if (disposed) {
        const err = new MemberNamesError("aborted", 0);
        targetDeferred?.reject(err);
        throw err;
      }

      if (run.invalidated) {
        // This run's stale result was dropped; follow the replacement run instead.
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

      if (failed || !appliedSnapshot) {
        targetDeferred?.reject(runError);
        throw runError;
      }

      targetDeferred?.resolve(appliedSnapshot);
      return appliedSnapshot;
    };

    run.promise = execute();
    inFlightRun = run;
    return run.promise;
  };

  /** Single serialized reader: read-only callers join; state-change callers invalidate and queue one follow-up. */
  const refresh: RefreshMemberNames = (options) => {
    if (disposed) return Promise.reject(new MemberNamesError("aborted", 0));
    const invalidate = options?.invalidate ?? false;
    if (invalidate) {
      readOwed = true;
    }
    if (inFlightRun) {
      if (!invalidate) {
        return queuedFollowUp ? queuedFollowUp.promise : inFlightRun.promise;
      }
      inFlightRun.invalidated = true;
      refreshController?.abort();
      if (!queuedFollowUp) {
        queuedFollowUp = createDeferred<MemberNamesSnapshot>();
      }
      return queuedFollowUp.promise;
    }
    return startRefreshRun();
  };

  // Page owns the active claim session and polling; claim events trigger serialized refresh().
  const claimSession = createMemberClaimSession({
    client: props.client,
    refresh,
    onTransferredAway: () => setClaimOpen(false),
    pollIntervalMs: props.pollIntervalMs,
    slowAfterMs: props.slowAfterMs,
  });

  onCleanup(() => {
    disposed = true;
    clearCatchUpTimer();
    clearRecheckTimer();
    refreshController?.abort();
    switchController?.abort();
    claimSession.dispose();
  });

  const loadAll = () => {
    setLoadState("loading");
    setNotKept(false);
    void refresh({ invalidate: true })
      .then(() => {
        if (!disposed) setLoadState(undefined);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        setLoadState("failed");
      });
  };

  createEffect(
    () => true,
    () => {
      loadAll();
    },
  );

  const ownedNames = createMemo<readonly OwnedName[]>(() => {
    const view = holdingsView();
    if (!view) return [];
    const now = props.client.nowMs();
    return view.holdings.map((holding) => holdingToOwnedName(holding, now));
  });

  const canAdd = createMemo<boolean>(() => {
    const activePhase = claimSession.phase();
    if (activePhase === "waiting" || activePhase === "slow") return true;
    const currentMine = mineView();
    if (pendingClaimFromMine(currentMine)) return true;
    return tlds().some((entry) => {
      if (!entry.claimsEnabled) return false;
      const claim = claimForTld(currentMine, entry.tld);
      return claim === null || claim.state === "expired-unconsumed" || claim.state === "superseded";
    });
  });

  const isTargetConfirmedInState = (target: MemberHoldingItemV5): boolean => {
    const view = lastAppliedSnapshot?.holdings ?? null;
    if (!view) return false;
    return (
      (view.primary?.tld === target.tld && view.primary?.label === target.label) ||
      chosenNameOf(view) === target.shownName
    );
  };

  const handleShow = (targetShownName: string) => {
    if (switching) return;
    const initial = lastAppliedSnapshot?.holdings ?? null;
    if (!initial) return;
    const initialTarget = initial.holdings.find((item) => item.shownName === targetShownName);
    if (!initialTarget || !initialTarget.selectable || initialTarget.status === "grace") return;
    if (shown() === targetShownName) return;

    switching = true;
    optimisticShown = targetShownName;
    lastNotKeptTarget = null;
    lateReads = 0;
    lateReadPrePutRevision = null;
    setNotKept(false);
    setShown(targetShownName);

    switchController?.abort();
    const controller = new AbortController();
    switchController = controller;

    void (async () => {
      let current = initial;
      let target = initialTarget;

      // Wait until no state-change read is owed so a stale expectedSelectionRevision is never sent.
      if (readOwed) {
        try {
          const synced = await refresh({ invalidate: true });
          if (disposed || switchController !== controller) return;
          current = synced.holdings;
          const refreshedTarget = current.holdings.find((item) => item.shownName === targetShownName);
          if (!refreshedTarget || !refreshedTarget.selectable || refreshedTarget.status === "grace") {
            optimisticShown = null;
            setShown(chosenNameOf(current));
            setNotKept(true);
            return;
          }
          if (chosenNameOf(current) === targetShownName) {
            optimisticShown = null;
            setShown(targetShownName);
            setNotKept(false);
            return;
          }
          target = refreshedTarget;
        } catch {
          if (disposed || switchController !== controller) return;
          optimisticShown = null;
          setShown(chosenNameOf(lastAppliedSnapshot?.holdings ?? null));
          setNotKept(true);
          return;
        }
      }

      const prePutRevision = current.selectionRevision;
      try {
        await props.client.setPrimary(
          {
            tld: target.tld,
            label: target.label,
            expectedSelectionRevision: prePutRevision,
          },
          controller.signal,
        );
        if (disposed || switchController !== controller) return;
        readOwed = true;
        optimisticShown = null;
        try {
          await refresh({ invalidate: true });
        } catch {
          // readOwed stays true so refresh() retries and the next switch waits for authoritative state.
        }
        if (!disposed && switchController === controller) {
          setNotKept(false);
        }
      } catch (error: unknown) {
        if (disposed || switchController !== controller) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        // Keep the mark steady on the picked name until the server's choice is known.
        let settled = false;
        const settle = (kept: boolean) => {
          if (settled) return;
          settled = true;
          settlePendingSwitchIfConfirmed = null;
          clearRecheckTimer();
          optimisticShown = null;
          lastNotKeptTarget = kept ? null : targetShownName;
          setShown(chosenNameOf(lastAppliedSnapshot?.holdings ?? null));
          setNotKept(!kept);
        };
        settlePendingSwitchIfConfirmed = (applied) => {
          if (
            (applied.primary?.tld === target.tld && applied.primary?.label === target.label) ||
            chosenNameOf(applied) === targetShownName
          ) {
            settle(true);
          }
        };

        const isClear409 = error instanceof MemberNamesError && error.status === 409;
        const isLostAnswer = !(error instanceof MemberNamesError && error.status >= 400 && error.status < 500);
        const backoff = isLostAnswer ? (props.lostPutBackoffMs ?? DEFAULT_LOST_PUT_BACKOFF_MS) : [];
        const totalAttempts = 1 + backoff.length;

        for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
          if (settled) return;
          if (isTargetConfirmedInState(target)) {
            settle(true);
            return;
          }
          if (attempt > 0) {
            await waitDelay(backoff[attempt - 1]!);
            if (disposed || switchController !== controller || settled) return;
            if (isTargetConfirmedInState(target)) {
              settle(true);
              return;
            }
          }
          try {
            const snap = await refresh({ invalidate: true });
            if (disposed || switchController !== controller || settled) return;
            if (chosenNameOf(snap.holdings) === targetShownName) {
              settle(true);
              return;
            }
            if (isClear409 || (snap.holdings.indexUpToDate && snap.holdings.selectionRevision > prePutRevision)) {
              settle(false);
              return;
            }
          } catch {
            if (disposed || switchController !== controller || settled) return;
          }
        }

        if (!disposed && switchController === controller && !settled) {
          if (isTargetConfirmedInState(target)) {
            settle(true);
            return;
          }
          settle(false);
          if (isLostAnswer) {
            lateReads = LATE_READS;
            lateReadPrePutRevision = prePutRevision;
            scheduleCatchUpIfNeeded(false);
          }
        }
      }
    })().finally(() => {
      if (switchController === controller) {
        settlePendingSwitchIfConfirmed = null;
        optimisticShown = null;
        switching = false;
      }
    });
  };

  const localeAttrs = () => liveStatusLocaleAttrs(liveStatusLocale());

  return (
    <div {...localeAttrs()}>
      <NamesPage title={nameText("handles")} onBack={props.onBack}>
        <HandlesList
          names={ownedNames()}
          shown={shown()}
          onShow={handleShow}
          onAdd={canAdd() ? () => setClaimOpen(true) : undefined}
          market={props.market}
          state={loadState()}
          onReload={loadAll}
          notKept={notKept()}
        />
      </NamesPage>
      <ClaimHandleFlow
        open={claimOpen()}
        client={props.client}
        tlds={tlds()}
        mine={mineView()}
        session={claimSession}
        refresh={refresh}
        onClose={() => setClaimOpen(false)}
        quoteDebounceMs={props.quoteDebounceMs}
        pollIntervalMs={props.pollIntervalMs}
        slowAfterMs={props.slowAfterMs}
        forceMobile={props.forceMobile}
      />
    </div>
  );
}
