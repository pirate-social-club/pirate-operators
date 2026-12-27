import { createSignal, For, Show, untrack } from "solid-js";
import { ModelPicker } from "../../../web/src/shell/trivia-model-picker.tsx";
import { Button } from "../design-system.ts";
import { SetupAlert, SetupField, SetupHeading, SetupShell } from "./setup-shell.tsx";
import {
  creditProblem, preferenceError, dailyLimit, dollars, routerCredit, songEstimate,
  type RouterCheck, type TriviaPreferences,
} from "../../../../packages/community/trivia-settings.ts";

type KeyStatus = "connected" | "declined";
type Failure = "rejected" | "offline";
export type SetupStage =
  | { page: "genius" | "router"; error?: Failure }
  | {
      page: "connected";
      check: RouterCheck;
      model: string;
      dailyCents: number;
      genius: KeyStatus;
      router: KeyStatus;
    }
  | { page: "models"; check: RouterCheck; model?: string; open?: boolean };

interface TriviaSetupProps {
  initial: SetupStage;
  saveOnly?: boolean;
  discard?: () => Promise<void>;
  dir?: "ltr" | "rtl";
  checkGenius: (token: string) => Promise<"ok" | Failure>;
  checkRouter: (key: string) => Promise<RouterCheck | Failure>;
  refresh: () => Promise<RouterCheck | Failure>;
  disconnect: () => Promise<void>;
  enable: (settings: TriviaPreferences, displayedMaxCents: number) => Promise<void | RouterCheck | Failure>;
  onBack: () => void;
  onSkip: () => void;
}

const link = "text-sm font-medium text-primary-text hover:underline disabled:opacity-60";
const keys = "https://openrouter.ai/settings/keys";

// A one-time setup guard, independent of the daily spending cap. The host
// must recheck the same constraint with fresh provider values at activation.
function activationProblem(check: RouterCheck, maxCents: number, saveOnly?: boolean) {
  if (check.balanceCents === null && check.allowanceCents === null) {
    return { message: "Set a key limit of at least $1 to continue.", action: "Set a key limit", href: keys };
  }
  const issue = creditProblem(check, Math.max(100, maxCents));
  if (!issue) return null;
  const message = maxCents > 100
    ? "There must be enough credit for one song."
    : saveOnly ? "At least $1 must be available to save this connection." : "At least $1 must be available to enable trivia.";
  return { message, ...issue };
}

