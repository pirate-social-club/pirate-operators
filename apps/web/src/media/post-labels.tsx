import type { PublicLivePostView } from "../api-contract.ts";

// Used by the Home feed and by the full post cards on other pages.
export const songLine = (song: { readonly title: string; readonly artist?: string }) =>
  song.artist ? `${song.title} - ${song.artist}` : song.title;

/** Stands in for a picture: a broadcast has none of its own. */
export const livePosterClass = "bg-linear-to-b from-(--live-poster-from) to-(--live-poster-to)";

/** How long an ended broadcast was, in whole minutes. */
export function liveMinutes(live: Pick<PublicLivePostView, "startedAtMs" | "endedAtMs">): number | undefined {
  const { startedAtMs, endedAtMs } = live;
  return endedAtMs && endedAtMs > startedAtMs
    ? Math.max(1, Math.round((endedAtMs - startedAtMs) / 60_000))
    : undefined;
}

export function LiveBadge() {
  return (
    <span class="flex h-[26px] w-fit items-center rounded-full bg-destructive px-2.5 text-xs font-bold uppercase leading-4 tracking-[0.06em] text-destructive-foreground">
      Live
    </span>
  );
}
