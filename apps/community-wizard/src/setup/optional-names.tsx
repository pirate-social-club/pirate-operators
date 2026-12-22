// Optional Handshake and ENS names beside the verified web address. The web
// address stays the community's home. Every page takes plain props: the caller
// owns checks and effects, and the installed Wizard does not open these yet.
import type { JSX } from "@solidjs/web";
import { For, Show, type ParentProps } from "solid-js";
import { Button, IconCheck, buttonVariants, cn } from "../design-system.ts";
import {
  LOW_PORTS_COMMAND,
  nameStatus,
  type NameKind,
  type OptionalName,
  type OptionalNames,
} from "./optional-names-model.ts";
import { Actions, TextAction } from "./setup-actions.tsx";
import { SetupAlert, SetupField, SetupHeading, SetupShell, createClipboardCopy } from "./setup-shell.tsx";

const NAMES = {
  hns: {
    label: "Handshake name",
    short: "Handshake",
    add: "Add a Handshake name",
    hint: "Send visitors to your main web address.",
  },
  ens: {
    label: "ENS name",
    short: "ENS",
    add: "Add an ENS name",
    hint: "Let people listen from a .eth address.",
  },
} as const;
const KINDS = ["hns", "ens"] as const;

function Done(props: ParentProps) {
  return (
    <span class="flex shrink-0 items-center gap-1 text-sm font-medium text-success">
      <IconCheck aria-hidden="true" class="size-4" />
      {props.children}
    </span>
  );
}

function Row(props: { title: JSX.Element; hint: string; children: JSX.Element }) {
  return (
    <div class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4">
      <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p class="text-base font-semibold leading-6">{props.title}</p>
        <p class="text-sm leading-5 text-muted-foreground">{props.hint}</p>
      </div>
      {props.children}
    </div>
  );
}

function NameRow(props: {
  kind: NameKind;
  name?: OptionalName;
  online: boolean;
  /** Status names the kind first; setup names the address first. */
  kindFirst?: boolean;
  onOpen?: (kind: NameKind) => void;
}) {
  const text = () => NAMES[props.kind];
  const open = () => props.onOpen?.(props.kind);
  return (
    <Show
      when={props.name}
      fallback={
        <Row title={text().add} hint={text().hint}>
          <TextAction label={text().add} onClick={open}>
            <span aria-hidden="true">+ </span>Add
          </TextAction>
        </Row>
      }
    >
      {(name) => (
        <Row
          title={props.kindFirst ? text().short : name().name}
          hint={props.kindFirst ? name().name : text().label}
        >
          <Show
            when={nameStatus(props.kind, name(), props.online)}
            fallback={
              <TextAction label={`Finish adding ${name().name}`} onClick={open}>
                Finish
              </TextAction>
            }
          >
            {(status) => <Done>{status()}</Done>}
          </Show>
          <Show when={!props.kindFirst && name().stage !== "draft"}>
            <TextAction label={`Edit ${name().name}`} onClick={open}>
              Edit
            </TextAction>
          </Show>
        </Row>
      )}
    </Show>
  );
}

function WebRow(props: { domain: string }) {
  return (
    <Row title={props.domain} hint="Your main web address">
      <Done>Verified</Done>
    </Row>
  );
}

export function OptionalNamesPage(props: {
  domain: string;
  names: OptionalNames;
  onBack?: () => void;
  onOpen?: (kind: NameKind) => void;
  onSkip?: () => void;
  onContinue?: () => void;
}) {
  const added = () => KINDS.some((kind) => props.names[kind] && props.names[kind]?.stage !== "draft");
  return (
    <SetupShell step="addresses">
      <SetupHeading
        line="Keep your web address as your home. You can add more names later from Status."
        onBack={props.onBack}
        title={added() ? "Your addresses" : "Add another address"}
      />
      <div class="flex flex-col gap-3.5">
        <WebRow domain={props.domain} />
        <For each={KINDS}>
          {(kind) => <NameRow kind={kind} name={props.names[kind]} online={false} onOpen={props.onOpen} />}
        </For>
      </div>
      <Show
        when={added()}
        fallback={
          <div class="flex justify-end pt-2">
            <TextAction onClick={props.onSkip}>Skip for now</TextAction>
          </div>
        }
      >
        <Actions label="Continue" next={props.onContinue} />
      </Show>
    </SetupShell>
  );
}

