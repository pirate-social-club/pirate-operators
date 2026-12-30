// The signed-in member's own list: a prize to claim, a reviewed dance, replies
// and comments, a video that could not be posted
// and, for the operator, work of the site that keeps failing.
import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { formatUnits } from "viem";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../api-contract.ts";
import { buttonVariants } from "../design-system.ts";
import { FailedRecording } from "./failed-recording.tsx";
import { liveStatusLocale } from "../live-status-locale.ts";
import type { LocaleCode, MessageCatalog } from "../locale.ts";
import {
  NotificationsContent,
  type NotificationResult,
  type NotificationsView,
} from "../shell/notifications-content.tsx";
import { compactRelativeTime } from "../shell/reference/relative-time.ts";
import { danceUrl } from "../shell/routing.ts";
import { POST_ROOM_LOW } from "../../../../packages/community-media/room.ts";
import { CommunityRequestError, get } from "./api.ts";
import { isAccountRestricted, restrictedVideoFailedText } from "./account-restricted.ts";
import { firstWeekNoticeRow } from "./first-week-notices.ts";
import { publicService } from "./member-service.ts";
import { matchesNotificationViewer, notificationMark as mark, rememberNotifications, unseenNotifications } from "./notifications-seen.ts";
import { sameValues } from "./same-values.ts";
import { recheckSessionOn401 } from "./session-recheck.ts";

/** For the operator only. */
const jobNamesEn = {
  authority: "Reading the community from the chain",
  drawing: "The prize drawing",
  lost_posts: "Finishing posts",
  song_manifests: "Recovering songs",
  media: "Finishing videos",
  posts: "Finishing posts",
  live_posts: "Saving live videos",
  replay_cleanup: "Cleaning up storage",
  upload_cleanup: "Cleaning up storage",
  sign_in_cleanup: "Cleaning up storage",
  practice_cleanup: "Removing old practice history",
  study_history: "Removing old Study history",
  study: "Study",
  karaoke: "Karaoke timing",
  leaderboard: "Counting streaks",
  rewards: "Checking prize payments",
} as const satisfies Partial<Record<MaintenanceJob, string>>;
type JobNameKey = keyof typeof jobNamesEn;
const jobNamesAr: MessageCatalog<JobNameKey> = {
  authority: "قراءة المجتمع من السلسلة",
  drawing: "سحب الجوائز",
  lost_posts: "إنهاء المنشورات",
  song_manifests: "استعادة الأغاني",
  media: "إنهاء مقاطع الفيديو",
  posts: "إنهاء المنشورات",
  live_posts: "حفظ مقاطع البث المباشر",
  replay_cleanup: "تنظيف التخزين",
  upload_cleanup: "تنظيف التخزين",
  sign_in_cleanup: "تنظيف التخزين",
  practice_cleanup: "مسح سجل التمرين القديم",
  study_history: "مسح سجل التعلّم القديم",
  study: "التعلّم",
  karaoke: "توقيت الكاريوكي",
  leaderboard: "احتساب الأيام المتتالية",
  rewards: "التحقّق من مدفوعات الجوائز",
};
const jobNames: Record<LocaleCode, Partial<Record<MaintenanceJob, string>>> = {
  en: jobNamesEn,
  ar: jobNamesAr,
};

