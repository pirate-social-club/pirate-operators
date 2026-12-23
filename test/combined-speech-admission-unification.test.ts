import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "../harness/local-miniflare.ts";
import { createWalletClient, defineChain, encodeFunctionData, http, sha256, type Address, type Hex } from "viem";
import { digest } from "../packages/protocol/index.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { ABSENT_REGISTRATION, validatePost } from "../packages/community/post-manifest.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import {
  CommunitySpeechAdmission,
  openExistingLocalSpeechAdmission,
  speechAdmissionObjectName,
  TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
  type SpeechAdmissionPolicy,
  type SpeechReservation,
} from "../services/study-speech-admission.ts";
import { TelegramSqlJournal } from "../services/telegram-store.ts";
import { TelegramTrialSpeech, type TelegramSpeechJob } from "../services/telegram-speech.ts";
import { trialDebitKey, trialQuotaKey } from "../services/telegram-trial-quota.ts";
import {
  applyWeb2TelegramToGraph,
  verifyWeb2TelegramSecretCustody,
} from "../deploy/linux/web2-telegram-release.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";

function makeMemorySqlStorage() {
  const db = new DatabaseSync(":memory:");
  const storage = {
    sql: {
      exec(sql: string, ...bindings: (number | string)[]) {
        const statement = db.prepare(sql);
        if (!statement.columns().length) {
          statement.run(...bindings);
          return { toArray: () => [] };
        }
        const rows = statement.all(...bindings);
        return {
          toArray: () => rows,
          one() {
            assert.equal(rows.length, 1);
            return rows[0];
          },
        };
      },
    },
    transactionSync<T>(fn: () => T) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    db,
    storage: storage as unknown as Pick<DurableObjectStorage, "sql" | "transactionSync">,
    close: () => db.close(),
  };
}

/** Minimal valid OGG/Opus-like payload accepted by readStudyAudio (>= 12 bytes, OggS magic). */
const SAMPLE_VOICE_AUDIO = new TextEncoder().encode("OggS\x00\x02sample-voice-payload-0123456789abcdef");

interface SentBotMessage {
  method: string;
  chatId?: number;
  text?: string;
  replyMarkup?: { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> };
  messageId: number;
}

interface SelectedPostFixture {
  selectedPostJson: string;
  postId: string;
  authorId: string;
  title: string;
  lyricsText: string;
  audioSha256: string;
  audioBytes: number;
  txHash: string;
  communityId: string;
  reservationId: string;
  intentSha256: string;
}

