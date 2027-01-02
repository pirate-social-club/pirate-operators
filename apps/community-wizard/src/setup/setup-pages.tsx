// Community setup form pages. Each page takes plain props and names its
// errors by kind; the copy lives here so Storybook and the Wizard agree.
// Reference: Paper "Proposed · Simple setup", flow and recovery rows.
import { For, Show, createMemo, createSignal } from "solid-js";
import { Button, IconCaretRight, IconCheckCircle, IconGlobe, Spinner, cn } from "../design-system.ts";
import { HandshakeLogo } from "./setup-marks.tsx";
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { storageCurrentStatusLine } from "./storage-status.ts";
import {
  CopyButton,
  isArabic,
  SetupAction,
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
      <form
        class="contents"
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!props.busy) props.onContinue?.();
        }}
      >
        <SetupHeading line={props.error ? undefined : "It’s shown on your server."} title="Enter your setup code" />
        <SetupField
          autocomplete="one-time-code"
          error={props.error && CODE_ERRORS[props.error]}
          inputmode="numeric"
          label="Code"
          onInput={props.onInput}
          value={props.value}
        />
        <SetupAction label="Continue" loading={props.busy} type="submit" />
      </form>
    </SetupShell>
  );
}

export function NamePage(props: FieldPageProps & { error?: "empty" }) {
  return (
    <SetupShell step="name">
      <form
        class="contents"
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!props.busy) props.onContinue?.();
        }}
      >
        <SetupHeading title="Name your community" />
        <SetupField
          error={props.error && "Enter a name."}
          label="Community name"
          onInput={props.onInput}
          value={props.value}
        />
        <SetupAction label="Continue" loading={props.busy} type="submit" />
      </form>
    </SetupShell>
  );
}

export interface AddressesPageProps {
  /** The connected domain. Omit until one is connected. */
  domain?: string;
  /** Why the domain does not lead here yet. */
  domainStatus?: DomainStatus;
  /** The Handshake name chosen in host setup, if there is one. */
  handshakeName?: string;
  /** Public-zone check status for the Handshake name. Omit until checked. */
  handshakeStatus?: "matched" | "unconfirmed" | "not-found" | "wrong";
  /** Open the Handshake records page. Omit for read-only display. */
  onOpenHandshake?: () => void;
  onAdd?: () => void;
  /** Change a connected domain; the domain name becomes a button. */
  onEdit?: () => void;
  onBack?: () => void;
  onContinue?: () => void;
}

