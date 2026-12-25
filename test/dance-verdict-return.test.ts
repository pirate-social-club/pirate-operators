// Backend verification for private-v2 operator verdict, pending visibility
// choice edits and verdict races, public wallet-linked verdict readback after
// runtime restart, conditional separate ordinary video Post release (preserving
// posting permissions, derivative checks, holds, and routine catalogue
// isolation), no song-card verdicts, blind operator wire JSON, non-self/current
// authority, seal-based 7-day deadline, idempotent retry, and equal
// rewardDanceV2Reader qualification parity under one shared reward_offers offer.
import { blockKey } from "../packages/community/blocks.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ContractFunctionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  parseTransaction,
  stringToHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  ensureCommunityIdentity,
  loginChallenge,
  loginVerify,
} from "../packages/community/accounts.ts";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  parseWeb2Configuration,
  type Web2CommunityConfig,
} from "../packages/community/web2-config-manifest.ts";
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { sha256 } from "../packages/community-media/validation.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  REVIEW_WINDOW_MS,
  type DanceOperatorQueue,
  type DanceOperatorReview,
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { danceOfferId } from "../packages/dance-chain/v2/wire.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { RewardOfferInput } from "../packages/rewards/contracts.ts";
import {
  createPrivatePracticeDance,
  type PrivateMediaJob,
} from "../services/community-private-dance.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import { publicSongViews } from "../services/community-public.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import {
  DancePrivateReviewService,
} from "../services/dance-private-review.ts";
import {
  DancePrivateRequestSession,
} from "../services/dance-private-session.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
  retainedPrivateV2Capture,
} from "../services/dance-private-verdict-publisher.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import { rewardDanceV2Reader } from "../services/reward-dance-v2-reader.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) =>
  `0x${n.toString(16).padStart(40, "0")}` as Address;

function singleSongChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex;
  const blockHash = (number: bigint) =>
    keccak256(stringToHex(`verdict-return-block-${number}`));
  const raws: Hex[] = [];
  let mined = false;
  function decode(raw: Hex) {
    const tx = parseTransaction(raw);
    const call = decodeFunctionData({ abi: postsAbi, data: tx.data! });
    assert.equal(call.functionName, "publishRevision");
    const [
      communityId,
      postId,
      expectedRevision,
      configurationRevision,
      authorId,
      kind,
      manifestSha256,
      manifestURI,
    ] = call.args;
    return {
      raw,
      tx,
      hash: keccak256(raw),
      publication: {
        communityId,
        postId,
        authorId,
        kind,
        revision: expectedRevision + 1n,
        configurationRevision,
        manifestSha256,
        manifestURI,
        publishedAt: 1_700_000_000n,
      },
    };
  }
  const client = {
    getChainId: async () => 6343,
    getBlockNumber: async () => 101n,
    getCode: async () => code,
    getBlock: async ({
      blockNumber,
      blockTag,
    }: { blockNumber?: bigint; blockTag?: string } = {}) => {
      const n = blockTag === "safe" ? 100n : (blockNumber ?? 100n);
      return {
        number: n,
        hash: blockHash(n),
        timestamp: BigInt(Math.floor(Date.now() / 1000)),
      };
    },
    sendRawTransaction: async ({
      serializedTransaction,
    }: {
      serializedTransaction: Hex;
    }) => {
      const parsed = decode(serializedTransaction);
      raws.push(serializedTransaction);
      return parsed.hash;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const found = raws.map(decode).find((entry) => entry.hash === hash);
      if (!found) throw new TransactionNotFoundError({ hash });
      return {
        hash,
        chainId: 6343,
        from: config.publisher,
        to: config.postsContract,
        value: 0n,
        input: found.tx.data,
        blockNumber: mined ? 100n : null,
        blockHash: mined ? blockHash(100n) : null,
      };
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const found = raws.map(decode).find((entry) => entry.hash === hash);
      if (!found || !mined) throw new TransactionReceiptNotFoundError({ hash });
      const p = found.publication;
      const topics = encodeEventTopics({
        abi: postsAbi,
        eventName: "PostRevisionPublished",
        args: { communityId: p.communityId, postId: p.postId, authorId: p.authorId },
      });
      const data = encodeAbiParameters(
        [
          { type: "uint8" },
          { type: "uint64" },
          { type: "uint64" },
          { type: "bytes32" },
          { type: "string" },
        ],
        [p.kind, p.revision, p.configurationRevision, p.manifestSha256, p.manifestURI],
      );
      return {
        transactionHash: hash,
        status: "success",
        blockNumber: 100n,
        blockHash: blockHash(100n),
        gasUsed: 250000n,
        effectiveGasPrice: 1000000n,
        logs: [
          {
            address: config.postsContract,
            topics,
            data,
            blockNumber: 100n,
            blockHash: blockHash(100n),
            transactionHash: found.hash,
            logIndex: 0,
          },
        ],
      };
    },
    readContract: async ({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (functionName === "directory") return config.directory;
      if (mined && args && args.length >= 2) {
        const [, postId] = args as [Hex, Hex];
        const found = raws
          .map(decode)
          .find((entry) => entry.publication.postId.toLowerCase() === postId.toLowerCase());
        if (found) {
          if (functionName === "latestRevision") return found.publication.revision;
          return found.publication;
        }
      }
      throw new ContractFunctionRevertedError({
        abi: postsAbi,
        functionName,
        data: encodeErrorResult({ abi: postsAbi, errorName: "UnknownPost" }),
      });
    },
    getLogs: async ({ args }: { args?: { communityId?: Hex } }) => {
      if (!mined) return [];
      return raws
        .map(decode)
        .filter((entry) => !args?.communityId || entry.publication.communityId === args.communityId)
        .map((entry, idx) => {
          const p = entry.publication;
          const topics = encodeEventTopics({
            abi: postsAbi,
            eventName: "PostRevisionPublished",
            args: { communityId: p.communityId, postId: p.postId, authorId: p.authorId },
          });
          const data = encodeAbiParameters(
            [
              { type: "uint8" },
              { type: "uint64" },
              { type: "uint64" },
              { type: "bytes32" },
              { type: "string" },
            ],
            [p.kind, p.revision, p.configurationRevision, p.manifestSha256, p.manifestURI],
          );
          return {
            address: config.postsContract,
            args: p,
            topics,
            data,
            blockNumber: 100n,
            blockHash: blockHash(100n),
            transactionHash: entry.hash,
            logIndex: idx,
          };
        });
    },
  } as unknown as PublicClient;

  return {
    client,
    profile: {
      address: config.postsContract,
      runtimeCodeHash: keccak256(code),
      deploymentBlock: 1n,
    },
    mine: () => {
      mined = true;
    },
  };
}

function assertBlindJson(
  label: string,
  raw: string,
  wallets: string[],
  accountIds: string[],
  expectedDisclosure?: { version: string; text: string },
) {
  const lower = raw.toLowerCase();
  for (const w of wallets)
    assert.equal(lower.includes(w.toLowerCase()), false, `${label} must omit wallet ${w}`);
  for (const a of accountIds)
    assert.equal(lower.includes(a.toLowerCase()), false, `${label} must omit accountId ${a}`);
  const parsed = JSON.parse(raw) as unknown;
  const forbiddenKeys = new Set([
    "learner",
    "accountid",
    "wallet",
    "consent",
    "showpubliclyifpassed",
    "sharevideo",
    "publicationchoice",
  ]);
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      assert.equal(
        forbiddenKeys.has(key.toLowerCase()),
        false,
        `${label} must omit key ${key}`,
      );
      if (key === "reviewDisclosure") {
        assert.ok(expectedDisclosure, `${label} returned unexpected reviewDisclosure`);
        assert.deepEqual(value, expectedDisclosure);
        continue;
      }
      walk(value);
    }
  };
  walk(parsed);
}

type ReleaseTestHooks = {
  onPublicPosting?: (actorId: string) => Promise<{ allowed: boolean; reason: string } | null>;
  onBucketPut?: (
    key: string,
    defaultPut: () => Promise<R2Object | null>,
  ) => Promise<R2Object | null>;
  onBucketGet?: (
    key: string,
    defaultGet: () => Promise<R2ObjectBody | null>,
  ) => Promise<R2ObjectBody | null>;
  onBucketDelete?: (
    keys: string | string[],
    defaultDelete: () => Promise<void>,
  ) => Promise<void>;
  onBucketList?: (
    options: R2ListOptions | undefined,
    defaultList: () => Promise<R2Objects>,
  ) => Promise<R2Objects>;
  onBeforeDbBatch?: (sqlStatements: string[]) => Promise<void>;
  onBeforeReleaseSnapshotSelect?: (sql: string) => Promise<void>;
  onAfterReleaseRowSelect?: (sql: string) => Promise<void>;
};