async function createCombinedMiniflareHarness(options: {
  evidenceDir: string;
  deployment: { origin: string; rpcUrl: string; ipfsGateways: readonly string[] };
  communityId: string;
  speechPolicy?: SpeechAdmissionPolicy;
  bindSpeechBudget?: boolean;
  bindSpeechConfig?: boolean;
  persistDir?: string;
  selectedPost: SelectedPostFixture;
  transcriptText?: string;
  holdSpeechGate?: () => Promise<void>;
  initialUpdateId?: number;
}) {
  const botId = "9711969501";
  const botToken = `${botId}:CombinedSpeechTestBot_0123456789abc`;
  const webhookSecret = "CombinedSpeechWebhookSecret_0123456789abcdef";

  const sentMessages: SentBotMessage[] = [];
  const speechCalls: Array<{ path: string; attempt: number }> = [];
  let nextMessageId = 100;

  const compiled = await build({
    stdin: {
      contents: `
        import { communityFetch, TelegramSignupFreeStateImplementation } from "./services/community-application.ts";
        import { SpeechBudget } from "./services/speech-budget.ts";
        import { reserveCommunitySpeech } from "./services/study-speech-reservation.ts";
        import { speechAdmissionObjectName, parseSpeechAdmissionPolicy } from "./services/study-speech-admission.ts";
        export { SpeechBudget };
        export class TelegramSignupFreeState extends TelegramSignupFreeStateImplementation {
          async fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === "/__test/inspect-local") {
              const hasTable = this.ctx.storage.sql
                .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='speech_reservations'")
                .toArray().length > 0;
              const localSpeechRowCount = hasTable
                ? this.ctx.storage.sql.exec("SELECT request_id FROM speech_reservations").toArray().length
                : 0;
              const hasJournal = this.ctx.storage.sql
                .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_journal'")
                .toArray().length > 0;
              const jobs = hasJournal
                ? this.ctx.storage.sql
                    .exec("SELECT key, value FROM telegram_journal WHERE key LIKE 'speech-job:%'")
                    .toArray()
                    .map((row) => JSON.parse(String(row.value)))
                : [];
              const quotas = hasJournal
                ? this.ctx.storage.sql
                    .exec("SELECT key, value FROM telegram_journal WHERE key LIKE 'trial-quota:%'")
                    .toArray()
                    .map((row) => ({ key: String(row.key), used: JSON.parse(String(row.value)) }))
                : [];
              const trials = hasJournal
                ? this.ctx.storage.sql
                    .exec("SELECT key, value FROM telegram_journal WHERE key LIKE 'trial:%'")
                    .toArray()
                    .map((row) => JSON.parse(String(row.value)))
                : [];
              return Response.json({ hasLocalSpeechTable: hasTable, localSpeechRowCount, jobs, quotas, trials });
            }
            return super.fetch(request);
          }
        }
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname.startsWith("/api/public/")) {
              return communityFetch(request, env);
            }
            if (url.pathname === "/api/telegram/webhook" && !url.search) {
              return env.TELEGRAM_SIGNUP_FREE.getByName("combined").fetch(request);
            }
            if (url.pathname === "/__test/inspect-local") {
              return env.TELEGRAM_SIGNUP_FREE.getByName("combined").fetch(request);
            }
            if (url.pathname === "/__test/web-reserve" && request.method === "POST") {
              const body = await request.json();
              try {
                const handle = await reserveCommunitySpeech(
                  env,
                  body.channel,
                  body.requestId,
                  body.payloadDigest,
                  body.units ?? 1,
                );
                if (body.resolveState) {
                  await handle.resolve(body.resolveState, { ok: true, requestId: body.requestId });
                }
                return Response.json({ ok: true });
              } catch (error) {
                return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 409 });
              }
            }
            if (url.pathname === "/__test/budget-reservation" && request.method === "POST") {
              const body = await request.json();
              const policy = parseSpeechAdmissionPolicy(env.SPEECH_ADMISSION_CONFIG);
              const budget = env.SPEECH_BUDGET.getByName(speechAdmissionObjectName(policy));
              const row = await budget.reservation(body.requestId);
              return Response.json({ row });
            }
            return new Response("not_found", { status: 404 });
          },
        };
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2024",
    external: ["node:*", "cloudflare:workers"],
    logLevel: "silent",
  });

  const persistRoot = options.persistDir ?? join(options.evidenceDir, "persist-" + randomBytes(4).toString("hex"));
  await mkdir(persistRoot, { recursive: true, mode: 0o700 });

  const bindings: Record<string, string> = {
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(options.deployment),
    TELEGRAM_BOT_ID: botId,
    TELEGRAM_BOT_GENERATION: "1",
    TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_WEBHOOK_SECRET: webhookSecret,
    TELEGRAM_SELECTED_POST_JSON: options.selectedPost.selectedPostJson,
    SPEECH_DAILY_LIMIT: "0",
  };
  if (options.bindSpeechConfig !== false && options.speechPolicy) {
    bindings.SPEECH_ADMISSION_CONFIG = JSON.stringify(options.speechPolicy);
  }

  const durableObjects: Record<string, { className: string; useSQLite: boolean }> = {
    TELEGRAM_SIGNUP_FREE: { className: "TelegramSignupFreeState", useSQLite: true },
  };
  if (options.bindSpeechBudget !== false && options.speechPolicy) {
    durableObjects.SPEECH_BUDGET = { className: "SpeechBudget", useSQLite: true };
  }

  const worker = new Miniflare({
    name: "combined-speech-worker",
    modules: true,
    script: compiled.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "combined-speech-db" },
    d1Persist: join(persistRoot, "d1"),
    r2Buckets: ["MEDIA"],
    durableObjects,
    durableObjectsPersist: join(persistRoot, "do"),
    bindings,
    serviceBindings: {
      COMMUNITY_PIN_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      MANAGED_RELEASE_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      COMMUNITY_SPEECH_SERVICE: async (request: MiniflareRequest) => {
        const url = new URL(request.url);
        if (options.holdSpeechGate) await options.holdSpeechGate();
        speechCalls.push({ path: url.pathname, attempt: speechCalls.length + 1 });
        return MiniflareResponse.json({
          text: options.transcriptText ?? "hold fast to the harbor lights",
          language_code: "en",
        });
      },
    },
    outboundService: async (request: MiniflareRequest) => {
      const url = new URL(request.url);
      if (url.origin === "https://api.telegram.org") {
        if (url.pathname === `/file/bot${botToken}/voice/sample.ogg`) {
          return new MiniflareResponse(SAMPLE_VOICE_AUDIO, {
            status: 200,
            headers: { "content-type": "audio/ogg" },
          });
        }
        assert(url.pathname.startsWith(`/bot${botToken}/`));
        const method = url.pathname.slice(`/bot${botToken}/`.length);
        const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
        if (method === "getFile") {
          const fileId = String(body.file_id ?? "");
          return MiniflareResponse.json({
            ok: true,
            result: {
              file_id: fileId,
              file_unique_id: fileId.replace(/^file-/, ""),
              file_size: SAMPLE_VOICE_AUDIO.byteLength,
              file_path: "voice/sample.ogg",
            },
          });
        }
        if (method === "sendMessage" || method === "editMessageText") {
          const messageId = nextMessageId++;
          sentMessages.push({
            method,
            chatId: body.chat_id !== undefined ? Number(body.chat_id) : undefined,
            text: typeof body.text === "string" ? body.text : undefined,
            replyMarkup: body.reply_markup as SentBotMessage["replyMarkup"],
            messageId,
          });
          return MiniflareResponse.json({ ok: true, result: { message_id: messageId } });
        }
        return MiniflareResponse.json({ ok: true, result: true });
      }
      const allowedOrigins = [
        new URL(options.deployment.rpcUrl).origin,
        ...options.deployment.ipfsGateways.map((gateway) => new URL(gateway).origin),
      ];
      if (allowedOrigins.includes(url.origin)) {
        const result = await fetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined,
        });
        return new MiniflareResponse(await result.arrayBuffer(), {
          status: result.status,
          headers: Object.fromEntries(result.headers),
        });
      }
      return new MiniflareResponse("unexpected_outbound", { status: 502 });
    },
  });

  try {
    const db = await worker.getD1Database("DB");
    const initialized = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='publication_catalog_obligations'")
      .first();
    if (!initialized) {
      const migrationNames = (await readdir("apps/community-wizard/infra/migrations"))
        .filter((n) => n.endsWith(".sql"))
        .sort();
      for (const name of migrationNames) {
        const migration = await readFile("apps/community-wizard/infra/migrations/" + name, "utf8");
        await db.exec(migration.replace(/--[^\n]*/g, "").replace(/\r?\n/g, " "));
      }
      const catalogSql = await readFile("packages/community/catalog-obligation.sql", "utf8");
      await db.exec(catalogSql.replace(/--[^\n]*/g, "").replace(/\r?\n/g, " "));
    }
    const sp = options.selectedPost;
    const nowSec = Math.floor(Date.now() / 1000);
    const subId = "88888888-8888-4888-8888-888888888888";
    const jobId = "99999999-9999-4999-8999-999999999999";
    const ownerAccountId = "owner-acct-1";
    await db.batch([
      db
        .prepare("INSERT OR IGNORE INTO community_accounts(account_id, author_id, created_at) VALUES(?,?,?)")
        .bind(ownerAccountId, sp.authorId, nowSec),
      db
        .prepare(
          `INSERT OR IGNORE INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,object_etag,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          subId,
          ownerAccountId,
          sp.authorId,
          sp.postId,
          "idem-combined-1",
          digest({ idem: "idem-combined-1" }),
          JSON.stringify({
            title: sp.title,
            language: "en",
            rating: "general",
            lyricsText: sp.lyricsText,
          }),
          "0x" + "51".repeat(20),
          JSON.stringify({ mode: "owner_curated" }),
          sp.audioSha256,
          sp.audioBytes,
          `submissions/${subId}/audio.mp3`,
          "sealed",
          "etag-combined-1",
          nowSec,
          nowSec,
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,
            progress_json,revision,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          jobId,
          subId,
          digest({ job: jobId }),
          JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
          "published",
          JSON.stringify({ transactionHash: sp.txHash }),
          1,
          nowSec,
          nowSec,
          nowSec,
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO publication_catalog_obligations(
            job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
          ) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .bind(
          jobId,
          JSON.stringify({ communityId: sp.communityId }),
          sp.intentSha256,
          sp.reservationId,
          "complete",
          JSON.stringify({ postId: sp.postId, transactionHash: sp.txHash }),
          JSON.stringify({ transactionHash: sp.txHash, status: "success" }),
          JSON.stringify({ promoted: true, reservationId: sp.reservationId }),
        ),
    ]);
  } catch (error) {
    await worker.dispose();
    throw error;
  }

  const proofCheck = await worker.dispatchFetch(
    `${options.deployment.origin}/api/public/posts/${options.selectedPost.postId}/proof`,
  );
  if (proofCheck.status !== 200) {
    const detail = await proofCheck.text();
    await worker.dispose();
    throw new Error(`selected post proof unavailable (${proofCheck.status}): ${detail}`);
  }

  let nextUpdateId = options.initialUpdateId ?? 1;
  const postWebhook = (payload: Record<string, unknown>) =>
    worker.dispatchFetch(options.deployment.origin + "/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": webhookSecret,
      },
      body: JSON.stringify({ update_id: nextUpdateId++, ...payload }),
    });

  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, label: string, timeoutMs = 15_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 40));
    }
    let localDiag = "";
    try {
      const res = await worker.dispatchFetch(options.deployment.origin + "/__test/inspect-local");
      if (res.ok) localDiag = `; local=${await res.text()}`;
    } catch {
      // ignore diagnostic errors
    }
    throw new Error(`timed out waiting for ${label}; sentMessages=${JSON.stringify(sentMessages.map((m) => ({ method: m.method, chatId: m.chatId, text: m.text })))}${localDiag}`);
  };

  const startGuestLesson = async (chatId: number) => {
    const startRes = await postWebhook({
      message: {
        message_id: nextUpdateId + 1000,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        from: { id: chatId, is_bot: false, first_name: "Guest" },
        text: "/start",
      },
    });
    assert.equal(startRes.status, 200, await startRes.clone().text());
    const picker = await waitFor(
      () =>
        sentMessages.find(
          (m) =>
            m.chatId === chatId &&
            m.replyMarkup?.inline_keyboard?.some((row) =>
              row.some((btn) => typeof btn.callback_data === "string" && btn.callback_data.length > 0),
            ),
        ),
      `song picker for chat ${chatId}`,
    );
    const callbackData = picker.replyMarkup!.inline_keyboard![0]![0]!.callback_data!;
    const pickRes = await postWebhook({
      callback_query: {
        id: `cb-${chatId}-${nextUpdateId}`,
        from: { id: chatId, is_bot: false, first_name: "Guest" },
        message: {
          message_id: picker.messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private" },
          from: { id: Number(botId), is_bot: true, first_name: "Bot" },
        },
        data: callbackData,
      },
    });
    assert.equal(pickRes.status, 200, await pickRes.clone().text());
    const promptMsg = await waitFor(
      () =>
        sentMessages.find(
          (m) => m.chatId === chatId && m.messageId > picker.messageId && typeof m.text === "string" && m.text.includes("hold fast"),
        ),
      `line 1 prompt for chat ${chatId}`,
    );
    return promptMsg;
  };

  const sendVoiceAnswer = async (chatId: number, replyToMessageId: number, fileUniqueId: string) => {
    const res = await postWebhook({
      message: {
        message_id: nextUpdateId + 2000,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        from: { id: chatId, is_bot: false, first_name: "Guest" },
        reply_to_message: {
          message_id: replyToMessageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private" },
          from: { id: Number(botId), is_bot: true, first_name: "Bot" },
        },
        voice: {
          file_id: `file-${fileUniqueId}`,
          file_unique_id: fileUniqueId,
          duration: 3,
          mime_type: "audio/ogg",
          file_size: SAMPLE_VOICE_AUDIO.byteLength,
        },
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
  };

  const inspectLocal = async () => {
    const res = await worker.dispatchFetch(options.deployment.origin + "/__test/inspect-local");
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as {
      hasLocalSpeechTable: boolean;
      localSpeechRowCount: number;
      jobs: TelegramSpeechJob[];
      quotas: Array<{ key: string; used: number }>;
      trials: Array<{ state: { currentIndex: number | null; takeNumber: number } }>;
    };
  };

  const webReserve = async (
    channel: "website-study" | "website-karaoke",
    requestId: string,
    units = 1,
    resolveState?: "succeeded" | "refused",
  ) => {
    const res = await worker.dispatchFetch(options.deployment.origin + "/__test/web-reserve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel,
        requestId,
        payloadDigest: digest({ requestId }),
        units,
        resolveState,
      }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string } };
  };

  const budgetReservation = async (requestId: string) => {
    const res = await worker.dispatchFetch(options.deployment.origin + "/__test/budget-reservation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { row: SpeechReservation | null }).row;
  };

  return {
    worker,
    persistRoot,
    sentMessages,
    speechCalls,
    postWebhook,
    startGuestLesson,
    sendVoiceAnswer,
    inspectLocal,
    webReserve,
    budgetReservation,
    waitFor,
    close: () => worker.dispose(),
  };
}

async function prepareSelectedPostFixture(services: Awaited<ReturnType<typeof managedServicesFixture>>): Promise<SelectedPostFixture> {
  const { preparePin } = await import("../packages/community/ipfs.ts");
  const { canonical, hashJson, hashText } = await import("../packages/community/common.ts");
  const deployment = services.registration.deployment;
  const communityId = deployment.directoryProfile.communityId as Hex;
  const postsContract = deployment.posts.address as Address;
  const postId = hashText("post-harbor-lights") as Hex;
  const authorId = hashText("fixture-author-harbor") as Hex;
  const lyrics = createLyrics(
    { chainId: 6343, postsContract, communityId, postId },
    [
      "hold fast to the harbor lights",
      "steer through the quiet night",
      "watch the tide turn on the pier",
      "bring the morning vessel near",
    ].join("\n"),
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
    authorId,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: Math.floor(Date.now() / 1000) - 60,
    title: "Harbor Lights",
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
      evidenceSha256: hashText("harbor-lights-ev") as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
    registration: ABSENT_REGISTRATION,
    terms: { revision: 1, allowsDerivatives: false },
    recognition: {
      namespace: services.chain.current().policies.recognition!.namespace as Hex,
      profileSha256: services.chain.current().policies.recognition!.sha256 as Hex,
      intentSha256: hashText("harbor-lights-intent") as Hex,
      reservationId: hashText("harbor-lights-res") as Hex,
      recordingId: hashText("harbor-lights-rec") as Hex,
    },
  });
  const postBytes = new TextEncoder().encode(canonical(post));
  const postPin = await preparePin(postBytes, "application/json");
  services.chain.contents.set(lyricsPin.uri.slice(7), lyricsBytes);
  services.chain.contents.set(audioPin.uri.slice(7), audioBytes);
  services.chain.contents.set(postPin.uri.slice(7), postBytes);

  const localChain = defineChain({
    id: 6343,
    name: "megaeth-fixture",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [deployment.rpcUrl] } },
  });
  const publisherWallet = createWalletClient({
    account: web2Publisher,
    chain: localChain,
    transport: http(deployment.rpcUrl, { retryCount: 0 }),
  });
  const txHash = await publisherWallet.sendTransaction({
    to: postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        communityId,
        postId,
        0n,
        1n,
        authorId,
        0,
        postPin.sha256 as Hex,
        postPin.uri,
      ],
    }),
    gasPrice: 1000000n,
  });
  const receipt = await services.chain.client.waitForTransactionReceipt({ hash: txHash });
  assert.equal(receipt.status, "success");
  await fetch(deployment.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_mine", params: ["0x40", "0x0"] }),
  });

  const reservationId = hashText("harbor-lights-res") as Hex;
  const intentSha256 = hashText("harbor-lights-intent") as Hex;
  const selectedPostJson = JSON.stringify({
    schema: "pirate.telegram-public-study-post/1",
    origin: deployment.origin,
    chainId: 6343,
    communityId,
    postsContract,
    postId,
    transactionHash: txHash,
    manifestSha256: hashJson(post),
    audioSha256: audioPin.sha256,
    lyricsSha256: lyricsPin.sha256,
    lyricRevision: lyrics.revision,
  });
  return {
    selectedPostJson,
    postId,
    authorId,
    title: post.title,
    lyricsText: lyrics.sourceText,
    audioSha256: audioPin.sha256,
    audioBytes: audioBytes.byteLength,
    txHash,
    communityId,
    reservationId,
    intentSha256,
  };
}

