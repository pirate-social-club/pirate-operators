import { songKeyOf } from "../../../../packages/protocol/records.ts";

/** A video names its song by the key its contract gives it, never by its post. */
export interface SongIdentity {
  readonly chainId: number;
  readonly posts: `0x${string}`;
  readonly communityId: `0x${string}`;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const cachedIdentities = new Map<string, SongIdentity>();

/** Derive song identity synchronously from already-loaded songs when possible,
 * avoiding a live-chain RPC fetch to /.well-known/pirate-community.json. */
export function songIdentityFromSongs(
  communityId: string,
  songs: readonly { readonly practice?: { readonly chainId: number; readonly postsContract: string } }[],
): SongIdentity | null {
  if (!BYTES32.test(communityId)) return null;
  for (const song of songs) {
    const chainId = song.practice?.chainId;
    const postsContract = song.practice?.postsContract;
    if (
      typeof chainId === "number" &&
      Number.isSafeInteger(chainId) &&
      chainId > 0 &&
      typeof postsContract === "string" &&
      ADDRESS.test(postsContract.toLowerCase())
    ) {
      return {
        chainId,
        posts: postsContract.toLowerCase() as `0x${string}`,
        communityId: communityId as `0x${string}`,
      };
    }
  }
  return null;
}

/** Null unless the community's own document says it is this community. */
export async function readSongIdentity(
  communityId: string,
  transport: typeof fetch = fetch,
): Promise<SongIdentity | null> {
  if (transport === fetch) {
    const cached = cachedIdentities.get(communityId);
    if (cached) return cached;
  }
  try {
    const response = await transport("/.well-known/pirate-community.json", {
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) return null;
    const config = (await response.json()) as Record<string, unknown>;
    const { chainId, postsContract } = config;
    if (
      config.communityId !== communityId ||
      !BYTES32.test(communityId) ||
      typeof chainId !== "number" ||
      !Number.isSafeInteger(chainId) ||
      chainId <= 0 ||
      typeof postsContract !== "string" ||
      !ADDRESS.test(postsContract.toLowerCase())
    )
      return null;
    const found: SongIdentity = {
      chainId,
      posts: postsContract.toLowerCase() as `0x${string}`,
      communityId: communityId as `0x${string}`,
    };
    if (transport === fetch) cachedIdentities.set(communityId, found);
    return found;
  } catch {
    return null;
  }
}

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
