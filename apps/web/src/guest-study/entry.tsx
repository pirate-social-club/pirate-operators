import { render } from "@solidjs/web";
import { Show, createSignal } from "solid-js";
import type { StudySong } from "../../../../packages/study/lesson.ts";
import { createGuestStudyClient } from "../study/guest-client.ts";
import { studyingBrowserRecordingSupported } from "../study/studying-browser-recorder.ts";
import { StudyScreen, StudyLoading } from "../study/screen.tsx";
import { StudyRouteLoadFailureState } from "../study/presentation/studying-route-states.tsx";
import "../study/style.css";

declare global {
  interface Window {
    PIRATE_GUEST_STUDY?: {
      apiOrigin: string;
      song: StudySong;
      title?: string;
      playbackUrl?: string;
    };
  }
}

function publicPlaybackUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value, location.href);
    const permitted =
      url.protocol === "https:" ||
      (url.protocol === "http:" && url.origin === location.origin);
    return permitted ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function configured() {
  const value = window.PIRATE_GUEST_STUDY;
  if (
    !value ||
    typeof value.apiOrigin !== "string" ||
    !value.song ||
    typeof value.song.postId !== "string"
  )
    return null;
  return {
    apiOrigin: new URL(value.apiOrigin).origin,
    song: Object.freeze({ ...value.song }),
    title: value.title || "Guest Study",
    playbackUrl: publicPlaybackUrl(value.playbackUrl),
  };
}

function GuestStudyApp(props: {
  apiOrigin: string;
  song: StudySong;
  title: string;
  playbackUrl?: string;
}) {
  const [ready, setReady] = createSignal(false);
  const recordingSupported = studyingBrowserRecordingSupported();
  const initial =
    new URL(location.href).searchParams.get("lesson") ?? undefined;
  const client = createGuestStudyClient({
    apiOrigin: props.apiOrigin,
    song: props.song,
    initialLessonId: initial,
    onOpened: (id) => {
      const url = new URL(location.href);
      url.searchParams.set("lesson", id);
      history.replaceState(null, "", url);
    },
  });
  queueMicrotask(() => setReady(true));
  return (
    <main class="live-study" aria-label={props.title}>
      <Show when={props.playbackUrl}>
        {(url) => (
          <audio
            aria-label="Song playback"
            class="mx-auto block w-full max-w-[640px]"
            controls
            preload="none"
            src={url()}
          />
        )}
      </Show>
      <Show when={ready()} fallback={<StudyLoading />}>
        <StudyScreen
          client={client}
          postId={props.song.postId}
          recorder={recordingSupported ? undefined : null}
          recordingGuidance={
            recordingSupported
              ? undefined
              : "Use Android Chrome for now to record"
          }
        />
      </Show>
    </main>
  );
}

const root = document.getElementById("app")!;
const config = configured();
render(
  () =>
    config ? (
      <GuestStudyApp {...config} />
    ) : (
      <StudyRouteLoadFailureState
        title="Guest Study is not configured"
        description="This listener does not name its guest Study service. Try again later."
      />
    ),
  root,
);
