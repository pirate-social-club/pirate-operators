// Paper Screens/Shell/Notifications, the rows and states, display only. The app
// does not use it yet: no server supplies results, and no to-do can be acted on.
import type { JSX } from "@solidjs/web";
import { For, Match, Show, Switch } from "solid-js";
import {
  Button,
  IconBell,
  IconCaretRight,
  IconCheck,
  IconShield,
  IconWarningCircle,
  Spinner,
  cn,
} from "../design-system.ts";
import { IconPlusSquare } from "./install-sheets.tsx";

export type NotificationTodoKind = "prove-human" | "add-to-home-screen" | "turn-on-notifications";

export interface NotificationTodo {
  readonly kind: NotificationTodoKind;
  readonly onOpen: () => void;
}

export interface NotificationResult {
  readonly id: string;
  readonly tone: "won" | "passed" | "problem" | "neutral";
  readonly text: string;
  readonly age: string;
  readonly unread?: boolean;
}

export type NotificationsView =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly onRetry: () => void }
  | {
      readonly status: "ready";
      readonly todos: readonly NotificationTodo[];
      readonly results: readonly NotificationResult[];
    };

const todoLabels: Record<NotificationTodoKind, string> = {
  "prove-human": "Prove you're human",
  "add-to-home-screen": "Add to home screen",
  "turn-on-notifications": "Turn on notifications",
};

const row = "flex w-full items-center gap-3 border-b border-border-soft py-4 text-start text-base leading-6";

function Mark(props: { class?: string; children: JSX.Element }) {
  return (
    <span aria-hidden="true"
      class={cn("flex size-10 shrink-0 items-center justify-center rounded-full bg-card", props.class)}>
      {props.children}
    </span>
  );
}

function TodoIcon(props: { kind: NotificationTodoKind }) {
  return (
    <Switch>
      <Match when={props.kind === "prove-human"}><IconShield class="size-5" /></Match>
      <Match when={props.kind === "add-to-home-screen"}><IconPlusSquare class="size-5" /></Match>
      <Match when={props.kind === "turn-on-notifications"}><IconBell class="size-5" /></Match>
    </Switch>
  );
}

function ResultIcon(props: { tone: NotificationResult["tone"] }) {
  return (
    <Switch>
      <Match when={props.tone === "won"}>
        <Mark class="text-success">
          <svg viewBox="0 0 256 256" fill="currentColor" class="size-5">
            <path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm40-68a28,28,0,0,1-28,28h-4v8a8,8,0,0,1-16,0v-8H104a8,8,0,0,1,0-16h36a12,12,0,0,0,0-24H116a28,28,0,0,1,0-56h4V72a8,8,0,0,1,16,0v8h16a8,8,0,0,1,0,16H116a12,12,0,0,0,0,24h24A28,28,0,0,1,168,148Z" />
          </svg>
        </Mark>
      </Match>
      <Match when={props.tone === "passed"}>
        <Mark class="text-success"><IconCheck class="size-5" /></Mark>
      </Match>
      <Match when={props.tone === "problem"}>
        <Mark class="text-destructive-text"><IconWarningCircle class="size-5" /></Mark>
      </Match>
      <Match when={props.tone === "neutral"}>
        <Mark class="text-muted-foreground">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"
            stroke-linecap="round" class="size-5">
            <circle cx="10" cy="10" r="8" />
            <path d="M6.5 10h7" />
          </svg>
        </Mark>
      </Match>
    </Switch>
  );
}

export function NotificationsContent(props: { view: NotificationsView }) {
  let region: HTMLDivElement | undefined;
  const ready = () => props.view.status === "ready" ? props.view : undefined;
  const retry = () => {
    const view = props.view;
    if (view.status !== "failed") return;
    // The button leaves with the failure; keep the keyboard on the page.
    region?.focus();
    view.onRetry();
  };
  return (
    <div ref={(element) => { region = element; }} tabindex={-1} class="flex flex-col outline-none">
      <p role="status" class="sr-only">{props.view.status === "loading" ? "Loading..." : ""}</p>
      <Switch>
        <Match when={props.view.status === "loading"}>
          <div aria-hidden="true" class="flex flex-col items-center gap-3 py-24 text-muted-foreground">
            <Spinner decorative />
            <span>Loading...</span>
          </div>
        </Match>
        <Match when={props.view.status === "failed"}>
          <div role="alert" class="flex flex-col items-center gap-3 py-24 text-center">
            <IconWarningCircle class="size-10 text-destructive-text" />
            <p class="font-semibold">Couldn't load notifications.</p>
            <Button variant="outline" onClick={retry}>Try again</Button>
          </div>
        </Match>
        <Match when={ready()}>
          {(view) => (
            <>
              <Show when={view().todos.length === 0 && view().results.length === 0}>
                <p class="pt-2 text-base leading-6 text-muted-foreground">Nothing yet.</p>
              </Show>
              <Show when={view().todos.length > 0}>
                <ul aria-label="To do" class={cn("list-none p-0", view().results.length > 0 && "mb-3")}>
                  <For each={view().todos}>
                    {(todo) => (
                      <li>
                        <button type="button" onClick={() => todo.onOpen()}
                          class={cn(row, "cursor-pointer font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
                          <Mark><TodoIcon kind={todo.kind} /></Mark>
                          <span class="min-w-0 flex-1">{todoLabels[todo.kind]}</span>
                          <IconCaretRight aria-hidden="true" class="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={view().results.length > 0}>
                <ul aria-label="Activity" class="list-none p-0">
                  <For each={view().results}>
                    {(result) => (
                      <li class={row}>
                        <ResultIcon tone={result.tone} />
                        <span class={cn("min-w-0 flex-1", result.unread ? "font-semibold" : "font-medium")}>
                          {result.text}
                        </span>
                        <span class="flex w-9 shrink-0 flex-col items-end gap-1.5">
                          <span class="text-sm leading-5 text-muted-foreground">{result.age}</span>
                          <Show when={result.unread}>
                            <span aria-hidden="true" class="size-2.5 rounded-full bg-primary" />
                            <span class="sr-only">New</span>
                          </Show>
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </>
          )}
        </Match>
      </Switch>
    </div>
  );
}
