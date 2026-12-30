import { For, Show, createEffect, createMemo, createSignal, flush, onCleanup } from "solid-js";
import { render } from "@solidjs/web";
import {
  atomicToBalanceFloor, atomicToBidFloor, classifySettleHoldings, findHoldingByShownName, formatAuctionTimeLeft, formatEndsIn,
  formatUsdm, formatUtcDay, highestBidStatusLabel, mapHoldingToOwnedName, parseUsdToAtomic, persistPendingOp,
  type CheckLabelResponse, type HighestBidLotView, type HighestBidOpKind, type HighestBidPreviewSession,
  type HighestBidPreviewState, type HoldingItemDto, type HoldingsResponseDto, type PendingHighestBidOp,
  type PreviewRoleId, type PrimaryHandleResponseDto,
} from "./highest-bid-preview-adapter.ts";
import { HandlesList } from "./claim-names.tsx";
import { AuctionList, BidSheet, BuyingSheet, NameAuction, NamesForSale, NewAuction, type NewAuctionTerms } from "./name-store.tsx";
import { NamesPage } from "./names-parts.tsx";
import "./member-preview.css";

type PreviewTab = "sale" | "handles" | "auctions";
type BuyPhase = "waiting" | "done" | "late" | "failed";
type ApiPayload = { status?: string; reason?: string; intentId?: string; paidNothing?: boolean; notSent?: boolean; error?: string; call?: { to: string; data: string; value?: string } };
class PreviewApiError extends Error {
  readonly status: number; readonly code?: string; readonly notSent?: boolean;
  constructor(s: number, c?: string, ns?: boolean) { super(c ?? "error"); this.status = s; this.code = c; this.notSent = ns; }
}
const pKey = (r: PreviewRoleId) => `pirate-hb-preview-pending:${r}`;
const loadPending = (r: PreviewRoleId): PendingHighestBidOp | null => { try { const v = window.localStorage.getItem(pKey(r)); return v ? (JSON.parse(v) as PendingHighestBidOp) : null; } catch { return null; } };
const savePending = (r: PreviewRoleId, v: PendingHighestBidOp | null) => persistPendingOp(window.localStorage, pKey(r), v);
const isExplicitNotSent = (err: unknown): boolean => err instanceof PreviewApiError && (err.notSent === true || err.status === 400 || err.status === 403 || err.code === "not_sent" || err.code === "user_rejected");

