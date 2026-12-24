import { createSignal, onCleanup, Show } from "solid-js";
import type { MediaFeedItem } from "../../../../packages/community-media/contracts.ts";
import { IconPlay } from "../design-system.ts";

/** "Harbor Lights - The Tidewater", as Paper names the song on a video. */
export const songLine = (song: { readonly title: string; readonly artist?: string }) =>
  song.artist ? `${song.title} - ${song.artist}` : song.title;

/** Paper draws the first picture with a play mark and the song's name on it.
 * The browser's own controls take over once it has been played. */
export function PostedVideo(props: { readonly item: Pick<MediaFeedItem, "id" | "title" | "artist" | "playbackUrl"> }) {
  let video: HTMLVideoElement | undefined;
  const [played, setPlayed] = createSignal(false);
  // Out of the page alone, it would go on downloading.
  onCleanup(() => {
    video?.removeAttribute("src");
    video?.load();
  });
  return (
    <div class="relative size-full" data-media-post={props.item.id}>
      <video
        ref={(element) => { video = element; }}
        aria-label={props.item.title}
        class="size-full object-cover"
        controls={played()}
        onPlay={() => setPlayed(true)}
        playsinline
        preload="metadata"
        src={props.item.playbackUrl}
      />
      <Show when={!played()}>
        <button
          type="button"
          aria-label={`Play ${props.item.title}`}
          class="absolute inset-0 grid place-items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => {
            // A refusal leaves the browser's own controls to press.
            setPlayed(true);
            video?.focus();
            void video?.play().catch(() => {});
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
  );
}
