import { createSignal, For, Show } from "solid-js";
import { triviaText as t } from "./trivia-locale.ts";
import { dollars, type RouterCheck } from "../../../../packages/community/trivia-settings.ts";

const link = "text-sm font-medium text-primary-text hover:underline disabled:opacity-60";

/** Shared by both Solid catalogs. Only the host's eligible models are offered. */
export function ModelPicker(props: {
  check: RouterCheck;
  /** The legacy setup fixture carries a historical whole-song sample. */
  perQuestion?: boolean;
  refreshLabel?: string;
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
  const name = () => t("model") + ", " + (selected()?.name ?? t("chooseModel"));
  let trigger: HTMLButtonElement | undefined;
  function close() {
    props.onOpen(false);
    setFilter("");
    queueMicrotask(() => trigger?.focus());
  }
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-medium">{t("model")} <span aria-hidden="true" class="text-destructive-text">*</span></span>
        <button type="button" class={link} disabled={props.busy} onClick={props.onRefresh}>{props.refreshLabel ?? t("refreshModels")}</button>
      </div>
      <Show when={props.open} fallback={
        <>
          <button
            ref={el => { trigger = el; }}
            aria-label={name()}
            aria-expanded="false"
            type="button"
            class="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-start"
            disabled={props.busy || !props.check.models.length}
            onClick={() => props.onOpen(true)}
          >
            <span class="min-w-0 break-words">{selected()?.name ?? t("chooseModel")}</span>
            <svg class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" viewBox="0 0 16 16"><path d="m3 6 5 5 5-5" stroke="currentColor" fill="none" /></svg>
          </button>
          <p role={props.model && !selected() ? "alert" : "status"}
            class={props.model && !selected() ? "min-h-5 text-sm text-destructive-text" : "min-h-5 text-sm text-muted-foreground"}>
            {!props.check.models.length ? t("noModels")
              : selected() && props.perQuestion ? selected()!.questionCents === undefined ? t("refreshPricing") : t("perQuestion", { amount: dollars(selected()!.questionCents!) })
              : selected() ? "Up to " + dollars(selected()!.maxCents) + " per song to write and check."
              : props.model ? t("modelGone") : props.perQuestion ? "" : "Prices include writing and checking."}
          </p>
        </>
      }>
        <div
          class="flex flex-col gap-2 rounded-xl border border-border p-3"
          onKeyDown={event => { if (event.key === "Escape") close(); }}
          ref={el => queueMicrotask(() => el.querySelector("input")?.focus())}
        >
          <label class="flex flex-col gap-2 text-sm font-medium">
            {t("searchModels")}
            <input class="min-h-11 w-full rounded-xl border border-border bg-background px-3 text-base"
              autocomplete="off" value={filter()} onInput={e => setFilter(e.currentTarget.value)} />
          </label>
          <div class="setup-rows flex max-h-60 flex-col overflow-y-auto">
            <For each={results()} fallback={<p role="status" class="text-sm text-muted-foreground">{t("noMatch")}</p>}>
              {item => (
                <button
                  type="button"
                  class="flex min-h-11 shrink-0 items-center justify-between gap-3 rounded-lg px-2 py-2 aria-pressed:bg-muted aria-pressed:font-semibold text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  aria-pressed={item.id === props.model ? "true" : "false"}
                  disabled={props.busy}
                  onClick={() => { props.onModel(item.id); close(); }}
                >
                  <span class="min-w-0 break-words">{item.name}
                    <Show when={item.recommended}><span class="block text-xs text-primary-text">{t("recommended")}</span></Show>
                    <bdi class="block break-all text-xs text-muted-foreground">{item.id}</bdi></span>
                  <span class="shrink-0 text-sm text-muted-foreground">{props.perQuestion ? item.questionCents === undefined ? "" : t("perQuestionShort", { amount: dollars(item.questionCents) }) : "Up to " + dollars(item.maxCents) + " / song"}</span>
                </button>
              )}
            </For>
          </div>
          <button type="button" class={"min-h-10 " + link} aria-label={t("cancelModel")} onClick={close}>{t("cancel")}</button>
        </div>
      </Show>
    </div>
  );
}
