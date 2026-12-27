// Settings of a live community, behind the finished page's Settings button. Its
// rows are the owner's only way to Telegram, the names, the keys, the posting
// wallet and the room for posts. A row only says how things stand: whatever can
// be done is on the page it opens. The look is Manage's list in the community's
// app (`SectionList`). It scrolls when the rows do not fit.
import { Show, type ParentProps } from "solid-js";
import { cn, IconCaretRight } from "../design-system.ts";
import type { RowValue } from "./settings-row-value.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

export function SettingsPage(props: ParentProps<{ onBack?: () => void }>) {
  return (
    <SetupShell>
      <SetupHeading onBack={props.onBack} title="Settings" />
      <div class="setup-rows flex flex-col gap-6">{props.children}</div>
    </SetupShell>
  );
}

export function SettingsGroup(props: ParentProps<{ label: string }>) {
  return (
    <section aria-label={props.label} class="flex flex-col gap-2">
      <h2 class="text-sm font-medium text-muted-foreground">{props.label}</h2>
      <div class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl bg-card">{props.children}</div>
    </section>
  );
}

export interface SettingsRowProps {
  name: string;
  /** The kind of an address, such as "ENS". */
  kind?: string;
  value?: RowValue;
  onOpen?: () => void;
}

/** Name, value, arrow. The whole row opens its page. */
export function SettingsRow(props: SettingsRowProps) {
  return (
    <button
      class="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => props.onOpen?.()}
      type="button"
    >
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="font-medium wrap-anywhere">{props.name}</span>
        <Show when={props.kind}>{(kind) => <span class="text-sm text-muted-foreground">{kind()}</span>}</Show>
      </span>
      <Show when={props.value}>
        {(value) => (
          <span
            class={cn("max-w-[55%] text-end wrap-anywhere", value().warning ? "text-warning" : "text-muted-foreground")}
            dir="auto"
          >
            {value().text}
          </span>
        )}
      </Show>
      <IconCaretRight aria-hidden="true" class="size-5 shrink-0 text-muted-foreground rtl:rotate-180" />
    </button>
  );
}
