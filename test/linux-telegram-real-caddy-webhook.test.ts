import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import test from "node:test";
import { processIdentity } from "../deploy/linux/backend-state.ts";
import {
  retainPublicIngress,
  startPublicIngress,
} from "../deploy/linux/public-ingress.ts";
import type { TelegramDeliveryPort } from "../packages/telegram/messages.ts";
import type { TelegramCatalogPort } from "../packages/telegram/study-contracts.ts";
import { CommunitySpeechAdmission } from "../services/study-speech-admission.ts";
import type { UpdateReceipt } from "../services/telegram-bot.ts";
import {
  telegramSignupFreeMount,
  type TelegramSignupFreeStorage,
} from "../services/telegram-signup-free-mount.ts";
import type { TelegramVoiceFiles } from "../services/telegram-speech.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";
import { journalFixture } from "./telegram-fixture.ts";

const WEBHOOK_SECRET = "caddy-webhook-e2e-secret-0123456789a";
const COMMUNITY_ID = "0x" + "1".repeat(64);
const BOT_ID = "9121969577";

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
    } as unknown as TelegramSignupFreeStorage,
    getAlarmAt: () => alarmAt,
  };
}

function httpsPostJson(input: {
  port: number;
  ca: Buffer;
  servername: string;
  host: string;
  path: string;
  headers?: Record<string, string>;
  body: unknown;
}): Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}> {
  const payload = Buffer.from(JSON.stringify(input.body), "utf8");
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.servername,
        ca: input.ca,
        method: "POST",
        path: input.path,
        agent: false,
        timeout: 5000,
        headers: {
          Host: input.host,
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...(input.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.once("error", reject);
        res.once("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_post_timeout")));
    req.write(payload);
    req.end();
  });
}

