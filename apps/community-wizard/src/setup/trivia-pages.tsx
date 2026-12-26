import { createSignal, For, Show, untrack } from "solid-js";
import { Button, IconCaretRight } from "../design-system.ts";
import { SetupAlert, SetupField, SetupHeading, SetupShell } from "./setup-shell.tsx";
import {
  budgetProblem, dailyLimit, dollars, routerCredit,
  type RouterCheck, type TriviaPreferences,
} from "../../../../packages/community/trivia-settings.ts";

type Failure = "rejected" | "offline";
export type SetupStage =
  | { page: "genius" | "router"; error?: Failure }
  | { page: "models"; check: RouterCheck; model?: string; open?: boolean };

interface TriviaSetupProps {
  initial: SetupStage;
  dir?: "ltr" | "rtl";
  checkGenius: (token: string) => Promise<"ok" | Failure>;
  checkRouter: (key: string) => Promise<RouterCheck | Failure>;
  refresh: () => Promise<RouterCheck | Failure>;
  enable: (settings: TriviaPreferences) => Promise<void>;
  onBack: () => void;
  onSkip: () => void;
}

const link = "text-sm font-medium text-primary-text hover:underline disabled:opacity-60";
const keys = "https://openrouter.ai/settings/keys";

function ModelPicker(props: {
  check: RouterCheck;
  model: string;
  onModel: (value: string) => void;
  busy: boolean;
  open: boolean;
  onOpen: (value: boolean) => void;
  onRefresh: () => void;
}) {
  const [filter, setFilter] = createSignal("");
  const selected = () => props.check.models.find(item => item.id === props.model);
  const results = () => props.check.models.filter(item =>
    (item.name + " " + item.id).toLowerCase().includes(filter().toLowerCase().trim()));
  let trigger: HTMLButtonElement | undefined;
  function close() {
    props.onOpen(false);
    setFilter("");
    queueMicrotask(() => trigger?.focus());
  }
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-medium">Model <span aria-hidden="true" class="text-destructive-text">*</span></span>
        <button type="button" class={link} disabled={props.busy} onClick={props.onRefresh}>Refresh models</button>
      </div>
      <Show when={props.open} fallback={
        <>
          <button
            ref={el => { trigger = el; }}
            type="button"
            class="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-start"
            disabled={props.busy || !props.check.models.length}
            onClick={() => props.onOpen(true)}
          >
            <span class="min-w-0 break-words">{selected()?.name ?? "Choose a model"}</span>
            <IconCaretRight aria-hidden="true" class="size-4 shrink-0 rotate-90 text-muted-foreground" />
          </button>
          <p role="status" class="min-h-5 text-sm leading-5 text-muted-foreground">
            {!props.check.models.length ? "No compatible models. Refresh models or change key."
              : selected() ? "Up to " + dollars(selected()!.maxCents) + " per song to write and check."
              : props.model ? "Model unavailable. Choose another." : "Prices include writing and checking."}
          </p>
        </>
      }>
        <div
          class="flex flex-col gap-2 rounded-xl border border-border p-3"
          onKeyDown={event => { if (event.key === "Escape") close(); }}
          ref={el => queueMicrotask(() => el.querySelector("input")?.focus())}
        >
          <SetupField label="Search models" optional value={filter()} onInput={setFilter} />
          <div class="flex max-h-48 flex-col overflow-y-auto">
            <For each={results()} fallback={<p role="status" class="text-sm text-muted-foreground">No matching models.</p>}>
              {item => (
                <button
                  type="button"
                  class="flex min-h-11 shrink-0 items-center justify-between gap-3 rounded-lg px-1 py-2 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  disabled={props.busy}
                  onClick={() => { props.onModel(item.id); close(); }}
                >
                  <span class="min-w-0 break-words">{item.name}<bdi class="block break-all text-xs text-muted-foreground">{item.id}</bdi></span>
                  <span class="shrink-0 text-sm text-muted-foreground">{dollars(item.maxCents)} / song</span>
                </button>
              )}
            </For>
          </div>
          <button type="button" class={link} onClick={close}>Cancel</button>
        </div>
      </Show>
    </div>
  );
}