/** The host supplies a checked, secret-free snapshot. A key is never a story arg. */
export function TriviaSetup(props: TriviaSetupProps) {
  const start = untrack(() => props.initial);
  const connected = start.page === "connected" ? start : undefined;
  const [accepted, setAccepted] = createSignal(connected ? connected.genius === "connected" : start.page !== "genius");
  const connectedKey = (name: string) => name === "Genius" ? accepted() : connected?.router === "connected";
  const [returning, setReturning] = createSignal(false);
  const [disconnecting, setDisconnecting] = createSignal(false);
  const [page, setPage] = createSignal(start.page);
  const [secret, setSecret] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<Failure | "save" | "review" | "expired" | undefined>("error" in start ? start.error : undefined);
  const [check, setCheck] = createSignal<RouterCheck | undefined>(start.page === "models" ? start.check : undefined);
  const [model, setModel] = createSignal(start.page === "models" ? start.model ?? "" : "");
  const [open, setOpen] = createSignal(start.page === "models" && !!start.open);
  const initialLimit = ((connected ? connected.dailyCents : 100) / 100).toFixed(2);
  const [amount, setAmount] = createSignal(initialLimit);
  const limit = () => dailyLimit(amount());
  const selected = () => check()?.models.find(item => item.id === model());
  const problem = () => preferenceError(selected(), limit());
  const [preferencesOnly, setPreferencesOnly] = createSignal(false);
  const guard = () => !preferencesOnly() ? check() && activationProblem(check()!, selected()?.maxCents ?? 0, props.saveOnly) : null;
  const unknown = () => check()?.balanceCents === null && check()?.allowanceCents === null;
  const credit = () => routerCredit(check()!);
  const first = () => page() === "genius";
  const checked = () => page() === "models";
  const provider = () => first() ? "Genius" : "OpenRouter";
  let pending = false;
  function reset(next: "genius" | "router") {
    if (pending) return;
    setSecret("");
    setPreferencesOnly(false);
    setPage(next);
    setCheck(undefined);
    setModel(connected?.model ?? "");
    setAmount(initialLimit);
    setOpen(false);
    setError(undefined);
  }
  function clearTransient() {
    if (error() !== "rejected") setError(undefined);
  }
  async function back() {
    if (pending) return;
    setSecret("");
    setError(undefined);
    setOpen(false);
    if (disconnecting()) { setDisconnecting(false); return; }
    if (connected && page() !== "connected") {
      if (props.discard) {
        pending = true;
        setBusy(true);
        try { await props.discard(); }
        finally { pending = false; setBusy(false); }
      }
      setPage("connected");
      setCheck(undefined);
      setModel("");
    } else if (first() || page() === "connected") props.onBack();
    else { setReturning(accepted()); setPage("genius"); }
  }
  async function disconnect() {
    if (pending) return;
    pending = true;
    setBusy(true);
    setError(undefined);
    try { await props.disconnect(); }
    catch { setError("save"); }
    finally { pending = false; setBusy(false); }
  }
  async function run(refresh = false) {
    if (pending || (open() && !refresh)) return;
    if (first() && returning()) {
      setReturning(false);
      setPage(check() ? "models" : "router");
      return;
    }
    if ((!checked() && !secret().trim()) || (checked() && !refresh && (guard() || problem() || error() === "rejected"))) return;
    pending = true;
    setBusy(true);
    setError(undefined);
    const value = secret().trim();
    setSecret("");
    try {
      if (first()) {
        const result = await props.checkGenius(value);
        if (result === "ok") {
          setAccepted(true);
          if (props.saveOnly) { setCheck(undefined); setModel(""); }
          setPage(connected ? "connected" : check() ? "models" : "router");
        } else setError(result);
      } else if (!checked() || refresh) {
        const result = refresh ? await props.refresh() : await props.checkRouter(value);
        if (typeof result === "string") setError(result);
        else {
          setCheck(result);
          setPage("models");
        }
      } else if (selected() && limit()) {
        const result = await props.enable({ model: model(), dailyCents: limit()! }, selected()!.maxCents);
        if (typeof result === "string") setError(result);
        else if (result) { setCheck(result); setError("review"); }
      }
    } catch (failure) {
      if ((failure as { code?: string })?.code === "trivia_check_expired") {
        setReturning(false);
        setPage(connected ? preferencesOnly() ? "connected" : "router" : "genius");
        setPreferencesOnly(false);
        setAccepted(!!connected);
        setModel(connected?.model ?? "");
        setCheck(undefined);
        setOpen(false);
        setError("expired");
      } else setError(checked() && !refresh ? "save" : "offline");
    } finally {
      pending = false;
      setBusy(false);
    }
  }
  return (
    <SetupShell alignTop dir={props.dir}>
      <Show when={page() !== "connected"} fallback={
        <div class="flex flex-col gap-5">
          <SetupHeading count="Connections" title="Song trivia" onBack={back}
            line="Manage the keys connected to this community." />
          <Show when={error() === "expired"}><SetupAlert>The check expired. Try again.</SetupAlert></Show>
          <Show when={disconnecting()} fallback={
            <>
              <For each={["Genius", "OpenRouter"]}>
                {name => (
                  <div class="flex items-center justify-between border-b border-border-soft pb-4">
                    <div>
                      <p class="font-semibold">{name}</p>
                      <p class={connectedKey(name) ? "text-sm text-success" : "text-sm text-destructive-text"}>
                        {connectedKey(name) ? "Connected" : "Declined"}
                      </p>
                    </div>
                    <Button size="sm" variant="outline" aria-label={"Replace " + name} onClick={() => reset(name === "Genius" ? "genius" : "router")}>Replace</Button>
                  </div>
                )}
              </For>
              <p class="flex justify-between gap-2 text-sm">Model <bdi>{connected?.check.models.find(item => item.id === connected.model)?.name ?? "Unavailable"}</bdi></p>
              <Show when={props.saveOnly && connected}>
                {saved => <p class="flex justify-between gap-2 text-sm">{routerCredit(saved().check).label} at last save
                  <bdi>{routerCredit(saved().check).amount}</bdi></p>}
              </Show>
              <Button class="self-start" variant="outline" onClick={() => {
                if (!connected) return;
                setAmount(initialLimit);
                setError(undefined);
                setPreferencesOnly(true);
                setCheck(connected.check);
                setModel(connected.model);
                setPage("models");
              }}>Edit model and limit</Button>
              <button type="button" class="self-start text-sm text-destructive-text" onClick={() => { setError(undefined); setDisconnecting(true); }}>Disconnect trivia</button>
            </>
          }>
            <p>{props.saveOnly ? "Remove both saved keys and the model settings?" : "Remove both keys and stop generating new questions? Published quizzes stay on their songs."}</p>
            <Show when={error()}><SetupAlert>Couldn’t confirm disconnection. Try again.</SetupAlert></Show>
            <div class="flex justify-end gap-3">
              <Button disabled={busy()} variant="outline" onClick={() => { setDisconnecting(false); setError(undefined); }}>Cancel</Button>
              <Button loading={busy()} onClick={() => void disconnect()}>Disconnect</Button>
            </div>
          </Show>
        </div>
      }>
        <form class="flex min-w-0 flex-col gap-5" onSubmit={e => { e.preventDefault(); void run(); }}>
          <SetupHeading
            title={preferencesOnly() ? "Edit model and limit"
              : connected ? first() ? "Replace Genius token" : "Replace OpenRouter key"
              : "Connect " + provider()}
            count={connected ? "Connections" : first() ? "Song trivia · 1 of 2" : "Song trivia · 2 of 2"}
            onBack={back}
            line={returning() ? "Your client access token is connected." : first()
              ? { before: "Create an API client on ", link: { label: "Genius", href: "https://genius.com/api-clients" }, after: ", then copy its client access token. You choose each song separately by URL or ID." }
              : checked() ? "Choose the model that writes your questions."
              : { before: "Create a key on ", link: { label: "OpenRouter", href: keys }, after: " with at least $1 available for trivia." }}
          />
          <Show when={props.saveOnly && first() && !connected && !returning()}>
            <p class="text-sm text-muted-foreground">Posting a song does not start a quiz.</p>
          </Show>
          <Show when={!returning()} fallback={
            <div class="flex justify-between rounded-xl bg-card p-4">Genius <span class="text-success">Connected</span></div>
          }>
            <Show when={checked() && check()} fallback={
              <SetupField
                label={first() ? "Genius client access token" : "OpenRouter API key"}
                type="password"
                value={secret()}
                disabled={busy()}
                onInput={value => { setSecret(value); setError(undefined); }}
                error={error() === "rejected" ? first() ? "Genius declined this token. Copy it again." : "OpenRouter declined this key. Use a standard API key." : undefined}
              />
            }>
              {result => (
                <>
                  <div class="flex flex-col gap-2 text-sm">
                    <div class="flex items-center justify-between">
                      <span class="font-medium">OpenRouter</span>
                      <button type="button" class={link} disabled={busy()} onClick={() => reset("router")}>Change key</button>
                    </div>
                    <div role="status" class="flex flex-col gap-2 rounded-xl bg-card p-4 text-muted-foreground">
                      <Show when={!unknown()}>
                        <div class="flex justify-between gap-2">{credit().label}<bdi class="font-semibold text-foreground">{credit().amount}</bdi></div>
                      </Show>
                      <Show when={result().balanceCents === null}>
                        <p>{unknown() ? "This key can’t read the account balance and has no limit." : "This key can’t read the account balance."}</p>
                      </Show>
                      <Show when={result().balanceCents !== null && result().allowanceCents !== null}>
                        <div class="flex justify-between gap-2">Account balance<bdi class="font-semibold text-foreground">{dollars(result().balanceCents!)}</bdi></div>
                      </Show>
                      <Show when={result().allowanceCents === null && !unknown()}>
                        <p class="text-destructive-text">No key limit. <a class={link} href={keys} target="_blank" rel="noreferrer">Set one on OpenRouter.</a></p>
                      </Show>
                      <Show when={guard()}>{issue => <p class="text-destructive-text">{issue().message}</p>}</Show>
                      <Show when={guard()}>
                        <div class="flex flex-wrap justify-between gap-2">
                          <a href={guard()?.href} class={link} target="_blank" rel="noreferrer">{guard()?.action}</a>
                          <button type="button" class={link} disabled={busy()} onClick={() => void run(true)}>Check again</button>
                        </div>
                      </Show>
                    </div>
                  </div>
                  <ModelPicker check={result()} model={model()} onModel={id => { setModel(id); clearTransient(); }} open={open()} onOpen={setOpen}
                    busy={busy()} onRefresh={() => void run(true)} />
                  <Show when={!open()}>
                    <div class="flex items-center justify-between gap-3">
                      <div class="w-1/2">
                        <SetupField label="Daily limit (USD)" value={amount()} onInput={value => { setAmount(value); clearTransient(); }} inputmode="decimal" disabled={busy()} />
                      </div>
                      <p class="text-sm text-muted-foreground">
                        {selected()?.maxCents && limit() ? songEstimate(limit()!, selected()!.maxCents) : ""}
                      </p>
                    </div>
                    <Show when={selected() && problem()}>
                      <SetupAlert>{problem()}</SetupAlert>
                    </Show>
                    <Show when={limit() && limit()! >= 10000}>
                      <p role="status" class="text-sm text-destructive-text">Check your daily limit of {dollars(limit()!)} before saving.</p>
                    </Show>
                    <p class="text-sm text-muted-foreground">{props.saveOnly
                      ? "Saving the connection keeps quiz generation off. No credits will be spent."
                      : "Open a song’s menu and choose Manage trivia. Only existing Genius annotations are used."}</p>
                  </Show>
                </>
              )}
            </Show>
          </Show>
          <Show when={error() === "offline"}><SetupAlert>Couldn’t reach {provider()}. {checked() ? "Try again." : first() ? "Paste the token again." : "Paste the key again."}</SetupAlert></Show>
          <Show when={error() === "rejected" && checked()}><SetupAlert>OpenRouter declined this key. Change key to continue.</SetupAlert></Show>
          <Show when={error() === "expired"}><SetupAlert>The key check expired. Enter the key again to continue.</SetupAlert></Show>
          <Show when={error() === "review" && !selected()}><SetupAlert>This model is no longer available. Refresh models or choose another.</SetupAlert></Show>
          <Show when={error() === "review" && !guard() && !problem()}><SetupAlert>Pricing changed. Check the new amount before saving.</SetupAlert></Show>
          <Show when={error() === "save"}><SetupAlert>Couldn’t save the settings. Try again.</SetupAlert></Show>
          <Show when={!open()}>
            <div class="flex flex-wrap justify-end gap-3">
              <Button type="button" size="lg" variant="outline" disabled={busy()} onClick={() => {
                if (returning()) setReturning(false);
                else if (connected) back();
                else { setSecret(""); props.onSkip(); }
              }}>{returning() ? "Replace" : connected || props.saveOnly ? "Cancel" : "Skip"}</Button>
              <Button type="submit" size="lg" loading={busy()}
                disabled={busy() || (checked() ? !!guard() || !!problem() || error() === "rejected" : !returning() && !secret().trim())}>
                {error() === "save" ? "Try again" : first() ? connected ? "Replace token" : "Continue" : checked() ? connected ? "Save changes" : props.saveOnly ? "Save" : "Enable trivia" : "Check key"}
              </Button>
            </div>
          </Show>
        </form>
      </Show>
    </SetupShell>
  );
}
