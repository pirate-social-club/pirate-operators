import { BaseError, ContractFunctionRevertedError, ExecutionRevertedError } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { authorityRefused, ChainUnreachable, reported } from "./public-chain-watch.ts";
import {
  authorityGeneration,
  retireCommunity,
  retireOtherConfigurations,
} from "./public-result-local.ts";
import { PUBLIC_RESULT_FRESH_MS, type PublicResultStore } from "./public-result-store.ts";
import { publicPage } from "./public-slow-chain.ts";

const MEMBER_PATHS = new Set([
  "/api/session",
  "/api/study/song",
  "/api/study/lessons",
  "/api/dance/catalogue",
  "/api/rewards/offers",
  "/api/rewards/wallet",
  "/api/rewards/credits",
]);
const MEMBER_RESOURCES = [
  /^\/api\/public\/posts\/0x[0-9a-f]{64}\/karaoke$/,
  /^\/api\/karaoke\/posts\/0x[0-9a-f]{64}\/instrumental$/,
  /^\/api\/(?:dance|media)\/songs\/0x[0-9a-f]{64}$/,
  /^\/api\/study\/lessons\/[a-zA-Z0-9_-]{16,128}$/,
];

/** Whether this request only shows a member something, so that it may stand on
 * the configuration this process proved a moment ago. Who asks is still read
 * from the database every time. Not named here, and never to be: a request that
 * writes, signs, publishes or pays, or whose answer offers posting, as the
 * capabilities do. The Karaoke attempt is a GET that signs an open ticket again.
 * A Study lesson is here, and may ask the operator for a late grade or a result:
 * before that it reads the configuration live, in `confirmAuthority`. */
export function memberReading(request: Request) {
  // The setup asks whether what it has just changed is there.
  if (request.method !== "GET" || request.headers.has("X-Pirate-Setup-Nonce")) return false;
  const { pathname } = new URL(request.url);
  return MEMBER_PATHS.has(pathname) || MEMBER_RESOURCES.some((path) => path.test(pathname));
}

const SHOWN_PATHS = new Set(["/api/capabilities", "/api/notifications"]);
/** Whether the answer only shows something, so that what the chain said at the
 * very safe block it names now need not be asked again. Wider than
 * `memberReading`, because this answer is never older than a new one: it holds
 * for that block alone, and its age is judged every time. Whatever posts, pays,
 * signs, grants or decides is not here and asks everything. */
export const showsOnly = (request: Request) =>
  request.method === "GET" && !request.headers.has("X-Pirate-Setup-Nonce") &&
  (memberReading(request) || publicPage(request) || SHOWN_PATHS.has(new URL(request.url).pathname));

/** Whether a member asks if a video would be taken for this song. It proves the
 * configuration itself, and again at its end, and shares nothing with another
 * request. The post that may follow makes all its own checks. */
export const asksBeforePost = (request: Request) =>
  request.method === "POST" && !request.headers.has("X-Pirate-Setup-Nonce") &&
  /^\/api\/media\/songs\/0x[0-9a-f]{64}\/preflight$/.test(new URL(request.url).pathname);

/** What a request does with the configuration kept for reading: it stands on it,
 * it only keeps what it has proved, or it has nothing to do with it. */
export type KeptAuthority = "reused" | "renewed" | "untouched";
export const keptAuthority = (request: Request): KeptAuthority =>
  memberReading(request) ? "reused" : publicPage(request) ? "renewed" : "untouched";

const authorityKey = (communityId: string) => `authority:${communityId}`;
/** The configurations kept for reading, as a guess at what a live read will say. */
export const expectedAuthority = (store: PublicResultStore, communityId: string) => {
  const kept = store.peek<Authority>(authorityKey(communityId));
  return kept && structuredClone(kept.history);
};

interface Authority {
  readonly history: readonly CommunityConfig[];
  readonly provisional?: true;
  readonly once?: true;
}
/** Reads the community's configuration, and keeps it for members' reading as
 * long as a public answer lasts, 90 s. The scheduler's check of the public page
 * renews it every minute on the way. Only `reused` takes what is kept: every
 * other request reads the chain. Private media and whatever writes put nothing
 * into the store. Any request ends it with a refusal or another configuration. */
