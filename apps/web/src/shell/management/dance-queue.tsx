// Paper Screens/Community/Management: the launch Queue, dances only, with its
// states (Group/QueueStates).
import type { JSX } from "@solidjs/web";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import {
  Button,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  MobilePageHeader,
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
  Type,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import { PageActions } from "./page-actions.tsx";

export interface QueuedDance {
  readonly id: string;
  readonly song: string;
  /** The line under the song: when the review is due. Never who danced. */
  readonly detail: string;
  /** When it is due, for machines. */
  readonly dueAt?: string;
  /** A choice made here was not saved, so it is still to be made. */
  readonly failed?: boolean;
  readonly thumbnailSrc?: string;
  /** What counts, in the words the dancer saw. */
  readonly rules?: string;
  /** Which part of the recording to judge. */
  readonly ruleNote?: string;
}

export interface DanceQueueProps {
  readonly dances: readonly QueuedDance[];
  readonly state?: "ready" | "loading" | "failed";
  /** Some recordings behind the list have been removed. */
  readonly someGone?: boolean;
  /** A dance of the reviewer's own waits. It is not listed. */
  readonly ownWaits?: boolean;
  readonly onRetry?: () => void;
  readonly onLoadMore?: () => void;
  readonly loadingMore?: boolean;
  readonly moreFailed?: boolean;
  readonly onOpen: (id: string) => void;
}

function DanceRow(props: { dance: QueuedDance }) {
  return (
    <>
      <span class="size-12 shrink-0 overflow-hidden rounded-lg bg-muted">
        <Show when={props.dance.thumbnailSrc}>
          {(src) => <img src={src()} alt="" class="size-full object-cover" />}
        </Show>
      </span>
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="truncate font-medium">{props.dance.song}</span>
        <Show
          when={props.dance.failed}
          fallback={
            <time datetime={props.dance.dueAt} class="truncate text-sm text-muted-foreground">
              {props.dance.detail}
            </time>
          }
        >
          <span role="alert" class="truncate text-sm text-destructive-text">
            Couldn’t save. Choose again.
          </span>
        </Show>
      </span>
    </>
  );
}

/** Only the community's owner reviews, and never an own dance. */
const OWN_WAITS = "You can’t review your own dance, and nobody else can. It ends 7 days after you sent it, without a result.";

/** Oldest first; the caller supplies the order. */
export function DanceQueue(props: DanceQueueProps) {
  return (
    <Switch>
      <Match when={props.state === "loading"}>
        <ListSkeleton tile label="Loading the queue" rows={3} class="-mt-5 md:mt-0" />
      </Match>
      <Match when={props.state === "failed"}>
        <ErrorState
          page="whole"
          error
          tone="failed"
          title="Couldn’t load the queue"
          primaryAction={{ label: "Try again", onClick: () => props.onRetry?.() }}
        />
      </Match>
      <Match when={!props.dances.length && !props.onLoadMore}>
        <ErrorState
          page="whole"
          tone="calm"
          title={props.ownWaits ? "Only your own dance is waiting" : "Nothing to review"}
          description={props.ownWaits ? OWN_WAITS : undefined}
        />
      </Match>
      <Match when={true}>
        <div class="flex flex-col gap-3">
          <ul class="-mt-5 flex flex-col divide-y divide-border-soft border-b border-border-soft md:mt-0">
            <For each={props.dances}>
              {(dance) => (
                <li>
                  <button
                    type="button"
                    class="flex w-full items-center gap-3 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => props.onOpen(dance.id)}
                  >
                    <DanceRow dance={dance} />
                    <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              )}
            </For>
          </ul>
          <Show when={props.someGone}>
            <p class="text-center text-sm text-muted-foreground">
              Some recordings are no longer available.
            </p>
          </Show>
          <Show when={props.ownWaits}>
            <p class="text-center text-sm text-muted-foreground">{OWN_WAITS}</p>
          </Show>
          <Show when={props.onLoadMore}>
            <Show when={props.moreFailed}>
              <p role="alert" class="text-center text-sm text-destructive-text">
                Couldn’t load more.
              </p>
            </Show>
            <Button
              class="self-center"
              variant="secondary"
              loading={props.loadingMore}
              disabled={props.loadingMore}
              onClick={() => props.onLoadMore?.()}
            >
              {props.moreFailed ? "Try again" : "Load more"}
            </Button>
          </Show>
        </div>
      </Match>
    </Switch>
  );
}

function WhatCounts(props: { rules: string; note?: string }) {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="flex flex-col items-start gap-1">
      <h2 class="text-sm font-semibold">What counts</h2>
      <p class="line-clamp-2 text-sm">{props.rules}</p>
      <Sheet open={open()} onOpenChange={setOpen}>
        <SheetTrigger class="py-1 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Read all
        </SheetTrigger>
        <SheetContent
          side="bottom"
          hideCloseButton
          class="flex flex-col gap-4 rounded-t-[var(--radius-sheet)] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
        >
          <SheetTitle>What counts</SheetTitle>
          <p>{props.rules}</p>
          <Show when={props.note}>
            {(note) => <p class="text-sm text-muted-foreground">{note()}</p>}
          </Show>
          <Button class="w-full" variant="secondary" onClick={() => setOpen(false)}>
            Close
          </Button>
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** One dance, full screen, with the dance it follows in the corner. */
export function DanceVerdict(props: {
  readonly dance: QueuedDance;
  readonly video: JSX.Element;
  /** Nobody can judge a recording that hasn't loaded. */
  readonly videoLoaded: boolean;
  readonly reference?: JSX.Element;
  readonly saving?: boolean;
  readonly saveFailed?: boolean;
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
          <div class="flex w-24 flex-col items-center gap-1">
            <div class="relative h-40 w-24 overflow-hidden rounded-xl border border-border-soft">
              {props.reference}
            </div>
            <span class="rounded-md bg-background/75 px-1.5 text-xs font-semibold">The dance</span>
          </div>
        </Show>
      </div>
      <div class="relative mt-auto flex flex-col gap-4 bg-background/75 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div>
          <Type as="h1" variant="h4">{props.dance.song}</Type>
          <p class="text-sm text-muted-foreground">{props.dance.detail}</p>
        </div>
        <Show when={props.dance.rules}>
          {(rules) => <WhatCounts rules={rules()} note={props.dance.ruleNote} />}
        </Show>
        <Show when={props.saving}>
          <p role="status" class="text-center text-sm font-semibold">Saving… You can leave.</p>
        </Show>
        <Show when={props.saveFailed}>
          <p role="alert" class="text-center text-sm font-semibold text-destructive-text">
            Couldn’t save. Choose again.
          </p>
        </Show>
        <div class="grid grid-cols-2 gap-3">
          <Button
            variant="secondary"
            class="text-destructive-text"
            disabled={props.saving || !props.videoLoaded}
            onClick={() => props.onVerdict("not_passed")}
          >
            Not passed
          </Button>
          <Button disabled={props.saving || !props.videoLoaded} onClick={() => props.onVerdict("pass")}>
            Pass
          </Button>
        </div>
      </div>
    </main>
  );
}

/** Someone else decided first, so there is nothing left to choose. */
export function DanceAlreadyReviewed(props: { readonly onBack: () => void }) {
  return (
    <main class="mx-auto flex min-h-dvh w-full max-w-[520px] flex-col bg-background px-5 text-foreground">
      <MobilePageHeader
        class="static -mx-5 border-b-0"
        density="compact"
        title="Dance"
        onBackClick={() => props.onBack()}
      />
      <div class="grid flex-1 place-items-center">
        <ErrorState
          page
          tone="calm"
          title="Already reviewed"
          description="This dance no longer needs a review."
        />
      </div>
      <PageActions>
        <Button onClick={() => props.onBack()}>Back to queue</Button>
      </PageActions>
    </main>
  );
}