export function AddressesPage(props: AddressesPageProps) {
  const ar = () => isArabic();
  const arLang = () => (ar() ? "ar" : undefined);
  return (
    <SetupShell step="addresses">
      <SetupHeading onBack={props.onBack} title="Domains" />
      <SetupRow
        addIcon
        addLabel="Add Web2 domain"
        icon={<IconGlobe class="size-[22px]" />}
        label="Web2 domain"
        onAdd={props.onAdd}
        onOpen={props.onEdit}
        openLabel={`${props.domainStatus ? "Check" : "Change"} domain ${props.domain}`}
        problem={props.domainStatus && DOMAIN_STATUSES[props.domainStatus]}
        value={props.domain}
      />
      <Show when={props.handshakeName}>
        {(name) => (
          <section
            aria-label="Handshake name"
            class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4"
          >
            <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
              <HandshakeLogo class="size-5" />
            </span>
            <Show
              when={Boolean(props.onOpenHandshake)}
              fallback={
                <p class="min-w-0 flex-1 text-base font-semibold leading-6 [overflow-wrap:anywhere]">
                  <bdi dir="ltr">{name()}</bdi>
                </p>
              }
            >
              <>
                <button
                  aria-label={
                    ar()
                      ? `افتح سجلات Handshake للاسم ${name()}`
                      : `Open Handshake records for ${name()}`
                  }
                  class="min-w-0 flex-1 cursor-pointer text-start text-base font-semibold leading-6 underline-offset-4 hover:underline [overflow-wrap:anywhere]"
                  lang={arLang()}
                  onClick={() => props.onOpenHandshake?.()}
                  type="button"
                >
                  <bdi dir="ltr">{name()}</bdi>
                </button>
                <Show
                  when={props.handshakeStatus === "matched"}
                  fallback={
                    <Show
                      when={props.handshakeStatus}
                      fallback={
                        <IconCaretRight
                          aria-hidden="true"
                          class="size-5 shrink-0 text-muted-foreground rtl:rotate-180"
                        />
                      }
                    >
                      {(status) => (
                        <span
                          class={cn(
                            "shrink-0 text-sm font-medium",
                            status() === "wrong"
                              ? "text-destructive-text"
                              : status() === "not-found"
                                ? "text-warning"
                                : "text-muted-foreground",
                          )}
                          lang={arLang()}
                        >
                          {status() === "wrong"
                            ? ar()
                              ? "غير مطابق"
                              : "Doesn’t match"
                            : status() === "not-found"
                              ? ar()
                                ? "غير موجود بعد"
                                : "Not found yet"
                              : ar()
                                ? "لم يُؤكَّد بعد"
                                : "Not confirmed yet"}
                        </span>
                      )}
                    </Show>
                  }
                >
                  <IconCheckCircle
                    aria-hidden="false"
                    aria-label={ar() ? "مطابق" : "Matches"}
                    class="size-6 shrink-0 text-success"
                    lang={arLang()}
                    role="img"
                  />
                </Show>
              </>
            </Show>
          </section>
        )}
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
      <form
        class="contents"
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!props.busy) props.onContinue?.();
        }}
      >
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
        <SetupAction label="Continue" loading={props.busy} type="submit" />
      </form>
    </SetupShell>
  );
}

export interface DnsRecordView {
  type: "TXT" | "A" | "AAAA" | "CNAME";
  name: string;
  value: string;
  /** The answer of the last check. Omit while there is none. */
  status?: DnsRecordStatus;
}

export type DnsRecordStatus = "found" | "not-found" | "mismatch" | "changed" | "points-elsewhere";

const RECORD_STATUSES: Record<DnsRecordStatus, string> = {
  found: "Found",
  "not-found": "Not found yet",
  mismatch: "Doesn’t match",
  changed: "Value changed",
  "points-elsewhere": "Points elsewhere",
};
/** What a verified domain's A record can still be. */
export type DomainStatus = "not-found" | "points-elsewhere";
export const DOMAIN_STATUSES: Record<DomainStatus, string> = RECORD_STATUSES;
/** Read by RecordRow too, so a record and its card agree. */
const recordStatusClass = (status: string) =>
  status === RECORD_STATUSES.found
    ? "text-success"
    : status === RECORD_STATUSES["not-found"]
      ? "text-warning"
      : "text-destructive-text";

export interface ConnectDomainPageProps {
  /** The domain being connected, such as songs.example.com. */
  domain: string;
  /** Full record names as the server issues them. The zone is not known, so
   * names are never shortened. */
  records: DnsRecordView[];
  checkFailed?: boolean;
  checking?: boolean;
  onBack?: () => void;
  onCheck?: () => void;
  /** Set when the domain is shown to be the owner's but does not lead here. */
  onContinue?: () => void;
}

