import type { PublicClient } from "viem";
import { insist } from "../packages/community/common.ts";
import { directoryV3Abi, type Web2DirectoryProfile } from "../packages/community/web2-directory.ts";
import type {
  readWeb2Community,
  Web2EligibilityPolicy,
} from "../packages/community/web2-directory-reader.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";

type DirectoryRead = Pick<
  Awaited<ReturnType<typeof readWeb2Community>>,
  "config" | "configurationEvidence" | "eligibility"
>;

/** For public reading, for removals and for a broadcast that already runs. The
 * whole Directory read has passed and only its safe block is older than the
 * limit. That is a chain that is slow to confirm, and no refusal, if its newest
 * block is young and still names the very same configuration. A stopped chain,
 * another configuration and every other reason stay the refusal they are. */
export async function requireOnlySlow(
  client: PublicClient,
  profile: Web2DirectoryProfile,
  { eligibility, config, configurationEvidence }: DirectoryRead,
  policy: Web2EligibilityPolicy,
) {
  if (eligibility.status === "available") return;
  insist(eligibility.reason === "safe_block_stale", "community_authority_unavailable", 503);
  const [chainId, latest] = await Promise.all([
    client.getChainId(),
    client.getBlock({ blockTag: "latest" }),
  ]);
  insist(chainId === profile.chainId, "wrong_application_chain", 503);
  insist(
    newestIsYoung(latest.timestamp, policy.now(), policy.maxSafeBlockAgeSeconds),
    "community_authority_unavailable",
    503,
  );
  // One block back, as for every read of posts: not every node has the newest.
  // By its hash: a node without that block fails, and answers for no older one.
  const community = await client.readContract({
    address: profile.directory,
    abi: directoryV3Abi,
    functionName: "getCommunity",
    args: [profile.communityId],
    blockHash: latest.parentHash,
    requireCanonical: true,
  });
  insist(
    community.configurationRevision === BigInt(config.configurationRevision) &&
      community.configuration.sha256Digest === configurationEvidence.log.args.sha256Digest,
    "community_configuration_changed",
    503,
  );
}

/** The newest block has no delay of its own, so this server's clock may be a
 * moment behind it. More than that is a wrong block or a wrong clock. */
const CLOCK_LEEWAY_SECONDS = 5n;
export function newestIsYoung(timestamp: bigint, now: bigint, limit: bigint) {
  return now - timestamp <= limit && timestamp - now <= CLOCK_LEEWAY_SECONDS;
}

const REMOVALS = [
  ["GET", /^\/api\/session$/],
  ["GET", /^\/api\/media$/],
  // Else the owner's alert that the chain cannot be read is missing just then.
  ["GET", /^\/api\/notifications$/],
  ["DELETE", /^\/api\/media\/[a-f0-9-]{36}$/],
  ["POST", /^\/api\/media\/[a-f0-9-]{36}\/revoke$/],
  ["POST", /^\/api\/operator\/songs\/0x[0-9a-f]{64}\/withdraw$/],
] as const;
/** Whether this request only takes something away from this site, or is what a
 * page asks to offer that: who is signed in, the author's own videos and notices. As long
 * as the site can be read, its author or the community owner can do that. Every
 * check of who asks stays, and the session offers nothing else (`onlySlow`). */
export function takingAway(request: Request) {
  const { pathname } = new URL(request.url);
  return REMOVALS.some(([method, path]) => request.method === method && path.test(pathname));
}

const BROADCAST = [
  // Viewers: the page, the playlist and the segments, live and as a replay.
  ["GET", /^\/api\/public\/live\/0x[0-9a-f]{64}(?:\/[^/]+)?$/],
  ["HEAD", /^\/api\/public\/live\/0x[0-9a-f]{64}(?:\/[^/]+)?$/],
  ["GET", /^\/api\/public\/live-post\/[a-z0-9][a-z0-9-]{1,80}$/],
  // The host: finding it again, its state, its media, its pulse and its end.
  ["GET", /^\/api\/live\/active$/],
  ["GET", /^\/api\/live\/broadcast\/[a-f0-9-]{36}$/],
  ["PUT", /^\/api\/live\/broadcast\/[a-f0-9-]{36}\/file\/[^/]+$/],
  ["POST", /^\/api\/live\/broadcast\/[a-f0-9-]{36}\/(?:heartbeat|resume|end)$/],
] as const;
/** Whether this request belongs to a broadcast that was started before. Each of
 * these needs its stored row, and the host's ones the host's own session and,
 * where it was paid for, the stored purchase. Setting one up, paying for it and
 * starting it are other routes and stay strict. */
export function runningBroadcast(request: Request) {
  const { pathname } = new URL(request.url);
  return BROADCAST.some(([method, path]) => request.method === method && path.test(pathname));
}

const PUBLIC_PATHS = new Set([
  "/.well-known/pirate-client.json",
  "/api/capabilities/opening",
  "/api/feed",
  "/api/public/community",
  "/api/public/songs",
  "/api/public/community/avatar.jpg",
  "/api/public/community/cover.jpg",
  "/api/media/feed",
  "/api/public/study/results",
  "/api/public/karaoke/results",
  "/api/public/dance/verdicts",
]);
const PUBLIC_RESOURCES = [
  // A song by its link, which may be older than the feed lists, and its files.
  /^\/api\/public\/posts\/0x[0-9a-f]{64}(?:\/(?:audio|proof|artwork))?$/,
  /^\/api\/public\/study-reference\/0x[0-9a-f]{64}\/0x[0-9a-f]{64}$/,
  /^\/api\/public\/authors(?:\/|$)/,
];

/** Whether this address shows only what everybody may see. That of a clip does
 * not say so: the clip may be private. */
export function publicPage(request: Request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const { pathname } = new URL(request.url);
  return PUBLIC_PATHS.has(pathname) || PUBLIC_RESOURCES.some((path) => path.test(pathname));
}

/** Whether this request only reads what everybody may see. Anything that is
 * not named here needs a young safe block: members' own work, posting, prizes,
 * payments and everything this server signs. */
export async function publicReading(request: Request, db: D1Database, communityId: string) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (publicPage(request)) return true;
  const { pathname } = new URL(request.url);
  const clip = /^\/api\/media\/([a-f0-9-]{36})\/playback$/.exec(pathname)?.[1];
  return clip !== undefined && (await new MediaRepository(db, communityId).isPublicClip(clip));
}
