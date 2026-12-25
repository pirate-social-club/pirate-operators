// The signed-in member's own list: a prize to claim, a reviewed dance, a video
// that could not be posted
// and, for the operator, work of the site that keeps failing.
import { createSignal, onCleanup } from "solid-js";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../api-contract.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import {
  NotificationsContent,
  type NotificationResult,
  type NotificationsView,
} from "../shell/notifications-content.tsx";
import { compactRelativeTime } from "../shell/reference/relative-time.ts";
import { danceUrl } from "../shell/routing.ts";
import { get } from "./api.ts";
import { isAccountRestricted, restrictedVideoFailedText } from "./account-restricted.ts";
import {
  cacheNotifications,
  notificationMark as mark,
  peekCachedNotifications,
  rememberNotifications,
  unseenNotifications,
} from "./notifications-seen.ts";

/** Format an atomic integer token amount without pulling viem into the entry chunk. */
function formatUnits(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  if (decimals <= 0) return (negative ? "-" : "") + digits;
  const integer = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${integer}${fraction ? `.${fraction}` : ""}`;
}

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

/** Operator notices for posting, speech and live disk stops. */
const ownerNotices = {
  en: {
    posting_funds_low:
      "New posts are waiting because the posting account has too little ETH; add funds in setup’s Settings.",
    speech_refused:
      "Speech was refused; check ElevenLabs in setup’s Settings, and your credits or limit.",
    live_disk_full:
      "Nobody can pay for a live because the live storage writer’s disk is full; free disk space on its server.",
  },
  ar: {
    posting_funds_low:
      "المنشورات الجديدة في الانتظار لأن حساب النشر يحتاج إلى ETH؛ أضف رصيدًا في Settings بالإعداد.",
    speech_refused:
      "رُفضت خدمة الكلام؛ تحقّق من ElevenLabs في Settings بالإعداد، ومن رصيدك أو الحد المسموح به.",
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
    if (item.kind === "site_job_failing" && item.job === "media_space")
      return { ...shared, tone: "problem", text: "The server’s disk is nearly full or can’t be read, so new videos and songs have to wait. The space that is left is kept for the next upgrade. Free some disk space or use a larger disk." };
    if (item.kind === "site_job_failing" && item.job === "ens_page")
      return { ...shared, tone: "problem", text: "Your .eth page wasn’t renewed for two days. If this goes on, it stops opening. Look at its name in setup’s Settings." };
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
  // Capture one unseen baseline for this opening so background revalidation
  // never clears highlights on items that were new when the panel opened.
  let baseline: Set<string> | undefined;
  const present = (items: readonly CommunityNotification[], persist: boolean) => {
    const unseen = unseenNotifications(props.communityId, props.authorId, items);
    if (!baseline) {
      baseline = new Set(unseen);
    } else {
      for (const entry of unseen) baseline.add(entry);
    }
    if (persist) rememberNotifications(props.communityId, props.authorId, items);
    setView({
      status: "ready",
      todos: [],
      results: items.flatMap((item) => {
        const built = row(item, baseline!.has(mark(item)));
        return built ? [built] : [];
      }),
    });
  };
  const cached = peekCachedNotifications(props.communityId, props.authorId);
  if (cached) present(cached, false);
  const load = async (silent = false) => {
    if (!silent) setView({ status: "loading" });
    try {
      const { items } = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: left.signal,
      });
      if (left.signal.aborted) return;
      cacheNotifications(props.communityId, props.authorId, items);
      present(items, true);
    } catch {
      if (!left.signal.aborted && !silent) setView({ status: "failed", onRetry: () => void load() });
    }
  };
  void load(Boolean(cached));
  return <NotificationsContent view={view()} />;
}
