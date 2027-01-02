// Page frame and shared parts for Community setup, built from the shared kit
// (@pirate/web-solid-ui). Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Simple setup". Components take plain props and own no
// server state, so Storybook and the installed Wizard render the same markup.
import type { JSX } from "@solidjs/web";
import { createContext, createEffect, createMemo, createSignal, For, Show, useContext, type ParentProps } from "solid-js";
import {
  Button,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconCopy,
  IconPlus,
  PirateBrandMark,
  TextField,
  TextFieldErrorMessage,
  TextFieldInput,
  TextFieldLabel,
  Type,
  cn,
} from "../design-system.ts";
import { SETUP_STEPS, type SetupStep } from "./setup-order.ts";

export type { SetupStep };
export const isArabic = () =>
  typeof location !== "undefined" &&
  new URLSearchParams(location.search).get("lang")?.trim().toLowerCase() === "ar";

export type RailStep = SetupStep | "usernames" | "telegram";

const LABELS: Record<RailStep, string> = {
  usernames: "Usernames",
  telegram: "Telegram",
  name: "Name",
  addresses: "Domains",
  storage: "Storage",
  speech: "Speech",
  approve: "Approve",
};

/** Only finished steps allowed by the current journey can be reopened. */
export const SetupNav = createContext<{
  open?: (step: SetupStep) => void;
  canOpen?: (step: SetupStep) => boolean;
  steps?: readonly RailStep[];
  labels?: Partial<Record<RailStep, string>>;
  revisit?: (step: RailStep) => void;
}>({});

export interface SetupShellProps {
  /** Current step in the left list. Omit for centred pages (code, waits, status). */
  step?: RailStep;
  /** Where an approval is in its set, such as "3 of 4". */
  approvalCount?: string;
  /** Draw content over the page, such as the wallet window. */
  overlay?: JSX.Element;
  /** Explicit direction for RTL views. Language tags stay on localized text only. */
  dir?: "ltr" | "rtl";
}

export function SetupShell(props: ParentProps<SetupShellProps>) {
  return (
    <div
      class="relative flex min-h-dvh flex-col bg-background text-foreground antialiased"
      dir={props.dir}
    >
      <header class={cn("flex h-16 shrink-0 items-center gap-3 border-b border-border-soft px-5 lg:px-8", props.step && "max-lg:hidden")}>
        <PirateBrandMark class="size-8 rounded-md" />
        <span class="text-[15px] font-medium leading-5 text-muted-foreground">Community setup</span>
      </header>
      <Show
        when={props.step}
        fallback={
          <main class="flex flex-1 items-center justify-center px-5 py-5 lg:p-12">
            <div class="flex w-[440px] max-w-full flex-col gap-7">{props.children}</div>
          </main>
        }
      >
        {(step) => (
          // From lg (1024 px): the step rail beside the page, whose column can
          // shrink (min-w-0) where rail, padding and 560 px content exceed the
          // width. Narrower: one bar with Back, the step's name and its count,
          // over a line of segments, one for each step.
          <div class="flex flex-1 flex-col lg:flex-row">
            <SetupRail step={step()} approvalCount={props.approvalCount} />
            <main class="flex min-w-0 flex-1 px-5 pb-8 pt-5 lg:px-24 lg:py-[72px]">
              <div class="flex w-[560px] min-w-0 max-w-full flex-col gap-5 lg:gap-7">{props.children}</div>
            </main>
          </div>
        )}
      </Show>
      {props.overlay}
    </div>
  );
}

