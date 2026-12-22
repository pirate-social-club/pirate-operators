// Integration verification for post-guard-refusal classification on Dance V2:
// distinguishes offer closed (dance_offer_closed 409), capture expired
// (dance_capture_expired 410), and non-offer/non-expiry fence change
// (dance_fence_changed 409), proves persisted private readback, and
// preserves strict reward eligibility (zero dance_reviews row on refused submit).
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
    offerCutoffOffsetMs?: number;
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
  const dancerA = await signIn(dancerAAcct);
  const dancerB = await signIn(dancerBAcct);

  // Define measured offer cutoff strictly after Miniflare, D1, chain,
  // projection, and account sign-in boot finish.
  const store = new DanceStore(runtime.db);
  const bootDbNow = await store.now();
  let clockMs = Date.now();
  const offerOpensAt = Math.min(clockMs, bootDbNow) - 60_000;
  const offerCutoffAt =
    Math.max(clockMs, bootDbNow) + (options.offerCutoffOffsetMs ?? 14 * 86_400_000);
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
        return Response.json({ ...(error.details ?? {}), error: error.code }, { status: error.status });
      throw error;
    }
  }

  let seq = 0;
  async function captureAndUpload(user: Awaited<ReturnType<typeof signIn>>) {
    seq++;
    const catRes = await apiCall(
      `/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`,
      { user },
    );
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
    assert.equal(capRes.status, 200, await capRes.clone().text());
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
    assert.equal(upTake.status, 200, await upTake.clone().text());
    await drainJobs();
    return {
      capture,
      mediaId: takeMedia.id,
      recordingSha256: `0x${takeSha}` as Hex,
      target,
      consent: cat.consent,
    };
  }

  return {
    db: runtime.db,
    media: runtime.media,
    communityId,
    songKey,
    offerCutoffAt,
    dancerA,
    dancerB,
    apiCall,
    captureAndUpload,
    dbNow: () => store.now(),
    jsClock: () => clockMs,
    setClock: (ms: number) => {
      clockMs = ms;
    },
  };
}