/** Short words for the site's known job failure codes; unknown codes stay as sent. */
const jobReasonsEn = {
  practice_cleanup_unfinished_take_incomplete:
    "An unfinished take is missing its ticket or song.",
  practice_cleanup_unfinished_history_retention_unconfigured:
    "The history retention setting is missing.",
  practice_cleanup_unfinished_closure_reverted:
    "Closing an unfinished take was refused on chain.",
  practice_cleanup_unfinished_unknown:
    "An unfinished take couldn’t be finished.",
  history_retention_unconfigured:
    "The history retention setting is missing.",
  community_authority_unavailable:
    "Couldn’t reach the chain.",
  community_configuration_changed:
    "The community configuration changed.",
  media_capacity_full:
    "The server’s disk is full.",
  backup_copy_overdue:
    "The backup is overdue.",
  live_storage_not_ready:
    "Live storage isn’t ready.",
} as const;
type JobReasonKey = keyof typeof jobReasonsEn;
const jobReasonsAr: MessageCatalog<JobReasonKey> = {
  practice_cleanup_unfinished_take_incomplete:
    "محاولة غير مكتملة تفتقد تذكرتها أو أغنيتها.",
  practice_cleanup_unfinished_history_retention_unconfigured:
    "مدة الاحتفاظ بالسجل غير مضبوطة.",
  practice_cleanup_unfinished_closure_reverted:
    "رُفض إغلاق محاولة غير مكتملة على السلسلة.",
  practice_cleanup_unfinished_unknown:
    "تعذّر إنهاء محاولة غير مكتملة.",
  history_retention_unconfigured:
    "مدة الاحتفاظ بالسجل غير مضبوطة.",
  community_authority_unavailable:
    "تعذّر الوصول إلى السلسلة.",
  community_configuration_changed:
    "تغيّر إعداد المجتمع.",
  media_capacity_full:
    "قرص الخادم ممتلئ.",
  backup_copy_overdue:
    "النسخة الاحتياطية متأخرة.",
  live_storage_not_ready:
    "تخزين البث غير جاهز.",
};
const jobReasons: Record<LocaleCode, MessageCatalog<JobReasonKey>> = {
  en: jobReasonsEn,
  ar: jobReasonsAr,
};

const feminineJobsAr = new Set<MaintenanceJob>(["authority", "song_manifests"]);

const siteJobNotice = (locale: LocaleCode, job: MaintenanceJob, reason?: string) => {
  const known =
    reason && Object.hasOwn(jobReasons[locale], reason)
      ? jobReasons[locale][reason as JobReasonKey]
      : undefined;
  if (locale === "ar") {
    const name = jobNames.ar[job] ?? "العمل في الخلفية";
    const verb = feminineJobsAr.has(job) ? "لا تعمل" : "لا يعمل";
    const detail = reason ? ` ${known ?? `السبب: ${reason}.`}` : "";
    return `${name} ${verb}. يواصل الموقع المحاولة.${detail}`;
  }
  const name = jobNames.en[job] ?? "Background work";
  const detail = reason ? ` ${known ?? `Reason: ${reason}.`}` : "";
  return `${name} isn’t working. The site keeps trying.${detail}`;
};

/** Not on every return to the tab. */
const READ_AGAIN_AFTER_MS = 60_000;
/** While this page stays open. */
const REFRESH_EVERY_MS = 5 * 60_000;

/** What the author can do about a video that could not be posted. */
const videoAdvice = (reason?: string) => {
  switch (reason) {
    case "media_video_too_short":
    case "media_source_too_short":
      return "It was shorter than your part of the song. Post a longer one.";
    case "media_video_invalid":
      return "Post an MP4 or MOV video.";
    case "song_withdrawn":
      return "This song is no longer available.";
    default:
      return "";
  }
};

