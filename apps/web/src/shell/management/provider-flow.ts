import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { RouterCheck, TriviaPreferences } from "../../../../../packages/community/trivia-settings.ts";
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

type Page = "loading" | "entry" | "connected" | "models" | "disconnect" | "unconfirmed";
type Quote = { checkId: string; check: RouterCheck; editing: boolean };
type Selection = TriviaPreferences & { maxCents: number };

export function providerFlow(kind: Provider, port: ProviderPort, leave: () => void, status: (text: string) => void) {
  const [page, show] = createSignal<Page>("loading");
  const [view, setView] = createSignal<ProviderView>();
  const [quote, setQuote] = createSignal<Quote>();
  const [message, say] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [secret, setSecret] = createSignal("");
  let live = true, pending = false;
  let session: ProviderSession | undefined;
  let mutation: Mutation | undefined;
  const saved = () => view()?.saved;
  const generation = () => view()!.generation;
  const requestId = () => crypto.randomUUID().replaceAll("-", "");

  onCleanup(() => {
    live = false;
    mutation = undefined;
    if (session) void session.dispose().catch(() => {});
  });
  function reset(next: Page, notice = "") {
    setSecret("");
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
    setBusy(true);
    say("");
    try { await work(); }
    catch (error) {
      if (!live) return;
      const code = (error as { code?: string })?.code;
      if (code === "trivia_generation_changed" || code === "trivia_check_expired" || code === "trivia_request_invalid") {
        mutation = undefined;
        await read(code === "trivia_check_expired" ? "Check again. The previous check expired." : "Settings changed. Check again.");
      } else if (mutation) await read();
      else if (code === "trivia_key_invalid") reset("entry", "This value was not accepted.");
      else unavailable();
    } finally {
      pending = false;
      if (live) { setSecret(""); setBusy(false); }
    }
  }
  function failed(result: ProviderResult) {
    if (result.state === "rejected") reset("entry", "This value was not accepted. Try another.");
    else if (result.state === "offline") say("Couldn’t check the connection. Try again.");
    else return false;
    return true;
  }
  function models(result: ProviderResult, editing: boolean) {
    if (!result.check || !result.checkId) return unavailable();
    setQuote({ check: result.check, checkId: result.checkId, editing });
    show("models");
  }
  async function commit(body: Mutation) {
    mutation = body;
    const result = await session!.act(body);
    if (!live) return;
    if (result.state === "connection-saved") return read();
    mutation = undefined;
    if (failed(result)) return;
    if (result.state !== "review" || !quote()) return unavailable();
    models(result, quote()!.editing);
    say("Review the updated credit and prices before saving again.");
  }
  const skip = (again = false) => run(async () => {
    await session!.act({ op: "skip", generation: generation() });
    if (!live) return;
    if (again) reset("entry", "Enter the key again to refresh models.");
    else if (saved()) reset("connected");
    else leave();
  });
  const check = (editing: boolean) => run(async () => {
    const value = secret().trim();
    setSecret("");
    if (!editing && !value) { say("Enter a value to continue."); return; }
    const result = await session!.act(editing ? { op: "refresh", generation: generation() }
      : { op: "check", generation: generation(), secret: value });
    if (!live) return;
    const prior = quote();
    if (editing && prior && result.state === "offline") {
      // The service invalidates its old offer before checking a saved key.
      // Keep the editor and amount, but never submit that stale check ID.
      setQuote({ ...prior, checkId: "" });
      say("Couldn’t refresh models. Refresh again before saving.");
      return;
    }
    if (failed(result)) return;
    if (result.state !== "ok" || !result.checkId) return unavailable();
    if (kind === "genius") {
      await commit({ op: "save", generation: generation(), requestId: requestId(), checkId: result.checkId });
    } else models(result, editing);
  });
  const reload = () => run(() => read());
  queueMicrotask(() => { if (live) void reload(); });
  return {
    page, saved, quote, message, busy, secret, reload,
    enter(value: string) { if (!pending) { setSecret(value); say(""); } },
    check: () => check(false), edit: () => check(true),
    refresh: () => quote()?.editing ? check(true) : skip(true),
    skip: () => skip(),
    replace: () => reset("entry"),
    confirm: () => reset("disconnect"),
    cancel: () => reset("connected"),
    disconnect: () => run(() => commit({ op: "disconnect", generation: generation(), requestId: requestId() })),
    save(selection: Selection) {
      const checkId = quote()?.checkId;
      if (checkId) void run(() => commit({ op: "save", generation: generation(),
        requestId: requestId(), checkId, ...selection }));
    },
  };
}
