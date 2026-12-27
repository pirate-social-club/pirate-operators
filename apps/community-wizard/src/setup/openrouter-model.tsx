import { createSignal, Show } from "solid-js";
import { ModelPicker } from "../../../web/src/shell/trivia-model-picker.tsx";
import { dailyLimit, dollars, type RouterCheck, type TriviaPreferences } from "../../../../packages/community/trivia-settings.ts";
import { SetupAction, SetupField, SetupHeading } from "./setup-shell.tsx";

/** Model and limit after a successful key check. Save and refresh are scoped
 * to this connection. The host rechecks the selected price before saving. */
export function OpenRouterModel(props: {
  check: RouterCheck;
  initial?: TriviaPreferences;
  onBack(): void;
  onRefresh(): Promise<RouterCheck>;
  onSave(value: TriviaPreferences & { maxCents: number }): Promise<void>;
}) {
  const [check, setCheck] = createSignal(props.check);
  const [model, setModel] = createSignal(props.initial?.model ?? "");
  const [amount, setAmount] = createSignal(((props.initial?.dailyCents ?? 100) / 100).toFixed(2));
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const selected = () => check().models.find(item => item.id === model());
  const limit = () => dailyLimit(amount());
  let working = false;
  async function change(save: boolean) {
    if (working) return;
    const entry = selected(), dailyCents = limit();
    working = true;
    setBusy(true);
    setError("");
    try {
      if (!save) setCheck(await props.onRefresh());
      else if (entry && dailyCents && !open())
        await props.onSave({ model: entry.id, dailyCents, maxCents: entry.maxCents });
    } catch {
      setError(save ? "Couldn’t save these changes. Try again." : "Couldn’t refresh models. Try again.");
    } finally {
      working = false;
      setBusy(false);
    }
  }
  return <>
    <SetupHeading title="Connect OpenRouter" onBack={props.onBack} />
    <div class="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm text-muted-foreground">
      <Show when={check().allowanceCents !== null}>
        <div class="flex justify-between gap-2">Left on this key<bdi class="font-semibold text-foreground">{dollars(check().allowanceCents!)}</bdi></div>
      </Show>
      <div class="flex justify-between gap-2">Account balance<bdi class="font-semibold text-foreground">
        {check().balanceCents === null ? "Unavailable" : dollars(check().balanceCents!)}
      </bdi></div>
    </div>
    <ModelPicker perQuestion check={check()} model={model()} onModel={setModel} open={open()} onOpen={setOpen}
      busy={busy()} onRefresh={() => void change(false)} />
    <Show when={!open()}>
      <SetupField label="Daily limit (USD)" value={amount()} onInput={setAmount} inputmode="decimal" disabled={busy()}
        error={limit() === null ? "Enter a positive amount with up to two decimal places." : undefined} />
      <Show when={error()}><p role="alert" class="text-destructive-text">{error()}</p></Show>
      <SetupAction label="Save" onClick={() => void change(true)} disabled={busy() || !limit() || !selected()} />
    </Show>
  </>;
}
