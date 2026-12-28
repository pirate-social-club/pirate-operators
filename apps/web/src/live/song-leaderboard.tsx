import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { RECORDS_EPOCH_START, RECORDS_PERIOD_SECONDS } from "../../../../packages/protocol/records.ts";
import type { CommunityFeed, CommunitySessionView } from "../api-contract.ts";
import type { ShellSongLeaderboard, SongLeaderboardScope, SongLeaderboardSource } from "../shell/interfaces.ts";
import { LeaderboardPage } from "../shell/leaderboard/leaderboard.tsx";
import type { Leaderboard } from "../shell/leaderboard/projection.ts";
import { sameSongLeaderboardScope, songLeaderboardScope } from "../shell/song-leader-row.tsx";

interface Selection {
  fragment: string;
  communityId: string;
  feed: CommunityFeed | null;
  session: CommunitySessionView | null;
  sessionGeneration: number;
  pending: boolean;
  unavailable: boolean;
}

interface Opening {
  href: string;
  marker: string;
  index: number;
  title: string;
  focus: Element | null;
  x: number;
  y: number;
  closing?: boolean;
  signIn?: boolean;
}

const unavailable = { kind: "unavailable" } as const;
const loading = { kind: "loading" } as const;

type Grant = NonNullable<ReturnType<SongLeaderboardSource>> & {
  signal?: AbortSignal;
  current?(): boolean;
  recheck?(): void;
};

