// One state of the human check (Paper Parts/Verification/VerifySheet): a mark,
// one heading, at most one line, and the buttons, all centred. It keeps no time
// and asks no service.
import type { JSX } from "@solidjs/web";
import { createEffect, Match, Show, Switch } from "solid-js";
import { IconHandPalm, ModalDescription, ModalHeader, ModalTitle, Spinner } from "../design-system.ts";
import { StatusGlyph } from "../ui/error-state.tsx";

/** Late is calm: nothing went wrong, the time was over. */
export type HumanCheckMark = "palm" | "scan" | "waiting" | "failed" | "warning" | "late";

function Drawn(props: { children: JSX.Element; class: string }) {
  return (
    <svg
      aria-hidden="true"
      class={`size-14 shrink-0 ${props.class}`}
      viewBox="0 0 56 56"
      fill="none"
      stroke="currentColor"
      stroke-width="4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      {props.children}
    </svg>
  );
}

function Mark(props: { kind: HumanCheckMark }) {
  return (
    <Switch>
      <Match when={props.kind === "palm"}>
        <IconHandPalm class="size-16 shrink-0 text-foreground" />
      </Match>
      <Match when={props.kind === "scan"}>
        <Drawn class="text-foreground">
          <path d="M4 16 V8 A4 4 0 0 1 8 4 H16 M40 4 H48 A4 4 0 0 1 52 8 V16 M52 40 V48 A4 4 0 0 1 48 52 H40 M16 52 H8 A4 4 0 0 1 4 48 V40" />
          <circle cx="28" cy="22" r="8" />
          <path d="M14 43 A15 15 0 0 1 42 43" />
        </Drawn>
      </Match>
      <Match when={props.kind === "late"}>
        <Drawn class="text-muted-foreground">
          <circle cx="28" cy="28" r="24" />
          <path d="M28 15 V28 H37" />
        </Drawn>
      </Match>
      <Match when={props.kind === "waiting"}>
        <StatusGlyph kind="waiting" size="page" class="text-primary" />
      </Match>
      <Match when={props.kind === "failed"}>
        <StatusGlyph kind="failed" size="page" />
      </Match>
      <Match when={props.kind === "warning"}>
        <StatusGlyph kind="recoverable" size="page" />
      </Match>
    </Switch>
  );
}

/** The code with what scans it, or a spinner in its place, so nothing moves when it comes. */
export function ScanCode(props: { src?: string; alt: string; loading: string; caption?: string }) {
  // The card is white in both themes, so its words are too dark for a token.
  const caption = (shown: boolean) => (
    <Show when={props.caption}>
      <p class={`px-2 pb-3 pt-1 text-center text-sm font-semibold text-black/93.25 ${shown ? "" : "invisible"}`}>
        {props.caption}
      </p>
    </Show>
  );
  return (
    <Show
      when={props.src}
      fallback={
        <div class="relative mx-auto w-full max-w-88 p-2 text-primary">
          <div class="aspect-square w-full" />
          {caption(false)}
          <div class="absolute inset-0 grid place-items-center">
            <Spinner class="size-14" label={props.loading} />
          </div>
        </div>
      }
    >
      <div
        data-very-verifier-panel
        class="mx-auto w-full max-w-88 rounded-lg bg-white p-2"
      >
        <img
          src={props.src}
          width="336"
          height="336"
          alt={props.alt}
          class="block aspect-square h-auto w-full"
        />
        {caption(true)}
      </div>
    </Show>
  );
}

export function HumanCheckBody(props: {
  /** Names the state. Focus stays in the sheet when it changes. */
  step: string;
  mark?: HumanCheckMark;
  title: string;
  line?: string;
  lineLang?: string;
  lineDir?: "ltr" | "rtl";
  /** A code to scan, or what stands in for it. */
  code?: JSX.Element;
  /** The buttons. */
  children: JSX.Element;
}) {
  const failed = () => ["failed", "warning", "late"].includes(props.mark ?? "");
  // The button that was used leaves with its state, and focus with it.
  let footer: HTMLDivElement | undefined;
  let shown: string | undefined;
  createEffect(
    () => props.step,
    (step) => {
      const changed = shown !== undefined && shown !== step;
      shown = step;
      if (changed)
        queueMicrotask(() => footer?.querySelector<HTMLElement>("a, button:not(:disabled)")?.focus());
    },
  );
  return (
    <>
      <div
        class={`flex flex-col items-center justify-center gap-4 text-center ${props.mark ? "min-h-44" : "pt-2"}`}
      >
        <Show when={props.mark}>{(kind) => <Mark kind={kind()} />}</Show>
        <ModalHeader class="items-center gap-1.5 space-y-0 pe-0 text-center">
          <ModalTitle>
            {/* A failure interrupts, other words wait. Both regions stay, so later words are
                still announced. They have no role: with one, the heading would lose its name. */}
            <span aria-live="polite">{failed() ? "" : props.title}</span>
            <span aria-live="assertive">{failed() ? props.title : ""}</span>
          </ModalTitle>
          <Show when={props.line}>
            <ModalDescription>
              <span aria-live="polite" lang={props.lineLang} dir={props.lineDir}>{props.line}</span>
            </ModalDescription>
          </Show>
        </ModalHeader>
      </div>
      {props.code}
      <div ref={(element) => { footer = element; }} class="flex w-full flex-col gap-2">
        {props.children}
      </div>
    </>
  );
}
