import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { ensureRfc1918Peer } from "./fixtures/rfc1918-peer.ts";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { build as esbuild } from "esbuild";
import { Miniflare } from "miniflare";
import {
  createWalletClient,
  encodeFunctionData,
  http,
  sha256,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  renderFullNativeConfig,
  type NativeGraph,
} from "../deploy/linux/full-native-config.ts";
import {
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
} from "../packages/community/post-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
} from "../packages/community/web2-native-business-binding.ts";
import { digest } from "../packages/protocol/index.ts";
import {
  makeStudyTranscriber,
  STUDY_SPEECH_ENDPOINT,
  StudySpeechError,
} from "../packages/study/speech-transcriber.ts";
import { studySong } from "../packages/study/lesson.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import type { ChatActor } from "../packages/telegram/contracts.ts";
import {
  TelegramDeliveryError,
  type TelegramDeliveryPort,
  type TelegramNativeMessage,
} from "../packages/telegram/messages.ts";
import {
  publicReferenceAudioKey,
  telegramReferenceAudioPort,
} from "../services/public-reference-audio.ts";
import { CommunitySpeechAdmission } from "../services/study-speech-admission.ts";
import { telegramApi } from "../services/telegram-api.ts";
import {
  pinnedTelegramReferenceCommand,
  telegramReferenceReadiness,
  telegramWebhookRegistrationAfterReferenceReadiness,
} from "../services/telegram-reference-readiness.ts";
import {
  selectedTelegramReferenceAudio,
  selectedTelegramStudyPost,
  telegramSelectedPostCatalog,
  verifiedTelegramReferenceAudio,
} from "../services/telegram-selected-post-catalog.ts";
import { telegramSelectedPostMount } from "../services/telegram-selected-post-mount.ts";
import { telegramSignupFreeMount } from "../services/telegram-signup-free-mount.ts";
import type { TelegramVoiceFiles } from "../services/telegram-speech.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { journalFixture } from "./telegram-fixture.ts";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const WORKSPACE_ROOT = process.cwd();

const WEBHOOK_SECRET = "S".repeat(48);
const BOT_ID = "9121969577";
const BOT_TOKEN = `${BOT_ID}:${"T".repeat(35)}`;

const TWELVE_STUDY_LINES = [
  "Morning light crosses the harbor wall",
  "Steady rhythm carries the simple tune",
  "Listen closely to every clear word",
  "Repeat the melody with calm breath",
  "Silver waves roll past the stone pier",
  "Quiet streets wake before the rain",
  "Open windows welcome the cool breeze",
  "Footsteps echo down the narrow lane",
  "Lanterns glow beside the market gate",
  "Warm strings answer the distant drum",
  "Fresh clouds drift over the northern hill",
  "Evening bells close the busy square",
].join("\n");

function shaHex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeOggBytes(label: string): Uint8Array<ArrayBuffer> {
  const payload = Buffer.from(`OggS\x00\x02${label.padEnd(64, ".")}`, "utf8");
  const out = new Uint8Array(new ArrayBuffer(payload.length));
  out.set(payload);
  return out;
}

function makeAlarmStorage(path = ":memory:") {
  const j = journalFixture(path);
  let alarmAt: number | null = null;
  const alarmMethods = {
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(at: number | Date) {
      alarmAt = typeof at === "number" ? at : at.getTime();
    },
    async deleteAlarm() {
      alarmAt = null;
    },
  };
  return {
    ...j,
    storage: {
      ...j.storage,
      ...alarmMethods,
      async transaction<T>(
        closure: (txn: typeof alarmMethods) => Promise<T>,
      ): Promise<T> {
        return closure(alarmMethods);
      },
    } as unknown as Parameters<typeof telegramSignupFreeMount>[0]["storage"],
    getAlarmAt: () => alarmAt,
  };
}

async function reservePort(host = "127.0.0.1"): Promise<number> {
  const srv = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.serverName,
        ca: input.ca,
        method: input.method ?? "GET",
        path: input.path,
        headers: {
          host: input.host,
          ...(input.headers ?? {}),
        },
        timeout: 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_call_timeout")));
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

function unixPost(
  socketPath: string,
  path: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method: "POST", timeout: 20_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("unix_post_timeout")));
    req.end();
  });
}

async function waitForUnixPost(
  socketPath: string,
  path: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await unixPost(socketPath, path);
      if (res.status === 200) return res;
      lastError = new Error(`unix_status_${res.status}:${res.body}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw lastError instanceof Error ? lastError : new Error("unix_socket_timeout");
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  label = "condition",
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout_waiting_for_${label}`);
}

async function findFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await findFilesRecursive(full)));
    else out.push(full);
  }
  return out;
}

