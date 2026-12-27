import type { CommunityEnv } from "./community-application.ts";
import type { SongVerification } from "./song-engagement.ts";
import { songEngagementProvider, type SongEngagementVery } from "./song-engagement-provider.ts";

// The trusted serve adapter must supply one frozen object per admission and
// hold custody through commit. None of these checks come from setup or D1.
export type SongServeAdmission = Readonly<{
  mode: "serve";
  installationId: string;
  generation: number;
  bootId: string;
  database: D1Database;
  communityId: string;
  purpose: "song-engagement";
  appId: string;
  scope: string;
  current: () => boolean;
  enabled: () => boolean;
  revocationsCurrent: () => boolean;
  restoreClear: () => boolean;
  fetcher: typeof fetch;
}>;

type Input = Pick<CommunityEnv, "DB" | "REWARDS_PROFILE_JSON" | "SONG_ENGAGEMENT" | "SONG_ENGAGEMENT_VERY"> &
  { SONG_ENGAGEMENT_PROFILE_JSON?: string };
type Active = { serve: SongServeAdmission; profile: string; rewards?: string; verify: SongVerification };
const active = new WeakMap<D1Database, Active>();
const used = new WeakSet<SongServeAdmission>();

function transport(fetcher: typeof fetch, current: () => boolean): typeof fetch {
  return async (url, init) => {
    const post = init?.method === "POST";
    const allowed = typeof url === "string" && (post
      ? url === "https://bridge.very.org/api/v1/sessions" || url === "https://verify.very.org/api/v1/verify"
      : init?.method === "GET" && /^https:\/\/bridge\.very\.org\/api\/v1\/session\/[A-Za-z0-9_-]{1,256}$/.test(url));
    if (!allowed || init?.redirect !== "manual" || !current()) throw Error("verification_unavailable");
    const response = await fetcher(url, {
      method: init.method, redirect: "manual", credentials: "omit", signal: init.signal,
      headers: { Accept: "application/json", ...(post ? { "Content-Type": "application/json" } : {}) },
      ...(post ? { body: init.body } : {}),
    });
    if (response.redirected || !current()) throw Error("verification_unavailable");
    return response;
  };
}

/** Request environments are copies. Only the admitted boot and exact handle
 * may retain a pending discussion challenge across requests. */
export function songEngagementVerifier(env: Input, serve: SongServeAdmission | undefined,
  now = Date.now): SongVerification | undefined {
  const { DB: db, SONG_ENGAGEMENT_PROFILE_JSON: profile, REWARDS_PROFILE_JSON: rewards } = env;
  const prior = active.get(db);
  if (!serve || typeof serve !== "object") {
    active.delete(db);
    return;
  }
  const valid = serve.database === db && typeof profile === "string" &&
    env.SONG_ENGAGEMENT === undefined && env.SONG_ENGAGEMENT_VERY === undefined;
  if (valid && prior?.serve === serve && prior.profile === profile && prior.rewards === rewards &&
      prior.verify.available?.(serve.communityId) === true) return prior.verify;

  active.delete(db);
  // Presenting a registered admission against a different handle retires both sides.
  if (active.get(serve.database)?.serve === serve) active.delete(serve.database);
  if (used.has(serve)) return;
  used.add(serve);
  if (!valid || !db || typeof db !== "object" || !Object.isFrozen(serve) || serve.mode !== "serve" ||
      typeof serve.installationId !== "string" || !serve.installationId.trim() ||
      !Number.isSafeInteger(serve.generation) || serve.generation < 1 ||
      typeof serve.bootId !== "string" || !/^[0-9a-f]{64}$/.test(serve.bootId) ||
      typeof serve.fetcher !== "function") return;

  const { communityId, purpose, appId, scope } = serve;
  const current = () => active.get(db)?.serve === serve;
  const binding: SongEngagementVery = {
    communityId, purpose, appId, scope,
    enabled: current,
    // Include loss of enablement in the store check so it retires the verifier.
    membership: { database: db, current: () => current() && serve.current() === true && serve.enabled() === true },
    registration: { revocationsCurrent: () => serve.revocationsCurrent(), restoreClear: () => serve.restoreClear() },
    fetcher: transport(serve.fetcher, () => verify?.available?.(communityId) === true),
  };
  // The existing provider accepts CommunityEnv. Give it only the four inputs
  // it reads, without retaining application credentials or request state.
  const installed: Input = { DB: db, SONG_ENGAGEMENT_PROFILE_JSON: profile, REWARDS_PROFILE_JSON: rewards,
    SONG_ENGAGEMENT_VERY: binding };
  const verify = songEngagementProvider(installed as CommunityEnv & Input, now);
  if (!verify) return;
  active.set(db, { serve, profile, rewards, verify });
  if (verify.available?.(communityId) === true) return verify;
  active.delete(db);
}
