// Isolated Moderator TLD List, TLD Detail + Claim Switch, and Handshake Records pages (Track Q2a).
// Architecture: one serialized refresh() reader & writer, one readOwed backoff invariant,
// plain `applied` variable for all non-render control flow, and action-scoped claim-switch responses.
import { Match, Show, Switch as SolidSwitch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { IconCheckCircle, Switch } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { NoTld, RecordsPage, TldList, type TldRecord } from "./manage-names.tsx";
import type { TldState, UsernameTld } from "./names-model.ts";
import { Row, Rows } from "./names-parts.tsx";
import {
  DEFAULT_MIN_CONFIRMATIONS,
  OperatorNamesError,
  isTldClaimsRefusalError,
  mapOperatorRecordsToTldRecords,
  mapOperatorTldToUsernameTld,
  type OperatorClaimsEnabledResponse,
  type OperatorNamesClient,
  type OperatorTldRecordsResponse,
  type OperatorTldSummary,
} from "./operator-names-client.ts";

export type ManageTldsView =
  | { readonly page: "list" }
  | { readonly page: "tld"; readonly tld: string }
  | { readonly page: "records"; readonly tld: string };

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

const STATE_WORDS: Partial<Record<TldState, string>> = {
  "not-working": "Not working",
  unknown: "Couldn’t check",
};

export function ManageTldsPage(props: ManageTldsPageProps) {
  const startView = untrack(() => props.initialView ?? ({ page: "list" } as const));
  const minConfirmations = () => props.minConfirmations ?? DEFAULT_MIN_CONFIRMATIONS;

  // Render-only Solid 2 signals. All control-flow decisions read from the plain variables below.
  const [loadPhase, setLoadPhase] = createSignal<"loading" | "ready" | "failed" | "not-found">("loading");
  const [viewSignal, setViewSignal] = createSignal<ManageTldsView>(startView);
  const [tldsSignal, setTldsSignal] = createSignal<readonly OperatorTldSummary[]>([]);
  const [detailSignal, setDetailSignal] = createSignal<OperatorTldDetailSnapshot | null>(null);
  const [claimsPending, setClaimsPending] = createSignal(false);
  const [optimisticClaims, setOptimisticClaims] = createSignal<{ readonly tld: string; readonly value: boolean } | null>(
    null,
  );
  const [claimsError, setClaimsError] = createSignal<string | null>(null);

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
  let activeToggle: { readonly id: number; readonly tld: string; readonly target: boolean } | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const applySnapshot = (snapshot: OperatorNamesSnapshot) => {
    applied = snapshot;
    readOwed = false;
    retryAttempt = 0;
    setTldsSignal(snapshot.tlds);
    setDetailSignal(snapshot.detail);
    setLoadPhase("ready");
    if (activeToggle === null) {
      setOptimisticClaims(null);
    }
  };

  const enterForbidden = () => {
    clearRetryTimer();
    forbidden = true;
    readOwed = false;
    applied = null;
    activeToggle = null;
    toggleController?.abort();
    toggleController = undefined;
    setClaimsPending(false);
    setOptimisticClaims(null);
    setClaimsError(null);
    setTldsSignal([]);
    setDetailSignal(null);
    setLoadPhase("not-found");
    props.onNotFound?.();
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

      try {
        const snapshotView = currentView;
        const listResponse = await props.client.listTlds(controller.signal);
        if (disposed) throw new OperatorNamesError("aborted", 0);

        const activeTlds = listResponse.tlds.filter((item) => !item.retired);
        let selectedTld: string | null = snapshotView.page === "list" ? null : snapshotView.tld;
        let detail: OperatorTldDetailSnapshot | null = null;

        if (selectedTld !== null) {
          const matchedSummary = activeTlds.find((item) => item.tld === selectedTld) ?? null;
          if (!matchedSummary) {
            selectedTld = null;
            if (!run.invalidated && currentView.page !== "list" && currentView.tld === selectedTld) {
              currentView = { page: "list" };
              setViewSignal(currentView);
              props.onViewChange?.(currentView);
            }
          } else {
            const claimsPromise = props.client.getClaimsEnabled(selectedTld, controller.signal);
            const recordsPromise =
              snapshotView.page === "records"
                ? props.client.getRecords(selectedTld, controller.signal)
                : Promise.resolve(
                    applied?.detail?.summary.tld === selectedTld ? applied.detail.records : null,
                  );
            const [claims, records] = await Promise.all([claimsPromise, recordsPromise]);
            if (disposed) throw new OperatorNamesError("aborted", 0);
            detail = {
              summary: { ...matchedSummary, claimsEnabled: claims.claimsEnabled },
              claims,
              records,
            };
          }
        }

        if (!run.invalidated && !forbidden) {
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
            } else {
              setLoadPhase("failed");
            }
          }
        }
      } finally {
        if (inFlightRun === run) {
          inFlightRun = null;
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

  const setView = (next: ManageTldsView) => {
    if (disposed || forbidden) return;
    currentView = next;
    activeToggle = null;
    toggleController?.abort();
    toggleController = undefined;
    setClaimsPending(false);
    setOptimisticClaims(null);
    setClaimsError(null);
    setViewSignal(next);
    props.onViewChange?.(next);

    // Seed detail from plain `applied` when opening a TLD so the screen updates without blanking.
    if (next.page !== "list" && applied) {
      const existingSummary = applied.tlds.find((item) => item.tld === next.tld) ?? null;
      if (existingSummary) {
        const sameTld = applied.detail?.summary.tld === next.tld;
        const seeded: OperatorTldDetailSnapshot = {
          summary: existingSummary,
          claims: sameTld ? applied.detail!.claims : null,
          records: sameTld ? applied.detail!.records : null,
        };
        applied = { ...applied, selectedTld: next.tld, detail: seeded };
        setDetailSignal(seeded);
      }
    }

    void refresh({ invalidate: true }).catch(() => {});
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
    const controller = new AbortController();
    toggleController = controller;
    activeToggle = { id: toggleId, tld: wireTld, target: desired };

    setClaimsPending(true);
    setOptimisticClaims({ tld: wireTld, value: desired });
    setClaimsError(null);

    const isCurrentAction = () =>
      !disposed &&
      !forbidden &&
      activeToggle?.id === toggleId &&
      currentView.page === "tld" &&
      currentView.tld === wireTld;

    const releaseAction = () => {
      if (toggleController === controller) toggleController = undefined;
      if (activeToggle?.id === toggleId) {
        activeToggle = null;
        setClaimsPending(false);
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
      applyLocalClaimsUpdate(wireTld, response.claimsEnabled, response.version);
      releaseAction();
      if (currentView.page === "tld" && currentView.tld === wireTld) {
        setClaimsError(null);
      }
      void refresh({ invalidate: true }).catch(() => {});
    } catch (error: unknown) {
      if (disposed || forbidden) return;

      if (error instanceof OperatorNamesError && error.status === 401) {
        releaseAction();
        return;
      }

      if (error instanceof OperatorNamesError && error.status === 403) {
        if (error.code === "forbidden") {
          enterForbidden();
          return;
        }
        const keepAlert = isCurrentAction();
        releaseAction();
        if (keepAlert) {
          setClaimsError(CLAIM_SAVE_FAILED_MESSAGE);
        }
        return;
      }

      if (error instanceof OperatorNamesError && error.status === 409 && error.code === "version_changed") {
        let fresh: OperatorNamesSnapshot | null = null;
        try {
          fresh = await refresh({ invalidate: true });
        } catch {
          fresh = null;
        }
        if (!isCurrentAction()) {
          releaseAction();
          return;
        }
        releaseAction();
        if (!fresh) {
          setClaimsError(CLAIM_SAVE_FAILED_MESSAGE);
        } else {
          setClaimsError(null);
        }
        return;
      }

      if (isTldClaimsRefusalError(error)) {
        applyLocalClaimsUpdate(wireTld, false);
        const keepAlert = isCurrentAction();
        releaseAction();
        if (keepAlert) {
          setClaimsError(CLAIM_REFUSED_MESSAGE);
        }
        void refresh({ invalidate: true }).catch(() => {});
        return;
      }

      if (
        error instanceof OperatorNamesError &&
        ((error.status === 409 && error.code === "heads_unsettled") || error.status === 503)
      ) {
        const keepAlert = isCurrentAction();
        releaseAction();
        if (keepAlert) {
          setClaimsError(CLAIM_SAVE_FAILED_MESSAGE);
        }
        void refresh({ invalidate: true }).catch(() => {});
        return;
      }

      // Lost answer (network drop, timeout, 5xx, invalid JSON): NEVER auto-retry POST.
      // Read first: if server already shows the picked value, done with no alert.
      let fresh: OperatorNamesSnapshot | null = null;
      try {
        fresh = await refresh({ invalidate: true });
      } catch {
        fresh = null;
      }
      if (!isCurrentAction()) {
        releaseAction();
        return;
      }
      releaseAction();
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

  createEffect(
    () => props.client,
    () => {
      void refresh({ invalidate: false }).catch(() => {});
    },
  );

  onCleanup(() => {
    disposed = true;
    clearRetryTimer();
    refreshController?.abort();
    toggleController?.abort();
    if (queuedFollowUp) {
      const abandoned = queuedFollowUp;
      queuedFollowUp = null;
      abandoned.reject(new OperatorNamesError("aborted", 0));
    }
  });

  const displayTlds = createMemo<readonly UsernameTld[]>(() =>
    tldsSignal().map((summary) => mapOperatorTldToUsernameTld(summary, { minConfirmations: minConfirmations() })),
  );

  const openTldByDisplayName = (displayName: string) => {
    const matched = applied?.tlds.find((item) => item.displayTld === displayName) ??
      applied?.tlds.find((item) => item.tld === displayName);
    if (!matched) return;
    setView({ page: "tld", tld: matched.tld });
  };

  const currentTldModel = createMemo<UsernameTld | null>(() => {
    const detail = detailSignal();
    const view = viewSignal();
    if (!detail || view.page === "list") return null;
    const optimistic = optimisticClaims();
    const claimsOverride =
      optimistic && optimistic.tld === detail.summary.tld ? optimistic.value : undefined;
    return mapOperatorTldToUsernameTld(detail.summary, {
      claimsOverride,
      minConfirmations: minConfirmations(),
    });
  });

  const currentRecords = createMemo<readonly TldRecord[]>(() => {
    const detail = detailSignal();
    if (!detail?.records) return [];
    return mapOperatorRecordsToTldRecords(detail.records);
  });

  return (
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
        <RecordsPage
          records={currentRecords()}
          onCheck={() => void refresh({ invalidate: true }).catch(() => {})}
        />
      </Match>
      <Match when={viewSignal().page === "tld" && currentTldModel()}>
        {(tldModel) => {
          const wrong = () => tldModel().state === "not-working";
          const switchDisabled = () => claimsPending() || detailSignal()?.claims === null;
          return (
            <>
              <Show when={claimsError()}>
                {(message) => <p role="alert" class="text-destructive-text">{message()}</p>}
              </Show>
              <Rows>
                <Row
                  label="Members can claim"
                  right={
                    <Switch
                      aria-label="Members can claim"
                      checked={tldModel().claims}
                      disabled={switchDisabled()}
                      onChange={(on: boolean) => void handleClaimsToggle(on)}
                    />
                  }
                />
                <Row
                  label="Claimed"
                  value={tldModel().claimed === undefined ? "Couldn’t check" : String(tldModel().claimed)}
                />
              </Rows>
              <Rows>
                <Row
                  label="Handshake records"
                  value={
                    tldModel().state !== "working" ? (
                      STATE_WORDS[tldModel().state] ?? "Confirming"
                    ) : (
                      <IconCheckCircle
                        aria-hidden="false"
                        aria-label="Correct"
                        role="img"
                        class="size-5 text-success"
                      />
                    )
                  }
                  valueTone={wrong() ? "warning" : undefined}
                  onOpen={() => {
                    const current = viewSignal();
                    if (current.page === "tld") {
                      setView({ page: "records", tld: current.tld });
                    }
                  }}
                />
              </Rows>
            </>
          );
        }}
      </Match>
    </SolidSwitch>
  );
}
