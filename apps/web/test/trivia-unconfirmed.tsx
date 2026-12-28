// The song menu and windows beside a stand-in for the owner's trivia service.
// It keeps the server's promises: one request starts and pays at most once.
import type { JSX } from "@solidjs/web";
import { songPageText } from "../src/shell/song-page-locale.ts";
import { SongDetailScreen } from "../src/shell/song-detail-screen.tsx";
import type { ContentAction } from "../src/shell/reference/content-overflow-menu.tsx";
import {
  createSongTrivia, TriviaWindows, type SongTriviaPort, type SongTriviaTarget, type TriviaAnswer, type TriviaState,
} from "../src/shell/trivia-action.tsx";

export const harborArt = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="#1b2a4a"/><stop offset="1" stop-color="#d98a5b"/></linearGradient><linearGradient id="w" x2="0" y2="1"><stop stop-color="#8a5a4a"/><stop offset="1" stop-color="#0d1830"/></linearGradient></defs><path fill="url(#s)" d="M0 0h96v54H0z"/><path fill="url(#w)" d="M0 54h96v42H0z"/><path fill="#0d1526" d="M0 46h30l4 8H0zM66 40h6v14h-6zM62 54h34v-6H70z"/><circle cx="69" cy="36" r="5" fill="#ffd98a"/><path fill="#ffd98a" opacity=".75" d="M66 58h6v5h-6zM64 66h10v4H64zM67 74h5v4h-5z"/></svg>`);

export function triviaStandIn(start: { state?: TriviaState; linked?: boolean; added?: number } = {}) {
  const song = {
    revision: "a".repeat(64), state: start.state ?? "none" as TriviaState, linked: start.linked ?? false,
    request: undefined as string | undefined, added: start.added,
    /** Requests that reached the server. Each of them was paid once. */
    paid: [] as string[], url: undefined as string | undefined,
    /** Refuses the next request with this answer. */
    refuse: undefined as TriviaAnswer | undefined,
  };
  const answer = (): TriviaAnswer => ({
    status: 200, revision: song.revision, state: song.state, linked: song.linked,
    ...(song.request ? { request: song.request } : {}), ...(song.state === "done" ? { added: song.added } : {}),
  });
  const port: SongTriviaPort = {
    async read(_, request) {
      return request && !song.paid.includes(request)
        ? { status: 200, revision: song.revision, state: "unconfirmed" } : answer();
    },
    async generate(_, body) {
      const refused = song.refuse;
      song.refuse = undefined;
      if (refused) return refused;
      if (song.paid.includes(body.request)) return answer();
      if (body.revision !== song.revision) return { status: 409, error: "trivia_song_changed" };
      if (song.state === "running") return { status: 409, error: "trivia_busy" };
      if (!song.linked && !body.url) return { status: 400, error: "invalid_fields" };
      song.url ??= body.url;
      song.linked = true;
      song.request = body.request;
      song.paid.push(body.request);
      song.state = "running";
      return answer();
    },
  };
  return { song, port, finish(state: TriviaState, added?: number) { song.state = state; song.added = added; } };
}

type Page = (menu: () => ContentAction[]) => JSX.Element;
const noop = () => {};
const preview: Page = menu => <SongDetailScreen communityName="Harbor Collective"
  post={{ id: "post", kind: "song", authorHandle: "wavemaker", title: "Harbor Lights", body: "",
    readPlayback: async () => { throw Error("No media in this fixture"); } }}
  menuActions={menu()} onBack={noop} onOpenCommunity={noop} />;

export function TriviaSong(props: { target?: SongTriviaTarget; page?: Page }) {
  const trivia = createSongTrivia(() => props.target);
  const menu = (): ContentAction[] => [
    { label: songPageText("share"), run: noop }, { label: "Edit song", run: noop },
    ...trivia.menu(), { label: "Withdraw song", run: noop },
  ];
  return <>
    {(props.page ?? preview)(menu)}
    <TriviaWindows trivia={trivia} />
  </>;
}
