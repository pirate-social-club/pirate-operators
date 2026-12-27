// Integration verification for scheduled Dance verdict publication and
// conditional public video release recovery via CommunityPrivateDance.tick()
// and DancePrivateReviewService.reconcilePendingDecisions().
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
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
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  createPrivatePracticeDance,
  type PrivateMediaJob,
} from "../services/community-private-dance.ts";
import { publicSongViews } from "../services/community-public.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import { DancePrivateReviewService } from "../services/dance-private-review.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
  type DancePrivateVerdictPublisher,
} from "../services/dance-private-verdict-publisher.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

function singleSongChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex;
  const blockHash = (number: bigint) =>
    keccak256(stringToHex(`scheduled-recovery-block-${number}`));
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
        args: {
          communityId: p.communityId,
          postId: p.postId,
          authorId: p.authorId,
        },
      });
      const data = encodeAbiParameters(
        [
          { type: "uint8" },
          { type: "uint64" },
          { type: "uint64" },
          { type: "bytes32" },
          { type: "string" },
        ],
        [
          p.kind,
          p.revision,
          p.configurationRevision,
          p.manifestSha256,
          p.manifestURI,
        ],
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
          .find(
            (entry) =>
              entry.publication.postId.toLowerCase() === postId.toLowerCase(),
          );
        if (found) {
          if (functionName === "latestRevision") {
            return found.publication.revision;
          }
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
        .filter(
          (entry) =>
            !args?.communityId ||
            entry.publication.communityId === args.communityId,
        )
        .map((entry, idx) => {
          const p = entry.publication;
          const topics = encodeEventTopics({
            abi: postsAbi,
            eventName: "PostRevisionPublished",
            args: {
              communityId: p.communityId,
              postId: p.postId,
              authorId: p.authorId,
            },
          });
          const data = encodeAbiParameters(
            [
              { type: "uint8" },
              { type: "uint64" },
              { type: "uint64" },
              { type: "bytes32" },
              { type: "string" },
            ],
            [
              p.kind,
              p.revision,
              p.configurationRevision,
              p.manifestSha256,
              p.manifestURI,
            ],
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

function persistedSite(root: string) {
  return new Miniflare({
    modules: true, compatibilityDate: "2026-08-06",
    script: "export default {fetch(){return new Response('fixture')}}",
    d1Databases: ["DB"], d1Persist: join(root, "db"),
    r2Buckets: ["MEDIA"], r2Persist: join(root, "objects"),
  });
}

async function setupScheduledRecoveryFixture(t: {
  after(fn: () => Promise<void> | void): void;
}, persisted?: { root: string; video?: boolean }) {
  const runtime = await communityRuntime(persisted ? { runtime: persistedSite(persisted.root) } : {});
  const origin = "https://dance-recovery.invalid";

  const profilesMigration = await readFile(
    new URL(
      "../apps/community-wizard/infra/migrations/0019_community_profiles.sql",
      import.meta.url,
    ),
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
      await readFile(
        new URL(
          "../packages/community/catalog-phase-rebuild.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
  const sqlFiles = await Promise.all([
    readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0011_manual_rewards.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(
      new URL("../packages/community/catalog-obligation.sql", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0015_community_media.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("../packages/dance/schema.sql", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0022_dance_private_practice.sql",
        import.meta.url,
      ),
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

  const controllerAcct = privateKeyToAccount(`0x${"51".repeat(32)}`);
  const publisherAcct = privateKeyToAccount(`0x${"52".repeat(32)}`);
  const evaluatorAcct = privateKeyToAccount(`0x${"53".repeat(32)}`);
  const learnerAAcct = privateKeyToAccount(`0x${"54".repeat(32)}`);
  const learnerBAcct = privateKeyToAccount(`0x${"55".repeat(32)}`);
  const learnerCAcct = privateKeyToAccount(`0x${"56".repeat(32)}`);
  const learnerDAcct = privateKeyToAccount(`0x${"57".repeat(32)}`);

  const communityKey = h("dance scheduled recovery test community");
  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("dance scheduled recovery recognition"),
    origin: "https://recognition.example",
    signer: addr(71),
    providerBindingSha256: h("provider"),
  };
  const recognitionProfile = {
    ...recognitionBody,
    sha256: hashJson(recognitionBody),
  };

  const activeConfig = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: addr(31),
    communityKey,
    communityId: directoryInstanceId(6343, communityKey),
    installationId: h("dance scheduled recovery installation"),
    configurationRevision: 1,
    postsContract: addr(34),
    controller: controllerAcct.address.toLowerCase(),
    publisher: publisherAcct.address.toLowerCase(),
    operatorPayments: addr(0),
    learningRecords: addr(36),
    app: { label: "Local Dance Recovery", origin },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: evaluatorAcct.address.toLowerCase(),
      recognition: recognitionProfile,
    },
    publisherRevocations: [],
  });
  const communityId = activeConfig.communityId;
  await ensureCommunityIdentity(runtime.db, { communityId, origin });

  const configJson = canonical(activeConfig);
  await runtime.db
    .prepare(
      `INSERT INTO public_configurations(
        community_id,revision,publisher,manifest_uri,manifest_sha256,manifest_json,
        block_number,block_hash,transaction_hash
      ) VALUES(?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      activeConfig.communityId,
      activeConfig.configurationRevision,
      activeConfig.publisher,
      "ipfs://bafyrecovery1",
      hashText(configJson),
      configJson,
      "100",
      hex(100),
      hex(200),
    )
    .run();

  const chain = singleSongChainFixture(activeConfig);
  const audioBytes = new TextEncoder().encode("fixture-recovery-audio-track");
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  const postId = publicId();
  const authorId = publicId();
  const intentSha = h("recovery-song-intent");
  const reservation = h("recovery-song-reservation");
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
    title: "Harbor Signal",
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
      evidenceSha256: h("recovery-evidence"),
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: {
      status: "absent" as const,
      reason: "deferred_for_launch" as const,
    },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: recognitionProfile.namespace,
      profileSha256: recognitionProfile.sha256,
      intentSha256: intentSha,
      reservationId: reservation,
      recordingId: h("recovery-recording"),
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
      .prepare(
        "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
      )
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
    "Your verdict is permanent and may be recorded publicly against the learner wallet.";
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
      publicityPolicyHash: h("recovery-publicity-policy"),
      text: consentText,
      admission: "admitted",
    },
    reviewerConsent: {
      version: reviewerConsentVersion,
      publicityPolicyHash: h("recovery-publicity-policy"),
      termsHash: hashText(reviewerDisclosureText),
      text: reviewerDisclosureText,
      admission: "admitted",
    },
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
  const probeReceipt = canonical({
    schema: "pirate.audio-probe/1",
    audioSha256: audioPin.sha256,
    samples: 7 * 48_000,
    sampleRate: 48_000,
  });
  const probeEvidenceSha256 = hashText(probeReceipt);
  await runtime.db.batch([
    runtime.db
      .prepare(
        "INSERT INTO dance_host_song_keys(community_id,song_key,post_id) VALUES(?,?,?)",
      )
      .bind(communityId, songKey, post.postId),
    runtime.db
      .prepare(
        "INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes) VALUES(?,?,?,?,?)",
      )
      .bind(
        communityId,
        audioPin.sha256,
        probeEvidenceSha256,
        7 * 48_000,
        probeReceipt,
      ),
    runtime.db
      .prepare(
        "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,'','',1,?)",
      )
      .bind(
        communityId,
        songKey,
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
          offerProgramId: null,
          offer: null,
        }),
      ),
  ]);

  const basePublisher = createLocalSimulatedVerdictPublisher({
    source: v2SourceBundle.source,
    sourcePin: v2SourceBundle.sourcePin,
    runtimeCode: v2SourceBundle.runtimeCode,
    songPostIdForKey: (key) => (key === songKey ? post.postId : null),
    baseTimestampSeconds: BigInt(Math.floor((clockMs - 60_000) / 1000)),
  });

  const failingPublishReviewIds = new Set<string>();
  const publishCallsByReview = new Map<string, number>();
  const verdictPublisher: DancePrivateVerdictPublisher = {
    mode: basePublisher.mode,
    source: basePublisher.source,
    ensureReference: basePublisher.ensureReference
      ? (ref) => basePublisher.ensureReference!(ref)
      : undefined,
    publish: async (input) => {
      const id = input.review.reviewId;
      publishCallsByReview.set(id, (publishCallsByReview.get(id) ?? 0) + 1);
      if (failingPublishReviewIds.has(id)) {
        throw new CommunityError("dance_chain_rpc_unavailable", 503);
      }
      return basePublisher.publish(input);
    },
  };

  let seq = 0;
  // Reopen the saved stores with the same simulated chain and no seed writes.
  async function openSite(runtime: Pick<Awaited<ReturnType<typeof communityRuntime>>, "db" | "media" | "dispose">) {
  let closed = false;
  async function close() {
    if (!closed) await runtime.dispose();
    closed = true;
  }
  t.after(close);
  let postingAttempts = 0;
  let failReleaseStagePut = false;
  let releaseStagePutCalls = 0;
  const wrappedBucket: R2Bucket = new Proxy(runtime.media, {
    get(target, prop, receiver) {
      if (prop === "put") {
        return async (
          key: string,
          value: Parameters<R2Bucket["put"]>[1],
          putOpts?: Parameters<R2Bucket["put"]>[2],
        ) => {
          if (key.includes("/rendition/g")) {
            releaseStagePutCalls++;
            if (failReleaseStagePut) {
              throw new Error("r2_transient_put_error");
            }
          }
          return target.put(key, value, putOpts);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const jobs: PrivateMediaJob[] = [];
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
          current: async (_community, id) =>
            dance.media.ports.repository.get(id),
          song: async (_community, key, revision) =>
            dance.media.ports.song(key, revision),
          now: () => clockMs,
        },
      ),
  } as Pick<Fetcher, "fetch">;

  dance = createPrivatePracticeDance({
    db: runtime.db,
    bucket: wrappedBucket,
    ...(persisted?.video && {
      song: async () => ({
        communityId, songKey, songRevision: 1, audioSha256: audioPin.sha256.slice(2),
        durationSamples: 7 * 48_000, title: post.title,
        publication: { postId, manifestSha256: manifestPin.sha256 },
      }),
      video: {
        currentConfiguration: async () => activeConfig, reads,
        posting: () => { postingAttempts++; throw Error("simulated publisher offline"); },
        pin: async () => { postingAttempts++; throw Error("simulated pin offline"); },
      },
    }),
    config: activeConfig,
    reads,
    policy,
    renderer,
    currentConfiguration: async () => structuredClone(activeConfig),
    publicPosting: async () => ({
      allowed: true,
      reason: "test_posting_allowed",
    }),
    enqueue: async (job) => {
      jobs.push(job);
    },
    now: () => clockMs,
    verdictPublisher,
    allowLocalSimulatedVerdictPublisher: true,
  });

  async function drainJobs() {
    while (jobs.length > 0) {
      const job = jobs.shift()!;
      await dance.process(job);
    }
  }

  const context = { communityId, origin };
  const signIn = async (acct: typeof learnerAAcct) => {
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
      if (!reqHeaders.has("x-dance-account")) {
        reqHeaders.set("x-dance-account", opts.user.accountId);
      }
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
      if (error instanceof CommunityError) {
        return Response.json({ error: error.code }, { status: error.status });
      }
      throw error;
    }
  }

  const operator = await signIn(controllerAcct);
  const learnerA = await signIn(learnerAAcct);
  const learnerB = await signIn(learnerBAcct);
  const learnerC = await signIn(learnerCAcct);
  const learnerD = await signIn(learnerDAcct);

  async function recordTake(
    user: Awaited<ReturnType<typeof signIn>>,
    opts: { showPubliclyIfPassed: boolean },
  ) {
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
      consent: {
        version: string;
        termsHash: string;
        publicityPolicyHash: string;
      };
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

    const takeBytes = new Uint8Array(1536).fill(20 + seq);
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

    const body = JSON.stringify({
      commandId: `cmd-sub-${seq}`,
      captureId: capture.captureId,
      mediaId: takeMedia.id,
      recordingSha256: `0x${takeSha}`,
      showPubliclyIfPassed: opts.showPubliclyIfPassed,
      ...(persisted && { publicationConsent: VIDEO_CONSENT }),
    });
    return { capture, takeMedia, body };
  }

  async function recordAndSubmit(user: Awaited<ReturnType<typeof signIn>>, opts: { showPubliclyIfPassed: boolean }) {
    const { capture, takeMedia, body } = await recordTake(user, opts);
    const submitRes = await apiCall("/api/dance/reviews", {
      method: "POST", user, contentType: "application/json", body,
    });
    assert.equal(
      submitRes.status,
      200,
      `submit failed: ${await submitRes.clone().text()}`,
    );
    const receipt = (await submitRes.json()) as DanceReceipt;
    return {
      reviewId: capture.captureId,
      capture,
      mediaId: takeMedia.id,
      receipt,
      user,
    };
  }

  async function postVerdict(
    reviewId: string,
    commandId: string,
    verdict: "pass" | "not_passed",
    revision = 1,
  ) {
    return apiCall(`/api/dance/reviews/${reviewId}/verdict`, {
      method: "POST",
      user: operator,
      contentType: "application/json",
      body: JSON.stringify({
        commandId,
        revision,
        verdict,
        consentVersion: reviewerConsentVersion,
      }),
    });
  }

  return {
    db: runtime.db,
    bucket: runtime.media,
    communityId,
    dance,
    verdictPublisher,
    nowMs: () => clockMs,
    operator,
    learnerA,
    learnerB,
    learnerC,
    learnerD,
    failingPublishReviewIds,
    publishCallsFor: (reviewId: string) =>
      publishCallsByReview.get(reviewId) ?? 0,
    setFailReleaseStagePut: (value: boolean) => {
      failReleaseStagePut = value;
    },
    getReleaseStagePutCalls: () => releaseStagePutCalls,
    close, jobs, postingAttempts: () => postingAttempts,
    apiCall,
    recordTake,
    recordAndSubmit,
    postVerdict,
  };
  }
  async function reopen(root: string) {
    const site = persistedSite(root);
    return openSite({
      db: await site.getD1Database("DB"),
      media: await site.getR2Bucket("MEDIA") as unknown as R2Bucket,
      dispose: () => site.dispose(),
    });
  }
  return { ...await openSite(runtime), reopen };
}

async function returnFixture(t: test.TestContext, video = false) {
  const root = await mkdtemp(join(tmpdir(), "dance-return-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, "original");
  const site = await setupScheduledRecoveryFixture(t, { root: original, video });
  async function copy(from: string, name: string, returnId?: string) {
    const folder = join(root, name);
    await cp(from, folder, { recursive: true });
    if (returnId) {
      const files = (await readdir(join(folder, "db"), { recursive: true })).filter(name => {
        if (!name.endsWith(".sqlite")) return false;
        const db = new DatabaseSync(join(folder, "db", name), { readOnly: true });
        try {
          return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dance_reviews'").get();
        } finally {
          db.close();
        }
      });
      assert.equal(files.length, 1);
      const file = join(folder, "db", files[0]!);
      // A retry of the guarded return has the same identity.
      for (let i = 0; i < 2; i++) {
        const settle: (path: string, now: number, live: undefined, id: string) => void = settleCommunity;
        settle(file, site.nowMs(), undefined, returnId);
      }
    }
    return folder;
  }
  return { site, original, copy };
}

type ReturnedSite = Awaited<ReturnType<Awaited<ReturnType<typeof setupScheduledRecoveryFixture>>["reopen"]>>;
async function memberReview(f: ReturnedSite, id: string, user = f.learnerA) {
  const response = await f.apiCall(`/api/dance/reviews/${id}`, { user });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as DanceReview<PrivateCaptureV2> & {
    publicationChoice: { renewalToken?: string };
  };
}
function visibility(f: ReturnedSite, id: string, commandId: string, revision: number,
  showPubliclyIfPassed: boolean, renewalToken?: string, user = f.learnerA, consent = true) {
  return f.apiCall(`/api/dance/reviews/${id}/visibility`, {
    user, method: "POST", contentType: "application/json",
    body: JSON.stringify({ commandId, revision, showPubliclyIfPassed, renewalToken,
      publicationConsent: consent ? VIDEO_CONSENT : undefined }),
  });
}
async function publicClips(f: ReturnedSite) {
  const res = await f.apiCall("/api/media/feed", { user: null });
  assert.equal(res.status, 200);
  return (await res.json() as { items: { id: string }[] }).items.map(item => item.id).sort();
}
async function tickTwice(f: ReturnedSite, publishing = false) {
  for (let i = 0; i < 2; i++) {
    await f.dance.tick();
    if (!publishing) assert.equal(f.jobs.length, 0);
    // A sweep wakes existing publications. Deliver those jobs too, so the
    // test observes attempted provider work, including a copied winner.
    for (const job of f.jobs.splice(0)) await f.dance.process(job);
  }
}

test("Submit replay for a copied unsubmitted recording cannot authorize sharing on Pass", async t => {
  const { site, original, copy } = await returnFixture(t);
  const { capture, takeMedia, body } = await site.recordTake(site.learnerA, { showPubliclyIfPassed: true });
  const id = capture.captureId;
  const submit = (f: ReturnedSite) => f.apiCall("/api/dance/reviews", {
    method: "POST", user: f.learnerA, contentType: "application/json", body,
  });
  await site.close();
  const snapshot = await copy(original, "before-submit");
  const continuing = await site.reopen(original);
  assert.equal((await submit(continuing)).status, 200);
  assert.equal((await memberReview(continuing, id)).publicationChoice.showPubliclyIfPassed, true);
  await continuing.close();

  const f = await site.reopen(await copy(snapshot, "returned", "6".repeat(64)));
  for (let i = 0; i < 2; i++) assert.equal((await submit(f)).status, 200);
  const awaiting = await memberReview(f, id);
  assert.equal((await f.apiCall(`/api/media/${takeMedia.id}/playback`, { user: f.learnerA })).status, 200);
  assert.equal((await f.postVerdict(id, "replayed-pass", "pass")).status, 200);
  await tickTwice(f);
  const passed = await memberReview(f, id);
  assert.equal(passed.canonical?.verdict, "pass");
  assert.equal(f.getReleaseStagePutCalls(), 0, "replaying Submit must not revive a copied yes");
  assert.equal(awaiting.publicationChoice.showPubliclyIfPassed, false);
  assert.deepEqual(await publicClips(f), []);
  const token = passed.publicationChoice.renewalToken;
  assert.ok(token);
  assert.equal((await visibility(f, id, "renew-replayed", passed.revision, true, token)).status, 200);
  await tickTwice(f);
  assert.equal(f.getReleaseStagePutCalls(), 1);
  assert.equal((await publicClips(f)).length, 1);
  assert.equal(f.publishCallsFor(id), 1);
});

test("twenty older held Dance videos leave a storage turn for the next member", async t => {
  const { site, original, copy } = await returnFixture(t, true);
  const older: string[] = [];
  for (const user of [site.learnerA, site.learnerB, site.learnerC, site.learnerD]) {
    for (let i = 0; i < 5; i++) {
      const { reviewId } = await site.recordAndSubmit(user, { showPubliclyIfPassed: true });
      assert.equal((await site.postVerdict(reviewId, `waiting-pass-${older.length}`, "pass")).status, 200);
      older.push(reviewId);
    }
  }
  const next = crypto.randomUUID();
  const waiting = await site.db.prepare(`UPDATE community_media SET body=json_set(body,'$.waitingSince',?)
    WHERE state='publishing'`).bind(site.nowMs() - 1).run();
  assert.equal(waiting.meta.changes, 20);
  // Another member's ordinary clip at the tail of the same storage queue.
  await site.db.prepare(`INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
    SELECT ?1,community_id,?2,?1,revision,state,purpose,expires_at,ready_at,
      json_set(body,'$.id',?1,'$.accountId',?2,'$.requestId',?1,'$.waitingSince',?3)
    FROM community_media WHERE state='publishing' LIMIT 1`).bind(next, "waiting-member", site.nowMs()).run();
  await site.close();
  const f = await site.reopen(await copy(original, "returned", "7".repeat(64)));
  await f.dance.tick();
  assert.ok(f.jobs.some(job => job.mediaId === next), "the next member must get a storage turn");
  for (const job of f.jobs.splice(0)) await f.dance.process(job);
  assert.equal(f.postingAttempts(), 1);
  const held = await memberReview(f, older[0]!);
  assert.ok(held.publicationChoice.renewalToken);
  assert.equal((await visibility(f, older[0]!, "restore-turn", held.revision, true, held.publicationChoice.renewalToken)).status, 200);
  await f.dance.tick();
  const winner = await f.db.prepare("SELECT released_media_id FROM dance_private_video_releases WHERE review_id=?")
    .bind(older[0]!).first<string>("released_media_id");
  assert.ok(f.jobs.some(job => job.mediaId === winner), "a renewed winner must return to storage");
});

test("a copied yes cannot stage on Pass, repeated return or replay until the learner renews that clip", async t => {
  const { site, original, copy } = await returnFixture(t);
  const take = await site.recordAndSubmit(site.learnerA, { showPubliclyIfPassed: true });
  const id = take.reviewId;
  const kept = await site.recordAndSubmit(site.learnerB, { showPubliclyIfPassed: false });
  const ready = await site.recordAndSubmit(site.learnerC, { showPubliclyIfPassed: true });
  assert.equal((await site.postVerdict(ready.reviewId, "ready-before-copy", "pass")).status, 200);
  const visible = await publicClips(site);
  assert.equal(visible.length, 1);
  await site.close();
  const a = await copy(original, "copy-a");
  const continuing = await site.reopen(original);
  assert.equal((await visibility(continuing, id, "switch-off", 1, false)).status, 200);
  const off = await memberReview(continuing, id);
  assert.equal(off.revision, 2);
  assert.equal(off.publicationChoice.showPubliclyIfPassed, false);
  await continuing.close();

  const first = await copy(a, "first", "1".repeat(64));
  const f = await site.reopen(first);
  const before = await memberReview(f, id);
  const playback = await f.apiCall(`/api/media/${take.mediaId}/playback`, { user: f.learnerA });
  assert.equal(playback.status, 200);
  assert.equal((await playback.arrayBuffer()).byteLength, 1536);
  for (let i = 0; i < 2; i++) assert.equal((await f.postVerdict(id, "pass-restored", "pass")).status, 200);
  assert.equal((await f.postVerdict(kept.reviewId, "pass-private", "pass")).status, 200);
  await tickTwice(f);
  assert.equal(f.getReleaseStagePutCalls(), 0, "copied choice must not stage a rendition");
  assert.equal(before.publicationChoice.showPubliclyIfPassed, false);
  assert.equal(before.receipt.showPubliclyIfPassed, true);
  assert.equal(f.jobs.length, 0);
  assert.deepEqual(await publicClips(f), visible);
  assert.equal(await f.db.prepare("SELECT count(*) n FROM community_media WHERE purpose='public-feed'").first("n"), 1);
  assert.equal(await f.db.prepare("SELECT count(*) n FROM dance_private_video_releases WHERE staged_media_id IS NOT NULL OR staged_rendition_key IS NOT NULL").first("n"), 0);
  const passed = await memberReview(f, id);
  assert.equal(passed.canonical?.verdict, "pass");
  assert.equal(passed.publicationChoice.showPubliclyIfPassed, false);
  const token = passed.publicationChoice.renewalToken;
  assert.ok(token);
  const privateReview = await memberReview(f, kept.reviewId, f.learnerB);
  assert.equal(privateReview.publicationChoice.releaseState, "private_kept");
  assert.equal(privateReview.publicationChoice.renewalToken, undefined);
  assert.equal((await visibility(f, id, "other-account", passed.revision, true, token, f.learnerB)).status, 403);
  assert.equal((await visibility(f, id, "missing-consent", passed.revision, true, token, f.learnerA, false)).status, 400);
  assert.equal((await visibility(f, id, "stale", 1, true, token)).status, 409);
  assert.equal((await visibility(f, id, "old-client", passed.revision, true)).status, 409);
  assert.equal((await visibility(f, id, "approve-first", passed.revision, true, token)).status, 200);
  assert.equal(f.getReleaseStagePutCalls(), 0);
  await f.close();

  const repeated = await site.reopen(await copy(a, "repeat-a", "2".repeat(64)));
  const again = await memberReview(repeated, id);
  assert.ok(again.publicationChoice.renewalToken);
  assert.notEqual(again.publicationChoice.renewalToken, before.publicationChoice.renewalToken);
  assert.equal((await visibility(repeated, id, "old-unsent", 1, true, before.publicationChoice.renewalToken)).status, 409);
  await repeated.close();

  const b = await site.reopen(await copy(first, "second", "3".repeat(64)));
  assert.equal((await visibility(b, id, "approve-first", passed.revision, true, token)).status, 200);
  assert.equal((await visibility(b, id, "never-sent", passed.revision, true, token)).status, 409);
  assert.equal((await b.postVerdict(id, "pass-restored", "pass")).status, 200);
  await tickTwice(b);
  assert.equal(b.getReleaseStagePutCalls(), 0);
  assert.deepEqual(await publicClips(b), visible);
  const after = await memberReview(b, id);
  const fresh = after.publicationChoice.renewalToken;
  assert.ok(fresh && fresh !== token);
  for (let i = 0; i < 2; i++)
    assert.equal((await visibility(b, id, "approve-second", after.revision, true, fresh)).status, 200);
  await tickTwice(b);
  const winner = (await memberReview(b, id)).publicationChoice.releasedMediaId;
  assert.ok(winner);
  assert.deepEqual(await publicClips(b), [...visible, winner].sort());
  assert.equal(b.getReleaseStagePutCalls(), 1);
  assert.equal((await b.bucket.list({ prefix: b.dance.media.prefix(winner) })).objects.length, 1);
  assert.equal(await b.db.prepare("SELECT count(*) n FROM dance_chain_observations WHERE review_id=?").bind(id).first("n"), 1);
  assert.equal(b.publishCallsFor(id), 1);
  t.diagnostic(JSON.stringify({ id, winner, visible, puts: b.getReleaseStagePutCalls(), verdicts: b.publishCallsFor(id) }));
});

test("copied frozen decisions and interrupted stages wait, and turning renewed permission off wins", async t => {
  const { site, original, copy } = await returnFixture(t);
  const pending = await site.recordAndSubmit(site.learnerA, { showPubliclyIfPassed: true });
  const frozen = await site.recordAndSubmit(site.learnerB, { showPubliclyIfPassed: true });
  const staged = await site.recordAndSubmit(site.learnerC, { showPubliclyIfPassed: true });
  site.failingPublishReviewIds.add(frozen.reviewId);
  assert.equal((await site.postVerdict(frozen.reviewId, "frozen-pass", "pass")).status, 503);
  site.failingPublishReviewIds.clear();
  site.setFailReleaseStagePut(true);
  assert.equal((await site.postVerdict(staged.reviewId, "staged-pass", "pass")).status, 503);
  assert.equal(site.getReleaseStagePutCalls(), 1);
  await site.db.prepare("DELETE FROM dance_private_visibility WHERE review_id=?").bind(frozen.reviewId).run();
  await site.close();
  const f = await site.reopen(await copy(original, "restored", "4".repeat(64)));
  await tickTwice(f);
  assert.equal(f.getReleaseStagePutCalls(), 0, "a frozen intent or failed stage must not restart publication");
  const recovered = await memberReview(f, frozen.reviewId, f.learnerB);
  assert.equal(recovered.canonical?.verdict, "pass");
  const id = pending.reviewId;
  const token = (await memberReview(f, id)).publicationChoice.renewalToken;
  assert.ok(token);
  assert.equal((await visibility(f, id, "other-clip", 1, true, recovered.publicationChoice.renewalToken)).status, 409);
  assert.equal((await visibility(f, id, "renew", 1, true, token)).status, 200);
  assert.equal((await visibility(f, id, "revoke", 2, false)).status, 200);
  assert.equal((await visibility(f, id, "renew", 1, true, token)).status, 200);
  assert.equal((await f.postVerdict(id, "revoked-pass", "pass", 3)).status, 200);
  await tickTwice(f);
  assert.equal((await memberReview(f, id)).publicationChoice.releaseState, "private_kept");
  assert.deepEqual(await publicClips(f), []);
  assert.equal(f.getReleaseStagePutCalls(), 0);
  const fresh = await f.recordAndSubmit(f.learnerD, { showPubliclyIfPassed: true });
  assert.equal((await f.postVerdict(fresh.reviewId, "new-pass", "pass")).status, 200);
  assert.equal((await publicClips(f)).length, 1);
  const stage = await memberReview(f, staged.reviewId, f.learnerC);
  assert.ok(stage.publicationChoice.renewalToken);
  await f.db.prepare("UPDATE community_media SET expires_at=1 WHERE id=?").bind(staged.mediaId).run();
  assert.ok(!(await visibility(f, staged.reviewId, "expired", stage.revision, true, stage.publicationChoice.renewalToken, f.learnerC)).ok);
  await f.db.prepare("UPDATE dance_reviews SET local_denied=1 WHERE review_id=?").bind(frozen.reviewId).run();
  assert.ok(!(await visibility(f, frozen.reviewId, "denied", recovered.revision, true, recovered.publicationChoice.renewalToken, f.learnerB)).ok);
});

test("copied publishing Dance winner cannot reach the publisher until renewed and keeps its ID", async t => {
  const { site, original, copy } = await returnFixture(t, true);
  const take = await site.recordAndSubmit(site.learnerA, { showPubliclyIfPassed: true });
  const id = take.reviewId;
  const winner = (f: ReturnedSite) => f.db.prepare(
    "SELECT id FROM community_media WHERE purpose='public-feed' AND state='publishing'").first<string>("id");
  assert.equal((await site.postVerdict(id, "publishing-pass", "pass")).status, 200);
  const initial = await winner(site);
  assert.ok(initial);
  assert.equal(site.jobs.length, 1);
  await site.close();
  const f = await site.reopen(await copy(original, "restored", "5".repeat(64)));
  await tickTwice(f, true);
  assert.equal(f.postingAttempts(), 0, "copied publishing row must wait before provider work");
  assert.equal(f.getReleaseStagePutCalls(), 0);
  assert.equal(f.jobs.length, 0);
  assert.equal(await winner(f), initial);
  const held = await memberReview(f, id);
  assert.equal(held.publicationChoice.showPubliclyIfPassed, false);
  assert.ok(held.publicationChoice.renewalToken);
  assert.equal((await visibility(f, id, "resume", held.revision, true, held.publicationChoice.renewalToken)).status, 200);
  await tickTwice(f, true);
  assert.ok(f.postingAttempts() > 0);
  assert.equal(await winner(f), initial);
  assert.equal(f.getReleaseStagePutCalls(), 0);
  t.diagnostic(JSON.stringify({ id, initial, publisherAttempts: f.postingAttempts() }));
});

test("scheduled tick recovers canonical verdict after interruption before publication with zero duplicate publish or observations on replay", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);
  const take = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: false,
  });

  // Interrupt verdict publication right after dance_decision_intents commits.
  f.failingPublishReviewIds.add(take.reviewId);
  const firstRes = await f.postVerdict(
    take.reviewId,
    "cmd-verdict-interrupted-1",
    "pass",
  );
  assert.equal(firstRes.status, 503);
  assert.equal(f.publishCallsFor(take.reviewId), 1);

  // Verify review stays decision_pending with zero canonical observations.
  const reviewRow = await f.db
    .prepare("SELECT state FROM dance_reviews WHERE review_id=?")
    .bind(take.reviewId)
    .first<{ state: string }>();
  assert.equal(reviewRow?.state, "decision_pending");

  const obsBefore = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM dance_chain_observations WHERE review_id=?",
    )
    .bind(take.reviewId)
    .first<{ count: number }>();
  assert.equal(obsBefore?.count, 0);

  // Fresh commandId is refused with 409 dance_decision_already_pending.
  const freshCmdRes = await f.postVerdict(
    take.reviewId,
    "cmd-verdict-fresh-2",
    "pass",
    1,
  );
  assert.equal(freshCmdRes.status, 409);
  assert.deepEqual(await freshCmdRes.json(), {
    error: "dance_decision_already_pending",
  });

  // Public verdicts readback does not show the unpublished review yet.
  const publicBeforeRes = await f.apiCall("/api/public/dance/verdicts", {
    user: null,
  });
  assert.equal(publicBeforeRes.status, 200);
  const publicBefore = (await publicBeforeRes.json()) as DancePublicVerdictsPage;
  assert.equal(publicBefore.items.length, 0);

  // Publisher recovers; scheduled tick() drains the pending decision.
  f.failingPublishReviewIds.delete(take.reviewId);
  await f.dance.tick();

  // Canonical verdict is now visible via GET /api/public/dance/verdicts and GET /api/dance/reviews/:id.
  const publicAfterRes = await f.apiCall("/api/public/dance/verdicts", {
    user: null,
  });
  assert.equal(publicAfterRes.status, 200);
  const publicAfter = (await publicAfterRes.json()) as DancePublicVerdictsPage;
  assert.equal(publicAfter.items.length, 1);
  assert.equal(publicAfter.items[0]!.reviewId, take.reviewId);
  assert.equal(publicAfter.items[0]!.verdict, "pass");
  assert.equal(
    publicAfter.items[0]!.wallet,
    f.learnerA.wallet.toLowerCase(),
  );

  const reviewAfterRes = await f.apiCall(`/api/dance/reviews/${take.reviewId}`, {
    user: f.learnerA,
  });
  assert.equal(reviewAfterRes.status, 200);
  const reviewAfter = (await reviewAfterRes.json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(reviewAfter.state, "canonical");
  assert.equal(reviewAfter.canonical?.verdict, "pass");
  assert.equal(reviewAfter.canonical?.canonical, true);
  assert.equal(reviewAfter.publicationChoice?.releaseState, "private_kept");

  const publishCountAfterRecovery = f.publishCallsFor(take.reviewId);
  assert.equal(publishCountAfterRecovery, 2);

  // Replay tick() twice more and retry original commandId: zero extra publish() calls or observations.
  await f.dance.tick();
  await f.dance.tick();
  const retryRes = await f.postVerdict(
    take.reviewId,
    "cmd-verdict-interrupted-1",
    "pass",
  );
  assert.equal(retryRes.status, 200);
  const retryReceipt = (await retryRes.json()) as DanceReceipt;
  assert.equal(retryReceipt.commandId, "cmd-verdict-interrupted-1");
  assert.equal(retryReceipt.reviewId, take.reviewId);

  assert.equal(f.publishCallsFor(take.reviewId), publishCountAfterRecovery);
  const obsAfter = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM dance_chain_observations WHERE review_id=?",
    )
    .bind(take.reviewId)
    .first<{ count: number }>();
  assert.equal(obsAfter?.count, 1);
});

test("scheduled tick recovers public video release for showPubliclyIfPassed:true with zero duplicate Posts or staged R2 objects on replay", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);
  const take = await f.recordAndSubmit(f.learnerB, {
    showPubliclyIfPassed: true,
  });

  // Allow canonical verdict publication to succeed, but fail R2 staging during video release.
  f.setFailReleaseStagePut(true);
  const firstRes = await f.postVerdict(
    take.reviewId,
    "cmd-verdict-release-1",
    "pass",
  );
  assert.equal(firstRes.status, 503);
  assert.equal(f.publishCallsFor(take.reviewId), 1);

  // Canonical observation exists, release stays pending/missing, and public feed is empty.
  const obsRow = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM dance_chain_observations WHERE review_id=? AND json_extract(evidence_json,'$.canonical')=1",
    )
    .bind(take.reviewId)
    .first<{ count: number }>();
  assert.equal(obsRow?.count, 1);

  const releaseBefore = await f.db
    .prepare(
      "SELECT release_state, released_media_id FROM dance_private_video_releases WHERE review_id=? AND community_id=?",
    )
    .bind(take.reviewId, f.communityId)
    .first<{ release_state: string; released_media_id: string | null }>();
  assert.ok(
    releaseBefore === null || releaseBefore.release_state === "pending",
    `expected missing or pending release row, got ${releaseBefore?.release_state}`,
  );

  const feedBeforeRes = await f.apiCall("/api/media/feed", { user: null });
  assert.equal(feedBeforeRes.status, 200);
  const feedBefore = (await feedBeforeRes.json()) as {
    items: Array<{ id: string }>;
  };
  assert.equal(feedBefore.items.length, 0);

  // Recover R2 staging and run scheduled tick().
  f.setFailReleaseStagePut(false);
  await f.dance.tick();

  // Verify release settled to released and public video Post is visible in GET /api/media/feed.
  const releaseAfter = await f.db
    .prepare(
      "SELECT release_state, released_media_id FROM dance_private_video_releases WHERE review_id=? AND community_id=?",
    )
    .bind(take.reviewId, f.communityId)
    .first<{ release_state: string; released_media_id: string | null }>();
  assert.equal(releaseAfter?.release_state, "released");
  assert.ok(releaseAfter?.released_media_id);
  const releasedMediaId = releaseAfter!.released_media_id!;

  const feedAfterRes = await f.apiCall("/api/media/feed", { user: null });
  assert.equal(feedAfterRes.status, 200);
  const feedAfter = (await feedAfterRes.json()) as {
    items: Array<{ id: string }>;
  };
  assert.equal(feedAfter.items.length, 1);
  assert.equal(feedAfter.items[0]!.id, releasedMediaId);
  assert.equal(f.publishCallsFor(take.reviewId), 1);

  const releasePrefix = f.dance.media.prefix(releasedMediaId);
  const r2AfterRecovery = await f.bucket.list({ prefix: releasePrefix });
  const r2KeysAfterRecovery = r2AfterRecovery.objects.map((o) => o.key).sort();
  assert.equal(r2KeysAfterRecovery.length, 1);
  const stagePutCallsAfterRecovery = f.getReleaseStagePutCalls();

  // Replay tick() twice more and retry original commandId: zero duplicate Posts, community_media rows, or staged R2 objects.
  await f.dance.tick();
  await f.dance.tick();
  const retryRes = await f.postVerdict(
    take.reviewId,
    "cmd-verdict-release-1",
    "pass",
  );
  assert.equal(retryRes.status, 200);

  const feedReplayRes = await f.apiCall("/api/media/feed", { user: null });
  assert.equal(feedReplayRes.status, 200);
  const feedReplay = (await feedReplayRes.json()) as {
    items: Array<{ id: string }>;
  };
  assert.equal(feedReplay.items.length, 1);
  assert.equal(feedReplay.items[0]!.id, releasedMediaId);

  const mediaRows = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM community_media WHERE community_id=? AND purpose='public-feed'",
    )
    .bind(f.communityId)
    .first<{ count: number }>();
  assert.equal(mediaRows?.count, 1);

  const r2AfterReplay = await f.bucket.list({ prefix: releasePrefix });
  assert.deepEqual(
    r2AfterReplay.objects.map((o) => o.key).sort(),
    r2KeysAfterRecovery,
  );
  assert.equal(f.getReleaseStagePutCalls(), stagePutCallsAfterRecovery);
  assert.equal(f.publishCallsFor(take.reviewId), 1);
});

test("scheduled tick isolates per-review errors and preserves private_kept and not_applicable non-release verdicts across replays", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);

  // Submit two public-on Pass candidates and sort by reviewId so the failing
  // review is guaranteed to be scanned first in ORDER BY r.review_id ASC.
  const pubCandidate1 = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: true,
  });
  const pubCandidate2 = await f.recordAndSubmit(f.learnerB, {
    showPubliclyIfPassed: true,
  });
  const [failingTake, recoveringPublicTake] =
    pubCandidate1.reviewId < pubCandidate2.reviewId
      ? [pubCandidate1, pubCandidate2]
      : [pubCandidate2, pubCandidate1];

  const privatePassTake = await f.recordAndSubmit(f.learnerC, {
    showPubliclyIfPassed: false,
  });
  const notPassedTake = await f.recordAndSubmit(f.learnerD, {
    showPubliclyIfPassed: true,
  });

  // Interrupt all four verdicts before canonical publication.
  for (const id of [
    failingTake.reviewId,
    recoveringPublicTake.reviewId,
    privatePassTake.reviewId,
    notPassedTake.reviewId,
  ]) {
    f.failingPublishReviewIds.add(id);
  }
  assert.equal(
    (await f.postVerdict(failingTake.reviewId, "cmd-iso-fail-a", "pass"))
      .status,
    503,
  );
  assert.equal(
    (
      await f.postVerdict(
        recoveringPublicTake.reviewId,
        "cmd-iso-pass-b",
        "pass",
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await f.postVerdict(
        privatePassTake.reviewId,
        "cmd-iso-private-c",
        "pass",
      )
    ).status,
    503,
  );
  assert.equal(
    (
      await f.postVerdict(
        notPassedTake.reviewId,
        "cmd-iso-notpassed-d",
        "not_passed",
      )
    ).status,
    503,
  );

  // Keep failingTake broken while allowing the other three reviews to recover.
  f.failingPublishReviewIds.delete(recoveringPublicTake.reviewId);
  f.failingPublishReviewIds.delete(privatePassTake.reviewId);
  f.failingPublishReviewIds.delete(notPassedTake.reviewId);

  await f.dance.tick();

  // Media recovery cursor row must still be persisted despite failingTake's error.
  const cursorRow = await f.db
    .prepare(
      "SELECT revision FROM community_media_recovery WHERE community_id=?",
    )
    .bind(f.communityId)
    .first<{ revision: number }>();
  assert.ok(cursorRow, "expected community_media_recovery cursor to be recorded");

  // Failing review A stays pending without blocking review B, C, or D.
  const failObs = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM dance_chain_observations WHERE review_id=?",
    )
    .bind(failingTake.reviewId)
    .first<{ count: number }>();
  assert.equal(failObs?.count, 0);

  // Review B (ordered after failing review A) reconciled to canonical + released.
  const revB = (await (
    await f.apiCall(`/api/dance/reviews/${recoveringPublicTake.reviewId}`, {
      user: recoveringPublicTake.user,
    })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revB.state, "canonical");
  assert.equal(revB.canonical?.verdict, "pass");
  assert.equal(revB.publicationChoice?.releaseState, "released");
  assert.ok(revB.publicationChoice?.releasedMediaId);

  // Review C (showPubliclyIfPassed: false, Pass) settled to private_kept with no public Post.
  const revC = (await (
    await f.apiCall(`/api/dance/reviews/${privatePassTake.reviewId}`, {
      user: privatePassTake.user,
    })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revC.state, "canonical");
  assert.equal(revC.canonical?.verdict, "pass");
  assert.equal(revC.publicationChoice?.releaseState, "private_kept");
  assert.equal(revC.publicationChoice?.releasedMediaId, null);

  // Review D (not_passed) settled to not_applicable with no public Post.
  const revD = (await (
    await f.apiCall(`/api/dance/reviews/${notPassedTake.reviewId}`, {
      user: notPassedTake.user,
    })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(revD.state, "canonical");
  assert.equal(revD.canonical?.verdict, "not_passed");
  assert.equal(revD.publicationChoice?.releaseState, "not_applicable");
  assert.equal(revD.publicationChoice?.releasedMediaId, null);

  // Only review B has a public video Post in GET /api/media/feed.
  const feed1 = (await (
    await f.apiCall("/api/media/feed", { user: null })
  ).json()) as { items: Array<{ id: string }> };
  assert.equal(feed1.items.length, 1);
  assert.equal(feed1.items[0]!.id, revB.publicationChoice!.releasedMediaId);

  const pubCountB = f.publishCallsFor(recoveringPublicTake.reviewId);
  const pubCountC = f.publishCallsFor(privatePassTake.reviewId);
  const pubCountD = f.publishCallsFor(notPassedTake.reviewId);

  // Repeated tick() replays keep private_kept and not_applicable free of public Posts
  // and do not re-publish already settled verdicts.
  await f.dance.tick();
  await f.dance.tick();

  const feedReplay = (await (
    await f.apiCall("/api/media/feed", { user: null })
  ).json()) as { items: Array<{ id: string }> };
  assert.equal(feedReplay.items.length, 1);
  assert.equal(feedReplay.items[0]!.id, revB.publicationChoice!.releasedMediaId);

  assert.equal(f.publishCallsFor(recoveringPublicTake.reviewId), pubCountB);
  assert.equal(f.publishCallsFor(privatePassTake.reviewId), pubCountC);
  assert.equal(f.publishCallsFor(notPassedTake.reviewId), pubCountD);
});

test("cursor advancement reconciles pending review beyond limit stuck items and tick persists scoped decision cursor", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);

  const cand1 = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: true,
  });
  const cand2 = await f.recordAndSubmit(f.learnerB, {
    showPubliclyIfPassed: true,
  });
  const [stuckTake, readyTake] =
    cand1.reviewId < cand2.reviewId ? [cand1, cand2] : [cand2, cand1];

  f.failingPublishReviewIds.add(stuckTake.reviewId);
  f.failingPublishReviewIds.add(readyTake.reviewId);
  assert.equal(
    (await f.postVerdict(stuckTake.reviewId, "cmd-cur-stuck", "pass")).status,
    503,
  );
  assert.equal(
    (await f.postVerdict(readyTake.reviewId, "cmd-cur-ready", "pass")).status,
    503,
  );

  // Keep stuckTake failing while readyTake (ordered after stuckTake) is recoverable.
  f.failingPublishReviewIds.delete(readyTake.reviewId);

  // Page 1 with limit=1 scans only stuckTake, fails it, and advances nextAfterReviewId.
  const page1 = await DancePrivateReviewService.reconcilePendingDecisions({
    db: f.db,
    communityId: f.communityId,
    catalogue: f.dance.privateV2!,
    media: f.dance.media,
    verdictPublisher: f.verdictPublisher,
    now: f.nowMs,
    limit: 1,
  });
  assert.deepEqual(page1, {
    scanned: 1,
    reconciled: 0,
    failed: 1,
    errors: [
      {
        reviewId: stuckTake.reviewId,
        stage: "verdict",
        code: "dance_chain_rpc_unavailable",
      },
    ],
    nextAfterReviewId: stuckTake.reviewId,
  });

  // Persist that cursor under the scoped key used by CommunityPrivateDance.tick()
  // and prove tick() resumes past stuckTake without re-attempting it, reconciles
  // readyTake, and updates the cursor revision via CAS.
  const cursorKey = `dance-decisions:${f.communityId}`;
  await f.db
    .prepare("INSERT INTO community_media_recovery VALUES(?,?,0)")
    .bind(cursorKey, page1.nextAfterReviewId)
    .run();

  const stuckCallsBeforeTick = f.publishCallsFor(stuckTake.reviewId);
  await f.dance.tick();

  assert.equal(
    f.publishCallsFor(stuckTake.reviewId),
    stuckCallsBeforeTick,
    "tick must skip stuckTake when resuming from persisted decision cursor",
  );
  const readyReview = (await (
    await f.apiCall(`/api/dance/reviews/${readyTake.reviewId}`, {
      user: readyTake.user,
    })
  ).json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(readyReview.state, "canonical");
  assert.equal(readyReview.canonical?.verdict, "pass");
  assert.equal(readyReview.publicationChoice?.releaseState, "released");
  assert.ok(readyReview.publicationChoice?.releasedMediaId);

  const cursorAfterTick = await f.db
    .prepare(
      "SELECT after_id, revision FROM community_media_recovery WHERE community_id=?",
    )
    .bind(cursorKey)
    .first<{ after_id: string; revision: number }>();
  assert.deepEqual(cursorAfterTick, { after_id: "", revision: 1 });
});

test("authority loss from current() between verdict publication and video release propagates without running release", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);
  const take = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: true,
  });

  f.failingPublishReviewIds.add(take.reviewId);
  assert.equal(
    (await f.postVerdict(take.reviewId, "cmd-auth-loss-1", "pass")).status,
    503,
  );
  f.failingPublishReviewIds.delete(take.reviewId);

  // current() passes before the SQL query (call 1) and before verdict publication
  // (call 2), then fails between verdict publication and video release (call 3).
  let currentCalls = 0;
  const losingCurrent = async () => {
    currentCalls++;
    if (currentCalls === 3) {
      throw new CommunityError("authority_lost_between_steps", 409);
    }
  };

  await assert.rejects(
    () =>
      DancePrivateReviewService.reconcilePendingDecisions({
        db: f.db,
        communityId: f.communityId,
        catalogue: f.dance.privateV2!,
        media: f.dance.media,
        verdictPublisher: f.verdictPublisher,
        now: f.nowMs,
        current: losingCurrent,
      }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "authority_lost_between_steps" &&
      error.status === 409,
  );
  assert.equal(currentCalls, 3);

  // Canonical verdict observation committed before authority loss, while video
  // release was never executed and public feed remains empty.
  const obsRow = await f.db
    .prepare(
      "SELECT COUNT(*) AS count FROM dance_chain_observations WHERE review_id=? AND json_extract(evidence_json,'$.canonical')=1",
    )
    .bind(take.reviewId)
    .first<{ count: number }>();
  assert.equal(obsRow?.count, 1);

  const releaseRow = await f.db
    .prepare(
      "SELECT release_state FROM dance_private_video_releases WHERE review_id=? AND community_id=?",
    )
    .bind(take.reviewId, f.communityId)
    .first<{ release_state: string }>();
  assert.equal(releaseRow, null);
  assert.equal(f.getReleaseStagePutCalls(), 0);

  const feed = (await (
    await f.apiCall("/api/media/feed", { user: null })
  ).json()) as { items: Array<{ id: string }> };
  assert.equal(feed.items.length, 0);
});

test("repeated pending ticks report per-review error codes without resending transaction and reconcile once on finality", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);
  const take = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: true,
  });

  // Fail initial inline verdict publish so the decision intent is persisted
  // without a canonical observation.
  f.failingPublishReviewIds.add(take.reviewId);
  assert.equal(
    (await f.postVerdict(take.reviewId, "cmd-pending-no-resend", "pass")).status,
    503,
  );
  f.failingPublishReviewIds.delete(take.reviewId);

  // Wrap verdictPublisher to model a transaction broadcast once on the first
  // recovery tick, remaining pending finality on subsequent ticks without
  // resending, and becoming safe on tick 4.
  let txBroadcastCount = 0;
  let finalitySafe = false;
  let cachedEvidence: Awaited<
    ReturnType<DancePrivateVerdictPublisher["publish"]>
  > | null = null;
  const pendingPublisher: DancePrivateVerdictPublisher = {
    mode: f.verdictPublisher.mode,
    source: f.verdictPublisher.source,
    publish: async (input) => {
      if (!cachedEvidence) {
        txBroadcastCount++;
        cachedEvidence = await f.verdictPublisher.publish(input);
      }
      if (!finalitySafe) {
        throw new CommunityError("dance_verdict_finality_pending", 503);
      }
      return cachedEvidence;
    },
  };

  for (let tickIdx = 0; tickIdx < 3; tickIdx++) {
    const res = await DancePrivateReviewService.reconcilePendingDecisions({
      db: f.db,
      communityId: f.communityId,
      catalogue: f.dance.privateV2!,
      media: f.dance.media,
      verdictPublisher: pendingPublisher,
      now: f.nowMs,
    });
    assert.deepEqual(res, {
      scanned: 1,
      reconciled: 0,
      failed: 1,
      errors: [
        {
          reviewId: take.reviewId,
          stage: "verdict",
          code: "dance_verdict_finality_pending",
        },
      ],
      nextAfterReviewId: "",
    });
    assert.equal(
      txBroadcastCount,
      1,
      "repeated pending ticks must not resend the verdict transaction",
    );
    assert.equal(f.getReleaseStagePutCalls(), 0);
  }

  // Once safe finality arrives, the next sweep observes the canonical verdict
  // and releases the public video once, and a follow-up sweep is a zero-work no-op.
  finalitySafe = true;
  const finalRes = await DancePrivateReviewService.reconcilePendingDecisions({
    db: f.db,
    communityId: f.communityId,
    catalogue: f.dance.privateV2!,
    media: f.dance.media,
    verdictPublisher: pendingPublisher,
    now: f.nowMs,
  });
  assert.deepEqual(finalRes, {
    scanned: 1,
    reconciled: 1,
    failed: 0,
    errors: [],
    nextAfterReviewId: "",
  });
  assert.equal(txBroadcastCount, 1);

  const noopRes = await DancePrivateReviewService.reconcilePendingDecisions({
    db: f.db,
    communityId: f.communityId,
    catalogue: f.dance.privateV2!,
    media: f.dance.media,
    verdictPublisher: pendingPublisher,
    now: f.nowMs,
  });
  assert.deepEqual(noopRes, {
    scanned: 0,
    reconciled: 0,
    failed: 0,
    errors: [],
    nextAfterReviewId: "",
  });
  assert.equal(txBroadcastCount, 1);
  assert.equal(f.getReleaseStagePutCalls(), 1);
});

test("reconcilePendingDecisions maps ordinary thrown errors to dance_recovery_failed and retains typed CommunityError codes", async (t) => {
  const f = await setupScheduledRecoveryFixture(t);
  const take = await f.recordAndSubmit(f.learnerA, {
    showPubliclyIfPassed: false,
  });

  f.failingPublishReviewIds.add(take.reviewId);
  assert.equal(
    (await f.postVerdict(take.reviewId, "cmd-err-code-check", "pass")).status,
    503,
  );
  f.failingPublishReviewIds.delete(take.reviewId);

  const untrustedPublisher: DancePrivateVerdictPublisher = {
    mode: f.verdictPublisher.mode,
    source: f.verdictPublisher.source,
    publish: async () => {
      throw new Error("untrusted raw upstream detail");
    },
  };
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => logged.push(String(line)));
  const ordinaryRes = await DancePrivateReviewService.reconcilePendingDecisions({
    db: f.db,
    communityId: f.communityId,
    catalogue: f.dance.privateV2!,
    media: f.dance.media,
    verdictPublisher: untrustedPublisher,
    now: f.nowMs,
  });
  assert.deepEqual(ordinaryRes, {
    scanned: 1,
    reconciled: 0,
    failed: 1,
    errors: [
      {
        reviewId: take.reviewId,
        stage: "verdict",
        code: "dance_recovery_failed",
      },
    ],
    nextAfterReviewId: "",
  });

  // The operator can read why it does not finish, once a minute however often it is tried.
  const reason = (error: string, message: string) => ({
    level: "error", event: "unnamed_error", route: "dance verdict", error, message,
  });
  const tryWith = (error: Error) =>
    DancePrivateReviewService.reconcilePendingDecisions({
      db: f.db,
      communityId: f.communityId,
      catalogue: f.dance.privateV2!,
      media: f.dance.media,
      verdictPublisher: { ...untrustedPublisher, publish: async () => { throw error; } },
      now: f.nowMs,
    });
  await tryWith(new Error("untrusted raw upstream detail"));
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [reason("Error", "untrusted raw upstream detail")]);
  logged.length = 0;
  await tryWith(new CommunityError("dance_v2_historical_runtime_changed", 503));
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [reason("Error", "dance_v2_historical_runtime_changed")]);
  logged.length = 0;

  const typedPublisher: DancePrivateVerdictPublisher = {
    mode: f.verdictPublisher.mode,
    source: f.verdictPublisher.source,
    publish: async () => {
      throw new CommunityError("dance_verdict_finality_pending", 503);
    },
  };
  const typedRes = await DancePrivateReviewService.reconcilePendingDecisions({
    db: f.db,
    communityId: f.communityId,
    catalogue: f.dance.privateV2!,
    media: f.dance.media,
    verdictPublisher: typedPublisher,
    now: f.nowMs,
  });
  assert.deepEqual(typedRes, {
    scanned: 1,
    reconciled: 0,
    failed: 1,
    errors: [
      {
        reviewId: take.reviewId,
        stage: "verdict",
        code: "dance_verdict_finality_pending",
      },
    ],
    nextAfterReviewId: "",
  });
  // Waiting for the safe block is ordinary.
  assert.deepEqual(logged, []);
});