test("combined install enforces signed telegramTrialUnits: 0 via SPEECH_BUDGET without calling provider or costing a take", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidenceDir = await mkdtemp(join(tmpdir(), "combined-speech-zero-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidenceDir });
  t.after(async () => {
    await services.close();
    await rm(evidenceDir, { recursive: true, force: true });
  });

  const deployment = services.registration.deployment;
  const communityId = deployment.directoryProfile.communityId;
  const selectedPost = await prepareSelectedPostFixture(services);
  const policy: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "combined-zero-gen-1",
    dailyUnits: 10,
    websiteStudyReservedUnits: 4,
    telegramTrialUnits: 0,
  };

  const h = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: policy,
    selectedPost,
  });
  t.after(() => h.close());

  const prompt = await h.startGuestLesson(71001);
  await h.sendVoiceAnswer(71001, prompt.messageId, "voice-zero-1");

  const inspected = await h.waitFor(async () => {
    const state = await h.inspectLocal();
    return state.jobs.length === 1 && state.jobs[0]!.state === "applied" ? state : null;
  }, "refused zero-budget guest job to apply");

  // 1. Speech provider was NEVER called.
  assert.equal(h.speechCalls.length, 0, "telegramTrialUnits: 0 must refuse before calling speech provider");
  // 2. Job refused with capacity failure and bound to the signed SPEECH_BUDGET keyGeneration.
  const job = inspected.jobs[0]!;
  assert.equal(job.failure, "speech_capacity_unavailable");
  assert.equal(job.reservation?.keyGeneration, "combined-zero-gen-1");
  assert.equal(job.reservation?.started, false);
  // 3. Guest lost NO take and per-user daily trial debit was refunded.
  assert.equal(inspected.trials[0]!.state.currentIndex, 0);
  assert.equal(inspected.trials[0]!.state.takeNumber, 1, "zero-budget refusal must cost the guest no take");
  assert.equal(inspected.quotas.every((q) => q.used === 0), true, "unsent trial quota debit must be refunded");
  // 4. Fresh combined install never created a local speech_reservations table in Telegram DO SQLite.
  assert.equal(inspected.hasLocalSpeechTable, false);
  // 5. SPEECH_BUDGET has zero telegram-trial row for this refused attempt, while website Study works normally.
  assert.equal(await h.budgetReservation(`telegram:${job.id}:0`), null);
  assert.equal((await h.webReserve("website-study", "study-zero-1", 4, "succeeded")).status, 200);
  const studyRow = await h.budgetReservation("study-zero-1");
  assert.equal(studyRow?.channel, "website-study");
  assert.equal(studyRow?.state, "succeeded");
});