export function ConnectDomainPage(props: ConnectDomainPageProps) {
  const has = (status: DnsRecordStatus) => props.records.some((record) => record.status === status);
  const error = () =>
    props.checkFailed
      ? "Couldn’t check right now."
      : has("mismatch")
        ? "The marked value doesn’t match. Copy it again."
        : has("changed")
          ? "The marked value changed. Copy it again."
          : has("points-elsewhere")
            ? "The marked record points elsewhere. Copy the value again."
            : undefined;
  return (
    <SetupShell step="addresses">
      <SetupHeading
        error={error()}
        line="Add these records where you manage your domain."
        onBack={props.onBack}
        title="Connect your domain"
      />
      <For each={props.records}>
        {(record) => (
          <section
            aria-label={`${record.type} record`}
            class={cn(
              "flex flex-col rounded-lg border px-3 py-1",
              record.status && record.status !== "found" && record.status !== "not-found"
                ? "border-destructive"
                : "border-border",
            )}
          >
            <RecordRow label="Type" status={record.status && RECORD_STATUSES[record.status]} value={record.type} />
            <RecordRow copy label="Name" value={record.name} wrap />
            <RecordRow copy label="Value" last value={record.value} />
          </section>
        )}
      </For>
      <div class="flex flex-wrap items-end justify-end gap-3">
        <Show when={props.onContinue}>
          <Button class="px-6" disabled={props.checking} onClick={props.onContinue} size="lg" variant="outline">
            Continue anyway
          </Button>
        </Show>
        <SetupAction label="Check" loading={props.checking} onClick={props.onCheck} />
      </div>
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
        {(status) => (
          <span class={cn("text-sm", recordStatusClass(status()))} role="status">
            <Show when={status() === RECORD_STATUSES.found} fallback={status()}>
              <IconCheckCircle aria-hidden="false" aria-label={RECORD_STATUSES.found} class="size-5" role="img" />
            </Show>
          </span>
        )}
      </Show>
      <Show when={props.copy}>
        <CopyButton class="contents" label={props.label.toLowerCase()} value={props.value} />
      </Show>
    </div>
  );
}

const STORAGE_ERRORS = {
  empty: "Enter a key.",
  "not-saved": "Not saved. Enter the key again.",
  rejected: "That key didn’t work. Copy it again.",
  "plan-full": "This storage plan is full. Raise the plan in the same Filebase account.",
  "bucket-refused": "Filebase refused this bucket. Check in Filebase that it still exists and is active.",
  "other-bucket": "That key can’t see your community’s files. Use a key of the same bucket as before. If the old storage is gone, use this one: songs that aren’t posted yet then have to start again.",
  unreachable: "Couldn’t reach Filebase. Try again.",
  unreadable: "Couldn’t check your current storage key. Try again.",
  "saved-unchecked": "Key saved. Couldn’t reach Filebase.",
  "missing-config": "Key saved. Community files aren’t confirmed in this storage yet.",
  changed: "The storage key was changed in another window. Enter a new key to replace it.",
} as const;

const STORAGE_ERRORS_AR: Partial<Record<keyof typeof STORAGE_ERRORS, string>> = {
  "plan-full": "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.",
  "bucket-refused": "رفض Filebase هذا المخزن. تحقّق في Filebase من أنه ما زال موجودًا ونشطًا.",
  changed: "تغيّر مفتاح التخزين في نافذة أخرى. أدخل مفتاحاً جديداً لاستبداله.",
};

const storageErrorText = (error: keyof typeof STORAGE_ERRORS) =>
  (isArabic() && STORAGE_ERRORS_AR[error]) || STORAGE_ERRORS[error];

