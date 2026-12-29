import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Web2TelegramBotView } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import {
  communityTelegramService,
  TELEGRAM_PROXY_ERROR_HEADER,
} from "../deploy/linux/community-telegram-service.ts";
import { actorKey } from "../packages/telegram/contracts.ts";
import { TelegramDeliveryError } from "../packages/telegram/messages.ts";
import { TelegramSignupFreeStateImplementation } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { telegramApi } from "../services/telegram-api.ts";
import {
  TelegramOutbox,
  type TelegramOutbound,
} from "../services/telegram-outbox.ts";
import { botFixture, voiceBytes } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const PLACEHOLDER_TOKEN = `${actor.botId}:HostManagedTelegramProxy_0000000000`;
const HOST_SECRET_TOKEN = `${actor.botId}:SyntheticHostSecret_0123456789abcdef`;

function proxyTransport(
  dispatch: (request: Request) => Promise<Response>,
  botId: string,
  generation: number,
): typeof fetch {
  return async (reqInput, init) => {
    const req = new Request(reqInput, init);
    const parsed = new URL(req.url);
    const botMatch = /^\/bot[^/]+\/([A-Za-z][A-Za-z0-9_]{1,63})$/.exec(
      parsed.pathname,
    );
    const fileMatch = /^\/file\/bot[^/]+\/(.+)$/.exec(parsed.pathname);
    const headers = new Headers();
    headers.set("x-pirate-telegram-bot-id", botId);
    headers.set("x-pirate-telegram-generation", String(generation));
    const ct = req.headers.get("content-type");
    if (ct) headers.set("content-type", ct);
    const accept = req.headers.get("accept");
    if (accept) headers.set("accept", accept);
    if (botMatch) {
      return dispatch(
        new Request(`https://telegram.internal/v1/bot/${botMatch[1]}`, {
          method: "POST",
          headers,
          body: await req.arrayBuffer(),
        }),
      );
    }
    if (fileMatch) {
      return dispatch(
        new Request(`https://telegram.internal/v1/file/${fileMatch[1]}`, {
          method: "GET",
          headers,
        }),
      );
    }
    return Response.json({ ok: false, error_code: 404 }, { status: 404 });
  };
}

