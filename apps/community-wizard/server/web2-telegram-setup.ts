import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { exact, insist } from "../../../packages/community/common.ts";
import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import {
  privateDirectory,
  privateFile,
  syncDirectory,
} from "../../../deploy/linux/backend-state.ts";

/** Wizard-facing Telegram bot setup with crash-safe per-generation 0600 custody.
 *
 * Each bot generation stores its credentials in immutable per-generation files
 * (`bot-token-g<N>.secret` and `webhook-secret-g<N>.secret`, mode `0600`), and
 * `state.json` is the single atomic switch point. Active runtime delivery files
 * (`bot-token.secret` and `webhook-secret.secret`) are reconciled strictly from
 * `state.json` on startup and on every commit, so a crash between file writes
 * and `state.json` can never leave displayed identity and active credentials
 * from different generations.
 *
 * Replacements stage generation `N` separately without touching the active
 * generation `M` until `setWebhook` succeeds. Promoting `N` records `M` under
 * `pendingCleanup` in the same atomic `state.json` commit, so old-webhook
 * deletion runs on both uninterrupted and recovered paths and retries across
 * restarts until Telegram confirms deletion (or reports the old token revoked).
 *
 * Disconnect immediately removes active delivery files (`bot-token.secret` and
 * `webhook-secret.secret`) to disable local delivery while retaining the
 * private generation token `bot-token-g<N>.secret` under state `disconnecting`
 * (`cleanupPending: true`) until `deleteWebhook` confirms. No secret ever
 * appears in `state.json`, views, or outcomes. */
export interface Web2TelegramBotView {
  state: "disconnected" | "pending" | "connected" | "disconnecting";
  generation: number;
  botId?: string;
  username?: string;
  pendingReplacement?: {
    botId: string;
    username: string;
  };
  cleanupPending?: boolean;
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
      cleanupPending: boolean;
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
      cleanupPending: boolean;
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
    }
  | {
      action: "telegram-disconnect";
      state: "unconfirmed";
      botId: string;
      username: string;
      generation: number;
      webhookDeleted: false;
    };

interface StagedCandidate {
  generation: number;
  botId: string;
  username: string;
  requestId: string;
  webhookUrl: string;
}

interface PendingCleanup {
  generation: number;
  botId: string;
}

interface PersistedTelegramState {
  schema: "pirate.web2-telegram-setup/1";
  state: "disconnected" | "connected" | "disconnecting";
  generation: number;
  botId?: string;
  username?: string;
  requestId?: string;
  webhookUrl?: string;
  pendingCandidate?: StagedCandidate;
  pendingCleanup?: PendingCleanup;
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

function generationTokenName(generation: number): string {
  return `bot-token-g${generation}.secret`;
}

function generationSecretName(generation: number): string {
  return `webhook-secret-g${generation}.secret`;
}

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
  const transport =
    input.transport ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const statePath = join(input.directory, "state.json");
  const tokenPath = join(input.directory, "bot-token.secret");
  const secretPath = join(input.directory, "webhook-secret.secret");
  const generationTokenPath = (generation: number) =>
    join(input.directory, generationTokenName(generation));
  const generationSecretPath = (generation: number) =>
    join(input.directory, generationSecretName(generation));

  async function removeGenerationFiles(generation: number): Promise<void> {
    await rm(generationTokenPath(generation), { force: true });
    await rm(generationSecretPath(generation), { force: true });
    await syncDirectory(input.directory);
  }

