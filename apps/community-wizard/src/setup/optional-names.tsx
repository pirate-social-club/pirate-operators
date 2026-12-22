// Optional Handshake and ENS names beside the verified web address. The web
// address stays the community's home. Every page takes plain props: the caller
// owns saving, checks and effects. Setup takes names only; their records,
// checks and publishing belong to Status, once the community is online.
import type { JSX } from "@solidjs/web";
import { For, Show, type ParentProps } from "solid-js";
import { Button, IconCheck, buttonVariants, cn } from "../design-system.ts";
import { ensPublishAlert } from "./ens-mirror-model.ts";
import {
  LOW_PORTS_CHECK,
  LOW_PORTS_COMMAND,
  LOW_PORTS_UNDO,
  canPublishAgain,
  communityUrl,
  nameStatus,
  type NameKind,
  type OptionalNames,
  type PublishState,
} from "./optional-names-model.ts";
import { Actions, TextAction } from "./setup-actions.tsx";
import { SetupAlert, SetupField, SetupHeading, SetupShell, createClipboardCopy } from "./setup-shell.tsx";

const NAMES = {
  hns: {
    label: "Handshake name",
    short: "Handshake",
    add: "Add a Handshake name",
    hint: "Send visitors to your main web address.",
    later: "Once your community is online, connect it from Status.",
    invalid: "Enter a full name like listen.soundroom.",
  },
  ens: {
    label: "ENS name",
    short: "ENS",
    add: "Add an ENS name",
    hint: "Let people listen from a .eth address.",
    later: "Once your community is online, publish it from Status.",
    invalid: "Enter a name like soundroom.eth.",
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

function AddRow(props: { kind: NameKind; onOpen?: (kind: NameKind) => void }) {
  const text = () => NAMES[props.kind];
  return (
    <Row title={text().add} hint={text().hint}>
      <TextAction label={text().add} onClick={() => props.onOpen?.(props.kind)}>
        <span aria-hidden="true">+ </span>Add
      </TextAction>
    </Row>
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
  /** Add a name, or edit the saved one. */
  onOpen?: (kind: NameKind) => void;
  onSkip?: () => void;
  onContinue?: () => void;
}) {
  const added = () => KINDS.some((kind) => props.names[kind]);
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
          {(kind) => (
            <Show when={props.names[kind]} fallback={<AddRow kind={kind} onOpen={props.onOpen} />}>
              {(name) => (
                <Row title={name().name} hint={NAMES[kind].label}>
                  <Done>{nameStatus(kind, name(), false)}</Done>
                  <TextAction label={`Edit ${name().name}`} onClick={() => props.onOpen?.(kind)}>
                    Edit
                  </TextAction>
                </Row>
              )}
            </Show>
          )}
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

/** The name alone. No record is shown, checked or published here. */
export function OptionalNamePage(props: {
  kind: NameKind;
  name: string;
  /** invalid: the name itself is wrong. failed: it was not saved. */
  error?: "invalid" | "failed";
  saving?: boolean;
  /** Opened from Status, after setup: no step list. */
  status?: boolean;
  onInput?: (name: string) => void;
  onSave?: () => void;
  onBack?: () => void;
  /** Only for a name that is already saved. */
  onRemove?: () => void;
}) {
  const text = () => NAMES[props.kind];
  return (
    <SetupShell step={props.status ? undefined : "addresses"}>
      <SetupHeading
        line={props.status ? text().hint : text().later}
        onBack={props.onBack}
        title={props.onRemove ? `Edit your ${text().label}` : text().add}
      />
      <SetupField
        error={props.error === "invalid" ? text().invalid : undefined}
        label={text().label}
        note={props.error === "failed" ? "Couldn’t save the name. Try again." : undefined}
        onInput={props.onInput}
        value={props.name}
      />
      <Actions disabled={!props.name.trim()} label="Save" loading={props.saving} next={props.onSave}>
        <Show when={props.onRemove}>
          {(remove) => (
            <TextAction disabled={props.saving} onClick={remove()}>
              Remove
            </TextAction>
          )}
        </Show>
      </Actions>
    </SetupShell>
  );
}

/** A value to copy, shown in full because the owner compares it by eye. */
function CopyBlock(props: { title: string; value: string; copyLabel: string; status?: string; command?: boolean }) {
  const { status, copy } = createClipboardCopy(() => props.value);
  // An accessible name replaces the visible word, so it must change with it.
  const label = () => (status() === "copied" ? `${props.copyLabel} copied` : `Copy ${props.copyLabel}`);
  return (
    <section aria-label={props.title} class="grid gap-2 border-b border-border-soft py-4 first:pt-0">
      <div class="flex items-start justify-between gap-4">
        <p class="min-w-0 text-sm leading-5 [overflow-wrap:anywhere]">{props.title}</p>
        <TextAction disabled={status() === "pending"} label={label()} onClick={copy}>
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
            copyLabel={`${record.type} record`}
            status={record.status}
            title={`${record.type} · ${record.at}`}
            value={record.value}
          />
        )}
      </For>
    </div>
  );
}

export interface NameRecordsPageProps {
  name: string;
  /** Omit when the server has no value to show. */
  records?: readonly NameRecord[];
  /** The last check: nothing found yet, a different value, or no answer.
   * unavailable: this server has no way to check the name yet. Any records
   * are still shown, because the owner can save them now. */
  result?: "missing" | "mismatch" | "failed" | "unavailable";
  checking?: boolean;
  onBack?: () => void;
  onEdit?: () => void;
  /** Omit when the records cannot be checked yet: no Check button. */
  onCheck?: () => void;
}

function RecordsBody(
  props: Omit<NameRecordsPageProps, "result"> & { result?: string; check: string },
) {
  return (
    <>
      <Show when={props.records}>{(records) => <Records records={records()} />}</Show>
      <Show when={props.result === "unavailable"}>
        <p class="text-base leading-6" role="status">
          This server can’t check {props.name} yet.
        </p>
      </Show>
      <Show
        when={props.result !== "unavailable" && props.onCheck}
        fallback={
          <div class="flex justify-end pt-2">
            <TextAction onClick={props.onEdit}>Edit name</TextAction>
          </div>
        }
      >
        {(check) => (
          <Actions
            label={props.result ? "Check again" : props.check}
            loading={props.checking}
            next={check()}
          >
            <TextAction disabled={props.checking} onClick={props.onEdit}>
              Edit name
            </TextAction>
          </Actions>
        )}
      </Show>
    </>
  );
}

const CHECK_FAILED = "Couldn’t check right now. Try again.";

/** Opened from the online Status page only. */
export function HandshakeRecordsPage(
  props: Omit<NameRecordsPageProps, "result"> & {
    /** unproven: the values match, but DNSSEC does not prove them. */
    result?: NameRecordsPageProps["result"] | "unproven";
  },
) {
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
    if (props.result === "unproven")
      return {
        title: "Records not proven yet",
        line: "The values match, but DNSSEC doesn’t prove them. Make sure DNSSEC is on for your name and its DS record is saved, then check again.",
      };
    return {
      title: `Connect ${props.name}`,
      line:
        !props.records
          ? undefined
          : props.onCheck && props.result !== "unavailable"
            ? "Save both records in your Handshake DNS settings, then check them here."
            : "Save both records in your Handshake DNS settings.",
    };
  };
  return (
    <SetupShell>
      <SetupHeading line={heading().line} onBack={props.onBack} title={heading().title} />
      <Show when={props.result === "failed"}>
        <SetupAlert>{CHECK_FAILED}</SetupAlert>
      </Show>
      <RecordsBody {...props} check="Check records" />
    </SetupShell>
  );
}

