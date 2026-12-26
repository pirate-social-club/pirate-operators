// Focused backend verification for Web2 private-v2 Dance capability admission,
// community-media reference leases, routine selection projection, preservation
// of < 6 s ordinary videos and private-review participant takes, exact
// songRevision and allowsDerivatives enforcement, idempotent retry, and
// immediate withdrawal invalidation.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  ContractFunctionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  hashTypedData,
  keccak256,
  parseTransaction,
  recoverTypedDataAddress,
  stringToHex,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { ensureCommunityIdentity } from "../packages/community/accounts.ts";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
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
import { FFmpegMediaProcessor } from "../packages/community-media/ffmpeg.ts";
import {
  COMMUNITY_PUBLIC_VIDEO_PURPOSE,
  communityMediaPostingDecisionTypedData,
} from "../packages/community-media/posting-decision.ts";
import { BoundMediaProcessor, communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { MEDIA_VERSION, VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import type { MediaFeedPage, MediaRecord, MediaStatus, PublishedMediaSong } from "../packages/community-media/contracts.ts";
import rendererWorker from "../services/dance-private-renderer-worker.ts";
import { MAX_MEDIA_BYTES, sha256 } from "../packages/community-media/validation.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  communityFetch,
  communityQueue,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { selectedCommunityMediaPosting } from "../services/community-media-posting.ts";
import {
  createPrivatePracticeDance,
  type CommunityPrivateDance,
} from "../services/community-private-dance.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import { DancePrivateRequestSession } from "../services/dance-private-session.ts";
import { createCommunityMediaReferenceAccess } from "../services/dance-protected-host.ts";
import {
  projectPublishedSongDanceSelection,
  projectReadyMediaRoutineSelection,
} from "../services/dance-reference-selection.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
  probeDanceSongAudio,
} from "../services/dance-song-projection.ts";
import { communityRuntime } from "./community-runtime.ts";

const exec = promisify(execFile);
const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) =>
  `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function multiPostChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex,
    blockHash = (number: bigint) =>
      keccak256(stringToHex(`selection test block ${number}`));
  const raws: Hex[] = [];
  let mined = false;

  const decoded = new Map<Hex, ReturnType<typeof parse>>();
  function decode(raw: Hex) {
    const entry = decoded.get(raw) ?? parse(raw);
    decoded.set(raw, entry);
    return entry;
  }
  function parse(raw: Hex) {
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
      },
    };
  }

  function logFor(entry: ReturnType<typeof decode>, index: number) {
    const p = entry.publication;
    return {
      address: config.postsContract,
      args: p,
      topics: encodeEventTopics({
        abi: postsAbi,
        eventName: "PostRevisionPublished",
        args: {
          communityId: p.communityId,
          postId: p.postId,
          authorId: p.authorId,
        },
      }),
      data: encodeAbiParameters(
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
      ),
      blockNumber: 100n,
      blockHash: blockHash(100n),
      transactionHash: entry.hash,
      logIndex: index,
    };
  }

  const client = {
    getChainId: async () => 6343,
    getBlockNumber: async () => 101n,
    getCode: async () => code,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint } = {}) => ({
      number: blockNumber ?? 100n,
      hash: blockHash(blockNumber ?? 100n),
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }),
    readContract: async ({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly [Hex, Hex];
    }) => {
      if (functionName === "directory") return config.directory;
      if (mined && args) {
        const matches = raws
          .map(decode)
          .filter(
            (e) =>
              e.publication.communityId.toLowerCase() ===
                args[0].toLowerCase() &&
              e.publication.postId.toLowerCase() === args[1].toLowerCase(),
          );
        if (matches.length > 0) return matches.at(-1)!.publication;
      }
      throw new ContractFunctionRevertedError({
        abi: postsAbi,
        functionName: "getPost",
        data: encodeErrorResult({ abi: postsAbi, errorName: "UnknownPost" }),
      });
    },
    sendRawTransaction: async ({
      serializedTransaction,
    }: {
      serializedTransaction: Hex;
    }) => {
      raws.push(serializedTransaction);
      return keccak256(serializedTransaction);
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const idx = raws.findIndex((r) => keccak256(r) === hash);
      if (!mined || idx < 0) throw new TransactionReceiptNotFoundError({ hash });
      const entry = decode(raws[idx]!);
      return {
        transactionHash: hash,
        status: "success",
        blockNumber: 100n,
        blockHash: blockHash(100n),
        gasUsed: 250000n,
        effectiveGasPrice: 1000000n,
        logs: [logFor(entry, idx)],
      };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const found = raws.map(decode).find((e) => e.hash === hash);
      if (!found) throw new TransactionNotFoundError({ hash });
      return {
        hash,
        chainId: 6343,
        from: config.publisher,
        to: config.postsContract,
        value: 0n,
        input: found.tx.data,
        blockHash: mined ? blockHash(100n) : null,
      };
    },
    getLogs: async ({
      fromBlock,
      toBlock,
      args,
    }: {
      fromBlock: bigint;
      toBlock: bigint;
      args?: { communityId?: Hex; postId?: Hex };
    }) => {
      if (!mined || fromBlock > 100n || toBlock < 100n) return [];
      return raws
        .map(decode)
        .map((e, i) => logFor(e, i))
        .filter(
          (l) =>
            (!args?.communityId ||
              l.args.communityId.toLowerCase() ===
                args.communityId.toLowerCase()) &&
            (!args?.postId ||
              l.args.postId.toLowerCase() === args.postId.toLowerCase()),
        );
    },
    call: async () => ({ data: "0x01" }),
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

async function expectCommunityError(
  run: () => Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
) {
  await assert.rejects(run, (err: unknown) => {
    assert.ok(err instanceof CommunityError, `expected CommunityError, got ${String(err)}`);
    assert.equal(err.status, expectedStatus);
    assert.equal(err.code, expectedCode);
    return true;
  });
}

test(
  "Web2 private-v2 routine selection preserves <6s ordinary videos, private takes, exact songRevision, permissions, retry idempotence, and withdrawal fences",
  { timeout: 90_000 },
  async (t) => {
    const runtime = await communityRuntime();
    const dir = await mkdtemp(join(tmpdir(), "pirate-dance-selection-"));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
      await runtime.dispose();
    });

    const origin = "https://web2-picker.fixture";
    const allowedMp3 = join(dir, "allowed.mp3"),
      blockedMp3 = join(dir, "blocked.mp3"),
      clip4sMp4 = join(dir, "ordinary-4s.mp4"),
      clip6sMp4 = join(dir, "routine-6s.mp4");

    await Promise.all([
      exec("/usr/bin/ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=7.2",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-ar",
        "48000",
        "-ac",
        "1",
        allowedMp3,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=523.25:sample_rate=48000:duration=7.2",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-ar",
        "48000",
        "-ac",
        "1",
        blockedMp3,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=4",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=330:sample_rate=48000:duration=4",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "48000",
        clip4sMp4,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=6",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=392:sample_rate=48000:duration=6",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "48000",
        clip6sMp4,
      ]),
    ]);

    const allowedAudioBytes = new Uint8Array(await readFile(allowedMp3)),
      blockedAudioBytes = new Uint8Array(await readFile(blockedMp3)),
      clip4sBytes = new Uint8Array(await readFile(clip4sMp4)),
      clip6sBytes = new Uint8Array(await readFile(clip6sMp4)),
      clip4sSha = await sha256(clip4sBytes),
      clip6sSha = await sha256(clip6sBytes);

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
        new URL("../apps/community-wizard/infra/migrations/0011_manual_rewards.sql", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../packages/community/catalog-obligation.sql", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../packages/dance/schema.sql", import.meta.url),
        "utf8",
      ),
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

    const controller = privateKeyToAccount(`0x${"21".repeat(32)}`),
      publisher = privateKeyToAccount(`0x${"12".repeat(32)}`),
      evaluator = privateKeyToAccount(`0x${"14".repeat(32)}`),
      member1 = privateKeyToAccount(`0x${"11".repeat(32)}`),
      member2 = privateKeyToAccount(`0x${"22".repeat(32)}`);

    const communityKey = h("web2 routine selection community"),
      recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: h("web2 routine recognition"),
        origin: "https://recognition.example",
        signer: addr(77),
        providerBindingSha256: h("provider binding"),
      },
      recognitionProfile = {
        ...recognitionBody,
        sha256: hashJson(recognitionBody),
      },
      config = parseWeb2Configuration({
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory: addr(31),
        communityKey,
        communityId: directoryInstanceId(6343, communityKey),
        installationId: h("web2 routine installation"),
        configurationRevision: 1,
        postsContract: addr(34),
        controller: controller.address.toLowerCase(),
        publisher: publisher.address.toLowerCase(),
        operatorPayments: addr(0),
        learningRecords: addr(36),
        app: { label: "Routine Selection Web2", origin },
        feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner: evaluator.address.toLowerCase(),
          recognition: recognitionProfile,
        },
        publisherRevocations: [],
      });

    await ensureCommunityIdentity(runtime.db, {
      communityId: config.communityId,
      origin,
    });
    const configJson = canonical(config);
    await runtime.db
      .prepare(
        `INSERT INTO public_configurations(
          community_id,revision,publisher,manifest_uri,manifest_sha256,manifest_json,
          block_number,block_hash,transaction_hash
        ) VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        config.communityId,
        config.configurationRevision,
        config.publisher,
        "ipfs://bafyconfig1",
        hashText(configJson),
        configJson,
        "99",
        hex(99),
        hex(98),
      )
      .run();

    const postsChain = multiPostChainFixture(config);
    const ipfsDocuments = new Map<string, Uint8Array>();
    await runtime.db
      .prepare(
        "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
      )
      .bind("catalog_author_account", publicId(), 1)
      .run();

    const publishCatalogSong = async (
      index: number,
      title: string,
      audioBytes: Uint8Array,
      allowsDerivatives: boolean,
    ) => {
      const audioPin = await preparePin(audioBytes, "audio/mpeg");
      ipfsDocuments.set(audioPin.uri.slice(7), audioBytes);
      const authorId = publicId(),
        postId = publicId(),
        intentSha = h(`intent:${index}`),
        reservation = h(`reservation:${index}`);
      const post = {
        schema: "pirate.community-post/4" as const,
        chainId: 6343,
        postsContract: config.postsContract,
        communityId: config.communityId,
        postId,
        authorId,
        kind: "song" as const,
        revision: 1,
        configurationRevision: 1,
        publishedAt: 1_700_000_000_000 + index * 1000,
        title,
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
          evidenceSha256: h(`evidence:${index}`),
          automatedContent: "deferred" as const,
          declarationSource: "operator_declared" as const,
        },
        registration: {
          status: "absent" as const,
          reason: "deferred_for_launch" as const,
        },
        terms: { revision: 1, allowsDerivatives },
        recognition: {
          namespace: recognitionProfile.namespace,
          profileSha256: recognitionProfile.sha256,
          intentSha256: intentSha,
          reservationId: reservation,
          recordingId: h(`recording:${index}`),
        },
      };
      const postBytes = new TextEncoder().encode(canonical(post)),
        manifestPin = await preparePin(postBytes, "application/json");
      ipfsDocuments.set(manifestPin.uri.slice(7), postBytes);
      const raw = await publisher.signTransaction({
        chainId: 6343,
        type: "legacy",
        nonce: 20 + index,
        gas: 300000n,
        gasPrice: 1000000n,
        to: config.postsContract,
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
      await postsChain.client.sendRawTransaction({ serializedTransaction: raw });
      const subId = `sel_sub_${index}`,
        jobId = `sel_job_${index}`;
      await runtime.db.batch([
        runtime.db
          .prepare(
            `INSERT INTO media_submissions(
              submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
              metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
              object_key,upload_state,created_at,sealed_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            subId,
            "catalog_author_account",
            post.authorId,
            post.postId,
            `idem_${index}`,
            h(`req:${index}`),
            "{}",
            addr(90 + index),
            "{}",
            audioPin.sha256,
            audioPin.byteLength,
            `songs/${subId}.mp3`,
            "sealed",
            1,
            1,
          ),
        runtime.db
          .prepare(
            `INSERT INTO publication_jobs(
              job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at
            ) VALUES(?,?,?,?,?,?,?,?)`,
          )
          .bind(
            jobId,
            subId,
            h(`input:${index}`),
            JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
            "publication",
            1,
            1,
            1,
          ),
        runtime.db
          .prepare(
            `INSERT INTO publication_catalog_obligations(
              job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json
            ) VALUES(?,?,?,?,?,?)`,
          )
          .bind(
            jobId,
            JSON.stringify({ communityId: config.communityId }),
            intentSha,
            reservation,
            "complete",
            "{}",
          ),
        runtime.db
          .prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?")
          .bind(jobId),
      ]);
      const songKey = songKeyOf({
        chainId: 6343,
        posts: config.postsContract,
        communityId: config.communityId,
        postId: post.postId,
      });
      return { post, audioPin, audioBytes, songKey };
    };

    const blockedSong = await publishCatalogSong(
      1,
      "Locked derivative song",
      blockedAudioBytes,
      false,
    );
    const allowedSong = await publishCatalogSong(
      2,
      "Permitted reference song",
      allowedAudioBytes,
      true,
    );
    // A hundred newer songs: everything below works for a song that the
    // public list no longer names.
    for (let index = 3; index <= 102; index++)
      await publishCatalogSong(index, `Newer song ${index}`, blockedAudioBytes, false);
    postsChain.mine();

    const publicReads = {
      client: postsChain.client,
      profile: postsChain.profile,
      transport: async (request: Request) => {
        const cid = new URL(request.url).pathname.split("/").at(-1)!;
        const bytes = ipfsDocuments.get(cid);
        return bytes
          ? new Response(new Uint8Array(bytes))
          : new Response("missing", { status: 404 });
      },
      configurationHistory: async () => [config],
    };

    const deploymentProfile: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Routine Selection Web2",
      planId: "0x" + "a".repeat(64),
      postingPeriod: "fixture",
      rpcUrl: "https://rpc.fixture",
      ipfsGateways: ["https://ipfs.fixture"],
      managedOrigin: "https://managed.fixture",
      directoryProfile: {
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory: config.directory,
        directoryCodeHash: hex(41),
        directoryAbiSha256: hex(42),
        sourceCommit: "1".repeat(40),
        deploymentBlock: "1",
        communityId: config.communityId,
        communityKey: config.communityKey,
        installationId: config.installationId,
      },
      posts: {
        address: config.postsContract,
        runtimeCodeHash: postsChain.profile.runtimeCodeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    } as Web2CommunityDeploymentProfile;

    const consentText =
      "Private practice recording stays private to your account in this community.";
    const policy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2",
      configurationRevision: config.configurationRevision,
      rulesEpoch: 1,
      mediaEpoch: 1,
      captureTtlMs: 900_000,
      consent: {
        version: "pirate.dance-private-consent/2",
        termsHash: hashText(consentText),
        publicityPolicyHash: hashText("private-only"),
        text: consentText,
        admission: "admitted",
      },
      rulesDocument: "Follow the selected routine on this song.",
      rubricText: "Private practice take.",
      mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
    };
    const policyHash = hashJson(policy);

    const practiceProfile = (selectedPolicyHash: string) =>
      JSON.stringify({
        schema: "pirate.community-private-practice/1",
        communityId: config.communityId,
        installationId: config.installationId,
        deploymentDigest: hashJson(deploymentProfile),
        activities: {
          study: null,
          karaoke: null,
          dance: { kind: "private-v2", policyHash: selectedPolicyHash },
        },
      });

    const queuedJobs: unknown[] = [];
    let processingPromise = Promise.resolve();
    let activeDance: CommunityPrivateDance | undefined;

    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async (job: unknown) => {
          queuedJobs.push(job);
          processingPromise = processingPromise.then(async () => {
            while (queuedJobs.length > 0) {
              const next = queuedJobs.shift()!;
              await communityQueue(
                {
                  messages: [
                    {
                      body: next,
                      ack() {},
                      retry() {
                        throw new Error("unexpected media queue retry");
                      },
                    } as unknown as Message<never>,
                  ],
                },
                env,
                ports,
              );
            }
          });
        },
      },
      ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
      COMMUNITY_NAME: "Routine Selection Web2",
      PLAN_ID: deploymentProfile.planId,
      APPLICATION_PROFILE_HASH: hex(44),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deploymentProfile),
    } as unknown as CommunityEnv;

    const basePorts: CommunityDependencies = {
      deployment: deploymentProfile,
      configuration: async () => config,
      freshConfiguration: async () => config,
      publicReads,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
    };
    let ports: CommunityDependencies = { ...basePorts };

    const call = (path: string, init?: RequestInit) =>
      communityFetch(new Request(`${origin}${path}`, init), env, ports);
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      call(path, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });

    // 1. Fail-closed admission checks before runtime & host state are ready.
    assert.equal((await call("/api/dance/catalogue")).status, 404);
    env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = practiceProfile(policyHash);
    const uninstalledRes = await call("/api/dance/catalogue");
    assert.equal(uninstalledRes.status, 503);
    assert.deepEqual(await uninstalledRes.json(), {
      error: "private_activity_runtime_unavailable",
    });
    assert.equal(
      ((await (await call("/api/capabilities")).json()) as { dance?: unknown })
        .dance,
      undefined,
    );

    const songProjection = createDancePublishedSongProjection({
      db: runtime.db,
      config,
      reads: publicReads,
      currentConfiguration: async () => config,
    });
    const songFactsByPostId = createDancePublishedSongFactsByPostId({
      db: runtime.db,
      config,
      reads: publicReads,
      currentConfiguration: async () => config,
    });
    const referenceAccess = createCommunityMediaReferenceAccess({
      db: runtime.db,
      origin,
      song: songProjection,
      publicVideo: { reads: publicReads, currentConfiguration: async () => config },
    });

    const songAudioByKey = new Map<string, Uint8Array>([
      [allowedSong.songKey, allowedSong.audioBytes],
      [blockedSong.songKey, blockedSong.audioBytes],
    ]);
    const ffmpegProcessor = new FFmpegMediaProcessor({
      tempRoot: dir,
      loadSong: async (media) => {
        const bytes = songAudioByKey.get(media.songKey);
        assert.ok(bytes);
        return bytes;
      },
    });
    const renderer = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, {
          ...init,
          body: await new Response(init?.body).arrayBuffer(),
        });
        return communityMediaRender(request, ffmpegProcessor, {
          authorize: async () => true,
          current: async (_community, id) =>
            activeDance!.media.ports.repository.get(id),
          song: async (_community, key, revision) =>
            songProjection(key, revision),
          now: () => Date.now(),
        });
      },
    };

    const signIn = async (who: typeof member1) => {
      const ch = (await (
        await post("/api/auth/challenge", { address: who.address })
      ).json()) as { id: string; message: string };
      const ver = await post("/api/auth/verify", {
        id: ch.id,
        signature: await who.signMessage({ message: ch.message }),
      });
      assert.equal(ver.status, 200);
      const cookie = ver.headers.get("set-cookie")!.split(";")[0]!;
      const { csrf } = (await ver.json()) as { csrf: string };
      const row = await runtime.db
        .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
        .bind(who.address.toLowerCase())
        .first<{ account_id: string }>();
      assert.ok(row);
      return {
        accountId: row.account_id,
        headers: {
          cookie,
          "x-csrf-token": csrf,
          "x-dance-account": row.account_id,
        },
      };
    };

    const m1 = await signIn(member1);
    const m2 = await signIn(member2);
    assert.notEqual(m1.accountId, m2.accountId);

    const nowSec = Math.floor(Date.now() / 1000);
    const decisionBody = {
      schema: "pirate.community-media-posting-decision/1" as const,
      purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
      communityId: config.communityId,
      origin,
      accountId: m1.accountId,
      wallet: member1.address.toLowerCase() as `0x${string}`,
      validFrom: nowSec - 60,
      expiresAt: nowSec + 3600,
    };
    const typedDecision = communityMediaPostingDecisionTypedData(
      decisionBody,
      config,
    );
    const decisionSig = await controller.signTypedData(typedDecision);
    assert.equal(
      (
        await recoverTypedDataAddress({
          ...typedDecision,
          signature: decisionSig,
        })
      ).toLowerCase(),
      controller.address.toLowerCase(),
    );
    const decisionDigest = hashTypedData(typedDecision).slice(2).toLowerCase(),
      decisionProof = decisionSig.slice(2).toLowerCase();
    const safeBlock = {
      number: 100n,
      hash: hex(90),
      timestamp: BigInt(nowSec),
    };
    const decisionClient = {
      getChainId: async () => config.chainId,
      getBlock: async () => safeBlock,
      call: async ({ data }: { data?: string }) => ({
        data:
          data?.toLowerCase().includes(decisionDigest) &&
          data.toLowerCase().includes(decisionProof)
            ? "0x01"
            : "0x00",
      }),
    } as unknown as PublicClient;

    activeDance = createPrivatePracticeDance({
      db: runtime.db,
      bucket: runtime.media,
      config,
      reads: publicReads,
      policy,
      referenceAccess,
      renderer,
      song: songProjection,
      songByPostId: songFactsByPostId,
      publicPosting: selectedCommunityMediaPosting({
        db: runtime.db,
        config,
        decision: { decision: decisionBody, signature: decisionSig },
        verification: {
          client: decisionClient,
          currentConfiguration: async () => config,
          now: () => nowSec,
          maxSafeBlockAgeSeconds: 300n,
        },
      }),
      enqueue: async (job) => {
        await env.JOBS.send(job);
      },
    });
    ports = { ...basePorts, privateDance: async () => activeDance! };

    // Mismatched policyHash refuses with 503 and keeps capabilities.dance absent.
    env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = practiceProfile(
      hashText("wrong-policy-hash"),
    );
    const mismatchRes = await call(
      `/api/dance/catalogue?songKey=${allowedSong.songKey}`,
      { headers: m2.headers },
    );
    assert.equal(mismatchRes.status, 503);
    assert.deepEqual(await mismatchRes.json(), {
      error: "dance_private_v2_runtime_required",
    });
    assert.equal(
      ((await (await call("/api/capabilities")).json()) as { dance?: unknown })
        .dance,
      undefined,
    );

    // Matching policyHash before preparePrivateDanceState keeps capabilities.dance absent.
    env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = practiceProfile(policyHash);
    assert.equal(
      ((await (await call("/api/capabilities")).json()) as { dance?: unknown })
        .dance,
      undefined,
    );
    const unseededCatalogue = await call(
      `/api/dance/catalogue?songKey=${allowedSong.songKey}`,
      { headers: m2.headers },
    );
    assert.equal(unseededCatalogue.status, 409);

    // 1b. Verify selectPublishedSong enforces session and actor fences
    //     atomically on every D1 batch (context, probe/song-key, and selection):
    //     - authority already invalid before preparePrivateDanceState creates 0 rows
    //     - authority lost mid-flight before probe/mapping & selection creates 0 probe/key/selection rows
    //     - authority lost before selection commit creates 0 selection rows
    const countDanceRows = async (table: string) =>
      Number(
        (await runtime.db
          .prepare(`SELECT count(*) AS n FROM ${table}`)
          .first<{ n: number }>())?.n ?? 0,
      );
    await t.test("ordinary clips render through the installed Worker before any Dance selection", async (suite) => {
      const { db } = runtime;
      const delivered: { song: PublishedMediaSong; audioUri: string }[] = [];
      const worker = {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, {
            ...init,
            body: await new Response(init?.body).arrayBuffer(),
          });
          return rendererWorker.fetch(request, {
            DB: db,
            COMMUNITY_ID: config.communityId,
            COMMUNITY_DANCE_RENDERER_SERVICE: {
              async fetch(_url, hostInit) {
                const frame = await new Response(hostInit?.body).arrayBuffer();
                const size = new DataView(frame).getUint32(0);
                const envelope = JSON.parse(new TextDecoder().decode(
                  new Uint8Array(frame, 4, size),
                )) as { media: MediaRecord; song: PublishedMediaSong; audioUri: string };
                delivered.push(envelope);
                const output = await ffmpegProcessor.render(
                  new Uint8Array(frame, 4 + size), envelope.media, envelope.song,
                );
                return new Response(new Uint8Array(output.bytes), {
                  headers: { "x-media-facts": JSON.stringify(output.facts) },
                });
              },
            },
          });
        },
      };
      let previousProducer = false;
      let holdQueue = false;
      const ordinary = createPrivatePracticeDance({
        db, bucket: runtime.media, config, reads: publicReads, policy,
        renderer: worker,
        song: async (key, revision) => {
          const song = await songProjection(key, revision);
          if (!previousProducer) return song;
          const { publication, ...old } = song;
          return old;
        },
        songByPostId: songFactsByPostId,
        enqueue: async job => { if (!holdQueue) await env.JOBS.send(job); },
      });
      const original = ports;
      const repo = ordinary.media.ports.repository;
      const intent = {
        songKey: blockedSong.songKey, songRevision: 1,
        recordingSha256: clip4sSha, bytes: clip4sBytes.byteLength,
        startSample: 0, durationSamples: 4 * 48_000,
        purpose: "public-feed" as const, publicConsent: true,
      };
      const measured = await probeDanceSongAudio(blockedSong.audioBytes);
      ports = { ...basePorts, privateDance: async () => ordinary };
      try {
        const preflight = await post(`/api/media/songs/${blockedSong.post.postId}/preflight`, {
          song_post_id: blockedSong.post.postId,
          interval: { clip_start_samples: 0, clip_duration_samples: intent.durationSamples },
        }, m1.headers);
        assert.equal(preflight.status, 200);
        const timing = await preflight.json() as { canonical_duration_samples: number };
        assert.equal(timing.canonical_duration_samples, measured.samples);
        const ids: string[] = [];
        for (const [index, member] of [m1, m2].entries()) {
          const recording = index ? clip6sBytes : clip4sBytes;
          const response = await post("/api/media", {
            ...intent, requestId: `before_selection_${index}`,
            bytes: recording.byteLength,
            recordingSha256: index ? clip6sSha : clip4sSha,
            durationSamples: (index ? 6 : 4) * 48_000,
            ...(index ? { danceIntent: "none" } : {}),
            publicSong: { postId: allowedSong.post.postId, durationSamples: 1 },
          }, member.headers);
          assert.equal(response.status, 201);
          const { id } = await response.json() as { id: string };
          const upload = await call(`/api/media/${id}/upload`, {
            method: "PUT", headers: { origin, ...member.headers }, body: recording,
          });
          assert.equal(upload.status, 200);
          await processingPromise;
          const ready = await repo.get(id);
          assert.equal(ready.state, "ready", ready.error);
          assert.equal(delivered[index]!.audioUri, blockedSong.audioPin.uri);
          assert.equal(delivered[index]!.song.durationSamples, measured.samples);
          assert.equal(delivered[index]!.song.songKey, blockedSong.songKey);
          assert.equal(delivered[index]!.song.audioSha256, blockedSong.audioPin.sha256.slice(2));
          assert.equal(ready.attempts, 1);
          ids.push(id);
          const statusResponse = await call(`/api/media/${id}`, { headers: member.headers });
          assert.equal(statusResponse.status, 200);
          const status = await statusResponse.json() as MediaStatus;
          assert.equal(status.state, "ready");
          assert.equal(JSON.stringify(status).includes("publicSong"), false);
          const receipt = status.ready!;
          assert.equal(receipt.id, id);
          assert.equal(receipt.recordingSha256, index ? clip6sSha : clip4sSha);
          assert.equal(receipt.songKey, blockedSong.songKey);
          assert.equal(receipt.songRevision, 1);
          assert.equal(receipt.rendition.sha256, ready.rendition!.sha256);
          const feedResponse = await call("/api/media/feed");
          assert.equal(feedResponse.status, 200);
          const feed = await feedResponse.json() as MediaFeedPage;
          assert.equal(feed.version, MEDIA_VERSION);
          assert.deepEqual(feed.items.map(item => item.id).sort(), ids.slice().sort());
          assert.deepEqual(feed.items.filter(item => item.id === id), [{
            id, songPostId: blockedSong.post.postId, songKey: receipt.songKey, songRevision: receipt.songRevision,
            title: blockedSong.post.title, readyAt: receipt.readyAt,
            durationMs: receipt.rendition.durationMs,
            playbackUrl: `/api/media/${id}/playback`,
          }]);
        }
        assert.equal(new Set(ids).size, 2);
        for (const [index, id] of ids.entries()) {
          const member = [m1, m2][index]!;
          const ready = await repo.get(id);
          const playback = await call(`/api/media/${id}/playback`);
          assert.equal(playback.status, 200);
          assert.equal(await sha256(new Uint8Array(await playback.arrayBuffer())), ready.rendition!.sha256);
          await ordinary.media.withdraw(id, member);
        }
        await suite.test("a retained unbound failure retries with fresh verified facts", async () => {
          previousProducer = true;
          const { id } = await ordinary.media.reserve(m1, { ...intent, requestId: "before_selection_retry" });
          assert.equal((await repo.get(id)).publicSong, undefined);
          await ordinary.media.upload(id, m1, clip4sBytes);
          await processingPromise;
          previousProducer = false;
          const failed = await repo.get(id);
          assert.equal(failed.state, "failed");
          assert.equal(failed.error, "media_song_not_found");
          const retry = await post(`/api/media/${id}/retry`, {}, m1.headers);
          assert.equal(retry.status, 200);
          await processingPromise;
          const recovered = await repo.get(id);
          assert.equal(recovered.state, "ready", recovered.error);
          // Nothing was wrong with the clip, so the press began a new round.
          assert.equal(recovered.attempts, 1);
          assert.equal(recovered.sourceKey, failed.sourceKey);
          await ordinary.media.withdraw(id, m1);
        });
        for (const table of ["dance_host_song_keys", "dance_host_audio_probes", "dance_host_selections"])
          assert.equal(await countDanceRows(table), 0);

        assert.equal(delivered.length, 3);
        await suite.test("an older interrupted clip can still use its final attempt", async () => {
          previousProducer = true;
          holdQueue = true;
          const { id } = await ordinary.media.reserve(m1, { ...intent, requestId: "before_selection_interrupted" });
          await ordinary.media.upload(id, m1, clip4sBytes);
          holdQueue = false;
          previousProducer = false;
          const queued = await repo.get(id);
          assert.equal(queued.state, "queued");
          assert.equal(queued.publicSong, undefined);
          await repo.save(queued, {
            state: "processing", claim: crypto.randomUUID(),
            attempts: 2, leaseUntil: Date.now() - 1,
          });
          await ordinary.media.recover();
          await processingPromise;
          const recovered = await repo.get(id);
          assert.equal(recovered.state, "ready", recovered.error);
          assert.equal(recovered.attempts, 2);
          assert.equal(recovered.sourceKey, queued.sourceKey);
          assert.equal(recovered.publicSong?.postId, blockedSong.post.postId);
          assert.equal(delivered.length, 4);
          await ordinary.media.withdraw(id, m1);
        });
        await suite.test("retry refuses to replace a conflicting saved publication", async () => {
          holdQueue = true;
          const { id } = await ordinary.media.reserve(m1, { ...intent, requestId: "before_selection_conflict" });
          await ordinary.media.upload(id, m1, clip4sBytes);
          holdQueue = false;
          const queued = await repo.get(id);
          assert.ok(queued.publicSong);
          const conflict = await repo.save(queued, {
            state: "failed", attempts: 1, error: "media_song_not_found",
            publicSong: { ...queued.publicSong, manifestSha256: hashJson(allowedSong.post) },
          });
          const retry = await post(`/api/media/${id}/retry`, {}, m1.headers);
          assert.equal(retry.status, 409);
          assert.equal((await retry.json() as { error: string }).error, "media_song_revision_changed");
          assert.deepEqual(await repo.get(id), JSON.parse(JSON.stringify(conflict)));
          await ordinary.media.withdraw(id, m1);
        });
        await suite.test("the renderer rejects stale, swapped and private claims before host dispatch", async () => {
          const countBefore = delivered.length;
          const { id } = await ordinary.media.reserve(m1, { ...intent, requestId: "before_selection_guard" });
          const bound = await repo.save(await repo.get(id), {
            state: "processing", claim: crypto.randomUUID(), leaseUntil: Date.now() + 60_000,
          });
          const transport = new BoundMediaProcessor(worker);
          const song = await songProjection(intent.songKey, 1);
          const render = (record: MediaRecord) => transport.render(clip4sBytes, record, song);
          assert.ok(bound.publicSong);
          await assert.rejects(render({ ...bound, claim: "stale" }), /media_state_changed/);
          await assert.rejects(render({ ...bound, communityId: hex(999) }), /media_community_mismatch/);
          const change = async (changes: Partial<MediaRecord>) =>
            repo.save(await repo.get(id), { ...bound, danceIntent: undefined, ...changes });
          for (const changes of [
            { songKey: allowedSong.songKey },
            { audioSha256: allowedSong.audioPin.sha256.slice(2) },
            { songRevision: 2 },
            { publicSong: { ...bound.publicSong, postId: allowedSong.post.postId } },
            { startSample: measured.samples },
            { mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version },
            { publicConsent: false },
          ]) {
            await assert.rejects(render(await change(changes)), /media_song_|media_public_consent_required/);
          }
          const missing = await change({ publicSong: undefined });
          await assert.rejects(render({ ...missing, publicSong: bound.publicSong }), /media_song_not_found/);
          const privateClaim = await change({ purpose: "private-review", publicConsent: false });
          await assert.rejects(render(privateClaim), /media_song_not_found/);
          await assert.rejects(render({ ...privateClaim, purpose: "public-feed", publicConsent: true }), /media_state_changed/);
          await assert.rejects(render(await change({ danceIntent: "new_choreography" })), /media_song_not_found/);
          const current = await change({});
          const published = blockedSong.post;
          const replace = async (value: unknown, quarantined = 0, digest = hashJson(published)) =>
            db.prepare(`UPDATE public_post_revisions SET manifest_json=?,manifest_sha256=?,quarantined=?
              WHERE community_id=? AND post_id=? AND revision=1`)
              .bind(canonical(value), digest, quarantined, config.communityId, published.postId).run();
          const audio = published.media[0]!;
          try {
            for (const media of [[audio, audio], [{ ...audio, uri: allowedSong.audioPin.uri }]]) {
              await replace({ ...published, media });
              await assert.rejects(render(current), /media_song_revision_changed/);
            }
            const swapped = { ...published, media: [{ ...audio, uri: allowedSong.audioPin.uri }] };
            await replace(swapped, 0, hashJson(swapped));
            await assert.rejects(render(current), /media_song_revision_changed/);
            await replace(published, 1);
            await assert.rejects(render(current), /media_song_revision_changed/);
            await replace(published);
            await db.prepare(`INSERT INTO public_post_revisions
              SELECT community_id,post_id,2,author_id,configuration_revision,manifest_uri,
                manifest_sha256,'null',block_number,block_hash,transaction_hash,log_index,1
              FROM public_post_revisions WHERE community_id=? AND post_id=? AND revision=1`)
              .bind(config.communityId, published.postId).run();
            await assert.rejects(render(current), /media_song_revision_changed/);
          } finally {
            await db.prepare("DELETE FROM public_post_revisions WHERE community_id=? AND post_id=? AND revision=2")
              .bind(config.communityId, published.postId).run();
            await replace(published);
          }
          assert.equal(delivered.length, countBefore);
          await ordinary.media.withdraw(id, m1);
        });
      } finally {
        ports = original;
      }
    });

    const ctrl1 = await signIn(controller);
    const ctrlReq1 = new Request(`${origin}/api/dance/songs/${allowedSong.post.postId}`, {
      method: "POST",
      headers: { origin, ...ctrl1.headers },
    });
    const ctrlSess1 = await DancePrivateRequestSession.open(ctrlReq1, runtime.db, {
      communityId: config.communityId,
      origin,
    });
    // Revoke session BEFORE any Dance write runs.
    await runtime.db
      .prepare("DELETE FROM community_sessions WHERE account_id=?")
      .bind(ctrl1.accountId)
      .run();
    await assert.rejects(() =>
      activeDance!.privateV2!.selectPublishedSong(
        ctrlSess1.actor,
        allowedSong.post.postId,
        {
          startSample: 0,
          durationSamples: 6 * 48_000,
          sessionFences: ctrlSess1.fences,
        },
      ),
    );
    assert.equal(await countDanceRows("dance_host_context"), 0);
    assert.equal(await countDanceRows("dance_host_audio_probes"), 0);
    assert.equal(await countDanceRows("dance_host_song_keys"), 0);
    assert.equal(await countDanceRows("dance_host_selections"), 0);

    // Authority lost mid-flight (after preparePrivateDanceState, inside probe
    // before probe/song-key and selection batches): must create 0 probe/key/selection rows.
    const ctrl2 = await signIn(controller);
    const ctrlReq2 = new Request(`${origin}/api/dance/songs/${allowedSong.post.postId}`, {
      method: "POST",
      headers: { origin, ...ctrl2.headers },
    });
    const ctrlSess2 = await DancePrivateRequestSession.open(ctrlReq2, runtime.db, {
      communityId: config.communityId,
      origin,
    });
    await assert.rejects(() =>
      activeDance!.privateV2!.selectPublishedSong(
        ctrlSess2.actor,
        allowedSong.post.postId,
        {
          startSample: 0,
          durationSamples: 6 * 48_000,
          sessionFences: ctrlSess2.fences,
          probe: async (bytes) => {
            await runtime.db
              .prepare("DELETE FROM community_sessions WHERE account_id=?")
              .bind(ctrl2.accountId)
              .run();
            return probeDanceSongAudio(bytes);
          },
        },
      ),
    );
    assert.equal(await countDanceRows("dance_host_context"), 1);
    assert.equal(await countDanceRows("dance_host_audio_probes"), 0);
    assert.equal(await countDanceRows("dance_host_song_keys"), 0);
    assert.equal(await countDanceRows("dance_host_selections"), 0);

    // Authority lost before final selection commit (using revoked session fence
    // directly on projectPublishedSongDanceSelection): creates 0 selection rows.
    await assert.rejects(() =>
      projectPublishedSongDanceSelection({
        db: runtime.db,
        config,
        reads: publicReads,
        currentConfiguration: async () => config,
        postId: allowedSong.post.postId,
        startSample: 0,
        durationSamples: 6 * 48_000,
        extraFences: ctrlSess2.fences,
      }),
    );
    assert.equal(await countDanceRows("dance_host_selections"), 0);

    // Prepare private-v2 Dance state -> idempotent over existing matching row (revision 1),
    // and capabilities.dance advertises pirate.dance-capability/2.
    const prepared = await preparePrivateDanceState({
      db: runtime.db,
      config,
      policy,
      policyHash,
      current: () => {},
    });
    assert.equal(prepared.revision, 1);

    const readyCaps = (await (await call("/api/capabilities")).json()) as {
      publicVideo?: boolean;
      dance?: {
        version: string;
        communityId: string;
        captureProfile: string;
        media: {
          version: string;
          purpose: string;
          policyVersion: string;
          maximumBytes: number;
        };
      };
    };
    assert.equal(readyCaps.publicVideo, true);
    assert.deepEqual(readyCaps.dance, {
      version: "pirate.dance-capability/2",
      communityId: config.communityId,
      captureProfile: "private-v2",
      media: {
        version: "pirate.community-media/1",
        purpose: "private-review",
        policyVersion: "pirate.dance-private/1",
        maximumBytes: MAX_MEDIA_BYTES,
      },
    });

    // 2. Ordinary public videos (4s and 6s without danceIntent: "new_choreography") stay in feed only and never become routines.
    const shortRoutinePreflight = await post(
      `/api/media/songs/${allowedSong.post.postId}/preflight`,
      {
        song_post_id: allowedSong.post.postId,
        dance_intent: "new_choreography",
        interval: { clip_start_samples: 0, clip_duration_samples: 4 * 48_000 },
      },
      m1.headers,
    );
    assert.equal(shortRoutinePreflight.status, 200);
    const shortPreflightBody = (await shortRoutinePreflight.json()) as {
      interval_policy: { min_clip_duration_samples: number };
      interval: { accepted: boolean; reason?: string } | null;
    };
    assert.equal(
      shortPreflightBody.interval_policy.min_clip_duration_samples,
      6 * 48_000,
    );
    assert.deepEqual(shortPreflightBody.interval, {
      accepted: false,
      reason: "interval_too_short",
    });

    const shortRoutineReserve = await post(
      "/api/media",
      {
        requestId: "member1_short_routine_refused_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clip4sSha,
        bytes: clip4sBytes.byteLength,
        startSample: 0,
        durationSamples: 4 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
        danceIntent: "new_choreography",
      },
      m1.headers,
    );
    assert.equal(shortRoutineReserve.status, 400);

    const reserve4s = await post(
      "/api/media",
      {
        requestId: "member1_ordinary_4s_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clip4sSha,
        bytes: clip4sBytes.byteLength,
        startSample: 0,
        durationSamples: 4 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
      },
      m1.headers,
    );
    assert.equal(reserve4s.status, 201);
    const ordinary4sId = ((await reserve4s.json()) as { id: string }).id;
    const upload4s = await call(`/api/media/${ordinary4sId}/upload`, {
      method: "PUT",
      headers: { origin, ...m1.headers },
      body: clip4sBytes,
    });
    assert.equal(upload4s.status, 200);
    await processingPromise;
    assert.equal(
      (await activeDance.media.ports.repository.get(ordinary4sId)).state,
      "ready",
    );

    // Even a 6s ordinary public video (no danceIntent) does NOT become a routine.
    const reserveOrdinary6s = await post(
      "/api/media",
      {
        requestId: "member1_ordinary_6s_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clip6sSha,
        bytes: clip6sBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
      },
      m1.headers,
    );
    assert.equal(reserveOrdinary6s.status, 201);
    const ordinary6sId = ((await reserveOrdinary6s.json()) as { id: string }).id;
    const uploadOrdinary6s = await call(`/api/media/${ordinary6sId}/upload`, {
      method: "PUT",
      headers: { origin, ...m1.headers },
      body: clip6sBytes,
    });
    assert.equal(uploadOrdinary6s.status, 200);
    await processingPromise;
    assert.equal(
      (await activeDance.media.ports.repository.get(ordinary6sId)).state,
      "ready",
    );
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM dance_host_selections")
        .first("n"),
      0,
    );

    await expectCommunityError(
      () =>
        projectReadyMediaRoutineSelection({
          db: runtime.db,
          config,
          reads: publicReads,
          currentConfiguration: async () => config,
          mediaId: ordinary6sId,
        }),
      403,
      "dance_reference_intent_required",
    );
    await expectCommunityError(
      () =>
        referenceAccess({
          communityId: config.communityId,
          accountId: m2.accountId,
          resourceId: ordinary6sId,
          target: {
            communityId: config.communityId,
            songKey: allowedSong.songKey,
            songRevision: 1,
            audioSha256: allowedSong.audioPin.sha256,
            reference: { id: hex(71), revision: 1 },
            offerId: null,
          },
          interval: { startSample: 0, durationSamples: 6 * 48_000 },
          reference: {
            id: hex(71),
            revision: 1,
            epoch: 1,
            segmentId: hex(72),
            segmentLayoutSha256: hex(73),
          },
          mediaEpoch: 1,
        }),
      403,
      "dance_reference_unavailable",
    );

    // 3. Member 1 posts 6s (288,000 samples) routine clip with danceIntent: "new_choreography" -> automatically projected!
    const reserve6s = await post(
      "/api/media",
      {
        requestId: "member1_routine_6s_001",
        songKey: allowedSong.songKey,
        songRevision: 1,
        recordingSha256: clip6sSha,
        bytes: clip6sBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
        danceIntent: "new_choreography",
      },
      m1.headers,
    );
    assert.equal(reserve6s.status, 201);
    const routine6sId = ((await reserve6s.json()) as { id: string }).id;
    const upload6s = await call(`/api/media/${routine6sId}/upload`, {
      method: "PUT",
      headers: { origin, ...m1.headers },
      body: clip6sBytes,
    });
    assert.equal(upload6s.status, 200);
    await processingPromise;
    const routineRecord =
      await activeDance.media.ports.repository.get(routine6sId);
    assert.equal(routineRecord.state, "ready");
    assert.equal(routineRecord.danceIntent, "new_choreography");
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM dance_host_selections")
        .first("n"),
      1,
    );

    // Wrong songRevision fails closed on referenceAccess.
    await expectCommunityError(
      () =>
        referenceAccess({
          communityId: config.communityId,
          accountId: m2.accountId,
          resourceId: routine6sId,
          target: {
            communityId: config.communityId,
            songKey: allowedSong.songKey,
            songRevision: 2,
            audioSha256: allowedSong.audioPin.sha256,
            reference: { id: hex(74), revision: 1 },
            offerId: null,
          },
          interval: { startSample: 0, durationSamples: 6 * 48_000 },
          reference: {
            id: hex(74),
            revision: 1,
            epoch: 1,
            segmentId: hex(75),
            segmentLayoutSha256: hex(76),
          },
          mediaEpoch: 1,
        }),
      409,
      "dance_reference_changed",
    );

    // Re-running projectReadyMediaRoutineSelection is idempotent on retry.
    const projected1 = await projectReadyMediaRoutineSelection({
      db: runtime.db,
      config,
      reads: publicReads,
      currentConfiguration: async () => config,
      mediaId: routine6sId,
    });
    assert.equal(projected1.revision, 1);
    assert.equal(projected1.songKey, allowedSong.songKey);
    const projected2 = await projectReadyMediaRoutineSelection({
      db: runtime.db,
      config,
      reads: publicReads,
      currentConfiguration: async () => config,
      mediaId: routine6sId,
    });
    assert.equal(projected2.revision, 1);
    assert.equal(projected2.referenceId, projected1.referenceId);
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM dance_host_selections")
        .first("n"),
      1,
    );

    // 4. Member 2 finds/selects Member 1's routine, plays reference video, reserves capture, and opens guide.
    const songBindingRes = await call(
      `/api/dance/songs/${allowedSong.post.postId}`,
      { headers: m2.headers },
    );
    assert.equal(songBindingRes.status, 200);
    const songBinding = (await songBindingRes.json()) as { songKey: string };
    assert.equal(songBinding.songKey, allowedSong.songKey);

    const catRes = await call(
      `/api/dance/catalogue?songKey=${allowedSong.songKey}`,
      { headers: m2.headers },
    );
    assert.equal(catRes.status, 200);
    const catBody = (await catRes.json()) as {
      choices: Array<{
        communityId: string;
        songKey: string;
        songRevision: number;
        audioSha256: string;
        reference: { id: string; revision: number } | null;
        offerId: string | null;
        title: string;
        durationMs: number;
        playback: string;
        recordingAllowed: boolean;
      }>;
      consent: DancePrivatePolicyV2["consent"];
    };
    assert.equal(catBody.choices.length, 1);
    const choice = catBody.choices[0]!;
    assert.equal(choice.playback, "ready");
    assert.equal(choice.recordingAllowed, true);
    assert.equal(choice.durationMs, 6000);
    assert.equal(choice.songRevision, 1);
    assert.deepEqual(choice.reference, {
      id: projected1.referenceId,
      revision: 1,
    });

    const targetParam = encodeURIComponent(
      JSON.stringify({
        communityId: choice.communityId,
        songKey: choice.songKey,
        songRevision: choice.songRevision,
        audioSha256: choice.audioSha256,
        reference: choice.reference,
        offerId: choice.offerId,
      }),
    );
    // A durable routine must be verifiable before it can grant a lease.
    // Simulate a missing publication journal on a locally ready row.
    const markDurable = async () => {
      await runtime.db.prepare(
        "UPDATE community_media SET body=json_set(body,'$.publicationConsent',?) WHERE id=?",
      ).bind(VIDEO_CONSENT, routine6sId).run();
    };
    const expectRoutineOmitted = async () => {
      const response = await call(`/api/dance/catalogue?songKey=${allowedSong.songKey}`, {
        headers: m2.headers,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(((await response.json()) as typeof catBody).choices, []);
      assert.equal(
        (await call(`/api/dance/reference?target=${targetParam}`, { headers: m2.headers })).status,
        410,
      );
    };
    await markDurable();
    await expectRoutineOmitted();
    await runtime.db.prepare(
      "UPDATE community_media SET body=json_remove(body,'$.publicationConsent') WHERE id=?",
    ).bind(routine6sId).run();

    const refRes = await call(`/api/dance/reference?target=${targetParam}`, {
      headers: m2.headers,
    });
    assert.equal(refRes.status, 200);
    const refGrant = (await refRes.json()) as {
      url: string;
      expiresAt: number;
      renewAt: number;
    };
    assert.equal(refGrant.url, `${origin}/api/media/${routine6sId}/playback`);
    const refPlayback = await call(`/api/media/${routine6sId}/playback`);
    assert.equal(refPlayback.status, 200);
    assert.equal(
      await sha256(new Uint8Array(await refPlayback.arrayBuffer())),
      routineRecord.rendition?.sha256,
    );

    const captureReqBody = {
      version: "pirate.dance-capture-request/2" as const,
      commandId: "member2_do_this_dance_001",
      target: {
        communityId: choice.communityId,
        songKey: choice.songKey,
        songRevision: choice.songRevision,
        audioSha256: choice.audioSha256,
        reference: choice.reference,
        offerId: choice.offerId,
      },
      publication: { kind: "private" as const },
      consent: {
        accepted: true as const,
        version: policy.consent.version,
        termsHash: policy.consent.termsHash,
        publicityPolicyHash: policy.consent.publicityPolicyHash,
      },
    };
    const capRes1 = await post(
      "/api/dance/captures",
      captureReqBody,
      m2.headers,
    );
    assert.equal(capRes1.status, 200);
    const capture1 = (await capRes1.json()) as PrivateCaptureV2;
    assert.equal(capture1.learner.accountId, m2.accountId);
    assert.equal(capture1.songRevision, 1);
    assert.equal(capture1.reference?.id, projected1.referenceId);
    assert.equal(capture1.reference?.revision, 1);

    // Retry with same commandId is idempotent.
    const capRes2 = await post(
      "/api/dance/captures",
      captureReqBody,
      m2.headers,
    );
    assert.equal(capRes2.status, 200);
    const capture2 = (await capRes2.json()) as PrivateCaptureV2;
    assert.equal(capture2.captureId, capture1.captureId);
    assert.equal(capture2.captureHash, capture1.captureHash);

    const guideRes = await call(
      `/api/dance/captures/${capture1.captureId}/guide`,
      { headers: m2.headers },
    );
    assert.equal(guideRes.status, 200);
    const guideBody = (await guideRes.json()) as {
      access: string;
      playback_url: string;
      audioSha256: string;
      songRevision: number;
    };
    assert.equal(guideBody.access, "public");
    assert.equal(guideBody.songRevision, 1);
    assert.equal(guideBody.audioSha256, allowedSong.audioPin.sha256);
    assert.equal(
      guideBody.playback_url,
      `${origin}/api/public/posts/${allowedSong.post.postId}/audio`,
    );
    const guideAudioRes = await call(
      `/api/public/posts/${allowedSong.post.postId}/audio`,
    );
    assert.equal(guideAudioRes.status, 200);
    assert.equal(
      `0x${await sha256(new Uint8Array(await guideAudioRes.arrayBuffer()))}`,
      allowedSong.audioPin.sha256,
    );

    // 5. Private participant take stays private, out of feed, and refused as a reference routine.
    const privReserve = await post(
      "/api/media",
      {
        requestId: "member2_private_take_001",
        songKey: capture1.songKey,
        songRevision: capture1.songRevision,
        recordingSha256: clip6sSha,
        bytes: clip6sBytes.byteLength,
        startSample: capture1.startSample,
        durationSamples: capture1.durationSamples,
        purpose: "private-review",
        publicConsent: false,
      },
      {
        ...m2.headers,
        "x-dance-capture-id": capture1.captureId,
        "x-dance-capture-hash": capture1.captureHash,
      },
    );
    assert.equal(privReserve.status, 201);
    const privMediaId = ((await privReserve.json()) as { id: string }).id;
    const privUpload = await call(`/api/media/${privMediaId}/upload`, {
      method: "PUT",
      headers: { origin, ...m2.headers },
      body: clip6sBytes,
    });
    assert.equal(privUpload.status, 200);
    await processingPromise;
    assert.equal(
      (await activeDance.media.ports.repository.get(privMediaId)).state,
      "ready",
    );

    assert.equal(
      (
        await call(`/api/media/${privMediaId}/playback`, {
          headers: m2.headers,
        })
      ).status,
      200,
    );
    assert.equal((await call(`/api/media/${privMediaId}/playback`)).status, 401);
    assert.equal(
      (
        await call(`/api/media/${privMediaId}/playback`, {
          headers: m1.headers,
        })
      ).status,
      403,
    );

    await expectCommunityError(
      () =>
        projectReadyMediaRoutineSelection({
          db: runtime.db,
          config,
          reads: publicReads,
          currentConfiguration: async () => config,
          mediaId: privMediaId,
        }),
      403,
      "dance_reference_purpose_invalid",
    );
    await expectCommunityError(
      () =>
        referenceAccess({
          communityId: config.communityId,
          accountId: m2.accountId,
          resourceId: privMediaId,
          target: {
            communityId: config.communityId,
            songKey: allowedSong.songKey,
            songRevision: 1,
            audioSha256: allowedSong.audioPin.sha256,
            reference: { id: hex(81), revision: 1 },
            offerId: null,
          },
          interval: { startSample: 0, durationSamples: 6 * 48_000 },
          reference: {
            id: hex(81),
            revision: 1,
            epoch: 1,
            segmentId: hex(82),
            segmentLayoutSha256: hex(83),
          },
          mediaEpoch: 1,
        }),
      403,
      "dance_reference_unavailable",
    );

    const feedBody = (await (await call("/api/media/feed")).json()) as {
      items: Array<{ id: string }>;
    };
    assert.deepEqual(
      feedBody.items.map((i) => i.id).sort(),
      [ordinary4sId, ordinary6sId, routine6sId].sort(),
    );

    // 6. Withdrawing Member 1's routine immediately closes reference lease & catalogue.
    const withdrawRes = await call(`/api/media/${routine6sId}`, {
      method: "DELETE",
      headers: { origin, ...m1.headers },
    });
    assert.equal(withdrawRes.status, 200);
    assert.equal(
      (await call(`/api/dance/reference?target=${targetParam}`, { headers: m2.headers })).status,
      410,
    );
    assert.equal(
      (await call(`/api/dance/catalogue?songKey=${allowedSong.songKey}`, { headers: m2.headers })).status,
      410,
    );
    // Unlike the legacy fixture, a withdrawn public post is omitted from the
    // catalogue while direct requests for the old target still fail closed.
    await markDurable();
    await expectRoutineOmitted();

    // Project ready siblings, then retire the newest page before listing.
    const live: string[] = [];
    const readyAt = Date.now();
    for (let i = 0; i < 41; i++) {
      const id = crypto.randomUUID();
      const record = { ...routineRecord, id, requestId: `catalogue_sibling_${i}`, readyAt: readyAt - i };
      await runtime.db.prepare(
        `INSERT INTO community_media
         (id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      ).bind(id, config.communityId, m1.accountId, record.requestId, record.revision,
        record.state, record.purpose, record.expiresAt, record.readyAt, canonical(record)).run();
      const sibling = await projectReadyMediaRoutineSelection({
        db: runtime.db, config, reads: publicReads, currentConfiguration: async () => config, mediaId: id,
      });
      if (i >= 20) {
        live.push(sibling.referenceId);
        continue;
      }
      const state = ["withdrawn", "revoked", "expired", "ready"][i % 4]!;
      const expiresAt = state === "ready" ? readyAt - 1 : record.expiresAt;
      await runtime.db.prepare(
        `UPDATE community_media SET state=?, expires_at=?,
         body=json_set(body,'$.state',?,'$.expiresAt',?,'$.publicationConsent',?) WHERE id=?`,
      ).bind(state, expiresAt, state, expiresAt, VIDEO_CONSENT, id).run();
    }

    const page = async (cursor = "") => {
      const query = new URLSearchParams({ songKey: allowedSong.songKey });
      if (cursor) query.set("cursor", cursor);
      const response = await call(`/api/dance/catalogue?${query}`, { headers: m2.headers });
      assert.equal(response.status, 200);
      return await response.json() as typeof catBody & { cursor: string | null };
    };
    const expectLivePages = async () => {
      const first = await page();
      assert.equal(first.choices.length, 20);
      assert.ok(first.cursor);
      const last = await page(first.cursor);
      assert.equal(last.cursor, null);
      const choices = [...first.choices, ...last.choices];
      assert.deepEqual(choices.map((item) => item.reference?.id), live);
      assert.ok(choices.every((item) => item.playback === "ready"));
      assert.equal(
        (await call(`/api/dance/reference?target=${targetParam}`, { headers: m2.headers })).status,
        410,
      );
    };
    await expectLivePages();

    // An open offer would put the withdrawn original ahead of every sibling.
    await runtime.db.batch([
      runtime.db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES('program','fixture')"),
      runtime.db.prepare(
        `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,
          purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
         VALUES('program','offer','drawing',?,0,?,'fixture','[]','fixture','{}','open')`,
      ).bind(allowedSong.songKey, readyAt + 120_000),
      runtime.db.prepare(
        `INSERT INTO dance_host_selections
         SELECT community_id,song_key,reference_id,'offer',revision,
           json_set(body_json,'$.offerProgramId','program','$.offer',json_object('offerId','offer'))
         FROM dance_host_selections WHERE reference_id=? AND offer_id=''`,
      ).bind(projected1.referenceId),
    ]);
    await expectLivePages();
  },
);