export function createSongLeaderboard(
  source: (scope: SongLeaderboardScope, page: Selection) => Grant | undefined,
  selection: () => Selection | undefined,
  shell: { depth(): number; setDepth(index: number): void; signIn(): void },
) {
  const [revision, refresh] = createSignal(0);
  const retry = () => refresh(value => value + 1);
  const selected = createMemo(() => {
    const page = selection();
    if (!page || !/^#song-0x(?!0{64}$)[0-9a-f]{64}$/.test(page.fragment)) return;
    const song = page.feed?.posts.find(post => post.manifest.postId === page.fragment.slice(6));
    return { page, song };
  });

  const session = createMemo(() => selected()?.page.session);
  const sessionEnd = createMemo(() => {
    const viewer = session();
    return Math.min(viewer?.expiresAt ?? Infinity, Date.now() + (viewer?.expiresInMs ?? Infinity));
  });

  // Object identity binds a read to this selection, session generation and
  // reactive grant, even after leaving and returning to the same publication.
  const request = createMemo(() => {
    revision();
    const current = selected();
    if (!current?.song || current.page.pending || current.page.unavailable || current.page.fragment !== location.hash) return;
    const scope = songLeaderboardScope(current.page, current.song);
    if (!scope) return;
    const now = Date.now();
    if (!(sessionEnd() > now)) return;
    let grant: Grant | undefined;
    try {
      grant = source(scope, current.page);
    } catch {
      return;
    }
    if (grant?.verified !== true || grant.signal?.aborted || !grant.scope || !sameSongLeaderboardScope(scope, grant.scope) ||
        !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now) return;
    const epoch = RECORDS_EPOCH_START * 1000, day = RECORDS_PERIOD_SECONDS * 1000;
    const tomorrow = epoch + (Math.floor((now - epoch) / day) + 1) * day;
    return { scope, grant, href: location.href, expires: Math.min(grant.expiresAt, sessionEnd(), tomorrow) };
  });
  type Request = NonNullable<ReturnType<typeof request>>;
  const activeRead = (next: Request) => next.href === location.href && request() === next &&
    Date.now() < next.expires && !next.grant.signal?.aborted && (next.grant.current?.() ?? true);
  const [reply, setReply] = createSignal<{ request: Request; board: Leaderboard }>();
  createEffect(request, next => {
    setReply(undefined);
    if (!next) return;
    const stop = new AbortController();
    next.grant.signal?.addEventListener("abort", retry);
    // Back from the page cache can rotate the tab marker without ending the login.
    const resume = (event: PageTransitionEvent) => { if (event.persisted) retry(); };
    if (next.grant.signal) window.addEventListener("pageshow", resume);
    const timer = window.setTimeout(retry, next.expires - Date.now());
    const read = async () => {
      let board: Leaderboard;
      try {
        board = await next.grant.read(stop.signal);
      } catch {
        board = unavailable;
      }
      if (stop.signal.aborted || !activeRead(next)) return;
      if (board.kind === "signed-out" && next.grant.recheck) {
        next.grant.recheck();
        board = unavailable;
      }
      setReply({ request: next, board });
    };
    void read();
    return () => {
      next.grant.signal?.removeEventListener("abort", retry);
      if (next.grant.signal) window.removeEventListener("pageshow", resume);
      window.clearTimeout(timer);
      stop.abort();
    };
  });
  const snapshot = createMemo(() => {
    const result = reply();
    if (!result || request() !== result.request) return;
    return { scope: result.request.scope, board: result.board, verified: result.request.grant.verified, fresh: true };
  });
  const current = () => {
    const next = request();
    return next && activeRead(next) ? snapshot() : undefined;
  };
  const board = (): Leaderboard => {
    const page = selected()?.page;
    if (!page || page.unavailable) return unavailable;
    if (page.pending) return loading;
    // Retry must recheck the deadline even when a withdrawn grant left no request timer.
    revision();
    if (!page.session || sessionEnd() <= Date.now()) return { kind: "signed-out" };
    return current()?.board ?? (request() ? loading : unavailable);
  };

  // Only an in-memory opening owns a history entry. Forward can restore the
  // marker and navigation depth, but never a viewer or an old board.
  const [opening, setOpening] = createSignal<Opening>();
  let active: Opening | undefined;
  let href = location.href;
  let restore: number | undefined;
  const ownsEntry = (shown: Opening) => location.href === shown.href &&
    history.state?.pirateSongBoard === shown.marker && history.state?.pirateNav?.index === shown.index;
  const dismiss = (shown: Opening) => {
    if (shown !== active) return;
    active = undefined;
    setOpening(undefined);
    restore = requestAnimationFrame(() => {
      if (active || location.href !== shown.href || !selected()) return;
      const target = shown.focus instanceof HTMLElement && shown.focus.isConnected
        ? shown.focus : document.getElementById("app-content");
      target?.focus({ preventScroll: true });
      if (window.scrollX !== shown.x || window.scrollY !== shown.y) window.scrollTo(shown.x, shown.y);
      if (shown.signIn) shell.signIn();
    });
  };
  const back = (shown: Opening, signIn = false) => {
    if (shown !== active || shown.closing) return;
    shown.closing = true;
    shown.signIn = signIn;
    if (ownsEntry(shown)) history.back();
    else dismiss(shown);
  };
  function syncLocation() {
    if (href !== location.href) {
      // The shell owns depth on a route change, including its live Back guard.
      href = location.href;
      retry();
    } else {
      const nav = history.state?.pirateNav;
      if (nav?.version === 1 && nav.origin === location.origin && Number.isSafeInteger(nav.index))
        shell.setDepth(nav.index);
    }
    if (active && !ownsEntry(active)) dismiss(active);
  }
  const navigation: ShellSongLeaderboard = {
    read(scope) {
      const result = current();
      if (result?.board.kind === "ready" && sameSongLeaderboardScope(scope, result.scope)) return result;
    },
    open({ scope, title }) {
      const result = current();
      if (active || result?.board.kind !== "ready" || !sameSongLeaderboardScope(scope, result.scope) ||
          !result.board.rows.some(row => row.rank === 1) || selected()?.song?.manifest.title !== title) return;
      if (restore !== undefined) cancelAnimationFrame(restore);
      const shown: Opening = {
        href: location.href, marker: crypto.randomUUID(), index: shell.depth() + 1,
        title, focus: document.activeElement, x: window.scrollX, y: window.scrollY,
      };
      history.pushState({
        ...history.state, pirateSongBoard: shown.marker,
        pirateNav: { ...history.state?.pirateNav, version: 1, origin: location.origin,
          index: shown.index, canBackInApp: true },
      }, "", shown.href);
      href = shown.href;
      shell.setDepth(shown.index);
      active = shown;
      setOpening(shown);
    },
  };

  createEffect(selected, value => {
    if (active && (!value || location.href !== active.href)) dismiss(active);
  });
  onCleanup(() => {
    active = undefined;
    if (restore !== undefined) cancelAnimationFrame(restore);
  });
  const opened = () => !!opening();
  const Dialog = () => {
    let dialog: HTMLDivElement | undefined;
    createEffect(opening, shown => {
      if (!shown) return;
      const style = document.documentElement.style, previous = style.overflow;
      style.overflow = "hidden";
      dialog?.querySelector("button")?.focus({ preventScroll: true });
      return () => { style.overflow = previous; };
    });
    return (
      <Show when={opening()} keyed>
        {shown => (
          <div ref={dialog} role="dialog" aria-modal="true" aria-label="Song leaderboard"
            class="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-background"
            onKeyDown={event => {
              if (event.key === "Escape") back(shown);
              if (event.key !== "Tab") return;
              const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
              const first = buttons[0], last = buttons[buttons.length - 1];
              if (first && document.activeElement === (event.shiftKey ? first : last)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus({ preventScroll: true });
              }
            }}>
            <LeaderboardPage title={selected()?.song?.manifest.title ?? shown.title} board={board()}
              onBack={() => back(shown)} onSignIn={() => back(shown, true)} onRetry={retry} />
          </div>
        )}
      </Show>
    );
  };
  const Surfaces = (props: { children: JSX.Element }) => <>
    <div class="contents" inert={opened()}>{props.children}</div>
    <Dialog />
  </>;
  return { navigation, Surfaces, Dialog, opened, syncLocation };
}
