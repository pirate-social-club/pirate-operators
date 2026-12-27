import { ModelPicker } from "../trivia-model-picker.tsx";
import { createSignal, For, Show } from "solid-js";
import { Button } from "../../design-system.ts";
import {
  preferenceError, creditProblem, dailyLimit, dollars, routerCredit, songEstimate,
  type RouterCheck, type TriviaPreferences,
} from "../../../../../packages/community/trivia-settings.ts";
import { maxPreparedLanguages, preparedLanguages, type PreparedLanguage } from "../../../../../packages/community/song-trivia.ts";

interface Settings extends TriviaPreferences {
  /** Omitted on hosts without prepared language preferences. */
  prepared?: readonly PreparedLanguage[];
}

export interface TriviaConnection extends Settings {
  /** Null is a rejected key. A failed refresh leaves the previous reading intact. */
  check: RouterCheck | null;
  modelName: string;
  checked: string;
  geniusConnected: boolean;
  spentCents: number;
  songs: number;
  refresh: () => Promise<void>;
  save: (next: Settings) => Promise<void>;
}

export function triviaSidebar(connection: TriviaConnection) {
  if (!connection.check || !connection.geniusConnected) return "Reconnect";
  if (!connection.check.models.some(item => item.id === connection.model)) return "Choose model";
  const credit = routerCredit(connection.check);
  if (credit.cents === null) return "Connected";
  return (connection.check.allowanceCents === null ? "Account " : "Key ") + credit.amount;
}

function Detail(props: { label: string; value: string }) {
  return (
    <div class="flex justify-between gap-3 text-sm">
      <span class="text-muted-foreground">{props.label}</span>
      <bdi class="min-w-0 break-words text-end font-semibold tabular-nums">{props.value}</bdi>
    </div>
  );
}

const keyHelp = "Replace keys in Community setup under Connections → Song trivia.";
const input = "min-h-11 w-full min-w-0 rounded-xl border border-border bg-background px-3 text-base";