test("bot scope is strictly enforced across webhook acceptance, queue draining, SQLite custody, rotation replay, API delivery, and selected-post catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "telegram.sqlite");
  const communityA = ("0x" + "1".repeat(64)) as Hex;
  const communityB = ("0x" + "2".repeat(64)) as Hex;
  const origin = "https://scope-community.example";
  const postId = ("0x" + "3".repeat(64)) as Hex;
  const postsContract = ("0x" + "4".repeat(40)) as Address;
  const lyrics = createLyrics(
    { chainId: 6343, postsContract, communityId: communityA, postId },
    TWELVE_STUDY_LINES,
    "en",
  );
  const parsedLines = studySourceLines(lyrics).lines.map((entry) => entry.line);
  const song = studySong({
    chainId: 6343,
    communityId: communityA,
    postsContract,
    postId,
    lyricRevision: lyrics.revision,
  });
  const songKey = digest(song);
  const sent: Array<{ actor: ChatActor; message: TelegramNativeMessage }> = [];
  let speechCalls = 0;

  const makeDelivery = (): TelegramDeliveryPort & TelegramVoiceFiles => ({
    async send(who, message) {
      sent.push({ actor: who, message });
      return { messageId: 100 + sent.length };
    },
    async read() {
      return new Request("https://telegram-audio.invalid/answer", {
        method: "PUT",
        headers: {
          "content-type": "audio/ogg",
          "x-study-duration-ms": "2000",
        },
        body: makeOggBytes("voice-1"),
      });
    },
  });

  const makeCatalog = () => ({
    async list() {
      return {
        songs: [
          {
            key: songKey,
            title: "Scope Test Song",
            song,
            publicAudio: {
              url: `${origin}/api/public/posts/${postId}/audio`,
              sha256: ("0x" + "5".repeat(64)) as Hex,
              byteLength: 1024,
              filename: "scope.mp3",
            },
            offers: { state: "unavailable" as const },
            streak: null,
            resumable: false,
          },
        ],
        drawAt: null,
      };
    },
    async song() {
      return (await this.list()).songs[0]!;
    },
    async lines() {
      return parsedLines;
    },
    async referenceAudio() {
      return null;
    },
  });

  const s1 = makeAlarmStorage(dbPath);
  const admission1 = new CommunitySpeechAdmission(s1.storage, {
    communityId: communityA,
    keyGeneration: "scope-v1",
    dailyUnits: 61,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 60,
  });
  const mount1 = telegramSignupFreeMount({
    storage: s1.storage,
    registration: {
      communityId: communityA,
      botId: BOT_ID,
      generation: 1,
      enabled: true,
    },
    origin,
    webhookOrigin: origin,
    webhookSecret: WEBHOOK_SECRET,
    catalog: makeCatalog(),
    speech: {
      admission: admission1,
      keyGeneration: "scope-v1",
      transcriber: {
        providerRetention: "stored",
        async transcribe() {
          speechCalls++;
          return { text: parsedLines[0]!.text, language: "en" };
        },
      },
    },
    trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
    files: makeDelivery(),
    delivery: makeDelivery(),
  });

  // Wrong webhook origin -> 404.
  const wrongOrigin = await mount1.fetch(
    new Request("https://wrong-host.example/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({ update_id: 1 }),
    }),
  );
  assert.equal(wrongOrigin.status, 404);

  // Wrong secret -> 403.
  const wrongSecret = await mount1.fetch(
    new Request(`${origin}/api/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "wrong-secret",
      },
      body: JSON.stringify({ update_id: 1 }),
    }),
  );
  assert.equal(wrongSecret.status, 403);

  // Immutable parse rejection (group chat) -> HTTP 200 { ok: true, ignored } so Telegram queue drains.
  const groupUpdate = await mount1.fetch(
    new Request(`${origin}/api/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 2,
        message: {
          message_id: 20,
          date: 1796600000,
          chat: { id: -999, type: "group" },
          from: { id: 7001, is_bot: false },
          text: "/start",
        },
      }),
    }),
  );
  assert.equal(groupUpdate.status, 200);
  const groupBody = (await groupUpdate.json()) as {
    ok: boolean;
    ignored?: string;
  };
  assert.equal(groupBody.ok, true);
  assert.ok(groupBody.ignored);
  assert.equal(sent.length, 0);

  // Valid /start queued under generation 1 (do NOT tick yet!).
  const startRes = await mount1.fetch(
    new Request(`${origin}/api/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 3,
        message: {
          message_id: 21,
          date: 1796600001,
          chat: { id: 7001, type: "private" },
          from: { id: 7001, is_bot: false },
          text: "/start",
        },
      }),
    }),
  );
  assert.equal(startRes.status, 200);
  s1.close();

  // Single-community SQLite custody: opening the same DB under communityB fails closed.
  const sWrongComm = makeAlarmStorage(dbPath);
  assert.throws(
    () =>
      telegramSignupFreeMount({
        storage: sWrongComm.storage,
        registration: {
          communityId: communityB,
          botId: BOT_ID,
          generation: 1,
          enabled: true,
        },
        origin,
        webhookSecret: WEBHOOK_SECRET,
        catalog: makeCatalog(),
        speech: {
          admission: admission1,
          keyGeneration: "scope-v1",
          transcriber: {
            providerRetention: "stored",
            async transcribe() {
              return { text: "", language: "en" };
            },
          },
        },
        trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
        files: makeDelivery(),
        delivery: makeDelivery(),
      }),
    /telegram_wrong_community/,
  );
  sWrongComm.close();

  // Changing botId without bumping generation fails closed.
  const sSameGenOtherBot = makeAlarmStorage(dbPath);
  assert.throws(
    () =>
      telegramSignupFreeMount({
        storage: sSameGenOtherBot.storage,
        registration: {
          communityId: communityA,
          botId: "9999999999",
          generation: 1,
          enabled: true,
        },
        origin,
        webhookSecret: WEBHOOK_SECRET,
        catalog: makeCatalog(),
        speech: {
          admission: new CommunitySpeechAdmission(sSameGenOtherBot.storage, {
            communityId: communityA,
            keyGeneration: "scope-v1",
            dailyUnits: 61,
            websiteStudyReservedUnits: 1,
            telegramTrialUnits: 60,
          }),
          keyGeneration: "scope-v1",
          transcriber: {
            providerRetention: "stored",
            async transcribe() {
              return { text: "", language: "en" };
            },
          },
        },
        trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
        files: makeDelivery(),
        delivery: makeDelivery(),
      }),
    /telegram_bot_change_requires_generation/,
  );
  sSameGenOtherBot.close();

  // Rotate bot to generation 2 on the same DB: queued gen-1 update must NEVER execute or deliver!
  const sGen2 = makeAlarmStorage(dbPath);
  const mount2 = telegramSignupFreeMount({
    storage: sGen2.storage,
    registration: {
      communityId: communityA,
      botId: "9999999999",
      generation: 2,
      enabled: true,
    },
    origin,
    webhookSecret: WEBHOOK_SECRET,
    catalog: makeCatalog(),
    speech: {
      admission: new CommunitySpeechAdmission(sGen2.storage, {
        communityId: communityA,
        keyGeneration: "scope-v1",
        dailyUnits: 61,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 60,
      }),
      keyGeneration: "scope-v1",
      transcriber: {
        providerRetention: "stored",
        async transcribe() {
          speechCalls++;
          return { text: parsedLines[0]!.text, language: "en" };
        },
      },
    },
    trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
    files: makeDelivery(),
    delivery: makeDelivery(),
  });
  await mount2.alarm();
  assert.equal(
    sent.length,
    0,
    "stale generation-1 update must not deliver under generation-2 bot",
  );
  assert.equal(speechCalls, 0);
  sGen2.close();

  // Re-opening stale generation 1 after generation 2 fails closed with telegram_generation_stale.
  const sStale = makeAlarmStorage(dbPath);
  assert.throws(
    () =>
      telegramSignupFreeMount({
        storage: sStale.storage,
        registration: {
          communityId: communityA,
          botId: BOT_ID,
          generation: 1,
          enabled: true,
        },
        origin,
        webhookSecret: WEBHOOK_SECRET,
        catalog: makeCatalog(),
        speech: {
          admission: new CommunitySpeechAdmission(sStale.storage, {
            communityId: communityA,
            keyGeneration: "scope-v1",
            dailyUnits: 61,
            websiteStudyReservedUnits: 1,
            telegramTrialUnits: 60,
          }),
          keyGeneration: "scope-v1",
          transcriber: {
            providerRetention: "stored",
            async transcribe() {
              return { text: "", language: "en" };
            },
          },
        },
        trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
        files: makeDelivery(),
        delivery: makeDelivery(),
      }),
    /telegram_generation_stale/,
  );
  sStale.close();

  // telegramApi enforces exact bot scope (botId + generation + communityId) before outbound send.
  const scopedApi = telegramApi(
    {
      botId: BOT_ID,
      botToken: BOT_TOKEN,
      communityOrigin: origin,
      scope: { communityId: communityA, botId: BOT_ID, generation: 2 },
    },
    async () => {
      throw new Error("should_not_call_transport");
    },
  );
  await assert.rejects(
    () =>
      scopedApi.send(
        {
          communityId: communityA,
          botId: BOT_ID,
          generation: 1,
          chatId: "7001",
          userId: "7001",
        },
        { kind: "text", text: "stale" },
      ),
    /telegram_wrong_bot/,
  );
});

test("selected-post catalog, reference-audio readiness, and speech admission policy widening enforce fail-closed invariants", async (t) => {
  const origin = "https://catalog-community.example";
  const communityId = ("0x" + "a".repeat(64)) as Hex;
  const postsContract = ("0x" + "b".repeat(40)) as Address;
  const postId = ("0x" + "c".repeat(64)) as Hex;
  const txHash = ("0x" + "d".repeat(64)) as Hex;
  const lyrics = createLyrics(
    { chainId: 6343, postsContract, communityId, postId },
    TWELVE_STUDY_LINES,
    "en",
  );
  const lyricsBytes = new TextEncoder().encode(canonical(lyrics));
  const lyricsPin = await preparePin(lyricsBytes, "application/json");
  const audioBytes = new Uint8Array(4096).fill(0x55);
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  const post = validatePost({
    schema: "pirate.community-post/4",
    chainId: 6343,
    communityId,
    postsContract,
    postId,
    authorId: ("0x" + "e".repeat(64)) as Hex,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1796600000,
    title: "Catalog Pin Song",
    language: "en",
    rating: "general",
    media: [
      {
        role: "audio",
        uri: audioPin.uri,
        sha256: audioPin.sha256,
        byteLength: audioBytes.byteLength,
        mediaType: "audio/mpeg",
      },
      {
        role: "lyrics",
        uri: lyricsPin.uri,
        sha256: lyricsPin.sha256,
        byteLength: lyricsBytes.byteLength,
        mediaType: "application/json",
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish",
      rating: "general",
      coverDisplayed: false,
      evidenceSha256: hashText("catalog-pin-ev") as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
    registration: ABSENT_REGISTRATION,
    terms: { revision: 1, allowsDerivatives: false },
    recognition: {
      namespace: hashText("catalog-pin-ns") as Hex,
      profileSha256: hashText("catalog-pin-prof") as Hex,
      intentSha256: hashText("catalog-pin-intent") as Hex,
      reservationId: hashText("catalog-pin-res") as Hex,
      recordingId: hashText("catalog-pin-rec") as Hex,
    },
  });
  const selection = {
    schema: "pirate.telegram-public-study-post/1",
    origin,
    chainId: 6343,
    communityId,
    postsContract,
    postId,
    transactionHash: txHash,
    manifestSha256: hashJson(post),
    audioSha256: audioPin.sha256,
    lyricsSha256: lyricsPin.sha256,
    lyricRevision: lyrics.revision,
  };
  const parsedSelection = selectedTelegramStudyPost(selection);
  const parsedLines = studySourceLines(lyrics).lines.map((entry) => entry.line);

  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-08-06",
    r2Buckets: ["MEDIA"],
  });
  t.after(() => mf.dispose());
  const bucket = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
  const clipMap = new Map<string, Uint8Array<ArrayBuffer>>();
  const referenceSelection = {
    schema: "pirate.telegram-reference-audio-selection/1",
    chainId: 6343,
    communityId,
    postsContract,
    postId,
    lyricRevision: lyrics.revision,
    clips: await Promise.all(
      parsedLines.map(async (line, idx) => {
        const bytes = makeOggBytes(`ref-line-${idx}`);
        clipMap.set(line.lineId, bytes);
        await bucket.put(publicReferenceAudioKey(line), bytes, {
          customMetadata: {
            communityid: line.communityId,
            postid: line.postId,
            lineid: line.lineId,
            lineversion: String(line.lineVersion),
            lyricrevision: String(line.lyricRevision),
          },
        });
        return {
          lineId: line.lineId,
          lineVersion: line.lineVersion,
          sha256: sha256(bytes),
          byteLength: bytes.byteLength,
        };
      }),
    ),
  };
  selectedTelegramReferenceAudio(referenceSelection, parsedSelection);
  // Pack independently pinned clips without writing to the running bucket.
  // Reject changed bytes, wrong revisions, mixed-up ordering and reuse of output.
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(
    path.join((await import("node:os")).tmpdir(), "clips-"),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = (name: string, bytes: string | Uint8Array) =>
    fs.writeFile(path.join(dir, name), bytes, { mode: 0o600 });
  await write("post.json", JSON.stringify(selection));
  await write("pins.json", JSON.stringify(referenceSelection));
  for (const [id, bytes] of clipMap) await write(id + ".ogg", bytes);
  const { packTelegramReferences } = await import(
    "../deploy/linux/pack-telegram-references.ts"
  );
  const { telegramReferenceBundle } = await import(
    "../services/public-reference-audio.ts"
  );
  const first = parsedLines[0]!;
  await write(first.lineId + ".ogg", makeOggBytes("changed"));
  await assert.rejects(
    packTelegramReferences(dir),
    /telegram_reference_bundle_invalid/,
  );
  await assert.rejects(fs.stat(path.join(dir, "reference.json")), {
    code: "ENOENT",
  });
  await write(first.lineId + ".ogg", clipMap.get(first.lineId)!);
  await packTelegramReferences(dir);
  await assert.rejects(packTelegramReferences(dir), { code: "EEXIST" });
  const packed = JSON.parse(
    await fs.readFile(path.join(dir, "reference.json"), "utf8"),
  );
  const source = telegramReferenceBundle(packed, parsedSelection)!;
  for (const line of parsedLines) {
    assert.deepEqual(source.read(line)?.bytes, clipMap.get(line.lineId));
    assert.equal(
      source.read({ ...line, lineVersion: line.lineVersion + 1 }),
      null,
    );
    assert.equal(
      source.read({ ...line, lyricRevision: line.lyricRevision + 1 }),
      null,
    );
  }
  assert.throws(() =>
    telegramReferenceBundle(
      { ...packed, manifestSha256: txHash },
      parsedSelection,
    ),
  );
  assert.throws(() =>
    telegramReferenceBundle(
      { ...packed, audio: [...packed.audio].reverse() },
      parsedSelection,
    ),
  );
  assert.throws(() =>
    telegramReferenceBundle({ ...packed, audio: [] }, parsedSelection),
  );
  assert.equal(
    telegramReferenceBundle(referenceSelection, parsedSelection),
    null,
  );

  const readSite = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === `/api/public/posts/${postId}/proof`) {
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: txHash,
        post,
      });
    }
    return new Response("not_found", { status: 404 });
  };
  const readIpfs = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === `/ipfs/${lyricsPin.uri.slice("ipfs://".length)}`) {
      return new Response(lyricsBytes, {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not_found", { status: 404 });
  };

  // Selected-post catalog enforces bot scope when bound.
  const catalog = telegramSelectedPostCatalog({
    selection,
    scope: { communityId, botId: BOT_ID, generation: 1 },
    readSite,
    readIpfs,
    referenceAudio: verifiedTelegramReferenceAudio(
      referenceSelection,
      parsedSelection,
      telegramReferenceAudioPort({ bucket, origin }),
    ),
  });
  const goodActor: ChatActor = {
    communityId,
    botId: BOT_ID,
    generation: 1,
    chatId: "8001",
    userId: "8001",
  };
  const wrongBotActor: ChatActor = { ...goodActor, botId: "12345" };
  const list = await catalog.list(goodActor, null);
  assert.equal(list.songs.length, 1);
  assert.equal(list.songs[0]!.title, "Catalog Pin Song");
  await assert.rejects(
    () => catalog.list(wrongBotActor, null),
    /telegram_wrong_bot/,
  );

  // Readiness check: incomplete pair fails closed; bare text-only passes; full 12-clip reference mode passes and gates registration.
  const publicAudio = {
    async readPublicAudio(audio: {
      url: string;
      sha256: string;
      byteLength: number;
    }) {
      const lineId = audio.url.split("/").at(-1)!;
      const clip = clipMap.get(lineId);
      assert(clip);
      return clip;
    },
  };
  await assert.rejects(
    () =>
      telegramReferenceReadiness({
        selection,
        reference: referenceSelection,
        publicAudio,
        readSite,
        readIpfs,
      }),
    /telegram_reference_binding_incomplete/,
  );
  const bare = await telegramReferenceReadiness({
    selection,
    publicAudio,
    readSite,
    readIpfs,
  });
  assert.equal(bare.mode, "text-only");
  assert.equal(bare.ready, true);

  let registrarCalls = 0;
  const regResult = await telegramWebhookRegistrationAfterReferenceReadiness({
    selection,
    reference: referenceSelection,
    bucket,
    publicAudio,
    readSite,
    readIpfs,
    registrar: async () => {
      registrarCalls++;
    },
  });
  assert.equal(regResult.readiness.mode, "reference");
  assert.equal(regResult.readiness.ready, true);
  assert.equal(regResult.readiness.checked, parsedLines.length);
  assert.equal(regResult.registered, true);
  assert.equal(registrarCalls, 1);

  const cmd = pinnedTelegramReferenceCommand(
    {
      schema: "pirate.telegram-reference-readback/1",
      operation: "readback",
      selectedPost: selection,
      referenceAudio: referenceSelection,
    },
    selection,
    referenceSelection,
  );
  assert.equal(cmd.operation, "readback");

  // Speech admission policy widening carries charged reservations across {1,1,0} -> {6,1,5} -> {61,1,60} and rejects arbitrary caps.
  const s = makeAlarmStorage();
  const basePolicy = { communityId, keyGeneration: "k1" };
  new CommunitySpeechAdmission(s.storage, {
    ...basePolicy,
    dailyUnits: 1,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
  });
  const adm6 = new CommunitySpeechAdmission(s.storage, {
    ...basePolicy,
    dailyUnits: 6,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 5,
  });
  const res1 = adm6.reserve({
    communityId,
    keyGeneration: "k1",
    channel: "telegram-trial",
    requestId: "req-1",
    payloadDigest: ("0x" + "1".repeat(64)) as Hex,
    units: 1,
  });
  assert.equal(res1.state, "reserved");
  const adm61 = new CommunitySpeechAdmission(s.storage, {
    ...basePolicy,
    dailyUnits: 61,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 60,
  });
  const resReplay = adm61.reserve({
    communityId,
    keyGeneration: "k1",
    channel: "telegram-trial",
    requestId: "req-1",
    payloadDigest: ("0x" + "1".repeat(64)) as Hex,
    units: 1,
  });
  assert.equal(resReplay.state, "reserved");
  assert.throws(
    () =>
      new CommunitySpeechAdmission(s.storage, {
        ...basePolicy,
        dailyUnits: 99,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 98,
      }),
    /speech_admission_policy_changed/,
  );
  s.close();

  // Verify telegramSelectedPostMount wires webhookOrigin + bot scope cleanly.
  const sm = makeAlarmStorage();
  const selectedMount = telegramSelectedPostMount({
    storage: sm.storage,
    selection,
    webhookOrigin: "https://webhook-host.example",
    webhookSecret: WEBHOOK_SECRET,
    registration: { communityId, botId: BOT_ID, generation: 1, enabled: true },
    readSite,
    readIpfs,
    speech: {
      admission: new CommunitySpeechAdmission(sm.storage, {
        communityId,
        keyGeneration: "k1",
        dailyUnits: 61,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 60,
      }),
      keyGeneration: "k1",
      transcriber: {
        providerRetention: "stored",
        async transcribe() {
          return { text: parsedLines[0]!.text, language: "en" };
        },
      },
    },
    trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
    files: {
      async read() {
        throw new Error("unused");
      },
    },
    delivery: {
      async send() {
        return { messageId: 1 };
      },
    },
  });
  assert.equal(
    (
      await selectedMount.fetch(
        new Request("https://wrong.example/api/telegram/webhook", {
          method: "POST",
        }),
      )
    ).status,
    404,
  );
  sm.close();
});

function makeRegressionFixture(
  communityId: Hex,
  origin: string,
) {
  const postId = ("0x" + "8".repeat(64)) as Hex;
  const postsContract = ("0x" + "9".repeat(40)) as Address;
  const lyrics = createLyrics(
    { chainId: 6343, postsContract, communityId, postId },
    TWELVE_STUDY_LINES,
    "en",
  );
  const parsedLines = studySourceLines(lyrics).lines.map((e) => e.line);
  const song = studySong({
    chainId: 6343,
    communityId,
    postsContract,
    postId,
    lyricRevision: lyrics.revision,
  });
  const songKey = digest(song);
  const makeCatalog = () => ({
    async list() {
      return {
        songs: [
          {
            key: songKey,
            title: "Regression Song",
            song,
            publicAudio: {
              url: `${origin}/api/public/posts/${postId}/audio`,
              sha256: ("0x" + "6".repeat(64)) as Hex,
              byteLength: 1024,
              filename: "reg.mp3",
            },
            offers: { state: "unavailable" as const },
            streak: null,
            resumable: false,
          },
        ],
        drawAt: null,
      };
    },
    async song() {
      return (await this.list()).songs[0]!;
    },
    async lines() {
      return parsedLines;
    },
    async referenceAudio() {
      return null;
    },
  });
  return { parsedLines, makeCatalog };
}

test("defect 1 regression: HTTP 502 uncertain speech with makeStudyTranscriber settles cleanly, clears job-ready:, and lets the learner record again", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-d1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "telegram.sqlite");
  const communityId = ("0x" + "7".repeat(64)) as Hex;
  const origin = "https://d1-community.example";
  const { makeCatalog } = makeRegressionFixture(communityId, origin);

  let speechStatus = 502;
  let speechCalls = 0;
  let speechText = "";
  let failResolveOnce = true;
  const sent: Array<{ actor: ChatActor; message: TelegramNativeMessage; messageId: number }> = [];
  const clock = 1_796_600_000_000;
  const delivery: TelegramDeliveryPort & TelegramVoiceFiles = {
    async send(who, message) {
      const messageId = 300 + sent.length + 1;
      sent.push({ actor: who, message, messageId });
      return { messageId };
    },
    async read(_actor, voice) {
      return new Request("https://telegram-audio.invalid/answer", {
        method: "PUT",
        headers: {
          "content-type": "audio/ogg",
          "x-study-duration-ms": String(voice.durationMs),
        },
        body: makeOggBytes(voice.fileId),
      });
    },
  };

  const s1 = makeAlarmStorage(dbPath);
  t.after(() => s1.close());
  const rawAdmission = new CommunitySpeechAdmission(
    s1.storage,
    {
      communityId,
      keyGeneration: "reg-v1",
      dailyUnits: 61,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 60,
    },
    () => clock,
  );
  // Also simulate a lost reply on the first resolve("unknown") call to prove idempotent settlement!
  const admission = {
    reserve: (input: Parameters<typeof rawAdmission.reserve>[0]) =>
      rawAdmission.reserve(input),
    dispatch: (id: string) => rawAdmission.dispatch(id),
    get: (id: string) => rawAdmission.get(id),
    resolve(id: string, state: "succeeded" | "refused" | "unknown", evidenceDigest: string) {
      const row = rawAdmission.resolve(id, state, evidenceDigest);
      if (state === "unknown" && failResolveOnce) {
        failResolveOnce = false;
        throw new Error("fixture_lost_unknown_resolve_reply");
      }
      return row;
    },
  };
  const transcriber = makeStudyTranscriber(
    "fixture-speech-key",
    async () => {
      speechCalls++;
      if (speechStatus !== 200) {
        return new Response("bad gateway", { status: speechStatus });
      }
      return new Response(
        JSON.stringify({ text: speechText, language_code: "en" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    20_000,
    "https://speech.fixture.test/v1/speech-to-text",
  );
  const mount1 = telegramSignupFreeMount({
    storage: s1.storage,
    registration: { communityId, botId: BOT_ID, generation: 1, enabled: true },
    origin,
    webhookOrigin: origin,
    webhookSecret: WEBHOOK_SECRET,
    catalog: makeCatalog(),
    speech: { admission, keyGeneration: "reg-v1", transcriber },
    trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
    files: delivery,
    delivery,
    now: () => clock,
  });
  const post = (payload: unknown) =>
    mount1.fetch(
      new Request(`${origin}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(payload),
      }),
    );

  assert.equal(
    (
      await post({
        update_id: 4001,
        message: {
          message_id: 1,
          date: 1796600001,
          chat: { id: 6001, type: "private" },
          from: { id: 6001, is_bot: false },
          text: "/start",
        },
      })
    ).status,
    200,
  );
  await mount1.alarm();
  const picker = sent.find((e) => e.actor.chatId === "6001" && e.message.kind === "text")!;
  assert.equal(picker.message.kind, "text");
  const pickToken = picker.message.buttons![0]![0]!.data!;
  assert.equal(
    (
      await post({
        update_id: 4002,
        callback_query: {
          id: "cb-4002",
          from: { id: 6001, is_bot: false },
          data: pickToken,
          message: {
            message_id: picker.messageId,
            date: 1796600002,
            chat: { id: 6001, type: "private" },
            from: { id: Number(BOT_ID), is_bot: true },
          },
        },
      })
    ).status,
    200,
  );
  await mount1.alarm();
  const prompt1 = sent.findLast(
    (e) =>
      e.actor.chatId === "6001" &&
      e.message.kind === "text" &&
      e.message.text.startsWith("Say it back with a voice message:"),
  )!;
  assert.equal(prompt1.message.kind, "text");
  const expectedLine = prompt1.message.text.split("\n")[1]!;

  assert.equal(
    (
      await post({
        update_id: 4003,
        message: {
          message_id: 2,
          date: 1796600003,
          chat: { id: 6001, type: "private" },
          from: { id: 6001, is_bot: false },
          reply_to_message: {
            message_id: prompt1.messageId,
            from: { id: Number(BOT_ID), is_bot: true },
          },
          voice: {
            file_id: "voice-502",
            file_unique_id: "uniq-502",
            duration: 2,
            mime_type: "audio/ogg",
            file_size: 128,
          },
        },
      })
    ).status,
    200,
  );
  await mount1.alarm();
  await mount1.alarm();
  await mount1.alarm();
  assert.equal(speechCalls, 1);
  assert.equal(
    s1.store.entries("job-ready:").length,
    0,
    "HTTP 502 speech failure must settle and clear job-ready: instead of deadlocking",
  );
  assert.ok(
    sent.some(
      (e) =>
        e.actor.chatId === "6001" &&
        e.message.kind === "text" &&
        e.message.text ===
          "I couldn’t confirm that grade. Please record the line again.",
    ),
    "expected unconfirmed-grade message after HTTP 502",
  );
  const jobRows = s1.store.entries<{ id: string; state: string }>("speech-job:");
  assert.equal(jobRows.length, 1);
  assert.equal(jobRows[0]!.value.state, "applied");
  assert.equal(
    rawAdmission.get(`telegram:${jobRows[0]!.value.id}:0`)?.state,
    "unknown",
  );
  assert.deepEqual(
    s1.store.entries<number>("trial-quota:").map((row) => row.value),
    [0],
    "a try without a grade costs the member no daily unit",
  );

  // Learner can record again and pass!
  speechStatus = 200;
  speechText = expectedLine;
  const retryPrompt = sent.findLast(
    (e) =>
      e.actor.chatId === "6001" &&
      e.message.kind === "text" &&
      e.message.text.startsWith("Say it back with a voice message:"),
  )!;
  assert.equal(
    (
      await post({
        update_id: 4004,
        message: {
          message_id: 3,
          date: 1796600004,
          chat: { id: 6001, type: "private" },
          from: { id: 6001, is_bot: false },
          reply_to_message: {
            message_id: retryPrompt.messageId,
            from: { id: Number(BOT_ID), is_bot: true },
          },
          voice: {
            file_id: "voice-ok-after-502",
            file_unique_id: "uniq-ok-after-502",
            duration: 2,
            mime_type: "audio/ogg",
            file_size: 128,
          },
        },
      })
    ).status,
    200,
  );
  await mount1.alarm();
  await mount1.alarm();
  assert.equal(speechCalls, 2);
  assert.ok(
    sent.some(
      (e) =>
        e.actor.chatId === "6001" &&
        e.message.kind === "text" &&
        e.message.text === "Correct",
    ),
    "learner should be able to record again and pass after unconfirmed 502",
  );
});