export function StoragePage(
  props: FieldPageProps & {
    error?: keyof typeof STORAGE_ERRORS;
    /** Present bucket name when a running site refuses a key for another bucket. */
    bucket?: string;
    /** Present storage state, shown when another window changed the key. */
    media?: Web2MediaStorageView | null;
    /** True when replacing an existing key on a site that already has storage. */
    replacing?: boolean;
    /** True on a returned site before its first storage key has been saved. */
    returning?: boolean;
    filebaseUrl?: string;
    onBack?: () => void;
    /** The second choice after "other-bucket". */
    onOldStorageGone?: () => void;
  },
) {
  const canConfirm = createMemo(
    () => props.busy || (props.error === "other-bucket" && Boolean(props.onOldStorageGone)),
  );
  const confirmToken = createMemo(() => (canConfirm() ? Symbol() : undefined));
  const [confirmedToken, setConfirmedToken] = createSignal<symbol | undefined>();
  const confirmingGone = () =>
    confirmToken() !== undefined && confirmedToken() === confirmToken();
  let restoreTriggerFocus = false;
  const cancelConfirm = () => {
    restoreTriggerFocus = true;
    setConfirmedToken(undefined);
  };
  const ar = () => isArabic();
  const inField = () => ["empty", "not-saved", "rejected", "plan-full", "bucket-refused", "other-bucket"].includes(props.error ?? "");
  return (
    <SetupShell step="storage">
      <Show
        when={confirmingGone()}
        fallback={
          <>
            <SetupKeyForm
              action={
                props.error === "saved-unchecked" || (props.error === "missing-config" && !props.value.trim())
                  ? "Check again"
                  : "Save"
              }
              busy={props.busy}
              code={props.error === "changed" ? "media_storage_generation_changed" : undefined}
              error={
                inField()
                  ? props.error === "other-bucket" && props.bucket
                    ? `This site’s files are in ${props.bucket}. Use a key for that bucket.`
                    : storageErrorText(props.error!)
                  : undefined
              }
              label="Filebase key"
              line={
                props.replacing || props.returning
                  ? {
                      before: "Copy a key for your community’s bucket from ",
                      link: { label: "Filebase", href: props.filebaseUrl ?? "https://console.filebase.com/keys/api" },
                      after: ".",
                    }
                  : {
                      before: "Create a bucket in ",
                      link: { label: "Filebase", href: props.filebaseUrl ?? "https://console.filebase.com/keys/api" },
                      after: ", then copy its key from Access Keys.",
                    }
              }
              note={props.error && !inField() ? storageErrorText(props.error) : undefined}
              onAction={props.onContinue}
              onBack={props.onBack}
              onInput={(value) => {
                restoreTriggerFocus = false;
                setConfirmedToken(undefined);
                props.onInput?.(value);
              }}
              secondaryAction={
                props.error === "other-bucket" && props.onOldStorageGone
                  ? {
                      label: "Old storage is gone, use this one",
                      onClick: () => setConfirmedToken(confirmToken()),
                      ref: (el) => {
                        if (!restoreTriggerFocus) return;
                        restoreTriggerFocus = false;
                        queueMicrotask(() => {
                          if (el.isConnected) el.focus();
                        });
                      },
                    }
                  : undefined
              }
              title="Connect storage"
              value={props.value}
            />
            <Show when={props.error === "changed" ? props.media : undefined}>
              {(current) => (
                <p class="text-sm text-muted-foreground" dir={ar() ? "rtl" : undefined} lang={ar() ? "ar" : undefined}>
                  {storageCurrentStatusLine(current(), ar())}
                </p>
              )}
            </Show>
          </>
        }
      >
        <SetupHeading
          focusTitle
          line="This can’t be undone. This server stops looking in the old bucket, and songs that aren’t posted yet have to start again."
          onBack={props.busy ? undefined : cancelConfirm}
          title="Use this storage instead?"
        />
        <div class="flex flex-wrap justify-end gap-3 pt-2">
          <Button
            class="px-6"
            disabled={props.busy}
            onClick={cancelConfirm}
            size="lg"
            type="button"
            variant="outline"
          >
            Cancel
          </Button>
          <Button
            class="px-7"
            loading={props.busy}
            onClick={() => { if (!props.busy) props.onOldStorageGone?.(); }}
            size="lg"
            type="button"
          >
            Use this storage
          </Button>
        </div>
      </Show>
    </SetupShell>
  );
}

