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

/** For public reading, for removals, for a broadcast that already runs, for
 * signing in and for private practice. The whole Directory read has passed and
 * only its safe block is older than the limit. That is a chain that is slow to
 * confirm, and no refusal, if its newest block is young and still names the
 * very same configuration. A stopped chain, another configuration and every
 * other reason stay the refusal they are. */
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
  ["GET", /^\/api\/profile\/operator\/blocked$/],
  ["GET", /^\/api\/profile\/operator\/block\/0x[0-9a-f]{64}$/],
  ["POST", /^\/api\/profile\/operator\/block\/0x[0-9a-f]{64}$/],
  ["POST", /^\/api\/profile\/operator\/remove-media$/],
] as const;
/** Whether this request only takes something away from this site, or is what a
 * page asks to offer that: who is signed in, the author's own videos, notices,
 * blocked accounts and profile picture removal. As long as the site can be
 * read, its author or the community owner can do that. Every check of who asks
 * stays live, and the session offers nothing else (`onlySlow`). */
export function takingAway(request: Request) {
  const { pathname } = new URL(request.url);
  return REMOVALS.some(([method, path]) => request.method === method && path.test(pathname));
}

const BROADCAST = [
  ["POST", /^\/api\/live-chat\/0x[0-9a-f]{64}$/],
  // Viewers: the page, the playlist and the segments, live and as a replay.
  ["GET", /^\/api\/public\/live\/0x[0-9a-f]{64}(?:\/[^/]+)?$/],
  ["HEAD", /^\/api\/public\/live\/0x[0-9a-f]{64}(?:\/[^/]+)?$/],
  ["GET", /^\/api\/public\/live-post\/[a-z0-9][a-z0-9-]{1,80}$/],
  // The host: finding it again, its state, its media, its pulse and its end.
  ["GET", /^\/api\/live\/active$/],
  ["GET", /^\/api\/live\/broadcast\/[a-f0-9-]{36}(?:\/journal)?$/],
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

const SONG = "0x[0-9a-f]{64}";
const PRACTICE = [
  // Signing in reads the member's own wallet and this server's database.
  ["POST", /^\/api\/auth\/(?:challenge|verify)$/],
  // What a page offers. Posting and prizes stay off in it (`onlySlow`).
  ["GET", /^\/api\/capabilities$/],
  ["GET", /^\/api\/study\/(?:song|lessons(?:\/.+)?)$/],
  ["POST", /^\/api\/study\/lessons(?:\/.+)?$/],
  // A spoken answer.
  ["PUT", /^\/api\/study\/lessons\/[^/]+\/attempts\/[^/]+\/audio$/],
  ["GET", new RegExp(`^/api/public/posts/${SONG}/karaoke$`)],
  ["GET", new RegExp(`^/api/karaoke/posts/${SONG}/instrumental$`)],
  ["GET", /^\/(?:api\/karaoke\/)?attempt$/],
  ["POST", /^\/api\/karaoke\/(?:tickets|history)$/],
  ["GET", /^\/api\/dance\/(?:catalogue|reference|latest)$/],
  ["GET", new RegExp(`^/api/dance/(?:songs|reviews)/${SONG}$`)],
  ["GET", new RegExp(`^/api/dance/captures/${SONG}/(?:access|guide)$`)],
  ["POST", /^\/api\/dance\/(?:captures|reviews)$/],
  ["POST", new RegExp(`^/api/dance/reviews/${SONG}/withdraw$`)],
] as const;
const RECORDING = /^\/api\/media\/([a-f0-9-]{36})(?:\/(?:upload|playback|retry))?$/;

/** What a small JSON request says, read from a copy of it. It is read at once
 * and never waits for the other copy: a body given up in one of two copies
 * ends only when the other is given up too. */
export async function intentOf(copy: ReadableStream<Uint8Array> | null): Promise<unknown> {
  const reader = copy?.getReader(),
    decoder = new TextDecoder();
  let text = "",
    total = 0;
  for (;;) {
    const part = await reader?.read();
    if (!part || part.done) break;
    if ((total += part.value.byteLength) > 8192) {
      void reader!.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

/** Whether this request signs somebody in or belongs to private practice:
 * Study, Karaoke, and a Dance take until somebody decides on it. Not named
 * here: verdicts, a later change of the choice to publish, the queue and the
 * switches of the community owner, and any video for the public. A take's
 * consent can say to show it once it passes; only the verdict does that. Every signed-in member may post
 * those, so what the request or its stored row says it is for decides.
 *
 * Made before the request is answered, because its body can be read only once. */
export function practising(request: Request, db: D1Database, communityId: string) {
  const { pathname } = new URL(request.url),
    { method } = request,
    // The setup asks whether the site is complete, posting included.
    setup = request.headers.has("X-Pirate-Setup-Nonce"),
    reserving = method === "POST" && pathname === "/api/media"
      ? intentOf(request.clone().body).catch(() => null)
      : undefined;
  let answer: Promise<boolean> | undefined;
  const ask = async () => {
    if (setup) return false;
    if (reserving)
      return ((await reserving) as { purpose?: unknown } | null)?.purpose === "private-review";
    const recording = RECORDING.exec(pathname)?.[1];
    if (recording) return new MediaRepository(db, communityId).isPrivateRecording(recording);
    return PRACTICE.some(([verb, path]) => method === verb && path.test(pathname));
  };
  return () => (answer ??= ask());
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

/** Whether this request only reads what everybody may see. */
export async function publicReading(request: Request, db: D1Database, communityId: string) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (publicPage(request)) return true;
  const { pathname } = new URL(request.url);
  const clip = /^\/api\/media\/([a-f0-9-]{36})\/playback$/.exec(pathname)?.[1];
  return clip !== undefined && (await new MediaRepository(db, communityId).isPublicClip(clip));
}
