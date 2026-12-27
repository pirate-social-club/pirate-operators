import type { JSX } from "@solidjs/web";
import { createSignal, Match, Show, Switch, untrack } from "solid-js";
import {
  creditProblem, dailyLimit, dollars, preferenceError, routerCredit, type RouterCheck, type TriviaPreferences,
} from "../../../../../packages/community/trivia-settings.ts";
import { ModelPicker } from "../trivia-model-picker.tsx";
import type { Provider, ProviderPort } from "./provider-access.ts";
import { providerFlow } from "./provider-flow.ts";

const primary = "min-h-12 rounded-xl bg-primary px-7 font-semibold text-primary-foreground disabled:opacity-50";
const secondary = "min-h-11 rounded-xl border border-border px-4 font-medium disabled:opacity-50";
const field = "min-h-11 w-full rounded-xl border border-border bg-background px-3 text-base";
const alert = "text-sm text-destructive-text";
export const providerNames = { genius: "Genius", openrouter: "OpenRouter" };

function Balance(props: { check: RouterCheck }) {
  return <div class="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm text-muted-foreground">
    <Show when={props.check.allowanceCents !== null}>
      <div class="flex justify-between gap-2">Left on this key<bdi class="font-semibold text-foreground">{dollars(props.check.allowanceCents!)}</bdi></div>
    </Show>
    <div class="flex justify-between gap-2">Account balance<bdi class="font-semibold text-foreground">
      {props.check.balanceCents === null ? "Unavailable" : dollars(props.check.balanceCents)}
    </bdi></div>
  </div>;
}

export function RouterEditor(props: {
  check: RouterCheck;
  initial?: TriviaPreferences;
  editing: boolean;
  expired?: boolean;
  busy: boolean;
  onRefresh(): void;
  onSave(value: TriviaPreferences & { maxCents: number }): void;
}) {
  const [model, select] = createSignal(untrack(() => props.initial?.model ?? ""));
  const [amount, setAmount] = createSignal(untrack(() => ((props.initial?.dailyCents ?? 100) / 100).toFixed(2)));
  const [open, setOpen] = createSignal(false);
  const priced = () => ({ ...props.check, models: props.check.models.map(item =>
    Number.isSafeInteger(item.questionCents) && (item.questionCents ?? 0) > 0 ? item : { ...item, questionCents: undefined }) });
  const selected = () => priced().models.find(item => item.id === model());
  const limit = () => dailyLimit(amount());
  const problem = () => preferenceError(selected(), limit(), true);
  const funding = () => {
    if (props.editing) return;
    const required = Math.max(100, selected()?.maxCents ?? 0);
    if (routerCredit(props.check).cents === null) return "Set a key limit of at least " + dollars(required) + " to verify credit.";
    const issue = creditProblem(props.check, required);
    if (issue) return issue.action + ". At least " + dollars(required) + " must be available.";
  };
  const blocked = () => !!props.expired || props.busy || !!problem() || !!funding() || selected()?.questionCents === undefined;
  function save() {
    const entry = selected(), dailyCents = limit();
    if (!entry || !dailyCents || open() || blocked()) return;
    props.onSave({ model: entry.id, dailyCents, maxCents: entry.maxCents });
  }
  return <>
    <Balance check={props.check} />
    <Show when={funding()}>{reason => <p role="alert" class={alert}>{reason()}</p>}</Show>
    <ModelPicker perQuestion check={priced()} model={model()} onModel={select} open={open()} onOpen={setOpen}
      busy={props.busy} onRefresh={props.onRefresh} />
    <Show when={!open()}>
      <label class="flex flex-col gap-2 text-sm font-medium">
        <span>Daily limit (USD) <span class="text-destructive-text" aria-hidden="true">*</span></span>
        <input class={field} inputmode="decimal" autocomplete="off" required value={amount()} disabled={props.busy}
          onInput={event => setAmount(event.currentTarget.value)} />
      </label>
      <Show when={selected() && problem()}>{reason => <p role="alert" class={alert}>{reason()}</p>}</Show>
      <button type="button" class={primary + " self-end"} disabled={blocked()} onClick={save}>Save</button>
    </Show>
  </>;
}

interface Entry {
  title: string;
  label: string;
  action: string;
  line: { before: string; link: { label: string; href: string }; after: string };
  value: string;
  onInput(value: string): void;
  onAction(): void;
  onSkip(): void;
  busy: boolean;
}
export interface ProviderLayout {
  heading(title: string): JSX.Element;
  entry(props: Entry): JSX.Element;
}

