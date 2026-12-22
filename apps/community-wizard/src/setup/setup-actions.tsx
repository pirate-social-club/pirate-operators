// Small actions shared by the installed Wizard and its design preview.
import type { ParentProps } from "solid-js";
import { Button, cn } from "../design-system.ts";

export function TextAction(props: ParentProps<{ onClick?: () => void; label?: string; disabled?: boolean }>) {
  return (
    <button
      type="button"
      class="shrink-0 cursor-pointer text-sm font-medium text-primary-text enabled:hover:underline disabled:cursor-not-allowed disabled:opacity-50"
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
    next?: () => void;
    disabled?: boolean;
    loading?: boolean;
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
      <Button
        class="px-5 sm:px-7"
        disabled={props.disabled}
        loading={props.loading}
        size="lg"
        onClick={props.next}
      >
        {props.label}
      </Button>
    </div>
  );
}
