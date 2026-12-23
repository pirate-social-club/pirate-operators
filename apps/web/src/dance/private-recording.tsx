import { createSignal, Show } from "solid-js";
import { IconPlay } from "../design-system.ts";
import { RecordingVideo } from "./recording-video.tsx";

/** The recording a reviewer judges, filling its frame, with one play button. */
export function PrivateRecording(props: { readonly mediaId: string }) {
  const [playing, setPlaying] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let video: HTMLVideoElement | undefined;
  const toggle = () => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPlaying(false));
    else video.pause();
  };
  return (
    <>
      <RecordingVideo
        bind={(element) => { video = element; }}
        class="absolute inset-0 size-full bg-black object-cover"
        src={`/api/media/${encodeURIComponent(props.mediaId)}/playback`}
        playsinline
        preload="metadata"
        aria-label="Submitted private dance recording"
        data-dance-operator-video
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => setFailed(true)}
      />
      <Show
        when={!failed()}
        fallback={
          <p role="status" class="absolute inset-x-4 top-1/2 -translate-y-1/2 rounded-xl bg-black/70 p-4 text-center text-white">
            Couldn’t load the video.
          </p>
        }
      >
        <button
          type="button"
          class="absolute left-1/2 top-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white focus-visible:outline-2 focus-visible:outline-white"
          onClick={toggle}
        >
          <Show when={playing()} fallback={<IconPlay aria-hidden="true" class="size-[26px]" />}>
            <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26" fill="currentColor">
              <rect x="6" y="4" width="5" height="18" rx="1" />
              <rect x="15" y="4" width="5" height="18" rx="1" />
            </svg>
          </Show>
          <span class="sr-only">{playing() ? "Pause recording" : "Play recording"}</span>
        </button>
      </Show>
    </>
  );
}
