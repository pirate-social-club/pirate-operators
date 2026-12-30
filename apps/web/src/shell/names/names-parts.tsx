// Shared pieces of the planned username screens, drawn after the Paper boards
// Names/Manage, Names/Claim and Names/Store.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal, createUniqueId } from "solid-js";
import {
  Button,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  Input,
  MobilePageHeader,
  ModalTitle,
  Type,
  cn,
} from "../../design-system.ts";
import { liveStatusLocale } from "../../live-status-locale.ts";
import { StatusGlyph } from "../../ui/error-state.tsx";
import { nameText } from "./names-locale.ts";
import { typedAmount } from "./names-model.ts";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** An opening sheet takes the focus itself, so that no line in it looks chosen. */
export const focusSheet = (event: Event): void => {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus();
};

/** `framed` for a list inside a sheet, which has the lists' own colour. */
export function Rows(props: { children: JSX.Element; label?: string; framed?: boolean }) {
  return (
    <ul aria-label={props.label} class={cn("flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl",
      "[&>li:first-child>*:first-child]:rounded-t-[11px] [&>li:last-child>*:last-child]:rounded-b-[11px]",
      props.framed ? "border border-input bg-background" : "bg-card")}>
      {props.children}
    </ul>
  );
}

/** A small heading. Above prices it is the one place that names the currency; the
 * amounts themselves only have a $. */
export function Group(props: { label: string; children: JSX.Element }) {
  return (
    <section class="flex flex-col gap-2">
      <h2 class="text-sm font-medium text-muted-foreground">{props.label}</h2>
      {props.children}
    </section>
  );
}

function RowText(props: { label: string; detail?: string; tone?: "warning" }) {
  return (
    <span class="flex min-w-0 flex-1 flex-col text-start">
      <span class="break-words font-medium"><bdi>{props.label}</bdi></span>
      <Show when={props.detail}>
        <span class={cn("text-sm", props.tone === "warning" ? "text-warning" : "text-muted-foreground")}>{props.detail}</span>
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
  valueTone?: "warning" | "price";
  /** A second, quieter line under the value. */
  valueDetail?: string;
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
        <span class={cn("flex shrink-0 flex-col text-end tabular-nums", props.valueTone === "warning" ? "text-warning" : props.valueTone === "price" ? "" : "text-muted-foreground")}>
          {props.value}
          <Show when={props.valueDetail}><span class="text-sm text-muted-foreground">{props.valueDetail}</span></Show>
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
  /** The detail needs attention. */
  detailTone?: "warning";
  /** A button at the end, outside the choice itself. */
  action?: JSX.Element;
  checked: boolean;
  disabled?: boolean;
  /** One line high, inside a sheet. */
  compact?: boolean;
  onChoose: () => void;
}) {
  return (
    <li class="flex items-center">
      <label
        class={cn(
          "flex min-w-0 flex-1 items-center gap-3 px-4",
          props.compact ? "min-h-12 py-2.5" : "min-h-16 py-3",
          props.disabled ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer hover:bg-muted/60",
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
            "grid size-5 shrink-0 place-items-center rounded-full border-2 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring",
            props.checked ? "border-primary" : "border-muted-foreground",
          )}
        >
          <Show when={props.checked}><span class="size-2.5 rounded-full bg-primary" /></Show>
        </span>
        {props.left}
        <RowText label={props.label} detail={props.detail} tone={props.detailTone} />
        {props.right}
      </label>
      <Show when={props.action}><span class="shrink-0 pe-2">{props.action}</span></Show>
    </li>
  );
}

/** A short field at the end of a line, with its number on the right so that amounts
 * line up. The $ or % stands next to the field: only the number is typed. */
export function AmountInput(props: {
  label: string;
  value: string;
  dollar?: boolean;
  percent?: boolean;
  placeholder?: string;
  invalid?: boolean;
  onInput: (value: string) => void;
}) {
  const hintId = createUniqueId();
  const arabic = liveStatusLocale() === "ar";
  const [edit, setEdit] = createSignal<{ text: string; value: string } | undefined>(undefined);
  const read = (text: string) => typedAmount(text, props.dollar ? "price" : props.percent ? "percent" : "days");
  // Keep invalid text in the form so hiding or copying a price preserves it.
  // The prefix prevents even a blank royalty from being read as zero.
  const invalid = () => props.value.startsWith("?");
  const text = () => {
    if (invalid()) return props.value.slice(1);
    const draft = edit();
    return draft?.value === props.value ? draft.text : props.value;
  };
  const hint = () => {
    const choices = invalid() ? read(text()).choices : undefined;
    return choices && (arabic
      ? `\u2066${choices.whole}\u2069 أم \u2066${choices.decimal}\u2069؟`
      : `${choices.whole} or ${choices.decimal}?`);
  };
  const update = (text: string) => {
    const { value } = read(text);
    setEdit(value === null ? undefined : { text, value });
    props.onInput(value ?? "?" + text);
  };
  return (
    <label dir="ltr" class="flex shrink-0 cursor-text flex-col items-end gap-1">
      <span class="flex items-center gap-2">
        <Show when={props.dollar}><span aria-hidden="true" class="text-muted-foreground">$</span></Show>
        <span
          class={cn(
            "flex h-11 w-20 items-center rounded-[var(--radius-lg)] border bg-background px-3 focus-within:ring-2",
            props.invalid ? "border-destructive focus-within:ring-destructive" : "border-input focus-within:ring-ring",
          )}
        >
          <Input
            variant="flat"
            class="h-full min-w-0 text-end tabular-nums"
            dir="ltr"
            aria-label={props.label}
            aria-invalid={props.invalid || invalid() ? "true" : undefined}
            aria-describedby={hint() ? hintId : undefined}
            autocomplete="off"
            inputmode="decimal"
            placeholder={props.placeholder}
            value={text()}
            onPaste={(event) => {
              const text = event.clipboardData?.getData("text/plain");
              // A single-line input would silently join digits on different lines.
              if (!text || !/[\r\n]/u.test(text)) return;
              event.preventDefault();
              const field = event.currentTarget;
              field.setRangeText(text.replace(/[\r\n]+/gu, " "), field.selectionStart!, field.selectionEnd!, "end");
              update(field.value);
            }}
            onInput={(event) => update(event.currentTarget.value)}
          />
        </span>
        <Show when={props.percent}><span aria-hidden="true" class="text-muted-foreground">%</span></Show>
      </span>
      <Show when={hint()}>
        {(hint) => <span id={hintId} dir={arabic ? "rtl" : "ltr"} role="status" class="text-sm text-destructive-text">{hint()}</span>}
      </Show>
    </label>
  );
}

