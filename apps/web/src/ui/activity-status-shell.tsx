import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Spinner, Type } from "../design-system.ts";
import { ActivityProgressHeader } from "./activity-progress-header.tsx";
import { ActivityFooter } from "./activity-footer.tsx";
import { ErrorState, type ErrorStateAction, type ErrorStateTone } from "./error-state.tsx";
import { LearningActivityFrame } from "./learning-activity-frame.tsx";
import { wordsAttrs } from "../live-status-locale.ts";

export interface ActivityStatusShellProps {
  title: string;
  description?: string;
  loading?: boolean;
  asMain?: boolean;
  mainLabel?: string;
  label?: string;
  tone?: ErrorStateTone;
  error?: boolean;
  status?: string;
  notice?: string;
  onExit?: () => void;
  exitLabel?: string;
  exitIcon?: "back" | "close";
  progressMax?: number;
  progressValue?: number;
  progressTone?: "success" | "warning";
  rewardLabel?: string;
  rewardPresentation?: "badge" | "icon";
  primaryAction?: ErrorStateAction;
  secondaryAction?: ErrorStateAction;
  primaryDisabled?: boolean;
  primaryLoading?: boolean;
  primaryIcon?: JSX.Element;
}

/** Standard activity page chrome for loading, blocked and recovery states. */
export function ActivityStatusShell(props: ActivityStatusShellProps) {
  return (
    <LearningActivityFrame
      as={props.asMain ? "main" : "div"}
      ariaBusy={props.loading}
      ariaLabel={props.asMain ? props.mainLabel : undefined}
      header={(
        <ActivityProgressHeader
          exitIcon={props.exitIcon}
          exitLabel={props.exitLabel}
          onExit={props.onExit}
          progressMax={props.progressMax}
          progressTone={props.progressTone}
          progressValue={props.progressValue}
          rewardLabel={props.rewardLabel}
          rewardPresentation={props.rewardPresentation}
        />
      )}
      footer={props.primaryAction?.label ? (
        <ActivityFooter
          onPrimaryAction={props.primaryAction.onClick}
          onSecondaryAction={props.secondaryAction?.onClick}
          primaryDisabled={props.primaryDisabled || props.primaryAction.disabled}
          primaryIcon={props.primaryIcon}
          primaryLabel={props.primaryAction.label}
          primaryLoading={props.primaryLoading}
          primaryVariant="default"
          results={Boolean(props.secondaryAction)}
          secondaryLabel={props.secondaryAction?.label}
        />
      ) : undefined}
    >
      <section aria-label={props.label} class="flex flex-1 flex-col justify-center gap-4 px-4 py-8 sm:px-6">
        <Show
          when={props.loading}
          fallback={
            <ErrorState
              description={props.notice ? undefined : props.description}
              status={props.status}
              title={props.title}
              tone={props.tone}
              error={props.error}
              page
              headingLevel={props.asMain ? "h1" : "h2"}
              {...wordsAttrs(props.title)}
            />
          }
        >
          <div class="self-center" role="status">
            <Spinner class="size-14" decorative />
            <Type as={props.asMain ? "h1" : "h2"} class="sr-only">{props.title}</Type>
          </div>
        </Show>
        <Show when={props.notice}>
          {(notice) => <Type role="alert" class="text-center text-destructive-text">{notice()}</Type>}
        </Show>
      </section>
    </LearningActivityFrame>
  );
}
