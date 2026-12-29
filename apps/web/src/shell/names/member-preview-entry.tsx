import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { render } from "@solidjs/web";
import {
  buildClaimRequestBody,
  buildRenewChoices,
  classifyHoldingsSettlement,
  completeSettledPayment,
  findHoldingByShownName,
  formatUsdWorth,
  formatUtcDay,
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
  type PreviewRenewChoice,
  type PreviewSessionResponse,
  type PreviewTldQuoteEntry,
  type PreviewWalletResponse,
  type PrimaryHandleResponseDto,
  type TldsResponseDto,
} from "../../../../../packages/community-names/member-preview-adapter.ts";
import { SongPlaybackProvider } from "../player/playback-context.tsx";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { CommunityPostCard } from "../reference/community-post-card.tsx";
import { ChooseHandleOnTld, HandlesList, RenewName } from "./claim-names.tsx";
import { BuyName, BuyingSheet } from "./name-store.tsx";
import { NameSite, NameSiteEmpty } from "./name-site.tsx";
import { dollars } from "./names-model.ts";
import { NamesPage } from "./names-parts.tsx";
import cover from "./pictures/cover.svg";
import usdmIcon from "./pictures/usdm.svg";
import "./member-preview.css";

type BuyDraft = { tld: string; label: string; name: string; price: string; priceAtomic: string; renewal: string; annualRenewalPriceAtomic: string; expires: string };
type RenewDraft = { tld: string; label: string; name: string; expectedExpiry: string; choices: readonly PreviewRenewChoice[] };
type PendingPayment = {
  instanceId: string; action: "buy" | "renew"; quoteId: string; txHash: string | null;
  tld: string; label: string; name: string; years: number; yearSeconds?: number;
  expectedExpiry?: string; selectionRevision?: number; buyDraft?: BuyDraft; choices?: readonly PreviewRenewChoice[];
};
type PaymentApiPayload = { status?: string; error?: string; quoteId?: string; tld?: string; label?: string; totalCost?: string; annualRenewalPrice?: string; expectedExpiry?: string; call?: { to: string; data: string; value?: string } };

