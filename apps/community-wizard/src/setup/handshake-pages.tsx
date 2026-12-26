// Handshake records pages for Settings and setup.
// Settings (`HandshakePage`) keeps the A/TLSA card view matching board a21PY.
// Setup (`ConnectHandshakePage`) implements the single records/check page from
// Paper (a1C3M, a1C27, a1CXA, phone a246F): records, green ticks and wrong or
// extra records all stay on one page. No tick is shown until a public-zone
// check has actually observed the record.
import { For, Show } from "solid-js";
import { Button, IconCheck, IconCheckCircle, IconCopy, cn } from "../design-system.ts";
import {
  formatHandshakeCopyAll,
  formatHandshakeDisplayValue,
  type HandshakeConnectRecord,
  type HandshakeConnectRecordKind,
  type HandshakeConnectRecordStatus,
} from "./handshake-model.ts";
import { RecordRow } from "./setup-pages.tsx";
export {
  formatHandshakeCopyAll,
  formatHandshakeDisplayValue,
  type HandshakeConnectRecord,
  type HandshakeConnectRecordKind,
  type HandshakeConnectRecordStatus,
};
import {
  SetupAlert,
  SetupHeading,
  SetupShell,
  createClipboardCopy,
  isArabic,
} from "./setup-shell.tsx";

export interface HandshakeRecord {
  type: "A" | "TLSA";
  /** The full record name. */
  at: string;
  value: string;
}

/** The records to copy into the name's DNS settings. Nothing is checked. */
export function HandshakePage(props: { records: readonly HandshakeRecord[]; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading line="Add these to your name." onBack={props.onBack} title="Handshake records" />
      <div class="flex flex-col gap-5">
        <For each={props.records}>
          {(record) => (
            <section aria-label={`${record.type} record`} class="flex flex-col rounded-lg border border-border px-3 py-1">
              <RecordRow label="Type" value={record.type} />
              <RecordRow copy label="Name" value={record.at} wrap />
              <RecordRow copy label="Value" last value={record.value} />
            </section>
          )}
        </For>
      </div>
    </SetupShell>
  );
}

export interface ConnectHandshakePageProps {
  /** TLD without leading dot (e.g. "boys") or full Handshake hostname (e.g. "club.example-name"). */
  name: string;
  /** "tld" shows TLD wallet replacement wording; "hostname" shows zone-record wording for an installed redirect name. */
  kind?: "tld" | "hostname";
  records: readonly HandshakeConnectRecord[];
  /** Last public-zone check could not complete. Never shows ticks. */
  checkFailed?: boolean;
  checking?: boolean;
  onBack?: () => void;
  /** Omit when the server has no configured Handshake DNS resolver. */
  onCheck?: () => void;
  onContinue?: () => void;
  /** Override URL ?lang=ar detection for deterministic stories and tests. */
  lang?: "en" | "ar";
}

const COPY = {
  en: {
    back: "Back",
    tldTitle: "Connect your Handshake TLD",
    hostnameTitle: "Connect your Handshake name",
    tldLine: (tld: string) => `In your Handshake wallet, replace all records of ${tld} with these.`,
    hostnameLine: (host: string) => `Add these records where you manage ${host}.`,
    savedLine: "Handshake takes a few hours to confirm it.",
    wrongLine: "The marked records are wrong. Save the whole list again.",
    checkFailed: "Couldn’t check right now.",
    recordsLabel: "Handshake records",
    matches: "Matches",
    doesntMatch: "Doesn’t match",
    remove: "Remove",
    copyAll: "Copy all",
    copied: "Copied",
    check: "Check",
    continue: "Continue",
    copyRecord: (label: string) => `Copy ${label}`,
    copiedRecord: (label: string) => `${label} copied`,
    copyFailed: "Couldn’t copy. Copy the records manually.",
    copyRowFailed: (label: string) => `Couldn’t copy. Copy ${label} manually.`,
  },
  ar: {
    back: "رجوع",
    tldTitle: "اربط نطاق Handshake الخاص بك",
    hostnameTitle: "اربط اسم Handshake الخاص بك",
    tldLine: (tld: string) => `في محفظة Handshake، استبدل جميع سجلات ${tld} بهذه السجلات.`,
    hostnameLine: (host: string) => `أضف هذه السجلات حيث تدير ${host}.`,
    savedLine: "يستغرق Handshake بضع ساعات لتأكيد ذلك.",
    wrongLine: "السجلات المحدّدة غير صحيحة. احفظ القائمة كاملة مرة أخرى.",
    checkFailed: "تعذّر التحقّق الآن.",
    recordsLabel: "سجلات Handshake",
    matches: "مطابق",
    doesntMatch: "غير مطابق",
    remove: "إزالة",
    copyAll: "نسخ الكل",
    copied: "تم النسخ",
    check: "تحقّق",
    continue: "متابعة",
    copyRecord: (label: string) => `نسخ ${label}`,
    copiedRecord: (label: string) => `تم نسخ ${label}`,
    copyFailed: "تعذّر النسخ. انسخ السجلات يدوياً.",
    copyRowFailed: (label: string) => `تعذّر النسخ. انسخ ${label} يدوياً.`,
  },
} as const;

