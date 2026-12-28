// What stands beside a dance's video on a computer. Ways to fail: a dance is
// credited to the author of another video, a missing answer invents a dancer,
// or an unreadable profile hides the rest.
import { afterEach, expect, test, vi } from "vitest";
import { danceReferenceIdForMedia } from "../../../packages/community-media/choreography.ts";
import { danceDetails, type DancePublicFacts } from "../src/dance/production.tsx";
import { fallbackUserName } from "../src/shell/fallback-name.ts";

const hex = (digit: string) => "0x" + digit.repeat(64);
const communityId = hex("1"), songKey = hex("2"), postId = hex("3");
const mine = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
const item = (id: string, authorId: string) => ({
  id, songKey, songPostId: postId, songRevision: 1, title: "Harbor Lights", artist: "The Tidewater",
  authorId, readyAt: 1, playbackUrl: "/v", durationMs: 9000,
});
const target = {
  communityId, songKey,
  reference: { id: danceReferenceIdForMedia({ communityId, songKey, resourceId: mine }) },
};
const facts = (name: string | null | Error): DancePublicFacts => ({
  songs: () => [],
  profiles: () => ({
    public: async () => {
      if (name instanceof Error) throw name;
      return { displayName: name } as never;
    },
  }),
});
const serve = (...pages: ReturnType<typeof item>[][]) =>
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const at = Number(new URL(String(input), "https://community.test").searchParams.get("cursor") ?? 0);
    return Response.json({
      version: "pirate.community-media/1", items: pages[at], cursor: at + 1 < pages.length ? String(at + 1) : null,
    });
  }));
const read = (from: DancePublicFacts, asked = target as Parameters<typeof danceDetails>[1]) =>
  danceDetails(from, asked, postId, new AbortController().signal);
afterEach(() => vi.unstubAllGlobals());

test("names the author of the video the dance came from, also on a later page", async () => {
  serve([item(other, hex("a"))], [item(mine, hex("b"))]);
  expect(await read(facts("wavemaker.pirate"))).toMatchObject({ artist: "The Tidewater", dancer: "wavemaker.pirate" });
});
test("an unreadable or empty profile leaves the usual name for an account", async () => {
  serve([item(mine, hex("b"))]);
  expect((await read(facts(null))).dancer).toBe(fallbackUserName(hex("b")));
  expect((await read(facts(new Error("offline")))).dancer).toBe(fallbackUserName(hex("b")));
});
test("names nobody when the video is not there or the dance is the song's own", async () => {
  serve([item(other, hex("a"))]);
  expect((await read(facts("wavemaker.pirate"))).dancer).toBeUndefined();
  expect((await read(facts("wavemaker.pirate"), { ...target, reference: null })).dancer).toBeUndefined();
});
