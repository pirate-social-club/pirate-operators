// The signed-in member's own list: a prize to claim, a reviewed dance, a video
// that could not be posted
// and, for the operator, work of the site that keeps failing.
import { createSignal, onCleanup } from "solid-js";
import { formatUnits } from "viem";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../api-contract.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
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
import { notificationMark as mark, rememberNotifications, unseenNotifications } from "./notifications-seen.ts";
import { recheckSessionOn401 } from "./session-recheck.ts";

/** For the operator only. */
const jobNames: Partial<Record<MaintenanceJob, string>> = {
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
  rewards: "Checking prize payments",
};

/** What the author can do about a video that could not be posted. */
const videoAdvice = (reason?: string) => {
  switch (reason) {
    case "media_video_too_short":
    case "media_source_too_short":
      return "It was shorter than your part of the song. Post a longer one.";
    case "media_video_invalid":
      return "Post an MP4, MOV or WebM video.";
    case "song_withdrawn":
      return "This song is no longer available.";
    default:
      return "Post it again.";
  }
};

const postRoomLowGiB = POST_ROOM_LOW / 1024 ** 3;
/** Operator notices for posting, speech, .eth renewal, backup copies and live disk stops. */
const ownerNotices = {
  en: {
    post_room_low:
      `Less than ${postRoomLowGiB} GiB is left for new posts. Free some disk space or use a larger disk before posting stops.`,
    posting_funds_low:
      "New posts are waiting because the posting account has too little ETH; ask your server operator to add funds.",
    speech_refused:
      "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing.",
    ens_page:
      "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it.",
    backup_copy:
      "No backup for two days. Ask your server operator.",
    backup_copy_coin_missing:
      "The latest backup doesn’t include your coin yet. Ask your server operator.",
    backup_copy_unreadable:
      "Couldn’t check the last backup. Ask your server operator.",
    live_disk_full:
      "Nobody can pay for a live because the live storage writer’s disk is full; free disk space on its server.",
  },
  ar: {
    post_room_low:
      `بقي أقل من ${postRoomLowGiB} GiB للمنشورات الجديدة. أفرغ مساحة على القرص أو استخدم قرصًا أكبر قبل أن يتوقّف النشر.`,
    posting_funds_low:
      "المنشورات الجديدة في الانتظار لأن حساب النشر يحتاج إلى ETH؛ اطلب من مشغّل الخادم إضافة رصيد.",
    speech_refused:
      "رُفضت خدمة الكلام؛ تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، واطلب من مشغّل الخادم استبدال المفتاح إذا لزم الأمر.",
    ens_page:
      "لم تُجدَّد صفحتك على .eth منذ يومين وستتوقّف عن الفتح إذا استمر ذلك؛ اطلب من مشغّل الخادم إصلاحها.",
    backup_copy:
      "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم.",
    backup_copy_coin_missing:
      "لا تتضمن أحدث نسخة احتياطية عملتك بعد. اسأل مشغّل الخادم.",
    backup_copy_unreadable:
      "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم.",
    live_disk_full:
      "لا يمكن لأحد الدفع لبث مباشر لأن قرص كاتب تخزين البث ممتلئ؛ أفرغ مساحة على الخادم.",
  },
} as const;

