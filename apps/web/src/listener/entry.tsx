import { render, type JSX } from "@solidjs/web";
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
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
import { SongContentFrame } from "../shell/player/song-content-frame.tsx";
import { SongPlayer } from "../shell/reference/song-player.tsx";
import {
  activeSongPostId,
  canonicalCommunityHref,
  canonicalPlaybackAccess,
  canonicalSongHref,
  canonicalSongProofHref,
  fetchListenerCommunity,
  parseListenerConfig,
  type ListenerEntranceConfig,
  type ListenerSnapshot,
} from "./model.ts";
import "./style.css";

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
  >({ kind: "loading" });

  let inflight: AbortController | undefined;
  let requestGeneration = 0;

  const load = () => {
    const current = ++requestGeneration;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    setState({ kind: "loading" });
    void fetchListenerCommunity(props.config, undefined, controller.signal)
      .then((snapshot) => {
        if (current !== requestGeneration || controller.signal.aborted) return;
        document.title = snapshot.community.name;
        document.documentElement.lang = snapshot.community.lang;
        document.documentElement.dir = snapshot.community.dir;
        setState({ kind: "ready", snapshot });
      })
      .catch(() => {
        if (current !== requestGeneration || controller.signal.aborted) return;
        setState({ kind: "error" });
      });
  };

  const syncLocation = () => setHash(location.hash);
  window.addEventListener("hashchange", syncLocation);
  window.addEventListener("popstate", syncLocation);
  onCleanup(() => {
    requestGeneration++;
    inflight?.abort();
    window.removeEventListener("hashchange", syncLocation);
    window.removeEventListener("popstate", syncLocation);
  });

  if (!notFoundPage) load();

  const songPostId = createMemo(() => activeSongPostId(hash()));
  const signInHref = createMemo(() =>
    canonicalCommunityHref(canonicalOrigin, notFoundPage ? "" : hash()),
  );

  const snapshot = createMemo(() => {
    const current = state();
    return current.kind === "ready" ? current.snapshot : undefined;
  });
  const authors = createMemo(
    () => new Map(snapshot()?.authors?.rows.map((row) => [row.authorId, row])),
  );
  const communityData = createMemo(
    () =>
      snapshot()?.community ?? {
        communityId: props.config.expectedCommunityId ?? "listener-community",
        name: host,
        description: "",
      },
  );

  const selectedSongView = createMemo(() =>
    snapshot()?.feed.posts.find(
      (song) => song.manifest.postId === songPostId(),
    ),
  );

  // Reuse the community song frame and controls without the interactive shell's menus.
  const ListenerSong = (props: { song: PublicSongView; detail?: boolean }) => {
    const manifest = () => props.song.manifest;
    const author = () => authors().get(manifest().authorId);
    const name = () => author()?.displayName?.trim() || "Unknown author";
    const href = () => canonicalSongHref(canonicalOrigin, manifest().postId);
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
          <CommunityAvatar
            communityId={manifest().authorId}
            displayName={name()}
            size="xs"
          />
          <Show when={author()?.profileHref} fallback={name()}>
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
          titleHref={href()}
          nativeNavigation
          detail={props.detail}
        >
          <SongPlayer
            compact
            postId={manifest().postId}
            title={manifest().title}
            cacheAccess={false}
            crossOrigin="anonymous"
            readAccess={readPlayback}
          />
        </SongContentFrame>
        <a
          class={`${buttonVariants({ size: props.detail ? "default" : "sm", variant: "secondary" })} relative z-10 max-w-full ${props.detail ? "h-11 w-full" : "w-fit"}`}
          data-action="open-canonical-song"
          href={href()}
          rel="external"
        >
          <span class="truncate">Open on {host}</span>
        </a>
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

  const Results = (props: { children: JSX.Element }) => (
    <Show
      when={state().kind !== "loading"}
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
        when={state().kind !== "error"}
        fallback={
          <Card>
            <CardContent class="flex flex-col gap-3 p-6">
              <Type role="alert" variant="body">
                Community posts are temporarily unavailable.
              </Type>
              <Button variant="outline" onClick={load}>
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
          <a
            class="min-w-0 text-end font-medium break-all text-foreground underline underline-offset-4"
            data-action="sign-in"
            href={signInHref()}
            rel="external"
          >
            Sign in on {host}
          </a>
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
                  Page not found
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
                  <a
                    class={buttonVariants({ variant: "outline" })}
                    data-action="open-canonical-home"
                    href={canonicalCommunityHref(canonicalOrigin)}
                    rel="external"
                  >
                    Open {host}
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
                class="h-36 bg-linear-120/oklab from-[oklab(27.8%_-0.024_-0.018)] via-[oklab(53.9%_-0.028_0.008)] via-45% to-[oklab(78%_0.0007_0.062)] md:h-56"
                data-community-banner
              />
              <div class="flex items-center gap-3 border-b border-border-soft p-5 md:gap-4 md:p-8">
                <CommunityAvatar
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
                <Results>
                  <For
                    each={snapshot()?.feed.posts ?? []}
                    fallback={
                      <Type variant="body">
                        {snapshot()?.skippedPostCount
                          ? "Posts are unavailable on this mirror."
                          : "No posts in this community yet."}
                      </Type>
                    }
                  >
                    {(song) => <ListenerSong song={song} />}
                  </For>
                </Results>
              </div>
            </main>
          }
        >
          <main
            class="mx-auto w-full min-w-0 max-w-[704px] px-5 pt-4 pb-12 md:px-8 md:pt-6"
            data-public-post-state={
              state().kind === "loading"
                ? "loading"
                : selectedSongView()
                  ? "content"
                  : state().kind === "error"
                    ? "error"
                    : "unavailable"
            }
          >
            <MobilePageHeader
              class="md:hidden"
              density="compact"
              onBackClick={() => location.assign("#/")}
              onTitleClick={() => location.assign("#/")}
              title={communityData().name}
              titleActionAriaLabel={`Open ${communityData().name}`}
              titleAvatarFallback={communityData().name}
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
                />
                <span class="truncate text-base font-semibold leading-6 text-foreground">
                  {communityData().name}
                </span>
              </a>
            </div>

            <Results>
              <Show
                when={selectedSongView()}
                fallback={
                  <Card>
                    <CardContent class="flex flex-col gap-3 p-6">
                      <Type as="h1" variant="h2">
                        Post unavailable
                      </Type>
                      <a
                        class={buttonVariants({ variant: "secondary" })}
                        href="#/"
                      >
                        Go home
                      </a>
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
                Mirror configuration unavailable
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