/** A field for a name, with its TLD at the end when there is only one. */
export function NameField(props: {
  id?: string;
  label: string;
  value: string;
  placeholder?: string;
  tld?: string;
  invalid?: boolean;
  describedBy?: string;
  ref?: (element: HTMLInputElement) => void;
  onInput: (value: string) => void;
}) {
  return (
    <div
      dir="ltr"
      class={cn(
        "flex h-11 items-center rounded-[var(--radius-lg)] border bg-background px-4 focus-within:ring-2",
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
      <Show when={props.tld}><span class="shrink-0 text-muted-foreground">.{props.tld}</span></Show>
    </div>
  );
}

/** Who a typed username or wallet address belongs to. */
export interface Recipient {
  readonly name?: string;
  readonly wallet: string;
}
/** `null` when nobody has that username, `undefined` while it is not complete.
 * "unavailable" when the lookup did not answer, which says nothing about the name. */
export type FindRecipient = (typed: string) => Recipient | "checking" | "unavailable" | null | undefined;

export const isRecipient = (found: ReturnType<FindRecipient>): found is Recipient => typeof found === "object" && found !== null;

/** Who gets the name. The line below shows the other half of what was typed. */
export function GiftTo(props: { value: string; find: FindRecipient; onInput: (value: string) => void }) {
  const id = createUniqueId();
  const found = () => props.find(props.value.trim());
  const byWallet = () => props.value.trim().toLowerCase().startsWith("0x");
  const line = () => {
    const now = found();
    if (now === null) return "Nobody has that username.";
    if (now === "checking") return "Checking…";
    if (now === "unavailable") return "Couldn’t check. Try again.";
    return byWallet() ? now?.name : now?.wallet;
  };
  return (
    <div class="flex flex-col gap-1.5">
      <span class="flex items-center justify-between gap-3">
        <span aria-hidden="true" class="font-medium">To</span>
        <span class="text-sm text-muted-foreground">Username or wallet address</span>
      </span>
      <NameField label="To, username or wallet address" value={props.value} invalid={found() === null} describedBy={id} onInput={props.onInput} />
      <p id={id} role="status" class={cn("min-h-6 text-sm leading-6 [overflow-wrap:anywhere]", found() === null ? "text-destructive-text" : "text-muted-foreground")}>
        <bdi>{line()}</bdi>
      </p>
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
            <dd class="text-end font-medium"><bdi>{value}</bdi></dd>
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
      <MobilePageHeader class="sticky md:hidden" density="compact" title={props.title} backIcon={<IconArrowLeft class="size-5 rtl:rotate-180" />} onBackClick={() => props.onBack()} />
      <main class="mx-auto flex w-full max-w-[640px] flex-1 flex-col gap-6 p-5 md:py-8">
        <div class="flex items-center gap-2 max-md:sr-only">
          <IconButton aria-label={nameText("back")} class="-ms-2 max-md:hidden" variant="ghost" onClick={() => props.onBack()}>
            <IconArrowLeft class="size-5 rtl:rotate-180" />
          </IconButton>
          <Type as="h1" variant="h2">{props.title}</Type>
        </div>
        {props.children}
      </main>
    </div>
  );
}

/** One centred message in a sheet: waiting, done or failed. Without `onRetry` a failure only closes. */
export function SheetMessage(props: {
  kind: "waiting" | "done" | "failed";
  title: string;
  line: string;
  onRetry?: () => void;
  onClose: () => void;
  /** Waiting takes long: the member can go on meanwhile. */
  leave?: boolean;
}) {
  const retry = () => props.kind === "failed" && props.onRetry;
  return (
    <div class="flex flex-col items-center text-center">
      <div class="flex max-w-full flex-col items-center" role={props.kind === "failed" ? "alert" : "status"}
        aria-busy={props.kind === "waiting" ? "true" : undefined}>
        <StatusGlyph kind={props.kind} class={props.kind === "waiting" ? "text-primary" : undefined} />
        <ModalTitle class="mt-4 max-w-full break-words text-center text-xl font-semibold leading-7"><bdi>{props.title}</bdi></ModalTitle>
        <Show when={props.line}><p class="mt-2 max-w-full break-words text-muted-foreground"><bdi>{props.line}</bdi></p></Show>
      </div>
      <Show when={props.kind !== "waiting" || props.leave}>
        <Button class="mt-6 w-full" size="lg" onClick={() => (retry() ? props.onRetry?.() : props.onClose())}>
          {nameText(retry() ? "tryAgain" : props.kind === "waiting" ? "next" : "done")}
        </Button>
      </Show>
    </div>
  );
}