/** The host supplies a checked, secret-free snapshot. A key is never a story arg. */
export function TriviaSetup(props: TriviaSetupProps) {
  const start = untrack(() => props.initial);
  const [page, setPage] = createSignal(start.page);
  const [secret, setSecret] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<Failure | "save" | undefined>(start.page === "models" ? undefined : start.error);
  const [check, setCheck] = createSignal<RouterCheck | undefined>(start.page === "models" ? start.check : undefined);
  const [model, setModel] = createSignal(start.page === "models" ? start.model ?? "" : "");
  const [open, setOpen] = createSignal(start.page === "models" && !!start.open);
  const [amount, setAmount] = createSignal("1.00");
  const limit = () => dailyLimit(amount());
  const selected = () => check()?.models.find(item => item.id === model());
  const problem = () => check() && budgetProblem(check()!, selected(), limit());
  const credit = () => routerCredit(check()!);
  const first = () => page() === "genius";
  const checked = () => page() === "models";
  const provider = () => first() ? "Genius" : "OpenRouter";
  let pending = false;
  function reset(next: "genius" | "router") {
    if (pending) return;
    setSecret("");
    setPage(next);
    setCheck(undefined);
    setModel("");
    setOpen(false);
    setError(undefined);
  }
  function back() {
    if (pending) return;
    if (first()) { setSecret(""); props.onBack(); }
    else reset("genius");
  }
  async function run(refresh = false) {
    if (pending || (!checked() && !secret().trim()) || (checked() && !refresh && problem())) return;
    pending = true;
    setBusy(true);
    setError(undefined);
    const value = secret().trim();
    setSecret("");
    try {
      if (first()) {
        const result = await props.checkGenius(value);
        if (result === "ok") setPage("router");
        else setError(result);
      } else if (!checked() || refresh) {
        const result = refresh ? await props.refresh() : await props.checkRouter(value);
        if (typeof result === "string") setError(result);
        else {
          setCheck(result);
          setPage("models");
        }
      } else if (selected() && limit()) {
        await props.enable({ model: model(), dailyCents: limit()! });
      }
    } catch {
      setError(checked() && !refresh ? "save" : "offline");
    } finally {
      pending = false;
      setBusy(false);
    }
  }
  return (
    <SetupShell alignTop dir={props.dir}>
      <div class="flex min-w-0 flex-col gap-5">
        <SetupHeading
          title={"Connect " + provider()}
          count={first() ? "Song trivia · 1 of 2" : "Song trivia · 2 of 2"}
          onBack={back}
          line={first()
            ? { before: "Create an API client on ", link: { label: "Genius", href: "https://genius.com/api-clients" }, after: ", then copy its client access token." }
            : checked() ? "Choose the model that writes your questions."
            : { before: "Create a key on ", link: { label: "OpenRouter", href: keys }, after: " with a credit limit." }}
        />
        <Show when={check()} fallback={
          <SetupField
            label={first() ? "Genius client access token" : "OpenRouter API key"}
            type="password"
            value={secret()}
            disabled={busy()}
            onInput={value => { setSecret(value); setError(undefined); }}
            error={error() === "rejected" ? first() ? "Genius declined this token. Copy it again." : "OpenRouter declined this key. Copy it again." : undefined}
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
                  <div class="flex justify-between gap-2">{credit().label}<bdi class="font-semibold text-foreground">{credit().amount}</bdi></div>
                  <Show when={result().balanceCents === null}>
                    <p>This key can’t read the account balance.</p>
                  </Show>
                  <Show when={result().balanceCents !== null && result().allowanceCents !== null}>
                    <div class="flex justify-between gap-2">Account balance<bdi class="font-semibold text-foreground">{dollars(result().balanceCents!)}</bdi></div>
                  </Show>
                  <Show when={result().allowanceCents === null}>
                    <p>No key limit. <a class={link} href={keys} target="_blank" rel="noreferrer">Set one on OpenRouter.</a></p>
                  </Show>
                  <Show when={problem()?.href}>
                    <div class="flex flex-wrap justify-between gap-2">
                      <a href={problem()?.href} class={link} target="_blank" rel="noreferrer">{problem()?.message}</a>
                      <button type="button" class={link} disabled={busy()} onClick={() => void run(true)}>Check again</button>
                    </div>
                  </Show>
                </div>
              </div>
              <ModelPicker check={result()} model={model()} onModel={setModel} open={open()} onOpen={setOpen}
                busy={busy()} onRefresh={() => void run(true)} />
              <Show when={!open()}>
                <div class="flex items-center justify-between gap-3">
                  <div class="w-1/2">
                    <SetupField label="Daily limit (USD)" value={amount()} onInput={setAmount} inputmode="decimal" disabled={busy()} />
                  </div>
                  <p class="text-sm text-muted-foreground">
                    {selected()?.maxCents && limit() ? "About " + Math.floor(limit()! / selected()!.maxCents) + " songs" : ""}
                  </p>
                </div>
                <Show when={selected() && problem() && !problem()?.href}>
                  <SetupAlert>{problem()?.message}</SetupAlert>
                </Show>
                <p class="text-sm text-muted-foreground">Only new songs get a quiz.</p>
              </Show>
            </>
          )}
        </Show>
        <Show when={error() === "offline"}><SetupAlert>Couldn’t reach {provider()}. Try again.</SetupAlert></Show>
        <Show when={error() === "rejected" && checked()}><SetupAlert>OpenRouter declined this key. Change key to continue.</SetupAlert></Show>
        <Show when={error() === "save"}><SetupAlert>Couldn’t confirm the save. Check your settings.</SetupAlert></Show>
        <Show when={!open()}>
          <div class="flex flex-wrap justify-end gap-3">
            <Button type="button" size="lg" variant="outline" disabled={busy()} onClick={() => { setSecret(""); props.onSkip(); }}>Skip</Button>
            <Button type="button" size="lg" loading={busy()} onClick={() => void run()}
              disabled={busy() || (checked() ? !!problem() || !!error() : !secret().trim())}>
              {first() ? "Continue" : checked() ? "Enable trivia" : "Check key"}
            </Button>
          </div>
        </Show>
      </div>
    </SetupShell>
  );
}
