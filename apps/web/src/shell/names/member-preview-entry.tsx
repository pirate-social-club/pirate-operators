import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { render } from "@solidjs/web";
import {
  buildClaimRequestBody,
  findHoldingByShownName,
  mapHoldingToOwnedName,
  pickPreferredTld,
  toNameAnswer,
  usedFreeTldsFromMine,
  type ClaimResponseDto,
  type HoldingItemDto,
  type HoldingsResponseDto,
  type MineResponseDto,
  type PreviewMemberId,
  type PreviewQuoteResponse,
  type PreviewSessionResponse,
  type PreviewTldQuoteEntry,
  type PrimaryHandleResponseDto,
  type ReceivedItemDto,
  type ReceivedResponseDto,
  type TldsResponseDto,
} from "../../../../../packages/community-names/member-preview-adapter.ts";
import { Button } from "../../design-system.ts";
import { SongPlaybackProvider } from "../player/playback-context.tsx";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { CommunityPostCard } from "../reference/community-post-card.tsx";
import { ChooseHandleOnTld, HandlesList } from "./claim-names.tsx";
import { NameSite, NameSiteEmpty } from "./name-site.tsx";
import { Group, NamesPage, Row, Rows } from "./names-parts.tsx";
import cover from "./pictures/cover.svg";
import "./member-preview.css";

type PreviewTab = "claim" | "handles" | "site";
type ViewportMode = "desktop" | "mobile";