test("actual pinned Caddy forwards Telegram webhook to mounted telegramSignupFreeMount with stripped headers, origin enforcement, and restart durability", async () => {
  const f = await ingressFixture();
  const alarmStore = makeAlarmStorage(":memory:");
  let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;

  try {
    const publicHost = new URL(f.ingress.origin).host;
    const admission = new CommunitySpeechAdmission(alarmStore.storage, {
      communityId: COMMUNITY_ID,
      keyGeneration: "caddy-webhook-v1",
      dailyUnits: 61,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 60,
    });
    const catalog: TelegramCatalogPort = {
      async list() {
        return { songs: [], drawAt: null };
      },
      async song() {
        throw new Error("unexpected_catalog_song_call");
      },
      async lines() {
        return [];
      },
      async referenceAudio() {
        return null;
      },
    };
    const files: TelegramVoiceFiles = {
      async read() {
        throw new Error("unexpected_voice_file_read");
      },
    };
    const delivery: TelegramDeliveryPort = {
      async send() {
        throw new Error("unexpected_outbound_send");
      },
    };
    const mount = telegramSignupFreeMount({
      storage: alarmStore.storage,
      registration: {
        communityId: COMMUNITY_ID,
        botId: BOT_ID,
        generation: 1,
        enabled: true,
      },
      origin: f.ingress.origin,
      webhookOrigin: f.ingress.origin,
      webhookSecret: WEBHOOK_SECRET,
      catalog,
      speech: {
        admission,
        keyGeneration: "caddy-webhook-v1",
        transcriber: {
          providerRetention: "stored",
          async transcribe() {
            throw new Error("unexpected_transcribe_call");
          },
        },
      },
      trialLimits: { perUserDailySpeech: 30, maxOpenLessons: 1 },
      files,
      delivery,
    });

    const originalWebhook = mount.runtime.webhook;
    let webhookCalls = 0;
    mount.runtime.webhook = async (request: Request) => {
      webhookCalls++;
      return originalWebhook.call(mount.runtime, request);
    };

    const observed: Array<{ url: URL; headers: IncomingHttpHeaders }> = [];
    f.setApplicationHandler(async (req, res) => {
      try {
        if (req.method === "GET" && req.url === "/") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        const rawBody = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else {
            headers.set(name, value);
          }
        }
        const host = req.headers.host;
        assert(host, "upstream_host_header_required");
        const requestUrl = `https://${host}${req.url ?? "/"}`;
        const parsedUrl = new URL(requestUrl);
        observed.push({ url: parsedUrl, headers: { ...req.headers } });
        const method = req.method ?? "GET";
        const webRequest = new Request(requestUrl, {
          method,
          headers,
          body:
            method === "GET" || method === "HEAD"
              ? undefined
              : rawBody.toString("utf8"),
        });
        const response = await mount.fetch(webRequest);
        const responseBody = Buffer.from(await response.arrayBuffer());
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        res.writeHead(response.status, responseHeaders);
        res.end(responseBody);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(error instanceof Error ? error.message : String(error));
        }
      }
    });

    await retainPublicIngress(f.ingress, f.lease);
    await f.preflight();
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();

    const caddyCa = await readFile(f.rootCertificate);
    const firstUpdate = {
      update_id: 1001,
      message: {
        message_id: 101,
        date: 1796600001,
        chat: { id: 7001, type: "private" },
        from: { id: 7001, is_bot: false },
        text: "/start",
      },
    };

    // (1) Valid POST /api/telegram/webhook through actual Caddy with spoofed forwarding headers.
    const validRes = await httpsPostJson({
      port: f.ingress.httpsPort,
      ca: caddyCa,
      servername: "community.test",
      host: publicHost,
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        Forwarded: "host=attacker.test",
        "X-Forwarded-Host": "attacker.test",
        "X-Forwarded-Proto": "http",
        "CF-Connecting-IP": "203.0.113.9",
        "X-Pirate-Native-Request": "forged",
      },
      body: firstUpdate,
    });
    assert.equal(validRes.status, 200);
    assert.deepEqual(JSON.parse(validRes.body), { ok: true });
    assert.equal(webhookCalls, 1);
    assert.equal(observed.length, 1);
    const firstObserved = observed[0]!;
    assert.equal(firstObserved.url.origin, f.ingress.origin);
    assert.equal(firstObserved.headers.host, publicHost);
    assert.equal(firstObserved.headers.forwarded, undefined);
    assert.equal(firstObserved.headers["cf-connecting-ip"], undefined);
    assert.equal(firstObserved.headers["x-pirate-native-request"], undefined);
    assert.notEqual(firstObserved.headers["x-forwarded-host"], "attacker.test");
    assert.notEqual(firstObserved.headers["x-forwarded-proto"], "http");
    const firstReceiptKey = `update:${COMMUNITY_ID}:${BOT_ID}:1001`;
    const firstReceipt = alarmStore.store.get<UpdateReceipt>(firstReceiptKey);
    assert(firstReceipt, "expected persisted SQLite update receipt");
    assert.equal(firstReceipt.update.id, 1001);
    assert.equal(firstReceipt.state, "queued");
    assert.equal(alarmStore.store.entries("update:").length, 1);

    // (2) Wrong x-telegram-bot-api-secret-token through actual Caddy fails closed with 403.
    const badSecretRes = await httpsPostJson({
      port: f.ingress.httpsPort,
      ca: caddyCa,
      servername: "community.test",
      host: publicHost,
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": "wrong-secret-token-value-000000000000",
      },
      body: {
        update_id: 1009,
        message: {
          message_id: 109,
          date: 1796600009,
          chat: { id: 7001, type: "private" },
          from: { id: 7001, is_bot: false },
          text: "/start",
        },
      },
    });
    assert.equal(badSecretRes.status, 403);
    assert.deepEqual(JSON.parse(badSecretRes.body), {
      error: "telegram_webhook_unauthorized",
    });
    assert.equal(alarmStore.store.entries("update:").length, 1);

    // (3) Wrong Host through actual Caddy returns 421 without touching upstream.
    const requestsBeforeWrongHost = f.requests();
    const webhookCallsBeforeWrongHost = webhookCalls;
    const wrongHostRes = await httpsPostJson({
      port: f.ingress.httpsPort,
      ca: caddyCa,
      servername: "community.test",
      host: "attacker.test",
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: firstUpdate,
    });
    assert.equal(wrongHostRes.status, 421);
    assert.equal(
      f.requests(),
      requestsBeforeWrongHost,
      "wrong-Host request must be refused by Caddy without touching upstream",
    );
    assert.equal(webhookCalls, webhookCallsBeforeWrongHost);

    // (4) Direct wrong-Host HTTPS POST to upstream returns 404 before mount.runtime.webhook.
    const upstreamUrl = new URL(f.ingress.upstream);
    const upstreamCa = await readFile(f.ingress.upstreamCaFile);
    const requestsBeforeDirect = f.requests();
    const webhookCallsBeforeDirect = webhookCalls;
    const directWrongHostRes = await httpsPostJson({
      port: Number(upstreamUrl.port),
      ca: upstreamCa,
      servername: "upstream.test",
      host: "wrong-host.test",
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: firstUpdate,
    });
    assert.equal(directWrongHostRes.status, 404);
    assert.equal(directWrongHostRes.body, "not_found");
    assert.equal(f.requests(), requestsBeforeDirect + 1);
    assert.equal(
      webhookCalls,
      webhookCallsBeforeDirect,
      "telegramSignupFreeMount must reject wrong origin before invoking mount.runtime.webhook",
    );
    assert.equal(alarmStore.store.entries("update:").length, 1);

    // (5) Restart actual Caddy, then verify duplicate replay and fresh update_id durability.
    const firstIdentity = edge.identity;
    assert.deepEqual(await edge.stop(), { code: 0, signal: null });
    edge = undefined;
    assert.equal(await processIdentity(firstIdentity.hostPid), null);
    edge = await startPublicIngress(f.ingress, f.lease, () =>
      f.lease.assertHeld(),
    );
    await f.ready();

    const restartedCa = await readFile(f.rootCertificate);
    const replayRes = await httpsPostJson({
      port: f.ingress.httpsPort,
      ca: restartedCa,
      servername: "community.test",
      host: publicHost,
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: firstUpdate,
    });
    assert.equal(replayRes.status, 200);
    assert.deepEqual(JSON.parse(replayRes.body), { ok: true });
    assert.equal(
      alarmStore.store.entries("update:").length,
      1,
      "duplicate update_id replay must not create a second SQLite receipt",
    );

    const secondUpdate = {
      update_id: 1002,
      message: {
        message_id: 102,
        date: 1796600002,
        chat: { id: 7001, type: "private" },
        from: { id: 7001, is_bot: false },
        text: "/help",
      },
    };
    const freshRes = await httpsPostJson({
      port: f.ingress.httpsPort,
      ca: restartedCa,
      servername: "community.test",
      host: publicHost,
      path: "/api/telegram/webhook",
      headers: {
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: secondUpdate,
    });
    assert.equal(freshRes.status, 200);
    assert.deepEqual(JSON.parse(freshRes.body), { ok: true });
    const latestObserved = observed.at(-1);
    assert(latestObserved);
    assert.equal(latestObserved.url.origin, f.ingress.origin);
    assert.equal(alarmStore.store.entries("update:").length, 2);
    const secondReceiptKey = `update:${COMMUNITY_ID}:${BOT_ID}:1002`;
    const secondReceipt = alarmStore.store.get<UpdateReceipt>(secondReceiptKey);
    assert(secondReceipt, "expected second persisted SQLite update receipt");
    assert.equal(secondReceipt.update.id, 1002);
    assert.equal(secondReceipt.state, "queued");
  } finally {
    try {
      await edge?.stop();
    } finally {
      try {
        await f.close();
      } finally {
        alarmStore.close();
      }
    }
  }
});