test(
  "straddling offer cutoff on submit and capture returns dance_offer_closed with persisted private readback and strict reward eligibility unchanged",
  { timeout: 90_000 },
  async (t) => {
    let armedBeforeAtomic = false;
    let onAtomic: (() => Promise<void>) | null = null;
    // Real SQLite DANCE_DB_NOW (unixepoch('subsec')) uses wall time and
    // reward_offers.cutoff_at is committed into input_hash; measured lab
    // duration for 1st captureAndUpload+drainJobs under load was ~15s
    // (job-isnK0ZtZ), so 45s post-boot gives ~20s headroom for all 5
    // before-close boundary checks before waiting for DANCE_DB_NOW > cutoff_at.
    const f = await setupFixture(t, {
      offerCutoffOffsetMs: 45_000,
      hooks: { onBeforeDbBatch: async (sqls) => {
        if (
          armedBeforeAtomic &&
          sqls.some((s) => s.includes("INSERT INTO dance_reviews"))
        ) {
          armedBeforeAtomic = false;
          if (onAtomic) await onAtomic();
        }
      } },
    });

    // Before-close baseline across all 5 outer boundaries (unchanged from stock):
    // Boundary 1 (POST /api/dance/captures 200) + Boundary 4 (POST /api/media 201)
    const preClose = await f.captureAndUpload(f.dancerA);
    const { capture, mediaId, recordingSha256, target, consent } =
      await f.captureAndUpload(f.dancerA);
    // Boundary 2 before close: GET /api/dance/captures/:id/{access,guide} -> 200
    const beforeAccessRes = await f.apiCall(
      `/api/dance/captures/${capture.captureId}/access`,
      { user: f.dancerA },
    );
    assert.equal(beforeAccessRes.status, 200);
    const beforeGuideRes = await f.apiCall(
      `/api/dance/captures/${capture.captureId}/guide`,
      { user: f.dancerA },
    );
    assert.equal(beforeGuideRes.status, 200);
    // Boundary 4 before close: GET /api/media/:id/playback -> 200
    const beforePlaybackRes = await f.apiCall(`/api/media/${mediaId}/playback`, {
      user: f.dancerA,
    });
    assert.equal(beforePlaybackRes.status, 200);
    // Boundary 5 before close: GET /api/dance/reference?target=... -> 404 dance_reference_unavailable (offer accepted)
    const refTargetParam = encodeURIComponent(
      JSON.stringify({
        communityId: target.communityId,
        songKey: target.songKey,
        songRevision: target.songRevision,
        audioSha256: target.audioSha256,
        reference: target.reference,
        offerId: target.offerId,
      }),
    );
    const beforeRefRes = await f.apiCall(
      `/api/dance/reference?target=${refTargetParam}`,
      { user: f.dancerA },
    );
    assert.equal(beforeRefRes.status, 404);
    assert.equal(
      ((await beforeRefRes.json()) as Record<string, unknown>).error,
      "dance_reference_unavailable",
    );
    // Boundary 3 before close: POST /api/dance/reviews -> 200 on preClose take
    const beforeSubmitRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_before_cutoff_accepted",
        captureId: preClose.capture.captureId,
        mediaId: preClose.mediaId,
        recordingSha256: preClose.recordingSha256,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(beforeSubmitRes.status, 200);

    console.log(
      JSON.stringify({
        event: "d-offer-closed-clock",
        step: "all_5_boundaries_before_cutoff",
        jsClockMs: f.jsClock(),
        wallNowMs: Date.now(),
        dbNowMs: await f.dbNow(),
        offerCutoffAt: f.offerCutoffAt,
        captureExpiresAtMs: capture.expiresAtMs,
        beforeStatuses: {
          capture: 200,
          access: beforeAccessRes.status,
          guide: beforeGuideRes.status,
          submit: beforeSubmitRes.status,
          mediaBind: 201,
          mediaPlayback: beforePlaybackRes.status,
          reference: beforeRefRes.status,
        },
      }),
    );

    // Show real min(TTL, cutoffAtMs) capture expiry from dance-private-catalogue.ts:449-453.
    assert.equal(
      capture.expiresAtMs,
      f.offerCutoffAt,
      "offer-bound capture expiresAtMs must equal min(TTL, cutoffAtMs)",
    );

    // Wait until real SQLite DANCE_DB_NOW crosses offerCutoffAt while
    // reward_offers.state remains 'open'.
    const waitMs = f.offerCutoffAt + 150 - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    // 1. Atomic guard refusal path: JS pre-check clock is just before cutoffAt,
    //    real SQLite DANCE_DB_NOW is past cutoffAt, and clock advances to real now
    //    right as DanceStore.atomic executes -> SQL guard refuses with
    //    dance_fence_changed and classifySubmitRefusal classifies dance_offer_closed
    //    ahead of capture.expiresAtMs.
    f.setClock(f.offerCutoffAt - 50);
    onAtomic = async () => {
      f.setClock(Date.now());
    };
    armedBeforeAtomic = true;
    const atomicJsBefore = f.jsClock();
    const atomicDbBefore = await f.dbNow();
    const atomicSubmitRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_straddle_atomic_guard",
        captureId: capture.captureId,
        mediaId,
        recordingSha256,
        showPubliclyIfPassed: true,
        publicationConsent: "pirate.public-video/1",
      }),
    });
    assert.equal(atomicSubmitRes.status, 409);
    const atomicBody = (await atomicSubmitRes.json()) as Record<string, unknown>;
    console.log(
      JSON.stringify({
        event: "d-offer-closed-clock",
        step: "submit_atomic_straddle",
        jsClockBeforeMs: atomicJsBefore,
        jsClockAfterMs: f.jsClock(),
        dbNowBeforeMs: atomicDbBefore,
        dbNowAfterMs: await f.dbNow(),
        offerCutoffAt: f.offerCutoffAt,
        captureExpiresAtMs: capture.expiresAtMs,
        status: atomicSubmitRes.status,
        error: atomicBody.error,
        keptPrivately: atomicBody.keptPrivately,
      }),
    );
    assert.equal(atomicBody.error, "dance_offer_closed");
    assert.equal(atomicBody.keptPrivately, true);

    // 2. Pre-check path: both now >= capture.expiresAtMs and now >= offerCutoffAt
    //    hold; review pre-check classifies dance_offer_closed ahead of generic expiry.
    f.setClock(Date.now());
    const precheckSubmitRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_straddle_precheck",
        captureId: capture.captureId,
        mediaId,
        recordingSha256,
        showPubliclyIfPassed: true,
        publicationConsent: "pirate.public-video/1",
      }),
    });
    assert.equal(precheckSubmitRes.status, 409);
    const precheckBody = (await precheckSubmitRes.json()) as Record<string, unknown>;
    console.log(
      JSON.stringify({
        event: "d-offer-closed-clock",
        step: "submit_precheck_post_cutoff",
        jsClockMs: f.jsClock(),
        dbNowMs: await f.dbNow(),
        offerCutoffAt: f.offerCutoffAt,
        captureExpiresAtMs: capture.expiresAtMs,
        status: precheckSubmitRes.status,
        error: precheckBody.error,
        keptPrivately: precheckBody.keptPrivately,
      }),
    );
    assert.equal(precheckBody.error, "dance_offer_closed");
    assert.equal(precheckBody.keptPrivately, true);

    // Strict rewards unchanged: zero dance_reviews row created.
    const reviewRow = await f.db
      .prepare("SELECT review_id FROM dance_reviews WHERE review_id=?")
      .bind(capture.captureId)
      .first();
    assert.equal(reviewRow, null);

    // Actual persistence and readback proof for keptPrivately: true
    // (D1 media row, R2 rendition bytes, uploader GET /api/media/:id, and empty public feed).
    const mediaRow = await f.db
      .prepare(
        `SELECT state, purpose,
                json_extract(body,'$.submissionId') AS sub_id,
                json_extract(body,'$.renditionKey') AS rendition_key
         FROM community_media WHERE id=?`,
      )
      .bind(mediaId)
      .first<{
        state: string;
        purpose: string;
        sub_id: string | null;
        rendition_key: string | null;
      }>();
    assert.equal(mediaRow?.state, "ready");
    assert.equal(mediaRow?.purpose, "private-review");
    assert.equal(mediaRow?.sub_id, null);
    assert.ok(mediaRow?.rendition_key, "expected persisted private renditionKey");

    const r2Object = await f.media.get(mediaRow.rendition_key);
    assert.ok(r2Object, "expected persisted private R2 rendition object");
    assert.ok((await r2Object.arrayBuffer()).byteLength > 0);

    const mediaReadback = await f.apiCall(`/api/media/${mediaId}`, {
      user: f.dancerA,
    });
    assert.equal(mediaReadback.status, 200);
    const mediaReadbackJson = (await mediaReadback.json()) as Record<string, unknown>;
    assert.equal(mediaReadbackJson.state, "ready");
    assert.equal(mediaReadbackJson.purpose, "private-review");

    const publicFeed = await f.apiCall("/api/media/feed", { user: null });
    assert.equal(publicFeed.status, 200);
    const publicFeedJson = (await publicFeed.json()) as { items: unknown[] };
    assert.deepEqual(publicFeedJson.items, []);

    // 3. Straddling cutoff on POST /api/dance/captures (state still 'open' in DB):
    //    returns 409 dance_offer_closed with keptPrivately: false and zero new capture.
    const lateCaptureRes = await f.apiCall("/api/dance/captures", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        version: "pirate.dance-capture-request/2",
        commandId: "cap_late_after_cutoff",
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
          version: consent.version,
          termsHash: consent.termsHash,
          publicityPolicyHash: consent.publicityPolicyHash,
        },
      }),
    });
    assert.equal(lateCaptureRes.status, 409);
    const lateCapBody = (await lateCaptureRes.json()) as Record<string, unknown>;
    console.log(
      JSON.stringify({
        event: "d-offer-closed-clock",
        step: "capture_post_cutoff",
        jsClockMs: f.jsClock(),
        dbNowMs: await f.dbNow(),
        offerCutoffAt: f.offerCutoffAt,
        status: lateCaptureRes.status,
        error: lateCapBody.error,
        keptPrivately: lateCapBody.keptPrivately,
      }),
    );
    assert.equal(lateCapBody.error, "dance_offer_closed");
    assert.equal(lateCapBody.keptPrivately, false);

    const capCount = await f.db
      .prepare("SELECT COUNT(*) AS n FROM dance_captures")
      .first<{ n: number }>();
    assert.equal(capCount?.n, 2);

    // 4. Boundary 2 after close: GET /api/dance/captures/:id/{access,guide} -> 409 dance_offer_closed.
    const afterAccessRes = await f.apiCall(
      `/api/dance/captures/${capture.captureId}/access`,
      { user: f.dancerA },
    );
    assert.equal(afterAccessRes.status, 409);
    const afterAccessBody = (await afterAccessRes.json()) as Record<string, unknown>;
    assert.equal(afterAccessBody.error, "dance_offer_closed");
    assert.equal(afterAccessBody.keptPrivately, false);

    const afterGuideRes = await f.apiCall(
      `/api/dance/captures/${capture.captureId}/guide`,
      { user: f.dancerA },
    );
    assert.equal(afterGuideRes.status, 409);
    const afterGuideBody = (await afterGuideRes.json()) as Record<string, unknown>;
    assert.equal(afterGuideBody.error, "dance_offer_closed");
    assert.equal(afterGuideBody.keptPrivately, false);

    // 5. Boundary 4 after close: POST /api/media + GET /api/media/:id/playback (unsubmitted take).
    const lateTakeBytes = new Uint8Array(1536).fill(99);
    const lateTakeSha = await sha256(lateTakeBytes);
    const lateMediaRes = await f.apiCall("/api/media", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      headers: {
        "x-dance-capture-id": capture.captureId,
        "x-dance-capture-hash": capture.captureHash,
      },
      body: JSON.stringify({
        requestId: "req-late-media-after-cutoff",
        purpose: "private-review",
        publicConsent: false,
        songKey: f.songKey,
        songRevision: 1,
        recordingSha256: lateTakeSha,
        bytes: lateTakeBytes.byteLength,
        startSample: capture.startSample,
        durationSamples: capture.durationSamples,
      }),
    });
    assert.equal(lateMediaRes.status, 409);
    const lateMediaBody = (await lateMediaRes.json()) as Record<string, unknown>;
    assert.equal(lateMediaBody.error, "dance_offer_closed");
    assert.equal(lateMediaBody.keptPrivately, false);

    // Foreign-account isolation proof: another fixture account presenting dancerA's
    // captureId on POST /api/media after offer close receives the exact same 403
    // response and body as main (no keptPrivately or offer-closed leakage).
    const foreignMediaRes = await f.apiCall("/api/media", {
      method: "POST",
      user: f.dancerB,
      contentType: "application/json",
      headers: {
        "x-dance-capture-id": capture.captureId,
        "x-dance-capture-hash": capture.captureHash,
      },
      body: JSON.stringify({
        requestId: "req-foreign-media-after-cutoff",
        purpose: "private-review",
        publicConsent: false,
        songKey: f.songKey,
        songRevision: 1,
        recordingSha256: lateTakeSha,
        bytes: lateTakeBytes.byteLength,
        startSample: capture.startSample,
        durationSamples: capture.durationSamples,
      }),
    });
    assert.equal(foreignMediaRes.status, 403);
    const foreignMediaBody = (await foreignMediaRes.json()) as Record<string, unknown>;
    assert.deepEqual(foreignMediaBody, {
      error: "dance_source3_capture_missing",
    });

    const afterPlaybackRes = await f.apiCall(`/api/media/${mediaId}/playback`, {
      user: f.dancerA,
    });
    assert.equal(afterPlaybackRes.status, 409);
    const afterPlaybackBody = (await afterPlaybackRes.json()) as Record<string, unknown>;
    assert.equal(afterPlaybackBody.error, "dance_offer_closed");
    assert.equal(afterPlaybackBody.keptPrivately, true);

    // 6. Boundary 5 after close: GET /api/dance/reference?target=... -> 409 dance_offer_closed.
    const afterRefRes = await f.apiCall(
      `/api/dance/reference?target=${refTargetParam}`,
      { user: f.dancerA },
    );
    assert.equal(afterRefRes.status, 409);
    const afterRefBody = (await afterRefRes.json()) as Record<string, unknown>;
    assert.equal(afterRefBody.error, "dance_offer_closed");
    assert.equal(afterRefBody.keptPrivately, false);

    console.log(
      JSON.stringify({
        event: "d-offer-closed-clock",
        step: "all_5_boundaries_after_cutoff",
        jsClockMs: f.jsClock(),
        dbNowMs: await f.dbNow(),
        offerCutoffAt: f.offerCutoffAt,
        afterOutcomes: {
          capture: { status: lateCaptureRes.status, error: lateCapBody.error, keptPrivately: lateCapBody.keptPrivately },
          access: { status: afterAccessRes.status, error: afterAccessBody.error, keptPrivately: afterAccessBody.keptPrivately },
          guide: { status: afterGuideRes.status, error: afterGuideBody.error, keptPrivately: afterGuideBody.keptPrivately },
          mediaBind: { status: lateMediaRes.status, error: lateMediaBody.error, keptPrivately: lateMediaBody.keptPrivately },
          mediaPlayback: { status: afterPlaybackRes.status, error: afterPlaybackBody.error, keptPrivately: afterPlaybackBody.keptPrivately },
          reference: { status: afterRefRes.status, error: afterRefBody.error, keptPrivately: afterRefBody.keptPrivately },
        },
      }),
    );
  },
);

