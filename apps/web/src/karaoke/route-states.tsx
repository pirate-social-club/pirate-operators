// Adopted from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db; imports only.
import { Show } from "solid-js";
import { Button, IconArrowLeft, IconButton, Spinner, Type } from "../design-system.ts";
import { ActivityProgressHeader } from "../ui/activity-progress-header.tsx";
import { ActivityFooter } from "../ui/activity-footer.tsx";
import { LearningActivityFrame } from "../ui/learning-activity-frame.tsx";

export interface KaraokeRouteLoadingStateProps {
  label?: string;
  onExit?: () => void;
}

export function KaraokeRouteLoadingState(props: KaraokeRouteLoadingStateProps) {
  return (
    <LearningActivityFrame
      as="main"
      ariaAtomic
      ariaBusy
      ariaLabel={props.label ?? "Loading"}
      ariaLive="polite"
      contentClass="items-center justify-center"
      header={props.onExit ? <ActivityProgressHeader exitIcon="close" exitLabel="Exit karaoke" onExit={props.onExit} /> : undefined}
    >
      <Spinner class="size-6" decorative />
      <Type as="h1" class="mt-3" variant="body">{props.label ?? "Loading"}</Type>
    </LearningActivityFrame>
  );
}

export interface KaraokeRouteLoadFailureStateProps {
  description: string;
  onGoHome?: () => void;
  onRetry?: () => void;
  title: string;
}

function ErrorGhost() {
  return (
    <div aria-hidden="true" class="grid size-32 place-items-center overflow-hidden rounded-full bg-surface-skeleton">
      <img alt="" class="size-24" src="/images/error-ghost.svg" />
    </div>
  );
}

export function KaraokeRouteLoadFailureState(props: KaraokeRouteLoadFailureStateProps) {
  return (
    <LearningActivityFrame
      as="main"
      header={props.onGoHome ? (
        <ActivityProgressHeader exitIcon="close" exitLabel="Exit karaoke" onExit={props.onGoHome} />
      ) : undefined}
      footer={(
        <ActivityFooter
          onPrimaryAction={() => props.onRetry?.()}
          onSecondaryAction={() => props.onGoHome?.()}
          primaryLabel="Try again"
          secondaryLabel="Go Home"
        />
      )}
    >
      <div class="flex flex-1 flex-col items-center justify-center px-5 text-center">
        <div class="flex w-full max-w-[350px] flex-col items-center text-center">
          <ErrorGhost />
          <Type as="h1" class="mt-5 text-xl" variant="h4">{props.title}</Type>
          <Show when={props.description}>
            <Type as="p" class="mt-3 text-muted-foreground" variant="body">{props.description}</Type>
          </Show>
        </div>
      </div>
    </LearningActivityFrame>
  );
}

export interface KaraokeAuthRequiredStateProps {
  artistName?: string;
  artworkSrc?: string;
  ctaLabel?: string;
  description: string;
  leaderboard?: boolean;
  onConnect?: () => void;
  onConnectIntent?: () => void;
  onConnectPreload?: () => void;
  onExit?: () => void;
  songTitle?: string;
  title: string;
}

export function KaraokeAuthRequiredState(props: KaraokeAuthRequiredStateProps) {
  return (
    <main class="min-h-dvh bg-background text-foreground">
      <header class="border-b border-border-soft">
        <div class="flex h-14 items-center gap-3 px-4">
          <IconButton aria-label="Back" class="size-10 bg-secondary" onClick={props.onExit} variant="secondary">
            <IconArrowLeft class="size-5 rtl:-scale-x-100" />
          </IconButton>
          <Type as="h1" variant="h3">{props.leaderboard ? "Leaderboard" : props.title}</Type>
        </div>
        {props.leaderboard && (
          <div class="flex items-center gap-3 px-5 pb-4 pt-2">
            {props.artworkSrc ? <img alt="" aria-hidden="true" class="size-12 shrink-0 rounded-lg object-cover" src={props.artworkSrc} /> : <div aria-hidden="true" class="size-12 shrink-0 rounded-lg bg-secondary" />}
            <div class="min-w-0">
              <Type as="h2" class="truncate" variant="h4">{props.songTitle ?? "Karaoke"}</Type>
              <Type as="p" class="truncate text-muted-foreground" variant="body">{props.artistName ?? "Karaoke scores"}</Type>
            </div>
          </div>
        )}
      </header>
      <div class={props.leaderboard ? "flex flex-col items-center px-5 pt-5 text-center" : "px-5 pt-5"}>
        <Type as="h2" class={props.leaderboard ? "sr-only" : "text-base font-semibold"} variant="body">Sign in</Type>
        <Type as="p" class={props.leaderboard ? "max-w-[300px] text-[15px] leading-5 text-muted-foreground" : "mt-1 max-w-[350px] text-[15px] text-muted-foreground"} variant="body">{props.description}</Type>
        <Button class={props.leaderboard ? "mt-4 h-11 w-[90px]" : "mt-3 h-11 w-[120px]"} loading={false} onClick={() => props.onConnect?.()} onFocus={props.onConnectIntent} onPointerDown={props.onConnectIntent} onPointerEnter={props.onConnectPreload} size="lg">
          {props.ctaLabel ?? "Sign in"}
        </Button>
      </div>
    </main>
  );
}
