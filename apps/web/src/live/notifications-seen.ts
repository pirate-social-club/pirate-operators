// Which notifications this device has shown, and whether the bell has a dot.
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { CommunityNotification, CommunityNotifications } from "../api-contract.ts";
import { get } from "./api.ts";

export const notificationMark = (item: CommunityNotification) => `${item.kind}:${item.id}`;

const DANCES = "dances_waiting:";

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
    // Once the newest dance is judged, the older ones that still wait are not new.
    const dances = Math.max(0, ...[...seen].filter((entry) => entry.startsWith(DANCES)).map((entry) => Number(entry.slice(DANCES.length))));
    return new Set(items.filter((item) => item.kind === "dances_waiting" ? Number(item.id) > dances : !seen.has(notificationMark(item)))
      .map(notificationMark));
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
    localStorage.setItem(keyOf(communityId, authorId), items.map(notificationMark).join(" "));
  } catch { /* Then none of them is shown as new. */ }
}

/** Not on every return to the tab. */
const READ_AGAIN_AFTER_MS = 60_000;
/** On a page that stays open. */
const READ_EVERY_MS = 5 * 60_000;
const cachedNotifications = new Map<string, { items: readonly CommunityNotification[]; at: number }>();

export function peekCachedNotifications(
  communityId: string,
  authorId: string,
): readonly CommunityNotification[] | undefined {
  const hit = cachedNotifications.get(`${communityId}\0${authorId}`);
  if (!hit || Date.now() - hit.at >= READ_AGAIN_AFTER_MS) return undefined;
  return hit.items;
}

export function cacheNotifications(
  communityId: string,
  authorId: string,
  items: readonly CommunityNotification[],
) {
  cachedNotifications.set(`${communityId}\0${authorId}`, { items, at: Date.now() });
}

export function clearCachedNotifications() {
  cachedNotifications.clear();
}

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
      const { items } = await get<CommunityNotifications>("/api/notifications", {
        timeoutMs: 15_000,
        signal: left.signal,
      });
      if (mine === current) {
        cacheNotifications(communityId, authorId, items);
        setUnread(unseenNotifications(communityId, authorId, items).size > 0);
      }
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
      if (!communityId || !authorId) {
        clearCachedNotifications();
        return forget();
      }
      if (open) return forget();
      if (!same) {
        forget();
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
    clearInterval(timer);
    document.removeEventListener("visibilitychange", back);
    left?.abort();
  });
  return unread;
}
