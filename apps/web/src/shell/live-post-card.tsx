import type { PublicLivePostView } from "../api-contract.ts";

export function livePostCard(live: PublicLivePostView) {
  return (
    <a
      class="grid size-full place-items-center bg-black text-white"
      href={live.postUrl}
      rel="external"
    >
      <span class="grid justify-items-center gap-2 p-4 text-center">
        <span class="flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-sm">
          <span class={`size-2 rounded-full ${live.state === "live" ? "bg-red-500" : "bg-white/60"}`} aria-hidden="true" />
          {live.state === "live" ? "Live" : live.replay === "preparing" ? "Live ended" : "Replay"}
        </span>
        <span class="text-base font-semibold">{live.title}</span>
        {live.replay && (
          <span class="text-sm text-white/70">
            {live.replay === "preparing" ? "Preparing the replay" : "This replay has ended."}
          </span>
        )}
      </span>
    </a>
  );
}
