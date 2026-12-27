import { Match, Show, Switch } from "solid-js";
import type { PublicLivePostView } from "../api-contract.ts";
import { buttonVariants, cn, IconBroadcast, Spinner } from "../design-system.ts";
import { LiveBadge, liveMinutes, livePosterClass } from "../shell/live-post-card.tsx";
import { memberGeneration, publicService } from "../live/member-service.ts";
import { liveUnavailable } from "../live/unavailable.tsx";
import { frameClass } from "./feed-skeleton.tsx";

/** A broadcast in a video's place. When it ends, its replay takes that place. */
export function FeedLive(props: { live: PublicLivePostView; host?: string; community?: string }) {
  const minutes = () => {
    const count = liveMinutes(props.live);
    return count === undefined ? undefined : count === 1 ? "1 minute" : `${count} minutes`;
  };
  // The link's name is short, so who is live is its description.
  const by = () => [props.host, props.community].filter(Boolean).join(", ") || undefined;
  // The phone's 4rem tabs cover the lower edge.
  const info = () => (
    <div class="absolute inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] flex flex-col gap-1 py-6 pl-6 pr-20 text-left text-white md:bottom-0">
      <Show when={props.live.state === "live"}>
        <LiveBadge />
      </Show>
      <Show when={props.host}>
        <span class="truncate text-lg font-semibold leading-7">{props.host}</span>
      </Show>
      <span class="line-clamp-2 leading-5 text-white/90">{props.live.title}</span>
      <Show when={props.community}>
        <span class="truncate leading-5 text-white/70">{props.community}</span>
      </Show>
    </div>
  );
  return (
    <article
      class="relative flex h-full w-full items-center justify-center bg-background"
      aria-label={props.live.title}
      data-live-post={props.live.postId}
    >
      <div class={cn(frameClass, livePosterClass)}>
        <Show
          when={publicService && !memberGeneration || props.live.state === "ended"}
          fallback={
            <a
              class="block size-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={`Live ${props.live.title}`}
              aria-description={by()}
              href={props.live.postUrl}
              rel="external"
            >
              {info()}
            </a>
          }
        >
          {info()}
          <div class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/65 px-6 pb-16 text-center text-white md:pb-0">
            <Switch>
              <Match when={publicService && !memberGeneration}>
                <h2 class="text-xl font-semibold leading-7">{liveUnavailable}</h2>
              </Match>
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
