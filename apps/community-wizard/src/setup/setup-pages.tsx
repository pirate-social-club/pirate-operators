// Community setup form pages. Each page takes plain props and names its
// errors by kind; the copy lives here so Storybook and the Wizard agree.
// Reference: Paper "Proposed · Simple setup", flow and recovery rows.
import { For, Show, createSignal } from "solid-js";
import { IconGlobe, Type, cn } from "../design-system.ts";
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
  locked: "Too many tries. Check your private setup file when the 30-minute window ends. If you started setup in a terminal, type pair there.",
  expired: "Code expired. Reopen your private setup file for the latest code. If you started setup in a terminal, type pair there.",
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
  /** The Handshake name chosen in host setup. Null when there is none. Omit
   * while it is not known: no line. */
  handshakeName?: string | null;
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
      <Show when={props.handshakeName}>
        {(name) => (
          <section aria-label="Handshake name" class="rounded-2xl border border-border px-5 py-4">
            <p class="text-base font-semibold leading-6 [overflow-wrap:anywhere]">{name()}</p>
            <p class="text-sm leading-5 text-muted-foreground">Set on your server.</p>
          </section>
        )}
      </Show>
      <Show when={props.handshakeName === null}>
        <p class="text-sm leading-5 text-muted-foreground">No Handshake name.</p>
      </Show>
      <SetupAction disabled={!props.domain} label="Continue" onClick={props.onContinue} />
    </SetupShell>
  );
}

