import { MAXIMUM_POST_GAS_PRICE } from "../packages/community/post-limits.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import { ownerAuthorizationRecord } from "../packages/community/owner-authorization-typed-data.ts";
import { requireAuthorizedOwner, requireOwnerIdentity } from "../packages/community/owner-authorization.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { privateKeyToAccount } from "viem/accounts";
import { insist, jsonBody } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { collectorClient, collectorFetch, collectorRpcFetch, type CollectorCheck, type CollectorPorts } from "./collector-operations.ts";
import { batchedReadClient } from "../packages/community/chain-batch-limits.ts";
import { storyReadClient } from "../packages/community/registration-chain.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  ownerSpendingCondition,
  verifyMinedCatalogConfirmWithinOwnerWindow,
  type FirstSongDriverPorts,
} from "./first-song-driver.ts";
import { ownerOnly, catalogOwner } from "../packages/community/owner-policy.ts";
import {
  reserveOwnerBudget,
  validateOwnerGrant,
  type OwnerBudgetGrant,
  OWNER_POST_FEE_WEI,
} from "../packages/release/owner-grant.ts";
import { requireOwnerGrantScope } from "../packages/release/owner-release.ts";
import { firstSong } from "./first-song-profile.ts";
import { isWeb2Deployment, communityIpfsTransport, type CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { configuredSwarmLiveTransport } from "./community-live-swarm.ts";

export interface FirstSongRuntimeEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  COMMUNITY_PUBLISHER_PRIVATE_KEY: string;
  MANAGED_PROFILE_HASH: string;
  /** Registered release policy only. */
  CREATOR_PROFILE_HASH?: string;
  RELEASE_GRANT_HASH?: string;
  REGISTRATION_OPERATOR_ADDRESS?: string;
  POSTING_EXPIRES_AT?: string;
  /**
   * Unregistered owner policy only: the reviewed owner budget grant (the same
   * grant the managed service holds) and the controller-signed owner
   * publishing authorization.
   */
  OWNER_GRANT_JSON?: string;
  OWNER_AUTHORIZATION_JSON?: string;
  WEB2_PUBLISHING_ATTACHMENT_SHA256?: string;
  WEB2_PUBLISHING_ATTACHMENT_JSON?: string;
  WEB2_PUBLISHING_SELECTION_SHA256?: string;
  OWNER_GRANT_ADMISSION_REFERENCE?: string;
  RECOGNITION_PROFILE_JSON?: string;
  /** Reviewed existing account fence; missing input fails closed for the new policy. */
  CATALOG_ACCOUNT_FENCE?: (accountId:string,wallet:string,authorId:string)=>Promise<void>;
  CATALOG_TRANSPORT?: (request:Request)=>Promise<Response>;
  LIVE_SWARM_NODE_URL?: string;
  LIVE_SWARM_GATEWAY_URL?: string;
  LIVE_SWARM_POSTAGE_BATCH_ID?: string;
  LIVE_SWARM_FEED_PRIVATE_KEY?: string;
  LIVE_SWARM_NODE_AUTH_TOKEN?: string;
  LIVE_WAIT_UNTIL?: (promise: Promise<unknown>) => void;
  /** Trusted service binding; the configured managed origin remains the request scope. */
  MANAGED_RELEASE_SERVICE?: Fetcher;
  COMMUNITY_PIN_SERVICE?: Fetcher;
  /** Optional clock in milliseconds for deterministic tests; defaults to Date.now in production. */
  CLOCK_NOW?: () => number;
}
function managedTransport(env: FirstSongRuntimeEnv) {
  return env.MANAGED_RELEASE_SERVICE
    ? (request: Request) => env.MANAGED_RELEASE_SERVICE!.fetch(request)
    : (request: Request) => fetch(request);
}
export async function managedReleaseConfigured(
  env: FirstSongRuntimeEnv, deployment: CommunityDeploymentProfile = firstSong,
) {
  try {
    const response = await managedTransport(env)(new Request(deployment.managedOrigin + "/health", {
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      })),
      body = await jsonBody(response),
      release = body.release as Record<string, unknown> | undefined;
    return (
      response.ok &&
      body.profileHash === env.MANAGED_PROFILE_HASH &&
      release?.configured === true &&
      release.grantSha256 === env.RELEASE_GRANT_HASH &&
      release.registrationOperator === env.REGISTRATION_OPERATOR_ADDRESS
    );
  } catch {
    return false;
  }
}
/** The managed service reports the same owner grant, unexpired. */
export async function managedOwnerReleaseConfigured(
  env: FirstSongRuntimeEnv,
  grant: OwnerBudgetGrant,
  deployment: CommunityDeploymentProfile = firstSong,
) {
  try {
    const response = await managedTransport(env)(new Request(deployment.managedOrigin + "/health", {
        ...(env.WEB2_PUBLISHING_SELECTION_SHA256 ? {headers:{"x-pirate-community":grant.communityId,"x-pirate-owner-grant":grant.sha256, ...(env.COMMUNITY_PIN_SERVICE ? {"x-pirate-pin-custody":"community"} : {})}} : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      })),
      body = await jsonBody(response),
      owner = body.ownerRelease as Record<string, unknown> | undefined;
    return (
      response.ok &&
      body.profileHash === env.MANAGED_PROFILE_HASH &&
      owner?.configured === true &&
      owner.grantSha256 === grant.sha256 &&
      (!env.WEB2_PUBLISHING_SELECTION_SHA256 || (owner.selectionDigest === env.WEB2_PUBLISHING_SELECTION_SHA256 &&
        owner.admissionReference === env.OWNER_GRANT_ADMISSION_REFERENCE)) &&
      Math.floor(Date.now()/1000) >= grant.validFrom && Math.floor(Date.now()/1000) < grant.expiresAt
    );
  } catch {
    return false;
  }
}
export function publicPostsProfile(deployment: CommunityDeploymentProfile = firstSong) {
  return {
    ...deployment.posts,
    deploymentBlock: BigInt(deployment.posts.deploymentBlock),
  };
}
const postingLimits = {
  maximumGas: "1000000",
  maximumGasPrice: MAXIMUM_POST_GAS_PRICE.toString(),
  maximumTotalFee: String(OWNER_POST_FEE_WEI),
};
/**
 * Owner-only unregistered publication. Selected by the configuration's
 * admission policy, never by a request. There is no registration operator,
 * registration client, creator service or their health checks; readiness is
 * the managed owner release holding this same grant.
 */
export function ownerSongRuntime(
  env: FirstSongRuntimeEnv,
  configuration: CommunityConfig,
  currentConfiguration: (check?: CollectorCheck) => Promise<CommunityConfig>,
  managedReady: (grant: OwnerBudgetGrant) => Promise<boolean> = (grant) =>
    managedOwnerReleaseConfigured(env, grant, deployment),
  deployment: CommunityDeploymentProfile = firstSong,
  /** Hears each chain call, for the request's own timing. */
  observe?: (method: string, ms: number) => void,
  enter?: CollectorPorts["enter"],
): FirstSongDriverPorts {
  insist(
    /^0x[0-9a-fA-F]{64}$/.test(env.COMMUNITY_PUBLISHER_PRIVATE_KEY) &&
      env.OWNER_GRANT_JSON &&
      env.OWNER_AUTHORIZATION_JSON,
    "owner_runtime_unconfigured",
    503,
  );
  let grant: OwnerBudgetGrant, ownerAuthorization: unknown;
  try {
    grant = validateOwnerGrant(JSON.parse(env.OWNER_GRANT_JSON));
    ownerAuthorization = ownerAuthorizationRecord(JSON.parse(env.OWNER_AUTHORIZATION_JSON));
  } catch {
    insist(false, "owner_runtime_unconfigured", 503);
  }
  requireOwnerGrantScope(grant!, configuration);
  if ((ownerAuthorization as {authorization?:{schema?:string}})?.authorization?.schema === "pirate.owner-publishing-authorization/2") {
    insist(env.WEB2_PUBLISHING_ATTACHMENT_JSON,"web2_publishing_authority_unavailable",503);
    let attached:ReturnType<typeof publishingAttachment>;
    try {attached=publishingAttachment(JSON.parse(env.WEB2_PUBLISHING_ATTACHMENT_JSON));}
    catch {insist(false,"web2_publishing_authority_unavailable",503);}
    const scope=attached.selection.scope;
    insist(configuration.schema === "pirate.community-config/4" && attached.digest === env.WEB2_PUBLISHING_ATTACHMENT_SHA256 &&
      attached.selection.selectionDigest === env.WEB2_PUBLISHING_SELECTION_SHA256 && attached.selection.admissionReference === env.OWNER_GRANT_ADMISSION_REFERENCE &&
      canonical(attached.selection.grant) === canonical(grant!) && canonical(attached.authorization) === canonical(ownerAuthorization) &&
      scope.communityId === configuration.communityId && scope.installationId === configuration.installationId &&
      scope.origin === configuration.app.origin && scope.controller === configuration.controller && scope.publisher === configuration.publisher &&
      scope.chainId === configuration.chainId && scope.postsContract === configuration.postsContract &&
      scope.deploymentDigest === hashJson(deployment),"web2_publishing_attachment_changed",403);
    const a = ownerAuthorizationRecord(ownerAuthorization).authorization;
    insist(a.communityId === grant!.communityId && a.ownerWallet === grant!.ownerWallet && canonical(a.policy) === canonical(grant!.policy) &&
      a.validFrom === grant!.validFrom && a.expiresAt === grant!.expiresAt,"owner_authorization_grant_mismatch",403);
    insist(/^0x[0-9a-f]{64}$/.test(env.WEB2_PUBLISHING_ATTACHMENT_SHA256 ?? "") &&
      /^0x[0-9a-f]{64}$/.test(env.WEB2_PUBLISHING_SELECTION_SHA256 ?? "") &&
      env.OWNER_GRANT_ADMISSION_REFERENCE,"web2_publishing_authority_unavailable",503);
  }
  const publisher = privateKeyToAccount(
      env.COMMUNITY_PUBLISHER_PRIVATE_KEY as `0x${string}`,
    ),
    managed = { origin: deployment.managedOrigin, publisher, configuration, transport: managedTransport(env) };
  insist(publisher.address.toLowerCase() === configuration.publisher,"publisher_custody_binding_changed",503);
  const managedChainClient = batchedReadClient(observe, deployment.rpcUrl);
  // Checking this kind of authorization ends with a live Directory read. The
  // older kind is checked offline, so its callers read the Directory separately.
  const proofReadsDirectory =
    ownerAuthorizationRecord(ownerAuthorization).authorization.schema === "pirate.owner-publishing-authorization/2";
  const runtime: FirstSongDriverPorts = {
    db: env.DB,
    media: env.MEDIA,
    managed,
    release: { ...(env.COMMUNITY_PIN_SERVICE ? {communityStorage: true} : {}), client: env.COMMUNITY_PIN_SERVICE ? { publisher, configuration, origin: configuration.app.origin,
      transport: request => env.COMMUNITY_PIN_SERVICE!.fetch(request) } : managed, grantHash: grant!.sha256, ownerGrant: grant!, ipfs: communityIpfsTransport(deployment) },
    posting: {
      db: env.DB,
      client: managedChainClient,
      publisher,
      profile: publicPostsProfile(deployment),
      config: configuration,
      currentConfiguration,
      ownerReservationCondition:async()=>{
        const owner=await requireAuthorizedOwner(ownerAuthorization,configuration,grant!.ownerWallet,undefined,runtime.ownerVerification);
        return ownerSpendingCondition(owner,grant!);
      },
      // The last remote call before the signed bytes are sent. Never shared.
      beforeBroadcast:async()=>{await requireAuthorizedOwner(ownerAuthorization,configuration,grant!.ownerWallet,undefined,runtime.ownerVerification);},
      bounds: {
        period: `owner-${grant!.validFrom}-${grant!.expiresAt}`,
        ...postingLimits,
        expiresAt: grant!.expiresAt,
      },
      ownerGrant: grant!,
    },
    acrEndpoint: "https://identify-eu-west-1.acrcloud.com/v1/identify",
    ownerAuthorization,
    ownerVerification: isWeb2Deployment(deployment) ? {
      client: managedChainClient, currentConfiguration,
      now: () => Math.floor((env.CLOCK_NOW ?? Date.now)() / 1000),
      maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
    } : undefined,
    liveTransport: configuredSwarmLiveTransport(env) ?? undefined,
    async checkServices() {
      insist(await managedReady(grant!), "release_service_unavailable", 503);
    },
  };
  if (catalogOwner(configuration.policies.admission)) {
    insist(env.RECOGNITION_PROFILE_JSON && env.CATALOG_ACCOUNT_FENCE,"recognition_runtime_unconfigured",503);
    insist(configuration.communityId===deployment.directoryProfile.communityId&&configuration.app.origin===deployment.origin&&
      configuration.postsContract===deployment.posts.address && configuration.directory===deployment.directoryProfile.directory &&
      (isWeb2Deployment(deployment)
        ? configuration.schema==="pirate.community-config/4" && configuration.communityKey===deployment.directoryProfile.communityKey &&
          configuration.installationId===deployment.directoryProfile.installationId && configuration.chainId===deployment.directoryProfile.chainId
        : configuration.schema!=="pirate.community-config/4" && configuration.registry===deployment.directoryProfile.registry),
      "recognition_deployment_profile_changed",503);
    const pin=recognitionProfile(JSON.parse(env.RECOGNITION_PROFILE_JSON));
    insist(canonical(pin)===canonical(configuration.policies.recognition) && pin.signer!==grant!.ownerWallet,"recognition_pin_changed",503);
    // Only the collector gets a separate batch queue. Check at the actual
    // fetch, including delayed retries and fallback from a refused batch.
    const claimClient = (client: typeof managedChainClient, check: CollectorCheck) =>
      collectorClient(client === managedChainClient ? batchedReadClient(observe, deployment.rpcUrl,
        enter ? collectorRpcFetch(check, undefined, enter, "proof") : collectorFetch(check)) : client, check);
    runtime.catalog={collectorClient:claimClient,db:env.DB,media:env.MEDIA,currentConfiguration,ownerAuthorization:async()=>ownerAuthorization,ownerVerification:runtime.ownerVerification,
      posting:runtime.posting,publisher,transport:env.CATALOG_TRANSPORT,now:env.CLOCK_NOW,
      beforeCatalogDispatch:async(operation,finalFence)=>{
        const now=Math.floor((env.CLOCK_NOW ?? Date.now)()/1000);
        const windowEnd=Math.min(ownerAuthorizationRecord(ownerAuthorization).authorization.expiresAt,grant!.expiresAt);
        if(operation.step==="catalog_confirm"&&now>=windowEnd) {
          const owner=await requireOwnerIdentity(ownerAuthorization,configuration,grant!.ownerWallet,runtime.ownerVerification);
          insist(now>=Math.min(owner.expiresAt,grant!.expiresAt),"owner_authorization_outside_window",403);
          await verifyMinedCatalogConfirmWithinOwnerWindow({
            catalog:runtime.catalog!,
            jobId:operation.job_id,
            owner,
            grant:grant!,
          });
          await finalFence();
          return;
        }
        const owner=await requireAuthorizedOwner(ownerAuthorization,configuration,grant!.ownerWallet,now,runtime.ownerVerification);
        await finalFence();
        const afterFence=Math.floor((env.CLOCK_NOW ?? Date.now)()/1000);
        insist(afterFence>=owner.validFrom&&afterFence<owner.expiresAt,"owner_authorization_outside_window",403);
      },...(proofReadsDirectory ? {dispatchProvesAuthority:true as const} : {}),currentAccount:env.CATALOG_ACCOUNT_FENCE,
      authorizeRecognition:async(id,request,check)=>{
        // The grant's scope was checked against `configuration` above, and this
        // proof ends by finding the live Directory still equal to it.
        if(!proofReadsDirectory)requireOwnerGrantScope(grant!,await currentConfiguration(check));
        const verification = runtime.ownerVerification;
        // A collector can lose its claim while waiting for the block. Keep
        // its check local to this proof, never on the shared runtime.
        const proof = check && verification ? {
          ...verification,
          client: claimClient(verification.client, check),
          currentConfiguration() { check(); return currentConfiguration(check); },
        } : verification;
        const owner=await requireAuthorizedOwner(ownerAuthorization,configuration,grant!.ownerWallet,undefined,proof);
        check?.();
        await reserveOwnerBudget(env.DB,grant!,"recognition_requests",id,request,"1",undefined,async()=>ownerSpendingCondition(owner,grant!));
        // The service rechecks this window immediately before it sends, including for a replayed reservation.
        return {validFrom:Math.max(owner.validFrom,grant!.validFrom),expiresAt:Math.min(owner.expiresAt,grant!.expiresAt)};}};
  }
  return runtime;
}
export function firstSongRuntime(
  env: FirstSongRuntimeEnv,
  configuration: CommunityConfig,
  currentConfiguration: (check?: CollectorCheck) => Promise<CommunityConfig>,
  deployment: CommunityDeploymentProfile = firstSong,
  observe?: (method: string, ms: number) => void,
  enter?: CollectorPorts["enter"],
): FirstSongDriverPorts {
  if (ownerOnly(configuration.policies.admission))
    return ownerSongRuntime(env, configuration, currentConfiguration, undefined, deployment, observe, enter);
  insist(!isWeb2Deployment(deployment) && configuration.schema!=="pirate.community-config/4",
    "historical_registered_release_profile_required", 503);
  insist(
    /^0x[0-9a-fA-F]{64}$/.test(env.COMMUNITY_PUBLISHER_PRIVATE_KEY) &&
      /^0x[0-9a-f]{64}$/.test(env.RELEASE_GRANT_HASH ?? ""),
    "release_runtime_unconfigured",
    503,
  );
  const publisher = privateKeyToAccount(
      env.COMMUNITY_PUBLISHER_PRIVATE_KEY as `0x${string}`,
    ),
    client = megaethReadClient(undefined, deployment.rpcUrl),
    story = storyReadClient(),
    managed = { origin: deployment.managedOrigin, publisher, configuration },
    expiresAt = Number(env.POSTING_EXPIRES_AT);
  insist(
    Number.isSafeInteger(expiresAt) && expiresAt > 0,
    "release_runtime_unconfigured",
    503,
  );
  return {
    db: env.DB,
    media: env.MEDIA,
    managed,
    release: {
      client: managed,
      grantHash: env.RELEASE_GRANT_HASH!,
      registrationOperator: address(env.REGISTRATION_OPERATOR_ADDRESS),
      story,
      ipfs: communityIpfsTransport(deployment),
    },
    posting: {
      db: env.DB,
      client,
      publisher,
      profile: publicPostsProfile(deployment),
      config: configuration,
      currentConfiguration,
      bounds: {
        period: deployment.postingPeriod,
        ...postingLimits,
        expiresAt,
      },
    },
    acrEndpoint: "https://identify-eu-west-1.acrcloud.com/v1/identify",
    liveTransport: configuredSwarmLiveTransport(env) ?? undefined,
    async checkServices() {
      const native = await fetch(deployment.creatorOrigin + "/api/health", {
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
        }),
        status = await jsonBody(native);
      insist(
        native.ok &&
          status.profileHash === env.CREATOR_PROFILE_HASH &&
          status.testnet === true &&
          (await managedReleaseConfigured(env, deployment)),
        "release_service_unavailable",
        503,
      );
    },
  };
}
