// Focused backend verification for private-v2 participant submission, 7-day
// review deadline anchored to server upload seal (including delayed submission
// and expiry), explicit shareVideo choice, non-self authorized operator queue
// and private playback, dynamic operator revocation, signed-out 401, and
// unrelated-member 403.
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
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { ensureCommunityIdentity, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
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
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  createPrivatePracticeDance,
  type PrivateMediaJob,
} from "../services/community-private-dance.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import { publicSongViews } from "../services/community-public.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) =>
  `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function singleSongChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex,
    blockHash = (number: bigint) =>
      keccak256(stringToHex(`private-sub-block-${number}`));
  const raws: Hex[] = [];
  let mined = false;
  function decode(raw: Hex) {
    const tx = parseTransaction(raw),
      call = decodeFunctionData({ abi: postsAbi, data: tx.data! });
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
    getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string } = {}) => {
      const n = blockTag === "safe" ? 100n : blockNumber ?? 100n;
      return {
        number: n,
        hash: blockHash(n),
        timestamp: BigInt(Math.floor(Date.now() / 1000)),
      };
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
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
        logs: [{ address: config.postsContract, topics, data, blockNumber: 100n, blockHash: blockHash(100n), transactionHash: found.hash, logIndex: 0 }],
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
        const found = raws.map(decode).find((entry) => entry.publication.postId.toLowerCase() === postId.toLowerCase());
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
    profile: { address: config.postsContract, runtimeCodeHash: keccak256(code), deploymentBlock: 1n },
    mine: () => {
      mined = true;
    },
  };
}

async function setupFixture(
  t: { after(fn: () => Promise<void> | void): void },
  /** The database as the Dance service sees it. */
  seen: (db: D1Database) => D1Database = (db) => db,
) {
  const runtime = await communityRuntime();
  t.after(async () => {
    await runtime.dispose();
  });
  const origin = "https://dance-private-sub.invalid";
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
    readFile(new URL("../packages/community/catalog-obligation.sql", import.meta.url), "utf8"),
    readFile(new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url), "utf8"),
    readFile(new URL("../packages/dance/schema.sql", import.meta.url), "utf8"),
    readFile(new URL("../apps/community-wizard/infra/migrations/0022_dance_private_practice.sql", import.meta.url), "utf8"),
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

  const controller = privateKeyToAccount(`0x${"41".repeat(32)}`),
    newController = privateKeyToAccount(`0x${"42".repeat(32)}`),
    publisher = privateKeyToAccount(`0x${"43".repeat(32)}`),
    evaluator = privateKeyToAccount(`0x${"44".repeat(32)}`),
    member1 = privateKeyToAccount(`0x${"45".repeat(32)}`),
    member2 = privateKeyToAccount(`0x${"46".repeat(32)}`);

  const communityKey = h("private submission test community"),
    recognitionBody = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: h("private submission recognition"),
      origin: "https://recognition.example",
      signer: addr(71),
      providerBindingSha256: h("provider"),
    },
    recognitionProfile = { ...recognitionBody, sha256: hashJson(recognitionBody) };

  const makeConfig = (revision: number, controllerAddr: `0x${string}`) =>
    parseWeb2Configuration({
      schema: "pirate.community-config/4",
      chainId: 6343,
      directory: addr(31),
      communityKey,
      communityId: directoryInstanceId(6343, communityKey),
      installationId: h("private submission installation"),
      configurationRevision: revision,
      postsContract: addr(34),
      controller: controllerAddr.toLowerCase(),
      publisher: publisher.address.toLowerCase(),
      operatorPayments: addr(0),
      learningRecords: addr(36),
      app: { label: "Local Dance Submission", origin },
      feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
      policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: evaluator.address.toLowerCase(),
        recognition: recognitionProfile,
      },
      publisherRevocations: [],
    });

  let activeConfig = makeConfig(1, controller.address);
  await ensureCommunityIdentity(runtime.db, { communityId: activeConfig.communityId, origin });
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
        `ipfs://bafyprivatesub${cfg.configurationRevision}`,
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
  const postId = publicId(),
    authorId = publicId(),
    intentSha = h("song-intent"),
    reservation = h("song-reservation");
  const post = {
    schema: "pirate.community-post/4" as const,
    chainId: 6343,
    postsContract: activeConfig.postsContract,
    communityId: activeConfig.communityId,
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
  const rawTx = await publisher.signTransaction({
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
    runtime.db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)").bind("catalog_author", publicId(), 1),
    runtime.db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind("sub_1", "catalog_author", post.authorId, post.postId, "idem_1", h("req_1"), "{}", addr(91), "{}", audioPin.sha256, audioPin.byteLength, "songs/sub_1.mp3", "sealed", 1, 1),
    runtime.db
      .prepare(
        `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .bind("job_1", "sub_1", h("input_1"), JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }), "published", 1, 1, 1),
    runtime.db
      .prepare(
        `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json) VALUES(?,?,?,?,?,?)`,
      )
      .bind("job_1", JSON.stringify({ communityId: activeConfig.communityId }), intentSha, reservation, "complete", "{}"),
  ]);

  const songKey = songKeyOf({
    chainId: 6343,
    posts: activeConfig.postsContract,
    communityId: activeConfig.communityId,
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
      .bind(activeConfig.communityId, songKey, post.postId),
    runtime.db
      .prepare(
        "INSERT INTO dance_host_audio_probes(community_id,audio_sha256,evidence_sha256,samples,receipt_bytes) VALUES(?,?,?,?,?)",
      )
      .bind(
        activeConfig.communityId,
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
        activeConfig.communityId,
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

  let clockMs = Date.now();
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

  dance = createPrivatePracticeDance({
    db: seen(runtime.db),
    bucket: runtime.media,
    config: activeConfig,
    reads,
    policy,
    renderer,
    currentConfiguration: async () => structuredClone(activeConfig),
    enqueue: async (job) => {
      jobs.push(job);
    },
    now: () => clockMs,
  });

  const context = { communityId: activeConfig.communityId, origin };
  const signIn = async (acct: typeof member2) => {
    const challenge = await loginChallenge(runtime.db, context, acct.address);
    const sig = await acct.signMessage({ message: challenge.message });
    const session = await loginVerify(
      runtime.db,
      context,
      challenge.id,
      sig,
      verifyLoginOffline,
    );
    const cookiePair = session.cookie.split(";")[0]!;
    const rawToken = cookiePair.slice("__Host-community_session=".length);
    const row = await runtime.db
      .prepare("SELECT account_id FROM community_sessions WHERE session_hash=?")
      .bind(hashText(rawToken))
      .first<{ account_id: string }>();
    assert.ok(row);
    return {
      accountId: row.account_id,
      cookie: cookiePair,
      csrf: session.csrf,
      wallet: acct.address,
    };
  };

  const apiCall = async (
    path: string,
    init: {
      method?: string;
      user?: { accountId: string; cookie: string; csrf: string } | null;
      omitAccountHeader?: boolean;
      extraHeaders?: Record<string, string>;
      body?: Uint8Array | string;
      contentType?: string;
    } = {},
  ) => {
    const method = init.method ?? "GET";
    const headers = new Headers();
    if (init.user) {
      headers.set("cookie", init.user.cookie);
      if (!init.omitAccountHeader) headers.set("x-dance-account", init.user.accountId);
      if (method !== "GET" && method !== "HEAD") {
        headers.set("origin", origin);
        headers.set("x-csrf-token", init.user.csrf);
      }
    }
    if (init.contentType) headers.set("content-type", init.contentType);
    for (const [k, v] of Object.entries(init.extraHeaders ?? {})) headers.set(k, v);
    const req = new Request(`${origin}${path}`, {
      method,
      headers,
      body:
        init.body instanceof Uint8Array
          ? new Blob([new Uint8Array(init.body)])
          : init.body,
    });
    try {
      const res = await dance.fetch(req, context, new Headers());
      assert.ok(res);
      return res;
    } catch (error) {
      if (error instanceof CommunityError) {
        return Response.json({ error: error.code }, { status: error.status });
      }
      throw error;
    }
  };

  const target = {
    communityId: activeConfig.communityId,
    songKey,
    songRevision: 1,
    audioSha256: audioPin.sha256,
    reference: null,
    offerId: null,
  };

  return {
    runtime,
    dance,
    jobs,
    policy,
    target,
    songKey,
    controller,
    newController,
    member1,
    member2,
    signIn,
    apiCall,
    getNow: () => clockMs,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    rotateController: async () => {
      activeConfig = makeConfig(2, newController.address);
      await insertConfig(activeConfig);
    },
  };
}

async function recordAndSealTake(
  f: Awaited<ReturnType<typeof setupFixture>>,
  user: { accountId: string; cookie: string; csrf: string },
  label: string,
) {
  const capRes = await f.apiCall("/api/dance/captures", {
    method: "POST",
    user,
    contentType: "application/json",
    body: JSON.stringify({
      version: "pirate.dance-capture-request/2",
      commandId: `cmd-cap-${label}`,
      target: f.target,
      publication: { kind: "private" },
      consent: {
        accepted: true,
        version: f.policy.consent.version,
        termsHash: f.policy.consent.termsHash,
        publicityPolicyHash: f.policy.consent.publicityPolicyHash,
      },
    }),
  });
  assert.equal(capRes.status, 200, await capRes.clone().text());
  const capture = (await capRes.json()) as PrivateCaptureV2;

  const mp4Bytes = new TextEncoder().encode(`rendered-mp4-take-${label}`);
  const recordingDigest = await sha256(mp4Bytes);
  const reserveRes = await f.apiCall("/api/media", {
    method: "POST",
    user,
    contentType: "application/json",
    extraHeaders: {
      "x-dance-capture-id": capture.captureId,
      "x-dance-capture-hash": capture.captureHash,
    },
    body: JSON.stringify({
      requestId: `req-media-${label}`,
      songKey: capture.songKey,
      songRevision: capture.songRevision,
      recordingSha256: recordingDigest,
      bytes: mp4Bytes.byteLength,
      startSample: capture.startSample,
      durationSamples: capture.durationSamples,
      purpose: "private-review",
      publicConsent: false,
    }),
  });
  assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
  const reserved = (await reserveRes.json()) as { id: string };

  const sealedAtExpected = f.getNow();
  const uploadRes = await f.apiCall(`/api/media/${reserved.id}/upload`, {
    method: "PUT",
    user,
    contentType: "application/octet-stream",
    body: mp4Bytes,
  });
  assert.equal(uploadRes.status, 200, await uploadRes.clone().text());

  const job = f.jobs.pop();
  assert.ok(job, "expected queued render job");
  await f.dance.process(job);

  const statusRes = await f.apiCall(`/api/media/${reserved.id}`, { user });
  assert.equal(statusRes.status, 200);
  const status = (await statusRes.json()) as {
    state: string;
    ready?: { sealedAt?: number };
  };
  assert.equal(status.state, "ready");
  assert.equal(status.ready?.sealedAt, sealedAtExpected);

  return {
    capture,
    mediaId: reserved.id,
    recordingSha256: `0x${recordingDigest}`,
    mp4Bytes,
    sealedAtMs: sealedAtExpected,
  };
}

function assertBlindOperatorPayload(
  rawJson: string,
  participantAccountId: string,
  participantWallet: string,
) {
  const lower = rawJson.toLowerCase();
  assert.equal(lower.includes(participantAccountId.toLowerCase()), false, "operator JSON must omit participant accountId");
  assert.equal(lower.includes(participantWallet.toLowerCase()), false, "operator JSON must omit participant wallet");
  for (const forbidden of [
    "learner",
    "accountid",
    "wallet",
    "consent",
    "showpubliclyifpassed",
    "sharevideo",
  ]) {
    assert.equal(lower.includes(forbidden), false, `operator JSON must omit ${forbidden}`);
  }
}

test("delayed private-v2 submit within valid pre-Submit window anchors 7-day deadline to upload seal, survives past short capture expiry, uses blind operator projection, and denies 401/403", async (t) => {
  const f = await setupFixture(t);

  // The upload places kept for the owner go to the controller's account, whoever signed in first.
  const unrelated = await f.signIn(f.member1);
  assert.equal((await f.dance.media.places()).owner, undefined);
  const operator = await f.signIn(f.controller);
  const participant = await f.signIn(f.member2);
  assert.equal((await f.dance.media.places()).owner, operator.accountId);

  // Catalogue reports owner=true only for current authorized controller.
  const opCat = await f.apiCall(`/api/dance/catalogue?songKey=${f.songKey}`, { user: operator });
  assert.equal(opCat.status, 200);
  assert.equal(((await opCat.json()) as { owner: boolean }).owner, true);
  const pCat = await f.apiCall(`/api/dance/catalogue?songKey=${f.songKey}`, { user: participant });
  assert.equal(pCat.status, 200);
  assert.equal(((await pCat.json()) as { owner: boolean }).owner, false);

  const take = await recordAndSealTake(f, participant, "delayed-submit");

  // Missing explicit showPubliclyIfPassed boolean fails closed.
  const missingSwitch = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: participant,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-missing-switch",
      captureId: take.capture.captureId,
      mediaId: take.mediaId,
      recordingSha256: take.recordingSha256,
    }),
  });
  assert.equal(missingSwitch.status, 400);

  // Delay submission by 5 minutes (within the 10-minute captureTtlMs pre-Submit window).
  const preSubmitDelayMs = 5 * 60_000;
  f.advanceMs(preSubmitDelayMs);
  const submittedAtExpected = f.getNow();
  assert.ok(submittedAtExpected < take.capture.expiresAtMs);

  const accessWithinWindow = await f.apiCall(`/api/dance/captures/${take.capture.captureId}/access`, {
    user: participant,
  });
  assert.equal(accessWithinWindow.status, 200);

  const submitBody = JSON.stringify({
    commandId: "cmd-submit-delayed-1",
    captureId: take.capture.captureId,
    mediaId: take.mediaId,
    recordingSha256: take.recordingSha256,
    showPubliclyIfPassed: true,
  });
  const submitRes = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: participant,
    contentType: "application/json",
    body: submitBody,
  });
  assert.equal(submitRes.status, 200, await submitRes.clone().text());
  const receipt = (await submitRes.json()) as DanceReceipt;
  assert.equal(receipt.reviewId, take.capture.captureId);
  assert.equal(receipt.state, "awaiting_review");

  // Idempotent replay of the exact same command returns the identical receipt.
  const replayRes = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: participant,
    contentType: "application/json",
    body: submitBody,
  });
  assert.equal(replayRes.status, 200);
  assert.deepEqual(await replayRes.json(), receipt);

  // Advance clock 20 hours past seal (well past the 10-minute capture.expiresAtMs!):
  // Spec 021 §15.4 requires timely submitted review access to remain valid until reviewDeadlineMs.
  const postSubmitAdvanceMs = 20 * 3_600_000 - preSubmitDelayMs;
  f.advanceMs(postSubmitAdvanceMs);
  assert.ok(f.getNow() > take.capture.expiresAtMs);

  // Participant detail remains accessible and anchors 7-day deadline to sealedAtMs.
  const participantReviewRes = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}`, {
    user: participant,
  });
  assert.equal(participantReviewRes.status, 200);
  const review = (await participantReviewRes.json()) as DanceReview<PrivateCaptureV2>;
  assert.equal(review.state, "awaiting_review");
  assert.equal(review.receipt.sealedAtMs, take.sealedAtMs);
  assert.equal(review.receipt.trustedSubmittedAtMs, submittedAtExpected);
  assert.equal(review.receipt.reviewDeadlineMs, take.sealedAtMs + REVIEW_WINDOW_MS);
  assert.notEqual(review.receipt.reviewDeadlineMs, submittedAtExpected + REVIEW_WINDOW_MS);
  assert.equal(review.receipt.showPubliclyIfPassed, true);

  // /api/dance/latest returns the submitted review for participant.
  const latestRes = await f.apiCall(
    `/api/dance/latest?target=${encodeURIComponent(JSON.stringify(f.target))}`,
    { user: participant },
  );
  assert.equal(latestRes.status, 200);
  assert.equal(((await latestRes.json()) as DanceReview<PrivateCaptureV2>).reviewId, review.reviewId);

  // Participant detail route is strictly learner-only; operator gets 403 on /api/dance/reviews/:id.
  const opParticipantRoute = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}`, {
    user: operator,
  });
  assert.equal(opParticipantRoute.status, 403);

  // Authorized non-self operator uses minimal blind projection on /api/dance/queue and /api/dance/queue/:id.
  const queueRes = await f.apiCall("/api/dance/queue", { user: operator });
  assert.equal(queueRes.status, 200, await queueRes.clone().text());
  const queueRaw = await queueRes.text();
  assertBlindOperatorPayload(queueRaw, participant.accountId, participant.wallet);
  const queue = JSON.parse(queueRaw) as DanceOperatorQueue;
  assert.equal(queue.version, "pirate.dance-operator-queue/1");
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0]!.reviewId, take.capture.captureId);
  assert.equal(queue.items[0]!.reviewDeadlineMs, take.sealedAtMs + REVIEW_WINDOW_MS);

  const opDetailRes = await f.apiCall(`/api/dance/queue/${take.capture.captureId}`, {
    user: operator,
  });
  assert.equal(opDetailRes.status, 200, await opDetailRes.clone().text());
  const opDetailRaw = await opDetailRes.text();
  assertBlindOperatorPayload(opDetailRaw, participant.accountId, participant.wallet);
  const opDetail = JSON.parse(opDetailRaw) as DanceOperatorReview;
  assert.equal(opDetail.version, "pirate.dance-operator-review/1");
  assert.equal(opDetail.reviewId, take.capture.captureId);
  assert.equal(opDetail.mediaId, take.mediaId);

  // Operator plays private video using cookie-only browser <video> semantics.
  const opPlaybackRes = await f.apiCall(`/api/media/${take.mediaId}/playback`, {
    user: operator,
    omitAccountHeader: true,
  });
  assert.equal(opPlaybackRes.status, 200);
  assert.deepEqual(new Uint8Array(await opPlaybackRes.arrayBuffer()), take.mp4Bytes);

  // Submitting participant can also play their own submitted take past capture.expiresAtMs.
  const pPlaybackRes = await f.apiCall(`/api/media/${take.mediaId}/playback`, {
    user: participant,
    omitAccountHeader: true,
  });
  assert.equal(pPlaybackRes.status, 200);

  // Signed-out playback returns 401; unrelated member returns 403 everywhere.
  const anonPlayback = await f.apiCall(`/api/media/${take.mediaId}/playback`, { user: null });
  assert.equal(anonPlayback.status, 401);
  const unrelatedPlayback = await f.apiCall(`/api/media/${take.mediaId}/playback`, {
    user: unrelated,
    omitAccountHeader: true,
  });
  assert.equal(unrelatedPlayback.status, 403);
  const unrelatedQueue = await f.apiCall("/api/dance/queue", { user: unrelated });
  assert.equal(unrelatedQueue.status, 403);
  const unrelatedQueueDetail = await f.apiCall(`/api/dance/queue/${take.capture.captureId}`, {
    user: unrelated,
  });
  assert.equal(unrelatedQueueDetail.status, 403);
  const unrelatedParticipantDetail = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}`, {
    user: unrelated,
  });
  assert.equal(unrelatedParticipantDetail.status, 403);

  // Verdict endpoint stays closed (503) and public feed excludes private take.
  const verdictRes = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}/verdict`, {
    method: "POST",
    user: operator,
    contentType: "application/json",
    body: JSON.stringify({ commandId: "cmd-verdict", revision: 1, verdict: "pass" }),
  });
  assert.equal(verdictRes.status, 503);
  assert.deepEqual((await f.dance.media.feed()).items, []);

  // Advance clock to sealedAtMs + 7 days (5 minutes BEFORE submittedAt + 7 days):
  // review expires, queue skips it, operator detail returns 410, and playback returns 410.
  f.advanceMs(REVIEW_WINDOW_MS - (preSubmitDelayMs + postSubmitAdvanceMs));
  assert.equal(f.getNow(), take.sealedAtMs + REVIEW_WINDOW_MS);

  const expiredReview = await f.apiCall(`/api/dance/reviews/${take.capture.captureId}`, {
    user: participant,
  });
  assert.equal(expiredReview.status, 200);
  assert.equal(((await expiredReview.json()) as DanceReview<PrivateCaptureV2>).state, "expired");

  const expiredQueue = await f.apiCall("/api/dance/queue", { user: operator });
  assert.equal(expiredQueue.status, 200);
  const expiredQueueBody = (await expiredQueue.json()) as DanceOperatorQueue;
  assert.equal(expiredQueueBody.items.length, 0);
  assert.equal(expiredQueueBody.skipped.count, 1);

  const expiredOpDetail = await f.apiCall(`/api/dance/queue/${take.capture.captureId}`, {
    user: operator,
  });
  assert.equal(expiredOpDetail.status, 410);

  const expiredPlayback = await f.apiCall(`/api/media/${take.mediaId}/playback`, {
    user: operator,
    omitAccountHeader: true,
  });
  assert.equal(expiredPlayback.status, 410);
});

test("dances that nobody judged in time cost the owner's queue nothing each, however many there are", async (t) => {
  let statements = 0;
  const counted = <T extends D1Database | D1DatabaseSession>(db: T): T =>
    new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...input: unknown[]) => {
          if (key === "prepare") statements++;
          const answer = value.apply(target, input);
          return key === "withSession" ? counted(answer) : answer;
        };
      },
    });
  const f = await setupFixture(t, counted);
  const operator = await f.signIn(f.controller);
  const participant = await f.signIn(f.member2);
  const submit = async (label: string) => {
    const take = await recordAndSealTake(f, participant, label);
    const sent = await f.apiCall("/api/dance/reviews", {
      method: "POST",
      user: participant,
      contentType: "application/json",
      body: JSON.stringify({
        commandId: `cmd-${label}`,
        captureId: take.capture.captureId,
        mediaId: take.mediaId,
        recordingSha256: take.recordingSha256,
        showPubliclyIfPassed: false,
      }),
    });
    assert.equal(sent.status, 200, await sent.clone().text());
    return take.capture.captureId;
  };
  const queue = async (after?: string) => {
    statements = 0;
    const reply = await f.apiCall(`/api/dance/queue${after ? `?cursor=${after}` : ""}`, { user: operator });
    assert.equal(reply.status, 200, await reply.clone().text());
    return { page: (await reply.json()) as DanceOperatorQueue, statements };
  };

  const late = [await submit("late-1"), await submit("late-2")];
  f.advanceMs(1_000);
  const waiting = await submit("in-time");
  f.advanceMs(REVIEW_WINDOW_MS - 1_000);
  // One that still waits stands among them.
  const mixed = await queue();
  assert.deepEqual(mixed.page.items.map((item) => item.reviewId), [waiting]);
  assert.deepEqual(mixed.page.skipped, { count: 2, reasons: { dance_review_expired: 2 } });

  f.advanceMs(1_000);
  const all = await queue();
  assert.deepEqual(all.page.items, []);
  assert.deepEqual(all.page.skipped, { count: 3, reasons: { dance_review_expired: 3 } });
  const last = await queue([...late, waiting].sort()[1]);
  assert.deepEqual(last.page.skipped, { count: 1, reasons: { dance_review_expired: 1 } });
  assert.ok(last.statements > 0);
  assert.equal(all.statements, last.statements);
});

test("showPubliclyIfPassed=false still allows authorized operator private playback with no public feed release, pre-Submit expiry rejects late submit, self-submissions/withdrawals are blocked, and controller rotation revokes access", async (t) => {
  const f = await setupFixture(t);

  const operator = await f.signIn(f.controller);
  const unrelated = await f.signIn(f.member1);
  const participant = await f.signIn(f.member2);

  // 1. Participant toggles Post if it passes OFF (false):
  // authorized non-self operator STILL gets blind queue/detail and 200 private playback.
  const privateOffTake = await recordAndSealTake(f, participant, "public-off");
  const subPrivateOff = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: participant,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-submit-public-off",
      captureId: privateOffTake.capture.captureId,
      mediaId: privateOffTake.mediaId,
      recordingSha256: privateOffTake.recordingSha256,
      showPubliclyIfPassed: false,
    }),
  });
  assert.equal(subPrivateOff.status, 200, await subPrivateOff.clone().text());

  const opDetailOff = await f.apiCall(`/api/dance/queue/${privateOffTake.capture.captureId}`, {
    user: operator,
  });
  assert.equal(opDetailOff.status, 200);
  assertBlindOperatorPayload(await opDetailOff.text(), participant.accountId, participant.wallet);

  const opPlayOff = await f.apiCall(`/api/media/${privateOffTake.mediaId}/playback`, {
    user: operator,
    omitAccountHeader: true,
  });
  assert.equal(opPlayOff.status, 200);
  assert.deepEqual(new Uint8Array(await opPlayOff.arrayBuffer()), privateOffTake.mp4Bytes);
  assert.deepEqual((await f.dance.media.feed()).items, []);
  assert.equal(
    (await f.apiCall(`/api/media/${privateOffTake.mediaId}/playback`, { user: null })).status,
    401,
  );
  assert.equal(
    (await f.apiCall(`/api/media/${privateOffTake.mediaId}/playback`, { user: unrelated, omitAccountHeader: true })).status,
    403,
  );

  // 2. Operator self-submission is excluded from queue and denied on /api/dance/queue/:id.
  const selfTake = await recordAndSealTake(f, operator, "operator-self");
  const subSelf = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: operator,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-submit-self",
      captureId: selfTake.capture.captureId,
      mediaId: selfTake.mediaId,
      recordingSha256: selfTake.recordingSha256,
      showPubliclyIfPassed: true,
    }),
  });
  assert.equal(subSelf.status, 200, await subSelf.clone().text());

  const opQueue = await f.apiCall("/api/dance/queue", { user: operator });
  assert.equal(opQueue.status, 200);
  const opQueueBody = (await opQueue.json()) as DanceOperatorQueue;
  assert.equal(opQueueBody.items.length, 1);
  assert.equal(opQueueBody.items[0]!.reviewId, privateOffTake.capture.captureId);
  assert.equal(opQueueBody.skipped.reasons.dance_self_review_forbidden, 1);

  const selfDetail = await f.apiCall(`/api/dance/queue/${selfTake.capture.captureId}`, {
    user: operator,
  });
  assert.equal(selfDetail.status, 403);

  // 3. Pre-Submit expiry check per Spec 021 §15.4: submitting AFTER capture.expiresAtMs
  // (even while unsubmitted media and 7-day seal window have not elapsed) fails closed with 410.
  const expiredPreSubmitTake = await recordAndSealTake(f, participant, "expired-presubmit");
  f.advanceMs(600_000); // reach capture.expiresAtMs (10m) while well inside 48h media TTL and 7d seal window
  assert.ok(f.getNow() >= expiredPreSubmitTake.capture.expiresAtMs);
  assert.ok(f.getNow() < expiredPreSubmitTake.sealedAtMs + REVIEW_WINDOW_MS);

  const expiredAccess = await f.apiCall(
    `/api/dance/captures/${expiredPreSubmitTake.capture.captureId}/access`,
    { user: participant },
  );
  assert.equal(expiredAccess.status, 410);
  const latePreSubmit = await f.apiCall("/api/dance/reviews", {
    method: "POST",
    user: participant,
    contentType: "application/json",
    body: JSON.stringify({
      commandId: "cmd-submit-after-presubmit-window",
      captureId: expiredPreSubmitTake.capture.captureId,
      mediaId: expiredPreSubmitTake.mediaId,
      recordingSha256: expiredPreSubmitTake.recordingSha256,
      showPubliclyIfPassed: true,
    }),
  });
  assert.equal(latePreSubmit.status, 410);

  // Meanwhile, the earlier timely-submitted privateOffTake is STILL reviewable and playable!
  assert.equal(
    (await f.apiCall(`/api/dance/queue/${privateOffTake.capture.captureId}`, { user: operator })).status,
    200,
  );
  assert.equal(
    (await f.apiCall(`/api/media/${privateOffTake.mediaId}/playback`, { user: operator, omitAccountHeader: true })).status,
    200,
  );

  // 4. Withdrawn review immediately loses operator detail (410) and playback (410).
  const withdrawRes = await f.apiCall(
    `/api/dance/reviews/${privateOffTake.capture.captureId}/withdraw`,
    {
      method: "POST",
      user: participant,
      contentType: "application/json",
      body: JSON.stringify({ commandId: "cmd-withdraw-1", revision: 1 }),
    },
  );
  assert.equal(withdrawRes.status, 200);
  assert.equal(
    (await f.apiCall(`/api/dance/queue/${privateOffTake.capture.captureId}`, { user: operator })).status,
    410,
  );
  assert.equal(
    (await f.apiCall(`/api/media/${privateOffTake.mediaId}/playback`, { user: operator, omitAccountHeader: true })).status,
    410,
  );

  // 5. Controller rotation immediately invalidates stale operator access.
  await f.rotateController();
  const staleQueue = await f.apiCall("/api/dance/queue", { user: operator });
  assert.equal(staleQueue.status, 409);
});
