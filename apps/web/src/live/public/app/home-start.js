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
  const start = window.homeStart = {
    at: performance.now(),
    feed: read("/api/media/feed", "omit"),
    config: read("/.well-known/pirate-client.json", "same-origin"),
    community: read("/api/public/community", "same-origin"),
  };

  // Read only copies. The app still validates the original responses.
  const copy = async (answer) => {
    const response = await answer;
    if (response.ok && window.homeStart === start) return response.clone().json();
  };
  Promise.all([copy(start.config), copy(start.community), copy(start.feed)])
    .then(([config, community, feed]) => {
      const item = feed?.items?.[0];
      if (window.homeStart !== start || location.pathname !== "/" || location.search ||
          (location.hash && location.hash !== "#/") ||
          config?.schema !== "pirate.community-client-config/1" ||
          config.canonicalOrigin !== location.origin || config.fixture === true ||
          config.publicVideo !== true || !config.communityId ||
          community?.communityId !== config.communityId || !Array.isArray(community.posts) ||
          community.livePosts?.some(post => post.state === "live") ||
          !/^[a-f0-9-]{36}$/.test(item?.id) ||
          item.playbackUrl !== "/api/media/" + item.id + "/playback") return;
      // Keep this element for the player. A separate fetch cannot satisfy its range request.
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      video.src = item.playbackUrl;
      start.video = video;
      const discard = setTimeout(() => {
        video.removeAttribute("src");
        video.load();
      }, 30_000);
      start.claim = () => clearTimeout(discard);
    }).catch(() => undefined);
})();
