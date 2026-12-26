import "../abort-signal-any.ts";
import { render, type JSX } from "@solidjs/web";
import {
  Errored,
  For,
  Loading,
  Show,
  createMemo,
  createSignal,
  lazy,
  onCleanup,
} from "solid-js";
import type { PublicSongView } from "../api-contract.ts";
import {
  Avatar,
  Button,
  Card,
  CardContent,
  CommunityAvatar,
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Type,
  buttonVariants,
} from "../design-system.ts";
import { LoadAtEnd } from "../shell/load-at-end.tsx";
import { SongContentFrame } from "../shell/player/song-content-frame.tsx";
import {
  activeSongPostId,
  canonicalCommunityHref,
  canonicalPlaybackAccess,
  canonicalSongHref,
  canonicalSongProofHref,
  fetchCommunityPicture,
  fetchLinkedSong,
  fetchListenerCommunity,
  fetchOlderSongs,
  parseListenerConfig,
  type ListenerEntranceConfig,
  type ListenerRows,
  type ListenerSnapshot,
  type ListenerSongs,
} from "./model.ts";
import "./style.css";

// The player is a file of its own. The page's text fits the first load
// without it, and a song stays readable if it cannot be loaded.
const playerFile = () => import("../shell/reference/song-player.tsx");
const SongPlayer = lazy(playerFile, { export: "SongPlayer" });

