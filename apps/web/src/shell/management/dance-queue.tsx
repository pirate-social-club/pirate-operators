// Paper Screens/Community/Management: the launch Queue, dances only.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button, IconArrowLeft, IconButton, IconCaretRight, Type } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";

export interface QueuedDance {
  readonly id: string;
  readonly song: string;
  /** The line under the song: when the review is due. Never who danced. */
  readonly detail: string;
  readonly thumbnailSrc?: string;
}

/** Oldest first; the caller supplies the order. */
export function DanceQueue(props: {
  readonly dances: readonly QueuedDance[];
  readonly onOpen: (id: string) => void;
}) {
  return (
    <Show
      when={props.dances.length}
      fallback={
        <div class="grid flex-1 place-items-center">
          <ErrorState centered title="No dances to review" />
        </div>
      }
    >
      <ul class="-mt-5 flex flex-col divide-y divide-border-soft md:mt-0">
        <For each={props.dances}>
          {(dance) => (
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-3 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => props.onOpen(dance.id)}
              >
                <span class="h-16 w-12 shrink-0 overflow-hidden rounded-lg bg-muted">
                  <Show when={dance.thumbnailSrc}>
                    {(src) => <img src={src()} alt="" class="size-full object-cover" />}
                  </Show>
                </span>
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate font-medium">{dance.song}</span>
                  <span class="truncate text-sm text-muted-foreground">{dance.detail}</span>
                </span>
                <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
              </button>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

/** One dance, full screen, with the dance it follows in the corner. */
export function DanceVerdict(props: {
  readonly dance: QueuedDance;
  readonly video: JSX.Element;
  readonly reference?: JSX.Element;
  readonly busy?: boolean;
  readonly onVerdict: (verdict: "pass" | "not_passed") => void;
  readonly onBack: () => void;
}) {
  return (
    <main class="relative mx-auto flex h-dvh w-full max-w-[520px] flex-col overflow-hidden bg-background text-foreground">
      <div class="absolute inset-0">{props.video}</div>
      <div class="relative flex items-start justify-between p-4">
        <IconButton
          aria-label="Back"
          variant="ghost"
          class="bg-background/75"
          onClick={() => props.onBack()}
        >
          <IconArrowLeft class="size-5" />
        </IconButton>
        <Show when={props.reference}>
          <div class="h-40 w-24 overflow-hidden rounded-xl border border-border-soft">
            {props.reference}
          </div>
        </Show>
      </div>
      <div class="relative mt-auto flex flex-col gap-4 bg-background/75 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div>
          <Type as="h1" variant="h4">{props.dance.song}</Type>
          <p>{props.dance.detail}</p>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <Button
            variant="secondary"
            class="text-destructive-text"
            disabled={props.busy}
            onClick={() => props.onVerdict("not_passed")}
          >
            Fail
          </Button>
          <Button disabled={props.busy} onClick={() => props.onVerdict("pass")}>
            Pass
          </Button>
        </div>
      </div>
    </main>
  );
}
