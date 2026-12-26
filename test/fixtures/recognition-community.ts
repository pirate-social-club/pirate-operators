// Derived from exact ea6164d1 test/fixtures/owner-song-job.ts; original source retained in packet inputs.
// SOURCE ONLY / UNRUN. New tests use authenticated application and queue routes.
// Owner-only unregistered publication through the publication driver and the
// managed service handlers. addSong calls the community reservation, upload
// and sealing functions directly; it does not exercise the authenticated
// community routes or the queue handler. ACRCloud, IPFS and the MegaETH chain
// are explicit simulations. No
// creator service, registration signer, registration client or Aeneid client
// exists anywhere in these ports; any registration route request fails.
import assert from "node:assert/strict";
import { insist } from "../../packages/community/common.ts";
import { requireOwnerGrantScope } from "../../packages/release/owner-release.ts";
import { readCanonicalIntent } from "../../packages/recognition/canonical-intent.ts";
import { reservationClient } from "../../packages/recognition/reservation-client.ts";
import type { RecognitionProfile } from "../../packages/recognition/intent.ts";
import type { FirstSongDriverPorts } from "../../services/first-song-driver.ts";
import { readFile } from "node:fs/promises";
import { catalogPhaseTransitionStatements } from "../../packages/community/catalog-phase-transition.ts";
import { sha256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Effect } from "effect";
import { communityRuntime, runRetainedBatch } from "../community-runtime.ts";
import { releaseFixture } from "./release-service.ts";
import {
  publisher as baselinePublisher,
  configuration as baselineConfiguration,
} from "./release-admission.ts";
import { ownerPostsFixture } from "./owner-posts.ts";
import {
  hashJson,
  hashText,
  publicId,
} from "../../packages/community/common.ts";
import { directoryInstanceId, sharedNamespaceId } from "../../packages/community/shared-identity.ts";
import { configurationState, validateConfiguration } from "../../packages/community/config-manifest.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { validateOwnerAuthorization } from "../../packages/community/owner-authorization.ts";
import {
  reserveOwnerSubmission,
  sealSubmission,
} from "../../packages/community/submissions.ts";
import { uploadAudio } from "../../packages/community/uploads.ts";
import {
  reserveStem,
  uploadStem,
  stemSlots,
} from "../../packages/community/stems.ts";
import { serveInputCapability } from "../../packages/community/input-capabilities.ts";
import { publicationStep } from "../../packages/community/publication.ts";
import {
  loadJob,
  resumeUncertainJob,
} from "../../packages/community/publication-store.ts";
import { publicationExecutionProfile } from "../../packages/community/publication-profile.ts";
import { managedFetch } from "../../packages/moderation/service.ts";
import {
  reserveOwnerBudget,
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import { ownerReleaseFetch } from "../../packages/release/owner-release.ts";
import { firstSongDriver } from "../../services/first-song-driver.ts";
import type { AccountSession } from "../../packages/community/accounts.ts";

export const ownerController = privateKeyToAccount(`0x${"41".repeat(32)}`);

const sqlTextCache = new Map<string, Promise<string>>();
function cachedSql(path: string | URL): Promise<string> {
  const key = typeof path === "string" ? path : path.href;
  let cached = sqlTextCache.get(key);
  if (!cached) {
    cached = readFile(path, "utf8");
    sqlTextCache.set(key, cached);
  }
  return cached;
}

export async function catalogCommunityFixture(
  recognition: RecognitionProfile,
  recognitionTransport:(request:Request)=>Promise<Response>,
  limits: Partial<OwnerBudgetGrant["limits"]> = {},
  {
    grantSeconds = 3600,
    ownerSeconds = 3600,
    community: identity,
    ownerWallet,
    publisherAccount = baselinePublisher,
    named = false,
    now: clientNow,
  }: {
    grantSeconds?: number;
    /** How long the owner's publishing authorization lasts. */
    ownerSeconds?: number;
    /** Another community identity and origin, such as the application's. */
    community?: {
      communityId: string;
      registry: string;
      directory: string;
      origin: string;
    };
    /** The owner wallet; defaults to the fixture's session wallet. */
    ownerWallet?: string;
    publisherAccount?: typeof baselinePublisher;
    named?: boolean;
    /** Optional clock in milliseconds for reservation client verification. */
    now?: () => number;
  } = {},
) {
  const publisher=publisherAccount;
  const communityKey = hashJson({ named: identity?.communityId ?? baselineConfiguration.communityId });
  const configuration = validateConfiguration({
    ...baselineConfiguration,
    publisher:publisher.address.toLowerCase(),
    schema:"pirate.community-config/2",
    ...(identity
      ? {
          communityId: identity.communityId,
          registry: identity.registry,
          directory: identity.directory,
          app: { ...baselineConfiguration.app, origin: identity.origin },
          feed: {
            ...baselineConfiguration.feed,
            endpoint: identity.origin + "/api/feed",
          },
        }
      : {}),
    ...(named ? {
      schema: "pirate.community-config/3", communityKey, installationId: publicId(),
      communityId: directoryInstanceId(6343, communityKey), namespaceId: sharedNamespaceId(baselineConfiguration.tld),
      registryCodeHash: hashText("registry"), registryAbiSha256: hashText("abi"), registrySourceCommit: "1".repeat(40),
    } : {}),
    controller: ownerController.address.toLowerCase(),
    policies: {
      ...baselineConfiguration.policies,
      recognition,
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
    },
  }, configurationState());
  const [communityResult, managedResult] = await Promise.allSettled([
    communityRuntime(),
    releaseFixture(1001, false, Math.max(3600, grantSeconds), false),
  ]);
  if (communityResult.status === "rejected") {
    if (managedResult.status === "fulfilled") await managedResult.value.dispose();
    throw communityResult.reason;
  }
  if (managedResult.status === "rejected") {
    await communityResult.value.dispose();
    throw managedResult.reason;
  }
  const community = communityResult.value;
  const managed = managedResult.value;
  try {
    const parseSimple = (sql: string) =>
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
    const parseDraft = (sql: string) =>
      sql
        .replace(/^--.*$/gm, "")
        .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
        .map((v) => v.trim())
        .filter(Boolean);
    const [m11, m12, m04, phaseDraft, obligationDraft] = await Promise.all([
      cachedSql("apps/community-wizard/infra/migrations/0011_manual_rewards.sql"),
      cachedSql("apps/community-wizard/infra/migrations/0012_owner_budget_windows.sql"),
      cachedSql("apps/managed-moderation/migrations/0004_owner_budget_windows.sql"),
      cachedSql(
        new URL("../../packages/community/catalog-phase-rebuild.sql", import.meta.url),
      ),
      cachedSql("packages/community/catalog-obligation.sql"),
    ]);
    // The shared community runtime stops at Study 0010; owner publishing sits
    // after rewards 0011 in the real chain, so apply both plus catalog drafts sequentially.
    await runRetainedBatch(community.db, [
      ...parseSimple(m11).map((s) => community.db.prepare(s)),
      ...parseSimple(m12).map((s) => community.db.prepare(s)),
      ...catalogPhaseTransitionStatements(community.db, phaseDraft),
      ...parseDraft(obligationDraft).map((s) => community.db.prepare(s)),
    ]);
    await runRetainedBatch(
      managed.db,
      parseSimple(m04).map((s) => managed.db.prepare(s)),
    );
    Object.assign(managed.config, { currentConfiguration: async () => configuration });
    const pairing = managed.config.pairings[0]!;
    Object.assign(pairing, {
      controller: configuration.controller,
      communityId: configuration.communityId,
      registry: configuration.registry,
      directory: configuration.directory,
      communityOrigin: configuration.app.origin,
    });
    const now = Math.floor(Date.now() / 1000),
      session: AccountSession = {
        session_hash: hashText("owner-session"),
        account_id: crypto.randomUUID(),
        author_id: publicId(),
        binding_id: "owner-moss",
        wallet: (
          ownerWallet ?? publisher.address
        ).toLowerCase() as `0x${string}`,
        csrf_token: "owner-csrf",
        expires_at: Date.now() + 900000,
      };
    // No creator binding is inserted for the owner: none is needed.
    await community.db
      .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
      .bind(session.account_id, session.author_id, Date.now())
      .run();
    const draft = {
      schema: "pirate.owner-publishing-grant/1" as const,
      sha256: "0x" + "00".repeat(32),
      communityId: configuration.communityId,
      communityOrigin: configuration.app.origin,
      ownerWallet: session.wallet,
      policy: configuration.policies.admission,
      destination: {
        chainId: configuration.chainId,
        postsContract: configuration.postsContract,
        publisher: configuration.publisher,
      },
      validFrom: now - 60,
      expiresAt: now + grantSeconds,
      limits: {
        songs: 3,
        pinAdds: 15,
        pinBytes: String(64 * 1024 * 1024),
        recognitionRequests: 12,
        postFeeWei: "90000000000000",
        ...limits,
      },
    };
    const grant = validateOwnerGrant({
      ...draft,
      sha256: ownerGrantDigest(draft),
    });
    (managed.config as { ownerGrant?: OwnerBudgetGrant }).ownerGrant = grant;
    const authorizationBody = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: session.wallet,
      policy: configuration.policies.admission,
      validFrom: now - 60,
      expiresAt: now + ownerSeconds,
    };
    const ownerAuthorization = {
      authorization: authorizationBody,
      signature: await ownerController.signMessage({
        message: { raw: hashJson(authorizationBody) as `0x${string}` },
      }),
    };
    const authorization = (
      await validateOwnerAuthorization(ownerAuthorization, configuration)
    ).authorization;
    let registrationRequests = 0,
      remoteRequests = 0;
    let currentConfiguration=configuration;
    const current=async()=>currentConfiguration;
    const ownerService = {
      origin: managed.service.origin,
      ownerGrant: grant,
      pairings: managed.config.pairings,
      currentConfiguration: current,
      filebaseCredential: "fixture-token",
      acrEndpoint: managed.service.acrEndpoint,
      // Late-bound so tests can interpose on the provider transport.
      pinTransport: (request: Request) => managed.service.pinTransport(request),
    };
    const transport = (request: Request) => {
      remoteRequests++;
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/releases/register")) {
        registrationRequests++;
        return Promise.resolve(
          Response.json({ error: "registration_unreachable" }, { status: 503 }),
        );
      }
      return path.startsWith("/v1/admissions")
        ? managedFetch(request, managed.db, managed.config)
        : ownerReleaseFetch(request, managed.db, managed.media, ownerService);
    };
    const posts = ownerPostsFixture(publisher, configuration),
      client = {
        origin: managed.service.origin,
        publisher,
        configuration,
        transport,
      };
    const ports: FirstSongDriverPorts = {
      db: community.db,
      media: community.media,
      managed: client,
      release: {
        client,
        grantHash: grant.sha256,
        ownerGrant: grant,
        ipfs: (request: Request) => managed.service.pinTransport(request),
      },
      posting: {
        db: community.db,
        client: posts.client,
        publisher,
        profile: posts.profile,
        config: configuration,
        currentConfiguration: current,
        bounds: {
          period: "owner-fixture",
          maximumGas: "1000000",
          maximumGasPrice: "30000000",
          maximumTotalFee: "30000000000000",
          expiresAt: grant.expiresAt,
        },
        ownerGrant: grant,
      },
      acrEndpoint: managed.service.acrEndpoint,
      // As managedOwnerReleaseConfigured() answers in first-song-runtime.ts: one
      // code for a wrong time and for another grant, and no proof of the owner.
      checkServices: async () => {
        const installed = ports.release.ownerGrant!, at = Math.floor(Date.now() / 1000);
        insist(ownerService.ownerGrant.sha256 === installed.sha256 &&
          at >= installed.validFrom && at < installed.expiresAt, "release_service_unavailable", 503);
      },
      ownerAuthorization,
    };
    const canonicalPorts = {
      db:community.db,media:community.media,currentConfiguration:current,ownerAuthorization:async()=>ownerAuthorization,posting:ports.posting,
      authorizeRecognition:async(id:string,request:string)=>{const installed=ownerService.ownerGrant;requireOwnerGrantScope(installed,await current());await reserveOwnerBudget(community.db,installed,"recognition_requests",id,request,"1");
        return {validFrom:installed.validFrom,expiresAt:installed.expiresAt};},
      currentAccount:async(account:string,wallet:string,author:string)=>{
        const row=await community.db.withSession("first-primary").prepare("SELECT a.account_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND b.subject=? AND b.network=6343").bind(account,author,wallet).first();
        insist(row,"owner_account_fence_changed",403);
      },
    };
    ports.catalog={...canonicalPorts,publisher,transport:recognitionTransport,now:clientNow};
    const recognitionClient=reservationClient({profile:recognition,publisher,transport:recognitionTransport,now:clientNow,
      current:async p=>{assert.equal((await readCanonicalIntent(canonicalPorts,p.jobId)).intent.inputHash,p.inputHash);},
      beforeSend:async p=>{
        const row=await community.db.withSession("first-primary").prepare("SELECT job_id FROM publication_jobs WHERE job_id=? AND lease_token IS NOT NULL AND lease_until>?").bind(p.jobId,Date.now()).first();
        insist(row,"publication_lease_lost",409);
      }});
    Object.assign(ownerService,{catalog:{canonical:async()=>canonicalPorts,recognition:async()=>recognitionClient}});
    const profile = {
      recognition,communityOrigin:configuration.app.origin,
      execution: publicationExecutionProfile(ports),
      chainId: 6343,
      communityId: configuration.communityId,
      postsContract: configuration.postsContract,
      configurationRevision: 1,
      publisher: configuration.publisher,
      moderationSigner: configuration.policies.moderationSigner,
    };
    managed.config.inputTransport = (request) =>
      serveInputCapability(
        request,
        community.db,
        community.media,
        configuration.app.origin,
      );
    return {
      canonicalPorts,current,
      /** The pin service. Its ownerGrant is the permission it has installed. */
      ownerService,
      changeConfiguration:(value:typeof configuration)=>{currentConfiguration=value;},
      community,
      managed,
      configuration,
      session,
      grant,
      authorization,
      ownerAuthorization,
      posts,
      ports,
      profile,
      registrationRequests: () => registrationRequests,
      remoteRequests: () => remoteRequests,
      dispose: async () => {
        await community.dispose();
        await managed.dispose();
      },
    };
  } catch (error) {
    await community.dispose();
    await managed.dispose();
    throw error;
  }
}
