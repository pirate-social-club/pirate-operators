import { songKeyOf } from "../../../../packages/protocol/records.ts";

export interface DanceHomeSongIdentity {
  readonly chainId: number;
  readonly postsContract: `0x${string}`;
  readonly communityId: `0x${string}`;
}

export interface DanceHomePublicSong {
  readonly manifest: {
    readonly postId: string;
  };
}

const BYTES32_HEX = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_HEX = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export function parseCommunitySongIdentity(
  raw: unknown,
  expectedCommunityId: string,
): DanceHomeSongIdentity | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as {
    chainId?: unknown;
    postsContract?: unknown;
    communityId?: unknown;
  };
  if (
    typeof candidate.chainId !== "number" ||
    !Number.isSafeInteger(candidate.chainId) ||
    candidate.chainId <= 0
  ) {
    return null;
  }
  if (
    typeof candidate.postsContract !== "string" ||
    !ADDRESS_HEX.test(candidate.postsContract) ||
    candidate.postsContract.toLowerCase() === ZERO_ADDRESS
  ) {
    return null;
  }
  if (
    typeof candidate.communityId !== "string" ||
    !BYTES32_HEX.test(candidate.communityId) ||
    !BYTES32_HEX.test(expectedCommunityId) ||
    candidate.communityId.toLowerCase() !== expectedCommunityId.toLowerCase()
  ) {
    return null;
  }
  return {
    chainId: candidate.chainId,
    postsContract: candidate.postsContract.toLowerCase() as `0x${string}`,
    communityId: candidate.communityId.toLowerCase() as `0x${string}`,
  };
}

/** Resolve a public media feed item's derived songKey back to the matching
 * community song's canonical postId using the verified community config. */
export function resolveDanceHomeSongPostId(
  songKey: string,
  posts: readonly DanceHomePublicSong[],
  identity: DanceHomeSongIdentity | null,
): string | null {
  if (!identity || !BYTES32_HEX.test(songKey)) return null;
  const target = songKey.toLowerCase();
  for (const post of posts) {
    const postId = post.manifest.postId;
    if (!BYTES32_HEX.test(postId)) continue;
    const derived = songKeyOf({
      chainId: identity.chainId,
      posts: identity.postsContract,
      communityId: identity.communityId,
      postId: postId.toLowerCase() as `0x${string}`,
    }).toLowerCase();
    if (derived === target) return postId;
  }
  return null;
}

export async function fetchCommunitySongIdentity(
  expectedCommunityId: string,
  transport: typeof fetch = fetch,
): Promise<DanceHomeSongIdentity | null> {
  if (!BYTES32_HEX.test(expectedCommunityId)) return null;
  try {
    const response = await transport("/.well-known/pirate-community.json", {
      credentials: "omit",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as unknown;
    return parseCommunitySongIdentity(raw, expectedCommunityId);
  } catch {
    return null;
  }
}