  /** Reconciles the active runtime delivery files (`bot-token.secret` and
   * `webhook-secret.secret`) strictly from `state.json`. Only state `connected`
   * exposes active delivery files; `disconnecting` and `disconnected` remove
   * them immediately so local delivery is disabled even while remote webhook
   * cleanup retries. */
  async function syncActiveDeliveryFiles(
    state: PersistedTelegramState,
  ): Promise<void> {
    if (state.state === "connected" && state.generation > 0) {
      const genToken = await readOptionalSecret(
        generationTokenPath(state.generation),
      );
      const genSecret = await readOptionalSecret(
        generationSecretPath(state.generation),
      );
      try {
        if (genToken && genSecret) {
          await writePrivateAtomic(
            input.directory,
            "bot-token.secret",
            genToken.toString("utf8") + "\n",
          );
          await writePrivateAtomic(
            input.directory,
            "webhook-secret.secret",
            genSecret.toString("utf8") + "\n",
          );
        }
      } finally {
        genToken?.fill(0);
        genSecret?.fill(0);
      }
      return;
    }
    await rm(tokenPath, { force: true });
    await rm(secretPath, { force: true });
    await syncDirectory(input.directory);
  }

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
            parsed.state === "connected" ||
            parsed.state === "disconnecting") &&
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

  // Reconcile active delivery files on startup so any crash between a state.json
  // commit and file materialization recovers deterministically.
  await syncActiveDeliveryFiles(await loadState());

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

  async function deleteWebhook(
    botToken: string,
  ): Promise<"ok" | "declined" | "unavailable"> {
    const reply = await callBotApi<boolean>(botToken, "deleteWebhook", {
      drop_pending_updates: false,
    });
    if (reply.state === "ok" && reply.result === true) return "ok";
    if (reply.state === "declined") return "declined";
    return "unavailable";
  }

  /** Retries deleting a retired bot's webhook after a replacement. Commits the
   * cleared state before unlinking the retired generation's secret files once
   * Telegram confirms deletion or reports the retired token revoked. */
  async function drainPendingCleanup(
    state: PersistedTelegramState,
  ): Promise<PersistedTelegramState> {
    const cleanup = state.pendingCleanup;
    if (!cleanup) return state;
    const retiring = await readOptionalSecret(
      generationTokenPath(cleanup.generation),
    );
    if (!retiring) {
      const cleaned: PersistedTelegramState = {
        ...state,
        pendingCleanup: undefined,
        updatedAt: clock(),
      };
      delete cleaned.pendingCleanup;
      await saveState(cleaned);
      await removeGenerationFiles(cleanup.generation);
      return cleaned;
    }
    let result: "ok" | "declined" | "unavailable";
    try {
      result = await deleteWebhook(retiring.toString("utf8"));
    } finally {
      retiring.fill(0);
    }
    if (result === "unavailable") return state;
    const cleaned: PersistedTelegramState = {
      ...state,
      pendingCleanup: undefined,
      updatedAt: clock(),
    };
    delete cleaned.pendingCleanup;
    await saveState(cleaned);
    await removeGenerationFiles(cleanup.generation);
    return cleaned;
  }

  /** Registers the staged generation's webhook and atomically promotes it via
   * `state.json` without ever overwriting the prior active generation's files. */
  async function promotePendingCandidate(
    current: PersistedTelegramState,
    fallbackWebhookUrl?: string,
  ): Promise<
    | {
        state: "connected";
        persisted: PersistedTelegramState;
      }
    | { state: "unconfirmed"; candidate: StagedCandidate }
    | { state: "declined" }
    | { state: "not-saved" }
  > {
    const candidate = current.pendingCandidate;
    if (!candidate) return { state: "not-saved" };
    const tokenBuf = await readOptionalSecret(
      generationTokenPath(candidate.generation),
    );
    const secretBuf = await readOptionalSecret(
      generationSecretPath(candidate.generation),
    );
    if (!tokenBuf || !secretBuf) {
      tokenBuf?.fill(0);
      secretBuf?.fill(0);
      const cleared: PersistedTelegramState = {
        ...current,
        pendingCandidate: undefined,
        updatedAt: clock(),
      };
      delete cleared.pendingCandidate;
      await saveState(cleared);
      return { state: "not-saved" };
    }
    const webhookUrl = candidate.webhookUrl || fallbackWebhookUrl;
    insist(webhookUrl, "web2_telegram_origin_required", 409);
    let hooked: "ok" | "declined" | "unavailable";
    try {
      hooked = await registerWebhook(
        tokenBuf.toString("utf8"),
        webhookUrl,
        secretBuf.toString("utf8"),
      );
    } finally {
      tokenBuf.fill(0);
      secretBuf.fill(0);
    }
    if (hooked === "unavailable") {
      return { state: "unconfirmed", candidate };
    }
    if (hooked === "declined") {
      const cleared: PersistedTelegramState = {
        ...current,
        pendingCandidate: undefined,
        updatedAt: clock(),
      };
      delete cleared.pendingCandidate;
      await saveState(cleared);
      await removeGenerationFiles(candidate.generation);
      return { state: "declined" };
    }

    // Webhook is confirmed on the candidate generation. Switch active
    // generation and record any distinct prior bot's cleanup in a single atomic
    // state.json commit before updating active delivery files.
    const retiringPrior: PendingCleanup | undefined =
      current.state === "connected" &&
      current.generation > 0 &&
      current.botId &&
      current.botId !== candidate.botId
        ? { generation: current.generation, botId: current.botId }
        : current.pendingCleanup;
    const supersededSameBotGeneration =
      current.state === "connected" &&
      current.generation > 0 &&
      current.generation !== candidate.generation &&
      current.botId === candidate.botId
        ? current.generation
        : null;

    const connectedAt = clock();
    let promoted: PersistedTelegramState = {
      schema: "pirate.web2-telegram-setup/1",
      state: "connected",
      generation: candidate.generation,
      botId: candidate.botId,
      username: candidate.username,
      requestId: candidate.requestId,
      webhookUrl,
      ...(retiringPrior ? { pendingCleanup: retiringPrior } : {}),
      connectedAt,
      updatedAt: connectedAt,
    };
    await saveState(promoted);
    await syncActiveDeliveryFiles(promoted);
    if (supersededSameBotGeneration !== null) {
      await removeGenerationFiles(supersededSameBotGeneration);
    }
    promoted = await drainPendingCleanup(promoted);
    return { state: "connected", persisted: promoted };
  }

  function toView(state: PersistedTelegramState): Web2TelegramBotView {
    if (state.state === "disconnected" && state.pendingCandidate) {
      return {
        state: "pending",
        generation: state.generation,
        botId: state.pendingCandidate.botId,
        username: state.pendingCandidate.username,
        ...(state.pendingCleanup ? { cleanupPending: true } : {}),
      };
    }
    return {
      state: state.state,
      generation: state.generation,
      ...(state.botId ? { botId: state.botId } : {}),
      ...(state.username ? { username: state.username } : {}),
      ...(state.state === "connected" && state.pendingCandidate
        ? {
            pendingReplacement: {
              botId: state.pendingCandidate.botId,
              username: state.pendingCandidate.username,
            },
          }
        : {}),
      ...(state.state === "disconnecting" || state.pendingCleanup
        ? { cleanupPending: true }
        : {}),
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
    let current = await loadState();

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
        current.state !== "disconnecting",
        "web2_telegram_disconnect_pending",
        409,
      );
      insist(
        typeof context.origin === "string" && context.origin.length > 0,
        "web2_telegram_origin_required",
        409,
      );
      const origin = httpsOrigin(context.origin);
      const webhookUrl = `${origin}/api/telegram/webhook`;
      const requestId = body.requestId;

      // Idempotent replay for an already-promoted request.
      if (
        current.state === "connected" &&
        current.requestId === requestId &&
        current.botId &&
        current.username
      ) {
        current = await drainPendingCleanup(current);
        return {
          action,
          state: "connected",
          botId: current.botId!,
          username: current.username!,
          generation: current.generation,
          recovered: true,
          cleanupPending: Boolean(current.pendingCleanup),
        };
      }

      // Idempotent replay for a staged candidate whose setWebhook was unconfirmed.
      if (current.pendingCandidate?.requestId === requestId) {
        const promoted = await promotePendingCandidate(current, webhookUrl);
        if (promoted.state === "connected") {
          return {
            action,
            state: "connected",
            botId: promoted.persisted.botId!,
            username: promoted.persisted.username!,
            generation: promoted.persisted.generation,
            recovered: true,
            cleanupPending: Boolean(promoted.persisted.pendingCleanup),
          };
        }
        if (promoted.state === "unconfirmed") {
          return {
            action,
            state: "unconfirmed",
            botId: promoted.candidate.botId,
            username: promoted.candidate.username,
            generation: promoted.candidate.generation,
          };
        }
        if (promoted.state === "declined") {
          return { action, state: "declined" };
        }
      }

      insist(
        body.baseGeneration === current.generation,
        "web2_telegram_generation_changed",
        409,
      );

      // Drain any prior retired bot cleanup before starting a fresh connect/replace.
      if (current.pendingCleanup) {
        current = await drainPendingCleanup(current);
        insist(
          !current.pendingCleanup,
          "web2_telegram_cleanup_pending",
          503,
        );
      }

      const botToken = body.botToken.trim();
      const verified = await verifyBotToken(botToken);
      if (verified.state === "declined") return { action, state: "declined" };
      if (verified.state === "unavailable")
        return { action, state: "unavailable" };

      const webhookSecret = randomBytes(32).toString("base64url");
      const abandonedCandidateGeneration =
        current.pendingCandidate?.generation ?? null;
      const nextGeneration =
        Math.max(
          current.generation,
          current.pendingCandidate?.generation ?? 0,
        ) + 1;
      const now = clock();

      // Stage candidate in its own generation files; active generation files
      // and active delivery files remain untouched until setWebhook succeeds.
      await writePrivateAtomic(
        input.directory,
        generationTokenName(nextGeneration),
        botToken + "\n",
      );
      await writePrivateAtomic(
        input.directory,
        generationSecretName(nextGeneration),
        webhookSecret + "\n",
      );
      const staged: PersistedTelegramState = {
        ...current,
        pendingCandidate: {
          generation: nextGeneration,
          botId: verified.botId,
          username: verified.username,
          requestId,
          webhookUrl,
        },
        updatedAt: now,
      };
      await saveState(staged);
      if (abandonedCandidateGeneration !== null) {
        await removeGenerationFiles(abandonedCandidateGeneration);
      }

      const promoted = await promotePendingCandidate(staged, webhookUrl);
      if (promoted.state === "connected") {
        return {
          action,
          state: "connected",
          botId: promoted.persisted.botId!,
          username: promoted.persisted.username!,
          generation: promoted.persisted.generation,
          recovered: false,
          cleanupPending: Boolean(promoted.persisted.pendingCleanup),
        };
      }
      if (promoted.state === "declined") {
        return { action, state: "declined" };
      }
      if (promoted.state === "unconfirmed") {
        return {
          action,
          state: "unconfirmed",
          botId: promoted.candidate.botId,
          username: promoted.candidate.username,
          generation: promoted.candidate.generation,
        };
      }
      return { action, state: "unavailable" };
    }

    if (action === "telegram-check") {
      exact(body, Object.hasOwn(body, "requestId") ? ["requestId"] : []);
      const requestId = Object.hasOwn(body, "requestId")
        ? body.requestId
        : undefined;
      if (requestId !== undefined) {
        insist(
          typeof requestId === "string" && REQUEST_ID_PATTERN.test(requestId),
          "web2_telegram_input_invalid",
        );
      }

      if (current.pendingCandidate) {
        if (
          requestId !== undefined &&
          current.pendingCandidate.requestId !== requestId
        ) {
          if (
            current.state === "connected" &&
            current.requestId === requestId &&
            current.botId &&
            current.username
          ) {
            current = await drainPendingCleanup(current);
            return {
              action,
              state: "connected",
              botId: current.botId!,
              username: current.username!,
              generation: current.generation,
              cleanupPending: Boolean(current.pendingCleanup),
            };
          }
          return { action, state: "not-saved" };
        }
        insist(
          typeof context.origin === "string" && context.origin.length > 0,
          "web2_telegram_origin_required",
          409,
        );
        const promoted = await promotePendingCandidate(
          current,
          `${httpsOrigin(context.origin)}/api/telegram/webhook`,
        );
        if (promoted.state === "connected") {
          return {
            action,
            state: "connected",
            botId: promoted.persisted.botId!,
            username: promoted.persisted.username!,
            generation: promoted.persisted.generation,
            cleanupPending: Boolean(promoted.persisted.pendingCleanup),
          };
        }
        if (promoted.state === "unconfirmed") {
          return {
            action,
            state: "unconfirmed",
            botId: promoted.candidate.botId,
            username: promoted.candidate.username,
            generation: promoted.candidate.generation,
          };
        }
        if (promoted.state === "declined") {
          return { action, state: "declined" };
        }
        return { action, state: "not-saved" };
      }

      if (requestId !== undefined && current.requestId !== requestId) {
        return { action, state: "not-saved" };
      }
      if (
        current.state !== "connected" ||
        !current.botId ||
        !current.username
      ) {
        if (current.pendingCleanup) {
          current = await drainPendingCleanup(current);
        }
        return { action, state: "not-saved" };
      }
      current = await drainPendingCleanup(current);
      return {
        action,
        state: "connected",
        botId: current.botId!,
        username: current.username!,
        generation: current.generation,
        cleanupPending: Boolean(current.pendingCleanup),
      };
    }

    if (action === "telegram-disconnect") {
      exact(body, ["baseGeneration"]);
      insist(
        Number.isSafeInteger(body.baseGeneration) &&
          (body.baseGeneration as number) > 0,
        "web2_telegram_input_invalid",
      );
      insist(
        current.state === "connected" || current.state === "disconnecting",
        "web2_telegram_not_connected",
        409,
      );
      insist(
        body.baseGeneration === current.generation,
        "web2_telegram_generation_changed",
        409,
      );

      const abandonedCandidateGeneration =
        current.pendingCandidate?.generation ?? null;
      const disconnectingState: PersistedTelegramState = {
        ...current,
        state: "disconnecting",
        pendingCandidate: undefined,
        updatedAt: clock(),
      };
      delete disconnectingState.pendingCandidate;
      // Atomic commit to disconnecting and immediate removal of active delivery
      // files disables local webhook delivery right away while keeping the
      // generation's private retry credential on disk until deleteWebhook confirms.
      await saveState(disconnectingState);
      await syncActiveDeliveryFiles(disconnectingState);
      if (abandonedCandidateGeneration !== null) {
        await removeGenerationFiles(abandonedCandidateGeneration);
      }

      const drained = await drainPendingCleanup(disconnectingState);

      const tokenBuf = await readOptionalSecret(
        generationTokenPath(drained.generation),
      );
      let deleteResult: "ok" | "declined" | "unavailable" = "ok";
      try {
        if (tokenBuf) {
          deleteResult = await deleteWebhook(tokenBuf.toString("utf8"));
        }
      } finally {
        tokenBuf?.fill(0);
      }

      if (deleteResult === "unavailable") {
        return {
          action,
          state: "unconfirmed",
          botId: drained.botId!,
          username: drained.username!,
          generation: drained.generation,
          webhookDeleted: false,
        };
      }

      const now = clock();
      const next: PersistedTelegramState = {
        schema: "pirate.web2-telegram-setup/1",
        state: "disconnected",
        generation: drained.generation,
        ...(drained.pendingCleanup
          ? { pendingCleanup: drained.pendingCleanup }
          : {}),
        disconnectedAt: now,
        updatedAt: now,
      };
      await saveState(next);
      await syncActiveDeliveryFiles(next);
      await removeGenerationFiles(drained.generation);
      return {
        action,
        state: "disconnected",
        generation: drained.generation,
        webhookDeleted: deleteResult === "ok",
      };
    }

    insist(false, "unknown_web2_action", 404);
  }

  return {
    directory: input.directory,
    tokenPath,
    secretPath,
    generationTokenPath,
    generationSecretPath,
    statePath,
    read,
    act,
  };
}

export type Web2TelegramSetup = Awaited<
  ReturnType<typeof createWeb2TelegramSetup>
>;
