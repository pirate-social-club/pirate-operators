// Page frame and shared parts for Community setup, built from the shared kit
// (@pirate/web-solid-ui). Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Simple setup". Components take plain props and own no
// server state, so Storybook and the installed Wizard render the same markup.
import type { JSX } from "@solidjs/web";
import { createContext, createSignal, For, onCleanup, Show, useContext, type ParentProps } from "solid-js";
import { Button } from "@/components/actions/button/button";
import { Type } from "@/components/data-display/type/type";
import {
  TextField,
  TextFieldErrorMessage,
  TextFieldInput,
  TextFieldLabel,
} from "@/components/forms/text-field/text-field";
import { IconArrowLeft, IconCheck, IconCopy } from "@/components/media/icons";
import { PirateBrandMark } from "@/patterns/identity/pirate-brand-mark/pirate-brand-mark";
import { cn } from "@/lib/cn";

export type SetupStep = "name" | "addresses" | "storage" | "approve";

const STEPS: { id: SetupStep; label: string }[] = [
  { id: "name", label: "Name" },
  { id: "addresses", label: "Addresses" },
  { id: "storage", label: "Storage" },
  { id: "approve", label: "Approve" },
];

/** Lets the installed Wizard reopen a finished step from the step list.
 * Stories provide nothing, so the list stays plain text there. */
export const SetupNav = createContext<{
  open?: (step: SetupStep) => void;
  canOpen?: (step: SetupStep) => boolean;
}>({});

export interface SetupShellProps {
  /** Current step in the left list. Omit for centred pages (code, waits, status). */
  step?: SetupStep;
  /** Draw content over the page, such as the wallet window. */
  overlay?: JSX.Element;
}

export function SetupShell(props: ParentProps<SetupShellProps>) {
  return (
    <div class="relative flex min-h-dvh flex-col bg-background text-foreground antialiased">
      <header class="flex h-16 shrink-0 items-center gap-3 border-b border-border-soft px-5 lg:px-8">
        <PirateBrandMark class="size-8 rounded-md" />
        <span class="text-[15px] font-medium leading-5 text-muted-foreground">Community setup</span>
      </header>
      <Show
        when={props.step}
        fallback={
          <main class="flex flex-1 items-center justify-center p-12">
            <div class="flex w-[440px] max-w-full flex-col gap-7">{props.children}</div>
          </main>
        }
      >
        {(step) => (
          // From lg (1024 px): the step rail beside the page, whose column can
          // shrink (min-w-0) where rail, padding and 560 px content exceed the
          // width. Narrower: the same steps as a two-column grid above the
          // page, so the page keeps the full width and finished steps stay
          // reachable.
          <div class="flex flex-1 flex-col lg:flex-row">
            <SetupRail step={step()} />
            <main class="flex min-w-0 flex-1 px-5 pb-10 pt-7 lg:px-24 lg:py-[72px]">
              <div class="flex w-[560px] min-w-0 max-w-full flex-col gap-7">{props.children}</div>
            </main>
          </div>
        )}
      </Show>
      {props.overlay}
    </div>
  );
}

function SetupRail(props: { step: SetupStep }) {
  const nav = useContext(SetupNav);
  const current = () => STEPS.findIndex((s) => s.id === props.step);
  return (
    <nav
      aria-label="Setup steps"
      class="shrink-0 border-b border-border-soft px-3 py-3 lg:w-[280px] lg:border-b-0 lg:border-e lg:px-6 lg:py-12"
    >
      <ol class="grid grid-cols-2 gap-1 lg:flex lg:flex-col">
        <For each={STEPS}>
          {(step, index) => {
            const state = () =>
              index() < current() ? "done" : index() === current() ? "current" : "todo";
            return (
              <li
                aria-current={state() === "current" ? "step" : undefined}
                class={cn(
                  "flex min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-[15px] leading-5 lg:gap-3 lg:px-3 lg:py-2.5",
                  state() === "current" && "bg-card font-semibold",
                  state() === "todo" && "text-muted-foreground",
                )}
              >
                <span
                  aria-hidden="true"
                  class={cn(
                    "flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] leading-4",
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
                  when={state() === "done" && nav.open && nav.canOpen?.(step.id)}
                  fallback={<span>{step.label}</span>}
                >
                  <button
                    class="cursor-pointer text-start hover:underline underline-offset-4"
                    onClick={() => nav.open?.(step.id)}
                    type="button"
                  >
                    {step.label}
                  </button>
                </Show>
              </li>
            );
          }}
        </For>
      </ol>
    </nav>
  );
}

export interface SetupHeadingProps {
  title: string;
  line?: string;
  onBack?: () => void;
}

export function SetupHeading(props: SetupHeadingProps) {
  return (
    <div class="flex flex-col gap-5">
      <Show when={props.onBack}>
        {(back) => (
          <Button
            aria-label="Back"
            class="size-10 border border-border-soft"
            onClick={back()}
            size="icon"
            variant="ghost"
          >
            <IconArrowLeft class="size-5" />
          </Button>
        )}
      </Show>
      <div class="flex flex-col gap-2">
        <Type as="h1" class="text-[32px] leading-10 tracking-[-0.025em]" variant="h1">
          {props.title}
        </Type>
        <Show when={props.line}>
          <Type as="p" class="text-muted-foreground" variant="body">
            {props.line}
          </Type>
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

/** A form-level message, shown under the heading. */
export function SetupAlert(props: ParentProps) {
  return (
    <p class="text-base leading-6 text-destructive-text" role="alert">
      {props.children}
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
}

export function SetupField(props: SetupFieldProps) {
  return (
    <TextField
      class="gap-2"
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
      <TextFieldInput
        autocomplete={props.autocomplete ?? "off"}
        class="px-3 data-[invalid]:border-destructive"
        inputmode={props.inputmode}
        placeholder={props.placeholder}
        spellcheck={false}
        // Kobalte forwards type to the input; the kit's props type omits it.
        {...({ type: props.type ?? "text" } as object)}
      />
      <TextFieldErrorMessage class="text-sm leading-5">{props.error}</TextFieldErrorMessage>
      <Show when={!props.error && props.note}>
        <p class="text-sm leading-5 text-destructive-text" role="alert">
          {props.note}
        </p>
      </Show>
    </TextField>
  );
}

export function CopyButton(props: { value: string; label: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = () => {
    void navigator.clipboard?.writeText(props.value);
    setCopied(true);
    clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 2000);
  };
  return (
    <Button
      aria-label={copied() ? `${props.label} copied` : `Copy ${props.label}`}
      class="size-9 text-muted-foreground"
      onClick={copy}
      size="icon"
      variant="ghost"
    >
      <Show when={copied()} fallback={<IconCopy class="size-[18px]" />}>
        <IconCheck class="size-[18px] text-success" />
      </Show>
    </Button>
  );
}
