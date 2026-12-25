// Adopted from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db src/features/studying/studying-route-states.tsx; imports and Learning frame ownership changed.
import { Show } from "solid-js";
import { wordsAttrs } from "../../live-status-locale.ts";
import { IconMusicNote, Spinner, Type } from "../../design-system.ts";
import { ActivityProgressHeader } from "../../ui/activity-progress-header.tsx";
import { ActivityFooter } from "../../ui/activity-footer.tsx";
import { LearningActivityFrame } from "../../ui/learning-activity-frame.tsx";

function StudyFrameHeader(props: { onExit?: () => void; exitLabel?: string; heading?: string }) {
  return (
    <div data-study-header class="relative">
      <ActivityProgressHeader
        exitIcon="close"
        exitLabel={props.exitLabel ?? "Exit study"}
        onExit={props.onExit}
        progressTone="success"
      />
      <Show when={props.heading}>
        <p class="pointer-events-none absolute inset-x-16 top-1/2 -translate-y-1/2 truncate text-center text-base font-semibold md:hidden">
          {props.heading}
        </p>
      </Show>
    </div>
  );
}

export interface StudyRouteLoadingStateProps {
  label?: string;
  onExit?: () => void;
}

export function StudyRouteLoadingState(props: StudyRouteLoadingStateProps) {
  return (
    <LearningActivityFrame
      as="section"
      header={props.onExit ? <StudyFrameHeader onExit={props.onExit} /> : undefined}
      contentClass="items-center justify-center"
    >
      <div
        aria-busy="true"
        aria-label={props.label ?? "Loading"}
        role="status"
      >
        <Spinner class="size-14 text-muted-foreground" decorative />
        <span class="sr-only">{props.label ?? "Loading"}</span>
      </div>
    </LearningActivityFrame>
  );
}

export interface StudyRouteLoadFailureStateProps {
  description: string;
  onGoHome?: () => void;
  onRetry?: () => void;
  retryLabel?: string;
  title: string;
}

export function StudyRouteLoadFailureState(props: StudyRouteLoadFailureStateProps) {
  return (
    <LearningActivityFrame
      as="section"
      header={props.onGoHome ? <StudyFrameHeader onExit={props.onGoHome} /> : undefined}
      footer={(
        <ActivityFooter
          onPrimaryAction={() => props.onRetry?.()}
          onSecondaryAction={() => props.onGoHome?.()}
          primaryLabel={props.retryLabel ?? "Try again"}
          secondaryLabel="Go Home"
        />
      )}
    >
      <div class="flex flex-1 flex-col items-center justify-center px-5 text-center">
        <div class="flex w-full max-w-[350px] flex-col items-center text-center">
          <Type as="h1" class="text-xl" variant="h4" {...wordsAttrs(props.title)}>
            {props.title}
          </Type>
          <Show when={props.description}>
            <Type as="p" class="mt-3 text-muted-foreground" variant="body" {...wordsAttrs(props.description)}>
              {props.description}
            </Type>
          </Show>
        </div>
      </div>
    </LearningActivityFrame>
  );
}

export interface StudyAuthRequiredStateProps {
  ctaLabel?: string;
  /** Names the activity in the phone's header. */
  heading?: string;
  exitLabel?: string;
  /** Show the song's picture, or a note where it has none, above the title. */
  art?: boolean;
  artworkSrc?: string;
  busy?: boolean;
  description?: string;
  onConnect?: () => void;
  onConnectIntent?: () => void;
  onConnectPreload?: () => void;
  onExit?: () => void;
  title: string;
}

export function StudyAuthRequiredState(props: StudyAuthRequiredStateProps) {
  return (
    <LearningActivityFrame
      as="section"
      header={props.onExit ? <StudyFrameHeader onExit={props.onExit} exitLabel={props.exitLabel} heading={props.heading} /> : undefined}
      footer={props.onConnect ? (
        <ActivityFooter
          primaryLoading={props.busy}
          onPrimaryAction={() => props.onConnect?.()}
          onPrimaryFocus={props.onConnectIntent}
          onPrimaryPointerDown={props.onConnectIntent}
          onPrimaryPointerEnter={props.onConnectPreload}
          primaryLabel={props.ctaLabel ?? "Sign in"}
        />
      ) : undefined}
    >
      <div class="flex flex-1 flex-col items-center justify-center px-5 text-center">
        <Show when={props.art}>
          <Show
            when={props.artworkSrc}
            fallback={
              <div aria-hidden="true" class="mb-4 flex size-50 items-center justify-center rounded-xl bg-secondary text-muted-foreground">
                <IconMusicNote class="size-8" />
              </div>
            }
          >
            {(src) => <img alt="" src={src()} class="mb-4 size-50 rounded-xl object-cover" />}
          </Show>
        </Show>
        <Type as="h1" variant="h4" {...wordsAttrs(props.title)}>
          {props.title}
        </Type>
        {props.description ? (
          <Type as="p" class="mt-2 max-w-[350px] text-muted-foreground" variant="body" {...wordsAttrs(props.description)}>
            {props.description}
          </Type>
        ) : null}
      </div>
    </LearningActivityFrame>
  );
}
