import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { render } from "@solidjs/web";
import {
  ceilCentsAtomic, classifyAuctionBuySettlement, endedStatusLabel, findHoldingByShownName, formatAuctionTimeLeft,
  formatCents, formatUsdmAtomic, formatUtcDay, mapHoldingToOwnedName, parseUsdToAtomic, type AuctionLotView,
  type AuctionPreviewSession, type AuctionPreviewState, type CheckLabelResponse, type HoldingItemDto,
  type HoldingsResponseDto, type PreviewRoleId, type PrimaryHandleResponseDto,
} from "../../../../../packages/community-names/auction-preview-adapter.ts";
import { HandlesList } from "./claim-names.tsx";
import { AuctionList, BuyingSheet, NameAuction, NamesForSale, NewAuction, type NewAuctionTerms } from "./name-store.tsx";
import { dollars } from "./names-model.ts";
import { NamesPage } from "./names-parts.tsx";
import "./member-preview.css";

type PreviewTab = "sale" | "handles" | "auctions";
type BuyPhase = "waiting" | "done" | "late" | "failed";
type PendingBuy = { instanceId: string; intentId: string; txHash: string | null; lotId: string; expectedLotHash: string; name: string };
type ApiPayload = { status?: string; intentId?: string; paidNothing?: boolean; error?: string; call?: { to: string; data: string; value?: string } };
class PreviewApiError extends Error { readonly status: number; readonly code?: string; constructor(s: number, c?: string) { super(c ?? "error"); this.status = s; this.code = c; } }

const pKey = (r: PreviewRoleId) => `pirate-auction-preview-pending:${r}`;
const loadPending = (r: PreviewRoleId): PendingBuy | null => { try { const v = window.localStorage.getItem(pKey(r)); return v ? (JSON.parse(v) as PendingBuy) : null; } catch { return null; } };
const savePending = (r: PreviewRoleId, v: PendingBuy | null) => { try { if (v) window.localStorage.setItem(pKey(r), JSON.stringify(v)); else window.localStorage.removeItem(pKey(r)); } catch {} };

