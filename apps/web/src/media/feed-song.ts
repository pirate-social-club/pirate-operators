import { songKeyOf } from "../../../../packages/protocol/records.ts";
import { BYTES32, type SongIdentity } from "./feed-song-identity.ts";
export {
  readSongIdentity,
  songIdentityFromSongs,
  type SongIdentity,
} from "./feed-song-identity.ts";

/** Each song's post, by the key its videos carry. */
export function postsBySongKey(
  identity: SongIdentity | null,
  songs: readonly { readonly manifest: { readonly postId: string } }[],
): ReadonlyMap<string, string> {
  if (!identity) return new Map();
  return new Map(
    songs
      .map((song) => song.manifest.postId)
      .filter((postId) => BYTES32.test(postId))
      .map((postId) => [
        songKeyOf({ ...identity, postId: postId as `0x${string}` }),
        postId,
      ]),
  );
}
