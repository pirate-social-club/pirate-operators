// Offline dual-active (config rev 2: publishing + private-practice) parked
// FIRST-song state-preserving upgrade & mixed-version Worker qualification
// (no real keys, no live services, no staging, no Docker; no staging-match claim).
//
// Real components exercised:
// - Out-of-process TLS disposable Linux Web2 container + persisted Miniflare D1/R2
// - Real `acquireWeb2ServiceControl` lease + `executeWeb2StatePreservingUpgrade`
//   with `wizardDirectory`, session/profile readback, and dual-active rev-2
//   re-attestation (used instead of headless `runOperatorCli("upgrade")` because
//   `Web2UpgradeOperationConfiguration` does not forward `wizardDirectory` outside
//   `serviceConfigurationFile` and the disposable fixture's key agent pins the
//   base gen-2 bootstrap artifact digest before actor modules are added), plus
//   `runOperatorCli(..., "status")` with matched dual-active policies for offline
//   read-only `queueState` verification
// - Real local Anvil chain (`hostedFixture` with `lowFeeQuote: true`), real rev-2
//   `configureHostedCommunity`, real signed legacy rev-2 `publishRevision` tx,
//   real EIP-712 v2 owner authorization
// - Production `reserveOwnerSubmission`, `uploadAudio`, `reserveStem`, `uploadStem`,
//   `sealSubmission`, `firstSongDriver`, `publicationStep`, `resumeUncertainJob`,
//   `recoverCommunityJobs`, `runCommunityJob`
// - Real `sharedRecognitionRuntime` + `canonicalCommunityClient` <-> `communityCanonicalFetch`
//   with unchanged `packages/recognition/canonical-chain.ts` bound via query-tagged
//   `node:module` `registerHooks` to the historical `e9f390b6` `observePublication`
//   source fixture (`test/fixtures/e9f390b6-post-chain.ts`).
//
// Explicit simulations disclosed:
// - Loopback JSON-RPC proxies over local Anvil that can independently rewrite
//   `eth_getTransactionByHash` responses to return stale `blockHash: 0xff..ff`
//   on the host RPC edge and/or the older `e9f390b6` shared-recognition Worker edge
// - In-process ACRCloud identify/catalog HTTP transport and Pinata/Filebase pin
//   transport (which mirrors pinned bytes into `hosted.pins` for real container reads)
// - Synthetic rev-2 learning/dance contract addresses and remote fixture renderer
//   origin from `test/fixtures/web2-post-g4-activation.ts`, and disposable Docker
//   CLI stand-in from `test/fixtures/web2-upgrade-installation.ts`.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { registerHooks } from "node:module";
import { chmod, cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { Miniflare } from "miniflare";
import {
  createPublicClient,
  http,
  sha256,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  readPrivateJSON,
  signRecord,
  verifyRecord,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { verifyWeb2PlanForSigning } from "../deploy/linux/web2-plan-signing.ts";
import {
  executeWeb2StatePreservingUpgrade,
  type CompletedWeb2UpgradeReceipt,
  type Web2StatePreservingUpgradeOutcome,
  type Web2UpgradeOfflineStatus,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import {
  requireAuthorizedOwner,
  validateOwnerAuthorization,
} from "../packages/community/owner-authorization.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import { serveInputCapability } from "../packages/community/input-capabilities.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { publicationExecutionProfile } from "../packages/community/publication-profile.ts";
import {
  loadJob,
  resumeUncertainJob,
  type ExternalOperation,
} from "../packages/community/publication-store.ts";
import { reserveStem, stemSlots, uploadStem } from "../packages/community/stems.ts";
import {
  reserveOwnerSubmission,
  sealSubmission,
} from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import type { AccountSession } from "../packages/community/accounts.ts";
import { managedFetch } from "../packages/moderation/service.ts";
import {
  ownerBudgetKey,
  reserveOwnerBudget,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import {
  ownerReleaseFetch,
  requireOwnerGrantScope,
} from "../packages/release/owner-release.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import {
  readCanonicalIntent,
  type CanonicalIntentPorts,
} from "../packages/recognition/canonical-intent.ts";
import type { CanonicalCommunity } from "../packages/recognition/canonical-community.ts";
import type { RecognitionProfile } from "../packages/recognition/intent.ts";
import type { ManagedCatalogBinding } from "../packages/recognition/provider-binding.ts";
import { reservationClient } from "../packages/recognition/reservation-client.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import {
  recoverCommunityJobs,
  runCommunityJob,
  type PublicationWakeMessage,
  type PublicationWakeQueue,
} from "../services/community-jobs.ts";
import {
  firstSongDriver,
  type FirstSongDriverPorts,
} from "../services/first-song-driver.ts";
import {
  sharedRecognitionRuntime,
  type RecognitionWake,
} from "../services/shared-recognition-runtime.ts";
import { runRetainedBatch } from "./community-runtime.ts";
import { releaseFixture } from "./fixtures/release-service.ts";
import {
  FIXTURE_RENDERER_TRANSPORT,
  setupDualActivePostG4Gen1,
  type DualActivePostG4Gen1,
} from "./fixtures/web2-post-g4-activation.ts";
import {
  createDisposableInstallationFixture,
  execFileAsync,
  httpsCall,
  releaseSafeTempRoot,
  runOperatorCli,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";

const STALE_BY_HASH_BLOCK_HASH = `0x${"ff".repeat(32)}` as Hex;
const RECOGNITION_SIGNER = privateKeyToAccount(`0x${"55".repeat(32)}`);

interface RpcProxyEdge {
  url: string;
  staleByHashBlockHash: boolean;
  sendRawTransactionCount: number;
  getTransactionByHashCount: number;
  close(): Promise<void>;
}

/** Explicit local JSON-RPC proxy over Anvil that counts sends and by-hash
 * lookups and can inject stale 0xff..ff eth_getTransactionByHash.blockHash. */
async function startAnvilRpcProxy(upstreamUrl: string): Promise<RpcProxyEdge> {
  const edge: RpcProxyEdge = {
    url: "",
    staleByHashBlockHash: false,
    sendRawTransactionCount: 0,
    getTransactionByHashCount: 0,
    close: async () => {},
  };
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: string;
          params?: unknown[];
        };
        if (body.method === "eth_sendRawTransaction") {
          edge.sendRawTransactionCount++;
        }
        if (body.method === "eth_getTransactionByHash") {
          edge.getTransactionByHashCount++;
        }
        const upstream = await fetch(upstreamUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const parsed = (await upstream.json()) as {
          jsonrpc?: string;
          id?: unknown;
          result?: Record<string, unknown> | null;
          error?: unknown;
        };
        if (
          edge.staleByHashBlockHash &&
          body.method === "eth_getTransactionByHash" &&
          parsed.result &&
          typeof parsed.result === "object"
        ) {
          parsed.result = {
            ...parsed.result,
            blockHash: STALE_BY_HASH_BLOCK_HASH,
          };
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(parsed));
      } catch {
        res.statusCode = 502;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { code: -32603, message: "proxy_error" } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  assert(addr && typeof addr === "object");
  edge.url = `http://127.0.0.1:${addr.port}`;
  edge.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return edge;
}

/** Load unchanged canonical-transport.ts + canonical-chain.ts bound ONLY to
 * the historical e9f390b6 post-chain observer via query-tagged registerHooks. */
async function loadHistoricalCanonicalCommunityClient() {
  const tag = `?historical-observer-e9f390b6-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transportUrl = new URL(
    "../packages/recognition/canonical-transport.ts" + tag,
    import.meta.url,
  );
  const canonicalChainUrl = new URL(
    "../packages/recognition/canonical-chain.ts" + tag,
    import.meta.url,
  );
  const historicalPostChainUrl = new URL(
    "./fixtures/e9f390b6-post-chain.ts",
    import.meta.url,
  );
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL === transportUrl.href &&
        specifier === "./canonical-chain.ts"
      ) {
        return { shortCircuit: true, url: canonicalChainUrl.href };
      }
      if (
        context.parentURL === canonicalChainUrl.href &&
        specifier === "../community/post-chain.ts"
      ) {
        return { shortCircuit: true, url: historicalPostChainUrl.href };
      }
      return next(specifier, context);
    },
  });
  try {
    const mod = (await import(
      transportUrl.href
    )) as typeof import("../packages/recognition/canonical-transport.ts");
    return mod.canonicalCommunityClient;
  } finally {
    hooks.deregister();
  }
}

interface ParkedDatabaseSnapshot {
  job: {
    job_id: string;
    submission_id: string;
    input_hash: string;
    authority_json: string;
    phase: string;
    error_code: string | null;
    progress_json: string;
    revision: number;
    attempts: number;
    due_at: number;
    lease_token: string | null;
    lease_until: number;
  };
  operations: Array<{
    operation_id: string;
    job_id: string;
    step: string;
    request_hash: string;
    request_json: string;
    status: string;
    prepared_json: string | null;
    provider_id: string | null;
    result_json: string | null;
    error_code: string | null;
    started_at: number | null;
    completed_at: number | null;
  }>;
  obligation: {
    job_id: string;
    intent_json: string;
    intent_sha256: string;
    reservation_id: string;
    state: string;
    posting_json: string | null;
    chain_receipt_json: string | null;
    promotion_receipt_json: string | null;
  };
  spendingReservations: Array<{
    reservation_id: string;
    scope: string;
    period: string;
    asset: string;
    request_hash: string;
    amount: string;
    actual: string | null;
    status: string;
  }>;
}

async function findFirstSqliteFile(dir: string): Promise<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFirstSqliteFile(full).catch(() => null);
      if (found) return found;
    } else if (entry.isFile() && entry.name.endsWith(".sqlite")) {
      return full;
    }
  }
  throw new Error("persisted_d1_sqlite_not_found");
}

/** Zero-touch protected snapshot read of the persisted D1 SQLite database.
 * Copies the database root into a private mode-0700 temp directory before
 * opening SQLite so readOnly inspection never creates WAL sidecars in place. */
async function readProtectedDatabaseSnapshot(
  databaseRoot: string,
  jobId: string,
): Promise<ParkedDatabaseSnapshot> {
  const baseTmp = await releaseSafeTempRoot();
  const snapRoot = await mkdtemp(join(baseTmp, "pirate-parked-snap-"));
  await chmod(snapRoot, 0o700);
  try {
    const copiedDir = join(snapRoot, "database");
    await cp(databaseRoot, copiedDir, { recursive: true });
    const sqliteFile = await findFirstSqliteFile(copiedDir);
    const db = new DatabaseSync(sqliteFile, { readOnly: true });
    try {
      const job = db
        .prepare(
          `SELECT job_id,submission_id,input_hash,authority_json,phase,error_code,
                  progress_json,revision,attempts,due_at,lease_token,lease_until
           FROM publication_jobs WHERE job_id=?`,
        )
        .get(jobId) as ParkedDatabaseSnapshot["job"] | undefined;
      assert(job, "snapshot_job_missing");
      const operations = db
        .prepare(
          `SELECT operation_id,job_id,step,request_hash,request_json,status,
                  prepared_json,provider_id,result_json,error_code,started_at,completed_at
           FROM external_operations WHERE job_id=? ORDER BY rowid`,
        )
        .all(jobId) as ParkedDatabaseSnapshot["operations"];
      const obligation = db
        .prepare(
          `SELECT job_id,intent_json,intent_sha256,reservation_id,state,
                  posting_json,chain_receipt_json,promotion_receipt_json
           FROM publication_catalog_obligations WHERE job_id=?`,
        )
        .get(jobId) as ParkedDatabaseSnapshot["obligation"] | undefined;
      assert(obligation, "snapshot_obligation_missing");
      const spendingReservations = db
        .prepare(
          `SELECT reservation_id,scope,period,asset,request_hash,amount,actual,status
           FROM spending_reservations ORDER BY rowid`,
        )
        .all() as ParkedDatabaseSnapshot["spendingReservations"];
      return JSON.parse(
        JSON.stringify({ job, operations, obligation, spendingReservations }),
      ) as ParkedDatabaseSnapshot;
    } finally {
      db.close();
    }
  } finally {
    await rm(snapRoot, { recursive: true, force: true });
  }
}

function assertRev2ExecutionProfile(
  authorityJson: string,
  expectedConfigurationSha256: string,
  ownerGrant: OwnerBudgetGrant,
) {
  const expectedKey = ownerBudgetKey(ownerGrant, "songs");
  const authority = JSON.parse(authorityJson) as {
    configurationRevision?: number;
    execution?: {
      configurationSha256?: string;
      ownerScope?: string;
      ownerWindow?: string;
    };
    ownerAuthorizationSha256?: string;
  };
  assert.equal(authority.configurationRevision, 2);
  assert.equal(
    authority.execution?.configurationSha256,
    expectedConfigurationSha256,
  );
  assert.equal(authority.execution?.ownerScope, expectedKey.scope);
  assert.equal(authority.execution?.ownerWindow, expectedKey.period);
  return authority;
}

function assertCleanQueueState(status: Web2UpgradeOfflineStatus, label: string) {
  assert.equal(status.queueState.compatible, true, `${label}: queueState.compatible`);
  assert.equal(status.queueState.reason, null, `${label}: queueState.reason`);
  assert.equal(status.queueState.pendingMessages, 0, `${label}: pendingMessages`);
  assert.equal(status.queueState.pendingAlarms, 0, `${label}: pendingAlarms`);
  assert.equal(status.queueState.unknownEntries, 0, `${label}: unknownEntries`);
}

function buildRecognitionProfileAndBinding() {
  const namespace = hashText("parked-first-song-upgrade-recognition-ns") as Hex;
  const credentials = {
    host: "identify-eu-west-1.acrcloud.com",
    accessKey: "fixture-key",
    accessSecret: "fixture-secret",
  };
  const binding: ManagedCatalogBinding = {
    schema: "pirate.managed-recognition-binding/1",
    namespace,
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "123",
    projectId: "parked-upgrade-fixture-project",
    identifyHost: credentials.host,
    accessKeySha256: hashJson({ accessKey: credentials.accessKey }),
    associationEvidenceSha256: hashText(
      "explicit simulated same-project association",
    ),
  };
  const publicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace,
    origin: "https://recognition.upgrade.example",
    signer: RECOGNITION_SIGNER.address.toLowerCase() as Address,
    providerBindingSha256: hashJson(binding) as Hex,
  };
  const recognitionProfile: RecognitionProfile = {
    ...publicProfile,
    sha256: hashJson(publicProfile) as Hex,
  };
  return { namespace, credentials, binding, recognitionProfile };
}

interface ParkedInstallationHarness {
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>;
  dual: DualActivePostG4Gen1;
  sessionCookieFile: string;
  hostRpc: RpcProxyEdge;
  workerRpc: RpcProxyEdge;
  audioBytes: Uint8Array;
  jobId: string;
  submissionId: string;
  postId: Hex;
  reservationId: string;
  signedTxHash: Hex;
  ownerWindow: { validFrom: number; expiresAt: number };
  immutableBefore: {
    original: string;
    pubActivation: string;
    ppActivation: string;
    sidecar: string;
  };
  acrCounts: { identifies: number; uploads: number; deletes: number; lookups: number };
  runDualUpgrade(): Promise<Web2StatePreservingUpgradeOutcome>;
  drainRecognitionWakes(): Promise<void>;
  withPersistedRuntime<T>(
    containerId: string,
    fn: (runtime: {
      db: D1Database;
      media: R2Bucket;
      ports: FirstSongDriverPorts;
      canonicalPorts: CanonicalIntentPorts;
    }) => Promise<T>,
  ): Promise<T>;
}

/** Build a disposable dual-active rev-2 gen-1 installation (seedPost: false,
 * both publishing and private-practice activations + sidecar + companion
 * applied receipts + ordinary restart), seal a genuine rev-2 first song under
 * the authenticated owner account, step through catalog_reserve, pins, and
 * real signed Anvil broadcast, park at publication (uncertain), and mine 1
 * confirmation block so the mined effect is hidden pending catalog. */
async function createParkedFirstSongHarness(
  t: TestContext,
  options: { dueAtBoot: boolean },
): Promise<ParkedInstallationHarness> {
  const { namespace, credentials, binding, recognitionProfile } =
    buildRecognitionProfileAndBinding();
  const f = await createDisposableInstallationFixture(t, {
    seedPost: false,
    lowFeeQuote: true,
    recognitionProfile,
    fixtureTransport: FIXTURE_RENDERER_TRANSPORT,
  });

  // Activate rev-2 dual-active state (publishing + private-practice + sidecar
  // + companion applied receipts + ordinary restart) BEFORE uploading the song.
  const dual = await setupDualActivePostG4Gen1(f, { lowFeeQuote: true });

  const sessionCookieFile = join(f.dirs.secrets, "upgrade-session.cookie");
  await writeFile(sessionCookieFile, f.sessionCookie + "\n", { mode: 0o600 });
  await f.writeCliConfig({
    priorPolicy: dual.priorPolicy,
    successorBootstrap: dual.gen2Bootstrap,
    successorPolicy: dual.successorPolicy,
    controllerApproval: dual.gen2Approval,
    readback: {
      sessionCookieFile,
      expectedSessionAuthorId: f.gen1Session.authorId,
      expectedProfileDisplayName: f.gen1Profile.profile.displayName,
      timeoutMs: 25_000,
    },
  });

  const immutableBefore = {
    original: await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"),
    pubActivation: await readFile(f.activationFile, "utf8"),
    ppActivation: await readFile(dual.ppActivationFile, "utf8"),
    sidecar: await readFile(dual.sidecarPath, "utf8"),
  };

  const successorPolicyFile = join(f.dirs.secrets, "dual-successor-policy.json");
  await writeFile(successorPolicyFile, canonical(dual.successorPolicy) + "\n", {
    mode: 0o600,
  });
  let verifiedPlanSignCalls = 0;

  const runDualUpgrade = async (): Promise<Web2StatePreservingUpgradeOutcome> => {
    const control = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
    );
    try {
      const outcome = await executeWeb2StatePreservingUpgrade({
        lease: control.lease,
        trust: f.trust,
        chain: f.chain,
        now: Date.now,
        priorPolicy: dual.priorPolicy,
        successorBootstrap: dual.gen2Bootstrap,
        successorPolicy: dual.successorPolicy,
        controllerApproval: dual.gen2Approval,
        allowHeadlessWithoutServiceBoot: true,
        wizardDirectory: dual.wizardDir,
        readback: {
          sessionCookieFile,
          expectedSessionAuthorId: f.gen1Session.authorId,
          expectedProfileDisplayName: f.gen1Profile.profile.displayName,
          timeoutMs: 25_000,
        },
        signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
        signApplicationRelease: async (body) =>
          signRecord(body, f.trust, f.signingKey),
        signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
        signProfile: async (body, generation, registrationWitness) => {
          assert.equal(registrationWitness, undefined);
          await verifyWeb2PlanForSigning(
            body as unknown as Record<string, unknown>,
            {
              purpose: "install-plan",
              generation,
              durableScope: dual.successorPolicyBody.graph.durableScope,
              hostFingerprint: dual.successorPolicyBody.hostFingerprint,
              releaseArtifactDigest: dual.gen2BootstrapBody.artifactDigest,
              releaseSourceDigest: dual.gen2BootstrapBody.sourceDigest,
              targetDigest: f.gen2TargetDigest,
              registeredPlan: {
                currentAdmissionFile: join(
                  f.dirs.plan,
                  "web2-upgrade-admission.json",
                ),
                boundRuntimeFile: join(
                  f.dirs.plan,
                  "web2-upgrade-bound-runtime.json",
                ),
                registrationAuthority:
                  f.gen1OriginalPlanBody.registrationAuthority,
                bindingPolicyFile: successorPolicyFile,
              },
            },
            f.trust,
            f.dirs.web2Signing,
          );
          verifiedPlanSignCalls++;
          return signRecord(body, f.trust, f.signingKey);
        },
      });
      assert(
        verifiedPlanSignCalls >= 1,
        "real_web2_plan_verifier_must_run_before_signing",
      );
      return outcome;
    } finally {
      await control.closeControl();
    }
  };

  // Read and verify the real controller-signed v2 owner authorization from the
  // installed web2-publishing-activation.json file on disk.
  const activationBody = web2PublishingActivationBody(
    verifyRecord(
      JSON.parse(await readFile(f.activationFile, "utf8")) as SignedRecord<unknown>,
      f.trust,
    ),
    f.gen1OriginalPlanBody,
  );
  const ownerAuthorization = activationBody.attachment.authorization;
  const ownerWindow = {
    validFrom: ownerAuthorization.authorization.validFrom,
    expiresAt: ownerAuthorization.authorization.expiresAt,
  };

  // Independent RPC proxies for the RC1 community host and the older e9f390b6
  // shared-recognition Worker.
  const hostRpc = await startAnvilRpcProxy(f.hosted.proxyUrl);
  const workerRpc = await startAnvilRpcProxy(f.hosted.proxyUrl);
  t.after(async () => {
    await hostRpc.close();
    await workerRpc.close();
  });

  const hostPublicClient: PublicClient = createPublicClient({
    chain: { ...foundry, id: 6343 },
    transport: http(hostRpc.url, { retryCount: 0 }),
  });
  const workerPublicClient: PublicClient = createPublicClient({
    chain: { ...foundry, id: 6343 },
    transport: http(workerRpc.url, { retryCount: 0 }),
  });
  const postsProfile = {
    address: f.hosted.posts.address,
    runtimeCodeHash: f.hosted.posts.runtimeCodeHash,
    deploymentBlock: BigInt(f.hosted.posts.deploymentBlock),
  };

  // Real managed release service (with 0004_owner_budget_windows.sql) whose pin
  // transport mirrors pinned bytes into f.hosted.pins so the real container's
  // IPFS reads serve the exact manifest, lyrics, and audio bytes.
  const managed = await releaseFixture(1001, false, 3600, false);
  t.after(() => managed.dispose());
  const m04Sql = await readFile(
    "apps/managed-moderation/migrations/0004_owner_budget_windows.sql",
    "utf8",
  );
  const m04Statements = m04Sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  await runRetainedBatch(
    managed.db,
    m04Statements.map((s) => managed.db.prepare(s)),
  );
  const communityConfig = dual.rev2Config;
  assert.equal(communityConfig.configurationRevision, 2);
  managed.config.currentConfiguration = (async () =>
    structuredClone(communityConfig)) as unknown as typeof managed.config.currentConfiguration;
  const oldPairing = managed.config.pairings[0]!;
  managed.config.pairings[0] = {
    schema: "pirate.managed-pairing/2",
    chainId: 6343,
    communityKey: f.input.config.communityKey,
    installationId: f.input.config.installationId,
    communityId: communityConfig.communityId,
    directory: communityConfig.directory,
    controller: communityConfig.controller,
    communityOrigin: communityConfig.app.origin,
    serviceOrigin: oldPairing.serviceOrigin,
    enabled: true,
    budgetPeriod: oldPairing.budgetPeriod,
    requestCap: oldPairing.requestCap,
  } as unknown as (typeof managed.config.pairings)[number];
  (managed.config as { ownerGrant?: OwnerBudgetGrant }).ownerGrant = f.ownerGrant;

  const pinRetained = new Map<string, Uint8Array>();
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/add") {
      const form = await request.formData();
      const file = form.get("file") as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const intent = await preparePin(
        bytes,
        file.type as "audio/mpeg" | "application/json",
      );
      pinRetained.set(intent.uri.slice(7), bytes);
      f.hosted.pins.set(intent.uri, bytes);
      return new Response(JSON.stringify({ Hash: intent.uri.slice(7) }));
    }
    if (url.pathname === "/api/v0/pin/ls") {
      const cid = url.searchParams.get("arg")!;
      return Response.json({
        Keys: pinRetained.has(cid) ? { [cid]: { Type: "recursive" } } : {},
      });
    }
    const cid = url.pathname.slice("/ipfs/".length);
    const bytes = pinRetained.get(cid) ?? f.hosted.pins.get(`ipfs://${cid}`);
    return bytes
      ? new Response(new Uint8Array(bytes))
      : new Response("missing fixture content", { status: 404 });
  };

  // Explicit simulated shared-recognition D1 + ACRCloud transport, running the
  // real sharedRecognitionRuntime with the historical e9f390b6 observer via
  // query-tagged node:module registerHooks.
  const recMf = new Miniflare({
    modules: true,
    script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  t.after(() => recMf.dispose());
  const recDb = await recMf.getD1Database("DB");
  const recSchemaSql = await readFile(
    new URL("../packages/recognition/schema.sql", import.meta.url),
    "utf8",
  );
  const recSchemaStatements = recSchemaSql
    .replace(/^--.*$/gm, "")
    .split(/;\s*(?=CREATE\s|$)/)
    .map((v) => v.trim())
    .filter(Boolean);
  await runRetainedBatch(
    recDb,
    recSchemaStatements.map((s) => recDb.prepare(s)),
  );
  const journal = {
    epoch: hashText("parked-upgrade-rec-journal-epoch"),
    restoreAnchorSha256: hashText("parked-upgrade-rec-restore-anchor"),
  };
  await recDb
    .prepare("INSERT INTO shared_recognition_installation VALUES(?,?,?,?)")
    .bind(
      namespace,
      recognitionProfile.sha256,
      journal.epoch,
      journal.restoreAnchorSha256,
    )
    .run();

  const acrFiles = new Map<string, Record<string, unknown>>();
  const acrCounts = { identifies: 0, uploads: 0, deletes: 0, lookups: 0 };
  const acrProvider = {
    async request(request: Request) {
      const url = new URL(request.url);
      if (url.hostname.startsWith("identify-")) {
        acrCounts.identifies++;
        const first = [...acrFiles.values()][0];
        return first
          ? Response.json({
              status: { code: 0 },
              metadata: { custom_files: [{ acrid: first.acr_id }] },
            })
          : Response.json({ status: { code: 1001 } });
      }
      if (request.method === "POST") {
        acrCounts.uploads++;
        const form = await request.formData();
        const title = String(form.get("title"));
        const row = {
          id: acrCounts.uploads,
          bucket_id: 123,
          title,
          acr_id: `custom-${acrCounts.uploads}`,
          state: 1,
          user_defined: JSON.parse(String(form.get("user_defined"))),
        };
        acrFiles.set(title, row);
        return Response.json({ data: row });
      }
      if (request.method === "DELETE") {
        acrCounts.deletes++;
        for (const [key, row] of acrFiles) {
          if (String(row.id) === url.pathname.split("/").at(-1)) {
            acrFiles.delete(key);
          }
        }
        return new Response(null, { status: 204 });
      }
      acrCounts.lookups++;
      return Response.json({
        data: [...acrFiles.values()].filter(
          (r) => r.title === url.searchParams.get("search"),
        ),
        next_page_url: null,
      });
    },
  };

  let activeCanonicalPorts: CatalogPublicationPorts | null = null;
  const historicalCanonicalClientFactory =
    await loadHistoricalCanonicalCommunityClient();
  const workerOwnerVerification: OwnerVerification = {
    client: workerPublicClient,
    currentConfiguration: async () => structuredClone(communityConfig),
    now: () => Math.floor(Date.now() / 1000),
    maxSafeBlockAgeSeconds: 600n,
  };
  const historicalCanonicalCommunity: CanonicalCommunity =
    historicalCanonicalClientFactory({
      signer: RECOGNITION_SIGNER,
      currentConfiguration: async () => structuredClone(communityConfig),
      transport: async (request: Request) => {
        assert(activeCanonicalPorts, "canonical_host_ports_unavailable");
        return communityCanonicalFetch(request, activeCanonicalPorts, "managed");
      },
      chain: {
        client: workerPublicClient,
        ownerVerification: workerOwnerVerification,
        posts: postsProfile,
        ipfs: pinTransport,
      },
    });

  const recWakes: RecognitionWake[] = [];
  const recognitionRuntime = sharedRecognitionRuntime({
    db: recDb,
    profile: recognitionProfile,
    binding,
    credentials,
    catalogToken: "explicit-fixture-token",
    signer: RECOGNITION_SIGNER,
    communities: new Map([[communityConfig.communityId, historicalCanonicalCommunity]]),
    grants: new Map([
      [
        communityConfig.communityId,
        { validFrom: f.ownerGrant.validFrom, expiresAt: f.ownerGrant.expiresAt },
      ],
    ]),
    statusHoldMs: 0,
    quotas: { service: 100, community: 60 },
    journal,
    queue: {
      send: async (message) => {
        recWakes.push(message);
      },
    },
    providerTransport: acrProvider,
    cancellation: async () => {
      throw new Error("unexpected_cancellation");
    },
    withdrawal: async () => {
      throw new Error("unexpected_withdrawal");
    },
  });

  const drainRecognitionWakes = async () => {
    for (let i = 0; i < 12; i++) {
      await recognitionRuntime.scheduled();
      if (recWakes.length === 0) break;
      for (let step = 0; step < 32 && recWakes.length > 0; step++) {
        const message = recWakes.shift()!;
        await recognitionRuntime.queue({
          messages: [
            {
              body: message,
              ack() {},
              retry() {
                recWakes.push(message);
              },
            } as unknown as Message<RecognitionWake>,
          ],
        });
      }
    }
    assert.equal(recWakes.length, 0, "recognition_wakes_did_not_drain");
  };

  const buildDriverPorts = (db: D1Database, media: R2Bucket) => {
    const current = async () => structuredClone(communityConfig);
    const hostOwnerVerification: OwnerVerification = {
      client: hostPublicClient,
      currentConfiguration: current,
      now: () => Math.floor(Date.now() / 1000),
      maxSafeBlockAgeSeconds: 600n,
    };
    const publisher = f.hosted.accounts.publisher;
    const ownerService = {
      origin: managed.service.origin,
      ownerGrant: f.ownerGrant,
      pairings: managed.config.pairings,
      currentConfiguration: current,
      filebaseCredential: "fixture-token",
      acrEndpoint: managed.service.acrEndpoint,
      pinTransport,
    };
    const managedTransport = (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/releases/register")) {
        return Promise.resolve(
          Response.json({ error: "registration_unreachable" }, { status: 503 }),
        );
      }
      return path.startsWith("/v1/admissions")
        ? managedFetch(request, managed.db, managed.config)
        : ownerReleaseFetch(request, managed.db, managed.media, ownerService);
    };
    managed.config.inputTransport = (request: Request) =>
      serveInputCapability(request, db, media, communityConfig.app.origin);
    const managedClient = {
      origin: managed.service.origin,
      publisher,
      configuration: communityConfig,
      transport: managedTransport,
    };
    const postingPorts: FirstSongDriverPorts["posting"] = {
      db,
      client: hostPublicClient,
      publisher,
      profile: postsProfile,
      config: communityConfig,
      currentConfiguration: current,
      bounds: {
        period: "owner-fixture",
        maximumGas: "1000000",
        maximumGasPrice: "30000000",
        maximumTotalFee: f.ownerGrant.limits.postFeeWei,
        expiresAt: f.ownerGrant.expiresAt,
      },
      ownerGrant: f.ownerGrant,
    };
    const canonicalPorts: CanonicalIntentPorts = {
      db,
      media,
      currentConfiguration: current,
      ownerAuthorization: async () => ownerAuthorization,
      ownerVerification: hostOwnerVerification,
      posting: postingPorts,
      authorizeRecognition: async (id: string, request: string) => {
        requireOwnerGrantScope(f.ownerGrant, await current());
        await reserveOwnerBudget(
          db,
          f.ownerGrant,
          "recognition_requests",
          id,
          request,
          "1",
        );
        return {
          validFrom: f.ownerGrant.validFrom,
          expiresAt: f.ownerGrant.expiresAt,
        };
      },
      currentAccount: async (account: string, wallet: string, author: string) => {
        const row = await db
          .withSession("first-primary")
          .prepare(
            "SELECT a.account_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND b.subject=? AND b.network=6343",
          )
          .bind(account, author, wallet)
          .first();
        assert(row, "owner_account_fence_changed");
      },
    };
    const recognitionTransport = (request: Request) =>
      recognitionRuntime.fetch(request);
    const ports: FirstSongDriverPorts = {
      db,
      media,
      managed: managedClient,
      release: {
        client: managedClient,
        grantHash: f.ownerGrant.sha256,
        ownerGrant: f.ownerGrant,
        ipfs: pinTransport,
      },
      posting: postingPorts,
      acrEndpoint: managed.service.acrEndpoint,
      checkServices: async () => {
        requireOwnerGrantScope(f.ownerGrant, await current());
        await requireAuthorizedOwner(
          ownerAuthorization,
          await current(),
          f.ownerGrant.ownerWallet,
          undefined,
          hostOwnerVerification,
        );
      },
      ownerAuthorization,
      ownerVerification: hostOwnerVerification,
      catalog: {
        ...canonicalPorts,
        publisher,
        transport: recognitionTransport,
      },
    };
    const recClient = reservationClient({
      profile: recognitionProfile,
      publisher,
      transport: recognitionTransport,
      current: async (p) => {
        assert.equal(
          (await readCanonicalIntent(canonicalPorts, p.jobId)).intent.inputHash,
          p.inputHash,
        );
      },
      beforeSend: async (p) => {
        const row = await db
          .withSession("first-primary")
          .prepare(
            "SELECT job_id FROM publication_jobs WHERE job_id=? AND lease_token IS NOT NULL AND lease_until>?",
          )
          .bind(p.jobId, Date.now())
          .first();
        assert(row, "publication_lease_lost");
      },
    });
    Object.assign(ownerService, {
      catalog: {
        canonical: async () => canonicalPorts,
        recognition: async () => recClient,
      },
    });
    return { ports, canonicalPorts, hostOwnerVerification };
  };

  /** Cleanly stop the running container, hold upstreamPort while opening the
   * persisted D1/R2 directly, run `fn`, close Miniflare, and restart container. */
  const withPersistedRuntime = async <T>(
    containerId: string,
    fn: (runtime: {
      db: D1Database;
      media: R2Bucket;
      ports: FirstSongDriverPorts;
      canonicalPorts: CanonicalIntentPorts;
    }) => Promise<T>,
  ): Promise<T> => {
    await execFileAsync(f.docker.docker, [
      "container",
      "stop",
      "--time",
      "30",
      containerId,
    ]);
    const hold = createNetServer();
    await new Promise<void>((resolve, reject) => {
      hold.once("error", reject);
      hold.listen(f.upstreamPort, "127.0.0.1", () => {
        hold.removeListener("error", reject);
        resolve();
      });
    });
    let result: T;
    try {
      const mf = new Miniflare({
        modules: true,
        script: "export default { fetch() { return new Response('ok'); } }",
        compatibilityDate: "2026-08-06",
        d1Databases: { DB: `database-${f.durableScope}` },
        r2Buckets: { MEDIA: `objects-${f.durableScope}` },
        d1Persist: f.dirs.database,
        r2Persist: f.dirs.objects,
      });
      try {
        const db = await mf.getD1Database("DB");
        const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
        const { ports, canonicalPorts } = buildDriverPorts(db, media);
        activeCanonicalPorts = ports.catalog!;
        try {
          result = await fn({ db, media, ports, canonicalPorts });
        } finally {
          activeCanonicalPorts = null;
        }
      } finally {
        await mf.dispose();
      }
    } finally {
      if (hold.listening) {
        await new Promise<void>((resolve) => hold.close(() => resolve()));
      }
    }
    await execFileAsync(f.docker.docker, ["container", "start", containerId]);
    await waitForUpstreamReady(
      f.upstreamPort,
      f.upstreamCa,
      f.upstreamServerName,
      f.originHost,
      60_000,
      {
        checkAlive: () => f.assertContainerAlive(containerId),
        logFile: f.containerLogFile,
      },
    );
    return result;
  };

  // Seed realistic parked FIRST-song state on gen-1 using production submission,
  // upload, stem, seal, and firstSongDriver + publicationStep machinery.
  const audioBytes = new Uint8Array(managed.audio);
  let jobId = "";
  let submissionId = "";
  let postId = "0x" as Hex;
  let reservationId = "";
  let signedTxHash = "0x" as Hex;

  await withPersistedRuntime(
    f.gen1ContainerId,
    async ({ db, media, ports }) => {
      const session: AccountSession = {
        session_hash: hashText("parked-owner-session"),
        account_id: f.gen1Profile.accountId,
        author_id: f.gen1Session.authorId,
        binding_id: "owner-moss",
        wallet: f.ownerWallet,
        csrf_token: f.gen1Session.csrf,
        expires_at: Date.now() + 900_000,
      };
      const validatedAuth = await validateOwnerAuthorization(
        ownerAuthorization,
        communityConfig,
        ports.ownerVerification,
      );
      const profile = {
        recognition: recognitionProfile,
        communityOrigin: communityConfig.app.origin,
        execution: publicationExecutionProfile(ports),
        chainId: communityConfig.chainId,
        communityId: communityConfig.communityId,
        postsContract: communityConfig.postsContract,
        configurationRevision: communityConfig.configurationRevision,
        publisher: communityConfig.publisher,
        moderationSigner: communityConfig.policies.moderationSigner,
      };
      const created = await reserveOwnerSubmission(
        db,
        session,
        profile,
        validatedAuth.authorization,
        {
          title: "Parked First Signal",
          language: "en",
          lyrics: "First parked line\nSecond line clears after G3",
          original: true,
          acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
          rating: "general",
          terms: { revision: 1, allowsDerivatives: false },
          audioSha256: sha256(audioBytes),
          audioBytes: audioBytes.byteLength,
        },
        `parked-song-${options.dueAtBoot ? "due-at-boot" : "controlled-park"}`,
      );
      submissionId = created.submission_id;
      await uploadAudio(
        db,
        media,
        session.account_id,
        submissionId,
        new Request(`${f.origin}/api/uploads/${submissionId}/audio`, {
          method: "PUT",
          headers: {
            "content-type": "audio/mpeg",
            "content-length": String(audioBytes.byteLength),
          },
          body: audioBytes,
        }),
      );
      for (const slot of stemSlots) {
        await reserveStem(db, session.account_id, submissionId, slot, {
          sha256: sha256(audioBytes),
          byteLength: audioBytes.byteLength,
        });
        await uploadStem(
          db,
          media,
          session.account_id,
          submissionId,
          slot,
          new Request(`${f.origin}/api/uploads/${submissionId}/stems/${slot}`, {
            method: "PUT",
            headers: {
              "content-type": "audio/mpeg",
              "content-length": String(audioBytes.byteLength),
            },
            body: audioBytes,
          }),
        );
      }
      const sealed = await sealSubmission(
        db,
        media,
        session,
        profile,
        submissionId,
        Date.now(),
        validatedAuth.authorization,
      );
      jobId = sealed.jobId;
      postId = sealed.postId as Hex;

      const driver = firstSongDriver(ports);
      // Step 1: catalog_reserve (may park as catalog_pending until recognition
      // runtime drains its enrollment wake and marks recording ready).
      const stepNow = () => Date.now();
      for (let i = 0; i < 6; i++) {
        const job = await loadJob(db, jobId);
        if (job.phase === "pin_audio") break;
        if (job.phase === "uncertain") {
          await resumeUncertainJob(db, jobId, session.account_id, stepNow());
        }
        await Effect.runPromise(
          publicationStep(db, jobId, driver, { now: stepNow }),
        );
        await drainRecognitionWakes();
      }
      assert.equal((await loadJob(db, jobId)).phase, "pin_audio");
      assert.equal(acrCounts.uploads, 1);

      // Step 2: pin_audio, pin_lyrics, pin_manifest.
      // For the controlled unchanged parked successor case, advance the step
      // clock for pin_manifest + publication so the naturally saved due_at sits
      // in the future relative to successor boot; for dueAtBoot, use current
      // wall time so due_at <= bootNow.
      await Effect.runPromise(
        publicationStep(db, jobId, driver, { now: stepNow }),
      );
      if ((await loadJob(db, jobId)).phase === "pin_lyrics") {
        await Effect.runPromise(
          publicationStep(db, jobId, driver, { now: stepNow }),
        );
      }
      assert.equal((await loadJob(db, jobId)).phase, "pin_manifest");

      const currentDueRow = await db
        .withSession("first-primary")
        .prepare("SELECT due_at FROM publication_jobs WHERE job_id=?")
        .bind(jobId)
        .first<{ due_at: number }>();
      assert(currentDueRow, "pin_manifest_due_at_missing");
      const publicationClockNow = options.dueAtBoot
        ? Math.max(Date.now(), currentDueRow.due_at)
        : Math.max(Date.now() + 300_000, currentDueRow.due_at);
      const pubClock = { now: () => publicationClockNow };
      await Effect.runPromise(publicationStep(db, jobId, driver, pubClock));
      assert.equal((await loadJob(db, jobId)).phase, "publication");

      // Step 3: publication broadcasts the REAL signed legacy transaction to
      // Anvil. Because verifiedPostsHead checks head - 1n and no confirmation
      // block is mined yet, observePublication returns null and publicationStep
      // cleanly parks the job in phase='uncertain' (external_result_uncertain)
      // with lease_token=NULL, lease_until=0, and the persisted signed tx.
      const pubPhase = await Effect.runPromise(
        publicationStep(db, jobId, driver, pubClock),
      );
      assert.equal(pubPhase, "uncertain");
      assert.equal(hostRpc.sendRawTransactionCount, 1);

      const pubOp = await db
        .withSession("first-primary")
        .prepare(
          "SELECT * FROM external_operations WHERE job_id=? AND step='publication'",
        )
        .bind(jobId)
        .first<ExternalOperation>();
      assert(pubOp && pubOp.status === "uncertain" && pubOp.prepared_json);
      const prepared = JSON.parse(pubOp.prepared_json) as {
        replay: { transactionHash: Hex };
      };
      signedTxHash = prepared.replay.transactionHash;

      const obl = await db
        .withSession("first-primary")
        .prepare(
          "SELECT reservation_id,state,posting_json FROM publication_catalog_obligations WHERE job_id=?",
        )
        .bind(jobId)
        .first<{ reservation_id: string; state: string; posting_json: string | null }>();
      assert(obl && obl.state === "posting" && obl.posting_json);
      reservationId = obl.reservation_id;
    },
  );

  // Mine 1 confirmation block on Anvil so the signed publication tx is now
  // mined & confirmed on-chain (receipt.blockNumber <= head), yet remains
  // hidden from /api/feed and /proof & /audio pending catalog completion.
  await f.hosted.rpc("anvil_mine", ["0x1"]);
  const minedReceipt = await f.hosted.client.getTransactionReceipt({
    hash: signedTxHash,
  });
  assert.equal(minedReceipt.status, "success");

  // Reset Docker counts after setup so upgrade mutations are measured cleanly.
  const resetDocker = await f.docker.readState();
  resetDocker.counts = { create: 0, start: 0, stop: 0, rm: 0 };
  await f.docker.writeState(resetDocker);

  return {
    f,
    dual,
    sessionCookieFile,
    hostRpc,
    workerRpc,
    audioBytes,
    jobId,
    submissionId,
    postId,
    reservationId,
    signedTxHash,
    ownerWindow,
    immutableBefore,
    acrCounts,
    runDualUpgrade,
    drainRecognitionWakes,
    withPersistedRuntime,
  };
}

async function assertDualActiveReattestation(
  h: ParkedInstallationHarness,
  gen2Container: { Id: string; State: { StartedAt: string } },
) {
  const { f, dual, immutableBefore } = h;
  assert.equal(
    await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"),
    immutableBefore.original,
  );
  assert.equal(
    await readFile(f.activationFile, "utf8"),
    immutableBefore.pubActivation,
  );
  assert.equal(
    await readFile(dual.ppActivationFile, "utf8"),
    immutableBefore.ppActivation,
  );
  assert.equal(
    await readFile(dual.sidecarPath, "utf8"),
    immutableBefore.sidecar,
  );

  const reattestedPub = await readPrivateJSON<{
    schema: string;
    planId: string;
    planDigest: string;
    activationDigest: string;
    privatePracticeActivationDigest?: string;
    containers: Array<{ key: string; id: string; startedAt: string }>;
  }>(dual.pubAppliedPath);
  assert.equal(
    reattestedPub.schema,
    "pirate.web2-publishing-activation-applied/1",
  );
  assert.equal(reattestedPub.planId, f.gen1OriginalPlanBody.planId);
  assert.equal(reattestedPub.planDigest, dual.planDigest);
  assert.equal(reattestedPub.activationDigest, dual.pubDigest);
  assert.equal(reattestedPub.privatePracticeActivationDigest, dual.ppDigest);
  assert.deepEqual(reattestedPub.containers, [
    {
      key: dual.containerKey,
      id: gen2Container.Id,
      startedAt: gen2Container.State.StartedAt,
    },
  ]);

  const reattestedPp = await readPrivateJSON<{
    schema: string;
    planId: string;
    planDigest: string;
    activationDigest: string;
    publishingActivationDigest?: string;
    configurationRevision: number;
    activationTransactionHash: string;
    restartElapsedMs: number;
    containers: Array<{ key: string; id: string; startedAt: string }>;
  }>(dual.ppAppliedPath);
  assert.equal(
    reattestedPp.schema,
    "pirate.web2-private-practice-activation-applied/1",
  );
  assert.equal(reattestedPp.planId, f.gen1OriginalPlanBody.planId);
  assert.equal(reattestedPp.planDigest, dual.planDigest);
  assert.equal(reattestedPp.activationDigest, dual.ppDigest);
  assert.equal(reattestedPp.publishingActivationDigest, dual.pubDigest);
  assert.equal(reattestedPp.configurationRevision, 2);
  assert.equal(reattestedPp.activationTransactionHash, dual.activationTx);
  assert.equal(reattestedPp.restartElapsedMs, dual.restartElapsedMs);
  assert.deepEqual(reattestedPp.containers, [
    {
      key: dual.containerKey,
      id: gen2Container.Id,
      startedAt: gen2Container.State.StartedAt,
    },
  ]);

  const completed = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(f.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(
    completed.activationPin?.publishingActivationDigest,
    dual.pubDigest,
  );
  assert.equal(
    completed.activationPin?.privatePracticeActivationDigest,
    dual.ppDigest,
  );
  assert.equal(
    completed.activationPin?.priorContainers[0]?.id,
    f.gen1ContainerId,
  );
  assert.equal(
    completed.activationPin?.successorContainers?.[0]?.id,
    gen2Container.Id,
  );

  const capsRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/capabilities",
  });
  assert.equal(capsRes.status, 200);
  const capsBody = JSON.parse(capsRes.body.toString("utf8")) as {
    publication: boolean;
    upload: boolean;
    study: boolean;
    studyRuntime?: string;
    learningServiceMode?: string;
  };
  assert.equal(capsBody.publication, true);
  assert.equal(capsBody.upload, true);
  assert.equal(capsBody.study, true);
  assert.equal(capsBody.studyRuntime, "private-v5");
  assert.equal(capsBody.learningServiceMode, "internal");
}

async function assertEmptyFeedAndHiddenPost(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  postId: Hex,
  stage: string,
) {
  const feedRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/feed",
  });
  assert.equal(
    feedRes.status,
    200,
    `${stage}: /api/feed must return 200 (never 503 as empty)`,
  );
  const feedBody = JSON.parse(feedRes.body.toString("utf8")) as {
    posts: unknown[];
  };
  assert.deepEqual(feedBody.posts, [], `${stage}: /api/feed posts must be []`);

  for (const suffix of ["proof", "audio"] as const) {
    const res = await httpsCall({
      port: f.upstreamPort,
      ca: f.upstreamCa,
      serverName: f.upstreamServerName,
      host: f.originHost,
      path: `/api/public/posts/${postId}/${suffix}`,
    });
    assert.equal(
      res.status,
      503,
      `${stage}: /${suffix} must return 503 catalog_pending before G3`,
    );
    const body = JSON.parse(res.body.toString("utf8")) as { error?: string };
    assert.equal(
      body.error,
      "catalog_pending",
      `${stage}: /${suffix} error must be catalog_pending`,
    );
  }
}