function EmbeddedAuctionPreview(props: { initialTab: PreviewTab; initialRole: PreviewRoleId | null }) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab), [role, setRole] = createSignal<PreviewRoleId>(props.initialRole ?? "member");
  const [session, setSession] = createSignal<AuctionPreviewSession | null>(null), [state, setState] = createSignal<AuctionPreviewState | null>(null);
  const [holdings, setHoldings] = createSignal<readonly HoldingItemDto[]>([]), [primary, setPrimary] = createSignal<PrimaryHandleResponseDto["primary"]>(null);
  const [rev, setRev] = createSignal(0), [openedId, setOpenedId] = createSignal<string | null>(null), [creating, setCreating] = createSignal(false);
  const [newTld, setNewTld] = createSignal("harbor"), [newLabel, setNewLabel] = createSignal(""), [problem, setProblem] = createSignal<string | undefined>(undefined);
  const [checkedKey, setCheckedKey] = createSignal<string | null>(null), [buyingPhase, setBuyingPhase] = createSignal<BuyPhase | null>(null);
  const [buyingName, setBuyingName] = createSignal(""), [notice, setNotice] = createSignal<string | null>(null);
  let loopToken = 0, checkSeq = 0, disposed = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined, checkTimer: ReturnType<typeof setTimeout> | undefined;

  const navigateTab = (next: PreviewTab) => { setTab(next); setOpenedId(null); setCreating(false); setNotice(null); if (window.parent && window.parent !== window) window.parent.postMessage({ type: "auction-preview:tab", tab: next }, window.location.origin); };
  const onMsg = (e: MessageEvent) => { const d = e.data as { type?: string; tab?: PreviewTab } | null; if (e.origin === window.location.origin && d?.type === "auction-preview:set-tab" && d.tab) { setTab(d.tab); setOpenedId(null); setCreating(false); setNotice(null); } };
  window.addEventListener("message", onMsg);
  onCleanup(() => { window.removeEventListener("message", onMsg); if (resumeTimer) clearTimeout(resumeTimer); if (checkTimer) clearTimeout(checkTimer); loopToken++; disposed = true; });

  const api = async <T,>(path: string, init?: RequestInit, asRole?: PreviewRoleId): Promise<T> => {
    const h = new Headers(init?.headers); h.set("x-preview-role", asRole ?? role());
    if (init?.body && !h.has("content-type")) h.set("content-type", "application/json");
    const res = await fetch(path, { ...init, headers: h }), data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new PreviewApiError(res.status, data.error);
    return data;
  };
  const refresh = async (a = role()): Promise<boolean> => {
    try {
      const [st, hRes, pRes] = await Promise.all([api<AuctionPreviewState>("/api/preview/state", undefined, a), api<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, a), api<PrimaryHandleResponseDto>("/api/pirate-names/primary", undefined, a)]);
      setState(st); setHoldings(hRes.holdings); setPrimary(pRes.primary); setRev(pRes.selectionRevision); return true;
    } catch { return false; }
  };

  const runResume = async (initial: PendingBuy, active: PreviewRoleId, token: number) => {
    let p = initial;
    for (let i = 0; i < 8; i++) {
      if (disposed || token !== loopToken) return;
      try {
        const res = await api<ApiPayload>("/api/pirate-names/auctions/resume", { method: "POST", body: JSON.stringify({ intentId: p.intentId, ...(p.txHash ? { transactionHash: p.txHash } : {}) }) }, active);
        if (disposed || token !== loopToken) return;
        if (res.status === "settled") { if (!(await refresh(active))) { resumeTimer = setTimeout(() => void runResume(p, active, token), 1000); return; } savePending(active, null); setBuyingPhase("done"); return; }
        if (res.status === "ready" && res.call) {
          p = { ...p, txHash: null }; savePending(active, p);
          try { const s = await api<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) }, active); p = { ...p, txHash: s.transactionHash }; savePending(active, p); continue; }
          catch { resumeTimer = setTimeout(() => void runResume(p, active, token), 1000); return; }
        }
        if ((res.status === "late" || res.status === "failed") && res.paidNothing === true) {
          const verdict = await api<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, active).then((h) => classifyAuctionBuySettlement(h, p.name), () => "unknown" as const);
          if (disposed || token !== loopToken) return;
          if (verdict === "settled") { await refresh(active); savePending(active, null); setBuyingPhase("done"); return; }
          if (verdict === "unknown") { resumeTimer = setTimeout(() => void runResume(p, active, token), 1000); return; }
          savePending(active, null); await refresh(active); setBuyingPhase(res.status === "late" ? "late" : "failed"); return;
        }
        resumeTimer = setTimeout(() => void runResume(p, active, token), 1000); return;
      } catch (err) {
        if (disposed || token !== loopToken) return;
        if (err instanceof PreviewApiError && err.status === 404 && err.code === "intent_not_found") { savePending(active, null); setBuyingPhase(null); await refresh(active); return; }
        if (err instanceof PreviewApiError && err.status === 409 && err.code === "transaction_mismatch" && p.txHash !== null) { p = { ...p, txHash: null }; savePending(active, p); continue; }
        resumeTimer = setTimeout(() => void runResume(p, active, token), 1000); return;
      }
    }
  };

  void (async () => {
    try {
      const s = (await (await fetch("/api/preview/session")).json()) as AuctionPreviewSession;
      setSession(s); const a = props.initialRole ?? s.activeRoleId; setRole(a); await refresh(a);
      const p = loadPending(a);
      if (p) { if (p.instanceId !== s.instanceId) savePending(a, null); else { setBuyingName(p.name); setBuyingPhase("waiting"); void runResume(p, a, ++loopToken); } }
    } catch { await refresh(role()); }
  })();

  createEffect(() => [creating(), newTld(), newLabel()] as const, ([isCreating, tld, raw]) => {
    if (!isCreating) return;
    const key = `${tld}:${raw.trim().toLowerCase()}`;
    setCheckedKey(null);
    if (!raw.trim()) { setProblem(undefined); return; }
    const seq = ++checkSeq;
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { void api<CheckLabelResponse>(`/api/preview/check-label?tld=${encodeURIComponent(tld)}&label=${encodeURIComponent(raw)}`).then((r) => { if (seq === checkSeq) { setProblem(r.problem ?? undefined); setCheckedKey(r.problem ? null : key); } }).catch(() => {}); }, 80);
  });

  const startBuy = async (lot: AuctionLotView) => {
    const st = state(), a = role();
    if (!st || !lot.currentPrice) return;
    if (resumeTimer) clearTimeout(resumeTimer);
    const token = ++loopToken; setBuyingName(lot.name); setBuyingPhase("waiting");
    try {
      let res: ApiPayload | null = null;
      for (let i = 0; i < 3; i++) {
        res = await api<ApiPayload>(`/api/pirate-names/member/auctions/${lot.lotId}/buy`, { method: "POST", body: JSON.stringify({ enrollmentEpoch: lot.enrollmentEpoch, expectedLotHash: lot.lotHash, maxPrice: ceilCentsAtomic(lot.currentPrice).toString(), maxRenewalPrice: lot.maxRenewalPrice, maxRoyaltyBps: lot.maxRoyaltyBps, deadline: st.chainNowSec + 600 }) }, a);
        if (res.status !== "waiting") break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (disposed || token !== loopToken) return;
      if (!res?.intentId || !res.call) { setBuyingPhase(null); return; }
      let p: PendingBuy = { instanceId: session()?.instanceId ?? "", intentId: res.intentId, txHash: null, lotId: lot.lotId, expectedLotHash: lot.lotHash, name: lot.name };
      savePending(a, p);
      try { const s = await api<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) }, a); p = { ...p, txHash: s.transactionHash }; savePending(a, p); } catch {}
      await runResume(p, a, token);
    } catch { if (!disposed && token === loopToken) { await refresh(a); setBuyingPhase(null); setNotice("Price or availability changed. Try again."); } }
  };

  const cancelAuction = async (lot: AuctionLotView) => {
    try {
      const res = await api<ApiPayload>(`/api/pirate-names/operator/tlds/${encodeURIComponent(lot.tld)}/auctions/${lot.lotId}/cancel`, { method: "POST", body: JSON.stringify({ enrollmentEpoch: lot.enrollmentEpoch, expectedLotHash: lot.lotHash }) });
      if (!res.intentId || !res.call) return;
      const s = await api<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) });
      await api<ApiPayload>("/api/pirate-names/auctions/resume", { method: "POST", body: JSON.stringify({ intentId: res.intentId, transactionHash: s.transactionHash }) });
      await refresh();
    } catch { setNotice("Could not cancel right now."); }
  };

  const startNewAuction = async (terms: NewAuctionTerms) => {
    const tld = newTld(), raw = terms.label.trim().toLowerCase(), st = state();
    const startPrice = parseUsdToAtomic(terms.start), floorPrice = parseUsdToAtomic(terms.lowest ?? terms.start), days = Number(terms.days);
    if (!st || checkedKey() !== `${tld}:${raw}` || !startPrice || !floorPrice || !Number.isFinite(days) || days <= 0) return;
    try {
      const prep = await api<{ tld: string; label: string; annualRenewalPrice: string; royaltyBps: number; enrollmentEpoch: number }>("/api/preview/prepare-auction-label", { method: "POST", body: JSON.stringify({ tld, label: raw }) });
      const res = await api<ApiPayload>(`/api/pirate-names/operator/tlds/${encodeURIComponent(prep.tld)}/auctions/create`, { method: "POST", body: JSON.stringify({ enrollmentEpoch: prep.enrollmentEpoch, label: prep.label, years: 1, startPrice: startPrice.toString(), floorPrice: floorPrice.toString(), startTime: st.chainNowSec, endTime: st.chainNowSec + Math.round(days * 86_400), maxRenewalPrice: prep.annualRenewalPrice, maxRoyaltyBps: prep.royaltyBps }) });
      if (!res.intentId || !res.call) return;
      const s = await api<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify(res.call) });
      await api<ApiPayload>("/api/pirate-names/auctions/resume", { method: "POST", body: JSON.stringify({ intentId: res.intentId, transactionHash: s.transactionHash }) });
      setCreating(false); setNewLabel(""); await refresh();
    } catch { setNotice("Could not start auction. Check the name and prices."); }
  };

  const lots = () => state()?.lots ?? [], openLots = createMemo(() => lots().filter((l) => l.lotState === "active"));
  const opened = createMemo(() => lots().find((l) => l.lotId === openedId()) ?? null);
  const owned = createMemo(() => holdings().map((h) => mapHoldingToOwnedName(h, state()?.chainNowSec)));
  const renewLine = (l: AuctionLotView) => (l.annualRenewalPrice === "0" ? "Free" : `${dollars(formatUsdmAtomic(l.annualRenewalPrice))} per year`);
  const listRow = (l: AuctionLotView) => ({ name: l.name, price: l.lotState === "active" && l.currentPrice ? formatCents(l.currentPrice) : endedStatusLabel(l.lotState), detail: l.lotState === "active" ? formatAuctionTimeLeft(l.endTime, state()?.chainNowSec ?? l.startTime) : formatUtcDay(l.endTime) });
  const openByName = (name: string) => { const m = lots().find((l) => l.name === name); if (m) setOpenedId(m.lotId); };

  const auctionView = (l: AuctionLotView) => {
    const st = state(), isMod = role() === "moderator", active = l.lotState === "active" && l.currentPrice !== null;
    const won = l.lotState === "sold" && l.actualBuyer?.toLowerCase() === st?.wallet.toLowerCase();
    const enough = active && BigInt(st?.balanceAtomic ?? "0") >= ceilCentsAtomic(l.currentPrice!);
    const result = !active ? (won ? { label: "You won", detail: formatUtcDay(l.endTime) } : { label: endedStatusLabel(l.lotState), detail: formatUtcDay(l.endTime) })
      : (!isMod && !enough ? { label: "Not enough $USDm", detail: `You have ${formatCents(st?.balanceAtomic ?? "0")}.` } : undefined);
    const facts: [string, string][] = active ? [["In 2 hours", formatCents(l.priceInTwoHours ?? l.floorPrice)], ["Lowest price", formatCents(l.floorPrice)], ["If you’re too late", "You pay nothing"], ["Renewal", renewLine(l)], ["Paid in", "$USDm"], ["Ends", formatUtcDay(l.endTime)]] : [["Renewal", renewLine(l)], ["Paid in", "$USDm"], ["Ended", formatUtcDay(l.endTime)]];
    const action = active ? (isMod ? "Cancel auction" as const : (enough ? "Buy" as const : undefined)) : (won ? "Handles" as const : undefined);
    return <NameAuction amount={formatCents(active ? l.currentPrice! : l.floorPrice)} caption={active ? "Now" : endedStatusLabel(l.lotState)} facts={facts} result={result} action={action} onAction={() => { if (action === "Buy") void startBuy(l); else if (action === "Cancel auction") void cancelAuction(l); else if (action === "Handles") navigateTab("handles"); }} />;
  };

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <Show when={opened()}>{(l) => <NamesPage title={l().name} onBack={() => setOpenedId(null)}><Show when={notice()}>{(t) => <div class="member-preview-notice-box" role="status">{t()}</div>}</Show>{auctionView(l())}</NamesPage>}</Show>
      <Show when={!opened() && tab() === "sale"}><NamesPage title="Names for sale" onBack={() => navigateTab("handles")}><NamesForSale names={openLots().map(listRow)} onOpen={openByName} /></NamesPage></Show>
      <Show when={!opened() && tab() === "handles"}>
        <NamesPage title="Handles" onBack={() => navigateTab("sale")}>
          <Show when={owned().length === 0}><p class="text-sm text-muted-foreground">No handles yet.</p></Show>
          <HandlesList names={owned()} shown={primary()?.shownName ?? ""} market={session()?.marketHref ?? "https://opensea.io"} onRenew={() => {}} onShow={async (shown) => { const m = findHoldingByShownName(holdings(), shown); if (m) { await api("/api/pirate-names/primary", { method: "PUT", body: JSON.stringify({ tld: m.tld, label: m.label, expectedSelectionRevision: rev() }) }); await refresh(); } }} />
        </NamesPage>
      </Show>
      <Show when={!opened() && tab() === "auctions" && !creating()}>
        <NamesPage title="Auctions" onBack={() => navigateTab("sale")}><AuctionList auctions={lots().map(listRow)} onOpen={openByName} onAdd={() => { setNotice(null); setNewLabel(""); setProblem(undefined); setCheckedKey(null); setCreating(true); }} /></NamesPage>
      </Show>
      <Show when={!opened() && tab() === "auctions" && creating()}>
        <NamesPage title="New auction" onBack={() => setCreating(false)}>
          <Show when={notice()}>{(t) => <div class="member-preview-notice-box" role="status">{t()}</div>}</Show>
          <div class="member-preview-group" role="group" aria-label="TLD"><For each={session()?.tlds ?? ["harbor", "lights"]}>{(tld) => <button type="button" class="member-preview-pill" aria-pressed={newTld() === tld ? "true" : "false"} onClick={() => setNewTld(tld)}>.{tld}</button>}</For></div>
          <NewAuction tld={newTld()} label={newLabel()} kind="drops" kinds={["drops"]} problem={problem()} onLabel={setNewLabel} onStart={(a) => void startNewAuction(a)} />
        </NamesPage>
      </Show>
      <Show when={buyingPhase()}>{(phase) => <BuyingSheet open={true} name={buyingName()} phase={phase()} onRetry={() => { const l = opened(); if (l) void startBuy(l); }} onClose={() => { const done = phase() === "done"; setBuyingPhase(null); if (done) navigateTab("handles"); }} />}</Show>
    </div>
  );
}