test("combined install unifies Telegram guest trial and website Study/Karaoke on SPEECH_BUDGET with websiteStudyReservedUnits protection", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidenceDir = await mkdtemp(join(tmpdir(), "combined-speech-pos-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidenceDir });
  t.after(async () => {
    await services.close();
    await rm(evidenceDir, { recursive: true, force: true });
  });

  const deployment = services.registration.deployment;
  const communityId = deployment.directoryProfile.communityId;
  const selectedPost = await prepareSelectedPostFixture(services);

  // Case A: dailyUnits=5, websiteStudyReservedUnits=2, telegramTrialUnits=3.
  // 2 concurrent website-karaoke reservations + 2 concurrent Telegram guest voice submissions
  // compete for the 3 non-Study units without assuming channel priority:
  // under ANY legal interleaving, exactly 3 of the 4 win and 1 is refused by
  // websiteStudyReservedUnits with zero extra provider calls and no lost guest take,
  // and website-study still claims both reserved units!
  const policyA: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "combined-pos-gen-1",
    dailyUnits: 5,
    websiteStudyReservedUnits: 2,
    telegramTrialUnits: 3,
  };
  const hA = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: policyA,
    selectedPost,
  });
  t.after(() => hA.close());

  const prompt1 = await hA.startGuestLesson(72001);
  const prompt2 = await hA.startGuestLesson(72002);

  // Race 2 website-karaoke requests concurrently against 2 Telegram guest voice answers.
  const [karaoke1, karaoke2] = await Promise.all([
    hA.webReserve("website-karaoke", "karaoke-1", 1, "succeeded"),
    hA.webReserve("website-karaoke", "karaoke-2", 1, "succeeded"),
    hA.sendVoiceAnswer(72001, prompt1.messageId, "voice-pos-1"),
    hA.sendVoiceAnswer(72002, prompt2.messageId, "voice-pos-2"),
  ]);

  const settledA = await hA.waitFor(async () => {
    const state = await hA.inspectLocal();
    return state.jobs.length === 2 && state.jobs.every((j) => j.state === "applied") ? state : null;
  }, "both concurrent guest jobs to apply");

  const karaokeResults = [
    { id: "karaoke-1", res: karaoke1 },
    { id: "karaoke-2", res: karaoke2 },
  ];
  const karaokeWins = karaokeResults.filter((k) => k.res.status === 200);
  const karaokeRefused = karaokeResults.filter((k) => k.res.status !== 200);
  for (const refused of karaokeRefused) {
    assert.equal(refused.res.status, 409);
    assert.equal(refused.res.body.error, "speech_website_capacity_reserved");
  }

  const succeededJobs = settledA.jobs.filter((j) => j.failure === null);
  const refusedJobs = settledA.jobs.filter((j) => j.failure === "speech_capacity_unavailable");
  assert.equal(succeededJobs.length + refusedJobs.length, 2);
  assert.equal(
    karaokeWins.length + succeededJobs.length,
    3,
    "total non-Study winners must equal dailyUnits - websiteStudyReservedUnits (3)",
  );
  assert.equal(karaokeRefused.length + refusedJobs.length, 1);
  assert.equal(hA.speechCalls.length, succeededJobs.length, "provider calls must match winning guest attempts exactly");
  assert.equal(settledA.hasLocalSpeechTable, false);

  // SPEECH_BUDGET records winning telegram-trial and website-karaoke rows in the same DO,
  // and zero rows for refused attempts.
  for (const job of succeededJobs) {
    const trialRow = await hA.budgetReservation(`telegram:${job.id}:0`);
    assert.equal(trialRow?.channel, "telegram-trial");
    assert.equal(trialRow?.keyGeneration, "combined-pos-gen-1");
    assert.equal(trialRow?.state, "succeeded");
  }
  for (const job of refusedJobs) {
    assert.equal(await hA.budgetReservation(`telegram:${job.id}:0`), null);
  }
  for (const k of karaokeWins) {
    assert.equal((await hA.budgetReservation(k.id))?.channel, "website-karaoke");
  }
  for (const k of karaokeRefused) {
    assert.equal(await hA.budgetReservation(k.id), null);
  }

  // Website Study's 2 reserved units are fully protected and claimable!
  assert.equal((await hA.webReserve("website-study", "study-res-1", 2, "succeeded")).status, 200);
  assert.equal((await hA.budgetReservation("study-res-1"))?.channel, "website-study");
  const overDaily = await hA.webReserve("website-study", "study-over", 1);
  assert.equal(overDaily.status, 409);
  assert.equal(overDaily.body.error, "speech_budget_exhausted");

  // Case A2 (deterministic): reserve 2 website-karaoke units first, then release 2 Telegram guests
  // competing for the single remaining non-Study unit so exactly 1 guest succeeds and 1 is refused
  // with zero provider call and no lost take.
  const policyA2: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "combined-det-gen-1",
    dailyUnits: 5,
    websiteStudyReservedUnits: 2,
    telegramTrialUnits: 3,
  };
  const hA2 = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: policyA2,
    selectedPost,
  });
  t.after(() => hA2.close());
  assert.equal((await hA2.webReserve("website-karaoke", "det-k-1", 1, "succeeded")).status, 200);
  assert.equal((await hA2.webReserve("website-karaoke", "det-k-2", 1, "succeeded")).status, 200);
  const dp1 = await hA2.startGuestLesson(72101);
  const dp2 = await hA2.startGuestLesson(72102);
  await Promise.all([
    hA2.sendVoiceAnswer(72101, dp1.messageId, "voice-det-1"),
    hA2.sendVoiceAnswer(72102, dp2.messageId, "voice-det-2"),
  ]);
  const settledA2 = await hA2.waitFor(async () => {
    const state = await hA2.inspectLocal();
    return state.jobs.length === 2 && state.jobs.every((j) => j.state === "applied") ? state : null;
  }, "deterministic competing guest jobs");
  assert.equal(hA2.speechCalls.length, 1);
  assert.equal(settledA2.jobs.filter((j) => j.failure === null).length, 1);
  assert.equal(settledA2.jobs.filter((j) => j.failure === "speech_capacity_unavailable").length, 1);
  assert.equal((await hA2.webReserve("website-study", "det-study-1", 2, "succeeded")).status, 200);

  // Case B: telegramTrialUnits cap (dailyUnits=10, websiteStudyReservedUnits=2, telegramTrialUnits=1)
  // stops a 2nd guest at 1 trial call while website-karaoke still has capacity.
  const policyB: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "combined-trialcap-gen-1",
    dailyUnits: 10,
    websiteStudyReservedUnits: 2,
    telegramTrialUnits: 1,
  };
  const hB = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: policyB,
    selectedPost,
  });
  t.after(() => hB.close());

  const pB1 = await hB.startGuestLesson(73001);
  await hB.sendVoiceAnswer(73001, pB1.messageId, "voice-cap-1");
  await hB.waitFor(async () => {
    const state = await hB.inspectLocal();
    return state.jobs.length === 1 && state.jobs[0]!.state === "applied" ? state : null;
  }, "first guest job under trial cap");
  assert.equal(hB.speechCalls.length, 1);

  const pB2 = await hB.startGuestLesson(73002);
  await hB.sendVoiceAnswer(73002, pB2.messageId, "voice-cap-2");
  const settledB = await hB.waitFor(async () => {
    const state = await hB.inspectLocal();
    return state.jobs.length === 2 && state.jobs.every((j) => j.state === "applied") ? state : null;
  }, "second guest job refused by telegramTrialUnits cap");
  assert.equal(hB.speechCalls.length, 1, "2nd guest must be refused by telegramTrialUnits=1 without calling provider");
  assert.equal(settledB.jobs.filter((j) => j.failure === "speech_capacity_unavailable").length, 1);
  // Website Karaoke still has remaining capacity on the same SPEECH_BUDGET DO.
  assert.equal((await hB.webReserve("website-karaoke", "karaoke-b-1", 3, "succeeded")).status, 200);
});

