// Runs before the application, as a file of its own. What every page asks
// first leaves while the application's code is still on the way. Nothing here
// reads an answer: the page takes each one in place of its own request, and
// shows a member's only once the session is known.
import type { EarlyReads } from "./early-read.ts";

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
  // A dance page names its member by the private account of the profile.
  if (location.pathname.startsWith("/dance/")) ask("/api/profile/owner");
}
