// Community setup form pages. Each page takes plain props and names its
// errors by kind; the copy lives here so Storybook and the Wizard agree.
// Reference: Paper "Proposed · Simple setup", flow and recovery rows.
import { For, Show } from "solid-js";
import { IconGlobe, cn } from "../design-system.ts";
import {
  CopyButton,
  SetupAction,
  SetupAlert,
  SetupField,
  SetupHeading,
  SetupKeyForm,
  SetupRow,
  SetupShell,
} from "./setup-shell.tsx";

interface FieldPageProps {
  value: string;
  onInput?: (value: string) => void;
  onContinue?: () => void;
  busy?: boolean;
}

const CODE_ERRORS = {
  wrong: "That code didn’t work.",
  locked: "Too many tries. Restart setup on your server for a new code.",
  expired: "Code expired. Restart setup on your server for a new one.",
} as const;

export function CodePage(props: FieldPageProps & { error?: keyof typeof CODE_ERRORS }) {
  return (
    <SetupShell>
      <SetupHeading line="It’s shown on your server." title="Enter your setup code" />
      <SetupField
        autocomplete="one-time-code"
        error={props.error && CODE_ERRORS[props.error]}
        inputmode="numeric"
        label="Code"
        onInput={props.onInput}
        value={props.value}
      />
      <SetupAction label="Continue" loading={props.busy} onClick={props.onContinue} />
    </SetupShell>
  );
}

export function NamePage(props: FieldPageProps & { error?: "empty" }) {
  return (
    <SetupShell step="name">
      <SetupHeading title="Name your community" />
      <SetupField
        error={props.error && "Enter a name."}
        label="Community name"
        onInput={props.onInput}
        value={props.value}
      />
      <SetupAction label="Continue" loading={props.busy} onClick={props.onContinue} />
    </SetupShell>
  );
}

export interface AddressesPageProps {
  /** The connected domain. Omit until one is connected. */
  domain?: string;
  onAdd?: () => void;
  /** Change a connected domain; the domain name becomes a button. */
  onEdit?: () => void;
  onContinue?: () => void;
}

export function AddressesPage(props: AddressesPageProps) {
  return (
    <SetupShell step="addresses">
      <SetupHeading title="Addresses" />
      <SetupRow
        addLabel="Add domain"
        icon={<IconGlobe class="size-[22px]" />}
        label="Domain"
        onAdd={props.onAdd}
        onOpen={props.onEdit}
        openLabel={`Change domain ${props.domain}`}
        value={props.domain}
      />
      <SetupAction disabled={!props.domain} label="Continue" onClick={props.onContinue} />
    </SetupShell>
  );
}

export function AddDomainPage(
  props: FieldPageProps & { error?: "invalid"; onBack?: () => void },
) {
  return (
    <SetupShell step="addresses">
      <SetupHeading onBack={props.onBack} title="Add a domain" />
      <SetupField
        error={props.error && "Enter a domain like songs.example.com."}
        inputmode="url"
        label="Domain"
        onInput={props.onInput}
        value={props.value}
      />
      <SetupAction label="Continue" loading={props.busy} onClick={props.onContinue} />
    </SetupShell>
  );
}

export interface DnsRecordView {
  type: "TXT" | "A" | "AAAA" | "CNAME";
  name: string;
  value: string;
  error?: "mismatch" | "changed" | "points-elsewhere";
}

export interface ConnectDomainPageProps {
  /** The domain being connected, such as songs.example.com. */
  domain: string;
  /** Full record names as the server issues them. The zone is not known, so
   * names are never shortened. */
  records: DnsRecordView[];
  notice?: "not-found" | "check-failed";
  checking?: boolean;
  onBack?: () => void;
  onCheck?: () => void;
}

const DOMAIN_NOTICES = {
  "not-found": "Not found yet. It can take a few minutes.",
  "check-failed": "Couldn’t check right now. Try again.",
} as const;

export function ConnectDomainPage(props: ConnectDomainPageProps) {
  const recordError = (record: DnsRecordView) =>
    record.error === "mismatch"
      ? "Doesn’t match. Copy this value again."
      : record.error === "changed"
        ? "This value changed. Copy it again."
        : record.error === "points-elsewhere"
          ? `${props.domain} points somewhere else. Set it to this value.`
          : undefined;
  return (
    <SetupShell step="addresses">
      <SetupHeading
        line="Add these records where you manage your domain."
        onBack={props.onBack}
        title="Connect your domain"
      />
      <Show when={props.notice}>{(notice) => <SetupAlert>{DOMAIN_NOTICES[notice()]}</SetupAlert>}</Show>
      <For each={props.records}>
        {(record) => (
          <section
            aria-label={`${record.type} record`}
            class={cn(
              "flex flex-col rounded-lg border px-3 py-1",
              record.error ? "border-destructive" : "border-border",
            )}
          >
            <RecordRow label="Type" value={record.type} />
            <RecordRow copy label="Name" value={record.name} />
            <RecordRow copy label="Value" last value={record.value} />
            <Show when={recordError(record)}>
              {(message) => (
                <p class="pb-2.5 text-sm leading-5 text-destructive-text" role="alert">
                  {message()}
                </p>
              )}
            </Show>
          </section>
        )}
      </For>
      <SetupAction label="Check" loading={props.checking} onClick={props.onCheck} />
    </SetupShell>
  );
}