export function SetupRail(props: { step: RailStep; approvalCount?: string }) {
  const nav = useContext(SetupNav);
  const steps = () => nav.steps ?? SETUP_STEPS;
  const current = () => steps().indexOf(props.step);
  const reopen = (step: RailStep) => {
    if (nav.revisit) return () => nav.revisit?.(step);
    if (step === "usernames" || step === "telegram") return;
    if (nav.open && nav.canOpen?.(step)) return () => nav.open?.(step);
  };
  return (
    <nav
      aria-label="Setup steps"
      class="shrink-0 border-border-soft max-lg:relative max-lg:px-5 max-lg:pt-[60px] lg:w-[280px] lg:border-e lg:px-6 lg:py-12"
    >
      <ol class="flex gap-1 lg:flex-col">
        <For each={steps()}>
          {(step, index) => {
            const state = () =>
              index() < current() ? "done" : index() === current() ? "current" : "todo";
            return (
              <li
                aria-current={state() === "current" ? "step" : undefined}
                class={cn(
                  "flex min-w-0 items-center max-lg:h-1 max-lg:flex-1 max-lg:rounded-full lg:gap-3 lg:rounded-lg lg:px-3 lg:py-2.5 lg:text-[15px] lg:leading-5",
                  state() === "current" ? "font-semibold max-lg:bg-primary lg:bg-card" : "max-lg:relative",
                  state() === "done" && "max-lg:bg-primary/45",
                  state() === "todo" && "text-muted-foreground max-lg:bg-secondary",
                )}
              >
                <span
                  aria-hidden="true"
                  class={cn(
                    "flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] leading-4 max-lg:hidden",
                    state() === "done" && "bg-primary-subtle text-primary-text",
                    state() === "current" && "bg-primary font-semibold text-primary-foreground",
                    state() === "todo" && "border border-border font-medium",
                  )}
                >
                  <Show when={state() === "done"} fallback={index() + 1}>
                    <IconCheck class="size-3.5" />
                  </Show>
                </span>
                <Show
                  when={state() === "done" && reopen(step)}
                  fallback={
                    <span
                      class={
                        state() === "current"
                          ? "max-lg:absolute max-lg:inset-x-16 max-lg:top-0 max-lg:flex max-lg:h-14 max-lg:items-center max-lg:justify-center"
                          : "max-lg:sr-only"
                      }
                    >
                      {nav.labels?.[step] ?? LABELS[step]}
                    </span>
                  }
                >
                  {(open) => (
                    <button class="cursor-pointer text-start underline-offset-4 hover:underline max-lg:absolute max-lg:inset-x-0 max-lg:-top-3 max-lg:h-7" onClick={open()} type="button">
                      <span class="max-lg:sr-only">{nav.labels?.[step] ?? LABELS[step]}</span>
                    </button>
                  )}
                </Show>
                <Show when={step === "approve" && state() === "current" && props.approvalCount}>
                  <span class="whitespace-nowrap text-sm font-normal leading-5 text-muted-foreground max-lg:absolute max-lg:end-5 max-lg:top-0 max-lg:flex max-lg:h-14 max-lg:items-center lg:ms-auto">
                    {props.approvalCount}
                  </span>
                </Show>
              </li>
            );
          }}
        </For>
      </ol>
    </nav>
  );
}

/** One line with a link inside its sentence. */
export interface SetupLinkLine {
  before: string;
  link: { label: string; href: string };
  after?: string;
}

/** One line with an isolated LTR name (such as a domain or TLD) inside its sentence. */
export interface SetupNameLine {
  before: string;
  ltrName: string;
  after?: string;
}

export interface SetupHeadingProps {
  title: string;
  /** At most one line. An error takes its place. */
  line?: string | SetupLinkLine | SetupNameLine;
  error?: string | SetupLinkLine;
  onBack?: () => void;
  /** Accessible name of the back button when localized. */
  backLabel?: string;
  /** Language tag applied only to this heading's text and back button. */
  lang?: string;
  /** Keep the non-error line in a persistent polite live region (role="status"). */
  statusLine?: boolean;
  /** Move keyboard/screen-reader focus to the heading when this view mounts. */
  focusTitle?: boolean;
}

export function SetupBack(props: { onBack?: () => void; label?: string; lang?: string }) {
  return (
    <Show when={props.onBack}>
      {(back) => (
        <Button
          aria-label={props.label ?? "Back"}
          class="size-10 border-border-soft lg:border"
          lang={props.lang}
          onClick={back()}
          size="icon"
          variant="ghost"
        >
          <IconArrowLeft class="size-5 rtl:rotate-180" />
        </Button>
      )}
    </Show>
  );
}

function isSetupLinkLine(line: unknown): line is SetupLinkLine {
  return (
    typeof line === "object" &&
    line !== null &&
    "before" in line &&
    "link" in line &&
    typeof (line as SetupLinkLine).before === "string"
  );
}

