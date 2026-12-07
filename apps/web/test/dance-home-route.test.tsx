// @vitest-environment jsdom
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { DanceHomeRoute } from "../src/media/dance-home-route.tsx";

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481" as const;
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

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
});
