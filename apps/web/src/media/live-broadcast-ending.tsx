import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Button, buttonVariants, IconCheckCircle, IconWarningCircle, IconX, Type } from "../design-system.ts";

export interface LiveEndingText {
  readonly title: string;
  readonly line: string;
  readonly tone?: "done";
  /** The main button. Close when nothing is given. */
  readonly action?: string;
}

/** Why this camera no longer broadcasts, from the server's answer. */
export function lossEnding(reason?: string): LiveEndingText {
  if (reason === "live_capture_changed")
    return { title: "Live on another screen", line: "You opened it there.", tone: "done", action: "Done" };
  if (reason === "grace_expired" || reason === "live_capture_expired")
    return { title: "Live ended", line: "The connection didn’t come back.", action: "Done" };
  return { title: "This camera stopped", line: "Close Live to check the stream." };
}

/** Every ending of a broadcast: a mark, a heading, one line and one main
 * button. Reference: Paper "Flows/Live/Broadcast". */
export function LiveEnding(props: Omit<LiveEndingText, "action"> & {
  readonly phone: boolean;
  readonly phase: string;
  readonly action: string;
  readonly onAction?: () => void;
  /** The main button opens this instead. */
  readonly href?: string;
  readonly onClose: () => void;
  /** Something the host may still need, such as the purchase. */
  readonly children?: JSX.Element;
}) {
  const focus = (element: HTMLElement) => queueMicrotask(() => {
    if (element.isConnected) element.focus();
  });
  const close = () => (
    <Button aria-label="Close live setup" class="size-11 rounded-full p-0" onClick={props.onClose} type="button" variant="ghost">
      <IconX class="size-5" />
    </Button>
  );
  return (
    <section
      aria-label="Live"
      class={props.phone
        ? "live-broadcast-surface flex h-dvh w-full flex-col bg-background px-4 pt-[env(safe-area-inset-top)] text-foreground"
        : "live-broadcast-surface relative mx-auto flex min-h-[380px] w-full max-w-[480px] flex-col gap-4 rounded-2xl border border-border bg-card p-6 text-foreground shadow-lg"}
      data-live-broadcast
      data-live-phase={props.phase}
    >
      <Show when={props.phone} fallback={<div class="absolute end-3 top-3">{close()}</div>}>
        <header class="grid h-14 shrink-0 grid-cols-[2.75rem_1fr_2.75rem] items-center">
          {close()}
          <span class="text-center text-lg font-semibold leading-7">Live</span>
        </header>
      </Show>
      <div
        class="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center"
        role={props.tone === "done" ? "status" : "alert"}
      >
        <Show when={props.tone === "done"} fallback={<IconWarningCircle aria-hidden="true" class="size-14 text-warning" />}>
          <IconCheckCircle aria-hidden="true" class="size-14 text-success" />
        </Show>
        <div class="flex flex-col gap-2">
          <Type as="h2" class="text-xl font-semibold leading-7" variant="h2">{props.title}</Type>
          <Type as="p" class="text-base leading-6 text-muted-foreground" variant="body">{props.line}</Type>
        </div>
        {props.children}
      </div>
      <footer class={props.phone
        ? "grid gap-2 border-t border-border-soft pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-3"
        : "grid gap-2"}>
        <Show when={props.href} fallback={
          <Button ref={focus} class="h-12 w-full rounded-xl" onClick={props.onAction} type="button">{props.action}</Button>
        }>
          {(href) => <a ref={focus} class={`${buttonVariants()} h-12 w-full rounded-xl`} href={href()}>{props.action}</a>}
        </Show>
      </footer>
    </section>
  );
}