export function AddDomainPage(
  props: FieldPageProps & { error?: "invalid" | "other-server"; serverHostname?: string; onBack?: () => void },
) {
  return (
    <SetupShell step="addresses">
      <SetupHeading onBack={props.onBack} title="Add a domain" />
      <SetupField
        error={
          props.error === "other-server"
            ? `This server is set up for ${props.serverHostname}. Enter that domain.`
            : props.error && "Enter a domain like songs.example.com."
        }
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
        line="Add these records where you manage your domain. Wait a few minutes, then check."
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
            <RecordRow copy label="Name" value={record.name} wrap />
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

type RecordRowProps = { label: string; value: string; last?: boolean; wrap?: boolean } & (
  | { copy?: boolean; status?: never }
  | { copy?: never; status?: string }
);

/** Up to about two lines on a phone. A longer name shows two lines and opens on tap. */
const NAME_FITS = 40;

export function RecordRow(props: RecordRowProps) {
  const [open, setOpen] = createSignal(false);
  return (
    <div
      class={cn(
        "grid min-h-[42px] grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-3 py-1",
        !props.last && "border-b border-border-soft",
      )}
    >
      <span class="text-sm leading-5 text-muted-foreground">{props.label}</span>
      <Show
        when={props.wrap && props.value.length > NAME_FITS}
        fallback={
          <span
            class={cn("select-all font-mono text-[15px] leading-[22px]", props.wrap ? "wrap-anywhere" : "truncate")}
            title={props.value}
          >
            {props.value}
          </span>
        }
      >
        <button
          type="button"
          aria-expanded={open() ? "true" : "false"}
          class="min-w-0 cursor-pointer text-start font-mono text-[15px] leading-[22px]"
          onClick={() => setOpen((value) => !value)}
          title={props.value}
        >
          <span class={cn("wrap-anywhere", open() ? "block" : "line-clamp-2")}>{props.value}</span>
        </button>
      </Show>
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
  rejected: "That key didn’t work. Copy the IPFS RPC API key, not an S3 key.",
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
        line="Create a bucket in Filebase. Under Access Keys, copy its IPFS RPC API key."
        link={{ label: "Open Filebase", href: props.filebaseUrl ?? "https://console.filebase.com/keys/api" }}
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
  error?: "not-finished" | "popup-blocked" | "signing-unavailable";
  preflight?: "idle" | "checking" | "ready" | "unavailable" | "missing";
  onBack?: () => void;
  onConnect?: () => void;
  onRetryPreflight?: () => void;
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
      <Show
        when={props.preflight === "missing"}
        fallback={
          <Show
            when={props.preflight === "unavailable"}
            fallback={
              <Show
                when={props.preflight === "idle" || props.preflight === "checking"}
                fallback={
                  <>
                    <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
                    <a
                      class="self-start text-base font-semibold leading-6 text-primary-text underline-offset-4 hover:underline"
                      href="https://account.megaeth.com/"
                      rel="noreferrer"
                      target="_blank"
                    >
                      No wallet? Create a MOSS account
                    </a>
                    <SetupAction label="Connect wallet" loading={props.connecting} onClick={props.onConnect} />
                  </>
                }
              >
                <p class="text-base leading-6 text-muted-foreground" role="status">
                  Checking signing window…
                </p>
              </Show>
            }
          >
            <SetupAlert>{APPROVAL_ERRORS["signing-unavailable"]}</SetupAlert>
            <SetupAction label="Try again" onClick={props.onRetryPreflight} />
          </Show>
        }
      >
        <SetupAlert>Signing window is unavailable.</SetupAlert>
      </Show>
    </SetupShell>
  );
}

/** `effect` says in one sentence what the approval permits. */
export const APPROVALS = {
  register: {
    title: "Register your community",
    index: 1,
    effect: "Registers your community, owned by your wallet.",
  },
  install: {
    title: "Install on this server",
    index: 2,
    effect: "Installs your community on this server.",
  },
  publish: {
    title: "Turn on publishing",
    index: 3,
    effect: "Lets this server publish your songs.",
  },
  activate: {
    title: "Turn on Study, Karaoke, and Dance",
    index: 4,
    effect: "Lets this server save Study, Karaoke and Dance results. Your wallet becomes the Dance judge.",
  },
} as const;

export const APPROVAL_ERRORS = {
  "not-finished": "Approval didn’t finish. Try again.",
  "popup-blocked": "Allow pop-ups for this page, then try again.",
  "signing-unavailable": "Signing window is unavailable. Try again.",
  "wrong-wallet": "Approve with the wallet you connected.",
  expired: "This approval expired. Approve again.",
} as const;

export interface ApprovalPageProps {
  kind: keyof typeof APPROVALS;
  /** Total approval count shown in the heading line (3 by default, 4 when
   * post-enrollment Study, Karaoke, and Dance activation is enabled). */
  total?: number;
  /** What this approval covers, in plain words: Community, Address, Server, Publisher, Wallet. */
  rows: { label: string; value: string; detail?: string }[];
  publishing?: "prepare" | "unavailable" | "expired" | "not-started" | {
    window: ApprovalPageProps["rows"];
    limits: ApprovalPageProps["rows"];
  };
  error?: keyof typeof APPROVAL_ERRORS;
  approving?: boolean;
  onBack?: () => void;
  onApprove?: () => void;
}

export function ApprovalPage(props: ApprovalPageProps) {
  const approval = () => APPROVALS[props.kind];
  const total = () => props.total ?? 3;
  const terms = () => typeof props.publishing === "object" && props.publishing;
  // At the button: a long review page leaves the title out of sight there.
  const failed = () => (
    <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
  );
  return (
    <SetupShell step="approve">
      <SetupHeading
        line={`Approval ${approval().index} of ${total()}`}
        onBack={props.onBack}
        title={approval().title}
      />
      <Show
        when={props.publishing !== "unavailable" && props.publishing !== "expired" && props.publishing !== "not-started"}
        fallback={
          <>
            {failed()}
            <SetupAlert>
              {props.publishing === "expired"
                ? "Publishing limits expired. Update the host publishing grant to continue."
                : props.publishing === "not-started"
                  ? "Publishing window has not started yet. Reload setup to check again."
                  : "Publishing limits could not be verified for the current window. Reload setup to check again."}
            </SetupAlert>
          </>
        }
      >
        <Type as="p" variant="body">{approval().effect}</Type>
        <Show when={terms()} fallback={<ApprovalSummary rows={props.rows} />}>
          {(review) => (
            <div class="flex flex-col gap-4">
              <section>
                <h2 class="mb-1 text-base font-semibold">Approval</h2>
                <ApprovalSummary compact rows={[...props.rows, ...review().window]} />
              </section>
              <section>
                <h2 class="mb-1 text-base font-semibold">Limits</h2>
                <ApprovalSummary compact rows={review().limits} />
              </section>
            </div>
          )}
        </Show>
        {failed()}
        <SetupAction
          label={props.publishing === "prepare" ? "Review limits" : "Approve"}
          loading={props.approving}
          onClick={props.onApprove}
        />
      </Show>
    </SetupShell>
  );
}

export function ApprovalSummary(props: Pick<ApprovalPageProps, "rows"> & { compact?: boolean }) {
  return (
    <dl class="flex flex-col gap-0 text-base">
      <For each={props.rows}>
        {(row) => (
          <div class={cn("flex border-b border-border-soft", props.compact
            ? "flex-wrap items-baseline justify-between gap-x-3 py-1"
            : "flex-col py-3")}>
            <dt class="text-sm font-normal leading-5 text-muted-foreground">{row.label}</dt>
            <dd
              aria-label={row.detail ? `${row.value} (${row.detail})` : undefined}
              class="m-0 text-base leading-6 text-foreground [overflow-wrap:anywhere]"
              title={row.detail}
            >
              {row.value}
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}
