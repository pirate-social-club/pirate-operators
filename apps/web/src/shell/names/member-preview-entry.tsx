import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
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
  type TldsResponseDto,
} from "../../../../../packages/community-names/member-preview-adapter.ts";
import { SongPlaybackProvider } from "../player/playback-context.tsx";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { CommunityPostCard } from "../reference/community-post-card.tsx";
import { ChooseHandleOnTld, HandlesList } from "./claim-names.tsx";
import { NameSite, NameSiteEmpty } from "./name-site.tsx";
import { NamesPage } from "./names-parts.tsx";
import cover from "./pictures/cover.svg";
import "./member-preview.css";

type PreviewTab = "claim" | "handles" | "site";
type ViewportMode = "desktop" | "mobile";

const NOTICE_AUTO_CLEAR_MS = 3500;
const EMPTY_SITE_PLACEHOLDER = "yourname.harbor";

class PreviewApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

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

function EmbeddedMemberPreview(props: {
  initialTab: PreviewTab;
  initialMember: PreviewMemberId | null;
}) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab);
  const [session, setSession] = createSignal<PreviewSessionResponse | null>(null);
  const [memberId, setMemberId] = createSignal<PreviewMemberId>(props.initialMember ?? "new-member");
  const [tlds, setTlds] = createSignal<string[]>(["harbor", "lights"]);
  const [holdings, setHoldings] = createSignal<readonly HoldingItemDto[]>([]);
  const [primary, setPrimary] = createSignal<PrimaryHandleResponseDto["primary"]>(null);
  const [selectionRevision, setSelectionRevision] = createSignal<number>(0);
  const [usedFreeTlds, setUsedFreeTlds] = createSignal<Set<string>>(new Set());
  const [label, setLabel] = createSignal("");
  const [selectedTld, setSelectedTld] = createSignal("harbor");
  const [quoteAnswers, setQuoteAnswers] = createSignal<Record<string, PreviewTldQuoteEntry>>({});
  const [claiming, setClaiming] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);

  let quoteSeq = 0;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const hasParentShell = window.parent !== null && window.parent !== window;

  const showNotice = (text: string | null, preferParentShell = false) => {
    if (preferParentShell && hasParentShell) {
      window.parent.postMessage({ type: "member-preview:notice", text }, window.location.origin);
      setNotice(null);
      return;
    }
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    setNotice(text);
    if (text !== null) {
      noticeTimer = setTimeout(() => {
        setNotice(null);
        noticeTimer = undefined;
      }, NOTICE_AUTO_CLEAR_MS);
    }
  };

  const navigateTab = (next: PreviewTab) => {
    setTab(next);
    if (hasParentShell) {
      window.parent.postMessage({ type: "member-preview:tab", tab: next }, window.location.origin);
    }
  };

  const consumeHashNavigation = () => {
    const hash = window.location.hash;
    if (hash === "#claim" || hash === "#handles") {
      showNotice(null);
      navigateTab(hash === "#claim" ? "claim" : "handles");
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  };

  const onDocumentClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.('a[href="#claim"], a[href="#handles"]') as HTMLAnchorElement | null;
    if (!anchor) return;
    event.preventDefault();
    const href = anchor.getAttribute("href");
    showNotice(null);
    navigateTab(href === "#claim" ? "claim" : "handles");
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  };

  const onParentMessage = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    const payload = event.data as { type?: string; tab?: PreviewTab } | null;
    if (
      payload?.type === "member-preview:set-tab" &&
      (payload.tab === "claim" || payload.tab === "handles" || payload.tab === "site")
    ) {
      showNotice(null);
      setTab(payload.tab);
    }
  };
  window.addEventListener("message", onParentMessage);
  window.addEventListener("hashchange", consumeHashNavigation);
  document.addEventListener("click", onDocumentClick);

  onCleanup(() => {
    window.removeEventListener("message", onParentMessage);
    window.removeEventListener("hashchange", consumeHashNavigation);
    document.removeEventListener("click", onDocumentClick);
    if (quoteTimer) clearTimeout(quoteTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
  });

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
      throw new PreviewApiError(
        response.status,
        data.message || data.error || "Something went wrong.",
        data.error,
      );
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
    try {
      const [tldsRes, holdingsRes, primaryRes, mineRes] = await Promise.all([
        apiFetch<TldsResponseDto>("/api/pirate-names/tlds", undefined, active),
        apiFetch<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, active),
        apiFetch<PrimaryHandleResponseDto>("/api/pirate-names/primary", undefined, active),
        apiFetch<MineResponseDto>("/api/pirate-names/mine", undefined, active),
      ]);
      const orderedTlds = tldsRes.tlds.map((entry) => entry.tld);
      if (orderedTlds.length > 0) {
        setTlds(orderedTlds);
        setSelectedTld((cur) => (orderedTlds.includes(cur) ? cur : orderedTlds[0]!));
      }
      setHoldings(holdingsRes.holdings);
      setPrimary(primaryRes.primary);
      setSelectionRevision(primaryRes.selectionRevision);
      setUsedFreeTlds(usedFreeTldsFromMine(mineRes));
      await fetchQuote(label(), active);
    } catch {
      showNotice("Could not refresh right now. Try again.");
    }
  };

  void (async () => {
    try {
      const res = await fetch("/api/preview/session");
      if (res.ok) {
        const data = (await res.json()) as PreviewSessionResponse;
        setSession(data);
        const chosen = props.initialMember ?? data.activeMemberId;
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

  const handleLabelInput = (next: string) => {
    showNotice(null, true);
    setLabel(next.toLowerCase());
  };

  const handleClaimSubmit = async () => {
    if (claiming()) return;
    const targetTld = selectedTld();
    const entry = quoteAnswers()[targetTld];
    if (!entry) return;
    if (entry.kind === "priced") {
      showNotice("Not in this preview yet.", true);
      return;
    }
    if (entry.kind !== "available") return;

    setClaiming(true);
    showNotice(null, true);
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
      navigateTab("handles");
      showNotice(`Claimed ${result.shownName}.`);
    } catch (error) {
      if (error instanceof PreviewApiError && error.status === 409) {
        await refreshMemberState();
      } else {
        showNotice("Could not claim right now. Try again.", true);
      }
    } finally {
      setClaiming(false);
    }
  };

  const handleSelectPrimary = async (shownName: string) => {
    const match = findHoldingByShownName(holdings(), shownName);
    if (!match) return;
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
    } catch {
      showNotice("Could not switch your primary handle. Try again.");
    }
  };

  const handleRenewClick = () => {
    showNotice("Not in this preview yet.");
  };

  const communityName = () => session()?.communityName ?? "Harbor Collective";
  const marketHref = () => session()?.marketHref ?? "https://opensea.io";
  const activeMemberSummary = createMemo(() =>
    session()?.members.find((m) => m.id === memberId()),
  );
  const ownedNames = createMemo(() => holdings().map((item) => mapHoldingToOwnedName(item)));
  const primaryShown = () => primary()?.shownName ?? "";
  const canAddHandle = createMemo(() => tlds().some((tld) => !usedFreeTlds().has(tld)));

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <Show when={tab() === "claim"}>
        <div class="relative min-h-dvh">
          <CommunityPageShell
            community={{ id: "harbor-collective", name: communityName(), posts: [] }}
          />
          <Show when={!hasParentShell ? notice() : null}>
            {(text) => (
              <div
                role="status"
                class="fixed inset-x-0 top-3 z-[80] mx-auto w-[min(420px,calc(100%-32px))] rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground shadow-lg"
              >
                <span>{text()}</span>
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
            onClose={() => navigateTab("handles")}
          />
        </div>
      </Show>

      <Show when={tab() === "handles"}>
        <NamesPage title="Handles" onBack={() => navigateTab("claim")}>
          <Show when={notice()}>
            {(text) => (
              <div class="member-preview-notice-box" role="status">
                <span>{text()}</span>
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
            onAdd={canAddHandle() ? () => navigateTab("claim") : undefined}
            market={marketHref()}
          />
        </NamesPage>
      </Show>

      <Show when={tab() === "site"}>
        <Show
          when={primary()}
          fallback={
            <NameSiteEmpty
              name={EMPTY_SITE_PLACEHOLDER}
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
    </div>
  );
}

function PreviewShell(props: { initialTab: PreviewTab; initialMember: PreviewMemberId | null }) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab);
  const [frameBootTab, setFrameBootTab] = createSignal<PreviewTab>(props.initialTab);
  const [viewport, setViewport] = createSignal<ViewportMode>("desktop");
  const [memberId, setMemberId] = createSignal<PreviewMemberId>(props.initialMember ?? "new-member");
  const [refreshTick, setRefreshTick] = createSignal(0);
  const [shellNotice, setShellNotice] = createSignal<string | null>(null);
  let desktopFrame: HTMLIFrameElement | undefined;
  let mobileFrame: HTMLIFrameElement | undefined;
  let shellNoticeTimer: ReturnType<typeof setTimeout> | undefined;

  const showShellNotice = (text: string | null) => {
    if (shellNoticeTimer) {
      clearTimeout(shellNoticeTimer);
      shellNoticeTimer = undefined;
    }
    setShellNotice(text);
    if (text !== null) {
      shellNoticeTimer = setTimeout(() => {
        setShellNotice(null);
        shellNoticeTimer = undefined;
      }, NOTICE_AUTO_CLEAR_MS);
    }
  };

  void (async () => {
    if (props.initialMember) return;
    try {
      const res = await fetch("/api/preview/session");
      if (res.ok) {
        const data = (await res.json()) as PreviewSessionResponse;
        setMemberId(data.activeMemberId);
      }
    } catch {}
  })();

  const onMessage = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    const payload = event.data as { type?: string; tab?: PreviewTab; text?: string | null } | null;
    if (
      payload?.type === "member-preview:tab" &&
      (payload.tab === "claim" || payload.tab === "handles" || payload.tab === "site")
    ) {
      setTab(payload.tab);
      return;
    }
    if (payload?.type === "member-preview:notice") {
      showShellNotice(typeof payload.text === "string" ? payload.text : null);
    }
  };
  window.addEventListener("message", onMessage);
  onCleanup(() => {
    window.removeEventListener("message", onMessage);
    if (shellNoticeTimer) clearTimeout(shellNoticeTimer);
  });

  const selectTab = (next: PreviewTab) => {
    showShellNotice(null);
    setTab(next);
    const frame = viewport() === "mobile" ? mobileFrame : desktopFrame;
    if (frame?.contentWindow) {
      frame.contentWindow.postMessage(
        { type: "member-preview:set-tab", tab: next },
        window.location.origin,
      );
    } else {
      setFrameBootTab(next);
    }
  };

  const selectViewport = (next: ViewportMode) => {
    if (next === viewport()) return;
    showShellNotice(null);
    setFrameBootTab(tab());
    setViewport(next);
  };

  const handleSwitchMember = async (nextId: PreviewMemberId) => {
    if (nextId === memberId()) return;
    showShellNotice(null);
    setFrameBootTab(tab());
    setMemberId(nextId);
    try {
      await fetch("/api/preview/member", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ memberId: nextId }),
      });
    } catch {}
  };

  const handleRefresh = () => {
    showShellNotice(null);
    setFrameBootTab(tab());
    setRefreshTick((n) => n + 1);
  };

  const iframeSrc = createMemo(
    () =>
      `/?embed=1&tab=${encodeURIComponent(frameBootTab())}&member=${encodeURIComponent(memberId())}&r=${refreshTick()}`,
  );

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <header class="member-preview-bar" aria-label="Preview controls">
        <div class="member-preview-group" role="group" aria-label="Screen">
          <button
            type="button"
            class="member-preview-pill"
            aria-pressed={tab() === "claim" ? "true" : "false"}
            onClick={() => selectTab("claim")}
          >
            Claim
          </button>
          <button
            type="button"
            class="member-preview-pill"
            aria-pressed={tab() === "handles" ? "true" : "false"}
            onClick={() => selectTab("handles")}
          >
            Handles
          </button>
          <button
            type="button"
            class="member-preview-pill"
            aria-pressed={tab() === "site" ? "true" : "false"}
            onClick={() => selectTab("site")}
          >
            Name site
          </button>
        </div>

        <div class="member-preview-group" role="group" aria-label="Viewport">
          <button
            type="button"
            class="member-preview-pill"
            aria-pressed={viewport() === "desktop" ? "true" : "false"}
            onClick={() => selectViewport("desktop")}
          >
            Desktop
          </button>
          <button
            type="button"
            class="member-preview-pill"
            aria-pressed={viewport() === "mobile" ? "true" : "false"}
            onClick={() => selectViewport("mobile")}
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
            onClick={handleRefresh}
          >
            Refresh
          </button>
        </div>
      </header>

      <Show when={shellNotice()}>
        {(text) => (
          <div class="member-preview-shell-notice" role="status">
            <span>{text()}</span>
          </div>
        )}
      </Show>

      <Show
        when={viewport() === "mobile"}
        fallback={
          <iframe
            ref={desktopFrame}
            class="member-preview-desktop-frame"
            title="Desktop preview"
            src={iframeSrc()}
          />
        }
      >
        <div class="member-preview-phone-stage">
          <iframe
            ref={mobileFrame}
            class="member-preview-phone-frame"
            title="Mobile preview"
            src={iframeSrc()}
          />
        </div>
      </Show>
    </div>
  );
}

function MemberPreviewApp() {
  const initial = parseInitialParams();
  return (
    <Show
      when={initial.embed}
      fallback={<PreviewShell initialTab={initial.tab} initialMember={initial.member} />}
    >
      <EmbeddedMemberPreview initialTab={initial.tab} initialMember={initial.member} />
    </Show>
  );
}

const root = document.getElementById("root");
if (root) {
  render(() => <MemberPreviewApp />, root);
}
