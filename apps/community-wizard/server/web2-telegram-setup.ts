import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  exact,
  insist,
} from "../../../packages/community/common.ts";
import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import {
  privateDirectory,
  privateFile,
  syncDirectory,
} from "../../../deploy/linux/backend-state.ts";

/** Wizard-facing Telegram bot setup with private 0600 secret custody.
 * Saving a bot token verifies it against Telegram's getMe, persists the token
 * and a fresh webhook secret in 0600 non-symlink files, and registers the
 * community webhook with setWebhook. Secret-free state.json never holds token
 * or webhook secret bytes, and no secret ever appears in views or outcomes. */
export interface Web2TelegramBotView {
  state: "disconnected" | "pending" | "connected";
  generation: number;
  botId?: string;
  username?: string;
  connectedAt?: number;
  disconnectedAt?: number;
}

export type Web2TelegramOutcome =
  | {
      action: "telegram-connect";
      state: "connected";
      botId: string;
      username: string;
      generation: number;
      recovered: boolean;
    }
  | {
      action: "telegram-connect";
      state: "unconfirmed";
      botId: string;
      username: string;
      generation: number;
    }
  | { action: "telegram-connect"; state: "declined" }
  | { action: "telegram-connect"; state: "unavailable" }
  | {
      action: "telegram-check";
      state: "connected";
      botId: string;
      username: string;
      generation: number;
    }
  | {
      action: "telegram-check";
      state: "unconfirmed";
      botId: string;
      username: string;
      generation: number;
    }
  | { action: "telegram-check"; state: "not-saved" }
  | { action: "telegram-check"; state: "declined" }
  | { action: "telegram-check"; state: "unavailable" }
  | {
      action: "telegram-disconnect";
      state: "disconnected";
      generation: number;
      webhookDeleted: boolean;
    };

interface PersistedTelegramState {
  schema: "pirate.web2-telegram-setup/1";
  state: "disconnected" | "pending" | "connected";
  generation: number;
  botId?: string;
  username?: string;
  requestId?: string;
  webhookUrl?: string;
  connectedAt?: number;
  disconnectedAt?: number;
  updatedAt: number;
}

export interface Web2TelegramSetupInputs {
  directory: string;
  apiOrigin?: string;
  transport?: typeof fetch;
  clock?: () => number;
}

const BOT_TOKEN_PATTERN = /^([0-9]{5,20}):([A-Za-z0-9_-]{21,128})$/;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,64}$/;
const REQUEST_ID_PATTERN = /^[a-f0-9]{16,128}$/;

