import { DatabaseSync } from "node:sqlite";
import { filebasePinLs } from "./filebase-pin-ls.ts";
import { communityStorageHost } from "./community-storage-host.ts";
import { socketFetch } from "./community-pin-socket.ts";
import { withMediaRoom } from "./media-room.ts";
import { openCommunityMediaVault } from "../../deploy/linux/community-media-bootstrap.ts";
import { openCommunityPinExecutor, type CommunityPinJournalView } from "../../deploy/linux/community-publication-pins.ts";
import { communityReleaseService } from "../../deploy/linux/community-release-service.ts";
import { listenCommunityRelease } from "../../deploy/linux/community-release-socket.ts";
import { communityPinSocket } from "../../deploy/linux/community-release-path.ts";
import { pinOperationId } from "../../packages/release/artifacts.ts";
import { ownerReleaseKey } from "../../packages/release/owner-release.ts";
import {managedAdmissionFixture} from "./managed-admission-gate.ts";
import { web2OwnerAuthorizationData } from "./web2-first-song-chain.ts";
import type { OwnerAuthorization } from "../../packages/community/owner-authorization.ts";
import type { SignedRecord, TrustAnchor } from "../../deploy/linux/installed-records.ts";
import { execFileSync } from "node:child_process";
// Actual application/managed/catalog handlers, D1/R2 and local V3/Posts RPC.
// External ACRCloud and IPFS/Filebase are explicit transport simulations.
import assert from "node:assert/strict";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { sha256, hashTypedData, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityQueueJob } from "../../services/community-private-dance.ts";
import { communityRuntime } from "../community-runtime.ts";
import { canonicalHttpFixture } from "./canonical-http.ts";
import {
  readCanonicalIntent,
  canonicalPublication,
  type CanonicalIntentPorts,
} from "../../packages/recognition/canonical-intent.ts";
import type { Recording } from "../../packages/recognition/model.ts";
import { ReservationStore, type Reservation, type OriginalCall } from "../../packages/recognition/reservation-store.ts";
import type { CanonicalCommunity } from "../../packages/recognition/canonical-community.ts";
import { reservationClient } from "../../packages/recognition/reservation-client.ts";
import {
  canonicalResponse,
  type CanonicalWireRequest,
} from "../../packages/recognition/canonical-protocol.ts";
import { signRecognitionRequest } from "../../packages/recognition/authorization.ts";
import { signReservation } from "../../packages/recognition/reservation-receipt.ts";
import {
  reservationId,
  type PostingBinding,
} from "../../packages/recognition/intent.ts";
import { canonicalCommunityClient } from "../../packages/recognition/canonical-transport.ts";
import {
  canonicalPath,
  signCanonicalRequest,
} from "../../packages/recognition/canonical-protocol.ts";
import {
  type MemberInstallation, web2SongChain,
  web2Owner,
  web2Other,
  web2Controller,
  web2Publisher,
} from "./web2-first-song-chain.ts";
import {
  communityFetch,
  communityQueue,
  communityScheduled,
  type CommunityEnv,
} from "../../services/community-application.ts";
import managedModeration, {
  type ManagedEnv,
} from "../../services/managed-moderation.ts";
import { firstSongRuntime } from "../../services/first-song-runtime.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import {
  canonical,
  hashJson,
  hashText,
  insist,
} from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import { CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { catalogPhaseTransitionStatements } from "../../packages/community/catalog-phase-transition.ts";
import {
  loadJob,
  type ExternalOperation,
  type PublicationJob,
} from "../../packages/community/publication-store.ts";
import {
  sharedRecognitionRuntime,
  type RecognitionWake,
} from "../../services/shared-recognition-runtime.ts";
import type { ManagedCatalogBinding } from "../../packages/recognition/provider-binding.ts";
import type { RecognitionProfile } from "../../packages/recognition/intent.ts";
import { loginChallenge } from "../../packages/community/accounts.ts";
import { megaethReadClient } from "../../packages/community/chain.ts";
import { preparePosting } from "../../packages/community/publication-posting.ts";
import {
  signServiceRequest,
  type SignedServiceRequest,
} from "../../packages/moderation/pairing.ts";

type FixtureSong = {title:string; audio:Uint8Array<ArrayBuffer>; instrumental:Uint8Array<ArrayBuffer>; vocals:Uint8Array<ArrayBuffer>};

interface OfflineCollector {
  targetDigest: string;
  transport(request: Request): Promise<Response>;
  /** Signs the installation's records in place of a key made here. */
  host?: { fingerprint: string; trust: TrustAnchor; sign<T>(body: T): SignedRecord<T> };
}

export async function web2FirstSongFixture(options: { offlineCollector?: OfflineCollector; member?: MemberInstallation; origin?: string; memberOrigins?: string[]; runtime?: Miniflare; localStorage?: boolean; song?: FixtureSong; matchAudio?: boolean; http?: boolean; authorizationVersion?: 1 | 2; contractController?: boolean; ownerWindowSeconds?:number; managedGate?:boolean; historyLimit?:number; evidenceDirectory?:string; lyrics?:string; nativeOriginal?: boolean; discussionUpgrade?: boolean; discussionRenewal?: boolean; allowsDerivatives?: boolean; limits?: OwnerBudgetGrant["limits"] } = {}) {
  const evidenceDirectory=options.evidenceDirectory ?? ".local/web2-owner-signing-implementation/completion";
  const community = await communityRuntime({ runtime: options.runtime, profiles: !!options.memberOrigins }),
    mf = new Miniflare({
      modules: true,
      script: "export default {fetch(){throw Error('unused')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["MANAGED", "RECOGNITION"],
      r2Buckets: ["MANAGED_MEDIA"],
    });
  let chain: Awaited<ReturnType<typeof web2SongChain>> | undefined;
  let http: Awaited<ReturnType<typeof canonicalHttpFixture>> | undefined;
  let local: Awaited<ReturnType<typeof openCommunityPinExecutor>> | undefined;
  let storage: Awaited<ReturnType<typeof communityStorageHost>> | undefined;
  let listener: Awaited<ReturnType<typeof listenCommunityRelease>> | undefined;
  let startLocal: (() => Promise<void>) | undefined;
  let replaceStorage: ((again?: { last: number }) => Promise<void>) | undefined;
  const close = async () => {
    await listener?.close();
    await local?.close();
    await storage?.close();
    const results = await Promise.allSettled([
      http?.close(),
      chain?.close(),
      options.runtime ? undefined : community.dispose(),
      mf.dispose(),
    ]);
    const failures = results.filter((r) => r.status === "rejected");
    if (failures.length)
      throw new AggregateError(failures, "fixture_cleanup_failed");
  };
  try {
    const managedDb = await mf.getD1Database("MANAGED"),
      recognitionDb = await mf.getD1Database("RECOGNITION"),
      managedMedia = (await mf.getR2Bucket(
        "MANAGED_MEDIA",
      )) as unknown as R2Bucket;
    const apply = async (db: D1Database, path: string) => {
      const sql = await readFile(path, "utf8");
      await db.batch(
        sql
          .replace(/^--.*$/gm, "")
          .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
          .map((v) => v.trim())
          .filter(Boolean)
          .map((v) => db.prepare(v)),
      );
    };
    for (const name of [
      "0011_manual_rewards.sql",
      "0012_owner_budget_windows.sql",
    ])
      await apply(
        community.db,
        `apps/community-wizard/infra/migrations/${name}`,
      );
    await community.db.batch(
      catalogPhaseTransitionStatements(
        community.db,
        await readFile("packages/community/catalog-phase-rebuild.sql", "utf8"),
      ),
    );
    await apply(community.db, "packages/community/catalog-obligation.sql");
    for (const name of [
      "0001_managed.sql",
      "0002_release_operations.sql",
      "0003_owner_curated.sql",
      "0004_owner_budget_windows.sql",
    ])
      await apply(managedDb, `apps/managed-moderation/migrations/${name}`);
    await apply(recognitionDb, "packages/recognition/schema.sql");
    await apply(recognitionDb, "packages/recognition/operations-schema.sql");
    const signer = privateKeyToAccount(`0x${"73".repeat(32)}`),
      namespace = hashText("actual Web2 first-song recognition"),
      credentials = {
        host: "identify-eu-west-1.acrcloud.com",
        accessKey: "explicit-fixture-key",
        accessSecret: "explicit-fixture-secret",
      },
      binding: ManagedCatalogBinding = {
        schema: "pirate.managed-recognition-binding/1",
        namespace,
        catalogOrigin: "https://api-v2.acrcloud.com",
        bucketId: "123",
        projectId: "reviewed-fixture-project",
        identifyHost: credentials.host,
        accessKeySha256: hashJson({ accessKey: credentials.accessKey }),
        associationEvidenceSha256: hashText(
          "explicit simulated same-project association",
        ),
      },
      publicProfile = {
        schema: "pirate.recognition-profile/1" as const,
        namespace,
        origin: "https://recognition.web2.example",
        signer: signer.address.toLowerCase(),
        providerBindingSha256: hashJson(binding),
      },
      recognition: RecognitionProfile = {
        ...publicProfile,
        sha256: hashJson(publicProfile),
      },
      journal = {
        epoch: hashText("fresh fixture epoch"),
        restoreAnchorSha256: hashText("explicit empty fixture installation"),
      };
    await recognitionDb
      .prepare("INSERT INTO shared_recognition_installation VALUES(?,?,?,?)")
      .bind(
        namespace,
        recognition.sha256,
        journal.epoch,
        journal.restoreAnchorSha256,
      )
      .run();
    chain = await web2SongChain(recognition,{member:options.member,origin:options.origin,memberOrigins:options.memberOrigins,contractController:options.contractController,historyLimit:options.historyLimit,evidenceDirectory:evidenceDirectory+"/first-song"});
    if (options.memberOrigins) {
      await chain.publishRevision(config => ({ ...config, configurationRevision: 2 }));
      await chain.rpc("anvil_mine", ["0x40", "0x0"]);
    }
    if (options.song) await chain.rpc("evm_setIntervalMining", [1]);
    const c = chain;
    const deployment = c.deployment,
      now = Math.floor(Date.now() / 1000),
      draft = {
        schema: "pirate.owner-publishing-grant/1" as const,
        sha256: "0x" + "00".repeat(32),
        communityId: c.profile.communityId,
        communityOrigin: deployment.origin,
        ownerWallet: web2Owner.address.toLowerCase(),
        policy: c.current().policies.admission,
        destination: {
          chainId: 6343,
          postsContract: deployment.posts.address,
          publisher: web2Publisher.address.toLowerCase(),
        },
        validFrom: now - 60,
        expiresAt: now + (options.ownerWindowSeconds ?? 3600),
        limits: options.limits ?? {
          songs: 3,
          pinAdds: 15,
          pinBytes: String(64 * 1024 * 1024),
          recognitionRequests: 12,
          postFeeWei: "90000000000000",
        },
      },
      grant = validateOwnerGrant({ ...draft, sha256: ownerGrantDigest(draft) }),
      authorization: OwnerAuthorization = {
        schema: options.authorizationVersion === 2 ? "pirate.owner-publishing-authorization/2" : "pirate.owner-publishing-authorization/1",
        communityId: c.profile.communityId,
        ownerWallet: grant.ownerWallet,
        policy: grant.policy,
        validFrom: now - 60,
        expiresAt: now + (options.ownerWindowSeconds ?? 3600),
      },
      ownerAuthorization = {
        authorization,
        signature: options.authorizationVersion === 2
          ? await web2Controller.signTypedData(web2OwnerAuthorizationData(authorization,c.current()))
          : await web2Controller.signMessage({message:{raw:hashJson(authorization) as Hex}}),
      };
    let losePinAck: "any" | "audio" | undefined,
      lostPin = false,
      loseRemovalOf: string | undefined,
      pinnerAhead = 0,
      restarts = 0;
    const originalBeforeRestart = new Map<string, string>(),
      wakes: RecognitionWake[] = [],
      jobs: CommunityQueueJob[] = [],
      files = new Map<string, Record<string, unknown>>(),
      sentPins: Array<{ uri: string; type: string; text: string }> = [];
    const basePinTransport = async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v0/add") {
        const form = await request.formData(),
          file = form.get("file") as File,
          bytes = new Uint8Array(await file.arrayBuffer()),
          intent = await preparePin(
            bytes,
            file.type as "audio/mpeg" | "application/json",
          );
        c.effects.pinAdds++;
        sentPins.push({ uri: intent.uri, type: file.type, text: file.type === "application/json" ? new TextDecoder().decode(bytes) : "" });
        c.contents.set(intent.uri.slice(7), bytes);
        if (losePinAck === "any" || (losePinAck === "audio" && file.type === "audio/mpeg")) {
          losePinAck = undefined;
          lostPin = true;
          throw Error("explicit pin effect before lost acknowledgement");
        }
        return Response.json({ Hash: intent.uri.slice(7) });
      }
      if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, c.contents.keys());
      if (url.pathname === "/api/v0/pin/rm") {
        const cid = url.searchParams.get("arg")!;
        if (loseRemovalOf === cid) {
          loseRemovalOf = undefined;
          throw Error("explicit removal without an answer, still under way");
        }
        assert.ok(c.contents.delete(cid), "only a stored file is removed");
        return Response.json({ Pins: [cid] });
      }
      const bytes = c.contents.get(url.pathname.slice("/ipfs/".length));
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response(null, { status: 404 });
    };
    const pinTransport = (request: Request) =>
      pinner.transport ? pinner.transport(request, basePinTransport) : basePinTransport(request);
    // For distinct synthetic tracks only, match an unchanged MP3 excerpt
    // against the actual file received by this disposable catalogue.
    const tracks = new Map<string, Buffer>();
    const provider = {
      async request(request: Request) {
        const url = new URL(request.url);
        if (url.hostname.startsWith("identify-")) {
          let row: Record<string, unknown> | undefined = [...files.values()][0];
          if (options.matchAudio) {
            const sample = (await request.formData()).get("sample") as File;
            const bytes = Buffer.from(await sample.arrayBuffer());
            const match = [...tracks].find(([, track]) => bytes.length && track.includes(bytes));
            row = match && files.get(match[0]);
          }
          return Response.json(
            row
              ? {
                  status: { code: 0 },
                  metadata: { custom_files: [{ acrid: row.acr_id }] },
                }
              : { status: { code: 1001 } },
          );
        }
        if (request.method === "POST") {
          c.effects.catalogUploads++;
          const form = await request.formData(),
            title = String(form.get("title")),
            row = {
              id: c.effects.catalogUploads,
              bucket_id: 123,
              title,
              acr_id: `explicit-custom-${c.effects.catalogUploads}`,
              state: 1,
              user_defined: JSON.parse(String(form.get("user_defined"))),
            };
          if (options.matchAudio)
            tracks.set(title, Buffer.from(await (form.get("file") as File).arrayBuffer()));
          files.set(title, row);
          return Response.json({ data: row });
        }
        if (request.method === "DELETE")
          throw Error("deletion is outside first-song proof");
        return Response.json({
          data: [...files.values()].filter(
            (row) => row.title === url.searchParams.get("search"),
          ),
          next_page_url: null,
        });
      },
    };
    let clockOffsetMs = 0;
    const clockNow = () => Date.now() + clockOffsetMs;
    const read = () =>
      readWeb2Community(
        megaethReadClient(undefined, deployment.rpcUrl),
        c.profile,
        {
          now: () => BigInt(Math.floor(clockNow() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(
            deployment.freshness.maxSafeBlockAgeSeconds,
          ),
        },
        communityIpfsTransport(deployment),
      );
    const current = async () => {
      const value = await read();
      insist(
        value.eligibility.status === "available",
        "community_authority_unavailable",
        503,
      );
      return value.config;
    };
    const canonicalChain: import("../../packages/recognition/canonical-chain.ts").CanonicalChainInputs =
      {
        client: c.client,
        ownerVerification:{client:megaethReadClient(undefined,deployment.rpcUrl),currentConfiguration:current,
          now:()=>Math.floor(clockNow()/1000),maxSafeBlockAgeSeconds:BigInt(deployment.freshness.maxSafeBlockAgeSeconds)},
        posts: {
          ...deployment.posts,
          deploymentBlock: BigInt(deployment.posts.deploymentBlock),
        },
        ipfs: communityIpfsTransport(deployment),
      };
    const currentAccount = async (
      account: string,
      wallet: string,
      author: string,
    ) => {
      const row = await community.db
        .withSession("first-primary")
        .prepare(
          "SELECT a.account_id FROM community_accounts a JOIN credential_bindings b ON b.account_id=a.account_id WHERE a.account_id=? AND a.author_id=? AND b.subject=? AND b.network=6343",
        )
        .bind(account, author, wallet)
        .first();
      insist(row, "owner_account_fence_changed", 403);
    };
    let catalog: ReturnType<typeof sharedRecognitionRuntime>;
    // What the community pinner sees. The grant check is its last step before
    // the proof that an add rests on.
    const pinner: {
      grantCheck?: () => void | Promise<void>;
      view?: (live: Awaited<ReturnType<typeof current>>) => Awaited<ReturnType<typeof current>>;
      transport?: (request: Request, forward: (request: Request) => Promise<Response>) => Promise<Response>;
    } = {};
    const pinnerConfiguration = async () => {
      const live = await current();
      return pinner.view ? pinner.view(live) : live;
    };
    const scope = {schema:"pirate.web2-owner-grant-scope/1" as const,enrollmentId:hashText("actual-local-fixture-enrollment"),
      installationId:c.profile.installationId,hostInstallationId:options.member?.hostInstallationId ?? (options.discussionRenewal ? "web2-first-song-fixture-installation" : "web2-first-song-fixture"),deploymentDigest:hashJson(deployment),
      communityId:c.profile.communityId,origin:deployment.origin,controller:c.current().controller,ownerWallet:grant.ownerWallet as `0x${string}`,
      policy:grant.policy,chainId:6343 as const,postsContract:c.current().postsContract,publisher:c.current().publisher};
    const selected={schema:"pirate.web2-configured-owner-grant/1" as const,scope,grant,admissionReference:"explicit-local-fixture-admission"},
      selection={...selected,selectionDigest:hashJson(selected)},
      attachmentBody={schema:"pirate.web2-publishing-attachment/1" as const,selection,authorization:ownerAuthorization,custodyBindingDigest:hashText("explicit-public-test-publisher-binding")},
      attachment={...attachmentBody,digest:hashJson(attachmentBody)};
    // What the host has installed now. Only installOwnerWindow() replaces it.
    let installed = { grant, attachment };
    const recognitionGrants = new Map([
      [c.profile.communityId as string, { validFrom: grant.validFrom, expiresAt: grant.expiresAt }],
    ]);
    let nextNativeRelease: string | undefined;
    let discussionRenewal: {
      pin: string;
      cutover: string;
      promotion: string;
      foreignPromotion: string;
      applied: string;
      previousActivation: string;
      successorActivation: string;
    } | undefined;
    let nativeOriginalJson: string | undefined;
    const installationEnrollmentId = scope.enrollmentId;
    if (options.nativeOriginal) {
    const { generateKeyPairSync } = await import("node:crypto");
    const { signRecord, canonicalDigest } = await import(
      "../../deploy/linux/installed-records.ts"
    );
    const { linuxWeb2DraftFrom } = await import(
      "../../packages/community-setup/linux-web2-profile.ts"
    );
    const { initializeWeb2NativeOriginal } = await import(
      "../../packages/community/web2-native-business-binding.ts"
    );
    const { nativeCanonical } = await import(
      "../../packages/community/native-business-binding.ts"
    );
    // This application fixture emulates the installed native binding tables it
    // uses; the guarded migration itself is exercised by the Linux installation
    // tests against their exact release schema.
    // The bindings refer to uploaded media, so a sign-in needs that table too.
    await apply(community.db, "apps/community-wizard/infra/migrations/0015_community_media.sql");
    await community.db.batch([
      community.db.prepare(`CREATE TABLE native_application_original(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        original_digest TEXT NOT NULL UNIQUE CHECK(length(original_digest)=64),
        original_json TEXT NOT NULL CHECK(json_valid(original_json))
      )`),
      community.db.prepare(`CREATE TABLE native_business_bindings(
        kind TEXT NOT NULL CHECK(kind IN ('session','media','learning','submission')),
        record_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        original_digest TEXT NOT NULL REFERENCES native_application_original(original_digest),
        session_hash TEXT UNIQUE REFERENCES community_sessions(session_hash) ON DELETE CASCADE,
        media_id TEXT UNIQUE REFERENCES community_media(id) ON DELETE CASCADE,
        lesson_id TEXT UNIQUE REFERENCES study_lessons(lesson_id) ON DELETE CASCADE,
        submission_id TEXT UNIQUE REFERENCES media_submissions(submission_id) ON DELETE CASCADE,
        proof_json TEXT CHECK(proof_json IS NULL OR json_valid(proof_json)),
        PRIMARY KEY(kind,record_id)
      )`),
      community.db.prepare(`CREATE TABLE native_readback_nonces(nonce TEXT PRIMARY KEY CHECK(length(nonce)=64),expires_at INTEGER NOT NULL,
        generation INTEGER NOT NULL CHECK(generation>0),current_json TEXT NOT NULL CHECK(json_valid(current_json)))`),
      community.db.prepare(`CREATE TABLE native_binding_guards(id TEXT PRIMARY KEY,valid INTEGER NOT NULL CHECK(valid=1))`),
    ]);
    const renewalEnrollment = options.discussionRenewal
      ? (await import("../../packages/community/hosted-enrollment.ts")).enrollmentDocument({
          schema: "pirate.hosted-enrollment/1",
          id: installationEnrollmentId,
          inviteId: null,
          allowanceId: null,
          expiresAt: now + 3600,
          policyHash: hashText("fixture-renewal-policy"),
          noticeSha256: hashText("fixture-renewal-notice"),
          plan: c.original.plan,
        })
      : undefined;
    const installedDraft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: c.current(),
      ...(renewalEnrollment
        ? { authorization: { enrollment: renewalEnrollment, controllerSignature: ("0x" + "22".repeat(65)) as Hex } }
        : {}),
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: installationEnrollmentId,
        communityId: c.profile.communityId,
        installationId: c.profile.installationId,
        profile: deployment.directoryProfile,
        configurationUri: c.original.plan.uri,
        operations: options.discussionRenewal ? [] : [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: c.original.transactionHash,
            receipt: {
              transactionHash: c.original.transactionHash,
              blockNumber: String(c.enrolled.receipt.blockNumber),
              blockHash: c.enrolled.receipt.blockHash,
            },
          },
        ],
      },
    });
    const host = options.offlineCollector?.host;
    const nativeKeys = generateKeyPairSync("ed25519"),
      nativeTrust = host?.trust ?? {
        keyId: "web2-first-song-native-fixture",
        spki: nativeKeys.publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64"),
      },
      nativePrivateKey = nativeKeys.privateKey.export({
        format: "der",
        type: "pkcs8",
      });
    const sign: <T>(body: T) => SignedRecord<T> = host?.sign ?? (body => signRecord(body, nativeTrust, nativePrivateKey));
    const registeredEnrollment = {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: c.original.transactionHash,
      registrationBlock: "1",
      registrationBlockHash: ("0x" + "1".repeat(64)) as Hex,
      safeBlock: "1",
      safeBlockHash: ("0x" + "1".repeat(64)) as Hex,
      observedAt: String(Math.floor(Date.now() / 1000)),
      configurationRevision: 1,
      configurationSha256: canonicalDigest(c.current()),
    };
    const installPlan = {
      schema: "pirate.linux-web2-install-plan/1" as const,
      planId: "web2-" + installationEnrollmentId.slice(2),
      installationId: options.member?.hostInstallationId ?? "web2-first-song-fixture-installation",
      durableScope: "a".repeat(64),
      generation: 1,
      draft: installedDraft,
      releaseArtifactDigest: "0x" + "b".repeat(64),
      releaseSourceDigest: "0x" + "c".repeat(64),
      ...(options.authorizationVersion === 2 && !options.discussionRenewal
        ? { publishingAttachmentDigest: attachment.digest }
        : {}),
      targetDigest: options.offlineCollector?.targetDigest ?? "d".repeat(64),
      hostFingerprint: host?.fingerprint ?? "web2-first-song-fixture-host",
      enrollment: renewalEnrollment
        ? {
            schema: "pirate.linux-web2-installation-authorization/1" as const,
            enrollmentId: installationEnrollmentId,
            controller: c.current().controller,
            enrollmentSha256: canonicalDigest(renewalEnrollment),
            expiresAt: String(now + 3600),
            safeBlock: "1",
            safeBlockHash: ("0x" + "1".repeat(64)) as Hex,
            observedAt: String(Math.floor(Date.now() / 1000)),
            configurationRevision: 1,
            configurationSha256: canonicalDigest(c.current()),
          }
        : registeredEnrollment,
      registrationAuthority: {
        registrar: c.original.plan.registrar,
        registrarRevision: String(c.original.plan.registrarRevision),
        maxSafeBlockAgeSeconds: deployment.freshness.maxSafeBlockAgeSeconds,
      },
    };
    const applicationRelease = {
      schema: "pirate.complete-linux-web2-release/1" as const,
      ...(options.authorizationVersion === 2 && !options.discussionRenewal
        ? { publishingAttachmentDigest: attachment.digest }
        : {}),
      artifactDigest: installPlan.releaseArtifactDigest,
      sourceDigest: installPlan.releaseSourceDigest,
      graph: {
        installationId: installPlan.installationId,
        durableScope: installPlan.durableScope,
        directoryRuntimeBinding: JSON.stringify(deployment),
      },
    };
    const nativeOriginal = {
      schema: "pirate.web2-native-application-original/1" as const,
      trust: nativeTrust,
      durableScope: installPlan.durableScope,
      record: sign(installPlan),
      release: sign(applicationRelease),
    };
    nativeOriginalJson = nativeCanonical(nativeOriginal);
    if (options.discussionRenewal) {
      const { web2PublishingActivationBodyFor } = await import("../../packages/community/web2-publishing-activation.ts");
      const renewedBody = { ...attachmentBody, custodyBindingDigest: options.offlineCollector
        ? hashJson({ keyReference: "publisher", generation: 1, installationId: scope.hostInstallationId, publisher: scope.publisher })
        : hashText("explicit-public-test-publisher-binding-renewed") };
      const renewedAttachment = { ...renewedBody, digest: hashJson(renewedBody) };
      installed = { grant, attachment: renewedAttachment };
      const previousBody = web2PublishingActivationBodyFor({
        plan: installPlan, attachment, managedProfileHash: hashText("actual Web2 fixture managed"), managedProfileGeneration: 1,
      });
      const successorBody = web2PublishingActivationBodyFor({
        plan: installPlan, attachment: renewedAttachment, managedProfileHash: hashText("actual Web2 fixture managed"), managedProfileGeneration: 2,
      });
      const previousActivation = sign(previousBody);
      const successorActivation = sign(successorBody);
      const foreignKeys = generateKeyPairSync("ed25519");
      const foreignTrust = {
        keyId: nativeTrust.keyId,
        spki: foreignKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      };
      const foreignSuccessor = signRecord(
        successorBody, foreignTrust, foreignKeys.privateKey.export({ format: "der", type: "pkcs8" }),
      );
      const proposal = {
        planDigest: canonicalDigest(installPlan),
        previousActivationDigest: canonicalDigest(previousBody),
        body: successorBody,
      };
      const promotionRecord = {
        schema: "pirate.web2-renewal-promotion/1", proposal, previous: previousActivation, successor: successorActivation,
      };
      const pin = canonicalDigest({ schema: "pirate.web2-renewal-archive/1", promotion: canonicalDigest(promotionRecord) });
      discussionRenewal = {
        pin,
        cutover: JSON.stringify({ schema: "pirate.web2-renewal-cutover/1", archiveDigest: pin }) + "\n",
        promotion: JSON.stringify(promotionRecord) + "\n",
        foreignPromotion: JSON.stringify({ ...promotionRecord, successor: foreignSuccessor }) + "\n",
        applied: (options.offlineCollector ? canonical : JSON.stringify)({
          schema: "pirate.web2-publishing-activation-applied/1",
          planId: installPlan.planId,
          planDigest: canonicalDigest(installPlan),
          activationDigest: canonicalDigest(successorBody),
          containers: [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:00:00Z" }],
        }) + "\n",
        previousActivation: nativeCanonical(previousActivation) + "\n",
        successorActivation: nativeCanonical(successorActivation) + "\n",
      };
    }
    if (options.discussionUpgrade) {
      const next = {
        ...installPlan,
        generation: 2,
        releaseArtifactDigest: "0x" + "e".repeat(64),
        ...(options.discussionRenewal ? { enrollment: registeredEnrollment } : {}),
      };
      const release = { ...applicationRelease, artifactDigest: next.releaseArtifactDigest };
      nextNativeRelease = nativeCanonical({
        schema: "pirate.web2-native-application-upgrade/1", originalDigest: canonicalDigest(nativeOriginal),
        previousGeneration: 1, previousPlanDigest: canonicalDigest(installPlan),
        previousReleaseSha256: "1".repeat(64), releaseSha256: "2".repeat(64),
        record: sign(next), release: sign(release),
        trust: nativeTrust, durableScope: next.durableScope,
      });
    }
    await initializeWeb2NativeOriginal(community.db, nativeOriginalJson);
    }
    const env = {
      ...(nativeOriginalJson
        ? { NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalJson }
        : {}),
      ...(discussionRenewal
        ? { WEB2_PUBLISHING_ACTIVATION_JSON: discussionRenewal.successorActivation }
        : {}),
      DB: community.db,
      MEDIA: community.media,
      JOBS: {
        send: async (job: CommunityQueueJob) => {
          jobs.push(job);
        },
      },
      ASSETS: { fetch: async () => new Response("fixture application assets") },
      COMMUNITY_NAME: deployment.name,
      PLAN_ID: deployment.planId,
      APPLICATION_PROFILE_HASH: hashText("actual Web2 fixture application"),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      MANAGED_PROFILE_HASH: hashText("actual Web2 fixture managed"),
      OWNER_GRANT_JSON: JSON.stringify(grant),
      OWNER_AUTHORIZATION_JSON: JSON.stringify(ownerAuthorization),
      ...(options.authorizationVersion === 2 ? {WEB2_PUBLISHING_ATTACHMENT_JSON:JSON.stringify(attachment),WEB2_PUBLISHING_ATTACHMENT_SHA256:attachment.digest,
        WEB2_PUBLISHING_SELECTION_SHA256:selection.selectionDigest,OWNER_GRANT_ADMISSION_REFERENCE:selection.admissionReference} : {}),
      RECOGNITION_PROFILE_JSON: JSON.stringify(recognition),
      CATALOG_ACCOUNT_FENCE: currentAccount,
      CATALOG_TRANSPORT: (request: Request) =>
        options.http ? http!.transport(request) : catalog.fetch(request),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      CLOCK_NOW: clockNow,
    } as unknown as CommunityEnv;
    // The private registry delegates to actual persisted community inputs and fresh chain reads.
    const canonicalPorts = () =>
      firstSongRuntime(env, c.current(), current, deployment).catalog!;
    const communities = new Map<
      string,
      CanonicalIntentPorts | CanonicalCommunity
    >([
      [
        c.profile.communityId,
        options.offlineCollector || options.http
          ? canonicalCommunityClient({
              chain: canonicalChain,
              signer,
              currentConfiguration: current,
              transport: options.offlineCollector?.transport ?? (request => http!.transport(request)),
            })
          : canonicalPorts(),
      ],
    ]);
    const build = () =>
      sharedRecognitionRuntime({
        db: recognitionDb,
        profile: recognition,
        binding,
        credentials,
        catalogToken: "explicit-fixture-token",
        signer,
        communities,
        grants: recognitionGrants,
        now: clockNow,
        statusHoldMs: 0,
        quotas: { service: 100, community: 60 },
        journal,
        queue: {
          send: async (wake) => {
            wakes.push(wake);
          },
        },
        providerTransport: provider,
        withdrawal: async () => {
          throw Error("withdrawal not admitted in first-song proof");
        },
      });
    catalog = build();
    const managedAdmission=await managedAdmissionFixture(managedDb as unknown as D1Database,grant);
    const healthRequests:Array<{community:string|null;grant:string|null}>=[];
    const managedEnv = {
      DB: managedDb,
      MANAGED_ADMISSION_GATE: options.managedGate || options.authorizationVersion === 2 ? managedAdmission.gate : undefined,
      MEDIA: managedMedia,
      JOBS: {
        send: async () => {
          throw Error("legacy automated moderation is forbidden");
        },
      },
      SERVICE_ORIGIN: deployment.managedOrigin,
      SERVICE_PROFILE_HASH: env.MANAGED_PROFILE_HASH,
      PAIRINGS_JSON: JSON.stringify([
        {
          schema: "pirate.managed-pairing/2",
          chainId: 6343,
          communityKey: c.profile.communityKey,
          installationId: c.profile.installationId,
          communityId: c.profile.communityId,
          directory: c.profile.directory,
          controller: c.current().controller,
          communityOrigin: deployment.origin,
          serviceOrigin: deployment.managedOrigin,
          enabled: true,
          budgetPeriod: "web2-fixture",
          requestCap: 30,
        },
      ]),
      DIRECTORY_PROFILES_JSON: JSON.stringify([deployment]),
      SERVICE_BUDGET_PERIOD: "web2-fixture",
      SERVICE_REQUEST_CAP: "60",
      ACRCLOUD_HOST: credentials.host,
      ACRCLOUD_ACCESS_KEY: credentials.accessKey,
      ACRCLOUD_ACCESS_SECRET: credentials.accessSecret,
      OPENAI_API_KEY: "excluded",
      MODERATION_SIGNER_PRIVATE_KEY: `0x${"41".repeat(32)}`,
      OWNER_GRANT_JSON: JSON.stringify(grant),
      ...(options.authorizationVersion === 2 ? {WEB2_PUBLISHING_SELECTION_SHA256:env.WEB2_PUBLISHING_SELECTION_SHA256,
        OWNER_GRANT_ADMISSION_REFERENCE:env.OWNER_GRANT_ADMISSION_REFERENCE} : {}),
      FILEBASE_IPFS_TOKEN: "explicit-fixture-token",
      PIN_TRANSPORT: pinTransport,
      CATALOG_CANONICAL_TRANSPORT: (request: Request) =>
        http!.transport(request),
      CLOCK_NOW: clockNow,
      ...(!options.http
        ? {
            CATALOG_RELEASE_INPUTS: {
              canonical: async () => canonicalPorts(),
              recognition: async () =>
                reservationClient({
                  profile: recognition,
                  publisher: web2Publisher,
                  now: clockNow,
                  transport: (request) => catalog.fetch(request),
                  current: async (p) => {
                    assert.equal(
                      (await readCanonicalIntent(canonicalPorts(), p.jobId))
                        .intent.inputHash,
                      p.inputHash,
                    );
                  },
                  beforeSend: async (p) => {
                    const row = await community.db
                      .withSession("first-primary")
                      .prepare(
                        "SELECT job_id FROM publication_jobs WHERE job_id=? AND lease_token IS NOT NULL AND lease_until>?",
                      )
                      .bind(p.jobId, Date.now())
                      .first();
                    insist(row, "publication_lease_lost", 409);
                  },
                }),
            },
          }
        : {}),
    } as unknown as ManagedEnv;
    let rotateStorage: (() => Promise<number>) | undefined;
    if (options.localStorage) {
      insist(options.http && options.authorizationVersion === 2, "installed_catalog_fixture_required");
      storage = await communityStorageHost(scope.hostInstallationId);
      const host = storage;
      const storageKey = (bucket = "community-bucket") =>
        Buffer.from(`${crypto.randomUUID()}:secret:${bucket}`).toString("base64");
      let token: string = storageKey();
      const tokens = new Set<string>([token]);
      const send = async (request: Request) => {
        if (new URL(request.url).origin === "https://rpc.filebase.io") {
          const auth = request.headers.get("authorization") ?? "";
          assert(auth.startsWith("Bearer ") && tokens.has(auth.slice(7)));
        } else assert.equal(request.headers.has("authorization"), false);
        return pinTransport(request);
      };
      const openVault = () => openCommunityMediaVault({ ...host, stateRoot: host.root, keyRef: "community-media", keyGeneration: 1,
        installationId: scope.hostInstallationId, send });
      let vault = await openVault();
      assert.equal((await vault.checkAndSave({requestId:crypto.randomUUID().replaceAll("-",""), token, baseGeneration:null})).state, "saved");
      rotateStorage = async () => {
        const baseGeneration = await vault.activeGeneration();
        token = storageKey();
        tokens.add(token);
        const saved = await vault.checkAndSave({
          requestId: crypto.randomUUID().replaceAll("-", ""),
          token,
          baseGeneration,
        });
        assert.equal(saved.state, "saved");
        return saved.generation;
      };
      // The site came back without its token, and the bucket is gone with the songs' files.
      // Setup stores the community's own configuration again, so that one stays.
      // `again`: it came back once more, from a copy with that many tokens, and
      // its bucket of then still exists.
      replaceStorage = async (again) => {
        if (!again) for (const { uri } of sentPins) c.contents.delete(uri.slice(7));
        const directory = host.root + "/community-media-vault";
        await rename(directory, directory + "-lost" + (again?.last ?? ""));
        await mkdir(directory, { mode: 0o700 });
        await writeFile(directory + "/returned-tokens.json", JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: again?.last ?? 0, roots: [again ? [...c.contents.keys()][0] : "bafyold"] }), { mode: 0o600 });
        vault = await openVault();
        token = storageKey();
        tokens.add(token);
        const asked = { requestId: crypto.randomUUID().replaceAll("-", ""), token, baseGeneration: null };
        if (!again) assert.deepEqual(await vault.checkAndSave(asked), { state: "other-bucket" });
        assert.equal((await vault.checkAndSave({ ...asked, ...(again ? {} : { oldStorageGone: true }) })).state, "saved");
        assert.equal(await vault.goneThrough(), again ? 0 : 1);
        await startLocal!();
      };
      const readbackKeyFile = host.root + "/fixture-readback.key";
      startLocal = async () => {
        await listener?.close();
        await local?.close();
        local = await openCommunityPinExecutor({...host, stateRoot:host.root, installationId:scope.hostInstallationId,vault,send,now:()=>Date.now()+pinnerAhead});
        listener = await listenCommunityRelease(readbackKeyFile, deployment.origin, communityReleaseService({
          installationId:scope.hostInstallationId, deployment, currentConfiguration:pinnerConfiguration,
          currentAttachment:async () => installed.attachment, pins:local,
          managedGrant:{reconcile:async digest => {
            await pinner.grantCheck?.();
            return {selectionDigest:digest, grantDigest:installed.grant.sha256,
              admissionReference:selection.admissionReference, state:managedAdmission.revoked ? "absent" : "attached"};
          }},
          source:{signer:web2Publisher,chain:canonicalChain,transport:request=>http!.transport(request)},
        }));
      };
      await startLocal();
      env.COMMUNITY_PIN_SERVICE = {fetch:withMediaRoom((request:Request)=>socketFetch(communityPinSocket(readbackKeyFile),request))} as Fetcher;
    }
    if (options.http)
      http = await canonicalHttpFixture(
        new Map([
          [
            deployment.origin,
            (request: Request) => communityFetch(request, env),
          ],
          [
            deployment.managedOrigin,
            (request: Request) =>
              managedModeration.fetch(
                request as Parameters<typeof managedModeration.fetch>[0],
                managedEnv,
              ),
          ],
          [recognition.origin, (request: Request) => catalog.fetch(request)],
        ]),
        evidenceDirectory+"/http",
      );
    // Node's real Request has no incoming Cloudflare metadata; handlers do not read it.
    let acceptedPin: SignedServiceRequest | undefined;
    env.MANAGED_RELEASE_SERVICE = {
      async fetch(request: Request) {
        if (options.localStorage && new URL(request.url).pathname.startsWith("/v1/owner-releases/"))
          throw Error("community pin escaped to the managed service");
        if(new URL(request.url).pathname === "/health")healthRequests.push({community:request.headers.get("x-pirate-community"),grant:request.headers.get("x-pirate-owner-grant")});
        const wire =
          new URL(request.url).pathname === "/v1/owner-releases/pin"
            ? ((await request.clone().json()) as SignedServiceRequest)
            : undefined;
        const response = options.http
          ? await http!.transport(request)
          : await managedModeration.fetch(
              request as Parameters<typeof managedModeration.fetch>[0],
              managedEnv,
            );
        if (wire && response.ok) acceptedPin = wire;
        return response;
      },
    } as Fetcher;
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(deployment.origin + path, init), env);
    async function login(role = "owner") {
      const account = role === "other" ? web2Other : role === "controller" ? web2Controller : web2Owner,
        headers = {
          origin: deployment.origin,
          "content-type": "application/json",
        };
      const response = await call("/api/auth/challenge", {
        method: "POST",
        headers,
        body: JSON.stringify({ address: account.address }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const challenge = (await response.json()) as {
        id: string;
        message: string;
        kind?: string;
      };
      const verified = await call("/api/auth/verify", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: challenge.id,
          signature: await account.signMessage({ message: challenge.message }),
        }),
      });
      assert.equal(verified.status, 200, await verified.clone().text());
      const cookie = verified.headers.get("set-cookie")!.split(";")[0]!,
        sessionResponse = await call("/api/session", { headers: { cookie } });
      assert.equal(
        sessionResponse.status,
        200,
        await sessionResponse.clone().text(),
      );
      const session = (await sessionResponse.json()) as { csrf: string; publisher:boolean; mossAddress:string };
      return {
        session,
        challenge,
        cookie,
        write: (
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
          }),
      };
    }
    type Account = Awaited<ReturnType<typeof login>>;
    const defaultAudio = options.song?.audio ?? new Uint8Array(1600 * 417);
    if (!options.song) for (let i = 0; i < 1600; i++) defaultAudio.set([0xff, 0xfb, 0x90, 0], i * 417);
    const reserve = (account: Account, song = options.song) => {
      const audio = song?.audio ?? defaultAudio;
      return account.write(
        "/api/uploads",
        "POST",
        JSON.stringify({
          title: song?.title ?? "Actual Web2 first song",
          language: "en",
          lyrics: options.lyrics ?? "We sail away\nWe sail away",
          original: true,
          acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
          rating: "general",
          terms: { revision: 1, allowsDerivatives: options.allowsDerivatives ?? false },
          audioSha256: sha256(audio),
          audioBytes: audio.length,
        }),
        {
          "content-type": "application/json",
          "idempotency-key": "web2-first-song-" + crypto.randomUUID(),
        },
      );
    };
    async function operations(jobId: string) {
      return (
        await community.db
          .prepare(
            "SELECT * FROM external_operations WHERE job_id=? ORDER BY step",
          )
          .bind(jobId)
          .all<ExternalOperation>()
      ).results;
    }
    async function publish(account: Account, { song = options.song, deliver = undefined as ((jobId: string, run: () => Promise<void>) => Promise<void>) | undefined, beforeSeal = undefined as ((submissionId: string, postId: string) => Promise<void>) | undefined, restart = false, stopAfterLostPin=false,stopAfterLostBroadcast=false,stopWhenHeld=false,stopAtPendingRecording=false,stopWhenPostUnconfirmed=false } = {}) {
      if (restart || stopAfterLostBroadcast) c.loseNextBroadcastAcknowledgement(stopAfterLostBroadcast);
      const audio = song?.audio ?? defaultAudio;
      const reserved = await reserve(account, song);
      assert.equal(reserved.status, 201, await reserved.clone().text());
      const { submissionId, postId } = (await reserved.json()) as {
        submissionId: string;
        postId: string;
      };
      const uploaded = await account.write(
        `/api/uploads/${submissionId}/audio`,
        "PUT",
        audio,
        { "content-type": "audio/mpeg" },
      );
      assert.equal(uploaded.status, 200, await uploaded.clone().text());
      for (const slot of ["instrumental", "vocals"] as const) {
        const stemBytes = song?.[slot] ?? audio;
        const reservedStem = await account.write(
          `/api/uploads/${submissionId}/stems/${slot}`,
          "POST",
          JSON.stringify({ sha256: sha256(stemBytes), byteLength: stemBytes.length }),
          { "content-type": "application/json" },
        );
        assert.equal(
          reservedStem.status,
          201,
          await reservedStem.clone().text(),
        );
        const stem = await account.write(
          `/api/uploads/${submissionId}/stems/${slot}`,
          "PUT",
          stemBytes,
          { "content-type": "audio/mpeg" },
        );
        assert.equal(stem.status, 200, await stem.clone().text());
      }
      await beforeSeal?.(submissionId, postId);
      const sealed = await account.write(
        `/api/uploads/${submissionId}/seal`,
        "POST",
        "{}",
        { "content-type": "application/json" },
      );
      assert.equal(sealed.status, 202, await sealed.clone().text());
      const { jobId } = (await sealed.json()) as { jobId: string };
      return finishPublication(jobId, submissionId, { audio, deliver, restart, stopAfterLostPin, stopAfterLostBroadcast,
        stopWhenHeld, stopAtPendingRecording, stopWhenPostUnconfirmed });
    }
    async function finishPublication(jobId: string, submissionId: string, {
      audio = defaultAudio, deliver, restart, stopAfterLostPin, stopAfterLostBroadcast, stopWhenHeld, stopAtPendingRecording,
      stopWhenPostUnconfirmed,
    }: {
      audio?: FixtureSong["audio"];
      deliver?: (jobId: string, run: () => Promise<void>) => Promise<void>;
      restart?: boolean; stopAfterLostPin?: boolean; stopAfterLostBroadcast?: boolean;
      stopWhenHeld?: boolean; stopAtPendingRecording?: boolean; stopWhenPostUnconfirmed?: boolean;
    } = {}) {
      let job: PublicationJob = await loadJob(community.db, jobId);
      for (
        let round = 0;
        round < 60 &&
        !["published", "held", "failed", "blocked"].includes(job.phase);
        round++
      ) {
        await catalog.scheduled();
        for (let n = 0; n < 6 && wakes.length; n++) {
          if(stopAtPendingRecording && wakes[0]!.kind==="recording")return {job:await loadJob(community.db,jobId),jobId,submissionId,audio};
          const wake = wakes.shift()!;
          await catalog.queue({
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
        await c.mine();
        const run = () => communityQueue(
          {
            messages: [
              { body: { jobId }, ack() {}, retry() {} } as Message<{
                jobId: string;
              }>,
            ],
          },
          env,
        );
        await (deliver ? deliver(jobId, run) : run());
        job = await loadJob(community.db, jobId);
        if(stopWhenPostUnconfirmed && job.phase === "uncertain" && JSON.parse(job.progress_json).resumePhase === "publication") return {job,jobId,submissionId,audio};
        if((stopAfterLostPin && lostPin) || (stopAfterLostBroadcast && c.broadcastAcknowledgementLost()) || (stopWhenHeld && (job.phase === "held" || managedAdmission.revoked))) return {job,jobId,submissionId,audio};
        if (
          restart &&
          ((lostPin && restarts === 0) ||
            (c.broadcastAcknowledgementLost() && restarts === 1))
        ) {
          for (const op of await operations(jobId))
            if (op.prepared_json) {
              if (originalBeforeRestart.has(op.operation_id))
                assert.equal(
                  op.prepared_json,
                  originalBeforeRestart.get(op.operation_id),
                );
              else originalBeforeRestart.set(op.operation_id, op.prepared_json);
            }
          catalog = build();
          await startLocal?.();
          restarts++;
          await communityScheduled(env);
        }
      }
      if (job.phase !== "published") {
        const ops = await operations(jobId);
        let diagnostic: string | undefined;
        const planned = ops.find(
          (op) => op.step === "publication" && op.status === "planned",
        );
        // Diagnose the same saved original read/sign preparation, with no send or state repair.
        if (planned)
          try {
            await preparePosting(
              planned,
              firstSongRuntime(env, await current(), current, deployment)
                .posting,
            );
          } catch (error) {
            diagnostic = error instanceof Error ? error.stack : String(error);
          }
        await mkdir(evidenceDirectory+"/first-song", { recursive: true });
        await writeFile(
          `${evidenceDirectory}/first-song/failed-${submissionId}.json`,
          JSON.stringify({ job, operations: ops, diagnostic }, null, 2),
        );
        assert.fail(
          JSON.stringify({
            phase: job.phase,
            diagnostic,
            operations: ops.map((op) => ({ step: op.step, status: op.status })),
          }),
        );
      }
      await c.rpc("evm_mine");
      return { job, jobId, submissionId, audio };
    }
    type Song = Awaited<ReturnType<typeof publish>>;
    async function assertPublicSong(song: Song) {
      const response = await call("/api/feed");
      assert.equal(response.status, 200, await response.clone().text());
      const feed = (await response.json()) as {
        posts: Array<{
          manifest: { postId: string };
          audioUrl: string;
          artworkUrl?: string;
          transactionHash: Hex;
        }>;
      };
      assert.equal(feed.posts.length, 1);
      const post = feed.posts[0]!;
      const receipt = await c.client.getTransactionReceipt({
        hash: post.transactionHash,
      });
      assert.equal(receipt.status, "success");
      assert.equal(receipt.to?.toLowerCase(), deployment.posts.address);
      const media = await call(post.audioUrl);
      assert.equal(media.status, 200, await media.clone().text());
      assert.deepEqual(new Uint8Array(await media.arrayBuffer()), song.audio);
      const proof = await call(
        `/api/public/posts/${post.manifest.postId}/proof`,
      );
      assert.equal(proof.status, 200, await proof.clone().text());
      return { post, receipt, proof: await proof.json() };
    }
    return {
      // Actual selected application fixture; callers may join further runtimes
      // without a second server, authority mock or publishing attachment.
      application: { env, deployment, grant, jobs, nextNativeRelease, discussionRenewal, fetch: call, configuration: c.current, get db() { return community.db; },
        /** After closing the caller-owned runtime, use its settled copy for
         * requests, the account fence and publication job reads alike. */
        async rebind(runtime: Miniflare) {
          const db = await runtime.getD1Database("DB");
          const media = await runtime.getR2Bucket("MEDIA") as unknown as R2Bucket;
          Object.assign(community, { db, media });
          Object.assign(env, { DB: db, MEDIA: media });
        },
        /** One complete Directory read through the counted gateway. */
        liveConfiguration: current, directorySnapshot: read },
      /** Hooks for what the installed community pinner is told. */
      pinner,
      operations,
      /** The local chain and gateway behind the application. */
      chain: c,
      close,
      login,
      publish,
      finishPublication,
      reserve,
      restartLocalPinner: startLocal,
      replaceStorage: async (again?: { last: number }) => { assert(replaceStorage); await replaceStorage(again); },
      rotateStorage: async () => { assert(rotateStorage); return rotateStorage(); },
      /** Installs a permission for another window everywhere the first one was,
       * as a renewal does. The owner signs it for the present configuration. */
      async installOwnerWindow(window: { validFrom: number; expiresAt: number }) {
        const changed = { ...grant, ...window },
          next = validateOwnerGrant({ ...changed, sha256: ownerGrantDigest(changed) }),
          terms = { ...authorization, ...window },
          signed = { authorization: terms, signature: await web2Controller.signTypedData(web2OwnerAuthorizationData(terms, c.current())) },
          chosen = { ...selected, grant: next },
          body = { ...attachmentBody, selection: { ...chosen, selectionDigest: hashJson(chosen) }, authorization: signed };
        installed = { grant: next, attachment: { ...body, digest: hashJson(body) } };
        recognitionGrants.set(c.profile.communityId, window);
        await managedAdmission.renew(next);
        Object.assign(env, {
          OWNER_GRANT_JSON: JSON.stringify(next),
          OWNER_AUTHORIZATION_JSON: JSON.stringify(signed),
          WEB2_PUBLISHING_ATTACHMENT_JSON: JSON.stringify(installed.attachment),
          WEB2_PUBLISHING_ATTACHMENT_SHA256: installed.attachment.digest,
          WEB2_PUBLISHING_SELECTION_SHA256: body.selection.selectionDigest,
        });
        Object.assign(managedEnv, {
          OWNER_GRANT_JSON: JSON.stringify(next),
          WEB2_PUBLISHING_SELECTION_SHA256: body.selection.selectionDigest,
        });
        return next;
      },
      /** The installed pin service's own record of one file of a song. */
      async localPin(jobId: string, role: "audio" | "lyrics" | "post_manifest") {
        assert(local);
        return local.journal(pinOperationId(ownerReleaseKey(installed.grant, jobId), role));
      },
      /** That service's own journal, to put it back to what an older copy had. */
      pinJournal<T>(use: (journal: DatabaseSync) => T): T {
        assert(storage);
        const journal = new DatabaseSync(storage.root + "/community-pin-journal/pin-journal.sqlite");
        try {
          return use(journal);
        } finally {
          journal.close();
        }
      },
      /** The budget that service holds for one file of a song, read only. */
      async localPinHolds(jobId: string, role: "audio" | "lyrics" | "post_manifest") {
        assert(storage);
        const id = pinOperationId(ownerReleaseKey(installed.grant, jobId), role);
        const journal = new DatabaseSync(storage.root + "/community-pin-journal/pin-journal.sqlite", { readOnly: true });
        try {
          return journal.prepare("SELECT reservation_id,scope,period,asset,status FROM spending_reservations WHERE reservation_id IN (?,?) ORDER BY asset")
            .all(id + ":adds", id + ":bytes").map((row) => ({ ...row, reservation_id: String(row.reservation_id).slice(id.length) }));
        } finally {
          journal.close();
        }
      },
      async assertLocalPinReceipts(jobId:string) {
        assert(local);
        const key = ownerReleaseKey(grant, jobId), receipts = [];
        for (const role of ["audio", "lyrics", "post_manifest"] as const) {
          const row: CommunityPinJournalView | null = await local.journal(pinOperationId(key, role));
          assert.equal(row?.state, "confirmed");
          assert.equal(row?.grantHash, key);
          receipts.push({role, operationId:row!.operationId, result:row!.result});
        }
        assert.equal((await managedDb.prepare("SELECT COUNT(*) AS count FROM funded_pins").first())?.count, 0);
        return receipts;
      },
      async recognitionSnapshot(jobId:string) {
        const reservation=(await recognitionDb.prepare("SELECT * FROM shared_recognition_reservations WHERE job_id=?").bind(jobId).first<Reservation>())!;
        assert(reservation);
        const recording=(await recognitionDb.prepare("SELECT * FROM shared_recognition_recordings WHERE recording_id=?").bind(reservation.recording_id).first<Recording>())!;
        const originalCall=(await recognitionDb.prepare("SELECT * FROM shared_recognition_original_calls WHERE reservation_id=?").bind(reservation.reservation_id).first<OriginalCall>())!;
        assert(recording&&originalCall);
        return {reservation,recording,originalCall,authorizationBytes:env.OWNER_AUTHORIZATION_JSON,attachmentBytes:env.WEB2_PUBLISHING_ATTACHMENT_JSON,operations:await operations(jobId)};
      },
      /** The recognition service gives this song up, as its own cancellation does. */
      async cancelRecognition(jobId:string) {
        const {reservation}=await this.recognitionSnapshot(jobId);
        await new ReservationStore(recognitionDb,reservation.namespace).cancel(JSON.parse(reservation.intent_json),`0x${"1".repeat(64)}`);
      },
      async recognitionStatus(jobId:string) {
        const {intent}=await readCanonicalIntent(canonicalPorts(),jobId);
        return reservationClient({profile:recognition,publisher:web2Publisher,now:clockNow,current:async()=>{assert.equal(canonical((await readCanonicalIntent(canonicalPorts(),jobId)).intent),canonical(intent));},beforeSend:async()=>{},transport:request=>http!.transport(request)}).statusEvidence(intent);
      },
      async deliverPendingRecording(recordingId:string) {
        const index=wakes.findIndex(w=>w.kind==="recording"&&w.recordingId===recordingId);assert(index>=0);
        const body=wakes.splice(index,1)[0]!;let outcome="";
        await catalog.queue({messages:[{body,ack(){outcome="ack";},retry(){outcome="retry";wakes.push(body);}} as Message<RecognitionWake>]});return outcome;
      },
      managedAdmission,healthRequests,communityId:grant.communityId,ownerGrantDigest:grant.sha256,
      managedHealth:(changed:{community?:string;grant?:string}={})=>http!.transport(new Request(deployment.managedOrigin+"/health",{headers:{"x-pirate-community":changed.community ?? grant.communityId,"x-pirate-owner-grant":changed.grant ?? grant.sha256}})),
      managedReservations:async()=>(await managedDb.prepare("SELECT reservation_id,request_hash,asset,amount,status FROM spending_reservations WHERE scope LIKE 'owner:%'").all()).results,
      async originalPin(jobId:string) {const operation=(await operations(jobId)).find(o=>o.step === "pin_audio")!;assert(operation);return {operation,authorizationBytes:env.OWNER_AUTHORIZATION_JSON};},
      async recoverOriginalPin(jobId:string,account:Account) {
        const resume=await http!.transport(new Request(deployment.origin+`/api/jobs/${jobId}/resume`,{method:"POST",headers:{cookie:account.cookie,origin:deployment.origin,"x-csrf-token":account.session.csrf,"content-type":"application/json"},body:"{}"}));
        assert.equal(resume.status,200,await resume.clone().text());
        await communityQueue({messages:[{body:{jobId},ack(){},retry(){}} as Message<{jobId:string}>]},env);
        const operation=(await operations(jobId)).find(o=>o.step === "pin_audio")!;
        return {operation,authorizationBytes:env.OWNER_AUTHORIZATION_JSON};
      },
      async originalPosting(jobId:string) {const operation=(await operations(jobId)).find(o=>o.step === "publication")!;assert(operation);return {operation,authorizationBytes:env.OWNER_AUTHORIZATION_JSON};},
      async recoverOriginalPosting(jobId:string,account:Account) {
        c.unavailable(false);
        const resume=await http!.transport(new Request(deployment.origin+`/api/jobs/${jobId}/resume`,{method:"POST",headers:{cookie:account.cookie,origin:deployment.origin,"x-csrf-token":account.session.csrf,"content-type":"application/json"},body:"{}"}));
        assert.equal(resume.status,200,await resume.clone().text());
        // Anvil accepted the original send before the proxy discarded its reply.
        const original = (await operations(jobId)).find(o => o.step === "publication");
        assert(original?.prepared_json);
        await c.mine({}, [JSON.parse(original.prepared_json).replay.transactionHash]);
        await communityQueue({messages:[{body:{jobId},ack(){},retry(){}} as Message<{jobId:string}>]},env);
        const operation=(await operations(jobId)).find(o=>o.step === "publication")!;
        return {operation,authorizationBytes:env.OWNER_AUTHORIZATION_JSON};
      },
      async waitForOwnerExpiry(){
        const deltaMs = grant.expiresAt * 1000 - clockNow() + 1_000;
        if (deltaMs > 0) clockOffsetMs += deltaMs;
      },
      async writeRecoveryArtifact(label:string,evidence:unknown){
        const registrationReceipt=await c.client.getTransactionReceipt({hash:c.original.transactionHash});
        const artifact={schema:"pirate.web2-owner-signing-recovery-evidence/1",scope:"actual local HTTP/D1/Anvil; explicit provider/issuer fixtures; no real MOSS/public acceptance",
          checkedRevision:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),sourceTreeDirty:true,
          configurationDigest:hashJson(c.current()),authorizationDigest:hashJson(ownerAuthorization),grantDigest:grant.sha256,
          registrationTransaction:c.original.transactionHash,registrationReceipt,effects:{...c.effects},evidence};
        await mkdir(evidenceDirectory+"/recovery",{recursive:true});
        await writeFile(`${evidenceDirectory}/recovery/${label}-${Date.now()}.json`,JSON.stringify(artifact,(_key,value)=>typeof value==="bigint"?String(value):value,2));
      },
      submissionCount:async()=>(await community.db.prepare("SELECT COUNT(*) AS n FROM media_submissions").first<{n:number}>())!.n,
      async changeOwnerProof(mutation:"owner"|"policy"|"domain"|"window"|"text-hex"|"unavailable"|"admission"|"managed-grant"|"authority-during-await"|"expiry-during-await") {
        c.unavailable(false);
        managedEnv.OWNER_GRANT_ADMISSION_REFERENCE=selection.admissionReference;
        managedEnv.OWNER_GRANT_JSON=env.OWNER_GRANT_JSON;
        if(mutation === "admission") managedEnv.OWNER_GRANT_ADMISSION_REFERENCE="different-local-fixture-admission";
        if(mutation === "managed-grant") {
          const changed={...grant,destination:{...grant.destination,publisher:web2Other.address.toLowerCase()}};
          changed.sha256=ownerGrantDigest(changed);managedEnv.OWNER_GRANT_JSON=JSON.stringify(changed);
        }
        const a=structuredClone(authorization), signed=structuredClone(ownerAuthorization);
        if (mutation === "owner") a.ownerWallet=web2Other.address.toLowerCase();
        if (mutation === "policy") a.policy={...a.policy,sha256:hashText("changed policy")};
        if (mutation === "window") a.expiresAt+=1;
        signed.authorization=a;
        if (mutation === "domain") {
          const data=web2OwnerAuthorizationData(a,c.current());
          signed.signature=await web2Controller.signTypedData({...data,domain:{...data.domain,verifyingContract:web2Other.address}});
        }
        if (mutation === "text-hex") signed.signature=await web2Controller.signMessage({message:hashTypedData(web2OwnerAuthorizationData(a,c.current()))});
        if (mutation === "unavailable") c.unavailable(true);
        if (mutation === "authority-during-await") c.afterNextVerification(async()=>{await c.nextRevision();});
        if (mutation === "expiry-during-await") {
          // Use an independently signed short window; delay the real RPC reply.
          // Both grant and authorization stay equal, so expiry is the refusal.
          a.expiresAt=Math.floor(Date.now()/1000)+2;
          signed.signature=await web2Controller.signTypedData(web2OwnerAuthorizationData(a,c.current()));
          const short={...grant,expiresAt:a.expiresAt};short.sha256=ownerGrantDigest(short);
          env.OWNER_GRANT_JSON=JSON.stringify(short);managedEnv.OWNER_GRANT_JSON=JSON.stringify(short);
          c.afterNextVerification(async()=>{await new Promise(resolve=>setTimeout(resolve,2100));});
        }
        env.OWNER_AUTHORIZATION_JSON=JSON.stringify(signed);
        const boundGrant=JSON.parse(env.OWNER_GRANT_JSON!),nextSelection={...selected,grant:boundGrant},
          nextSelected={...nextSelection,selectionDigest:hashJson(nextSelection)},
          body={...attachmentBody,selection:nextSelected,authorization:signed},nextAttachment={...body,digest:hashJson(body)};
        env.WEB2_PUBLISHING_ATTACHMENT_JSON=JSON.stringify(nextAttachment);env.WEB2_PUBLISHING_ATTACHMENT_SHA256=nextAttachment.digest;
        env.WEB2_PUBLISHING_SELECTION_SHA256=nextSelected.selectionDigest;managedEnv.WEB2_PUBLISHING_SELECTION_SHA256=nextSelected.selectionDigest;
      },
      effects: c.effects,
      async discovery() {
        const value = await read();
        assert.equal(value.eligibility.status, "available");
        return value.eligibility;
      },
      setDiscovery: async (_value: "expired") => {
        await c.expireDiscovery();
        const value = await read();
        assert.equal(value.verificationSnapshot.web2.verifiedAtBlock, true);
        assert.equal(value.eligibility.status, "available");
        assert.equal(value.eligibility.web2Verified, false);
      },
      async setAuthority(value: "unavailable" | "stale") {
        c.unavailable(value === "unavailable");
        if (value === "stale")
          deployment.freshness.maxSafeBlockAgeSeconds = "0";
        env.COMMUNITY_DEPLOYMENT_PROFILE_JSON = JSON.stringify(deployment);
        managedEnv.DIRECTORY_PROFILES_JSON = JSON.stringify([deployment]);
      },
      /** Audio and lyrics are sent side by side, so "any" loses whichever is first. */
      /** Every file sent to the pin provider, in order, a lost answer included. */
      sentPins: () => sentPins.map((pin) => ({ ...pin })),
      loseNextPinAcknowledgement(file: "any" | "audio" = "any") {
        losePinAck = file;
      },
      /** Sets the site's own pin service this many minutes ahead. */
      pinnerClock(minutes: number) {
        pinnerAhead = minutes * 60_000;
      },
      /** The next removal of this file gets no answer. The test lets it land. */
      loseNextRemoval(uri: string) {
        loseRemovalOf = uri.slice(7);
      },
      assertPublicSong,
      async assertCanonicalBoundaries(song: Song) {
        let transportCalls = 0;
        const config = await current(),
          before = { ...c.effects },
          client = canonicalCommunityClient({
            chain: canonicalChain,
            signer,
            currentConfiguration: current,
            transport: (request) => {
              transportCalls++;
              return http!.transport(request);
            },
          }),
          original = await client.read(song.jobId),
          request = async (wire: unknown) =>
            http!.transport(
              new Request(deployment.origin + canonicalPath, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: canonical(wire),
                signal: AbortSignal.timeout(30000),
              }),
            );
        assert.equal(original.intent.jobId, song.jobId);
        assert.deepEqual(await client.audio(original.intent), song.audio);
        const unsupported = { ...original.intent, publicationRevision: 2 },
          beforeUnsupported = transportCalls;
        await assert.rejects(
          client.source(unsupported),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.posting(unsupported, null as unknown as PostingBinding),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.publication(unsupported, null as unknown as PostingBinding),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.findPublication(original.intent.postId, 2),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.audio(unsupported),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.authorize(unsupported, hashText("unsupported revision")),
          /canonical_publication_revision_unsupported/,
        );
        await assert.rejects(
          client.ready(unsupported),
          /canonical_publication_revision_unsupported/,
        );
        assert.equal(
          transportCalls,
          beforeUnsupported,
          "unsupported revisions are rejected before the remote boundary",
        );
        const wire = await signCanonicalRequest(signer, config, "read", {
          jobId: song.jobId,
        });
        assert.equal((await request(wire)).status, 200);
        assert.equal(
          (
            await request({
              ...wire,
              body: { jobId: "publication:another-original" },
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await request({
              ...wire,
              payload: {
                ...wire.payload,
                communityId: hashText("foreign community"),
              },
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await request(
              await signCanonicalRequest(web2Owner, config, "read", {
                jobId: song.jobId,
              }),
            )
          ).status,
          403,
        );
        assert.equal(
          (
            await request(
              await signCanonicalRequest(
                signer,
                config,
                "read",
                { jobId: song.jobId },
                Math.floor(Date.now() / 1000) - 120,
              ),
            )
          ).status,
          403,
        );
        assert.equal(
          (
            await request(
              await signCanonicalRequest(signer, config, "ready", {
                intent: original.intent,
              }),
            )
          ).status,
          403,
        );
        const replay = await request(wire),
          replayClient = canonicalCommunityClient({
            chain: canonicalChain,
            signer,
            currentConfiguration: current,
            transport: async () => replay.clone(),
          });
        await assert.rejects(
          replayClient.read(song.jobId),
          /canonical_response_scope_changed/,
        );
        const tampered = canonicalCommunityClient({
          chain: canonicalChain,
          signer,
          currentConfiguration: current,
          transport: async (request) => {
            const response = await http!.transport(request),
              body = (await response.json()) as Record<string, unknown>;
            return new Response(
              JSON.stringify({ ...body, title: "changed in transport" }),
              { status: response.status, headers: response.headers },
            );
          },
        });
        await assert.rejects(
          tampered.read(song.jobId),
          /canonical_response_scope_changed/,
        );
        const during = canonicalCommunityClient({
          chain: canonicalChain,
          signer,
          currentConfiguration: current,
          transport: async (request) => {
            const response = await http!.transport(request);
            c.unavailable(true);
            return response;
          },
        });
        await assert.rejects(during.read(song.jobId));
        c.unavailable(false);
        const publicationOperation = (await operations(song.jobId)).find(
            (op) => op.step === "publication",
          )!,
          replayBytes = JSON.parse(publicationOperation.prepared_json!).replay,
          binding: PostingBinding = {
            operationId: publicationOperation.operation_id,
            requestHash: publicationOperation.request_hash,
            signedTransaction: replayBytes.signedTransaction,
            transactionHash: replayBytes.transactionHash,
            nonce: parseTransaction(replayBytes.signedTransaction).nonce!,
          },
          actualPublication = await canonicalPublication(
            canonicalPorts(),
            original.intent,
            binding,
          ),
          falsePublication = {
            ...actualPublication,
            publicationEvidenceSha256: hashText(
              "publisher claimed finality is not a chain receipt",
            ),
          };
        const malicious = await canonicalHttpFixture(
          new Map([
            [
              deployment.origin,
              async (request: Request) => {
                const wire = (await request.json()) as CanonicalWireRequest;
                if (wire.payload.action === "ready") {
                  const now = Math.floor(Date.now() / 1000),
                    recognitionRequest = await signRecognitionRequest(
                      web2Publisher,
                      {
                        namespace: recognition.namespace as Hex,
                        profileSha256: recognition.sha256 as Hex,
                        action: "intent_status",
                        communityId: original.intent.communityId as Hex,
                        communityOrigin: deployment.origin,
                        serviceOrigin: recognition.origin,
                        configurationRevision: config.configurationRevision,
                        nonce: wire.payload.nonce as Hex,
                        issuedAt: now,
                        expiresAt: now + 120,
                      },
                      { jobId: song.jobId },
                    ),
                    receipt = await signReservation(web2Publisher, {
                      schema: "pirate.recognition-reservation-receipt/1",
                      purpose: "accepted_intent",
                      namespace: recognition.namespace,
                      profileSha256: recognition.sha256,
                      communityId: original.intent.communityId,
                      configurationRevision: config.configurationRevision,
                      requestSha256: hashJson(recognitionRequest),
                      intentSha256: hashJson(original.intent),
                      reservationId: reservationId(original.intent),
                      recordingId: hashText("publisher forged ready recording"),
                      state: "ready",
                      recordingState: "ready",
                      postingSha256: null,
                      publicationSha256: null,
                      issuedAt: now,
                      expiresAt: now + 60,
                    });
                  return canonicalResponse(wire, config, web2Publisher, {
                    request: recognitionRequest,
                    receipt,
                  });
                }
                return canonicalResponse(wire, config, web2Publisher, {
                  intent: original.intent,
                  posting: binding,
                  publication: falsePublication,
                  ownerAuthorization,
                });
              },
            ],
          ]),
        );
        try {
          const forged = canonicalCommunityClient({
            chain: canonicalChain,
            signer: web2Controller,
            currentConfiguration: current,
            transport: malicious.transport,
          });
          await assert.rejects(
            forged.ready(original.intent),
            /recognition_reservation_signer_invalid/,
          );
          await assert.rejects(
            forged.publication(original.intent, binding),
            /recognition_chain_receipt_changed/,
          );
          await assert.rejects(
            forged.findPublication(original.intent.postId, 1),
            /recognition_chain_receipt_changed/,
          );
        } finally {
          await malicious.close();
        }
        const operation = hashText("same original remote allowance"),
          count = async () =>
            (await community.db
              .prepare(
                "SELECT count(*) AS n FROM spending_reservations WHERE reservation_id=?",
              )
              .bind(operation)
              .first<{ n: number }>())!.n;
        const previous = await count();
        await client.authorize(original.intent, operation);
        await client.authorize(original.intent, operation);
        assert.equal(
          await count(),
          previous + 1,
          "the same remote operation consumes one stable allowance reservation",
        );
        await community.db
          .prepare(
            "UPDATE credential_bindings SET subject=? WHERE network=6343 AND subject=?",
          )
          .bind(
            web2Other.address.toLowerCase(),
            web2Owner.address.toLowerCase(),
          )
          .run();
        await assert.rejects(
          client.read(song.jobId),
          /canonical_community_unavailable/,
        );
        assert.deepEqual(
          c.effects,
          before,
          "private transport refusals create no chain/provider/pinning effects",
        );
      },
      async assertManagedAuthorityRefusal() {
        assert.ok(
          acceptedPin,
          "the real managed handler must first accept a correctly signed pin request",
        );
        const before = { ...c.effects };
        const request = async () => {
          const issuedAt = Math.floor(Date.now() / 1000),
            signed = await signServiceRequest(
              web2Publisher,
              {
                ...acceptedPin!.authorization,
                nonce: hashText(crypto.randomUUID()),
                issuedAt,
                expiresAt: issuedAt + 120,
              },
              acceptedPin!.body,
            );
          return managedModeration.fetch(
            new Request(deployment.managedOrigin + "/v1/owner-releases/pin", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: canonical(signed),
            }) as Parameters<typeof managedModeration.fetch>[0],
            managedEnv,
          );
        };
        managedEnv.DIRECTORY_PROFILES_JSON = JSON.stringify([
          { ...deployment, freshness: { maxSafeBlockAgeSeconds: "0" } },
        ]);
        const stale = await request();
        assert.equal(stale.status, 503);
        assert.equal(
          ((await stale.json()) as { error: string }).error,
          "community_authority_unavailable",
        );
        managedEnv.DIRECTORY_PROFILES_JSON = JSON.stringify([deployment]);
        c.unavailable(true);
        const unavailable = await request();
        assert.equal(unavailable.status, 503);
        assert.deepEqual(c.effects, before);
        c.unavailable(false);
      },
      async learningAuthorizations() {
        const table = await community.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='learning_authorizations'",
          )
          .first();
        return table
          ? (await community.db
              .prepare("SELECT count(*) AS count FROM learning_authorizations")
              .first<{ count: number }>())!.count
          : 0;
      },
      async assertOriginalsRetained(song: Song) {
        assert.equal(restarts, 2);
        assert.ok(originalBeforeRestart.size > 0);
        const ops = await operations(song.jobId);
        for (const [id, prepared] of originalBeforeRestart)
          assert.equal(
            ops.find((op) => op.operation_id === id)?.prepared_json,
            prepared,
          );
        const publication = ops.filter((op) => op.step === "publication");
        assert.equal(publication.length, 1);
        const prepared = JSON.parse(publication[0]!.prepared_json!);
        assert.equal(prepared.replay.kind, "same_signed_transaction");
        assert.deepEqual(c.broadcastTransactions, [
          prepared.replay.signedTransaction,
        ]);
        assert.equal(c.effects.pinAdds, 3);
      },
      async configurationHistory() {
        return (await read()).history;
      },
      configureNextRevision: () => c.nextRevision(),
      async writeArtifact(label: string, song: Song) {
        const facts = await assertPublicSong(song),
          ops = await operations(song.jobId);
        const receipt = JSON.parse(
          JSON.stringify(facts.receipt, (_key, value) =>
            typeof value === "bigint" ? String(value) : value,
          ),
        );
        const artifact = {
          schema: "pirate.web2-first-song-evidence/1",
          checkedRevision:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),
          authorizationDigest:hashJson(ownerAuthorization),grantDigest:grant.sha256,
          scope:
            "actual application integration; runtime objects reconstructed, no installed Linux or backup/restore claim",
          externalSimulations: [
            "ACRCloud identify/catalog",
            "Filebase add/pin and IPFS gateway",
          ],
          deployment,
          configuration: c.current(),
          configurationSha256: hashJson(c.current()),
          audioSha256: sha256(song.audio),
          registrationTransaction: c.original.transactionHash,
          registrationRawTransaction: c.original.rawTransaction,
          postTransaction: facts.post.transactionHash,
          receipt,
          receiptSha256: hashJson(receipt),
          proof: facts.proof,
          jobId: song.jobId,
          operations: ops.map((op) => ({
            id: op.operation_id,
            step: op.step,
            requestHash: op.request_hash,
            prepared: op.prepared_json ? JSON.parse(op.prepared_json) : null,
            preparedSha256: op.prepared_json
              ? hashText(op.prepared_json)
              : null,
          })),
          effects: c.effects,
          serviceTransport: options.http
            ? {
                kind: "actual owned HTTP; explicit selected-origin loopback mapping",
                exchanges: http!.evidence,
              }
            : { kind: "actual in-process handler composition" },
        };
        await mkdir(evidenceDirectory+"/first-song", { recursive: true });
        await writeFile(
          `${evidenceDirectory}/first-song/${label}-${Date.now()}.json`,
          JSON.stringify(artifact, null, 2),
        );
      },
      async assertExcludedFeatures() {
        await community.applyV4();
        Object.assign(env, {
          STUDY_RESULTS_V4_CONTRACT: web2Other.address,
          STUDY_RESULTS_V3_CONTRACT: web2Other.address,
          KARAOKE_SERVICE_MODE: "internal",
          DANCE_REWARD_SOURCE_JSON: "injected old binding",
          REWARDS_PROFILE_JSON: "injected old binding",
        });
        const account = await login();
        assert.equal(account.challenge.kind, undefined);
        const before = { ...c.effects };
        for (const path of [
          "/api/study/lessons",
          "/api/karaoke/tickets",
          "/api/learning/public-results/on",
          "/api/media",
          "/api/dance/rooms",
          "/api/member-name",
          "/api/community/join",
          `/api/public/posts/${hashText("post")}/karaoke`,
        ])
          assert.equal((await call(path)).status, 404, path);
        assert.equal(
          (
            await call("/api/session", {
              headers: { "X-Pirate-Native-Request": "injected old envelope" },
            })
          ).status,
          503,
        );
        const old = await loginChallenge(
          community.db,
          { communityId: c.profile.communityId, origin: deployment.origin },
          web2Owner.address,
          Date.now(),
          {
            chainId: 6343,
            contract: web2Other.address,
            communityId: c.profile.communityId,
            publicationPolicy: hashText("retained old V4 policy"),
            policyVersion: 1,
          },
        );
        assert.ok("kind" in old);
        assert.equal(old.kind, "sign-in-v4");
        const rejected = await call("/api/auth/verify", {
          method: "POST",
          headers: {
            origin: deployment.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            id: old.id,
            signature: await web2Owner.signMessage({ message: old.message }),
          }),
        });
        assert.equal(rejected.status, 403, await rejected.clone().text());
        assert.equal(
          (await community.db
            .prepare(
              "SELECT consumed FROM login_challenges WHERE challenge_id=?",
            )
            .bind(old.id)
            .first<{ consumed: number }>())!.consumed,
          0,
        );
        const capabilities = (await (
          await call("/api/capabilities")
        ).json()) as { study: boolean; learningPolicy?: unknown };
        assert.equal(capabilities.study, false);
        assert.equal(capabilities.learningPolicy, undefined);
        await communityQueue(
          {
            messages: [
              {
                body: { kind: "community-media/1" },
                ack() {
                  throw Error(
                    "excluded private media cannot be acknowledged as work",
                  );
                },
                retry() {},
              } as unknown as Message<never>,
            ],
          },
          env,
        );
        await communityScheduled(env);
        assert.deepEqual(c.effects, before);
        assert.equal(
          (await community.db
            .prepare("SELECT count(*) AS count FROM learning_authorizations")
            .first<{ count: number }>())!.count,
          0,
        );
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