async function setupFixture(
  t: { after(fn: () => Promise<void> | void): void },
  options: {
    withPublisher?: boolean;
    withOffer?: boolean;
    reviewerConsentAdmission?: "admitted" | "review_pending" | "none";
    hooks?: ReleaseTestHooks;
  } = {},
) {
  const withPublisher = options.withPublisher ?? true;
  const withOffer = options.withOffer ?? true;
  const reviewerConsentAdmission = options.reviewerConsentAdmission ?? "admitted";
  const hooks = options.hooks ?? {};
  const runtime = await communityRuntime();
  t.after(async () => {
    await runtime.dispose();
  });
  const origin = "https://dance-verdict.invalid";

  const profilesMigration = await readFile(
    new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url),
    "utf8",
  );
  await runtime.db.batch(
    profilesMigration
      .replace(/^--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => runtime.db.prepare(s)),
  );
  await runtime.db.batch(
    catalogPhaseTransitionStatements(
      runtime.db,
      await readFile(new URL("../packages/community/catalog-phase-rebuild.sql", import.meta.url), "utf8"),
    ),
  );
  const sqlFiles = await Promise.all([
    readFile(
      new URL("../apps/community-wizard/infra/migrations/0011_manual_rewards.sql", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../packages/community/catalog-obligation.sql", import.meta.url), "utf8"),
    readFile(new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url), "utf8"),
    readFile(new URL("../packages/dance/schema.sql", import.meta.url), "utf8"),
    readFile(
      new URL("../apps/community-wizard/infra/migrations/0022_dance_private_practice.sql", import.meta.url),
      "utf8",
    ),
  ]);
  await runtime.db.batch(
    sqlFiles
      .flatMap((sql) =>
        sql
          .replace(/^--.*$/gm, "")
          .trim()
          .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .map((s) => runtime.db.prepare(s)),
  );

  const controllerAcct = privateKeyToAccount(`0x${"41".repeat(32)}`);
  const publisherAcct = privateKeyToAccount(`0x${"43".repeat(32)}`);
  const evaluatorAcct = privateKeyToAccount(`0x${"44".repeat(32)}`);
  const member1Acct = privateKeyToAccount(`0x${"45".repeat(32)}`);
  const dancerAAcct = privateKeyToAccount(`0x${"46".repeat(32)}`);
  const dancerBAcct = privateKeyToAccount(`0x${"47".repeat(32)}`);
  const dancerCAcct = privateKeyToAccount(`0x${"48".repeat(32)}`);
  const dancerDAcct = privateKeyToAccount(`0x${"49".repeat(32)}`);

  const communityKey = h("dance verdict return test community");
  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("dance verdict recognition"),
    origin: "https://recognition.example",
    signer: addr(71),
    providerBindingSha256: h("provider"),
  };
  const recognitionProfile = { ...recognitionBody, sha256: hashJson(recognitionBody) };

  const makeConfig = (revision: number, controllerAddr: Address) =>
    parseWeb2Configuration({
      schema: "pirate.community-config/4",
      chainId: 6343,
      directory: addr(31),
      communityKey,
      communityId: directoryInstanceId(6343, communityKey),
      installationId: h("dance verdict installation"),
      configurationRevision: revision,
      postsContract: addr(34),
      controller: controllerAddr.toLowerCase(),
      publisher: publisherAcct.address.toLowerCase(),
      operatorPayments: addr(0),
      learningRecords: addr(36),
      app: { label: "Local Dance Verdict", origin },
      feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
      policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: evaluatorAcct.address.toLowerCase(),
        recognition: recognitionProfile,
      },
      publisherRevocations: [],
    });

  let activeConfig = makeConfig(1, controllerAcct.address);
  const communityId = activeConfig.communityId;
  await ensureCommunityIdentity(runtime.db, { communityId, origin });

  const insertConfig = async (cfg: Web2CommunityConfig) => {
    const json = canonical(cfg);
    await runtime.db
      .prepare(
        `INSERT INTO public_configurations(
          community_id,revision,publisher,manifest_uri,manifest_sha256,manifest_json,
          block_number,block_hash,transaction_hash
        ) VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        cfg.communityId,
        cfg.configurationRevision,
        cfg.publisher,
        `ipfs://bafyverdict${cfg.configurationRevision}`,
        hashText(json),
        json,
        String(99 + cfg.configurationRevision),
        hex(99 + cfg.configurationRevision),
        hex(199 + cfg.configurationRevision),
      )
      .run();
  };
  await insertConfig(activeConfig);

  const chain = singleSongChainFixture(activeConfig);
  const audioBytes = new TextEncoder().encode("fixture-audio-track-payload");
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  const postId = publicId();
  const authorId = publicId();
  const intentSha = h("song-intent");
  const reservation = h("song-reservation");
  const post = {
    schema: "pirate.community-post/4" as const,
    chainId: 6343,
    postsContract: activeConfig.postsContract,
    communityId,
    postId,
    authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1_700_000_000_000,
    title: "Harbor Lights",
    language: "en",
    rating: "general" as const,
    media: [
      {
        role: "audio" as const,
        uri: audioPin.uri,
        sha256: audioPin.sha256,
        byteLength: audioPin.byteLength,
        mediaType: "audio/mpeg" as const,
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: false,
      evidenceSha256: h("evidence"),
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: { status: "absent" as const, reason: "deferred_for_launch" as const },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: recognitionProfile.namespace,
      profileSha256: recognitionProfile.sha256,
      intentSha256: intentSha,
      reservationId: reservation,
      recordingId: h("recording"),
    },
  };
  const postBytes = new TextEncoder().encode(canonical(post));
  const manifestPin = await preparePin(postBytes, "application/json");
  const ipfsDocs = new Map<string, Uint8Array>([
    [audioPin.uri.slice(7), audioBytes],
    [manifestPin.uri.slice(7), postBytes],
  ]);
  const rawTx = await publisherAcct.signTransaction({
    chainId: 6343,
    type: "legacy",
    nonce: 1,
    gas: 300000n,
    gasPrice: 1000000n,
    to: activeConfig.postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        post.communityId,
        post.postId,
        0n,
        1n,
        post.authorId,
        0,
        manifestPin.sha256,
        manifestPin.uri,
      ],
    }),
  });
  await chain.client.sendRawTransaction({ serializedTransaction: rawTx });
  chain.mine();

  await runtime.db.batch([
    runtime.db
      .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
      .bind("catalog_author", publicId(), 1),
    runtime.db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        "sub_1",
        "catalog_author",
        post.authorId,
        post.postId,
        "idem_1",
        h("req_1"),
        "{}",
        addr(91),
        "{}",
        audioPin.sha256,
        audioPin.byteLength,
        "songs/sub_1.mp3",
        "sealed",
        1,
        1,
      ),
    runtime.db
      .prepare(
        `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .bind(
        "job_1",
        "sub_1",
        h("input_1"),
        JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
        "published",
        1,
        1,
        1,
      ),
    runtime.db
      .prepare(
        `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json) VALUES(?,?,?,?,?,?)`,
      )
      .bind(
        "job_1",
        JSON.stringify({ communityId }),
        intentSha,
        reservation,
        "complete",
        "{}",
      ),
  ]);

  const songKey = songKeyOf({
    chainId: 6343,
    posts: activeConfig.postsContract,
    communityId,
    postId: post.postId,
  });
  const reads = {
    client: chain.client,
    profile: chain.profile,
    transport: async (request: Request) => {
      const cid = new URL(request.url).pathname.split("/").at(-1)!;
      const bytes = ipfsDocs.get(cid);
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response("missing", { status: 404 });
    },
    configurationHistory: async () => [activeConfig],
  };

  const consentText = "Private practice and operator review terms.";
  const reviewerDisclosureText =
    "Your verdict is permanent and may be recorded publicly against the dancer’s wallet.";
  const reviewerConsentVersion = "operator-disclosure-v2";
  const policy: DancePrivatePolicyV2 = {
    version: "pirate.dance-private-policy/2",
    configurationRevision: 1,
    rulesEpoch: 0,
    mediaEpoch: 0,
    captureTtlMs: 600_000,
    consent: {
      version: "private-review-v2",
      termsHash: hashText(consentText),
      publicityPolicyHash: h("publicity-policy"),
      text: consentText,
      admission: "admitted",
    },
    ...(reviewerConsentAdmission === "none"
      ? {}
      : {
          reviewerConsent: {
            version: reviewerConsentVersion,
            publicityPolicyHash: h("publicity-policy"),
            termsHash: hashText(reviewerDisclosureText),
            text: reviewerDisclosureText,
            admission: reviewerConsentAdmission,
          },
        }),
    rulesDocument: "private-rules-v2",
    rubricText: "Stay on rhythm for the 7-second interval.",
    mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
  };

  await publicSongViews(runtime.db, activeConfig, reads);
  await preparePrivateDanceState({
    db: runtime.db,
    config: activeConfig,
    policy,
    policyHash: hashJson(policy),
    current: () => {},
  });

  const v2SourceBundle = createLocalDancePublicationSourceV2({
    communityId,
    directory: activeConfig.directory as Address,
    posts: activeConfig.postsContract as Address,
    deploymentBlock: 10n,
  });

  let clockMs = Date.now();
  const offerOpensAt = clockMs - 60_000;
  const offerCutoffAt = clockMs + 14 * 86_400_000;
  const offerProgramId = "prog_dance_v2_test";
  const offerInput: RewardOfferInput = {
    offerId: "offer_dance_v2_shared",
    drawingId: "42",
    songKey,
    opensAt: offerOpensAt,
    cutoffAt: offerCutoffAt,
    purchaseHash: h("offer-purchase-hash"),
    ticketIds: ["ticket-100"],
    resultSources: [v2SourceBundle.source.sourceHash],
  };
  const offerInputHash = hashJson(offerInput);

  if (withOffer) {
    await runtime.db
      .prepare("INSERT INTO reward_programs(program_id,profile_hash,revision) VALUES(?,?,1)")
      .bind(offerProgramId, h("reward-profile"))
      .run();
    await runtime.db
      .prepare(
        `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
         VALUES(?,?,?,?,?,?,?,?,?,?,'open')`,
      )
      .bind(
        offerProgramId,
        offerInput.offerId,
        offerInput.drawingId,
        offerInput.songKey,
        offerInput.opensAt,
        offerInput.cutoffAt,
        offerInput.purchaseHash,
        JSON.stringify(offerInput.ticketIds),
        offerInputHash,
        JSON.stringify({
          mode: "simulated",
          resultSources: offerInput.resultSources,
        }),
      )
      .run();
  }

  const probeReceipt = canonical({
    schema: "pirate.audio-probe/1",
    audioSha256: audioPin.sha256,
    samples: 7 * 48_000,
    sampleRate: 48_000,
  });
  const probeEvidenceSha256 = hashText(probeReceipt);
  await runtime.db.batch([
    runtime.db
      .prepare("INSERT INTO dance_host_song_keys(community_id,song_key,post_id) VALUES(?,?,?)")
      .bind(communityId, songKey, post.postId),
    runtime.db
      .prepare(
        "INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes) VALUES(?,?,?,?,?)",
      )
      .bind(communityId, audioPin.sha256, probeEvidenceSha256, 7 * 48_000, probeReceipt),
    runtime.db
      .prepare(
        "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,'',?,1,?)",
      )
      .bind(
        communityId,
        songKey,
        withOffer ? offerInput.offerId : "",
        canonical({
          version: "pirate.dance-selected-song/1",
          postId: post.postId,
          songRevision: 1,
          manifestSha256: manifestPin.sha256,
          audioSha256: audioPin.sha256,
          songDurationSamples: 7 * 48_000,
          probeEvidenceSha256,
          startSample: 0,
          durationSamples: 7 * 48_000,
          reference: null,
          offerProgramId: withOffer ? offerProgramId : null,
          offer: withOffer
            ? {
                offerId: offerInput.offerId,
                offerIdCommitment: danceOfferId(v2SourceBundle.source.domain, offerInput.offerId),
                inputHash: offerInputHash,
                sourceHash: v2SourceBundle.source.sourceHash,
                opensAtMs: offerOpensAt,
                cutoffAtMs: offerCutoffAt,
              }
            : null,
        }),
      ),
  ]);

  const verdictPublisher = createLocalSimulatedVerdictPublisher({
    source: v2SourceBundle.source,
    sourcePin: v2SourceBundle.sourcePin,
    runtimeCode: v2SourceBundle.runtimeCode,
    songPostIdForKey: (key) => (key === songKey ? post.postId : null),
    baseTimestampSeconds: BigInt(Math.floor(offerOpensAt / 1000)),
  });

  const deniedPublicAccounts = new Set<string>();
  const jobs: PrivateMediaJob[] = [];
  const song = createDancePublishedSongProjection({
    db: runtime.db,
    config: activeConfig,
    reads,
    currentConfiguration: async () => structuredClone(activeConfig),
  });
  const songByPostId = createDancePublishedSongFactsByPostId({
    db: runtime.db,
    config: activeConfig,
    reads,
    currentConfiguration: async () => structuredClone(activeConfig),
  });
  let dance!: ReturnType<typeof createPrivatePracticeDance>;
  const renderer = {
    fetch: async (url: string | Request, init?: RequestInit) =>
      communityMediaRender(
        new Request(url, { ...init, duplex: "half" } as RequestInit),
        {
          render: async (source, media) => ({
            bytes: source,
            facts: {
              sha256: await sha256(source),
              bytes: source.byteLength,
              durationMs: media.durationSamples / 48,
              width: 320,
              height: 240,
              videoCodec: "h264",
              audioCodec: "aac",
            },
          }),
        },
        {
          authorize: async () => true,
          current: async (_community, id) => dance.media.ports.repository.get(id),
          song: async (_community, key, revision) => dance.media.ports.song(key, revision),
          now: () => clockMs,
        },
      ),
  } as Pick<Fetcher, "fetch">;

  const wrappedBucket: R2Bucket = new Proxy(runtime.media, {
    get(target, prop, receiver) {
      if (prop === "put") {
        return async (
          key: string,
          value: Parameters<R2Bucket["put"]>[1],
          putOpts?: Parameters<R2Bucket["put"]>[2],
        ) => {
          const defaultPut = () => target.put(key, value, putOpts);
          if (hooks.onBucketPut) return hooks.onBucketPut(key, defaultPut);
          return defaultPut();
        };
      }
      if (prop === "get") {
        return async (key: string, getOpts?: Parameters<R2Bucket["get"]>[1]) => {
          const defaultGet = () => target.get(key, getOpts);
          if (hooks.onBucketGet) return hooks.onBucketGet(key, defaultGet);
          return defaultGet();
        };
      }
      if (prop === "delete") {
        return async (key: string | string[]) => {
          const defaultDelete = () => target.delete(key);
          if (hooks.onBucketDelete) {
            return hooks.onBucketDelete(key, defaultDelete);
          }
          return defaultDelete();
        };
      }
      if (prop === "list") {
        return async (listOpts?: R2ListOptions) => {
          const defaultList = () => target.list(listOpts);
          if (hooks.onBucketList) {
            return hooks.onBucketList(listOpts, defaultList);
          }
          return defaultList();
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const statementSql = new WeakMap<object, string>();
  const rawStatement = new WeakMap<object, D1PreparedStatement>();
  const wrappedDb: D1Database =
    hooks.onBeforeDbBatch ||
    hooks.onAfterReleaseRowSelect ||
    hooks.onBeforeReleaseSnapshotSelect
      ? new Proxy(runtime.db, {
          get(target, prop, receiver) {
            if (prop === "prepare") {
              return (sql: string) => {
                const stmt = target.prepare(sql);
                const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement => {
                  const proxy = new Proxy(s, {
                    get(st, sp, srec) {
                      if (sp === "bind") {
                        return (...vals: unknown[]) => wrapStmt(st.bind(...vals));
                      }
                      if (
                        sp === "first" &&
                        (hooks.onAfterReleaseRowSelect ||
                          hooks.onBeforeReleaseSnapshotSelect) &&
                        sql.includes("dance_private_video_releases")
                      ) {
                        return async (...args: unknown[]) => {
                          if (hooks.onBeforeReleaseSnapshotSelect) {
                            await hooks.onBeforeReleaseSnapshotSelect(sql);
                          }
                          const result = await (
                            st.first as (...a: unknown[]) => Promise<unknown>
                          )(...args);
                          if (hooks.onAfterReleaseRowSelect) {
                            await hooks.onAfterReleaseRowSelect(sql);
                          }
                          return result;
                        };
                      }
                      const sv = Reflect.get(st, sp, srec);
                      return typeof sv === "function" ? sv.bind(st) : sv;
                    },
                  });
                  statementSql.set(proxy as unknown as object, sql);
                  rawStatement.set(proxy as unknown as object, s);
                  return proxy;
                };
                return wrapStmt(stmt);
              };
            }
            if (prop === "batch" && hooks.onBeforeDbBatch) {
              return async (stmts: D1PreparedStatement[]) => {
                const sqls = stmts.map(
                  (s) => statementSql.get(s as unknown as object) ?? "",
                );
                await hooks.onBeforeDbBatch!(sqls);
                return target.batch(
                  stmts.map((s) => rawStatement.get(s as unknown as object) ?? s),
                );
              };
            }
            if (prop === "batch") {
              return (stmts: D1PreparedStatement[]) =>
                target.batch(
                  stmts.map((s) => rawStatement.get(s as unknown as object) ?? s),
                );
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        })
      : runtime.db;

  function buildRuntime() {
    return createPrivatePracticeDance({
      db: wrappedDb,
      bucket: wrappedBucket,
      config: activeConfig,
      reads,
      policy,
      renderer,
      currentConfiguration: async () => structuredClone(activeConfig),
      publicPosting: async (actor) => {
        if (hooks.onPublicPosting) {
          const override = await hooks.onPublicPosting(actor.accountId);
          if (override !== null) return override;
        }
        return deniedPublicAccounts.has(actor.accountId)
          ? { allowed: false, reason: "media_public_posting_not_permitted" }
          : { allowed: true, reason: "test_posting_allowed" };
      },
      enqueue: async (job) => {
        jobs.push(job);
      },
      now: () => clockMs,
      ...(withPublisher
        ? { verdictPublisher, allowLocalSimulatedVerdictPublisher: true }
        : {}),
    });
  }
  dance = buildRuntime();

  async function drainJobs() {
    while (jobs.length > 0) {
      const job = jobs.shift()!;
      await dance.process(job);
    }
  }

  const context = { communityId, origin };
  const signIn = async (acct: typeof dancerAAcct) => {
    const challenge = await loginChallenge(runtime.db, context, acct.address);
    const sig = await acct.signMessage({ message: challenge.message });
    const session = await loginVerify(
      runtime.db,
      context,
      challenge.id,
      sig,
      verifyLoginOffline,
    );
    const row = await runtime.db
      .prepare(
        `SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND lower(subject)=lower(?) LIMIT 1`,
      )
      .bind(acct.address)
      .first<{ account_id: string }>();
    assert.ok(row, "expected bound account_id");
    const cookieHeader = session.cookie.split(";")[0]!;
    return {
      accountId: row.account_id,
      wallet: acct.address,
      cookieHeader,
      csrf: session.csrf,
    };
  };

  async function apiCall(
    path: string,
    opts: {
      method?: string;
      user?: Awaited<ReturnType<typeof signIn>> | null;
      body?: BodyInit | null;
      contentType?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = opts.method ?? "GET";
    const reqHeaders = new Headers(opts.headers ?? {});
    if (opts.user) {
      reqHeaders.set("cookie", opts.user.cookieHeader);
      if (!reqHeaders.has("x-dance-account"))
        reqHeaders.set("x-dance-account", opts.user.accountId);
      if (method !== "GET" && method !== "HEAD") {
        reqHeaders.set("origin", origin);
        reqHeaders.set("x-csrf-token", opts.user.csrf);
      }
    }
    if (opts.contentType) reqHeaders.set("content-type", opts.contentType);
    try {
      const res = await dance.fetch(
        new Request(`${origin}${path}`, {
          method,
          headers: reqHeaders,
          body: opts.body ?? null,
        }),
        context,
        new Headers(),
      );
      assert.ok(res, `expected response for ${method} ${path}`);
      return res;
    } catch (error) {
      if (error instanceof CommunityError)
        return Response.json({ error: error.code }, { status: error.status });
      throw error;
    }
  }

  const operator = await signIn(controllerAcct);
  const member1 = await signIn(member1Acct);
  const dancerA = await signIn(dancerAAcct);
  const dancerB = await signIn(dancerBAcct);
  const dancerC = await signIn(dancerCAcct);
  const dancerD = await signIn(dancerDAcct);

  let seq = 0;
  async function recordAndSubmit(
    user: Awaited<ReturnType<typeof signIn>>,
    opts: { showPubliclyIfPassed: boolean; delayBeforeSubmitMs?: number; informed?: boolean },
  ) {
    seq++;
    const catRes = await apiCall(`/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`, {
      user,
    });
    assert.equal(catRes.status, 200);
    const cat = (await catRes.json()) as {
      choices: Array<{
        communityId: string;
        songKey: string;
        songRevision: number;
        audioSha256: string;
        reference: { id: string; revision: number } | null;
        offerId: string | null;
      }>;
      consent: { version: string; termsHash: string; publicityPolicyHash: string };
    };
    assert.equal(cat.choices.length, 1);
    const target = cat.choices[0]!;

    const capRes = await apiCall("/api/dance/captures", {
      method: "POST",
      user,
      contentType: "application/json",
      body: JSON.stringify({
        version: "pirate.dance-capture-request/2",
        commandId: `cmd-cap-${seq}`,
        target: {
          communityId: target.communityId,
          songKey: target.songKey,
          songRevision: target.songRevision,
          audioSha256: target.audioSha256,
          reference: target.reference,
          offerId: target.offerId,
        },
        publication: { kind: "private" },
        consent: {
          accepted: true,
          version: cat.consent.version,
          termsHash: cat.consent.termsHash,
          publicityPolicyHash: cat.consent.publicityPolicyHash,
        },
      }),
    });
    assert.equal(capRes.status, 200);
    const capture = (await capRes.json()) as PrivateCaptureV2;

    const takeBytes = new Uint8Array(1536).fill(10 + seq);
    const takeSha = await sha256(takeBytes);
    const mediaRes = await apiCall("/api/media", {
      method: "POST",
      user,
      contentType: "application/json",
      headers: {
        "x-dance-capture-id": capture.captureId,
        "x-dance-capture-hash": capture.captureHash,
      },
      body: JSON.stringify({
        requestId: `req-take-${seq}`,
        purpose: "private-review",
        publicConsent: false,
        songKey,
        songRevision: 1,
        recordingSha256: takeSha,
        bytes: takeBytes.byteLength,
        startSample: capture.startSample,
        durationSamples: capture.durationSamples,
      }),
    });
    assert.equal(mediaRes.status, 201, await mediaRes.clone().text());
    const takeMedia = (await mediaRes.json()) as { id: string };
    const upTake = await apiCall(`/api/media/${takeMedia.id}/upload`, {
      method: "PUT",
      user,
      body: takeBytes,
    });
    assert.equal(upTake.status, 200);
    await drainJobs();

    const sealedRecord = await dance.media.ports.repository.get(takeMedia.id);
    assert.equal(typeof sealedRecord.sealedAt, "number");
    const sealedAtMs = sealedRecord.sealedAt!;

    if (opts.delayBeforeSubmitMs) clockMs += opts.delayBeforeSubmitMs;

    const submitRes = await apiCall("/api/dance/reviews", {
      method: "POST",
      user,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: `cmd-sub-${seq}`,
        captureId: capture.captureId,
        mediaId: takeMedia.id,
        recordingSha256: `0x${takeSha}`,
        showPubliclyIfPassed: opts.showPubliclyIfPassed,
        ...(opts.informed ? {publicationConsent:"pirate.public-video/1"} : {}),
      }),
    });
    assert.equal(submitRes.status, 200, `submit failed: ${await submitRes.clone().text()}`);
    const receipt = (await submitRes.json()) as DanceReceipt;
    return { capture, mediaId: takeMedia.id, mp4Bytes: takeBytes, sealedAtMs, receipt, target };
  }

  return {
    db: runtime.db,
    bucket: runtime.media,
    origin,
    songKey,
    songPostId: post.postId,
    operator,
    member1,
    dancerA,
    dancerB,
    dancerC,
    dancerD,
    deniedPublicAccounts,
    offerInput,
    offerInputHash,
    offerCutoffAt,
    v2Source: v2SourceBundle.source,
    publisher: verdictPublisher,
    reviewerConsentVersion,
    expectedDisclosure: {
      version: reviewerConsentVersion,
      text: reviewerDisclosureText,
    },
    reads,
    async reconcilePendingRelease(reviewId: string) {
      const req = new Request(`${origin}/api/dance/queue`, {
        headers: {
          cookie: operator.cookieHeader,
          "x-dance-account": operator.accountId,
        },
      });
      const session = await DancePrivateRequestSession.open(
        req,
        runtime.db,
        context,
      );
      const svc = new DancePrivateReviewService({
        db: wrappedDb,
        session,
        catalogue: dance.privateV2!,
        media: dance.media,
        source3: dance.source3!,
        communityId,
        now: () => clockMs,
        verdictPublisher: withPublisher ? verdictPublisher : undefined,
      });
      await svc.reconcilePendingRelease(reviewId);
    },
    currentConfig: () => activeConfig,
    rotateController: async (newController: Address) => {
      activeConfig = makeConfig(activeConfig.configurationRevision + 1, newController);
      await insertConfig(activeConfig);
    },
    restartRuntime: () => {
      dance = buildRuntime();
    },
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    nowMs: () => clockMs,
    getDance: () => dance,
    apiCall,
    context,
    recordAndSubmit,
  };
}

test("verdict comparison under one shared offer: public-off pass, eligible public-on pass, ineligible public-on pass, fail, restart readback, and equal rewardDanceV2Reader eligibility", async (t) => {
  const f = await setupFixture(t, { withPublisher: true, withOffer: true });
  // Dancer C lacks ordinary public posting permission (pass must still settle & qualify, no video posted).
  f.deniedPublicAccounts.add(f.dancerC.accountId);

  // 1. Submit all four takes within the valid pre-Submit window (delayed +5m for A),
  // then advance clock +20h past capture.expiresAtMs to prove submitted reviews
  // stay open until their 7-day seal-based deadline.
  const takeB = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  const takeC = await f.recordAndSubmit(f.dancerC, { showPubliclyIfPassed: true });
  const takeD = await f.recordAndSubmit(f.dancerD, { showPubliclyIfPassed: true });
  const takeA = await f.recordAndSubmit(f.dancerA, {
    showPubliclyIfPassed: false,
    delayBeforeSubmitMs: 5 * 60_000,
  });
  f.advanceMs(20 * 3_600_000);

  // Operator queue & detail are strictly blind and omit in-flow reviewDisclosure; private playback succeeds for public-off.
  const queueRes = await f.apiCall("/api/dance/queue", { user: f.operator });
  assert.equal(queueRes.status, 200);
  const queueRaw = await queueRes.text();
  assertBlindJson(
    "GET /api/dance/queue",
    queueRaw,
    [f.dancerA.wallet, f.dancerB.wallet, f.dancerC.wallet, f.dancerD.wallet],
    [f.dancerA.accountId, f.dancerB.accountId, f.dancerC.accountId, f.dancerD.accountId],
  );
  const queue = JSON.parse(queueRaw) as DanceOperatorQueue;
  assert.equal(queue.items.length, 4);
  assert.equal(queue.reviewDisclosure, undefined);
  const queueItemA = queue.items.find((x) => x.reviewId === takeA.capture.captureId);
  assert.ok(queueItemA);
  assert.equal(queueItemA.reviewDeadlineMs, takeA.sealedAtMs + REVIEW_WINDOW_MS);

  const detailRes = await f.apiCall(`/api/dance/queue/${takeA.capture.captureId}`, {
    user: f.operator,
  });
  assert.equal(detailRes.status, 200);
  const detailRaw = await detailRes.text();
  assertBlindJson(
    "GET /api/dance/queue/:id",
    detailRaw,
    [f.dancerA.wallet],
    [f.dancerA.accountId],
  );
  const detail = JSON.parse(detailRaw) as DanceOperatorReview;
  assert.equal(detail.revision, 1);
  assert.equal(detail.reviewDisclosure, undefined);

  const playRes = await f.apiCall(`/api/media/${takeA.mediaId}/playback`, {
    user: f.operator,
  });
  assert.equal(playRes.status, 200);

  // Notifications: nothing while a dance waits, then each dancer's own verdict.
  const notices = async (user: typeof f.dancerA | null) => {
    const response = await communityNotificationsApi(
      new Request(`${f.context.origin}/api/notifications`, {
        headers: user ? { cookie: user.cookieHeader } : {},
      }),
      { db: f.db, context: f.context, rewards: null, dance: true, now: f.nowMs },
    );
    return ((await response.json()) as CommunityNotifications).items;
  };
  assert.deepEqual(await notices(f.dancerA), []);
  // Work of the site that keeps failing is told to its controller alone.
  for (const [user, told] of [[f.operator, 1], [f.dancerA, 0]] as const) {
    const response = await communityNotificationsApi(
      new Request(`${f.context.origin}/api/notifications`, { headers: { cookie: user.cookieHeader } }),
      { db: f.db, context: f.context, rewards: null, dance: false, now: f.nowMs,
        failing: () => [{ job: "drawing", since: 5 }], controller: async () => f.operator.wallet },
    );
    const { items } = (await response.json()) as CommunityNotifications;
    assert.deepEqual(items, told ? [{ kind: "site_job_failing", id: "drawing:5", at: 5, job: "drawing" }] : []);
  }

  // Dances that wait are told to the controller alone, and once more when the first is about to expire.
  const waiting = async (user: typeof f.dancerA, now: number) => {
    const response = await communityNotificationsApi(
      new Request(`${f.context.origin}/api/notifications`, { headers: { cookie: user.cookieHeader } }),
      { db: f.db, context: f.context, rewards: null, dance: true, now: () => now, controller: async () => f.operator.wallet },
    );
    return ((await response.json()) as CommunityNotifications).items.flatMap((item) => (item.kind === "dances_waiting" ? [item] : []));
  };
  const ends = queue.items.map((item) => item.reviewDeadlineMs), firstEndsAt = Math.min(...ends);
  assert.deepEqual(await waiting(f.dancerA, f.nowMs()), []);
  const [told] = await waiting(f.operator, f.nowMs());
  assert.deepEqual([told?.count, told?.firstEndsAt], [4, firstEndsAt]);
  const [again] = await waiting(f.operator, firstEndsAt - 60_000);
  assert.ok(Number(again?.id) > Number(told?.id));
  assert.deepEqual(await waiting(f.operator, Math.max(...ends)), []);

  // Operator commits Pass; verify blind receipt + idempotent retry + conflict guards.
  const passARes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-a",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(passARes.status, 200);
  const passARaw = await passARes.text();
  assertBlindJson(
    "POST /api/dance/reviews/:id/verdict",
    passARaw,
    [f.dancerA.wallet],
    [f.dancerA.accountId],
  );
  const passAReceipt = JSON.parse(passARaw) as DanceReceipt;
  assert.equal(passAReceipt.commandId, "cmd-verdict-a");
  assert.equal(passAReceipt.reviewId, takeA.capture.captureId);
  assert.equal(passAReceipt.revision, 2);

  // Audit evidence records the operator verdict under community Terms with no in-flow reviewerDisclosure.
  const intentRowA = await f.db
    .prepare("SELECT preimage_json FROM dance_decision_intents WHERE review_id=?")
    .bind(takeA.capture.captureId)
    .first<{ preimage_json: string }>();
  assert.ok(intentRowA);
  const intentPreimageA = JSON.parse(intentRowA.preimage_json) as {
    capture: { consent: { version: string } };
    reviewer: { consentVersion: string; consentAccepted: boolean; publicityPolicyHash: string };
    reviewerDisclosure?: { version: string; termsHash: string; publicityPolicyHash: string; acceptedAtMs: number };
  };
  assert.equal(intentPreimageA.reviewer.consentVersion, f.reviewerConsentVersion);
  assert.equal(intentPreimageA.reviewer.consentAccepted, true);
  assert.equal(intentPreimageA.reviewerDisclosure, undefined);

  // Exact retry recovers identical receipt without duplicating verdict or feed entry.
  const retryARes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-a",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(retryARes.status, 200);
  assert.deepEqual(await retryARes.json(), passAReceipt);

  // Same commandId with opposite verdict rejects with 409 idempotency conflict.
  const conflictARes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-a",
      revision: 1,
      verdict: "not_passed",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(conflictARes.status, 409);

  // Same commandId with a different consentVersion also rejects with 409 idempotency conflict.
  const conflictConsentRes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-a",
      revision: 1,
      verdict: "pass",
      consentVersion: "stale-operator-disclosure-v1",
    }),
  });
  assert.equal(conflictConsentRes.status, 409);

  // New commandId after verdict rejects with 409.
  const secondCmdRes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-a-2",
      revision: 2,
      verdict: "not_passed",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(secondCmdRes.status, 409);

  // After verdict, operator detail and private playback stop immediately.
  assert.equal(
    (await f.apiCall(`/api/dance/queue/${takeA.capture.captureId}`, { user: f.operator })).status,
    410,
  );
  assert.equal(
    (await f.apiCall(`/api/media/${takeA.mediaId}/playback`, { user: f.operator })).status,
    410,
  );

  // Dancer A sees settled Passed result with video kept private; public feed is empty.
  const revARes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, {
    user: f.dancerA,
  });
  assert.equal(revARes.status, 200);
  const revA = (await revARes.json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revA.state, "canonical");
  assert.equal(revA.canonical?.verdict, "pass");
  assert.equal(revA.canonical?.finality, "safe");
  assert.equal(revA.publicationChoice?.showPubliclyIfPassed, false);
  assert.equal(revA.publicationChoice?.closed, true);
  assert.equal(revA.publicationChoice?.releaseState, "private_kept");
  assert.equal(revA.publicationChoice?.releasedMediaId, null);

  assert.deepEqual(
    (await f.getDance().media.feed()).items,
    [],
    "public-off pass must not release a public feed video",
  );

  // 2. Eligible Public-on Pass (Dancer B) -> separate ordinary video Post released
  const passBRes = await f.apiCall(`/api/dance/reviews/${takeB.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-b",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(passBRes.status, 200);

  const revB = (await (
    await f.apiCall(`/api/dance/reviews/${takeB.capture.captureId}`, { user: f.dancerB })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revB.state, "canonical");
  assert.equal(revB.canonical?.verdict, "pass");
  assert.equal(revB.publicationChoice?.releaseState, "released");
  assert.ok(revB.publicationChoice?.releasedMediaId);
  const releasedMediaId = revB.publicationChoice!.releasedMediaId!;
  assert.notEqual(releasedMediaId, takeB.mediaId, "released Post must be a separate media record");

  // Retry verdict for B must NOT create a duplicate public video Post.
  const retryBRes = await f.apiCall(`/api/dance/reviews/${takeB.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-b",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(retryBRes.status, 200);

  const feedAfterB = await f.getDance().media.feed();
  assert.equal(feedAfterB.items.length, 1);
  assert.equal(feedAfterB.items[0]!.id, releasedMediaId);
  assert.equal("verdict" in (feedAfterB.items[0] as unknown as Record<string, unknown>), false);
  // Signed-out playback of the released public video succeeds.
  assert.equal(
    (await f.apiCall(`/api/media/${releasedMediaId}/playback`, { user: null })).status,
    200,
  );
  // Released participant video must NOT enter the Dance routine catalogue!
  const catAfterB = (await (
    await f.apiCall(`/api/dance/catalogue?songKey=${encodeURIComponent(f.songKey)}`, {
      user: f.dancerA,
    })
  ).json()) as { choices: unknown[] };
  assert.equal(catAfterB.choices.length, 1, "participant take must stay out of routine catalogue");

  // Deleting the private recording does NOT delete the independently owned released Post.
  await f.getDance().media.withdraw(takeB.mediaId, { accountId: f.dancerB.accountId });
  assert.equal(
    (await f.apiCall(`/api/media/${releasedMediaId}/playback`, { user: null })).status,
    200,
  );

  // 3. Ineligible Public-on Pass (Dancer C lacks public posting permission) -> pass settles, NO video posted!
  const passCRes = await f.apiCall(`/api/dance/reviews/${takeC.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-c",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(passCRes.status, 200);
  const revC = (await (
    await f.apiCall(`/api/dance/reviews/${takeC.capture.captureId}`, { user: f.dancerC })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revC.state, "canonical");
  assert.equal(revC.canonical?.verdict, "pass");
  assert.equal(revC.publicationChoice?.releaseState, "not_permitted");
  assert.equal(revC.publicationChoice?.releasedMediaId, null);

  // 4. Fail with switch ON (Dancer D) -> Not passed, NO video posted!
  const failDRes = await f.apiCall(`/api/dance/reviews/${takeD.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-verdict-d",
      revision: 1,
      verdict: "not_passed",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(failDRes.status, 200);
  const revD = (await (
    await f.apiCall(`/api/dance/reviews/${takeD.capture.captureId}`, { user: f.dancerD })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revD.state, "canonical");
  assert.equal(revD.canonical?.verdict, "not_passed");
  assert.equal(revD.publicationChoice?.releaseState, "not_applicable");
  assert.equal(revD.publicationChoice?.releasedMediaId, null);

  // Public feed still has ONLY Dancer B's eligible public-on pass.
  assert.deepEqual(
    (await f.getDance().media.feed()).items.map((x) => x.id),
    [releasedMediaId],
  );

  // 5. FULL RUNTIME RESTART -> Signed-out public wallet-linked readback + private result durability
  f.restartRuntime();

  for (const [dancer, take, verdict] of [
    [f.dancerA, takeA, "pass"],
    [f.dancerD, takeD, "not_passed"],
  ] as const) {
    const review = (await (
      await f.apiCall(`/api/dance/reviews/${take.capture.captureId}`, { user: dancer })
    ).json()) as DanceReview<PrivateCaptureV2>;
    assert.deepEqual(await notices(dancer), [
      {
        kind: "dance_reviewed",
        id: take.capture.captureId,
        at: Number(review.canonical!.committedAtSeconds) * 1000,
        verdict,
      },
    ]);
  }
  assert.deepEqual(await notices(f.operator), []);
  await assert.rejects(notices(null), { code: "session_required" });

  const publicRes = await f.apiCall("/api/public/dance/verdicts", { user: null });
  assert.equal(publicRes.status, 200);
  const publicRaw = await publicRes.text();
  for (const a of [
    f.dancerA.accountId,
    f.dancerB.accountId,
    f.dancerC.accountId,
    f.dancerD.accountId,
    takeA.mediaId,
    takeB.mediaId,
    takeC.mediaId,
    takeD.mediaId,
  ]) {
    assert.equal(publicRaw.includes(a), false, `public verdicts must omit ${a}`);
  }
  assert.equal(publicRaw.toLowerCase().includes("showpubliclyifpassed"), false);

  const publicPage = JSON.parse(publicRaw) as DancePublicVerdictsPage;
  assert.equal(publicPage.version, "pirate.dance-public-verdicts/1");
  assert.equal(publicPage.items.length, 4);
  const byReview = new Map(publicPage.items.map((item) => [item.reviewId, item]));
  assert.equal(byReview.get(takeA.capture.captureId)?.verdict, "pass");
  assert.equal(byReview.get(takeA.capture.captureId)?.wallet, f.dancerA.wallet.toLowerCase());
  assert.equal(byReview.get(takeB.capture.captureId)?.verdict, "pass");
  assert.equal(byReview.get(takeB.capture.captureId)?.wallet, f.dancerB.wallet.toLowerCase());
  assert.equal(byReview.get(takeC.capture.captureId)?.verdict, "pass");
  assert.equal(byReview.get(takeC.capture.captureId)?.wallet, f.dancerC.wallet.toLowerCase());
  assert.equal(byReview.get(takeD.capture.captureId)?.verdict, "not_passed");
  assert.equal(byReview.get(takeD.capture.captureId)?.wallet, f.dancerD.wallet.toLowerCase());
  assert.equal(byReview.get(takeA.capture.captureId)?.publicationMode, "local-simulated-chain/1");

  // Published verdicts stay readable when the saved policy is not this one.
  const savedPolicy = await f.db
    .prepare("SELECT body_json FROM dance_host_context")
    .first<string>("body_json");
  assert.ok(savedPolicy);
  const savePolicy = (body: string) =>
    f.db.prepare("UPDATE dance_host_context SET revision=revision+1,body_json=?").bind(body).run();
  await savePolicy(JSON.stringify({ ...JSON.parse(savedPolicy), rubricText: "Another rubric." }));
  const otherPolicyRes = await f.apiCall("/api/public/dance/verdicts", { user: null });
  assert.equal(otherPolicyRes.status, 200);
  assert.deepEqual(await otherPolicyRes.json(), publicPage);
  const refusedCatalogue = await f.apiCall(
    `/api/dance/catalogue?songKey=${encodeURIComponent(f.songKey)}`,
    { user: f.dancerA },
  );
  assert.equal(refusedCatalogue.status, 409);
  assert.deepEqual(await refusedCatalogue.json(), { error: "dance_private_policy_changed" });
  await savePolicy(savedPolicy);

  // Wallet filter query works signed-out after restart.
  const filteredRes = await f.apiCall(
    `/api/public/dance/verdicts?wallet=${encodeURIComponent(f.dancerA.wallet)}`,
    { user: null },
  );
  assert.equal(filteredRes.status, 200);
  const filteredPage = (await filteredRes.json()) as DancePublicVerdictsPage;
  assert.equal(filteredPage.items.length, 1);
  assert.equal(filteredPage.items[0]!.reviewId, takeA.capture.captureId);

  // Private dancer results survive restart and remain strictly account-private.
  assert.equal(
    (await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, { user: null })).status,
    401,
  );
  assert.equal(
    (await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, { user: f.operator })).status,
    403,
  );
  const afterRestartA = (await (
    await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, { user: f.dancerA })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(afterRestartA.state, "canonical");
  assert.equal(afterRestartA.canonical?.verdict, "pass");
  assert.equal(afterRestartA.publicationChoice?.releaseState, "private_kept");

  // Public song views omit verdicts completely.
  const songsJson = JSON.stringify(await publicSongViews(f.db, f.currentConfig(), f.reads));
  assert.equal(songsJson.toLowerCase().includes("verdict"), false);
  assert.equal(songsJson.toLowerCase().includes("not_passed"), false);

  // 6. REAL rewardDanceV2Reader EQUAL ELIGIBILITY UNDER THE SAME OFFER
  const sealed = f.publisher.sealCutoff(f.offerCutoffAt);
  const reader = rewardDanceV2Reader({
    source: f.v2Source,
    client: f.publisher.client,
    proofs: {
      retainedCapture: retainedPrivateV2Capture({
        db: f.db,
        source: f.v2Source,
        songPostIdForKey: (key) => (key === f.songKey ? f.songPostId : null),
      }),
      authenticateSong: async (song) =>
        song.postId.toLowerCase() === f.songPostId.toLowerCase() &&
        song.communityId.toLowerCase() === f.currentConfig().communityId.toLowerCase(),
    },
  });
  const policyEvidence = await reader.verifyAt(sealed.cutoff);
  assert.match(policyEvidence, /^0x[0-9a-f]{64}$/);
  const entries = await reader.read(
    f.offerInput,
    f.offerInputHash,
    sealed.fromBlock,
    sealed.cutoff,
  );
  // All three passes (public-off A, public-on B, posting-ineligible public-on C)
  // earn identical reward-reader qualification; fail D earns zero entries!
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e) => ({ accountId: e.accountId, wallet: e.wallet })),
    [
      { accountId: f.dancerA.accountId, wallet: f.dancerA.wallet.toLowerCase() },
      { accountId: f.dancerB.accountId, wallet: f.dancerB.wallet.toLowerCase() },
      { accountId: f.dancerC.accountId, wallet: f.dancerC.wallet.toLowerCase() },
    ],
  );
  assert.equal(
    entries.some((e) => e.accountId === f.dancerD.accountId),
    false,
    "failed verdict must not qualify for rewards",
  );
});

test("pending visibility choice updates, verdict/visibility races, authority revocation, seal deadline cutoff, and unconfigured publisher 503", async (t) => {
  // Verify unconfigured publisher fails closed with 503.
  const noPub = await setupFixture(t, { withPublisher: false, withOffer: false });
  const unpubTake = await noPub.recordAndSubmit(noPub.dancerA, { showPubliclyIfPassed: false });
  const unpubVerdict = await noPub.apiCall(
    `/api/dance/reviews/${unpubTake.capture.captureId}/verdict`,
    {
      method: "POST",
      user: noPub.operator,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "cmd-unpub",
        revision: 1,
        verdict: "pass",
        consentVersion: noPub.reviewerConsentVersion,
      }),
    },
  );
  assert.equal(unpubVerdict.status, 503);

  const f = await setupFixture(t, { withPublisher: true, withOffer: true });

  // 1. Race where dancer's pending visibility update wins (ON -> OFF), forcing stale verdict reload.
  const raceTake = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  const opSnap = (await (
    await f.apiCall(`/api/dance/queue/${raceTake.capture.captureId}`, { user: f.operator })
  ).json()) as DanceOperatorReview;
  assert.equal(opSnap.revision, 1);

  // Operator cannot edit dancer's visibility choice (403).
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/visibility`, {
        method: "POST",
        user: f.operator,
        contentType: "application/json",
        body: JSON.stringify({ commandId: "cmd-vis-op", revision: 1, showPubliclyIfPassed: false }),
      })
    ).status,
    403,
  );

  // Dancer flips ON -> OFF at revision 1 (bumps revision to 2, keeps initial receipt_json immutable).
  const visOffRes = await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/visibility`, {
    method: "POST",
    user: f.dancerA,
    contentType: "application/json",
    body: JSON.stringify({ commandId: "cmd-vis-1", revision: 1, showPubliclyIfPassed: false }),
  });
  assert.equal(visOffRes.status, 200);
  const visOffReceipt = (await visOffRes.json()) as DanceReceipt;
  assert.equal(visOffReceipt.revision, 2);

  // Idempotent replay of exact same visibility command returns identical receipt.
  const visReplayRes = await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/visibility`, {
    method: "POST",
    user: f.dancerA,
    contentType: "application/json",
    body: JSON.stringify({ commandId: "cmd-vis-1", revision: 1, showPubliclyIfPassed: false }),
  });
  assert.equal(visReplayRes.status, 200);
  assert.deepEqual(await visReplayRes.json(), visOffReceipt);

  // Initial Submit receipt stays immutable (true), while effective publicationChoice is now false @ rev 2.
  const afterVis = (await (
    await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}`, { user: f.dancerA })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(afterVis.receipt.showPubliclyIfPassed, true);
  assert.equal(afterVis.publicationChoice?.showPubliclyIfPassed, false);
  assert.equal(afterVis.publicationChoice?.revision, 2);

  // Stale operator verdict using revision 1 MUST fail with 409 dance_revision_conflict!
  const staleVerdict = await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-stale-v",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(staleVerdict.status, 409);

  // Operator reloads blind detail -> sees revision 2 -> commits Pass -> snapshots latest OFF choice!
  const freshSnap = (await (
    await f.apiCall(`/api/dance/queue/${raceTake.capture.captureId}`, { user: f.operator })
  ).json()) as DanceOperatorReview;
  assert.equal(freshSnap.revision, 2);
  const freshVerdict = await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-fresh-v",
      revision: 2,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(freshVerdict.status, 200);

  const settledRace = (await (
    await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}`, { user: f.dancerA })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(settledRace.publicationChoice?.showPubliclyIfPassed, false);
  assert.equal(settledRace.publicationChoice?.releaseState, "private_kept");
  assert.equal(settledRace.publicationChoice?.releasedMediaId, null);

  // 2. Visibility update AFTER verdict fails closed with 409 publication_choice_closed.
  const lateVisRes = await f.apiCall(`/api/dance/reviews/${raceTake.capture.captureId}/visibility`, {
    method: "POST",
    user: f.dancerA,
    contentType: "application/json",
    body: JSON.stringify({ commandId: "cmd-vis-late", revision: 3, showPubliclyIfPassed: true }),
  });
  assert.equal(lateVisRes.status, 409);
  assert.equal(((await lateVisRes.json()) as { error: string }).error, "publication_choice_closed");

  // 3. Off-to-on pending update wins before verdict -> eligible public video IS released on Pass!
  const offToOn = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: false });
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${offToOn.capture.captureId}/visibility`, {
        method: "POST",
        user: f.dancerB,
        contentType: "application/json",
        body: JSON.stringify({ commandId: "cmd-vis-b-on", revision: 1, showPubliclyIfPassed: true }),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${offToOn.capture.captureId}/verdict`, {
        method: "POST",
        user: f.operator,
        contentType: "application/json",
        body: JSON.stringify({
          commandId: "cmd-verdict-b-on",
          revision: 2,
          verdict: "pass",
          consentVersion: f.reviewerConsentVersion,
        }),
      })
    ).status,
    200,
  );
  const settledOffToOn = (await (
    await f.apiCall(`/api/dance/reviews/${offToOn.capture.captureId}`, { user: f.dancerB })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(settledOffToOn.publicationChoice?.showPubliclyIfPassed, true);
  assert.equal(settledOffToOn.publicationChoice?.releaseState, "released");
  assert.ok(settledOffToOn.publicationChoice?.releasedMediaId);

  // 4. Non-self, unrelated member, and signed-out verdict refusals.
  const selfTake = await f.recordAndSubmit(f.operator, { showPubliclyIfPassed: true });
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${selfTake.capture.captureId}/verdict`, {
        method: "POST",
        user: f.operator,
        contentType: "application/json",
        body: JSON.stringify({
          commandId: "cmd-self-v",
          revision: 1,
          verdict: "pass",
          consentVersion: f.reviewerConsentVersion,
        }),
      })
    ).status,
    403,
  );
  const authTake = await f.recordAndSubmit(f.dancerC, { showPubliclyIfPassed: true });
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${authTake.capture.captureId}/verdict`, {
        method: "POST",
        user: null,
        headers: { origin: f.origin },
        contentType: "application/json",
        body: JSON.stringify({
          commandId: "cmd-anon-v",
          revision: 1,
          verdict: "pass",
          consentVersion: f.reviewerConsentVersion,
        }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${authTake.capture.captureId}/verdict`, {
        method: "POST",
        user: f.member1,
        contentType: "application/json",
        body: JSON.stringify({
          commandId: "cmd-member-v",
          revision: 1,
          verdict: "pass",
          consentVersion: f.reviewerConsentVersion,
        }),
      })
    ).status,
    403,
  );

  // 5. Seal-based 7-day deadline cutoff denies both pending visibility edit and verdict.
  const expTake = await f.recordAndSubmit(f.dancerD, { showPubliclyIfPassed: true });
  const deltaToDeadline = expTake.sealedAtMs + REVIEW_WINDOW_MS - f.nowMs();
  f.advanceMs(Math.max(0, deltaToDeadline));
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${expTake.capture.captureId}/visibility`, {
        method: "POST",
        user: f.dancerD,
        contentType: "application/json",
        body: JSON.stringify({ commandId: "cmd-vis-exp", revision: 1, showPubliclyIfPassed: false }),
      })
    ).status,
    410,
  );
  assert.equal(
    (
      await f.apiCall(`/api/dance/reviews/${expTake.capture.captureId}/verdict`, {
        method: "POST",
        user: f.operator,
        contentType: "application/json",
        body: JSON.stringify({
          commandId: "cmd-verdict-exp",
          revision: 1,
          verdict: "pass",
          consentVersion: f.reviewerConsentVersion,
        }),
      })
    ).status,
    410,
  );

  // 6. Controller rotation revokes stale operator before verdict.
  await f.rotateController(f.member1.wallet);
  const rotatedRes = await f.apiCall(`/api/dance/reviews/${authTake.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rot-v",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.ok(
    rotatedRes.status === 409 || rotatedRes.status === 403,
    `expected 409 or 403 after controller rotation, got ${rotatedRes.status}`,
  );
});

test("operator disclosure consentVersion binding: missing, stale, and review_pending acceptance produce no intent", async (t) => {
  const f = await setupFixture(t, { withPublisher: true, withOffer: true });
  const take = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: false });

  // 1. Unexpected body fields still reject at the HTTP command boundary (400), zero intent/outbox/receipt.
  const extraFieldRes = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({ commandId: "cmd-extra-field", revision: 1, verdict: "pass", extra: true }),
  });
  assert.equal(extraFieldRes.status, 400);

  const intentCount = await f.db
    .prepare("SELECT count(*) AS n FROM dance_decision_intents WHERE review_id=?")
    .bind(take.capture.captureId)
    .first<{ n: number }>();
  const outboxCount = await f.db
    .prepare("SELECT count(*) AS n FROM dance_outbox WHERE subject_id=?")
    .bind(take.capture.captureId)
    .first<{ n: number }>();
  const receiptCount = await f.db
    .prepare("SELECT count(*) AS n FROM dance_receipts WHERE command_id='cmd-extra-field'")
    .first<{ n: number }>();
  assert.equal(intentCount?.n, 0, "rejected command must produce zero decision intents");
  assert.equal(outboxCount?.n, 0, "rejected command must produce zero outbox rows");
  assert.equal(receiptCount?.n, 0, "rejected command must produce zero receipts");

  // 2. Omitting consentVersion succeeds without any in-flow reviewer disclosure.
  const noDisclosure = await setupFixture(t, {
    withPublisher: true,
    withOffer: false,
    reviewerConsentAdmission: "none",
  });
  const noDisclosureTake = await noDisclosure.recordAndSubmit(noDisclosure.dancerA, {
    showPubliclyIfPassed: false,
  });
  const noDisclosureQueue = (await (
    await noDisclosure.apiCall("/api/dance/queue", { user: noDisclosure.operator })
  ).json()) as DanceOperatorQueue;
  assert.equal(noDisclosureQueue.reviewDisclosure, undefined);
  assert.equal(noDisclosureQueue.items[0]?.reviewDisclosure, undefined);

  const verdictNoConsentRes = await noDisclosure.apiCall(
    `/api/dance/reviews/${noDisclosureTake.capture.captureId}/verdict`,
    {
      method: "POST",
      user: noDisclosure.operator,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "cmd-no-inflow-disclosure",
        revision: 1,
        verdict: "pass",
      }),
    },
  );
  assert.equal(verdictNoConsentRes.status, 200);
});

test("reconcileVideoRelease resilience: transient errors stay resumable, crash/interruption cleans staged R2 objects, changed eligibility or source hold during copy blocks commit, and concurrent replay produces one public Post", async (t) => {
  let failNextPermissionFor: string | null = null;
  let failPutKey: string | null = null;
  let crashAfterPutOnceForReview: string | null = null;
  let capturedStagedKeys: string[] = [];
  let revokePostingMidCopyFor: string | null = null;
  let revokeSourceMediaMidCopyId: string | null = null;
  let concurrentBarrier: { count: number; resolve?: () => void; promise?: Promise<void> } | null = null;

  const hooks: ReleaseTestHooks = {
    onPublicPosting: async (actorId) => {
      if (failNextPermissionFor === actorId) {
        failNextPermissionFor = null;
        throw new Error("transient_permission_backend_unavailable");
      }
      return null;
    },
    onBucketPut: async (key, defaultPut) => {
      if (key.includes("/rendition/")) {
        capturedStagedKeys.push(key);
      }
      if (failPutKey === "NEXT_RENDITION" && key.includes("/rendition/")) {
        failPutKey = null;
        throw new Error("transient_r2_put_timeout");
      }
      const res = await defaultPut();
      if (crashAfterPutOnceForReview && key.includes("/rendition/")) {
        crashAfterPutOnceForReview = null;
        throw new Error("simulated_crash_after_r2_put");
      }
      if (revokePostingMidCopyFor && key.includes("/rendition/")) {
        const accountToRevoke = revokePostingMidCopyFor;
        revokePostingMidCopyFor = null;
        f.deniedPublicAccounts.add(accountToRevoke);
      }
      if (revokeSourceMediaMidCopyId && key.includes("/rendition/")) {
        const mediaToRevoke = revokeSourceMediaMidCopyId;
        revokeSourceMediaMidCopyId = null;
        await f.db
          .prepare(
            `UPDATE community_media
             SET state='revoked', revision=revision+1,
                 body=json_set(body,'$.state','revoked','$.revision',revision+1,'$.erasePending',json('true'))
             WHERE id=?`,
          )
          .bind(mediaToRevoke)
          .run();
      }
      if (concurrentBarrier && key.includes("/rendition/")) {
        concurrentBarrier.count++;
        if (concurrentBarrier.count === 1) {
          await Promise.race([
            concurrentBarrier.promise,
            new Promise((resolve) => setTimeout(resolve, 2000)),
          ]);
        } else {
          concurrentBarrier.resolve?.();
        }
      }
      return res;
    },
  };

  const f = await setupFixture(t, { withPublisher: true, withOffer: true, hooks });

  // 1. Transient permission error -> stays `pending` (NOT terminal `not_permitted`/`failed`) -> exact replay settles to ONE public Post.
  const takeA = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  failNextPermissionFor = f.dancerA.accountId;
  const transientPermRes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-a",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(transientPermRes.status, 503);

  // Verdict is already durably canonical, while release stays resumable `pending` with zero public posts.
  const revAPending = (await (
    await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, { user: f.dancerA })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revAPending.state, "canonical");
  assert.equal(revAPending.canonical?.verdict, "pass");
  assert.equal(revAPending.publicationChoice?.releaseState, "pending");
  assert.equal(revAPending.publicationChoice?.releasedMediaId, null);
  assert.equal((await f.getDance().media.feed()).items.length, 0);

  // Exact replay recovers and completes release to ONE public Post.
  const replayARes = await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-a",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(replayARes.status, 200);
  const revASettled = (await (
    await f.apiCall(`/api/dance/reviews/${takeA.capture.captureId}`, { user: f.dancerA })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revASettled.publicationChoice?.releaseState, "released");
  assert.ok(revASettled.publicationChoice?.releasedMediaId);
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerA.accountId)
        .first<{ n: number }>()
    )?.n,
    1,
  );

  // 2. Crash AFTER R2 bucket.put and BEFORE D1 commit -> replay cleans up orphaned staged R2 object and commits ONE public Post.
  const takeB = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  crashAfterPutOnceForReview = takeB.capture.captureId;
  const crashedRes = await f.apiCall(`/api/dance/reviews/${takeB.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-b",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(crashedRes.status, 503);
  assert.equal(capturedStagedKeys.length, 1);
  const orphanKeyB = capturedStagedKeys[0]!;
  assert.ok(await f.bucket.get(orphanKeyB), "staged R2 object exists after mid-flight crash");
  const pendingRowB = await f.db
    .prepare("SELECT release_state,attempt_count,released_media_id FROM dance_private_video_releases WHERE review_id=?")
    .bind(takeB.capture.captureId)
    .first<{ release_state: string; attempt_count: number; released_media_id: string | null }>();
  assert.equal(pendingRowB?.release_state, "pending");
  assert.equal(pendingRowB?.attempt_count, 1);
  assert.equal(pendingRowB?.released_media_id, null);

  // Replay cleans up orphanKeyB and commits one public Post with a fresh renditionKey.
  const replayBRes = await f.apiCall(`/api/dance/reviews/${takeB.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-b",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(replayBRes.status, 200);
  assert.equal(await f.bucket.get(orphanKeyB), null, "orphaned staged R2 object must be deleted on replay");
  const settledRowB = await f.db
    .prepare("SELECT release_state,staged_rendition_key,released_media_id FROM dance_private_video_releases WHERE review_id=?")
    .bind(takeB.capture.captureId)
    .first<{ release_state: string; staged_rendition_key: string | null; released_media_id: string | null }>();
  assert.equal(settledRowB?.release_state, "released");
  assert.equal(settledRowB?.staged_rendition_key, null);
  assert.ok(settledRowB?.released_media_id);
  const releasedMediaB = await f.getDance().media.ports.repository.get(settledRowB!.released_media_id!);
  assert.notEqual(releasedMediaB.renditionKey, orphanKeyB);
  assert.ok(await f.bucket.get(releasedMediaB.renditionKey!), "committed rendition object must exist in R2");

  // 3. Eligibility revoked DURING R2 copy -> blocks public Post insert, marks terminal `not_permitted`, deletes staged R2 object.
  const takeC = await f.recordAndSubmit(f.dancerC, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  revokePostingMidCopyFor = f.dancerC.accountId;
  const revokedMidCopyRes = await f.apiCall(`/api/dance/reviews/${takeC.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-c",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(revokedMidCopyRes.status, 200);
  assert.equal(capturedStagedKeys.length, 1);
  const cleanedKeyC = capturedStagedKeys[0]!;
  assert.equal(await f.bucket.get(cleanedKeyC), null, "staged R2 object must be deleted when eligibility changes during copy");
  const revC = (await (
    await f.apiCall(`/api/dance/reviews/${takeC.capture.captureId}`, { user: f.dancerC })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revC.publicationChoice?.releaseState, "not_permitted");
  assert.equal(revC.publicationChoice?.releasedMediaId, null);
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerC.accountId)
        .first<{ n: number }>()
    )?.n,
    0,
  );

  // 4. Private source revoked/erased DURING R2 copy -> source fence / post-copy recheck blocks commit, marks `not_permitted`, deletes staged R2 object.
  const takeD = await f.recordAndSubmit(f.dancerD, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  revokeSourceMediaMidCopyId = takeD.mediaId;
  const sourceRevokedRes = await f.apiCall(`/api/dance/reviews/${takeD.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-d",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(sourceRevokedRes.status, 200);
  assert.equal(capturedStagedKeys.length, 1);
  const cleanedKeyD = capturedStagedKeys[0]!;
  assert.equal(await f.bucket.get(cleanedKeyD), null, "staged R2 object must be deleted when source media is revoked during copy");
  const revD = (await (
    await f.apiCall(`/api/dance/reviews/${takeD.capture.captureId}`, { user: f.dancerD })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revD.publicationChoice?.releaseState, "not_permitted");
  assert.equal(revD.publicationChoice?.releasedMediaId, null);
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerD.accountId)
        .first<{ n: number }>()
    )?.n,
    0,
  );

  // 5. Concurrent reconcilePendingRelease race after transient R2 put error -> exactly ONE public Post, consistent outcome row, losing staged R2 object deleted!
  const takeE = await f.recordAndSubmit(f.member1, { showPubliclyIfPassed: true });
  failPutKey = "NEXT_RENDITION";
  const transientPutRes = await f.apiCall(`/api/dance/reviews/${takeE.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-rel-e",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(transientPutRes.status, 503);

  capturedStagedKeys = [];
  let releaseBarrier!: () => void;
  const barrierPromise = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  concurrentBarrier = { count: 0, resolve: releaseBarrier, promise: barrierPromise };
  const [r1, r2] = await Promise.allSettled([
    f.reconcilePendingRelease(takeE.capture.captureId),
    f.reconcilePendingRelease(takeE.capture.captureId),
  ]);
  concurrentBarrier = null;
  // At least one concurrent reconciler succeeded (and if the other raced on fence, replay settles idempotently).
  if (r1.status === "rejected" && r2.status === "rejected") {
    await f.reconcilePendingRelease(takeE.capture.captureId);
  }
  const mediaRowsE = await f.db
    .prepare(
      `SELECT id,body FROM community_media
       WHERE community_id=? AND account_id=? AND purpose='public-feed'`,
    )
    .bind(f.currentConfig().communityId, f.member1.accountId)
    .all<{ id: string; body: string }>();
  assert.equal(mediaRowsE.results.length, 1, "concurrent reconciliation must produce exactly one public Post");
  const winnerMediaE = JSON.parse(mediaRowsE.results[0]!.body) as { id: string; renditionKey: string };
  const outcomeE = await f.db
    .prepare("SELECT release_state,released_media_id,staged_rendition_key FROM dance_private_video_releases WHERE review_id=?")
    .bind(takeE.capture.captureId)
    .first<{ release_state: string; released_media_id: string | null; staged_rendition_key: string | null }>();
  assert.equal(outcomeE?.release_state, "released");
  assert.equal(outcomeE?.released_media_id, winnerMediaE.id);
  assert.equal(outcomeE?.staged_rendition_key, null);
  // Winner R2 object exists; every non-winning staged R2 object was cleaned up!
  assert.ok(await f.bucket.get(winnerMediaE.renditionKey), "winning R2 rendition must exist");
  for (const stagedKey of capturedStagedKeys) {
    if (stagedKey !== winnerMediaE.renditionKey) {
      assert.equal(
        await f.bucket.get(stagedKey),
        null,
        `losing staged R2 object ${stagedKey} must be cleaned up`,
      );
    }
  }
});

test("deterministic release race (1): superseded/orphaned latest observation before commit leaves video private and cleans staged R2 object", async (t) => {
  let orphanDuringPutReviewId: string | null = null;
  let orphanRightBeforeCommitReviewId: string | null = null;
  let capturedStagedKeys: string[] = [];

  const appendOrphanObservation = async (reviewId: string) => {
    const store = new DanceStore(f.db);
    const rev = await store.review(reviewId);
    assert.ok(rev.decision && rev.canonical);
    await store.observe(reviewId, rev.decision, {
      ...rev.canonical,
      canonical: false,
      blockHash: h(`orphan-block-${reviewId}`),
      evidenceHash: h(`orphan-evidence-${reviewId}`),
    });
  };

  const hooks: ReleaseTestHooks = {
    onBucketPut: async (key, defaultPut) => {
      if (key.includes("/rendition/")) capturedStagedKeys.push(key);
      const res = await defaultPut();
      if (orphanDuringPutReviewId && key.includes("/rendition/")) {
        const targetReview = orphanDuringPutReviewId;
        orphanDuringPutReviewId = null;
        await appendOrphanObservation(targetReview);
      }
      return res;
    },
    onBeforeDbBatch: async (sqls) => {
      const isFinalReleaseCommit =
        sqls.some((s) => s.includes("INSERT INTO community_media")) &&
        sqls.some((s) => s.includes("SET release_state='released'"));
      if (isFinalReleaseCommit && orphanRightBeforeCommitReviewId) {
        const targetReview = orphanRightBeforeCommitReviewId;
        orphanRightBeforeCommitReviewId = null;
        await appendOrphanObservation(targetReview);
      }
    },
  };

  const f = await setupFixture(t, { withPublisher: true, withOffer: true, hooks });

  // Sub-case A1: Orphan observation appended DURING R2 copy (caught by postcheck).
  const take1 = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  orphanDuringPutReviewId = take1.capture.captureId;
  const res1 = await f.apiCall(`/api/dance/reviews/${take1.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-superseded-1",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(res1.status, 200);
  assert.equal(capturedStagedKeys.length, 1);
  assert.equal(
    await f.bucket.get(capturedStagedKeys[0]!),
    null,
    "staged R2 object must be deleted when observation is superseded during copy",
  );
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerA.accountId)
        .first<{ n: number }>()
    )?.n,
    0,
    "superseded observation during copy must not create a public Post",
  );
  const relRow1 = await f.db
    .prepare("SELECT release_state,released_media_id,reason FROM dance_private_video_releases WHERE review_id=?")
    .bind(take1.capture.captureId)
    .first<{ release_state: string; released_media_id: string | null; reason: string | null }>();
  assert.equal(relRow1?.released_media_id, null);
  assert.equal(relRow1?.reason, "dance_observation_superseded");
  const prefix1 = capturedStagedKeys[0]!.slice(0, capturedStagedKeys[0]!.indexOf("rendition/"));
  assert.deepEqual((await f.bucket.list({ prefix: prefix1 })).objects, []);

  // Sub-case A2: Orphan observation appended AFTER postcheck, right BEFORE the final store.atomic SQL commit!
  // Proves the final SQL fence binds strictly to the LATEST dance_chain_observations row (ORDER BY rowid DESC LIMIT 1).
  const take2 = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  orphanRightBeforeCommitReviewId = take2.capture.captureId;
  const res2 = await f.apiCall(`/api/dance/reviews/${take2.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-superseded-2",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(res2.status, 200);
  assert.equal(
    orphanRightBeforeCommitReviewId,
    null,
    "onBeforeDbBatch hook must have appended orphan observation right before final release commit",
  );
  assert.equal(capturedStagedKeys.length, 1);
  assert.equal(
    await f.bucket.get(capturedStagedKeys[0]!),
    null,
    "staged R2 object must be deleted when SQL commit fence catches superseded latest observation",
  );
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerB.accountId)
        .first<{ n: number }>()
    )?.n,
    0,
    "SQL commit fence must reject superseded latest observation and leave video private",
  );
  const relRow2 = await f.db
    .prepare("SELECT release_state,released_media_id,reason FROM dance_private_video_releases WHERE review_id=?")
    .bind(take2.capture.captureId)
    .first<{ release_state: string; released_media_id: string | null; reason: string | null }>();
  assert.equal(relRow2?.released_media_id, null);
  assert.equal(relRow2?.reason, "dance_observation_superseded");
  const prefix2 = capturedStagedKeys[0]!.slice(0, capturedStagedKeys[0]!.indexOf("rendition/"));
  assert.deepEqual((await f.bucket.list({ prefix: prefix2 })).objects, []);
});

test("the dances of a blocked member leave the owner's queue and bell until the block ends", async (t) => {
  const f = await setupFixture(t, { withPublisher: true, withOffer: true });
  const blocked = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true }),
    other = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true }),
    key = blockKey(f.dancerA.accountId);
  const seen = async () => {
    const queue = await f.apiCall("/api/dance/queue", { user: f.operator });
    assert.equal(queue.status, 200, await queue.clone().text());
    const bell = await communityNotificationsApi(
      new Request(`${f.context.origin}/api/notifications`, { headers: { cookie: f.operator.cookieHeader } }),
      { db: f.db, context: f.context, rewards: null, dance: true, now: f.nowMs, controller: async () => f.operator.wallet },
    );
    const { items } = (await bell.json()) as CommunityNotifications;
    return {
      queue: ((await queue.json()) as DanceOperatorQueue).items.map((item) => item.reviewId).sort(),
      bell: items.flatMap((item) => (item.kind === "dances_waiting" ? [item.count] : [])),
    };
  };
  const both = { queue: [blocked.capture.captureId, other.capture.captureId].sort(), bell: [2] };
  assert.deepEqual(await seen(), both);
  await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(key).run();
  assert.deepEqual(await seen(), { queue: [other.capture.captureId], bell: [1] });
  await f.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key).run();
  assert.deepEqual(await seen(), both);
});

