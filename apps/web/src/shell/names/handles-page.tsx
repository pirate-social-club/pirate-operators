// Production Handles page backed by /api/pirate-names/* (English and Arabic).
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { HandlesList } from "./claim-names.tsx";
import {
  ClaimHandleFlow,
  consumedClaimsFromMine,
  createMemberClaimSession,
  holdingsCaughtUpForClaim,
  markExpiredClaimInMine,
} from "./claim-handle-flow.tsx";
import {
  MemberNamesError,
  claimForTld,
  pendingClaimFromMine,
  type MemberHoldingItemV5,
  type MemberHoldingsViewV5,
  type MemberNameClaimView,
  type MemberNameMineView,
  type MemberNameTld,
  type MemberNamesClient,
  type MemberPrimarySelectionViewV5,
} from "./member-names-client.ts";
import { nameDay, nameText } from "./names-locale.ts";
import type { OwnedName } from "./names-model.ts";
import { NamesPage } from "./names-parts.tsx";

const DAY_MS = 86_400_000;

export interface HandlesPageProps {
  readonly client: MemberNamesClient;
  readonly market: string;
  readonly onBack: () => void;
  readonly quoteDebounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly slowAfterMs?: number;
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

function parseBlock(value: string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function holdingsWithPrimary(
  holdings: readonly MemberHoldingItemV5[],
  primary: MemberPrimarySelectionViewV5 | null,
): readonly MemberHoldingItemV5[] {
  return holdings.map((item) => ({
    ...item,
    isChosen: primary !== null && item.tld === primary.tld && item.label === primary.label,
  }));
}

/** Merge two holdings snapshots monotonically across BOTH indexedBlockNumber and selectionRevision. */
function mergeHoldingsViews(
  current: MemberHoldingsViewV5 | null,
  incoming: MemberHoldingsViewV5,
): { readonly merged: MemberHoldingsViewV5; readonly disagreed: boolean } {
  if (!current) return { merged: incoming, disagreed: false };

  const curBlock = parseBlock(current.indexedBlockNumber);
  const incBlock = parseBlock(incoming.indexedBlockNumber);
  const incHasNewerOrEqualBlock = incBlock !== null && (curBlock === null || incBlock >= curBlock);
  const incHasStrictlyNewerBlock = incBlock !== null && (curBlock === null || incBlock > curBlock);
  const curHasStrictlyNewerBlock = curBlock !== null && (incBlock === null || curBlock > incBlock);

  const incHasNewerOrEqualRev = incoming.selectionRevision >= current.selectionRevision;
  const incHasStrictlyNewerRev = incoming.selectionRevision > current.selectionRevision;
  const curHasStrictlyNewerRev = current.selectionRevision > incoming.selectionRevision;

  const disagreed =
    (curHasStrictlyNewerBlock && incHasStrictlyNewerRev) ||
    (incHasStrictlyNewerBlock && curHasStrictlyNewerRev);

  const blockSource = incHasNewerOrEqualBlock ? incoming : current;
  const revSource = incHasNewerOrEqualRev ? incoming : current;

  const merged: MemberHoldingsViewV5 = {
    schema: "pirate.v5-member-holdings/1",
    indexUpToDate: blockSource.indexUpToDate,
    indexedBlockNumber: blockSource.indexedBlockNumber,
    wallets: blockSource.wallets,
    selectionRevision: revSource.selectionRevision,
    primary: revSource.primary,
    holdings: holdingsWithPrimary(blockSource.holdings, revSource.primary),
  };

  return { merged, disagreed };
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
  let reconciling = false;
  let loadController: AbortController | undefined;
  let switchController: AbortController | undefined;
  let reconcileController: AbortController | undefined;
  let catchUpController: AbortController | undefined;
  let catchUpTimer: ReturnType<typeof setTimeout> | undefined;

  const stopCatchUp = () => {
    if (catchUpTimer !== undefined) {
      clearTimeout(catchUpTimer);
      catchUpTimer = undefined;
    }
    catchUpController?.abort();
    catchUpController = undefined;
  };

  const triggerReconcileRead = () => {
    if (disposed || reconciling) return;
    reconciling = true;
    reconcileController?.abort();
    const controller = new AbortController();
    reconcileController = controller;
    void props.client
      .holdings(controller.signal)
      .then((fresh) => {
        if (disposed || reconcileController !== controller) return;
        const { merged } = mergeHoldingsViews(holdingsView(), fresh);
        setHoldingsView(merged);
        setShown(chosenNameOf(merged));
      })
      .catch(() => {})
      .finally(() => {
        if (reconcileController === controller) {
          reconciling = false;
        }
      });
  };

  const applyHoldings = (incoming: MemberHoldingsViewV5): MemberHoldingsViewV5 => {
    const { merged, disagreed } = mergeHoldingsViews(holdingsView(), incoming);
    setHoldingsView(merged);
    setShown(chosenNameOf(merged));
    if (disagreed) {
      triggerReconcileRead();
    }
    return merged;
  };

  const startTrailingConsumedCatchUp = (trailingClaims: readonly MemberNameClaimView[]) => {
    if (trailingClaims.length === 0) return;
    stopCatchUp();
    const interval = props.pollIntervalMs ?? 1500;
    const poll = () => {
      if (disposed) return;
      catchUpController?.abort();
      const controller = new AbortController();
      catchUpController = controller;
      void props.client
        .holdings(controller.signal)
        .then((fresh) => {
          if (disposed || catchUpController !== controller) return;
          const merged = applyHoldings(fresh);
          const allCaughtUp = trailingClaims.every((claim) => holdingsCaughtUpForClaim(merged, claim));
          if (allCaughtUp) {
            stopCatchUp();
            return;
          }
          catchUpTimer = setTimeout(poll, interval);
        })
        .catch((error: unknown) => {
          if (disposed || catchUpController !== controller) return;
          if (error instanceof MemberNamesError && error.code === "aborted") return;
          catchUpTimer = setTimeout(poll, interval);
        });
    };
    catchUpTimer = setTimeout(poll, interval);
  };

  const handleClaimed = (freshHoldings: MemberHoldingsViewV5) => {
    applyHoldings(freshHoldings);
    void props.client
      .mine()
      .then((freshMine) => {
        if (!disposed) setMineView(freshMine);
      })
      .catch(() => {});
  };

  // Page owns the active claim session and polling so closing the sheet in `slow`
  // continues updating Handles, the chosen mark, and Add handle without a reload.
  const claimSession = createMemberClaimSession({
    client: props.client,
    onClaimed: handleClaimed,
    onMineObserved: (mine) => {
      if (!disposed) setMineView(mine);
    },
    onClaimExpired: (expired) => {
      if (!disposed) {
        setMineView((prev) => markExpiredClaimInMine(prev, expired));
      }
    },
    pollIntervalMs: props.pollIntervalMs,
    slowAfterMs: props.slowAfterMs,
  });

  onCleanup(() => {
    disposed = true;
    loadController?.abort();
    switchController?.abort();
    reconcileController?.abort();
    stopCatchUp();
    claimSession.dispose();
  });

  const loadAll = () => {
    loadController?.abort();
    stopCatchUp();
    const controller = new AbortController();
    loadController = controller;
    setLoadState("loading");
    setNotKept(false);

    void Promise.all([
      props.client.holdings(controller.signal),
      props.client.tlds(controller.signal),
      props.client.mine(controller.signal),
    ])
      .then(([holdings, tldsView, mine]) => {
        if (disposed || loadController !== controller) return;
        const merged = applyHoldings(holdings);
        setTlds(tldsView.tlds);
        setMineView(mine);
        const pending = pendingClaimFromMine(mine);
        if (pending && !claimSession.isObservedExpired(pending.tld, pending.requestId)) {
          claimSession.resumePending(pending, tldsView.tlds);
        }
        const trailingConsumed = consumedClaimsFromMine(mine).filter(
          (claim) => !holdingsCaughtUpForClaim(merged, claim),
        );
        if (trailingConsumed.length > 0) {
          startTrailingConsumedCatchUp(trailingConsumed);
        }
        setLoadState(undefined);
      })
      .catch((error: unknown) => {
        if (disposed || loadController !== controller) return;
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
      return claim === null || claim.state === "expired-unconsumed";
    });
  });

  const handleShow = (targetShownName: string) => {
    if (switching) return;
    const current = holdingsView();
    if (!current) return;
    const target = current.holdings.find((item) => item.shownName === targetShownName);
    if (!target || !target.selectable || target.status === "grace") return;
    if (shown() === targetShownName) return;

    switching = true;
    setNotKept(false);
    setShown(targetShownName);

    switchController?.abort();
    const controller = new AbortController();
    switchController = controller;

    void props.client
      .setPrimary(
        {
          tld: target.tld,
          label: target.label,
          expectedSelectionRevision: current.selectionRevision,
        },
        controller.signal,
      )
      .then((updated) => {
        if (disposed || switchController !== controller) return;
        const base = holdingsView() ?? current;
        const incoming: MemberHoldingsViewV5 = {
          ...base,
          selectionRevision: updated.selectionRevision,
          primary: updated.primary,
          holdings: holdingsWithPrimary(base.holdings, updated.primary),
        };
        applyHoldings(incoming);
      })
      .catch(async (error: unknown) => {
        if (disposed || switchController !== controller) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        try {
          const fresh = await props.client.holdings(controller.signal);
          if (disposed || switchController !== controller) return;
          const merged = applyHoldings(fresh);
          if (chosenNameOf(fresh) === targetShownName || chosenNameOf(merged) === targetShownName) {
            setNotKept(false);
            return;
          }
        } catch {
          if (disposed || switchController !== controller) return;
          setShown(chosenNameOf(holdingsView() ?? current));
        }
        setNotKept(true);
      })
      .finally(() => {
        if (switchController === controller) {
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
        onClose={() => setClaimOpen(false)}
        onClaimed={handleClaimed}
        onMineUpdated={(mine) => {
          if (!disposed) setMineView(mine);
        }}
        quoteDebounceMs={props.quoteDebounceMs}
        pollIntervalMs={props.pollIntervalMs}
        slowAfterMs={props.slowAfterMs}
        forceMobile={props.forceMobile}
      />
    </div>
  );
}
