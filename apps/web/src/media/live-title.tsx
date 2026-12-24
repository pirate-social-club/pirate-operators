import { createUniqueId, For, onSettled, Show } from "solid-js";
import { Button, FormNote, IconX, Input, Spinner, Type } from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  heading: "Live",
  close: "Close live setup",
  cancel: "Cancel",
  title: "Title",
  label: "Live title",
  placeholder: "Give your live a title",
  loading: "Loading",
  toCamera: "Continue",
  toPayment: "Continue to payment",
} as const;
type Key = keyof typeof en;
const ar: MessageCatalog<Key> = {
  heading: "بث مباشر",
  close: "إغلاق إعداد البث",
  cancel: "إلغاء",
  title: "العنوان",
  label: "عنوان البث",
  placeholder: "أضف عنوانًا للبث",
  loading: "جارٍ التحميل",
  toCamera: "متابعة",
  toPayment: "المتابعة إلى الدفع",
};
export const liveTitleCatalog = (locale: LocaleCode): MessageCatalog<Key> => locale === "ar" ? ar : en;

/** The first step of going live, before any payment and before the camera.
 * Reference: Paper "Flows/Live/Broadcast". */
export function LiveTitle(props: {
  readonly phone: boolean;
  readonly title: string;
  readonly onTitle: (title: string) => void;
  readonly onClose: () => void;
  readonly onContinue: () => void;
  readonly next: "toCamera" | "toPayment";
  /** It is not known yet whether there is a live or an order to go back to. */
  readonly waiting?: boolean;
  readonly busy?: boolean;
  readonly notices?: readonly string[];
  readonly error?: string;
}) {
  const locale = liveStatusLocale(), words = liveTitleCatalog(locale);
  const id = createUniqueId();
  const ready = () => !props.waiting && !props.busy && props.title.trim() !== "";
  const next = () => (
    <Button class={props.phone ? "h-12 w-full rounded-xl" : undefined} disabled={!ready()} loading={props.busy} type="submit">
      {words[props.next]}
    </Button>
  );
  return (
    <form
      {...liveStatusLocaleAttrs(locale)}
      aria-busy={props.waiting || props.busy ? "true" : undefined}
      aria-label={words.heading}
      class={props.phone
        ? "live-broadcast-surface flex h-dvh w-full flex-col bg-background px-4 pt-[env(safe-area-inset-top)] text-foreground"
        : "live-broadcast-surface mx-auto flex w-full max-w-[760px] flex-col gap-6 text-foreground"}
      data-live-title
      onSubmit={(event) => {
        event.preventDefault();
        if (ready()) props.onContinue();
      }}
    >
      <Show when={props.phone} fallback={<Type as="h2" variant="h2">{words.heading}</Type>}>
        <header class="grid h-14 shrink-0 grid-cols-[2.75rem_1fr_2.75rem] items-center">
          <Button aria-label={words.close} class="size-11 rounded-full p-0" onClick={() => props.onClose()} type="button" variant="ghost">
            <IconX class="size-5" />
          </Button>
          <h2 class="text-center text-lg font-semibold leading-7">{words.heading}</h2>
        </header>
      </Show>
      <Show when={!props.waiting} fallback={
        <div aria-label={words.loading} class="grid min-h-40 flex-1 place-items-center" role="status"><Spinner decorative class="size-8" /></div>
      }>
        <div class={`grid content-start gap-4 ${props.phone ? "min-h-0 flex-1 overflow-y-auto pt-4" : ""}`}>
          <div class="grid gap-2">
            <label class="text-base font-medium" for={id}>{words.title} <span aria-hidden="true" class="text-destructive">*</span></label>
            <TitleInput id={id} disabled={props.busy} label={words.label} placeholder={words.placeholder}
              onTitle={props.onTitle} title={props.title} />
          </div>
          <For each={props.notices}>
            {(notice) => <div role="status"><FormNote tone="warning">{notice}</FormNote></div>}
          </For>
          <Show when={props.error}>
            {(message) => <div role="alert"><FormNote tone="warning">{message()}</FormNote></div>}
          </Show>
        </div>
      </Show>
      <Show when={!props.waiting || !props.phone}>
        <footer class={props.phone
          ? "border-t border-border-soft pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-3"
          : "flex justify-end gap-3 border-t border-border-soft pt-5"}>
          <Show when={!props.phone}>
            <Button onClick={() => props.onClose()} type="button" variant="outline">{words.cancel}</Button>
          </Show>
          <Show when={!props.waiting}>{next()}</Show>
        </footer>
      </Show>
    </form>
  );
}

function TitleInput(props: {
  readonly id: string; readonly title: string; readonly label: string; readonly placeholder: string;
  readonly disabled?: boolean; readonly onTitle: (title: string) => void;
}) {
  let input: HTMLInputElement | undefined;
  onSettled(() => { input?.focus(); });
  return (
    <Input
      aria-label={props.label}
      aria-required="true"
      class="h-12 rounded-xl text-base"
      disabled={props.disabled}
      id={props.id}
      maxlength={300}
      onInput={(event) => props.onTitle(event.currentTarget.value)}
      placeholder={props.placeholder}
      ref={input}
      value={props.title}
    />
  );
}
