import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { retireOtherConfigurations } from "./public-result-local.ts";
import type { PublicResultStore } from "./public-result-store.ts";
import { publicPage } from "./public-slow-chain.ts";

const MEMBER_PATHS = new Set([
  "/api/session",
  "/api/study/song",
  "/api/dance/catalogue",
  "/api/rewards/offers",
  "/api/rewards/wallet",
  "/api/rewards/credits",
]);
const MEMBER_RESOURCES = [
  /^\/api\/public\/posts\/0x[0-9a-f]{64}\/karaoke$/,
  /^\/api\/karaoke\/posts\/0x[0-9a-f]{64}\/instrumental$/,
  /^\/api\/(?:dance|media)\/songs\/0x[0-9a-f]{64}$/,
];

/** Whether this request only shows a member something, so that it may stand on
 * the configuration this process proved a moment ago. Who asks is still read
 * from the database every time. Not named here, and never to be: a request that
 * writes, signs, publishes or pays, or whose answer offers posting, as the
 * capabilities do. Two GETs write: the Karaoke attempt signs an open ticket
 * again, and a finished Study lesson sends its results. */
export function memberReading(request: Request) {
  // The setup asks whether what it has just changed is there.
  if (request.method !== "GET" || request.headers.has("X-Pirate-Setup-Nonce")) return false;
  const { pathname } = new URL(request.url);
  return MEMBER_PATHS.has(pathname) || MEMBER_RESOURCES.some((path) => path.test(pathname));
}

/** What a request does with the configuration kept for reading: it stands on it,
 * it only keeps what it has proved, or it has nothing to do with it. */
export type KeptAuthority = "reused" | "renewed" | "untouched";
export const keptAuthority = (request: Request): KeptAuthority =>
  memberReading(request) ? "reused" : publicPage(request) ? "renewed" : "untouched";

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
  const key = `authority:${communityId}`,
    kept = use === "reused" ? store.peek<T>(key) : undefined;
  // Several requests share it, and none may change it for another.
  if (kept) return structuredClone(kept);
  const startedAt = store.now();
  try {
    const value = await read();
    if (!value.provisional && !value.once) {
      const config = value.history.at(-1)!;
      if (use === "untouched") retireOtherConfigurations(store, config, startedAt);
      else store.put(key, structuredClone({ ...value, config }), startedAt);
    }
    return value;
  } catch (error) {
    if (!store.unreachable(error)) store.refuse(key, startedAt);
    throw error;
  }
}