export async function reusedAuthority<T extends Authority>(
  store: PublicResultStore,
  communityId: string,
  use: KeptAuthority,
  read: () => Promise<T>,
): Promise<T> {
  const key = authorityKey(communityId),
    kept = use === "reused" ? store.peek<T>(key) : undefined;
  // Several requests share it, and none may change it for another.
  if (kept) return structuredClone(kept);
  const beforeGen = authorityGeneration(store, communityId);
  const startedAt = store.now();
  try {
    const value = await read();
    if (!value.provisional && !value.once) {
      const config = value.history.at(-1)!;
      const accepted = retireOtherConfigurations(store, config, startedAt, beforeGen);
      if (accepted && use !== "untouched")
        store.put(key, structuredClone({ ...value, config }), startedAt);
    }
    return value;
  } catch (error) {
    if (!store.unreachable(error)) {
      store.refuse(key, startedAt);
      if (authorityRefused(error)) {
        retireCommunity(store, communityId, startedAt);
      }
    }
    throw error;
  }
}

/** How old the configuration may get that a running broadcast stands on. It is
 * read again every 15 s beside the requests, so a host or a site that lost its
 * right on the chain stops within about that time. Only while the chain cannot
 * be asked does it get older, long enough to outlast an hour's outage, and then
 * everything stops. In that time a host who has just lost the right can go on
 * with this one broadcast and viewers can go on watching it or a replay. Nothing
 * is paid, started or signed for the chain on it: the storage is paid for, and
 * the host's session, the stored broadcast and its purchase are read from the
 * database for every request. */
export const RUNNING_LIVE_MAX_MS = 75 * 60_000;
/** After a reading that failed, the next one waits this long. */
const RUNNING_LIVE_RETRY_MS = 5_000;
const runningLiveKey = (communityId: string) => `runninglive:${communityId}`;
const lastAsked = new WeakMap<PublicResultStore, number>();

/** What starts a broadcast has just read this, so its first piece need not. */
export const keepForRunningLive = (store: PublicResultStore, config: CommunityConfig, startedAt: number) =>
  store.put(runningLiveKey(config.communityId), { config: structuredClone(config) }, startedAt);

/** Read-only peek at the kept running-Live configuration; never fills or renews it. */
export const peekRunningLiveConfiguration = (store: PublicResultStore, communityId: string) =>
  structuredClone(store.peek<{ config: CommunityConfig }>(runningLiveKey(communityId), RUNNING_LIVE_MAX_MS + 1)?.config);

/** Whether the chain, or what this site proved with it, said no. Any other
 * failure is an outage: the installed site's runtime reports a refused, a
 * dropped and an unresolvable connection in words no list of outages knows. */
const refused = (error: unknown) =>
  error instanceof CommunityError
    ? error.code !== "community_authority_unavailable"
    : error instanceof BaseError && !!error.walk((part) =>
        part instanceof ContractFunctionRevertedError || part instanceof ExecutionRevertedError);

/** The configuration for a request of a broadcast that already runs. Only the
 * first one in a new process waits for the chain, and those beside it with it.
 * Another configuration that any request finds ends the kept one, and so does
 * every refusal. A chain that has stopped has refused nothing. */
export async function runningLiveConfiguration(
  store: PublicResultStore,
  communityId: string,
  read: () => Promise<CommunityConfig>,
  background: (work: Promise<unknown>) => void,
): Promise<CommunityConfig> {
  const key = runningLiveKey(communityId),
    verify = async () => {
      try {
        return { config: await read() };
      } catch (error) {
        if (refused(error)) throw error;
        throw new ChainUnreachable("chain_unreachable", { cause: error });
      }
    };
  let kept = store.peek<{ config: CommunityConfig }>(key, RUNNING_LIVE_MAX_MS + 1);
  if (!kept) {
    try {
      kept = await store.read(key, verify, background);
    } catch (error) {
      throw reported(error);
    }
  } else if (!store.peek(key, PUBLIC_RESULT_FRESH_MS)) {
    const now = store.now(),
      since = now - (lastAsked.get(store) ?? -Infinity);
    if (since < 0 || since >= RUNNING_LIVE_RETRY_MS) {
      lastAsked.set(store, now);
      background(store.refresh(key, verify));
    }
  }
  // Several requests share it, and none may change it for another.
  return structuredClone(kept.config);
}
