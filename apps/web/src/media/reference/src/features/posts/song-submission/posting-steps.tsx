/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { For, Match, Switch } from "solid-js";

import { IconCheck, IconClock, Spinner, Type, cn } from "../../../../../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, type LocaleCode } from "../../../../../../live-status-locale.ts";
import type { PostingStep } from "../../../../../../api-contract.ts";
import type { MessageCatalog } from "../../../../../../locale.ts";
import { StatusGlyph } from "../../../../../../ui/error-state.tsx";

// Paper Flows/Posts/Song steps (a2JJ3-0). The list has the look of setup's.
const en = {
  posting: "Posting your song",
  postingVideo: "Posting your video",
  // The steps of a song. Saving and registering run side by side.
  checking: "Checking for uniqueness",
  saving: "Saving to Filebase (IPFS)",
  registering: "Registering",
  publishing: "Publishing",
  timing: "Generating karaoke timing",
  converting: "Converting",
  // The one line under the heading.
  leave: "You can leave this page.",
  notReady: "Your new community is almost ready.",
  fees: "Waiting for lower fees.",
  funds: "Waiting for funds to post.",
  storage: "Waiting for storage.",
  posted: "Posted",
  view: "View song",
  viewVideo: "View video",
  anotherVideo: "Post another video",
  home: "Home",
  song: "Song",
  video: "Video",
  close: "Close song status",
  closeVideo: "Close video status",
  unreachable: "Can’t reach the server. Still trying.",
  checkingUpload: "Still checking your song.",
  done: "Done",
  todo: "Not started",
  current: "In progress",
  waiting: "Waiting",
  unavailable: "Unavailable",
  failed: "Failed",
  stopped: "Stopped",
  slower: "This is taking longer than usual.",
  karaoke: "Karaoke is still being made.",
} as const;
type Key = keyof typeof en;
const ar: MessageCatalog<Key> = {
  posting: "جارٍ نشر أغنيتك",
  postingVideo: "جارٍ نشر الفيديو",
  checking: "التحقق من عدم التكرار",
  saving: "الحفظ في Filebase (IPFS)",
  registering: "التسجيل",
  publishing: "النشر",
  timing: "إنشاء توقيت الكاريوكي",
  converting: "التحويل",
  leave: "يمكنك مغادرة هذه الصفحة.",
  notReady: "مجتمعك الجديد جاهز تقريبًا.",
  fees: "بانتظار رسوم أقل.",
  funds: "بانتظار توفّر رصيد للنشر.",
  storage: "بانتظار توفّر مساحة للتخزين.",
  posted: "تم النشر",
  view: "عرض الأغنية",
  viewVideo: "عرض الفيديو",
  anotherVideo: "نشر فيديو آخر",
  home: "الرئيسية",
  song: "أغنية",
  video: "فيديو",
  close: "إغلاق حالة الأغنية",
  closeVideo: "إغلاق حالة الفيديو",
  unreachable: "تعذّر الاتصال بالخادم. ما زلنا نحاول.",
  checkingUpload: "ما زلنا نتحقق من أغنيتك.",
  done: "اكتملت",
  todo: "لم تبدأ",
  current: "قيد التنفيذ",
  waiting: "بانتظار المتابعة",
  unavailable: "غير متاح",
  failed: "تعذّر الإكمال",
  stopped: "توقّفت",
  slower: "يستغرق هذا وقتًا أطول من المعتاد.",
  karaoke: "ما زال الكاريوكي قيد الإعداد.",
};
export const postingWords = (locale: LocaleCode = liveStatusLocale()): MessageCatalog<Key> =>
  locale === "ar" ? ar : en;

export interface PostingReport {
  readonly steps: readonly PostingStep[];
  readonly observedAt?: number;
  readonly reason?: string | null;
  readonly video?: boolean;
  readonly slow?: boolean;
  readonly locale?: LocaleCode;
}

function waitReason(report: PostingReport) {
  const words = postingWords(report.locale);
  switch (report.reason) {
    case "publication_fee_exceeds_cap": return words.fees;
    case "publication_publisher_balance_low": return words.funds;
    case "community_registration_confirming": return words.notReady;
    case "publication_upload_unclear": return words.checkingUpload;
    case "media_waiting_for_storage": return words.storage;
  }
}

export function postingSummary(report: PostingReport) {
  const first = report.steps.find(step => step.state === "current");
  return waitReason(report) ?? (first && postingWords(report.locale)[first.key]);
}

function postingLine(report: PostingReport) {
  const words = postingWords(report.locale);
  if (report.slow) return words.unreachable;
  const wait = waitReason(report);
  if (wait) return wait;
  // Twice the longest observed duration for each step, in seconds.
  const limits = { checking: 66, saving: report.video ? 50 : 42, registering: 84,
    publishing: report.video ? 18 : 48, timing: 5, converting: 15 };
  const late = report.steps.some(step => step.state === "current" && step.startedAt !== null &&
    (report.observedAt ?? 0) - step.startedAt >= limits[step.key] * 1000);
  return late ? words.slower : words.leave;
}

/** A post on its way: a mark, a heading, one line, and the steps the server
 * reports. On a phone the list hangs below the middle, so that the mark stands
 * where it stands without a list. */
export function PostingSteps(props: PostingReport): JSX.Element {
  const words = () => postingWords(props.locale);
  return (
    <div
      aria-busy={props.steps.some(step => step.state === "current") ? "true" : undefined}
      class="mx-auto grid w-full max-w-[400px] grid-rows-[minmax(0,1fr)_auto_minmax(min-content,1fr)] self-stretch px-2 md:grid-rows-[0fr_auto_auto]"
      {...liveStatusLocaleAttrs(props.locale ?? liveStatusLocale())}
    >
      <div class="row-start-2 flex flex-col items-center gap-4 text-center" role="status">
        <StatusGlyph kind="waiting" size="page" />
        <div class="flex flex-col items-center gap-1">
          <Type as="h2" variant="h3">{props.video ? words().postingVideo : words().posting}</Type>
          <Type class="text-muted-foreground" variant="body">{postingLine(props)}</Type>
        </div>
      </div>
      <ol class="row-start-3 mt-6 flex w-full flex-col gap-3.5 self-start rounded-xl border border-border px-6 py-5 [@media(max-height:760px)]:mt-4 [@media(max-height:760px)]:gap-1.5 [@media(max-height:760px)]:py-2">
        <For each={props.steps}>
          {(step) => (
            <li
              aria-current={["current", "waiting"].includes(step.state) ? "step" : undefined}
              class={cn(
                "flex items-center gap-3 text-[15px] leading-[22px]",
                ["done", "todo"].includes(step.state) && "text-muted-foreground",
              )}
              data-step-state={step.state}
            >
              <span aria-hidden="true" class="flex size-[18px] shrink-0 items-center justify-center">
                <Switch fallback={<span class="size-2 rounded-full border-2 border-border" />}>
                  <Match when={step.state === "done"}>
                    <IconCheck class="size-[18px] text-success" />
                  </Match>
                  <Match when={step.state === "current"}>
                    <Spinner class="size-[18px] text-primary" decorative />
                  </Match>
                  <Match when={step.state === "waiting"}>
                    <IconClock class="size-[18px] text-muted-foreground" />
                  </Match>
                </Switch>
              </span>
              <span class="flex-1">{words()[step.key]}</span>
              <span class="sr-only">{`, ${words()[step.state]}`}</span>
            </li>
          )}
        </For>
      </ol>
    </div>
  );
}
