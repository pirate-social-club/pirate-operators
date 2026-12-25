// Runs before the application, as a file of its own. What every page asks
// first leaves while the application's code is still on the way. The page takes
// each answer in place of its own request, and shows a member's only once the
// session is known. Here only the community's settings are looked at: a
// community without rewards is not asked for them.
import type { EarlyReads, EarlyVideo } from "./early-read.ts";
import type { MEDIA_VERSION as MediaVersionContract } from "../../../../packages/community-media/contracts.ts";
const MEDIA_VERSION: typeof MediaVersionContract = "pirate.community-media/1";

/** Fetches the code of the page this address names beside the application's own,
 * and runs none of it. The build writes the names of the files on this script. */
function fetchCode(name: "dance" | "wallet" | "home") {
  const files = document.querySelector<HTMLScriptElement>(`script[data-code-${name}]`)
    ?.getAttribute(`data-code-${name}`);
  for (const file of files?.split(" ") ?? []) {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "";
    link.href = `/${file}`;
    document.head.append(link);
  }
}

interface EarlyGlobals {
  pirateEarlyReads?: EarlyReads;
  pirateEarlyVideo?: EarlyVideo;
  pirateEarlyCancelled?: boolean;
  pirateEarlyVideoClaimed?: boolean;
}
const page = globalThis as EarlyGlobals;
const EARLY_VIDEO_TTL_MS = 30_000;

/** Only start loading early video when the browser explicitly reports a 4g
 * connection with Data Saver off (leaves Safari/iOS, Firefox, and slow/metered
 * connections on the ordinary path). */
function goodConnection(): boolean {
  const connection = (
    navigator as Navigator & {
      readonly connection?: {
        readonly saveData?: unknown;
        readonly effectiveType?: unknown;
      };
    }
  ).connection;
  return Boolean(
    connection &&
      connection.saveData !== true &&
      connection.effectiveType === "4g",
  );
}

/** Starts loading the single eligible first Home video as soon as the community
 * settings, community feed (confirming no live broadcast sits ahead of clips),
 * and media feed all agree, so playback bytes overlap with JS download/parse.
 * FeedVideoPlayer adopts this exact element to preserve one range request. */
