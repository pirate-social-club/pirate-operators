import { Match, Show, Switch } from "solid-js";
import type { PublicLivePostView } from "../api-contract.ts";
import { buttonVariants, cn, IconBroadcast, Spinner } from "../design-system.ts";
import { livePostCard } from "../shell/live-post-card.tsx";
import { frameClass } from "./feed-skeleton.tsx";

/** A broadcast in a video's place. When it ends, its replay takes that place. */
export function FeedLive(props: { live: PublicLivePostView }) {
  const minutes = () => {
    const { startedAtMs, endedAtMs } = props.live;
    if (!endedAtMs || endedAtMs <= startedAtMs) return undefined;
    const count = Math.max(1, Math.round((endedAtMs - startedAtMs) / 60_000));
    return count === 1 ? "1 minute" : `${count} minutes`;
  };
  return (
    <article
      class="relative flex h-full w-full items-center justify-center bg-background"
      aria-label={props.live.title}
      data-live-post={props.live.postId}
    >
      <div class={frameClass}>
        <Show when={props.live.state === "ended"} fallback={livePostCard(props.live)}>
          <div class="flex size-full flex-col items-center justify-center gap-3 bg-black px-6 pb-16 text-center text-white md:pb-0">
            <Switch>
              <Match when={props.live.replay === "preparing"}>
                <Spinner class="size-14" />
                <h2 class="text-xl font-semibold leading-7">Preparing the replay</h2>
                <p class="text-[15px] leading-5 text-white/70">It shows here when it’s ready.</p>
              </Match>
              <Match when={!props.live.replay}>
                <span
                  aria-hidden="true"
                  class="flex size-14 items-center justify-center rounded-full border-2 border-white/40 text-white/70"
                >
                  <IconBroadcast class="size-[26px]" />
                </span>
                <h2 class="text-xl font-semibold leading-7">Replay ready</h2>
                <Show when={minutes()}>
                  <p class="text-[15px] leading-5 text-white/70">{minutes()}</p>
                </Show>
                <a class={cn(buttonVariants({ size: "lg" }), "w-[180px]")} href={props.live.postUrl} rel="external">
                  Watch replay
                </a>
              </Match>
            </Switch>
          </div>
        </Show>
      </div>
    </article>
  );
}