test("standalone Telegram-only install remains on local ledger and half-configured combined bindings fail closed", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidenceDir = await mkdtemp(join(tmpdir(), "combined-speech-standalone-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidenceDir });
  t.after(async () => {
    await services.close();
    await rm(evidenceDir, { recursive: true, force: true });
  });

  const deployment = services.registration.deployment;
  const communityId = deployment.directoryProfile.communityId;
  const selectedPost = await prepareSelectedPostFixture(services);

  // 1. Standalone Telegram-only (neither SPEECH_ADMISSION_CONFIG nor SPEECH_BUDGET bound) works normally.
  const standalone = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    selectedPost,
  });
  t.after(() => standalone.close());

  const prompt = await standalone.startGuestLesson(74001);
  await standalone.sendVoiceAnswer(74001, prompt.messageId, "voice-standalone-1");
  const inspected = await standalone.waitFor(async () => {
    const state = await standalone.inspectLocal();
    return state.jobs.length === 1 && state.jobs[0]!.state === "applied" ? state : null;
  }, "standalone guest job to apply");
  assert.equal(standalone.speechCalls.length, 1);
  assert.equal(inspected.jobs[0]!.failure, null);
  assert.equal(inspected.jobs[0]!.reservation?.keyGeneration, TELEGRAM_LOCAL_SPEECH_KEY_GENERATION);
  assert.equal(inspected.hasLocalSpeechTable, true);

  // 2. SPEECH_ADMISSION_CONFIG without SPEECH_BUDGET fails closed with 503.
  const halfConfigOnly = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: {
      communityId,
      keyGeneration: "half-gen",
      dailyUnits: 10,
      websiteStudyReservedUnits: 2,
      telegramTrialUnits: 2,
    },
    bindSpeechBudget: false,
    selectedPost,
  });
  t.after(() => halfConfigOnly.close());
  const halfRes1 = await halfConfigOnly.postWebhook({
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 74002, type: "private" },
      from: { id: 74002, is_bot: false, first_name: "Guest" },
      text: "/start",
    },
  });
  assert.equal(halfRes1.status, 503);
  assert.equal((await halfRes1.json() as { error: string }).error, "speech_budget_unconfigured");

  // 2b. SPEECH_BUDGET without SPEECH_ADMISSION_CONFIG fails closed with 503.
  const halfBudgetOnly = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: {
      communityId,
      keyGeneration: "half-budget-gen",
      dailyUnits: 10,
      websiteStudyReservedUnits: 2,
      telegramTrialUnits: 2,
    },
    bindSpeechConfig: false,
    selectedPost,
  });
  t.after(() => halfBudgetOnly.close());
  const halfRes1b = await halfBudgetOnly.postWebhook({
    message: {
      message_id: 11,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 74004, type: "private" },
      from: { id: 74004, is_bot: false, first_name: "Guest" },
      text: "/start",
    },
  });
  assert.equal(halfRes1b.status, 503);
  assert.equal((await halfRes1b.json() as { error: string }).error, "speech_admission_unconfigured");

  // 3. SPEECH_ADMISSION_CONFIG for wrong communityId fails closed with 503.
  const wrongCommunity = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    speechPolicy: {
      communityId: "0x" + "9".repeat(64),
      keyGeneration: "wrong-comm-gen",
      dailyUnits: 10,
      websiteStudyReservedUnits: 2,
      telegramTrialUnits: 2,
    },
    selectedPost,
  });
  t.after(() => wrongCommunity.close());
  const halfRes2 = await wrongCommunity.postWebhook({
    message: {
      message_id: 2,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 74003, type: "private" },
      from: { id: 74003, is_bot: false, first_name: "Guest" },
      text: "/start",
    },
  });
  assert.equal(halfRes2.status, 503);
  assert.equal((await halfRes2.json() as { error: string }).error, "telegram_speech_admission_wrong_community");
});

