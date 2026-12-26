import { createSignal, For, Show } from "solid-js";
import { Button } from "../../design-system.ts";
import {
  budgetProblem, dailyLimit, dollars, routerCredit,
  type RouterCheck, type TriviaPreferences,
} from "../../../../../packages/community/trivia-settings.ts";

export interface TriviaConnection extends TriviaPreferences {
  /** Null is a rejected key. A failed refresh leaves the previous reading intact. */
  check: RouterCheck | null;
  checked: string;
  geniusConnected: boolean;
  spentCents: number;
  songs: number;
  refresh: () => Promise<void>;
  save: (next: TriviaPreferences) => Promise<void>;
}

export function triviaSidebar(connection: TriviaConnection) {
  if (!connection.check) return "Reconnect";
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

const keyHelp = "Replace keys in the setup Wizard under Connections → Song trivia.";
const input = "min-h-11 w-full min-w-0 rounded-xl border border-border bg-background px-3 text-base";

export function TriviaSettings(props: { connection: TriviaConnection }) {
  const data = () => props.connection;
  const [editing, setEditing] = createSignal(false);
  const [model, setModel] = createSignal("");
  const [amount, setAmount] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const selection = () => data().check?.models.find(m => m.id === (editing() ? model() : data().model));
  const credit = () => routerCredit(data().check!);
  const problem = () => data().check && budgetProblem(data().check!, selection(), editing() ? dailyLimit(amount()) : data().dailyCents);
  let pending = false;
  function edit() {
    setModel(data().model);
    setAmount((data().dailyCents / 100).toFixed(2));
    setEditing(true);
    setError("");
  }
  async function update(save: boolean) {
    const dailyCents = dailyLimit(amount());
    if (pending || (save && (problem() || !dailyCents))) return;
    pending = true;
    setBusy(true);
    setError("");
    try {
      if (save && dailyCents) {
        await data().save({ model: model(), dailyCents });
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
            <span class="text-sm font-medium">{data().check ? "Connected" : "Key declined"}</span>
          </div>
          <Show when={data().check} fallback={
            <p role="alert">Replace the OpenRouter key in the setup Wizard under Connections → Song trivia.</p>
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
                  <p class="text-sm">No key limit. <a class="text-primary-text underline" href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">Set one on OpenRouter.</a></p>
                </Show>
                <Show when={problem()?.href}>
                  {href => <a class="text-sm font-medium text-primary-text" href={href()} target="_blank" rel="noreferrer">{problem()?.message}</a>}
                </Show>
                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-border-soft pt-4">
                  <span class="text-sm text-muted-foreground">{data().checked}</span>
                  <Button variant="outline" size="sm" loading={busy()} onClick={() => void update(false)}>Refresh</Button>
                </div>
              </div>
            )}
          </Show>
          <Show when={data().spentCents >= data().dailyCents}>
            <p class="text-sm" role="status">Daily limit reached. Resumes at 00:00 UTC.</p>
          </Show>
          <div class="flex flex-col gap-4">
            <Detail label="Model" value={selection()?.name ?? (data().check ? "Unavailable" : data().model)} />
            <Detail label="Trivia spend today" value={dollars(data().spentCents) + " of " + dollars(data().dailyCents)} />
            <Detail label="Songs today" value={String(data().songs)} />
            <Detail label="Genius" value={data().geniusConnected ? "Connected" : "Reconnect"} />
          </div>
          <Show when={data().check}>
            <Button variant="outline" class="self-start" disabled={busy()} onClick={edit}>Edit model and limit</Button>
            <p class="border-t border-border-soft pt-4 text-sm text-muted-foreground">{keyHelp}</p>
          </Show>
        </>
      }>
        {check => (
          <>
            <div class="flex items-center justify-between gap-3">
              <h2 class="font-semibold">Edit song trivia</h2>
              <Button size="sm" variant="ghost" disabled={busy()} onClick={() => void update(false)}>Refresh models</Button>
            </div>
            <label class="flex min-w-0 flex-col gap-2 text-sm font-medium">
              Model
              <select class={input} value={selection()?.id ?? ""} disabled={busy()} onChange={e => setModel(e.currentTarget.value)}>
                <option value="" disabled>Choose a model</option>
                <For each={check().models}>
                  {item => <option value={item.id}>{item.name} · {dollars(item.maxCents)} / song</option>}
                </For>
              </select>
            </label>
            <div class="flex items-center justify-between gap-3">
              <label class="flex w-1/2 flex-col gap-2 text-sm font-medium">
                Daily limit (USD)
                <input class={input} value={amount()} inputmode="decimal" disabled={busy()} onInput={e => setAmount(e.currentTarget.value)} />
              </label>
              <Show when={dailyLimit(amount()) && selection()?.maxCents}>
                {price => <p class="text-sm text-muted-foreground">About {Math.floor(dailyLimit(amount())! / price())} songs</p>}
              </Show>
            </div>
            <Show when={problem()}>{issue => <p role="alert">{issue().message}</p>}</Show>
            <div class="flex flex-wrap justify-between gap-3">
              <Button variant="outline" disabled={busy()} onClick={() => { setEditing(false); setError(""); }}>Cancel</Button>
              <Button disabled={busy() || !!problem()} onClick={() => void update(true)}>Save changes</Button>
            </div>
          </>
        )}
      </Show>
    </>
  );
}
