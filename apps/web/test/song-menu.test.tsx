// The proof can belong to a different publication or outlive the selected song.
// The manifest, artwork and lyrics also have CIDs. None is an audio fallback.
import { afterEach, expect, test, vi } from "vitest";
import type { PublicSongView } from "../src/api-contract.ts";
import { readSongAudioCid } from "../src/shell/song-proof-client.ts";

const communityId = "0x" + "1".repeat(64);
const song: PublicSongView = {
  manifest: {
    schema: "pirate.community-post/3", postId: "0x" + "2".repeat(64),
    authorId: "0x" + "3".repeat(64), title: "Song", language: "en", rating: "general",
  },
  transactionHash: "0x" + "4".repeat(64), postUrl: "/song", audioUrl: "/audio",
};
const cid = "bafkreifc2yn3rmqyexqzynj7fudqgdf73k3bmhwj7birrk7w7rqcgcerqy";
const audio = { role: "audio", uri: "ipfs://" + cid };
const lyrics = { role: "lyrics", uri: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku" };
const post = { ...song.manifest, communityId, revision: 1, media: [lyrics, audio] };
const proof = { schema: "pirate.community-publication-proof/1", transactionHash: song.transactionHash, post };

afterEach(() => { vi.unstubAllGlobals(); });

test.each([
  ["wrong proof", { ...proof, schema: "unknown" }],
  ["different publication", { ...proof, transactionHash: communityId }],
  ["different community", { ...proof, post: { ...post, communityId: post.authorId } }],
  ["different song", { ...proof, post: { ...post, postId: communityId } }],
  ["different author", { ...proof, post: { ...post, authorId: communityId } }],
  ["missing media", { ...proof, post: { ...post, media: null } }],
  ["lyrics only", { ...proof, post: { ...post, media: [lyrics] } }],
  ["ambiguous audio", { ...proof, post: { ...post, media: [audio, audio] } }],
  ["bare text", { ...proof, post: { ...post, media: [{ ...audio, uri: cid }] } }],
  ["path", { ...proof, post: { ...post, media: [{ ...audio, uri: audio.uri + "/file" }] } }],
  ["invalid CID", { ...proof, post: { ...post, media: [{ ...audio, uri: "ipfs://bad" }] } }],
] as const)("no CID from %s", async (_, body) => {
  vi.stubGlobal("fetch", async () => Response.json(body));
  await expect(readSongAudioCid(communityId, song, new AbortController().signal)).rejects.toThrow();
});

test("a refused or superseded proof never supplies the CID", async () => {
  const pending = new AbortController();
  vi.stubGlobal("fetch", async () => Response.json(proof, { status: 403 }));
  await expect(readSongAudioCid(communityId, song, pending.signal)).rejects.toThrow();
  vi.stubGlobal("fetch", async () => {
    pending.abort();
    return Response.json(proof);
  });
  await expect(readSongAudioCid(communityId, song, pending.signal)).rejects.toThrow();
});

test("a title correction keeps the same publication and reads the public proof anonymously", async () => {
  const send = vi.fn(async () => Response.json(proof));
  vi.stubGlobal("fetch", send);
  const updated = { ...song, manifest: { ...song.manifest, title: "Corrected" } };
  await expect(readSongAudioCid(communityId, updated, new AbortController().signal)).resolves.toBe(cid);
  expect(send).toHaveBeenCalledWith("/api/public/posts/" + post.postId + "/proof",
    expect.objectContaining({ credentials: "omit", redirect: "error", cache: "no-store" }));
});
