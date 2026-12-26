// The box on a page that Settings opens: a few facts, each with its name.
import { createSignal, Show, type ParentProps } from "solid-js";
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

/** Shortened to one line. Copy gives all of it, and so does a screen reader. When
 * copying fails it is shown whole, to be selected. */
export function AddressFact(props: {
  address: string;
  label?: string;
  copyAriaLabel?: string;
  copiedAriaLabel?: string;
  copyFailedMessage?: string;
}) {
  const [whole, setWhole] = createSignal(false);
  return (
    <div class={rowClass}>
      <span class="text-sm leading-5 text-muted-foreground">{props.label ?? "Address"}</span>
      <Show
        when={whole()}
        fallback={
          <span title={props.address}>
            <span aria-hidden="true" class="font-mono text-[15px] leading-[22px]" dir="ltr">
              {props.address.slice(0, 6)}…{props.address.slice(-4)}
            </span>
            <span class="sr-only">{props.address}</span>
          </span>
        }
      >
        <span class="select-all font-mono text-[15px] leading-[22px] wrap-anywhere" dir="ltr">{props.address}</span>
      </Show>
      <CopyButton
        class="contents"
        copiedAriaLabel={props.copiedAriaLabel}
        copyAriaLabel={props.copyAriaLabel}
        failedMessage={props.copyFailedMessage}
        label="address"
        onFailed={() => setWhole(true)}
        value={props.address}
      />
    </div>
  );
}
