// Production Handles page backed by /api/pirate-names/* (English and Arabic).
// One serialized refresh() reads /mine then /holdings sequentially and is the ONLY writer of page state.
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { HandlesList, type ClearNotice } from "./claim-names.tsx";
import {
  ClaimHandleFlow,
  consumedClaimsFromMine,
  createMemberClaimSession,
  needsIndexCatchUp,
  pendingForSession,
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
/** Default growing pauses (~15 s total) when rechecking a lost /primary answer. */
const DEFAULT_LOST_WRITE_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000];
/** After those: one read every 8 s for about a minute, in case the lost change is saved very late. */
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

type PageRead = NonNullable<Parameters<RefreshMemberNames>[0]> & { readonly handlesOnly?: boolean };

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
  const [readFailed, setReadFailed] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [switching, setSwitching] = createSignal(false);
  const [clearNotice, setClearNotice] = createSignal<ClearNotice | undefined>(undefined);

  let disposed = false;
  let pendingClear: { revision: number; acknowledged: boolean } | null = null;
  let readOwed = false;
  let retryAttempt = 0;
  let lastAppliedSnapshot: MemberNamesSnapshot | null = null;
  let optimisticShown: string | null = null;
  let lastNotKeptTarget: string | null = null;
  // Reads left after a lost choice was shown as failed: the server can still save it for a while.
  let lateReads = 0;
  let lateReadPreWriteRevision: number | null = null;
  let settlePendingSwitchIfConfirmed: ((holdings: MemberHoldingsViewV5) => void) | null = null;
  let inFlightRun: { invalidated: boolean; handlesOnly: boolean; promise: Promise<MemberNamesSnapshot> } | null = null;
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

  const scheduleCatchUpIfNeeded = (lastRunFailed: boolean, handlesOnly: boolean) => {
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
        void refresh({ handlesOnly: handlesOnly || late }).catch(() => {});
      }
    }, delayMs);
  };

  const startRefreshRun = (targetDeferred?: Deferred<MemberNamesSnapshot>, options: PageRead = {}): Promise<MemberNamesSnapshot> => {
    clearCatchUpTimer();
    const controller = new AbortController();
    refreshController = controller;
    const run = {
      invalidated: false,
      handlesOnly: options.handlesOnly ?? false,
      promise: null as unknown as Promise<MemberNamesSnapshot>,
    };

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
          const previousRevision = lastAppliedSnapshot?.holdings.selectionRevision;
          lastAppliedSnapshot = appliedSnapshot;
          setReadFailed(false);
          readOwed = false;
          retryAttempt = 0;
          setTlds(tldsView.tlds);
          setMineView(mine);
          setHoldingsView(holdings);
          settlePendingSwitchIfConfirmed?.(holdings);
          if (optimisticShown === null) {
            const serverChosen = chosenNameOf(holdings);
            setShown(serverChosen);
            if (
              pendingClear !== null &&
              holdings.indexUpToDate &&
              holdings.selectionRevision > pendingClear.revision &&
              (serverChosen || (pendingClear.acknowledged && holdings.selectionRevision === pendingClear.revision + 1)) &&
              !consumedClaimsFromMine(mine).some((claim) => needsIndexCatchUp(holdings, claim))
            ) {
              // A newer choice can be invisible until its holder is indexed, even on a current index.
              setClearNotice(serverChosen ? "clearChanged" : "cleared");
              pendingClear = null;
              clearRecheckTimer();
            } else if (untrack(clearNotice) === "clearUnavailable") {
              setClearNotice("clearUnconfirmed");
            } else if ((serverChosen || holdings.selectionRevision !== previousRevision) && untrack(clearNotice) === "cleared") {
              setClearNotice(undefined);
            }
            if (lastNotKeptTarget !== null && serverChosen === lastNotKeptTarget) {
              lastNotKeptTarget = null;
              lateReads = 0;
              lateReadPreWriteRevision = null;
              setNotKept(false);
            } else if (
              lateReads > 0 &&
              holdings.indexUpToDate &&
              pendingClear === null &&
              lateReadPreWriteRevision !== null &&
              holdings.selectionRevision > lateReadPreWriteRevision
            ) {
              lateReads = 0;
              lateReadPreWriteRevision = null;
            } else if (
              lateReads > 0 &&
              holdings.indexUpToDate &&
              !consumedClaimsFromMine(mine).some((claim) => needsIndexCatchUp(holdings, claim))
            ) {
              lateReads -= 1;
              if (lateReads === 0) {
                lateReadPreWriteRevision = null;
                pendingClear = null;
              }
            }
          }
          const sheetOpen = untrack(claimOpen);
          // A read requested by erasing a draft must not take over a subsequent edit.
          const editing = sheetOpen && (claimSession.draftTld || claimSession.explicitTld);
          // Active claims already receive observeMine above. Even a signed row can lead
          // to a resume POST after expiry, so handle reads must not start recovery.
          if (!run.handlesOnly && (!options.idleOnly || !editing || claimSession.isActive())) {
            const pending = pendingForSession(claimSession, mine, sheetOpen);
            if (pending) claimSession.resumePending(pending, tldsView.tlds);
          }
        }
      } catch (error: unknown) {
        if (readOwed && !disposed && !run.invalidated) setReadFailed(true);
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
          void startRefreshRun(next, { handlesOnly: run.handlesOnly }).catch(() => {});
        } else {
          // Reschedule whenever a state-change read is still owed or a consumed claim trails the index.
          scheduleCatchUpIfNeeded(failed, run.handlesOnly);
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

  /** Ordinary reads join. Explicit rechecks and writes request a fresh snapshot. */
  const refresh = (options: PageRead = {}): Promise<MemberNamesSnapshot> => {
    if (disposed) return Promise.reject(new MemberNamesError("aborted", 0));
    const invalidate = options.invalidate ?? false;
    if (invalidate) {
      readOwed = true;
    }
    if (inFlightRun) {
      // Joined reads and their replacements also serve the read-only caller.
      if (options.handlesOnly) inFlightRun.handlesOnly = true;
      if (!invalidate && !options.fresh) {
        return queuedFollowUp ? queuedFollowUp.promise : inFlightRun.promise;
      }
      inFlightRun.invalidated = true;
      refreshController?.abort();
      if (!queuedFollowUp) {
        queuedFollowUp = createDeferred<MemberNamesSnapshot>();
      }
      return queuedFollowUp.promise;
    }
    return startRefreshRun(undefined, options);
  };

  // Page owns the active claim session and polling; claim events trigger serialized refresh().
  const claimSession = createMemberClaimSession({
    client: props.client,
    tlds,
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

  const startSwitch = () => {
    setSwitching(true);
    pendingClear = null;
    setClearNotice(undefined);
    lastNotKeptTarget = null;
    lateReads = 0;
    lateReadPreWriteRevision = null;
    setNotKept(false);
    const controller = new AbortController();
    switchController = controller;
    return controller;
  };

  const canClear = (view: MemberHoldingsViewV5 | null) =>
    view?.indexUpToDate && view.primary !== null &&
    view.primary.selectionRevision === view.selectionRevision &&
    view.holdings.some((item) => item.isChosen && item.shownName === view.primary?.shownName);

  const canClearDisplayed = (view: MemberHoldingsViewV5 | null) =>
    !readFailed() && canClear(view) && chosenNameOf(view) === shown();

  const readHandles = () => refresh({ invalidate: true, handlesOnly: true });

  const refreshHandles = async () => {
    if (refreshing() || switchController) return;
    setRefreshing(true);
    try {
      await readHandles().catch(() => {});
    } finally {
      setRefreshing(false);
    }
  };

  const handleClear = async () => {
    const initial = lastAppliedSnapshot?.holdings;
    if (switchController || refreshing() || !initial || !canClearDisplayed(initial)) return;
    const controller = startSwitch();
    const revision = initial.selectionRevision;
    setClearNotice("checkingClear");
    try {
      if (readOwed) {
        const synced = await readHandles().catch(() => null);
        if (disposed) return;
        // Never retarget a click to the revision of a newly completed claim.
        if (!synced || !canClear(synced.holdings) || synced.holdings.selectionRevision !== revision) {
          setClearNotice(synced ? "clearChanged" : "clearUnconfirmed");
          return;
        }
      }

      let acknowledged = false;
      try {
        const reply = await props.client.clearPrimary(revision, controller.signal);
        acknowledged = reply.primary === null && reply.selectionRevision === revision + 1;
      } catch (error) {
        if (disposed) return;
        if (error instanceof MemberNamesError && error.status >= 400 && error.status < 500) {
          setClearNotice(error.status === 409 ? "clearChanged" : "clearUnconfirmed");
          await readHandles().catch(() => {});
          return;
        }
      }
      // A missing reply and a successful DELETE both need independent readback.
      if (disposed) return;
      pendingClear = { revision, acknowledged };
      if (!acknowledged) setClearNotice("clearUnconfirmed");
      const backoff = props.lostPutBackoffMs ?? DEFAULT_LOST_WRITE_BACKOFF_MS;
      for (const delay of [0, ...backoff]) {
        if (delay) await waitDelay(delay);
        if (disposed || pendingClear === null) return;
        await readHandles().catch(() => {});
        if (disposed || pendingClear === null) return;
      }
      setClearNotice(readOwed ? "clearUnavailable" : "clearUnconfirmed");
      lateReads = LATE_READS;
      lateReadPreWriteRevision = revision;
      scheduleCatchUpIfNeeded(false, true);
    } finally {
      switchController = undefined;
      setSwitching(false);
    }
  };

  const handleShow = (targetShownName: string) => {
    if (switchController) return;
    const initial = lastAppliedSnapshot?.holdings ?? null;
    if (!initial) return;
    const initialTarget = initial.holdings.find((item) => item.shownName === targetShownName);
    if (!initialTarget || !initialTarget.selectable || initialTarget.status === "grace") return;
    if (shown() === targetShownName) return;

    const controller = startSwitch();
    optimisticShown = targetShownName;
    setShown(targetShownName);

    void (async () => {
      let current = initial;
      let target = initialTarget;

      // Wait until no state-change read is owed so a stale expectedSelectionRevision is never sent.
      if (readOwed) {
        try {
          const synced = await readHandles();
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
          await readHandles();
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
        const backoff = isLostAnswer ? (props.lostPutBackoffMs ?? DEFAULT_LOST_WRITE_BACKOFF_MS) : [];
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
            const snap = await readHandles();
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
            lateReadPreWriteRevision = prePutRevision;
            scheduleCatchUpIfNeeded(false, true);
          }
        }
      }
    })().finally(() => {
      if (switchController === controller) {
        settlePendingSwitchIfConfirmed = null;
        optimisticShown = null;
        switchController = undefined;
        setSwitching(false);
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
          onClear={canClearDisplayed(holdingsView()) ? handleClear : undefined}
          onRefresh={readFailed() || clearNotice() === "clearUnconfirmed" || clearNotice() === "clearChanged"
            ? refreshHandles : undefined}
          refreshing={refreshing()}
          switching={switching()}
          clearNotice={clearNotice() ?? (readFailed() && !notKept() ? "clearUnavailable" : undefined)}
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