function isSetupNameLine(line: unknown): line is SetupNameLine {
  return (
    typeof line === "object" &&
    line !== null &&
    "before" in line &&
    "ltrName" in line &&
    typeof (line as SetupNameLine).ltrName === "string"
  );
}

function LineText(props: { line: string | SetupLinkLine | SetupNameLine }) {
  const linked = () => (isSetupLinkLine(props.line) ? props.line : undefined);
  const named = () => (isSetupNameLine(props.line) ? props.line : undefined);
  return (
    <Show
      when={linked()}
      fallback={
        <Show when={named()} fallback={props.line as string}>
          {(line) => (
            <>
              {line().before}
              <bdi dir="ltr">{line().ltrName}</bdi>
              {line().after}
            </>
          )}
        </Show>
      }
    >
      {(line) => (
        <>
          {line().before}
          <a
            class="font-medium text-primary-text underline-offset-4 hover:underline"
            href={line().link.href}
            rel="noreferrer"
            target="_blank"
          >
            {line().link.label}
          </a>
          {line().after}
        </>
      )}
    </Show>
  );
}

export function SetupHeading(props: SetupHeadingProps) {
  return (
    <div class="flex flex-col gap-5">
      <Show when={props.onBack}>
        {/* Below lg this row lies on the bar that names the step. */}
        <div class="flex min-h-10 items-center justify-between max-lg:[nav~main_&]:pointer-events-none max-lg:[nav~main_&]:absolute max-lg:[nav~main_&]:inset-x-5 max-lg:[nav~main_&]:top-0 max-lg:[nav~main_&]:h-14 max-lg:[nav~main_&]:*:pointer-events-auto">
          <span class="max-lg:-ms-2.5">
            <SetupBack label={props.backLabel} lang={props.lang} onBack={props.onBack} />
          </span>
        </div>
      </Show>
      <div
        class="flex flex-col gap-2"
        lang={props.lang}
        ref={(el) => {
          if (!props.focusTitle) return;
          queueMicrotask(() => {
            const heading = el.querySelector("h1");
            if (heading?.isConnected) {
              heading.tabIndex = -1;
              heading.focus();
            }
          });
        }}
      >
        <Type as="h1" class="text-[32px] leading-10 tracking-[-0.025em] outline-none" variant="h1">
          {props.title}
        </Type>
        <Show
          when={props.statusLine}
          fallback={
            <Show
              when={props.error}
              fallback={
                <Show when={props.line}>
                  {(line) => (
                    <Type as="p" class="text-muted-foreground" variant="body">
                      <LineText line={line()} />
                    </Type>
                  )}
                </Show>
              }
            >
              {(error) => (
                <SetupAlert>
                  <LineText line={error()} />
                </SetupAlert>
              )}
            </Show>
          }
        >
          <div>
            <div role="status">
              <Show when={!props.error && props.line}>
                {(line) => (
                  <Type as="p" class="text-muted-foreground" variant="body">
                    <LineText line={line()} />
                  </Type>
                )}
              </Show>
            </div>
            <Show when={props.error}>
              {(error) => (
                <SetupAlert>
                  <LineText line={error()} />
                </SetupAlert>
              )}
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}

export interface SetupActionProps {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
  /** Centre the button (status pages); forms keep it at the end. */
  centered?: boolean;
  type?: "button" | "submit";
}

export function SetupAction(props: SetupActionProps) {
  return (
    <div class={cn("flex pt-2", props.centered ? "justify-center" : "justify-end")}>
      <Button
        class="px-7"
        disabled={props.disabled}
        loading={props.loading}
        onClick={props.onClick}
        size="lg"
        type={props.type ?? "button"}
      >
        {props.label}
      </Button>
    </div>
  );
}

export interface SetupKeyFormProps {
  title: string;
  /** What to make, with a link to where the key is made. */
  line: SetupLinkLine;
  label: string;
  value: string;
  onInput?: (value: string) => void;
  onBack?: () => void;
  /** The key itself is wrong: the input turns red and shows this. */
  error?: string;
  /** Something else failed: shown under the input only. */
  note?: string;
  /** The runner's validated error code for that failure. */
  code?: string;
  /** Save, or Check again once a save may have landed. */
  action: string;
  onAction?: () => void;
  /** Optional secondary outline action beside the primary button (e.g. recheck saved key). */
  secondaryAction?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    ref?: (el: HTMLElement) => void;
  };
  busy?: boolean;
}