function EmbeddedHighestBidPreview(props: { initialTab: PreviewTab; initialRole: PreviewRoleId | null; checkMs: number }) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab), [role, setRole] = createSignal<PreviewRoleId>(props.initialRole ?? "member"), [session, setSession] = createSignal<HighestBidPreviewSession | null>(null), [state, setState] = createSignal<HighestBidPreviewState | null>(null);
  const [holdings, setHoldings] = createSignal<readonly HoldingItemDto[]>([]), [primary, setPrimary] = createSignal<PrimaryHandleResponseDto["primary"]>(null), [rev, setRev] = createSignal(0), [openedId, setOpenedId] = createSignal<string | null>(null), [creating, setCreating] = createSignal(false);
  const [newTld, setNewTld] = createSignal("harbor"), [newLabel, setNewLabel] = createSignal(""), [problem, setProblem] = createSignal<string | undefined>(undefined), [checkedKey, setCheckedKey] = createSignal<string | null>(null), [bidOpen, setBidOpen] = createSignal(false);
  const [buyingPhase, setBuyingPhase] = createSignal<BuyPhase | null>(null), [buyingName, setBuyingName] = createSignal(""), [opBusy, setOpBusy] = createSignal(false), [notice, setNotice] = createSignal<string | null>(null), [pendingOp, setPendingOp] = createSignal<PendingHighestBidOp | null>(null), [checkTimedOut, setCheckTimedOut] = createSignal(false);
  let actionLock = false, loopToken = 0, checkSeq = 0, disposed = false, resumeTimer: ReturnType<typeof setTimeout> | undefined, checkTimer: ReturnType<typeof setTimeout> | undefined;
  const hasPending = () => pendingOp() !== null, busy = () => opBusy() || hasPending();
  const lock = () => { actionLock = true; setOpBusy(true); flush(); };
  const unlock = () => { actionLock = false; setOpBusy(false); };
  const clearPending = (a: PreviewRoleId) => { savePending(a, null); setPendingOp(null); setCheckTimedOut(false); };
  const navigateTab = (next: PreviewTab) => { setTab(next); setOpenedId(null); setCreating(false); setBidOpen(false); if (!hasPending()) setNotice(null); if (window.parent && window.parent !== window) window.parent.postMessage({ type: "hb-preview:tab", tab: next }, window.location.origin); };
  const onMsg = (e: MessageEvent) => { const d = e.data as { type?: string; tab?: PreviewTab } | null; if (e.origin === window.location.origin && d?.type === "hb-preview:set-tab" && d.tab) { setTab(d.tab); setOpenedId(null); setCreating(false); setBidOpen(false); if (!hasPending()) setNotice(null); } };
  window.addEventListener("message", onMsg);
  const pollTimer = setInterval(() => { if (!disposed && !buyingPhase() && !busy() && !creating() && !bidOpen()) void refresh(); }, 10_000);
  onCleanup(() => { window.removeEventListener("message", onMsg); clearInterval(pollTimer); if (resumeTimer) clearTimeout(resumeTimer); if (checkTimer) clearTimeout(checkTimer); loopToken++; disposed = true; });

  const api = async <T,>(path: string, init?: RequestInit, asRole?: PreviewRoleId): Promise<T> => {
    const h = new Headers(init?.headers); h.set("x-preview-role", asRole ?? role()); if (init?.body && !h.has("content-type")) h.set("content-type", "application/json");
    const res = await fetch(path, { ...init, headers: h }); let data: T & { error?: string; notSent?: boolean };
    try { data = (await res.json()) as T & { error?: string; notSent?: boolean }; } catch { throw new PreviewApiError(res.status, "invalid_response"); }
    if (!res.ok) throw new PreviewApiError(res.status, data.error, data.notSent); return data;
  };
  const refresh = async (a = role()) => {
    try {
      const [st, hRes, pRes] = await Promise.all([api<HighestBidPreviewState>("/api/preview/state", undefined, a), api<HoldingsResponseDto>("/api/pirate-names/holdings", undefined, a), api<PrimaryHandleResponseDto>("/api/pirate-names/primary", undefined, a)]);
      setState(st); setHoldings(hRes.holdings); setPrimary(pRes.primary); setRev(pRes.selectionRevision); return { ok: true as const, holdingsRes: hRes, state: st };
    } catch { return { ok: false as const, holdingsRes: null, state: null }; }
  };
  const finishOp = (p: PendingHighestBidOp, a: PreviewRoleId) => { clearPending(a); unlock(); if (p.kind === "settle") { setBuyingName(p.name); setBuyingPhase("done"); setNotice(null); } else if (p.kind === "create") { setCreating(false); setNewLabel(""); setNotice(null); } else setNotice(null); };
  const checkLiveDone = async (p: PendingHighestBidOp, a: PreviewRoleId): Promise<"done" | "waiting" | "not_done"> => {
    const r = await refresh(a); if (!r.ok || !r.state) return "waiting";
    const ls = r.state.lots;
    if (p.kind === "create") return ls.some((l) => l.tld === p.tld && l.label === p.label && l.status === "active") ? "done" : "not_done";
    if (p.kind === "cancel") return ls.find((l) => l.lotId === p.lotId)?.status === "cancelled" ? "done" : "not_done";
    if (p.kind === "refundExpired") return ls.find((l) => l.lotId === p.lotId)?.status === "refunded" ? "done" : "not_done";
    if (p.kind === "claimRefund") { const cur = BigInt(r.state.pendingRefund); return cur === 0n || (p.expectedPending ? cur < BigInt(p.expectedPending) : false) ? "done" : "not_done"; }
    return p.kind === "settle" ? (ls.find((l) => l.lotId === p.lotId)?.status !== "sold" ? "not_done" : classifySettleHoldings(r.holdingsRes, p.name) === "settled" ? "done" : "waiting") : "not_done";
  };

  const signStep = async (p: PendingHighestBidOp, call: { to: string; data: string; value?: string }, a: PreviewRoleId, showSheet?: boolean): Promise<{ ok: true; op: PendingHighestBidOp } | { ok: false; unknownOp?: PendingHighestBidOp }> => {
    const next: PendingHighestBidOp = { ...p, txHash: null, signState: "signing" };
    if (!savePending(a, next)) { if (showSheet) setBuyingPhase(null); unlock(); setNotice("Could not save your progress. Try again."); return { ok: false }; }
    setPendingOp(next); setCheckTimedOut(false);
    try {
      const s = await api<{ transactionHash: string }>("/api/preview/sign", { method: "POST", body: JSON.stringify({ ...call, intentId: next.intentId }) }, a);
      const sent: PendingHighestBidOp = { ...next, txHash: s.transactionHash, signState: "sent" }; savePending(a, sent); setPendingOp(sent); return { ok: true, op: sent };
    } catch (err) {
      if (isExplicitNotSent(err)) { clearPending(a); if (showSheet) setBuyingPhase(null); unlock(); setNotice("Not sent."); return { ok: false }; }
      const unk: PendingHighestBidOp = { ...next, signState: "unknown" }; savePending(a, unk); setPendingOp(unk); setCheckTimedOut(false); if (showSheet) setBuyingPhase(null); setNotice("Checking…"); return { ok: false, unknownOp: unk };
    }
  };
  const runResume = async (initial: PendingHighestBidOp, active: PreviewRoleId, token: number, deadlineMs: number | null, manualCheck: boolean) => {
    let p = initial;
    const scheduleOrTimeout = (nextP: PendingHighestBidOp) => {
      if (deadlineMs !== null && Date.now() >= deadlineMs) { setCheckTimedOut(true); unlock(); setNotice("Couldn’t check yet."); return; }
      resumeTimer = setTimeout(() => void runResume(nextP, active, token, deadlineMs, false), 400);
    };
    for (let i = 0; i < 8; i++) {
      if (disposed || token !== loopToken) return;
      try {
        if (p.signState === "unknown" && p.kind !== "bid") { const chk = await checkLiveDone(p, active); if (disposed || token !== loopToken) return; if (chk === "done") { finishOp(p, active); return; } }
        const res = await api<ApiPayload>("/api/pirate-names/highest-bid-auctions/resume", { method: "POST", body: JSON.stringify({ intentId: p.intentId, ...(p.txHash ? { transactionHash: p.txHash } : {}) }) }, active);
        if (disposed || token !== loopToken) return;
        if (res.status === "settled") {
          const r = await refresh(active);
          if (p.kind === "settle") { if (!r.ok || classifySettleHoldings(r.holdingsRes, p.name) !== "settled") { setBuyingName(p.name); setBuyingPhase("waiting"); resumeTimer = setTimeout(() => void runResume(p, active, token, null, false), 400); return; } }
          else if (!r.ok) { scheduleOrTimeout(p); return; }
          finishOp(p, active); return;
        }
        if (res.status === "ready" && res.call) {
          if (p.signState === "unknown") {
            if (manualCheck) { clearPending(active); setBuyingPhase(null); unlock(); await refresh(active); setNotice("Not sent."); return; }
            scheduleOrTimeout(p); return;
          }
          const signed = await signStep(p, res.call, active, p.kind === "settle");
          if (!signed.ok) { if (signed.unknownOp) { p = signed.unknownOp; deadlineMs = Date.now() + props.checkMs; scheduleOrTimeout(p); } return; }
          p = signed.op; continue;
        }
        if (res.status === "failed") {
          if (p.kind === "settle") { const chk = await checkLiveDone(p, active); if (chk === "done") { finishOp(p, active); return; } if (chk === "waiting") { resumeTimer = setTimeout(() => void runResume(p, active, token, null, false), 400); return; } }
          clearPending(active); setBuyingPhase(null); unlock(); await refresh(active);
          setNotice(res.paidNothing === true ? "That did not go through. You paid nothing." : res.reason === "preview_replaced" ? null : "Could not finish that change."); return;
        }
        if (res.reason === "transaction_hash_required" && p.signState === "unknown") {
          const chk = await checkLiveDone(p, active); if (disposed || token !== loopToken) return;
          if (chk === "done") { finishOp(p, active); return; }
          if (manualCheck && chk === "not_done") { clearPending(active); setBuyingPhase(null); unlock(); setNotice("Not sent."); return; }
        }
        scheduleOrTimeout(p); return;
      } catch (err) {
        if (disposed || token !== loopToken) return;
        if (err instanceof PreviewApiError && err.status === 404 && err.code === "intent_not_found") { clearPending(active); setBuyingPhase(null); unlock(); await refresh(active); return; }
        if (err instanceof PreviewApiError && err.status === 409 && err.code === "transaction_mismatch" && p.txHash !== null) { p = { ...p, txHash: null }; savePending(active, p); setPendingOp(p); continue; }
        scheduleOrTimeout(p); return;
      }
    }
  };
  const checkAgain = () => { const p = pendingOp(); if (!p || actionLock) return; if (resumeTimer) clearTimeout(resumeTimer); lock(); setCheckTimedOut(false); setNotice("Checking…"); void runResume(p, role(), ++loopToken, Date.now() + props.checkMs, true); };

  void (async () => {
    try {
      const s = (await (await fetch("/api/preview/session")).json()) as HighestBidPreviewSession;
      setSession(s); const a = props.initialRole ?? s.activeRoleId; setRole(a);
      if (a !== "moderator" && tab() === "auctions") setTab("sale");
      await refresh(a);
      const p = loadPending(a);
      if (p) {
        if (p.instanceId !== s.instanceId) savePending(a, null);
        else if (p.signState === "unknown" || (p.signState === "signing" && !p.txHash)) {
          const unk: PendingHighestBidOp = { ...p, signState: "unknown" };
          savePending(a, unk); setPendingOp(unk); setCheckTimedOut(false); lock(); setNotice("Checking…");
          void runResume(unk, a, ++loopToken, Date.now() + props.checkMs, false);
        } else {
          setPendingOp(p); if (p.kind === "settle") { setBuyingName(p.name); setBuyingPhase("waiting"); } else lock();
          void runResume(p, a, ++loopToken, null, false);
        }
      }
    } catch { await refresh(role()); }
  })();

  createEffect(() => [creating(), newTld(), newLabel()] as const, ([isCreating, tld, raw]) => {
    if (!isCreating) return;
    const key = `${tld}:${raw.trim().toLowerCase()}`; setCheckedKey(null);
    if (!raw.trim()) { setProblem(undefined); return; }
    const seq = ++checkSeq; if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { void api<CheckLabelResponse>(`/api/preview/check-label?tld=${encodeURIComponent(tld)}&label=${encodeURIComponent(raw)}`).then((r) => { if (seq === checkSeq) { setProblem(r.problem ?? undefined); setCheckedKey(r.problem ? null : key); } }).catch(() => {}); }, 80);
  });

  const postActionWithWaitingRetry = async (path: string, body: unknown, a: PreviewRoleId, token: number): Promise<ApiPayload | null> => {
    for (let i = 0; i < 12; i++) {
      if (disposed || token !== loopToken) return null;
      const res = await api<ApiPayload>(path, { method: "POST", body: JSON.stringify(body) }, a);
      if (disposed || token !== loopToken) return null;
      if (res.status === "waiting" && !res.intentId) { setNotice("Checking…"); await new Promise((r) => setTimeout(r, Math.min(1000, 150 + i * 100))); continue; }
      return res;
    }
    setNotice("Couldn’t check yet."); return null;
  };

  const executeAction = async (opts: { kind: HighestBidOpKind; name: string; path: string; body: unknown; lotId?: string; tld?: string; label?: string; expectedPending?: string; showSheet?: boolean }) => {
    const a = role(), token = ++loopToken;
    if (resumeTimer) clearTimeout(resumeTimer);
    setCheckTimedOut(false); if (opts.showSheet) { setBuyingName(opts.name); setBuyingPhase("waiting"); }
    try {
      const res = await postActionWithWaitingRetry(opts.path, opts.body, a, token);
      if (disposed || token !== loopToken) return;
      if (!res?.intentId || !res.call) { if (opts.showSheet) setBuyingPhase(null); unlock(); return; }
      const base: PendingHighestBidOp = { instanceId: session()?.instanceId ?? "", kind: opts.kind, intentId: res.intentId, txHash: null, lotId: opts.lotId, tld: opts.tld, label: opts.label, expectedPending: opts.expectedPending, name: opts.name, signState: "signing" };
      const signed = await signStep(base, res.call, a, opts.showSheet);
      if (signed.ok) await runResume(signed.op, a, token, null, false);
      else if (signed.unknownOp) await runResume(signed.unknownOp, a, token, Date.now() + props.checkMs, false);
    } catch { if (!disposed && token === loopToken) { if (opts.showSheet) setBuyingPhase(null); unlock(); setNotice("Could not finish that action. Try again."); } }
  };

  const startNewAuction = async (terms: NewAuctionTerms) => {
    if (actionLock || busy()) return;
    const tld = newTld(), raw = terms.label.trim().toLowerCase(), st = state();
    if (!st || !raw) return;
    const startPrice = parseUsdToAtomic(terms.start, st.paymentTokenDecimals), days = Number(terms.days);
    if (!startPrice || !Number.isFinite(days) || days <= 0) return;
    lock(); setNotice(null);
    try {
      if (checkedKey() !== `${tld}:${raw}`) {
        const chk = await api<CheckLabelResponse>(`/api/preview/check-label?tld=${encodeURIComponent(tld)}&label=${encodeURIComponent(raw)}`);
        if (chk.problem || !chk.normalizedLabel) { setProblem(chk.problem ?? "Use letters, numbers, hyphens and emoji."); unlock(); return; }
        setProblem(undefined); setCheckedKey(`${tld}:${raw}`);
      }
      const prep = await api<{ tld: string; label: string; annualRenewalPrice: string; royaltyBps: number; enrollmentEpoch: number }>("/api/preview/prepare-auction-label", { method: "POST", body: JSON.stringify({ tld, label: raw }) });
      await executeAction({ kind: "create", name: `${prep.label}.${prep.tld}`, tld: prep.tld, label: prep.label, path: `/api/pirate-names/operator/tlds/${encodeURIComponent(prep.tld)}/highest-bid-auctions/create`, body: { enrollmentEpoch: prep.enrollmentEpoch, label: prep.label, years: 1, startPrice: startPrice.toString(), startTime: st.chainNowSec, endTime: st.chainNowSec + Math.round(days * 86_400), maxRenewalPrice: prep.annualRenewalPrice, maxRoyaltyBps: prep.royaltyBps } });
    } catch { unlock(); setNotice("Could not start auction. Check the name and price."); }
  };

  const submitBid = (lot: HighestBidLotView, amountText: string) => {
    if (actionLock || busy()) return;
    const st = state(); if (!st) return;
    const amount = parseUsdToAtomic(amountText, st.paymentTokenDecimals); if (!amount) return;
    lock(); setBidOpen(false); setNotice("Placing bid…");
    void executeAction({ kind: "bid", name: lot.name, lotId: lot.lotId, path: `/api/pirate-names/member/highest-bid-auctions/${lot.lotId}/bid`, body: { enrollmentEpoch: lot.enrollmentEpoch, expectedLotHash: lot.lotHash, amount: amount.toString(), maxRenewalPrice: lot.maxRenewalPrice, maxRoyaltyBps: lot.maxRoyaltyBps, deadline: st.chainNowSec + 600 } });
  };

  const startClaimRefund = (label: string) => {
    if (actionLock || busy()) return;
    const st = state(); if (!st || BigInt(st.pendingRefund) === 0n) return;
    lock(); setNotice("Collecting…");
    void executeAction({ kind: "claimRefund", name: label, expectedPending: st.pendingRefund, path: "/api/pirate-names/member/highest-bid-auctions/claim-refund", body: {} });
  };

  const lots = () => state()?.lots ?? [], dec = () => state()?.paymentTokenDecimals ?? 6, walletLow = () => state()?.wallet.toLowerCase() ?? "";
  const saleLots = createMemo(() => lots().filter((l) => l.status === "active" || ((l.status === "ended_unsettled" || l.status === "ended_refundable") && l.highestBidder.toLowerCase() === walletLow())));
  const opened = createMemo(() => lots().find((l) => l.lotId === openedId()) ?? null);
  const owned = createMemo(() => holdings().map((h) => mapHoldingToOwnedName(h, state()?.chainNowSec)));
  const renewLine = (l: HighestBidLotView) => (l.annualRenewalPrice === "0" ? "Free" : `${formatUsdm(l.annualRenewalPrice, dec())} per year`);
  const listRow = (l: HighestBidLotView) => {
    const mine = l.highestBidder.toLowerCase() === walletLow();
    const price = l.status === "active" ? formatUsdm(l.bidCount > 0 ? l.highestBid : l.startPrice, dec()) : l.status === "ended_unsettled" && mine ? "Get name" : l.status === "ended_refundable" && mine ? "Get refund" : highestBidStatusLabel(l.status);
    return { name: l.name, price, detail: l.status === "active" ? formatAuctionTimeLeft(l.endTime, state()?.chainNowSec ?? l.startTime) : formatUtcDay(l.completedAtSec ?? l.endTime) };
  };
  const openByName = (list: readonly HighestBidLotView[], name: string) => { const m = [...list].reverse().find((l) => l.name === name); if (m) { if (!hasPending()) setNotice(null); setOpenedId(m.lotId); } };
  const pendingRefAmount = () => { const st = state(); return role() !== "moderator" && st && BigInt(st.pendingRefund) > 0n ? formatUsdm(st.pendingRefund, dec()) : undefined; };

  const auctionView = (l: HighestBidLotView) => {
    const st = state(), d = dec(), isMod = role() === "moderator", isHighest = l.bidCount > 0 && l.highestBidder.toLowerCase() === walletLow();
    const lotRefund = l.hasCreditedRefundForUser ? pendingRefAmount() : undefined;
    const refundHandler = () => startClaimRefund(l.name);
    if (l.status === "active") {
      const rem = l.endTime - (st?.chainNowSec ?? l.startTime), enough = !st || BigInt(st.balanceAtomic) >= BigInt(l.minNextBid);
      const facts: [string, string][] = [["Bids", String(l.bidCount)], ["Ends in", formatEndsIn(l.endTime, st?.chainNowSec ?? l.startTime)], ...(rem > 0 && rem <= 600 ? ([["After a new bid", "10 minutes left"]] as [string, string][]) : []), ...(isMod ? [] : ([["If you’re outbid", "Money back right away"]] as [string, string][])), ["Renewal", renewLine(l)], ["Paid in", "$USDm"]];
      const action = isMod ? ("Cancel auction" as const) : ("Bid" as const);
      return <NameAuction amount={formatUsdm(l.bidCount > 0 ? l.highestBid : l.startPrice, d)} caption={l.bidCount === 0 ? "Starting bid" : isHighest ? "Your bid is highest" : "Highest bid"} outbid={!isMod && !isHighest && !l.hasCreditedRefundForUser && l.outbidPaidAmount ? `${formatUsdm(l.outbidPaidAmount, d)} is back in your wallet` : undefined} result={!isMod && !isHighest && !enough ? { label: "Not enough $USDm", detail: `You have ${formatUsdm(st!.balanceAtomic, d)}` } : undefined} refund={lotRefund} refundDisabled={busy()} onRefund={refundHandler} facts={facts} action={action} disabled={busy() || (isMod ? l.bidCount > 0 : isHighest || !enough)} onAction={() => { if (actionLock || busy()) return; if (action === "Bid") { setBidOpen(true); return; } lock(); setNotice(null); void executeAction({ kind: "cancel", name: l.name, lotId: l.lotId, path: `/api/pirate-names/operator/tlds/${encodeURIComponent(l.tld)}/highest-bid-auctions/${l.lotId}/cancel`, body: { enrollmentEpoch: l.enrollmentEpoch, expectedLotHash: l.lotHash } }); }} />;
    }
    if (l.status === "ended_unsettled") return <NameAuction amount={formatUsdm(l.highestBid, d)} caption={isHighest ? "You won" : "Ended"} refund={lotRefund} refundDisabled={busy()} onRefund={refundHandler} facts={[["Get it by", formatUtcDay(l.settleDeadline)], ["After that", "Money back"], ["Renewal", renewLine(l)], ["Paid in", "$USDm"]]} action={isHighest && !isMod ? "Get name" : undefined} disabled={busy()} onAction={() => { if (actionLock || busy()) return; lock(); setNotice(null); void executeAction({ kind: "settle", name: l.name, lotId: l.lotId, showSheet: true, path: `/api/pirate-names/member/highest-bid-auctions/${l.lotId}/settle`, body: { enrollmentEpoch: l.enrollmentEpoch, expectedLotHash: l.lotHash } }); }} />;
    if (l.status === "ended_refundable") return <NameAuction amount={formatUsdm(l.highestBid, d)} caption="Not sold" refund={lotRefund} refundDisabled={busy()} onRefund={refundHandler} facts={[["Paid in", "$USDm"], ["Ended", formatUtcDay(l.endTime)]]} action={isHighest && !isMod ? "Get refund" : undefined} disabled={busy()} onAction={() => { if (actionLock || busy()) return; lock(); setNotice("Collecting…"); void executeAction({ kind: "refundExpired", name: l.name, lotId: l.lotId, path: `/api/pirate-names/member/highest-bid-auctions/${l.lotId}/refund-expired`, body: { expectedLotHash: l.lotHash } }); }} />;
    const isWinner = l.status === "sold" && (isHighest || Boolean(findHoldingByShownName(holdings(), l.name)));
    const endFacts: [string, string][] = l.status === "refunded" ? [["Paid in", "$USDm"], ["Ended", formatUtcDay(l.completedAtSec ?? l.endTime)]] : [["Renewal", renewLine(l)], ["Paid in", "$USDm"], ["Ended", formatUtcDay(l.completedAtSec ?? l.endTime)]];
    return <NameAuction amount={formatUsdm(l.settledPrice ?? (l.bidCount > 0 ? l.highestBid : l.startPrice), d)} caption={isWinner ? "You won" : highestBidStatusLabel(l.status)} refund={lotRefund} refundDisabled={busy()} onRefund={refundHandler} facts={endFacts} action={isWinner && !isMod ? "Handles" : undefined} onAction={() => navigateTab("handles")} />;
  };

  const NoticeBar = () => <Show when={notice() || checkTimedOut()}><div class="member-preview-notice-box" role="status"><span>{notice() ?? "Couldn’t check yet."}</span><Show when={checkTimedOut()}><button type="button" class="member-preview-pill ml-2" disabled={opBusy()} onClick={() => checkAgain()}>Check again</button></Show></div></Show>;
  return (
    <div class="min-h-dvh bg-background text-foreground">
      <Show when={opened()}>{(l) => <NamesPage title={l().name} onBack={() => setOpenedId(null)}><NoticeBar />{auctionView(l())}</NamesPage>}</Show>
      <Show when={!opened() && tab() === "sale"}><NamesPage title="Names for sale" onBack={() => navigateTab("handles")}><NoticeBar /><NamesForSale names={saleLots().map(listRow)} refund={pendingRefAmount()} refundDisabled={busy()} onRefund={() => startClaimRefund("Names for sale")} onOpen={(n) => openByName(saleLots(), n)} /></NamesPage></Show>
      <Show when={!opened() && tab() === "handles"}><NamesPage title="Handles" onBack={() => navigateTab("sale")}><NoticeBar /><Show when={owned().length === 0}><p class="text-sm text-muted-foreground">No handles yet.</p></Show><HandlesList names={owned()} shown={primary()?.shownName ?? ""} market={session()?.marketHref ?? "https://opensea.io"} onRenew={() => setNotice("Not in this preview yet.")} onShow={async (shown) => { const m = findHoldingByShownName(holdings(), shown); if (!m) return; try { const r = await api<PrimaryHandleResponseDto>("/api/pirate-names/primary", { method: "PUT", body: JSON.stringify({ tld: m.tld, label: m.label, expectedSelectionRevision: rev() }) }); setRev(r.selectionRevision); setPrimary(r.primary); } catch {} await refresh(); }} /></NamesPage></Show>
      <Show when={!opened() && tab() === "auctions" && !creating()}><NamesPage title="Auctions" onBack={() => navigateTab("sale")}><NoticeBar /><AuctionList auctions={lots().map(listRow)} onOpen={(n) => openByName(lots(), n)} onAdd={() => { if (!hasPending()) setNotice(null); setNewLabel(""); setProblem(undefined); setCheckedKey(null); setCreating(true); }} /></NamesPage></Show>
      <Show when={!opened() && tab() === "auctions" && creating()}><NamesPage title="New auction" onBack={() => setCreating(false)}><NoticeBar /><div class="member-preview-group" role="group" aria-label="TLD"><For each={session()?.tlds ?? ["harbor", "lights"]}>{(tld) => <button type="button" class="member-preview-pill" aria-pressed={newTld() === tld ? "true" : "false"} onClick={() => setNewTld(tld)}>.{tld}</button>}</For></div><NewAuction tld={newTld()} label={newLabel()} kind="highest" kinds={["highest"]} problem={busy() ? (opBusy() ? "Starting…" : "Checking…") : problem()} onLabel={setNewLabel} onStart={(a) => void startNewAuction(a)} /></NamesPage></Show>
      <Show when={bidOpen() && opened()}>{(l) => <BidSheet open={true} name={l().name} least={atomicToBidFloor(l().minNextBid, dec())} most={atomicToBalanceFloor(state()?.balanceAtomic ?? "0", dec())} available={formatUsdm(state()?.balanceAtomic ?? "0", dec())} onBid={(amt) => submitBid(l(), amt)} onClose={() => setBidOpen(false)} />}</Show>
      <Show when={buyingPhase()}>{(phase) => <BuyingSheet open={true} name={buyingName()} phase={phase()} onRetry={() => checkAgain()} onClose={() => { const done = phase() === "done"; setBuyingPhase(null); if (done) navigateTab("handles"); }} />}</Show>
    </div>
  );
}

