import { Match, Show, Switch } from "solid-js";
import { Button, buttonVariants, IconCheckCircle, IconWarningCircle, IconX, Spinner, Type } from "../design-system.ts";
import { liveStatusLocaleAttrs, type LocaleCode } from "../live-status-locale.ts";
import { liveHostCatalog } from "./live-host-locale.ts";
import { StatusGlyph } from "../ui/error-state.tsx";

type HostWords = ReturnType<typeof liveHostCatalog>;

export interface LiveEndingText {
  readonly title: string;
  readonly line: string;
  /** `wait` has a spinner for its mark, and nothing to press. */
  readonly tone?: "done" | "wait" | "failed";
  /** The main button. Close when nothing is given. */
  readonly action?: string;
  /** The language of these words, where it is not the page's. */
  readonly locale?: LocaleCode;
}

/** Why this camera no longer broadcasts, from the server's answer. */
export function lossEnding(reason?: string): LiveEndingText {
  if (reason === "live_capture_changed")
    return { title: "Live on another screen", line: "You opened it there.", tone: "done", action: "Done" };
  if (reason === "grace_expired" || reason === "live_capture_expired")
    return { title: "Live ended", line: "The connection didn’t come back.", action: "Done" };
  return { title: "This camera stopped", line: "Close Live to check the stream." };
}

/** The live has no picture any more, but the server still holds it open. */
export const liveStopped = (words: HostWords, what: "upload" | "camera" | "microphone"): LiveEndingText =>
  ({ title: words.stopped, line: words[`${what}Stopped`] });
/** The server ends such a live by itself, with everything that reached it. */
export const serverFull: LiveEndingText = {
  title: "Live ended", line: "The server has no room for more. What was sent is kept.",
};
/** `unsent`: files are still here. Otherwise only the server's answer is missing. */
export const endUnfinished = (words: HostWords, unsent: boolean): LiveEndingText => ({
  title: unsent ? words.endFailed : words.endUnsure, line: words.endAgain,
});

/** Every ending of a broadcast: a mark, a heading, one line and one main
 * button. Reference: Paper "Flows/Live/Broadcast". */
export function LiveEnding(props: Omit<LiveEndingText, "action"> & {
  readonly phone: boolean;
  readonly phase: string;
  readonly action?: string;
  readonly onAction?: () => void;
  /** A second button, under the main one. */
  readonly other?: { readonly action: string } & (
    | { readonly onAction: () => void; readonly href?: undefined }
    /** Opens beside this page. */
    | { readonly href: string });
  /** The main button opens this instead. */
  readonly href?: string;
  readonly onClose: (trigger: HTMLButtonElement) => void;
}) {
  const names = liveHostCatalog(props.locale ?? "en");
  const words = () => props.locale ? liveStatusLocaleAttrs(props.locale) : undefined;
  const focus = (element: HTMLElement) => queueMicrotask(() => {
    if (element.isConnected) element.focus();
  });
  const close = () => (
    <Button aria-label={names.closeSetup} class="size-11 rounded-full p-0" disabled={props.tone === "wait"}
      onClick={(event) => props.onClose(event.currentTarget)} type="button" variant="ghost">
      <IconX class="size-5" />
    </Button>
  );
  return (
    <section
      {...words()}
      aria-label={names.surface}
      class={props.phone
        ? "live-broadcast-surface flex h-dvh w-full flex-col bg-background px-4 pt-[env(safe-area-inset-top)] text-foreground"
        : "live-broadcast-surface relative mx-auto flex min-h-[380px] w-full max-w-[480px] flex-col gap-4 rounded-2xl border border-border bg-card p-6 text-foreground shadow-lg"}
      aria-busy={props.tone === "wait" ? "true" : undefined}
      data-live-broadcast
      data-live-phase={props.phase}
    >
      <Show when={props.phone} fallback={<div class="absolute end-3 top-3">{close()}</div>}>
        <header class="grid h-14 shrink-0 grid-cols-[2.75rem_1fr_2.75rem] items-center">
          {close()}
          <span class="text-center text-lg font-semibold leading-7">{names.surface}</span>
        </header>
      </Show>
      <div
        class="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center"
        role={props.tone && props.tone !== "failed" ? "status" : "alert"}
      >
        <Switch fallback={<IconWarningCircle aria-hidden="true" class="size-14 text-warning" />}>
          <Match when={props.tone === "done"}><IconCheckCircle aria-hidden="true" class="size-14 text-success" /></Match>
          <Match when={props.tone === "wait"}><Spinner decorative class="size-14 text-primary" /></Match>
          <Match when={props.tone === "failed"}><StatusGlyph kind="failed" size="page" /></Match>
        </Switch>
        <div class="flex flex-col gap-2" lang={words()?.lang} dir={words()?.dir}>
          <Type as="h2" class="text-xl font-semibold leading-7" variant="h2">{props.title}</Type>
          <Type as="p" class="text-base leading-6 text-muted-foreground" variant="body">{props.line}</Type>
        </div>
      </div>
      <Show when={props.action}>
        <footer class={props.phone
          ? "grid gap-2 border-t border-border-soft pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-3"
          : "grid gap-2"}>
          <Show when={props.href} fallback={
            <Button ref={focus} class="h-12 w-full rounded-xl" lang={words()?.lang} dir={words()?.dir} onClick={props.onAction} type="button">{props.action}</Button>
          }>
            {(href) => <a ref={focus} class={`${buttonVariants()} h-12 w-full rounded-xl`} href={href()}>{props.action}</a>}
          </Show>
          <Show when={props.other}>
            {(other) => {
              const link = () => other().href;
              const press = () => { const next = other(); if (next.href === undefined) next.onAction(); };
              return (
                <Show when={link()} fallback={
                  <Button class="h-12 w-full rounded-xl" lang={words()?.lang} dir={words()?.dir} onClick={press} type="button" variant="outline">{other().action}</Button>
                }>
                  {(href) => <a class={`${buttonVariants({ variant: "outline" })} h-12 w-full rounded-xl`} href={href()} target="_blank" rel="noopener noreferrer">{other().action}</a>}
                </Show>
              );
            }}
          </Show>
        </footer>
      </Show>
    </section>
  );
}