function EntryForm(props: Entry) {
  return <>
    <p class="text-sm text-muted-foreground">{props.line.before}
      <a class="text-primary-text underline" href={props.line.link.href} target="_blank" rel="noreferrer">{props.line.link.label}</a>
      {props.line.after}</p>
    <label class="flex flex-col gap-2 text-sm font-medium">{props.label}
      <input type="password" class={field} autocomplete="off" spellcheck={false} value={props.value}
        disabled={props.busy} onInput={event => props.onInput(event.currentTarget.value)} />
    </label>
    <div class="flex justify-end gap-3">
      <button class={secondary} disabled={props.busy} onClick={props.onSkip}>Skip</button>
      <button class={primary} disabled={props.busy || !props.value.trim()} onClick={props.onAction}>{props.action}</button>
    </div>
  </>;
}

// Mount keyed by the granted page capability. A session owns only its own
// check, so leaving cannot discard a simultaneous replacement in another tab.
export function ProviderPage(props: {
  kind: Provider; port: ProviderPort; onLeave(): void; onStatus(value: string): void; layout?: ProviderLayout;
}) {
  const ui = providerFlow(props.kind, props.port, props.onLeave, props.onStatus);
  const genius = props.kind === "genius";
  const name = providerNames[props.kind];
  const settings = () => {
    const saved = ui.saved();
    return saved && saved !== true ? saved : undefined;
  };
  const heading = (title: string) => props.layout?.heading(title);
  const entry = () => {
    const form: Entry = {
      title: ui.saved() ? "Replace " + name + (genius ? " token" : " key") : "Connect " + name,
      label: genius ? "Client access token" : "OpenRouter key", action: genius ? "Save" : "Continue",
      line: genius ? { before: "Create an API client on ", link: { label: name, href: "https://genius.com/api-clients" }, after: " and copy its token." }
        : { before: "Create a key on ", link: { label: name, href: "https://openrouter.ai/settings/keys" }, after: " with at least $1 of credit." },
      get busy() { return ui.busy(); },
      get value() { return ui.secret(); },
      onInput: ui.enter, onAction: ui.check, onSkip: ui.skip,
    };
    return props.layout ? props.layout.entry(form) : <EntryForm {...form} />;
  };
  return <>
    <Switch>
      <Match when={ui.page() === "entry"}>{entry()}</Match>
      <Match when={ui.page() === "models" && ui.quote()}>
        {quote => <>
          {heading(quote().editing ? "Edit model and limit" : "Connect OpenRouter")}
          <RouterEditor check={quote().check} initial={quote().editing ? settings() : undefined}
            editing={quote().editing} expired={!quote().checkId} busy={ui.busy()} onRefresh={ui.refresh} onSave={ui.save} />
          <button class={secondary + " self-start"} disabled={ui.busy()} onClick={ui.skip}>Skip</button>
        </>}
      </Match>
      <Match when={ui.page() === "connected"}>
        {heading(name)}
        <p role="status" class="font-semibold">Connected</p>
        <Show when={settings()}>{data => <>
          <p class="text-sm text-muted-foreground">Credit at last save</p>
          <Balance check={data().check} />
          <dl class="flex flex-col gap-3 text-sm">
            <div class="flex justify-between gap-3"><dt>Model</dt><dd class="break-words text-end">
              {data().check.models.find(item => item.id === data().model)?.name ?? "Model unavailable"}
            </dd></div>
            <div class="flex justify-between gap-3"><dt>Daily limit</dt><dd>{dollars(data().dailyCents)}</dd></div>
          </dl>
          <button class={secondary} disabled={ui.busy()} onClick={ui.edit}>Edit model and limit</button>
        </>}</Show>
        <div class="flex flex-wrap justify-between gap-3">
          <button class={secondary} disabled={ui.busy()} onClick={ui.replace}>{genius ? "Replace token" : "Replace key"}</button>
          <button class="min-h-11 font-medium text-destructive-text" disabled={ui.busy()} onClick={ui.confirm}>Disconnect</button>
        </div>
      </Match>
      <Match when={ui.page() === "disconnect"}>
        {heading(name)}
        <p>Disconnect {name} from this community?</p>
        <div class="flex flex-wrap justify-end gap-3">
          <button class={secondary} disabled={ui.busy()} onClick={ui.cancel}>Cancel</button>
          <button class={secondary + " text-destructive-text"} disabled={ui.busy()} onClick={ui.disconnect}>Disconnect {name}</button>
        </div>
      </Match>
      <Match when={ui.page() === "unconfirmed"}>
        {heading(name)}
        <button class={secondary} disabled={ui.busy()} onClick={ui.reload}>Check again</button>
      </Match>
      <Match when={ui.page() === "loading"}>{heading(name)}<p role="status">Checking…</p></Match>
    </Switch>
    <Show when={ui.message()}>{message => <p class={alert} role="alert">{message()}</p>}</Show>
  </>;
}
