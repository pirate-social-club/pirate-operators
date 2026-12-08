// Focused local Web2 phone-width (390x844) end-to-end verification:
// real HTTPS loopback server -> communityFetch + communityQueue -> verified
// pirate.community-post/4 catalog songs -> phone Chromium composer -> real
// local FFmpegMediaProcessor -> signed-out phone feed <video> playback ->
// old allowsDerivatives: false song admission -> preserved private-review
// participant capture & operator review -> /api/dance/catalogue check.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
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
import { verifyLoginOffline } from "./login-verifier.ts";
import { canonical, hashJson, publicId } from "../packages/community/common.ts";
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
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { sha256 } from "../packages/community-media/validation.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  communityFetch,
  communityQueue,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { selectedCommunityMediaPosting } from "../services/community-media-posting.ts";
import { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { DANCE_HOST_INPUTS_SCHEMA_PROPOSAL } from "../services/dance-account-facts-store.ts";
import {
  closedDanceReferenceAccess,
  createDanceProtectedHostProducers,
} from "../services/dance-protected-host.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import {
  DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
  DanceSource3Bindings,
} from "../services/dance-source3-bindings.ts";
import { communityRuntime } from "../test/community-runtime.ts";
import { danceFixture, dh } from "../test/dance-fixture.ts";

const exec = promisify(execFile);
const requireFromWeb = createRequire(
  new URL("../apps/web/package.json", import.meta.url),
);

