// The signed-in member's own list: a prize to claim, a reviewed dance, a video
// that could not be posted
// and, for the operator, work of the site that keeps failing.
import { createSignal, onCleanup } from "solid-js";
import { formatUnits } from "viem";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../api-contract.ts";
import {
  NotificationsContent,
  type NotificationResult,
  type NotificationsView,
} from "../shell/notifications-content.tsx";
import { compactRelativeTime } from "../shell/reference/relative-time.ts";
import { danceUrl } from "../shell/routing.ts";
import { get } from "./api.ts";

/** For the operator only. */
const jobNames: Partial<Record<MaintenanceJob, string>> = {
  authority: "Reading the community from the chain",
  drawing: "The prize drawing",
  lost_posts: "Finishing posts",
  media: "Finishing videos",
  posts: "Finishing posts",
  live_posts: "Saving live videos",
  replay_cleanup: "Cleaning up storage",
  upload_cleanup: "Cleaning up storage",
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
    default:
      return "Post it again.";
  }
};

const mark = (item: CommunityNotification) => `${item.kind}:${item.id}`;

/** Which of these this device has not shown before. It then has. */
function unseen(owner: string, items: readonly CommunityNotification[]): ReadonlySet<string> {
  const key = "pirate.notifications-seen/1:" + owner,
    marks = items.map(mark);
  try {
    const seen = new Set((localStorage.getItem(key) ?? "").split(" "));
    localStorage.setItem(key, marks.join(" "));
    return new Set(marks.filter((entry) => !seen.has(entry)));
  } catch {
    return new Set(); // Without storage nothing could ever stop being new.
  }
}

export function LiveNotifications(props: {
  communityId: string;
  authorId: string;
  /** Opens a dance page in place. Without it the row is an ordinary link. */
  openDance?: (href: string) => void;
}) {
  const [view, setView] = createSignal<NotificationsView>({ status: "loading" }, { ownedWrite: true });
  const left = new AbortController();
  onCleanup(() => left.abort());
  const row = (item: CommunityNotification, unread: boolean): NotificationResult => {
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
    if (item.kind === "site_job_failing")
      return { ...shared, tone: "problem", text: `${jobNames[item.job] ?? "Background work"} isn’t working. The site keeps trying.` };
    if (item.kind === "video_failed")
      return {
        ...shared,
        tone: "problem",
        text: `Your video couldn’t be posted. ${videoAdvice(item.reason)}`,
        href: "/#/publish",
      };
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
  };
  const load = async () => {
    setView({ status: "loading" });
    try {
      const { items } = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: left.signal,
      });
      if (left.signal.aborted) return;
      const fresh = unseen(JSON.stringify([props.communityId, props.authorId]), items);
      setView({
        status: "ready",
        todos: [],
        results: items.map((item) => row(item, fresh.has(mark(item)))),
      });
    } catch {
      if (!left.signal.aborted) setView({ status: "failed", onRetry: () => void load() });
    }
  };
  void load();
  return <NotificationsContent view={view()} />;
}