test("a dance that passes while its author is blocked appears after the block", async (t) => {
  const f = await setupFixture(t, { withPublisher: true, withOffer: true });
  const take = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  const { captureId } = take.capture, key = blockKey(f.dancerA.accountId);
  await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(key).run();
  const verdict = await f.apiCall(`/api/dance/reviews/${captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-blocked",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.deepEqual([verdict.status, await verdict.json()], [503, { error: "media_account_inactive" }]);
  const release = () => f.db
    .prepare("SELECT release_state FROM dance_private_video_releases WHERE review_id=?")
    .bind(captureId).first("release_state");
  assert.equal(await release(), "pending");
  await assert.rejects(f.reconcilePendingRelease(captureId), /media_account_inactive/);
  assert.equal((await f.getDance().media.feed()).items.length, 0);
  await f.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key).run();
  await f.reconcilePendingRelease(captureId);
  assert.equal(await release(), "released");
  assert.equal((await f.getDance().media.feed()).items.length, 1);
});

test("deterministic release race (2): overlapping stage acquisition CAS and interrupted worker retain durable cleanup for every in-flight key on retry", async (t) => {
  let failNextPermissionFor: string | null = null;
  let emptySlotSelectBarrier: { count: number; resolve?: () => void; promise?: Promise<void> } | null = null;
  let pauseWorker1AfterPut: {
    key?: string;
    arrivedResolve?: () => void;
    resumePromise?: Promise<void>;
  } | null = null;
  let failNextDeleteKey: string | null = null;
  let failNextPut = false;
  let capturedStagedKeys: string[] = [];

  const hooks: ReleaseTestHooks = {
    onPublicPosting: async (actorId) => {
      if (failNextPermissionFor === actorId) {
        failNextPermissionFor = null;
        throw new Error("transient_prestage_hold");
      }
      return null;
    },
    onAfterReleaseRowSelect: async () => {
      if (emptySlotSelectBarrier) {
        emptySlotSelectBarrier.count++;
        if (emptySlotSelectBarrier.count === 1) {
          await Promise.race([
            emptySlotSelectBarrier.promise,
            new Promise((resolve) => setTimeout(resolve, 2000)),
          ]);
        } else {
          emptySlotSelectBarrier.resolve?.();
        }
      }
    },
    onBucketPut: async (key, defaultPut) => {
      if (key.includes("/rendition/")) capturedStagedKeys.push(key);
      if (failNextPut && key.includes("/rendition/")) {
        failNextPut = false;
        throw new Error("transient_worker2_put_failure");
      }
      const res = await defaultPut();
      if (pauseWorker1AfterPut && !pauseWorker1AfterPut.key && key.includes("/rendition/")) {
        pauseWorker1AfterPut.key = key;
        pauseWorker1AfterPut.arrivedResolve?.();
        await pauseWorker1AfterPut.resumePromise;
      }
      return res;
    },
    onBucketDelete: async (keys, defaultDelete) => {
      const list = Array.isArray(keys) ? keys : [keys];
      if (failNextDeleteKey && list.includes(failNextDeleteKey)) {
        failNextDeleteKey = null;
        throw new Error("transient_r2_delete_outage");
      }
      return defaultDelete();
    },
  };

  const f = await setupFixture(t, { withPublisher: true, withOffer: true, hooks });

  // Sub-case B1: Two workers simultaneously inspect the SAME empty slot (attempt_count = 0, staged_rendition_key = NULL).
  // Compare-and-set admits only ONE worker to R2; the loser fails CAS without writing a second R2 object.
  const takeEmpty = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  failNextPermissionFor = f.dancerA.accountId;
  const initEmptyRes = await f.apiCall(`/api/dance/reviews/${takeEmpty.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-cas-empty",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(initEmptyRes.status, 503);

  capturedStagedKeys = [];
  let releaseSelectBarrier!: () => void;
  const selectBarrierPromise = new Promise<void>((resolve) => {
    releaseSelectBarrier = resolve;
  });
  emptySlotSelectBarrier = {
    count: 0,
    resolve: releaseSelectBarrier,
    promise: selectBarrierPromise,
  };
  const [emptyR1, emptyR2] = await Promise.allSettled([
    f.reconcilePendingRelease(takeEmpty.capture.captureId),
    f.reconcilePendingRelease(takeEmpty.capture.captureId),
  ]);
  emptySlotSelectBarrier = null;
  // Exactly one worker succeeded and wrote to R2; the other lost CAS before touching R2 (or converged).
  assert.ok(
    emptyR1.status === "fulfilled" || emptyR2.status === "fulfilled",
    "one worker must win empty-slot CAS and commit",
  );
  assert.equal(
    capturedStagedKeys.length,
    1,
    "empty-slot CAS must admit only one worker to stage bytes in R2",
  );
  const rowsEmpty = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerA.accountId)
    .all<{ id: string; body: string }>();
  assert.equal(rowsEmpty.results.length, 1);
  const emptyWinner = JSON.parse(rowsEmpty.results[0]!.body) as { id: string; renditionKey: string };
  const emptyPrefix = f.getDance().media.prefix(emptyWinner.id);
  assert.deepEqual(
    (await f.bucket.list({ prefix: emptyPrefix })).objects.map((o) => o.key),
    [emptyWinner.renditionKey],
  );

  // Sub-case B2: Worker 1 acquires gen 1 and copies key1 to R2, then stops/pauses BEFORE cleanup.
  // Worker 2 inspects gen 1, CAS-acquires gen 2, and hits a transient delete outage on key1 so key1 stays in R2.
  // Retry (Worker 3) cleans up key1 via prefix sweep, commits ONE public Post (key3), and even if
  // paused Worker 1 later resumes, its disarmed gen-1 commit fence rejects without disturbing key3.
  const takeOverlap = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  failNextPermissionFor = f.dancerB.accountId;
  const initOverlapRes = await f.apiCall(`/api/dance/reviews/${takeOverlap.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-cas-overlap",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(initOverlapRes.status, 503);

  capturedStagedKeys = [];
  let worker1Arrived!: () => void;
  const worker1ArrivedPromise = new Promise<void>((resolve) => {
    worker1Arrived = resolve;
  });
  let resumeWorker1!: () => void;
  const worker1ResumePromise = new Promise<void>((resolve) => {
    resumeWorker1 = resolve;
  });
  pauseWorker1AfterPut = {
    arrivedResolve: worker1Arrived,
    resumePromise: worker1ResumePromise,
  };

  // Start Worker 1 and wait until it has staged gen 1 and copied key1 into R2, then halted.
  const worker1Promise = f.reconcilePendingRelease(takeOverlap.capture.captureId);
  await worker1ArrivedPromise;
  const key1 = pauseWorker1AfterPut.key!;
  assert.ok(key1 && (await f.bucket.get(key1)), "Worker 1 copied key1 into R2");

  // Worker 2 overlaps: inspects gen 1, CAS-acquires gen 2, and encounters a transient R2 delete outage on key1.
  failNextDeleteKey = key1;
  await assert.rejects(
    f.reconcilePendingRelease(takeOverlap.capture.captureId),
    /transient_r2_delete_outage/,
  );
  assert.ok(await f.bucket.get(key1), "key1 still present in R2 before retry");
  assert.equal(
    (
      await f.db
        .prepare("SELECT count(*) AS n FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
        .bind(f.currentConfig().communityId, f.dancerB.accountId)
        .first<{ n: number }>()
    )?.n,
    0,
  );

  // Retry (Worker 3) runs while Worker 1 is STILL stopped/interrupted: cleans up key1,
  // stages gen 3 (key3), and commits ONE public Post.
  const replayRes = await f.apiCall(`/api/dance/reviews/${takeOverlap.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-cas-overlap",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(replayRes.status, 200);

  // Release paused Worker 1 to verify late wake-up converges cleanly without corrupting the winner.
  resumeWorker1();
  pauseWorker1AfterPut = null;
  await worker1Promise;

  const finalMediaRows = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerB.accountId)
    .all<{ id: string; body: string }>();
  assert.equal(finalMediaRows.results.length, 1, "exactly one public Post must exist after retry");
  const winner = JSON.parse(finalMediaRows.results[0]!.body) as { id: string; renditionKey: string };
  assert.notEqual(winner.renditionKey, key1);
  assert.ok(await f.bucket.get(winner.renditionKey), "winning public Post rendition must exist in R2");
  assert.equal(await f.bucket.get(key1), null, "interrupted Worker 1 staged key1 must be deleted from R2 on retry");

  const finalOutcome = await f.db
    .prepare("SELECT release_state,released_media_id,staged_media_id,staged_rendition_key FROM dance_private_video_releases WHERE review_id=?")
    .bind(takeOverlap.capture.captureId)
    .first<{
      release_state: string;
      released_media_id: string | null;
      staged_media_id: string | null;
      staged_rendition_key: string | null;
    }>();
  assert.equal(finalOutcome?.release_state, "released");
  assert.equal(finalOutcome?.released_media_id, winner.id);
  assert.equal(finalOutcome?.staged_media_id, null);
  assert.equal(finalOutcome?.staged_rendition_key, null);
  assert.deepEqual(
    (await f.bucket.list({ prefix: f.getDance().media.prefix(winner.id) })).objects.map((o) => o.key),
    [winner.renditionKey],
    "only the winning rendition object may remain under the release prefix",
  );
});

test("deterministic storage lifecycle (v4): stale cleanup overlapping winning write/commit preserves playable winning bytes, and delayed put after takeover with stopped original writer cleans up on retry", async (t) => {
  let failNextPermissionFor: string | null = null;
  let crashAfterNextPut = false;
  let pauseStaleCleanupList: {
    active: boolean;
    arrivedResolve?: () => void;
    resumePromise?: Promise<void>;
  } | null = null;
  let delayPutAndStopOriginalWriter: {
    key?: string;
    enteredResolve?: () => void;
    allowWritePromise?: Promise<void>;
    writeFinishedResolve?: () => void;
    parkAfterWritePromise?: Promise<void>;
  } | null = null;
  let capturedStagedKeys: string[] = [];

  const hooks: ReleaseTestHooks = {
    onPublicPosting: async (actorId) => {
      if (failNextPermissionFor === actorId) {
        failNextPermissionFor = null;
        throw new Error("transient_prestage_hold");
      }
      return null;
    },
    onBucketList: async (options, defaultList) => {
      if (pauseStaleCleanupList?.active) {
        pauseStaleCleanupList.active = false;
        pauseStaleCleanupList.arrivedResolve?.();
        await pauseStaleCleanupList.resumePromise;
      }
      return defaultList();
    },
    onBucketPut: async (key, defaultPut) => {
      if (key.includes("/rendition/")) capturedStagedKeys.push(key);
      if (
        delayPutAndStopOriginalWriter &&
        !delayPutAndStopOriginalWriter.key &&
        key.includes("/rendition/")
      ) {
        delayPutAndStopOriginalWriter.key = key;
        delayPutAndStopOriginalWriter.enteredResolve?.();
        // Wait until Worker 2 has taken over and committed before landing this late put.
        await delayPutAndStopOriginalWriter.allowWritePromise;
        const result = await defaultPut();
        delayPutAndStopOriginalWriter.writeFinishedResolve?.();
        // Original writer now stops/crashes permanently before running postcheck or cleanup.
        await delayPutAndStopOriginalWriter.parkAfterWritePromise;
        return result;
      }
      const res = await defaultPut();
      if (crashAfterNextPut && key.includes("/rendition/")) {
        crashAfterNextPut = false;
        throw new Error("simulated_crash_after_gen1_put");
      }
      return res;
    },
  };

  const f = await setupFixture(t, { withPublisher: true, withOffer: true, hooks });

  // === CASE 1: Stale cleanup overlaps the winning write and commit ===
  // Worker 1 leaves gen-1 key1 in R2 after a crash. Worker 2 acquires gen 2 and enters
  // sweepDisarmedPrefix(1), pausing right at bucket.list BEFORE reading R2. While paused,
  // Worker 3 acquires gen 3, copies key3, and commits key3 as the winning public Post.
  // Worker 2's delayed cleanup then resumes, lists [key3], MUST skip gen 3 (3 > 1),
  // and Worker 3's winning bytes MUST remain intact and playable via GET /api/media/:id/playback!
  const takeStale = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  capturedStagedKeys = [];
  crashAfterNextPut = true;
  const gen1Res = await f.apiCall(`/api/dance/reviews/${takeStale.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v4-stale-cleanup",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(gen1Res.status, 503);
  assert.equal(capturedStagedKeys.length, 1);
  const staleKey1 = capturedStagedKeys[0]!;
  assert.ok(await f.bucket.get(staleKey1), "gen-1 object exists in R2 before Worker 2");

  let w2ArrivedAtCleanup!: () => void;
  const w2ArrivedPromise = new Promise<void>((resolve) => {
    w2ArrivedAtCleanup = resolve;
  });
  let resumeW2Cleanup!: () => void;
  const w2ResumePromise = new Promise<void>((resolve) => {
    resumeW2Cleanup = resolve;
  });
  pauseStaleCleanupList = {
    active: true,
    arrivedResolve: w2ArrivedAtCleanup,
    resumePromise: w2ResumePromise,
  };

  // Start Worker 2 (gen 2) and wait until its cleanup sweep is paused right before bucket.list.
  const w2Promise = f.reconcilePendingRelease(takeStale.capture.captureId);
  await w2ArrivedPromise;

  // Worker 3 takes over (gen 3), writes key3, and commits the winning public Post while W2 is paused!
  await f.reconcilePendingRelease(takeStale.capture.captureId);
  const winnerRow1 = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerA.accountId)
    .first<{ id: string; body: string }>();
  assert.ok(winnerRow1, "Worker 3 must commit winning public Post");
  const winner1 = JSON.parse(winnerRow1.body) as { id: string; renditionKey: string };
  assert.notEqual(winner1.renditionKey, staleKey1);

  // Now resume Worker 2's delayed cleanup and let Worker 2 run all the way through its abort/convergence.
  resumeW2Cleanup();
  pauseStaleCleanupList = null;
  await w2Promise.catch(() => {});

  // Verify Worker 3's winning rendition was NEVER removed and plays back exact verified MP4 bytes!
  assert.equal(await f.bucket.get(staleKey1), null, "stale gen-1 object must be cleaned up");
  assert.deepEqual(
    (await f.bucket.list({ prefix: f.getDance().media.prefix(winner1.id) })).objects.map((o) => o.key),
    [winner1.renditionKey],
    "only Worker 3 winning key may exist under the release prefix after stale cleanup completes",
  );
  const playback1 = await f.apiCall(`/api/media/${winner1.id}/playback`, { user: null });
  assert.equal(playback1.status, 200, "winning public Post must remain playable after stale cleanup");
  assert.deepEqual(
    new Uint8Array(await playback1.arrayBuffer()),
    takeStale.mp4Bytes,
    "winning public Post playback must serve exact verified MP4 bytes",
  );

  // === CASE 2: Delayed put finishes AFTER takeover + commit, original writer then stops ===
  // Worker 1 acquires gen 1 (key1) and pauses BEFORE defaultPut() writes key1 to R2.
  // Worker 2 takes over gen 2 (key2), sweeps R2 (key1 is still missing!), writes key2, and commits.
  // Then Worker 1's delayed put lands key1 in R2 and Worker 1 STOPS without ever running cleanup.
  // Subsequent replay/reconciliation (WITHOUT Worker 1 ever waking up) MUST discover and delete key1
  // via prefix list while keeping key2 intact and playable!
  const takeDelayed = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  failNextPermissionFor = f.dancerB.accountId;
  const initDelayedRes = await f.apiCall(`/api/dance/reviews/${takeDelayed.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v4-delayed-put",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(initDelayedRes.status, 503);

  let w1EnteredPut!: () => void;
  const w1EnteredPutPromise = new Promise<void>((resolve) => {
    w1EnteredPut = resolve;
  });
  let allowW1PutToLand!: () => void;
  const allowW1PutPromise = new Promise<void>((resolve) => {
    allowW1PutToLand = resolve;
  });
  let w1PutLanded!: () => void;
  const w1PutLandedPromise = new Promise<void>((resolve) => {
    w1PutLanded = resolve;
  });
  let releaseParkedW1!: () => void;
  const parkW1Promise = new Promise<void>((resolve) => {
    releaseParkedW1 = resolve;
  });
  t.after(() => releaseParkedW1());
  delayPutAndStopOriginalWriter = {
    enteredResolve: w1EnteredPut,
    allowWritePromise: allowW1PutPromise,
    writeFinishedResolve: w1PutLanded,
    parkAfterWritePromise: parkW1Promise,
  };

  // Start Worker 1 and wait until it has acquired gen 1 and entered bucket.put BEFORE writing to R2.
  const stoppedW1Promise = f.reconcilePendingRelease(takeDelayed.capture.captureId);
  await w1EnteredPutPromise;
  const delayedKey1 = delayPutAndStopOriginalWriter.key!;
  assert.equal(await f.bucket.get(delayedKey1), null, "key1 has not landed in R2 yet");

  // Worker 2 takes over gen 2, runs prior-generation sweep (key1 still missing!), writes key2, and commits.
  await f.reconcilePendingRelease(takeDelayed.capture.captureId);
  const winnerRow2 = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerB.accountId)
    .first<{ id: string; body: string }>();
  assert.ok(winnerRow2, "Worker 2 must commit winning public Post");
  const winner2 = JSON.parse(winnerRow2.body) as { id: string; renditionKey: string };
  assert.notEqual(winner2.renditionKey, delayedKey1);

  // Now Worker 1's delayed put lands key1 in R2, and Worker 1 remains STOPPED (never runs cleanup)!
  allowW1PutToLand();
  await w1PutLandedPromise;
  assert.ok(await f.bucket.get(delayedKey1), "late put landed key1 in R2 after takeover and commit");
  assert.equal(
    (await f.bucket.list({ prefix: f.getDance().media.prefix(winner2.id) })).objects.length,
    2,
    "both winning key2 and late orphan key1 exist before retry sweep",
  );

  // Retry / replay runs WITHOUT Worker 1 ever waking up -> discovers and deletes late key1!
  const cleanupReplayRes = await f.apiCall(`/api/dance/reviews/${takeDelayed.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v4-delayed-put",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(cleanupReplayRes.status, 200);
  assert.equal(
    await f.bucket.get(delayedKey1),
    null,
    "late orphan key1 must be cleaned up on retry without original writer resuming",
  );
  assert.deepEqual(
    (await f.bucket.list({ prefix: f.getDance().media.prefix(winner2.id) })).objects.map((o) => o.key),
    [winner2.renditionKey],
    "only winning key2 may remain under release prefix after retry cleanup",
  );
  const playback2 = await f.apiCall(`/api/media/${winner2.id}/playback`, { user: null });
  assert.equal(playback2.status, 200);
  assert.deepEqual(
    new Uint8Array(await playback2.arrayBuffer()),
    takeDelayed.mp4Bytes,
    "winning public Post playback must serve exact verified MP4 bytes after late-put cleanup",
  );

  // Cleanly release parked promise at test teardown so Node exits cleanly.
  releaseParkedW1();
  await stoppedW1Promise.catch(() => {});
});

test("deterministic terminal cleanup (v5): single joined snapshot prevents split-read winner deletion, missing/inconsistent winner fails retryably without deleting R2, and confirmed non-release sweeps prefix", async (t) => {
  let failNextPermissionFor: string | null = null;
  let crashAfterNextPut = false;
  let commitWinnerBeforeSnapshot: (() => Promise<void>) | null = null;
  let commitWinnerBeforePhase5Snapshot: (() => Promise<void>) | null = null;
  const observedSnapshotSqls: string[] = [];
  let snapshotSelectCount = 0;

  const hooks: ReleaseTestHooks = {
    onPublicPosting: async (actorId) => {
      if (failNextPermissionFor === actorId) {
        failNextPermissionFor = null;
        throw new Error("transient_prestage_hold");
      }
      return null;
    },
    onBucketPut: async (key, defaultPut) => {
      const res = await defaultPut();
      if (crashAfterNextPut && key.includes("/rendition/")) {
        crashAfterNextPut = false;
        throw new Error("simulated_gen1_crash");
      }
      return res;
    },
    onBeforeReleaseSnapshotSelect: async (sql) => {
      if (
        sql.includes("LEFT JOIN dance_private_video_releases") &&
        sql.includes("LEFT JOIN community_media")
      ) {
        observedSnapshotSqls.push(sql);
        snapshotSelectCount++;
        if (commitWinnerBeforeSnapshot) {
          const runWinner = commitWinnerBeforeSnapshot;
          commitWinnerBeforeSnapshot = null;
          await runWinner();
        } else if (commitWinnerBeforePhase5Snapshot && snapshotSelectCount === 2) {
          const runWinner = commitWinnerBeforePhase5Snapshot;
          commitWinnerBeforePhase5Snapshot = null;
          await runWinner();
        }
      }
    },
  };

  const f = await setupFixture(t, { withPublisher: true, withOffer: true, hooks });

  // 1. Concurrent winner commits right at normal reconciliation entry (replacing the old two-read gap
  //    between loadCommittedMedia and loadReleaseRow) AND with a stale gen-1 object also in R2.
  const takeEntry = await f.recordAndSubmit(f.dancerA, { showPubliclyIfPassed: true });
  crashAfterNextPut = true;
  const initEntryRes = await f.apiCall(`/api/dance/reviews/${takeEntry.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v5-entry-race",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(initEntryRes.status, 503);

  observedSnapshotSqls.length = 0;
  snapshotSelectCount = 0;
  // Normal reconciliation enters and, right as its terminal snapshot runs, a concurrent winner commits!
  commitWinnerBeforeSnapshot = async () => {
    await f.reconcilePendingRelease(takeEntry.capture.captureId);
  };
  await f.reconcilePendingRelease(takeEntry.capture.captureId);
  assert.equal(commitWinnerBeforeSnapshot, null, "concurrent winner must have committed at entry boundary");
  assert.ok(
    observedSnapshotSqls.length >= 1 &&
      observedSnapshotSqls.every(
        (sql) =>
          sql.includes("LEFT JOIN dance_private_video_releases") &&
          sql.includes("LEFT JOIN community_media"),
      ),
    "terminal reconciliation must read release and media in one joined SQL snapshot",
  );
  const winnerEntryRow = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerA.accountId)
    .first<{ id: string; body: string }>();
  assert.ok(winnerEntryRow);
  const winnerEntry = JSON.parse(winnerEntryRow.body) as { id: string; renditionKey: string };
  assert.deepEqual(
    (await f.bucket.list({ prefix: f.getDance().media.prefix(winnerEntry.id) })).objects.map((o) => o.key),
    [winnerEntry.renditionKey],
    "winner rendition must remain the sole object under the prefix after concurrent reconciliation",
  );
  const entryPlayback = await f.apiCall(`/api/media/${winnerEntry.id}/playback`, { user: null });
  assert.equal(entryPlayback.status, 200, "winning Post must remain playable after concurrent reconciliation");
  assert.deepEqual(
    new Uint8Array(await entryPlayback.arrayBuffer()),
    takeEntry.mp4Bytes,
    "signed-out playback must return exact verified MP4 bytes",
  );

  // 2. Concurrent winner commits between Phase 1 pending read and Phase 5 pre-stage terminal snapshot.
  const takeMid = await f.recordAndSubmit(f.dancerB, { showPubliclyIfPassed: true });
  failNextPermissionFor = f.dancerB.accountId;
  const initMidRes = await f.apiCall(`/api/dance/reviews/${takeMid.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v5-mid-race",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(initMidRes.status, 503);

  snapshotSelectCount = 0;
  commitWinnerBeforePhase5Snapshot = async () => {
    await f.reconcilePendingRelease(takeMid.capture.captureId);
  };
  await f.reconcilePendingRelease(takeMid.capture.captureId);
  assert.equal(commitWinnerBeforePhase5Snapshot, null, "concurrent winner must have committed before Phase 5");
  const winnerMidRow = await f.db
    .prepare("SELECT id,body FROM community_media WHERE community_id=? AND account_id=? AND purpose='public-feed'")
    .bind(f.currentConfig().communityId, f.dancerB.accountId)
    .first<{ id: string; body: string }>();
  assert.ok(winnerMidRow);
  const winnerMid = JSON.parse(winnerMidRow.body) as { id: string; renditionKey: string };
  const midPlayback = await f.apiCall(`/api/media/${winnerMid.id}/playback`, { user: null });
  assert.equal(midPlayback.status, 200);
  assert.deepEqual(new Uint8Array(await midPlayback.arrayBuffer()), takeMid.mp4Bytes);

  // 3. Inconsistent or missing winner on `release_state = 'released'` fails retryably (503) WITHOUT deleting R2.
  const originalBody = winnerMidRow.body;
  await f.db
    .prepare("UPDATE community_media SET body=json_remove(body,'$.renditionKey') WHERE id=?")
    .bind(winnerMid.id)
    .run();
  await assert.rejects(
    f.reconcilePendingRelease(takeMid.capture.captureId),
    /dance_release_winner_inconsistent/,
  );
  assert.ok(
    await f.bucket.get(winnerMid.renditionKey),
    "inconsistent winner renditionKey must NOT delete R2 object",
  );
  // Restore valid body, then simulate missing community_media row while release_state='released'.
  await f.db
    .prepare("DELETE FROM community_media WHERE id=?")
    .bind(winnerMid.id)
    .run();
  await assert.rejects(
    f.reconcilePendingRelease(takeMid.capture.captureId),
    /dance_release_winner_missing/,
  );
  assert.ok(
    await f.bucket.get(winnerMid.renditionKey),
    "missing winner row on released state must NOT delete R2 object",
  );
  // Restore community_media row so playback verifies intact bytes.
  await f.db
    .prepare(
      `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
       VALUES(?,?,?,?,1,'ready','public-feed',?,?,?)`,
    )
    .bind(
      winnerMid.id,
      f.currentConfig().communityId,
      f.dancerB.accountId,
      `dance-release:${takeMid.capture.captureId}:cmd-v5-mid-race`,
      f.nowMs() + 86_400_000,
      f.nowMs(),
      originalBody,
    )
    .run();
  const restoredPlayback = await f.apiCall(`/api/media/${winnerMid.id}/playback`, { user: null });
  assert.equal(restoredPlayback.status, 200);
  assert.deepEqual(new Uint8Array(await restoredPlayback.arrayBuffer()), takeMid.mp4Bytes);

  // 4. Confirmed terminal non-release (`not_permitted`) DOES sweep the entire release prefix.
  f.deniedPublicAccounts.add(f.dancerC.accountId);
  const takeDenied = await f.recordAndSubmit(f.dancerC, { showPubliclyIfPassed: true });
  const deniedRes = await f.apiCall(`/api/dance/reviews/${takeDenied.capture.captureId}/verdict`, {
    method: "POST",
    user: f.operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-v5-denied",
      revision: 1,
      verdict: "pass",
      consentVersion: f.reviewerConsentVersion,
    }),
  });
  assert.equal(deniedRes.status, 200);
  // Plant a late orphan under the deterministic release prefix for this confirmed non-release.
  const hId = hashJson({
    schema: "pirate.dance-release-media-id/1",
    communityId: f.currentConfig().communityId,
    reviewId: takeDenied.capture.captureId,
    verdictCommandId: "cmd-v5-denied",
  }).slice(2);
  const deniedDetId = `${hId.slice(0, 8)}-${hId.slice(8, 12)}-4${hId.slice(13, 16)}-8${hId.slice(17, 20)}-${hId.slice(20, 32)}`;
  const deniedPrefix = f.getDance().media.prefix(deniedDetId);
  const lateDeniedKey = `${deniedPrefix}rendition/g000000000001-late-orphan.mp4`;
  await f.bucket.put(lateDeniedKey, new Uint8Array([1, 2, 3, 4]));
  assert.ok(await f.bucket.get(lateDeniedKey));
  await f.reconcilePendingRelease(takeDenied.capture.captureId);
  assert.equal(
    await f.bucket.get(lateDeniedKey),
    null,
    "confirmed terminal non-release must sweep late orphan under release prefix",
  );
  assert.deepEqual((await f.bucket.list({ prefix: deniedPrefix })).objects, []);
});

test("a pending default-on review cannot publish after upgrade, a new informed Pass queues only the copied rendition", async t => {
  const f = await setupFixture(t, {withPublisher:true,withOffer:true});
  const legacy = await f.recordAndSubmit(f.dancerA,{showPubliclyIfPassed:true});
  const service = f.getDance().media;
  const song = service.ports.song;
  service.ports.song = async (...args) => ({...await song(...args),publication:{postId:"0x"+"a1".repeat(32),manifestSha256:"0x"+"b2".repeat(32)}});
  service.ports.video = {
    reads:f.reads,
    currentConfiguration: async()=>f.currentConfig(),
    posting:()=>{ throw Error("offline"); },
    pin:async ()=>{throw Error("offline");},
  };
  const pass = async (id:string, suffix:string) => {
    const res=await f.apiCall('/api/dance/reviews/'+id+'/verdict',{
      method:"POST",user:f.operator,contentType:"application/json",
      body:JSON.stringify({commandId:"cmd-video-"+suffix,revision:1,verdict:"pass",consentVersion:f.reviewerConsentVersion}),
    });
    assert.equal(res.status,200,await res.clone().text());
  };
  service.ports.video.publishingAvailable = () => false;
  const ordinary = await f.recordAndSubmit(f.dancerC,{showPubliclyIfPassed:false,informed:true});
  const review = await service.ports.repository.get(ordinary.mediaId);
  const clip = await service.ports.repository.reserve({...review,id:crypto.randomUUID(),requestId:"ordinary_clip",submissionId:undefined,purpose:"public-feed",publicConsent:true,renditionKey:undefined});
  await assert.rejects(service.revoke(clip.id,f.dancerA),/media_review_forbidden/);
  await service.revoke(clip.id,f.operator);
  assert.equal((await service.ports.repository.get(clip.id)).state,"revoked");
  await pass(legacy.capture.captureId,"old");
  assert.equal((await service.feed()).items.length,0);
  service.ports.video.publishingAvailable = () => true;
  const opted = await f.recordAndSubmit(f.dancerB,{showPubliclyIfPassed:true,informed:true});
  await pass(opted.capture.captureId,"new");
  const released = (await service.ports.repository.records()).filter(r=>r.purpose==="public-feed" && r.accountId===f.dancerB.accountId);
  assert.equal(released.length,1);
  assert.equal(released[0]!.state,"publishing");
  assert.equal(released[0]!.publicationConsent,"pirate.public-video/1");
  assert.notEqual(released[0]!.renditionKey,(await service.ports.repository.get(opted.mediaId)).renditionKey);
  assert.equal((await service.feed()).items.length,0);
});