type RecordRowProps = { label: string; value: string; last?: boolean } & (
  | { copy?: boolean; status?: never }
  | { copy?: never; status?: string }
);

export function RecordRow(props: RecordRowProps) {
  return (
    <div
      class={cn(
        "grid min-h-[42px] grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-3 py-1",
        !props.last && "border-b border-border-soft",
      )}
    >
      <span class="text-sm leading-5 text-muted-foreground">{props.label}</span>
      <span class="select-all truncate font-mono text-[15px] leading-[22px]" title={props.value}>
        {props.value}
      </span>
      <Show when={props.status}>
        <span class={cn("text-sm", props.status === "Found" ? "text-success" : "text-destructive-text")}>
          {props.status}
        </span>
      </Show>
      <Show when={props.copy}>
        <CopyButton class="contents" label={props.label.toLowerCase()} value={props.value} />
      </Show>
    </div>
  );
}

const STORAGE_ERRORS = {
  rejected: "That key didn’t work. Copy it again.",
  unreachable: "Couldn’t reach Filebase. Try again.",
  "saved-unchecked": "Key saved. Couldn’t reach Filebase. Check again.",
} as const;

export function StoragePage(
  props: FieldPageProps & {
    error?: keyof typeof STORAGE_ERRORS;
    filebaseUrl?: string;
    onBack?: () => void;
  },
) {
  return (
    <SetupShell step="storage">
      <SetupKeyForm
        action={props.error === "saved-unchecked" ? "Check again" : "Save"}
        busy={props.busy}
        error={props.error === "rejected" ? STORAGE_ERRORS.rejected : undefined}
        label="Filebase key"
        line="Create a bucket in Filebase, then copy its key from Access Keys."
        link={{ label: "Open Filebase", href: props.filebaseUrl ?? "https://console.filebase.com/keys" }}
        note={props.error && props.error !== "rejected" ? STORAGE_ERRORS[props.error] : undefined}
        onAction={props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
        title="Connect storage"
        value={props.value}
      />
    </SetupShell>
  );
}

export function ConnectWalletPage(props: {
  connecting?: boolean;
  address?: string;
  addressError?: string;
  error?: "not-finished" | "popup-blocked";
  onBack?: () => void;
  onConnect?: () => void;
}) {
  return (
    <SetupShell step="approve">
      <SetupHeading
        line="This wallet controls your community."
        onBack={props.connecting ? undefined : props.onBack}
        title="Connect your wallet"
      />
      <Show when={props.address}>
        {(address) => (
          <p class="[overflow-wrap:anywhere]" role="status">
            {props.connecting ? "Checking control of " : "Connect to verify control of "}{address()}.
          </p>
        )}
      </Show>
      <Show when={props.addressError}>{(message) => <SetupAlert>{message()}</SetupAlert>}</Show>
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
      <SetupAction label="Connect wallet" loading={props.connecting} onClick={props.onConnect} />
    </SetupShell>
  );
}

const APPROVALS = {
  register: { title: "Register your community", index: 1 },
  install: { title: "Install on this server", index: 2 },
  publish: { title: "Turn on publishing", index: 3 },
  activate: { title: "Turn on Study, Karaoke, and Dance", index: 4 },
} as const;

export const APPROVAL_ERRORS = {
  "not-finished": "Approval didn’t finish. Try again.",
  "popup-blocked": "Allow pop-ups for this page, then try again.",
  "wrong-wallet": "Approve with the wallet you connected.",
  expired: "This approval expired. Approve again.",
} as const;

export interface ApprovalPageProps {
  kind: keyof typeof APPROVALS;
  /** Total approval count shown in the heading line (3 by default, 4 when
   * post-enrollment Study, Karaoke, and Dance activation is enabled). */
  total?: number;
  /** What this approval covers, in plain words: Community, Address, Server, Publisher, Wallet. */
  rows: { label: string; value: string }[];
  error?: keyof typeof APPROVAL_ERRORS;
  approving?: boolean;
  onBack?: () => void;
  onApprove?: () => void;
}

export function ApprovalPage(props: ApprovalPageProps) {
  const approval = () => APPROVALS[props.kind];
  const total = () => props.total ?? 3;
  return (
    <SetupShell step="approve">
      <SetupHeading
        line={`Approval ${approval().index} of ${total()}`}
        onBack={props.onBack}
        title={approval().title}
      />
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
      <ApprovalSummary rows={props.rows} />
      <SetupAction label="Approve" loading={props.approving} onClick={props.onApprove} />
    </SetupShell>
  );
}

export function ApprovalSummary(props: Pick<ApprovalPageProps, "rows">) {
  return (
    <dl class="flex flex-col gap-0 text-base">
      <For each={props.rows}>
        {(row) => (
          <div class="flex flex-col border-b border-border-soft py-3">
            <dt class="text-sm font-normal leading-5 text-muted-foreground">{row.label}</dt>
            <dd class="m-0 text-base leading-6 text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}
