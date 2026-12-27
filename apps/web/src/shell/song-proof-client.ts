import type { PublicSongView } from "../api-contract.ts";
import { memberFetch } from "../live/member-service.ts";

/** The public service verifies the publication. Bind its answer to the feed,
 * including the original author and transaction, even after a title edit. */
export async function readSongAudioCid(communityId: string, song: PublicSongView, signal: AbortSignal) {
  const { postId, authorId } = song.manifest;
  if (!/^0x[0-9a-f]{64}$/.test(postId)) throw new Error("Invalid song");
  const response = await memberFetch(`/api/public/posts/${postId}/proof`, {
    credentials: "omit", cache: "no-store", redirect: "error", signal,
  });
  if (!response.ok) throw new Error("Song proof unavailable");
  const { schema, transactionHash, post } = await response.json();
  if (schema !== "pirate.community-publication-proof/1" ||
      !song.transactionHash || transactionHash !== song.transactionHash ||
      post?.communityId !== communityId || post.postId !== postId || post.authorId !== authorId ||
      !Array.isArray(post.media)) throw new Error("Song proof mismatch");
  const audio = post.media.filter((item: { role: string }) => item.role === "audio");
  if (audio.length !== 1) throw new Error("Expected one audio file");
  const { ipfsUri } = await import("../../../../packages/community/manifest-core.ts");
  signal.throwIfAborted();
  return ipfsUri(audio[0].uri).slice("ipfs://".length);
}
