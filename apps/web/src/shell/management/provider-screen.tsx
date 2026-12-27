import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Match, Show, Switch, untrack } from "solid-js";
import {
  creditProblem, dailyLimit, dollars, preferenceError, routerCredit, type RouterCheck, type TriviaPreferences,
} from "../../../../../packages/community/trivia-settings.ts";
import { Button, Modal, ModalContent, ModalFooter, ModalHeader, ModalTitle } from "../../design-system.ts";
import { KeyField } from "../connection-key.tsx";
import { ModelPicker } from "../trivia-model-picker.tsx";
import type { Provider, ProviderPort } from "./provider-access.ts";
import { onProviderRevoked, providerFlow, providerLabel } from "./provider-flow.ts";
import type { LinkLine, ProviderControls, ProviderLayout as Layout } from "./provider-presentation.ts";

const field = "min-h-11 w-full rounded-xl border border-border bg-background px-3 text-base";
const alert = "text-sm text-destructive-text";
export const providerNames = { genius: "Genius", openrouter: "OpenRouter" };

function Balance(props: { check: RouterCheck; timing?: string }) {
  return <div class="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm text-muted-foreground">
    <Show when={props.timing}><p>{props.timing}</p></Show>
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
  timing?: string;
  editing: boolean;
  expired?: boolean;
  secondary?: JSX.Element;
  readOnly?: boolean;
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
  const unchanged = () => props.editing && props.initial?.model === model() && props.initial?.dailyCents === limit();
  const blocked = () => unchanged() || !!props.expired || props.busy || !!problem() || !!funding() || selected()?.questionCents === undefined;
  function save() {
    const entry = selected(), dailyCents = limit();
    if (!entry || !dailyCents || open() || blocked()) return;
    props.onSave({ model: entry.id, dailyCents, maxCents: entry.maxCents });
  }
  return <>
    <Balance check={props.check} timing={props.timing} />
    <Show when={funding()}>{reason => <p role="alert" class={alert}>{reason()}</p>}</Show>
    <div class={props.readOnly ? "flex flex-col gap-6 [&_button:disabled]:opacity-50 [&_input:disabled]:opacity-50" : "contents"}>
      <ModelPicker perQuestion refreshLabel="Refresh" check={priced()} model={model()} onModel={select} open={open()} onOpen={setOpen}
        busy={props.busy} onRefresh={props.onRefresh} />
      <Show when={!open()}>
        <label class="flex flex-col gap-2 text-sm font-medium">
          <span>Daily limit (USD) <span class="text-destructive-text" aria-hidden="true">*</span></span>
          <input class={field} inputmode="decimal" autocomplete="off" required value={amount()} disabled={props.busy}
            onInput={event => setAmount(event.currentTarget.value)} />
        </label>
        <Show when={selected() && problem()}>{reason => <p role="alert" class={alert}>{reason()}</p>}</Show>
      </Show>
    </div>
    <Show when={!open() && !props.readOnly}>
      <div class="flex flex-wrap justify-end gap-3">
        {props.secondary}
        <Button type="button" size="lg" class="px-7" disabled={blocked()} onClick={save}>Save</Button>
      </div>
    </Show>
  </>;
}

export type ProviderLayout = Layout<JSX.Element>;
export interface DisconnectQuestion {
  title?: string;
  cancel(): void;
}