test(
  "capture expiry and non-offer guard change remain distinct from dance_offer_closed and report keptPrivately accurately",
  { timeout: 60_000 },
  async (t) => {
    let armedBeforeAtomic = false;
    let bumpContext: (() => Promise<void>) | null = null;
    const f = await setupFixture(t, {
      offerCutoffOffsetMs: 3_600_000,
      hooks: { onBeforeDbBatch: async (sqls) => {
        if (
          armedBeforeAtomic &&
          sqls.some((s) => s.includes("INSERT INTO dance_reviews"))
        ) {
          armedBeforeAtomic = false;
          if (bumpContext) await bumpContext();
        }
      } },
    });

    // 1. Non-offer, non-expiry fence change during atomic submit -> 409 dance_fence_changed, keptPrivately: true.
    const changed = await f.captureAndUpload(f.dancerA);
    bumpContext = async () => {
      await f.db
        .prepare(
          "UPDATE dance_host_context SET revision=revision+1 WHERE community_id=?",
        )
        .bind(f.communityId)
        .run();
    };
    armedBeforeAtomic = true;
    const changedRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_fence_changed",
        captureId: changed.capture.captureId,
        mediaId: changed.mediaId,
        recordingSha256: changed.recordingSha256,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(changedRes.status, 409);
    const changedBody = (await changedRes.json()) as Record<string, unknown>;
    assert.equal(changedBody.error, "dance_fence_changed");
    assert.equal(changedBody.keptPrivately, true);

    // 2. Capture expired (TTL < offerCutoffAt) while private media is still retained
    //    -> 410 dance_capture_expired, keptPrivately: true.
    const expired = await f.captureAndUpload(f.dancerA);
    assert.ok(expired.capture.expiresAtMs < f.offerCutoffAt);
    const mediaExpRow = await f.db
      .prepare("SELECT expires_at FROM community_media WHERE id=?")
      .bind(expired.mediaId)
      .first<{ expires_at: number }>();
    assert.ok(mediaExpRow);
    assert.ok(expired.capture.expiresAtMs < mediaExpRow.expires_at);

    f.setClock(expired.capture.expiresAtMs + 100);
    const expKeptRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_expired_kept",
        captureId: expired.capture.captureId,
        mediaId: expired.mediaId,
        recordingSha256: expired.recordingSha256,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(expKeptRes.status, 410);
    const expKeptBody = (await expKeptRes.json()) as Record<string, unknown>;
    assert.equal(expKeptBody.error, "dance_capture_expired");
    assert.equal(expKeptBody.keptPrivately, true);

    // 3. Once media expires_at also passes in SQLite DB clock (still before offerCutoffAt) -> 410 dance_capture_expired, keptPrivately: false.
    const dbNowForExpiry = await f.dbNow();
    await f.db
      .prepare("UPDATE community_media SET expires_at=? WHERE id=?")
      .bind(dbNowForExpiry - 1, expired.mediaId)
      .run();
    const expGoneRes = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: f.dancerA,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: "sub_expired_gone",
        captureId: expired.capture.captureId,
        mediaId: expired.mediaId,
        recordingSha256: expired.recordingSha256,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(expGoneRes.status, 410);
    const expGoneBody = (await expGoneRes.json()) as Record<string, unknown>;
    assert.equal(expGoneBody.error, "dance_capture_expired");
    assert.equal(expGoneBody.keptPrivately, false);
  },
);
