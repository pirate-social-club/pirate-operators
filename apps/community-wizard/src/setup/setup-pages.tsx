// Community setup form pages. Each page takes plain props and names its
// errors by kind; the copy lives here so Storybook and the Wizard agree.
// Reference: Paper "Proposed · Simple setup", flow and recovery rows.
import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Button } from "@/components/actions/button/button";
import { Type } from "@/components/data-display/type/type";
import { IconCheckCircle, IconGlobe } from "@/components/media/icons";
import { cn } from "@/lib/cn";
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

function RecordRow(props: { label: string; value: string; copy?: boolean; last?: boolean }) {
  return (
    <div class={cn("flex min-h-[42px] items-center gap-3 py-1", !props.last && "border-b border-border-soft")}>
      <span class="w-14 shrink-0 text-sm leading-5 text-muted-foreground">{props.label}</span>
      <span class="min-w-0 flex-1 truncate font-mono text-[15px] leading-[22px]" title={props.value}>
        {props.value}
      </span>
      <span class="flex w-12 shrink-0 justify-end">
        <Show when={props.copy}>
          <CopyButton label={props.label.toLowerCase()} value={props.value} />
        </Show>
      </span>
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
    /** Optional keys collected on this step: the speech key section. */
    children?: JSX.Element;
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
      {props.children}
    </SetupShell>
  );
}

// The server checks the key with ElevenLabs before it keeps it, so a key is
// either saved and accepted or not saved. Only a lost reply leaves it unknown.
const SPEECH_PAGE_ERRORS = {
  empty: "Enter a key.",
  rejected: "That key didn’t work. Copy it again.",
  revoked: "ElevenLabs declined the saved key. Enter a new one.",
  "not-saved": "Not saved. Enter the key again.",
  unreachable: "Couldn’t reach ElevenLabs. Try again.",
  unconfirmed: "Couldn’t confirm the key was saved. Check again.",
} as const;
export type SpeechPageError = keyof typeof SPEECH_PAGE_ERRORS;
const SPEECH_FIELD_ERRORS: SpeechPageError[] = ["empty", "rejected", "revoked", "not-saved"];

/** The community speech key, its own required step after storage.
 * "unconfirmed" means the save reply was lost: Check again asks the server
 * whether it landed. */
