import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { MediaFeedItem } from "./client.ts";

/** How long the list may be shown again before it has been read again. */
const KEEP_MS = 10 * 60_000;

export interface KeptPage {
  readonly items: readonly MediaFeedItem[];
  readonly cursor: string | null;
}
export interface KeptPicture {
  readonly id: string;
  readonly canvas: HTMLCanvasElement;
}
export type KeptFeed = ReturnType<typeof createKeptFeed>;

/** Home's first videos, kept in memory for whoever comes back to them. They
 * belong to one community and one account, named by `owner`; while that is not
 * known, or once it changes, there is nothing here. Video bytes are never kept:
 * the server is asked again before anything plays. */
export function createKeptFeed(owner: () => string | undefined) {
  const [version, setVersion] = createSignal(0, { ownedWrite: true });
  // Without an owner while the page's first session read is still open.
  let kept: (KeptPage & { owner?: string; at: number }) | undefined,
    picture: KeptPicture | undefined,
    expiry: ReturnType<typeof setTimeout> | undefined;
  const current = () => untrack(owner);
  function forget() {
    clearTimeout(expiry);
    kept = picture = undefined;
  }
  function clear() {
    forget();
    setVersion((value) => value + 1);
  }
  onCleanup(forget);
  createEffect(owner, (now, before) => {
    if (before !== undefined && now !== before) clear();
    else if (kept && !kept.owner) kept = { ...kept, owner: now };
  });
  function valid() {
    if (!kept?.owner || kept.owner !== current()) return undefined;
    const age = Date.now() - kept.at;
    return age >= 0 && age < KEEP_MS ? kept : undefined;
  }
  return {
    /** Moves on whenever everything is dropped. */
    version,
    clear,
    take() {
      const page = valid();
      return (
        page && { ...page, picture, msLeft: page.at + KEEP_MS - Date.now() }
      );
    },
    /** Taken before a read, so its answer is not kept for anybody else. */
    reading: () => ({ owner: current(), version: untrack(version) }),
    keep(
      read: { owner: string | undefined; version: number },
      page: KeptPage,
    ) {
      if (read.version !== untrack(version)) return;
      const now = current();
      if (read.owner !== undefined && read.owner !== now) return;
      clearTimeout(expiry);
      expiry = setTimeout(forget, KEEP_MS);
      kept = { ...page, owner: now, at: Date.now() };
      if (!page.items.some(({ id }) => id === picture?.id)) picture = undefined;
    },
    picture(next: KeptPicture) {
      if (valid()?.items.some(({ id }) => id === next.id)) picture = next;
    },
    /** A video known to be gone. */
    drop(id: string) {
      if (kept)
        kept = { ...kept, items: kept.items.filter((item) => item.id !== id) };
      if (picture?.id === id) picture = undefined;
    },
  };
}