async function createTokenDir(generation: number, tokenText: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "tg-proxy-refusal-")));
  await chmod(dir, 0o700);
  const tokenPath = join(dir, `bot-token-g${generation}.secret`);
  await writeFile(tokenPath, `${tokenText}\n`, { mode: 0o600 });
  await chmod(tokenPath, 0o600);
  return {
    dir,
    generationTokenPath: (gen: number) =>
      join(dir, `bot-token-g${gen}.secret`),
    generationSecretPath: (gen: number) =>
      join(dir, `webhook-secret-g${gen}.secret`),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function makeApi(
  transport: typeof fetch,
  generation = actor.generation,
  trustProxyErrorHeader = true,
) {
  return telegramApi(
    {
      botId: actor.botId,
      botToken: PLACEHOLDER_TOKEN,
      communityOrigin: "https://community.example",
      scope: {
        communityId: actor.communityId,
        botId: actor.botId,
        generation,
      },
      ...(trustProxyErrorHeader ? { trustProxyErrorHeader: true } : {}),
    },
    transport,
  );
}

test("wizard-managed webhook refuses wrong-origin (404) and non-POST (405) without contacting COMMUNITY_TELEGRAM_SERVICE", async () => {
  const serviceCalls: string[] = [];
  let verifyResponse: () => Response = () =>
    Response.json(
      { error: "telegram_webhook_secret_invalid" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );

  const state = new TelegramSignupFreeStateImplementation(
    { storage: {} } as unknown as DurableObjectState,
    {
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch(req: Request) {
          serviceCalls.push(`${req.method} ${new URL(req.url).pathname}`);
          return verifyResponse();
        },
      },
    } as never,
  );

  const wrongOriginPost = await state.fetch(
    new Request("https://attacker.example/api/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(wrongOriginPost.status, 404);
  assert.equal(serviceCalls.length, 0);

  const wrongOriginGet = await state.fetch(
    new Request("https://attacker.example/api/telegram/webhook", {
      method: "GET",
    }),
  );
  assert.equal(wrongOriginGet.status, 404);
  assert.equal(serviceCalls.length, 0);

  const rightOriginGet = await state.fetch(
    new Request(`${firstSong.origin}/api/telegram/webhook`, {
      method: "GET",
    }),
  );
  assert.equal(rightOriginGet.status, 405);
  assert.equal(rightOriginGet.headers.get("cache-control"), "no-store");
  assert.deepEqual(await rightOriginGet.json(), {
    error: "method_not_allowed",
  });
  assert.equal(serviceCalls.length, 0);

  const invalidSecretPost = await state.fetch(
    new Request(`${firstSong.origin}/api/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "wrong-secret",
      },
      body: "{}",
    }),
  );
  assert.equal(invalidSecretPost.status, 401);
  assert.equal(invalidSecretPost.headers.get("cache-control"), "no-store");
  assert.deepEqual(await invalidSecretPost.json(), {
    error: "telegram_webhook_secret_invalid",
  });
  assert.deepEqual(serviceCalls, ["POST /v1/verify-webhook"]);

  verifyResponse = () =>
    Response.json(
      { error: "telegram_not_connected" },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  const disconnectedPost = await state.fetch(
    new Request(`${firstSong.origin}/api/telegram/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(disconnectedPost.status, 404);
  assert.equal(disconnectedPost.headers.get("cache-control"), "no-store");
  assert.deepEqual(await disconnectedPost.json(), {
    error: "telegram_not_connected",
  });
  assert.equal(serviceCalls.length, 2);
});

test("409 telegram_generation_inactive and 404 telegram_not_connected retire outbox cleanly with zero escalations and zero upstream calls", async (t) => {
  const files = await createTokenDir(2, HOST_SECRET_TOKEN);
  t.after(files.cleanup);

  let currentView: Web2TelegramBotView = {
    state: "connected",
    botId: actor.botId,
    username: "rotatedbot",
    generation: 2,
  };
  let upstreamCalls = 0;
  const dispatch = communityTelegramService({
    setup: {
      read: async () => currentView,
      generationTokenPath: files.generationTokenPath,
      generationSecretPath: files.generationSecretPath,
    },
    transport: (async () => {
      upstreamCalls++;
      return Response.json({ ok: true, result: { message_id: 99 } });
    }) as typeof fetch,
  });

  const direct409 = await dispatch(
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": actor.botId,
        "x-pirate-telegram-generation": String(actor.generation),
      },
      body: JSON.stringify({ chat_id: actor.chatId, text: "stale" }),
    }),
  );
  assert.equal(direct409.status, 409);
  assert.equal(
    direct409.headers.get(TELEGRAM_PROXY_ERROR_HEADER),
    "telegram_generation_inactive",
  );
  assert.equal(upstreamCalls, 0);

  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const api = makeApi(proxyTransport(dispatch, actor.botId, actor.generation));
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "stale-home", { kind: "text", text: "Stale home" });
  outbox.enqueue(actor, "stale-home:pin", {
    kind: "pin",
    targetEffect: "stale-home",
  });

  await outbox.drain(actor);
  assert.equal(upstreamCalls, 0);
  assert.equal(
    f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length,
    0,
  );
  assert.equal(f.store.entries("outbox-ready:").length, 0);

  const staleRows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(staleRows.length, 2);
  assert.equal(staleRows[0]!.state, "cancelled");
  assert.equal(staleRows[0]!.failure, "telegram_generation_inactive");
  assert.equal(staleRows[1]!.state, "cancelled");
  assert.equal(staleRows[1]!.failure, "telegram_pin_target_unavailable");

  currentView = { state: "disconnected", generation: 2 };
  outbox.enqueue(actor, "disconnected-msg", {
    kind: "text",
    text: "After disconnect",
  });
  await outbox.drain(actor);
  assert.equal(upstreamCalls, 0);
  assert.equal(
    f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length,
    0,
  );
  const allRows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(allRows[2]!.state, "cancelled");
  assert.equal(allRows[2]!.failure, "telegram_not_connected");
});

test("pre-dispatch 503 telegram_proxy_unavailable retries and delivers after proxy recovers", async (t) => {
  const files = await createTokenDir(actor.generation, HOST_SECRET_TOKEN);
  t.after(files.cleanup);

  let failLocalRead = true;
  let upstreamCalls = 0;
  const dispatch = communityTelegramService({
    setup: {
      read: async () => {
        if (failLocalRead) throw new Error("local_state_read_transient");
        return {
          state: "connected",
          botId: actor.botId,
          username: "recoverybot",
          generation: actor.generation,
        };
      },
      generationTokenPath: files.generationTokenPath,
      generationSecretPath: files.generationSecretPath,
    },
    transport: (async () => {
      upstreamCalls++;
      return Response.json({ ok: true, result: { message_id: 77 } });
    }) as typeof fetch,
  });

  const direct503 = await dispatch(
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": actor.botId,
        "x-pirate-telegram-generation": String(actor.generation),
      },
      body: JSON.stringify({ chat_id: actor.chatId, text: "check" }),
    }),
  );
  assert.equal(direct503.status, 503);
  assert.equal(
    direct503.headers.get(TELEGRAM_PROXY_ERROR_HEADER),
    "telegram_proxy_unavailable",
  );
  assert.equal(upstreamCalls, 0);

  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const api = makeApi(proxyTransport(dispatch, actor.botId, actor.generation));
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "retry-msg", { kind: "text", text: "Hello again" });

  await outbox.drain(actor);
  assert.equal(upstreamCalls, 0);
  assert.equal(
    f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length,
    0,
  );
  const pendingRow = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value)[0]!;
  assert.equal(pendingRow.state, "pending");
  assert.equal(pendingRow.failure, "telegram_proxy_unavailable");
  assert.equal(pendingRow.tries, 1);

  failLocalRead = false;
  f.advance(60_000);
  await outbox.drain(actor);
  assert.equal(upstreamCalls, 1);
  assert.equal(
    f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length,
    0,
  );
  assert.equal(f.store.entries("outbox-ready:").length, 0);
  const deliveredRow = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value)[0]!;
  assert.equal(deliveredRow.state, "sent");
  assert.equal(deliveredRow.messageId, 77);
});

