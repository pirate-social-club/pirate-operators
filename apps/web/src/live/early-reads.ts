// Runs before the application, as a file of its own. What every page asks
// first leaves while the application's code is still on the way. The page takes
// each answer in place of its own request, and shows a member's only once the
// session is known. Here only the community's settings are looked at: a
// community without rewards is not asked for them.
import type { EarlyReads } from "./early-read.ts";
import { communityOrigin, expectedCommunityId, memberFetch, memberGeneration, publicService } from "./member-service.ts";

/** Fetches the code of the page this address names beside the application's own,
 * and runs none of it. The build writes the names of the files on this script. */
function fetchCode(
  name:
    | "dance"
    | "wallet"
    | "home"
    | "community"
    | "songs"
    | "song"
    | "notifications"
    | "profile",
) {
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

const page = globalThis as { pirateEarlyReads?: EarlyReads };
// Only the community origin serves a shared Live player. A separate member
// page still needs its public configuration, even for an unsupported link.
if (!page.pirateEarlyReads && (publicService || !location.pathname.startsWith("/posts/"))) {
  const reads: EarlyReads = (page.pirateEarlyReads = new Map());
  // Keep the origin and community together even if the markup changes.
  Object.defineProperties(reads, {
    publicService: { value: publicService || null },
    expectedCommunityId: { value: expectedCommunityId },
    memberGeneration: { value: memberGeneration },
    communityOrigin: { value: communityOrigin },
  });
  const ask = (path: string, when?: Promise<unknown>) => {
    const stop = new AbortController();
    const state = { waits: !!when };
    const send = () => {
      state.waits = false;
      return memberFetch(path, {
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
  if (!publicService) ask("/api/session");
  ask("/.well-known/pirate-client.json");
  ask("/api/public/community");
  const settings = ask("/api/capabilities/opening");
  const { pathname, search, hash } = location;
  // A dance page names its member by the private account of the profile.
  if (pathname.startsWith("/dance/")) {
    ask("/api/profile/owner");
    fetchCode("dance");
  } else if (pathname === "/wallet") {
    // Fails where there are none, and then the page decides for itself.
    if (!publicService) {
      const rewards = settings.then(async (response) => {
        const said = (await response.clone().json()) as { rewardsPage?: unknown } | null;
        if (!response.ok || said?.rewardsPage !== true) throw new Error("no_rewards");
      });
      ask("/api/rewards/wallet", rewards);
      ask("/api/rewards/credits?limit=100", rewards);
    }
    fetchCode("wallet");
  } else if (pathname === "/") {
    const params = search ? new URLSearchParams(search) : null;
    const hasActivity =
      params !== null &&
      (params.has("study") || params.has("sing") || params.has("dance"));
    if (!hasActivity) {
      if (!search && (!hash || hash === "#/" || hash.startsWith("#video-"))) {
        ask("/api/media/feed");
        fetchCode("home");
      } else if (
        hash === "#/community" ||
        hash === "#/join" ||
        hash === "#/publish"
      ) {
        fetchCode("community");
      } else if (hash === "#/songs") {
        fetchCode("songs");
      } else if (hash.startsWith("#song-")) {
        fetchCode("song");
      } else if (hash === "#/notifications") {
        fetchCode("notifications");
      } else if (
        hash === "#/account" ||
        hash === "#/settings" ||
        ((!publicService || memberGeneration) && /^#profile-0x[0-9a-f]{64}$/.test(hash))
      ) {
        fetchCode("profile");
      }
    }
  }
}
