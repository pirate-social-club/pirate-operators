import { privateCollectorRequest, siteStart, type SiteVerifier } from "./linux-collector-binding.ts";
import { linuxCollectorPeer } from "./linux-collector-peer.ts";
import { linuxSiteCollectorSession } from "./linux-collector-session.ts";
import type { CollectorSend } from "../packages/recognition/collector-channel.ts";
import { returnHold } from "./return-hold.ts";
import { UPGRADE_JOURNAL } from "./upgrade-hold.ts";
import { loadedProof, loadedQuery, loadedTexts } from "./linux-collector-loaded.ts";
import {
  hasInstalledLiveAuthor, installedLiveAuthor, installedLiveRead, installedLiveRecovery, withoutLiveHandles,
} from "./linux-live-writer.ts";
import { discussionPolicy } from "./linux-discussion-policy.ts";
import type { SongServeAdmission } from "./song-engagement-verifier.ts";
import { linuxDiscussion, type LinuxSongBoot } from "./linux-song-engagement.ts";
import { privateFileRelease } from "./community-live.ts";
import { RequestTiming } from "./request-timing.ts";
import { nativeApplicationOriginal, web2ApplicationOriginal, web2ApplicationRelease } from "./application-native-readback.ts";
import {
  communityFetch, communityQueue, communityTick, keptPublicAnswers, openPublicPage, releaseFile,
  TelegramSignupFreeStateImplementation,
  web2PublishingActivationEnvironment,
  type CommunityEnv,
} from "./community-application.ts";
import { readCommunityDeploymentProfile, isWeb2Deployment, type CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { canonical, CommunityError, exact, hashText, insist, object } from "../packages/community/common.ts";
import { TelegramError } from "../packages/telegram/contracts.ts";
import { telegramAlarmScheduler } from "./telegram-alarm.ts";
import type { CommunityQueueJob } from "./community-private-dance.ts";
import { heldForUpgrade, type UpgradeHold } from "./upgrade-hold.ts";
import {nativeDigest} from "../packages/community/native-business-binding.ts";
import { warmAfterFirstAnswer, warmBesideOpening, warmPublicResults } from "./public-result-warmup.ts";

export interface LinuxCommunityEnv extends CommunityEnv, UpgradeHold {
  COMMUNITY_DEPLOYMENT_PROFILE_JSON: string;
  NATIVE_DISCUSSION_JSON?: string;
  DISCUSSION_LAUNCH?: Fetcher;
  SONG_ENGAGEMENT_PROFILE_JSON?: string;
  COMMUNITY_LIVE_WRITER_SERVICE?: Pick<Fetcher, "fetch">;
  COMMUNITY_LIVE_AUTHOR_SERVICE?: Pick<Fetcher, "fetch">;
  NATIVE_LIVE_WRITER_JSON?: string;
}
// Named workerd service only. The default handler, background events and
// Telegram object never receive this boot binding in their application env.
type LoadedEnv = LinuxCommunityEnv & { NATIVE_COLLECTOR_JSON?: string };
type SessionEnv = LoadedEnv & { COLLECTOR_AUTHORITY?: { fetch(request: Request): Promise<Response> } };

function withoutAuthority(env: SessionEnv): LoadedEnv {
  if (!("COLLECTOR_AUTHORITY" in env)) return env;
  const { COLLECTOR_AUTHORITY: _, ...clean } = env;
  return clean;
}
function withoutCollector(env: SessionEnv): LinuxCommunityEnv {
  if (!("NATIVE_COLLECTOR_JSON" in env)) return withoutAuthority(env);
  const { NATIVE_COLLECTOR_JSON: _, ...clean } = withoutAuthority(env);
  return clean;
}

export const collectorLoaded = {
  async fetch(request: Request, bindings: SessionEnv) {
    if (!loadedQuery(request) || request.url !== "http://private/loaded") return new Response(null, { status: 404 });
    try {
      const env = withoutAuthority(bindings);
      const raw = env.NATIVE_COLLECTOR_JSON;
      if (!raw || typeof raw !== "string" || raw.length > 192) throw Error();
      const { bootId, practiceActivationDigest } = JSON.parse(raw);
      if (typeof bootId !== "string" || !/^[0-9a-f]{64}$/.test(bootId) ||
          raw !== JSON.stringify({ bootId, practiceActivationDigest })) throw Error();
      const texts = loadedTexts({
        original: env.NATIVE_APPLICATION_ORIGINAL_JSON, upgrade: env.NATIVE_APPLICATION_UPGRADE_JSON ?? null,
        deployment: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON, activation: env.WEB2_PUBLISHING_ACTIVATION_JSON,
        recognition: env.RECOGNITION_PROFILE_JSON, practiceActivationDigest,
        practiceProfile: env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON ?? null,
        danceExpiry: env.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT ?? null,
      });
      const { original, generation } = await web2ApplicationRelease(env);
      return new Response(await loadedProof(bootId, original.record.body.generation, generation, texts), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    } catch { return new Response(null, { status: 503 }); }
  },
};

// This entry receives the application's bindings, never a caller's env. Without
// the service's callback it answers 404 before anything of an exchange begins.
export function createCollectorSession(fixed?: SiteVerifier, pinnedSend?: CollectorSend) {
  const peer = linuxCollectorPeer(true), dispatched = new Map<string, number>();
  return {
    async fetch(request: Request, env: SessionEnv, ctx: Pick<ExecutionContext, "waitUntil">) {
      if (!pinnedSend) return new Response(null, { status: 404 });
      const authority = env.COLLECTOR_AUTHORITY;
      const route = authority && privateCollectorRequest(request, "application", input => authority.fetch(input));
      const verify = authority ? route?.verify : request.url === "http://private/collector" ? fixed : undefined;
      if (!verify) return new Response(null, { status: 404 });
      const loadedEnv = withoutAuthority(env);
      const local = await collectorLoaded.fetch(new Request("http://private/loaded"), loadedEnv);
      if (!local.ok) return new Response(null, { status: 503 });
      const loaded = await local.text(), { bootId } = JSON.parse(loaded);
      return peer(route?.request ?? request, bootId, async () => ({ initialized: true, bootId }), async (id, signal) => {
        const grant = await verify("application", id, signal);
        if (grant.expectedLoaded !== loaded) throw Error("collector_loaded_changed");
        const clean = applicationBindings(withoutCollector(loadedEnv));
        return {
          ...grant, expectedStart: siteStart(id, grant.pins),
          async beforeEnter() {
            // Even upgrade phases that still permit ordinary reads block collection.
            const plans = clean.UPGRADE_HOLD;
            if (!plans) throw Error("collector_hold_unavailable");
            const reply = await plans.fetch("http://upgrade-hold/" + UPGRADE_JOURNAL);
            await reply.body?.cancel();
            if (reply.status !== 404 || await returnHold(clean)) throw Error("collector_held");
            await grant.beforeEnter();
          },
          run: linuxSiteCollectorSession({ ...grant.pins, env: clean, pinnedSend, dispatched }),
        };
      }, job => ctx.waitUntil(job));
    },
  };
}
// The installed application sends like all of its requests, through the egress
// Worker, which knows only the origins that the owner signed.
export const collectorSession = createCollectorSession(undefined, request => globalThis.fetch(request));

function applicationBindings(env: LinuxCommunityEnv): LinuxCommunityEnv {
  const clean = withoutLiveHandles(env);
  if (!("NATIVE_DISCUSSION_JSON" in clean) && !("DISCUSSION_LAUNCH" in clean)) return clean;
  const application = { ...clean };
  delete application.NATIVE_DISCUSSION_JSON;
  delete application.DISCUSSION_LAUNCH;
  return application;
}
type Web2Original=Awaited<ReturnType<typeof web2ApplicationOriginal>>;
async function installedOriginal(env:LinuxCommunityEnv,deployment:CommunityDeploymentProfile,
  verified?:Web2Original){
  if(isWeb2Deployment(deployment)){
    const original=verified ?? await web2ApplicationOriginal(env);
    insist(canonical(original.record.body.draft.deployment)===canonical(deployment),"web2_native_deployment_changed",503);
    const activated=await web2PublishingActivationEnvironment(env,original),
      digest=nativeDigest(original),communityId=deployment.directoryProfile.communityId,origin=deployment.origin;
    if (activated.WEB2_PUBLISHING_ATTACHMENT_JSON)
      insist(activated.COMMUNITY_PIN_SERVICE, "community_pin_service_unavailable", 503);
    return {...activated,async CATALOG_ACCOUNT_FENCE(accountId:string,wallet:string,authorId:string){
      const row=await env.DB.withSession("first-primary").prepare(`SELECT a.account_id
        FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id
        JOIN application_identity i ON i.id=1 AND i.community_id=? AND i.community_origin=?
        JOIN native_application_original o ON o.singleton=1 AND o.original_digest=?
        WHERE a.account_id=? AND a.author_id=? AND b.namespace='moss' AND b.network=6343 AND b.subject=?`)
        .bind(communityId,origin,digest,accountId,authorId,wallet).first();
      insist(row,"owner_account_fence_changed",403);
    }};
  }
  await nativeApplicationOriginal(env);return env;
}

const warmOnce = warmAfterFirstAnswer();
const besideOpening = warmBesideOpening();

/** Explicit Linux composition. Missing/invalid server inputs never select First Song. */
export function createLinuxCommunity(boot?: LinuxSongBoot) {
  const discussion = linuxDiscussion(boot);
  async function fetch(request:Request, env:LinuxCommunityEnv, ctx?: ExecutionContext) {
    env = withoutCollector(env);
    discussion.observe(env);
    let deployment: CommunityDeploymentProfile;
    try {
      deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    } catch {
      discussion.retire();
      return Response.json({ error: "community_deployment_unconfigured" }, {
        status: 503, headers: { "cache-control": "no-store" },
      });
    }
    let checked = false;
    try {
      // A first visit asks for many of these at once, beside what it waits for.
      const clean=applicationBindings(env);
      const file=await releaseFile(request,clean,deployment.origin);
      if(file)return file;
      const timing=new RequestTiming();
      const release=isWeb2Deployment(deployment)
        ? await timing.measure("native_original",()=>web2ApplicationRelease(env)) : undefined;
      const original=release?.original;
      const bound=await installedOriginal(clean,deployment,original);
      const dispatch = discussion.bind(env, release, ctx && (work => ctx.waitUntil(work)));
      checked = true;
      const author = await installedLiveAuthor(env, request, release);
      const reader = author ? undefined : installedLiveRead(env, request, release);
      const live = author?.scope ?? reader;
      const application: CommunityEnv = {...bound,PUBLIC_RESULTS:keptPublicAnswers,
        ...(ctx?{LIVE_WAIT_UNTIL:(promise:Promise<unknown>)=>ctx.waitUntil(promise)}:{})};
      const requestEnv = live && "LIVE_PRIVATE_WRITER" in live
        ? { ...application, LIVE_PRIVATE_WRITER: live.LIVE_PRIVATE_WRITER,
          [privateFileRelease]: reader && "fileRelease" in reader ? reader.fileRelease : undefined,
          LIVE_SWARM_NODE_URL: live.LIVE_SWARM_NODE_URL, LIVE_SWARM_FEED_PRIVATE_KEY: env.LIVE_SWARM_FEED_PRIVATE_KEY }
        : { ...application, ...live };
      const response=await communityFetch(request, requestEnv, undefined, {timing,original,discussion:dispatch});
      const finish = author?.finish ?? (reader && "finishRead" in reader ? reader.finishRead : undefined);
      const answer=finish ? await finish(response) : response;
      if(isWeb2Deployment(deployment)){
        const origin=deployment.origin;
        // Beside each other: a request waits a moment for the opening by itself,
        // and a slow or failed opening does not hold up the full check.
        warmOnce(answer,()=>besideOpening(()=>openPublicPage(application),()=>warmPublicResults((path,waitUntil)=>
          communityFetch(new Request(origin+path),{...application,LIVE_WAIT_UNTIL:waitUntil}),
          ["/api/feed","/api/media/feed"])),ctx&&((work)=>ctx.waitUntil(work)));
      }
      return answer;
    } catch(error) {
      if (!checked) discussion.retire();
      if(error instanceof CommunityError)return Response.json({error:error.code},{status:error.status,headers:{"cache-control":"no-store"}});
      throw error;
    }
  }
  return { ...background, fetch } satisfies ExportedHandler<LinuxCommunityEnv, CommunityQueueJob>;
}

const background = {
  async queue(batch, env) {
    env = withoutCollector(env);
    const deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    const clean = applicationBindings(env);
    const bound=isWeb2Deployment(deployment)?await installedOriginal(clean,deployment):clean;
    await communityQueue(batch, bound);
  },
  async scheduled(_event, env) {
    env = withoutCollector(env);
    const deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    const clean = applicationBindings(env);
    const release = isWeb2Deployment(deployment) ? await web2ApplicationRelease(clean) : undefined;
    const bound = isWeb2Deployment(deployment) ? await installedOriginal(clean, deployment, release?.original) : clean;
    await communityTick(
      bound,
      isWeb2Deployment(deployment) && hasInstalledLiveAuthor(env)
        ? (recover) => installedLiveRecovery(env, release, (scope, options) => recover({ ...bound, ...scope }, options))
        : undefined,
    );
  },
} satisfies ExportedHandler<LinuxCommunityEnv, CommunityQueueJob>;

/** The launcher gave no whole answer: refused, dropped, cut off or out of time.
 * An answer it did give, an unexplained 503 included, is never this. */
class LaunchUnreachable extends Error {}
const whole = <T>(read: Promise<T>) => read.catch((): never => { throw new LaunchUnreachable(); });

function installedDiscussion(env: LinuxCommunityEnv): LinuxSongBoot | undefined {
  const { DB: database, UPGRADE_HOLD: plans, DISCUSSION_LAUNCH: launch, NATIVE_DISCUSSION_JSON: binding,
    SONG_ENGAGEMENT_PROFILE_JSON: profile, REWARDS_PROFILE_JSON: rewards, NATIVE_APPLICATION_UPGRADE_JSON: upgrade,
    WEB2_PUBLISHING_ACTIVATION_JSON: activation } = env;
  if (!database || !plans || !launch || !binding || !profile) return;
  const record = object(JSON.parse(binding));
  exact(record, ["schema", "installationId", "bootId", "generation", "originalDigest", "launchDigest", "upgradeDigest", "policyDigest"]);
  const { bootId, installationId, generation, originalDigest, launchDigest } = record;
  const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  const identity = discussionPolicy(profile, rewards);
  if (record.schema !== "pirate.linux-discussion-serve/1" || typeof installationId !== "string" || !installationId ||
      !digest(bootId) || !digest(originalDigest) || !digest(launchDigest) ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 ||
      record.policyDigest !== nativeDigest([profile, rewards ?? null]) ||
      (generation === 1 ? upgrade !== undefined || record.upgradeDigest !== null :
        !upgrade || record.upgradeDigest !== nativeDigest(JSON.parse(upgrade)))) return;

  const expected = hashText(binding).slice(2);
  let leases = 0, validUntil = 0, lost = false, epoch = 0;
  let confirmed: string | undefined;
  const retire = () => {
    lost = true;
    confirmed = undefined;
    validUntil = 0;
  };
  const suspend = () => {
    epoch++;
    confirmed = undefined;
    validUntil = 0;
  };
  type LaunchCheck =
    | { status: "ok"; checked: string; expiry: number }
    | { status: "starting" | "cutover" | "stale" | "unreachable" };
  async function currentLaunch(): Promise<LaunchCheck> {
    const startEpoch = epoch;
    const raw = new Uint8Array(32);
    crypto.getRandomValues(raw);
    const nonce = Array.from(raw, b => b.toString(16).padStart(2, "0")).join("");
    const response = await whole(launch!.fetch("http://discussion-launch/current?nonce=" + nonce,
      { redirect: "manual", signal: AbortSignal.timeout(5000) }));
    if (response.redirected) throw Error();
    if (response.status === 425) {
      await response.body?.cancel();
      if (lost) throw Error();
      return { status: "starting" };
    }
    if (response.status === 423) {
      const held = object(JSON.parse(await whole(response.text())));
      exact(held, ["status", "digest", "expiresAt", "nonce"]);
      const expiry = held.expiresAt;
      if (held.status !== "cutover" || held.digest !== expected || held.nonce !== nonce ||
          typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry <= Date.now() || lost)
        throw Error();
      suspend();
      return { status: "cutover" };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error();
    }
    const proof = object(JSON.parse(await whole(response.text())));
    exact(proof, ["digest", "expiresAt", "nonce"]);
    const expiry = proof.expiresAt;
    const checked = proof.digest;
    if (checked !== expected || proof.nonce !== nonce ||
        typeof expiry !== "number" || !Number.isSafeInteger(expiry) ||
        expiry <= Date.now() || lost) throw Error();
    if (epoch !== startEpoch) return { status: "stale" };
    return { status: "ok", checked, expiry };
  }
  // Losing contact proves nothing either way. It ends all authority given so far,
  // and only a later request's own complete check can give any again.
  async function checkLaunch(): Promise<LaunchCheck> {
    try { return await currentLaunch(); }
    catch (error) {
      if (lost || !(error instanceof LaunchUnreachable)) { retire(); throw error; }
      if (confirmed !== undefined) suspend();
      return { status: "unreachable" };
    }
  }

  // Policy, store and boot cannot be replaced under this child. Each acquisition
  // rechecks the signed host admission with a fresh nonce. Only a positive plans
  // and store read opens a lease. The launcher owns the stop barrier through child exit.
  const fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init);
  const admission: SongServeAdmission = Object.freeze({
    ...identity, mode: "serve" as const, installationId, bootId, generation, database,
    current: () => leases > 0 && !lost,
    enabled: () => !lost && confirmed === expected,
    revocationsCurrent: () => !lost && Date.now() < validUntil,
    restoreClear: () => !lost && leases > 0,
    fetcher,
  });
  return Object.freeze({
    admission, originalDigest, launchDigest, profile, rewards, activation, plans, launch, binding, upgrade,
    epoch: () => epoch,
    suspend,
    retire,
    async acquire() {
      if (lost) return;
      const acquiredEpoch = epoch;
      let result: LaunchCheck;
      try { result = await checkLaunch(); }
      catch { return; }
      if (result.status !== "ok") return result.status;
      if (acquiredEpoch !== epoch) return "stale";
      const { checked, expiry } = result;
      let admitted = false;
      return {
        admission,
        admit() {
          if (lost) throw Error();
          if (acquiredEpoch !== epoch) return false;
          if (expiry <= Date.now()) {
            retire();
            throw Error();
          }
          confirmed = checked;
          validUntil = expiry;
          admitted = true;
          leases++;
          return true;
        },
        suspend,
        async release() {
          if (!admitted) return;
          admitted = false;
          leases--;
          if (lost) throw Error();
          const suspended = acquiredEpoch !== epoch;
          let after = await checkLaunch();
          if (after.status === "stale") {
            after = await checkLaunch();
            if (after.status === "ok") return "stale" as const;
          }
          if (after.status === "cutover" || after.status === "stale" || after.status === "unreachable")
            return after.status;
          if (after.status !== "ok") { retire(); throw Error(); }
          if (suspended || acquiredEpoch !== epoch) return "stale" as const;
          if (confirmed === expected) validUntil = after.expiry;
        },
      };
    },
  });
}

// A workerd isolate owns one installation. A replacement isolate must open
// a new challenge. Never recover pending proof state from a durable receipt.
export function createInstalledLinuxCommunity() {
  let entry: ReturnType<typeof createLinuxCommunity> | undefined;
  return { ...background, fetch(request: Request, env: LinuxCommunityEnv, ctx?: ExecutionContext) {
    env = withoutCollector(env);
    if (!entry) {
      let boot: LinuxSongBoot | undefined;
      try { boot = installedDiscussion(env); } catch { /* malformed bindings stay off */ }
      entry = createLinuxCommunity(boot);
    }
    return entry.fetch(request, env, ctx);
  } } satisfies ExportedHandler<LinuxCommunityEnv, CommunityQueueJob>;
}
export default createInstalledLinuxCommunity();

/** Exported Durable Object class for the installed Linux workerd runtime.
 * Enforces the installed community original binding before handling any
 * Telegram webhook delivery or SQLite alarm tick. */
export class TelegramSignupFreeState {
  private readonly ctx: DurableObjectState;
  private readonly env: LinuxCommunityEnv;
  private implementation?: TelegramSignupFreeStateImplementation;
  constructor(ctx: DurableObjectState, env: LinuxCommunityEnv) {
    this.ctx = ctx;
    this.env = applicationBindings(withoutCollector(env));
  }
  private async ready() {
    const deployment = readCommunityDeploymentProfile(
      this.env.COMMUNITY_DEPLOYMENT_PROFILE_JSON,
    );
    const bound = await installedOriginal(this.env, deployment);
    return (this.implementation ??= new TelegramSignupFreeStateImplementation(
      this.ctx,
      bound,
    ));
  }
  async fetch(request: Request): Promise<Response> {
    try {
      return await (await this.ready()).fetch(request);
    } catch (error) {
      if (error instanceof CommunityError || error instanceof TelegramError)
        return Response.json(
          { error: error.code },
          { status: error.status, headers: { "cache-control": "no-store" } },
        );
      throw error;
    }
  }
  async alarm(): Promise<void> {
    if (await heldForUpgrade(this.env, this.ctx.storage)) return;
    let implementation: TelegramSignupFreeStateImplementation;
    try {
      implementation = await this.ready();
    } catch (error) {
      await telegramAlarmScheduler(this.ctx.storage)(Date.now() + 15_000);
      throw error;
    }
    await implementation.alarm();
  }
}
