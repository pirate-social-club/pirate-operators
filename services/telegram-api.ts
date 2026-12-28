import { sha256 as sha256Hex } from "viem";
import {
  sameScope,
  telegramCheck,
  telegramId,
  validateScope,
  type BotScope,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import {
  TELEGRAM_MESSAGE_GONE,
  TelegramDeliveryError,
  type TelegramDeliveryPort,
  type TelegramNativeMessage,
} from "../packages/telegram/messages.ts";
import type {
  TelegramPublicAudio,
  TelegramVoiceInput,
} from "../packages/telegram/study-contracts.ts";
import {
  exactReturn,
  httpsOrigin,
  readJson,
} from "../packages/telegram/security.ts";
import { namedHost } from "../packages/community/named-host.ts";
import type { SongSite } from "./telegram-bot-view.ts";
import type { TelegramVoiceFiles } from "./telegram-speech.ts";
import { MAX_STUDY_AUDIO_BYTES } from "../packages/study/contracts.ts";

export interface TelegramPublicAudioReader {
  readPublicAudio(audio: TelegramPublicAudio): Promise<Uint8Array>;
}
export interface TelegramWebhookRegistrar {
  registerWebhook(input: { url: string; secretToken: string }): Promise<void>;
}

const MESSAGE_UNCHANGED = "telegram_message_unchanged";
/** Telegram says why it refuses an edit only in words. */
function refusedEdit(description: unknown) {
  if (typeof description !== "string") return null;
  if (/message is not modified/i.test(description)) return MESSAGE_UNCHANGED;
  return /message to edit not found|message can['’]t be edited|MESSAGE_ID_INVALID/i.test(
    description,
  )
    ? TELEGRAM_MESSAGE_GONE
    : null;
}

const PROXY_ERROR_HEADER = "x-pirate-telegram-proxy-error";

async function proxyRefusalError(
  response: Response,
): Promise<TelegramDeliveryError | null> {
  if (response.ok) return null;
  const proxyError = response.headers.get(PROXY_ERROR_HEADER);
  if (
    proxyError === "telegram_generation_inactive" ||
    proxyError === "telegram_not_connected"
  ) {
    await response.body?.cancel().catch(() => {});
    return new TelegramDeliveryError(
      proxyError,
      "known_failed",
      1000,
      false,
      "permanent",
      response.status,
    );
  }
  if (proxyError === "telegram_proxy_unavailable") {
    await response.body?.cancel().catch(() => {});
    return new TelegramDeliveryError(
      proxyError,
      "known_failed",
      1000,
      false,
      "retryable",
      503,
    );
  }
  return null;
}

async function bytes(response: Response, max: number) {
  telegramCheck(
    response.ok &&
      response.body &&
      Number(response.headers.get("content-length") ?? 0) <= max,
    "telegram_audio_unavailable",
    503,
  );
  const chunks: Uint8Array[] = [],
    reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      telegramCheck(size <= max, "telegram_audio_too_large", 413);
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
/** Explicit transport only. Managed bot tokens are runtime inputs and never
 * returned, logged or placed in messages. Local tests supply a simulation. */
export function telegramApi(
  config: {
    botId: string;
    botToken: string;
    communityOrigin: string;
    songSite?: SongSite;
    scope?: BotScope;
    apiOrigin?: string;
    publicAudioTransport?: typeof fetch;
    trustProxyErrorHeader?: boolean;
  },
  transport: typeof fetch,
): TelegramDeliveryPort &
  TelegramVoiceFiles &
  TelegramPublicAudioReader &
  TelegramWebhookRegistrar {
  telegramId(config.botId);
  const boundScope = config.scope ? validateScope(config.scope) : undefined;
  if (boundScope) {
    telegramCheck(boundScope.botId === config.botId, "telegram_wrong_bot", 403);
  }
  telegramCheck(
    config.botToken.startsWith(config.botId + ":") &&
      config.botToken.length >= config.botId.length + 22,
    "telegram_bot_token_invalid",
  );
  const mediaOrigin = httpsOrigin(config.communityOrigin),
    apiOrigin = config.apiOrigin
      ? httpsOrigin(config.apiOrigin)
      : "https://api.telegram.org",
    publicTransport = config.publicAudioTransport ?? transport,
    base = `${apiOrigin}/bot${config.botToken}/`;
  async function call<T>(
    method: string,
    payload: Record<string, unknown> | FormData,
  ): Promise<T> {
    try {
      const response = await transport(base + method, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
        ...(payload instanceof FormData
          ? { body: payload }
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
      });
      const proxyRefusal = config.trustProxyErrorHeader
        ? await proxyRefusalError(response)
        : null;
      if (proxyRefusal) throw proxyRefusal;
      const json = (await readJson(response, 32_768)) as {
        ok?: boolean;
        result?: T;
        error_code?: number;
        description?: unknown;
        parameters?: { retry_after?: number };
      };
      if (!response.ok || !json.ok) {
        const status = json.error_code ?? response.status;
        const retryAfterSec =
          typeof json.parameters?.retry_after === "number" &&
          Number.isFinite(json.parameters.retry_after) &&
          json.parameters.retry_after > 0
            ? json.parameters.retry_after
            : 1;
        const retryAfterMs = Math.max(
          1000,
          Math.min(3600_000, Math.ceil(retryAfterSec * 1000)),
        );
        if (status === 403) {
          throw new TelegramDeliveryError(
            "telegram_bot_blocked",
            "known_failed",
            1000,
            true,
            "blocked",
            403,
          );
        }
        if (status === 429) {
          throw new TelegramDeliveryError(
            "telegram_rate_limited",
            "known_failed",
            retryAfterMs,
            false,
            "rate_limited",
            429,
          );
        }
        if (status === 401) {
          throw new TelegramDeliveryError(
            "telegram_bot_unauthorized",
            "known_failed",
            1000,
            false,
            "auth_fault",
            401,
          );
        }
        if ([400, 404, 413].includes(status)) {
          throw new TelegramDeliveryError(
            (method === "editMessageText" && refusedEdit(json.description)) ||
              "telegram_delivery_rejected",
            "known_failed",
            1000,
            false,
            "permanent",
            status,
          );
        }
        throw new TelegramDeliveryError(
          "telegram_delivery_unavailable",
          "unknown",
          retryAfterMs,
          false,
          "unknown",
          status,
        );
      }
      telegramCheck(
        json.result !== undefined,
        "telegram_response_invalid",
        503,
      );
      return json.result;
    } catch (error) {
      if (error instanceof TelegramDeliveryError) throw error;
      throw new TelegramDeliveryError("telegram_delivery_uncertain", "unknown");
    }
  }
  function actor(who: ChatActor) {
    telegramCheck(who.botId === config.botId, "telegram_wrong_bot", 403);
    if (boundScope) {
      telegramCheck(sameScope(who, boundScope), "telegram_wrong_bot", 403);
    }
    return who.chatId;
  }
  function refuseButtonOrigin(): never {
    throw new TelegramDeliveryError(
      "telegram_button_origin_invalid", "known_failed", 1000, false, "permanent",
    );
  }
  // A queued button can outlive the grant used by TelegramBotViews.songLink.
  async function currentSongGateway() {
    if (!boundScope || !config.songSite) return;
    let grant;
    try {
      grant = await config.songSite();
    } catch {
      throw new TelegramDeliveryError("telegram_song_site_unavailable", "known_failed");
    }
    try {
      if (
        grant?.generation !== 2 ||
        grant.origin !== mediaOrigin ||
        grant.communityId !== boundScope.communityId
      ) return;
      const pages = grant.origins.filter((page) => {
        const url = new URL(httpsOrigin(page));
        return !url.port && /^.+\.eth\..+$/.test(url.hostname);
      });
      if (pages.length === 1 && namedHost(new URL(pages[0]).hostname))
        return pages[0];
    } catch {
      // A malformed grant authorizes no gateway.
    }
  }
  async function publicBytes(audio: TelegramPublicAudio) {
    const url = new URL(audio.url);
    telegramCheck(
      url.origin === mediaOrigin &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (/^\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/.test(url.pathname) ||
          /^\/api\/public\/study-reference\/0x[0-9a-f]{64}\/0x[0-9a-f]{64}$/.test(
            url.pathname,
          )) &&
        /^0x[0-9a-f]{64}$/.test(audio.sha256) &&
        Number.isSafeInteger(audio.byteLength) &&
        audio.byteLength > 0 &&
        audio.byteLength <= 50 * 1024 * 1024 &&
        /^[^/\\\x00-\x1f]{1,160}$/.test(audio.filename),
      "telegram_public_audio_invalid",
    );
    const data = await bytes(
      await publicTransport(url.href, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      }),
      audio.byteLength,
    );
    telegramCheck(
      data.length === audio.byteLength && sha256Hex(data) === audio.sha256,
      "telegram_public_audio_changed",
      503,
    );
    return data;
  }
  return {
    async readPublicAudio(audio: TelegramPublicAudio) {
      return publicBytes(audio);
    },
    async registerWebhook(input: { url: string; secretToken: string }) {
      const url = exactReturn(input.url);
      telegramCheck(
        /^[A-Za-z0-9_-]{32,256}$/.test(input.secretToken),
        "telegram_webhook_secret_required",
      );
      const result = await call<boolean>("setWebhook", {
        url,
        secret_token: input.secretToken,
      });
      telegramCheck(result === true, "telegram_response_invalid", 503);
    },
    async send(
      who: ChatActor,
      message: TelegramNativeMessage,
      targetMessageId?: number,
    ) {
      const chat_id = actor(who);
      if (message.kind === "start-required")
        message = { kind: "text", text: "Send /start to reconnect this chat." };
      let result: { message_id: number };
      if (message.kind === "pin") {
        telegramCheck(targetMessageId, "telegram_pin_target_pending", 409);
        await call("pinChatMessage", {
          chat_id,
          message_id: targetMessageId,
          disable_notification: true,
        });
        return { messageId: targetMessageId };
      }
      if (message.kind === "unpin") {
        await call("unpinChatMessage", {
          chat_id,
          message_id: message.messageId,
        });
        return { messageId: message.messageId };
      }
      if (message.kind === "text") {
        telegramCheck(
          message.text.length > 0 && message.text.length <= 4096,
          "telegram_message_invalid",
        );
        const songGateways = new Set<string>();
        const reply_markup = message.forceReply
          ? { force_reply: true, selective: true }
          : message.buttons
            ? {
                inline_keyboard: message.buttons.map((row) =>
                  row.map((button) => {
                    telegramCheck(
                      !!button.url !== !!button.data &&
                        button.text.length <= 120,
                      "telegram_button_invalid",
                    );
                    if (
                      button.url &&
                      button.url !== mediaOrigin &&
                      !button.url.startsWith(mediaOrigin + "/")
                    ) {
                      const song = /^(https:\/\/[a-z0-9.-]+)\/#song-0x[0-9a-f]{64}$/.exec(button.url);
                      if (!song) refuseButtonOrigin();
                      songGateways.add(song[1]);
                    }
                    if (button.data)
                      telegramCheck(
                        new TextEncoder().encode(button.data).length <= 64,
                        "telegram_button_invalid",
                      );
                    return {
                      text: button.text,
                      ...(button.url
                        ? { url: button.url }
                        : { callback_data: button.data }),
                    };
                  }),
                ),
              }
            : undefined;
        if (songGateways.size) {
          if (songGateways.size !== 1) refuseButtonOrigin();
          const gateway = await currentSongGateway();
          if (!gateway || !songGateways.has(gateway)) refuseButtonOrigin();
        }
        const { editMessageId } = message;
        try {
          result = await call(
            editMessageId ? "editMessageText" : "sendMessage",
            {
              chat_id,
              text: message.text,
              ...(editMessageId ? { message_id: editMessageId } : {}),
              ...(reply_markup ? { reply_markup } : {}),
              link_preview_options: { is_disabled: true },
            },
          );
        } catch (error) {
          // The chat already shows exactly this.
          if (
            editMessageId &&
            error instanceof TelegramDeliveryError &&
            error.message === MESSAGE_UNCHANGED
          )
            return { messageId: editMessageId };
          throw error;
        }
      } else {
        const form = new FormData();
        form.set("chat_id", chat_id);
        if (message.kind === "document") {
          telegramCheck(
            new TextEncoder().encode(message.content).length <= 1024 * 1024 &&
              /^[A-Za-z0-9_.-]{1,120}$/.test(message.filename),
            "telegram_document_invalid",
          );
          form.set(
            "document",
            new Blob([message.content], { type: "application/json" }),
            message.filename,
          );
          result = await call("sendDocument", form);
        } else {
          let data: Uint8Array;
          try {
            data = await publicBytes(message.audio);
          } catch {
            throw new TelegramDeliveryError(
              "telegram_public_audio_unavailable",
              "known_failed",
            );
          }
          const voice = message.kind === "voice";
          form.set(
            voice ? "voice" : "audio",
            new Blob([new Uint8Array(data)], {
              type: voice ? "audio/ogg" : "audio/mpeg",
            }),
            message.audio.filename,
          );
          if (message.kind === "song") form.set("title", message.title);
          if (message.kind === "voice" && message.caption) {
            telegramCheck(
              message.caption.length <= 1024,
              "telegram_message_invalid",
            );
            form.set("caption", message.caption);
          }
          if (message.kind === "voice" && message.forceReply)
            form.set(
              "reply_markup",
              JSON.stringify({ force_reply: true, selective: true }),
            );
          result = await call(voice ? "sendVoice" : "sendAudio", form);
        }
      }
      telegramCheck(
        Number.isSafeInteger(result.message_id) && result.message_id > 0,
        "telegram_response_invalid",
        503,
      );
      return { messageId: result.message_id };
    },
    async read(who, voice: TelegramVoiceInput) {
      actor(who);
      telegramCheck(
        voice.reportedBytes <= MAX_STUDY_AUDIO_BYTES &&
          voice.durationMs >= 1000 &&
          voice.durationMs <= 60_000 &&
          voice.contentType === "audio/ogg",
        "telegram_voice_invalid",
      );
      const file = await call<{
        file_path?: string;
        file_size?: number;
        file_unique_id?: string;
      }>("getFile", { file_id: voice.fileId });
      telegramCheck(
        file.file_path &&
          /^[A-Za-z0-9_./-]{1,300}$/.test(file.file_path) &&
          !file.file_path.includes("..") &&
          !file.file_path.startsWith("/") &&
          (file.file_size === undefined ||
            file.file_size <= MAX_STUDY_AUDIO_BYTES) &&
          (file.file_unique_id === undefined ||
            file.file_unique_id === voice.fileUniqueId),
        "telegram_voice_invalid",
      );
      let fileResponse: Response;
      try {
        fileResponse = await transport(
          `${apiOrigin}/file/bot${config.botToken}/${file.file_path}`,
          { redirect: "manual", signal: AbortSignal.timeout(10_000) },
        );
      } catch {
        throw new TelegramDeliveryError(
          "telegram_audio_unavailable",
          "unknown",
          1000,
          false,
          "unknown",
          503,
        );
      }
      const fileProxyRefusal = config.trustProxyErrorHeader
        ? await proxyRefusalError(fileResponse)
        : null;
      if (fileProxyRefusal) throw fileProxyRefusal;
      const audio = await bytes(fileResponse, MAX_STUDY_AUDIO_BYTES);
      return new Request("https://telegram-audio.invalid/answer", {
        method: "PUT",
        headers: {
          "content-type": "audio/ogg",
          "x-study-duration-ms": String(voice.durationMs),
        },
        body: new Uint8Array(audio),
      });
    },
  };
}