function parseInitialParams(): {
  embed: boolean;
  tab: PreviewTab;
  member: PreviewMemberId | null;
} {
  const params = new URLSearchParams(window.location.search);
  const embed = params.get("embed") === "1";
  const rawTab = params.get("tab");
  const tab: PreviewTab =
    rawTab === "handles" || rawTab === "site" || rawTab === "claim" ? rawTab : "claim";
  const rawMember = params.get("member");
  const member: PreviewMemberId | null =
    rawMember === "new-member" || rawMember === "existing-member" ? rawMember : null;
  return { embed, tab, member };
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `preview-${crypto.randomUUID()}`;
  }
  return `preview-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function hoursAgo(count: number): string {
  return new Date(Date.now() - count * 3_600_000).toISOString();
}

function MemberPreviewApp() {
  const initial = parseInitialParams();
  const [tab, setTab] = createSignal<PreviewTab>(initial.tab);
  const [viewport, setViewport] = createSignal<ViewportMode>("desktop");
  const [session, setSession] = createSignal<PreviewSessionResponse | null>(null);
  const [memberId, setMemberId] = createSignal<PreviewMemberId>(initial.member ?? "new-member");
  const [tlds, setTlds] = createSignal<string[]>(["harbor", "lights"]);
  const [holdings, setHoldings] = createSignal<readonly HoldingItemDto[]>([]);
  const [received, setReceived] = createSignal<readonly ReceivedItemDto[]>([]);
  const [primary, setPrimary] = createSignal<PrimaryHandleResponseDto["primary"]>(null);
  const [selectionRevision, setSelectionRevision] = createSignal<number>(0);
  const [usedFreeTlds, setUsedFreeTlds] = createSignal<Set<string>>(new Set());
  const [label, setLabel] = createSignal("");
  const [selectedTld, setSelectedTld] = createSignal("harbor");
  const [quoteAnswers, setQuoteAnswers] = createSignal<Record<string, PreviewTldQuoteEntry>>({});
  const [claiming, setClaiming] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [lastShownSiteName, setLastShownSiteName] = createSignal<string>("nightowl.harbor");
  const [refreshTick, setRefreshTick] = createSignal(0);

  let quoteSeq = 0;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;

  const apiFetch = async <T,>(
    path: string,
    init?: RequestInit,
    overrideMember?: PreviewMemberId,
  ): Promise<T> => {
    const headers = new Headers(init?.headers);
    headers.set("x-preview-member", overrideMember ?? memberId());
    if (init?.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const response = await fetch(path, { ...init, headers });
    const data = (await response.json()) as T & { error?: string; message?: string };
    if (!response.ok) {
      throw new Error(data.message || data.error || "Something went wrong.");
    }
    return data;
  };

  const fetchQuote = async (rawLabel: string, overrideMember?: PreviewMemberId) => {
    const seq = ++quoteSeq;
    try {
      const data = await apiFetch<PreviewQuoteResponse>(
        `/api/preview/quote?label=${encodeURIComponent(rawLabel)}`,
        undefined,
        overrideMember,
      );
      if (seq !== quoteSeq) return;
      if (data.tlds.length > 0) {
        setTlds([...data.tlds]);
      }
      setQuoteAnswers(data.answers);
      setSelectedTld((current) => pickPreferredTld(data.tlds, current, data.answers));
    } catch {
      if (seq !== quoteSeq) return;
    }
  };

  const refreshMemberState = async (overrideMember?: PreviewMemberId) => {
    const active = overrideMember ?? memberId();
    setBusy(true);
    try {
      const [tldsRes, holdingsRes, receivedRes, primaryRes, mineRes] = await Promise.all([
        apiFetch<TldsResponseDto>("/api/pirate-names/tlds", undefined, active),
        apiFetch<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, active),
        apiFetch<ReceivedResponseDto>("/api/pirate-names/received", undefined, active),
        apiFetch<PrimaryHandleResponseDto>("/api/pirate-names/primary", undefined, active),
        apiFetch<MineResponseDto>("/api/pirate-names/mine", undefined, active),
      ]);
      const orderedTlds = tldsRes.tlds.map((entry) => entry.tld);
      if (orderedTlds.length > 0) {
        setTlds(orderedTlds);
        setSelectedTld((cur) => (orderedTlds.includes(cur) ? cur : orderedTlds[0]!));
      }
      setHoldings(holdingsRes.holdings);
      setReceived(receivedRes.items);
      setPrimary(primaryRes.primary);
      setSelectionRevision(primaryRes.selectionRevision);
      setUsedFreeTlds(usedFreeTldsFromMine(mineRes));
      if (primaryRes.primary?.shownName) {
        setLastShownSiteName(primaryRes.primary.shownName);
      } else if (holdingsRes.holdings[0]?.shownName) {
        setLastShownSiteName(holdingsRes.holdings[0].shownName);
      }
      await fetchQuote(label(), active);
    } catch {
      setNotice("Could not refresh right now. Try again.");
    } finally {
      setBusy(false);
    }
  };

  void (async () => {
    try {
      const res = await fetch("/api/preview/session");
      if (res.ok) {
        const data = (await res.json()) as PreviewSessionResponse;
        setSession(data);
        const chosen = initial.member ?? data.activeMemberId;
        setMemberId(chosen);
        await refreshMemberState(chosen);
        return;
      }
    } catch {
      // Fallback to direct state load below.
    }
    await refreshMemberState(memberId());
  })();

  createEffect(
    () => [label(), memberId()] as const,
    ([currentLabel, currentMember]) => {
      if (quoteTimer) clearTimeout(quoteTimer);
      quoteTimer = setTimeout(() => {
        void fetchQuote(currentLabel, currentMember);
      }, 80);
      return () => {
        if (quoteTimer) clearTimeout(quoteTimer);
      };
    },
  );

  const handleSwitchMember = async (nextId: PreviewMemberId) => {
    if (nextId === memberId()) return;
    setMemberId(nextId);
    setNotice(null);
    setLabel("");
    try {
      await fetch("/api/preview/member", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ memberId: nextId }),
      });
    } catch {
      // Keep local member header active even if session sync fails.
    }
    await refreshMemberState(nextId);
  };

  const handleLabelInput = (next: string) => {
    setNotice(null);
    setLabel(next.toLowerCase());
  };

  const handleClaimSubmit = async () => {
    if (claiming()) return;
    const targetTld = selectedTld();
    const entry = quoteAnswers()[targetTld];
    if (!entry) return;
    if (entry.kind === "priced") {
      setNotice("Paid checkout connects once direct USDm payments are wired.");
      return;
    }
    if (entry.kind !== "available") return;

    setClaiming(true);
    setNotice(null);
    try {
      const body = buildClaimRequestBody({
        tld: targetTld,
        label: label().trim().toLowerCase(),
        quote: entry,
        idempotencyKey: makeIdempotencyKey(),
        selectAsPrimary: true,
      });
      const result = await apiFetch<ClaimResponseDto>("/api/pirate-names/claims", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setLabel("");
      await refreshMemberState();
      setTab("handles");
      setNotice(`Claimed ${result.shownName}.`);
    } catch {
      setNotice("Could not claim that handle. Try another.");
    } finally {
      setClaiming(false);
    }
  };

  const handleSelectPrimary = async (shownName: string) => {
    const match = findHoldingByShownName(holdings(), shownName);
    if (!match) return;
    setBusy(true);
    setNotice(null);
    try {
      await apiFetch<PrimaryHandleResponseDto>("/api/pirate-names/primary", {
        method: "PUT",
        body: JSON.stringify({
          tld: match.tld,
          label: match.label,
          expectedSelectionRevision: selectionRevision(),
        }),
      });
      await refreshMemberState();
      setNotice(`Showing ${match.shownName} on your profile.`);
    } catch {
      setNotice("Could not switch your primary handle. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleClearPrimary = async () => {
    if (!primary()) return;
    setBusy(true);
    setNotice(null);
    try {
      await apiFetch<PrimaryHandleResponseDto>(
        `/api/pirate-names/primary?expectedSelectionRevision=${selectionRevision()}`,
        { method: "DELETE" },
      );
      await refreshMemberState();
      setNotice("Primary handle cleared.");
    } catch {
      setNotice("Could not clear your primary handle. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleRenewClick = () => {
    setNotice("Renewals connect once direct USDm payments are wired.");
  };

  const handleRefresh = () => {
    setNotice(null);
    setRefreshTick((n) => n + 1);
    void refreshMemberState();
  };

  const communityName = () => session()?.communityName ?? "Harbor Collective";
  const marketHref = () => session()?.marketHref ?? "https://opensea.io";
  const activeMemberSummary = createMemo(() =>
    session()?.members.find((m) => m.id === memberId()),
  );
  const ownedNames = createMemo(() => holdings().map((item) => mapHoldingToOwnedName(item)));
  const primaryShown = () => primary()?.shownName ?? "";
  const canAddHandle = createMemo(() => tlds().some((tld) => !usedFreeTlds().has(tld)));

  const iframeSrc = createMemo(
    () =>
      `/?embed=1&tab=${encodeURIComponent(tab())}&member=${encodeURIComponent(memberId())}&r=${refreshTick()}`,
  );

  const renderNotice = () => (
    <Show when={notice()}>
      {(text) => (
        <div class="member-preview-notice">
          <div class="member-preview-notice-box" role="status">
            <span>{text()}</span>
            <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}
    </Show>
  );

  const renderSurface = () => (
    <>
      <Show when={tab() === "claim"}>
        <div class="relative min-h-dvh">
          <CommunityPageShell
            community={{ id: "harbor-collective", name: communityName(), posts: [] }}
          />
          <Show when={notice()}>
            {(text) => (
              <div
                role="status"
                class="fixed inset-x-0 bottom-4 z-[80] mx-auto w-[min(420px,calc(100%-32px))] rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground shadow-lg"
              >
                <div class="flex items-center justify-between gap-3">
                  <span>{text()}</span>
                  <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                    Dismiss
                  </Button>
                </div>
              </div>
            )}
          </Show>
          <ChooseHandleOnTld
            open={true}
            label={label()}
            tld={selectedTld()}
            tlds={tlds()}
            answer={(tld) => toNameAnswer(quoteAnswers()[tld])}
            renewal={(tld) => quoteAnswers()[tld]?.renewal ?? "0"}
            onLabel={handleLabelInput}
            onTld={setSelectedTld}
            onSubmit={() => void handleClaimSubmit()}
            onClose={() => setTab("handles")}
          />
        </div>
      </Show>

      <Show when={tab() === "handles"}>
        <NamesPage title="Handles" onBack={() => setTab("claim")}>
          <Show when={notice()}>
            {(text) => (
              <div class="member-preview-notice-box" role="status">
                <span>{text()}</span>
                <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                  Dismiss
                </Button>
              </div>
            )}
          </Show>
          <Show when={ownedNames().length === 0}>
            <p class="text-sm text-muted-foreground">No handles yet. Claim a free handle to get started.</p>
          </Show>
          <HandlesList
            names={ownedNames()}
            shown={primaryShown()}
            onShow={(name) => void handleSelectPrimary(name)}
            onRenew={handleRenewClick}
            onAdd={canAddHandle() ? () => setTab("claim") : undefined}
            market={marketHref()}
          />
          <Show when={primary()}>
            <div class="flex items-center gap-3">
              <Button variant="outline" size="sm" disabled={busy()} onClick={() => void handleClearPrimary()}>
                Clear primary
              </Button>
            </div>
          </Show>
          <Show when={received().length > 0}>
            <Group label="Received">
              <Rows label="Received names">
                <For each={received()}>
                  {(item) => (
                    <Row
                      label={item.shownName}
                      detail={item.message}
                      value={item.isChosen ? "Primary" : undefined}
                    />
                  )}
                </For>
              </Rows>
            </Group>
          </Show>
        </NamesPage>
      </Show>

      <Show when={tab() === "site"}>
        {renderNotice()}
        <Show
          when={primary()}
          fallback={
            <NameSiteEmpty
              name={lastShownSiteName()}
              communityName={communityName()}
              communityHref="#claim"
            />
          }
        >
          {(activePrimary) => (
            <NameSite
              name={activePrimary().shownName}
              communityName={communityName()}
              communityHref="#handles"
              bio={activeMemberSummary()?.bio ?? "Member of Harbor Collective."}
              coverSrc={cover}
            >
              <SongPlaybackProvider scopeKey={`preview-site:${activePrimary().shownName}`}>
                <CommunityPostCard
                  titleHref="#handles"
                  nativeNavigation
                  post={{
                    id: "weekly-listening",
                    kind: "text",
                    authorHandle: activePrimary().shownName,
                    title: "Weekly listening thread",
                    body: "What have you had on repeat this week?",
                    publishedAt: hoursAgo(3),
                    readPlayback: async () => {
                      throw new Error("Text posts have no audio.");
                    },
                  }}
                />
              </SongPlaybackProvider>
            </NameSite>
          )}
        </Show>
      </Show>
    </>
  );

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <Show when={!initial.embed}>
        <header class="member-preview-bar" aria-label="Preview controls">
          <div class="member-preview-group" role="group" aria-label="Screen">
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={tab() === "claim" ? "true" : "false"}
              onClick={() => {
                setNotice(null);
                setTab("claim");
              }}
            >
              Claim
            </button>
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={tab() === "handles" ? "true" : "false"}
              onClick={() => {
                setNotice(null);
                setTab("handles");
              }}
            >
              Handles
            </button>
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={tab() === "site" ? "true" : "false"}
              onClick={() => {
                setNotice(null);
                setTab("site");
              }}
            >
              Name site
            </button>
          </div>

          <div class="member-preview-group" role="group" aria-label="Viewport">
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={viewport() === "desktop" ? "true" : "false"}
              onClick={() => setViewport("desktop")}
            >
              Desktop
            </button>
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={viewport() === "mobile" ? "true" : "false"}
              onClick={() => setViewport("mobile")}
            >
              Mobile
            </button>
          </div>

          <div class="member-preview-group" role="group" aria-label="Member">
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={memberId() === "new-member" ? "true" : "false"}
              onClick={() => void handleSwitchMember("new-member")}
            >
              New member
            </button>
            <button
              type="button"
              class="member-preview-pill"
              aria-pressed={memberId() === "existing-member" ? "true" : "false"}
              onClick={() => void handleSwitchMember("existing-member")}
            >
              Existing member
            </button>
            <button
              type="button"
              class="member-preview-pill"
              disabled={busy() || claiming()}
              onClick={handleRefresh}
            >
              Refresh
            </button>
          </div>
        </header>
      </Show>

      <Show
        when={!initial.embed && viewport() === "mobile"}
        fallback={renderSurface()}
      >
        <div class="member-preview-phone-stage">
          <iframe
            class="member-preview-phone-frame"
            title="Mobile preview"
            src={iframeSrc()}
          />
        </div>
      </Show>
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  render(() => <MemberPreviewApp />, root);
}