/** Opened from the online Status page only. Checking never publishes. */
export function EnsRecordPage(props: NameRecordsPageProps) {
  const alert = () =>
    props.result === "missing"
      ? "Not found yet. It can take a few minutes after updating ENS."
      : props.result === "mismatch"
        ? `${props.name} points elsewhere. Set Content to this value, then check again.`
        : props.result === "failed"
          ? CHECK_FAILED
          : undefined;
  return (
    <SetupShell>
      <SetupHeading
        line={
          !props.records
            ? undefined
            : props.result === "unavailable"
              ? "Set its Content record in the ENS app."
              : props.onCheck
                ? "Set its Content record in the ENS app, then check it here."
                : "Set its Content record in the ENS app. You can check it here after you publish."
        }
        onBack={props.onBack}
        title={`Connect ${props.name}`}
      />
      <Show when={alert()}>{(text) => <SetupAlert>{text()}</SetupAlert>}</Show>
      <RecordsBody {...props} check="Check content record" />
    </SetupShell>
  );
}

/** Closed at first, so the page's buttons stay on a phone screen. */
function Fold(props: ParentProps<{ title: string }>) {
  return (
    <details class="text-sm leading-5 text-muted-foreground">
      <summary class="cursor-pointer font-medium text-primary-text">{props.title}</summary>
      <div class="grid gap-3 pt-3">{props.children}</div>
    </details>
  );
}

/** Shown when the server keeps ports 80 and 443 for administrators. The owner
 * runs the command; the Wizard never changes the server. */
export function HandshakePortsPage(props: {
  /** Checked again, and the ports are still closed. */
  stillClosed?: boolean;
  checking?: boolean;
  onBack?: () => void;
  onCheck?: () => void;
}) {
  return (
    <SetupShell>
      <SetupHeading
        line="Run this once on your server. It lets programs without admin rights use ports 80 and 443. Only do this if the server runs nothing but your community."
        onBack={props.onBack}
        title="Allow Handshake on this server"
      />
      <div class="grid gap-3">
        <Fold title="Look for other accounts and containers first">
          <CopyBlock command copyLabel="check command" title="Check command" value={LOW_PORTS_CHECK} />
          <p>If anyone or anything else uses this server, stop here and use another server.</p>
        </Fold>
        <CopyBlock command copyLabel="server command" title="Server command" value={LOW_PORTS_COMMAND} />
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
        <Fold title="Undo it later">
          <CopyBlock command copyLabel="undo command" title="Undo command" value={LOW_PORTS_UNDO} />
          <p>The Handshake name stops working the next time your community starts.</p>
        </Fold>
      </div>
      <Actions label="Check again" loading={props.checking} next={props.onCheck} />
    </SetupShell>
  );
}