interface PlaywrightPage {
  goto(url: string): Promise<unknown>;
  url(): string;
  locator(selector: string): PlaywrightLocator;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): PlaywrightLocator;
  getByText(
    text: string | RegExp,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  waitForEvent(event: "filechooser"): Promise<{
    setFiles(files: string | string[]): Promise<void>;
  }>;
  evaluate<R, A = void>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
  on(event: string, listener: (...args: any[]) => void): void;
}
interface PlaywrightLocator {
  click(): Promise<void>;
  count(): Promise<number>;
  first(): PlaywrightLocator;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  textContent(): Promise<string | null>;
  waitFor(options?: {
    state?: "visible" | "hidden" | "attached" | "detached";
    timeout?: number;
  }): Promise<void>;
}
interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  addCookies(
    cookies: Array<{
      name: string;
      value: string;
      url: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: "Lax" | "Strict" | "None";
    }>,
  ): Promise<void>;
  cookies(urls?: string | string[]): Promise<Array<{ name: string }>>;
  close(): Promise<void>;
}
interface PlaywrightBrowser {
  newContext(options: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) =>
  `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function mimeFor(pathname: string): string {
  switch (extname(pathname)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".png":
      return "image/png";
    case ".mp3":
      return "audio/mpeg";
    case ".ttf":
      return "font/ttf";
    default:
      return "application/octet-stream";
  }
}

function multiPostChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex,
    blockHash = (number: bigint) =>
      keccak256(stringToHex(`web2 e2e block ${number}`));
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
        const found = raws
          .map(decode)
          .find(
            (e) =>
              e.publication.communityId.toLowerCase() ===
                args[0].toLowerCase() &&
              e.publication.postId.toLowerCase() === args[1].toLowerCase(),
          );
        if (found) return found.publication;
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

async function pollUntil<T>(
  label: string,
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

test(
  "phone-width Web2 reference video post, local FFmpeg render, signed-out feed playback, old allowsDerivatives:false song admission, and private Dance isolation",
  { timeout: 120_000 },
  async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), "pirate-web2-video-e2e-"));
    const runtime = await communityRuntime();
    const distRoot = resolve(
      new URL("../apps/web/dist/live", import.meta.url).pathname,
    );
    await stat(join(distRoot, "index.html"));

    let browser: PlaywrightBrowser | undefined;
    let server: ReturnType<typeof createHttpsServer> | undefined;
    t.after(async () => {
      await browser?.close().catch(() => {});
      if (server) {
        await new Promise<void>((resolveClose) =>
          server!.close(() => resolveClose()),
        );
      }
      await runtime.dispose();
      await rm(tempDir, { recursive: true, force: true });
    });

    // 1. Generate ephemeral loopback TLS certificate and bind 127.0.0.1:0.
    const keyPath = join(tempDir, "tls-key.pem"),
      certPath = join(tempDir, "tls-cert.pem");
    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ]);

    let dispatchRequest: (req: Request) => Promise<Response> = async () =>
      new Response("booting", { status: 503 });
    const observedFeedCookies: Array<string | null> = [];
    const observedPlaybackStatuses: number[] = [];

    server = createHttpsServer(
      {
        key: await readFile(keyPath),
        cert: await readFile(certPath),
      },
      async (req, res) => {
        try {
          const addressInfo = server!.address() as AddressInfo;
          const url = `https://127.0.0.1:${addressInfo.port}${req.url ?? "/"}`;
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const bodyBuffer = Buffer.concat(chunks);
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (Array.isArray(v)) headers.set(k, v.join(", "));
            else if (typeof v === "string") headers.set(k, v);
          }
          if (req.url?.startsWith("/api/media/feed")) {
            observedFeedCookies.push(headers.get("cookie"));
          }
          const webReq = new Request(url, {
            method: req.method ?? "GET",
            headers,
            body:
              req.method === "GET" || req.method === "HEAD"
                ? undefined
                : bodyBuffer,
          });
          const webRes = await dispatchRequest(webReq);
          if (req.url?.includes("/playback")) {
            observedPlaybackStatuses.push(webRes.status);
          }
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, name) => {
            if (name.toLowerCase() !== "set-cookie") res.setHeader(name, value);
          });
          const setCookies = (
            webRes.headers as Headers & { getSetCookie?: () => string[] }
          ).getSetCookie?.();
          if (setCookies && setCookies.length > 0) {
            res.setHeader("set-cookie", setCookies);
          } else {
            const single = webRes.headers.get("set-cookie");
            if (single) res.setHeader("set-cookie", single);
          }
          const out = Buffer.from(await webRes.arrayBuffer());
          res.end(out);
        } catch (error) {
          res.statusCode = 500;
          res.end(String(error));
        }
      },
    );

    await new Promise<void>((resolveListen) =>
      server!.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const port = (server.address() as AddressInfo).port;
    const origin = `https://127.0.0.1:${port}`;

    // 2. Generate real 48 kHz MP3 catalog song audio and 6s phone MP4 clip via local FFmpeg.
    const allowedMp3Path = join(tempDir, "song-allowed.mp3"),
      blockedMp3Path = join(tempDir, "song-blocked.mp3"),
      clipMp4Path = join(tempDir, "dance-clip.mp4");
    await exec("/usr/bin/ffmpeg", [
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
      allowedMp3Path,
    ]);
    await exec("/usr/bin/ffmpeg", [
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
      blockedMp3Path,
    ]);
    await exec("/usr/bin/ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=30:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000:duration=6",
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
      clipMp4Path,
    ]);
    const allowedAudioBytes = new Uint8Array(await readFile(allowedMp3Path)),
      blockedAudioBytes = new Uint8Array(await readFile(blockedMp3Path)),
      clipBytes = new Uint8Array(await readFile(clipMp4Path)),
      clipSha256 = await sha256(clipBytes);

    // 3. Apply D1 schemas and publish two local eligible pirate.community-post/4
    // fixture songs (no ACR writer or external credentials).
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
        new URL("../packages/community/catalog-obligation.sql", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../packages/community-media/schema.sql", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../packages/dance/schema.sql", import.meta.url),
        "utf8",
      ),
    ]);
    await runtime.db.batch(
      [
        ...sqlFiles,
        DANCE_HOST_INPUTS_SCHEMA_PROPOSAL,
        DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
      ]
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
      dancer = privateKeyToAccount(`0x${"11".repeat(32)}`),
      reviewerAccount = privateKeyToAccount(`0x${"33".repeat(32)}`);

    const communityKey = h("web2 reference dance community"),
      recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: h("web2 recognition namespace"),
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
        installationId: h("web2 reference installation"),
        configurationRevision: 1,
        postsContract: addr(34),
        controller: controller.address.toLowerCase(),
        publisher: publisher.address.toLowerCase(),
        operatorPayments: addr(0),
        learningRecords: addr(36),
        app: { label: "Local Dance Web2", origin },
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
        nonce: 10 + index,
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
      const subId = `catalog_sub_${index}`,
        jobId = `catalog_job_${index}`;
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

    const blockedPublished = await publishCatalogSong(
      1,
      "Locked derivative song",
      blockedAudioBytes,
      false,
    );
    const allowedPublished = await publishCatalogSong(
      2,
      "Permitted reference song",
      allowedAudioBytes,
      true,
    );
    postsChain.mine();

    const ipfsTransport = async (request: Request) => {
      const cid = new URL(request.url).pathname.split("/").at(-1)!;
      const bytes = ipfsDocuments.get(cid);
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response("missing", { status: 404 });
    };
    const publicReads = {
      client: postsChain.client,
      profile: postsChain.profile,
      transport: ipfsTransport,
      configurationHistory: async () => [config],
    };

    const danceSource = {
      schema: "pirate.dance-verdict/1" as const,
      domain: {
        chainId: 6343n,
        communityId: config.communityId,
        verifier: addr(20),
      },
      pin: {
        directory: config.directory,
        directoryRuntimeHash: hex(51),
        v4: config.learningRecords,
        v4RuntimeHash: hex(52),
        posts: config.postsContract,
        postsRuntimeHash: postsChain.profile.runtimeCodeHash,
        fixedPublisher: config.publisher,
        deploymentBlock: 1n,
        runtimeCodeHash: hex(53),
        rulesSha256: hex(55),
        rubricSha256: hex(56),
        termsSha256: hex(57),
        mediaPolicySha256: hex(58),
        publicityPolicyHash: hex(59),
      },
      capturePolicy: addr(21),
      capturePolicyRuntimeHash: hex(60),
      sourceHash: dh(24) as Hex,
    };

    const songProjection = createDancePublishedSongProjection({
      db: runtime.db,
      config,
      source: danceSource,
      reads: publicReads,
      currentConfiguration: async () => config,
    });
    const songFactsByPostId = createDancePublishedSongFactsByPostId({
      db: runtime.db,
      config,
      source: danceSource,
      reads: publicReads,
      currentConfiguration: async () => config,
    });
    const protectedHost = createDanceProtectedHostProducers({
      db: runtime.db,
      source: danceSource,
      config,
      client: postsChain.client,
      reads: publicReads,
    });

    const songAudioByKey = new Map<string, Uint8Array>([
      [allowedPublished.songKey, allowedPublished.audioBytes],
      [blockedPublished.songKey, blockedPublished.audioBytes],
    ]);
    let ffmpegRenderCount = 0;
    const ffmpegProcessor = new FFmpegMediaProcessor({
      tempRoot: tempDir,
      loadSong: async (media) => {
        const bytes = songAudioByKey.get(media.songKey);
        assert.ok(bytes, `missing song audio for ${media.songKey}`);
        return bytes;
      },
    });

    const fixture = danceFixture(),
      inner = fixture.ports;
    let reviewerAccountId = "";
    const dancePorts = {
      ...inner,
      authority: async (_community: string, actorId: string, learnerId: string) => {
        const isReviewer = actorId === reviewerAccountId;
        const facts = await inner.authority(
          dh(1),
          isReviewer ? "owner" : "learner",
          "learner",
        );
        return {
          ...facts,
          actor: {
            ...facts.actor,
            accountId: actorId,
            knownAliases: [actorId],
          },
          learner: {
            ...facts.learner,
            accountId: learnerId,
            knownAliases: [learnerId],
          },
          owner: {
            ...facts.owner,
            accountId: reviewerAccountId || facts.owner.accountId,
            expiresAtMs: Date.now() + 3_600_000,
          },
          fence: { sql: "1", values: [] },
        };
      },
      authorization: async () => ({ sql: "1", values: [] }),
      reviewerAuthorization: async () => ({ sql: "1", values: [] }),
      rules: async () => ({ sql: "1", values: [] }),
      admitCapture: async (
        community: string,
        actorId: string,
        selection: {
          songKey: string;
          offerId: string | null;
          referenceId: string | null;
        },
      ) => {
        const admitted = await inner.admitCapture(dh(1), "learner", selection);
        const currentAuthority = await inner.authority(
          dh(1),
          "learner",
          "learner",
        );
        const projected = await songProjection(selection.songKey, 1);
        return {
          ...admitted,
          capture: {
            ...admitted.capture,
            communityId: community,
            source: { ...admitted.capture.source, communityId: community },
            learner: {
              ...admitted.capture.learner,
              accountId: actorId,
              knownAliases: [actorId],
            },
            audioSha256: `0x${projected.audioSha256}`,
            songDurationSamples: projected.durationSamples,
            startSample: 0,
            durationSamples: 6 * 48_000,
            expected: {
              ownerEpoch: currentAuthority.owner.epoch,
              configurationRevision:
                currentAuthority.epochs.configurationRevision,
              rulesEpoch: currentAuthority.epochs.rulesEpoch,
              mediaEpoch: currentAuthority.epochs.mediaEpoch,
            },
            expiresAtMs: Date.now() + 3_600_000,
          },
          fence: { sql: "1", values: [] },
        };
      },
    };

    const source3 = new DanceSource3Bindings({
      db: runtime.db,
      communityId: config.communityId,
      sourceHash: dh(24),
      dance: dancePorts,
    });

    const deploymentProfile: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Local Dance Web2",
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

    let activeDance!: CommunityPrivateDance;
    const queuedJobs: unknown[] = [];
    let processingPromise = Promise.resolve();

    const assetsFetcher = {
      fetch: async (input: RequestInfo | URL) => {
        const reqUrl = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        const rel = reqUrl.pathname.startsWith("/app/")
          ? reqUrl.pathname.slice(1)
          : "index.html";
        const full = resolve(distRoot, rel);
        if (!full.startsWith(distRoot + "/"))
          return new Response("forbidden", { status: 403 });
        try {
          const bytes = await readFile(full);
          return new Response(new Uint8Array(bytes), {
            headers: { "content-type": mimeFor(full) },
          });
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    };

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
      ASSETS: assetsFetcher,
      COMMUNITY_NAME: "Local Dance Web2",
      PLAN_ID: deploymentProfile.planId,
      APPLICATION_PROFILE_HASH: hex(44),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      DANCE_PRODUCTION_INPUTS: {},
    } as unknown as CommunityEnv;

    const ports: CommunityDependencies = {
      deployment: deploymentProfile,
      configuration: async () => config,
      freshConfiguration: async () => config,
      publicReads,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      privateDance: async () => activeDance,
    };

    const renderer = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        ffmpegRenderCount++;
        const request = new Request(input, {
          ...init,
          body: await new Response(init?.body).arrayBuffer(),
        });
        return communityMediaRender(request, ffmpegProcessor, {
          authorize: async () => true,
          current: async (_community, id) =>
            activeDance.media.ports.repository.get(id),
          song: async (_community, songKey, songRevision) =>
            songProjection(songKey, songRevision),
          now: () => Date.now(),
        });
      },
    };

    const baseDanceConfig = {
      db: runtime.db,
      bucket: runtime.media,
      communityId: config.communityId,
      renderer,
      dance: dancePorts,
      source3,
      catalogue: protectedHost.catalogue,
      active: async () => true,
      reservation: (
        actor: { accountId: string },
        intent: Parameters<typeof source3.reservation>[1],
        song: Parameters<typeof source3.reservation>[2],
      ) => source3.reservation(actor, intent, song),
      preview: (
        who: { accountId: string },
        media: Parameters<typeof source3.preview>[1],
      ) => source3.preview(who, media),
      song: songProjection,
      songByPostId: songFactsByPostId,
      enqueue: async (job: unknown) => {
        await env.JOBS.send(job as never);
      },
    };
    activeDance = new CommunityPrivateDance(baseDanceConfig);
    dispatchRequest = (req) => communityFetch(req, env, ports);

    // 4. Sign in dancer and reviewer accounts via real /api/auth/challenge + /api/auth/verify.
    const apiPost = (
      path: string,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ) =>
      dispatchRequest(
        new Request(`${origin}${path}`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        }),
      );
    const signInAccount = async (account: typeof dancer) => {
      const ch = (await (
        await apiPost("/api/auth/challenge", { address: account.address })
      ).json()) as { id: string; message: string };
      const ver = await apiPost("/api/auth/verify", {
        id: ch.id,
        signature: await account.signMessage({ message: ch.message }),
      });
      assert.equal(ver.status, 200);
      const setCookie = ver.headers.get("set-cookie")!;
      const [cookiePair] = setCookie.split(";");
      const eqIdx = cookiePair!.indexOf("=");
      const body = (await ver.json()) as { csrf: string };
      return {
        cookieHeader: cookiePair!,
        cookieName: cookiePair!.slice(0, eqIdx),
        cookieValue: cookiePair!.slice(eqIdx + 1),
        csrf: body.csrf,
      };
    };

    const dancerAuth = await signInAccount(dancer);
    const reviewerAuth = await signInAccount(reviewerAccount);

    const dancerRow = await runtime.db
      .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
      .bind(dancer.address.toLowerCase())
      .first<{ account_id: string }>();
    const reviewerRow = await runtime.db
      .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
      .bind(reviewerAccount.address.toLowerCase())
      .first<{ account_id: string }>();
    assert.ok(dancerRow && reviewerRow);
    reviewerAccountId = reviewerRow.account_id;

    // Sign EIP-712 controller CommunityMediaPostingDecision for dancer.
    const nowSec = Math.floor(Date.now() / 1000);
    const decisionBody = {
      schema: "pirate.community-media-posting-decision/1" as const,
      purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
      communityId: config.communityId,
      origin,
      accountId: dancerRow.account_id,
      wallet: dancer.address.toLowerCase() as `0x${string}`,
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

    activeDance = new CommunityPrivateDance({
      ...baseDanceConfig,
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
    });

    const evidenceDir = process.env.EVIDENCE_DIR
      ? resolve(process.env.EVIDENCE_DIR)
      : join(tempDir, "evidence");
    await mkdir(evidenceDir, { recursive: true });

    // 5. Launch phone-width Chromium (390x844, coarse pointer, touch).
    const { chromium } = requireFromWeb("@playwright/test") as {
      chromium: {
        launch(options: Record<string, unknown>): Promise<PlaywrightBrowser>;
      };
    };
    browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
      ],
    });

    const authorContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
      permissions: ["camera", "microphone"],
    });
    await authorContext.addCookies([
      {
        name: dancerAuth.cookieName,
        value: dancerAuth.cookieValue,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    const page = await authorContext.newPage();
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));
    page.on("console", (msg: { type(): string; text(): string }) => {
      if (
        msg.type() === "error" &&
        msg.text().toLowerCase().includes("content security policy")
      ) {
        cspViolations.push(msg.text());
      }
    });

    await page.goto(`${origin}/#/`);
    await page
      .getByRole("heading", { name: "Local Dance Web2" })
      .waitFor({ state: "visible" });

    const phoneFacts = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      coarseMobile: window.matchMedia(
        "(pointer: coarse) and (max-width: 767px)",
      ).matches,
    }));
    assert.equal(phoneFacts.innerWidth, 390);
    assert.equal(phoneFacts.innerHeight, 844);
    assert.equal(phoneFacts.coarseMobile, true);
    assert.ok(phoneFacts.scrollWidth <= phoneFacts.innerWidth);

    // Open composer -> Video.
    await page.getByRole("button", { name: "Post", exact: true }).click();
    const postVideoBtn = page.getByRole("button", {
      name: "Post a video",
      exact: true,
    });
    await postVideoBtn.waitFor({ state: "visible" });
    await postVideoBtn.click();

    // Case A: an already-published song whose signed terms say allowsDerivatives:
    // false is available like any other song: the phone plan is ready and the
    // server admits a direct reservation (withdrawn at once; nothing renders).
    await page
      .getByRole("button", { name: "Play Locked derivative song" })
      .click();
    await page
      .getByRole("button", { name: "Use Locked derivative song", exact: true })
      .click();

    await page
      .locator('[data-song-plan="ready"]')
      .waitFor({ state: "attached" });
    await page
      .getByRole("button", { name: "Next", exact: true })
      .waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-song-plan="ineligible"]').count(), 0);

    const oldSongDancerHeaders = {
      cookie: dancerAuth.cookieHeader,
      "x-csrf-token": dancerAuth.csrf,
    };
    const directOldSongReserve = await apiPost(
      "/api/media",
      {
        requestId: "direct_old_song_member_video_001",
        songKey: blockedPublished.songKey,
        songRevision: 1,
        recordingSha256: clipSha256,
        bytes: clipBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
      },
      oldSongDancerHeaders,
    );
    assert.equal(directOldSongReserve.status, 201);
    const directOldSong = (await directOldSongReserve.json()) as { id: string };
    const directOldSongWithdraw = await dispatchRequest(
      new Request(`${origin}/api/media/${directOldSong.id}`, {
        method: "DELETE",
        headers: { ...oldSongDancerHeaders, origin },
      }),
    );
    assert.equal(directOldSongWithdraw.status, 200);
    assert.equal(ffmpegRenderCount, 0);

    const screenshotRefused = join(
      evidenceDir,
      "01-phone-old-song-available.png",
    );
    await page.screenshot({ path: screenshotRefused });

    // Case B: Switch to song with allowsDerivatives: true, upload 6s clip on phone camera surface, post & render via FFmpeg.
    // Re-enter the composer fresh to pick the next song.
    await page.goto("about:blank");
    await page.goto(`${origin}/#/`);
    await page
      .getByRole("heading", { name: "Local Dance Web2" })
      .waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Post", exact: true }).click();
    const reenteredPostVideo = page.getByRole("button", {
      name: "Post a video",
      exact: true,
    });
    await reenteredPostVideo.waitFor({ state: "visible" });
    await reenteredPostVideo.click();
    await page
      .getByRole("button", { name: "Play Permitted reference song" })
      .click();
    await page
      .getByRole("button", {
        name: "Use Permitted reference song",
        exact: true,
      })
      .click();

    await page
      .locator('[data-song-plan="ready"]')
      .waitFor({ state: "attached" });
    const nextBtn = page.getByRole("button", { name: "Next", exact: true });
    await nextBtn.waitFor({ state: "visible" });
    await nextBtn.click();

    await page.locator("[data-video-viewfinder]").waitFor({ state: "visible" });
    const uploadBtn = page.getByRole("button", {
      name: /^(Upload|Upload a video|Choose a video instead)$/,
    });
    await uploadBtn.first().waitFor({ state: "visible" });
    const screenshotCapture = join(evidenceDir, "02-phone-capture-ready.png");
    await page.screenshot({ path: screenshotCapture });

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      uploadBtn.first().click(),
    ]);
    await chooser.setFiles(clipMp4Path);

    const publishBtn = page.getByRole("button", { name: "Post", exact: true });
    await publishBtn.waitFor({ state: "visible" });
    await pollUntil("Post button enabled", () => publishBtn.isEnabled());
    const screenshotReview = join(evidenceDir, "03-phone-review-surface.png");
    await page.screenshot({ path: screenshotReview });

    await publishBtn.click();
    await pollUntil("FFmpeg render and composer return to home feed", async () => {
      await processingPromise;
      return page.url().endsWith("/#/") && ffmpegRenderCount >= 1 ? true : null;
    });

    await page
      .locator('section[aria-label="Reference dance videos"]')
      .waitFor({ state: "visible" });
    await authorContext.close();

    // Verify public media row & rendition in D1/R2.
    const publicFeedRes = await dispatchRequest(
      new Request(`${origin}/api/media/feed`),
    );
    assert.equal(publicFeedRes.status, 200);
    const publicFeedBody = (await publicFeedRes.json()) as {
      items: Array<{
        id: string;
        title: string;
        playbackUrl: string;
        durationMs: number;
      }>;
    };
    assert.equal(publicFeedBody.items.length, 1);
    const publicMediaId = publicFeedBody.items[0]!.id;
    const publicRecord =
      await activeDance.media.ports.repository.get(publicMediaId);
    assert.equal(publicRecord.state, "ready");
    assert.equal(publicRecord.rendition?.videoCodec, "h264");
    assert.equal(publicRecord.rendition?.audioCodec, "aac");
    assert.ok(observedFeedCookies.length > 0);
    assert.equal(
      observedFeedCookies.every((c) => c === null),
      true,
      "GET /api/media/feed must always omit credentials",
    );

    // Case C: Brand-new signed-out phone BrowserContext (zero cookies) plays the reference video from the feed.
    const signedOutContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
    });
    assert.equal((await signedOutContext.cookies(origin)).length, 0);
    const signedOutPage = await signedOutContext.newPage();
    signedOutPage.on("pageerror", (err: Error) => pageErrors.push(err.message));
    signedOutPage.on("console", (msg: { type(): string; text(): string }) => {
      if (
        msg.type() === "error" &&
        msg.text().toLowerCase().includes("content security policy")
      ) {
        cspViolations.push(msg.text());
      }
    });

    await signedOutPage.goto(`${origin}/#/`);
    const sessionCheck = await signedOutPage.evaluate(async () => {
      const r = await fetch("/api/session");
      return { status: r.status, body: await r.json() };
    });
    assert.equal(sessionCheck.status, 401);
    await signedOutPage
      .locator('[data-shell-auth="anonymous"]')
      .waitFor({ state: "visible" });

    const videoSection = signedOutPage.locator(
      'section[aria-label="Reference dance videos"]',
    );
    await videoSection.waitFor({ state: "visible" });

    const playbackResult = await pollUntil(
      "signed-out phone <video> decoding and advancing currentTime",
      async () => {
        const state = await signedOutPage.evaluate(async () => {
          const video = document.querySelector(
            'section[aria-label="Reference dance videos"] video',
          ) as HTMLVideoElement | null;
          if (!video) return null;
          video.muted = true;
          if (video.paused) {
            await video.play().catch(() => {});
          }
          return {
            src: video.getAttribute("src"),
            readyState: video.readyState,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            currentTime: video.currentTime,
            duration: video.duration,
            error: video.error ? video.error.code : null,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        return state &&
          state.readyState >= 2 &&
          state.videoWidth === 320 &&
          state.videoHeight === 240 &&
          state.currentTime > 0.2 &&
          state.error === null
          ? state
          : null;
      },
    );
    assert.equal(playbackResult.src, `/api/media/${publicMediaId}/playback`);
    assert.ok(playbackResult.scrollWidth <= playbackResult.innerWidth);

    const rangeRes = await dispatchRequest(
      new Request(`${origin}/api/media/${publicMediaId}/playback`, {
        headers: { range: "bytes=0-31" },
      }),
    );
    assert.equal(rangeRes.status, 206);
    const fullPlaybackRes = await dispatchRequest(
      new Request(`${origin}/api/media/${publicMediaId}/playback`),
    );
    assert.equal(fullPlaybackRes.status, 200);
    const deliveredBytes = new Uint8Array(await fullPlaybackRes.arrayBuffer());
    assert.equal(await sha256(deliveredBytes), publicRecord.rendition?.sha256);
    assert.ok(observedPlaybackStatuses.includes(206));

    const screenshotSignedOut = join(
      evidenceDir,
      "04-signed-out-phone-feed-playback.png",
    );
    await signedOutPage.screenshot({ path: screenshotSignedOut });
    await signedOutContext.close();

    // Case D: Preserve private participant recordings & operator review, and check /api/dance/catalogue.
    const dancerHeaders = {
      cookie: dancerAuth.cookieHeader,
      "x-csrf-token": dancerAuth.csrf,
      "x-dance-account": dancerRow.account_id,
    };
    const captureRes = await apiPost(
      "/api/dance/captures",
      {
        commandId: "e2e_private_capture_001",
        songKey: allowedPublished.songKey,
        offerId: null,
        referenceId: null,
        consent: {
          accepted: true,
          version: "dance-consent-proposed-v4",
          termsHash: dh(5),
          publicityPolicyHash: dh(25),
        },
      },
      dancerHeaders,
    );
    assert.equal(captureRes.status, 200);
    const captureBody = (await captureRes.json()) as {
      captureId: string;
      captureHash: string;
    };

    const privateRes = await apiPost(
      "/api/media",
      {
        requestId: "e2e_private_media_001",
        songKey: allowedPublished.songKey,
        songRevision: 1,
        recordingSha256: clipSha256,
        bytes: clipBytes.byteLength,
        startSample: 0,
        durationSamples: 6 * 48_000,
        purpose: "private-review",
        publicConsent: false,
      },
      {
        ...dancerHeaders,
        "x-dance-capture-id": captureBody.captureId,
        "x-dance-capture-hash": captureBody.captureHash,
      },
    );
    assert.equal(privateRes.status, 201);
    const privateMediaId = ((await privateRes.json()) as { id: string }).id;
    const privateUpload = await dispatchRequest(
      new Request(`${origin}/api/media/${privateMediaId}/upload`, {
        method: "PUT",
        headers: { origin, ...dancerHeaders },
        body: clipBytes,
      }),
    );
    assert.equal(privateUpload.status, 200);
    await processingPromise;
    assert.equal(ffmpegRenderCount, 2);

    const submitReviewRes = await apiPost(
      "/api/dance/reviews",
      {
        commandId: "e2e_private_submit_001",
        captureId: captureBody.captureId,
        mediaId: privateMediaId,
        recordingSha256: `0x${clipSha256}`,
      },
      dancerHeaders,
    );
    assert.equal(submitReviewRes.status, 200);

    const anonPrivatePlayback = await dispatchRequest(
      new Request(`${origin}/api/media/${privateMediaId}/playback`),
    );
    assert.equal(anonPrivatePlayback.status, 401);

    const feedAfterPrivateRes = await dispatchRequest(
      new Request(`${origin}/api/media/feed`),
    );
    const feedAfterPrivate = (await feedAfterPrivateRes.json()) as {
      items: Array<{ id: string }>;
    };
    assert.deepEqual(
      feedAfterPrivate.items.map((i) => i.id),
      [publicMediaId],
    );

    const reviewerHeaders = {
      cookie: reviewerAuth.cookieHeader,
      "x-csrf-token": reviewerAuth.csrf,
      "x-dance-account": reviewerRow.account_id,
    };
    const queueRes = await dispatchRequest(
      new Request(`${origin}/api/dance/queue`, { headers: reviewerHeaders }),
    );
    assert.equal(queueRes.status, 200);
    const queueBody = (await queueRes.json()) as {
      items: Array<{ reviewId: string }>;
    };
    assert.equal(queueBody.items.length, 1);
    assert.equal(queueBody.items[0]!.reviewId, captureBody.captureId);

    const reviewerPlayback = await dispatchRequest(
      new Request(`${origin}/api/media/${privateMediaId}/playback`, {
        headers: reviewerHeaders,
      }),
    );
    assert.equal(reviewerPlayback.status, 200);

    // Check /api/dance/catalogue and dance_host_selections.
    const hostSelectionsCount = await runtime.db
      .prepare("SELECT count(*) AS count FROM dance_host_selections")
      .first<{ count: number }>();
    assert.equal(hostSelectionsCount?.count, 0);
    const catalogueRes = await dispatchRequest(
      new Request(
        `${origin}/api/dance/catalogue?songKey=${encodeURIComponent(allowedPublished.songKey)}`,
        { headers: dancerHeaders },
      ),
    );
    const catalogueStatus = catalogueRes.status;
    const catalogueBody = (await catalogueRes.json()) as { error?: string };
    assert.equal(catalogueStatus, 503);
    assert.equal(catalogueBody.error, "dance_host_context_missing");
    let closedAccessCode = "";
    try {
      await closedDanceReferenceAccess(
        {} as Parameters<typeof closedDanceReferenceAccess>[0],
      );
    } catch (err) {
      closedAccessCode =
        err instanceof Error && "code" in err ? String(err.code) : String(err);
    }
    assert.equal(closedAccessCode, "dance_reference_access_unavailable");

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);

    const digestFile = async (p: string) =>
      createHash("sha256")
        .update(await readFile(p))
        .digest("hex");
    const receipt = {
      schema: "pirate.web2-reference-video-proof/1",
      scope:
        "local prototype; validated from fresh origin/main export plus exact recorded patch; integrated release proof later uses a clean export of the owning lane commit",
      acrWriterUsed: false,
      externalCredentialsUsed: false,
      recordedAt: new Date().toISOString(),
      viewport: phoneFacts,
      songs: {
        blocked: {
          postId: blockedPublished.post.postId,
          songKey: blockedPublished.songKey,
          allowsDerivatives: false,
          phonePlanReady: true,
          directReserveStatus: directOldSongReserve.status,
          directReserveWithdrawStatus: directOldSongWithdraw.status,
        },
        permitted: {
          postId: allowedPublished.post.postId,
          songKey: allowedPublished.songKey,
          allowsDerivatives: true,
        },
      },
      publicReferenceVideo: {
        mediaId: publicMediaId,
        state: publicRecord.state,
        rendition: publicRecord.rendition,
        feedCredentialsOmitted: observedFeedCookies.every((c) => c === null),
        signedOutSession: sessionCheck.body,
        signedOutPlayback: playbackResult,
        http206Observed: observedPlaybackStatuses.includes(206),
      },
      privateParticipantIsolation: {
        captureId: captureBody.captureId,
        privateMediaId,
        anonymousPlaybackStatus: anonPrivatePlayback.status,
        publicFeedItemIds: feedAfterPrivate.items.map((i) => i.id),
        operatorQueueCount: queueBody.items.length,
        operatorPlaybackStatus: reviewerPlayback.status,
      },
      selectableCatalogueReference: {
        appearsInDanceCatalogue: false,
        danceHostSelectionsRowCount: hostSelectionsCount?.count ?? 0,
        catalogueHttpStatus: catalogueStatus,
        catalogueError: catalogueBody.error,
        referenceAccessDefaultError: closedAccessCode,
      },
      ffmpegRenderInvocations: ffmpegRenderCount,
      pageErrors,
      cspViolations,
      screenshots: {
        oldSongAvailable: {
          path: screenshotRefused,
          sha256: await digestFile(screenshotRefused),
        },
        captureReady: {
          path: screenshotCapture,
          sha256: await digestFile(screenshotCapture),
        },
        reviewSurface: {
          path: screenshotReview,
          sha256: await digestFile(screenshotReview),
        },
        signedOutPlayback: {
          path: screenshotSignedOut,
          sha256: await digestFile(screenshotSignedOut),
        },
      },
    };
    await writeFile(
      join(evidenceDir, "web2-reference-video-receipt.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
  },
);