/** A value to copy, shown in full because the owner compares it by eye. */
function CopyBlock(props: { title: string; value: string; copyLabel: string; status?: string; command?: boolean }) {
  const { status, copy } = createClipboardCopy(() => props.value);
  return (
    <section aria-label={props.title} class="grid gap-2 border-b border-border-soft py-4 first:pt-0">
      <div class="flex items-start justify-between gap-4">
        <p class="min-w-0 text-sm leading-5 [overflow-wrap:anywhere]">{props.title}</p>
        <TextAction disabled={status() === "pending"} label={props.copyLabel} onClick={copy}>
          {status() === "copied" ? "Copied" : "Copy"}
        </TextAction>
      </div>
      <code
        class={cn(
          "select-all font-mono leading-[1.55] [overflow-wrap:anywhere]",
          props.command ? "whitespace-pre-wrap text-xs" : "text-sm",
        )}
      >
        {props.value}
      </code>
      <Show when={props.status}>
        <p class={cn("text-sm", props.status === "Found" ? "text-success" : "text-destructive-text")}>
          {props.status}
        </p>
      </Show>
      <Show when={status() === "failed"}>
        <SetupAlert>Couldn’t copy. Select the text and copy it.</SetupAlert>
      </Show>
    </section>
  );
}

export interface NameRecord {
  readonly type: "A" | "TLSA" | "Content";
  /** Where the record goes, such as _443._tcp.listen.soundroom. */
  readonly at: string;
  readonly value: string;
  readonly status?: "Found" | "Not found yet" | "Doesn’t match";
}

function Records(props: { records: readonly NameRecord[] }) {
  return (
    <div>
      <For each={props.records}>
        {(record) => (
          <CopyBlock
            copyLabel={`Copy ${record.type} record`}
            status={record.status}
            title={`${record.type} · ${record.at}`}
            value={record.value}
          />
        )}
      </For>
    </div>
  );
}

export interface NamePageProps {
  name: string;
  /** Records for the entered name. Omit until the name is valid. */
  records?: readonly NameRecord[];
  error?: string;
  /** The last check: nothing found yet, a different value, or no answer. */
  result?: "missing" | "mismatch" | "failed";
  checking?: boolean;
  onInput?: (name: string) => void;
  onBack?: () => void;
  onLater?: () => void;
  onCheck?: () => void;
}

const CHECK_FAILED = "Couldn’t check right now. Try again.";

export function HandshakeNamePage(props: NamePageProps & { domain: string }) {
  const heading = () => {
    if (props.result === "missing")
      return {
        title: "Records not found yet",
        line: "It can take a little while for both records to appear. Check that the values below match your DNS settings.",
      };
    if (props.result === "mismatch")
      return {
        title: "Records don’t match",
        line: "Copy the values below into your Handshake DNS settings again, then check.",
      };
    return {
      title: "Add a Handshake name",
      line: `Enter the full name you control. Visitors will go to ${props.domain}.`,
    };
  };
  return (
    <SetupShell step="addresses">
      <SetupHeading line={heading().line} onBack={props.onBack} title={heading().title} />
      <Show when={props.result === "failed"}>
        <SetupAlert>{CHECK_FAILED}</SetupAlert>
      </Show>
      <SetupField error={props.error} label="Handshake name" onInput={props.onInput} value={props.name} />
      <Show when={props.records}>
        {(records) => (
          <div class="grid gap-3">
            <Records records={records()} />
            <p class="text-sm leading-5 text-muted-foreground">
              Save both records in your Handshake DNS settings, then check them here.
            </p>
          </div>
        )}
      </Show>
      <Actions
        disabled={!props.records}
        label={props.result ? "Check again" : "Check records"}
        loading={props.checking}
        next={props.onCheck}
      >
        <TextAction onClick={props.onLater}>Finish later</TextAction>
      </Actions>
    </SetupShell>
  );
}

/** Shown when the server keeps ports 80 and 443 for administrators. The owner
 * runs the command; the Wizard never changes the server. */
export function HandshakePortsPage(props: {
  /** Checked again, and the ports are still closed. */
  stillClosed?: boolean;
  checking?: boolean;
  onBack?: () => void;
  onLater?: () => void;
  onCheck?: () => void;
}) {
  return (
    <SetupShell step="addresses">
      <SetupHeading
        line="Run this once on your server. It lets programs without admin rights use ports 80 and 443. Only do this if the server runs nothing but your community."
        onBack={props.onBack}
        title="Allow Handshake on this server"
      />
      <div class="grid gap-3">
        <CopyBlock command copyLabel="Copy server command" title="Server command" value={LOW_PORTS_COMMAND} />
        {/* One or the other: together they push the buttons off a phone screen. */}
        <Show
          when={props.stillClosed}
          fallback={
            <p class="text-sm leading-5 text-muted-foreground">
              When the last line reads 80 or lower, check again.
            </p>
          }
        >
          <SetupAlert>This server still blocks ports 80 and 443.</SetupAlert>
        </Show>
      </div>
      <Actions label="Check again" loading={props.checking} next={props.onCheck}>
        <TextAction onClick={props.onLater}>Finish later</TextAction>
      </Actions>
    </SetupShell>
  );
}

