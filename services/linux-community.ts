import { installedLiveAuthor, installedLiveRead, withoutLiveHandles } from "./linux-live-writer.ts";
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
import { canonical, CommunityError, insist } from "../packages/community/common.ts";
import { TelegramError } from "../packages/telegram/contracts.ts";
import { telegramAlarmScheduler } from "./telegram-alarm.ts";
import type { CommunityQueueJob } from "./community-private-dance.ts";
import { heldForUpgrade, type UpgradeHold } from "./upgrade-hold.ts";
import {nativeDigest} from "../packages/community/native-business-binding.ts";
import { warmAfterFirstAnswer, warmBesideOpening, warmPublicResults } from "./public-result-warmup.ts";

export interface LinuxCommunityEnv extends CommunityEnv, UpgradeHold {
  COMMUNITY_DEPLOYMENT_PROFILE_JSON: string;
  COMMUNITY_LIVE_WRITER_SERVICE?: Pick<Fetcher, "fetch">;
  COMMUNITY_LIVE_AUTHOR_SERVICE?: Pick<Fetcher, "fetch">;
  NATIVE_LIVE_WRITER_JSON?: string;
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
export default {
  async fetch(request:Request, env:LinuxCommunityEnv, ctx?: ExecutionContext) {
    let deployment: CommunityDeploymentProfile;
    try {
      deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    } catch {
      return Response.json({ error: "community_deployment_unconfigured" }, {
        status: 503, headers: { "cache-control": "no-store" },
      });
    }
    try {
      // A first visit asks for many of these at once, beside what it waits for.
      const clean=withoutLiveHandles(env);
      const file=await releaseFile(request,clean,deployment.origin);
      if(file)return file;
      const timing=new RequestTiming();
      const release=isWeb2Deployment(deployment)
        ? await timing.measure("native_original",()=>web2ApplicationRelease(env)) : undefined;
      const original=release?.original;
      const bound=await installedOriginal(clean,deployment,original);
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
      const response=await communityFetch(request, requestEnv, undefined, {timing,original});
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
      if(error instanceof CommunityError)return Response.json({error:error.code},{status:error.status,headers:{"cache-control":"no-store"}});
      throw error;
    }
  },
  async queue(batch, env) {
    const deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    const clean = withoutLiveHandles(env);
    const bound=isWeb2Deployment(deployment)?await installedOriginal(clean,deployment):clean;
    await communityQueue(batch, bound);
  },
  async scheduled(_event, env) {
    const deployment = readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON);
    const clean = withoutLiveHandles(env);
    const bound=isWeb2Deployment(deployment)?await installedOriginal(clean,deployment):clean;
    await communityTick(bound);
  },
} satisfies ExportedHandler<LinuxCommunityEnv, CommunityQueueJob>;

/** Exported Durable Object class for the installed Linux workerd runtime.
 * Enforces the installed community original binding before handling any
 * Telegram webhook delivery or SQLite alarm tick. */
export class TelegramSignupFreeState {
  private readonly ctx: DurableObjectState;
  private readonly env: LinuxCommunityEnv;
  private implementation?: TelegramSignupFreeStateImplementation;
  constructor(ctx: DurableObjectState, env: LinuxCommunityEnv) {
    this.ctx = ctx;
    this.env = withoutLiveHandles(env);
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