function PreviewShell(props: { initialTab: PreviewTab; initialRole: PreviewRoleId | null }) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab), [bootTab, setBootTab] = createSignal<PreviewTab>(props.initialTab);
  const [viewport, setViewport] = createSignal<"desktop" | "mobile">("desktop"), [role, setRole] = createSignal<PreviewRoleId>(props.initialRole ?? "member"), [tick, setTick] = createSignal(0);
  let desktopFrame: HTMLIFrameElement | undefined, mobileFrame: HTMLIFrameElement | undefined;
  const onMsg = (e: MessageEvent) => { if (e.origin === window.location.origin && (e.data as { type?: string })?.type === "auction-preview:tab") setTab((e.data as { tab: PreviewTab }).tab); };
  window.addEventListener("message", onMsg); onCleanup(() => window.removeEventListener("message", onMsg));
  const selectTab = (next: PreviewTab) => { setTab(next); const f = viewport() === "mobile" ? mobileFrame : desktopFrame; if (f?.contentWindow) f.contentWindow.postMessage({ type: "auction-preview:set-tab", tab: next }, window.location.origin); else setBootTab(next); };
  const switchRole = async (next: PreviewRoleId) => { if (next === role()) return; setBootTab(tab()); setRole(next); try { await fetch("/api/preview/role", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ roleId: next }) }); } catch {} };
  const advance12h = async () => { try { await fetch("/api/preview/advance-time", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 12 * 3600 }) }); } catch {} setBootTab(tab()); setTick((n) => n + 1); };
  const src = createMemo(() => `/?embed=1&tab=${encodeURIComponent(bootTab())}&role=${encodeURIComponent(role())}&r=${tick()}`);
  const tabs: [PreviewTab, string][] = [["sale", "Names for sale"], ["handles", "Handles"], ["auctions", "Auctions"]];
  const roleBtns: [PreviewRoleId, string][] = [["member", "Member"], ["second-member", "Second member"], ["moderator", "Moderator"]];
  return (
    <div class="min-h-dvh bg-background text-foreground">
      <header class="member-preview-bar" aria-label="Preview controls">
        <div class="member-preview-group" role="group" aria-label="Screen"><For each={tabs}>{([id, label]) => <button type="button" class="member-preview-pill" aria-pressed={tab() === id ? "true" : "false"} onClick={() => selectTab(id)}>{label}</button>}</For></div>
        <div class="member-preview-group" role="group" aria-label="Viewport"><For each={["desktop", "mobile"] as const}>{(vp) => <button type="button" class="member-preview-pill" aria-pressed={viewport() === vp ? "true" : "false"} onClick={() => { setBootTab(tab()); setViewport(vp); }}>{vp === "desktop" ? "Desktop" : "Mobile"}</button>}</For></div>
        <div class="member-preview-group" role="group" aria-label="Role">
          <For each={roleBtns}>{([id, label]) => <button type="button" class="member-preview-pill" aria-pressed={role() === id ? "true" : "false"} onClick={() => void switchRole(id)}>{label}</button>}</For>
          <button type="button" class="member-preview-pill" onClick={() => void advance12h()}>12 hours later</button>
        </div>
      </header>
      <Show when={viewport() === "mobile"} fallback={<iframe ref={desktopFrame} class="member-preview-desktop-frame" title="Desktop preview" src={src()} />}>
        <div class="member-preview-phone-stage"><iframe ref={mobileFrame} class="member-preview-phone-frame" title="Mobile preview" src={src()} /></div>
      </Show>
    </div>
  );
}

const p = new URLSearchParams(window.location.search);
const initTab: PreviewTab = p.get("tab") === "handles" || p.get("tab") === "auctions" ? (p.get("tab") as PreviewTab) : "sale";
const initRole: PreviewRoleId | null = p.get("role") === "member" || p.get("role") === "second-member" || p.get("role") === "moderator" ? (p.get("role") as PreviewRoleId) : null;
const root = document.getElementById("root");
if (root) render(() => <Show when={p.get("embed") === "1"} fallback={<PreviewShell initialTab={initTab} initialRole={initRole} />}><EmbeddedAuctionPreview initialTab={initTab} initialRole={initRole} /></Show>, root);