test("post-upstream 503 and transport throw never set pre-dispatch header and remain unknown without duplicating sends", async (t) => {
  const files = await createTokenDir(actor.generation, HOST_SECRET_TOKEN);
  t.after(files.cleanup);

  let mode: "status503" | "throw" | "ok" = "status503";
  const upstreamTexts: string[] = [];
  const dispatch = communityTelegramService({
    setup: {
      read: async () => ({
        state: "connected",
        botId: actor.botId,
        username: "uncertainbot",
        generation: actor.generation,
      }),
      generationTokenPath: files.generationTokenPath,
      generationSecretPath: files.generationSecretPath,
    },
    transport: (async (_url, init) => {
      const body =
        init?.body instanceof Uint8Array
          ? JSON.parse(new TextDecoder().decode(init.body))
          : {};
      upstreamTexts.push(String(body.text ?? ""));
      if (mode === "status503") {
        // Even if upstream echoes the proxy error header, the proxy strips it.
        return Response.json(
          { ok: false, error_code: 503 },
          {
            status: 503,
            headers: {
              [TELEGRAM_PROXY_ERROR_HEADER]: "telegram_proxy_unavailable",
            },
          },
        );
      }
      if (mode === "throw") {
        throw new Error("upstream_reset_after_request_sent");
      }
      return Response.json({
        ok: true,
        result: { message_id: 200 + upstreamTexts.length },
      });
    }) as typeof fetch,
  });

  const direct503 = await dispatch(
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": actor.botId,
        "x-pirate-telegram-generation": String(actor.generation),
      },
      body: JSON.stringify({ chat_id: actor.chatId, text: "probe-503" }),
    }),
  );
  assert.equal(direct503.status, 503);
  assert.equal(direct503.headers.get(TELEGRAM_PROXY_ERROR_HEADER), null);

  mode = "throw";
  const directThrow = await dispatch(
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": actor.botId,
        "x-pirate-telegram-generation": String(actor.generation),
      },
      body: JSON.stringify({ chat_id: actor.chatId, text: "probe-throw" }),
    }),
  );
  assert.equal(directThrow.status, 503);
  assert.equal(directThrow.headers.get(TELEGRAM_PROXY_ERROR_HEADER), null);

  upstreamTexts.length = 0;
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const api = makeApi(proxyTransport(dispatch, actor.botId, actor.generation));
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "uncertain-503", { kind: "text", text: "first-503" });
  outbox.enqueue(actor, "uncertain-throw", {
    kind: "text",
    text: "second-throw",
  });
  outbox.enqueue(actor, "after-uncertain", { kind: "text", text: "third-ok" });

  for (const failing of ["status503", "throw"] as const) {
    mode = failing;
    for (let tries = 0; tries < 7; tries++) {
      await outbox.drain(actor);
      f.advance(3_600_000);
    }
  }
  mode = "ok";
  await outbox.drain(actor);
  await outbox.drain(actor);

  assert.deepEqual(upstreamTexts, [
    ...Array.from({ length: 7 }, () => "first-503"),
    ...Array.from({ length: 7 }, () => "second-throw"),
    "third-ok",
  ]);
  const rows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(rows[0]!.state, "unknown");
  assert.equal(rows[0]!.unrecoverable, true);
  assert.equal(rows[0]!.tries, 7);
  assert.equal(rows[1]!.state, "unknown");
  assert.equal(rows[1]!.unrecoverable, true);
  assert.equal(rows[1]!.tries, 7);
  assert.equal(rows[2]!.state, "sent");
  assert.equal(
    f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length,
    2,
  );
});