function PreviewShell(props: { initialTab: PreviewTab; initialRole: PreviewRoleId | null }) {
  const [tab, setTab] = createSignal<PreviewTab>(props.initialTab), [bootTab, setBootTab] = createSignal<PreviewTab>(props.initialTab);
  const [viewport, setViewport] = createSignal<"desktop" | "mobile">("desktop"), [role, setRole] = createSignal<PreviewRoleId>(props.initialRole ?? "member");
  const [ready, setReady] = createSignal(props.initialRole !== null), [tick, setTick] = createSignal(0);
  let desktopFrame: HTMLIFrameElement | undefined, mobileFrame: HTMLIFrameElement | undefined;
  void (async () => { if (props.initialRole) return; try { const s = (await (await fetch("/api/preview/session")).json()) as HighestBidPreviewSession; setRole(s.activeRoleId); if (s.activeRoleId !== "moderator" && tab() === "auctions") { setTab("sale"); setBootTab("sale"); } } catch {} setReady(true); })();
  const onMsg = (e: MessageEvent) => { if (e.origin === window.location.origin && (e.data as { type?: string })?.type === "hb-preview:tab") setTab((e.data as { tab: PreviewTab }).tab); };
  window.addEventListener("message", onMsg); onCleanup(() => window.removeEventListener("message", onMsg));
  const syncUrl = (t: PreviewTab, r: PreviewRoleId) => window.history.replaceState(null, "", `?tab=${encodeURIComponent(t)}&role=${encodeURIComponent(r)}`);
  const selectTab = (next: PreviewTab) => { setTab(next); syncUrl(next, role()); const f = viewport() === "mobile" ? mobileFrame : desktopFrame; if (f?.contentWindow) f.contentWindow.postMessage({ type: "hb-preview:set-tab", tab: next }, window.location.origin); else setBootTab(next); };
  const switchRole = async (next: PreviewRoleId) => { if (next === role()) return; const nt: PreviewTab = next !== "moderator" && tab() === "auctions" ? "sale" : tab(); setTab(nt); setBootTab(nt); setRole(next); syncUrl(nt, next); try { await fetch("/api/preview/role", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ roleId: next }) }); } catch {} };
  const advanceClock = async (body: { mode?: "near-end"; seconds?: number }) => { try { await fetch("/api/preview/advance-time", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); } catch {} setBootTab(tab()); setTick((n) => n + 1); };
  const src = createMemo(() => `/?embed=1&tab=${encodeURIComponent(bootTab())}&role=${encodeURIComponent(role())}&r=${tick()}`);
  const tabs = createMemo<[PreviewTab, string][]>(() => (role() === "moderator" ? [["sale", "Names for sale"], ["handles", "Handles"], ["auctions", "Auctions"]] : [["sale", "Names for sale"], ["handles", "Handles"]]));
  return (
    <div class="min-h-dvh bg-background text-foreground">
      <header class="member-preview-bar" aria-label="Preview controls">
        <div class="member-preview-group" role="group" aria-label="Screen"><For each={tabs()}>{([id, label]) => <button type="button" class="member-preview-pill" aria-pressed={tab() === id ? "true" : "false"} onClick={() => selectTab(id)}>{label}</button>}</For></div>
        <div class="member-preview-group" role="group" aria-label="Viewport"><For each={["desktop", "mobile"] as const}>{(vp) => <button type="button" class="member-preview-pill" aria-pressed={viewport() === vp ? "true" : "false"} onClick={() => { setBootTab(tab()); setViewport(vp); }}>{vp === "desktop" ? "Desktop" : "Mobile"}</button>}</For></div>
        <div class="member-preview-group" role="group" aria-label="Role"><For each={[["member", "Member"], ["second-member", "Second member"], ["moderator", "Moderator"]] as [PreviewRoleId, string][]}>{([id, label]) => <button type="button" class="member-preview-pill" aria-pressed={role() === id ? "true" : "false"} onClick={() => void switchRole(id)}>{label}</button>}</For></div>
        <div class="member-preview-group" role="group" aria-label="Chain clock"><button type="button" class="member-preview-pill" onClick={() => void advanceClock({ mode: "near-end" })}>Near end</button><button type="button" class="member-preview-pill" onClick={() => void advanceClock({ seconds: 12 * 3600 })}>+12 hours</button><button type="button" class="member-preview-pill" onClick={() => void advanceClock({ seconds: 7 * 86_400 + 60 })}>+7 days</button></div>
      </header>
      <Show when={ready()}><Show when={viewport() === "mobile"} fallback={<iframe ref={desktopFrame} class="member-preview-desktop-frame" title="Desktop preview" src={src()} />}><div class="member-preview-phone-stage"><iframe ref={mobileFrame} class="member-preview-phone-frame" title="Mobile preview" src={src()} /></div></Show></Show>
    </div>
  );
}

const p = new URLSearchParams(window.location.search);
const initTab: PreviewTab = p.get("tab") === "handles" || p.get("tab") === "auctions" ? (p.get("tab") as PreviewTab) : "sale";
const initRole: PreviewRoleId | null = p.get("role") === "member" || p.get("role") === "second-member" || p.get("role") === "moderator" ? (p.get("role") as PreviewRoleId) : null;
const checkMs = Math.max(200, Number(p.get("checkMs")) || 30_000);
const root = document.getElementById("root");
if (root) render(() => <Show when={p.get("embed") === "1"} fallback={<PreviewShell initialTab={initTab} initialRole={initRole} />}><EmbeddedHighestBidPreview initialTab={initTab} initialRole={initRole} checkMs={checkMs} /></Show>, root);