function warmFirstVideo(
  clientJson: Promise<unknown>,
  communityJson: Promise<unknown>,
  feedJson: Promise<unknown>,
  expectedHash: string,
  startedAt: number,
) {
  void Promise.all([clientJson, communityJson, feedJson]).then(
    ([rawClient, rawCommunity, rawFeed]) => {
      const remainingMs = startedAt + EARLY_VIDEO_TTL_MS - performance.now();
      if (
        remainingMs <= 0 ||
        !goodConnection() ||
        page.pirateEarlyCancelled ||
        page.pirateEarlyVideoClaimed ||
        page.pirateEarlyVideo ||
        document.visibilityState === "hidden" ||
        location.pathname !== "/" ||
        location.search !== "" ||
        location.hash !== expectedHash
      ) {
        return;
      }
      const client = rawClient as Record<string, unknown> | null;
      const community = rawCommunity as Record<string, unknown> | null;
      const feed = rawFeed as Record<string, unknown> | null;
      if (
        !client ||
        typeof client !== "object" ||
        client.schema !== "pirate.community-client-config/1" ||
        client.canonicalOrigin !== location.origin ||
        client.fixture === true ||
        typeof client.communityId !== "string" ||
        !client.communityId ||
        client.publicVideo !== true
      ) {
        return;
      }
      const isValidPosts = (value: unknown) =>
        Array.isArray(value) &&
        value.every((item) => {
          if (!item || typeof item !== "object") return false;
          const post = item as Record<string, unknown>;
          const manifest = post.manifest as Record<string, unknown> | null | undefined;
          return (
            !!manifest &&
            typeof manifest === "object" &&
            typeof manifest.postId === "string" &&
            typeof manifest.authorId === "string" &&
            typeof manifest.title === "string" &&
            typeof post.audioUrl === "string" &&
            (post.artworkUrl === undefined || typeof post.artworkUrl === "string") &&
            (post.artist === undefined || typeof post.artist === "string")
          );
        });
      if (
        !community ||
        typeof community !== "object" ||
        community.communityId !== client.communityId ||
        typeof community.name !== "string" ||
        !community.name.trim() ||
        !isValidPosts(community.posts) ||
        (Array.isArray(community.livePosts) &&
          community.livePosts.some(
            (post) =>
              post &&
              typeof post === "object" &&
              (post as { state?: unknown }).state === "live",
          ))
      ) {
        return;
      }
      if (
        !feed ||
        typeof feed !== "object" ||
        feed.version !== MEDIA_VERSION ||
        !Array.isArray(feed.items) ||
        feed.items.length === 0
      ) {
        return;
      }
      const first = (
        feed.items as Array<Record<string, unknown> | null | undefined>
      )[0];
      const id = first && typeof first === "object" ? first.id : undefined;
      const playbackUrl =
        first && typeof first === "object" ? first.playbackUrl : undefined;
      if (
        typeof id !== "string" ||
        !id ||
        playbackUrl !== `/api/media/${id}/playback`
      ) {
        return;
      }
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.loop = true;
      video.preload = "auto";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onNavigate = () => {
        if (location.pathname !== "/" || location.search !== "" || location.hash !== expectedHash) {
          cancel();
        }
      };
      const disarm = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        window.removeEventListener("hashchange", onNavigate);
        window.removeEventListener("popstate", onNavigate);
      };
      const cancel = () => {
        disarm();
        if (page.pirateEarlyVideo?.video === video) {
          page.pirateEarlyVideo = undefined;
        }
        video.pause();
        video.removeAttribute("src");
        video.load();
      };
      // Re-check connection and deadline immediately before assigning video.src.
      const finalRemainingMs = startedAt + EARLY_VIDEO_TTL_MS - performance.now();
      if (finalRemainingMs <= 0 || !goodConnection()) return;
      timer = setTimeout(cancel, finalRemainingMs);
      window.addEventListener("hashchange", onNavigate);
      window.addEventListener("popstate", onNavigate);
      page.pirateEarlyVideo = {
        url: playbackUrl,
        video,
        at: startedAt,
        cancel,
        disarm,
      };
      video.src = playbackUrl;
      video.load();
    },
    () => undefined,
  );
}

// The application was quicker, and has asked for itself.
if (!page.pirateEarlyReads) {
  const startedAt = performance.now();
  const reads: EarlyReads = (page.pirateEarlyReads = new Map());
  const ask = (path: string, when?: Promise<unknown>) => {
    const stop = new AbortController();
    const state = { waits: !!when };
    const send = () => {
      state.waits = false;
      return fetch(path, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: stop.signal,
      });
    };
    const answer = when ? when.then(send) : send();
    answer.catch(() => undefined);
    reads.set(path, Object.assign(state, { answer, stop, at: performance.now() }));
    return answer;
  };
  /** Clones before any later consumer attaches to `answer`, preserving the
   * original Response body for entry.tsx and MediaFeed. */
  const cloneJson = (answer: Promise<Response>) =>
    answer.then(
      (response) => (response.ok ? response.clone().json().catch(() => null) : null),
      () => null,
    );

  ask("/api/session");
  const clientRes = ask("/.well-known/pirate-client.json");
  const communityRes = ask("/api/public/community");
  const settings = ask("/api/capabilities/opening");
  const { pathname, search, hash } = location;
  // A dance page names its member by the private account of the profile.
  if (pathname.startsWith("/dance/")) {
    ask("/api/profile/owner");
    fetchCode("dance");
  } else if (pathname === "/wallet") {
    // Fails where there are none, and then the page decides for itself.
    const rewards = settings.then(async (response) => {
      const said = (await response.clone().json()) as { rewardsPage?: unknown } | null;
      if (!response.ok || said?.rewardsPage !== true) throw new Error("no_rewards");
    });
    ask("/api/rewards/wallet", rewards);
    ask("/api/rewards/credits?limit=100", rewards);
    fetchCode("wallet");
  } else if (pathname === "/" && !search && (!hash || hash === "#/" || hash.startsWith("#video-"))) {
    const feedRes = ask("/api/media/feed");
    fetchCode("home");
    if ((!hash || hash === "#/") && goodConnection()) {
      warmFirstVideo(
        cloneJson(clientRes),
        cloneJson(communityRes),
        cloneJson(feedRes),
        hash,
        startedAt,
      );
    }
  }
}