export interface NamesStatusPageProps {
  domain: string;
  names: OptionalNames;
  /** Records, checks and publishing all need an online community. */
  online: boolean;
  publish?: PublishState;
  /** Add a name, or change a saved one. */
  onEdit?: (kind: NameKind) => void;
  /** Go to the records of a saved name. */
  onOpen?: (kind: NameKind) => void;
  /** The owner's one click on Publish. Nothing else calls it. Omit it until
   * the server would accept a publish: no Publish button. */
  onPublish?: () => void;
  onCheckPublish?: () => void;
}

function StatusRow(
  props: Pick<NamesStatusPageProps, "names" | "online" | "onEdit" | "onOpen"> & { kind: NameKind },
) {
  return (
    <Show when={props.names[props.kind]} fallback={<AddRow kind={props.kind} onOpen={props.onEdit} />}>
      {(name) => (
        <Row title={NAMES[props.kind].short} hint={name().name}>
          <Show
            when={!props.online || name().stage !== "added"}
          >
            <Done>{nameStatus(props.kind, name(), props.online)}</Done>
          </Show>
          <Show when={props.online && name().stage !== "connected"}>
            <TextAction label={`Finish ${name().name}`} onClick={() => props.onOpen?.(props.kind)}>
              Finish
            </TextAction>
          </Show>
          <Show when={!props.online}>
            <TextAction label={`Edit ${name().name}`} onClick={() => props.onEdit?.(props.kind)}>
              Edit
            </TextAction>
          </Show>
        </Row>
      )}
    </Show>
  );
}

export function NamesStatusPage(props: NamesStatusPageProps) {
  const publishable = () => {
    const ens = props.names.ens;
    if (!props.online || !props.onPublish || !ens) return;
    return ens.stage === "added" || ens.stage === "checked" ? ens : undefined;
  };
  const busy = () => props.publish?.state === "publishing" || props.publish?.state === "checking";
  const unconfirmed = () => props.publish?.state === "unconfirmed" || props.publish?.state === "checking";
  const failure = () => (props.publish?.state === "failed" ? props.publish.code : undefined);
  const rowProps = () => ({
    names: props.names,
    online: props.online,
    onEdit: props.onEdit,
    onOpen: props.onOpen,
  });
  return (
    <SetupShell>
      <SetupHeading
        line={props.online ? "Your community is online." : "Your community isn’t online yet."}
        title="Community status"
      />
      <div class="flex flex-col gap-3.5">
        <WebRow domain={props.domain} />
        <StatusRow kind="hns" {...rowProps()} />
        <Show when={publishable()} fallback={<StatusRow kind="ens" {...rowProps()} />}>
          {(ens) => (
            <section aria-label="ENS" class="grid gap-4 rounded-2xl border border-border px-5 py-4">
              <div class="flex items-center justify-between gap-4">
                <h2 class="text-base font-semibold leading-6">ENS</h2>
                <Show when={ens().stage !== "added"}>
                  <Done>{nameStatus("ens", ens(), true)}</Done>
                </Show>
              </div>
              <div class="[overflow-wrap:anywhere]">
                <p class="text-base font-semibold leading-6">{ens().name}</p>
                <p class="text-sm leading-5 text-muted-foreground">{NAMES.ens.hint}</p>
              </div>
              <Show when={ensPublishAlert(failure())}>{(text) => <SetupAlert>{text()}</SetupAlert>}</Show>
              <Show when={unconfirmed()}>
                <SetupAlert>Couldn’t confirm that it was published. Check again.</SetupAlert>
              </Show>
              <div class="flex flex-wrap items-center justify-end gap-6">
                <Show
                  when={unconfirmed()}
                  fallback={
                    <>
                      <TextAction disabled={busy()} onClick={() => props.onEdit?.("ens")}>
                        Edit name
                      </TextAction>
                      <Show when={!failure() || canPublishAgain(failure()!)}>
                        <Button loading={busy()} onClick={props.onPublish}>
                          Publish
                        </Button>
                      </Show>
                    </>
                  }
                >
                  <Button disabled={!props.onCheckPublish} loading={busy()} onClick={props.onCheckPublish}>
                    Check again
                  </Button>
                </Show>
              </div>
            </section>
          )}
        </Show>
      </div>
      <Show when={props.online && communityUrl(props.domain)}>
        {(url) => (
          <div class="flex justify-end pt-2">
            <a
              class={
                publishable()
                  ? "text-sm font-medium text-primary-text hover:underline"
                  : cn(buttonVariants({ size: "lg" }), "px-7")
              }
              href={url()}
            >
              Open community
            </a>
          </div>
        )}
      </Show>
    </SetupShell>
  );
}