async function writePrivateAtomic(
  directory: string,
  name: string,
  bytes: string | Buffer,
): Promise<void> {
  await privateDirectory(directory);
  const target = join(directory, name);
  const tmp = join(
    directory,
    `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(
    tmp,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
  await syncDirectory(directory);
}

async function readOptionalSecret(path: string): Promise<Buffer | null> {
  try {
    const file = await privateFile(path, 4096);
    try {
      const content = await file.readFile();
      return Buffer.from(content.toString("utf8").trim(), "utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function createWeb2TelegramSetup(input: Web2TelegramSetupInputs) {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  await privateDirectory(input.directory);
  const apiOrigin = httpsOrigin(input.apiOrigin ?? "https://api.telegram.org");
  const transport = input.transport ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const statePath = join(input.directory, "state.json");
  const tokenPath = join(input.directory, "bot-token.secret");
  const secretPath = join(input.directory, "webhook-secret.secret");

  async function loadState(): Promise<PersistedTelegramState> {
    try {
      const file = await privateFile(statePath, 65_536);
      let raw: string;
      try {
        raw = (await file.readFile()).toString("utf8");
      } finally {
        await file.close();
      }
      const parsed = JSON.parse(raw) as PersistedTelegramState;
      insist(
        parsed &&
          parsed.schema === "pirate.web2-telegram-setup/1" &&
          (parsed.state === "disconnected" ||
            parsed.state === "pending" ||
            parsed.state === "connected") &&
          Number.isSafeInteger(parsed.generation) &&
          parsed.generation >= 0,
        "web2_telegram_state_corrupt",
        503,
      );
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          schema: "pirate.web2-telegram-setup/1",
          state: "disconnected",
          generation: 0,
          updatedAt: clock(),
        };
      }
      throw error;
    }
  }

  async function saveState(next: PersistedTelegramState): Promise<void> {
    await writePrivateAtomic(
      input.directory,
      "state.json",
      JSON.stringify(next, null, 2) + "\n",
    );
  }

  async function callBotApi<T>(
    botToken: string,
    method: string,
    payload: Record<string, unknown>,
  ): Promise<
    | { state: "ok"; result: T }
    | { state: "declined" }
    | { state: "unavailable" }
  > {
    try {
      const response = await transport(`${apiOrigin}/bot${botToken}/${method}`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      let json: { ok?: boolean; result?: T; error_code?: number } | null = null;
      try {
        const text = await response.text();
        if (text.length > 0 && text.length <= 65_536) {
          json = JSON.parse(text) as {
            ok?: boolean;
            result?: T;
            error_code?: number;
          };
        }
      } catch {
        json = null;
      }
      const code = json?.error_code ?? response.status;
      if (!response.ok || !json?.ok) {
        if (code === 401 || code === 404) return { state: "declined" };
        return { state: "unavailable" };
      }
      if (json.result === undefined) return { state: "unavailable" };
      return { state: "ok", result: json.result };
    } catch {
      return { state: "unavailable" };
    }
  }

  async function verifyBotToken(botToken: string): Promise<
    | { state: "ok"; botId: string; username: string }
    | { state: "declined" }
    | { state: "unavailable" }
  > {
    const match = BOT_TOKEN_PATTERN.exec(botToken);
    if (!match) return { state: "declined" };
    const botId = match[1]!;
    const reply = await callBotApi<{
      id?: number | string;
      is_bot?: boolean;
      username?: string;
    }>(botToken, "getMe", {});
    if (reply.state !== "ok") return reply;
    const result = reply.result;
    if (
      !result ||
      result.is_bot !== true ||
      String(result.id) !== botId ||
      typeof result.username !== "string" ||
      !USERNAME_PATTERN.test(result.username)
    ) {
      return { state: "declined" };
    }
    return { state: "ok", botId, username: `@${result.username}` };
  }

  async function registerWebhook(
    botToken: string,
    webhookUrl: string,
    webhookSecret: string,
  ): Promise<"ok" | "declined" | "unavailable"> {
    const reply = await callBotApi<boolean>(botToken, "setWebhook", {
      url: webhookUrl,
      secret_token: webhookSecret,
      drop_pending_updates: false,
      allowed_updates: ["message", "callback_query"],
    });
    if (reply.state === "ok" && reply.result === true) return "ok";
    if (reply.state === "declined") return "declined";
    return "unavailable";
  }

  async function deleteWebhookBestEffort(botToken: string): Promise<boolean> {
    const reply = await callBotApi<boolean>(botToken, "deleteWebhook", {
      drop_pending_updates: false,
    });
    return reply.state === "ok" && reply.result === true;
  }

  function toView(state: PersistedTelegramState): Web2TelegramBotView {
    return {
      state: state.state,
      generation: state.generation,
      ...(state.botId ? { botId: state.botId } : {}),
      ...(state.username ? { username: state.username } : {}),
      ...(state.connectedAt !== undefined
        ? { connectedAt: state.connectedAt }
        : {}),
      ...(state.disconnectedAt !== undefined
        ? { disconnectedAt: state.disconnectedAt }
        : {}),
    };
  }

  async function read(): Promise<Web2TelegramBotView> {
    return toView(await loadState());
  }

  async function act(
    action: string,
    body: Record<string, unknown>,
    context: { origin?: string | null },
  ): Promise<Web2TelegramOutcome> {
    const current = await loadState();

    if (action === "telegram-connect") {
      exact(body, ["botToken", "requestId", "baseGeneration"]);
      insist(
        typeof body.botToken === "string" &&
          typeof body.requestId === "string" &&
          REQUEST_ID_PATTERN.test(body.requestId) &&
          Number.isSafeInteger(body.baseGeneration) &&
          (body.baseGeneration as number) >= 0,
        "web2_telegram_input_invalid",
      );
      insist(
        typeof context.origin === "string" && context.origin.length > 0,
        "web2_telegram_origin_required",
        409,
      );
      const origin = httpsOrigin(context.origin);
      const webhookUrl = `${origin}/api/telegram/webhook`;
      const requestId = body.requestId;

      if (current.requestId === requestId && current.botId && current.username) {
        if (current.state === "connected") {
          return {
            action,
            state: "connected",
            botId: current.botId,
            username: current.username,
            generation: current.generation,
            recovered: true,
          };
        }
        if (current.state === "pending") {
          const tokenBuf = await readOptionalSecret(tokenPath);
          const secretBuf = await readOptionalSecret(secretPath);
          try {
            if (!tokenBuf || !secretBuf) {
              return {
                action,
                state: "unconfirmed",
                botId: current.botId,
                username: current.username,
                generation: current.generation,
              };
            }
            const hooked = await registerWebhook(
              tokenBuf.toString("utf8"),
              current.webhookUrl ?? webhookUrl,
              secretBuf.toString("utf8"),
            );
            if (hooked === "ok") {
              const now = clock();
              await saveState({
                ...current,
                state: "connected",
                webhookUrl: current.webhookUrl ?? webhookUrl,
                connectedAt: now,
                updatedAt: now,
              });
              return {
                action,
                state: "connected",
                botId: current.botId,
                username: current.username,
                generation: current.generation,
                recovered: true,
              };
            }
            return {
              action,
              state: "unconfirmed",
              botId: current.botId,
              username: current.username,
              generation: current.generation,
            };
          } finally {
            tokenBuf?.fill(0);
            secretBuf?.fill(0);
          }
        }
      }

      insist(
        body.baseGeneration === current.generation,
        "web2_telegram_generation_changed",
        409,
      );

      const botToken = body.botToken.trim();
      const verified = await verifyBotToken(botToken);
      if (verified.state === "declined") return { action, state: "declined" };
      if (verified.state === "unavailable")
        return { action, state: "unavailable" };

      const previousBotId = current.botId;
      const previousToken =
        current.state !== "disconnected"
          ? await readOptionalSecret(tokenPath)
          : null;
      const webhookSecret = randomBytes(32).toString("base64url");
      const generation = current.generation + 1;
      const now = clock();

      try {
        await writePrivateAtomic(input.directory, "bot-token.secret", botToken + "\n");
        await writePrivateAtomic(
          input.directory,
          "webhook-secret.secret",
          webhookSecret + "\n",
        );
        const pendingState: PersistedTelegramState = {
          schema: "pirate.web2-telegram-setup/1",
          state: "pending",
          generation,
          botId: verified.botId,
          username: verified.username,
          requestId,
          webhookUrl,
          updatedAt: now,
        };
        await saveState(pendingState);

        const hooked = await registerWebhook(botToken, webhookUrl, webhookSecret);
        if (hooked !== "ok") {
          return {
            action,
            state: "unconfirmed",
            botId: verified.botId,
            username: verified.username,
            generation,
          };
        }

        const connectedAt = clock();
        await saveState({
          ...pendingState,
          state: "connected",
          connectedAt,
          updatedAt: connectedAt,
        });

        if (previousToken && previousBotId && previousBotId !== verified.botId) {
          await deleteWebhookBestEffort(previousToken.toString("utf8"));
        }

        return {
          action,
          state: "connected",
          botId: verified.botId,
          username: verified.username,
          generation,
          recovered: false,
        };
      } finally {
        previousToken?.fill(0);
      }
    }

    if (action === "telegram-check") {
      exact(body, Object.hasOwn(body, "requestId") ? ["requestId"] : []);
      if (Object.hasOwn(body, "requestId")) {
        insist(
          typeof body.requestId === "string" &&
            REQUEST_ID_PATTERN.test(body.requestId),
          "web2_telegram_input_invalid",
        );
        if (current.requestId !== body.requestId) {
          return { action, state: "not-saved" };
        }
      }
      if (current.state === "disconnected" || !current.botId || !current.username) {
        return { action, state: "not-saved" };
      }
      if (current.state === "connected") {
        return {
          action,
          state: "connected",
          botId: current.botId,
          username: current.username,
          generation: current.generation,
        };
      }
      insist(
        typeof context.origin === "string" && context.origin.length > 0,
        "web2_telegram_origin_required",
        409,
      );
      const webhookUrl =
        current.webhookUrl ?? `${httpsOrigin(context.origin)}/api/telegram/webhook`;
      const tokenBuf = await readOptionalSecret(tokenPath);
      const secretBuf = await readOptionalSecret(secretPath);
      try {
        if (!tokenBuf || !secretBuf) {
          return { action, state: "not-saved" };
        }
        const hooked = await registerWebhook(
          tokenBuf.toString("utf8"),
          webhookUrl,
          secretBuf.toString("utf8"),
        );
        if (hooked === "ok") {
          const connectedAt = clock();
          await saveState({
            ...current,
            state: "connected",
            webhookUrl,
            connectedAt,
            updatedAt: connectedAt,
          });
          return {
            action,
            state: "connected",
            botId: current.botId,
            username: current.username,
            generation: current.generation,
          };
        }
        if (hooked === "declined") return { action, state: "declined" };
        return {
          action,
          state: "unconfirmed",
          botId: current.botId,
          username: current.username,
          generation: current.generation,
        };
      } finally {
        tokenBuf?.fill(0);
        secretBuf?.fill(0);
      }
    }

    if (action === "telegram-disconnect") {
      exact(body, ["baseGeneration"]);
      insist(
        Number.isSafeInteger(body.baseGeneration) &&
          (body.baseGeneration as number) > 0,
        "web2_telegram_input_invalid",
      );
      insist(
        current.state !== "disconnected",
        "web2_telegram_not_connected",
        409,
      );
      insist(
        body.baseGeneration === current.generation,
        "web2_telegram_generation_changed",
        409,
      );
      const tokenBuf = await readOptionalSecret(tokenPath);
      let webhookDeleted = false;
      try {
        if (tokenBuf) {
          webhookDeleted = await deleteWebhookBestEffort(
            tokenBuf.toString("utf8"),
          );
        }
      } finally {
        tokenBuf?.fill(0);
      }
      await rm(tokenPath, { force: true });
      await rm(secretPath, { force: true });
      await syncDirectory(input.directory);
      const now = clock();
      await saveState({
        schema: "pirate.web2-telegram-setup/1",
        state: "disconnected",
        generation: current.generation,
        disconnectedAt: now,
        updatedAt: now,
      });
      return {
        action,
        state: "disconnected",
        generation: current.generation,
        webhookDeleted,
      };
    }

    insist(false, "unknown_web2_action", 404);
  }

  return {
    directory: input.directory,
    tokenPath,
    secretPath,
    statePath,
    read,
    act,
  };
}

export type Web2TelegramSetup = Awaited<
  ReturnType<typeof createWeb2TelegramSetup>
>;