export function LiveNotifications(props: {
  communityId: string;
  authorId: string;
  /** Opens a dance page in place. Without it the row is an ordinary link. */
  openDance?: (href: string) => void;
}) {
  const notices = ownerNotices[liveStatusLocale()];
  const [view, setView] = createSignal<NotificationsView>({ status: "loading" }, { ownedWrite: true });
  const left = new AbortController();
  onCleanup(() => left.abort());
  const row = (item: CommunityNotification, unread: boolean): NotificationResult | null => {
    const shared = {
      id: mark(item),
      age: compactRelativeTime(new Date(item.at).toISOString()) ?? "",
      unread,
    };
    if (item.kind === "claim_ready")
      return {
        ...shared,
        tone: "won",
        text: `You won ${formatUnits(BigInt(item.amountAtomic), item.tokenDecimals)} test USDm`,
        // Never /wallet?claim=, which claims as it loads.
        href: "/wallet",
      };
    if (item.kind === "site_job_failing" && item.job === "media_space" && item.reason === "post_room_low")
      return { ...shared, tone: "problem", text: notices.post_room_low };
    if (item.kind === "site_job_failing" && item.job === "media_space")
      return { ...shared, tone: "problem", text: "The server’s disk is nearly full or can’t be read, so new videos and songs have to wait. The space that is left is kept for the next upgrade. Free some disk space or use a larger disk." };
    if (item.kind === "site_job_failing" && item.job === "ens_page")
      return { ...shared, tone: "problem", text: notices.ens_page };
    if (item.kind === "site_job_failing" && item.job === "backup_copy" && item.reason === "backup_copy_unreadable")
      return { ...shared, tone: "problem", text: notices.backup_copy_unreadable };
    if (item.kind === "site_job_failing" && item.job === "backup_copy" && item.reason === "backup_copy_coin_missing")
      return { ...shared, tone: "problem", text: notices.backup_copy_coin_missing };
    if (item.kind === "site_job_failing" && item.job === "backup_copy")
      return { ...shared, tone: "problem", text: notices.backup_copy };
    if (item.kind === "site_job_failing" && item.job === "live_storage" && item.reason === "live_disk_full")
      return { ...shared, tone: "problem", text: notices.live_disk_full };
    if (item.kind === "site_job_failing" && item.job === "live_storage")
      return { ...shared, tone: "problem", text: "Storage for a live isn’t ready, so nobody can pay for one. Check the storage writer on the server." };
    if (item.kind === "site_job_failing")
      return { ...shared, tone: "problem", text: `${jobNames[item.job] ?? "Background work"} isn’t working. The site keeps trying.${item.reason ? ` Reason: ${item.reason}.` : ""}` };
    if (item.kind === "posting_funds_low")
      return { ...shared, tone: "problem", text: notices.posting_funds_low };
    if (item.kind === "speech_refused")
      return { ...shared, tone: "problem", text: notices.speech_refused };
    if (item.kind === "removal_unfinished")
      return {
        ...shared,
        tone: "problem",
        text: "A removed video is gone from this site, but not yet from storage or the public record. The site keeps trying.",
      };
    if (item.kind === "dances_waiting") {
      const days = Math.floor((item.firstEndsAt - Date.now()) / 86_400_000),
        left = days > 1 ? `in ${days} days` : days === 1 ? "in 1 day" : "today";
      return {
        ...shared,
        tone: "neutral",
        text: item.count === 1 ? `1 dance to review. It expires ${left}.` : `${item.count} dances to review. The first expires ${left}.`,
        href: danceUrl(new URL(location.href), props.communityId, { kind: "queue" }).href,
      };
    }
    if (item.kind === "video_failed")
      return {
        ...shared,
        tone: "problem",
        text: item.reason === "media_account_inactive"
          ? restrictedVideoFailedText()
          : `Your video couldn’t be posted. ${videoAdvice(item.reason)}`,
        ...(item.reason === "media_account_inactive" && isAccountRestricted() ? {} : { href: "/#/publish" }),
      };
    if (item.kind === "dance_reviewed") {
      const passed = item.verdict === "pass",
        href = danceUrl(new URL(location.href), props.communityId, { kind: "result", reviewId: item.id }).href,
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
  const load = async () => {
    setView({ status: "loading" });
    try {
      const { items } = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: left.signal,
      });
      if (left.signal.aborted) return;
      const fresh = unseenNotifications(props.communityId, props.authorId, items);
      rememberNotifications(props.communityId, props.authorId, items);
      setView({
        status: "ready",
        todos: [],
        results: items.flatMap((item) => {
          const built = row(item, fresh.has(mark(item)));
          return built ? [built] : [];
        }),
      });
    } catch (error) {
      if (error instanceof CommunityRequestError && error.status === 401) {
        await recheckSessionOn401();
        if (left.signal.aborted) return;
      }
      if (!left.signal.aborted) setView({ status: "failed", onRetry: () => void load() });
    }
  };
  void load();
  return <NotificationsContent view={view()} />;
}