/** One pasted key or token from another service: storage, speech, Telegram. */
export function SetupKeyForm(props: SetupKeyFormProps) {
  return (
    <form
      class="contents"
      novalidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!props.busy) props.onAction?.();
      }}
    >
      <SetupHeading line={props.error ? undefined : props.line} onBack={props.onBack} title={props.title} />
      <SetupField
        error={props.error}
        label={props.label}
        note={props.note}
        onInput={props.onInput}
        type="password"
        value={props.value}
      />
      <Show when={props.code}>{(code) => <SetupErrorCode code={code()} />}</Show>
      <Show
        when={props.secondaryAction}
        fallback={<SetupAction label={props.action} loading={props.busy} type="submit" />}
      >
        {(secondary) => (
          <div class="flex flex-wrap justify-end gap-3 pt-2">
            <Button
              class="px-6"
              disabled={props.busy || secondary().disabled}
              onClick={secondary().onClick}
              ref={(el: HTMLElement) => secondary().ref?.(el)}
              size="lg"
              type="button"
              variant="outline"
            >
              {secondary().label}
            </Button>
            <Button class="px-7" loading={props.busy} size="lg" type="submit">
              {props.action}
            </Button>
          </div>
        )}
      </Show>
    </form>
  );
}

export interface SetupRowProps {
  icon: JSX.Element;
  /** What the row connects, shown until it is connected. */
  label: string;
  /** The connected value, such as a domain or a bot's username. */
  value?: string;
  onAdd?: () => void;
  /** Accessible name of Add, such as "Add Web2 domain". */
  addLabel: string;
  /** Add is a plus. `addLabel` still names it. */
  addIcon?: boolean;
  /** The value does not work yet, and why: shown in place of the tick. */
  problem?: string;
  /** Open the connected value; it becomes a button. */
  onOpen?: () => void;
  /** Accessible name of that button. */
  openLabel?: string;
}

/** One hub row: Add until connected, then the value with a tick. */
export function SetupRow(props: SetupRowProps) {
  return (
    <div class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4">
      <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
        {props.icon}
      </span>
      <Show
        when={props.value && props.onOpen}
        fallback={
          <span class="min-w-0 flex-1 truncate text-base font-semibold leading-6">{props.value ?? props.label}</span>
        }
      >
        <button
          aria-label={props.openLabel}
          class="min-w-0 flex-1 cursor-pointer truncate text-start text-base font-semibold leading-6 underline-offset-4 hover:underline"
          onClick={props.onOpen}
          type="button"
        >
          {props.value}
        </button>
      </Show>
      <Show
        when={props.value}
        fallback={
          <Button
            aria-label={props.addLabel}
            class={props.addIcon ? "shrink-0" : undefined}
            onClick={props.onAdd}
            size={props.addIcon ? "icon" : "sm"}
            variant="outline"
          >
            <Show when={props.addIcon} fallback={"Add"}>
              <IconPlus class="size-5" />
            </Show>
          </Button>
        }
      >
        <Show
          when={props.problem}
          fallback={<IconCheckCircle aria-label="Connected" aria-hidden="false" class="size-6 text-success" role="img" />}
        >
          <span class="shrink-0 text-sm text-warning">{props.problem}</span>
        </Show>
      </Show>
    </div>
  );
}

/** A form-level message, shown under the heading. */
export function SetupAlert(props: ParentProps) {
  return (
    <p class="text-base leading-6 text-destructive-text" role="alert">
      {props.children}
    </p>
  );
}

/** The runner's error code, for reporting a problem. */
export function SetupErrorCode(props: { code: string; class?: string }) {
  return (
    <p class={cn("text-xs text-muted-foreground", props.class)}>
      Error code:{" "}
      <code class="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground" data-error-code={props.code}>
        {props.code}
      </code>
    </p>
  );
}

export interface SetupFieldProps {
  label: string;
  value: string;
  onInput?: (value: string) => void;
  /** The value is wrong: the input turns red and shows this. */
  error?: string;
  /** Something else failed, such as a service check: shown under the input only. */
  note?: string;
  type?: "text" | "password";
  /** Not needed to continue: no required mark. */
  optional?: boolean;
  inputmode?: string;
  autocomplete?: string;
  placeholder?: string;
  suffix?: string;
  disabled?: boolean;
}

