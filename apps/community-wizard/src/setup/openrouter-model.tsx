import { createSignal, Show, untrack } from "solid-js";
import { RouterEditor } from "../../../web/src/shell/management/provider-screen.tsx";
import type { RouterCheck, TriviaPreferences } from "../../../../packages/community/trivia-settings.ts";
import { SetupHeading } from "./setup-shell.tsx";

// Standalone model preview. The independent screens use the same editor
// with a disposable connection session and a fresh review at Save.
export function OpenRouterModel(props: {
  check: RouterCheck;
  initial?: TriviaPreferences;
  onBack(): void;
  onRefresh(): Promise<RouterCheck>;
  onSave(value: TriviaPreferences & { maxCents: number }): Promise<void>;
}) {
  const [check, setCheck] = createSignal(untrack(() => props.check));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let working = false;
  async function change(value?: TriviaPreferences & { maxCents: number }) {
    if (working) return;
    working = true;
    setBusy(true);
    setError("");
    try {
      if (value) await props.onSave(value);
      else setCheck(await props.onRefresh());
    } catch {
      setError(value ? "Couldn’t save these changes. Try again." : "Couldn’t refresh models. Try again.");
    } finally {
      working = false;
      setBusy(false);
    }
  }
  return <>
    <SetupHeading title="Connect OpenRouter" onBack={props.onBack} />
    <RouterEditor check={check()} initial={props.initial} editing={false} busy={busy()}
      onRefresh={() => void change()} onSave={value => void change(value)} />
    <Show when={error()}><p class="text-destructive-text" role="alert">{error()}</p></Show>
  </>;
}
