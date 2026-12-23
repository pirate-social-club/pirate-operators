import { createSignal, Show } from "solid-js";
import { Button, IconPlay } from "../design-system.ts";
import { RecordingVideo } from "./recording-video.tsx";

/** The recording a reviewer judges, filling its frame, with one play button. */
export function PrivateRecording(props: {
  readonly src: string;
  /** False again when the recording fails, so nobody judges what they can't see. */
  readonly onLoaded: (loaded: boolean) => void;
}) {
  const [playing, setPlaying] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let video: HTMLVideoElement | undefined;
  const toggle = () => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPlaying(false));
    else video.pause();
  };
  const fail = () => {
    setFailed(true);
    props.onLoaded(false);
  };
  const retry = () => {
    setFailed(false);
    video?.load();
  };
  return (
    <>
      <RecordingVideo
        bind={(element) => { video = element; }}
        class="absolute inset-0 size-full bg-black object-cover"
        src={props.src}
        playsinline
        preload="metadata"
        aria-label="Submitted private dance recording"
        data-dance-operator-video
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onLoadedData={() => props.onLoaded(true)}
        onError={fail}
      />
      <Show
        when={!failed()}
        fallback={
          <div class="absolute inset-x-4 top-1/3 flex -translate-y-1/2 flex-col items-center gap-3 rounded-xl bg-black/70 p-4 text-center text-white">
            <p role="status">Couldn’t load the video.</p>
            <Button variant="secondary" onClick={retry}>Try again</Button>
          </div>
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