export function SpeechPage(
  props: FieldPageProps & { error?: SpeechPageError; elevenLabsUrl?: string; onBack?: () => void },
) {
  const fieldError = () => props.error && SPEECH_FIELD_ERRORS.includes(props.error);
  return (
    <SetupShell step="speech">
      <SetupKeyForm
        action={props.error === "unconfirmed" ? "Check again" : "Save"}
        busy={props.busy}
        error={fieldError() ? SPEECH_PAGE_ERRORS[props.error!] : undefined}
        label="ElevenLabs key"
        line="Create an API key in ElevenLabs, then copy it."
        link={{
          label: "Open ElevenLabs",
          href: props.elevenLabsUrl ?? "https://elevenlabs.io/app/settings/api-keys",
        }}
        note={props.error && !fieldError() ? SPEECH_PAGE_ERRORS[props.error] : undefined}
        onAction={props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
        title="Connect speech"
        value={props.value}
      />
    </SetupShell>
  );
}

export type SpeechKeyState = "entry" | "replace" | "saved" | "interrupted";

const SPEECH_ERRORS = {
  empty: "Enter a key.",
  declined: "ElevenLabs declined this key.",
  revoked: "ElevenLabs declined the saved key. Enter a new one.",
  unchecked: "Couldn’t check this key. It wasn’t saved.",
  "check-failed": "ElevenLabs didn’t answer. Try again.",
  "not-saved": "Not saved. Enter the key again.",
  unreachable: "Couldn’t reach your server. Try again.",
} as const;
export type SpeechKeyError = keyof typeof SPEECH_ERRORS;

export interface SpeechKeySectionProps {
  state: SpeechKeyState;
  value: string;
  onInput?: (value: string) => void;
  error?: SpeechKeyError;
  busy?: boolean;
  /** Save the entered key (entry and replace). */
  onSave?: () => void;
  /** Check the saved key, or whether an interrupted save landed. */
  onCheck?: () => void;
  onReplace?: () => void;
  /** Leave replace, or drop an interrupted save to enter the key again. */
  onCancel?: () => void;
}

/** The optional speech key below storage, as the installed Wizard still
 * shows it. Superseded by SpeechPage; record
 * pirate-web2-wizard-speech-key-required-20261207 moves the installed
 * Wizard to that page and removes this section. */
export function SpeechKeySection(props: SpeechKeySectionProps) {
  const fieldError = () =>
    props.error === "empty" || props.error === "declined" || props.error === "revoked"
      ? SPEECH_ERRORS[props.error]
      : undefined;
  const note = () => (props.error && !fieldError() ? SPEECH_ERRORS[props.error] : undefined);
  return (
    <section aria-labelledby="speech-key-title" class="flex flex-col gap-5 border-t border-border-soft pt-7">
      <div class="flex flex-col gap-1">
        <Type as="h2" class="m-0 font-sans leading-7" id="speech-key-title" variant="h4">
          ElevenLabs key
        </Type>
        <Type as="p" class="text-muted-foreground" variant="body">
          For Study and Karaoke.
        </Type>
      </div>
      <Show
        when={props.state === "saved" || props.state === "interrupted"}
        fallback={
          <>
            <SetupField
              error={fieldError()}
              label="API key"
              note={note()}
              onInput={props.onInput}
              optional
              type="password"
              value={props.value}
            />
            <div class="flex justify-end gap-3">
              <Show when={props.state === "replace"}>
                <Button disabled={props.busy} onClick={props.onCancel} variant="ghost">
                  Cancel
                </Button>
              </Show>
              <Button disabled={props.busy} onClick={props.onSave} variant="outline">
                Save key
              </Button>
            </div>
          </>
        }
      >
        <div class="flex flex-wrap items-center gap-3">
          <Show
            when={props.state === "saved"}
            fallback={<p class="min-w-0 flex-1 text-base leading-6">The last save didn’t finish.</p>}
          >
            <p class="flex min-w-0 flex-1 items-center gap-2 text-base leading-6">
              <IconCheckCircle aria-hidden="true" class="size-5 shrink-0 text-success" />
              Key saved
            </p>
          </Show>
          <Button disabled={props.busy} onClick={props.onCheck} size="sm" variant="outline">
            Check
          </Button>
          <Button
            disabled={props.busy}
            onClick={props.state === "saved" ? props.onReplace : props.onCancel}
            size="sm"
            variant="outline"
          >
            {props.state === "saved" ? "Replace" : "Enter again"}
          </Button>
        </div>
        <Show when={props.error}>
          <SetupAlert>{SPEECH_ERRORS[props.error!]}</SetupAlert>
        </Show>
      </Show>
    </section>
  );
}

export function ConnectWalletPage(props: {
  connecting?: boolean;
  error?: "not-finished" | "popup-blocked";
  onBack?: () => void;
  onConnect?: () => void;
}) {
  return (
    <SetupShell step="approve">
      <SetupHeading line="This wallet controls your community." onBack={props.onBack} title="Connect your wallet" />
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
      <SetupAction label="Connect wallet" loading={props.connecting} onClick={props.onConnect} />
    </SetupShell>
  );
}

const APPROVALS = {
  register: { title: "Register your community", index: 1 },
  install: { title: "Install on this server", index: 2 },
  publish: { title: "Turn on publishing", index: 3 },
} as const;

export const APPROVAL_ERRORS = {
  "not-finished": "Approval didn’t finish. Try again.",
  "popup-blocked": "Allow pop-ups for this page, then try again.",
  "wrong-wallet": "Approve with the wallet you connected.",
  expired: "This approval expired. Approve again.",
} as const;

export interface ApprovalPageProps {
  kind: keyof typeof APPROVALS;
  /** What this approval covers, in plain words: Community, Address, Server, Publisher, Wallet. */
  rows: { label: string; value: string }[];
  /** Optional fresh-install publishing owner wallet selector before publishing-prepare runs. */
  ownerField?: {
    value: string;
    onInput?: (value: string) => void;
    error?: string;
    disabled?: boolean;
  };
  error?: keyof typeof APPROVAL_ERRORS;
  approving?: boolean;
  onBack?: () => void;
  onApprove?: () => void;
}

export function ApprovalPage(props: ApprovalPageProps) {
  const approval = () => APPROVALS[props.kind];
  return (
    <SetupShell step="approve">
      <SetupHeading line={`Approval ${approval().index} of 3`} onBack={props.onBack} title={approval().title} />
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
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
      <Show when={props.ownerField}>
        {(field) => (
          <SetupField
            disabled={field().disabled || props.approving}
            error={field().error}
            label="Publishing owner wallet"
            note={field().error ? undefined : "Defaults to your connected wallet."}
            onInput={field().onInput}
            placeholder="0x…"
            value={field().value}
          />
        )}
      </Show>
      <SetupAction label="Approve" loading={props.approving} onClick={props.onApprove} />
    </SetupShell>
  );
}