const postRoomLowGiB = POST_ROOM_LOW / 1024 ** 3;
/** Operator notices for posting, speech, .eth renewal, backup copies and live disk stops. */
const ownerNotices = {
  en: {
    post_room_low:
      `Less than ${postRoomLowGiB} GiB is left for new posts. Free some disk space or use a larger disk before posting stops.`,
    posting_funds_low: (account?: string) =>
      account
        ? `The posting account is low on ETH. Add ETH to ${account}. Waiting posts go on by themselves.`
        : "The posting account is low on ETH. Add ETH to it. Waiting posts go on by themselves.",
    speech_refused:
      "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing.",
    ens_page:
      "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it.",
    backup_copy:
      "No backup for two days. Ask your server operator.",
    backup_copy_unreadable:
      "Couldn’t check the last backup. Ask your server operator.",
    live_disk_full:
      "Nobody can pay for a live because the live storage writer’s disk is full; free disk space on its server.",
    song_removal_unfinished:
      "A withdrawn song is gone from this site, but its files are not yet removed from storage. The site is still trying.",
    song_removal_impossible:
      "A withdrawn song’s files cannot be removed from storage. Ask your server operator.",
  },
  ar: {
    post_room_low:
      `بقي أقل من ${postRoomLowGiB} GiB للمنشورات الجديدة. أفرغ مساحة على القرص أو استخدم قرصًا أكبر قبل أن يتوقّف النشر.`,
    posting_funds_low: (account?: string) =>
      account
        ? `رصيد ETH في حساب النشر منخفض. أضف ETH إلى ${account}. تُستكمل المنشورات المنتظرة تلقائيًا.`
        : "رصيد ETH في حساب النشر منخفض. أضف ETH إليه. تُستكمل المنشورات المنتظرة تلقائيًا.",
    speech_refused:
      "رُفضت خدمة الكلام؛ تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، واطلب من مشغّل الخادم استبدال المفتاح إذا لزم الأمر.",
    ens_page:
      "لم تُجدَّد صفحتك على .eth منذ يومين وستتوقّف عن الفتح إذا استمر ذلك؛ اطلب من مشغّل الخادم إصلاحها.",
    backup_copy:
      "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم.",
    backup_copy_unreadable:
      "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم.",
    live_disk_full:
      "لا يمكن لأحد الدفع لبث مباشر لأن قرص كاتب تخزين البث ممتلئ؛ أفرغ مساحة على الخادم.",
    song_removal_unfinished:
      "أُزيلت أغنية مسحوبة من هذا الموقع، لكن ملفاتها لم تُحذف من التخزين بعد. لا يزال الموقع يحاول.",
    song_removal_impossible:
      "لا يمكن حذف ملفات أغنية مسحوبة من التخزين. اسأل مشغّل الخادم.",
  },
} as const;

const copyWords = {
  en: { copy: "Copy address", copied: "Copied", failed: "Couldn’t copy" },
  ar: { copy: "انسخ العنوان", copied: "تم النسخ", failed: "تعذّر النسخ" },
} as const;

function CopyAddress(props: { address: string; describedBy: string; locale: LocaleCode }) {
  const [state, setState] = createSignal<"copy" | "copied" | "failed">("copy", { ownedWrite: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { if (timer) clearTimeout(timer); });
  const copy = async () => {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText) throw new Error("clipboard_unavailable");
      await clipboard.writeText(props.address);
      setState("copied");
    } catch {
      setState("failed");
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => setState("copy"), 2_000);
  };
  return (
    <div class="ms-13 pb-3" aria-live="polite">
      <button
        type="button"
        aria-describedby={props.describedBy}
        class={buttonVariants({ variant: "secondary" })}
        onClick={() => void copy()}
      >
        {copyWords[props.locale][state()]}
      </button>
    </div>
  );
}

const commentNotices = {
  en: {
    comment_reply: (count: number) => count === 1 ? "Someone replied to your comment" : `${count} replies to your comment`,
    song_comment: (count: number) => count === 1 ? "Someone commented on your song" : `${count} comments on your song`,
  },
  ar: {
    comment_reply: (count: number) => count === 1 ? "هناك رد على تعليقك" : `الردود على تعليقك: ${count}`,
    song_comment: (count: number) => count === 1 ? "هناك تعليق على أغنيتك" : `التعليقات على أغنيتك: ${count}`,
  },
} as const;

interface NotificationsProps {
  communityId: string;
  authorId: string;
  csrf?: () => string;
  mediaAccount?: () => string | undefined;
  refreshMediaAccount?: () => Promise<void>;
  /** Opens a dance page in place. Without it the row is an ordinary link. */
  openDance?: (href: string) => void;
  /** Override for tests; defaults to whether this page is served at a named .eth address. */
  namedPage?: boolean;
}

