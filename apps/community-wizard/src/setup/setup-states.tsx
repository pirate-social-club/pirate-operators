// Community setup waits and status pages: one centred state with a mark, a
// title, one line and at most one button. Setup waits may also list their
// real steps (owner ruling 2026-12-06), from durable runner facts only; see
// setup-progress.ts.
import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import {
  Button,
  IconCheck,
  IconClock,
  IconWarningCircle,
  Spinner,
  Type,
  buttonVariants,
  cn,
} from "../design-system.ts";
import { stoppedStatusPresentation } from "./setup-failure.ts";
import { AddressFact, SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { formatWaitElapsed, type WaitKind, type WaitProgress } from "./setup-progress.ts";
import { SetupShell } from "./setup-shell.tsx";

const WAITS: Record<WaitKind, { title: string; line: string; delayed?: string }> = {
  preparing: { title: "Getting your install ready", line: "This can take a few minutes." },
  installing: { title: "Installing your community", line: "This can take a few minutes." },
  "approval-renewal": {
    title: "Waiting for a new approval",
    line: "Leave this page open. Setup continues by itself.",
  },
  "registration-closed": {
    title: "Waiting for registration to open",
    line: "Registration is unavailable. This page checks automatically. You can reopen setup later.",
    delayed: "Registration is still unavailable. Reopen setup later on this server. Your approval is saved.",
  },
  "registration-outdated": {
    title: "The registration service needs an update",
    line: "Setup can’t register this community until the service is updated. Reopen setup later.",
  },
  "publishing-gap": {
    title: "Waiting for publishing",
    line: "Your community is registered. This page checks automatically for publishing access.",
    delayed: "Publishing access is still missing. Reopen setup later on this server. You won’t need to register again.",
  },
  registering: { title: "Registering your community", line: "This can take several minutes." },
  activating: { title: "Turning on publishing", line: "This can take a few minutes." },
  "activating-activities": {
    title: "Turning on Study, Karaoke and Dance",
    line: "This can take a few minutes.",
  },
  resuming: { title: "Picking up where setup stopped", line: "This takes a moment." },
};

export interface WaitPageProps {
  kind: WaitKind;
  /** Steps from `waitProgress`. Omit when no runner fact places the wait. */
  progress?: WaitProgress;
  /** Beside the running step. Counted here when it is not given. */
  elapsed?: string;
  /** Optional line override when the runner is checking an existing effect. */
  line?: string;
}

export function WaitPage(props: WaitPageProps) {
  const wait = () => WAITS[props.kind];
  const steps = () => props.progress?.steps ?? [];
  // Only the guidance changes after a minute. A slow service is neither
  // proof of failure nor permission to send another request.
  const [delayed, setDelayed] = createSignal(false);
  createEffect(
    () => wait().delayed,
    (message) => {
      setDelayed(false);
      if (!message) return;
      const timer = window.setTimeout(() => setDelayed(true), 60_000);
      return () => window.clearTimeout(timer);
    },
  );
  const [seconds, setSeconds] = createSignal(0);
  createEffect(
    () => (props.elapsed === undefined && steps().length ? `${props.kind}:${props.progress?.current ?? ""}` : null),
    (key) => {
      if (key === null) {
        setSeconds(0);
        return;
      }
      const startedAt = Date.now();
      setSeconds(0);
      const timer = window.setInterval(() => {
        const next = Math.floor((Date.now() - startedAt) / 1000);
        setSeconds(next > 0 ? next : 0);
      }, 1000);
      return () => window.clearInterval(timer);
    },
  );
  return (
    <SetupShell>
      <section aria-busy="true" aria-live="polite" class="flex flex-col items-center gap-5">
        <Spinner class="size-14 text-primary" />
        <StateText
          line={props.line ?? (delayed() ? wait().delayed : undefined) ?? wait().line}
          title={wait().title}
        />
        <Show when={steps().length}>
          <ol class="mt-2 flex w-[400px] max-w-full flex-col gap-3.5 rounded-xl border border-border px-6 py-5">
            <For each={steps()}>
              {(label, index) => {
                const state = () =>
                  index() < props.progress!.current
                    ? "done"
                    : index() === props.progress!.current
                      ? "current"
                      : "todo";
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
                    <span class="flex-1" data-wait-step>{label}</span>
                    <Show when={state() === "current"}>
                      <span aria-live="off" class="tabular-nums text-muted-foreground" data-wait-elapsed={seconds()}>
                        {props.elapsed ?? formatWaitElapsed(seconds())}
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

/** A future offer is different from missing publishing access. */
export function PublishingWaitPage(props: { reconnecting?: boolean; startsAt?: number }) {
  const line = () => {
    if (props.reconnecting) return "Reconnecting. Your setup is saved.";
    if (props.startsAt) {
      const time = new Date(props.startsAt * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      return `Publishing access starts ${time}. Reopen setup then or leave this page open.`;
    }
  };
  return <WaitPage kind="publishing-gap" line={line()} />;
}

type StatusKind = "check-site" | "stopped" | "publishing-expired" | "publishing-unavailable" | "cant-continue" | "transaction-failed" | "connection-lost" | "session-ended";

interface Status {
  title: string;
  line: string;
  /** Colour of the mark. Red when it is not given. */
  mark?: string;
  /** A warning mark when it is not given. */
  icon?: "clock" | "question";
  action?: "Try again" | "Reload" | "Check again";
}

const STATUSES: Record<Exclude<StatusKind, "check-site">, Status> = {
  stopped: { title: "Setup stopped", line: "Your progress is saved.", action: "Try again" },
  "cant-continue": {
    title: "This server isn’t ready",
    line: "Check the setup instructions on this server. Reload once the missing services are ready.",
    mark: "text-warning",
    action: "Reload",
  },
  "publishing-expired": {
    title: "Publishing has expired",
    line: "Publishing access needs renewal on this server. Check again after it’s renewed.",
    mark: "text-muted-foreground",
    icon: "clock",
    action: "Check again",
  },
  "publishing-unavailable": {
    title: "Couldn’t check publishing",
    line: "Your setup is saved.",
    mark: "text-warning",
    icon: "question",
    action: "Check again",
  },
  // Final: a reverted network transaction does not change by retrying.
  "transaction-failed": { title: "Setup can’t continue", line: "A transaction failed. Setup can’t retry it. Check the setup log on this server before continuing." },
  "connection-lost": {
    title: "Lost connection to your server",
    line: "Reconnect, then reload this page.",
    action: "Reload",
  },
  "session-ended": {
    title: "Setup session ended",
    line: "Reload to reconnect. If your session has expired, use a fresh setup link from this server.",
    mark: "text-muted-foreground",
    action: "Reload",
  },
};

export interface FundingHelp {
  address: string;
  network: string;
  faucetUrl?: string;
  needed?: string;
  balance?: string;
}

export interface StatusPageProps {
  kind: StatusKind;
  /** Site check only: the community's address. */
  domain?: string;
  /** Site check only: where "Open community" goes. */
  href?: string;
  /** Stopped only: validated runner code. Kept as an attribute and named in the server-stopped message. */
  code?: string;
  /** Runner correction, pending step or missing service, in place of the line. */
  detail?: string;
  /** Stopped only: verified publisher wallet and public testnet faucet when funding fails or is short. */
  fundingHelp?: FundingHelp;
  /** Omit it for Reload, which then loads this page again. */
  onAction?: () => void;
  /** Optional secondary action shown beside the primary action. */
  secondaryAction?: { label: string; onClick: () => void };
  /** Site check only: opens the community's settings. */
  onSettings?: () => void;
}

function QuestionCircle(props: { class?: string }) {
  return (
    <svg
      aria-hidden="true"
      class={props.class}
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="1.5"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1.9-1.1 1.8" />
      <path d="M12 16.5h.01" />
    </svg>
  );
}

export function StatusPage(props: StatusPageProps) {
  const stopped = () =>
    props.kind === "stopped"
      ? stoppedStatusPresentation({
          code: props.code,
          detail: props.detail,
          lang: typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("lang") ?? undefined) : undefined,
        })
      : undefined;
  return (
    <SetupShell>
      <section
        class="flex flex-col items-center gap-5"
        data-error-code={stopped()?.code}
        role={props.kind === "check-site" ? "status" : "alert"}
      >
        <Show
          when={props.kind !== "check-site" && STATUSES[props.kind as Exclude<StatusKind, "check-site">]}
          fallback={
            <>
              {/* Approval and a running setup host do not prove permanent service or public access. */}
              <IconClock class="size-14 text-muted-foreground" />
              <StateText line={props.domain} title="Check your community" />
              <p class="max-w-md text-center text-base leading-6 text-muted-foreground">
                Setup can’t confirm the permanent site is running. Open this address in a private window to check visitor access, then sign in with the wallet you used for setup.
              </p>
              <div class="flex flex-wrap justify-center gap-3 pt-2">
                <Button class="px-7" onClick={() => props.onSettings?.()} size="lg" type="button" variant="outline">
                  Settings
                </Button>
                <a class={cn(buttonVariants({ size: "lg" }), "px-7")} href={props.href ?? `https://${props.domain}`}>
                  Open community
                </a>
              </div>
            </>
          }
        >
          {(status) => (
            <>
              <Switch fallback={<IconWarningCircle class={cn("size-14", status().mark ?? "text-destructive-text")} />}>
                <Match when={status().icon === "clock"}>
                  <IconClock class={cn("size-14", status().mark)} />
                </Match>
                <Match when={status().icon === "question"}>
                  <QuestionCircle class={cn("size-14", status().mark)} />
                </Match>
              </Switch>
              <StateText
                line={stopped()?.detail ?? (props.kind === "cant-continue" ? props.detail : undefined) ?? status().line}
                title={status().title}
              />
              <Show when={props.fundingHelp}>
                {(help) => (
                  <div class="w-[400px] max-w-full" data-funding-help>
                    <SettingsFacts label="Posting wallet funding">
                      <SettingsFact label="Network" value={help().network} />
                      <AddressFact address={help().address} />
                      <Show when={help().needed}>
                        {(needed) => <SettingsFact label="Needed" value={needed()} />}
                      </Show>
                      <Show when={help().balance}>
                        {(balance) => <SettingsFact label="Balance" value={balance()} />}
                      </Show>
                      <Show when={help().faucetUrl}>
                        {(url) => (
                          <div class="grid min-h-[42px] grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-x-3 py-1">
                            <span class="text-sm leading-5 text-muted-foreground">Faucet</span>
                            <a
                              class="text-primary-text underline wrap-anywhere"
                              href={url()}
                              rel="noopener noreferrer"
                              target="_blank"
                            >
                              {url()}
                            </a>
                          </div>
                        )}
                      </Show>
                    </SettingsFacts>
                  </div>
                )}
              </Show>
              <Show when={status().action}>
                {(action) => (
                  <div class="flex flex-wrap justify-center gap-3 pt-2">
                    <Show when={props.secondaryAction}>
                      {(secondary) => (
                        <Button class="px-7" onClick={secondary().onClick} size="lg" type="button" variant="outline">
                          {secondary().label}
                        </Button>
                      )}
                    </Show>
                    <Button
                      class="px-7"
                      onClick={props.onAction ?? (action() === "Reload" ? () => window.location.reload() : undefined)}
                      size="lg"
                    >
                      {action()}
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
    </SetupShell>
  );
}

export function StateText(props: { title: string; line?: string }) {
  return (
    <div class="flex flex-col items-center gap-1.5 text-center">
      <Type as="h1" class="text-[28px] leading-9 tracking-[-0.02em]" variant="h1">
        {props.title}
      </Type>
      <Show when={props.line}>
        <Type as="p" dir="auto" class="text-muted-foreground" variant="body">
          {props.line}
        </Type>
      </Show>
    </div>
  );
}