test("switching from local ledger to SPEECH_BUDGET preserves and resolves every in-flight local reservation cleanly across restart", async () => {
  const communityId = "0x" + "a".repeat(64);
  const sharedKeyGen = "shared-gen-1";
  const now = () => 1794000000000;
  const audioDigest = sha256(SAMPLE_VOICE_AUDIO);

  function makeJob(id: string, overrides: Partial<TelegramSpeechJob>): TelegramSpeechJob {
    return {
      id,
      actor: {
        communityId,
        botId: "9711969501",
        generation: 1,
        userId: "55001",
        chatId: "55001",
      },
      lessonId: "lesson-1",
      promptKey: "prompt-1",
      line: {
        chainId: 6343,
        postsContract: "0x" + "1".repeat(40),
        communityId,
        postId: "post-harbor-lights",
        lyricRevision: 1,
        lineId: "line-1",
        lineVersion: 1,
        text: "hold fast to the harbor lights",
        language: "en",
        manifestDigest: digest({ song: "post-harbor-lights" }),
      },
      policy: "script_aware_token_phonetic_v4",
      presentation: 1,
      take: 1,
      voice: {
        fileId: "file-1",
        fileUniqueId: "uniq-1",
        durationMs: 3000,
        contentType: "audio/ogg",
        reportedBytes: SAMPLE_VOICE_AUDIO.byteLength,
      },
      audioDigest,
      reservedDay: Math.floor(now() / 86400_000),
      acceptedAt: now() - 5000,
      durationMs: 3000,
      state: "queued",
      retry: 0,
      nextAt: now() - 1000,
      finishedAt: null,
      grade: null,
      failure: null,
      ...overrides,
    };
  }

  // Case 1: unsent dispatching (submissionStarted=false) with local reserved row ->
  // switch to SPEECH_BUDGET with telegramTrialUnits=0 -> releases local row, refuses on
  // SPEECH_BUDGET with ZERO provider calls, refunds trial debit!
  {
    const localSql = makeMemorySqlStorage();
    const sharedSql = makeMemorySqlStorage();
    try {
      const localAdmission = new CommunitySpeechAdmission(
        localSql.storage,
        {
          communityId,
          keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
          dailyUnits: 61,
          websiteStudyReservedUnits: 1,
          telegramTrialUnits: 60,
        },
        now,
      );
      const sharedAdmission = new CommunitySpeechAdmission(
        sharedSql.storage,
        {
          communityId,
          keyGeneration: sharedKeyGen,
          dailyUnits: 10,
          websiteStudyReservedUnits: 4,
          telegramTrialUnits: 0,
        },
        now,
        { allowLegacyWidening: false },
      );
      const journal = new TelegramSqlJournal(localSql.storage);
      const job = makeJob("job-unsent-0", {
        state: "dispatching",
        dispatchToken: "tok-1",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      journal.set(`speech-job:${job.id}`, job);
      journal.set(trialQuotaKey(job.actor, job.reservedDay), 1);
      journal.set(trialDebitKey(job.id), { actor: job.actor, lessonId: job.lessonId, day: job.reservedDay });
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${job.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });

      let providerCalls = 0;
      const speech = new TelegramTrialSpeech({
        store: journal,
        config: { communityId, keyGeneration: sharedKeyGen, sharedAdmission: true },
        admission: sharedAdmission,
        legacyAdmission: openExistingLocalSpeechAdmission(localSql.storage, communityId),
        transcriber: {
          providerRetention: "stored" as const,
          async transcribe() {
            providerCalls += 1;
            throw new Error("must_not_call_provider");
          },
        },
        files: {
          async read() {
            return new Request("https://audio.internal/sample.ogg", {
              method: "POST",
              headers: {
                "content-type": "audio/ogg",
                "x-study-duration-ms": "3000",
              },
              body: SAMPLE_VOICE_AUDIO,
            });
          },
        },
        permit: () => {},
        beforeSubmission: () => {},
        now,
      });

      const result = await speech.work(job.id);
      assert.equal(providerCalls, 0);
      assert.equal(result.state, "refused");
      assert.equal(result.failure, "speech_capacity_unavailable");
      assert.equal(localAdmission.get(`telegram:${job.id}:0`)?.state, "refused");
      assert.equal(sharedAdmission.get(`telegram:${job.id}:0`), null);
      assert.equal(journal.get<number>(trialQuotaKey(job.actor, job.reservedDay)), 0);
    } finally {
      localSql.close();
      sharedSql.close();
    }
  }

  // Case 2: settling (already transcribed before switch) + releasing + uncertain (already submitted) +
  // queued (started=false) all complete cleanly after switching to SPEECH_BUDGET!
  {
    const localSql = makeMemorySqlStorage();
    const sharedSql = makeMemorySqlStorage();
    try {
      const localAdmission = new CommunitySpeechAdmission(
        localSql.storage,
        {
          communityId,
          keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
          dailyUnits: 61,
          websiteStudyReservedUnits: 1,
          telegramTrialUnits: 60,
        },
        now,
      );
      const sharedAdmission = new CommunitySpeechAdmission(
        sharedSql.storage,
        {
          communityId,
          keyGeneration: sharedKeyGen,
          dailyUnits: 10,
          websiteStudyReservedUnits: 2,
          telegramTrialUnits: 5,
        },
        now,
        { allowLegacyWidening: false },
      );
      const journal = new TelegramSqlJournal(localSql.storage);

      // 2a. settling job (provider already succeeded before switch)
      const settlingJob = makeJob("job-settling", {
        state: "settling",
        dispatchToken: "tok-s",
        submissionStarted: true,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
        resolution: { state: "succeeded", evidenceDigest: digest({ transcript: "hold fast" }) },
        grade: { passed: true, score: 1, expected: "hold fast", heard: "hold fast" } as unknown as TelegramSpeechJob["grade"],
      });
      journal.set(`speech-job:${settlingJob.id}`, settlingJob);
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${settlingJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });
      localAdmission.dispatch(`telegram:${settlingJob.id}:0`);

      // 2b. releasing job (cancelled before switch)
      const releasingJob = makeJob("job-releasing", {
        state: "releasing",
        releaseTo: "cancelled",
        dispatchToken: "tok-r",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      journal.set(`speech-job:${releasingJob.id}`, releasingJob);
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${releasingJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });

      // 2c. uncertain job (submissionStarted=true before switch)
      const uncertainJob = makeJob("job-uncertain", {
        state: "uncertain",
        dispatchToken: "tok-u",
        submissionStarted: true,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      journal.set(`speech-job:${uncertainJob.id}`, uncertainJob);
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${uncertainJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });
      localAdmission.dispatch(`telegram:${uncertainJob.id}:0`);

      // 2d. queued job (started=false before switch)
      const queuedJob = makeJob("job-queued", {
        state: "queued",
        audioDigest: null,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: false },
      });
      journal.set(`speech-job:${queuedJob.id}`, queuedJob);

      let providerCalls = 0;
      const speech = new TelegramTrialSpeech({
        store: journal,
        config: { communityId, keyGeneration: sharedKeyGen, sharedAdmission: true },
        admission: sharedAdmission,
        legacyAdmission: openExistingLocalSpeechAdmission(localSql.storage, communityId),
        transcriber: {
          providerRetention: "stored" as const,
          async transcribe() {
            providerCalls += 1;
            return {
              text: "hold fast to the harbor lights",
              language: "en",
            };
          },
        },
        files: {
          async read() {
            return new Request("https://audio.internal/sample.ogg", {
              method: "POST",
              headers: {
                "content-type": "audio/ogg",
                "x-study-duration-ms": "3000",
              },
              body: SAMPLE_VOICE_AUDIO,
            });
          },
        },
        permit: () => {},
        beforeSubmission: () => {},
        now,
      });

      const rSettling = await speech.work(settlingJob.id);
      assert.equal(rSettling.state, "assessed");
      assert.equal(localAdmission.get(`telegram:${settlingJob.id}:0`)?.state, "succeeded");
      assert.equal(sharedAdmission.get(`telegram:${settlingJob.id}:0`), null);
      assert.equal(providerCalls, 0);

      const rReleasing = await speech.work(releasingJob.id);
      assert.equal(rReleasing.state, "cancelled");
      assert.equal(localAdmission.get(`telegram:${releasingJob.id}:0`)?.state, "refused");
      assert.equal(providerCalls, 0);

      const rUncertain = await speech.work(uncertainJob.id);
      assert.equal(rUncertain.state, "refused");
      assert.equal(rUncertain.failure, "telegram_grade_unconfirmed");
      assert.equal(localAdmission.get(`telegram:${uncertainJob.id}:0`)?.state, "unknown");
      assert.equal(providerCalls, 0, "already-submitted uncertain legacy job must not double-call provider");

      const rQueued = await speech.work(queuedJob.id);
      assert.equal(rQueued.state, "assessed");
      assert.equal(providerCalls, 1, "queued pre-switch job must run once on SPEECH_BUDGET");
      assert.equal(sharedAdmission.get(`telegram:${queuedJob.id}:0`)?.state, "succeeded");
      assert.equal(sharedAdmission.get(`telegram:${queuedJob.id}:0`)?.channel, "telegram-trial");
      assert.equal(localAdmission.get(`telegram:${queuedJob.id}:0`), null);
    } finally {
      localSql.close();
      sharedSql.close();
    }
  }

  // Case 3: transient failed legacy read or incompatible row keeps the original legacy job
  // retryable in place (never abandoning the local reservation or requeuing onto SPEECH_BUDGET),
  // and succeeds cleanly once the legacy read recovers.
  {
    const localSql = makeMemorySqlStorage();
    const sharedSql = makeMemorySqlStorage();
    try {
      const localAdmission = new CommunitySpeechAdmission(
        localSql.storage,
        {
          communityId,
          keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
          dailyUnits: 61,
          websiteStudyReservedUnits: 1,
          telegramTrialUnits: 60,
        },
        now,
      );
      const sharedAdmission = new CommunitySpeechAdmission(
        sharedSql.storage,
        {
          communityId,
          keyGeneration: sharedKeyGen,
          dailyUnits: 10,
          websiteStudyReservedUnits: 2,
          telegramTrialUnits: 5,
        },
        now,
        { allowLegacyWidening: false },
      );
      const journal = new TelegramSqlJournal(localSql.storage);

      const unsentJob = makeJob("job-transient-unsent", {
        state: "dispatching",
        dispatchToken: "tok-tu",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      const releasingJob = makeJob("job-transient-release", {
        state: "releasing",
        releaseTo: "cancelled",
        dispatchToken: "tok-tr",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      const mismatchJob = makeJob("job-mismatch-release", {
        state: "releasing",
        releaseTo: "cancelled",
        dispatchToken: "tok-mm",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      journal.set(`speech-job:${unsentJob.id}`, unsentJob);
      journal.set(`speech-job:${releasingJob.id}`, releasingJob);
      journal.set(`speech-job:${mismatchJob.id}`, mismatchJob);

      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${unsentJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${releasingJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
      });
      localAdmission.reserve({
        communityId,
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${mismatchJob.id}:0`,
        payloadDigest: digest({ audio: "different-digest" }),
        units: 1,
      });

      const realLegacy = openExistingLocalSpeechAdmission(localSql.storage, communityId)!;
      let failLegacyRead = true;
      let providerCalls = 0;
      const speech = new TelegramTrialSpeech({
        store: journal,
        config: { communityId, keyGeneration: sharedKeyGen, sharedAdmission: true },
        admission: sharedAdmission,
        legacyAdmission: {
          keyGeneration: realLegacy.keyGeneration,
          get(id: string) {
            if (failLegacyRead) throw new Error("transient_local_sqlite_read_failure");
            return realLegacy.get(id);
          },
          resolve(id, state, evidenceDigest) {
            return realLegacy.resolve(id, state, evidenceDigest);
          },
        },
        transcriber: {
          providerRetention: "stored" as const,
          async transcribe() {
            providerCalls += 1;
            return { text: "hold fast to the harbor lights", language: "en" };
          },
        },
        files: {
          async read() {
            return new Request("https://audio.internal/sample.ogg", {
              method: "POST",
              headers: {
                "content-type": "audio/ogg",
                "x-study-duration-ms": "3000",
              },
              body: SAMPLE_VOICE_AUDIO,
            });
          },
        },
        permit: () => {},
        beforeSubmission: () => {},
        now,
      });

      // Transient read failure keeps BOTH jobs retryable in place with zero provider or shared-ledger side effects.
      const heldUnsent = await speech.work(unsentJob.id);
      assert.equal(heldUnsent.state, "dispatching");
      assert.equal(heldUnsent.reservation?.keyGeneration, TELEGRAM_LOCAL_SPEECH_KEY_GENERATION);
      assert.equal(localAdmission.get(`telegram:${unsentJob.id}:0`)?.state, "reserved");
      assert.equal(sharedAdmission.get(`telegram:${unsentJob.id}:0`), null);
      assert.equal(providerCalls, 0);

      const heldReleasing = await speech.work(releasingJob.id);
      assert.equal(heldReleasing.state, "releasing");
      assert.equal(localAdmission.get(`telegram:${releasingJob.id}:0`)?.state, "reserved");

      // Once the legacy read recovers, retries settle cleanly.
      failLegacyRead = false;
      const retriedReleasing = await speech.work(releasingJob.id);
      assert.equal(retriedReleasing.state, "cancelled");
      assert.equal(localAdmission.get(`telegram:${releasingJob.id}:0`)?.state, "refused");

      const retriedUnsent = await speech.work(unsentJob.id);
      assert.equal(retriedUnsent.state, "assessed");
      assert.equal(providerCalls, 1);
      assert.equal(localAdmission.get(`telegram:${unsentJob.id}:0`)?.state, "refused");
      assert.equal(sharedAdmission.get(`telegram:${unsentJob.id}:0`)?.state, "succeeded");
      assert.equal(sharedAdmission.get(`telegram:${unsentJob.id}:0`)?.channel, "telegram-trial");

      // An incompatible row (mismatched payloadDigest OR mismatched stored communityId)
      // stays retryable in releasing, never falsely classified as absent/cancelled.
      const heldMismatch = await speech.work(mismatchJob.id);
      assert.equal(heldMismatch.state, "releasing");
      assert.equal(localAdmission.get(`telegram:${mismatchJob.id}:0`)?.state, "reserved");

      const wrongScopeJob = makeJob("job-wrong-scope-release", {
        state: "releasing",
        releaseTo: "cancelled",
        dispatchToken: "tok-ws",
        submissionStarted: false,
        reservation: { keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION, started: true },
      });
      journal.set(`speech-job:${wrongScopeJob.id}`, wrongScopeJob);
      const foreignRow: SpeechReservation = {
        schema: "pirate.speech-admission/1",
        communityId: "0x" + "f".repeat(64),
        keyGeneration: TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
        channel: "telegram-trial",
        requestId: `telegram:${wrongScopeJob.id}:0`,
        payloadDigest: audioDigest,
        units: 1,
        day: Math.floor(now() / 86400_000),
        expiresAt: now() + 60_000,
        state: "reserved",
        evidenceDigest: null,
      };
      localSql.storage.sql.exec(
        "INSERT INTO speech_reservations VALUES(?,?,?,?,?,?,?)",
        foreignRow.requestId,
        foreignRow.day,
        foreignRow.channel,
        foreignRow.units,
        foreignRow.state,
        foreignRow.expiresAt,
        JSON.stringify(foreignRow),
      );
      assert.equal(realLegacy.get(foreignRow.requestId)?.communityId, foreignRow.communityId);
      const heldWrongScope = await speech.work(wrongScopeJob.id);
      assert.equal(heldWrongScope.state, "releasing");
      assert.throws(
        () => realLegacy.resolve(foreignRow.requestId, "refused", digest({ reason: "wrong_scope" })),
        /speech_admission_wrong_scope/,
      );
    } finally {
      localSql.close();
      sharedSql.close();
    }
  }
});

test("combined install preserves pending guest voice work and SPEECH_BUDGET reservation across Miniflare restart", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidenceDir = await mkdtemp(join(tmpdir(), "combined-speech-restart-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidenceDir });
  t.after(async () => {
    await services.close();
    await rm(evidenceDir, { recursive: true, force: true });
  });

  const deployment = services.registration.deployment;
  const communityId = deployment.directoryProfile.communityId;
  const selectedPost = await prepareSelectedPostFixture(services);
  const persistDir = join(evidenceDir, "shared-persist");
  const policy: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "combined-restart-gen-1",
    dailyUnits: 3,
    websiteStudyReservedUnits: 2,
    telegramTrialUnits: 1,
  };

  // Boot 1: standalone Telegram-only DO runs guest through song picker -> receives guest
  // voice answer, then completes 1st line on local ledger so local speech_reservations exists.
  const h1 = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    persistDir,
    selectedPost,
  });
  let h1Closed = false;
  t.after(async () => {
    if (!h1Closed) await h1.close();
  });
  const prompt1 = await h1.startGuestLesson(75001);
  await h1.sendVoiceAnswer(75001, prompt1.messageId, "voice-before-switch");
  const beforeSwitch = await h1.waitFor(async () => {
    const state = await h1.inspectLocal();
    return state.jobs.length === 1 && state.jobs[0]!.state === "applied" ? state : null;
  }, "pre-switch line 1 job");
  assert.equal(beforeSwitch.hasLocalSpeechTable, true);
  assert.equal(beforeSwitch.localSpeechRowCount, 1);
  assert.equal(h1.speechCalls.length, 1);
  const preSwitchJob = beforeSwitch.jobs[0]!;
  const line2Prompt = await h1.waitFor(
    () =>
      h1.sentMessages.find(
        (m) => m.chatId === 75001 && m.messageId > prompt1.messageId && typeof m.text === "string" && m.text.includes("quiet night"),
      ),
    "line 2 prompt before switch",
  );
  h1Closed = true;
  await h1.close();

  // Boot 2: restart the SAME persistent DO storage upgraded onto combined SPEECH_BUDGET!
  // Guest answers line 2 -> seamlessly reserves in SPEECH_BUDGET (NOT local ledger)!
  const h2 = await createCombinedMiniflareHarness({
    evidenceDir,
    deployment,
    communityId,
    persistDir,
    speechPolicy: policy,
    selectedPost,
    transcriptText: "steer through the quiet night",
    initialUpdateId: 100,
  });
  t.after(() => h2.close());

  await h2.sendVoiceAnswer(75001, line2Prompt.messageId, "voice-after-switch");
  const afterSwitch = await h2.waitFor(async () => {
    const state = await h2.inspectLocal();
    return state.jobs.length === 2 && state.jobs.every((j) => j.state === "applied") ? state : null;
  }, "post-switch line 2 job");
  assert.equal(h2.speechCalls.length, 1);
  const postSwitchJob = afterSwitch.jobs.find((j) => j.reservation?.keyGeneration === "combined-restart-gen-1");
  assert(postSwitchJob, "post-switch job must use signed SPEECH_BUDGET keyGeneration");
  assert.equal(postSwitchJob.failure, null);
  const sharedRow = await h2.budgetReservation(`telegram:${postSwitchJob.id}:0`);
  assert.equal(sharedRow?.channel, "telegram-trial");
  assert.equal(sharedRow?.state, "succeeded");
  assert.equal(afterSwitch.localSpeechRowCount, 1, "post-switch voice answer must not write to retired local speech_reservations table");

  // Explicit cutover accounting regression: Boot 1's previously charged local guest unit
  // is excluded from SPEECH_BUDGET usage on the UTC cutover day (no historical import),
  // so Boot 2 admitted 1 post-cutover trial unit under telegramTrialUnits: 1 and now
  // refuses a 2nd post-cutover guest voice submission with zero extra provider call.
  assert.equal(
    await h2.budgetReservation(`telegram:${preSwitchJob.id}:0`),
    null,
    "previously charged local guest unit must not be imported into SPEECH_BUDGET",
  );
  const guest2Prompt = await h2.startGuestLesson(75002);
  await h2.sendVoiceAnswer(75002, guest2Prompt.messageId, "voice-after-switch-cap");
  const afterCap = await h2.waitFor(async () => {
    const state = await h2.inspectLocal();
    return state.jobs.length === 3 && state.jobs.every((j) => j.state === "applied") ? state : null;
  }, "second post-cutover guest job refused by telegramTrialUnits=1");
  assert.equal(h2.speechCalls.length, 1, "second post-cutover guest must be refused without calling provider");
  const refusedPostSwitch = afterCap.jobs.find((j) => j.actor.userId === "75002");
  assert.equal(refusedPostSwitch?.failure, "speech_capacity_unavailable");
  assert.equal(afterCap.localSpeechRowCount, 1);
  assert.equal((await h2.webReserve("website-study", "restart-study-reserved", 2, "succeeded")).status, 200);
});

test("hardened policy widening allowlist and combined Telegram release validation fail closed", async (t) => {
  const communityId = "0x" + "d".repeat(64);

  // 1. Standalone CommunitySpeechAdmission allows ONLY exact {1,1,0}->{6,1,5}->{61,1,60} widenings
  //    and rejects arbitrary caps even from {1,1,0} or {6,1,5}.
  const s1 = makeMemorySqlStorage();
  t.after(() => s1.close());
  new CommunitySpeechAdmission(s1.storage, {
    communityId,
    keyGeneration: "k-local",
    dailyUnits: 1,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
  });
  assert.throws(
    () =>
      new CommunitySpeechAdmission(s1.storage, {
        communityId,
        keyGeneration: "k-local",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 40,
      }),
    /speech_admission_policy_changed/,
  );
  new CommunitySpeechAdmission(s1.storage, {
    communityId,
    keyGeneration: "k-local",
    dailyUnits: 6,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 5,
  });
  assert.throws(
    () =>
      new CommunitySpeechAdmission(s1.storage, {
        communityId,
        keyGeneration: "k-local",
        dailyUnits: 99,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 98,
      }),
    /speech_admission_policy_changed/,
  );
  new CommunitySpeechAdmission(s1.storage, {
    communityId,
    keyGeneration: "k-local",
    dailyUnits: 61,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 60,
  });

  // 2. Shared SPEECH_BUDGET (allowLegacyWidening: false) refuses even {1,1,0}->{6,1,5} under same keyGeneration.
  const s2 = makeMemorySqlStorage();
  t.after(() => s2.close());
  new CommunitySpeechAdmission(
    s2.storage,
    {
      communityId,
      keyGeneration: "k-shared",
      dailyUnits: 1,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
    },
    Date.now,
    { allowLegacyWidening: false },
  );
  assert.throws(
    () =>
      new CommunitySpeechAdmission(
        s2.storage,
        {
          communityId,
          keyGeneration: "k-shared",
          dailyUnits: 6,
          websiteStudyReservedUnits: 1,
          telegramTrialUnits: 5,
        },
        Date.now,
        { allowLegacyWidening: false },
      ),
    /speech_admission_policy_changed/,
  );

  // 3. Combined Telegram release verification requires SPEECH_ADMISSION_CONFIG and SPEECH_BUDGET together
  //    and validates SPEECH_ADMISSION_CONFIG while accepting telegramTrialUnits: 0.
  const dir = await mkdtemp(join(tmpdir(), "tg-release-speech-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const readbackKeyFile = join(dir, "readback.key");
  const tgStateRoot = join(dir, "tg-do");
  await mkdir(tgStateRoot, { mode: 0o700 });
  await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });

  const makeGraph = (extraBindings: NativeGraph["applicationBindings"]): NativeGraph => ({
    installationId: "inst-combined-1",
    durableScope: "scope-combined-1",
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: join(dir, "db"),
      objects: join(dir, "obj"),
      jobs: join(dir, "jobs"),
      scheduler: join(dir, "sched"),
      readiness: join(dir, "ready"),
    },
    socket: join(dir, "workerd.sock"),
    applicationBindings: extraBindings,
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: "scope-combined-1" },
    maintenanceConfiguration: { scope: "scope-combined-1" },
    directoryRuntimeBinding: JSON.stringify({ origin: "https://combined.example" }),
    allowedOrigins: ["https://combined.example"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8788",
    tls: { keyFile: "/etc/pirate/tls.key", certificateFile: "/etc/pirate/tls.crt" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/opt/pirate/release/probe-plan.json",
    readbackKeyFile,
  });

  const validPolicy: SpeechAdmissionPolicy = {
    communityId,
    keyGeneration: "rel-gen-1",
    dailyUnits: 50,
    websiteStudyReservedUnits: 10,
    telegramTrialUnits: 0,
  };
  const validCombined = applyWeb2TelegramToGraph(
    makeGraph([
      { name: "SPEECH_ADMISSION_CONFIG", text: JSON.stringify(validPolicy) },
      { name: "SPEECH_BUDGET", durable: { service: "operator", className: "SpeechBudget" } },
    ]),
    {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: tgStateRoot,
    },
  );
  await verifyWeb2TelegramSecretCustody(validCombined.graph);

  const missingBudget = applyWeb2TelegramToGraph(
    makeGraph([{ name: "SPEECH_ADMISSION_CONFIG", text: JSON.stringify(validPolicy) }]),
    {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: tgStateRoot,
    },
  );
  await assert.rejects(
    verifyWeb2TelegramSecretCustody(missingBudget.graph),
    /web2_telegram_speech_budget_binding_incomplete/,
  );

  const missingConfig = applyWeb2TelegramToGraph(
    makeGraph([{ name: "SPEECH_BUDGET", durable: { service: "operator", className: "SpeechBudget" } }]),
    {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: tgStateRoot,
    },
  );
  await assert.rejects(
    verifyWeb2TelegramSecretCustody(missingConfig.graph),
    /web2_telegram_speech_budget_binding_incomplete/,
  );
});
