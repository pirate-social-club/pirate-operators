// Adopted from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db; imports changed and the unused sign-in state removed.
import { Show } from "solid-js";
import { Spinner, Type } from "../design-system.ts";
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
      <Spinner class="size-14" decorative />
      <h1 class="sr-only">{props.label ?? "Loading"}</h1>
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
