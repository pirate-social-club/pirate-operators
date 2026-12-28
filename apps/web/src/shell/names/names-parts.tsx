// Shared pieces of the planned username screens, drawn after the Paper boards
// Names/Manage, Names/Claim and Names/Store.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  IconCheck,
  Input,
  MobilePageHeader,
  Type,
  cn,
} from "../../design-system.ts";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

export function Rows(props: { children: JSX.Element; label?: string }) {
  return (
    <ul aria-label={props.label} class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl bg-card">
      {props.children}
    </ul>
  );
}

export function Group(props: { label: string; children: JSX.Element }) {
  return (
    <section class="flex flex-col gap-2">
      <h2 class="text-sm font-medium text-muted-foreground">{props.label}</h2>
      {props.children}
    </section>
  );
}

function RowText(props: { label: string; detail?: string }) {
  return (
    <span class="flex min-w-0 flex-1 flex-col text-start">
      <span class="break-words font-medium"><bdi>{props.label}</bdi></span>
      <Show when={props.detail}>
        <span class="text-sm text-muted-foreground">{props.detail}</span>
      </Show>
    </span>
  );
}

/** One line of a list. With `onOpen` the whole line is a button. */
export function Row(props: {
  label: string;
  detail?: string;
  left?: JSX.Element;
  value?: JSX.Element;
  valueTone?: "warning";
  right?: JSX.Element;
  note?: string;
  onOpen?: () => void;
  /** A line that adds something has no arrow. */
  noArrow?: boolean;
}) {
  const inner = () => (
    <>
      {props.left}
      <RowText label={props.label} detail={props.detail} />
      <Show when={props.value}>
        <span class={cn("shrink-0 text-end", props.valueTone === "warning" ? "text-warning" : "text-muted-foreground")}>
          {props.value}
        </span>
      </Show>
      {props.right}
    </>
  );
  return (
    <li>
      <Show
        when={props.onOpen}
        fallback={
          <div class={cn("flex min-h-16 items-center gap-3 px-4", props.right ? "py-2" : "py-3")}>{inner()}</div>
        }
      >
        {(open) => (
          <button
            type="button"
            class={cn("flex min-h-16 w-full items-center gap-3 px-4 py-3 hover:bg-muted/60", focusRing)}
            onClick={() => open()()}
          >
            {inner()}
            <Show when={!props.noArrow}>
              <IconCaretRight class="size-5 shrink-0 text-muted-foreground rtl:rotate-180" />
            </Show>
          </button>
        )}
      </Show>
      <Show when={props.note}>
        <p role="alert" class="px-4 pb-3 text-sm text-destructive-text">{props.note}</p>
      </Show>
    </li>
  );
}

/** A choice in a list: the whole line is the target. */
export function ChoiceRow(props: {
  group: string;
  label: string;
  detail?: string;
  left?: JSX.Element;
  right?: JSX.Element;
  checked: boolean;
  disabled?: boolean;
  onChoose: () => void;
}) {
  return (
    <li>
      <label
        class={cn(
          "flex min-h-16 items-center gap-3 px-4 py-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring",
          props.disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted/60",
        )}
      >
        <input
          type="radio"
          class="peer sr-only"
          name={props.group}
          checked={props.checked}
          disabled={props.disabled}
          onChange={() => props.onChoose()}
        />
        <span
          aria-hidden="true"
          class={cn(
            "grid size-5 shrink-0 place-items-center rounded-full border-2",
            props.checked ? "border-primary" : "border-muted-foreground",
          )}
        >
          <Show when={props.checked}><span class="size-2.5 rounded-full bg-primary" /></Show>
        </span>
        {props.left}
        <RowText label={props.label} detail={props.detail} />
        {props.right}
      </label>
    </li>
  );
}

