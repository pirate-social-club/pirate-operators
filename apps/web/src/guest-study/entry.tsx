import { render } from "@solidjs/web";
import { Show, createSignal } from "solid-js";
import type { StudySong } from "../../../../packages/study/lesson.ts";
import { createGuestStudyClient } from "../study/guest-client.ts";
import { StudyScreen, StudyLoading } from "../study/screen.tsx";
import { StudyRouteLoadFailureState } from "../study/presentation/studying-route-states.tsx";
import "../study/style.css";

declare global {
  interface Window {
    PIRATE_GUEST_STUDY?: {
      apiOrigin: string;
      song: StudySong;
      title?: string;
    };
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
  };
}

function GuestStudyApp(props: {
  apiOrigin: string;
  song: StudySong;
  title: string;
}) {
  const [ready, setReady] = createSignal(false);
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
      <Show when={ready()} fallback={<StudyLoading />}>
        <StudyScreen client={client} postId={props.song.postId} />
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
