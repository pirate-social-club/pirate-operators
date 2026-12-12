import { Show, type ParentProps } from "solid-js";
import { Button, cn } from "../design-system.ts";
import { SetupHeading, SetupShell, type RailStep } from "../setup/setup-shell.tsx";

export function Step(
  props: ParentProps<{
    step: RailStep;
    title: string;
    line?: string;
    back: () => void;
  }>,
) {
  return (
    <SetupShell step={props.step}>
      <SetupHeading title={props.title} line={props.line} onBack={props.back} />
      {props.children}
    </SetupShell>
  );
}

export function TextAction(props: ParentProps<{ onClick: () => void; label?: string; disabled?: boolean }>) {
  return (
    <button
      type="button"
      class="shrink-0 cursor-pointer text-sm font-medium text-primary-text hover:underline"
      disabled={props.disabled}
      aria-label={props.label}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export function Actions(
  props: ParentProps<{
    label: string;
    next: () => void;
    disabled?: boolean;
    split?: boolean;
  }>,
) {
  return (
    <div
      class={cn(
        "flex flex-wrap items-center gap-3 pt-2 sm:gap-6",
        props.split ? "justify-between" : "justify-end",
      )}
    >
      {props.children}
      <Button class="px-5 sm:px-7" disabled={props.disabled} size="lg" onClick={props.next}>
        {props.label}
      </Button>
    </div>
  );
}

export function SummaryLine(props: ParentProps<{ label?: string; value: string; hint?: string }>) {
  return (
    <div class="flex items-center justify-between gap-3 border-b border-border-soft py-3">
      <div class="min-w-0 [overflow-wrap:anywhere]">
        <Show when={props.label}>
          <p class="text-sm text-muted-foreground">{props.label}</p>
        </Show>
        <p class="text-base">{props.value}</p>
        <Show when={props.hint}>
          <p class="text-sm text-muted-foreground">{props.hint}</p>
        </Show>
      </div>
      {props.children}
    </div>
  );
}

export function Hint(props: ParentProps) {
  return <p class="text-sm leading-5 text-muted-foreground">{props.children}</p>;
}