/** Shown once, after the owner gave up the old storage. */
export function StorageLeftPage(props: { files: readonly string[]; onContinue?: () => void }) {
  return (
    <SetupShell step="storage">
      <SetupHeading
        line="These files were to be removed. They couldn’t be removed from the old storage. If you can still open it, remove them there."
        title="Key saved"
      />
      <ul class="flex flex-col gap-2">
        <For each={props.files}>{(file) => <li class="break-all font-mono text-sm">{file}</li>}</For>
      </ul>
      <SetupAction label="Continue" onClick={props.onContinue} />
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
  const error = () =>
    props.addressError ??
    (props.preflight === "missing"
      ? "Signing window is unavailable."
      : props.preflight === "unavailable"
        ? APPROVAL_ERRORS["signing-unavailable"]
        : props.preflight === "idle" || props.preflight === "checking"
          ? undefined
          : props.error && CONNECT_ERRORS[props.error]);
  return (
    <SetupShell step="approve">
      <SetupHeading
        error={error()}
        line={{
          before: "This wallet controls your community. No wallet? ",
          link: { label: "Create one", href: "https://account.megaeth.com/" },
        }}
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
      <Show
        when={props.preflight === "missing"}
        fallback={
          <Show
            when={props.preflight === "unavailable"}
            fallback={
              // No button until the window is known to open.
              <Show
                when={props.preflight === "idle" || props.preflight === "checking"}
                fallback={
                  <>
                    {/* An error takes the place of the line that holds this link. */}
                    <Show when={error()}>
                      <a
                        class="self-start text-base font-semibold leading-6 text-primary-text underline-offset-4 hover:underline"
                        href="https://account.megaeth.com/"
                        rel="noreferrer"
                        target="_blank"
                      >
                        No wallet? Create one
                      </a>
                    </Show>
                    <SetupAction label="Connect wallet" loading={props.connecting} onClick={props.onConnect} />
                  </>
                }
              >
                <div class="flex justify-center py-8">
                  <Spinner class="size-14 text-primary" label="Checking signing window" />
                </div>
              </Show>
            }
          >
            <SetupAction label="Try again" onClick={props.onRetryPreflight} />
          </Show>
        }
      >
        <SetupAction label="Reload" onClick={() => window.location.reload()} />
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
    title: "Turn on Study, Karaoke and Dance",
    index: 4,
    effect: "Turns on posting, and saves Study, Karaoke and Dance results.",
  },
} as const;

export const APPROVAL_ERRORS = {
  "not-finished": "Approval didn’t finish.",
  "popup-blocked": "Allow pop-ups for this page, then approve again.",
  "signing-unavailable": "Signing window is unavailable. Try again.",
  "wrong-wallet": "Approve with the wallet you connected.",
  expired: "This approval expired. Approve again.",
  failed: "The network refused the approval. Nothing changed. Approve again.",
} as const;

const CONNECT_ERRORS = {
  "not-finished": "Connecting didn’t finish. Try again.",
  "popup-blocked": "Allow pop-ups for this page, then connect again.",
  "signing-unavailable": APPROVAL_ERRORS["signing-unavailable"],
} as const;

export interface ApprovalPageProps {
  kind: keyof typeof APPROVALS;
  /** Total approval count (3 by default, 4 when
   * post-enrollment Study, Karaoke, and Dance activation is enabled). */
  total?: number;
  /** What this approval covers, in plain words: Community, Address, Server, Publisher, Wallet. */
  rows: { label: string; value: string; detail?: string }[];
  /** What else the owner gives, with its dates and limits, under a closed Details line. */
  terms?: { window: ApprovalPageProps["rows"]; limits: ApprovalPageProps["rows"] };
  error?: keyof typeof APPROVAL_ERRORS;
  approving?: boolean;
  onBack?: () => void;
  onApprove?: () => void;
}

export function ApprovalPage(props: ApprovalPageProps) {
  const approval = () => APPROVALS[props.kind];
  const total = () => props.total ?? 3;
  return (
    <SetupShell step="approve" approvalCount={`${approval().index} of ${total()}`}>
      <SetupHeading
        error={props.error && APPROVAL_ERRORS[props.error]}
        line={approval().effect}
        onBack={props.onBack}
        title={approval().title}
      />
      <Show when={props.kind !== "publish"}>
        <ApprovalSummary rows={props.rows} />
      </Show>
      <SetupAction label="Approve" loading={props.approving} onClick={props.onApprove} />
      <Show when={props.terms}>
        {(terms) => (
          <details class="group">
            <summary class="flex cursor-pointer list-none items-center gap-2 text-base font-semibold leading-6 text-muted-foreground [&::-webkit-details-marker]:hidden">
              <IconCaretRight class="size-4 transition-transform group-open:rotate-90 rtl:rotate-180 rtl:group-open:rotate-90" />
              Details
            </summary>
            <div class="pt-2">
              <ApprovalSummary compact rows={[...(props.kind === "publish" ? props.rows : []), ...terms().window, ...terms().limits]} />
            </div>
          </details>
        )}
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