export function SetupField(props: SetupFieldProps) {
  return (
    <TextField
      class="gap-2"
      disabled={props.disabled}
      onChange={(value: string) => props.onInput?.(value)}
      required={!props.optional}
      validationState={props.error ? "invalid" : "valid"}
      value={props.value}
    >
      <TextFieldLabel class="text-sm leading-5">
        {props.label}
        <Show when={!props.optional}>
          <span aria-hidden="true" class="ms-[3px] font-normal text-destructive-text">
            *
          </span>
        </Show>
      </TextFieldLabel>
      <div class={props.suffix ? "relative" : "contents"}>
        <TextFieldInput
          autocomplete={props.autocomplete ?? "off"}
          class={cn("px-3 data-[invalid]:border-destructive", props.suffix && "pe-32")}
          disabled={props.disabled}
          inputmode={props.inputmode}
          placeholder={props.placeholder}
          spellcheck={false}
          // Kobalte forwards type to the input; the kit's props type omits it.
          {...({ type: props.type ?? "text" } as object)}
        />
        <Show when={props.suffix}>
          <span class="pointer-events-none absolute inset-y-0 end-3 flex max-w-28 items-center text-muted-foreground">
            <span class="truncate">{props.suffix}</span>
          </span>
        </Show>
      </div>
      <TextFieldErrorMessage class="text-sm leading-5">{props.error}</TextFieldErrorMessage>
      <Show when={!props.error && props.note}>
        <p class="text-sm leading-5 text-destructive-text" dir="auto" role="alert">
          {props.note}
        </p>
      </Show>
    </TextField>
  );
}

export type CopyStatus = "idle" | "pending" | "copied" | "failed";

export function createClipboardCopy(value: () => string, onFailed?: () => void) {
  const valueEpoch = createMemo(() => {
    value();
    return Symbol();
  });
  const [attempt, setAttempt] = createSignal<{ epoch: symbol; status: CopyStatus }>();
  const status = (): CopyStatus => {
    const current = attempt();
    return current && current.epoch === valueEpoch() ? current.status : "idle";
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  createEffect(valueEpoch, () => () => {
    // A pending clipboard write can finish after replacement or unmount.
    generation++;
    clearTimeout(timer);
  });
  const copy = async () => {
    if (status() === "pending") return;
    const epoch = valueEpoch();
    const current = generation;
    clearTimeout(timer);
    setAttempt({ epoch, status: "pending" });
    try {
      await navigator.clipboard.writeText(value());
      if (current !== generation || epoch !== valueEpoch()) return;
      setAttempt({ epoch, status: "copied" });
      timer = setTimeout(() => {
        if (current === generation && epoch === valueEpoch()) setAttempt(undefined);
      }, 2000);
    } catch {
      if (current !== generation || epoch !== valueEpoch()) return;
      setAttempt({ epoch, status: "failed" });
      onFailed?.();
    }
  };
  return { status, copy };
}

/** Standalone feedback stacks under the button. A grid row can use
 * class="contents" to span the feedback across all of its columns. */
export function CopyButton(props: {
  value: string;
  label: string;
  class?: string;
  /** The owner has to copy it by hand, so a shortened value must be shown whole. */
  onFailed?: () => void;
}) {
  const { status, copy } = createClipboardCopy(() => props.value, () => props.onFailed?.());
  return (
    <span class={props.class ?? "inline-grid min-w-0 justify-items-start"}>
      <Button
        aria-label={status() === "copied" ? `${props.label} copied` : `Copy ${props.label}`}
        class="size-9 text-muted-foreground"
        disabled={status() === "pending"}
        onClick={copy}
        size="icon"
        variant="ghost"
      >
        <Show when={status() === "copied"} fallback={<IconCopy class="size-[18px]" />}>
          <IconCheck class="size-[18px] text-success" />
        </Show>
      </Button>
      <Show when={status() === "failed"}>
        <span class="col-span-full block text-sm text-destructive-text" role="alert">
          Couldn’t copy. Copy the {props.label} manually.
        </span>
      </Show>
    </span>
  );
}
