// Runs before the application, as a file of its own. What every page asks
// first leaves while the application's code is still on the way. Nothing here
// reads an answer: the page takes each one in place of its own request, and
// shows a member's only once the session is known.
import type { EarlyReads } from "./early-read.ts";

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

const page = globalThis as { pirateEarlyReads?: EarlyReads };
// The application was quicker, and has asked for itself.
if (!page.pirateEarlyReads) {
  const reads: EarlyReads = (page.pirateEarlyReads = new Map());
  const ask = (path: string) => {
    const stop = new AbortController();
    const answer = fetch(path, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: stop.signal,
    });
    answer.catch(() => undefined);
    reads.set(path, { answer, stop, at: performance.now() });
  };
  ask("/api/session");
  ask("/.well-known/pirate-client.json");
  ask("/api/public/community");
  ask("/api/capabilities/opening");
  const { pathname, search, hash } = location;
  // A dance page names its member by the private account of the profile.
  if (pathname.startsWith("/dance/")) {
    ask("/api/profile/owner");
    fetchCode("dance");
  } else if (pathname === "/wallet") {
    ask("/api/rewards/wallet");
    ask("/api/rewards/credits?limit=100");
    fetchCode("wallet");
  } else if (pathname === "/" && !search && (!hash || hash === "#/" || hash.startsWith("#video-"))) {
    ask("/api/media/feed");
    fetchCode("home");
  }
}