export function TriviaSettings(props: { connection: TriviaConnection }) {
  const data = () => props.connection;
  const [editing, setEditing] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  const [model, setModel] = createSignal("");
  const [amount, setAmount] = createSignal("");
  const [languages, setLanguages] = createSignal<readonly PreparedLanguage[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const selection = () => data().check?.models.find(m => m.id === (editing() ? model() : data().model));
  const credit = () => routerCredit(data().check!);
  const problem = () => preferenceError(selection(), dailyLimit(amount()));
  const funding = () => data().check && creditProblem(data().check!, selection()?.maxCents ?? 1);
  const stopped = () => selection() && data().dailyCents - data().spentCents < selection()!.maxCents;
  const reset = () => {
    const next = new Date();
    next.setUTCHours(24, 0, 0, 0);
    return next.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  };
  let pending = false;
  function edit() {
    setOpen(false);
    setModel(data().model);
    setLanguages(data().prepared ?? []);
    setAmount((data().dailyCents / 100).toFixed(2));
    setEditing(true);
    setError("");
  }
  async function update(save: boolean) {
    const dailyCents = dailyLimit(amount());
    if (pending || (save && (open() || problem() || !dailyCents))) return;
    pending = true;
    setBusy(true);
    setError("");
    try {
      if (save && dailyCents) {
        await data().save({ model: model(), dailyCents,
          ...(data().prepared ? { prepared: languages() } : {}),
        });
        setEditing(false);
      } else await data().refresh();
    } catch {
      setError(save ? "Couldn’t save these changes. Try again." : "Couldn’t refresh. Showing the last reading.");
    } finally {
      pending = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Show when={error()}><p role="alert" class="text-destructive-text">{error()}</p></Show>
      <Show when={editing() && data().check} fallback={
        <>
          <div class="flex items-center justify-between gap-3">
            <h2 class="font-semibold">OpenRouter</h2>
            <span class={data().check ? "text-sm font-medium text-success" : "text-sm font-medium text-destructive-text"}>{data().check ? "Connected" : "Key declined"}</span>
          </div>
          <Show when={data().check} fallback={
            <div class="flex flex-col items-start gap-4">
              <p role="alert">Replace the OpenRouter key in Community setup under Connections → Song trivia.</p>
              <Button variant="outline" size="sm" loading={busy()} onClick={() => void update(false)}>Check again</Button>
            </div>
          }>
            {check => (
              <div class="flex flex-col gap-4 rounded-xl bg-card p-5">
                <div role="status" class="flex flex-col gap-1">
                  <span class="text-sm text-muted-foreground">{credit().label}</span>
                  <bdi class="text-2xl font-semibold tabular-nums">{credit().amount}</bdi>
                </div>
                <Show when={check().balanceCents !== null && check().allowanceCents !== null}>
                  <Detail label="Account balance" value={dollars(check().balanceCents!)} />
                </Show>
                <Show when={check().balanceCents === null}>
                  <p class="text-sm text-muted-foreground">This key can’t read the account balance.</p>
                </Show>
                <Show when={check().allowanceCents === null}>
                  <p class="text-sm text-destructive-text">No key limit. <a class="text-primary-text underline" href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">Set one on OpenRouter.</a></p>
                </Show>
                <Show when={funding()?.href}>
                  {href => <a class="text-sm font-medium text-primary-text" href={href()} target="_blank" rel="noreferrer">{funding()?.action}</a>}
                </Show>
                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-border-soft pt-4">
                  <span class="text-sm text-muted-foreground">{data().checked}</span>
                  <Button variant="outline" size="sm" loading={busy()} onClick={() => void update(false)}>Refresh</Button>
                </div>
              </div>
            )}
          </Show>
          <Show when={!data().geniusConnected}>
            <p role="alert" class="text-destructive-text">Trivia paused. Reconnect Genius in Community setup.</p>
          </Show>
          <Show when={data().check && !selection()}>
            <p role="alert" class="text-destructive-text">Model unavailable. Choose another model to resume trivia.</p>
          </Show>
          <Show when={stopped()}>
            <p class="text-sm text-destructive-text" role="status">Daily limit reached. Resumes at {reset()}.</p>
          </Show>
          <div class="flex flex-col gap-4">
            <Detail label="Model" value={selection()?.name ?? (data().check ? "Unavailable" : data().modelName)} />
            <Show when={data().prepared}>
              {selected => <Detail label="Quiz languages" value={selected().length
                ? "English, " + preparedLanguages.filter(item => selected().includes(item.code)).map(item => item.label).join(", ")
                : "English only"} />}
            </Show>
            <Detail label="Trivia spend today" value={dollars(data().spentCents) + " of " + dollars(data().dailyCents)} />
            <Detail label="Songs today" value={String(data().songs)} />
            <Detail label="Genius" value={data().geniusConnected ? "Connected" : "Reconnect"} />
          </div>
          <Show when={data().check}>
            <Button variant="outline" class="self-start" disabled={busy()} onClick={edit}>{selection() ? "Edit model and limit" : "Choose another model"}</Button>
            <p class="border-t border-border-soft pt-4 text-sm text-muted-foreground">{keyHelp}</p>
          </Show>
        </>
      }>
        {check => (
          <form class="flex min-w-0 flex-col gap-5" onSubmit={event => { event.preventDefault(); void update(true); }}>
            <h2 class="font-semibold">Edit song trivia</h2>
            <ModelPicker check={check()} model={model()} onModel={setModel} open={open()} onOpen={setOpen}
              busy={busy()} onRefresh={() => void update(false)} />
            <Show when={!open()}>
              <div class="flex items-center justify-between gap-3">
                <label class="flex w-1/2 flex-col gap-2 text-sm font-medium">
                  <span>Daily limit (USD)<span aria-hidden="true" class="text-destructive-text"> *</span></span>
                  <input class={input} value={amount()} inputmode="decimal" disabled={busy()} onInput={e => setAmount(e.currentTarget.value)} />
                </label>
                <Show when={!languages().length && dailyLimit(amount()) && selection()?.maxCents}>
                  {price => <p class="text-sm text-muted-foreground">{songEstimate(dailyLimit(amount())!, price())}</p>}
                </Show>
              </div>
              <Show when={data().prepared}>
                <details>
                  <summary class="cursor-pointer text-sm font-medium">Prepared languages</summary>
                  <p class="my-2 text-sm text-muted-foreground">English is always available. Choose up to three translations for future quizzes. Saving won’t start a translation.</p>
                  <For each={preparedLanguages}>{item => (
                    <label class="flex min-h-11 items-center gap-3 text-sm">
                      <input type="checkbox" checked={languages().includes(item.code)}
                        disabled={busy() || (languages().length >= maxPreparedLanguages && !languages().includes(item.code))}
                        onChange={event => {
                          const next = new Set(languages());
                          if (!event.currentTarget.checked) next.delete(item.code);
                          else if (next.size < maxPreparedLanguages) next.add(item.code);
                          setLanguages(preparedLanguages.map(language => language.code).filter(code => next.has(code)));
                        }} />
                      {item.label}
                    </label>
                  )}</For>
                </details>
                <Show when={languages().length}>
                  <p class="text-sm text-muted-foreground">The model estimate covers English only. Translation pricing is unavailable in this preview.</p>
                </Show>
              </Show>
              <Show when={dailyLimit(amount()) && dailyLimit(amount())! >= 10000}>
                <p role="status" class="text-sm text-destructive-text">Check your daily limit of {dollars(dailyLimit(amount())!)} before saving.</p>
              </Show>
              <Show when={selection() && problem()}>{issue => <p role="alert" class="text-destructive-text">{issue()}</p>}</Show>
              <Show when={funding()}>{issue => <a class="text-sm text-primary-text underline" href={issue().href} target="_blank" rel="noreferrer">{issue().action}</a>}</Show>
              <div class="flex flex-wrap justify-between gap-3">
                <Button type="button" variant="outline" disabled={busy()} onClick={() => { setEditing(false); setError(""); }}>Cancel</Button>
                <Button type="submit" disabled={busy() || !!problem()}>Save changes</Button>
              </div>
            </Show>
          </form>
        )}
      </Show>
    </>
  );
}