const DEFINITE_FAIL_CODES = new Set([
  "name_unavailable", "name_reserved", "insufficient_funds", "transaction_reverted", "deadline_expired",
  "not_renewable", "term_too_long", "sales_unavailable", "holder_changed", "record_version_changed", "enrollment_changed",
]);
const pendingKey = (id: PreviewMemberId) => `pirate-member-preview-pending:${id}`;
const loadPending = (id: PreviewMemberId): PendingPayment | null => {
  try { const raw = window.localStorage.getItem(pendingKey(id)); return raw ? (JSON.parse(raw) as PendingPayment) : null; } catch { return null; }
};
const savePending = (id: PreviewMemberId, value: PendingPayment | null) => {
  try { if (value) window.localStorage.setItem(pendingKey(id), JSON.stringify(value)); else window.localStorage.removeItem(pendingKey(id)); } catch {}
};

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
  const [quotedRawLabel, setQuotedRawLabel] = createSignal("");
  const [quotedAsciiLabel, setQuotedAsciiLabel] = createSignal("");
  const [selectedTld, setSelectedTld] = createSignal("harbor");
  const [quoteAnswers, setQuoteAnswers] = createSignal<Record<string, PreviewTldQuoteEntry>>({});
  const [walletInfo, setWalletInfo] = createSignal<PreviewWalletResponse | null>(null);
  const [claiming, setClaiming] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [buyDraft, setBuyDraft] = createSignal<BuyDraft | null>(null);
  const [buyingPhase, setBuyingPhase] = createSignal<"waiting" | "done" | "late" | "failed" | null>(null);
  const [buyingName, setBuyingName] = createSignal("");
  const [renewDraft, setRenewDraft] = createSignal<RenewDraft | null>(null);
  const [renewPhase, setRenewPhase] = createSignal<"waiting" | "done" | "failed" | undefined>(undefined);
  const [lastRenewYears, setLastRenewYears] = createSignal(1);

  let quoteSeq = 0;
  let loopToken = 0;
  let quoteTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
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
    if (resumeTimer) clearTimeout(resumeTimer);
    loopToken++;
    disposed = true;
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
      setQuotedRawLabel(data.label.trim().toLowerCase());
      setQuotedAsciiLabel(data.normalizedLabel);
      setQuoteAnswers(data.answers);
      setSelectedTld((current) => pickPreferredTld(data.tlds, current, data.answers));
    } catch {
      if (seq !== quoteSeq) return;
    }
  };

  const refreshMemberState = async (overrideMember?: PreviewMemberId): Promise<boolean> => {
    const active = overrideMember ?? memberId();
    try {
      const [tldsRes, holdingsRes, primaryRes, mineRes, walletRes] = await Promise.all([
        apiFetch<TldsResponseDto>("/api/pirate-names/tlds", undefined, active),
        apiFetch<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, active),
        apiFetch<PrimaryHandleResponseDto>("/api/pirate-names/primary", undefined, active),
        apiFetch<MineResponseDto>("/api/pirate-names/mine", undefined, active),
        apiFetch<PreviewWalletResponse>("/api/preview/wallet", undefined, active),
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
      setWalletInfo(walletRes);
      await fetchQuote(label(), active);
      return true;
    } catch {
      showNotice("Could not refresh right now. Try again.");
      return false;
    }
  };

  const restorePending = (active: PreviewMemberId, serverInstanceId: string) => {
    const p = loadPending(active);
    if (!p) return;
    if (p.instanceId !== serverInstanceId) return savePending(active, null);
    if (resumeTimer) clearTimeout(resumeTimer);
    const token = ++loopToken;
    if (p.action === "buy") {
      if (p.buyDraft) setBuyDraft(p.buyDraft);
      setTab("claim"); setBuyingName(p.name); setBuyingPhase("waiting");
    } else {
      const list = p.choices ?? [];
      const ordered = [...list.filter((c) => c.years === p.years), ...list.filter((c) => c.years !== p.years)];
      setRenewDraft({ tld: p.tld, label: p.label, name: p.name, expectedExpiry: p.expectedExpiry ?? "", choices: ordered });
      setLastRenewYears(p.years); setRenewPhase("waiting");
    }
    void runResumeLoop(p, active, token);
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
        restorePending(chosen, data.instanceId);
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
    setQuotedRawLabel("");
    setQuotedAsciiLabel("");
    setQuoteAnswers({});
    setLabel(next.toLowerCase());
  };

  const openBuyScreen = (targetTld: string, entry: PreviewTldQuoteEntry, asciiLabel = quotedAsciiLabel()) => {
    const w = walletInfo();
    setBuyDraft({
      tld: targetTld, label: asciiLabel, name: entry.shownName ?? `${asciiLabel}.${targetTld}`,
      price: entry.price ?? "0", priceAtomic: entry.priceAtomic ?? "0",
      renewal: entry.renewal, annualRenewalPriceAtomic: entry.annualRenewalPriceAtomic ?? "0",
      expires: formatUtcDay((w?.chainNowSec ?? Math.floor(Date.now() / 1000)) + (w?.yearSeconds ?? 365 * 86_400)),
    });
  };

  const handleTermsChanged = async (action: "buy" | "renew", active = memberId()) => {
    savePending(active, null);
    await refreshMemberState(active);
    if (action === "buy") {
      setBuyingPhase(null);
      const cur = buyDraft();
      if (cur) { await fetchQuote(cur.label, active); const u = quoteAnswers()[cur.tld]; if (u?.kind === "priced") openBuyScreen(cur.tld, u, cur.label); else setBuyDraft(null); }
      showNotice("The price changed. Check the new price and press Buy again.");
    } else {
      setRenewPhase(undefined);
      const cur = renewDraft();
      if (cur) handleRenewClick(cur.name);
      showNotice("The price or date changed. Check the update and press Renew again.");
    }
  };

  const setPaymentFailed = (action: "buy" | "renew", code?: string) =>
    action === "buy" ? setBuyingPhase(code === "name_unavailable" ? "late" : "failed") : setRenewPhase("failed");

  const finishSettled = async (active: PreviewMemberId, pending: PendingPayment, token: number) => {
    const outcome = await completeSettledPayment({
      isBuy: pending.action === "buy",
      refresh: () => refreshMemberState(active),
      isConflict: (err) => err instanceof PreviewApiError && err.status === 409,
      setPrimary: async () => {
        const match = findHoldingByShownName(holdings(), pending.name);
        if (!match) return;
        await apiFetch<PrimaryHandleResponseDto>("/api/pirate-names/primary", {
          method: "PUT", body: JSON.stringify({ tld: match.tld, label: match.label, expectedSelectionRevision: pending.selectionRevision ?? 0 }),
        }, active);
      },
    });
    if (disposed || token !== loopToken) return;
    if (outcome === "retry") { resumeTimer = setTimeout(() => void runResumeLoop(pending, active, token), 1200); return; }
    savePending(active, null);
    if (pending.action === "buy") setBuyingPhase("done"); else setRenewPhase("done");
  };

  const syncAndCheckSettled = async (active: PreviewMemberId, pending: PendingPayment) => {
    try {
      const res = await apiFetch<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, active);
      return classifyHoldingsSettlement(res, pending);
    } catch { return "unknown" as const; }
  };

  const runResumeLoop = async (initial: PendingPayment, active: PreviewMemberId, token: number) => {
    let pending = initial;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (disposed || token !== loopToken) return;
      try {
        const res = await apiFetch<PaymentApiPayload>("/api/pirate-names/member/payments/resume", { method: "POST", body: JSON.stringify({ quoteId: pending.quoteId, ...(pending.txHash ? { transactionHash: pending.txHash } : {}) }) }, active);
        if (disposed || token !== loopToken) return;
        if (res.status === "settled") return await finishSettled(active, pending, token);
        if (res.status === "ready" && res.call) {
          pending = { ...pending, txHash: null }; savePending(active, pending);
          try {
            const signed = await apiFetch<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) }, active);
            pending = { ...pending, txHash: signed.transactionHash }; savePending(active, pending);
            continue;
          } catch { resumeTimer = setTimeout(() => void runResumeLoop(pending, active, token), 1200); return; }
        }
        resumeTimer = setTimeout(() => void runResumeLoop(pending, active, token), 1200); return;
      } catch (err) {
        if (disposed || token !== loopToken) return;
        if (err instanceof PreviewApiError) {
          if (err.status === 404 && err.code === "quote_not_found") {
            savePending(active, null);
            if (pending.action === "buy") setBuyingPhase(null); else setRenewPhase(undefined);
            await refreshMemberState(active); return;
          }
          if (err.status === 409 && err.code === "transaction_mismatch" && pending.txHash !== null) {
            pending = { ...pending, txHash: null }; savePending(active, pending); continue;
          }
          if (err.status === 409 && (err.code === "terms_changed" || (err.code && DEFINITE_FAIL_CODES.has(err.code)))) {
            const verdict = await syncAndCheckSettled(active, pending);
            if (disposed || token !== loopToken) return;
            if (verdict === "settled") return await finishSettled(active, pending, token);
            if (verdict === "unknown") { resumeTimer = setTimeout(() => void runResumeLoop(pending, active, token), 1200); return; }
            if (err.code === "terms_changed") return await handleTermsChanged(pending.action, active);
            savePending(active, null); await refreshMemberState(active); setPaymentFailed(pending.action, err.code); return;
          }
        }
        resumeTimer = setTimeout(() => void runResumeLoop(pending, active, token), 1200); return;
      }
    }
  };

  const startPayment = async (opts: { action: "buy" | "renew"; tld: string; label: string; name: string; years: number; expectedCostAtomic: string; expectedRenewalAtomic?: string; expectedExpiry?: string; buyDraft?: BuyDraft; choices?: readonly PreviewRenewChoice[] }) => {
    const w = walletInfo(); const active = memberId();
    if (!w) return;
    if (resumeTimer) clearTimeout(resumeTimer);
    const token = ++loopToken; const rev = selectionRevision();
    if (opts.action === "buy") { setBuyingName(opts.name); setBuyingPhase("waiting"); }
    else { setLastRenewYears(opts.years); setRenewPhase("waiting"); }
    let res: PaymentApiPayload | null = null;
    try {
      for (let i = 0; i < 3; i++) {
        res = await apiFetch<PaymentApiPayload>("/api/pirate-names/member/payments/quote", {
          method: "POST", body: JSON.stringify({ action: opts.action, tld: opts.tld, label: opts.label, years: opts.years, signerWallet: w.wallet, ...(opts.action === "buy" ? { choice: { mode: "select_after_confirm", selectionRevision: rev } } : {}) }),
        }, active);
        if (res.status !== "waiting") break;
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (err) {
      if (disposed || token !== loopToken) return;
      if (err instanceof PreviewApiError && err.status === 409) {
        if (err.code === "terms_changed" || err.code === "insufficient_funds") return await handleTermsChanged(opts.action, active);
        if (err.code && DEFINITE_FAIL_CODES.has(err.code)) return setPaymentFailed(opts.action, err.code);
      }
      if (opts.action === "buy") setBuyingPhase(null); else setRenewPhase(undefined);
      showNotice("Still checking. Try again in a moment."); return;
    }
    if (disposed || token !== loopToken) return;
    if (!res?.quoteId || !res.call) {
      if (opts.action === "buy") setBuyingPhase(null); else setRenewPhase(undefined);
      showNotice("Still checking. Try again in a moment."); return;
    }
    const drifted = res.tld !== opts.tld || res.label !== opts.label || res.totalCost !== opts.expectedCostAtomic ||
      (opts.expectedRenewalAtomic !== undefined && res.annualRenewalPrice !== opts.expectedRenewalAtomic) ||
      (opts.expectedExpiry !== undefined && res.expectedExpiry !== opts.expectedExpiry);
    if (drifted) return await handleTermsChanged(opts.action, active);
    let pending: PendingPayment = { instanceId: session()?.instanceId ?? "", action: opts.action, quoteId: res.quoteId, txHash: null, tld: opts.tld, label: opts.label, name: opts.name, years: opts.years, yearSeconds: w.yearSeconds, expectedExpiry: opts.expectedExpiry, selectionRevision: rev, buyDraft: opts.buyDraft, choices: opts.choices };
    savePending(active, pending);
    try {
      const signed = await apiFetch<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) }, active);
      pending = { ...pending, txHash: signed.transactionHash }; savePending(active, pending);
    } catch {}
    await runResumeLoop(pending, active, token);
  };

  const startBuy = () => {
    const draft = buyDraft();
    if (draft) void startPayment({ action: "buy", tld: draft.tld, label: draft.label, name: draft.name, years: 1, expectedCostAtomic: draft.priceAtomic, expectedRenewalAtomic: draft.annualRenewalPriceAtomic, buyDraft: draft });
  };

  const startRenew = (years: number) => {
    const draft = renewDraft(); const chosen = draft?.choices.find((c) => c.years === years);
    if (draft && chosen?.enough) void startPayment({ action: "renew", tld: draft.tld, label: draft.label, name: draft.name, years, expectedCostAtomic: chosen.priceAtomic, expectedExpiry: draft.expectedExpiry, choices: draft.choices });
  };

  const handleClaimSubmit = async () => {
    if (claiming()) return;
    const raw = label().trim().toLowerCase();
    const ascii = quotedAsciiLabel();
    if (!raw || !ascii || raw !== quotedRawLabel()) return;
    const targetTld = selectedTld();
    const entry = quoteAnswers()[targetTld];
    if (!entry) return;
    if (entry.kind === "priced") {
      openBuyScreen(targetTld, entry, ascii);
      return;
    }
    if (entry.kind !== "available") return;

    setClaiming(true);
    showNotice(null, true);
    try {
      const body = buildClaimRequestBody({
        tld: targetTld,
        label: ascii,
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

  const handleRenewClick = (shownName: string) => {
    const match = findHoldingByShownName(holdings(), shownName);
    const w = walletInfo();
    if (!match || !w) return;
    const annual = w.renewalPrices[match.shownName] ?? "0";
    setRenewPhase(undefined);
    setRenewDraft({
      tld: match.tld,
      label: match.label,
      name: match.shownName,
      expectedExpiry: match.expiresAt,
      choices: buildRenewChoices({
        currentExpirySec: Number(match.expiresAt),
        yearSeconds: w.yearSeconds,
        annualRenewalPriceAtomic: annual,
        balanceAtomic: w.balanceAtomic,
      }),
    });
  };

  const communityName = () => session()?.communityName ?? "Harbor Collective";
  const marketHref = () => session()?.marketHref ?? "https://opensea.io";
  const activeMemberSummary = createMemo(() =>
    session()?.members.find((m) => m.id === memberId()),
  );
  const ownedNames = createMemo(() =>
    holdings().map((item) => mapHoldingToOwnedName(item, walletInfo()?.chainNowSec)),
  );
  const primaryShown = () => primary()?.shownName ?? "";
  const canAddHandle = createMemo(() => tlds().some((tld) => !usedFreeTlds().has(tld)));

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <Show when={tab() === "claim" && !buyDraft()}>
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

      <Show when={tab() === "claim" && buyDraft()}>
        {(draft) => (
          <NamesPage title={draft().name} onBack={() => setBuyDraft(null)}>
            <Show when={notice()}>
              {(text) => <div class="member-preview-notice-box" role="status"><span>{text()}</span></div>}
            </Show>
            <BuyName
              facts={[["Expires", draft().expires], ["Renewal", draft().renewal === "0" ? "Free" : `${dollars(draft().renewal)} per year`]]}
              tokens={[{
                symbol: "$USDm", amount: draft().price, worth: formatUsdWorth(draft().priceAtomic),
                enough: BigInt(walletInfo()?.balanceAtomic ?? "0") >= BigInt(draft().priceAtomic),
                icon: <img src={usdmIcon} alt="" class="size-full" />,
              }]}
              chosen="$USDm"
              onChoose={() => {}}
              onBuy={startBuy}
            />
          </NamesPage>
        )}
      </Show>

      <Show when={buyingPhase()}>
        {(phase) => (
          <BuyingSheet
            open={true} name={buyingName()} phase={phase()} onRetry={startBuy}
            onClose={() => {
              const wasDone = phase() === "done";
              setBuyingPhase(null);
              if (wasDone) { setBuyDraft(null); setLabel(""); navigateTab("handles"); }
            }}
          />
        )}
      </Show>

      <Show when={renewDraft()}>
        {(draft) => (
          <RenewName
            open={true} name={draft().name} choices={draft().choices} phase={renewPhase()}
            onRetry={() => startRenew(lastRenewYears())} onRenew={startRenew}
            onClose={() => { setRenewDraft(null); setRenewPhase(undefined); }}
          />
        )}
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