test("read() getFile and file download refusals on rotation fail cleanly without leaking credentials", async (t) => {
  const files = await createTokenDir(actor.generation, HOST_SECRET_TOKEN);
  t.after(files.cleanup);

  const voice = {
    fileId: "voice-file-1",
    fileUniqueId: "unique-voice-1",
    durationMs: 3000,
    contentType: "audio/ogg" as const,
    reportedBytes: voiceBytes.length,
  };

  let currentView: Web2TelegramBotView = {
    state: "connected",
    botId: actor.botId,
    username: "voicebot",
    generation: 2,
  };
  let failRead = false;
  let rotateAfterGetFile = false;
  let disconnectAfterGetFile = false;
  let unavailableAfterGetFile = false;
  let getFileUpstreamCalls = 0;
  let fileUpstreamCalls = 0;

  const dispatch = communityTelegramService({
    setup: {
      read: async () => {
        if (failRead) throw new Error("local_file_setup_unavailable");
        return currentView;
      },
      generationTokenPath: files.generationTokenPath,
      generationSecretPath: files.generationSecretPath,
    },
    transport: (async (url) => {
      const target = String(url);
      if (target.includes("/getFile")) {
        getFileUpstreamCalls++;
        if (rotateAfterGetFile) {
          currentView = {
            state: "connected",
            botId: actor.botId,
            username: "voicebot",
            generation: 2,
          };
        }
        if (disconnectAfterGetFile) {
          currentView = { state: "disconnected", generation: 1 };
        }
        if (unavailableAfterGetFile) {
          failRead = true;
        }
        return Response.json({
          ok: true,
          result: {
            file_path: "voice/answer.oga",
            file_size: voiceBytes.length,
            file_unique_id: voice.fileUniqueId,
          },
        });
      }
      fileUpstreamCalls++;
      return new Response(voiceBytes);
    }) as typeof fetch,
  });

  const api = makeApi(proxyTransport(dispatch, actor.botId, actor.generation));

  const assertNoCredentialLeak = (error: unknown) => {
    const text = String(error);
    assert.equal(text.includes(PLACEHOLDER_TOKEN), false);
    assert.equal(text.includes(HOST_SECRET_TOKEN), false);
  };

  // 1. Rotation before getFile -> 409 permanent, zero upstream calls.
  await assert.rejects(api.read(actor, voice), (error: unknown) => {
    assertNoCredentialLeak(error);
    assert.ok(error instanceof TelegramDeliveryError);
    assert.equal(error.message, "telegram_generation_inactive");
    assert.equal(error.outcome, "known_failed");
    assert.equal(error.disposition, "permanent");
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.equal(getFileUpstreamCalls, 0);
  assert.equal(fileUpstreamCalls, 0);

  // 2. Rotation between getFile and /file/... -> 409 permanent, zero upstream /file calls.
  currentView = {
    state: "connected",
    botId: actor.botId,
    username: "voicebot",
    generation: 1,
  };
  rotateAfterGetFile = true;
  await assert.rejects(api.read(actor, voice), (error: unknown) => {
    assertNoCredentialLeak(error);
    assert.ok(error instanceof TelegramDeliveryError);
    assert.equal(error.message, "telegram_generation_inactive");
    assert.equal(error.outcome, "known_failed");
    assert.equal(error.disposition, "permanent");
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.equal(getFileUpstreamCalls, 1);
  assert.equal(fileUpstreamCalls, 0);
  rotateAfterGetFile = false;

  // 3. Disconnect between getFile and /file/... -> 404 permanent, zero upstream /file calls.
  currentView = {
    state: "connected",
    botId: actor.botId,
    username: "voicebot",
    generation: 1,
  };
  disconnectAfterGetFile = true;
  await assert.rejects(api.read(actor, voice), (error: unknown) => {
    assertNoCredentialLeak(error);
    assert.ok(error instanceof TelegramDeliveryError);
    assert.equal(error.message, "telegram_not_connected");
    assert.equal(error.outcome, "known_failed");
    assert.equal(error.disposition, "permanent");
    assert.equal(error.statusCode, 404);
    return true;
  });
  assert.equal(fileUpstreamCalls, 0);
  disconnectAfterGetFile = false;

  // 4. Local pre-dispatch 503 between getFile and /file/... -> 503 retryable, zero upstream /file calls.
  currentView = {
    state: "connected",
    botId: actor.botId,
    username: "voicebot",
    generation: 1,
  };
  unavailableAfterGetFile = true;
  await assert.rejects(api.read(actor, voice), (error: unknown) => {
    assertNoCredentialLeak(error);
    assert.ok(error instanceof TelegramDeliveryError);
    assert.equal(error.message, "telegram_proxy_unavailable");
    assert.equal(error.outcome, "known_failed");
    assert.equal(error.disposition, "retryable");
    assert.equal(error.statusCode, 503);
    return true;
  });
  assert.equal(fileUpstreamCalls, 0);
  unavailableAfterGetFile = false;
  failRead = false;

  // 5. Direct transport throw containing botToken URL during /file/... never leaks token.
  const throwingApi = makeApi((async (url) => {
    const target = String(url);
    if (target.includes("/getFile")) {
      return Response.json({
        ok: true,
        result: {
          file_path: "voice/answer.oga",
          file_size: voiceBytes.length,
          file_unique_id: voice.fileUniqueId,
        },
      });
    }
    throw new Error(`network failure fetching ${target}`);
  }) as typeof fetch);
  await assert.rejects(throwingApi.read(actor, voice), (error: unknown) => {
    assertNoCredentialLeak(error);
    assert.ok(error instanceof TelegramDeliveryError);
    assert.equal(error.message, "telegram_audio_unavailable");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.disposition, "unknown");
    assert.equal(error.statusCode, 503);
    return true;
  });
});

test("static mode (trustProxyErrorHeader unset) ignores x-pirate-telegram-proxy-error on 503 and treats it as unknown", async () => {
  const staticApi = makeApi(
    (async () =>
      Response.json(
        { ok: false, error_code: 503 },
        {
          status: 503,
          headers: {
            [TELEGRAM_PROXY_ERROR_HEADER]: "telegram_proxy_unavailable",
          },
        },
      )) as typeof fetch,
    actor.generation,
    false,
  );

  await assert.rejects(
    staticApi.send(actor, { kind: "text", text: "Direct upstream send" }),
    (error: unknown) => {
      assert.ok(error instanceof TelegramDeliveryError);
      assert.equal(error.outcome, "unknown");
      assert.equal(error.disposition, "unknown");
      assert.equal(error.statusCode, 503);
      return true;
    },
  );
});
