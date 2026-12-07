// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { DanceHomeRoute } from "../src/media/dance-home-route.tsx";
import type { DanceHomePublicSong } from "../src/media/dance-home-song-resolution.ts";

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481" as const;
const OTHER_COMMUNITY_ID =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const POSTS_CONTRACT =
  "0x45dba0800412fb78ea5cedf7147e924f14d3c890" as const;
const POST_ID =
  "0x99d539e1562f5911da2f4f7fe6a9366d4dd49263b58168c0a9b26a18c023b17d" as const;

const DERIVED_SONG_KEY = songKeyOf({
  chainId: 6343,
  posts: POSTS_CONTRACT,
  communityId: COMMUNITY_ID,
  postId: POST_ID,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeThreeClipFeed() {
  return {
    version: MEDIA_VERSION,
    items: [
      {
        id: "00000000-0000-4000-8000-000000000201",
        songKey: DERIVED_SONG_KEY,
        songRevision: 1,
        title: "Harbor Signal · Clip 1",
        readyAt: 1796582400000,
        playbackUrl: "/api/media/00000000-0000-4000-8000-000000000201/playback",
        durationMs: 4000,
      },
      {
        id: "00000000-0000-4000-8000-000000000202",
        songKey: DERIVED_SONG_KEY,
        songRevision: 1,
        title: "Harbor Signal · Clip 2",
        readyAt: 1796582300000,
        playbackUrl: "/api/media/00000000-0000-4000-8000-000000000202/playback",
        durationMs: 4000,
      },
      {
        id: "00000000-0000-4000-8000-000000000203",
        songKey: DERIVED_SONG_KEY,
        songRevision: 1,
        title: "Harbor Signal · Clip 3",
        readyAt: 1796582200000,
        playbackUrl: "/api/media/00000000-0000-4000-8000-000000000203/playback",
        durationMs: 4000,
      },
    ],
    cursor: null,
  };
}

describe("DanceHomeRoute derived songKey navigation", () => {
  let dispose: (() => void) | undefined;
  let host: HTMLDivElement | undefined;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    host?.remove();
    host = undefined;
  });

  it("maps derived songKeyOf values from /api/media/feed back to #song-<postId> on Song pill and right-rail Song taps", async () => {
    expect(DERIVED_SONG_KEY).not.toBe(POST_ID);
    const opened: string[] = [];
    const transport: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/.well-known/pirate-community.json") {
        return Response.json({
          schema: "pirate.community-config/4",
          chainId: 6343,
          communityId: COMMUNITY_ID,
          postsContract: POSTS_CONTRACT,
        });
      }
      if (url.startsWith("/api/media/feed")) {
        return Response.json({
          version: MEDIA_VERSION,
          items: [
            {
              id: "00000000-0000-4000-8000-000000000201",
              songKey: DERIVED_SONG_KEY,
              songRevision: 1,
              title: "Harbor Signal",
              readyAt: 1796582400000,
              playbackUrl: "/api/media/00000000-0000-4000-8000-000000000201/playback",
              durationMs: 4000,
            },
            {
              id: "00000000-0000-4000-8000-000000000202",
              // Deliberately raw postId (not a derived key): must fall back to /#/songs.
              songKey: POST_ID,
              songRevision: 1,
              title: "Unmatched Raw Key",
              readyAt: 1796582300000,
              playbackUrl: "/api/media/00000000-0000-4000-8000-000000000202/playback",
              durationMs: 4000,
            },
          ],
          cursor: null,
        });
      }
      return new Response(null, { status: 404 });
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <DanceHomeRoute
          communityId={COMMUNITY_ID}
          posts={[{ manifest: { postId: POST_ID } }]}
          catalogPending={false}
          csrf={() => ""}
          onOpenSong={(href) => opened.push(href)}
          onBrowseSongs={() => {}}
          transport={transport}
        />
      ),
      host,
    );
    await flush();

    const songPill = host.querySelector<HTMLButtonElement>(
      `[data-media-song-link="${DERIVED_SONG_KEY}"]`,
    );
    expect(songPill).not.toBeNull();
    songPill!.click();
    await flush();

    const railButton = host.querySelector<HTMLButtonElement>(
      `[data-media-rail-song="${DERIVED_SONG_KEY}"]`,
    );
    expect(railButton).not.toBeNull();
    railButton!.click();
    await flush();

    const rawKeyPill = host.querySelector<HTMLButtonElement>(
      `[data-media-song-link="${POST_ID}"]`,
    );
    expect(rawKeyPill).not.toBeNull();
    rawKeyPill!.click();
    await flush();

    expect(opened).toEqual([
      `#song-${POST_ID}`,
      `#song-${POST_ID}`,
      "/#/songs",
    ]);
  });

  it("preserves an immediate first tap on the third visible song chip until community feed and identity finish loading", async () => {
    const opened: string[] = [];
    const identityGate = deferred<Response>();
    const [catalogPending, setCatalogPending] = createSignal(true);
    const [communityId, setCommunityId] = createSignal("");
    const [posts, setPosts] = createSignal<readonly DanceHomePublicSong[]>([]);

    const transport: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/.well-known/pirate-community.json") {
        return identityGate.promise;
      }
      if (url.startsWith("/api/media/feed")) {
        return Response.json(makeThreeClipFeed());
      }
      return new Response(null, { status: 404 });
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <DanceHomeRoute
          communityId={communityId()}
          posts={posts()}
          catalogPending={catalogPending()}
          csrf={() => ""}
          onOpenSong={(href) => opened.push(href)}
          onBrowseSongs={() => {}}
          transport={transport}
        />
      ),
      host,
    );
    await flush();

    // Media feed is already rendered while community/feed bootstrap is still pending.
    const chips = host.querySelectorAll<HTMLButtonElement>("[data-media-song-link]");
    expect(chips.length).toBe(3);
    chips[2]!.click();
    await flush();
    expect(opened).toEqual([]);

    // Community bootstrap + feed arrive first while /.well-known/pirate-community.json is still held.
    setCommunityId(COMMUNITY_ID);
    setPosts([{ manifest: { postId: POST_ID } }]);
    setCatalogPending(false);
    await flush();
    expect(opened).toEqual([]);

    // Once community identity resolves, the preserved third-chip tap opens the exact song detail.
    identityGate.resolve(
      Response.json({
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: COMMUNITY_ID,
        postsContract: POSTS_CONTRACT,
      }),
    );
    await flush();
    expect(opened).toEqual([`#song-${POST_ID}`]);
  });

  it("respects navigating away before startup settles without firing a late song navigation", async () => {
    const opened: string[] = [];
    let browsedSongs = 0;
    const identityGate = deferred<Response>();
    const [catalogPending, setCatalogPending] = createSignal(true);
    const [communityId, setCommunityId] = createSignal("");
    const [posts, setPosts] = createSignal<readonly DanceHomePublicSong[]>([]);

    const transport: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/.well-known/pirate-community.json") {
        return identityGate.promise;
      }
      if (url.startsWith("/api/media/feed")) {
        return Response.json(makeThreeClipFeed());
      }
      return new Response(null, { status: 404 });
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <DanceHomeRoute
          communityId={communityId()}
          posts={posts()}
          catalogPending={catalogPending()}
          csrf={() => ""}
          onOpenSong={(href) => opened.push(href)}
          onBrowseSongs={() => {
            browsedSongs++;
            dispose?.();
            dispose = undefined;
          }}
          transport={transport}
        />
      ),
      host,
    );
    await flush();

    // Tap the third visible chip while startup is held, then navigate away via Songs.
    const chips = host.querySelectorAll<HTMLButtonElement>("[data-media-song-link]");
    chips[2]!.click();
    await flush();

    const songsNav = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Songs",
    );
    expect(songsNav).toBeDefined();
    songsNav!.click();
    await flush();
    expect(browsedSongs).toBe(1);

    // Late startup settlement must never override the user's navigation away.
    setCommunityId(COMMUNITY_ID);
    setPosts([{ manifest: { postId: POST_ID } }]);
    setCatalogPending(false);
    identityGate.resolve(
      Response.json({
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: COMMUNITY_ID,
        postsContract: POSTS_CONTRACT,
      }),
    );
    await flush();
    expect(opened).toEqual([]);
  });

  it("fails closed to /#/songs once startup settles with a mismatched community identity", async () => {
    const opened: string[] = [];
    const identityGate = deferred<Response>();
    const [catalogPending, setCatalogPending] = createSignal(true);
    const [communityId, setCommunityId] = createSignal("");
    const [posts, setPosts] = createSignal<readonly DanceHomePublicSong[]>([]);

    const transport: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/.well-known/pirate-community.json") {
        return identityGate.promise;
      }
      if (url.startsWith("/api/media/feed")) {
        return Response.json(makeThreeClipFeed());
      }
      return new Response(null, { status: 404 });
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <DanceHomeRoute
          communityId={communityId()}
          posts={posts()}
          catalogPending={catalogPending()}
          csrf={() => ""}
          onOpenSong={(href) => opened.push(href)}
          onBrowseSongs={() => {}}
          transport={transport}
        />
      ),
      host,
    );
    await flush();

    const chips = host.querySelectorAll<HTMLButtonElement>("[data-media-song-link]");
    chips[2]!.click();
    await flush();
    expect(opened).toEqual([]);

    setCommunityId(COMMUNITY_ID);
    setPosts([{ manifest: { postId: POST_ID } }]);
    setCatalogPending(false);
    identityGate.resolve(
      Response.json({
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: OTHER_COMMUNITY_ID,
        postsContract: POSTS_CONTRACT,
      }),
    );
    await flush();
    expect(opened).toEqual(["/#/songs"]);
  });
});
