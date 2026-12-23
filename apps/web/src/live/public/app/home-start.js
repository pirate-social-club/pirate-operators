// A same-origin deferred script runs before the app's module graph is ready.
(() => {
  if (location.pathname !== "/" || location.search ||
      (location.hash && location.hash !== "#/")) return;

  const read = (path, credentials) => {
    const answer = fetch(path, {
      cache: "no-store",
      credentials,
      headers: { accept: "application/json" },
    });
    // The app handles a rejected read when it takes ownership.
    answer.catch(() => undefined);
    return answer;
  };
  window.homeStart = {
    at: performance.now(),
    feed: read("/api/media/feed", "omit"),
    config: read("/.well-known/pirate-client.json", "same-origin"),
    community: read("/api/public/community", "same-origin"),
  };
})();
