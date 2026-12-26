// The .eth listener page shows a song's artist in the list and player, and the
// account's display name only where a song has no artist.
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";

const canonicalOrigin = "https://community.example";
const communityId = "0x" + "2".repeat(64);
const authorId = "0x" + "4".repeat(64);
const withArtistId = "0x" + "5".repeat(64);
const withoutArtistId = "0x" + "6".repeat(64);
const originalPath = location.href;
const appLink = `${canonicalOrigin}/?listenerCommunity=${communityId}&listenerOrigin=${encodeURIComponent(canonicalOrigin)}`;

afterEach(() => {
  history.replaceState(null, "", originalPath);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([true, false])("listener shows artists and public players, with app navigation only when pinned (%s)", async (pinned) => {
  vi.resetModules();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const songWithArtist = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: withArtistId,
      authorId,
      title: "Midnight Brass",
      language: "en",
      rating: "general",
    },
    audioUrl: `/api/public/posts/${withArtistId}/audio`,
    artist: "Harbor Quartet",
    postUrl: `/#song-${withArtistId}`,
    transactionHash: "0x" + "a".repeat(64),
  };
  const songWithoutArtist = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: withoutArtistId,
      authorId,
      title: "Opening Tune",
      language: "en",
      rating: "general",
    },
    audioUrl: `/api/public/posts/${withoutArtistId}/audio`,
    postUrl: `/#song-${withoutArtistId}`,
    transactionHash: "0x" + "b".repeat(64),
  };

  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let changed = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/pirate-client.json") {
      await pending;
      return Response.json({
        schema: "pirate.community-client-config/1",
        communityId: changed ? "0x" + "9".repeat(64) : communityId,
        canonicalOrigin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
    }
    if (url.pathname === "/api/public/community") {
      return Response.json({
        communityId,
        name: "Music Club",
        description: "Public songs.",
        lang: "en",
        dir: "ltr",
      });
    }
    if (url.pathname === "/api/feed") {
      return Response.json({
        schema: "pirate.community-feed/1",
        communityId,
        posts: [songWithArtist, songWithoutArtist],
      });
    }
    if (url.pathname === "/api/public/authors") {
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId,
            authorId,
            revision: 1,
            displayName: "Community Account",
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
    }
    if (url.pathname === `/api/public/posts/${withArtistId}`) {
      return Response.json(songWithArtist);
    }
    if (url.pathname === `/api/public/posts/${withoutArtistId}`) {
      return Response.json(songWithoutArtist);
    }
    throw new Error(`unexpected fetch: ${url.href}`);
  });

  history.replaceState(null, "", "/?extra=discard&listenerCommunity=discard#/");
  const configEl = document.createElement("script");
  configEl.id = "pirate-listener-config";
  configEl.type = "application/json";
  configEl.textContent = JSON.stringify({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId: pinned ? communityId : undefined,
  });
  const appEl = document.createElement("div");
  appEl.id = "app";
  document.body.append(configEl, appEl);

  await import("../src/listener/entry.tsx");

  flush();
  const signIn = () => appEl.querySelector<HTMLAnchorElement>("a[data-action='sign-in']");
  expect(signIn()).toBeNull();
  release();
  const retry = await vi.waitFor(() => {
    flush();
    const action = [...appEl.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again");
    expect(action).toBeDefined();
    return action!;
  });
  expect(signIn()).toBeNull();
  changed = false;
  retry.click();
  flush();
  expect(signIn()).toBeNull();

  const withArtistCard = await vi.waitFor(() => {
    flush();
    const card = appEl.querySelector<HTMLElement>(`[data-community-post="${withArtistId}"]`);
    expect(card).not.toBeNull();
    return card!;
  });
  const withoutArtistCard = appEl.querySelector<HTMLElement>(
    `[data-community-post="${withoutArtistId}"]`,
  )!;

  expect(signIn()?.href).toBe(pinned ? `${appLink}#/` : undefined);
  expect(withArtistCard.querySelectorAll(`a[href="${appLink}#song-${withArtistId}"]`)).toHaveLength(pinned ? 2 : 0);

  // In the list: artist appears for the song with artist; account name does not.
  expect(withArtistCard.textContent).toContain("Harbor Quartet");
  expect(withArtistCard.textContent).not.toContain("Community Account");
  expect(withArtistCard.textContent).not.toContain("Unknown author");
  expect(withArtistCard.querySelector(`a[href="${appLink}#profile-${authorId}"]`)).toBeNull();

  // In the list: account name appears where the song has no artist.
  expect(withoutArtistCard.textContent).toContain("Community Account");
  expect(withoutArtistCard.textContent).not.toContain("Harbor Quartet");
  expect(withoutArtistCard.querySelectorAll(`a[href="${appLink}#profile-${authorId}"]`)).toHaveLength(pinned ? 1 : 0);
  if (!pinned) expect(appEl.querySelector(`a[href^="${canonicalOrigin}/?"]`)).toBeNull();

  // In the song player detail view for the song with artist.
  location.hash = `#song-${withArtistId}`;
  window.dispatchEvent(new Event("hashchange"));
  const detailWithArtist = await vi.waitFor(() => {
    flush();
    const article = appEl.querySelector<HTMLElement>(`[data-community-post="${withArtistId}"]`);
    expect(article?.querySelector("h1")?.textContent).toContain("Midnight Brass");
    return article!;
  });
  expect(signIn()?.href).toBe(pinned ? `${appLink}#song-${withArtistId}` : undefined);
  expect(detailWithArtist.textContent).toContain("Harbor Quartet");
  expect(detailWithArtist.textContent).not.toContain("Community Account");

  // In the song player detail view for the song without artist.
  location.hash = `#song-${withoutArtistId}`;
  window.dispatchEvent(new Event("hashchange"));
  const detailWithoutArtist = await vi.waitFor(() => {
    flush();
    const article = appEl.querySelector<HTMLElement>(`[data-community-post="${withoutArtistId}"]`);
    expect(article?.querySelector("h1")?.textContent).toContain("Opening Tune");
    return article!;
  });
  expect(detailWithoutArtist.textContent).toContain("Community Account");
  expect(detailWithoutArtist.textContent).not.toContain("Harbor Quartet");
});
