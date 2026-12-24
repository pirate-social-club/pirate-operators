import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { sha256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { openInstalledCommunityStorage } from "../deploy/linux/community-release-bootstrap.ts";
import { communityPinSocket } from "../deploy/linux/community-release-path.ts";
import { canonicalDigest, signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import type { Web2RuntimeBindingInputs, Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { hashJson, hashText, publicId } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import type { OwnerAuthorization } from "../packages/community/owner-authorization.ts";
import { CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { publicationInput } from "../packages/community/publication-input.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { signServiceRequest } from "../packages/moderation/pairing.ts";
import { readCanonicalIntent } from "../packages/recognition/canonical-intent.ts";
import type { RecognitionProfile } from "../packages/recognition/intent.ts";
import type { ManagedCatalogBinding } from "../packages/recognition/provider-binding.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { communityFetch, communityQueue, type CommunityEnv } from "../services/community-application.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { sharedRecognitionRuntime, type RecognitionWake } from "../services/shared-recognition-runtime.ts";
import { communityRuntime } from "./community-runtime.ts";
import { socketFetch } from "./fixtures/community-pin-socket.ts";
import {
  web2Controller,
  web2Owner,
  web2OwnerAuthorizationData,
  web2Publisher,
  web2SongChain,
} from "./fixtures/web2-first-song-chain.ts";

const PUBLISHER_KEY_HEX = "11".repeat(32);
const RECOGNITION_SIGNER_KEY_HEX = "73".repeat(32);
const REAL_RELEASE_FILE_COUNT = 28_666;

function buildRealisticReleaseManifest(count = REAL_RELEASE_FILE_COUNT): Record<string, string> {
  const files: Record<string, string> = {};
  const digest = "a".repeat(64);
  for (let i = 0; i < count; i++) {
    const dir = String(i % 256).padStart(3, "0");
    const name = String(i).padStart(6, "0");
    files[`toolchain/node_modules/@pirate-release/pkg-${dir}/dist/esm/internal/chunk-${name}.mjs`] = digest;
  }
  return files;
}

async function writePrivateAtomic(path: string, content: string | Buffer) {
  const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, path);
}

async function applySql(db: D1Database, filePath: string) {
  const sql = await readFile(filePath, "utf8");
  await db.batch(
    sql
      .replace(/^--.*$/gm, "")
      .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => db.prepare(part)),
  );
}

// The first generation stores a file while no safe block has the registration.
for (const generation of [2, 1] as const) test(
  generation === 2
    ? "openInstalledCommunityStorage resolves >1 MiB (4.2 MB) Branch B web2-binding-intent.json when activation file is empty and preserves attachment digest guards"
    : "a new installation stores a song's file before its registration is safe, and none once its authority has changed",
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "p-pin-"));
    const evidenceRoot = join(root, "ev");
    const opDir = join(root, "op");
    const keysDir = join(root, "k");
    const agentDir = join(root, "a");
    const bindingDir = join(root, "b");
    const admissionDir = join(root, "ad");
    const readbackDir = join(root, "r");
    const stateRoot = join(root, "st");
    for (const dir of [
      evidenceRoot,
      opDir,
      keysDir,
      agentDir,
      bindingDir,
      admissionDir,
      readbackDir,
      stateRoot,
    ]) {
      await mkdir(dir, { mode: 0o700 });
    }

    const installationId = "gen2-branch-b-pin-" + randomBytes(4).toString("hex");
    const frame = await processIdentity(process.pid);
    assert(frame);
    const lease = await acquireOperation(
      opDir,
      "gen2-branch-b-pin-test",
      installationId,
      { purpose: "gen2-binding-intent-read-bound" },
      frame.pidNamespace,
    );

    const issuerPair = generateKeyPairSync("ed25519");
    const issuerPrivateKey = issuerPair.privateKey.export({ format: "der", type: "pkcs8" });
    const issuerKeyFile = join(keysDir, "issuer.der");
    await writeFile(issuerKeyFile, issuerPrivateKey, { mode: 0o600 });
    const trust: TrustAnchor = {
      keyId: "gen2-branch-b-pin-issuer",
      spki: issuerPair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };

    const masterKeyFile = join(keysDir, "media.key");
    const publisherKeyFile = join(keysDir, "pub.key");
    await writeFile(masterKeyFile, randomBytes(32), { mode: 0o600 });
    await writeFile(publisherKeyFile, Buffer.from(PUBLISHER_KEY_HEX, "hex"), { mode: 0o600 });

    const authenticationKey = randomBytes(32);
    const agentSocket = join(agentDir, "k.sock");
    const agent = await startManagedKeyAgent({
      socket: agentSocket,
      directory: agentDir,
      installationId,
      authenticationKey,
      lease,
      keys: [
        { ref: "community-media", generation: 1, path: masterKeyFile, bytes: 32 },
        { ref: "community-publisher", generation: 1, path: publisherKeyFile, bytes: 32 },
      ],
      signingKeyFile: issuerKeyFile,
      trust,
      permittedProfileDigests: new Set<string>(),
      capturedRoots: [],
    });
    const channel = await createManagedKeyClient({
      socket: agentSocket,
      installationId,
      authenticationKey,
      lease,
    });

    const community = await communityRuntime();
    const recognitionMf = new Miniflare({
      modules: true,
      script: "export default { fetch() { throw new Error('unused'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: ["RECOGNITION"],
    });
    const recognitionDb = (await recognitionMf.getD1Database("RECOGNITION")) as unknown as D1Database;

    let chain: Awaited<ReturnType<typeof web2SongChain>> | undefined;
    let hostStorage: Awaited<ReturnType<typeof openInstalledCommunityStorage>> | undefined;

    t.after(async () => {
      try {
        await hostStorage?.close();
      } catch {}
      try {
        channel.dispose();
      } catch {}
      try {
        await agent.close();
      } catch {}
      await Promise.allSettled([
        chain?.close(),
        community.dispose(),
        recognitionMf.dispose(),
      ]);
      await rm(root, { recursive: true, force: true });
    });

    for (const name of ["0011_manual_rewards.sql", "0012_owner_budget_windows.sql"]) {
      await applySql(community.db, `apps/community-wizard/infra/migrations/${name}`);
    }
    await community.db.batch(
      catalogPhaseTransitionStatements(
        community.db,
        await readFile("packages/community/catalog-phase-rebuild.sql", "utf8"),
      ),
    );
    await applySql(community.db, "packages/community/catalog-obligation.sql");
    await applySql(recognitionDb, "packages/recognition/schema.sql");

    const recognitionSigner = privateKeyToAccount(`0x${RECOGNITION_SIGNER_KEY_HEX}`);
    const namespace = hashText("gen2-branch-b-pin-recognition");
    const credentials = {
      host: "identify-eu-west-1.acrcloud.com",
      accessKey: "fixture-key",
      accessSecret: "fixture-secret",
    };
    const recognitionBinding: ManagedCatalogBinding = {
      schema: "pirate.managed-recognition-binding/1",
      namespace,
      catalogOrigin: "https://api-v2.acrcloud.com",
      bucketId: "123",
      projectId: "gen2-pin-regression",
      identifyHost: credentials.host,
      accessKeySha256: hashJson({ accessKey: credentials.accessKey }),
      associationEvidenceSha256: hashText("gen2-pin-regression-association"),
    };
    const publicProfile = {
      schema: "pirate.recognition-profile/1" as const,
      namespace,
      origin: "https://recognition.web2.example",
      signer: recognitionSigner.address.toLowerCase(),
      providerBindingSha256: hashJson(recognitionBinding),
    };
    const recognition: RecognitionProfile = {
      ...publicProfile,
      sha256: hashJson(publicProfile),
    };
    const recognitionJournal = {
      epoch: hashText("gen2-pin-regression-epoch"),
      restoreAnchorSha256: hashText("gen2-pin-regression-anchor"),
    };
    await recognitionDb
      .prepare("INSERT INTO shared_recognition_installation VALUES(?,?,?,?)")
      .bind(
        namespace,
        recognition.sha256,
        recognitionJournal.epoch,
        recognitionJournal.restoreAnchorSha256,
      )
      .run();

    chain = await web2SongChain(recognition, { evidenceDirectory: evidenceRoot });
    const c = chain;
    const deployment = c.deployment;
    const config = c.current();
    const nowSec = Math.floor(Date.now() / 1000);

    const grantDraft = {
      schema: "pirate.owner-publishing-grant/1" as const,
      sha256: "0x" + "00".repeat(32),
      communityId: c.profile.communityId,
      communityOrigin: deployment.origin,
      ownerWallet: web2Owner.address.toLowerCase(),
      policy: config.policies.admission,
      destination: {
        chainId: 6343,
        postsContract: deployment.posts.address,
        publisher: web2Publisher.address.toLowerCase(),
      },
      validFrom: nowSec - 60,
      expiresAt: nowSec + 3600,
      limits: {
        songs: 3,
        pinAdds: 15,
        pinBytes: String(64 * 1024 * 1024),
        recognitionRequests: 12,
        postFeeWei: "90000000000000",
      },
    };
    const grant = validateOwnerGrant({
      ...grantDraft,
      sha256: ownerGrantDigest(grantDraft),
    });

    const authorization: OwnerAuthorization = {
      schema: "pirate.owner-publishing-authorization/2",
      communityId: c.profile.communityId,
      ownerWallet: grant.ownerWallet,
      policy: grant.policy,
      validFrom: grant.validFrom,
      expiresAt: grant.expiresAt,
    };
    const ownerAuthorization = {
      authorization,
      signature: await web2Controller.signTypedData(
        web2OwnerAuthorizationData(authorization, config),
      ),
    };

    const enrollmentId = hashText("gen2-branch-b-enrollment");
    const scope = {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId,
      installationId: c.profile.installationId,
      hostInstallationId: installationId,
      deploymentDigest: hashJson(deployment),
      communityId: c.profile.communityId,
      origin: deployment.origin,
      controller: config.controller as Hex,
      ownerWallet: grant.ownerWallet as Hex,
      policy: config.policies.admission,
      chainId: 6343 as const,
      postsContract: deployment.posts.address,
      publisher: web2Publisher.address.toLowerCase() as Hex,
    };
    const selectionBody = {
      schema: "pirate.web2-configured-owner-grant/1" as const,
      scope,
      grant,
      admissionReference: "gen2-branch-b:0x1",
    };
    const selection = {
      ...selectionBody,
      selectionDigest: hashJson(selectionBody),
    };
    const attachmentBody = {
      schema: "pirate.web2-publishing-attachment/1" as const,
      selection,
      authorization: ownerAuthorization,
      custodyBindingDigest: hashText("gen2-branch-b-custody"),
    };
    const attachment = publishingAttachment({
      ...attachmentBody,
      digest: hashJson(attachmentBody),
    });

    const installedDraft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId,
        communityId: c.profile.communityId,
        installationId: c.profile.installationId,
        profile: deployment.directoryProfile,
        configurationUri: c.original.plan.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: c.original.transactionHash,
            receipt: { transactionHash: c.original.transactionHash },
          },
        ],
      },
    });

    const durableScope = "a".repeat(64);
    const hostFingerprint = "gen2-branch-b-host-fingerprint";
    const releaseArtifactDigest = "0x" + "b".repeat(64);
    const releaseSourceDigest = "0x" + "c".repeat(64);
    const targetDigest = "d".repeat(64);
    const planId = "web2-gen2-" + enrollmentId.slice(2, 18);

    const plan: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId,
      installationId,
      durableScope,
      generation,
      draft: installedDraft,
      releaseArtifactDigest,
      releaseSourceDigest,
      publishingAttachmentDigest: attachment.digest,
      targetDigest,
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: c.original.transactionHash,
        registrationBlock: "1",
        registrationBlockHash: ("0x" + "1".repeat(64)) as Hex,
        ...(generation === 1
          ? { includedBlock: String(c.enrolled.receipt.blockNumber), includedBlockHash: c.enrolled.receipt.blockHash }
          : { safeBlock: "1", safeBlockHash: ("0x" + "1".repeat(64)) as Hex }),
        observedAt: String(nowSec),
        configurationRevision: config.configurationRevision,
        configurationSha256: canonicalDigest(config),
      },
      registrationAuthority: {
        registrar: c.original.plan.registrar,
        registrarRevision: String(c.original.plan.registrarRevision),
        maxSafeBlockAgeSeconds: deployment.freshness.maxSafeBlockAgeSeconds,
      },
    };

    const admission: Web2HostAdmission = {
      schema: "pirate.linux-web2-host-admission/1",
      installationId,
      directoryInstallationId: c.profile.installationId,
      communityId: c.profile.communityId,
      generation,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 3_600_000,
      hostFingerprint,
      releaseArtifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(installedDraft),
      revokedPlanIds: [],
    };

    const currentAdmissionFile = join(admissionDir, "web2-host-admission.json");
    const activationPath = join(admissionDir, "web2-publishing-activation.json");
    const originalPlanPath = join(bindingDir, "web2-original.json");
    const intentPath = join(bindingDir, "web2-binding-intent.json");
    const readbackKeyFile = join(readbackDir, "readback.key");
    await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });

    await writePrivateAtomic(
      originalPlanPath,
      JSON.stringify(signRecord(plan, trust, issuerPrivateKey)) + "\n",
    );
    await writePrivateAtomic(
      currentAdmissionFile,
      JSON.stringify(signRecord(admission, trust, issuerPrivateKey)) + "\n",
    );
    // Branch B host state: web2-publishing-activation.json exists and is 0 bytes.
    await writePrivateAtomic(activationPath, "");

    const realisticManifest = buildRealisticReleaseManifest();
    const buildIntentBody = (overrides: Record<string, unknown> = {}) => ({
      schema: "pirate.web2-runtime-binding-intent/1",
      bootstrapDigest: "e".repeat(64),
      policyDigest: "f".repeat(64),
      draft: installedDraft,
      publishingAttachment: attachment,
      release: {
        schema: "pirate.complete-linux-web2-release/1",
        files: realisticManifest,
      },
      admission,
      ...overrides,
    });

    await writePrivateAtomic(intentPath, JSON.stringify(buildIntentBody()) + "\n");

    const activationStat = await stat(activationPath);
    const intentStat = await stat(intentPath);
    assert.equal(activationStat.size, 0, "Branch B activation file must be empty");
    assert.ok(
      intentStat.size > 4_100_000,
      `expected realistic >4.1 MB web2-binding-intent.json, got ${intentStat.size} bytes`,
    );

    const policyBody = {
      schema: "pirate.web2-runtime-binding-policy/1" as const,
      bootstrapArtifactDigest: releaseArtifactDigest,
      bootstrapSourceDigest: releaseSourceDigest,
      installationId,
      generation,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 3_600_000,
      origin: deployment.origin,
      hostFingerprint,
      graph: {
        installationId,
        durableScope,
        readbackKeyFile,
        releaseRoot: root,
        stateRoots: { configuration: bindingDir, objects: join(root, "objects") },
        applicationBindings: [],
        secretBindings: [],
        requiredRoles: [],
      },
      bindingDirectory: bindingDir,
      currentAdmissionFile,
      nativeRuntimeDirectory: root,
    } as unknown as Web2RuntimeBindingPolicy;
    const signedPolicy = signRecord(policyBody, trust, issuerPrivateKey);

    const filebaseToken = "gen2-pin-token-" + randomBytes(8).toString("hex");
    const pinnedObjects = new Map<string, Uint8Array>();
    let filebaseAdds = 0;
    let gatewayFetches = 0;

    const pinTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.origin === "https://rpc.filebase.io") {
        assert.equal(request.headers.get("authorization"), "Bearer " + filebaseToken);
        if (url.pathname === "/api/v0/pin/ls") {
          const wanted = url.searchParams.get("arg");
          const keys: Record<string, { Type: string }> = {};
          for (const cid of pinnedObjects.keys()) {
            if (!wanted || wanted === cid) keys[cid] = { Type: "recursive" };
          }
          return Response.json({ Keys: keys });
        }
        if (url.pathname === "/api/v0/add") {
          const form = await request.formData();
          const file = form.get("file");
          assert(file instanceof File);
          const bytes = new Uint8Array(await file.arrayBuffer());
          const cid = (await preparePin(bytes, "audio/mpeg")).uri.slice(7);
          pinnedObjects.set(cid, bytes);
          filebaseAdds++;
          return new Response(JSON.stringify({ Hash: cid }) + "\n", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      if (
        url.origin === "https://gateway.pinata.cloud" ||
        url.origin === "https://ipfs.filebase.io" ||
        deployment.ipfsGateways.includes(url.origin)
      ) {
        gatewayFetches++;
        const cid = url.pathname.replace(/^\/ipfs\//, "");
        const bytes = pinnedObjects.get(cid) ?? c.contents.get(cid);
        if (bytes) return new Response(Buffer.from(bytes), { status: 200 });
        return new Response("not found", { status: 404 });
      }
      return new Response("unexpected origin", { status: 502 });
    };

    const chainIpfsTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const cid = url.pathname.replace(/^\/ipfs\//, "");
      const bytes = c.contents.get(cid) ?? pinnedObjects.get(cid);
      if (bytes) return new Response(Buffer.from(bytes), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    // Set up real community Worker + shared recognition so pin_audio runs against
    // a real sealed submission, ready recognition receipt, and canonical pin-source route.
    const wakes: RecognitionWake[] = [];
    const currentAccount = async (accountId: string, wallet: string, authorId: string) => {
      const row = await community.db
        .withSession("first-primary")
        .prepare(
          "SELECT a.account_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND b.subject=? AND b.network=6343",
        )
        .bind(accountId, authorId, wallet)
        .first();
      assert(row, "owner_account_fence_changed");
    };

    let recognitionService!: ReturnType<typeof sharedRecognitionRuntime>;
    const env = {
      DB: community.db,
      MEDIA: community.media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture assets") },
      COMMUNITY_NAME: deployment.name,
      PLAN_ID: deployment.planId,
      APPLICATION_PROFILE_HASH: hashText("gen2-branch-b-app"),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${PUBLISHER_KEY_HEX}`,
      MANAGED_PROFILE_HASH: hashText("gen2-branch-b-managed"),
      OWNER_GRANT_JSON: JSON.stringify(grant),
      OWNER_AUTHORIZATION_JSON: JSON.stringify(ownerAuthorization),
      WEB2_PUBLISHING_ATTACHMENT_JSON: JSON.stringify(attachment),
      WEB2_PUBLISHING_ATTACHMENT_SHA256: attachment.digest,
      WEB2_PUBLISHING_SELECTION_SHA256: selection.selectionDigest,
      OWNER_GRANT_ADMISSION_REFERENCE: selection.admissionReference,
      RECOGNITION_PROFILE_JSON: JSON.stringify(recognition),
      CATALOG_ACCOUNT_FENCE: currentAccount,
      CATALOG_TRANSPORT: (request: Request) => recognitionService.fetch(request),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      MANAGED_RELEASE_SERVICE: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          if (url.pathname === "/health") {
            return Response.json({
              profileHash: hashText("gen2-branch-b-managed"),
              ownerRelease: {
                configured: true,
                grantSha256: grant.sha256,
                selectionDigest: selection.selectionDigest,
                admissionReference: selection.admissionReference,
              },
            });
          }
          return new Response("not found", { status: 404 });
        },
      },
    } as unknown as CommunityEnv;

    const currentConfig = async () => c.current();
    const canonicalPorts = () =>
      firstSongRuntime(env, c.current(), currentConfig, deployment).catalog!;

    const acrFiles = new Map<
      string,
      {
        id: number;
        bucket_id: number;
        title: string;
        acr_id: string;
        state: number;
        user_defined: Record<string, string>;
      }
    >();
    let acrCounter = 0;

    recognitionService = sharedRecognitionRuntime({
      db: recognitionDb,
      profile: recognition,
      binding: recognitionBinding,
      credentials,
      catalogToken: "fixture-catalog-token",
      signer: recognitionSigner,
      communities: new Map([[c.profile.communityId, canonicalPorts()]]),
      grants: new Map([
        [c.profile.communityId, { validFrom: grant.validFrom, expiresAt: grant.expiresAt }],
      ]),
      statusHoldMs: 0,
      quotas: { service: 100, community: 60 },
      journal: recognitionJournal,
      queue: {
        send: async (wake) => {
          wakes.push(wake);
        },
      },
      providerTransport: {
        async request(request: Request) {
          const url = new URL(request.url);
          if (url.hostname.startsWith("identify-")) {
            const row = [...acrFiles.values()][0];
            return Response.json(
              row
                ? { status: { code: 0 }, metadata: { custom_files: [{ acrid: row.acr_id }] } }
                : { status: { code: 1001 } },
            );
          }
          if (request.method === "POST") {
            acrCounter++;
            const form = await request.formData();
            const title = String(form.get("title"));
            const row = {
              id: acrCounter,
              bucket_id: 123,
              title,
              acr_id: `gen2-custom-${acrCounter}`,
              state: 1,
              user_defined: JSON.parse(String(form.get("user_defined"))) as Record<string, string>,
            };
            acrFiles.set(title, row);
            return Response.json({ data: row });
          }
          return Response.json({
            data: [...acrFiles.values()].filter(
              (row) => row.title === url.searchParams.get("search"),
            ),
            next_page_url: null,
          });
        },
      },
      withdrawal: async () => {
        throw new Error("unused");
      },
    });

    let registeredAttachmentCalls = 0;
    hostStorage = await openInstalledCommunityStorage(
      stateRoot,
      {
        policy: signedPolicy,
        trust,
        lease,
        now: () => Date.now(),
        chain: {
          // Through the gateway, which can hold the safe block back.
          client: megaethReadClient(undefined, deployment.rpcUrl),
          send: chainIpfsTransport,
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
          deployment: deployment.directoryProfile,
          registrar: c.original.plan.registrar,
          registrarRevision: c.original.plan.registrarRevision,
        },
        publishing: {
          directory: bindingDir,
          grants: {
            reconcile: async (selectionDigest: string) => ({
              selectionDigest,
              grantDigest: grant.sha256,
              admissionReference: selection.admissionReference,
              state: "attached",
            }),
          } as unknown as NonNullable<Web2RuntimeBindingInputs["publishing"]>["grants"],
          publisher: {} as NonNullable<Web2RuntimeBindingInputs["publishing"]>["publisher"],
        },
      } as unknown as Web2RuntimeBindingInputs,
      {
        channel,
        keyRef: "community-media",
        keyGeneration: 1,
        publisherKey: { reference: "community-publisher", generation: 1 },
        send: pinTransport,
        registeredAttachment: async () => {
          registeredAttachmentCalls++;
          throw new Error("branch_b_must_not_read_registeredAttachment");
        },
        canonicalTransport: (request) =>
          communityCanonicalFetch(request, canonicalPorts(), "community-pinner"),
      },
    );

    const savedVault = await hostStorage.vault.checkAndSave({
      requestId: randomBytes(16).toString("hex"),
      token: filebaseToken,
      baseGeneration: null,
    });
    assert.equal(savedVault.state, "saved");

    const pinSocket = communityPinSocket(readbackKeyFile);
    env.COMMUNITY_PIN_SERVICE = {
      fetch: (request: Request) => socketFetch(pinSocket, request),
    } as Fetcher;

    // Authenticate owner and seal a real song submission.
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(deployment.origin + path, init), env);
    const challengeRes = await call("/api/auth/challenge", {
      method: "POST",
      headers: { origin: deployment.origin, "content-type": "application/json" },
      body: JSON.stringify({ address: web2Owner.address }),
    });
    assert.equal(challengeRes.status, 200);
    const challenge = (await challengeRes.json()) as { id: string; message: string };
    const verifyRes = await call("/api/auth/verify", {
      method: "POST",
      headers: { origin: deployment.origin, "content-type": "application/json" },
      body: JSON.stringify({
        id: challenge.id,
        signature: await web2Owner.signMessage({ message: challenge.message }),
      }),
    });
    assert.equal(verifyRes.status, 200);
    const cookie = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
    const sessionRes = await call("/api/session", { headers: { cookie } });
    assert.equal(sessionRes.status, 200);
    const session = (await sessionRes.json()) as { csrf: string };

    const write = (
      path: string,
      method: string,
      body: BodyInit,
      extra: Record<string, string> = {},
    ) =>
      call(path, {
        method,
        body,
        headers: {
          cookie,
          origin: deployment.origin,
          "x-csrf-token": session.csrf,
          ...extra,
        },
      });

    const audio = new Uint8Array(400 * 417);
    for (let i = 0; i < 400; i++) audio.set([0xff, 0xfb, 0x90, 0], i * 417);
    const expectedAudioPin = await preparePin(audio, "audio/mpeg");

    const reserveRes = await write(
      "/api/uploads",
      "POST",
      JSON.stringify({
        title: "Gen2 Branch B First Song",
        language: "en",
        lyrics: "We sail at dawn\nAcross the sea",
        original: true,
        acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
        rating: "general",
        terms: { revision: 1, allowsDerivatives: false },
        audioSha256: sha256(audio),
        audioBytes: audio.length,
      }),
      {
        "content-type": "application/json",
        "idempotency-key": "gen2-branch-b-" + randomBytes(8).toString("hex"),
      },
    );
    assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
    const { submissionId } = (await reserveRes.json()) as { submissionId: string };

    const uploadAudioRes = await write(`/api/uploads/${submissionId}/audio`, "PUT", audio, {
      "content-type": "audio/mpeg",
    });
    assert.equal(uploadAudioRes.status, 200, await uploadAudioRes.clone().text());

    for (const slot of ["instrumental", "vocals"] as const) {
      const reserveStemRes = await write(
        `/api/uploads/${submissionId}/stems/${slot}`,
        "POST",
        JSON.stringify({ sha256: sha256(audio), byteLength: audio.length }),
        { "content-type": "application/json" },
      );
      assert.equal(reserveStemRes.status, 201, await reserveStemRes.clone().text());
      const uploadStemRes = await write(
        `/api/uploads/${submissionId}/stems/${slot}`,
        "PUT",
        audio,
        { "content-type": "audio/mpeg" },
      );
      assert.equal(uploadStemRes.status, 200, await uploadStemRes.clone().text());
    }

    const sealRes = await write(`/api/uploads/${submissionId}/seal`, "POST", "{}", {
      "content-type": "application/json",
    });
    assert.equal(sealRes.status, 202, await sealRes.clone().text());
    const { jobId } = (await sealRes.json()) as { jobId: string };

    // Drive catalog_reserve through real communityQueue + sharedRecognitionRuntime until
    // recognition reaches ready and the job advances to pin_audio.
    for (let round = 0; round < 15; round++) {
      await communityQueue(
        {
          messages: [
            { body: { jobId }, ack() {}, retry() {} } as Message<{ jobId: string }>,
          ],
        },
        {
          ...env,
          COMMUNITY_PIN_SERVICE: {
            fetch: async () =>
              Response.json({ error: "stop_before_queue_pin" }, { status: 503 }),
          } as unknown as Fetcher,
        },
      );
      await recognitionService.scheduled();
      while (wakes.length > 0) {
        const wake = wakes.shift()!;
        await recognitionService.queue({
          messages: [
            {
              body: wake,
              ack() {},
              retry() {
                wakes.push(wake);
              },
            } as Message<RecognitionWake>,
          ],
        });
      }
      const readyRec = await recognitionDb
        .prepare("SELECT state FROM shared_recognition_recordings LIMIT 1")
        .first<{ state: string }>();
      const job = await loadJob(community.db, jobId);
      if (readyRec?.state === "ready" && (job.phase === "pin_audio" || job.phase === "uncertain")) {
        break;
      }
    }

    // Hold a live publication lease so communityCanonicalFetch("ready") can issue
    // live ready evidence to the host pin sidecar.
    await community.db
      .prepare(
        "UPDATE publication_jobs SET phase='pin_audio', lease_token='gen2-pin-lease', lease_until=? WHERE job_id=?",
      )
      .bind(Date.now() + 180_000, jobId)
      .run();

    const input = await publicationInput(community.db, community.media, jobId, config);
    const canonicalIntent = await readCanonicalIntent(canonicalPorts(), jobId);
    assert.equal(canonicalIntent.intent.jobId, jobId);

    async function sendSignedPin(
      path: "/v1/owner-releases/pin" | "/v1/owner-releases/pin/status",
      action: "release_pin" | "release_pin_status",
      role: "audio" | "lyrics" | "post_manifest",
    ) {
      const now = Math.floor(Date.now() / 1000);
      const signed = await signServiceRequest(
        web2Publisher,
        {
          action,
          communityId: config.communityId,
          communityOrigin: config.app.origin,
          serviceOrigin: config.app.origin,
          configurationRevision: config.configurationRevision,
          nonce: publicId(),
          issuedAt: now,
          expiresAt: now + 300,
        },
        { context: input.context, role },
      );
      const response = await socketFetch(
        pinSocket,
        new Request(config.app.origin + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(signed),
        }),
      );
      const body = (await response.json()) as Record<string, unknown>;
      return { status: response.status, body };
    }

    // 1. Positive path: empty activation file + ~4.2 MB web2-binding-intent.json resolves
    //    the publishing attachment and completes the real audio pin over the Unix socket.
    if (generation === 1) await c.holdSafe(BigInt(c.enrolled.receipt.blockNumber) - 1n);
    const pinReply = await sendSignedPin("/v1/owner-releases/pin", "release_pin", "audio");
    assert.equal(
      pinReply.status,
      200,
      `expected 200 on realistic 4.2 MB web2-binding-intent.json, got ${pinReply.status}: ${JSON.stringify(pinReply.body)}`,
    );
    const pinResult = pinReply.body.result as {
      state: string;
      pin: { uri: string; sha256: string; byteLength: number; retained: boolean };
    };
    assert.equal(pinResult.state, "confirmed");
    assert.equal(pinResult.pin.uri, expectedAudioPin.uri);
    assert.equal(pinResult.pin.sha256, expectedAudioPin.sha256);
    assert.equal(pinResult.pin.byteLength, expectedAudioPin.byteLength);
    assert.equal(pinResult.pin.retained, true);
    assert.equal(filebaseAdds, 1, "expected exactly one Filebase pin add");
    assert.ok(gatewayFetches >= 1, "expected independent gateway readback verification");
    assert.equal(
      registeredAttachmentCalls,
      0,
      "Branch B empty activation file must resolve attachment from web2-binding-intent.json, not registeredAttachment",
    );

    // Status reconciliation on the same socket also resolves the 4.2 MB intent file.
    const statusReply = await sendSignedPin(
      "/v1/owner-releases/pin/status",
      "release_pin_status",
      "audio",
    );
    assert.equal(statusReply.status, 200, JSON.stringify(statusReply.body));
    assert.equal((statusReply.body.result as { state: string }).state, "confirmed");
    assert.equal(filebaseAdds, 1, "status check must not trigger a second Filebase add");

    if (generation === 1) {
      await c.nextRevision();
      const refused = await sendSignedPin("/v1/owner-releases/pin", "release_pin", "lyrics");
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.equal(filebaseAdds, 1, "nothing is stored under a configuration the owner did not sign for this plan");
      return;
    }

    // 2. Existing guard: mismatched publishingAttachment.digest on >4.1 MB intent file is refused.
    const mismatchedIntent = buildIntentBody({
      publishingAttachment: {
        ...attachment,
        digest: "0x" + "9".repeat(64),
      },
    });
    await writePrivateAtomic(intentPath, JSON.stringify(mismatchedIntent) + "\n");
    assert.ok((await stat(intentPath)).size > 4_100_000);
    const mismatchReply = await sendSignedPin("/v1/owner-releases/pin", "release_pin", "lyrics");
    assert.equal(mismatchReply.status, 403, JSON.stringify(mismatchReply.body));
    assert.equal(mismatchReply.body.error, "community_pin_grant_inactive");
    assert.equal(filebaseAdds, 1, "mismatched digest must not execute a pin add");

    // 3. Existing guard: omitted publishingAttachment on >4.1 MB intent file is refused.
    const omittedIntent = buildIntentBody();
    delete (omittedIntent as { publishingAttachment?: unknown }).publishingAttachment;
    await writePrivateAtomic(intentPath, JSON.stringify(omittedIntent) + "\n");
    assert.ok((await stat(intentPath)).size > 4_100_000);
    const omittedReply = await sendSignedPin("/v1/owner-releases/pin", "release_pin", "lyrics");
    assert.equal(omittedReply.status, 403, JSON.stringify(omittedReply.body));
    assert.equal(omittedReply.body.error, "community_pin_grant_inactive");
    assert.equal(filebaseAdds, 1, "omitted attachment must not execute a pin add");

    // 4. Existing guard: tampered publishingAttachment body keeping original digest string is refused.
    const tamperedIntent = buildIntentBody({
      publishingAttachment: {
        ...attachment,
        custodyBindingDigest: "0x" + "8".repeat(64),
      },
    });
    await writePrivateAtomic(intentPath, JSON.stringify(tamperedIntent) + "\n");
    assert.ok((await stat(intentPath)).size > 4_100_000);
    const tamperedReply = await sendSignedPin("/v1/owner-releases/pin", "release_pin", "lyrics");
    assert.equal(tamperedReply.status, 409, JSON.stringify(tamperedReply.body));
    assert.equal(tamperedReply.body.error, "web2_publishing_attachment_changed");
    assert.equal(filebaseAdds, 1, "tampered attachment body must not execute a pin add");
  },
);
