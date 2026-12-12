// Local 390px phone-width browser proof for Web2 private-v2 Dance submission:
// normal entry -> participant recording -> server upload seal -> delayed Submit
// with explicit default-off video switch -> 7-day deadline anchored to upload
// seal -> non-self authorized operator queue via normal entry -> decoded
// private <video> playback -> signed-out 401 and unrelated-member 403.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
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
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  REVIEW_WINDOW_MS,
  type DanceReview,
} from "../packages/dance/contracts.ts";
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
import { danceReferenceIdForMedia } from "../services/dance-reference-selection.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "../services/dance-song-projection.ts";
import { communityRuntime } from "../test/community-runtime.ts";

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
  "390px normal entry participant recording -> upload seal -> delayed Submit with explicit default-off switch -> non-self operator queue & private video playback + 401/403",
  { timeout: 150_000 },
  async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), "pirate-web2-private-sub-"));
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
      readFile(new URL("../packages/community-media/schema.sql", import.meta.url), "utf8"),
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

    const controller = privateKeyToAccount(`0x${"51".repeat(32)}`),
      publisher = privateKeyToAccount(`0x${"52".repeat(32)}`),
      evaluator = privateKeyToAccount(`0x${"53".repeat(32)}`),
      member1 = privateKeyToAccount(`0x${"54".repeat(32)}`),
      member2 = privateKeyToAccount(`0x${"55".repeat(32)}`);

    const communityKey = h("web2 private submission community"),
      recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: h("web2 private submission recognition"),
        origin: "https://recognition.example",
        signer: addr(77),
        providerBindingSha256: h("provider binding"),
      },
      recognitionProfile = { ...recognitionBody, sha256: hashJson(recognitionBody) },
      config = parseWeb2Configuration({
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory: addr(31),
        communityKey,
        communityId: directoryInstanceId(6343, communityKey),
        installationId: h("web2 private submission installation"),
        configurationRevision: 1,
        postsContract: addr(34),
        controller: controller.address.toLowerCase(),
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
        "ipfs://bafyprivatesubconfig1",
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
    const songAuthorId = publicId(),
      songPostId = publicId(),
      intentSha = h("harbor-intent"),
      reservation = h("harbor-reservation");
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
    const songPostBytes = new TextEncoder().encode(canonical(songPost));
    const manifestPin = await preparePin(songPostBytes, "application/json");
    ipfsDocuments.set(manifestPin.uri.slice(7), songPostBytes);
    const rawTx = await publisher.signTransaction({
      chainId: 6343,
      type: "legacy",
      nonce: 1,
      gas: 300000n,
      gasPrice: 1000000n,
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
          manifestPin.sha256,
          manifestPin.uri,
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
        .bind("catalog_sub_1", "catalog_author_account", songPost.authorId, songPost.postId, "idem_1", h("req:1"), "{}", addr(91), "{}", audioPin.sha256, audioPin.byteLength, "songs/catalog_sub_1.mp3", "sealed", 1, 1),
      runtime.db
        .prepare(
          `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .bind("catalog_job_1", "catalog_sub_1", h("input:1"), JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }), "published", 1, 1, 1),
      runtime.db
        .prepare(
          `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state,promotion_receipt_json) VALUES(?,?,?,?,?,?)`,
        )
        .bind("catalog_job_1", JSON.stringify({ communityId: config.communityId }), intentSha, reservation, "complete", "{}"),
    ]);

    const songKey = songKeyOf({
      chainId: 6343,
      posts: config.postsContract,
      communityId: config.communityId,
      postId: songPost.postId,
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

    // Controllable monotonic offset for proving delayed submission without sleeping 20 hours.
    let clockOffsetMs = 0;
    const serverNow = () => Date.now() + clockOffsetMs;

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
    const policy: DancePrivatePolicyV2 = {
      version: "pirate.dance-private-policy/2",
      configurationRevision: 1,
      rulesEpoch: 0,
      mediaEpoch: 0,
      captureTtlMs: 600_000,
      consent: {
        version: "web2-private-submission-v2",
        termsHash: hashText(consentText),
        publicityPolicyHash: h("web2 private submission publicity"),
        text: consentText,
        admission: "admitted",
      },
      rulesDocument: "web2-private-submission-rules-v2",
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

    const deploymentProfile: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Local Dance Submission",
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
      COMMUNITY_NAME: "Local Dance Submission",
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
      now: serverNow,
    });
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
      const ch = await (await apiPost("/api/auth/challenge", { address: account.address })).json() as {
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
        cookieHeader: cookiePair!,
        cookieName: cookiePair!.slice(0, eqIdx),
        cookieValue: cookiePair!.slice(eqIdx + 1),
        csrf: body.csrf,
      };
    };

    const opAuth = await signInAccount(controller);
    const m1Auth = await signInAccount(member1);
    const m2Auth = await signInAccount(member2);
    assert.equal(new Set([opAuth.accountId, m1Auth.accountId, m2Auth.accountId]).size, 3);

    // Grant Member 1 public-video posting so Member 1 publishes a selectable 6.5s routine.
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
    const typedDecision = communityMediaPostingDecisionTypedData(decisionBody, config);
    const decisionSig = await controller.signTypedData(typedDecision);
    assert.equal(
      (await recoverTypedDataAddress({ ...typedDecision, signature: decisionSig })).toLowerCase(),
      controller.address.toLowerCase(),
    );
    const decisionDigest = hashTypedData(typedDecision).slice(2).toLowerCase(),
      decisionProof = decisionSig.slice(2).toLowerCase();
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
      now: serverNow,
    });

    // Seed Member 1's routine video through the real /api/media pipeline -> auto-projects dance_host_selections.
    const m1Headers = { cookie: m1Auth.cookieHeader, "x-csrf-token": m1Auth.csrf };
    const routineReserveRes = await apiPost(
      "/api/media",
      {
        requestId: "routine_seed_001",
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
    assert.equal(ffmpegRenderCount, 1);
    const expectedReferenceId = danceReferenceIdForMedia({
      communityId: config.communityId,
      songKey,
      resourceId: routineMediaId,
    });

    const evidenceDir = process.env.EVIDENCE_DIR
      ? resolve(process.env.EVIDENCE_DIR)
      : join(tempDir, "evidence");
    await mkdir(evidenceDir, { recursive: true });

    const { chromium } = requireFromWeb("@playwright/test") as {
      chromium: { launch(options: Record<string, unknown>): Promise<PlaywrightBrowser> };
    };
    browser = await chromium.launch({
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-video-capture=${fakeCameraY4mPath}`,
        "--autoplay-policy=no-user-gesture-required",
      ],
    });

    const pageErrors: string[] = [];
    const cspViolations: string[] = [];
    const consoleLogs: string[] = [];
    const attachErrorListeners = (p: PlaywrightPage) => {
      p.on("pageerror", (err: Error) => pageErrors.push(err.message));
      p.on("console", (msg: { type(): string; text(): string }) => {
        consoleLogs.push(`${msg.type()}: ${msg.text()}`);
        if (
          msg.type() === "error" &&
          msg.text().toLowerCase().includes("content security policy")
        ) {
          cspViolations.push(msg.text());
        }
      });
    };

    // === 1. PARTICIPANT (Member 2) 390x844 NORMAL ENTRY: RECORD -> UPLOAD SEAL -> DELAYED SUBMIT ===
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
    await m2Page.addInitScript(TEST_AAC_ENCODER_INIT_SCRIPT);

    await m2Page.goto(`${origin}/#song-${songPostId}`);
    const m2DanceLink = m2Page.getByRole("link", { name: "Dance", exact: true });
    await m2DanceLink.waitFor({ state: "visible" });
    await m2DanceLink.click();

    const dancesGroup = m2Page.locator('[role="group"][aria-label="Dances for this song"]');
    await dancesGroup.waitFor({ state: "visible" });
    await dancesGroup.locator("button").first().click();

    const doThisDanceBtn = m2Page.getByRole("button", { name: "Do this dance", exact: true });
    await doThisDanceBtn.waitFor({ state: "visible" });
    await doThisDanceBtn.click();

    const acceptBtn = m2Page.getByRole("button", { name: "Accept and continue", exact: true });
    await acceptBtn.waitFor({ state: "visible" });
    await acceptBtn.click();

    const recordBtn = m2Page.getByRole("button", { name: "Record", exact: true });
    try {
      await recordBtn.waitFor({ state: "visible", timeout: 15_000 });
    } catch (err) {
      const diag = await m2Page.evaluate(() => ({
        url: location.href,
        text: document.body.innerText,
        buttons: Array.from(document.querySelectorAll("button")).map((b) => ({
          text: b.textContent?.trim(),
          aria: b.getAttribute("aria-label"),
          disabled: b.disabled,
        })),
      }));
      throw new Error(`Record button not visible: ${JSON.stringify(diag)} (captures=${observedCaptures.length})`, { cause: err });
    }
    await pollUntil("Record button enabled", () => recordBtn.isEnabled());
    await recordBtn.click();

    // Wait for real 6.5s recording, mediabunny MP4 muxing, server upload seal,
    // real FFmpeg render, and automatic transition to DanceReviewPage.
    const videoSwitch = m2Page.locator('button[role="switch"][data-dance-video-switch]');
    try {
      await pollUntil(
        "Participant Review screen with explicit video switch",
        async () => {
          await processingPromise;
          return (await videoSwitch.count()) > 0 ? true : null;
        },
        30_000,
      );
    } catch (err) {
      const diag = await m2Page.evaluate(() => ({
        url: location.href,
        text: document.body.innerText,
        buttons: Array.from(document.querySelectorAll("button")).map((b) => ({
          text: b.textContent?.trim(),
          aria: b.getAttribute("aria-label"),
          disabled: b.disabled,
        })),
      }));
      const lastUpload = observedUploads.at(-1);
      const lastRecord = lastUpload
        ? await activeDance!.media.ports.repository.get(lastUpload.mediaId).catch(() => null)
        : null;
      throw new Error(
        `Review switch not visible: ${JSON.stringify({ diag, aacEncodeCalls, observedUploads, lastRecord: lastRecord ? { state: lastRecord.state, error: lastRecord.error, attempts: lastRecord.attempts, durationSamples: lastRecord.durationSamples, sourceBytes: lastRecord.sourceBytes } : null, ffmpegRenderCount, pageErrors, consoleLogs: consoleLogs.slice(-15) })}`,
        { cause: err },
      );
    }
    await videoSwitch.waitFor({ state: "visible" });
    assert.equal(
      await videoSwitch.getAttribute("aria-label"),
      "Post if it passes",
      "Review switch must carry the December 2 ruling label",
    );
    assert.equal(
      await videoSwitch.getAttribute("aria-checked"),
      "false",
      "Post if it passes switch must be default-off on Review screen",
    );
    await videoSwitch.click();
    assert.equal(await videoSwitch.getAttribute("aria-checked"), "true");
    const submitBtn = m2Page.getByRole("button", { name: "Submit for review", exact: true });
    await submitBtn.waitFor({ state: "visible" });
    assert.equal(await submitBtn.isEnabled(), true);

    assert.equal(observedCaptures.length, 1);
    const capture = observedCaptures[0]!;
    assert.equal(capture.reference?.id, expectedReferenceId);
    const privateUpload = observedUploads.find((u) => u.mediaId !== routineMediaId && u.status === 200);
    assert.ok(privateUpload, "expected participant private-review upload seal");
    const privateMediaId = privateUpload.mediaId;
    const sealedRecord = await activeDance.media.ports.repository.get(privateMediaId);
    assert.equal(sealedRecord.state, "ready");
    assert.equal(typeof sealedRecord.sealedAt, "number");
    const sealedAtMs = sealedRecord.sealedAt!;

    const reviewViewport = await m2Page.evaluate(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    assert.equal(reviewViewport.innerWidth, 390);
    assert.equal(reviewViewport.innerHeight, 844);
    assert.ok(reviewViewport.scrollWidth <= reviewViewport.innerWidth);

    const thumb = videoSwitch.locator("span");
    const thumbBoxOn = await thumb.boundingBox();
    assert.ok(thumbBoxOn, "expected switch thumb bounding box when ON");

    const screenshotReviewOn = join(evidenceDir, "01-participant-review-opted-in.png");
    await m2Page.screenshot({ path: screenshotReviewOn });

    // Participant toggles "Post if it passes" OFF before submitting.
    await videoSwitch.click();
    assert.equal(
      await videoSwitch.getAttribute("aria-checked"),
      "false",
      "Switch must reflect toggled-off state before Submit",
    );
    await m2Page.evaluate(() =>
      Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
    );
    const thumbBoxOff = await thumb.boundingBox();
    assert.ok(
      thumbBoxOff && thumbBoxOff.x < thumbBoxOn.x - 10,
      `expected switch thumb to move left when toggled OFF (on=${thumbBoxOn.x}, off=${thumbBoxOff?.x})`,
    );
    const screenshotReviewOff = join(evidenceDir, "02-participant-review-toggled-off.png");
    await m2Page.screenshot({ path: screenshotReviewOff });

    // Delay Submit by +5 minutes within the 10-minute pre-Submit capture window
    // (Spec 021 §15.4) to prove 7-day review deadline stays anchored to sealedAtMs.
    const delayedSubmitOffsetMs = 5 * 60_000;
    clockOffsetMs += delayedSubmitOffsetMs;

    await submitBtn.click();
    await m2Page.getByRole("heading", { name: "Submitted" }).waitFor({ state: "visible", timeout: 20_000 });
    await m2Page.getByText("There is no review result yet.").waitFor({ state: "visible" });

    assert.equal(observedSubmissions.length, 1);
    assert.equal(observedSubmissions[0]!.status, 200);
    assert.equal(observedSubmissions[0]!.body.showPubliclyIfPassed, false);
    assert.equal(observedSubmissions[0]!.body.captureId, capture.captureId);
    assert.equal(observedSubmissions[0]!.body.mediaId, privateMediaId);

    const screenshotSubmitted = join(evidenceDir, "03-participant-submitted-waiting.png");
    await m2Page.screenshot({ path: screenshotSubmitted });
    await member2Context.close();

    // Advance clock +20 hours past upload seal (past short 10-minute capture.expiresAtMs!)
    // to prove a timely submitted review stays open until its 7-day seal deadline.
    const postSubmitAdvanceMs = 20 * 3_600_000 - delayedSubmitOffsetMs;
    clockOffsetMs += postSubmitAdvanceMs;

    // Verify stored participant review receipt anchors 7-day deadline to sealedAtMs, NOT delayed submittedAtMs.
    const reviewRes = await dispatchRequest(
      new Request(`${origin}/api/dance/reviews/${capture.captureId}`, {
        headers: { cookie: m2Auth.cookieHeader, "x-dance-account": m2Auth.accountId },
      }),
    );
    assert.equal(reviewRes.status, 200);
    const submittedReview = (await reviewRes.json()) as DanceReview<PrivateCaptureV2>;
    assert.equal(submittedReview.state, "awaiting_review");
    assert.equal(submittedReview.receipt.sealedAtMs, sealedAtMs);
    assert.ok(
      submittedReview.receipt.trustedSubmittedAtMs >= sealedAtMs + delayedSubmitOffsetMs,
      "expected delayed submit timestamp >= sealedAtMs + 5m",
    );
    assert.ok(
      submittedReview.receipt.trustedSubmittedAtMs < capture.expiresAtMs,
      "expected timely submit within pre-Submit capture window",
    );
    assert.equal(
      submittedReview.receipt.reviewDeadlineMs,
      sealedAtMs + REVIEW_WINDOW_MS,
      "7-day review deadline must be computed from server upload seal",
    );
    assert.notEqual(
      submittedReview.receipt.reviewDeadlineMs,
      submittedReview.receipt.trustedSubmittedAtMs + REVIEW_WINDOW_MS,
    );
    assert.equal(submittedReview.receipt.showPubliclyIfPassed, false);

    // === 2. AUTHORIZED NON-SELF OPERATOR (Controller) 390x844 NORMAL ENTRY -> BLIND QUEUE/DETAIL -> DECODED PRIVATE PLAYBACK ===
    const operatorContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
    });
    await operatorContext.addCookies([
      {
        name: opAuth.cookieName,
        value: opAuth.cookieValue,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const opPage = await operatorContext.newPage();
    attachErrorListeners(opPage);

    await opPage.goto(`${origin}/#song-${songPostId}`);
    const opDanceLink = opPage.getByRole("link", { name: "Dance", exact: true });
    await opDanceLink.waitFor({ state: "visible" });
    await opDanceLink.click();

    const openQueueBtn = opPage.locator("button[data-dance-open-queue]");
    await openQueueBtn.waitFor({ state: "visible" });

    await openQueueBtn.click();
    const reviewRecordingBtn = opPage.getByRole("button", { name: "Review recording", exact: true });
    await reviewRecordingBtn.waitFor({ state: "visible" });
    assert.ok(opPage.url().includes(`/dance/${encodeURIComponent(config.communityId)}/queue`));

    const screenshotOpQueue = join(evidenceDir, "04-operator-queue-list.png");
    await opPage.screenshot({ path: screenshotOpQueue });

    await reviewRecordingBtn.click();
    const previewRecordingBtn = opPage.getByRole("button", { name: "Preview recording", exact: true });
    await previewRecordingBtn.waitFor({ state: "visible" });
    // Verdicts are explicitly out of scope for this milestone.
    assert.equal(await opPage.getByRole("button", { name: "Pass", exact: true }).count(), 0);
    assert.equal(await opPage.getByRole("button", { name: "Not passed", exact: true }).count(), 0);

    // Verify wire payloads on BOTH operator queue and operator detail omit participant wallet, accountId, and video release choice.
    assert.ok(observedOperatorQueueRaw.length >= 1, "expected captured GET /api/dance/queue response");
    assert.ok(observedOperatorDetailRaw.length >= 1, "expected captured GET /api/dance/queue/:id response");
    const assertBlindJson = (label: string, raw: string) => {
      const lower = raw.toLowerCase();
      assert.equal(lower.includes(m2Auth.accountId.toLowerCase()), false, `${label} must omit participant accountId`);
      assert.equal(lower.includes(member2.address.toLowerCase()), false, `${label} must omit participant wallet`);
      for (const forbidden of ["learner", "accountid", "wallet", "consent", "showpubliclyifpassed", "sharevideo"]) {
        assert.equal(lower.includes(forbidden), false, `${label} must omit ${forbidden}`);
      }
    };
    assertBlindJson("GET /api/dance/queue", observedOperatorQueueRaw[0]!);
    assertBlindJson("GET /api/dance/queue/:id", observedOperatorDetailRaw[0]!);

    await previewRecordingBtn.click();
    const operatorPlayback = await pollUntil(
      "Operator decoded private <video> playback (even with Post if it passes OFF)",
      async () => {
        const state = await opPage.evaluate(async () => {
          const video = document.querySelector("video[data-dance-operator-video]") as HTMLVideoElement | null;
          if (!video) return null;
          video.muted = true;
          if (video.paused && video.getAttribute("src")) {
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
          state.videoWidth > 0 &&
          state.videoHeight > 0 &&
          state.currentTime > 0.2 &&
          state.error === null
          ? state
          : null;
      },
      25_000,
    );
    assert.equal(operatorPlayback.src, `/api/media/${privateMediaId}/playback`);
    assert.ok(operatorPlayback.scrollWidth <= operatorPlayback.innerWidth);

    const screenshotOpPlayback = join(evidenceDir, "05-operator-private-video-playing.png");
    await opPage.screenshot({ path: screenshotOpPlayback });
    await operatorContext.close();

    // === 3. ACCESS CONTROL VERIFICATION ON SUBMITTED TAKE ===
    const anonPlaybackRes = await dispatchRequest(
      new Request(`${origin}/api/media/${privateMediaId}/playback`),
    );
    assert.equal(anonPlaybackRes.status, 401);

    const unrelatedPlaybackRes = await dispatchRequest(
      new Request(`${origin}/api/media/${privateMediaId}/playback`, {
        headers: { cookie: m1Auth.cookieHeader },
      }),
    );
    assert.equal(unrelatedPlaybackRes.status, 403);

    const unrelatedQueueRes = await dispatchRequest(
      new Request(`${origin}/api/dance/queue`, {
        headers: { cookie: m1Auth.cookieHeader, "x-dance-account": m1Auth.accountId },
      }),
    );
    assert.equal(unrelatedQueueRes.status, 403);

    const unrelatedQueueDetailRes = await dispatchRequest(
      new Request(`${origin}/api/dance/queue/${capture.captureId}`, {
        headers: { cookie: m1Auth.cookieHeader, "x-dance-account": m1Auth.accountId },
      }),
    );
    assert.equal(unrelatedQueueDetailRes.status, 403);

    const unrelatedParticipantDetailRes = await dispatchRequest(
      new Request(`${origin}/api/dance/reviews/${capture.captureId}`, {
        headers: { cookie: m1Auth.cookieHeader, "x-dance-account": m1Auth.accountId },
      }),
    );
    assert.equal(unrelatedParticipantDetailRes.status, 403);

    const operatorParticipantDetailRes = await dispatchRequest(
      new Request(`${origin}/api/dance/reviews/${capture.captureId}`, {
        headers: { cookie: opAuth.cookieHeader, "x-dance-account": opAuth.accountId },
      }),
    );
    assert.equal(operatorParticipantDetailRes.status, 403);

    const publicFeed = (await (
      await dispatchRequest(new Request(`${origin}/api/media/feed`))
    ).json()) as { items: Array<{ id: string }> };
    assert.equal(
      publicFeed.items.some((item) => item.id === privateMediaId),
      false,
      "submitted private take must never appear in the public feed",
    );

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);

    const digestFile = async (p: string) =>
      createHash("sha256")
        .update(await readFile(p))
        .digest("hex");

    const receipt = {
      schema: "pirate.web2-private-submission-proof/2",
      scope:
        "local 390px prototype proof v2 from verified 1ed3ab8 + Dec 5 picker-to-guide baseline; no registered checkout, live resource, verdict, reward, or public release",
      acrWriterUsed: false,
      externalCredentialsUsed: false,
      recordedAt: new Date().toISOString(),
      viewport: reviewViewport,
      accounts: {
        operator: { accountId: opAuth.accountId, role: "controller" },
        unrelatedMember: { accountId: m1Auth.accountId, role: "member1" },
        participant: { accountId: m2Auth.accountId, role: "member2" },
      },
      song: { postId: songPostId, songKey, title: "Harbor Lights" },
      routine: { mediaId: routineMediaId, referenceId: expectedReferenceId },
      participantSubmission: {
        captureId: capture.captureId,
        mediaId: privateMediaId,
        switchLabel: "Post if it passes",
        defaultSwitchChecked: false,
        toggledOffBeforeSubmit: true,
        submittedShowPubliclyIfPassed: submittedReview.receipt.showPubliclyIfPassed,
        sealedAtMs,
        captureExpiresAtMs: capture.expiresAtMs,
        delayedSubmitOffsetMs,
        trustedSubmittedAtMs: submittedReview.receipt.trustedSubmittedAtMs,
        submittedWithinPreSubmitWindow:
          submittedReview.receipt.trustedSubmittedAtMs < capture.expiresAtMs,
        reviewDeadlineMs: submittedReview.receipt.reviewDeadlineMs,
        deadlineAnchoredToSeal:
          submittedReview.receipt.reviewDeadlineMs === sealedAtMs + REVIEW_WINDOW_MS,
        postSubmitClockPastCaptureExpiry: serverNow() > capture.expiresAtMs,
        state: submittedReview.state,
      },
      operatorQueueAndPlayback: {
        normalEntryToQueueRoute: `/dance/${encodeURIComponent(config.communityId)}/queue`,
        queueApiVersion: (JSON.parse(observedOperatorQueueRaw[0]!) as { version: string }).version,
        detailApiVersion: (JSON.parse(observedOperatorDetailRaw[0]!) as { version: string }).version,
        queueJsonKeys: Object.keys((JSON.parse(observedOperatorQueueRaw[0]!) as { items: Record<string, unknown>[] }).items[0]!),
        detailJsonKeys: Object.keys(JSON.parse(observedOperatorDetailRaw[0]!) as Record<string, unknown>),
        omitsWalletAccountAndVideoChoiceOnWire: true,
        verdictButtonsAbsent: true,
        playbackWithPublicOff: operatorPlayback,
      },
      accessControls: {
        signedOutPlaybackStatus: anonPlaybackRes.status,
        unrelatedMemberPlaybackStatus: unrelatedPlaybackRes.status,
        unrelatedMemberQueueStatus: unrelatedQueueRes.status,
        unrelatedMemberQueueDetailStatus: unrelatedQueueDetailRes.status,
        unrelatedMemberParticipantDetailStatus: unrelatedParticipantDetailRes.status,
        operatorParticipantDetailStatus: operatorParticipantDetailRes.status,
        excludedFromPublicFeed: true,
      },
      ffmpegRenderInvocations: ffmpegRenderCount,
      pageErrors,
      cspViolations,
      screenshots: {
        participantReviewDefaultOn: {
          path: screenshotReviewOn,
          sha256: await digestFile(screenshotReviewOn),
        },
        participantReviewToggledOff: {
          path: screenshotReviewOff,
          sha256: await digestFile(screenshotReviewOff),
        },
        participantSubmittedWaiting: {
          path: screenshotSubmitted,
          sha256: await digestFile(screenshotSubmitted),
        },
        operatorQueueList: {
          path: screenshotOpQueue,
          sha256: await digestFile(screenshotOpQueue),
        },
        operatorPrivateVideoPlaying: {
          path: screenshotOpPlayback,
          sha256: await digestFile(screenshotOpPlayback),
        },
      },
    };
    await writeFile(
      join(evidenceDir, "private-submission-receipt-v2.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
  },
);
