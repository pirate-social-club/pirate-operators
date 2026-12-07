// Community setup waits and status pages: one centred state with a mark, a
// title, one line and at most one button. Setup waits may also list their
// real steps with the current one's elapsed time (owner ruling 2026-12-06).
import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Button, buttonVariants } from "@/components/actions/button/button";
import { Type } from "@/components/data-display/type/type";
import { Spinner } from "@/components/feedback/spinner/spinner";
import { IconCheck, IconCheckCircle, IconWarningCircle } from "@/components/media/icons";
import { cn } from "@/lib/cn";
import { SetupShell } from "./setup-shell.tsx";

type WaitKind = "preparing" | "installing" | "registering" | "activating" | "resuming";

const WAITS: Record<WaitKind, { title: string; line: string; steps: (domain: string) => string[] }> = {
  preparing: { title: "Getting your install ready", line: "This can take a few minutes.", steps: () => [] },
  installing: {
    title: "Installing your community",
    line: "This can take a few minutes.",
    steps: (domain) => ["Setting up the app", "Starting it", "Catching up with the network", `Opening ${domain}`],
  },
  registering: {
    title: "Registering your community",
    line: "This can take up to 10 minutes.",
    steps: (domain) => [
      `Checking ${domain}`,
      "Recording your community",
      "Waiting for the network to confirm",
      "Topping up network fees",
    ],
  },
  activating: {
    title: "Turning on publishing",
    line: "This can take a few minutes.",
    steps: () => ["Saving your approval", "Restarting your community", "Checking publishing works"],
  },
  resuming: { title: "Picking up where setup stopped", line: "This takes a moment.", steps: () => [] },
};

export interface WaitPageProps {
  kind: WaitKind;
  domain?: string;
  /** Index of the step running now. Omit when the server does not report steps. */
  current?: number;
  /** Time spent on the current step, such as "1:42". */
  elapsed?: string;
}

export function WaitPage(props: WaitPageProps) {
  const wait = () => WAITS[props.kind];
  const steps = () => (props.current === undefined ? [] : wait().steps(props.domain ?? ""));
  return (
    <SetupShell>
      <section aria-busy="true" aria-live="polite" class="flex flex-col items-center gap-5">
        <Spinner class="size-14 text-primary" />
        <StateText line={wait().line} title={wait().title} />
        <Show when={steps().length}>
          <ol class="mt-2 flex w-[400px] max-w-full flex-col gap-3.5 rounded-xl border border-border px-6 py-5">
            <For each={steps()}>
              {(label, index) => {
                const state = () =>
                  index() < props.current! ? "done" : index() === props.current ? "current" : "todo";
                return (
                  <li
                    aria-current={state() === "current" ? "step" : undefined}
                    class={cn(
                      "flex items-center gap-3 text-[15px] leading-[22px]",
                      state() !== "current" && "text-muted-foreground",
                    )}
                  >
                    <span aria-hidden="true" class="flex size-[18px] shrink-0 items-center justify-center">
                      <Show when={state() === "done"}>
                        <IconCheck class="size-[18px] text-success" />
                      </Show>
                      <Show when={state() === "current"}>
                        <Spinner class="size-[18px] text-primary" />
                      </Show>
                      <Show when={state() === "todo"}>
                        <span class="size-2 rounded-full border-2 border-border" />
                      </Show>
                    </span>
                    <span class="flex-1">{label}</span>
                    <Show when={state() === "current" && props.elapsed}>
                      <span class="shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
                        {props.elapsed}
                      </span>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </section>
    </SetupShell>
  );
}

type StatusKind = "live" | "stopped" | "cant-continue" | "transaction-failed" | "connection-lost" | "session-ended";

const STATUSES: Record<Exclude<StatusKind, "live">, { title: string; line: string; action?: string }> = {
  stopped: { title: "Setup stopped", line: "Your progress is saved.", action: "Try again" },
  "cant-continue": { title: "Setup can’t continue", line: "This server can’t install communities." },
  // Final: a reverted network transaction does not change by retrying.
  "transaction-failed": { title: "Setup can’t continue", line: "A network transaction failed." },
  "connection-lost": {
    title: "Lost connection to your server",
    line: "Reconnect, then reload this page.",
    action: "Reload",
  },
  "session-ended": { title: "Setup session ended", line: "Restart setup on your server." },
};

export interface StatusPageProps {
  kind: StatusKind;
  /** Live only: the community's address. */
  domain?: string;
  /** Live only: where "Open community" goes. */
  href?: string;
  onAction?: () => void;
  /** Live only: rows below, such as Telegram. */
  children?: JSX.Element;
}

export function StatusPage(props: StatusPageProps) {
  return (
    <SetupShell>
      <section class="flex flex-col items-center gap-5" role={props.kind === "live" ? "status" : "alert"}>
        <Show
          when={props.kind !== "live" && STATUSES[props.kind as Exclude<StatusKind, "live">]}
          fallback={
            <>
              <IconCheckCircle class="size-14 text-success" />
              <StateText line={props.domain} title="Your community is live" />
              <div class="flex justify-center pt-2">
                <a class={cn(buttonVariants({ size: "lg" }), "px-7")} href={props.href ?? `https://${props.domain}`}>
                  Open community
                </a>
              </div>
            </>
          }
        >
          {(status) => (
            <>
              <IconWarningCircle class="size-14 text-destructive-text" />
              <StateText line={status().line} title={status().title} />
              <Show when={status().action}>
                {(action) => (
                  <div class="flex justify-center pt-2">
                    <Button class="px-7" onClick={props.onAction} size="lg">
                      {action()}
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
      <div class="flex flex-col gap-3 pt-7 empty:hidden">{props.children}</div>
    </SetupShell>
  );
}

function StateText(props: { title: string; line?: string }) {
  return (
    <div class="flex flex-col items-center gap-1.5 text-center">
      <Type as="h1" class="text-[28px] leading-9 tracking-[-0.02em]" variant="h1">
        {props.title}
      </Type>
      <Show when={props.line}>
        <Type as="p" class="text-muted-foreground" variant="body">
          {props.line}
        </Type>
      </Show>
    </div>
  );
}
