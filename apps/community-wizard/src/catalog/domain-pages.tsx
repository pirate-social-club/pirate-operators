import { For, Show, createSignal } from "solid-js";
import { Button, IconGlobe, IconLink, TokenETH, cn } from "../design-system.ts";
import {
  CopyButton,
  type CopyStatus,
  SetupAction,
  SetupAlert,
  SetupField,
  SetupHeading,
  SetupShell,
} from "../setup/setup-shell.tsx";
import { RecordRow } from "../setup/setup-pages.tsx";
import { Actions, Hint, Step, TextAction } from "./preview-parts.tsx";

const choices = {
  web: { label: "Web2 domain", hint: "Opens in any browser.", icon: IconGlobe },
  hns: { label: "Handshake TLD", hint: "Opens in browsers that support Handshake.", icon: IconLink },
  ens: { label: "ENS name", hint: "Opens in browsers that support ENS.", icon: TokenETH },
};
export type Kind = keyof typeof choices;
export type Address = { kind: Kind; name: string; confirmed: boolean };

export function DomainsPage(props: {
  addresses: Address[];
  home?: Kind;
  add: (kind: Kind) => void;
  makeHome: (kind: Kind) => void;
  next: () => void;
}) {
  const rows = () => [
    ...props.addresses.map((address) => address.kind),
    ...(["web", "hns", "ens"] as const).filter((kind) => !props.addresses.some((a) => a.kind === kind)),
  ];
  return (
    <SetupShell step="addresses">
      <SetupHeading
        title="Domains"
        line={!props.home ? "Add one or more. The first one you add is your home address." : undefined}
      />
      <div class="divide-y divide-border-soft rounded-2xl border border-border">
        <For each={rows()}>
          {(kind) => {
            const choice = choices[kind];
            const Icon = choice.icon;
            return (
              <div class="flex items-center gap-3 px-3 py-4 sm:gap-4 sm:px-5">
                <span class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
                  <Icon class="size-[22px]" />
                </span>
                <Show
                  when={props.addresses.find((a) => a.kind === kind)}
                  fallback={
                    <>
                      <div class="flex-1">
                        <p class="text-base font-semibold">{choice.label}</p>
                        <Hint>{choice.hint}</Hint>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        class="border border-border bg-transparent"
                        aria-label={`Add ${choice.label}`}
                        onClick={() => props.add(kind)}
                      >
                        Add
                      </Button>
                    </>
                  }
                >
                  {(address) => (
                    <>
                      <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <p class="text-base font-semibold">
                          {address().name}
                          {props.home === kind ? " · Home" : ""}
                        </p>
                      </div>
                      <div class="flex flex-col-reverse items-end gap-1 sm:flex-row sm:gap-4">
                        <Show when={props.home !== kind && address().confirmed}>
                          <TextAction
                            label={`Make home · ${address().name}`}
                            onClick={() => props.makeHome(kind)}
                          >
                            Make home
                          </TextAction>
                        </Show>
                        <span
                          class={cn(
                            "text-sm font-medium",
                            address().confirmed ? "text-success" : "text-warning",
                          )}
                        >
                          {address().confirmed ? "Connected" : "Confirming"}
                        </span>
                      </div>
                    </>
                  )}
                </Show>
              </div>
            );
          }}
        </For>
      </div>
      <SetupAction disabled={!props.home} label="Continue" onClick={props.next} />
    </SetupShell>
  );
}

export function HandshakeEntry(props: {
  tld: string;
  host: string;
  back: () => void;
  save: (tld: string, host: string) => void;
}) {
  const [tld, setTld] = createSignal(props.tld);
  const [host, setHost] = createSignal(props.host);
  return (
    <Step step="addresses" title="Add a Handshake TLD" back={props.back}>
      <SetupField label="Handshake TLD" value={tld()} onInput={(v) => setTld(v.replace(/^\./, ""))} />
      <div class="grid gap-2">
        <SetupField label="Home address" suffix={tld() && "." + tld()} value={host()} onInput={setHost} />
        <Hint>
          Your community opens at {host()}.{tld()}.
        </Hint>
      </div>
      <SetupAction
        disabled={!tld().trim() || !host().trim()}
        label="Continue"
        onClick={() => props.save(tld(), host())}
      />
    </Step>
  );
}