async function assertPostG3PublicReadback(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  postId: Hex,
  signedTxHash: Hex,
  audioBytes: Uint8Array,
) {
  const feedRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/feed",
  });
  assert.equal(feedRes.status, 200);
  const feedBody = JSON.parse(feedRes.body.toString("utf8")) as {
    posts: Array<{
      manifest: { postId: string; authorId: string; title: string };
      transactionHash: string;
    }>;
  };
  assert.equal(feedBody.posts.length, 1);
  assert.equal(feedBody.posts[0]!.manifest.postId, postId);
  assert.equal(feedBody.posts[0]!.manifest.authorId, f.gen1Session.authorId);
  assert.equal(feedBody.posts[0]!.transactionHash, signedTxHash);

  const proofRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${postId}/proof`,
  });
  assert.equal(proofRes.status, 200);
  const proofBody = JSON.parse(proofRes.body.toString("utf8")) as {
    schema?: string;
    post?: { postId?: string; communityId?: string; configurationRevision?: number };
    transactionHash?: string;
    blockNumber?: string;
  };
  assert.equal(proofBody.schema, "pirate.community-publication-proof/1");
  assert.equal(proofBody.post?.postId, postId);
  assert.equal(proofBody.post?.communityId, f.input.config.communityId);
  assert.equal(proofBody.post?.configurationRevision, 2);
  assert.equal(proofBody.transactionHash, signedTxHash);
  assert.match(proofBody.blockNumber ?? "", /^[0-9]+$/);

  const fullAudioRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${postId}/audio`,
  });
  assert.equal(fullAudioRes.status, 200);
  const fullAudioBody = new Uint8Array(fullAudioRes.body);
  assert.equal(fullAudioBody.byteLength, audioBytes.byteLength);
  assert.equal(sha256(fullAudioBody), sha256(audioBytes));

  const rangeAudioRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${postId}/audio`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(rangeAudioRes.status, 206);
  const rangeAudioBody = new Uint8Array(rangeAudioRes.body);
  const expectedRange = audioBytes.subarray(0, 1024);
  assert.equal(rangeAudioBody.byteLength, expectedRange.byteLength);
  assert.equal(sha256(rangeAudioBody), sha256(expectedRange));

  const sessionRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(sessionRes.status, 200);
  const sessionBody = JSON.parse(sessionRes.body.toString("utf8")) as {
    authenticated: boolean;
    authorId: string;
  };
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.authorId, f.gen1Session.authorId);

  const profileRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(profileRes.status, 200);
  const profileBody = JSON.parse(profileRes.body.toString("utf8")) as {
    accountId: string;
    profile: { displayName: string };
  };
  assert.equal(profileBody.accountId, f.gen1Profile.accountId);
  assert.equal(
    profileBody.profile.displayName,
    f.gen1Profile.profile.displayName,
  );

  const capsRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/capabilities",
  });
  assert.equal(capsRes.status, 200);
  const capsBody = JSON.parse(capsRes.body.toString("utf8")) as {
    publication: boolean;
    upload: boolean;
    study: boolean;
    studyRuntime?: string;
    learningServiceMode?: string;
  };
  assert.equal(capsBody.publication, true);
  assert.equal(capsBody.upload, true);
  assert.equal(capsBody.study, true);
  assert.equal(capsBody.studyRuntime, "private-v5");
  assert.equal(capsBody.learningServiceMode, "internal");
}

test("offline dual-active rev-2 parked FIRST-song upgrade preserves state, reconciles stale host by-hash edge, parks cleanly on stale e9f390b6 Worker by-hash edge, and finishes G3 when Worker edge recovers", async (t) => {
  const h = await createParkedFirstSongHarness(t, { dueAtBoot: false });
  const { f } = h;

  // --- Pre-upgrade independent readback, clean queue, and two unchanged predecessor revisions ---
  await assertEmptyFeedAndHiddenPost(f, h.postId, "pre-upgrade");

  const statusBefore1 = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusBefore1.exitCode, 0);
  const parsedStatusBefore1 = JSON.parse(
    statusBefore1.stdout,
  ) as Web2UpgradeOfflineStatus;
  assert.equal(parsedStatusBefore1.state, "idle");
  assertCleanQueueState(parsedStatusBefore1, "pre-upgrade-1");

  const snapPre1 = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(snapPre1.job.phase, "uncertain");
  assert.equal(snapPre1.job.error_code, "external_result_uncertain");
  assert.equal(snapPre1.job.lease_token, null);
  assert.equal(snapPre1.job.lease_until, 0);
  assert(
    snapPre1.job.due_at > Date.now(),
    "controlled parked job must have future due_at",
  );
  assert.equal(
    (JSON.parse(snapPre1.job.progress_json) as { resumePhase?: string })
      .resumePhase,
    "publication",
  );
  assert.equal(snapPre1.obligation.state, "posting");
  assert.equal(snapPre1.obligation.reservation_id, h.reservationId);
  assert.equal(snapPre1.obligation.chain_receipt_json, null);
  assert.equal(snapPre1.obligation.promotion_receipt_json, null);

  // Second predecessor observation confirms unchanged revision, null lease,
  // saved resume step & due_at, and idle queue.
  const statusBefore2 = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusBefore2.exitCode, 0);
  const parsedStatusBefore2 = JSON.parse(
    statusBefore2.stdout,
  ) as Web2UpgradeOfflineStatus;
  assertCleanQueueState(parsedStatusBefore2, "pre-upgrade-2");

  const snapPre2 = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(snapPre2.job.revision, snapPre1.job.revision);
  assert.equal(hashJson(snapPre2), hashJson(snapPre1), "pre-upgrade snapshot drifted");

  // --- Dual-active state-preserving upgrade (gen-1 -> gen-2) with wizardDirectory & session/profile readback ---
  const upgradeOutcome = await h.runDualUpgrade();
  assert.equal(upgradeOutcome.installationId, f.installationId);
  assert.equal(upgradeOutcome.previousGeneration, 1);
  assert.equal(upgradeOutcome.generation, 2);

  const dockerAfterUpgrade = await f.docker.readState();
  assert.equal(dockerAfterUpgrade.containers.length, 1);
  const gen2Container = dockerAfterUpgrade.containers[0]!;
  assert.equal(gen2Container.Name, "/pirate-web2-gen2");
  assert.equal(gen2Container.State.Running, true);
  assert.notEqual(gen2Container.Id, f.gen1ContainerId);

  // --- Post-upgrade verification BEFORE ANY RESUME ---
  await assertDualActiveReattestation(h, gen2Container);
  await assertEmptyFeedAndHiddenPost(f, h.postId, "post-upgrade-pre-resume");

  const statusAfter = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusAfter.exitCode, 0);
  const parsedStatusAfter = JSON.parse(
    statusAfter.stdout,
  ) as Web2UpgradeOfflineStatus;
  assert.equal(parsedStatusAfter.state, "completed");
  assertCleanQueueState(parsedStatusAfter, "post-upgrade-pre-resume");

  const snapPostPreResume = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(hashJson(snapPostPreResume.job), hashJson(snapPre1.job), "publication_jobs changed across upgrade");
  assert.equal(hashJson(snapPostPreResume.operations), hashJson(snapPre1.operations), "external_operations changed across upgrade");
  assert.equal(hashJson(snapPostPreResume.obligation), hashJson(snapPre1.obligation), "publication_catalog_obligations changed across upgrade");
  assert.equal(
    hashJson(snapPostPreResume.spendingReservations),
    hashJson(snapPre1.spendingReservations),
    "spending_reservations changed across upgrade",
  );

  // Confirm rev-2 configurationRevision, execution profile (configurationSha256,
  // ownerScope, ownerWindow), and owner window are preserved unchanged.
  const preAuthority = assertRev2ExecutionProfile(
    snapPre1.job.authority_json,
    h.dual.rev2Pin.sha256,
    f.ownerGrant,
  );
  const postAuthority = assertRev2ExecutionProfile(
    snapPostPreResume.job.authority_json,
    h.dual.rev2Pin.sha256,
    f.ownerGrant,
  );
  assert.equal(
    (JSON.parse(snapPre1.obligation.intent_json) as { configurationRevision?: number })
      .configurationRevision,
    2,
  );
  assert.equal(
    hashJson(postAuthority.execution),
    hashJson(preAuthority.execution),
    "execution profile changed across upgrade",
  );
  assert.equal(
    postAuthority.ownerAuthorizationSha256,
    preAuthority.ownerAuthorizationSha256,
  );
  const postActivationBody = web2PublishingActivationBody(
    verifyRecord(
      JSON.parse(await readFile(f.activationFile, "utf8")) as SignedRecord<unknown>,
      f.trust,
    ),
    f.gen1OriginalPlanBody,
  );
  assert.equal(
    postActivationBody.attachment.authorization.authorization.validFrom,
    h.ownerWindow.validFrom,
  );
  assert.equal(
    postActivationBody.attachment.authorization.authorization.expiresAt,
    h.ownerWindow.expiresAt,
  );

  // --- Post-upgrade normal resume & mixed-version Worker recovery ---
  const prePubOp = snapPre1.operations.find((op) => op.step === "publication")!;
  assert(prePubOp);

  await h.withPersistedRuntime(gen2Container.Id, async ({ db, ports }) => {
    // Controlled future due_at: recoverCommunityJobs before due_at sends 0 wakes.
    const preDueWakes: PublicationWakeMessage[] = [];
    await recoverCommunityJobs(
      db,
      { send: async (m) => preDueWakes.push(m) },
      Date.now(),
    );
    assert.equal(preDueWakes.length, 0);

    // Enable stale 0xff..ff eth_getTransactionByHash.blockHash on BOTH host
    // RPC edge and older e9f390b6 shared-recognition Worker RPC edge.
    h.hostRpc.staleByHashBlockHash = true;
    h.workerRpc.staleByHashBlockHash = true;

    const driver = firstSongDriver(ports);
    const stepNow = () => Date.now();

    // Normal resumeUncertainJob + publicationStep reconciles the existing mined
    // Anvil tx via RC1 canonicalReceiptTransaction DESPITE host stale 0xff..ff
    // by-hash edge, with ZERO duplicate sends, ZERO host by-hash lookups, and
    // the exact same operation identity.
    const hostByHashBefore = h.hostRpc.getTransactionByHashCount;
    await resumeUncertainJob(db, h.jobId, f.gen1Profile.accountId, stepNow());
    const afterPubPhase = await Effect.runPromise(
      publicationStep(db, h.jobId, driver, { now: stepNow }),
    );
    assert.equal(afterPubPhase, "catalog_confirm");
    assert.equal(h.hostRpc.sendRawTransactionCount, 1);
    assert.equal(
      h.hostRpc.getTransactionByHashCount,
      hostByHashBefore,
      "RC1 host mined reconciliation must not call eth_getTransactionByHash",
    );

    const confirmedPubOp = await db
      .withSession("first-primary")
      .prepare(
        "SELECT operation_id,status,provider_id,prepared_json FROM external_operations WHERE job_id=? AND step='publication'",
      )
      .bind(h.jobId)
      .first<{
        operation_id: string;
        status: string;
        provider_id: string | null;
        prepared_json: string | null;
      }>();
    assert.equal(confirmedPubOp?.operation_id, prePubOp.operation_id);
    assert.equal(confirmedPubOp?.status, "confirmed");
    assert.equal(confirmedPubOp?.provider_id, h.signedTxHash);
    assert(
      confirmedPubOp?.prepared_json && prePubOp.prepared_json,
      "publication_prepared_json_missing",
    );
    assert.equal(
      hashText(confirmedPubOp.prepared_json),
      hashText(prePubOp.prepared_json),
      "publication_prepared_binding_changed",
    );

    // Next: catalog_confirm against the older e9f390b6 shared-recognition Worker
    // while its RPC edge returns stale 0xff..ff by-hash blockHash. The real
    // historical observer fails with publication_transaction_mismatch (503),
    // causing a clean park at catalog_confirm with obligation state='receipt'
    // and ZERO duplicate chain sends or ACRCloud uploads.
    const workerByHashBefore = h.workerRpc.getTransactionByHashCount;
    const afterStaleConfirm = await Effect.runPromise(
      publicationStep(db, h.jobId, driver, { now: stepNow }),
    );
    assert.equal(afterStaleConfirm, "uncertain");
    assert(
      h.workerRpc.getTransactionByHashCount > workerByHashBefore,
      "historical e9f390b6 Worker must call eth_getTransactionByHash",
    );
    assert.equal(h.hostRpc.sendRawTransactionCount, 1);
    assert.equal(h.acrCounts.uploads, 1);

    const parkedConfirmJob = await loadJob(db, h.jobId);
    assert.equal(parkedConfirmJob.phase, "uncertain");
    const parkedConfirmError = await db
      .withSession("first-primary")
      .prepare("SELECT error_code FROM publication_jobs WHERE job_id=?")
      .bind(h.jobId)
      .first<{ error_code: string | null }>();
    assert.equal(parkedConfirmError?.error_code, "catalog_pending");
    assert.equal(
      (JSON.parse(parkedConfirmJob.progress_json) as { resumePhase?: string })
        .resumePhase,
      "catalog_confirm",
    );
    const parkedConfirmObl = await db
      .withSession("first-primary")
      .prepare(
        "SELECT reservation_id,state,chain_receipt_json,promotion_receipt_json FROM publication_catalog_obligations WHERE job_id=?",
      )
      .bind(h.jobId)
      .first<{
        reservation_id: string;
        state: string;
        chain_receipt_json: string | null;
        promotion_receipt_json: string | null;
      }>();
    assert.equal(parkedConfirmObl?.reservation_id, h.reservationId);
    assert.equal(parkedConfirmObl?.state, "receipt");
    assert.notEqual(parkedConfirmObl?.chain_receipt_json, null);
    assert.equal(parkedConfirmObl?.promotion_receipt_json, null);

    // Recover the older e9f390b6 Worker RPC edge (healthy by-hash) while
    // keeping the RC1 host RPC stale 0xff..ff edge enabled. Normal resume +
    // publicationStep completes catalog_confirm -> published for the SAME job
    // and reservation with zero duplicate sends or uploads.
    h.workerRpc.staleByHashBlockHash = false;
    await resumeUncertainJob(db, h.jobId, f.gen1Profile.accountId, stepNow());
    const finalPhase = await Effect.runPromise(
      publicationStep(db, h.jobId, driver, { now: stepNow }),
    );
    assert.equal(finalPhase, "published");
    assert.equal(h.hostRpc.sendRawTransactionCount, 1);
    assert.equal(h.acrCounts.uploads, 1);

    const completedObl = await db
      .withSession("first-primary")
      .prepare(
        "SELECT reservation_id,state,chain_receipt_json,promotion_receipt_json FROM publication_catalog_obligations WHERE job_id=?",
      )
      .bind(h.jobId)
      .first<{
        reservation_id: string;
        state: string;
        chain_receipt_json: string | null;
        promotion_receipt_json: string | null;
      }>();
    assert.equal(completedObl?.reservation_id, h.reservationId);
    assert.equal(completedObl?.state, "complete");
    assert.notEqual(completedObl?.chain_receipt_json, null);
    assert.notEqual(completedObl?.promotion_receipt_json, null);
  });

  // --- Post-G3 public readback over restarted gen-2 container HTTPS ---
  await assertPostG3PublicReadback(f, h.postId, h.signedTxHash, h.audioBytes);
});

test("due-at-boot dual-active rev-2 parked FIRST-song successor recovers via actual recoverCommunityJobs + runCommunityJob wakes directly against healthy e9f390b6 Worker", async (t) => {
  const h = await createParkedFirstSongHarness(t, { dueAtBoot: true });
  const { f } = h;

  // --- Pre-upgrade verification: 200 empty feed, 503 catalog_pending, clean queue, two unchanged predecessor revisions ---
  await assertEmptyFeedAndHiddenPost(f, h.postId, "due-pre-upgrade");

  const statusBefore1 = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusBefore1.exitCode, 0);
  assertCleanQueueState(
    JSON.parse(statusBefore1.stdout) as Web2UpgradeOfflineStatus,
    "due-pre-upgrade-1",
  );
  const snapPre1 = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(snapPre1.job.phase, "uncertain");
  assert.equal(snapPre1.job.lease_token, null);
  assert.equal(snapPre1.job.lease_until, 0);
  assert(snapPre1.job.due_at <= Date.now(), "due-at-boot job must be due");

  const statusBefore2 = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusBefore2.exitCode, 0);
  assertCleanQueueState(
    JSON.parse(statusBefore2.stdout) as Web2UpgradeOfflineStatus,
    "due-pre-upgrade-2",
  );
  const snapPre2 = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(snapPre2.job.revision, snapPre1.job.revision);
  assert.equal(hashJson(snapPre2), hashJson(snapPre1), "pre-upgrade snapshot drifted");

  // --- Dual-active state-preserving upgrade (gen-1 -> gen-2) with wizardDirectory & session/profile readback ---
  const upgradeOutcome = await h.runDualUpgrade();
  assert.equal(upgradeOutcome.previousGeneration, 1);
  assert.equal(upgradeOutcome.generation, 2);

  const dockerAfterUpgrade = await f.docker.readState();
  const gen2Container = dockerAfterUpgrade.containers[0]!;
  assert.equal(gen2Container.Name, "/pirate-web2-gen2");
  assert.equal(gen2Container.State.Running, true);

  // --- Post-upgrade verification before wake ---
  await assertDualActiveReattestation(h, gen2Container);
  await assertEmptyFeedAndHiddenPost(f, h.postId, "due-post-upgrade-pre-wake");
  const statusAfter = await runOperatorCli(f.cliConfigPath, "status");
  assert.equal(statusAfter.exitCode, 0);
  assertCleanQueueState(
    JSON.parse(statusAfter.stdout) as Web2UpgradeOfflineStatus,
    "due-post-upgrade-pre-wake",
  );
  const snapPostPreWake = await readProtectedDatabaseSnapshot(
    f.dirs.database,
    h.jobId,
  );
  assert.equal(hashJson(snapPostPreWake.job), hashJson(snapPre1.job), "due publication_jobs changed across upgrade");
  assert.equal(hashJson(snapPostPreWake.operations), hashJson(snapPre1.operations), "due external_operations changed across upgrade");
  assert.equal(hashJson(snapPostPreWake.obligation), hashJson(snapPre1.obligation), "due obligation changed across upgrade");
  assert.equal(
    hashJson(snapPostPreWake.spendingReservations),
    hashJson(snapPre1.spendingReservations),
    "due spending_reservations changed across upgrade",
  );
  assertRev2ExecutionProfile(
    snapPre1.job.authority_json,
    h.dual.rev2Pin.sha256,
    f.ownerGrant,
  );
  assertRev2ExecutionProfile(
    snapPostPreWake.job.authority_json,
    h.dual.rev2Pin.sha256,
    f.ownerGrant,
  );
  assert.equal(
    (JSON.parse(snapPostPreWake.obligation.intent_json) as { configurationRevision?: number })
      .configurationRevision,
    2,
  );

  // --- Due-at-boot actual recoverCommunityJobs + runCommunityJob wake progression ---
  // Host RPC edge has stale 0xff..ff by-hash blockHash; older e9f390b6 Worker
  // RPC edge is healthy from the start (separately proving direct healthy G3
  // completion without any prior stale Worker park or manual resume).
  const prePubOp = snapPre1.operations.find((op) => op.step === "publication")!;
  assert(prePubOp);

  await h.withPersistedRuntime(gen2Container.Id, async ({ db, ports }) => {
    h.hostRpc.staleByHashBlockHash = true;
    h.workerRpc.staleByHashBlockHash = false;

    const wakeQueue: PublicationWakeMessage[] = [];
    const jobs: PublicationWakeQueue = {
      send: async (message) => {
        wakeQueue.push(message);
      },
    };

    // Actual boot scheduler sweep enqueues the due uncertain job at its saved revision.
    await recoverCommunityJobs(db, jobs, Date.now());
    assert.deepEqual(wakeQueue, [
      { jobId: h.jobId, revision: snapPre1.job.revision },
    ]);

    // Wake 1: runCommunityJob atomically resumes uncertain -> publication and
    // reconciles the original signed tx despite host stale 0xff..ff edge,
    // advancing to catalog_confirm and enqueueing the next revision wake.
    // No manual resumeUncertainJob call is made anywhere on this advancing job.
    const hostByHashBefore = h.hostRpc.getTransactionByHashCount;
    const wake1 = wakeQueue.shift()!;
    const phase1 = await runCommunityJob(
      ports,
      jobs,
      wake1.jobId,
      wake1.revision,
    );
    assert.equal(phase1, "catalog_confirm");
    assert.equal(h.hostRpc.sendRawTransactionCount, 1);
    assert.equal(
      h.hostRpc.getTransactionByHashCount,
      hostByHashBefore,
      "due-at-boot RC1 host mined reconciliation must not call eth_getTransactionByHash",
    );

    const midJob = await loadJob(db, h.jobId);
    assert.equal(midJob.phase, "catalog_confirm");
    assert.equal(midJob.revision, snapPre1.job.revision + 1);
    assert.deepEqual(wakeQueue, [
      { jobId: h.jobId, revision: midJob.revision },
    ]);

    // Wake 2: runCommunityJob completes catalog_confirm directly against the
    // healthy older e9f390b6 Worker and reaches published with zero extra wakes.
    const workerByHashBefore = h.workerRpc.getTransactionByHashCount;
    const wake2 = wakeQueue.shift()!;
    const phase2 = await runCommunityJob(
      ports,
      jobs,
      wake2.jobId,
      wake2.revision,
    );
    assert.equal(phase2, "published");
    assert.equal(wakeQueue.length, 0);
    assert(
      h.workerRpc.getTransactionByHashCount > workerByHashBefore,
      "healthy e9f390b6 Worker must independently verify via eth_getTransactionByHash",
    );
    assert.equal(h.hostRpc.sendRawTransactionCount, 1);
    assert.equal(h.acrCounts.uploads, 1);

    // Verify same publication operation_id + prepared binding and completed obligation.
    const finalPubOp = await db
      .withSession("first-primary")
      .prepare(
        "SELECT operation_id,status,provider_id,prepared_json FROM external_operations WHERE job_id=? AND step='publication'",
      )
      .bind(h.jobId)
      .first<{
        operation_id: string;
        status: string;
        provider_id: string | null;
        prepared_json: string | null;
      }>();
    assert.equal(finalPubOp?.operation_id, prePubOp.operation_id);
    assert.equal(finalPubOp?.status, "confirmed");
    assert.equal(finalPubOp?.provider_id, h.signedTxHash);
    assert(
      finalPubOp?.prepared_json && prePubOp.prepared_json,
      "due_publication_prepared_json_missing",
    );
    assert.equal(
      hashText(finalPubOp.prepared_json),
      hashText(prePubOp.prepared_json),
      "due_publication_prepared_binding_changed",
    );

    const completedObl = await db
      .withSession("first-primary")
      .prepare(
        "SELECT reservation_id,state,chain_receipt_json,promotion_receipt_json FROM publication_catalog_obligations WHERE job_id=?",
      )
      .bind(h.jobId)
      .first<{
        reservation_id: string;
        state: string;
        chain_receipt_json: string | null;
        promotion_receipt_json: string | null;
      }>();
    assert.equal(completedObl?.reservation_id, h.reservationId);
    assert.equal(completedObl?.state, "complete");
    assert.notEqual(completedObl?.chain_receipt_json, null);
    assert.notEqual(completedObl?.promotion_receipt_json, null);
  });

  // --- Post-G3 public readback over restarted gen-2 container HTTPS ---
  await assertPostG3PublicReadback(f, h.postId, h.signedTxHash, h.audioBytes);
});
