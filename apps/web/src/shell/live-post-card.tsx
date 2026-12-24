import { Match, Show, Switch } from "solid-js";
import type { PublicLivePostView } from "../api-contract.ts";
import { cn, IconBroadcast, Spinner } from "../design-system.ts";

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

/** What stands under the title of a broadcast's post in the Community feed. */
export function LivePostBody(props: { live: PublicLivePostView }) {
  const line = "flex w-fit items-center gap-2 text-[15px] leading-5 text-muted-foreground";
  return (
    <Switch>
      <Match when={props.live.state === "live"}>
        <a
          class={cn(
            "relative z-10 block aspect-[9/16] w-[252px] max-w-full rounded-xl p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            livePosterClass,
          )}
          aria-label={`Live ${props.live.title}`}
          href={props.live.postUrl}
          rel="external"
        >
          <LiveBadge />
        </a>
      </Match>
      <Match when={props.live.replay === "preparing"}>
        <p class={line}>
          <Spinner class="size-[18px]" />
          Preparing the replay
        </p>
      </Match>
      <Match when={props.live.replay === "ended"}>
        <p class={line}>This replay has ended.</p>
      </Match>
      <Match when={!props.live.replay}>
        <a class={cn(line, "relative z-10 hover:underline")} href={props.live.postUrl} rel="external">
          <IconBroadcast aria-hidden="true" class="size-[18px]" />
          <span>
            Watch replay
            <Show when={liveMinutes(props.live)}>{(count) => ` · ${count()} min`}</Show>
          </span>
        </a>
      </Match>
    </Switch>
  );
}