const messages = {
  missing: "The marked record isn’t there yet. It can take a few minutes.",
  mismatch: "The marked value doesn’t match. Copy it again, then check.",
  failed: "Couldn’t check right now. Try again.",
  changed: "The marked value changed. Copy it again, then check.",
};
export type RecordState = keyof typeof messages | "elsewhere" | "confirming";
type RecordEntry = { type: string; name: string; value: string; status?: string };

export function ConnectRecords(props: {
  domain: string;
  zone?: string;
  records: RecordEntry[];
  state?: RecordState;
  back: () => void;
  check: () => void;
}) {
  const notice = () => {
    const state = props.state;
    if (!state || state === "confirming") return;
    if (state === "elsewhere") return `${props.domain} points elsewhere. Set the marked value, then check.`;
    return messages[state];
  };
  return (
    <Step
      step="addresses"
      title={props.zone ? "Connect your domain" : "Connect your ENS name"}
      line={
        props.zone
          ? `Add these records where you bought ${props.zone}.`
          : `In the ENS app, set Content on ${props.domain} to this.`
      }
      back={props.back}
    >
      <Show when={notice()}>{(message) => <SetupAlert>{message()}</SetupAlert>}</Show>
      <Show when={props.state === "confirming"}>
        <p role="status">Found. Ethereum takes a few minutes to confirm it.</p>
      </Show>
      <For each={props.records}>
        {(record) => (
          <section
            class={cn(
              "rounded-lg border px-3 py-1",
              record.status && record.status !== "Found" ? "border-destructive" : "border-border",
            )}
            aria-label={`${record.type} record`}
          >
            <RecordRow label="Type" value={record.type} status={record.status} />
            <RecordRow label="Name" value={record.name} copy={!!props.zone} />
            <RecordRow label="Value" value={record.value} copy last />
          </section>
        )}
      </For>
      <Actions
        label={props.state === "confirming" ? "Continue" : "Check"}
        next={props.check}
        split={!props.zone}
      >
        <Show when={!props.zone}>
          <a
            class="font-semibold text-primary-text hover:underline"
            href="https://app.ens.domains/"
            target="_blank"
            rel="noreferrer"
          >
            Open ENS app
          </a>
        </Show>
      </Actions>
    </Step>
  );
}

export function HandshakeRecords(props: {
  tld: string;
  rows: { type: string; value: string; status?: string }[];
  mismatch: boolean;
  copyState: CopyStatus;
  back: () => void;
  next: () => void;
  view: () => void;
}) {
  return (
    <Step
      step="addresses"
      title={props.mismatch ? "Records don’t match" : `Records for .${props.tld}`}
      line={
        props.mismatch
          ? "Fix the marked records in your Handshake wallet, then check again."
          : "Save these in one update in your Handshake wallet."
      }
      back={props.back}
    >
      <div class="divide-y divide-border-soft">
        <For each={props.rows}>
          {(row) => (
            <div class="grid min-h-11 grid-cols-[3rem_minmax(0,1fr)_auto_2.25rem] items-center gap-x-2 sm:gap-x-4">
              <span class="text-sm text-muted-foreground">{row.type}</span>
              <span class="truncate font-mono text-sm select-all" title={row.value}>
                {row.value}
              </span>
              <span class={cn("text-sm", row.status === "Found" ? "text-success" : "text-destructive-text")}>
                {row.status}
              </span>
              <Show when={row.status !== "Remove"}>
                <CopyButton class="contents" label={`${row.type} ${row.value}`} value={row.value} />
              </Show>
            </div>
          )}
        </For>
      </div>
      <Show when={!props.mismatch}>
        <Hint>This update replaces every record on .{props.tld}.</Hint>
      </Show>
      <Show when={props.copyState === "failed"}>
        <SetupAlert>Couldn’t copy. Copy the records manually.</SetupAlert>
      </Show>
      <Actions
        disabled={props.copyState === "pending"}
        label={props.mismatch ? "Check again" : props.copyState === "copied" ? "Copied" : "Copy all records"}
        next={props.next}
      >
        <Show when={props.mismatch}>
          <TextAction onClick={props.view}>View records</TextAction>
        </Show>
      </Actions>
    </Step>
  );
}
