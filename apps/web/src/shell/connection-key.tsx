import { Show, createEffect, createUniqueId, untrack } from "solid-js";

const box = "min-h-12 w-full rounded-xl border bg-background text-base";

// A checked value is still unsaved. Only a confirmed saved view may
// display a suffix, and a missing hint never means an empty connection.
export function KeyField(props: {
  label: string;
  state: "empty" | "saved" | "replacing" | "checked";
  ending?: string;
  value: string;
  busy?: boolean;
  focusOrigin?(): Element | null;
  error?: string;
  onInput(value: string): void;
  onReplace(): void;
  onKeep?: () => void;
}) {
  const errorId = createUniqueId();
  const labelId = createUniqueId();
  const typing = () => props.state === "empty" || props.state === "replacing";
  let input: HTMLInputElement | undefined, replace: HTMLButtonElement | undefined;
  let previous = untrack(() => props.state);
  let ready = false, submitted = false;
  createEffect(() => [props.state, props.busy] as const, ([state, busy]) => {
    if (busy) { submitted = ready; return; }
    ready = true;
    if (previous === state && !submitted) return;
    const origin = submitted && previous === state ? props.focusOrigin?.() : null;
    submitted = false;
    previous = state;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active !== document.body && !active?.matches(":disabled")) return;
      if (origin instanceof HTMLElement && origin !== document.body && origin.isConnected && !origin.matches(":disabled"))
        origin.focus();
      else (typing() ? input : replace)?.focus();
    });
  });
  const ending = () => props.state === "saved" && typeof props.ending === "string" &&
    /^[A-Za-z0-9._~+\/=-]{4}$/.test(props.ending) ? props.ending : "";
  return <div class="flex flex-col gap-2">
    <Show when={typing()} fallback={<>
      <span id={labelId} class="text-sm font-medium leading-5">{props.label}</span>
      <div role="group" aria-labelledby={labelId} class={box + " flex items-center justify-between gap-3 border-border ps-3 pe-1"}>
        <span role="img" aria-label={ending() ? "Ends in " + ending() : props.state === "saved" ? "Saved key" : "Checked key"}>
          <bdi dir="ltr" aria-hidden="true"><span class="text-muted-foreground">••••••••</span>{ending()}</bdi>
        </span>
        <div class="flex items-center">
          <button ref={el => { replace = el; }} type="button" disabled={props.busy} onClick={props.onReplace}
            class="min-h-11 rounded-lg px-3 text-sm font-medium text-primary-text hover:underline disabled:opacity-50">Replace</button>
          <Show when={props.state === "checked" && props.onKeep}><Keep busy={props.busy} run={props.onKeep!} /></Show>
        </div>
      </div>
      <Show when={props.state === "checked"}><p class="text-sm text-muted-foreground" role="status">Checked. Not saved.</p></Show>
    </>}>
      <div class="relative">
        <label class="flex flex-col gap-2 text-sm font-medium leading-5">
          <span>{props.label}<span aria-hidden="true" class="ms-[3px] font-normal text-destructive-text">*</span></span>
          <input ref={el => { input = el; }} type="password" autocomplete="off" spellcheck={false} required value={props.value}
            disabled={props.busy} aria-describedby={props.error ? errorId : undefined} aria-invalid={props.error ? "true" : undefined}
            class={box + " px-3 " + (props.error ? "border-destructive " : "border-border ") + (props.state === "replacing" && props.onKeep ? "pe-12" : "")}
            onInput={event => props.onInput(event.currentTarget.value)} />
        </label>
        <Show when={props.state === "replacing" && props.onKeep}>
          <div class="absolute bottom-0 end-0"><Keep busy={props.busy} run={props.onKeep!} /></div>
        </Show>
      </div>
    </Show>
    <Show when={props.error}><p id={errorId} role="alert" class="text-sm leading-5 text-destructive-text">{props.error}</p></Show>
  </div>;
}

function Keep(props: { busy?: boolean; run(): void }) {
  return <button type="button" aria-label="Keep the saved key" disabled={props.busy} onClick={props.run}
    class="flex size-12 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-50">
    <svg class="size-4" aria-hidden="true" viewBox="0 0 16 16"><path d="m3 3 10 10M13 3 3 13" stroke="currentColor" stroke-width="1.5" fill="none" /></svg>
  </button>;
}
