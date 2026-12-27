import { Show, createEffect, createUniqueId, untrack } from "solid-js";

const box = "min-h-12 w-full rounded-xl border bg-background text-base";

// A checked hint is temporary. A saved hint comes from a separate receipt.
// Either state can have a plain mask when the suffix is unavailable.
export function KeyField(props: {
  label: string;
  state: "empty" | "saved" | "replacing" | "checked";
  ending?: string;
  checkedEnding?: string;
  value: string;
  busy?: boolean;
  takeFocus?(): boolean;
  focusOrigin?(): Element | null;
  error?: string;
  notice?: string;
  onInput(value: string): void;
  onReplace(): void;
  onKeep?: () => void;
}) {
  const errorId = createUniqueId();
  const labelId = createUniqueId();
  const typing = () => props.state === "empty" || props.state === "replacing";
  let input: HTMLInputElement | undefined, action: HTMLButtonElement | undefined;
  let previous = untrack(() => props.state);
  const restore = untrack(() => props.takeFocus?.());
  let ready = false, submitted = false;
  createEffect(() => [props.state, props.busy] as const, ([state, busy]) => {
    if (busy) { submitted = ready; return; }
    if (!ready && restore) queueMicrotask(() => {
      if (action?.isConnected && document.activeElement === document.body) action.focus();
    });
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
      else (typing() ? input : action)?.focus();
    });
  });
  const maskLabel = () => {
    const checked = props.state === "checked";
    const suffix = ending();
    if (suffix) return (checked ? "Checked key, ends in " : "Ends in ") + suffix;
    return checked ? "Checked key" : "Saved key";
  };
  function ending() {
    const value = props.state === "checked" ? props.checkedEnding : props.state === "saved" ? props.ending : undefined;
    return value && /^[A-Za-z0-9._~+\/=-]{4}$/.test(value) ? value : "";
  }
  return <div class="flex flex-col gap-2">
    <Show when={typing()} fallback={<>
      <span id={labelId} class="text-sm font-medium leading-5">{props.label}</span>
      <div role="group" aria-labelledby={labelId} class={box + " flex items-center justify-between gap-3 border-border ps-3 pe-1"}>
        <span role="img" aria-label={maskLabel()}>
          <bdi dir="ltr" aria-hidden="true"><span class="text-muted-foreground">••••••••</span>{ending()}</bdi>
        </span>
        <Show when={props.state === "saved"} fallback={
          <Keep busy={props.busy} label={props.onKeep ? "Keep the saved key" : "Clear checked key"}
            button={el => { action = el; }} run={() => (props.onKeep ?? props.onReplace)()} />
        }>
          <button ref={el => { action = el; }} type="button" disabled={props.busy} onClick={() => props.onReplace()}
            class="min-h-11 rounded-lg px-3 text-sm font-medium text-primary-text hover:underline disabled:opacity-50">Replace</button>
        </Show>
      </div>
      <Show when={props.state === "checked"}><p class="text-sm text-muted-foreground" role="status">Checked. Not saved.</p></Show>
    </>}>
      <div class="relative">
        <label class="flex flex-col gap-2 text-sm font-medium leading-5">
          <span>{props.label}<span aria-hidden="true" class="ms-[3px] font-normal text-destructive-text">*</span></span>
          <input ref={el => { input = el; }} type="password" autocomplete="off" spellcheck={false} required value={props.value}
            disabled={props.busy} aria-describedby={props.error || props.notice ? errorId : undefined} aria-invalid={props.error ? "true" : undefined}
            class={box + " px-3 " + (props.error ? "border-destructive " : "border-border ") + (props.state === "replacing" && props.onKeep ? "pe-12" : "")}
            onInput={event => props.onInput(event.currentTarget.value)} />
        </label>
        <Show when={props.state === "replacing" && props.onKeep}>
          <div class="absolute bottom-0 end-0"><Keep busy={props.busy} run={() => props.onKeep?.()} /></div>
        </Show>
      </div>
    </Show>
    <Show when={props.error || props.notice}><p id={errorId} role="alert" class="text-sm leading-5 text-destructive-text">{props.error || props.notice}</p></Show>
  </div>;
}

function Keep(props: { busy?: boolean; label?: string; button?(el: HTMLButtonElement): void; run(): void }) {
  return <button type="button" ref={el => props.button?.(el)} aria-label={props.label ?? "Keep the saved key"}
    disabled={props.busy} onClick={() => props.run()}
    class="flex size-12 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-50">
    <svg class="size-4" aria-hidden="true" viewBox="0 0 16 16"><path d="m3 3 10 10M13 3 3 13" stroke="currentColor" stroke-width="1.5" fill="none" /></svg>
  </button>;
}
