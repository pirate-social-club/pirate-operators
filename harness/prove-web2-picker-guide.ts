// Focused local Web2 phone-width (390x844) two-member picker -> reference video
// -> guide proof over Web2 private-v2 Dance:
// Member 1 posts a 4s ordinary video (preserved in feed only) and a 6.5s
// reference routine on a permitted song via phone Chromium + real local FFmpeg;
// Member 2 opens the song's Dance picker on a separate 390x844 phone session,
// sees only the routine (never the 4s ordinary video or private takes), plays
// the reference video, reserves a guided capture, verifies and decodes the
// canonical song guide audio, and records an isolated private practice take.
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
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { sha256 } from "../packages/community-media/validation.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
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
import { createCommunityMediaReferenceAccess } from "../services/dance-protected-host.ts";
import {
  danceReferenceIdForMedia,
  projectReadyMediaRoutineSelection,
} from "../services/dance-reference-selection.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import { communityRuntime } from "../test/community-runtime.ts";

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
  locator(selector: string): PlaywrightLocator;
  click(): Promise<void>;
  count(): Promise<number>;
  first(): PlaywrightLocator;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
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
      keccak256(stringToHex(`web2 picker e2e block ${number}`));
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
  "two-member phone-width Web2 picker -> reference video playback -> capture & guide verification, preserving <6s ordinary videos and private takes",
  { timeout: 120_000 },
  async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), "pirate-web2-picker-guide-"));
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
    const observedReferenceStatuses: number[] = [];
    const observedAudioCookies: Array<string | null> = [];
    const observedCaptures: PrivateCaptureV2[] = [];
    const observedCaptureAccessStatuses: number[] = [];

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
          if (req.url?.startsWith("/api/public/posts/") && req.url.endsWith("/audio")) {
            observedAudioCookies.push(headers.get("cookie"));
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
          if (req.url?.startsWith("/api/dance/reference")) {
            observedReferenceStatuses.push(webRes.status);
          }
          if (req.method === "POST" && req.url === "/api/dance/captures" && webRes.status === 200) {
            observedCaptures.push((await webRes.clone().json()) as PrivateCaptureV2);
          }
          if (req.method === "GET" && /^\/api\/dance\/captures\/0x[0-9a-f]{64}\/access$/.test(req.url ?? "")) {
            observedCaptureAccessStatuses.push(webRes.status);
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

    const allowedMp3Path = join(tempDir, "song-allowed.mp3"),
      blockedMp3Path = join(tempDir, "song-blocked.mp3"),
      ordinary4sPath = join(tempDir, "ordinary-4s.mp4"),
      routine65sPath = join(tempDir, "routine-65s.mp4");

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
        allowedMp3Path,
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
        blockedMp3Path,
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
        ordinary4sPath,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=6.5",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=392:sample_rate=48000:duration=6.5",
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
        routine65sPath,
      ]),
    ]);

    const allowedAudioBytes = new Uint8Array(await readFile(allowedMp3Path)),
      blockedAudioBytes = new Uint8Array(await readFile(blockedMp3Path)),
      routineBytes = new Uint8Array(await readFile(routine65sPath)),
      routineSha256 = await sha256(routineBytes);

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

    const communityKey = h("web2 picker guide community"),
      recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: h("web2 picker recognition namespace"),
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
        installationId: h("web2 picker installation"),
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
        "ipfs://bafypickerconfig1",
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

    const consentText =
      "Private practice takes stay private to your account in this community.";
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

    await preparePrivateDanceState({
      db: runtime.db,
      config,
      policy,
      policyHash,
      current: () => {},
    });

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

    let activeDance!: CommunityPrivateDance;
    const queuedJobs: unknown[] = [];
    let processingPromise = Promise.resolve();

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
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deploymentProfile),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
        schema: "pirate.community-private-practice/1",
        communityId: config.communityId,
        installationId: config.installationId,
        deploymentDigest: hashJson(deploymentProfile),
        activities: {
          study: null,
          karaoke: null,
          dance: { kind: "private-v2", policyHash },
        },
      }),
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
      enqueue: async (job) => {
        await env.JOBS.send(job);
      },
    });
    dispatchRequest = (req) => communityFetch(req, env, ports);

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
    const signInAccount = async (account: typeof member1) => {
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
      const row = await runtime.db
        .prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
        .bind(account.address.toLowerCase())
        .first<{ account_id: string }>();
      assert.ok(row);
      return {
        accountId: row.account_id,
        cookieHeader: cookiePair!,
        cookieName: cookiePair!.slice(0, eqIdx),
        cookieValue: cookiePair!.slice(eqIdx + 1),
        csrf: body.csrf,
      };
    };

    const m1Auth = await signInAccount(member1);
    const m2Auth = await signInAccount(member2);
    assert.notEqual(m1Auth.accountId, m2Auth.accountId);

    // Grant public-video posting to Member 1 only; Member 2 is an ordinary viewer/dancer.
    const nowSec = Math.floor(Date.now() / 1000);
    const decisionBody = {
      schema: "pirate.community-media-posting-decision/1" as const,
      purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
      communityId: config.communityId,
      origin,
      accountId: m1Auth.accountId,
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

    const evidenceDir = process.env.EVIDENCE_DIR
      ? resolve(process.env.EVIDENCE_DIR)
      : join(tempDir, "evidence");
    await mkdir(evidenceDir, { recursive: true });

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

    const pageErrors: string[] = [];
    const cspViolations: string[] = [];
    const attachErrorListeners = (p: PlaywrightPage) => {
      p.on("pageerror", (err: Error) => pageErrors.push(err.message));
      p.on("console", (msg: { type(): string; text(): string }) => {
        if (
          msg.type() === "error" &&
          msg.text().toLowerCase().includes("content security policy")
        ) {
          cspViolations.push(msg.text());
        }
      });
    };

    // --- MEMBER 1 PHONE SESSION:
    // (a) Locked song Dance page offers New dance (every song is danceable);
    // (b) Ordinary 6.5s video via Home Post -> Post a video stays feed-only;
    // (c) Permitted song Dance page shows New dance -> opens preselected composer with danceIntent: "new_choreography" -> auto-projects routine ---
    const member1Context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
      permissions: ["camera", "microphone"],
    });
    await member1Context.addCookies([
      {
        name: m1Auth.cookieName,
        value: m1Auth.cookieValue,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const m1Page = await member1Context.newPage();
    attachErrorListeners(m1Page);

    // (a) Every song is danceable: an old allowsDerivatives:false song still offers New dance.
    await m1Page.goto(`${origin}/#song-${blockedPublished.post.postId}`);
    const lockedDanceLink = m1Page.getByRole("link", {
      name: "Dance",
      exact: true,
    });
    await lockedDanceLink.waitFor({ state: "visible" });
    await lockedDanceLink.click();
    await m1Page
      .getByText("No dances are available for this song yet.", { exact: true })
      .waitFor({ state: "visible" });
    await m1Page
      .locator("button[data-dance-new]")
      .waitFor({ state: "visible" });
    assert.equal(
      await m1Page.locator("button[data-dance-new]").count(),
      1,
      "New dance is available on an old allowsDerivatives:false song",
    );

    // (b) Ordinary 6.5s public video via Home Post -> Post a video does NOT become a routine.
    await m1Page.goto(`${origin}/#/`);
    await m1Page
      .getByRole("heading", { name: "Local Dance Web2" })
      .waitFor({ state: "visible" });
    await m1Page.getByRole("button", { name: "Post", exact: true }).click();
    const postVideoBtn = m1Page.getByRole("button", {
      name: "Post a video",
      exact: true,
    });
    await postVideoBtn.waitFor({ state: "visible" });
    await postVideoBtn.click();

    await m1Page
      .getByRole("button", { name: "Play Locked derivative song" })
      .click();
    await m1Page
      .getByRole("button", {
        name: "Use Locked derivative song",
        exact: true,
      })
      .click();
    await m1Page
      .locator('[data-song-plan="ready"]')
      .waitFor({ state: "attached" });
    assert.equal(
      await m1Page.locator('[data-song-plan="ineligible"]').count(),
      0,
      "an old allowsDerivatives:false song must not be ineligible for video posts",
    );
    // Re-enter the composer fresh to pick the next song.
    await m1Page.goto("about:blank");
    await m1Page.goto(`${origin}/#/`);
    await m1Page
      .getByRole("heading", { name: "Local Dance Web2" })
      .waitFor({ state: "visible" });
    await m1Page.getByRole("button", { name: "Post", exact: true }).click();
    const reenteredPostVideo = m1Page.getByRole("button", {
      name: "Post a video",
      exact: true,
    });
    await reenteredPostVideo.waitFor({ state: "visible" });
    await reenteredPostVideo.click();

    await m1Page
      .getByRole("button", { name: "Play Permitted reference song" })
      .click();
    await m1Page
      .getByRole("button", {
        name: "Use Permitted reference song",
        exact: true,
      })
      .click();
    await m1Page
      .locator('[data-song-plan="ready"]')
      .waitFor({ state: "attached" });
    await m1Page.getByRole("button", { name: "Next", exact: true }).click();

    await m1Page.locator("[data-video-viewfinder]").waitFor({ state: "visible" });
    const uploadOrdinaryBtn = m1Page.getByRole("button", {
      name: /^(Upload|Upload a video|Choose a video instead)$/,
    });
    await uploadOrdinaryBtn.first().waitFor({ state: "visible" });
    const [ordinaryChooser] = await Promise.all([
      m1Page.waitForEvent("filechooser"),
      uploadOrdinaryBtn.first().click(),
    ]);
    await ordinaryChooser.setFiles(routine65sPath);

    const publishOrdinaryBtn = m1Page.getByRole("button", {
      name: "Post",
      exact: true,
    });
    await publishOrdinaryBtn.waitFor({ state: "visible" });
    await pollUntil("Ordinary Post button enabled", () =>
      publishOrdinaryBtn.isEnabled(),
    );
    await publishOrdinaryBtn.click();
    await pollUntil("Ordinary 6.5s FFmpeg render and composer exit", async () => {
      await processingPromise;
      return m1Page.url().endsWith("/#/") && ffmpegRenderCount >= 1
        ? true
        : null;
    });

    const feedAfterOrdinary = (await (
      await dispatchRequest(new Request(`${origin}/api/media/feed`))
    ).json()) as { items: Array<{ id: string }> };
    assert.equal(feedAfterOrdinary.items.length, 1);
    const ordinaryMediaId = feedAfterOrdinary.items[0]!.id;
    const ordinaryRecord =
      await activeDance.media.ports.repository.get(ordinaryMediaId);
    assert.equal(ordinaryRecord.state, "ready");
    assert.equal(ordinaryRecord.danceIntent, undefined);
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM dance_host_selections")
        .first("n"),
      0,
      "ordinary 6.5s public video must not become a selectable routine",
    );

    let ordinaryRefusalCode = "";
    try {
      await projectReadyMediaRoutineSelection({
        db: runtime.db,
        config,
        reads: publicReads,
        currentConfiguration: async () => config,
        mediaId: ordinaryRecord.id,
      });
    } catch (err) {
      ordinaryRefusalCode =
        err instanceof CommunityError ? err.code : String(err);
    }
    assert.equal(ordinaryRefusalCode, "dance_reference_intent_required");

    // (c) Member 1 opens Permitted song -> Dance -> clicks New dance tile -> posts 6.5s routine with reference intent.
    await m1Page.goto(`${origin}/#song-${allowedPublished.post.postId}`);
    const m1DanceLink = m1Page.getByRole("link", {
      name: "Dance",
      exact: true,
    });
    await m1DanceLink.waitFor({ state: "visible" });
    await m1DanceLink.click();

    const m1DancesGroup = m1Page.locator(
      '[role="group"][aria-label="Dances for this song"]',
    );
    await m1DancesGroup.waitFor({ state: "visible" });
    const newDanceTile = m1Page.locator("button[data-dance-new]");
    await newDanceTile.waitFor({ state: "visible" });
    assert.equal(await m1DancesGroup.locator("button").count(), 1);
    await m1Page
      .getByText("No dances are available for this song yet.", { exact: true })
      .waitFor({ state: "visible" });

    const screenshotNewDanceTile = join(
      evidenceDir,
      "01-member1-phone-new-dance-tile.png",
    );
    await m1Page.screenshot({ path: screenshotNewDanceTile });

    await newDanceTile.click();

    // Ordinary composer opens directly in video mode preselected to Permitted reference song with 6-15 s preflight!
    await m1Page
      .locator('[data-song-plan="ready"]')
      .waitFor({ state: "attached" });
    const routineNextBtn = m1Page.getByRole("button", {
      name: "Next",
      exact: true,
    });
    await routineNextBtn.waitFor({ state: "visible" });
    await routineNextBtn.click();

    await m1Page.locator("[data-video-viewfinder]").waitFor({ state: "visible" });
    const uploadRoutineBtn = m1Page.getByRole("button", {
      name: /^(Upload|Upload a video|Choose a video instead)$/,
    });
    await uploadRoutineBtn.first().waitFor({ state: "visible" });
    const [routineChooser] = await Promise.all([
      m1Page.waitForEvent("filechooser"),
      uploadRoutineBtn.first().click(),
    ]);
    await routineChooser.setFiles(routine65sPath);

    const publishRoutineBtn = m1Page.getByRole("button", {
      name: "Post",
      exact: true,
    });
    await publishRoutineBtn.waitFor({ state: "visible" });
    await pollUntil("Routine Post button enabled", () =>
      publishRoutineBtn.isEnabled(),
    );
    await publishRoutineBtn.click();
    await pollUntil("Routine FFmpeg render, auto-projection, and composer exit", async () => {
      await processingPromise;
      return m1Page.url().endsWith("/#/") && ffmpegRenderCount >= 2
        ? true
        : null;
    });
    await member1Context.close();

    const feedAfterM1 = (await (
      await dispatchRequest(new Request(`${origin}/api/media/feed`))
    ).json()) as {
      items: Array<{ id: string; durationMs: number }>;
    };
    assert.equal(feedAfterM1.items.length, 2);
    const routineMediaId = feedAfterM1.items.find(
      (i) => i.id !== ordinaryMediaId,
    )?.id;
    assert.ok(routineMediaId, "expected distinct routine media record");
    const routineRecord =
      await activeDance.media.ports.repository.get(routineMediaId);
    assert.equal(routineRecord.state, "ready");
    assert.equal(routineRecord.danceIntent, "new_choreography");
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM dance_host_selections")
        .first("n"),
      1,
      "New dance post must automatically project into dance_host_selections",
    );
    const expectedReferenceId = danceReferenceIdForMedia({
      communityId: config.communityId,
      songKey: allowedPublished.songKey,
      resourceId: routineRecord.id,
    });

    // Idempotent retry check on projectReadyMediaRoutineSelection.
    const projectedRetry = await projectReadyMediaRoutineSelection({
      db: runtime.db,
      config,
      reads: publicReads,
      currentConfiguration: async () => config,
      mediaId: routineRecord.id,
    });
    assert.equal(projectedRetry.revision, 1);
    assert.equal(projectedRetry.referenceId, expectedReferenceId);

    const m2Headers = {
      cookie: m2Auth.cookieHeader,
      "x-csrf-token": m2Auth.csrf,
      "x-dance-account": m2Auth.accountId,
    };

    // --- MEMBER 2 PHONE SESSION: find/select routine on same song, play reference video, open guide ---
    const member2Context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
      permissions: ["camera", "microphone"],
    });
    await member2Context.addCookies([
      {
        name: m2Auth.cookieName,
        value: m2Auth.cookieValue,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const m2Page = await member2Context.newPage();
    attachErrorListeners(m2Page);

    await m2Page.goto(`${origin}/#song-${allowedPublished.post.postId}`);
    const danceSongLink = m2Page.getByRole("link", {
      name: "Dance",
      exact: true,
    });
    await danceSongLink.waitFor({ state: "visible" });

    const m2PhoneFacts = await m2Page.evaluate(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      coarseMobile: window.matchMedia(
        "(pointer: coarse) and (max-width: 767px)",
      ).matches,
    }));
    assert.equal(m2PhoneFacts.innerWidth, 390);
    assert.equal(m2PhoneFacts.innerHeight, 844);
    assert.equal(m2PhoneFacts.coarseMobile, true);
    assert.ok(m2PhoneFacts.scrollWidth <= m2PhoneFacts.innerWidth);

    await danceSongLink.click();

    const dancesGroup = m2Page.locator(
      '[role="group"][aria-label="Dances for this song"]',
    );
    await dancesGroup.waitFor({ state: "visible" });
    assert.equal(
      await m2Page.locator("button[data-dance-new]").count(),
      0,
      "New dance must not appear for Member 2 without reference-video posting permission",
    );
    const routineCards = dancesGroup.locator("button");
    assert.equal(
      await routineCards.count(),
      1,
      "only the New dance routine must appear in Dances; Member 1's ordinary 6.5s video stays feed-only",
    );
    const pickerCardLabel = await routineCards.first().getAttribute("aria-label");
    assert.ok(pickerCardLabel?.startsWith("Open Dance 1 · "));

    const screenshotPicker = join(
      evidenceDir,
      "02-member2-phone-dance-picker.png",
    );
    await m2Page.screenshot({ path: screenshotPicker });

    await routineCards.first().click();

    const selectedDance = m2Page.locator(
      'section[aria-label="Selected dance"][data-dance-selection="ready"]',
    );
    await selectedDance.waitFor({ state: "visible" });
    const doThisDanceBtn = m2Page.getByRole("button", {
      name: "Do this dance",
      exact: true,
    });
    await doThisDanceBtn.waitFor({ state: "visible" });

    const playRoutineBtn = m2Page.locator("button[data-video-player-play]");
    await playRoutineBtn.waitFor({ state: "visible" });
    await playRoutineBtn.click();

    const referencePlayback = await pollUntil(
      "Member 2 phone Selected dance reference <video> playing",
      async () => {
        const state = await m2Page.evaluate(async () => {
          const video = document.querySelector(
            'section[aria-label="Selected dance"] video',
          ) as HTMLVideoElement | null;
          if (!video) return null;
          video.muted = true;
          if (video.paused && video.src) {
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
    assert.equal(
      referencePlayback.src,
      `${origin}/api/media/${routineRecord.id}/playback`,
    );
    assert.ok(observedReferenceStatuses.includes(200));
    assert.ok(referencePlayback.scrollWidth <= referencePlayback.innerWidth);

    const screenshotReferencePlaying = join(
      evidenceDir,
      "03-member2-phone-reference-video-playing.png",
    );
    await m2Page.screenshot({ path: screenshotReferencePlaying });

    // Member 2 clicks "Do this dance" -> "Accept and continue", reserving capture bound to Member 1's routine.
    await doThisDanceBtn.click();
    const acceptBtn = m2Page.getByRole("button", {
      name: "Accept and continue",
      exact: true,
    });
    await acceptBtn.waitFor({ state: "visible" });

    const screenshotObjectives = join(
      evidenceDir,
      "04-member2-phone-consent-objectives.png",
    );
    await m2Page.screenshot({ path: screenshotObjectives });

    await acceptBtn.click();
    const member2Capture = await pollUntil(
      "Member 2 POST /api/dance/captures and GET /access",
      async () =>
        observedCaptures.length >= 1 && observedCaptureAccessStatuses.includes(200)
          ? observedCaptures[0]!
          : null,
    );
    assert.equal(member2Capture.learner.accountId, m2Auth.accountId);
    assert.equal(member2Capture.songKey, allowedPublished.songKey);
    assert.equal(member2Capture.songRevision, 1);
    assert.equal(member2Capture.reference?.id, expectedReferenceId);
    assert.equal(member2Capture.reference?.revision, 1);

    // Open & verify the canonical song guide in Member 2's authenticated browser page
    // (real GET /api/dance/captures/:id/guide -> credential-omitted audio fetch -> SHA-256 check -> WebAudio decode).
    const browserGuideVerification = await m2Page.evaluate(
      async ({ captureId, accountId, expectedAudioSha256 }) => {
        const guideRes = await fetch(`/api/dance/captures/${captureId}/guide`, {
          headers: { "x-dance-account": accountId },
        });
        const guide = (await guideRes.json()) as {
          access: string;
          playback_url: string;
          audioSha256: string;
          songRevision: number;
        };
        const audioRes = await fetch(guide.playback_url, {
          credentials: "omit",
        });
        const buf = await audioRes.arrayBuffer();
        const digestBuf = await crypto.subtle.digest("SHA-256", buf);
        const hexDigest =
          "0x" +
          Array.from(new Uint8Array(digestBuf))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        const ctx = new AudioContext({ sampleRate: 48_000 });
        try {
          const decoded = await ctx.decodeAudioData(buf.slice(0));
          return {
            guideStatus: guideRes.status,
            access: guide.access,
            playbackUrl: guide.playback_url,
            songRevision: guide.songRevision,
            guideAudioSha256: guide.audioSha256,
            measuredAudioSha256: hexDigest,
            sha256MatchesCapture: hexDigest === expectedAudioSha256,
            audioHttpStatus: audioRes.status,
            decodedSampleRate: decoded.sampleRate,
            decodedLengthSamples: decoded.length,
            decodedDurationSeconds: decoded.duration,
          };
        } finally {
          await ctx.close();
        }
      },
      {
        captureId: member2Capture.captureId,
        accountId: m2Auth.accountId,
        expectedAudioSha256: member2Capture.audioSha256,
      },
    );
    assert.equal(browserGuideVerification.guideStatus, 200);
    assert.equal(browserGuideVerification.access, "public");
    assert.equal(browserGuideVerification.songRevision, 1);
    assert.equal(browserGuideVerification.sha256MatchesCapture, true);
    assert.equal(browserGuideVerification.decodedSampleRate, 48_000);
    assert.ok(browserGuideVerification.decodedLengthSamples >= 340_000);
    assert.ok(observedAudioCookies.includes(null));

    await member2Context.close();

    // Preserve Member 2's private-review take: isolated from public feed, Member 1, signed-out viewers, and Dance catalogue.
    const privateReserveRes = await apiPost(
      "/api/media",
      {
        requestId: "e2e_member2_private_take_001",
        songKey: member2Capture.songKey,
        songRevision: member2Capture.songRevision,
        recordingSha256: routineSha256,
        bytes: routineBytes.byteLength,
        startSample: member2Capture.startSample,
        durationSamples: member2Capture.durationSamples,
        purpose: "private-review",
        publicConsent: false,
      },
      {
        ...m2Headers,
        "x-dance-capture-id": member2Capture.captureId,
        "x-dance-capture-hash": member2Capture.captureHash,
      },
    );
    assert.equal(privateReserveRes.status, 201);
    const privateTakeId = ((await privateReserveRes.json()) as { id: string })
      .id;
    const privateUploadRes = await dispatchRequest(
      new Request(`${origin}/api/media/${privateTakeId}/upload`, {
        method: "PUT",
        headers: { origin, ...m2Headers },
        body: routineBytes,
      }),
    );
    assert.equal(privateUploadRes.status, 200);
    await processingPromise;
    assert.equal(ffmpegRenderCount, 3);

    const m2PrivatePlayback = await dispatchRequest(
      new Request(`${origin}/api/media/${privateTakeId}/playback`, {
        headers: m2Headers,
      }),
    );
    assert.equal(m2PrivatePlayback.status, 200);
    const anonPrivatePlayback = await dispatchRequest(
      new Request(`${origin}/api/media/${privateTakeId}/playback`),
    );
    assert.equal(anonPrivatePlayback.status, 401);
    const m1PrivatePlayback = await dispatchRequest(
      new Request(`${origin}/api/media/${privateTakeId}/playback`, {
        headers: {
          cookie: m1Auth.cookieHeader,
          "x-csrf-token": m1Auth.csrf,
          "x-dance-account": m1Auth.accountId,
        },
      }),
    );
    assert.equal(m1PrivatePlayback.status, 403);

    const finalFeed = (await (
      await dispatchRequest(new Request(`${origin}/api/media/feed`))
    ).json()) as { items: Array<{ id: string }> };
    assert.deepEqual(
      finalFeed.items.map((i) => i.id).sort(),
      [ordinaryRecord.id, routineRecord.id].sort(),
    );

    const finalCatalogue = (await (
      await dispatchRequest(
        new Request(
          `${origin}/api/dance/catalogue?songKey=${encodeURIComponent(allowedPublished.songKey)}`,
          { headers: m2Headers },
        ),
      )
    ).json()) as { choices: Array<{ reference: { id: string } | null }> };
    assert.equal(finalCatalogue.choices.length, 1);
    assert.equal(
      finalCatalogue.choices[0]!.reference?.id,
      expectedReferenceId,
    );

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);

    const digestFile = async (p: string) =>
      createHash("sha256")
        .update(await readFile(p))
        .digest("hex");

    const receipt = {
      schema: "pirate.web2-picker-guide-proof/1",
      scope:
        "local prototype; validated from fresh origin/main export plus exact recorded patch; integrated release proof later uses a clean export of the owning lane commit",
      acrWriterUsed: false,
      externalCredentialsUsed: false,
      recordedAt: new Date().toISOString(),
      viewport: m2PhoneFacts,
      routineDistinctionRuling: {
        entryPoint:
          "New dance tile in DanceSongPage dances grid opens ordinary video composer preselected to that song with danceIntent: 'new_choreography' (6-15 s enforced); resulting routine tile opens Do this dance.",
        ordinaryPublicVideosExcluded: true,
        participantTakesExcluded: true,
      },
      songs: {
        blocked: {
          postId: blockedPublished.post.postId,
          songKey: blockedPublished.songKey,
          allowsDerivatives: false,
          newDanceShownToMember1: true,
        },
        permitted: {
          postId: allowedPublished.post.postId,
          songKey: allowedPublished.songKey,
          allowsDerivatives: true,
          newDanceShownToMember1: true,
          newDanceShownToMember2: false,
        },
      },
      member1Posts: {
        accountId: m1Auth.accountId,
        ordinaryPublicVideo: {
          mediaId: ordinaryRecord.id,
          durationSamples: ordinaryRecord.durationSamples,
          danceIntent: ordinaryRecord.danceIntent ?? "none",
          inPublicFeed: true,
          routineProjectionRefusal: ordinaryRefusalCode,
          inDanceCatalogue: false,
        },
        referenceRoutine: {
          mediaId: routineRecord.id,
          durationSamples: routineRecord.durationSamples,
          danceIntent: routineRecord.danceIntent,
          referenceId: expectedReferenceId,
          selectionRevision: projectedRetry.revision,
          autoProjectedByMediaQueue: true,
          inPublicFeed: true,
          inDanceCatalogue: true,
        },
      },
      member2PickerAndGuide: {
        accountId: m2Auth.accountId,
        pickerChoicesCount: 1,
        pickerCardLabel,
        referencePlayback,
        capture: {
          captureId: member2Capture.captureId,
          songRevision: member2Capture.songRevision,
          reference: member2Capture.reference,
        },
        guideVerification: browserGuideVerification,
        privateTakeIsolation: {
          privateMediaId: privateTakeId,
          ownerPlaybackStatus: m2PrivatePlayback.status,
          anonymousPlaybackStatus: anonPrivatePlayback.status,
          member1PlaybackStatus: m1PrivatePlayback.status,
          publicFeedItemIds: finalFeed.items.map((i) => i.id),
          catalogueChoicesCount: finalCatalogue.choices.length,
        },
      },
      ffmpegRenderInvocations: ffmpegRenderCount,
      pageErrors,
      cspViolations,
      screenshots: {
        member1NewDanceTile: {
          path: screenshotNewDanceTile,
          sha256: await digestFile(screenshotNewDanceTile),
        },
        member2DancePicker: {
          path: screenshotPicker,
          sha256: await digestFile(screenshotPicker),
        },
        member2ReferenceVideoPlaying: {
          path: screenshotReferencePlaying,
          sha256: await digestFile(screenshotReferencePlaying),
        },
        member2ConsentObjectives: {
          path: screenshotObjectives,
          sha256: await digestFile(screenshotObjectives),
        },
      },
    };
    await writeFile(
      join(evidenceDir, "web2-picker-guide-receipt.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
  },
);
