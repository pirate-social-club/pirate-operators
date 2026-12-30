// Production Handles page backed by /api/pirate-names/* (English and Arabic).
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { HandlesList } from "./claim-names.tsx";
import { ClaimHandleFlow, createMemberClaimSession } from "./claim-handle-flow.tsx";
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
  let holdingsEpoch = 0;
  let latestAppliedEpoch = 0;
  let loadController: AbortController | undefined;
  let switchController: AbortController | undefined;

  const applyHoldings = (next: MemberHoldingsViewV5, epoch: number): boolean => {
    if (epoch < latestAppliedEpoch) return false;
    const current = holdingsView();
    if (
      current &&
      current.indexedBlockNumber !== null &&
      next.indexedBlockNumber !== null &&
      BigInt(next.indexedBlockNumber) < BigInt(current.indexedBlockNumber)
    ) {
      return false;
    }
    latestAppliedEpoch = epoch;
    setHoldingsView(next);
    setShown(chosenNameOf(next));
    return true;
  };

  const handleClaimed = (freshHoldings: MemberHoldingsViewV5) => {
    const epoch = ++holdingsEpoch;
    applyHoldings(freshHoldings, epoch);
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
    pollIntervalMs: props.pollIntervalMs,
    slowAfterMs: props.slowAfterMs,
  });

  onCleanup(() => {
    disposed = true;
    loadController?.abort();
    switchController?.abort();
    claimSession.dispose();
  });

  const loadAll = () => {
    loadController?.abort();
    const controller = new AbortController();
    loadController = controller;
    setLoadState("loading");
    setNotKept(false);

    const epoch = ++holdingsEpoch;
    void Promise.all([
      props.client.holdings(controller.signal),
      props.client.tlds(controller.signal),
      props.client.mine(controller.signal),
    ])
      .then(([holdings, tldsView, mine]) => {
        if (disposed || loadController !== controller) return;
        applyHoldings(holdings, epoch);
        setTlds(tldsView.tlds);
        setMineView(mine);
        const pending = pendingClaimFromMine(mine);
        if (pending) {
          claimSession.resumePending(pending, tldsView.tlds);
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
    const switchEpoch = ++holdingsEpoch;

    void props.client
      .setPrimary(
        {
          tld: target.tld,
          label: target.label,
          expectedSelectionRevision: current.selectionRevision,
        },
        controller.signal,
      )
      .then(async (updated) => {
        if (disposed || switchController !== controller) return;
        if (switchEpoch < latestAppliedEpoch) {
          // A newer holdings update (e.g. background claim completion) landed while PUT was in flight.
          // Re-read fresh holdings instead of rebuilding from the stale pre-switch snapshot.
          const freshEpoch = ++holdingsEpoch;
          try {
            const fresh = await props.client.holdings(controller.signal);
            if (!disposed && switchController === controller) {
              applyHoldings(fresh, freshEpoch);
            }
          } catch {
            // Keep the newer already-applied holdings snapshot intact.
          }
          return;
        }
        const latest = holdingsView() ?? current;
        const nextHoldings: MemberHoldingsViewV5 = {
          ...latest,
          selectionRevision: updated.selectionRevision,
          primary: updated.primary,
          holdings: latest.holdings.map((item) => ({
            ...item,
            isChosen: item.tld === target.tld && item.label === target.label,
          })),
        };
        applyHoldings(nextHoldings, switchEpoch);
      })
      .catch(async (error: unknown) => {
        if (disposed || switchController !== controller) return;
        if (error instanceof MemberNamesError && error.code === "aborted") return;
        const readbackEpoch = ++holdingsEpoch;
        try {
          const fresh = await props.client.holdings(controller.signal);
          if (disposed || switchController !== controller) return;
          applyHoldings(fresh, readbackEpoch);
          if (chosenNameOf(fresh) === targetShownName) {
            setNotKept(false);
            return;
          }
        } catch {
          if (disposed || switchController !== controller) return;
          if (switchEpoch >= latestAppliedEpoch) {
            setShown(chosenNameOf(holdingsView() ?? current));
          }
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
