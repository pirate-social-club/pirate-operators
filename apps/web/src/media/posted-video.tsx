import { publicService, publicVideoSource } from "../live/member-service.ts";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { MediaFeedItem } from "../../../../packages/community-media/contracts.ts";
import { cn, IconPlay } from "../design-system.ts";

/** "Harbor Lights - The Tidewater", as Paper names the song on a video. */
export const songLine = (song: { readonly title: string; readonly artist?: string }) =>
  song.artist ? `${song.title} - ${song.artist}` : song.title;

/** Paper draws a wide frame with the first picture blurred behind the centred
 * 252 px video, and a play mark and the song's name on the video. The
 * browser's own controls take over once it has been played. */
export function PostedVideo(props: { readonly item: Pick<MediaFeedItem, "id" | "title" | "artist" | "playbackUrl"> }) {
  let video: HTMLVideoElement | undefined;
  let backdrop: HTMLCanvasElement | undefined;
  let drawn = false;
  let source = 0;
  const [played, setPlayed] = createSignal(false);
  const [hasBackdrop, setHasBackdrop] = createSignal(false);
  const drawBackdrop = () => {
    if (drawn || !video || !backdrop || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    try {
      const context = backdrop.getContext("2d");
      if (!context) return;
      context.drawImage(video, 0, 0, backdrop.width, backdrop.height);
      drawn = true;
      setHasBackdrop(true);
    } catch {
      // Cross-origin or unsupported canvas keeps the plain bg-muted sides.
    }
  };
  createEffect(
    () => props.item.playbackUrl,
    (_url, previous) => {
      if (window.pirateMediaWait) {
        const current = ++source;
        const url = publicVideoSource(props.item);
        const assign = () => { if (video && current === source) video.src = url; };
        const wait = window.pirateMediaWait();
        if (wait) void wait.then(assign, () => {});
        else assign();
      }
      if (previous === undefined) return;
      drawn = false;
      setHasBackdrop(false);
      if (video && video.readyState >= 2) drawBackdrop();
    },
  );
  // Out of the page alone, it would go on downloading.
  onCleanup(() => {
    source++;
    video?.removeAttribute("src");
    video?.load();
  });
  return (
    <div class="relative flex size-full justify-center overflow-hidden" data-media-post={props.item.id}>
      <canvas
        ref={(element) => { backdrop = element; }}
        aria-hidden="true"
        width={48}
        height={48}
        class={cn(
          "pointer-events-none absolute inset-0 size-full scale-110 object-cover blur-2xl brightness-50",
          hasBackdrop() ? "opacity-100" : "opacity-0",
        )}
      />
      <div class="relative z-10 h-full w-[252px] max-w-full shrink-0 overflow-hidden">
        <video
          ref={(element) => {
            video = element;
            if (element.readyState >= 2) drawBackdrop();
          }}
          aria-label={props.item.title}
          class="size-full object-contain"
          controls={played()}
          onLoadedData={drawBackdrop}
          onPlay={() => { if (video?.src) setPlayed(true); }}
          onError={() => { if (window.pirateMediaWait) setPlayed(false); }}
          playsinline
          preload="metadata"
          crossorigin={publicService ? "anonymous" : undefined}
          src={window.pirateMediaWait ? undefined : publicVideoSource(props.item)}
        />
        <Show when={!played()}>
          <button
            type="button"
            aria-label={`Play ${props.item.title}`}
            class="absolute inset-0 grid place-items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => {
              if (!video) return;
              video.focus();
              if (!window.pirateMediaWait) {
                setPlayed(true);
                void video.play().catch(() => {});
                return;
              }
              const current = source;
              const play = () => {
                if (!video || current !== source) return;
                // The gesture may have cleared a failed source. Only restore
                // the current item, even if the check outlived this card.
                if (!video.src || video.error) video.src = publicVideoSource(props.item);
                void video.play().catch(() => {
                  if (current === source) setPlayed(false);
                });
              };
              const wait = window.pirateMediaWait(video);
              if (wait) void wait.then(play, () => {});
              else play();
            }}
          >
            <span aria-hidden="true" class="grid size-14 place-items-center rounded-full bg-black/60 text-white">
              <IconPlay class="size-6" />
            </span>
            <span aria-hidden="true" class="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/70 to-transparent px-3 pb-3 pt-8 text-start text-sm text-white">
              {songLine(props.item)}
            </span>
          </button>
        </Show>
      </div>
    </div>
  );
}
