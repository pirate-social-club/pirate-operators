import { Show, type ParentProps } from "solid-js";
import { SetupHeading, SetupShell, type RailStep } from "../setup/setup-shell.tsx";

export { Actions, TextAction } from "../setup/setup-actions.tsx";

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