function readEmbeddedConfig(): ListenerEntranceConfig | null {
  try {
    const raw = document.getElementById("pirate-listener-config")?.textContent;
    if (!raw) return null;
    return parseListenerConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function ListenerApp(props: { readonly config: ListenerEntranceConfig }) {
  const canonicalOrigin = props.config.canonicalOrigin;
  const host = new URL(canonicalOrigin).host;
  const notFoundPage = document.body.dataset.page === "not-found";

  const [hash, setHash] = createSignal(location.hash);
  const [state, setState] = createSignal<
    | { readonly kind: "loading" }
    | { readonly kind: "error" }
    | { readonly kind: "ready"; readonly snapshot: ListenerSnapshot }
  >({ kind: "loading" }, { ownedWrite: true });
  /** What was read behind the first list, and the authors that came with it. */
  const [older, setOlder] = createSignal<{
    readonly rows: ListenerRows;
    readonly next: string | null;
  }>();
  const [moreAuthors, setMoreAuthors] = createSignal<
    NonNullable<ListenerSongs["authors"]>["rows"]
  >([]);
  /** A song asked for by its link: the list may be older than its withdrawal,
   * or not reach back to it. */
  const [link, setLink] = createSignal<{
    readonly postId: string;
    readonly state: "reading" | "failed" | "gone" | "elsewhere" | "found";
    readonly song?: PublicSongView;
  }>();
  const [avatarSrc, setAvatarSrc] = createSignal<string>();
  const [coverFailed, setCoverFailed] = createSignal(false, { ownedWrite: true });

  let inflight: AbortController | undefined;
  let linkRead: AbortController | undefined;
  let requestGeneration = 0;

  const load = () => {
    const current = ++requestGeneration;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    setState({ kind: "loading" });
    setCoverFailed(false);
    void fetchListenerCommunity(props.config, undefined, controller.signal)
      .then((snapshot) => {
        if (current !== requestGeneration || controller.signal.aborted) return;
        document.title = snapshot.community.name;
        document.documentElement.lang = snapshot.community.lang;
        document.documentElement.dir = snapshot.community.dir;
        setState({ kind: "ready", snapshot });
        const postId = activeSongPostId(location.hash);
        if (!snapshot.feed.posts.some((song) => song.manifest.postId === postId))
          openLink(postId, snapshot);
        const { avatarUrl } = snapshot.community;
        if (avatarUrl)
          void fetchCommunityPicture(
            avatarUrl,
            undefined,
            controller.signal,
          ).then((src) => {
            if (current === requestGeneration) setAvatarSrc(src);
          });
      })
      .catch(() => {
        if (current !== requestGeneration || controller.signal.aborted) return;
        setState({ kind: "error" });
      });
  };

  const known = (authorId: string) => authors().has(authorId);
  const keepAuthors = (songs: ListenerSongs) => {
    const { authors } = songs;
    if (authors) setMoreAuthors((rows) => [...rows, ...authors.rows]);
  };

  const openLink = (postId: string | null, snapshot: ListenerSnapshot) => {
    linkRead?.abort();
    if (!postId || postId === "invalid") return;
    const { signal } = (linkRead = new AbortController());
    setLink({ postId, state: "reading" });
    void fetchLinkedSong(snapshot, postId, known, signal).then(
      (found) => {
        if (signal.aborted) return;
        if (found) keepAuthors(found);
        const song = found?.posts[0];
        setLink({
          postId,
          state: song ? "found" : found ? "elsewhere" : "gone",
          song,
        });
      },
      () => {
        if (!signal.aborted) setLink({ postId, state: "failed" });
      },
    );
  };

  /** The next page. Says whether there is still more to ask for. */
  const loadOlder = async () => {
    const current = snapshot(),
      after = nextPage(),
      signal = inflight?.signal;
    if (!current || !after) return false;
    try {
      const page = await fetchOlderSongs(current, after, known, signal);
      if (signal?.aborted) return false;
      keepAuthors(page);
      setOlder((last) => ({
        rows: [...(last?.rows ?? []), ...page.rows],
        next: page.next,
      }));
      return page.next !== null;
    } catch {
      return false;
    }
  };

  // One step fires both events.
  const syncLocation = () => {
    if (location.hash === hash()) return;
    setHash(location.hash);
    const current = snapshot();
    if (current) openLink(activeSongPostId(location.hash), current);
  };
  window.addEventListener("hashchange", syncLocation);
  window.addEventListener("popstate", syncLocation);
  onCleanup(() => {
    requestGeneration++;
    inflight?.abort();
    linkRead?.abort();
    window.removeEventListener("hashchange", syncLocation);
    window.removeEventListener("popstate", syncLocation);
  });

  const songPostId = createMemo(() => activeSongPostId(hash()));
  const snapshot = createMemo(() => {
    const current = state();
    return current.kind === "ready" ? current.snapshot : undefined;
  });
  // Only the installed pair may cross with a validated route. An unpinned
  // listener can still play songs here, without sending anyone to the app.
  const appHref = (route: string) => {
    const id = props.config.expectedCommunityId;
    if (!id || !snapshot()) return undefined;
    const url = new URL(canonicalOrigin);
    url.searchParams.set("listenerCommunity", id);
    url.searchParams.set("listenerOrigin", canonicalOrigin);
    url.hash = new URL(route).hash;
    return url.href;
  };
  const signInHref = () => appHref(canonicalCommunityHref(canonicalOrigin, hash()));
  const homeHref = () => appHref(canonicalCommunityHref(canonicalOrigin));
  const authors = createMemo(
    () =>
      new Map(
        [...(snapshot()?.authors?.rows ?? []), ...moreAuthors()].map((row) => [
          row.authorId,
          row,
        ]),
      ),
  );
  const communityData = createMemo(
    () =>
      snapshot()?.community ?? {
        communityId: props.config.expectedCommunityId ?? "listener-community",
        name: host,
        description: "",
      },
  );

  const songs = createMemo(() => {
    // A song posted during the first read can stand on both sides of its end.
    // Of those left out, only the newest keeps its place.
    const seen = new Set<string | undefined>();
    return [...(snapshot()?.rows ?? []), ...(older()?.rows ?? [])].filter(
      (song) => {
        const id = song?.manifest.postId;
        return !seen.has(id) && seen.add(id);
      },
    );
  });
  const nextPage = createMemo(() => {
    const read = older();
    return read ? read.next : (snapshot()?.feed.older ?? null);
  });

  const opened = createMemo(() => {
    const current = link();
    return current?.postId === songPostId() ? current : undefined;
  });
  const selectedSongView = createMemo(() => {
    const current = opened();
    if (current?.state === "gone") return undefined;
    return (
      current?.song ??
      songs().find((song) => song?.manifest.postId === songPostId())
    );
  });
  const songState = createMemo(() => {
    const { kind } = state();
    if (kind !== "ready") return kind;
    if (selectedSongView()) return "content";
    const read = opened()?.state;
    return read === "reading"
      ? "loading"
      : read === "failed"
        ? "error"
        : read === "elsewhere"
          ? read
          : "unavailable";
  });
  const readAgain = () => {
    const current = snapshot();
    if (current) openLink(songPostId(), current);
    else load();
  };

  if (!notFoundPage) {
    load();
    // Fetched beside the posts. A failure is shown where the player belongs.
    void playerFile().catch(() => {});
  }

  // Reuse the community song frame and controls without the interactive shell's menus.
  const ListenerSong = (props: { song: PublicSongView; detail?: boolean }) => {
    const manifest = () => props.song.manifest;
    const author = () => authors().get(manifest().authorId);
    const profileHref = () => {
      const route = author()?.profileHref;
      return route && appHref(route);
    };
    const artist = () => props.song.artist?.trim() || undefined;
    const name = () => author()?.displayName?.trim() || "Unknown author";
    const href = () => appHref(canonicalSongHref(canonicalOrigin, manifest().postId));
    const readPlayback = async () =>
      canonicalPlaybackAccess(
        canonicalOrigin,
        manifest().postId,
        props.song.audioUrl,
      );
    return (
      <article
        data-community-post={manifest().postId}
        lang={manifest().language}
        class="relative flex min-w-0 flex-col gap-3 border-b border-border-soft py-5"
      >
        <div class="flex items-center gap-2 text-sm">
          <Show when={!artist()}>
            <CommunityAvatar
              communityId={manifest().authorId}
              displayName={name()}
              size="xs"
            />
            <Show when={profileHref()} fallback={name()}>
              {(link) => (
                <a
                  class="relative z-10 truncate hover:underline"
                  href={link()}
                  rel="external"
                >
                  {name()}
                </a>
              )}
            </Show>
          </Show>
          <a
            class="relative z-10 ml-auto shrink-0 text-xs text-muted-foreground hover:underline"
            href={canonicalSongProofHref(canonicalOrigin, manifest().postId)}
            rel="external"
          >
            Publication receipt
          </a>
        </div>
        <SongContentFrame
          title={manifest().title}
          artist={artist()}
          titleHref={href() ?? `#song-${manifest().postId}`}
          nativeNavigation
          detail={props.detail}
          artworkSrc={props.song.artworkUrl}
          artworkCrossOrigin="anonymous"
        >
          {/* As high as the player, so nothing jumps and a tap here cannot
              reach the title link that covers the row. */}
          <div class="relative z-10 min-h-11" data-player-slot>
            <Errored
              fallback={
                <div class="flex flex-wrap items-center gap-3">
                  <Type role="status" variant="caption">
                    Couldn’t load the player.
                  </Type>
                  {/* Browsers may remember a failed file until a reload. */}
                  <Button
                    onClick={() => location.reload()}
                    size="sm"
                    variant="outline"
                  >
                    Try again
                  </Button>
                </div>
              }
            >
              <Loading fallback={<div class="h-11" aria-hidden="true" />}>
                <SongPlayer
                  compact
                  postId={manifest().postId}
                  title={manifest().title}
                  artist={artist()}
                  cacheAccess={false}
                  crossOrigin="anonymous"
                  readAccess={readPlayback}
                />
              </Loading>
            </Errored>
          </div>
        </SongContentFrame>
        <Show when={href()}>
          <a
            class={`${buttonVariants({ size: props.detail ? "default" : "sm", variant: "secondary" })} relative z-10 max-w-full ${props.detail ? "h-11 w-full" : "w-fit"}`}
            data-action="open-canonical-song"
            href={href()}
            rel="external"
          >
            <span class="truncate">Open on {host}</span>
          </a>
        </Show>
        <Show when={props.detail && props.song.lyricsText}>
          {(lyrics) => (
            <Type as="p" variant="body" class="whitespace-pre-wrap break-words">
              {lyrics()}
            </Type>
          )}
        </Show>
      </article>
    );
  };

  const Results = (props: {
    state: string;
    retry: () => void;
    children: JSX.Element;
  }) => (
    <Show
      when={props.state !== "loading"}
      fallback={
        <Card>
          <CardContent class="p-6">
            <Type aria-live="polite" role="status" variant="body">
              Loading community…
            </Type>
          </CardContent>
        </Card>
      }
    >
      <Show
        when={props.state !== "error"}
        fallback={
          <Card>
            <CardContent class="flex flex-col gap-3 p-6">
              <Type role="alert" variant="body">
                Couldn’t load posts.
              </Type>
              <Button variant="outline" onClick={() => props.retry()}>
                Try again
              </Button>
            </CardContent>
          </Card>
        }
      >
        {props.children}
      </Show>
    </Show>
  );

  const isSongRoute = createMemo(() => !notFoundPage && songPostId() !== null);

  return (
    <div class="min-h-screen bg-background text-foreground">
      <header
        class={
          isSongRoute()
            ? "mt-[calc(env(safe-area-inset-top)+3.5rem)] border-b border-border-soft bg-muted/40 md:mt-0"
            : "border-b border-border-soft bg-muted/40"
        }
        data-mode="mirror"
      >
        <div class="mx-auto flex min-h-11 w-full max-w-[704px] items-center justify-between gap-3 px-5 py-2 text-xs md:px-8">
          <span
            class="shrink-0 text-muted-foreground"
            data-mirror-notice="true"
          >
            Public mirror
          </span>
          <Show when={signInHref()}>
            <a
              class="min-w-0 text-end font-medium break-all text-foreground underline underline-offset-4"
              data-action="sign-in"
              href={signInHref()}
              rel="external"
            >
              Sign in on {host}
            </a>
          </Show>
        </div>
      </header>

      <Show
        when={!notFoundPage}
        fallback={
          <main
            class="mx-auto w-full max-w-2xl px-5 py-12"
            data-content="not-found"
          >
            <Card>
              <CardContent class="flex flex-col gap-4 p-6">
                <Type as="h1" variant="h2">
                  This isn’t here
                </Type>
                <Type variant="body">
                  This mirror serves the public community feed and songs.
                </Type>
                <div class="flex flex-wrap gap-3">
                  <a
                    class={buttonVariants({ variant: "secondary" })}
                    href="/#/"
                  >
                    Back to community feed
                  </a>
                </div>
              </CardContent>
            </Card>
          </main>
        }
      >
        <Show
          when={songPostId() !== null}
          fallback={
            <main
              class="mx-auto w-full max-w-[704px] pb-12"
              aria-label="Community feed"
            >
              <div
                class="h-36 overflow-hidden bg-linear-120/oklab from-[oklab(27.8%_-0.024_-0.018)] via-[oklab(53.9%_-0.028_0.008)] via-45% to-[oklab(78%_0.0007_0.062)] md:h-56"
                data-community-banner
              >
                <Show
                  when={!coverFailed() && snapshot()?.community.coverUrl}
                >
                  {(src) => (
                    <img
                      alt=""
                      class="size-full object-cover"
                      crossorigin="anonymous"
                      onError={() => setCoverFailed(true)}
                      src={src()}
                    />
                  )}
                </Show>
              </div>
              <div class="flex items-center gap-3 border-b border-border-soft p-5 md:gap-4 md:p-8">
                <CommunityAvatar
                  avatarSrc={avatarSrc()}
                  class="size-20 shrink-0 text-[calc(24px/0.85)] md:size-24"
                  communityId={communityData().communityId}
                  displayName={communityData().name}
                  size="lg"
                />
                <div class="min-w-0">
                  <Type as="h1" class="break-words" variant="h1">
                    {communityData().name}
                  </Type>
                  <Type variant="body">{communityData().description}</Type>
                </div>
              </div>
              <div class="min-w-0 p-5 md:p-8">
                <Results state={state().kind} retry={load}>
                  <For
                    each={songs()}
                    fallback={
                      <Show when={!nextPage()}>
                        <Type variant="body">
                          No posts in this community yet.
                        </Type>
                      </Show>
                    }
                  >
                    {(song) =>
                      song ? (
                        <ListenerSong song={song} />
                      ) : (
                        <Show when={homeHref()}>
                          <a
                            class="block border-b border-border-soft py-5 text-sm break-words underline underline-offset-4"
                            data-action="open-canonical-home"
                            href={homeHref()}
                            rel="external"
                          >
                            More songs on {host}
                          </a>
                        </Show>
                      )
                    }
                  </For>
                  <Show when={nextPage()}>
                    <LoadAtEnd load={loadOlder} />
                  </Show>
                </Results>
              </div>
            </main>
          }
        >
          <main
            class="mx-auto w-full min-w-0 max-w-[704px] px-5 pt-4 pb-12 md:px-8 md:pt-6"
            data-public-post-state={songState()}
          >
            <MobilePageHeader
              class="md:hidden"
              density="compact"
              onBackClick={() => location.assign("#/")}
              onTitleClick={() => location.assign("#/")}
              title={communityData().name}
              titleActionAriaLabel={`Open ${communityData().name}`}
              titleAvatarFallback={communityData().name}
              titleAvatarSrc={avatarSrc()}
            />
            <div
              class="hidden h-14 items-center gap-2 md:flex"
              data-post-page-header
            >
              <IconButton
                aria-label="Back"
                class="size-10"
                onClick={() => location.assign("#/")}
                variant="ghost"
              >
                <IconArrowLeft class="size-5" />
              </IconButton>
              <a
                class="flex min-w-0 items-center gap-2 rounded-full hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href="#/"
              >
                <Avatar
                  class="text-xs leading-3"
                  fallback={communityData().name}
                  size="xs"
                  src={avatarSrc()}
                />
                <span class="truncate text-base font-semibold leading-6 text-foreground">
                  {communityData().name}
                </span>
              </a>
            </div>

            <Results state={songState()} retry={readAgain}>
              <Show
                when={selectedSongView()}
                fallback={
                  <Card>
                    <CardContent class="flex flex-col gap-3 p-6">
                      <Show
                        when={songState() === "elsewhere"}
                        fallback={
                          <>
                            <Type as="h1" variant="h2">
                              This isn’t here
                            </Type>
                            <a
                              class={buttonVariants({ variant: "secondary" })}
                              href="#/"
                            >
                              Go home
                            </a>
                          </>
                        }
                      >
                        <Type as="h1" variant="h2">
                          Not available here
                        </Type>
                        <Show when={signInHref()}>
                          <a
                            class={buttonVariants({ variant: "secondary" })}
                            data-action="open-canonical-song"
                            href={signInHref()}
                            rel="external"
                          >
                            <span class="truncate">Open on {host}</span>
                          </a>
                        </Show>
                      </Show>
                    </CardContent>
                  </Card>
                }
              >
                {(song) => <ListenerSong song={song()} detail />}
              </Show>
            </Results>
          </main>
        </Show>
      </Show>
    </div>
  );
}

const root = document.getElementById("app");
if (root) {
  const config = readEmbeddedConfig();
  render(
    () =>
      config ? (
        <ListenerApp config={config} />
      ) : (
        <main class="mx-auto w-full max-w-2xl px-5 py-12">
          <Card>
            <CardContent class="p-6">
              <Type as="h1" variant="h2">
                Something went wrong
              </Type>
              <Type class="mt-2" role="alert" variant="body">
                This listener mirror does not declare a valid canonical HTTPS
                community origin.
              </Type>
            </CardContent>
          </Card>
        </main>
      ),
    root,
  );
}
