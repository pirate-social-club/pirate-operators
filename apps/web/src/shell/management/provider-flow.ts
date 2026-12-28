import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { dollars, type RouterCheck, type TriviaPreferences } from "../../../../../packages/community/trivia-settings.ts";
import type { Mutation, OwnerProviders, Provider, ProviderPort, ProviderResult, ProviderSession, ProviderView } from "./provider-access.ts";

// Losing the active capability retires that page. A later grant must
// leave the user on the list until they choose a page again.
export function onProviderRevoked(section: () => string | null | undefined,
  providers: () => OwnerProviders | undefined, leave: () => void) {
  createEffect(() => {
    const name = section();
    return (name === "genius" || name === "openrouter") && !providers()?.[name];
  }, revoked => { if (revoked) leave(); });
}

// The list is read-only. A failed read must never advertise an empty slot.
export function providerLabel(source: () => ProviderPort | undefined, selected: () => boolean) {
  const [value, setValue] = createSignal("Checking…");
  let revision = 0;
  const active = createMemo(selected);
  createEffect(() => [source(), active()] as const, ([port]) => {
    const read = ++revision;
    setValue("Checking…");
    // Let the outgoing page dispose its handle before the sidebar reads.
    if (port) void Promise.resolve().then(() => read === revision ? port.read() : undefined).then(
      row => { if (row && read === revision) setValue(row.saved ? "Connected" : "Not connected"); },
      () => { if (read === revision) setValue("Unavailable"); },
    );
    return () => { revision++; };
  });
  return [value, (text: string) => { revision++; setValue(text); }] as const;
}

type Page = "loading" | "entry" | "connected" | "models" | "unconfirmed";
type Quote = { checkId: string; check: RouterCheck; editing: boolean; ending?: string };
type Selection = TriviaPreferences & { maxCents: number };

