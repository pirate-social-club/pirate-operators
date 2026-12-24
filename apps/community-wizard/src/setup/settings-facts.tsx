// The box on a page that Settings opens: a few facts, each with its name.
import type { ParentProps } from "solid-js";
import { CopyButton } from "./setup-shell.tsx";

export function SettingsFacts(props: ParentProps<{ label: string }>) {
  return (
    <section
      aria-label={props.label}
      class="flex flex-col divide-y divide-border-soft rounded-lg border border-border px-3 py-1"
    >
      {props.children}
    </section>
  );
}

const rowClass = "grid min-h-[42px] grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-x-3 py-1";

export function SettingsFact(props: { label: string; value: string }) {
  return (
    <div class={rowClass}>
      <span class="text-sm leading-5 text-muted-foreground">{props.label}</span>
      <span class="wrap-anywhere">{props.value}</span>
    </div>
  );
}

/** Shortened to one line. Copy gives all of it, and so does a screen reader. */
export function AddressFact(props: { address: string }) {
  return (
    <div class={rowClass}>
      <span class="text-sm leading-5 text-muted-foreground">Address</span>
      <span title={props.address}>
        <span aria-hidden="true" class="font-mono text-[15px] leading-[22px]">
          {props.address.slice(0, 6)}…{props.address.slice(-4)}
        </span>
        <span class="sr-only">{props.address}</span>
      </span>
      <CopyButton class="contents" label="address" value={props.address} />
    </div>
  );
}