function HandshakeRowCopy(props: {
  label: string;
  value: string;
  ar: boolean;
}) {
  const text = () => (props.ar ? COPY.ar : COPY.en);
  const { status, copy } = createClipboardCopy(() => props.value);
  return (
    <span class="contents">
      <Button
        aria-label={
          status() === "copied"
            ? text().copiedRecord(props.label)
            : text().copyRecord(props.label)
        }
        class="size-9 justify-self-end text-muted-foreground"
        disabled={status() === "pending"}
        onClick={copy}
        size="icon"
        type="button"
        variant="ghost"
      >
        <Show when={status() === "copied"} fallback={<IconCopy class="size-[18px]" />}>
          <IconCheck class="size-[18px] text-success" />
        </Show>
      </Button>
      <Show when={status() === "failed"}>
        <span class="col-span-full block text-sm text-destructive-text" role="alert">
          {text().copyRowFailed(props.label)}
        </span>
      </Show>
    </span>
  );
}

/** Single-page Handshake records view: plain list, confirmed ticks, and wrong/remove marks on one page. */
export function ConnectHandshakePage(props: ConnectHandshakePageProps) {
  const ar = () => (props.lang ? props.lang === "ar" : isArabic());
  const text = () => (ar() ? COPY.ar : COPY.en);
  const isTld = () => (props.kind ?? (props.name.includes(".") ? "hostname" : "tld")) === "tld";
  const tldLabel = () => `.${props.name.replace(/^\./, "")}`;
  // A failed check never shows ticks or claims a record matched.
  const shownRecords = (): readonly HandshakeConnectRecord[] =>
    props.checkFailed
      ? props.records
          .filter((record) => record.status !== "remove")
          .map(({ status: _ignored, ...record }): HandshakeConnectRecord => record)
      : props.records;
  const hasWrong = () =>
    !props.checkFailed &&
    shownRecords().some((record) => record.status === "mismatch" || record.status === "remove");
  const allMatched = () =>
    !props.checkFailed &&
    shownRecords().length > 0 &&
    shownRecords().every((record) => record.status === "matched");
  const hasStatus = () => shownRecords().some((record) => record.status !== undefined);

  const { status: copyAllStatus, copy: copyAll } = createClipboardCopy(() =>
    formatHandshakeCopyAll(shownRecords()),
  );

  const error = () =>
    props.checkFailed
      ? text().checkFailed
      : hasWrong()
        ? text().wrongLine
        : undefined;

  const line = () =>
    allMatched()
      ? text().savedLine
      : isTld()
        ? text().tldLine(tldLabel())
        : text().hostnameLine(props.name);

  return (
    <SetupShell dir={ar() ? "rtl" : undefined} lang={ar() ? "ar" : undefined} step="addresses">
      <SetupHeading
        backLabel={text().back}
        error={error()}
        line={line()}
        onBack={props.checking ? undefined : props.onBack}
        title={isTld() ? text().tldTitle : text().hostnameTitle}
      />
      <section
        aria-label={text().recordsLabel}
        class={cn(
          "flex flex-col rounded-lg border px-3 py-1",
          hasWrong() ? "border-destructive" : "border-border",
        )}
      >
        <For each={shownRecords()}>
          {(record, index) => {
            const rowLabel = () => (record.at ? `${record.type} ${record.at}` : `${record.type} ${record.value}`);
            const displayValue = () => formatHandshakeDisplayValue(record.value);
            return (
              <div
                class={cn(
                  "grid items-center gap-x-2 py-2.5 sm:gap-x-3",
                  hasStatus()
                    ? "grid-cols-[3.25rem_minmax(0,1fr)_auto_2.25rem] sm:grid-cols-[3.5rem_minmax(0,1fr)_auto_2.25rem]"
                    : "grid-cols-[3.25rem_minmax(0,1fr)_2.25rem] sm:grid-cols-[3.5rem_minmax(0,1fr)_2.25rem]",
                  index() < shownRecords().length - 1 && "border-b border-border-soft",
                )}
              >
                <span class={cn("text-sm leading-5 text-muted-foreground", ar() && "text-right")} dir="ltr">
                  {record.type}
                </span>
                <div
                  class={cn(
                    "min-w-0 font-mono text-[15px] leading-[22px] text-foreground [overflow-wrap:anywhere]",
                    ar() && "text-right",
                  )}
                  dir="ltr"
                >
                  <Show when={record.at}>
                    {(at) => <span class="block text-xs leading-4 text-muted-foreground select-all">{at()}</span>}
                  </Show>
                  <span
                    class={cn("block", displayValue() === record.value && "select-all")}
                    title={displayValue() === record.value ? undefined : record.value}
                  >
                    {displayValue()}
                  </span>
                </div>
                <Show when={hasStatus()}>
                  <Show
                    when={record.status === "matched"}
                    fallback={
                      <Show
                        when={record.status === "mismatch" || record.status === "remove"}
                        fallback={<span aria-hidden="true" />}
                      >
                        <span
                          class="justify-self-end whitespace-nowrap text-end text-sm font-medium leading-5 text-destructive-text"
                          role="status"
                        >
                          {record.status === "remove" ? text().remove : text().doesntMatch}
                        </span>
                      </Show>
                    }
                  >
                    <IconCheckCircle
                      aria-hidden="false"
                      aria-label={text().matches}
                      class="size-5 justify-self-end text-success"
                      role="img"
                    />
                  </Show>
                </Show>
                <Show when={record.status !== "remove"} fallback={<span aria-hidden="true" />}>
                  <HandshakeRowCopy ar={ar()} label={rowLabel()} value={record.value} />
                </Show>
              </div>
            );
          }}
        </For>
      </section>
      <Show when={copyAllStatus() === "failed"}>
        <SetupAlert>{text().copyFailed}</SetupAlert>
      </Show>
      <Show
        when={allMatched()}
        fallback={
          <div class="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
            <Button
              class="w-full sm:w-auto sm:px-7"
              disabled={copyAllStatus() === "pending" || props.checking}
              onClick={copyAll}
              size="lg"
              type="button"
              variant="outline"
            >
              {copyAllStatus() === "copied" ? text().copied : text().copyAll}
            </Button>
            <Show
              when={Boolean(props.onCheck)}
              fallback={
                <Show when={Boolean(props.onContinue)}>
                  <Button
                    class="w-full sm:w-auto sm:px-7"
                    onClick={() => props.onContinue?.()}
                    size="lg"
                    type="button"
                  >
                    {text().continue}
                  </Button>
                </Show>
              }
            >
              <Button
                class="w-full sm:w-auto sm:px-7"
                loading={props.checking}
                onClick={() => props.onCheck?.()}
                size="lg"
                type="button"
              >
                {text().check}
              </Button>
            </Show>
          </div>
        }
      >
        <div class="flex flex-col pt-2 sm:flex-row sm:justify-end">
          <Button
            class="w-full sm:w-auto sm:px-7"
            onClick={() => props.onContinue?.()}
            size="lg"
            type="button"
          >
            {text().continue}
          </Button>
        </div>
      </Show>
    </SetupShell>
  );
}