export function providerFlow(kind: Provider, port: ProviderPort, leave: () => void, status: (text: string) => void) {
  const [page, show] = createSignal<Page>("loading");
  const [view, setView] = createSignal<ProviderView>();
  const [quote, setQuote] = createSignal<Quote>();
  const [message, say] = createSignal("");
  const [refused, setRefused] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [confirming, setConfirming] = createSignal(false);
  const [secret, setSecret] = createSignal("");
  let live = true, pending = false;
  let origin: Element | null = null;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  let session: ProviderSession | undefined;
  let mutation: Mutation | undefined;
  const saved = () => view()?.saved;
  const generation = () => view()!.generation;
  const requestId = () => crypto.randomUUID().replaceAll("-", "");

  onCleanup(() => {
    live = false;
    clearTimeout(hintTimer);
    mutation = undefined;
    if (session) void session.dispose().catch(() => {});
  });
  function reset(next: Page, notice = "") {
    setSecret("");
    clearTimeout(hintTimer);
    setQuote(undefined);
    say(notice);
    show(next);
  }
  function unavailable() {
    status("Unavailable");
    reset("unconfirmed", mutation ? "Change unconfirmed. Check again before making another change." : "Unavailable. Check again.");
  }
  // No retry of a write. Even a thrown save can follow the final rename.
  async function read(notice = "") {
    try {
      session ??= await port.open();
      if (!live) { await session.dispose(); return; }
      const row = await session.read();
      if (!live) return;
      if (row.generation < (view()?.generation ?? 0)) return unavailable();
      if (mutation) {
        if (row.generation <= mutation.generation) return unavailable();
        const match = row.generation === mutation.generation + 1 && row.requestId === mutation.requestId &&
          (mutation.op === "disconnect" ? !row.saved : "model" in mutation
            ? row.saved && row.saved !== true && mutation.model === row.saved.model && mutation.dailyCents === row.saved.dailyCents
            : row.saved === true);
        if (!match) notice = "Settings changed. Review the saved connection.";
        mutation = undefined;
      }
      setView(row);
      status(row.saved ? "Connected" : "Not connected");
      reset(row.saved ? "connected" : "entry", notice);
    } catch { if (live) unavailable(); }
  }
  async function run(work: () => Promise<void>) {
    if (!live || pending) return;
    pending = true;
    // Capture before disabling the initiating control can move focus to the body.
    origin = document.activeElement;
    setRefused(false);
    setBusy(true);
    say("");
    try { await work(); }
    catch (error) {
      if (!live) return;
      const code = (error as { code?: string })?.code;
      if (code === "trivia_check_expired" && page() === "connected" && quote()) {
        mutation = undefined;
        invalidate("The check expired. Refresh before saving.");
      } else if (code === "trivia_generation_changed" || code === "trivia_check_expired" || code === "trivia_request_invalid") {
        mutation = undefined;
        await read(code === "trivia_check_expired" ? "Check again. The previous check expired." : "Settings changed. Check again.");
      } else if (mutation) await read();
      else if (code === "trivia_key_invalid") failed({ state: "rejected" });
      else unavailable();
    } finally {
      pending = false;
      if (live) { setSecret(""); setBusy(false); }
    }
  }
  function invalidate(message: string) {
    const prior = quote();
    const row = saved();
    if (row && row !== true) setQuote({ check: prior?.check ?? row.check, checkId: "", editing: true });
    say(message);
  }
  function failed(result: ProviderResult, editing = false) {
    if (result.state === "rejected") {
      if (editing) invalidate("OpenRouter didn’t accept the saved key. Replace it or refresh.");
      else {
        reset("entry", kind === "genius" ? "Genius didn’t accept this token." : "OpenRouter didn’t accept this key.");
        setRefused(true);
      }
    } else if (result.state === "offline") {
      if (editing) invalidate("Couldn’t refresh OpenRouter models. Refresh again before saving.");
      else if (page() === "entry") say(kind === "genius" ? "Couldn’t reach Genius. Paste the token again." :
        "Couldn’t reach OpenRouter. Paste the key again.");
      else say("Couldn’t reach OpenRouter. Nothing was saved.");
    } else return false;
    return true;
  }
  function review(check: RouterCheck, model: string) {
    const selected = check.models.find(item => item.id === model);
    say("Review the updated credit and prices before saving again." +
      (selected && Number.isSafeInteger(selected.maxCents) && selected.maxCents >= 0 ? " Up to " + dollars(selected.maxCents) + " per song." : ""));
  }
  async function commit(body: Mutation) {
    mutation = body;
    const result = await session!.act(body);
    if (!live) return;
    if (result.state === "connection-saved") return read();
    mutation = undefined;
    if (failed(result, quote()?.editing)) return;
    const prior = quote();
    if (body.op !== "save" || !body.model || !prior || result.state !== "review" || !result.check || !result.checkId)
      return unavailable();
    setQuote({ ...prior, check: result.check, checkId: result.checkId });
    review(result.check, body.model);
  }
  const discard = (next: "leave" | "keep" | "replace" | "refresh") => run(async () => {
    await session!.act({ op: "skip", generation: generation() });
    if (!live) return;
    if (next === "leave") leave();
    else if (next === "keep") reset("connected");
    else reset("entry", next === "refresh" ? "Enter the key again to refresh models." : "");
  });
  const check = () => run(async () => {
    const value = secret().trim();
    setSecret("");
    if (!value || page() !== "entry") return;
    const started = Date.now();
    const result = await session!.act({ op: "check", generation: generation(), secret: value });
    if (!live || failed(result)) return;
    if (result.state !== "ok" || !result.checkId) return unavailable();
    if (kind === "genius") {
      await commit({ op: "save", generation: generation(), requestId: requestId(), checkId: result.checkId });
    } else {
      if (!result.check) return unavailable();
      // A checked hint belongs only to this offer. Never project it onto the saved view.
      const remaining = 15 * 60_000 - Math.max(0, Date.now() - started);
      const ending = remaining > 0 && value.length >= 10 && /^[A-Za-z0-9._~+\/=-]{4}$/.test(value.slice(-4))
        ? value.slice(-4) : undefined;
      setQuote({ check: result.check, checkId: result.checkId, editing: false, ending });
      if (ending) hintTimer = setTimeout(() => {
        if (live) setQuote(q => q?.ending ? { ...q, ending: undefined } : q);
      }, remaining);
      show("models");
    }
  });

  async function refreshSaved() {
    const result = await session!.act({ op: "refresh", generation: generation() });
    if (!live || failed(result, true)) return;
    if (result.state !== "ok" || !result.check || !result.checkId) { unavailable(); return; }
    const current = { check: result.check, checkId: result.checkId, editing: true };
    setQuote(current);
    return current;
  }
  const save = (selection: Selection) => run(async () => {
    let offer = quote();
    if (!offer) {
      const row = saved();
      if (page() !== "connected" || !row || row === true) return;
      const shown = row.check.models.find(item => item.id === selection.model);
      offer = await refreshSaved();
      if (!live || !offer) return;
      const fresh = offer.check.models.find(item => item.id === selection.model);
      if (!shown || !fresh || !validPrice(shown) || !validPrice(fresh) ||
          fresh.maxCents > shown.maxCents || fresh.questionCents > shown.questionCents) {
        review(offer.check, selection.model);
        return;
      }
      selection = { ...selection, maxCents: fresh.maxCents };
    }
    if (!offer.checkId || page() !== (offer.editing ? "connected" : "models")) return;
    await commit({ op: "save", generation: generation(), requestId: requestId(), checkId: offer.checkId, ...selection });
  });
  const reload = () => run(() => read());
  queueMicrotask(() => { if (live) void reload(); });
  return {
    page, saved, quote, message, refused, busy, secret, reload, check, save,
    focusOrigin: () => origin,
    ending: () => view()?.ending,
    enter(value: string) { if (!pending) { setSecret(value); setRefused(false); say(""); } },
    refresh: () => page() === "connected" ? run(async () => { await refreshSaved(); }) : discard("refresh"),
    skip: () => discard("leave"),
    keep: () => discard("keep"),
    replace: () => discard("replace"),
    confirming,
    confirm: () => { if (!pending && page() === "connected") setConfirming(true); },
    cancel: () => { if (!pending) setConfirming(false); },
    disconnect: () => {
      if (!confirming() || page() !== "connected") return;
      return run(async () => {
        try { await commit({ op: "disconnect", generation: generation(), requestId: requestId() }); }
        finally { if (live) setConfirming(false); }
      });
    },
  };
}

function validPrice(item: RouterCheck["models"][number]): item is typeof item & { questionCents: number } {
  return Number.isSafeInteger(item.questionCents) && (item.questionCents ?? 0) > 0 &&
    Number.isSafeInteger(item.maxCents) && item.maxCents >= 0;
}
