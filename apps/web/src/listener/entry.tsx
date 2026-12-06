import { render } from "@solidjs/web";
import { Show, createMemo, createSignal, onCleanup } from "solid-js";
import type { PublicSongView } from "../api-contract.ts";
import {
  Avatar,
  Button,
  Card,
  CardContent,
  IconArrowLeft,
  IconButton,
  MobilePageHeader,
  Type,
  buttonVariants,
} from "../design-system.ts";
import { CommunityPageShell } from "../shell/reference/community-page-shell.tsx";
import { CommunityPostCard } from "../shell/reference/community-post-card.tsx";
import type { CommunityPost } from "../shell/reference/community-model.ts";
import {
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

function projectListenerSongs(
  canonicalOrigin: string,
  snapshot: ListenerSnapshot,
): CommunityPost[] {
  const rows =
    snapshot.authors &&
    snapshot.authors.communityId === snapshot.feed.communityId
      ? snapshot.authors.rows
      : [];
  const byAuthor = new Map(rows.map((row) => [row.authorId, row]));
  const unambiguous = byAuthor.size === rows.length;

  return snapshot.feed.posts.map((song: PublicSongView): CommunityPost => {
    const profile = unambiguous
      ? byAuthor.get(song.manifest.authorId)
      : undefined;
    const handle = profile?.displayName?.trim() || undefined;
    return {
      id: song.manifest.postId,
      kind: "song",
      title: song.manifest.title,
      mediaTitle: song.manifest.title,
      body: "",
      technicalAuthorId: song.manifest.authorId,
      authorHandle: handle,
      authorAvatarSrc: handle ? profile?.avatarRef : undefined,
      authorHref: handle ? profile?.profileHref : undefined,
      readPlayback: async () =>
        canonicalPlaybackAccess(
          canonicalOrigin,
          song.manifest.postId,
          song.audioUrl,
        ),
    };
  });
}

function activeSongPostId(hash: string): string | null {
  if (!hash.startsWith("#song-")) return null;
  const postId = hash.slice(6);
  return /^0x[0-9a-f]{64}$/.test(postId) ? postId : "invalid";
}

function ListenerApp(props: { readonly config: ListenerEntranceConfig }) {
  const canonicalOrigin = props.config.canonicalOrigin;
  const host = new URL(canonicalOrigin).host;
  const notFoundPage = document.body.dataset.page === "not-found";

  const [hash, setHash] = createSignal(location.hash);
  const [pathname, setPathname] = createSignal(location.pathname);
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
        document.title = `${snapshot.community.name} · Pirate`;
        setState({ kind: "ready", snapshot });
      })
      .catch(() => {
        if (current !== requestGeneration || controller.signal.aborted) return;
        setState({ kind: "error" });
      });
  };

  const syncLocation = () => {
    setHash(location.hash);
    setPathname(location.pathname);
  };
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
  const signInHref = createMemo(() => {
    const id = songPostId();
    if (id && id !== "invalid") return canonicalSongHref(canonicalOrigin, id);
    return canonicalCommunityHref(canonicalOrigin, pathname());
  });

  const projectedPosts = createMemo(() => {
    const current = state();
    return current.kind === "ready"
      ? projectListenerSongs(canonicalOrigin, current.snapshot)
      : [];
  });

  const communityData = createMemo(() => {
    const current = state();
    if (current.kind !== "ready") {
      return {
        id: props.config.expectedCommunityId ?? "listener-community",
        name: host,
        posts: [],
      };
    }
    return {
      id: current.snapshot.community.communityId,
      name: current.snapshot.community.name,
      posts: projectedPosts(),
    };
  });

  const selectedSongView = createMemo(() => {
    const id = songPostId();
    const current = state();
    if (!id || id === "invalid" || current.kind !== "ready") return undefined;
    return current.snapshot.feed.posts.find(
      (song) => song.manifest.postId === id,
    );
  });

  const selectedCardPost = createMemo(() => {
    const id = songPostId();
    if (!id || id === "invalid") return undefined;
    return projectedPosts().find((song) => song.id === id);
  });

  const postCanonicalActions = (postId: string) => (
    <a
      class={buttonVariants({ size: "sm", variant: "secondary" })}
      data-action="open-canonical-song"
      href={canonicalSongHref(canonicalOrigin, postId)}
      rel="external"
    >
      Open on {host}
    </a>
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
        <div class="mx-auto flex h-9 w-full max-w-6xl items-center justify-between gap-3 px-4 text-xs md:px-5">
          <span
            class="min-w-0 truncate text-muted-foreground"
            data-mirror-notice="true"
          >
            Public mirror · {host}
          </span>
          <a
            class="shrink-0 font-medium text-foreground hover:underline underline-offset-4"
            data-action="sign-in"
            href={signInHref()}
            rel="external"
          >
            Sign in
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
                    href={canonicalCommunityHref(canonicalOrigin, "/")}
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
            <CommunityPageShell
              community={communityData()}
              shareUrl={canonicalOrigin}
              onBack={() =>
                location.assign(canonicalCommunityHref(canonicalOrigin, "/"))
              }
              onRetry={load}
              feed={() => {
                const current = state();
                if (current.kind === "ready") {
                  return { kind: "ready", posts: projectedPosts() };
                }
                if (current.kind === "error") {
                  return { kind: "error" };
                }
                return { kind: "loading" };
              }}
              renderPost={(post) => (
                <CommunityPostCard
                  communityId={communityData().id}
                  post={post}
                  titleHref={canonicalSongHref(canonicalOrigin, post.id)}
                  nativeNavigation
                  crossOrigin="anonymous"
                  actions={postCanonicalActions(post.id)}
                  menuActions={[
                    {
                      label: "Publication receipt",
                      run: () => {
                        window.open(
                          canonicalSongProofHref(canonicalOrigin, post.id),
                          "_blank",
                          "noopener,noreferrer",
                        );
                      },
                    },
                  ]}
                />
              )}
            />
          }
        >
          <main
            class="mx-auto w-full min-w-0 max-w-[704px] px-5 pt-4 pb-12 md:px-8 md:pt-6"
            data-public-post-state={
              state().kind === "loading"
                ? "loading"
                : selectedCardPost()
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

            <Show
              when={state().kind !== "loading"}
              fallback={
                <Card>
                  <CardContent class="p-6">
                    <Type aria-live="polite" role="status" variant="body">
                      Loading song…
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
                <Show
                  when={selectedCardPost()}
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
                  {(song) => (
                    <article
                      class="min-w-0"
                      lang={selectedSongView()?.manifest.language}
                    >
                      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 border-b border-border-soft pb-5">
                        <h1 class="sr-only">{song().title}</h1>
                        <CommunityPostCard
                          flush
                          post={song()}
                          titleHref={canonicalSongHref(
                            canonicalOrigin,
                            song().id,
                          )}
                          nativeNavigation
                          crossOrigin="anonymous"
                          menuActions={[
                            {
                              label: "Publication receipt",
                              run: () => {
                                window.open(
                                  canonicalSongProofHref(
                                    canonicalOrigin,
                                    song().id,
                                  ),
                                  "_blank",
                                  "noopener,noreferrer",
                                );
                              },
                            },
                          ]}
                        />
                        <div class="grid grid-cols-1 gap-3">
                          <a
                            class={`${buttonVariants({ variant: "secondary" })} h-11 w-full rounded-xl font-medium`}
                            data-action="open-canonical-song"
                            href={canonicalSongHref(canonicalOrigin, song().id)}
                            rel="external"
                          >
                            Open on {host}
                          </a>
                        </div>
                        <Show when={selectedSongView()?.lyricsText}>
                          {(lyrics) => (
                            <Type
                              as="p"
                              variant="body"
                              class="whitespace-pre-wrap break-words"
                            >
                              {lyrics()}
                            </Type>
                          )}
                        </Show>
                      </div>
                    </article>
                  )}
                </Show>
              </Show>
            </Show>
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