/** A short field at the end of a line, with its currency or unit inside. */
export function AmountInput(props: {
  label: string;
  value: string;
  unit?: string;
  placeholder?: string;
  invalid?: boolean;
  wide?: boolean;
  onInput: (value: string) => void;
}) {
  return (
    <span
      dir="ltr"
      class={cn(
        "flex h-11 shrink-0 items-center gap-2 rounded-[var(--radius-lg)] border bg-background px-4 focus-within:ring-2",
        props.wide ? "w-full" : props.unit ? "w-[120px]" : "w-28",
        props.invalid ? "border-destructive focus-within:ring-destructive" : "border-input focus-within:ring-ring",
      )}
    >
      <Input
        variant="flat"
        class="h-full min-w-0"
        aria-label={props.label}
        aria-invalid={props.invalid ? "true" : undefined}
        autocomplete="off"
        inputmode="decimal"
        placeholder={props.placeholder}
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <Show when={props.unit}><span class="shrink-0 text-muted-foreground">{props.unit}</span></Show>
    </span>
  );
}

/** A name and its TLD in one field. The TLD is a choice once there is more than one. */
export function NameField(props: {
  id?: string;
  label: string;
  value: string;
  placeholder?: string;
  tld: string;
  tlds?: readonly string[];
  invalid?: boolean;
  describedBy?: string;
  ref?: (element: HTMLInputElement) => void;
  onInput: (value: string) => void;
  onTld?: (tld: string) => void;
}) {
  return (
    <div
      dir="ltr"
      class={cn(
        "flex h-11 items-center rounded-[var(--radius-lg)] border bg-background ps-4 focus-within:ring-2",
        props.invalid ? "border-destructive focus-within:ring-destructive" : "border-input focus-within:ring-ring",
      )}
    >
      <Input
        ref={(element: HTMLInputElement) => props.ref?.(element)}
        id={props.id}
        variant="flat"
        class="h-full min-w-0"
        aria-label={props.label}
        aria-describedby={props.describedBy}
        aria-invalid={props.invalid ? "true" : undefined}
        autocomplete="off"
        autocapitalize="none"
        enterkeyhint="go"
        spellcheck={false}
        placeholder={props.placeholder}
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <Show
        when={(props.tlds?.length ?? 0) > 1}
        fallback={<span class="shrink-0 pe-4 text-muted-foreground">.{props.tld}</span>}
      >
        <DropdownMenu placement="top-end" gutter={8}>
          <DropdownMenuTrigger
            aria-label={`Ending .${props.tld}`}
            class={cn("flex h-full shrink-0 items-center gap-1.5 rounded-e-[var(--radius-lg)] ps-3 pe-4", focusRing)}
          >
            .{props.tld}
            <IconCaretRight class="size-4 rotate-90 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent aria-label="Endings">
            <For each={props.tlds}>
              {(tld) => (
                <DropdownMenuItem onSelect={() => props.onTld?.(tld)}>
                  <span dir="ltr">.{tld}</span>
                  <Show when={tld === props.tld}>
                    <IconCheck aria-label="Chosen" class="absolute end-3 size-4 text-primary-text" />
                  </Show>
                </DropdownMenuItem>
              )}
            </For>
          </DropdownMenuContent>
        </DropdownMenu>
      </Show>
    </div>
  );
}

/** Facts under a price: what it is on the left, the answer on the right. */
export function Lines(props: { lines: readonly (readonly [string, string])[] }) {
  return (
    <dl class="flex flex-col">
      <For each={props.lines}>
        {([label, value]) => (
          <div class="flex items-center justify-between gap-3 border-b border-border-soft py-3">
            <dt class="text-muted-foreground">{label}</dt>
            <dd class="text-end font-medium">{value}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

/** A member's page outside Manage: a header with Back and one column. */
export function NamesPage(props: { title: string; onBack: () => void; children: JSX.Element }) {
  return (
    <div class="flex min-h-dvh flex-col bg-background text-foreground">
      <MobilePageHeader class="sticky md:hidden" density="compact" title={props.title} onBackClick={() => props.onBack()} />
      <main class="mx-auto flex w-full max-w-[640px] flex-1 flex-col gap-6 p-5 md:py-8">
        <div class="flex items-center gap-2 max-md:sr-only">
          <IconButton aria-label="Back" class="-ms-2 max-md:hidden" variant="ghost" onClick={() => props.onBack()}>
            <IconArrowLeft class="size-5 rtl:rotate-180" />
          </IconButton>
          <Type as="h1" variant="h2">{props.title}</Type>
        </div>
        {props.children}
      </main>
    </div>
  );
}