export function LiveNotifications(props: NotificationsProps) {
  // Rows, in-flight reads and pending seen marks all belong to one viewer.
  const viewer = createMemo(() => {
    const { communityId, authorId } = props;
    return communityId && authorId ? { communityId, authorId } : null;
  }, { equals: (before, after) => sameValues(before, after) });
  return <Show when={viewer()} keyed>
    {(account) => notificationList(props, account)}
  </Show>;
}

function notificationList(props: NotificationsProps, { communityId, authorId }: NotificationsProps) {
  const isCurrent = () => props.communityId === communityId && props.authorId === authorId;
  const locale = liveStatusLocale();
  const notices = ownerNotices[locale];
  const [view, setView] = createSignal<NotificationsView & { retryUntil?: number }>(
    { status: "loading" }, { ownedWrite: true },
  );
  let current = 0;
  let active: AbortController | undefined;
  let disposed = false;
  let readAt = -Infinity;
  let pending: readonly CommunityNotification[] | undefined;
  let latestItemsJson: string | undefined;
  const acknowledge = () => {
    if (disposed || !pending || !isCurrent() || document.visibilityState === "hidden") return;
    rememberNotifications(communityId, authorId, pending);
    pending = undefined;
  };
  const namedPage = props.namedPage ?? Boolean(publicService);
  const copyAction = (address: string, describedBy: string) => () => (
    <CopyAddress address={address} describedBy={describedBy} locale={locale} />
  );
  const row = (item: CommunityNotification, unread: boolean): NotificationResult | null => {
    const shared = {
      id: mark(item),
      age: compactRelativeTime(new Date(item.at).toISOString()) ?? "",
      unread,
    };
    const firstWeek = firstWeekNoticeRow(item, shared, liveStatusLocale(), { namedPage, copyAction });
    if (firstWeek) return firstWeek;
    if (item.kind === "claim_ready")
      return {
        ...shared,
        tone: "won",
        text: `You won ${formatUnits(BigInt(item.amountAtomic), item.tokenDecimals)} test USDm`,
        // Never /wallet?claim=, which claims as it loads.
        href: "/wallet",
      };
    if (item.kind === "comment_reply" || item.kind === "song_comment")
      return {
        ...shared,
        tone: "neutral",
        text: commentNotices[locale][item.kind](item.count),
        href: `/#song-${item.postId}`,
      };
    if (item.kind === "site_job_failing" && item.job === "media_space" && item.reason === "post_room_low")
      return { ...shared, tone: "problem", text: notices.post_room_low };
    if (item.kind === "site_job_failing" && item.job === "media_space")
      return { ...shared, tone: "problem", text: "The server’s disk is nearly full or can’t be read, so new videos and songs have to wait. The space that is left is kept for the next upgrade. Free some disk space or use a larger disk." };
    if (item.kind === "site_job_failing" && item.job === "ens_page")
      return { ...shared, tone: "problem", text: notices.ens_page };
    if (item.kind === "site_job_failing" && item.job === "backup_copy" && item.reason === "backup_copy_unreadable")
      return { ...shared, tone: "problem", text: notices.backup_copy_unreadable };
    if (item.kind === "site_job_failing" && item.job === "backup_copy")
      return { ...shared, tone: "problem", text: notices.backup_copy };
    if (item.kind === "site_job_failing" && item.job === "live_storage" && item.reason === "live_disk_full")
      return { ...shared, tone: "problem", text: notices.live_disk_full };
    if (item.kind === "site_job_failing" && item.job === "live_storage")
      return { ...shared, tone: "problem", text: "Storage for a live isn’t ready, so nobody can pay for one. Check the storage writer on the server." };
    if (item.kind === "site_job_failing")
      return { ...shared, tone: "problem", text: siteJobNotice(locale, item.job, item.reason) };
    if (item.kind === "posting_funds_low")
      return {
        ...shared,
        tone: "problem",
        text: notices.posting_funds_low(item.account),
        ...(item.account ? { action: copyAction(item.account, shared.id) } : {}),
      };
    if (item.kind === "speech_refused")
      return { ...shared, tone: "problem", text: notices.speech_refused };
    if (item.kind === "removal_unfinished")
      return {
        ...shared,
        tone: "problem",
        text: "A removed video is gone from this site, but not yet from storage or the public record. The site keeps trying.",
      };
    if (item.kind === "song_removal_unfinished")
      return { ...shared, tone: "problem", text: notices.song_removal_unfinished };
    if (item.kind === "song_removal_impossible")
      return { ...shared, tone: "problem", text: notices.song_removal_impossible };
    if (item.kind === "dances_waiting" || item.kind === "dances_waiting_at_site") {
      const atSite = namedPage || item.kind === "dances_waiting_at_site";
      const days = Math.floor((item.firstEndsAt - Date.now()) / 86_400_000);
      if (locale === "ar") {
        const leftAr = days > 1 ? `خلال ${days} أيام` : days === 1 ? "خلال يوم واحد" : "اليوم";
        const baseAr = item.count === 1
          ? `رقصة واحدة بانتظار المراجعة. تنتهي ${leftAr}.`
          : `${item.count} رقصات بانتظار المراجعة. تنتهي الأولى ${leftAr}.`;
        return {
          ...shared,
          tone: "neutral",
          text: atSite ? `${baseAr} افتح الموقع على جهاز الكمبيوتر.` : baseAr,
          ...(atSite ? {} : { href: danceUrl(new URL(location.href), communityId, { kind: "queue" }).href }),
        };
      }
      const left = days > 1 ? `in ${days} days` : days === 1 ? "in 1 day" : "today";
      const base = item.count === 1
        ? `1 dance to review. It expires ${left}.`
        : `${item.count} dances to review. The first expires ${left}.`;
      return {
        ...shared,
        tone: "neutral",
        text: atSite ? `${base} Open the site at your computer.` : base,
        ...(atSite ? {} : { href: danceUrl(new URL(location.href), communityId, { kind: "queue" }).href }),
      };
    }
    if (item.kind === "video_failed") {
      const until = item.retryUntil;
      const message = item.reason === "media_account_inactive"
        ? restrictedVideoFailedText()
        : locale === "ar" ? "تعذّر نشر الفيديو." : "Your video couldn’t be posted.";
      if (!until || until <= Date.now() || !/^[a-f0-9-]{36}$/.test(item.id)) {
        const advice = locale === "ar" ? "هذا التسجيل غير متاح."
          : [videoAdvice(item.reason), "This recording is unavailable."].filter(Boolean).join(" ");
        return { ...shared, tone: "problem", text: message + " " + advice };
      }
      const shortDate = (date: Date) => date.toLocaleDateString(locale, { month: "short", day: "numeric" });
      const day = shortDate(new Date(until));
      const uploaded = item.uploadedAt && new Date(item.uploadedAt);
      const label = locale === "ar" ? "رُفع في" : "Uploaded";
      const recording = item.songTitle || "#" + item.id.slice(0, 8);
      const choice = uploaded
        ? ` ${recording} · ${label} ${shortDate(uploaded)} ${uploaded.toLocaleTimeString(locale)}.`
        : "";
      const offer = locale === "ar" ? ` يمكنك المحاولة مجددًا حتى ${day}.` : ` Try again until ${day}.`;
      return {
        ...shared,
        tone: "problem",
        get text() { return message + choice + (isAccountRestricted() ? "" : offer); },
        action: () => <FailedRecording communityId={communityId} authorId={authorId} id={item.id} until={until} locale={locale}
          account={props.mediaAccount} csrf={props.csrf} refreshAccount={props.refreshMediaAccount} />,
      };
    }
    if (item.kind === "dance_reviewed") {
      const passed = item.verdict === "pass",
        href = danceUrl(new URL(location.href), communityId, { kind: "result", reviewId: item.id }).href,
        open = props.openDance;
      return {
        ...shared,
        tone: passed ? "passed" : "not-passed",
        text: passed ? "Your dance passed" : "Your dance didn't pass",
        href,
        onOpen: open && (() => open(href)),
      };
    }
    return null;
  };
  const load = async (quiet = false, seen = true) => {
    const mine = ++current;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    readAt = Date.now();
    if (!quiet) {
      pending = undefined;
      latestItemsJson = undefined;
      setView({ status: "loading" });
    }
    try {
      const list = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: controller.signal,
      });
      if (disposed || mine !== current || controller.signal.aborted || !isCurrent()) return;
      if (!matchesNotificationViewer(list, communityId, authorId)) {
        pending = undefined;
        latestItemsJson = undefined;
        setView({ status: "failed", onRetry: () => void load() });
        return;
      }
      const { items } = list;
      const visible = seen && document.visibilityState !== "hidden";
      const json = JSON.stringify(items);
      if (quiet && view().status === "ready" && json === latestItemsJson) {
        if (visible) acknowledge();
        return;
      }
      const fresh = unseenNotifications(communityId, authorId, items);
      // Acknowledging the rows clears pending, but their recording offers remain.
      let retryUntil = 0;
      const results = items.flatMap((item) => {
        const built = row(item, fresh.has(mark(item)));
        if (built?.action && item.kind === "video_failed" && item.retryUntil)
          retryUntil = Math.max(retryUntil, item.retryUntil);
        return built ? [built] : [];
      });
      latestItemsJson = json;
      pending = visible || fresh.size > 0 ? items : undefined;
      if (visible) acknowledge();
      setView({ status: "ready", todos: [], results, retryUntil });
    } catch (error) {
      if (disposed || mine !== current || controller.signal.aborted || !isCurrent()) return;
      if (seen) acknowledge();
      if (error instanceof CommunityRequestError && error.status === 401) {
        await recheckSessionOn401();
        if (disposed || mine !== current || !isCurrent()) return;
      }
      if (!quiet || view().status !== "ready") {
        latestItemsJson = undefined;
        setView({ status: "failed", onRetry: () => void load() });
      }
    }
  };
  // A restricted member can still read identical notices. Only the session
  // tells us access changed, even on a short trip away from the page.
  const refreshAccess = () => {
    if (isCurrent() && isAccountRestricted() && (view().retryUntil ?? 0) > Date.now())
      void props.refreshMediaAccount?.();
  };
  const poll = () => {
    if (disposed || document.visibilityState === "hidden" || Date.now() - readAt < READ_AGAIN_AFTER_MS) return;
    refreshAccess();
    void load(view().status === "ready", false);
  };
  const onVisible = () => {
    if (disposed || document.visibilityState !== "visible") return;
    refreshAccess();
    if (Date.now() - readAt < READ_AGAIN_AFTER_MS) {
      acknowledge();
      return;
    }
    void load(view().status === "ready", true);
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pointerdown", acknowledge, { passive: true });
  window.addEventListener("touchstart", acknowledge, { passive: true });
  window.addEventListener("keydown", acknowledge, { passive: true });
  window.addEventListener("scroll", acknowledge, { capture: true, passive: true });
  const timer = setInterval(poll, REFRESH_EVERY_MS);
  onCleanup(() => {
    disposed = true;
    current++;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pointerdown", acknowledge);
    window.removeEventListener("touchstart", acknowledge);
    window.removeEventListener("keydown", acknowledge);
    window.removeEventListener("scroll", acknowledge, { capture: true });
    active?.abort();
  });
  void load(false, true);
  return <NotificationsContent view={view()} />;
}