export function EnsNamePage(props: NamePageProps & { checked?: boolean; onContinue?: () => void }) {
  const alert = () =>
    props.result === "missing"
      ? "Not found yet. It can take a few minutes after updating ENS."
      : props.result === "mismatch"
        ? `${props.name} points elsewhere. Set Content to this value, then check again.`
        : props.result === "failed"
          ? CHECK_FAILED
          : undefined;
  return (
    <SetupShell step="addresses">
      <SetupHeading
        line={
          props.checked
            ? "Once your community is online, publish from Status to let people listen from a .eth address."
            : "Enter the name you control. Set its Content record in the ENS app, then check it here."
        }
        onBack={props.onBack}
        title={props.checked ? "ENS name checked" : "Add an ENS name"}
      />
      <Show when={!props.checked && alert()}>{(text) => <SetupAlert>{text()}</SetupAlert>}</Show>
      <SetupField error={props.error} label="ENS name" onInput={props.onInput} value={props.name} />
      <Show when={props.records}>{(records) => <Records records={records()} />}</Show>
      <Show
        when={props.checked}
        fallback={
          <Actions
            disabled={!props.records}
            label={props.result ? "Check again" : "Check content record"}
            loading={props.checking}
            next={props.onCheck}
          >
            <TextAction onClick={props.onLater}>Finish later</TextAction>
          </Actions>
        }
      >
        <Row title="Content record matches" hint={props.name}>
          <Done>Checked</Done>
        </Row>
        <Actions label="Continue" next={props.onContinue} />
      </Show>
    </SetupShell>
  );
}

export interface NamesStatusPageProps {
  domain: string;
  names: OptionalNames;
  /** Publishing and the word "Connected" need an online community. */
  online: boolean;
  /** unconfirmed: the publish may have landed, so it is checked, not repeated. */
  publish?: "publishing" | "failed" | "unconfirmed";
  onOpen?: (kind: NameKind) => void;
  /** The owner's one click on Publish. Nothing else calls it. */
  onPublish?: () => void;
  onCheckPublish?: () => void;
  onManage?: () => void;
}

export function NamesStatusPage(props: NamesStatusPageProps) {
  const publishable = () =>
    props.online && props.names.ens?.stage === "checked" ? props.names.ens : undefined;
  return (
    <SetupShell>
      <SetupHeading
        line={props.online ? "Your community is online." : "Your community isn’t online yet."}
        title="Community status"
      />
      <div class="flex flex-col gap-3.5">
        <WebRow domain={props.domain} />
        <NameRow kind="hns" kindFirst name={props.names.hns} online={props.online} onOpen={props.onOpen} />
        <Show
          when={publishable()}
          fallback={
            <NameRow kind="ens" kindFirst name={props.names.ens} online={props.online} onOpen={props.onOpen} />
          }
        >
          {(ens) => (
            <section aria-label="ENS" class="grid gap-4 rounded-2xl border border-border px-5 py-4">
              <div class="flex items-center justify-between gap-4">
                <h2 class="text-base font-semibold leading-6">ENS</h2>
                <Done>{nameStatus("ens", ens(), true)}</Done>
              </div>
              <div class="[overflow-wrap:anywhere]">
                <p class="text-base font-semibold leading-6">{ens().name}</p>
                <p class="text-sm leading-5 text-muted-foreground">{NAMES.ens.hint}</p>
              </div>
              <Show when={props.publish === "failed"}>
                <SetupAlert>Couldn’t publish. Try again.</SetupAlert>
              </Show>
              <Show when={props.publish === "unconfirmed"}>
                <SetupAlert>Couldn’t confirm that it was published. Check again.</SetupAlert>
              </Show>
              <div class="flex flex-wrap items-center justify-end gap-6">
                <Show
                  when={props.publish === "unconfirmed"}
                  fallback={
                    <>
                      <TextAction disabled={props.publish === "publishing"} onClick={() => props.onOpen?.("ens")}>
                        Edit name
                      </TextAction>
                      <Button loading={props.publish === "publishing"} onClick={props.onPublish}>
                        Publish
                      </Button>
                    </>
                  }
                >
                  <Button onClick={props.onCheckPublish}>Check again</Button>
                </Show>
              </div>
            </section>
          )}
        </Show>
      </div>
      <div class="flex flex-wrap items-center justify-end gap-6 pt-2">
        <TextAction onClick={props.onManage}>Manage addresses</TextAction>
        <Show when={props.online}>
          <a
            class={
              publishable()
                ? "text-sm font-medium text-primary-text hover:underline"
                : cn(buttonVariants({ size: "lg" }), "px-7")
            }
            href={`https://${props.domain}`}
          >
            Open community
          </a>
        </Show>
      </div>
    </SetupShell>
  );
}
