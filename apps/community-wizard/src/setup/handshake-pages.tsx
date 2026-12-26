// Handshake records pages for Settings and setup.
// Settings (`HandshakePage`) keeps the A/TLSA card view matching board a21PY.
// Setup (`ConnectHandshakePage`) implements the single records/check page from
// Paper (a1C3M, a1C27, a1CXA, phone a246F): records, green ticks, unconfirmed
// or absent records and wrong/extra records all stay on one page. No tick is
// shown until a DNSSEC-validated public-zone check (QR=1, RA=1, AD=1) observes
// the record.
import { For, Show, createEffect, createSignal } from "solid-js";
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
  /** True when the resolver returned unauthenticated (AD=0) answers. */
  unconfirmed?: boolean;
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
    tldLineBefore: "In your Handshake wallet, replace all records of ",
    tldLineAfter: " with these.",
    hostnameLineBefore: "Add these records where you manage ",
    hostnameLineAfter: ".",
    tldMatchedLine: "Handshake takes a few hours to confirm it.",
    hostnameMatchedLine: "Your records are right.",
    unconfirmedLine: "Not confirmed yet.",
    notFoundLine: "Not found yet.",
    tldWrongLine: "The marked records are wrong. Save the whole list again.",
    hostnameWrongLine: "Correct the marked records.",
    checkFailed: "Couldn’t check right now.",
    recordsLabel: "Handshake records",
    matches: "Matches",
    notFound: "Not found yet",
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
    tldLineBefore: "في محفظة Handshake، استبدل جميع سجلات ",
    tldLineAfter: " بهذه السجلات.",
    hostnameLineBefore: "أضف هذه السجلات حيث تدير ",
    hostnameLineAfter: ".",
    tldMatchedLine: "يستغرق Handshake بضع ساعات لتأكيد ذلك.",
    hostnameMatchedLine: "سجلاتك صحيحة.",
    unconfirmedLine: "لم يُؤكَّد بعد.",
    notFoundLine: "غير موجود بعد.",
    tldWrongLine: "السجلات المحدّدة غير صحيحة. احفظ القائمة كاملة مرة أخرى.",
    hostnameWrongLine: "صحّح السجلات المحدّدة.",
    checkFailed: "تعذّر التحقّق الآن.",
    recordsLabel: "سجلات Handshake",
    matches: "مطابق",
    notFound: "غير موجود بعد",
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

/** Keep DOM order aligned with visual order across the 640px (`sm`) breakpoint
 * so Tab order matches top-to-bottom on phones and start-to-end on desktop. */
function createIsWide() {
  const initial =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 640px)").matches
      : false;
  const [wide, setWide] = createSignal(initial);
  createEffect(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function",
    (supported) => {
      if (!supported) return;
      const mql = window.matchMedia("(min-width: 640px)");
      const sync = () => setWide(mql.matches);
      sync();
      mql.addEventListener("change", sync);
      window.addEventListener("resize", sync);
      return () => {
        mql.removeEventListener("change", sync);
        window.removeEventListener("resize", sync);
      };
    },
  );
  return wide;
}

function HandshakeRowCopy(props: {
  label: string;
  value: string;
  ar: boolean;
  onFailed: () => void;
}) {
  const text = () => (props.ar ? COPY.ar : COPY.en);
  const { status, copy } = createClipboardCopy(() => props.value, props.onFailed);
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
        lang={props.ar ? "ar" : undefined}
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
        <span
          class="col-span-full block text-sm text-destructive-text"
          lang={props.ar ? "ar" : undefined}
          role="alert"
        >
          {text().copyRowFailed(props.label)}
        </span>
      </Show>
    </span>
  );
}

/** Single-page Handshake records view: plain list, confirmed ticks, calm
 * unconfirmed/not-found states, and wrong/remove marks on one page. */