// Mount keyed by the granted page capability. A session owns only its own check.
export function ProviderPage(props: {
  kind: Provider; port: ProviderPort; onLeave(): void; onStatus(value: string): void; layout?: ProviderLayout;
  onQuestion?(question: DisconnectQuestion | undefined): void;
}) {
  const kind = untrack(() => props.kind);
  const ui = providerFlow(kind, untrack(() => props.port), () => props.onLeave(), value => props.onStatus(value));
  const genius = kind === "genius";
  const name = providerNames[kind];
  const title = "Disconnect " + name + "?";
  let trigger: HTMLButtonElement | undefined;
  let cancel: HTMLElement | undefined;
  createEffect(ui.confirming, open => {
    if (!open || !props.onQuestion) return;
    const question = props.onQuestion;
    question({ cancel: ui.cancel });
    return () => question(undefined);
  });
  const label = genius ? "Client access token" : "OpenRouter key";
  const line = genius
    ? { before: "Create an API client on ", link: { label: name, href: "https://genius.com/api-clients" }, after: " and copy its token." }
    : { before: "Create a key on ", link: { label: name, href: "https://openrouter.ai/settings/keys" }, after: " with at least $1 of credit." };
  const settings = () => {
    const saved = ui.saved();
    return saved && saved !== true ? saved : undefined;
  };
  const connected = () => ui.page() === "connected";
  const typing = () => ui.page() === "entry";
  const heading = (title: string, help?: LinkLine) => props.layout
    ? props.layout.heading(title, help, () => ui.confirming() ? ui.cancel() : props.onLeave())
    : help &&
    <p class="text-sm text-muted-foreground">{help.before}
      <a class="font-medium text-primary-text underline underline-offset-4" href={help.link.href} target="_blank" rel="noreferrer">{help.link.label}</a>
      {help.after}</p>;
  const other = () => <Show when={ui.saved()} fallback={
    <Show when={props.layout}><Button type="button" size="lg" variant="outline" disabled={ui.busy()} onClick={ui.skip}>Skip</Button></Show>
  }>
    <Button type="button" size="lg" variant="outline" disabled={ui.busy() || !connected()} onClick={event => {
      trigger = event.currentTarget;
      ui.confirm();
    }}>Disconnect</Button>
  </Show>;

  return <Switch>
    <Match when={ui.page() === "loading"}>{heading(name)}<p role="status">Checking…</p></Match>
    <Match when={ui.page() === "unconfirmed"}>
      {heading(name)}
      <p class={alert} role="alert">{ui.message()}</p>
      <Button type="button" class="self-end" size="lg" variant="outline" disabled={ui.busy()} onClick={ui.reload}>Check again</Button>
    </Match>
    <Match when={typing() || connected() || ui.page() === "models"}>
      {heading(ui.saved() ? name : "Connect " + name, typing() ? line : undefined)}
      <KeyField label={label} state={typing() ? ui.saved() ? "replacing" : "empty" : connected() ? "saved" : "checked"}
        busy={ui.busy()} focusOrigin={ui.focusOrigin} value={ui.secret()} ending={ui.ending()}
        checkedEnding={ui.quote()?.ending} onInput={ui.enter} onReplace={ui.replace}
        onKeep={ui.saved() ? ui.keep : undefined} error={typing() && ui.refused() ? ui.message() : undefined}
        notice={typing() && !ui.refused() ? ui.message() : undefined} />
      <Show when={!typing() && ui.message()}>{message => <p class={alert} role="alert">{message()}</p>}</Show>
      <Show when={settings()} keyed>{saved => <>
        <Show when={ui.page() !== "models" && ui.page()} keyed>{mode =>
          <RouterEditor editing initial={saved} check={ui.quote()?.check ?? saved.check}
            timing={ui.quote() && ui.quote()?.check !== saved.check ? "Credit at last check" : "Credit at last save"}
            readOnly={mode === "entry"} expired={ui.quote()?.checkId === ""} busy={ui.busy() || mode === "entry"}
            onRefresh={ui.refresh} onSave={ui.save} secondary={other()} />
        }</Show>
      </>}</Show>
      <Show when={ui.page() === "models" && ui.quote()}>
        {quote => <RouterEditor check={quote().check} editing={false} busy={ui.busy()}
          onRefresh={ui.refresh} onSave={ui.save} secondary={other()} />}
      </Show>
      <Show when={genius || typing()}>
        <div class="flex flex-wrap justify-end gap-3">
          {other()}
          <Show when={typing()}>
            <Button type="button" size="lg" class="px-7" disabled={ui.busy() || !ui.secret().trim()}
              onClick={ui.check}>{genius ? "Save" : "Check"}</Button>
          </Show>
        </div>
      </Show>
      <Show when={ui.confirming()}>
        <Modal open onOpenChange={open => { if (!open) ui.cancel(); }}>
          <ModalContent mobileSide="bottom" hideCloseButton
            class="gap-5 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] md:max-w-[440px]"
            onOpenAutoFocus={event => {
              event.preventDefault();
              cancel?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={event => {
              event.preventDefault();
              if (!ui.confirming() && trigger?.isConnected) trigger.focus({ preventScroll: true });
            }}>
            <ModalHeader class="pe-0 max-md:text-center"><ModalTitle>{title}</ModalTitle></ModalHeader>
            <ModalFooter class="gap-3 max-md:flex-col-reverse">
              <Button ref={(el: HTMLElement) => { cancel = el; }} size="lg" variant="outline" disabled={ui.busy()} onClick={ui.cancel}>Cancel</Button>
              <Button size="lg" variant="destructive" loading={ui.busy()} onClick={ui.disconnect}>Disconnect</Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      </Show>
    </Match>
  </Switch>;
}

export const providerControls: ProviderControls<JSX.Element> = {
  onProviderRevoked,
  providerLabel,
  ProviderPage,
};
