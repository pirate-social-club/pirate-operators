// Local 390px phone-width browser proof for Web2 private-v2 operator verdict
// and dancer return: public-off Pass -> private operator preview & Pass ->
// settled dancer result after reload, compared with eligible public-on Pass
// (ordinary video Post release, routine catalogue isolation, no song-card
// verdict), Fail, full runtime restart public wallet-linked readback, and
// equal rewardDanceV2Reader eligibility under one shared reward_offers offer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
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
  hashJson,
  hashText,
  publicId,
} from "../packages/community/common.ts";
import { ensureCommunityIdentity } from "../packages/community/accounts.ts";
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
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  REVIEW_WINDOW_MS,
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import { danceOfferId } from "../packages/dance-chain/v2/wire.ts";
import type { RewardOfferInput } from "../packages/rewards/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
  retainedPrivateV2Capture,
} from "../services/dance-private-verdict-publisher.ts";
import { rewardDanceV2Reader } from "../services/reward-dance-v2-reader.ts";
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
import { danceReferenceIdForMedia } from "../services/dance-reference-selection.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";
import { communityMigrations } from "./package-migrations.ts";
import {
  initializeWeb2Schema,
  selectWeb2PrivateDance,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import {
  migrateOwnerDatabase,
  ownerMigrationLedger,
} from "../test/owner-publishing-migration-fixture.ts";

const exec = promisify(execFile);
const requireFromWeb = createRequire(
  new URL("../apps/web/package.json", import.meta.url),
);
const h = (value: string) => keccak256(stringToHex(value));
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const addr = (n: number) =>
  `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

interface PlaywrightLocator {
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  click(): Promise<void>;
  count(): Promise<number>;
  first(): PlaywrightLocator;
  isEnabled(): Promise<boolean>;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  locator(selector: string): PlaywrightLocator;
}
interface PlaywrightPage {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  reload(options?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  getByRole(role: string, options?: Record<string, unknown>): PlaywrightLocator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): PlaywrightLocator;
  locator(selector: string): PlaywrightLocator;
  evaluate<T, A = undefined>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
  on(event: string, listener: (...args: any[]) => void): void;
  addInitScript(script: string): Promise<void>;
}
interface PlaywrightContext {
  addCookies(cookies: Array<Record<string, unknown>>): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}
interface PlaywrightBrowser {
  newContext(options: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

function encodePcmToAdts(
  pcmBytes: Buffer,
  sampleRate: number,
  channels: number,
  bitrate: number,
): Promise<Buffer> {
  return new Promise((resolveOut, rejectOut) => {
    const proc = spawn(
      "/usr/bin/ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "f32le",
        "-ar",
        String(sampleRate),
        "-ac",
        String(channels),
        "-i",
        "pipe:0",
        "-c:a",
        "aac",
        "-b:a",
        String(bitrate),
        "-f",
        "adts",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    proc.stdout.on("data", (d: Buffer) => chunks.push(d));
    proc.stderr.on("data", (d: Buffer) => errs.push(d));
    proc.on("error", rejectOut);
    proc.on("close", (code) => {
      if (code !== 0) {
        rejectOut(new Error(`ffmpeg adts exit ${code}: ${Buffer.concat(errs).toString()}`));
        return;
      }
      resolveOut(Buffer.concat(chunks));
    });
    proc.stdin.end(pcmBytes);
  });
}

// Test-harness-only WebCodecs AudioEncoder bridge for open-source Linux
// Chromium (which ships H.264 VideoEncoder but omits AAC-LC AudioEncoder).
// Production capture code remains completely untouched; PCM captured from the
// real guide+mic WebAudio graph is encoded to real AAC-LC by host ffmpeg.
const TEST_AAC_ENCODER_INIT_SCRIPT = `(() => {
  if (typeof globalThis.VideoEncoder !== "undefined") {
    const NativeVideoEncoder = globalThis.VideoEncoder;
    const nativeVSupported = NativeVideoEncoder.isConfigSupported.bind(NativeVideoEncoder);
    const nativeVConfigure = NativeVideoEncoder.prototype.configure;
    const sw = (cfg) => cfg && cfg.hardwareAcceleration === "prefer-hardware"
      ? { ...cfg, hardwareAcceleration: "prefer-software" }
      : cfg;
    NativeVideoEncoder.isConfigSupported = (cfg) => nativeVSupported(sw(cfg));
    NativeVideoEncoder.prototype.configure = function(cfg) {
      return nativeVConfigure.call(this, sw(cfg));
    };
  }
  if (typeof globalThis.AudioEncoder === "undefined") return;
  const NativeAudioEncoder = globalThis.AudioEncoder;
  const nativeSupported = NativeAudioEncoder.isConfigSupported.bind(NativeAudioEncoder);
  const FREQ_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function ascFor(sampleRate, channels) {
    const fi = Math.max(0, FREQ_TABLE.indexOf(sampleRate));
    const b0 = (2 << 3) | (fi >> 1);
    const b1 = ((fi & 1) << 7) | ((channels & 0xf) << 3);
    return new Uint8Array([b0, b1]);
  }
  class FfmpegAacAudioEncoder {
    constructor(init) {
      this._output = init.output;
      this._error = init.error;
      this._state = "unconfigured";
      this._sampleRate = 48000;
      this._channels = 1;
      this._bitrate = 128000;
      this._chunks = [];
      this._totalFrames = 0;
      this._firstTs = null;
      this.ondequeue = null;
    }
    get state() { return this._state; }
    get encodeQueueSize() { return 0; }
    configure(config) {
      this._sampleRate = config.sampleRate || 48000;
      this._channels = config.numberOfChannels || 1;
      this._bitrate = config.bitrate || 128000;
      this._chunks = [];
      this._totalFrames = 0;
      this._firstTs = null;
      this._state = "configured";
    }
    encode(data) {
      if (this._state !== "configured") throw new DOMException("unconfigured", "InvalidStateError");
      const frames = data.numberOfFrames;
      const chCount = Math.min(data.numberOfChannels, this._channels);
      if (this._firstTs === null) this._firstTs = data.timestamp || 0;
      const interleaved = new Float32Array(frames * this._channels);
      const fmt = data.format || "f32-planar";
      if (fmt === "f32-planar") {
        const plane = new Float32Array(frames);
        for (let ch = 0; ch < chCount; ch++) {
          data.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
          for (let i = 0; i < frames; i++) interleaved[i * this._channels + ch] = plane[i];
        }
      } else if (fmt === "f32") {
        const src = new Float32Array(frames * data.numberOfChannels);
        data.copyTo(src, { planeIndex: 0, format: "f32" });
        for (let i = 0; i < frames; i++) {
          for (let ch = 0; ch < chCount; ch++) {
            interleaved[i * this._channels + ch] = src[i * data.numberOfChannels + ch];
          }
        }
      } else {
        const plane = new Float32Array(frames);
        for (let ch = 0; ch < chCount; ch++) {
          data.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
          for (let i = 0; i < frames; i++) interleaved[i * this._channels + ch] = plane[i];
        }
      }
      this._chunks.push(interleaved);
      this._totalFrames += frames;
      if (this.ondequeue) queueMicrotask(() => this.ondequeue && this.ondequeue(new Event("dequeue")));
    }
    async flush() {
      if (this._state !== "configured") return;
      if (this._totalFrames === 0) return;
      const merged = new Float32Array(this._totalFrames * this._channels);
      let off = 0;
      for (const c of this._chunks) { merged.set(c, off); off += c.length; }
      this._chunks = [];
      const res = await fetch(
        "/__test/aac?ar=" + this._sampleRate + "&ac=" + this._channels + "&bitrate=" + this._bitrate,
        { method: "POST", body: merged.buffer, headers: { "content-type": "application/octet-stream" } }
      );
      if (!res.ok) throw new Error("test_aac_encode_failed_" + res.status);
      const adts = new Uint8Array(await res.arrayBuffer());
      let pos = 0, idx = 0;
      const baseTs = this._firstTs || 0;
      const frameDurationUs = Math.round((1024 * 1_000_000) / this._sampleRate);
      const asc = ascFor(this._sampleRate, this._channels);
      while (pos + 7 <= adts.length) {
        if (adts[pos] !== 0xff || (adts[pos + 1] & 0xf0) !== 0xf0) break;
        const noCrc = (adts[pos + 1] & 0x01) === 1;
        const headerLen = noCrc ? 7 : 9;
        const frameLen = ((adts[pos + 3] & 0x03) << 11) | (adts[pos + 4] << 3) | ((adts[pos + 5] & 0xe0) >> 5);
        if (frameLen <= headerLen || pos + frameLen > adts.length) break;
        const payload = adts.subarray(pos + headerLen, pos + frameLen);
        const chunk = new EncodedAudioChunk({
          type: "key",
          timestamp: baseTs + idx * frameDurationUs,
          duration: frameDurationUs,
          data: payload,
        });
        this._output(
          chunk,
          idx === 0
            ? {
                decoderConfig: {
                  codec: "mp4a.40.2",
                  sampleRate: this._sampleRate,
                  numberOfChannels: this._channels,
                  description: asc,
                },
              }
            : undefined,
        );
        pos += frameLen;
        idx++;
      }
    }
    reset() {
      this._chunks = [];
      this._totalFrames = 0;
      this._state = "unconfigured";
    }
    close() {
      this._chunks = [];
      this._state = "closed";
    }
  }
  const ProxyAudioEncoder = function(init) {
    return new FfmpegAacAudioEncoder(init);
  };
  ProxyAudioEncoder.isConfigSupported = async (config) => {
    if (config && typeof config.codec === "string" && config.codec.startsWith("mp4a")) {
      return { supported: true, config: { ...config } };
    }
    return nativeSupported(config);
  };
  globalThis.AudioEncoder = ProxyAudioEncoder;
})();`;

function multiPostChainFixture(config: Web2CommunityConfig) {
  const code = "0x6000" as Hex,
    blockHash = (number: bigint) =>
      keccak256(stringToHex(`web2 private sub block ${number}`));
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
        args: { communityId: p.communityId, postId: p.postId, authorId: p.authorId },
      }),
      data: encodeAbiParameters(
        [
          { type: "uint8" },
          { type: "uint64" },
          { type: "uint64" },
          { type: "bytes32" },
          { type: "string" },
        ],
        [p.kind, p.revision, p.configurationRevision, p.manifestSha256, p.manifestURI],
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
              e.publication.communityId.toLowerCase() === args[0].toLowerCase() &&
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
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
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
        blockNumber: mined ? 100n : null,
        blockHash: mined ? blockHash(100n) : null,
        transactionIndex: mined ? 0 : null,
      };
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock?: bigint; toBlock?: bigint } = {}) => {
      if (!mined) return [];
      const from = fromBlock ?? 0n,
        to = toBlock ?? 100n;
      return 100n >= from && 100n <= to ? raws.map((r, i) => logFor(decode(r), i)) : [];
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

async function pollUntil<T>(
  label: string,
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 30_000,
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
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

test(
  "390px operator verdict & dancer return: public-off pass, eligible public-on pass, fail, restart public readback, no song-card verdict, and rewardDanceV2Reader parity",
  { timeout: 240_000 },
  async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), "pirate-web2-verdict-return-"));
    const evidenceDir = resolve(
      process.env.EVIDENCE_DIR || join(tempDir, "evidence"),
    );
    await mkdir(evidenceDir, { recursive: true });
    const serverNow = () => Date.now();
    const miniflare = new Miniflare({
      modules: true,
      script: "export default {fetch(){return new Response('verdict-return-proof')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    });
    const runtime = {
      db: (await miniflare.getD1Database("DB")) as unknown as D1Database,
      media: (await miniflare.getR2Bucket("MEDIA")) as unknown as R2Bucket,
      dispose: () => miniflare.dispose(),
    };
    const distRoot = resolve(
      new URL("../apps/web/dist/live", import.meta.url).pathname,
    );
    await stat(join(distRoot, "index.html"));

    let browser: PlaywrightBrowser | undefined;
    let server: ReturnType<typeof createHttpsServer> | undefined;
    t.after(async () => {
      await browser?.close().catch(() => {});
      if (server) {
        await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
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
    const observedCaptures: PrivateCaptureV2[] = [];
    const observedUploads: Array<{ mediaId: string; status: number }> = [];
    const observedSubmissions: Array<{ body: Record<string, unknown>; status: number }> = [];
    const observedOperatorQueueRaw: string[] = [];
    const observedOperatorDetailRaw: string[] = [];
    const observedVerdictRaw: Array<{
      reviewId: string;
      status: number;
      requestBody: Record<string, unknown>;
      raw: string;
    }> = [];
    let aacEncodeCalls = 0;

    server = createHttpsServer(
      { key: await readFile(keyPath), cert: await readFile(certPath) },
      async (req, res) => {
        try {
          const addressInfo = server!.address() as AddressInfo;
          const url = `https://127.0.0.1:${addressInfo.port}${req.url ?? "/"}`;
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const bodyBuffer = Buffer.concat(chunks);
          const parsedUrl = new URL(url);
          if (req.method === "POST" && parsedUrl.pathname === "/__test/aac") {
            aacEncodeCalls++;
            const ar = Number(parsedUrl.searchParams.get("ar") || 48000);
            const ac = Number(parsedUrl.searchParams.get("ac") || 1);
            const bitrate = Number(parsedUrl.searchParams.get("bitrate") || 128000);
            const adts = await encodePcmToAdts(bodyBuffer, ar, ac, bitrate);
            res.statusCode = 200;
            res.setHeader("content-type", "application/octet-stream");
            res.end(adts);
            return;
          }
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (Array.isArray(v)) headers.set(k, v.join(", "));
            else if (typeof v === "string") headers.set(k, v);
          }
          const webReq = new Request(url, {
            method: req.method ?? "GET",
            headers,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuffer,
          });
          const webRes = await dispatchRequest(webReq);
          if (req.method === "POST" && parsedUrl.pathname === "/api/dance/captures" && webRes.status === 200) {
            observedCaptures.push((await webRes.clone().json()) as PrivateCaptureV2);
          }
          const uploadMatch = /^\/api\/media\/([a-f0-9-]{36})\/upload$/.exec(parsedUrl.pathname);
          if (req.method === "PUT" && uploadMatch) {
            observedUploads.push({ mediaId: uploadMatch[1]!, status: webRes.status });
          }
          if (req.method === "POST" && parsedUrl.pathname === "/api/dance/reviews") {
            observedSubmissions.push({
              body: JSON.parse(bodyBuffer.toString("utf8")) as Record<string, unknown>,
              status: webRes.status,
            });
          }
          if (req.method === "GET" && parsedUrl.pathname === "/api/dance/queue" && webRes.status === 200) {
            observedOperatorQueueRaw.push(await webRes.clone().text());
          }
          if (req.method === "GET" && /^\/api\/dance\/queue\/0x[0-9a-f]{64}$/.test(parsedUrl.pathname) && webRes.status === 200) {
            observedOperatorDetailRaw.push(await webRes.clone().text());
          }
          const verdictMatch = /^\/api\/dance\/reviews\/(0x[0-9a-f]{64})\/verdict$/.exec(parsedUrl.pathname);
          if (req.method === "POST" && verdictMatch) {
            observedVerdictRaw.push({
              reviewId: verdictMatch[1]!,
              status: webRes.status,
              requestBody: JSON.parse(bodyBuffer.toString("utf8")) as Record<string, unknown>,
              raw: await webRes.clone().text(),
            });
          }
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, name) => {
            if (name.toLowerCase() !== "set-cookie") res.setHeader(name, value);
          });
          const setCookies = (webRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.();
          if (setCookies && setCookies.length > 0) res.setHeader("set-cookie", setCookies);
          else {
            const single = webRes.headers.get("set-cookie");
            if (single) res.setHeader("set-cookie", single);
          }
          res.end(Buffer.from(await webRes.arrayBuffer()));
        } catch (error) {
          res.statusCode = 500;
          res.end(String(error));
        }
      },
    );

    await new Promise<void>((resolveListen) => server!.listen(0, "127.0.0.1", () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const origin = `https://127.0.0.1:${port}`;

    const songMp3Path = join(tempDir, "harbor-lights.mp3"),
      routine65sPath = join(tempDir, "routine-65s.mp4"),
      fakeCameraY4mPath = join(tempDir, "fake-camera-portrait.y4m");
    await Promise.all([
      exec("/usr/bin/ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=7.2",
        "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "48000", "-ac", "1", songMp3Path,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=6.5",
        "-f", "lavfi", "-i", "sine=frequency=392:sample_rate=48000:duration=6.5",
        "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", routine65sPath,
      ]),
      exec("/usr/bin/ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=10",
        "-pix_fmt", "yuv420p", fakeCameraY4mPath,
      ]),
    ]);
    const songAudioBytes = new Uint8Array(await readFile(songMp3Path));
    const routineBytes = new Uint8Array(await readFile(routine65sPath));
    const routineSha256 = await sha256(routineBytes);


    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const migrationDir = "apps/community-wizard/infra/migrations";
    const availableMigrations = await readdir(
      new URL(`../${migrationDir}/`, import.meta.url),
    );
    const installedProfile = {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
      privateDance: true,
    } as const;
    const installedMigrations = communityMigrations(
      availableMigrations,
      installedProfile,
    );
    assert.ok(installedMigrations.includes("0022_dance_private_practice.sql"));
    assert.ok(
      installedMigrations.includes("0023_dance_private_verdict_release.sql"),
    );
    const splitMigrations = await exec(
      "/usr/bin/python3",
      [
        "-B",
        join(repoRoot, "deploy/linux/split-migrations.py"),
        join(repoRoot, migrationDir),
        JSON.stringify(installedMigrations),
      ],
      { maxBuffer: 2 * 1024 ** 2 },
    );
    const migrationPlan = JSON.parse(splitMigrations.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    assert.equal(selectWeb2PrivateDance(migrationPlan), true);
    await migrateOwnerDatabase(
      runtime.db,
      installedMigrations.map((name) => `${migrationDir}/${name}`),
    );
    const web2OverlayNames = [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ];
    const splitOverlays = await exec(
      "/usr/bin/python3",
      [
        "-B",
        join(repoRoot, "deploy/linux/split-migrations.py"),
        repoRoot,
        JSON.stringify(web2OverlayNames),
        "web2-first-song/1",
      ],
      { maxBuffer: 2 * 1024 ** 2 },
    );
    const web2SchemaPlan: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: JSON.parse(splitOverlays.stdout),
    };
    const releaseSha256 = createHash("sha256")
      .update(
        JSON.stringify({
          migrations: migrationPlan.map(({ name, sha256 }) => ({ name, sha256 })),
          overlays: web2SchemaPlan.overlays.map(({ name, sha256 }) => ({ name, sha256 })),
        }),
      )
      .digest("hex");
    const web2SchemaInit = await initializeWeb2Schema(
      runtime.db,
      web2SchemaPlan,
      releaseSha256,
      { privateDance: true },
    );
    assert.equal(web2SchemaInit.alreadyInitialized, false);
    const web2SchemaRerun = await initializeWeb2Schema(
      runtime.db,
      web2SchemaPlan,
      releaseSha256,
      { privateDance: true },
    );
    assert.equal(web2SchemaRerun.alreadyInitialized, true);
    assert.equal(web2SchemaRerun.manifestSha256, web2SchemaInit.manifestSha256);
    assert.deepEqual(
      (await runtime.db.prepare("PRAGMA foreign_key_check").all()).results,
      [],
    );
    const migrationLedger = await ownerMigrationLedger(runtime.db);
    assert.equal(migrationLedger.length, installedMigrations.length);
    assert.equal(
      await runtime.db
        .prepare("SELECT count(*) AS n FROM setup_schema WHERE version=23")
        .first<number>("n"),
      1,
    );

    const controller = privateKeyToAccount(`0x${"51".repeat(32)}`);
    const publisher = privateKeyToAccount(`0x${"52".repeat(32)}`);
    const evaluator = privateKeyToAccount(`0x${"53".repeat(32)}`);
    const member1 = privateKeyToAccount(`0x${"54".repeat(32)}`);
    const dancerA = privateKeyToAccount(`0x${"55".repeat(32)}`);
    const dancerB = privateKeyToAccount(`0x${"56".repeat(32)}`);
    const dancerC = privateKeyToAccount(`0x${"57".repeat(32)}`);

    const communityKey = h("web2 verdict return community");
    const recognitionBody = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: h("web2 verdict return recognition"),
      origin: "https://recognition.example",
      signer: addr(77),
      providerBindingSha256: h("provider binding"),
    };
    const recognitionProfile = { ...recognitionBody, sha256: hashJson(recognitionBody) };
    const config = parseWeb2Configuration({
      schema: "pirate.community-config/4",
      chainId: 6343,
      directory: addr(31),
      communityKey,
      communityId: directoryInstanceId(6343, communityKey),
      installationId: h("web2 verdict return installation"),
      configurationRevision: 1,
      postsContract: addr(34),
      controller: controller.address.toLowerCase(),
      publisher: publisher.address.toLowerCase(),
      operatorPayments: addr(0),
      learningRecords: addr(36),
      app: { label: "Local Dance Verdict", origin },
      feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
      policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: evaluator.address.toLowerCase(),
        recognition: recognitionProfile,
      },
      publisherRevocations: [],
    });

    await ensureCommunityIdentity(runtime.db, { communityId: config.communityId, origin });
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
        "ipfs://bafyverdictreturnconfig1",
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
      .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
      .bind("catalog_author_account", publicId(), 1)
      .run();

    const audioPin = await preparePin(songAudioBytes, "audio/mpeg");
    ipfsDocuments.set(audioPin.uri.slice(7), songAudioBytes);
    const songAuthorId = publicId();
    const songPostId = publicId();
    const intentSha = h("harbor-verdict-intent");
    const reservation = h("harbor-verdict-reservation");
    const songPost = {
      schema: "pirate.community-post/4" as const,
      chainId: 6343,
      postsContract: config.postsContract,
      communityId: config.communityId,
      postId: songPostId,
      authorId: songAuthorId,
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
        evidenceSha256: h("harbor-evidence"),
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
        recordingId: h("harbor-recording"),
      },
    };
    const songBytes = new TextEncoder().encode(canonical(songPost));
    const songManifestPin = await preparePin(songBytes, "application/json");
    ipfsDocuments.set(songManifestPin.uri.slice(7), songBytes);

    const rawTx = await publisher.signTransaction({
      chainId: 6343,
      type: "legacy",
      nonce: 1,
      gas: 300_000n,
      gasPrice: 1_000_000n,
      to: config.postsContract,
      data: encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          songPost.communityId,
          songPost.postId,
          0n,
          1n,
          songPost.authorId,
          0,
          songManifestPin.sha256,
          songManifestPin.uri,
        ],
      }),
    });
    await postsChain.client.sendRawTransaction({ serializedTransaction: rawTx });
    postsChain.mine();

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
          "sub_harbor",
          "catalog_author_account",
          songPost.authorId,
          songPost.postId,
          "idem_harbor",
          h("req_harbor"),
          "{}",
          addr(91),
          "{}",
          audioPin.sha256,
          audioPin.byteLength,
          "songs/sub_harbor.mp3",
          "sealed",
          1,
          1,
        ),
      runtime.db
        .prepare(
          `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .bind(
          "job_harbor",
          "sub_harbor",
          h("input_harbor"),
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
          "job_harbor",
          JSON.stringify({ communityId: config.communityId }),
          intentSha,
          reservation,
          "complete",
          "{}",
        ),
    ]);

    const songKey = songKeyOf({
      chainId: 6343,
      posts: config.postsContract,
      communityId: config.communityId,
      postId: songPostId,
    });
    const publicReads = {
      client: postsChain.client,
      profile: postsChain.profile,
      transport: async (request: Request) => {
        const cid = new URL(request.url).pathname.split("/").at(-1)!;
        const bytes = ipfsDocuments.get(cid);
        return bytes ? new Response(new Uint8Array(bytes)) : new Response("missing", { status: 404 });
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

    let ffmpegRenderCount = 0;
    const ffmpegProcessor = new FFmpegMediaProcessor({
      tempRoot: tempDir,
      loadSong: async (media) => {
        assert.equal(media.songKey, songKey);
        return songAudioBytes;
      },
    });

    let activeDance: CommunityPrivateDance | undefined;
    const renderer = {
      fetch: async (url: string | Request, init?: RequestInit) =>
        communityMediaRender(
          new Request(url, { ...init, duplex: "half" } as RequestInit),
          {
            render: async (source, media, song) => {
              ffmpegRenderCount++;
              return ffmpegProcessor.render(source, media, song);
            },
          },
          {
            authorize: async () => true,
            current: async (_community, id) => activeDance!.media.ports.repository.get(id),
            song: async (_community, key, revision) => activeDance!.media.ports.song(key, revision),
            now: serverNow,
          },
        ),
    } as Pick<Fetcher, "fetch">;

    const consentText = "Private practice and operator review terms.";
    const reviewerDisclosureText =
      "Your verdict is permanent and may be recorded publicly against the dancer’s wallet.";
    const policy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2",
      configurationRevision: 1,
      rulesEpoch: 0,
      mediaEpoch: 0,
      captureTtlMs: 600_000,
      consent: {
        version: "web2-verdict-return-v2",
        termsHash: hashText(consentText),
        publicityPolicyHash: h("web2 verdict return publicity"),
        text: consentText,
        admission: "admitted",
      },
      reviewerConsent: {
        version: "web2-operator-disclosure-v2",
        publicityPolicyHash: h("web2 verdict return publicity"),
        termsHash: hashText(reviewerDisclosureText),
        text: reviewerDisclosureText,
        admission: "admitted",
      },
      rulesDocument: "web2-verdict-return-rules-v2",
      rubricText: "Follow the selected dance segment cleanly on beat.",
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

    const v2SourceBundle = createLocalDancePublicationSourceV2({
      communityId: config.communityId,
      directory: config.directory as `0x${string}`,
      posts: config.postsContract as `0x${string}`,
      rulesSha256: hashText(policy.rulesDocument),
      termsSha256: policy.consent.termsHash as Hex,
      rubricSha256: hashText(policy.rubricText),
      mediaPolicySha256: hashText(policy.mediaPolicyDocument),
      publicityPolicyHash: policy.consent.publicityPolicyHash as Hex,
      deploymentBlock: 10n,
    });

    const offerOpensAt = Date.now() - 60_000;
    const offerCutoffAt = Date.now() + 14 * 86_400_000;
    const offerProgramId = "prog_web2_verdict_proof";
    const offerInput: RewardOfferInput = {
      offerId: "offer_dance_v2_verdict_proof",
      drawingId: "77",
      songKey,
      opensAt: offerOpensAt,
      cutoffAt: offerCutoffAt,
      purchaseHash: h("verdict-proof-purchase"),
      ticketIds: ["ticket-77"],
      resultSources: [v2SourceBundle.source.sourceHash],
    };
    const offerInputHash = hashJson(offerInput);
    await runtime.db
      .prepare("INSERT INTO reward_programs(program_id,profile_hash,revision) VALUES(?,?,1)")
      .bind(offerProgramId, h("verdict-proof-reward-profile"))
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
        JSON.stringify({ mode: "simulated", resultSources: offerInput.resultSources }),
      )
      .run();

    const verdictPublisher = createLocalSimulatedVerdictPublisher({
      source: v2SourceBundle.source,
      sourcePin: v2SourceBundle.sourcePin,
      runtimeCode: v2SourceBundle.runtimeCode,
      songPostIdForKey: (key) => (key === songKey ? songPostId : null),
      baseTimestampSeconds: BigInt(Math.floor(offerOpensAt / 1000)),
    });

    const deploymentProfile: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Local Dance Verdict",
      planId: "0x" + "a".repeat(64),
      postingPeriod: "fixture",
      rpcUrl: "https://rpc.fixture.invalid",
      ipfsGateways: ["https://ipfs.fixture.invalid"],
      managedOrigin: "https://managed.fixture.invalid",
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
    const practiceProfile = JSON.stringify({
      schema: "pirate.community-private-practice/1",
      communityId: config.communityId,
      installationId: config.installationId,
      deploymentDigest: hashJson(deploymentProfile),
      activities: {
        study: null,
        karaoke: null,
        dance: { kind: "private-v2", policyHash },
      },
    });

    const assetsFetch = async (request: Request) => {
      const url = new URL(request.url);
      let filePath = resolve(distRoot, url.pathname.replace(/^\/+/, "") || "index.html");
      if (!filePath.startsWith(distRoot)) return new Response("forbidden", { status: 403 });
      try {
        const info = await stat(filePath);
        if (info.isDirectory()) filePath = join(filePath, "index.html");
      } catch {
        filePath = join(distRoot, "index.html");
      }
      const bytes = await readFile(filePath);
      return new Response(bytes, {
        status: 200,
        headers: { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" },
      });
    };

    let processingPromise = Promise.resolve();
    let ports!: CommunityDependencies;
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async (body: unknown) => {
          processingPromise = processingPromise.then(async () => {
            await communityQueue(
              {
                messages: [
                  {
                    body,
                    ack() {},
                    retry() {
                      throw new Error("unexpected queue retry");
                    },
                  } as unknown as Message<never>,
                ],
              },
              env,
              ports,
            );
          });
        },
      },
      ASSETS: { fetch: assetsFetch },
      COMMUNITY_NAME: "Local Dance Verdict",
      PLAN_ID: deploymentProfile.planId,
      APPLICATION_PROFILE_HASH: hex(44),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"52".repeat(32)}`,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deploymentProfile),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: practiceProfile,
    } as unknown as CommunityEnv;

    ports = {
      deployment: deploymentProfile,
      configuration: async () => config,
      freshConfiguration: async () => config,
      publicReads,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      privateDance: async () => activeDance!,
      now: serverNow,
    };

    const allowedPublicPosting = new Map<string, ReturnType<typeof selectedCommunityMediaPosting>>();
    const compositePublicPosting = async (
      actor: { accountId: string },
      song: Parameters<ReturnType<typeof selectedCommunityMediaPosting>>[1],
    ) => {
      const handler = allowedPublicPosting.get(actor.accountId);
      if (!handler)
        return { allowed: false, reason: "media_public_posting_not_permitted" };
      return handler(actor, song);
    };

    const buildDanceRuntime = () =>
      createPrivatePracticeDance({
        db: runtime.db,
        bucket: runtime.media,
        config,
        reads: publicReads,
        policy,
        referenceAccess,
        renderer,
        song: songProjection,
        songByPostId: songFactsByPostId,
        publicPosting: compositePublicPosting,
        verdictPublisher,
        allowLocalSimulatedVerdictPublisher: true,
        enqueue: async (job) => {
          await env.JOBS.send(job);
        },
        now: serverNow,
      });

    activeDance = buildDanceRuntime();
    dispatchRequest = (request: Request) => communityFetch(request, env, ports);

    const apiPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      dispatchRequest(
        new Request(`${origin}${path}`, {
          method: "POST",
          headers: { origin, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
      );
    const signInAccount = async (account: typeof member1) => {
      const ch = (await (await apiPost("/api/auth/challenge", { address: account.address })).json()) as {
        id: string;
        message: string;
      };
      const sig = await account.signMessage({ message: ch.message });
      const ver = await apiPost("/api/auth/verify", { id: ch.id, signature: sig });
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
        wallet: account.address,
        cookieHeader: cookiePair!,
        cookieName: cookiePair!.slice(0, eqIdx),
        cookieValue: cookiePair!.slice(eqIdx + 1),
        csrf: body.csrf,
      };
    };

    const opAuth = await signInAccount(controller);
    const m1Auth = await signInAccount(member1);
    const aAuth = await signInAccount(dancerA);
    const bAuth = await signInAccount(dancerB);
    const cAuth = await signInAccount(dancerC);

    // Grant real controller-signed public-video posting decisions to Member 1 (routine) and Dancer B (public-on Pass).
    const grantPublicPosting = async (accountId: string, wallet: `0x${string}`) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const decisionBody = {
        schema: "pirate.community-media-posting-decision/1" as const,
        purpose: COMMUNITY_PUBLIC_VIDEO_PURPOSE,
        communityId: config.communityId,
        origin,
        accountId,
        wallet: wallet.toLowerCase() as `0x${string}`,
        validFrom: nowSec - 60,
        expiresAt: nowSec + 7200,
      };
      const typedDecision = communityMediaPostingDecisionTypedData(decisionBody, config);
      const decisionSig = await controller.signTypedData(typedDecision);
      assert.equal(
        (await recoverTypedDataAddress({ ...typedDecision, signature: decisionSig })).toLowerCase(),
        controller.address.toLowerCase(),
      );
      const decisionDigest = hashTypedData(typedDecision).slice(2).toLowerCase();
      const decisionProof = decisionSig.slice(2).toLowerCase();
      const decisionClient = {
        getChainId: async () => config.chainId,
        getBlock: async () => ({ number: 100n, hash: hex(90), timestamp: BigInt(nowSec) }),
        call: async ({ data }: { data?: string }) => ({
          data:
            data?.toLowerCase().includes(decisionDigest) &&
            data.toLowerCase().includes(decisionProof)
              ? "0x01"
              : "0x00",
        }),
      } as unknown as PublicClient;
      allowedPublicPosting.set(
        accountId,
        selectedCommunityMediaPosting({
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
      );
    };
    await grantPublicPosting(m1Auth.accountId, member1.address);
    await grantPublicPosting(bAuth.accountId, dancerB.address);
    await grantPublicPosting(cAuth.accountId, dancerC.address);

    // Seed Member 1's routine video through /api/media -> auto-projects dance_host_selections.
    const m1Headers = { cookie: m1Auth.cookieHeader, "x-csrf-token": m1Auth.csrf };
    const routineReserveRes = await apiPost(
      "/api/media",
      {
        requestId: "routine_seed_verdict_001",
        songKey,
        songRevision: 1,
        recordingSha256: routineSha256,
        bytes: routineBytes.byteLength,
        startSample: 0,
        durationSamples: 6.5 * 48_000,
        purpose: "public-feed",
        publicConsent: true,
        danceIntent: "new_choreography",
      },
      m1Headers,
    );
    assert.equal(routineReserveRes.status, 201, await routineReserveRes.clone().text());
    const routineMediaId = ((await routineReserveRes.json()) as { id: string }).id;
    const routineUploadRes = await dispatchRequest(
      new Request(`${origin}/api/media/${routineMediaId}/upload`, {
        method: "PUT",
        headers: { origin, ...m1Headers },
        body: routineBytes,
      }),
    );
    assert.equal(routineUploadRes.status, 200);
    await processingPromise;

    const expectedReferenceId = danceReferenceIdForMedia({
      communityId: config.communityId,
      songKey,
      resourceId: routineMediaId,
    });
    const projectedRow = await runtime.db
      .prepare(
        "SELECT reference_id,body_json FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id=?",
      )
      .bind(config.communityId, songKey, expectedReferenceId)
      .first<{ reference_id: string; body_json: string }>();
    assert.ok(projectedRow, "expected auto-projected routine row");
    const updatedSelection = {
      ...(JSON.parse(projectedRow.body_json) as Record<string, unknown>),
      offerProgramId,
      offer: {
        offerId: offerInput.offerId,
        offerIdCommitment: danceOfferId(v2SourceBundle.source.domain, offerInput.offerId),
        inputHash: offerInputHash,
        sourceHash: v2SourceBundle.source.sourceHash,
        opensAtMs: offerOpensAt,
        cutoffAtMs: offerCutoffAt,
      },
    };
    await runtime.db.batch([
      runtime.db
        .prepare(
          "DELETE FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id=? AND offer_id=''",
        )
        .bind(config.communityId, songKey, expectedReferenceId),
      runtime.db
        .prepare(
          "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,?,?,1,?)",
        )
        .bind(
          config.communityId,
          songKey,
          expectedReferenceId,
          offerInput.offerId,
          canonical(updatedSelection),
        ),
    ]);

    const { chromium } = requireFromWeb("@playwright/test") as {
      chromium: { launch(options: Record<string, unknown>): Promise<PlaywrightBrowser> };
    };
    browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        `--use-file-for-fake-video-capture=${fakeCameraY4mPath}`,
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

    const assertBlindWire = (label: string, raw: string) => {
      const lower = raw.toLowerCase();
      for (const id of [aAuth.accountId, bAuth.accountId, cAuth.accountId])
        assert.equal(lower.includes(id.toLowerCase()), false, `${label} must omit accountId`);
      for (const w of [dancerA.address, dancerB.address, dancerC.address])
        assert.equal(lower.includes(w.toLowerCase()), false, `${label} must omit wallet`);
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
            assert.deepEqual(value, {
              version: policy.reviewerConsent!.version,
              text: policy.reviewerConsent!.text,
            });
            continue;
          }
          walk(value);
        }
      };
      walk(parsed);
    };

    async function newPhoneContext(
      auth: Awaited<ReturnType<typeof signInAccount>>,
      withCamera = false,
    ) {
      const ctx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        screen: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        ignoreHTTPSErrors: true,
        ...(withCamera ? { permissions: ["camera", "microphone"] } : {}),
      });
      await ctx.addCookies([
        {
          name: auth.cookieName,
          value: auth.cookieValue,
          url: origin,
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      const p = await ctx.newPage();
      attachErrorListeners(p);
      if (withCamera) await p.addInitScript(TEST_AAC_ENCODER_INIT_SCRIPT);
      return { ctx, page: p };
    }

    async function recordAndSubmitInBrowser(
      auth: Awaited<ReturnType<typeof signInAccount>>,
      toggleOff: boolean,
    ) {
      const beforeCaptures = observedCaptures.length;
      const beforeUploads = observedUploads.length;
      const beforeSubs = observedSubmissions.length;
      const { ctx, page } = await newPhoneContext(auth, true);
      await page.goto(`${origin}/#song-${songPostId}`);
      const danceLink = page.getByRole("link", { name: "Dance", exact: true });
      await danceLink.waitFor({ state: "visible" });
      await danceLink.click();

      const dancesGroup = page.locator('[role="group"][aria-label="Dances for this song"]');
      await dancesGroup.waitFor({ state: "visible" });
      await dancesGroup.locator('button[aria-label^="Open Dance "]').first().click();

      const doBtn = page.getByRole("button", { name: "Do this dance", exact: true });
      await doBtn.waitFor({ state: "visible" });
      await doBtn.click();

      const acceptBtn = page.getByRole("button", { name: "Accept and continue", exact: true });
      await acceptBtn.waitFor({ state: "visible" });
      await acceptBtn.click();

      const recordBtn = page.getByRole("button", { name: "Record", exact: true });
      await recordBtn.waitFor({ state: "visible", timeout: 15_000 });
      await pollUntil("Record button enabled", () => recordBtn.isEnabled());
      await recordBtn.click();

      const videoSwitch = page.locator('button[role="switch"][data-dance-video-switch]');
      await pollUntil(
        "Review screen with explicit video switch",
        async () => {
          await processingPromise;
          return (await videoSwitch.count()) > 0 ? true : null;
        },
        30_000,
      );
      await videoSwitch.waitFor({ state: "visible" });
      assert.equal(await videoSwitch.getAttribute("aria-label"), "Show publicly if it passes");
      assert.equal(await videoSwitch.getAttribute("aria-checked"), "true");

      if (toggleOff) {
        await videoSwitch.click();
        assert.equal(await videoSwitch.getAttribute("aria-checked"), "false");
        await page.evaluate(() =>
          Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))),
        );
      }

      // Brief real-time pause so trustedSubmittedAtMs > sealedAtMs (proves deadline anchors to seal, not Submit).
      await new Promise((r) => setTimeout(r, 1200));

      const submitBtn = page.getByRole("button", { name: "Submit for review", exact: true });
      await submitBtn.click();
      await page.getByRole("heading", { name: "Submitted" }).waitFor({ state: "visible", timeout: 20_000 });

      assert.equal(observedCaptures.length, beforeCaptures + 1);
      assert.equal(observedSubmissions.length, beforeSubs + 1);
      const capture = observedCaptures.at(-1)!;
      const upload = observedUploads.slice(beforeUploads).find((u) => u.status === 200)!;
      assert.ok(upload);
      const sealedRecord = await activeDance!.media.ports.repository.get(upload.mediaId);
      assert.equal(typeof sealedRecord.sealedAt, "number");
      return { ctx, page, capture, mediaId: upload.mediaId, sealedAtMs: sealedRecord.sealedAt! };
    }

    async function operatorPreviewAndDecide(
      verdict: "pass" | "not_passed",
      screenshotPath?: string,
    ) {
      const beforeQueueRaw = observedOperatorQueueRaw.length;
      const beforeDetailRaw = observedOperatorDetailRaw.length;
      const beforeVerdictRaw = observedVerdictRaw.length;
      const { ctx, page } = await newPhoneContext(opAuth, false);
      try {
        await page.goto(`${origin}/#song-${songPostId}`);
        const opDanceLink = page.getByRole("link", { name: "Dance", exact: true });
        await opDanceLink.waitFor({ state: "visible" });
        await opDanceLink.click();

        const openQueueBtn = page.locator("button[data-dance-open-queue]");
        await openQueueBtn.waitFor({ state: "visible" });
        await openQueueBtn.click();

        const reviewBtn = page.getByRole("button", { name: "Review recording", exact: true }).first();
        await reviewBtn.waitFor({ state: "visible" });
        await reviewBtn.click();

        const previewBtn = page.getByRole("button", { name: "Preview recording", exact: true });
        await previewBtn.waitFor({ state: "visible" });
        await previewBtn.click();

        const playback = await pollUntil(
          "Operator decoded private <video> playback",
          async () => {
            const state = await page.evaluate(async () => {
              const video = document.querySelector("video[data-dance-operator-video]") as HTMLVideoElement | null;
              if (!video) return null;
              video.muted = true;
              if (video.paused && video.getAttribute("src")) await video.play().catch(() => {});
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
              state.videoWidth > 0 &&
              state.videoHeight > 0 &&
              state.currentTime > 0 &&
              state.error === null
              ? state
              : null;
          },
          20_000,
        );

        assert.ok(observedOperatorQueueRaw.length > beforeQueueRaw);
        assert.ok(observedOperatorDetailRaw.length > beforeDetailRaw);
        assertBlindWire("GET /api/dance/queue", observedOperatorQueueRaw.at(-1)!);
        assertBlindWire("GET /api/dance/queue/:id", observedOperatorDetailRaw.at(-1)!);

        const btnName = verdict === "pass" ? "Pass" : "Not passed";
        const verdictBtn = page.getByRole("button", { name: btnName, exact: true });
        await verdictBtn.waitFor({ state: "visible" });
        await page.evaluate((label: string) => {
          const btn = Array.from(document.querySelectorAll("button")).find(
            (el) => el.textContent?.trim() === label,
          );
          btn?.scrollIntoView({ block: "center" });
        }, btnName);
        if (screenshotPath) await page.screenshot({ path: screenshotPath });
        await verdictBtn.click();

        await pollUntil(
          "Verdict POST committed and queue reloaded",
          async () =>
            observedVerdictRaw.length > beforeVerdictRaw &&
            (await page.getByRole("button", { name: btnName, exact: true }).count()) === 0
              ? true
              : null,
          15_000,
        );
        const committed = observedVerdictRaw.at(-1)!;
        assert.equal(committed.status, 200);
        assert.equal(
          committed.requestBody.consentVersion,
          policy.reviewerConsent!.version,
          "browser verdict POST must bind server versioned operator disclosure consentVersion",
        );
        assertBlindWire("POST /api/dance/reviews/:id/verdict", committed.raw);
        return { playback, receipt: JSON.parse(committed.raw) as DanceReceipt };
      } finally {
        await ctx.close();
      }
    }

    // === 1. PUBLIC-OFF PASS -> PRIVATE OPERATOR PREVIEW & PASS -> RELOAD SETTLED DANCER RESULT ===
    const takeA = await recordAndSubmitInBrowser(aAuth, true);
    const revABefore = (await (
      await dispatchRequest(
        new Request(`${origin}/api/dance/reviews/${takeA.capture.captureId}`, {
          headers: { cookie: aAuth.cookieHeader, "x-dance-account": aAuth.accountId },
        }),
      )
    ).json()) as DanceReview<PrivateCaptureV2>;
    assert.equal(revABefore.receipt.showPubliclyIfPassed, false);
    assert.equal(revABefore.receipt.reviewDeadlineMs, takeA.sealedAtMs + REVIEW_WINDOW_MS);
    assert.ok(revABefore.receipt.trustedSubmittedAtMs > takeA.sealedAtMs);

    const shotOpPreviewPass = join(evidenceDir, "01-operator-public-off-preview-and-pass.png");
    const opA = await operatorPreviewAndDecide("pass", shotOpPreviewPass);

    // Dancer A reloads the review page -> sees settled Passed + video stays private!
    await takeA.page.goto(`${origin}/dance/${encodeURIComponent(config.communityId)}/reviews/${takeA.capture.captureId}/recording`);
    await takeA.page.reload();
    await takeA.page.getByRole("heading", { name: "Passed" }).waitFor({ state: "visible", timeout: 15_000 });
    await takeA.page.getByText("Your dance passed review. Your video stays private.").waitFor({ state: "visible" });
    const shotDancerAPassed = join(evidenceDir, "02-dancer-public-off-passed-after-reload.png");
    await takeA.page.screenshot({ path: shotDancerAPassed });
    await takeA.ctx.close();

    // Public feed has ONLY Member 1's initial routine (no video from Dancer A).
    const feedAfterA = await activeDance.media.feed();
    assert.deepEqual(
      feedAfterA.items.map((x) => x.id),
      [routineMediaId],
    );

    // === 2. ELIGIBLE PUBLIC-ON PASS -> OPERATOR PREVIEW & PASS -> RELOAD + SEPARATE ORDINARY VIDEO ON FEED ===
    const takeB = await recordAndSubmitInBrowser(bAuth, false);
    const opB = await operatorPreviewAndDecide("pass");

    await takeB.page.goto(`${origin}/dance/${encodeURIComponent(config.communityId)}/reviews/${takeB.capture.captureId}/recording`);
    await takeB.page.reload();
    await takeB.page.getByRole("heading", { name: "Passed" }).waitFor({ state: "visible", timeout: 15_000 });
    await takeB.page
      .getByText("Your dance passed review. Your video was posted to the community feed.")
      .waitFor({ state: "visible" });
    const shotDancerBPassed = join(evidenceDir, "03-dancer-public-on-passed-after-reload.png");
    await takeB.page.screenshot({ path: shotDancerBPassed });
    await takeB.ctx.close();

    const revB = (await (
      await dispatchRequest(
        new Request(`${origin}/api/dance/reviews/${takeB.capture.captureId}`, {
          headers: { cookie: bAuth.cookieHeader, "x-dance-account": bAuth.accountId },
        }),
      )
    ).json()) as DanceReview<PrivateCaptureV2>;
    assert.equal(revB.publicationChoice?.releaseState, "released");
    const releasedMediaId = revB.publicationChoice!.releasedMediaId!;
    assert.ok(releasedMediaId && releasedMediaId !== takeB.mediaId);

    // Verify ordinary video appears on Home feed, plays publicly, routine catalogue stays at 1, and song card omits verdicts!
    const feedAfterB = await activeDance.media.feed();
    assert.equal(feedAfterB.items.length, 2);
    assert.ok(feedAfterB.items.some((x) => x.id === releasedMediaId));
    const catAfterB = (await (
      await dispatchRequest(
        new Request(`${origin}/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`, {
          headers: { cookie: aAuth.cookieHeader, "x-dance-account": aAuth.accountId },
        }),
      )
    ).json()) as { choices: unknown[] };
    assert.equal(catAfterB.choices.length, 1, "participant take must never enter routine catalogue");

    // === 3. FAIL (WITH SWITCH ON) -> OPERATOR PREVIEW & NOT PASSED -> RELOAD SETTLED RESULT, NO VIDEO RELEASED ===
    const takeC = await recordAndSubmitInBrowser(cAuth, false);
    const opC = await operatorPreviewAndDecide("not_passed");

    await takeC.page.goto(`${origin}/dance/${encodeURIComponent(config.communityId)}/reviews/${takeC.capture.captureId}/recording`);
    await takeC.page.reload();
    await takeC.page.getByRole("heading", { name: "Not passed" }).waitFor({ state: "visible", timeout: 15_000 });
    await takeC.page
      .getByText("Your dance did not pass review. Your video was not posted publicly.")
      .waitFor({ state: "visible" });
    const shotDancerCFailed = join(evidenceDir, "05-dancer-not-passed-after-reload.png");
    await takeC.page.screenshot({ path: shotDancerCFailed });
    await takeC.ctx.close();

    // Feed still has ONLY Member 1's routine and Dancer B's public-on Pass (NO video for A or C).
    const feedFinal = await activeDance.media.feed();
    assert.deepEqual(
      new Set(feedFinal.items.map((x) => x.id)),
      new Set([routineMediaId, releasedMediaId]),
    );

    // === 4. FULL RUNTIME RESTART -> PUBLIC WALLET-LINKED READBACK + HOME SONG-CARD CHECK + RELOADED DANCER RESULT ===
    activeDance = buildDanceRuntime();

    const publicVerdictsRes = await dispatchRequest(
      new Request(`${origin}/api/public/dance/verdicts`),
    );
    assert.equal(publicVerdictsRes.status, 200);
    const publicVerdictsRaw = await publicVerdictsRes.text();
    for (const priv of [
      aAuth.accountId,
      bAuth.accountId,
      cAuth.accountId,
      takeA.mediaId,
      takeB.mediaId,
      takeC.mediaId,
    ]) {
      assert.equal(publicVerdictsRaw.includes(priv), false, `public verdicts must omit ${priv}`);
    }
    assert.equal(publicVerdictsRaw.toLowerCase().includes("showpubliclyifpassed"), false);
    const publicVerdicts = JSON.parse(publicVerdictsRaw) as DancePublicVerdictsPage;
    assert.equal(publicVerdicts.items.length, 3);
    const pubByReview = new Map(publicVerdicts.items.map((v) => [v.reviewId, v]));
    assert.equal(pubByReview.get(takeA.capture.captureId)?.verdict, "pass");
    assert.equal(pubByReview.get(takeA.capture.captureId)?.wallet, dancerA.address.toLowerCase());
    assert.equal(pubByReview.get(takeB.capture.captureId)?.verdict, "pass");
    assert.equal(pubByReview.get(takeB.capture.captureId)?.wallet, dancerB.address.toLowerCase());
    assert.equal(pubByReview.get(takeC.capture.captureId)?.verdict, "not_passed");
    assert.equal(pubByReview.get(takeC.capture.captureId)?.wallet, dancerC.address.toLowerCase());

    // Open Home at 390x844 (signed-out) against restarted runtime: verify released ordinary video plays AND song card omits verdicts!
    const homeCtx = await browser!.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
    });
    const homePage = await homeCtx.newPage();
    attachErrorListeners(homePage);
    await homePage.goto(`${origin}/`);
    await homePage.getByText("Harbor Lights").first().waitFor({ state: "visible", timeout: 15_000 });
    const homeCheck = await pollUntil(
      "Home song card without verdict + released public video rendered",
      async () => {
        const res = await homePage.evaluate(async (expectedId: string) => {
          const videos = Array.from(document.querySelectorAll("video")) as HTMLVideoElement[];
          const releasedVideo = videos.find((v) => v.getAttribute("src")?.includes(expectedId));
          if (!releasedVideo) return null;
          releasedVideo.muted = true;
          if (releasedVideo.paused) await releasedVideo.play().catch(() => {});
          const bodyText = document.body.innerText;
          return {
            readyState: releasedVideo.readyState,
            videoWidth: releasedVideo.videoWidth,
            videoHeight: releasedVideo.videoHeight,
            hasVerdictText: /\b(passed|not passed)\b/i.test(bodyText),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        }, releasedMediaId);
        return res && res.readyState >= 2 && res.videoWidth > 0 ? res : null;
      },
      20_000,
    );
    assert.equal(homeCheck.hasVerdictText, false, "Home song card and video feed must omit verdicts");
    const shotHome = join(evidenceDir, "04-home-released-video-no-song-verdict.png");
    await homePage.screenshot({ path: shotHome });
    await homePage.goto(`${origin}/#song-${songPostId}`);
    await homePage.getByText("Harbor Lights").first().waitFor({ state: "visible", timeout: 15_000 });
    const songPageHasVerdict = await homePage.evaluate(() =>
      /\b(passed|not passed)\b/i.test(document.body.innerText),
    );
    assert.equal(songPageHasVerdict, false, "Song page must omit verdicts");
    await homeCtx.close();

    // Reload Dancer A's private result against the restarted runtime to verify persisted UI readback.
    const restartCtx = await newPhoneContext(aAuth, false);
    await restartCtx.page.goto(
      `${origin}/dance/${encodeURIComponent(config.communityId)}/reviews/${takeA.capture.captureId}/recording`,
    );
    await restartCtx.page.getByRole("heading", { name: "Passed" }).waitFor({ state: "visible", timeout: 15_000 });
    await restartCtx.ctx.close();

    // === 5. REAL rewardDanceV2Reader EQUAL ELIGIBILITY UNDER THE SHARED OFFER ===
    const sealed = verdictPublisher.sealCutoff(offerCutoffAt);
    const rewardReader = rewardDanceV2Reader({
      source: v2SourceBundle.source,
      client: verdictPublisher.client,
      proofs: {
        retainedCapture: retainedPrivateV2Capture({
          db: runtime.db,
          source: v2SourceBundle.source,
          songPostIdForKey: (key) => (key === songKey ? songPostId : null),
        }),
        authenticateSong: async (song) =>
          song.postId.toLowerCase() === songPostId.toLowerCase() &&
          song.communityId.toLowerCase() === config.communityId.toLowerCase(),
      },
    });
    const policyEvidence = await rewardReader.verifyAt(sealed.cutoff);
    const qualifiedEntries = await rewardReader.read(
      offerInput,
      offerInputHash,
      sealed.fromBlock,
      sealed.cutoff,
    );
    assert.equal(qualifiedEntries.length, 2, "both public-off Pass and public-on Pass must qualify equally");
    assert.deepEqual(
      qualifiedEntries.map((e) => ({ accountId: e.accountId, wallet: e.wallet })),
      [
        { accountId: aAuth.accountId, wallet: dancerA.address.toLowerCase() },
        { accountId: bAuth.accountId, wallet: dancerB.address.toLowerCase() },
      ],
    );
    assert.equal(
      qualifiedEntries.some((e) => e.accountId === cAuth.accountId),
      false,
      "failed verdict must not qualify for rewards",
    );

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
    assert.deepEqual(cspViolations, [], `unexpected CSP violations: ${cspViolations.join("; ")}`);

    const digestOf = async (p: string) =>
      createHash("sha256").update(await readFile(p)).digest("hex");
    const receiptPayload = {
      schema: "pirate.web2-verdict-return-proof/1",
      scope:
        "local 390px verdict-and-return branch-integration proof on feat/dance-publication-journal-v2 using the contiguous Linux Web2 privateDance migration plan (0001..0019, 0022, 0023) applied before all three Web2 overlays via initializeWeb2Schema; local-only simulated verdict publisher explicitly opted in; no live chain, funds, provider, or deployment",
      installedMigrations: {
        profile: installedProfile,
        migrations: installedMigrations,
        web2Overlays: web2OverlayNames,
        appliedBeforeOverlays: true,
        setupSchemaVersion: 23,
        web2SchemaManifestSha256: web2SchemaInit.manifestSha256,
        web2SchemaRerunVerified: web2SchemaRerun.alreadyInitialized,
        alchemyLedgerSha256: hashJson(migrationLedger),
      },
      acrWriterUsed: false,
      externalCredentialsUsed: false,
      recordedAt: new Date().toISOString(),
      publicationAndRewardDependencies: {
        d1PersistenceAcrossRestart: "proven_locally",
        ordinaryVideoReleaseAndCatalogueIsolation: "proven_locally",
        rewardReaderQualificationParity: "proven_via_real_rewardDanceV2Reader_over_local_simulated_chain",
        onChainVerdictPublicationMode: "local-simulated-chain/1",
        unresolvedLiveDependencies: [
          "Live MegaETH DanceVerdictsV2 contract deployment and canonical transaction signing/relayer broadcast",
          "Live Megapot reward offer funding, ticket purchase verification, and claim payout settlement",
        ],
      },
      viewport: { innerWidth: 390, innerHeight: 844, scrollWidth: homeCheck.scrollWidth },
      sharedOffer: {
        offerId: offerInput.offerId,
        inputHash: offerInputHash,
        resultSourceHash: v2SourceBundle.source.sourceHash,
        policyEvidence,
      },
      cases: {
        publicOffPass: {
          reviewId: takeA.capture.captureId,
          wallet: dancerA.address.toLowerCase(),
          showPubliclyIfPassed: false,
          sealedAtMs: takeA.sealedAtMs,
          reviewDeadlineMs: revABefore.receipt.reviewDeadlineMs,
          deadlineAnchoredToSeal:
            revABefore.receipt.reviewDeadlineMs === takeA.sealedAtMs + REVIEW_WINDOW_MS &&
            revABefore.receipt.trustedSubmittedAtMs > takeA.sealedAtMs,
          operatorPlayback: opA.playback,
          verdict: "pass",
          releasedMediaId: null,
          inPublicFeed: false,
          qualifiedInRewardReader: qualifiedEntries.some((e) => e.accountId === aAuth.accountId),
        },
        publicOnPass: {
          reviewId: takeB.capture.captureId,
          wallet: dancerB.address.toLowerCase(),
          showPubliclyIfPassed: true,
          operatorPlayback: opB.playback,
          verdict: "pass",
          releasedMediaId,
          separateFromPrivateMedia: releasedMediaId !== takeB.mediaId,
          inPublicFeed: true,
          inRoutineCatalogue: false,
          qualifiedInRewardReader: qualifiedEntries.some((e) => e.accountId === bAuth.accountId),
        },
        failedTake: {
          reviewId: takeC.capture.captureId,
          wallet: dancerC.address.toLowerCase(),
          showPubliclyIfPassed: true,
          operatorPlayback: opC.playback,
          verdict: "not_passed",
          releasedMediaId: null,
          inPublicFeed: false,
          qualifiedInRewardReader: qualifiedEntries.some((e) => e.accountId === cAuth.accountId),
        },
      },
      afterRuntimeRestart: {
        publicVerdictsEndpoint: "/api/public/dance/verdicts",
        publicVerdictCount: publicVerdicts.items.length,
        omitsPrivateAccountMediaAndChoice: true,
        songCardOmitsVerdict: !homeCheck.hasVerdictText,
        homeReleasedVideoPlayback: homeCheck,
        operatorWireJsonBlind: true,
      },
      ffmpegRenderInvocations: ffmpegRenderCount,
      pageErrors,
      cspViolations,
      screenshots: {
        operatorPublicOffPreviewAndPass: {
          path: shotOpPreviewPass,
          sha256: await digestOf(shotOpPreviewPass),
        },
        dancerPublicOffPassedAfterReload: {
          path: shotDancerAPassed,
          sha256: await digestOf(shotDancerAPassed),
        },
        dancerPublicOnPassedAfterReload: {
          path: shotDancerBPassed,
          sha256: await digestOf(shotDancerBPassed),
        },
        homeReleasedVideoNoSongVerdict: {
          path: shotHome,
          sha256: await digestOf(shotHome),
        },
        dancerNotPassedAfterReload: {
          path: shotDancerCFailed,
          sha256: await digestOf(shotDancerCFailed),
        },
      },
    };
    await writeFile(
      join(evidenceDir, "verdict-return-receipt.json"),
      JSON.stringify(receiptPayload, null, 2),
      "utf8",
    );
  },
);