export function ConnectHandshakePage(props: ConnectHandshakePageProps) {
  const ar = () => (props.lang ? props.lang === "ar" : isArabic());
  const arLang = () => (ar() ? "ar" : undefined);
  const text = () => (ar() ? COPY.ar : COPY.en);
  const isTld = () => (props.kind ?? (props.name.includes(".") ? "hostname" : "tld")) === "tld";
  const tldLabel = () => `.${props.name.replace(/^\./, "")}`;
  const isWide = createIsWide();

  const [expandAll, setExpandAll] = createSignal(false);
  const [expandedValues, setExpandedValues] = createSignal<ReadonlySet<string>>(new Set());
  const expandValue = (value: string) =>
    setExpandedValues((prev) => (prev.has(value) ? prev : new Set([...prev, value])));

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
  const hasNotFound = () =>
    !props.checkFailed &&
    !hasWrong() &&
    shownRecords().some((record) => record.status === "not-found");
  const isUnconfirmed = () =>
    !props.checkFailed &&
    !hasWrong() &&
    !hasNotFound() &&
    (Boolean(props.unconfirmed) || shownRecords().some((record) => record.status === "unconfirmed"));
  const allMatched = () =>
    !props.checkFailed &&
    !hasWrong() &&
    !hasNotFound() &&
    !isUnconfirmed() &&
    shownRecords().length > 0 &&
    shownRecords().every((record) => record.status === "matched");
  const hasRowStatus = () =>
    shownRecords().some(
      (record) =>
        record.status === "matched" ||
        record.status === "not-found" ||
        record.status === "mismatch" ||
        record.status === "remove",
    );

  const { status: copyAllStatus, copy: copyAll } = createClipboardCopy(
    () => formatHandshakeCopyAll(shownRecords()),
    () => setExpandAll(true),
  );

  let continueBtn: HTMLElement | undefined;
  let checkBtn: HTMLElement | undefined;
  let checkTriggered = false;
  let prevMatched = allMatched();
  let prevChecking = Boolean(props.checking);

  const handleCheck = () => {
    checkTriggered = true;
    props.onCheck?.();
  };

  createEffect(
    () => ({ matched: allMatched(), checking: Boolean(props.checking) }),
    ({ matched, checking }) => {
      const becameMatched = !prevMatched && matched;
      const finishedCheck = prevChecking && !checking;
      prevMatched = matched;
      prevChecking = checking;
      if (becameMatched) {
        checkTriggered = false;
        const focusMatched = () => {
          if (continueBtn?.isConnected) {
            continueBtn.focus();
            return;
          }
          const heading = document.querySelector<HTMLElement>("main h1");
          if (heading?.isConnected) {
            heading.tabIndex = -1;
            heading.focus();
          }
        };
        if (continueBtn?.isConnected) focusMatched();
        else queueMicrotask(focusMatched);
      } else if (finishedCheck && checkTriggered) {
        checkTriggered = false;
        queueMicrotask(() => {
          if (
            checkBtn?.isConnected &&
            (!document.activeElement || document.activeElement === document.body)
          ) {
            checkBtn.focus();
          }
        });
      }
    },
  );

  const error = () =>
    props.checkFailed
      ? text().checkFailed
      : hasWrong()
        ? isTld()
          ? text().tldWrongLine
          : text().hostnameWrongLine
        : undefined;

  const line = () => {
    if (allMatched()) {
      return isTld() ? text().tldMatchedLine : text().hostnameMatchedLine;
    }
    if (isUnconfirmed()) return text().unconfirmedLine;
    if (hasNotFound()) return text().notFoundLine;
    return isTld()
      ? { before: text().tldLineBefore, ltrName: tldLabel(), after: text().tldLineAfter }
      : { before: text().hostnameLineBefore, ltrName: props.name, after: text().hostnameLineAfter };
  };

  const renderCopyAllButton = () => (
    <Button
      class="w-full sm:w-auto sm:px-7"
      disabled={copyAllStatus() === "pending" || props.checking}
      lang={arLang()}
      onClick={copyAll}
      size="lg"
      type="button"
      variant="outline"
    >
      {copyAllStatus() === "copied" ? text().copied : text().copyAll}
    </Button>
  );

  const renderPrimaryButton = () => (
    <Show
      when={Boolean(props.onCheck)}
      fallback={
        <Show when={Boolean(props.onContinue)}>
          <Button
            class="w-full sm:w-auto sm:px-7"
            lang={arLang()}
            onClick={() => props.onContinue?.()}
            ref={(el: HTMLElement) => {
              continueBtn = el;
            }}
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
        lang={arLang()}
        loading={props.checking}
        onClick={handleCheck}
        ref={(el: HTMLElement) => {
          checkBtn = el;
        }}
        size="lg"
        type="button"
      >
        {text().check}
      </Button>
    </Show>
  );

  return (
    <SetupShell dir={ar() ? "rtl" : undefined} step="addresses">
      <SetupHeading
        backLabel={text().back}
        error={error()}
        lang={arLang()}
        line={line()}
        onBack={props.checking ? undefined : props.onBack}
        statusLine
        title={isTld() ? text().tldTitle : text().hostnameTitle}
      />
      <section
        aria-label={text().recordsLabel}
        class={cn(
          "flex flex-col rounded-lg border px-3 py-1",
          hasWrong() ? "border-destructive" : "border-border",
        )}
        lang={arLang()}
      >
        <For each={shownRecords()}>
          {(record, index) => {
            const rowLabel = () => (record.at ? `${record.type} ${record.at}` : `${record.type} ${record.value}`);
            const expanded = () => expandAll() || expandedValues().has(record.value);
            const displayValue = () => (expanded() ? record.value : formatHandshakeDisplayValue(record.value));
            return (
              <div
                class={cn(
                  "grid items-center gap-x-2 py-2.5 sm:gap-x-3",
                  hasRowStatus()
                    ? "grid-cols-[3.25rem_minmax(0,1fr)_auto_2.25rem] sm:grid-cols-[3.5rem_minmax(0,1fr)_auto_2.25rem]"
                    : "grid-cols-[3.25rem_minmax(0,1fr)_2.25rem] sm:grid-cols-[3.5rem_minmax(0,1fr)_2.25rem]",
                  index() < shownRecords().length - 1 && "border-b border-border-soft",
                )}
              >
                <span
                  class={cn("text-sm leading-5 text-muted-foreground", ar() && "text-right")}
                  dir="ltr"
                  lang={ar() ? "en" : undefined}
                >
                  {record.type}
                </span>
                <div
                  class={cn(
                    "min-w-0 font-mono text-[15px] leading-[22px] text-foreground [overflow-wrap:anywhere]",
                    ar() && "text-right",
                  )}
                  dir="ltr"
                  lang={ar() ? "en" : undefined}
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
                <Show when={hasRowStatus()}>
                  <Show
                    when={record.status === "matched"}
                    fallback={
                      <Show
                        when={
                          record.status === "not-found" ||
                          record.status === "mismatch" ||
                          record.status === "remove"
                        }
                        fallback={<span aria-hidden="true" />}
                      >
                        <span
                          class={cn(
                            "justify-self-end whitespace-nowrap text-end text-sm font-medium leading-5",
                            record.status === "not-found" ? "text-warning" : "text-destructive-text",
                          )}
                          lang={arLang()}
                        >
                          {record.status === "remove"
                            ? text().remove
                            : record.status === "not-found"
                              ? text().notFound
                              : text().doesntMatch}
                        </span>
                      </Show>
                    }
                  >
                    <IconCheckCircle
                      aria-hidden="false"
                      aria-label={text().matches}
                      class="size-5 justify-self-end text-success"
                      lang={arLang()}
                      role="img"
                    />
                  </Show>
                </Show>
                <Show when={record.status !== "remove"} fallback={<span aria-hidden="true" />}>
                  <HandshakeRowCopy
                    ar={ar()}
                    label={rowLabel()}
                    onFailed={() => expandValue(record.value)}
                    value={record.value}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </section>
      <Show when={copyAllStatus() === "failed"}>
        <div lang={arLang()}>
          <SetupAlert>{text().copyFailed}</SetupAlert>
        </div>
      </Show>
      <Show
        when={allMatched()}
        fallback={
          <div class="flex flex-col gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
            <Show
              when={isWide()}
              fallback={
                <>
                  {renderPrimaryButton()}
                  {renderCopyAllButton()}
                </>
              }
            >
              <>
                {renderCopyAllButton()}
                {renderPrimaryButton()}
              </>
            </Show>
          </div>
        }
      >
        <div class="flex flex-col pt-2 sm:flex-row sm:justify-end">
          <Button
            class="w-full sm:w-auto sm:px-7"
            lang={arLang()}
            onClick={() => props.onContinue?.()}
            ref={(el: HTMLElement) => {
              continueBtn = el;
            }}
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
