// Which notifications this device has shown, and whether the bell has a dot.
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { CommunityNotification, CommunityNotifications } from "../api-contract.ts";
import { get } from "./api.ts";

export const matchesNotificationViewer = (list: CommunityNotifications, communityId: string, authorId: string) =>
  list?.communityId === communityId && list.viewerAuthorId === authorId;

export const notificationMark = (item: CommunityNotification) => `${item.kind}:${item.id}`;

/** One row for several things. Its mark ends in the time of the newest. */
const GROUPS: readonly CommunityNotification["kind"][] = [
  "dances_waiting",
  "dances_waiting_at_site",
  "comment_reply",
  "song_comment",
];
const groupOf = (mark: string) => {
  const end = mark.lastIndexOf(":");
  return { group: mark.slice(0, end), newest: Number(mark.slice(end + 1)) };
};

const keyOf = (communityId: string, authorId: string) =>
  "pirate.notifications-seen/1:" + JSON.stringify([communityId, authorId]);

/** Which of these this device has not shown before. */
export function unseenNotifications(
  communityId: string,
  authorId: string,
  items: readonly CommunityNotification[],
): ReadonlySet<string> {
  try {
    const seen = new Set((localStorage.getItem(keyOf(communityId, authorId)) ?? "").split(" "));
    // Once the newest dance is judged or the newest reply deleted, the older ones are not new.
    const shown = new Map([...seen].map(groupOf).map(({ group, newest }) => [group, newest]));
    return new Set(items.filter((item) => {
      const mark = notificationMark(item);
      if (!GROUPS.includes(item.kind)) return !seen.has(mark);
      const { group, newest } = groupOf(mark);
      return newest > (shown.get(group) ?? 0);
    }).map(notificationMark));
  } catch {
    return new Set(); // Without storage nothing could ever stop being new.
  }
}

export function rememberNotifications(
  communityId: string,
  authorId: string,
  items: readonly CommunityNotification[],
) {
  try {
    const key = keyOf(communityId, authorId);
    // A retry temporarily leaves the list. Keep its mark if the same upload
    // fails again, bounded to one page of recent video notices.
    const current = new Set(items.map(notificationMark));
    const previous = (localStorage.getItem(key) ?? "").split(" ")
      .filter((mark) => mark.startsWith("video_failed:") && !current.has(mark));
    localStorage.setItem(key, [...current, ...previous.slice(0, 50)].join(" "));
  } catch { /* Then none of them is shown as new. */ }
}

/** Not on every return to the tab. */
const READ_AGAIN_AFTER_MS = 60_000;
/** On a page that stays open. */
const READ_EVERY_MS = 5 * 60_000;

/** True while something is new to this member, until the page has been opened.
 * It reads once a member is known, when they come back to the tab and every few
 * minutes on a page that stays open, but not
 * while a practice page covers the bell: then once that is closed. A read
 * that fails leaves the dot as it is. */
export function createUnreadNotifications(input: {
  communityId: () => string;
  authorId: () => string | undefined;
  open: () => boolean;
  covered: () => boolean;
}) {
  const [unread, setUnread] = createSignal(false, { ownedWrite: true });
  let current = 0, readAt = 0, left: AbortController | undefined;
  const read = async (communityId: string, authorId: string) => {
    const mine = ++current;
    left?.abort();
    left = new AbortController();
    readAt = Date.now();
    try {
      const list = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: left.signal,
      });
      if (mine !== current || communityId !== input.communityId() || authorId !== input.authorId()) return;
      setUnread(matchesNotificationViewer(list, communityId, authorId) &&
        unseenNotifications(communityId, authorId, list.items).size > 0);
    } catch { /* The next return asks again. */ }
  };
  /** A member is known, and the first read waits for the bell to show. */
  let due = false;
  const forget = () => {
    due = false;
    current++;
    left?.abort();
    setUnread(false);
  };
  createEffect(
    () => [input.communityId(), input.authorId(), input.open(), input.covered()] as const,
    ([communityId, authorId, open, covered], before) => {
      const same = before?.[0] === communityId && before[1] === authorId;
      if (same && before[2] === open && before[3] === covered) return;
      // The page reads for itself and remembers what it has shown.
      if (open || !communityId || !authorId) return forget();
      if (!same) {
        forget();
        due = true;
      } else if (before?.[2]) {
        due = true;
      }
      if (!due || covered) return;
      due = false;
      void read(communityId, authorId);
    },
  );
  const back = () => {
    const communityId = input.communityId(), authorId = input.authorId();
    if (document.visibilityState === "hidden" || input.open() || input.covered() || !communityId || !authorId ||
      Date.now() - readAt < READ_AGAIN_AFTER_MS) return;
    void read(communityId, authorId);
  };
  document.addEventListener("visibilitychange", back);
  const timer = setInterval(back, READ_EVERY_MS);
  onCleanup(() => {
    current++;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", back);
    left?.abort();
  });
  return unread;
}