test("defect 2 regression: same-botId generation rotation preserves update_id deduplication across command, callback, and voice updates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-d2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "telegram.sqlite");
  const communityId = ("0x" + "7".repeat(64)) as Hex;
  const origin = "https://d2-community.example";
  const { parsedLines, makeCatalog } = makeRegressionFixture(communityId, origin);

  let speechCalls = 0;
  const sent: Array<{ actor: ChatActor; message: TelegramNativeMessage; messageId: number }> = [];
  const clock = 1_796_600_000_000;
  const delivery: TelegramDeliveryPort & TelegramVoiceFiles = {
    async send(who, message) {
      const messageId = 300 + sent.length + 1;
      sent.push({ actor: who, message, messageId });
      return { messageId };
    },
    async read(_actor, voice) {
      return new Request("https://telegram-audio.invalid/answer", {
        method: "PUT",
        headers: {
          "content-type": "audio/ogg",
          "x-study-duration-ms": String(voice.durationMs),
        },
        body: makeOggBytes(voice.fileId),
      });
    },
  };
  const transcriber = makeStudyTranscriber(
    "fixture-speech-key",
    async () => {
      speechCalls++;
      return new Response(
        JSON.stringify({ text: parsedLines[0]!.text, language_code: "en" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    20_000,
    "https://speech.fixture.test/v1/speech-to-text",
  );
  const openMount = (
    storage: ReturnType<typeof makeAlarmStorage>,
    generation: number,
    secret: string,
  ) =>
    telegramSignupFreeMount({
      storage: storage.storage,
      registration: { communityId, botId: BOT_ID, generation, enabled: true },
      origin,
      webhookOrigin: origin,
      webhookSecret: secret,
      catalog: makeCatalog(),
      speech: {
        admission: new CommunitySpeechAdmission(
          storage.storage,
          {
            communityId,
            keyGeneration: "reg-v1",
            dailyUnits: 61,
            websiteStudyReservedUnits: 1,
            telegramTrialUnits: 60,
          },
          () => clock,
        ),
        keyGeneration: "reg-v1",
        transcriber,
      },
      trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
      files: delivery,
      delivery,
      now: () => clock,
    });
  const post = (
    mount: ReturnType<typeof openMount>,
    payload: unknown,
    secret: string,
  ) =>
    mount.fetch(
      new Request(`${origin}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secret,
        },
        body: JSON.stringify(payload),
      }),
    );

  const s1 = makeAlarmStorage(dbPath);
  const mount1 = openMount(s1, 1, WEBHOOK_SECRET);
  const start1 = {
    update_id: 4101,
    message: {
      message_id: 1,
      date: 1796600001,
      chat: { id: 6002, type: "private" },
      from: { id: 6002, is_bot: false },
      text: "/start",
    },
  };
  assert.equal((await post(mount1, start1, WEBHOOK_SECRET)).status, 200);
  await mount1.alarm();
  const picker = sent.find((e) => e.actor.chatId === "6002" && e.message.kind === "text")!;
  assert.equal(picker.message.kind, "text");
  const pick1 = {
    update_id: 4102,
    callback_query: {
      id: "cb-4102",
      from: { id: 6002, is_bot: false },
      data: picker.message.buttons![0]![0]!.data!,
      message: {
        message_id: picker.messageId,
        date: 1796600002,
        chat: { id: 6002, type: "private" },
        from: { id: Number(BOT_ID), is_bot: true },
      },
    },
  };
  assert.equal((await post(mount1, pick1, WEBHOOK_SECRET)).status, 200);
  await mount1.alarm();
  const prompt1 = sent.findLast(
    (e) =>
      e.actor.chatId === "6002" &&
      e.message.kind === "text" &&
      e.message.text.startsWith("Say it back with a voice message:"),
  )!;
  const voice1 = {
    update_id: 4103,
    message: {
      message_id: 2,
      date: 1796600003,
      chat: { id: 6002, type: "private" },
      from: { id: 6002, is_bot: false },
      reply_to_message: {
        message_id: prompt1.messageId,
        from: { id: Number(BOT_ID), is_bot: true },
      },
      voice: {
        file_id: "voice-4103",
        file_unique_id: "uniq-4103",
        duration: 2,
        mime_type: "audio/ogg",
        file_size: 128,
      },
    },
  };
  assert.equal((await post(mount1, voice1, WEBHOOK_SECRET)).status, 200);
  await mount1.alarm();
  await mount1.alarm();
  assert.equal(speechCalls, 1);
  s1.close();

  const secretGen2 = "R".repeat(48);
  const s2 = makeAlarmStorage(dbPath);
  t.after(() => s2.close());
  const mount2 = openMount(s2, 2, secretGen2);
  const sentBefore = sent.length;
  assert.equal((await post(mount2, start1, secretGen2)).status, 200);
  assert.equal((await post(mount2, pick1, secretGen2)).status, 200);
  assert.equal((await post(mount2, voice1, secretGen2)).status, 200);
  assert.equal(
    (
      await post(
        mount2,
        { ...start1, message: { ...start1.message, text: "/songs" } },
        secretGen2,
      )
    ).status,
    409,
  );
  await mount2.alarm();
  await mount2.alarm();
  assert.equal(
    sent.length,
    sentBefore,
    "replaying already-delivered updates across same-botId generation rotation must produce zero new deliveries",
  );
  assert.equal(
    speechCalls,
    1,
    "replaying already-delivered voice across same-botId generation rotation must produce zero speech calls",
  );
});

test("a new token for the same bot keeps the chat, its lesson and an answer already on its way", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-token-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const communityId = ("0x" + "7".repeat(64)) as Hex;
  const origin = "https://token-community.example";
  const { parsedLines, makeCatalog } = makeRegressionFixture(communityId, origin);
  const s = makeAlarmStorage(join(dir, "telegram.sqlite"));
  t.after(() => s.close());
  const sent: Array<{ actor: ChatActor; message: TelegramNativeMessage; messageId: number }> = [];
  let duringSpeech: (() => void) | undefined;
  let clock = 1_796_600_000_000;
  const delivery: TelegramDeliveryPort & TelegramVoiceFiles = {
    async send(who, message) {
      const messageId = 300 + sent.length + 1;
      sent.push({ actor: who, message, messageId });
      return { messageId };
    },
    async read(_actor, voice) {
      return new Request("https://telegram-audio.invalid/answer", {
        method: "PUT",
        headers: {
          "content-type": "audio/ogg",
          "x-study-duration-ms": String(voice.durationMs),
        },
        body: makeOggBytes(voice.fileId),
      });
    },
  };
  const connect = (generation: number) => {
    const mount = telegramSignupFreeMount({
      storage: s.storage,
      registration: { communityId, botId: BOT_ID, generation, enabled: true },
      origin,
      webhookOrigin: origin,
      webhookSecret: WEBHOOK_SECRET,
      catalog: makeCatalog(),
      speech: {
        admission: new CommunitySpeechAdmission(
          s.storage,
          {
            communityId,
            keyGeneration: "reg-v1",
            dailyUnits: 61,
            websiteStudyReservedUnits: 1,
            telegramTrialUnits: 60,
          },
          () => clock,
        ),
        keyGeneration: "reg-v1",
        transcriber: {
          providerRetention: "stored",
          async transcribe(_audio, _type, _language, context) {
            duringSpeech?.();
            duringSpeech = undefined;
            const line = parsedLines.find((item) => item.lineId === context!.lineId)!;
            return { text: line.text, language: "en" };
          },
        },
      },
      trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
      files: delivery,
      delivery,
      now: () => clock,
    });
    let updates = generation * 100;
    return {
      alarm: () => mount.alarm(),
      async post(payload: Record<string, unknown>) {
        const id = ++updates;
        const response = await mount.fetch(
          new Request(`${origin}/api/telegram/webhook`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
            },
            body: JSON.stringify({ update_id: id, ...payload }),
          }),
        );
        assert.equal(response.status, 200);
      },
    };
  };
  let member = 6002;
  const bot = { id: Number(BOT_ID), is_bot: true };
  const who = () => ({
    chat: { id: member, type: "private" },
    from: { id: member, is_bot: false },
  });
  const say = (text: string) => ({ message: { message_id: 1, date: 1796600001, ...who(), text } });
  const prompts = () =>
    sent.filter(({ actor, message }) => actor.userId === String(member) && message.kind === "text" && message.text.startsWith("Say it back with a voice message:"));
  const press = (button: { messageId: number; message: TelegramNativeMessage }) => ({
    callback_query: {
      id: "press",
      from: who().from,
      data: button.message.kind === "text" ? button.message.buttons![0]![0]!.data! : "",
      message: { message_id: button.messageId, date: 1796600002, chat: who().chat, from: bot },
    },
  });
  const answer = (file: string) => ({
    message: {
      message_id: 2,
      date: 1796600003,
      ...who(),
      reply_to_message: { message_id: prompts().at(-1)!.messageId, from: bot },
      voice: { file_id: file, file_unique_id: file, duration: 2, mime_type: "audio/ogg", file_size: 128 },
    },
  });
  const first = connect(1);
  await first.post(say("/start"));
  await first.alarm();
  const songs = sent.find(({ message }) => message.kind === "text")!;
  member = 6003;
  await first.post(say("/start"));
  await first.alarm();
  await first.post(press(sent.find(({ actor }) => actor.userId === "6003")!));
  await first.alarm();
  assert.equal(prompts().length, 1);
  member = 6002;
  await first.post(press(songs));
  await first.alarm();
  assert.equal(prompts().length, 1);

  // Taken in under the old token, answered under the new one.
  await first.post(answer("before"));
  const second = connect(2);
  await second.alarm();
  assert.equal(prompts().length, 2, "the queued answer brings the next line");
  assert.equal(sent.at(-1)!.actor.generation, 2);

  // The token changes while the first of two answers is being graded.
  await second.post(answer("during"));
  member = 6003;
  await second.post(answer("next in line"));
  member = 6002;
  const later: ReturnType<typeof connect>[] = [];
  duringSpeech = () => {
    later.push(connect(3));
  };
  await second.alarm();
  clock += 1000;
  const third = later[0]!;
  await third.alarm();
  assert.equal(prompts().length, 3, "the grade is not lost");
  member = 6003;
  assert.equal(prompts().length, 2, "the later member gets an answer too");
  member = 6002;

  // An old button and command still work, without another /start.
  await third.post(press(songs));
  await third.alarm();
  assert.equal(prompts().length, 4);
  await third.post(say("/resume"));
  await third.alarm();
  assert.equal(prompts().length, 5);
  assert.ok(
    !sent.some(
      ({ message }) =>
        message.kind === "start-required" ||
        (message.kind === "text" && message.text.includes("/start")),
    ),
  );
  assert.deepEqual(
    s.store.entries<number>("trial-quota:").map((row) => row.value).sort(),
    [1, 2],
  );
});

test("defect 3 regression: bot rotation retires stale-scope outbox rows and outbox-ready: keys without delivery calls or scan starvation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-d3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "telegram.sqlite");
  const communityId = ("0x" + "7".repeat(64)) as Hex;
  const origin = "https://d3-community.example";
  const { makeCatalog } = makeRegressionFixture(communityId, origin);

  const sent: Array<{ actor: ChatActor; message: TelegramNativeMessage; messageId: number }> = [];
  const failPinForChats = new Set<string>();
  let recoverCalls = 0;
  const clock = 1_796_600_000_000;
  const delivery: TelegramDeliveryPort & TelegramVoiceFiles = {
    async send(who, message) {
      if (message.kind === "pin" && failPinForChats.has(who.chatId)) {
        throw new TelegramDeliveryError("telegram_rate_limited", "known_failed", 60_000);
      }
      const messageId = 300 + sent.length + 1;
      sent.push({ actor: who, message, messageId });
      return { messageId };
    },
    async recover() {
      recoverCalls++;
      return null;
    },
    async read() {
      throw new Error("unused");
    },
  };
  const transcriber = makeStudyTranscriber(
    "fixture-speech-key",
    async () => new Response(JSON.stringify({ text: "", language_code: "en" })),
    20_000,
    "https://speech.fixture.test/v1/speech-to-text",
  );
  const openMount = (
    storage: ReturnType<typeof makeAlarmStorage>,
    botId: string,
    generation: number,
    secret: string,
  ) =>
    telegramSignupFreeMount({
      storage: storage.storage,
      registration: { communityId, botId, generation, enabled: true },
      origin,
      webhookOrigin: origin,
      webhookSecret: secret,
      catalog: makeCatalog(),
      speech: {
        admission: new CommunitySpeechAdmission(
          storage.storage,
          {
            communityId,
            keyGeneration: "reg-v1",
            dailyUnits: 61,
            websiteStudyReservedUnits: 1,
            telegramTrialUnits: 60,
          },
          () => clock,
        ),
        keyGeneration: "reg-v1",
        transcriber,
      },
      trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
      files: delivery,
      delivery,
      now: () => clock,
    });
  const post = (
    mount: ReturnType<typeof openMount>,
    payload: unknown,
    secret: string,
  ) =>
    mount.fetch(
      new Request(`${origin}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secret,
        },
        body: JSON.stringify(payload),
      }),
    );

  // Seed 25 stale 429-deferred outbox-ready entries under bot1 gen 1 (exceeding limit=20 scan window).
  const s1 = makeAlarmStorage(dbPath);
  const mount1 = openMount(s1, BOT_ID, 1, WEBHOOK_SECRET);
  for (let i = 0; i < 25; i++) {
    const cid = String(6100 + i);
    failPinForChats.add(cid);
    assert.equal(
      (
        await post(
          mount1,
          {
            update_id: 5000 + i,
            message: {
              message_id: 10 + i,
              date: 1796600010 + i,
              chat: { id: Number(cid), type: "private" },
              from: { id: Number(cid), is_bot: false },
              text: "/start",
            },
          },
          WEBHOOK_SECRET,
        )
      ).status,
      200,
    );
  }
  await mount1.alarm();
  await mount1.alarm();
  assert.equal(s1.store.entries("outbox-ready:").length, 25);
  s1.close();

  // Rotate to bot2 gen 2: stale bot1 rows must retire with 0 delivery/recover calls, and active bot2 chat must deliver!
  const bot2Id = "9222969578";
  const secretGen2 = "Q".repeat(48);
  const s2 = makeAlarmStorage(dbPath);
  const mount2 = openMount(s2, bot2Id, 2, secretGen2);
  const sentBeforeBot2 = sent.length;
  assert.equal(
    (
      await post(
        mount2,
        {
          update_id: 7001,
          message: {
            message_id: 1,
            date: 1796600200,
            chat: { id: 6999, type: "private" },
            from: { id: 6999, is_bot: false },
            text: "/start",
          },
        },
        secretGen2,
      )
    ).status,
    200,
  );
  await mount2.alarm();
  await mount2.alarm();
  assert.equal(
    s2.store.entries("outbox-ready:").length,
    0,
    "all 25 stale outbox-ready rows must be retired cleanly across bot rotation",
  );
  assert.equal(recoverCalls, 0);
  const postRotation = sent.slice(sentBeforeBot2);
  assert.equal(
    postRotation.filter((e) => e.actor.botId === BOT_ID).length,
    0,
    "stale bot1 rows must never invoke delivery.send after rotation",
  );
  assert.ok(
    postRotation.some((e) => e.actor.botId === bot2Id && e.actor.chatId === "6999" && e.message.kind === "pin"),
    "active bot2 learner must not be starved by >20 stale outbox-ready entries",
  );
  // Also verify same-botId generation rotation (bot2 gen 2 -> gen 3) retires a future-nextAt stale row ahead of an active row on the shared actorKey!
  failPinForChats.add("6888");
  assert.equal(
    (
      await post(
        mount2,
        {
          update_id: 7002,
          message: {
            message_id: 1,
            date: 1796600201,
            chat: { id: 6888, type: "private" },
            from: { id: 6888, is_bot: false },
            text: "/start",
          },
        },
        secretGen2,
      )
    ).status,
    200,
  );
  await mount2.alarm();
  assert.equal(s2.store.entries("outbox-ready:").length, 1);
  s2.close();

  const secretGen3 = "Z".repeat(48);
  const s3 = makeAlarmStorage(dbPath);
  t.after(() => s3.close());
  const mount3 = openMount(s3, bot2Id, 3, secretGen3);
  failPinForChats.delete("6888");
  const sentBeforeGen3 = sent.length;
  assert.equal(
    (
      await post(
        mount3,
        {
          update_id: 7003,
          message: {
            message_id: 2,
            date: 1796600202,
            chat: { id: 6888, type: "private" },
            from: { id: 6888, is_bot: false },
            text: "/start",
          },
        },
        secretGen3,
      )
    ).status,
    200,
  );
  await mount3.alarm();
  assert.equal(s3.store.entries("outbox-ready:").length, 0);
  const gen3Sent = sent.slice(sentBeforeGen3);
  assert.equal(
    gen3Sent.filter((e) => e.actor.generation === 2).length,
    0,
    "stale gen-2 pin on shared actorKey must retire without sending",
  );
  assert.ok(
    gen3Sent.some((e) => e.actor.generation === 3 && e.actor.chatId === "6888"),
    "active gen-3 message must deliver immediately without waiting for stale gen-2 retry_after",
  );
});

test("speech endpoint guard and wrong-bot voice reply fail cleanly", async (t) => {
  let seenEndpoint = "";
  const defaultTranscriber = makeStudyTranscriber(
    "fixture-key",
    async (input) => {
      seenEndpoint = String(input);
      return new Response(
        JSON.stringify({ text: "hello", language_code: "en" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    20_000,
    "",
  );
  await defaultTranscriber.transcribe(makeOggBytes("ep"), "audio/ogg", "en");
  assert.equal(seenEndpoint, STUDY_SPEECH_ENDPOINT);
  assert.throws(
    () => makeStudyTranscriber("fixture-key", fetch, 20_000, "not-a-url"),
    (err: unknown) =>
      err instanceof StudySpeechError && err.code === "speech_not_configured",
  );

  const dir = await mkdtemp(join(tmpdir(), "pirate-tg-wbv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const communityId = ("0x" + "7".repeat(64)) as Hex;
  const origin = "https://wbv-community.example";
  const { makeCatalog } = makeRegressionFixture(communityId, origin);
  const s = makeAlarmStorage(join(dir, "telegram.sqlite"));
  t.after(() => s.close());
  const sent: unknown[] = [];
  const mount = telegramSignupFreeMount({
    storage: s.storage,
    registration: { communityId, botId: "9222969578", generation: 1, enabled: true },
    origin,
    webhookOrigin: origin,
    webhookSecret: WEBHOOK_SECRET,
    catalog: makeCatalog(),
    speech: {
      admission: new CommunitySpeechAdmission(s.storage, {
        communityId,
        keyGeneration: "reg-v1",
        dailyUnits: 61,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 60,
      }),
      keyGeneration: "reg-v1",
      transcriber: defaultTranscriber,
    },
    trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
    files: { async read() { throw new Error("unused"); } },
    delivery: { async send(_a, m) { sent.push(m); return { messageId: sent.length }; } },
  });
  const res = await mount.fetch(
    new Request(`${origin}/api/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 9901,
        message: {
          message_id: 2,
          date: 1796600003,
          chat: { id: 6001, type: "private" },
          from: { id: 6001, is_bot: false },
          reply_to_message: {
            message_id: 500,
            from: { id: Number(BOT_ID), is_bot: true },
          },
          voice: {
            file_id: "voice-wrong-bot",
            file_unique_id: "uniq-wrong-bot",
            duration: 2,
            mime_type: "audio/ogg",
            file_size: 128,
          },
        },
      }),
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; ignored?: string };
  assert.equal(body.ok, true);
  assert.equal(body.ignored, "telegram_voice_wrong_bot");
  await mount.alarm();
  assert.equal(sent.length, 0);
});

test(
  "installed Linux workerd runtime mounts /api/telegram/webhook, SQLite DO, and real alarms: /start shows songs first, one choice completes a full 10-line graded lesson without signup, and cold restart + redelivery has exact 1 effect",
  { timeout: 180_000 },
  async (t) => {
    const workerdBin = require.resolve("@cloudflare/workerd-linux-64/bin/workerd");
    const workerdCapnp = require.resolve("workerd/workerd.capnp");
    const miniflareWorkersRoot = join(
      WORKSPACE_ROOT,
      "node_modules/miniflare/dist/src/workers",
    );

    // Respect TMPDIR (codedrive scratch) with short socket names well under the 108-byte AF_UNIX limit.
    const root = await mkdtemp(join(tmpdir(), "rvtg-"));
    const releaseRoot = join(root, "rel");
    const dirs = {
      database: join(root, "s/db"),
      objects: join(root, "s/obj"),
      jobs: join(root, "s/jobs"),
      scheduler: join(root, "s/sched"),
      readiness: join(root, "s/rdy"),
      telegram: join(root, "s/tg"),
      secrets: join(root, "sec"),
      tls: join(root, "tls"),
      assets: join(releaseRoot, "assets"),
    };
    for (const d of [releaseRoot, ...Object.values(dirs)]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }

    let activeWorkerd: ChildProcess | undefined;
    const stopWorkerd = async () => {
      if (!activeWorkerd || activeWorkerd.exitCode !== null) return;
      const proc = activeWorkerd;
      const exited = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 15_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      proc.kill("SIGTERM");
      await exited;
      activeWorkerd = undefined;
    };

    const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
    hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

    // Simulated Telegram + speech + RPC + IPFS HTTP server routed by workerd's fixtureTransport!
    const telegramEvents: Array<{
      botToken?: string;
      method: string;
      chatId?: string;
      text?: string;
      caption?: string;
      messageId?: number;
      targetMessageId?: number;
      replyMarkup?: unknown;
      voiceBytes?: number;
      voiceMagic?: string;
    }> = [];
    let nextTgMessageId = 500;
    let failPinOnceForChat: string | null = null;
    let failPinRetryAfter = 2;
    let pinFailuresInjected = 0;
    let speechCallCount = 0;
    const failSpeech502Tags = new Set<string>();
    const voiceTranscripts = new Map<string, string>();
    const voiceBlobs = new Map<string, Uint8Array<ArrayBuffer>>();
    const hostedUrl = new URL(hosted.proxyUrl);

    const { peer: fixturePeer, cleanup: cleanupFixturePeer } =
      await ensureRfc1918Peer();
    let fixturePeerCleaned = false;
    const releaseFixturePeer = async () => {
      if (fixturePeerCleaned) return;
      fixturePeerCleaned = true;
      await cleanupFixturePeer();
    };
    t.after(releaseFixturePeer);
    const fixturePort = await reservePort(fixturePeer);
    const fixtureServer = createHttpServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${fixturePeer}:${fixturePort}`);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyBuf = Buffer.concat(chunks);

        if (url.pathname.startsWith("/fixture/telegram/file/bot")) {
          const filePath = url.pathname.split("/").at(-1)!;
          const blob = voiceBlobs.get(filePath);
          if (!blob) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "audio/ogg",
            "content-length": String(blob.byteLength),
          });
          res.end(blob);
          return;
        }

        if (url.pathname.startsWith("/fixture/telegram/bot")) {
          const rest = url.pathname.slice("/fixture/telegram/bot".length);
          const slash = rest.indexOf("/");
          const botTokenUsed = slash >= 0 ? rest.slice(0, slash) : "";
          const method = url.pathname.split("/").at(-1)!;
          const contentType = req.headers["content-type"] ?? "";
          if (method === "getFile") {
            const parsed = JSON.parse(bodyBuf.toString("utf8")) as {
              file_id: string;
            };
            const blob = voiceBlobs.get(parsed.file_id);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  file_path: parsed.file_id,
                  file_size: blob?.byteLength ?? 0,
                  file_unique_id: `uniq-${parsed.file_id}`,
                },
              }),
            );
            return;
          }
          if (method === "sendVoice") {
            const formReq = new Request("http://local/upload", {
              method: "POST",
              headers: { "content-type": contentType },
              body: bodyBuf,
            });
            const form = await formReq.formData();
            const voiceFile = form.get("voice") as File | null;
            const voiceArr = voiceFile
              ? new Uint8Array(await voiceFile.arrayBuffer())
              : new Uint8Array();
            const msgId = ++nextTgMessageId;
            telegramEvents.push({
              botToken: botTokenUsed,
              method,
              chatId: String(form.get("chat_id") ?? ""),
              caption: form.get("caption") ? String(form.get("caption")) : undefined,
              replyMarkup: form.get("reply_markup")
                ? JSON.parse(String(form.get("reply_markup")))
                : undefined,
              messageId: msgId,
              voiceBytes: voiceArr.byteLength,
              voiceMagic: new TextDecoder().decode(voiceArr.subarray(0, 4)),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
            return;
          }
          const parsed = JSON.parse(bodyBuf.toString("utf8")) as Record<
            string,
            unknown
          >;
          if (method === "pinChatMessage" || method === "unpinChatMessage") {
            if (failPinOnceForChat && String(parsed.chat_id) === failPinOnceForChat) {
              failPinOnceForChat = null;
              pinFailuresInjected++;
              res.writeHead(429, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error_code: 429,
                  description: "simulated_transient_pin_retry",
                  parameters: { retry_after: failPinRetryAfter },
                }),
              );
              return;
            }
            telegramEvents.push({
              botToken: botTokenUsed,
              method,
              chatId: String(parsed.chat_id),
              targetMessageId: Number(parsed.message_id),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: true }));
            return;
          }
          const msgId =
            method === "editMessageText"
              ? Number(parsed.message_id)
              : ++nextTgMessageId;
          telegramEvents.push({
            botToken: botTokenUsed,
            method,
            chatId: String(parsed.chat_id),
            text: typeof parsed.text === "string" ? parsed.text : undefined,
            replyMarkup: parsed.reply_markup,
            messageId: msgId,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
          return;
        }

        if (url.pathname.startsWith("/fixture/speech")) {
          speechCallCount++;
          const contentType = req.headers["content-type"] ?? "";
          const formReq = new Request("http://local/speech", {
            method: "POST",
            headers: { "content-type": contentType },
            body: bodyBuf,
          });
          const form = await formReq.formData();
          const file = form.get("file") as File;
          const raw = Buffer.from(await file.arrayBuffer()).toString("utf8");
          for (const tag of failSpeech502Tags) {
            if (raw.includes(tag)) {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "simulated_speech_502" }));
              return;
            }
          }
          const matched = [...voiceTranscripts.entries()].find(([tag]) =>
            raw.includes(tag),
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              text: matched ? matched[1] : "unrecognized speech",
              language_code: "en",
              language_probability: 0.99,
            }),
          );
          return;
        }

        if (url.pathname.startsWith("/fixture/ipfs/ipfs/")) {
          const cid = url.pathname.slice("/fixture/ipfs/ipfs/".length);
          const pinned = hosted.pins.get(`ipfs://${cid}`);
          if (!pinned) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(pinned.byteLength),
          });
          res.end(pinned);
          return;
        }

        // Forward /fixture/rpc to hostedFixture JSON-RPC proxy.
        const stripped =
          url.pathname.replace(/^\/fixture\/rpc/, "") + url.search;
        const fwd = httpRequest(
          {
            hostname: hostedUrl.hostname,
            port: Number(hostedUrl.port),
            path: stripped || "/",
            method: req.method,
            headers: { ...req.headers, host: hostedUrl.host },
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        fwd.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(String(err));
        });
        fwd.end(bodyBuf);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      }
    });
    await new Promise<void>((resolve, reject) => {
      fixtureServer.once("error", reject);
      fixtureServer.listen(fixturePort, fixturePeer, () => resolve());
    });

    t.after(async () => {
      await stopWorkerd();
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
      await releaseFixturePeer();
      await hosted.close();
      await rm(root, { recursive: true, force: true });
    });

    // Generate disposable self-signed TLS key/cert for workerd HTTPS ingress.
    const originHost = "telegram-linux.example";
    const origin = `https://${originHost}`;
    const tlsKeyFile = join(dirs.tls, "server.key");
    const tlsCertFile = join(dirs.tls, "server.crt");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      tlsKeyFile,
      "-out",
      tlsCertFile,
      "-days",
      "1",
      "-subj",
      `/CN=${originHost}`,
      "-addext",
      `subjectAltName=DNS:${originHost},IP:127.0.0.1`,
    ]);
    const tlsCa = await readFile(tlsCertFile);

    // Bundle real installed Linux runtime workers into releaseRoot.
    const bundleWorker = async (
      entry: string,
      outName: string,
      external: string[] = ["node:*", "cloudflare:workers"],
    ) => {
      const built = await esbuild({
        absWorkingDir: WORKSPACE_ROOT,
        entryPoints: [entry],
        bundle: true,
        write: false,
        platform: "browser",
        format: "esm",
        target: "es2024",
        external,
        logLevel: "silent",
      });
      await writeFile(join(releaseRoot, outName), built.outputFiles![0]!.contents);
    };
    await Promise.all([
      bundleWorker("services/linux-community.ts", "application.mjs", ["node:*"]),
      bundleWorker("deploy/linux/durable-queue-worker.ts", "queue.mjs"),
      bundleWorker("deploy/linux/durable-maintenance-worker.ts", "maintenance.mjs"),
      bundleWorker(
        "deploy/linux/web2-fixture-egress.worker.ts",
        "web2-fixture-egress.worker.mjs",
      ),
      bundleWorker("deploy/linux/full-startup.worker.ts", "full-startup.worker.mjs"),
      bundleWorker(
        "deploy/linux/selected-handler-observer.worker.ts",
        "selected-handler-observer.worker.mjs",
      ),
      bundleWorker(
        "deploy/linux/maintenance.bootstrap.mjs",
        "maintenance.bootstrap.mjs",
        ["node:*"],
      ),
      copyFile(
        join(WORKSPACE_ROOT, "deploy/linux/assets.worker.mjs"),
        join(releaseRoot, "assets.worker.mjs"),
      ),
      copyFile(
        join(WORKSPACE_ROOT, "deploy/linux/deny.worker.mjs"),
        join(releaseRoot, "deny.worker.mjs"),
      ),
      copyFile(
        join(WORKSPACE_ROOT, "deploy/linux/full-gateway.worker.mjs"),
        join(releaseRoot, "full-gateway.worker.mjs"),
      ),
      copyFile(
        join(miniflareWorkersRoot, "d1/database.worker.js"),
        join(releaseRoot, "database.worker.js"),
      ),
      copyFile(
        join(miniflareWorkersRoot, "r2/bucket.worker.js"),
        join(releaseRoot, "bucket.worker.js"),
      ),
      copyFile(
        join(miniflareWorkersRoot, "shared/object-entry.worker.js"),
        join(releaseRoot, "object-entry.worker.js"),
      ),
      copyFile(
        join(miniflareWorkersRoot, "shared/index.worker.js"),
        join(releaseRoot, "shared.worker.js"),
      ),
      copyFile(
        join(miniflareWorkersRoot, "shared/zod.worker.js"),
        join(releaseRoot, "zod.worker.js"),
      ),
      copyFile(workerdCapnp, join(releaseRoot, "workerd.capnp")),
    ]);
    await writeFile(
      join(dirs.assets, "index.html"),
      "<!doctype html><html><body>Telegram Linux Test</body></html>\n",
    );
    await writeFile(
      join(releaseRoot, "asset-index.json"),
      JSON.stringify({
        "index.html": {
          sha256: shaHex(
            "<!doctype html><html><body>Telegram Linux Test</body></html>\n",
          ),
          contentType: "text/html; charset=utf-8",
        },
      }),
    );

    // Build base 19 Web2 migrations + 3 fresh overlays into migration-plan.json.
    const migrationDir = join(
      WORKSPACE_ROOT,
      "apps/community-wizard/infra/migrations",
    );
    const baseMigrations = [
      "0001_setup.sql",
      "0002_first_song.sql",
      "0003_publication_journal.sql",
      "0004_creator_connection.sql",
      "0005_input_capabilities.sql",
      "0006_song_stems.sql",
      "0007_owner_curated.sql",
      "0008_karaoke.sql",
      "0009_study.sql",
      "0010_study_retention.sql",
      "0011_manual_rewards.sql",
      "0012_owner_budget_windows.sql",
      "0013_learning_authorization.sql",
      "0014_reward_closure_snapshots.sql",
      "0015_community_media.sql",
      "0016_dance.sql",
      "0017_dance_canonical_controls.sql",
      "0018_learning_authority.sql",
      "0019_community_profiles.sql",
    ];
    const split = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(WORKSPACE_ROOT, "deploy/linux/split-migrations.py"),
      migrationDir,
      JSON.stringify(baseMigrations),
    ]);
    const migrations = JSON.parse(split.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    const releaseSha256 = shaHex("telegram-installed-linux-release-v1");
    const overlayNames = [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ];
    const overlaySplit = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(WORKSPACE_ROOT, "deploy/linux/split-migrations.py"),
      WORKSPACE_ROOT,
      JSON.stringify(overlayNames),
      "web2-first-song/1",
    ]);
    const rawOverlays = JSON.parse(overlaySplit.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    const web2Schema: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: rawOverlays,
    };
    const migrationPlanFile = join(releaseRoot, "migration-plan.json");
    await writeFile(
      migrationPlanFile,
      JSON.stringify({
        schema: "pirate.linux-migration-plan/1",
        qualificationOnly: true,
        releaseSha256,
        migrations,
        web2Schema,
      }),
    );

    // Register Web2 community on local Anvil + Directory V3 via hostedFixture!
    const recognitionSigner = privateKeyToAccount(`0x${"57".repeat(32)}`);
    const recognitionPublicProfile = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("tg-linux-recognition-namespace") as Hex,
      origin: "https://recognition.tg-linux.example",
      signer: recognitionSigner.address.toLowerCase() as Address,
      providerBindingSha256: hashText("tg-linux-provider-binding") as Hex,
    };
    const recognitionProfile = {
      ...recognitionPublicProfile,
      sha256: hashJson(recognitionPublicProfile) as Hex,
    };
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    input.config.policies.admission = {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    };
    input.config.policies.recognition = recognitionProfile;
    const configurationBytes = new TextEncoder().encode(canonical(input.config));
    const configurationPin = await preparePin(
      configurationBytes,
      "application/json",
    );
    hosted.pins.set(configurationPin.uri, configurationBytes);
    input.body.config = input.config;
    input.body.uri = configurationPin.uri;
    const prepared = await hosted.prepare(input);
    const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
    assert.equal(redeemed.status, 200);
    await hosted.mine();
    const registrationTxHash = (
      redeemed.body as {
        operations: Array<{ kind: string; transactionHash?: Hex }>;
      }
    ).operations.find((op) => op.kind === "registration")?.transactionHash;
    assert(registrationTxHash);
    const regReceipt = await hosted.client.getTransactionReceipt({
      hash: registrationTxHash,
    });

    const communityId = input.config.communityId;
    const installationId = input.config.installationId;
    const durableScope = shaHex("scope:" + installationId);
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("tg-linux-plan").slice(2),
      postingPeriod: "tg-linux-period",
      rpcUrl: "https://rpc.fixture.test",
      ipfsGateways: ["https://ipfs.fixture.test"],
      managedOrigin: "https://managed.fixture.test",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "3600" },
    };
    const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: input.config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: prepared.e.id,
        communityId,
        installationId,
        profile: deployment.directoryProfile,
        configurationUri: input.body.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: registrationTxHash,
            receipt: {
              transactionHash: regReceipt.transactionHash,
              blockNumber: String(regReceipt.blockNumber),
              blockHash: regReceipt.blockHash,
              status: regReceipt.status,
            },
          },
        ],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });

    // Create signed Web2NativeOriginal bound to this exact deployment.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const signingKey = privateKey.export({ format: "der", type: "pkcs8" });
    const trust: TrustAnchor = {
      keyId: "tg-linux-test-issuer",
      spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const readbackKeyFile = join(dirs.secrets, "readback.key");
    const botTokenFile = join(dirs.secrets, "telegram-bot.token");
    const webhookSecretFile = join(dirs.secrets, "telegram-webhook.secret");
    const speechKeyFile = join(dirs.secrets, "speech.key");
    const publisherKeyFile = join(dirs.secrets, "publisher.key");
    await writeFile(readbackKeyFile, shaHex("readback-key"), { mode: 0o600 });
    await writeFile(botTokenFile, BOT_TOKEN, { mode: 0o600 });
    await writeFile(webhookSecretFile, WEBHOOK_SECRET, { mode: 0o600 });
    await writeFile(speechKeyFile, "fixture-speech-key-1234567890", {
      mode: 0o600,
    });
    await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
      mode: 0o600,
    });

    const listenPort = await reservePort("127.0.0.1");
    const probePlanFile = join(dirs.secrets, "probe-plan.json");
    await writeFile(probePlanFile, JSON.stringify({ probes: [] }), {
      mode: 0o600,
    });

    const graph: NativeGraph = {
      installationId,
      durableScope,
      releaseRoot,
      schemaPath: join(releaseRoot, "workerd.capnp"),
      stateRoots: {
        database: dirs.database,
        objects: dirs.objects,
        jobs: dirs.jobs,
        scheduler: dirs.scheduler,
        readiness: dirs.readiness,
        telegram: dirs.telegram,
      },
      socket: join(root, "c.sock"),
      applicationBindings: [
        { name: "COMMUNITY_NAME", text: deployment.name },
        { name: "PLAN_ID", text: deployment.planId },
        { name: "APPLICATION_PROFILE_HASH", text: "0x" + "1".repeat(64) },
        { name: "TELEGRAM_BOT_ID", text: BOT_ID },
        { name: "TELEGRAM_BOT_GENERATION", text: "1" },
        { name: "TELEGRAM_API_ORIGIN", text: "https://telegram.fixture.test" },
        {
          name: "TELEGRAM_SPEECH_ENDPOINT",
          text: "https://speech.fixture.test/v1/speech-to-text",
        },
      ],
      actors: [],
      requiredRoles: [
        "application",
        "database",
        "objects",
        "jobs",
        "scheduler",
        "assets",
        "telegram",
      ],
      queueConfiguration: {
        version: 1,
        scope: durableScope,
        name: "community-jobs",
        batchSize: 1,
        maxAttempts: 3,
        leaseMs: 30_000,
        retryDelaySeconds: 5,
        defaultDelaySeconds: 0,
        maxEntries: 1000,
        maxBytes: 1_048_576,
      },
      maintenanceConfiguration: {
        version: 1,
        scope: durableScope,
        name: "community-maintenance",
        intervalSeconds: 60,
        retryDelaySeconds: 15,
        leaseMs: 30_000,
      },
      directoryRuntimeBinding: JSON.stringify(deployment),
      allowedOrigins: [
        "https://rpc.fixture.test",
        "https://ipfs.fixture.test",
        "https://telegram.fixture.test",
        "https://speech.fixture.test",
      ],
      secretBindings: [
        { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
        { name: "TELEGRAM_BOT_TOKEN", path: botTokenFile },
        { name: "TELEGRAM_WEBHOOK_SECRET", path: webhookSecretFile },
        { name: "ALIGNMENT_ELEVENLABS_API_KEY", path: speechKeyFile },
      ],
      listenAddress: `127.0.0.1:${listenPort}`,
      tls: { keyFile: tlsKeyFile, certificateFile: tlsCertFile },
      migrationPlanFile,
      probePlanFile,
      readbackKeyFile,
      fixtureTransport: {
        schema: "pirate.linux-local-fixture-transport/1",
        peer: fixturePeer,
        routes: [
          {
            origin: "https://rpc.fixture.test",
            upstream: `http://${fixturePeer}:${fixturePort}/fixture/rpc`,
          },
          {
            origin: "https://ipfs.fixture.test",
            upstream: `http://${fixturePeer}:${fixturePort}/fixture/ipfs`,
          },
          {
            origin: "https://telegram.fixture.test",
            upstream: `http://${fixturePeer}:${fixturePort}/fixture/telegram`,
          },
          {
            origin: "https://speech.fixture.test",
            upstream: `http://${fixturePeer}:${fixturePort}/fixture/speech`,
          },
        ],
      },
    };

    const fullRelease = {
      schema: "pirate.complete-linux-web2-release/1" as const,
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: {
        node: "toolchain/node" as const,
        nodeSha256: "c".repeat(64),
        nodeVersion: "v24.18.1" as const,
        loader: "toolchain/node_modules/tsx/dist/loader.mjs" as const,
        tsxVersion: "4.20.6" as const,
        backend: "source/backend.ts" as const,
      },
      files: { "application.mjs": shaHex("app") },
      sourceHashes: { "services/linux-community.ts": shaHex("linux") },
      requiredRoles: graph.requiredRoles,
      graph,
      artifactDigest: "0x" + "d".repeat(64),
      sourceDigest: "0x" + "e".repeat(64),
      imageId: "sha256:" + "f".repeat(64),
    };
    const signedAppRelease = signRecord(
      web2ApplicationReleaseBody(fullRelease),
      trust,
      signingKey,
    );
    const originalPlanBody = {
      schema: "pirate.linux-web2-install-plan/1" as const,
      installationId,
      planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
      generation: 1,
      durableScope,
      hostFingerprint: "h".repeat(64),
      releaseArtifactDigest: fullRelease.artifactDigest,
      releaseSourceDigest: fullRelease.sourceDigest,
      targetDigest: "t".repeat(64),
      draft,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1" as const,
        transactionHash: registrationTxHash,
        registrationBlock: String(regReceipt.blockNumber),
        registrationBlockHash: regReceipt.blockHash,
        safeBlock: String(regReceipt.blockNumber),
        safeBlockHash: regReceipt.blockHash,
        observedAt: String(hosted.state.clock),
        configurationRevision: input.config.configurationRevision,
        configurationSha256: hashText(canonical(draft.configuration)),
      },
      registrationAuthority: {
        registrar: hosted.directory,
        registrarRevision: String(hosted.policy.registrarRevision),
        maxSafeBlockAgeSeconds: "3600",
      },
    };
    const signedOriginalPlan = signRecord(originalPlanBody, trust, signingKey);
    const nativeOriginalRaw = JSON.stringify({
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: signedAppRelease,
      trust,
      durableScope,
    });
    await web2NativeOriginal(nativeOriginalRaw);
    const nativeOriginalFile = join(dirs.secrets, "web2-original-native.json");
    await writeFile(nativeOriginalFile, nativeOriginalRaw, {
      mode: 0o600,
    });

    const spawnWorkerd = async (capnpPath: string, label: string) => {
      const stderrLines: string[] = [];
      const child = spawn(
        workerdBin,
        ["serve", "--experimental", "--import-path", "/", "--verbose", capnpPath],
        {
          cwd: releaseRoot,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeWorkerd = child;
      child.stderr?.on("data", (d) => stderrLines.push(String(d)));
      child.stdout?.on("data", (d) => stderrLines.push(String(d)));
      child.once("exit", (code) => {
        if (activeWorkerd === child) activeWorkerd = undefined;
        if (code !== 0 && code !== null) {
          console.error(
            `[workerd:${label}] exit=${code}\n${stderrLines.join("")}`,
          );
        }
      });
      return { child, stderr: () => stderrLines.join("") };
    };

    // 1. Initialize fresh Linux D1 + R2 using real maintenance.bootstrap.mjs in workerd!
    const initCapnp = join(root, "init.capnp");
    await rm(graph.socket, { force: true });
    await writeFile(
      initCapnp,
      renderFullNativeConfig(
        graph,
        "initialize",
        undefined,
        nativeOriginalFile,
        graph.socket,
      ),
    );
    await spawnWorkerd(initCapnp, "init");
    const initRes = await waitForUnixPost(graph.socket, "/initialize", 25_000);
    const initJson = JSON.parse(initRes.body) as {
      initialized: boolean;
      migrations: number;
    };
    assert.equal(initJson.initialized, true);
    assert.equal(initJson.migrations, 19);
    await stopWorkerd();

    // 2. Publish one real song on-chain + pin audio/lyrics + seed publication obligation + admitted R2 reference clips!
    const postId = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const ownerAuthorId = hashText("tg-linux-owner-author") as Hex;
    const ownerAccountId = "11111111-1111-4111-8111-111111111111";
    const ownerWallet = hosted.accounts.controller.address.toLowerCase();
    const lyricsObj = createLyrics(
      {
        chainId: 6343,
        postsContract: input.config.postsContract,
        communityId,
        postId,
      },
      TWELVE_STUDY_LINES,
      "en",
    );
    const lyricsBytes = new TextEncoder().encode(canonical(lyricsObj));
    const audioBytes = new Uint8Array(4096).fill(0x41);
    const lyricsPin = await preparePin(lyricsBytes, "application/json");
    const audioPin = await preparePin(audioBytes, "audio/mpeg");
    hosted.pins.set(lyricsPin.uri, lyricsBytes);
    hosted.pins.set(audioPin.uri, audioBytes);
    const reservationId = hashText("tg-linux-res") as Hex;
    const recordingId = hashText("tg-linux-rec") as Hex;
    const intentJson = canonical({
      communityId,
      postId,
      reservationId,
      recordingId,
    });
    const intentSha256 = hashText(intentJson) as Hex;
    const postManifest = validatePost({
      schema: "pirate.community-post/4",
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId,
      postId,
      authorId: ownerAuthorId,
      kind: "song",
      revision: 1,
      configurationRevision: input.config.configurationRevision,
      publishedAt: hosted.state.clock,
      title: "Harbor Study Song",
      language: "en",
      rating: "general",
      media: [
        {
          role: "audio",
          uri: audioPin.uri,
          sha256: audioPin.sha256,
          byteLength: audioBytes.byteLength,
          mediaType: "audio/mpeg",
        },
        {
          role: "lyrics",
          uri: lyricsPin.uri,
          sha256: lyricsPin.sha256,
          byteLength: lyricsBytes.byteLength,
          mediaType: "application/json",
        },
      ],
      admission: {
        policyVersion: CATALOG_OWNER_POLICY_VERSION,
        policySha256: CATALOG_OWNER_POLICY_HASH,
        decision: "publish",
        rating: "general",
        coverDisplayed: false,
        evidenceSha256: hashText("tg-linux-ev") as Hex,
        automatedContent: "deferred",
        declarationSource: "operator_declared",
      },
      registration: ABSENT_REGISTRATION,
      terms: { revision: 1, allowsDerivatives: false },
      recognition: {
        namespace: input.config.policies.recognition!.namespace,
        profileSha256: input.config.policies.recognition!.sha256,
        intentSha256,
        reservationId,
        recordingId,
      },
    });
    const postManifestBytes = new TextEncoder().encode(canonical(postManifest));
    const postManifestPin = await preparePin(
      postManifestBytes,
      "application/json",
    );
    hosted.pins.set(postManifestPin.uri, postManifestBytes);
    const publisherWallet = createWalletClient({
      account: hosted.accounts.publisher,
      chain: { ...foundry, id: 6343 },
      transport: http(hosted.proxyUrl, { retryCount: 0 }),
    });
    const publishTxHash = await publisherWallet.sendTransaction({
      to: input.config.postsContract,
      data: encodeFunctionData({
        abi: postsAbi,
        functionName: "publishRevision",
        args: [
          communityId,
          postId,
          0n,
          BigInt(input.config.configurationRevision),
          ownerAuthorId,
          0,
          postManifestPin.sha256,
          postManifestPin.uri,
        ],
      }),
    });
    await hosted.mine();

    // Seed owner publisher row + publication_catalog_obligations in the freshly initialized D1 SQLite file.
    const dbFiles = (await findFilesRecursive(dirs.database)).filter((f) =>
      f.endsWith(".sqlite"),
    );
    let seededD1Path = "";
    for (const dbFile of dbFiles) {
      const sql = new DatabaseSync(dbFile);
      try {
        const hasTable = sql
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name='publication_catalog_obligations'",
          )
          .get();
        if (hasTable) {
          const nowSec = hosted.state.clock;
          const subId = "88888888-8888-4888-8888-888888888888";
          const jobId = "99999999-9999-4999-8999-999999999999";
          sql
            .prepare(
              `INSERT INTO community_accounts(account_id, author_id, created_at) VALUES(?,?,?)`,
            )
            .run(ownerAccountId, ownerAuthorId, nowSec);
          sql
            .prepare(
              `INSERT INTO media_submissions(
                submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
                metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
                object_key,upload_state,object_etag,created_at,sealed_at
              ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              subId,
              ownerAccountId,
              ownerAuthorId,
              postId,
              "idem-tg-linux-1",
              hashText("req-tg-linux-1"),
              JSON.stringify({
                title: postManifest.title,
                language: postManifest.language,
                rating: postManifest.rating,
                lyricsText: lyricsObj.sourceText,
              }),
              ownerWallet,
              JSON.stringify({ mode: "owner_curated" }),
              audioPin.sha256,
              audioBytes.byteLength,
              `submissions/${subId}/audio.mp3`,
              "sealed",
              "etag-tg-linux-1",
              nowSec,
              nowSec,
            );
          sql
            .prepare(
              `INSERT INTO publication_jobs(
                job_id,submission_id,input_hash,authority_json,phase,
                progress_json,revision,due_at,created_at,updated_at
              ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              jobId,
              subId,
              hashText("job-tg-linux-1"),
              JSON.stringify({
                policy: { version: CATALOG_OWNER_POLICY_VERSION },
              }),
              "published",
              JSON.stringify({ transactionHash: publishTxHash }),
              1,
              nowSec,
              nowSec,
              nowSec,
            );
          sql
            .prepare(
              `INSERT INTO publication_catalog_obligations(
                job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
              ) VALUES(?,?,?,?,?,?,?,?)`,
            )
            .run(
              jobId,
              intentJson,
              intentSha256,
              reservationId,
              "complete",
              JSON.stringify({ postId, transactionHash: publishTxHash }),
              JSON.stringify({
                transactionHash: publishTxHash,
                status: "success",
              }),
              JSON.stringify({ promoted: true, reservationId }),
            );
          seededD1Path = dbFile;
        }
      } finally {
        sql.close();
      }
    }
    assert.ok(seededD1Path, "expected initialized D1 application sqlite file");

    // Put admitted reference OggS clips for all 12 study lines into the real persisted workerd R2 directory
    // using the exact same R2BucketObject uniqueKey ("objects-v1-<scope>") and objectName ("objects-<scope>")
    // as renderFullNativeConfig.
    const parsedLines = studySourceLines(lyricsObj).lines.map(
      (entry) => entry.line,
    );
    assert.equal(parsedLines.length, 12);
    {
      const seedItems = parsedLines.map((line, idx) => ({
        key: publicReferenceAudioKey(line),
        bytesBase64: Buffer.from(makeOggBytes(`linux-ref-${idx}`)).toString(
          "base64",
        ),
        customMetadata: {
          communityid: line.communityId,
          postid: line.postId,
          lineid: line.lineId,
          lineversion: String(line.lineVersion),
          lyricrevision: String(line.lyricRevision),
        },
      }));
      const seedDataFile = join(root, "r2-seed.json");
      const seedWorkerFile = join(releaseRoot, "r2-seed.worker.mjs");
      const seedSock = join(root, "r2.sock");
      const seedCapnp = join(root, "r2-seed.capnp");
      await writeFile(seedDataFile, JSON.stringify(seedItems));
      await writeFile(
        seedWorkerFile,
        `export default {
  async fetch(_req, env) {
    const items = JSON.parse(env.SEED_ITEMS_JSON);
    for (const item of items) {
      const bin = Uint8Array.from(atob(item.bytesBase64), (c) => c.charCodeAt(0));
      await env.MEDIA.put(item.key, bin, { customMetadata: item.customMetadata });
    }
    return Response.json({ seeded: items.length });
  },
};\n`,
      );
      const q = (v: string) => JSON.stringify(v);
      const seedCapnpText = `using Workerd=import ${q(graph.schemaPath)};
const config :Workerd.Config=(extensions=[(modules=[
  (name="miniflare:shared",esModule=embed ${q(join(releaseRoot, "shared.worker.js"))}),
  (name="miniflare:zod",esModule=embed ${q(join(releaseRoot, "zod.worker.js"))})
])],services=[
  (name="media-entry",worker=(modules=[(name="entry.mjs",esModule=embed ${q(join(releaseRoot, "object-entry.worker.js"))})],compatibilityDate="2026-08-06",compatibilityFlags=["nodejs_compat","service_binding_extra_handlers"],bindings=[(name="MINIFLARE_NAMESPACE",text=${q("objects-" + durableScope)}),(name="MINIFLARE_OBJECT",durableObjectNamespace=(serviceName="media-backend",className="R2BucketObject"))],globalOutbound="deny")),
  (name="media-backend",worker=(modules=[(name="entry.mjs",esModule=embed ${q(join(releaseRoot, "bucket.worker.js"))})],compatibilityDate="2026-08-06",compatibilityFlags=["nodejs_compat","service_binding_extra_handlers","experimental"],bindings=[(name="MINIFLARE_BLOBS",service="object-storage")],durableObjectNamespaces=[(className="R2BucketObject",uniqueKey=${q("objects-v1-" + durableScope)},enableSql=true)],durableObjectStorage=(localDisk="object-storage"),globalOutbound="deny")),
  (name="object-storage",disk=(path=${q(dirs.objects)},writable=true,allowDotfiles=true)),
  (name="seed",worker=(modules=[(name="entry.mjs",esModule=embed ${q(seedWorkerFile)})],compatibilityDate="2026-08-06",bindings=[(name="MEDIA",r2Bucket="media-entry"),(name="SEED_ITEMS_JSON",text=embed ${q(seedDataFile)})],globalOutbound="deny")),
  (name="deny",network=(allow=[]))
],sockets=[(name="seed",address=${q("unix:" + seedSock)},http=(),service="seed")]);\n`;
      await writeFile(seedCapnp, seedCapnpText);
      const seedProc = await spawnWorkerd(seedCapnp, "r2-seed");
      const seedRes = await waitForUnixPost(seedSock, "/seed", 15_000);
      assert.equal(seedRes.status, 200, `r2 seed failed: ${seedProc.stderr()}`);
      assert.equal(
        (JSON.parse(seedRes.body) as { seeded: number }).seeded,
        12,
      );
      await stopWorkerd();
    }

    // Helper to boot real workerd in serve mode and open full-gateway via startup socket!
    const startServeBoot = async (
      label: string,
      overrides?: {
        botId?: string;
        botToken?: string;
        webhookSecret?: string;
        generation?: number;
      },
    ) => {
      if (overrides?.botToken !== undefined) {
        await writeFile(botTokenFile, overrides.botToken, { mode: 0o600 });
      }
      if (overrides?.webhookSecret !== undefined) {
        await writeFile(webhookSecretFile, overrides.webhookSecret, { mode: 0o600 });
      }
      if (overrides?.botId !== undefined) {
        const binding = graph.applicationBindings.find(
          (b) => b.name === "TELEGRAM_BOT_ID",
        );
        if (binding) binding.text = overrides.botId;
      }
      if (overrides?.generation !== undefined) {
        const binding = graph.applicationBindings.find(
          (b) => b.name === "TELEGRAM_BOT_GENERATION",
        );
        if (binding) binding.text = String(overrides.generation);
      }
      const bootId = randomBytes(32).toString("hex");
      const serveCapnp = join(root, `srv-${bootId.slice(0, 8)}.capnp`);
      await rm(graph.socket, { force: true });
      await writeFile(
        serveCapnp,
        renderFullNativeConfig(
          graph,
          "serve",
          bootId,
          nativeOriginalFile,
          graph.socket,
        ),
      );
      const proc = await spawnWorkerd(serveCapnp, label);
      let ready: { status: number; body: string };
      try {
        ready = await waitForUnixPost(graph.socket, "/initialize", 25_000);
      } catch (err) {
        throw new Error(
          `startup(${label}) failed: ${String(err)}\nstderr:\n${proc.stderr()}`,
        );
      }
      assert.equal(ready.status, 200, `startup failed: ${proc.stderr()}`);
      return proc;
    };

    const queryTelegramJournalRows = async (prefix: string) => {
      const sqliteFiles = (await findFilesRecursive(dirs.telegram)).filter((f) =>
        f.endsWith(".sqlite"),
      );
      const rows: Array<{ key: string; value: string }> = [];
      for (const file of sqliteFiles) {
        const sql = new DatabaseSync(file, { readOnly: true });
        try {
          const hasTable = sql
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name='telegram_journal'",
            )
            .get();
          if (!hasTable) continue;
          const found = sql
            .prepare(
              "SELECT key, value FROM telegram_journal WHERE key >= ? AND key < ?",
            )
            .all(prefix, prefix + "\uffff") as Array<{
            key: string;
            value: string;
          }>;
          rows.push(...found);
        } finally {
          sql.close();
        }
      }
      return rows;
    };

    const postWebhook = (payload: unknown, secret = WEBHOOK_SECRET) =>
      httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/telegram/webhook",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secret,
        },
        body: JSON.stringify(payload),
      });

    // Exercise file bindings through the installed gateway. The bucket already
    // has different bytes for every line, so a fallback cannot pass this check.
    const packDir = await mkdtemp(join(root, "clips-"));
    const postFile = join(packDir, "post.json");
    const referenceFile = join(packDir, "reference.json");
    const identity = {
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId,
      postId,
      lyricRevision: lyricsObj.revision,
    };
    const selected = {
      schema: "pirate.telegram-public-study-post/1",
      ...identity,
      origin,
      transactionHash: publishTxHash,
      manifestSha256: postManifestPin.sha256,
      lyricsSha256: lyricsPin.sha256,
      audioSha256: audioPin.sha256,
    };
    const clips = await Promise.all(
      parsedLines.slice(0, 2).map(async (line, i) => {
        const bytes = makeOggBytes(`packed-${i}`);
        await writeFile(join(packDir, line.lineId + ".ogg"), bytes, {
          mode: 0o600,
        });
        return {
          lineId: line.lineId,
          lineVersion: line.lineVersion,
          sha256: sha256(bytes),
          byteLength: bytes.length,
        };
      }),
    );
    const pins = {
      schema: "pirate.telegram-reference-audio-selection/1",
      ...identity,
      clips,
    };
    const postJson = JSON.stringify(selected);
    await writeFile(postFile, postJson, { mode: 0o600 });
    await writeFile(join(packDir, "pins.json"), JSON.stringify(pins), {
      mode: 0o600,
    });
    const { packTelegramReferences } = await import(
      "../deploy/linux/pack-telegram-references.ts"
    );
    await packTelegramReferences(packDir);
    const referenceJson = await readFile(referenceFile, "utf8");
    const packed = JSON.parse(referenceJson);
    const reference = (index = 0) =>
      httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: `/api/public/study-reference/${postId}/${parsedLines[index]!.lineId}`,
      });
    const originalBindings = graph.applicationBindings;
    graph.applicationBindings = [
      ...originalBindings,
      { name: "TELEGRAM_SELECTED_POST_JSON", file: postFile },
      { name: "TELEGRAM_REFERENCE_AUDIO_JSON", file: referenceFile },
    ];
    await t.test(
      "packed references serve only pinned bytes over HTTPS",
      async () => {
        await startServeBoot("packed");
        try {
          for (const index of [0, 1, 0]) {
            const response = await reference(index);
            assert.equal(response.status, 200);
            assert.equal(response.headers["content-type"], "audio/ogg");
            assert.equal(response.headers["cache-control"], "no-store");
            assert.equal(response.headers.etag, `"${clips[index]!.sha256}"`);
            assert.deepEqual(
              response.body,
              Buffer.from(makeOggBytes(`packed-${index}`)),
            );
          }
          assert.equal((await reference(2)).status, 404);
          assert.equal(
            (await postWebhook({ update_id: 899 }, "bad-secret")).status,
            403,
          );
        } finally {
          await stopWorkerd();
        }
      },
    );
    const stale = hashText("other-manifest");
    const foreign = hashText("other-community");
    for (const [label, post, audio, error] of [
      ["malformed post", "{", referenceJson, "telegram_selected_post_invalid"],
      ["empty audio", postJson, "", "telegram_reference_bundle_invalid"],
      ["malformed audio", postJson, "{", "telegram_reference_bundle_invalid"],
      [
        "invalid pins",
        postJson,
        JSON.stringify({ ...packed, selection: {} }),
        "telegram_reference_bundle_invalid",
      ],
      [
        "changed bytes",
        postJson,
        JSON.stringify({ ...packed, audio: [...packed.audio].reverse() }),
        "telegram_reference_bundle_invalid",
      ],
      [
        "wrong origin",
        JSON.stringify({ ...selected, origin: "https://other.example" }),
        referenceJson,
      ],
      [
        "wrong community",
        JSON.stringify({ ...selected, communityId: foreign }),
        JSON.stringify({
          ...packed,
          selection: { ...pins, communityId: foreign },
        }),
      ],
      [
        "stale manifest",
        JSON.stringify({ ...selected, manifestSha256: stale }),
        JSON.stringify({ ...packed, manifestSha256: stale }),
      ],
    ] as const) {
      await t.test(`reference rejects ${label}`, async (check) => {
        await writeFile(postFile, post);
        await writeFile(referenceFile, audio);
        await startServeBoot(label);
        try {
          const checkError = (
            response: Awaited<ReturnType<typeof httpsCall>>,
          ) => {
            assert.equal(response.status, error ? 503 : 404);
            assert.equal(response.headers["cache-control"], "no-store");
            assert.deepEqual(JSON.parse(response.body.toString()), {
              error: error ?? "public_reference_unavailable",
            });
          };
          await check.test("public GET", async () =>
            checkError(await reference()),
          );
          if (error) {
            await check.test("webhook", async () =>
              checkError(await postWebhook({ update_id: 899 })),
            );
          }
        } finally {
          await stopWorkerd();
        }
      });
    }
    graph.applicationBindings = originalBindings;

    // 3. Start REAL installed Linux workerd (Boot #1)!
    await startServeBoot("boot-1");
    const stored = await reference();
    assert.equal(stored.status, 200);
    assert.equal(
      stored.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.deepEqual(stored.body, Buffer.from(makeOggBytes("linux-ref-0")));

    // Verify wrong secret, GET method, and group chat update handling on real workerd.
    assert.equal(
      (await postWebhook({ update_id: 900 }, "bad-secret")).status,
      403,
    );
    assert.equal(
      (
        await httpsCall({
          port: listenPort,
          ca: tlsCa,
          serverName: originHost,
          host: originHost,
          path: "/api/telegram/webhook",
          method: "GET",
        })
      ).status,
      405,
    );
    const ignoredGroup = await postWebhook({
      update_id: 901,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -500, type: "group" },
        from: { id: 5001, is_bot: false },
        text: "/start",
      },
    });
    assert.equal(ignoredGroup.status, 200);
    assert.equal(
      (JSON.parse(ignoredGroup.body.toString("utf8")) as { ok: boolean }).ok,
      true,
    );
    assert.equal(telegramEvents.length, 0);

    // 4. Learner sends /start -> real workerd alarm delivers terse Songs picker + pin!
    const startUpdate = {
      update_id: 1001,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 5001, type: "private" },
        from: { id: 5001, is_bot: false },
        text: "/start",
      },
    };
    assert.equal((await postWebhook(startUpdate)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendMessage" && e.chatId === "5001",
        ) &&
        telegramEvents.some(
          (e) => e.method === "pinChatMessage" && e.chatId === "5001",
        ),
      15_000,
      "start_picker_and_pin",
    );
    const pickerEvent = telegramEvents.find(
      (e) => e.method === "sendMessage" && e.chatId === "5001",
    )!;
    const pinEvent = telegramEvents.find(
      (e) => e.method === "pinChatMessage" && e.chatId === "5001",
    )!;
    assert.ok(
      pickerEvent.text?.startsWith("Songs"),
      `expected terse Songs picker, got: ${pickerEvent.text}`,
    );
    assert.doesNotMatch(
      pickerEvent.text!,
      /Connect account|voice-access|consent|trial screen/i,
    );
    assert.equal(pinEvent.targetMessageId, pickerEvent.messageId);
    const inlineKeyboard = (
      pickerEvent.replyMarkup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard;
    assert.equal(
      inlineKeyboard.length,
      1,
      "signup-free picker must omit Connect account button",
    );
    assert.equal(inlineKeyboard[0]![0]!.text, "Harbor Study Song");
    const songCallbackData = inlineKeyboard[0]![0]!.callback_data!;
    assert.ok(songCallbackData);

    // 5. Learner picks the song -> real workerd alarm delivers combined ForceReply voice prompt with verified OggS bytes!
    const pickUpdate = {
      update_id: 1002,
      callback_query: {
        id: "cb-1002",
        from: { id: 5001, is_bot: false },
        data: songCallbackData,
        message: {
          message_id: pickerEvent.messageId!,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 5001, type: "private" },
          from: { id: Number(BOT_ID), is_bot: true },
        },
      },
    };
    assert.equal((await postWebhook(pickUpdate)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.filter(
          (e) => e.method === "sendVoice" && e.chatId === "5001",
        ).length >= 1,
      15_000,
      "first_voice_prompt",
    );
    const firstPrompt = telegramEvents.find(
      (e) => e.method === "sendVoice" && e.chatId === "5001",
    )!;
    assert.equal(firstPrompt.voiceMagic, "OggS");
    assert.ok(firstPrompt.caption?.startsWith("Say it back with a voice message:\n"));
    assert.deepEqual(firstPrompt.replyMarkup, {
      force_reply: true,
      selective: true,
    });
    const firstPromptLine = firstPrompt.caption!.slice("Say it back with a voice message:\n".length);

    // 6. Learner replies with an INCORRECT voice note first -> stays on the SAME lyric, zero transcript leaked!
    const privateWrongSentinel = "PRIVATE_LEARNER_MISTAKE_SENTINEL_9941";
    const wrongFileId = "voice-wrong-1";
    voiceBlobs.set(wrongFileId, makeOggBytes(wrongFileId));
    voiceTranscripts.set(wrongFileId, privateWrongSentinel);
    const wrongVoiceUpdate = {
      update_id: 1003,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 5001, type: "private" },
        from: { id: 5001, is_bot: false },
        reply_to_message: {
          message_id: firstPrompt.messageId!,
          from: { id: Number(BOT_ID), is_bot: true },
        },
        voice: {
          file_id: wrongFileId,
          file_unique_id: `uniq-${wrongFileId}`,
          duration: 2,
          mime_type: "audio/ogg",
          file_size: voiceBlobs.get(wrongFileId)!.byteLength,
        },
      },
    };
    assert.equal((await postWebhook(wrongVoiceUpdate)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.filter(
          (e) => e.method === "sendVoice" && e.chatId === "5001",
        ).length >= 2,
      15_000,
      "retry_same_line_prompt",
    );
    const incorrectVerdict = telegramEvents.find(
      (e) =>
        e.method === "sendMessage" &&
        e.chatId === "5001" &&
        e.text === "Incorrect. Try again.",
    );
    assert.ok(incorrectVerdict, "expected terse incorrect verdict");
    assert.ok(
      !JSON.stringify(telegramEvents).includes(privateWrongSentinel),
      "learner transcript must never leak into Telegram messages",
    );
    const retryPrompt = telegramEvents.filter(
      (e) => e.method === "sendVoice" && e.chatId === "5001",
    )[1]!;
    assert.equal(
      retryPrompt.caption!.slice("Say it back with a voice message:\n".length),
      firstPromptLine,
      "incorrect attempt must stay on the same lyric",
    );

    // 7. Learner completes all 10 exercises of the full lesson with correct voice replies!
    let nextUpdateId = 1004;
    let nextMsgId = 12;
    let completedVoiceUpdate: Record<string, unknown> | undefined;
    const firstLessonLines: string[] = [];
    for (let step = 0; step < 10; step++) {
      const prompts = telegramEvents.filter(
        (e) => e.method === "sendVoice" && e.chatId === "5001",
      );
      const currentPrompt = prompts.at(-1)!;
      const expectedLine = currentPrompt.caption!.slice("Say it back with a voice message:\n".length);
      firstLessonLines.push(expectedLine);
      const fileId = `voice-ok-${step}`;
      voiceBlobs.set(fileId, makeOggBytes(fileId));
      voiceTranscripts.set(fileId, expectedLine);
      const voiceUpdate = {
        update_id: nextUpdateId++,
        message: {
          message_id: nextMsgId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 5001, type: "private" },
          from: { id: 5001, is_bot: false },
          reply_to_message: {
            message_id: currentPrompt.messageId!,
            from: { id: Number(BOT_ID), is_bot: true },
          },
          voice: {
            file_id: fileId,
            file_unique_id: `uniq-${fileId}`,
            duration: 2,
            mime_type: "audio/ogg",
            file_size: voiceBlobs.get(fileId)!.byteLength,
          },
        },
      };
      if (step === 0) completedVoiceUpdate = voiceUpdate;
      const beforeVoiceCount = prompts.length;
      assert.equal((await postWebhook(voiceUpdate)).status, 200);
      if (step < 9) {
        await waitForCondition(
          () =>
            telegramEvents.filter(
              (e) => e.method === "sendVoice" && e.chatId === "5001",
            ).length >=
            beforeVoiceCount + 1,
          15_000,
          `prompt_after_line_${step + 1}`,
        );
      } else {
        await waitForCondition(
          () =>
            telegramEvents.some(
              (e) =>
                e.method === "sendMessage" &&
                e.chatId === "5001" &&
                e.text?.startsWith("Great work!"),
            ),
          15_000,
          "lesson_completed_result",
        );
      }
    }
    const resultEvent = telegramEvents.find(
      (e) =>
        e.method === "sendMessage" &&
        e.chatId === "5001" &&
        e.text?.startsWith("Great work!"),
    )!;
    assert.ok(resultEvent);
    const resultButtons = (
      resultEvent.replyMarkup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard;
    assert.equal(
      resultButtons[0]![0]!.text,
      "Songs",
      "signup-free completion must show Songs button, not Connect",
    );
    assert.equal(speechCallCount, 11, "1 incorrect + 10 correct voice replies");

    // 8. COLD WORKERD RESTART #1: verify zero new community accounts, zero private speech sentinel on disk, and exact 1 effect on redelivery!
    await stopWorkerd();

    {
      const d1Sql = new DatabaseSync(seededD1Path, { readOnly: true });
      try {
        const accountCount = (
          d1Sql
            .prepare("SELECT COUNT(*) AS c FROM community_accounts")
            .get() as { c: number }
        ).c;
        assert.equal(
          accountCount,
          1,
          "signup-free Telegram lesson must create zero additional community_accounts beyond the pre-existing song publisher",
        );
      } finally {
        d1Sql.close();
      }
    }
    const tgDiskFiles = await findFilesRecursive(dirs.telegram);
    assert.ok(
      tgDiskFiles.some((f) => f.endsWith(".sqlite")),
      "expected persisted SQLite Durable Object file under stateRoots.telegram",
    );
    for (const file of tgDiskFiles) {
      const raw = await readFile(file);
      assert.ok(
        !raw.includes(Buffer.from(privateWrongSentinel, "utf8")),
        `private transcript sentinel leaked into persisted file ${file}`,
      );
    }

    const eventsBeforeRestart = telegramEvents.length;
    const speechBeforeRestart = speechCallCount;
    await startServeBoot("boot-2");

    // Redeliver exact same /start, song pick, and voice answer after cold restart -> ZERO new effects!
    assert.equal((await postWebhook(startUpdate)).status, 200);
    assert.equal((await postWebhook(pickUpdate)).status, 200);
    assert.equal((await postWebhook(completedVoiceUpdate!)).status, 200);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      telegramEvents.length,
      eventsBeforeRestart,
      "redelivered updates after cold restart must produce zero duplicate Telegram deliveries",
    );
    assert.equal(
      speechCallCount,
      speechBeforeRestart,
      "redelivered voice update after cold restart must produce zero duplicate speech calls",
    );

    // Conflicting payload reusing update_id 1001 -> HTTP 409 telegram_update_conflict.
    const conflictRes = await postWebhook({
      ...startUpdate,
      message: { ...startUpdate.message, text: "/songs" },
    });
    assert.equal(conflictRes.status, 409);

    // Start second lesson after restart: guest practice history must prioritize the 2 previously unpractised lines!
    const unpractisedLines = new Set(
      parsedLines
        .map((l) => l.text)
        .filter((text) => !firstLessonLines.includes(text)),
    );
    assert.equal(unpractisedLines.size, 2);
    const songsBtnData = resultButtons[0]![0]!.callback_data!;
    assert.equal(
      (
        await postWebhook({
          update_id: nextUpdateId++,
          callback_query: {
            id: "cb-songs-2",
            from: { id: 5001, is_bot: false },
            data: songsBtnData,
            message: {
              message_id: resultEvent.messageId!,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 5001, type: "private" },
              from: { id: Number(BOT_ID), is_bot: true },
            },
          },
        })
      ).status,
      200,
    );
    // The new list comes below the result, and takes over the pin.
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "unpinChatMessage" && e.chatId === "5001",
        ),
      15_000,
      "second_songs_picker",
    );
    const pickers = telegramEvents.filter(
      (e) =>
        e.method === "sendMessage" &&
        e.chatId === "5001" &&
        e.text?.startsWith("Songs"),
    );
    assert.equal(pickers.length, 2);
    const secondPicker = pickers[1]!;
    assert.ok(secondPicker.messageId! > resultEvent.messageId!);
    assert.deepEqual(
      telegramEvents
        .filter(
          (e) =>
            ["pinChatMessage", "unpinChatMessage"].includes(e.method) &&
            e.chatId === "5001",
        )
        .map((e) => [e.method, e.targetMessageId]),
      [
        ["pinChatMessage", pickerEvent.messageId],
        ["pinChatMessage", secondPicker.messageId],
        ["unpinChatMessage", pickerEvent.messageId],
      ],
    );
    const songBtn2 = (
      secondPicker.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    const voiceCountBeforeLesson2 = telegramEvents.filter(
      (e) => e.method === "sendVoice" && e.chatId === "5001",
    ).length;
    assert.equal(
      (
        await postWebhook({
          update_id: nextUpdateId++,
          callback_query: {
            id: "cb-pick-2",
            from: { id: 5001, is_bot: false },
            data: songBtn2,
            message: {
              message_id: secondPicker.messageId!,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 5001, type: "private" },
              from: { id: Number(BOT_ID), is_bot: true },
            },
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.filter(
          (e) => e.method === "sendVoice" && e.chatId === "5001",
        ).length >=
        voiceCountBeforeLesson2 + 1,
      15_000,
      "lesson_2_first_prompt",
    );
    const lesson2FirstLine = telegramEvents
      .filter((e) => e.method === "sendVoice" && e.chatId === "5001")
      .at(-1)!
      .caption!.slice("Say it back with a voice message:\n".length);
    assert.ok(
      unpractisedLines.has(lesson2FirstLine),
      `expected second lesson to start on an unpractised line (${[...unpractisedLines].join(" | ")}), got: ${lesson2FirstLine}`,
    );

    // 9. COLD WORKERD RESTART #2 MID-DELIVERY: uncertain pin on learner #2 recovers with 1 picker and 1 pin!
    failPinOnceForChat = "5002";
    const learner2Start = {
      update_id: 2001,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 5002, type: "private" },
        from: { id: 5002, is_bot: false },
        text: "/start",
      },
    };
    assert.equal((await postWebhook(learner2Start)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendMessage" && e.chatId === "5002",
        ) && pinFailuresInjected === 1,
      15_000,
      "learner2_picker_sent_and_pin_failed_once",
    );
    const learner2Picker = telegramEvents.find(
      (e) => e.method === "sendMessage" && e.chatId === "5002",
    )!;
    await stopWorkerd();
    // The daily cleanup has run and set its next day. While the site is off,
    // that day comes and one message becomes eight days old.
    const [cleanupAt] = await queryTelegramJournalRows("cleanup-at");
    assert.ok(Number(cleanupAt?.value) > Date.now());
    const [oldUpdate] = await queryTelegramJournalRows("update:");
    const eightDaysAgo = Date.now() - 8 * 86_400_000;
    for (const file of await findFilesRecursive(dirs.telegram)) {
      if (!file.endsWith(".sqlite")) continue;
      const sql = new DatabaseSync(file);
      try {
        if (!sql.prepare("SELECT name FROM sqlite_schema WHERE name='telegram_journal'").get()) continue;
        sql.prepare("DELETE FROM telegram_journal WHERE key='cleanup-at'").run();
        sql.prepare("UPDATE telegram_journal SET value=json_set(value,'$.createdAt',?) WHERE key=?")
          .run(eightDaysAgo, oldUpdate!.key);
      } finally {
        sql.close();
      }
    }
    await startServeBoot("boot-3");
    // Redeliver /start after cold restart; alarm retries ONLY pin targeting original messageId!
    assert.equal((await postWebhook(learner2Start)).status, 200);
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "pinChatMessage" && e.chatId === "5002",
        ),
      15_000,
      "learner2_pin_recovered_after_restart",
    );
    assert.equal(
      telegramEvents.filter(
        (e) => e.method === "sendMessage" && e.chatId === "5002",
      ).length,
      1,
      "uncertain pin recovery across cold restart must not send a second Songs picker",
    );
    const learner2Pin = telegramEvents.find(
      (e) => e.method === "pinChatMessage" && e.chatId === "5002",
    )!;
    assert.equal(learner2Pin.targetMessageId, learner2Picker.messageId);
    const cleanupDeadline = Date.now() + 15_000;
    while ((await queryTelegramJournalRows("cleanup-at")).length === 0 && Date.now() < cleanupDeadline)
      await new Promise((resolve) => setTimeout(resolve, 200));
    const keptUpdates = (await queryTelegramJournalRows("update:")).map((row) => row.key);
    assert.ok(!keptUpdates.includes(oldUpdate!.key), "the old message is gone");
    assert.ok(keptUpdates.length > 0, "newer ones stay");

    // 10. DEFECT 1 REGRESSION LIVE ON WORKERD: HTTP 502 uncertain speech on chat 5004 settles cleanly, clears job-ready:, and allows retry!
    assert.equal(
      (
        await postWebhook({
          update_id: 4001,
          message: {
            message_id: 1,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 5004, type: "private" },
            from: { id: 5004, is_bot: false },
            text: "/start",
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendMessage" && e.chatId === "5004",
        ),
      15_000,
      "chat5004_picker",
    );
    const picker5004 = telegramEvents.find(
      (e) => e.method === "sendMessage" && e.chatId === "5004",
    )!;
    const pick5004Data = (
      picker5004.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    assert.equal(
      (
        await postWebhook({
          update_id: 4002,
          callback_query: {
            id: "cb-5004-pick",
            from: { id: 5004, is_bot: false },
            data: pick5004Data,
            message: {
              message_id: picker5004.messageId!,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 5004, type: "private" },
              from: { id: Number(BOT_ID), is_bot: true },
            },
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendVoice" && e.chatId === "5004",
        ),
      15_000,
      "chat5004_first_prompt",
    );
    const prompt5004 = telegramEvents.find(
      (e) => e.method === "sendVoice" && e.chatId === "5004",
    )!;
    const line5004 = prompt5004.caption!.slice("Say it back with a voice message:\n".length);
    const file502 = "voice-5004-502";
    voiceBlobs.set(file502, makeOggBytes(file502));
    failSpeech502Tags.add(file502);
    assert.equal(
      (
        await postWebhook({
          update_id: 4003,
          message: {
            message_id: 2,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 5004, type: "private" },
            from: { id: 5004, is_bot: false },
            reply_to_message: {
              message_id: prompt5004.messageId!,
              from: { id: Number(BOT_ID), is_bot: true },
            },
            voice: {
              file_id: file502,
              file_unique_id: `uniq-${file502}`,
              duration: 2,
              mime_type: "audio/ogg",
              file_size: voiceBlobs.get(file502)!.byteLength,
            },
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) =>
            e.method === "sendMessage" &&
            e.chatId === "5004" &&
            e.text ===
              "I couldn’t confirm that grade. Please record the line again.",
        ) &&
        telegramEvents.filter(
          (e) => e.method === "sendVoice" && e.chatId === "5004",
        ).length >= 2,
      15_000,
      "chat5004_unconfirmed_502_settled",
    );
    const retryPrompt5004 = telegramEvents
      .filter((e) => e.method === "sendVoice" && e.chatId === "5004")
      .at(-1)!;
    const file5004Ok = "voice-5004-ok";
    voiceBlobs.set(file5004Ok, makeOggBytes(file5004Ok));
    voiceTranscripts.set(file5004Ok, line5004);
    assert.equal(
      (
        await postWebhook({
          update_id: 4004,
          message: {
            message_id: 3,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 5004, type: "private" },
            from: { id: 5004, is_bot: false },
            reply_to_message: {
              message_id: retryPrompt5004.messageId!,
              from: { id: Number(BOT_ID), is_bot: true },
            },
            voice: {
              file_id: file5004Ok,
              file_unique_id: `uniq-${file5004Ok}`,
              duration: 2,
              mime_type: "audio/ogg",
              file_size: voiceBlobs.get(file5004Ok)!.byteLength,
            },
          },
        })
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) =>
            e.method === "sendMessage" &&
            e.chatId === "5004" &&
            e.text === "Correct",
        ),
      15_000,
      "chat5004_recovered_and_graded",
    );
    await stopWorkerd();
    assert.equal(
      (await queryTelegramJournalRows("job-ready:")).length,
      0,
      "job-ready: must be empty in persisted SQLite after HTTP 502 recovery",
    );

    // 11. DEFECT 2 REGRESSION LIVE ON WORKERD: Same-botId generation rotation (1 -> 2) preserves update_id deduplication!
    const webhookSecretGen2 = "W".repeat(48);
    const eventsBeforeGen2 = telegramEvents.length;
    const speechBeforeGen2 = speechCallCount;
    await startServeBoot("boot-4-gen2", {
      botId: BOT_ID,
      botToken: BOT_TOKEN,
      webhookSecret: webhookSecretGen2,
      generation: 2,
    });
    assert.equal((await postWebhook(learner2Start, WEBHOOK_SECRET)).status, 403);
    assert.equal(
      (await postWebhook(learner2Start, webhookSecretGen2)).status,
      200,
    );
    assert.equal(
      (await postWebhook(pickUpdate, webhookSecretGen2)).status,
      200,
    );
    assert.equal(
      (await postWebhook(completedVoiceUpdate!, webhookSecretGen2)).status,
      200,
    );
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      telegramEvents.length,
      eventsBeforeGen2,
      "replaying already-delivered updates after same-botId generation rotation must produce zero extra Telegram deliveries",
    );
    assert.equal(
      speechCallCount,
      speechBeforeGen2,
      "replaying already-delivered voice after same-botId generation rotation must produce zero speech calls",
    );

    // 12. DEFECT 3 REGRESSION LIVE ON WORKERD: 429-deferred pin on bot1 gen 2 retires cleanly on rotation to bot2 gen 3!
    failPinOnceForChat = "5003";
    failPinRetryAfter = 60;
    const pinFailuresBefore5003 = pinFailuresInjected;
    assert.equal(
      (
        await postWebhook(
          {
            update_id: 5001,
            message: {
              message_id: 1,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 5003, type: "private" },
              from: { id: 5003, is_bot: false },
              text: "/start",
            },
          },
          webhookSecretGen2,
        )
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) => e.method === "sendMessage" && e.chatId === "5003",
        ) && pinFailuresInjected === pinFailuresBefore5003 + 1,
      15_000,
      "chat5003_picker_sent_and_pin_429_deferred",
    );
    await stopWorkerd();
    assert.ok(
      (await queryTelegramJournalRows("outbox-ready:")).length >= 1,
      "expected deferred outbox-ready: row on disk before rotating to bot2",
    );

    const bot2Id = "9222969578";
    const bot2Token = `${bot2Id}:${"U".repeat(35)}`;
    const webhookSecretGen3 = "V".repeat(48);
    const eventsBeforeBot2Rotation = telegramEvents.length;
    await startServeBoot("boot-5-bot2-gen3", {
      botId: bot2Id,
      botToken: bot2Token,
      webhookSecret: webhookSecretGen3,
      generation: 3,
    });
    assert.equal(
      (await postWebhook(learner2Start, webhookSecretGen2)).status,
      403,
    );
    // Replaying bot1 callback and bot1 voice to bot2 must be ignored with 0 outbound effects.
    const wrongBotCb = await postWebhook(pickUpdate, webhookSecretGen3);
    assert.equal(wrongBotCb.status, 200);
    assert.equal(
      (JSON.parse(wrongBotCb.body.toString("utf8")) as { ignored?: string })
        .ignored,
      "telegram_callback_wrong_bot",
    );
    const wrongBotVoice = await postWebhook(
      completedVoiceUpdate!,
      webhookSecretGen3,
    );
    assert.equal(wrongBotVoice.status, 200);
    assert.equal(
      (JSON.parse(wrongBotVoice.body.toString("utf8")) as { ignored?: string })
        .ignored,
      "telegram_voice_wrong_bot",
    );
    // Active bot2 learner /start triggers alarm tick and delivers via bot2 token while retiring stale bot1 outbox-ready!
    assert.equal(
      (
        await postWebhook(
          {
            update_id: 7001,
            message: {
              message_id: 1,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 5005, type: "private" },
              from: { id: 5005, is_bot: false },
              text: "/start",
            },
          },
          webhookSecretGen3,
        )
      ).status,
      200,
    );
    await waitForCondition(
      () =>
        telegramEvents.some(
          (e) =>
            e.method === "pinChatMessage" &&
            e.chatId === "5005" &&
            e.botToken === bot2Token,
        ),
      15_000,
      "chat5005_bot2_delivered",
    );
    await waitForCondition(
      async () => {
        try {
          return (await queryTelegramJournalRows("outbox-ready:")).length === 0;
        } catch {
          return false;
        }
      },
      15_000,
      "chat5005_bot2_outbox_settled",
    );
    const postRotationEvents = telegramEvents.slice(eventsBeforeBot2Rotation);
    assert.equal(
      postRotationEvents.filter((e) => e.botToken === BOT_TOKEN).length,
      0,
      "retired bot1 token must receive zero outbound calls after rotation",
    );
    assert.equal(
      postRotationEvents.filter((e) => e.chatId === "5001").length,
      0,
      "wrong-bot callback and voice replay must produce zero outbound messages",
    );
    await stopWorkerd();
    assert.equal(
      (await queryTelegramJournalRows("outbox-ready:")).length,
      0,
      "persisted SQLite must have zero outbox-ready: rows after bot rotation retirement",
    );

    // 13. DEFECT 4 REGRESSION LIVE ON WORKERD: Booting with stale TELEGRAM_BOT_GENERATION=1 returns HTTP 409 JSON (not 500)!
    await startServeBoot("boot-6-stale-gen1", {
      botId: BOT_ID,
      botToken: BOT_TOKEN,
      webhookSecret: WEBHOOK_SECRET,
      generation: 1,
    });
    const staleGenRes = await postWebhook(startUpdate, WEBHOOK_SECRET);
    assert.equal(
      staleGenRes.status,
      409,
      `expected 409 telegram_generation_stale, got ${staleGenRes.status}: ${staleGenRes.body.toString("utf8")}`,
    );
    assert.equal(staleGenRes.headers["cache-control"], "no-store");
    assert.deepEqual(JSON.parse(staleGenRes.body.toString("utf8")), {
      error: "telegram_generation_stale",
    });
  },
);
