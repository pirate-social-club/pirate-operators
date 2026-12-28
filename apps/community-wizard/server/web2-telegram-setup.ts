import { pollTelegram, preparePolling, telegramPolling, type TelegramPollingState } from "./telegram-polling.ts";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir, rename, rm } from "node:fs/promises";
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
 * generation `M` until `setWebhook` succeeds. Every uncertain staged candidate
 * whose `setWebhook` may already have applied on Telegram is preserved and
 * reconciled via `pendingCleanups` before being superseded by a different bot
 * or discarded on disconnect, while same-bot rotations never delete a bot's
 * own active or newly registered webhook.
 *
 * Disconnect immediately removes active delivery files (`bot-token.secret` and
 * `webhook-secret.secret`) to disable local delivery while retaining private
 * per-generation retry custody under state `disconnecting` (`cleanupPending:
 * true`) until every active and uncertain candidate webhook deletion confirms.
 * No secret ever appears in `state.json`, views, or outcomes. */
export interface Web2TelegramBotView {
  polling?: TelegramPollingState["polling"] | "stopped";
  state: "disconnected" | "pending" | "connected" | "disconnecting";
  generation: number;
  botId?: string;
  username?: string;
  pendingReplacement?: {
    botId: string;
    username: string;
  };
  cleanupPending?: boolean;
  cleanupCustodyMissing?: boolean;
  connectedAt?: number;
  disconnectedAt?: number;
  /** The owner skipped the step that asks for a first bot. */
  stepSkipped?: true;
}

export type Web2TelegramOutcome =
  | { action: "telegram-skip"; state: "skipped" }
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
  | { action: "telegram-connect"; state: "in-use"; botId: string; username: string; otherWebhook: string }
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
  | { action: "telegram-check"; state: "in-use"; botId: string; username: string; otherWebhook: string }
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
      custodyMissing?: boolean;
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
  /** True when the generation token file was missing on disk so remote
   * `deleteWebhook` could not be issued or confirmed. */
  custodyMissing?: boolean;
}

interface PersistedTelegramState extends TelegramPollingState {
  schema: "pirate.web2-telegram-setup/1";
  state: "disconnected" | "connected" | "disconnecting";
  generation: number;
  /** Monotonic high-water mark so an abandoned generation number is never reused. */
  lastAllocatedGeneration?: number;
  /** A declined replacement can advance the allocation past the bot that ran. */
  lastActive?: { generation: number; botId: string };
  journalHold?: true;
  botId?: string;
  username?: string;
  requestId?: string;
  webhookUrl?: string;
  /** Additional generations held for the currently active bot (e.g. an
   * uncertain same-bot token rotation) whose credentials stay available until
   * that bot is retired or disconnected. */
  sameBotBackupGenerations?: number[];
  /** True during `disconnecting` once the active bot's own webhook deletion
   * has confirmed, while another uncertain candidate's cleanup is still retrying. */
  activeWebhookDeleted?: boolean;
  /** True during `disconnecting` when active deletion completed only via
   * provider 401/404 (token already revoked) rather than `deleteWebhook: true`. */
  activeWebhookRevoked?: boolean;
  /** True during `disconnecting` when no active generation token file exists on
   * disk, leaving remote webhook deletion unconfirmed while local delivery stays off. */
  activeCustodyMissing?: boolean;
  pendingCandidate?: StagedCandidate;
  /** Legacy single-entry field tolerated on load and normalized into `pendingCleanups`. */
  pendingCleanup?: PendingCleanup;
  pendingCleanups?: PendingCleanup[];
  connectedAt?: number;
  disconnectedAt?: number;
  /** Asked once for each community, also after a new setup link or another browser. */
  stepSkipped?: true;
  updatedAt: number;
}

/** Also for a copy of the site, which names a damaged one. */
export function savedTelegramState(raw: string): PersistedTelegramState {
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
}

export interface Web2TelegramSetupInputs {
  /** Only the verified installed policy selects a Handshake main address. */
  primary?: { hostnameMode: "hns-primary"; origin: string };
  directory: string;
  apiOrigin?: string;
  transport?: typeof fetch;
  clock?: () => number;
}

const BOT_TOKEN_PATTERN = /^([0-9]{5,20}):([A-Za-z0-9_-]{21,128})$/;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,64}$/;
const REQUEST_ID_PATTERN = /^[a-f0-9]{16,128}$/;
const GUEST_PRIVATE_COMMANDS = [
  { command: "songs", description: "Choose a song to practice" },
  { command: "resume", description: "Continue your current lesson" },
  { command: "stop", description: "End your current lesson" },
  { command: "download", description: "Download the current song" },
  { command: "history", description: "Download your private lesson history" },
  { command: "website", description: "Open the current song on the website" },
  { command: "help", description: "Show available commands" },
] as const;

function generationTokenName(generation: number): string {
  return `bot-token-g${generation}.secret`;
}

function generationSecretName(generation: number): string {
  return `webhook-secret-g${generation}.secret`;
}

function dedupeCleanups(entries: PendingCleanup[]): PendingCleanup[] {
  const seen = new Set<number>();
  const ordered: PendingCleanup[] = [];
  for (const entry of entries) {
    if (seen.has(entry.generation)) continue;
    seen.add(entry.generation);
    ordered.push(entry);
  }
  return ordered;
}

function webhookPlace(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "another address";
  }
}

function highestGeneration(state: PersistedTelegramState): number {
  let max = Math.max(state.generation, state.lastAllocatedGeneration ?? 0);
  if (state.pendingCandidate && state.pendingCandidate.generation > max) {
    max = state.pendingCandidate.generation;
  }
  for (const gen of state.sameBotBackupGenerations ?? []) {
    if (gen > max) max = gen;
  }
  for (const entry of state.pendingCleanups ?? []) {
    if (entry.generation > max) max = entry.generation;
  }
  return max;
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

const WEBHOOK_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** One shared check for Settings, `/v1/active`, and upgrades: a connected
 * generation counts as live only when both its bot token (for the saved botId)
 * and webhook secret exist, are non-empty, and match the expected format. */
export async function hasValidTelegramGenerationFiles(input: {
  state: Web2TelegramBotView["state"];
  botId?: string;
  username?: string;
  generation: number;
  tokenPath: string;
  secretPath: string;
}): Promise<boolean> {
  if (
    input.state !== "connected" ||
    !input.username?.startsWith("@") ||
    !USERNAME_PATTERN.test(input.username.slice(1)) ||
    !input.botId ||
    !Number.isSafeInteger(input.generation) ||
    input.generation <= 0
  ) {
    return false;
  }
  const credential = await readOptionalSecret(input.tokenPath);
  try {
    if (
      !credential ||
      BOT_TOKEN_PATTERN.exec(credential.toString("utf8"))?.[1] !== input.botId
    ) {
      return false;
    }
    const webhook = await readOptionalSecret(input.secretPath);
    try {
      return Boolean(
        webhook && WEBHOOK_SECRET_PATTERN.test(webhook.toString("utf8")),
      );
    } finally {
      webhook?.fill(0);
    }
  } finally {
    credential?.fill(0);
  }
}

export async function hasValidTelegramGeneration(
  directory: string,
  view: Pick<Web2TelegramBotView, "state" | "botId" | "username" | "generation">,
): Promise<boolean> {
  if (!Number.isSafeInteger(view.generation) || view.generation <= 0) return false;
  return hasValidTelegramGenerationFiles({
    ...view,
    tokenPath: join(directory, generationTokenName(view.generation)),
    secretPath: join(directory, generationSecretName(view.generation)),
  });
}

/** Read the immutable generation before startup can rewrite delivery files.
 * This checks local consistency without calling the provider. */
export async function verifyTelegramGeneration(directory: string, view: Web2TelegramBotView) {
  insist(await hasValidTelegramGeneration(directory, view), "web2_upgrade_telegram_custody", 409);
}

export async function createWeb2TelegramSetup(input: Web2TelegramSetupInputs) {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  await privateDirectory(input.directory);
  const apiOrigin = httpsOrigin(input.apiOrigin ?? "https://api.telegram.org");
  const transport =
    input.transport ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const primaryOrigin = input.primary?.hostnameMode === "hns-primary"
    ? httpsOrigin(input.primary.origin) : undefined;
  const statePath = join(input.directory, "state.json");
  const tokenPath = join(input.directory, "bot-token.secret");
  const secretPath = join(input.directory, "webhook-secret.secret");
  const generationTokenPath = (generation: number) => {
    insist(
      Number.isSafeInteger(generation) && generation > 0,
      "web2_telegram_generation_invalid",
    );
    return join(input.directory, generationTokenName(generation));
  };
  const generationSecretPath = (generation: number) => {
    insist(
      Number.isSafeInteger(generation) && generation > 0,
      "web2_telegram_generation_invalid",
    );
    return join(input.directory, generationSecretName(generation));
  };

  async function removeGenerationFiles(generation: number): Promise<void> {
    await rm(generationTokenPath(generation), { force: true });
    await rm(generationSecretPath(generation), { force: true });
    await syncDirectory(input.directory);
  }

  async function readValidGenerationToken(
    generation: number,
    botId?: string,
  ): Promise<Buffer | null> {
    if (!botId) return null;
    const tokenBuf = await readOptionalSecret(generationTokenPath(generation));
    if (!tokenBuf) return null;
    if (BOT_TOKEN_PATTERN.exec(tokenBuf.toString("utf8"))?.[1] !== botId) {
      tokenBuf.fill(0);
      return null;
    }
    return tokenBuf;
  }

  async function hasActiveSecrets(
    state: PersistedTelegramState,
  ): Promise<boolean> {
    return hasValidTelegramGeneration(input.directory, state);
  }

  /** Reconciles the active runtime delivery files (`bot-token.secret` and
   * `webhook-secret.secret`) strictly from `state.json`. Only state `connected`
   * exposes active delivery files; `disconnecting` and `disconnected` remove
   * them immediately so local delivery is disabled even while remote webhook
   * cleanup retries. */
  async function syncActiveDeliveryFiles(
    state: PersistedTelegramState,
  ): Promise<void> {
    if (await hasActiveSecrets(state)) {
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
          return;
        }
      } finally {
        genToken?.fill(0);
        genSecret?.fill(0);
      }
    }
    await rm(tokenPath, { force: true });
    await rm(secretPath, { force: true });
    await syncDirectory(input.directory);
  }

  async function loadState(): Promise<PersistedTelegramState> {
    await privateDirectory(input.directory);
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(
        statePath,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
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
    let raw: string;
    try {
      const actual = await file.stat();
      // Atomic rename() can unlink an already-opened previous snapshot (nlink=0)
      // while still refusing hardlinks (nlink>1), wrong owners, or loose modes.
      insist(
        actual.isFile() &&
          actual.nlink <= 1 &&
          actual.size <= 65_536 &&
          actual.uid === process.getuid!() &&
          !(actual.mode & 0o077),
        "backend_private_file_required",
        503,
      );
      raw = (await file.readFile()).toString("utf8");
    } finally {
      await file.close();
    }
    const parsed = savedTelegramState(raw);
    const merged = dedupeCleanups([
      ...(parsed.pendingCleanups ?? []),
      ...(parsed.pendingCleanup ? [parsed.pendingCleanup] : []),
    ]);
    delete parsed.pendingCleanup;
    if (merged.length > 0) parsed.pendingCleanups = merged;
    else delete parsed.pendingCleanups;
    return parsed;
  }

  async function saveState(next: PersistedTelegramState): Promise<void> {
    const normalized: PersistedTelegramState = { ...next };
    delete normalized.pendingCleanup;
    if (normalized.pendingCleanups && normalized.pendingCleanups.length > 0) {
      normalized.pendingCleanups = dedupeCleanups(normalized.pendingCleanups);
    } else {
      delete normalized.pendingCleanups;
    }
    if (
      !normalized.sameBotBackupGenerations ||
      normalized.sameBotBackupGenerations.length === 0
    ) {
      delete normalized.sameBotBackupGenerations;
    }
    await writePrivateAtomic(
      input.directory,
      "state.json",
      JSON.stringify(normalized, null, 2) + "\n",
    );
    pollingGeneration = normalized.generation;
  }

  // Reconcile active delivery files on startup so any crash between a state.json
  // commit and file materialization recovers deterministically.
  const initial = await loadState();
  // A failed first polling read has no snapshot yet. Pin its retry to setup
  // until a successful read or a committed Wizard action supplies a new one.
  let pollingGeneration = initial.generation;
  await syncActiveDeliveryFiles(initial);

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

  async function registerPrivateCommands(botToken: string): Promise<void> {
    await callBotApi<boolean>(botToken, "setMyCommands", {
      scope: { type: "all_private_chats" },
      commands: GUEST_PRIVATE_COMMANDS,
    }).catch(() => undefined);
  }

  async function getWebhookUrl(botToken: string) {
    const reply = await callBotApi<{ url?: unknown }>(botToken, "getWebhookInfo", {});
    if (reply.state !== "ok") return reply;
    return typeof reply.result?.url === "string"
      ? { state: "ok" as const, url: reply.result.url.trim() }
      : { state: "unavailable" as const };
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

  async function deleteOwnWebhook(botToken: string, ownWebhookUrl?: string) {
    if (ownWebhookUrl) {
      const hook = await getWebhookUrl(botToken);
      if (hook.state !== "ok") return hook.state;
      if (hook.url !== ownWebhookUrl) return "skipped" as const;
    }
    return deleteWebhook(botToken);
  }

  /** Retries deleting every retired or superseded bot webhook in
   * `pendingCleanups` (skipping any `skipBotId`, e.g. when a bot is currently
   * active or being re-connected). Entries are tried newest-first per botId;
   * once `deleteWebhook` returns `ok` for a botId, all remaining entries for
   * that botId are satisfied and their secret files are removed after the
   * atomic `state.json` commit. */
  async function drainPendingCleanups(
    state: PersistedTelegramState,
    skipBotIds?: ReadonlySet<string>,
    ownWebhookUrl?: string,
  ): Promise<PersistedTelegramState> {
    const entries = state.pendingCleanups;
    if (!entries || entries.length === 0) return state;

    const ordered = [...entries].sort((a, b) => b.generation - a.generation);
    const deletedBots = new Set<string>();
    const remaining: PendingCleanup[] = [];
    const unlinkGenerations: number[] = [];
    let stateChanged = false;

    for (const entry of ordered) {
      if (skipBotIds?.has(entry.botId)) {
        remaining.push(entry);
        continue;
      }
      if (deletedBots.has(entry.botId)) {
        unlinkGenerations.push(entry.generation);
        continue;
      }
      const retiring = await readValidGenerationToken(
        entry.generation,
        entry.botId,
      );
      if (!retiring) {
        // Never treat missing local token custody as confirmed remote deletion.
        // Retain the unresolved entry so cleanupPending stays true until another
        // generation for the same bot confirms deleteWebhook or custody returns.
        if (!entry.custodyMissing) stateChanged = true;
        remaining.push({
          generation: entry.generation,
          botId: entry.botId,
          custodyMissing: true,
        });
        continue;
      }
      let result: "ok" | "skipped" | "declined" | "unavailable";
      try {
        result = await deleteOwnWebhook(retiring.toString("utf8"), ownWebhookUrl ?? state.webhookUrl);
      } finally {
        retiring.fill(0);
      }
      if (result === "unavailable") {
        if (entry.custodyMissing) stateChanged = true;
        remaining.push({ generation: entry.generation, botId: entry.botId });
      } else {
        if (result === "ok" || result === "skipped") deletedBots.add(entry.botId);
        unlinkGenerations.push(entry.generation);
      }
    }

    const finalRemaining: PendingCleanup[] = [];
    for (const entry of remaining) {
      if (!skipBotIds?.has(entry.botId) && deletedBots.has(entry.botId)) {
        unlinkGenerations.push(entry.generation);
      } else {
        finalRemaining.push(entry);
      }
    }

    if (unlinkGenerations.length === 0 && !stateChanged) return state;

    const cleaned: PersistedTelegramState = {
      ...state,
      ...(finalRemaining.length > 0 ? { pendingCleanups: finalRemaining } : {}),
      updatedAt: clock(),
    };
    if (finalRemaining.length === 0) delete cleaned.pendingCleanups;
    await saveState(cleaned);
    for (const gen of unlinkGenerations) {
      await removeGenerationFiles(gen);
    }
    return cleaned;
  }

  /** Registers the staged generation's webhook and atomically promotes it via
   * `state.json` without ever overwriting the prior active generation's files. */
  async function promotePendingCandidate(
    current: PersistedTelegramState,
    fallbackWebhookUrl?: string,
    options?: { checkOwnership?: boolean; takeOver?: boolean },
  ): Promise<
    | {
        state: "connected";
        persisted: PersistedTelegramState;
      }
    | { state: "unconfirmed"; candidate: StagedCandidate }
    | { state: "in-use"; candidate: StagedCandidate; otherWebhook: string }
    | { state: "declined" }
    | { state: "not-saved" }
  > {
    const candidate = current.pendingCandidate;
    if (!candidate) return { state: "not-saved" };
    const tokenBuf = await readValidGenerationToken(
      candidate.generation,
      candidate.botId,
    );
    const secretBuf = await readOptionalSecret(
      generationSecretPath(candidate.generation),
    );
    const secretValid = Boolean(
      secretBuf && WEBHOOK_SECRET_PATTERN.test(secretBuf.toString("utf8")),
    );
    if (!tokenBuf || !secretBuf || !secretValid) {
      tokenBuf?.fill(0);
      secretBuf?.fill(0);
      const cleared: PersistedTelegramState = {
        ...current,
        pendingCandidate: undefined,
        updatedAt: clock(),
      };
      delete cleared.pendingCandidate;
      await saveState(cleared);
      await removeGenerationFiles(candidate.generation);
      return { state: "not-saved" };
    }
    const webhookUrl = candidate.webhookUrl || fallbackWebhookUrl;
    insist(webhookUrl, "web2_telegram_origin_required", 409);
    try {
      if (options?.checkOwnership && !options.takeOver) {
        const hook = await getWebhookUrl(tokenBuf.toString("utf8"));
        if (hook.state === "declined") {
          secretBuf.fill(0);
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
        if (hook.state === "unavailable") {
          secretBuf.fill(0);
          return { state: "unconfirmed", candidate };
        }
        if (hook.url && hook.url !== webhookUrl) {
          secretBuf.fill(0);
          return {
            state: "in-use",
            candidate,
            otherWebhook: webhookPlace(hook.url),
          };
        }
      }
      let hooked: "ok" | "declined" | "unavailable";
      try {
        hooked = primaryOrigin
          ? await deleteWebhook(tokenBuf.toString("utf8"))
          : await registerWebhook(tokenBuf.toString("utf8"), webhookUrl, secretBuf.toString("utf8"));
      } finally {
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

      // Delivery is confirmed on the candidate generation. Switch active
      // generation and record any distinct prior bot's cleanup (including any
      // same-bot backup generations held for that prior bot) in a single atomic
      // state.json commit before updating active delivery files.
      const nextCleanups: PendingCleanup[] = [];
      const unlinkImmediately: number[] = [];
      for (const existing of current.pendingCleanups ?? []) {
        if (existing.botId === candidate.botId) {
          // Re-connecting a bot that had a pending retired entry: its freshly
          // confirmed setWebhook supersedes that cleanup without deleting it.
          if (existing.generation !== candidate.generation) {
            unlinkImmediately.push(existing.generation);
          }
        } else {
          nextCleanups.push(existing);
        }
      }

      if (current.state === "connected" && current.generation > 0 && current.botId) {
        const priorGens = [
          ...(current.sameBotBackupGenerations ?? []),
          current.generation,
        ].filter((g) => g !== candidate.generation);
        if (current.botId !== candidate.botId) {
          for (const gen of priorGens) {
            const priorToken = await readValidGenerationToken(gen, current.botId);
            const hasToken = Boolean(priorToken);
            priorToken?.fill(0);
            if (hasToken) {
              nextCleanups.push({ generation: gen, botId: current.botId });
            } else {
              unlinkImmediately.push(gen);
            }
          }
        } else {
          unlinkImmediately.push(...priorGens);
        }
      }

      const connectedAt = clock();
      let promoted: PersistedTelegramState = {
        schema: "pirate.web2-telegram-setup/1",
        state: "connected",
        generation: candidate.generation,
        lastAllocatedGeneration: Math.max(
          highestGeneration(current),
          candidate.generation,
        ),
        botId: candidate.botId,
        username: candidate.username,
        requestId: candidate.requestId,
        webhookUrl,
        ...(primaryOrigin ? {
          polling: "connected" as const,
          ...(candidate.botId === current.botId && current.nextUpdate ? { nextUpdate: current.nextUpdate } : {}),
        } : {}),
        ...(nextCleanups.length > 0
          ? { pendingCleanups: dedupeCleanups(nextCleanups) }
          : {}),
        connectedAt,
        updatedAt: connectedAt,
      };
      await saveState(promoted);
      await syncActiveDeliveryFiles(promoted);
      for (const gen of new Set(unlinkImmediately)) {
        await removeGenerationFiles(gen);
      }
      await registerPrivateCommands(tokenBuf.toString("utf8"));
      promoted = await drainPendingCleanups(promoted, new Set([candidate.botId]), webhookUrl);
      return { state: "connected", persisted: promoted };
    } finally {
      tokenBuf.fill(0);
    }
  }

  function hasCleanupPending(state: PersistedTelegramState): boolean {
    return (
      state.state === "disconnecting" ||
      Boolean(state.pendingCleanups && state.pendingCleanups.length > 0)
    );
  }

  function hasCleanupCustodyMissing(state: PersistedTelegramState): boolean {
    return (
      Boolean(state.activeCustodyMissing) ||
      Boolean(state.pendingCleanups?.some((entry) => entry.custodyMissing))
    );
  }

  function toView(state: PersistedTelegramState): Web2TelegramBotView {
    const status = polling && polling.status(state);
    const skipped = state.stepSkipped === true && state.state === "disconnected" ? { stepSkipped: true as const } : {};
    if (state.state === "disconnected" && state.pendingCandidate) {
      return {
        state: "pending",
        generation: state.generation,
        botId: state.pendingCandidate.botId,
        username: state.pendingCandidate.username,
        ...(hasCleanupPending(state) ? { cleanupPending: true } : {}),
        ...(hasCleanupCustodyMissing(state) ? { cleanupCustodyMissing: true } : {}),
        ...skipped,
      };
    }
    return {
      state: state.state,
      generation: state.generation,
      ...(primaryOrigin && state.state === "connected" ? {
        polling: status === "declined" || status === "conflict"
          ? status
          : polling && polling.reading() ? "connected" as const : "stopped" as const,
      } : {}),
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
      ...(hasCleanupPending(state) ? { cleanupPending: true } : {}),
      ...(hasCleanupCustodyMissing(state) ? { cleanupCustodyMissing: true } : {}),
      ...(state.connectedAt !== undefined
        ? { connectedAt: state.connectedAt }
        : {}),
      ...(state.disconnectedAt !== undefined
        ? { disconnectedAt: state.disconnectedAt }
        : {}),
      ...skipped,
    };
  }

  async function read(): Promise<Web2TelegramBotView> {
    const state = await loadState();
    if (state.state === "connected" && !(await hasActiveSecrets(state))) {
      return toView({
        schema: state.schema,
        state: "disconnected",
        generation: state.generation,
        lastAllocatedGeneration: highestGeneration(state),
        ...(state.pendingCandidate ? { pendingCandidate: state.pendingCandidate } : {}),
        ...(state.pendingCleanups?.length ? { pendingCleanups: state.pendingCleanups } : {}),
        ...(state.disconnectedAt !== undefined ? { disconnectedAt: state.disconnectedAt } : {}),
        ...(state.stepSkipped ? { stepSkipped: true as const } : {}),
        updatedAt: state.updatedAt,
      });
    }
    return toView(state);
  }

  async function act(
    action: string,
    body: Record<string, unknown>,
    context: { origin?: string | null },
  ): Promise<Web2TelegramOutcome> {
    let current = await loadState();
    if (current.journalHold === true && (action === "telegram-connect" || action === "telegram-check"))
      return { action, state: "unavailable" };
    if (primaryOrigin && (action === "telegram-connect" || action === "telegram-check"))
      insist(context.origin === primaryOrigin, "web2_telegram_origin_required", 409);
    const status = polling && polling.status(current);
    const failure = primaryOrigin && status !== "connected"
      ? status === "declined" ? "declined" as const : "unavailable" as const
      : undefined;
    const originWebhook =
      typeof context.origin === "string" && context.origin.length > 0
        ? `${httpsOrigin(context.origin)}/api/telegram/webhook`
        : undefined;

    if (action === "telegram-skip") {
      exact(body, []);
      if (!current.stepSkipped) await saveState({ ...current, stepSkipped: true, updatedAt: clock() });
      return { action, state: "skipped" };
    }

    if (action === "telegram-connect") {
      exact(body, ["botToken", "requestId", "baseGeneration", ...(Object.hasOwn(body, "takeOver") ? ["takeOver"] : [])]);
      insist(
        typeof body.botToken === "string" &&
          typeof body.requestId === "string" &&
          REQUEST_ID_PATTERN.test(body.requestId) &&
          Number.isSafeInteger(body.baseGeneration) &&
          (body.baseGeneration as number) >= 0 &&
          (body.takeOver === undefined || typeof body.takeOver === "boolean"),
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
        current.username &&
        (await hasActiveSecrets(current))
      ) {
        if (failure) return { action, state: failure };
        current = await drainPendingCleanups(current, new Set([current.botId]), webhookUrl);
        return {
          action,
          state: "connected",
          botId: current.botId!,
          username: current.username!,
          generation: current.generation,
          recovered: true,
          cleanupPending: hasCleanupPending(current),
        };
      }

      // Idempotent replay for a staged candidate whose setWebhook was unconfirmed.
      if (current.pendingCandidate?.requestId === requestId) {
        const promoted = await promotePendingCandidate(current, webhookUrl, {
          checkOwnership: true,
          takeOver: body.takeOver === true,
        });
        if (promoted.state === "connected") {
          return {
            action,
            state: "connected",
            botId: promoted.persisted.botId!,
            username: promoted.persisted.username!,
            generation: promoted.persisted.generation,
            recovered: true,
            cleanupPending: hasCleanupPending(promoted.persisted),
          };
        }
        if (promoted.state === "in-use") {
          return {
            action,
            state: "in-use",
            botId: promoted.candidate.botId,
            username: promoted.candidate.username,
            otherWebhook: promoted.otherWebhook,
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

      // Verify the incoming token before disturbing active or uncertain staged state.
      const botToken = body.botToken.trim();
      const verified = await verifyBotToken(botToken);
      if (verified.state === "declined") return { action, state: "declined" };
      if (verified.state === "unavailable")
        return { action, state: "unavailable" };
      if (body.takeOver !== true) {
        const hook = await getWebhookUrl(botToken);
        if (hook.state === "declined") return { action, state: "declined" };
        if (hook.state === "unavailable") return { action, state: "unavailable" };
        if (hook.url && hook.url !== webhookUrl)
          return { action, state: "in-use", botId: verified.botId, username: verified.username, otherWebhook: webhookPlace(hook.url) };
      }

      // Reconcile any uncertain staged candidate before superseding it so a
      // candidate whose setWebhook already landed on Telegram is never unlinked
      // without deleting its webhook. Preserve the same-bot cases safely:
      // - If the staged candidate is the SAME bot as the incoming bot C, C's
      //   setWebhook will supersede it without calling deleteWebhook.
      // - If the staged candidate is the SAME bot as the currently active bot A
      //   (and C is a different bot), retain its generation under
      //   sameBotBackupGenerations so active A's webhook stays live until C
      //   confirms, and then gets retired cleanly alongside A.
      // - Otherwise, move the distinct uncertain candidate into pendingCleanups
      //   and drain it before staging C.
      let unlinkAfterStage: number | null = null;
      const activeBotId =
        (await hasActiveSecrets(current)) ? current.botId : undefined;
      if (current.pendingCandidate) {
        const stagedPrev = current.pendingCandidate;
        if (stagedPrev.botId === verified.botId) {
          unlinkAfterStage = stagedPrev.generation;
        } else if (activeBotId && stagedPrev.botId === activeBotId) {
          const backups = Array.from(
            new Set([
              ...(current.sameBotBackupGenerations ?? []),
              stagedPrev.generation,
            ]),
          );
          const preserved: PersistedTelegramState = {
            ...current,
            sameBotBackupGenerations: backups,
            pendingCandidate: undefined,
            updatedAt: clock(),
          };
          delete preserved.pendingCandidate;
          await saveState(preserved);
          current = preserved;
        } else {
          const queued: PersistedTelegramState = {
            ...current,
            pendingCandidate: undefined,
            pendingCleanups: dedupeCleanups([
              ...(current.pendingCleanups ?? []),
              { generation: stagedPrev.generation, botId: stagedPrev.botId },
            ]),
            updatedAt: clock(),
          };
          delete queued.pendingCandidate;
          await saveState(queued);
          current = queued;
        }
      }

      // Drain any retired/superseded bots other than the active bot or incoming
      // bot C. If remote cleanup cannot be confirmed right now, leave those
      // entries durably in pendingCleanups and report unavailable rather than
      // stranding them or overwriting their credentials.
      if (current.pendingCleanups && current.pendingCleanups.length > 0) {
        const keepLive = new Set<string>([verified.botId]);
        if (activeBotId) keepLive.add(activeBotId);
        current = await drainPendingCleanups(current, keepLive, webhookUrl);
        const blocking = (current.pendingCleanups ?? []).filter(
          (entry) => !keepLive.has(entry.botId),
        );
        if (blocking.length > 0) {
          return { action, state: "unavailable" };
        }
      }

      const webhookSecret = randomBytes(32).toString("base64url");
      const nextGeneration = highestGeneration(current) + 1;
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
        lastAllocatedGeneration: nextGeneration,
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
      if (unlinkAfterStage !== null) {
        await removeGenerationFiles(unlinkAfterStage);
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
          cleanupPending: hasCleanupPending(promoted.persisted),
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
      exact(body, [
        ...(Object.hasOwn(body, "requestId") ? ["requestId"] : []),
        ...(Object.hasOwn(body, "takeOver") ? ["takeOver"] : []),
      ]);
      const requestId = Object.hasOwn(body, "requestId")
        ? body.requestId
        : undefined;
      if (requestId !== undefined) {
        insist(
          typeof requestId === "string" && REQUEST_ID_PATTERN.test(requestId),
          "web2_telegram_input_invalid",
        );
      }
      if (body.takeOver !== undefined) {
        insist(typeof body.takeOver === "boolean", "web2_telegram_input_invalid");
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
            current.username &&
            (await hasActiveSecrets(current))
          ) {
            if (failure) return { action, state: failure };
            current = await drainPendingCleanups(
              current,
              new Set([current.botId]),
              originWebhook,
            );
            return {
              action,
              state: "connected",
              botId: current.botId!,
              username: current.username!,
              generation: current.generation,
              cleanupPending: hasCleanupPending(current),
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
          { checkOwnership: true, takeOver: body.takeOver === true },
        );
        if (promoted.state === "connected") {
          return {
            action,
            state: "connected",
            botId: promoted.persisted.botId!,
            username: promoted.persisted.username!,
            generation: promoted.persisted.generation,
            cleanupPending: hasCleanupPending(promoted.persisted),
          };
        }
        if (promoted.state === "in-use") {
          return {
            action,
            state: "in-use",
            botId: promoted.candidate.botId,
            username: promoted.candidate.username,
            otherWebhook: promoted.otherWebhook,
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
        !current.username ||
        !(await hasActiveSecrets(current))
      ) {
        if (current.pendingCleanups && current.pendingCleanups.length > 0) {
          current = await drainPendingCleanups(current, undefined, originWebhook);
        }
        return { action, state: "not-saved" };
      }
      if (failure) return { action, state: failure };
      current = await drainPendingCleanups(current, new Set([current.botId]), originWebhook);
      return {
        action,
        state: "connected",
        botId: current.botId!,
        username: current.username!,
        generation: current.generation,
        cleanupPending: hasCleanupPending(current),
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

      // Preserve any uncertain staged candidate before disconnecting:
      // - Distinct botId -> enqueue in pendingCleanups so its webhook is deleted.
      // - Same botId as active bot -> hold in sameBotBackupGenerations so its
      //   newer token is tried first for deleting the active bot's webhook.
      const nextCleanups = [...(current.pendingCleanups ?? [])];
      const nextBackups = [...(current.sameBotBackupGenerations ?? [])];
      if (current.pendingCandidate) {
        const stagedPrev = current.pendingCandidate;
        if (current.botId && stagedPrev.botId === current.botId) {
          nextBackups.push(stagedPrev.generation);
        } else {
          nextCleanups.push({
            generation: stagedPrev.generation,
            botId: stagedPrev.botId,
          });
        }
      }

      const disconnectingState: PersistedTelegramState = {
        ...current,
        state: "disconnecting",
        pendingCandidate: undefined,
        ...(nextBackups.length > 0
          ? { sameBotBackupGenerations: Array.from(new Set(nextBackups)) }
          : {}),
        ...(nextCleanups.length > 0
          ? { pendingCleanups: dedupeCleanups(nextCleanups) }
          : {}),
        updatedAt: clock(),
      };
      delete disconnectingState.pendingCandidate;
      // Atomic commit to disconnecting and immediate removal of active delivery
      // files disables local webhook delivery right away while retaining all
      // private generation tokens until every remote deleteWebhook confirms.
      await saveState(disconnectingState);
      await syncActiveDeliveryFiles(disconnectingState);

      const ownWebhookUrl = disconnectingState.webhookUrl ?? originWebhook;
      // Drain every distinct retired or uncertain candidate bot's webhook first.
      let drained = await drainPendingCleanups(
        disconnectingState,
        disconnectingState.botId ? new Set([disconnectingState.botId]) : undefined,
        ownWebhookUrl,
      );

      // Delete the active bot's own webhook (trying newest token generation
      // first when a same-bot rotation was staged) unless already confirmed on
      // an earlier retry attempt.
      let activeDeleted = Boolean(drained.activeWebhookDeleted);
      let activeRevoked = Boolean(drained.activeWebhookRevoked);
      const activeGenerations = Array.from(
        new Set([
          ...(drained.sameBotBackupGenerations ?? []),
          drained.generation,
        ]),
      ).sort((a, b) => b - a);

      if (!activeDeleted) {
        let sawUnavailable = false;
        let sawOk = false;
        let sawSkipped = false;
        let sawDeclined = false;
        let foundAnyToken = false;
        for (const gen of activeGenerations) {
          const tokenBuf = await readValidGenerationToken(gen, drained.botId);
          if (!tokenBuf) continue;
          foundAnyToken = true;
          let res: "ok" | "skipped" | "declined" | "unavailable";
          try {
            res = await deleteOwnWebhook(tokenBuf.toString("utf8"), ownWebhookUrl);
          } finally {
            tokenBuf.fill(0);
          }
          if (res === "ok") {
            sawOk = true;
            break;
          }
          if (res === "skipped") {
            sawSkipped = true;
            break;
          }
          if (res === "declined") {
            sawDeclined = true;
            continue;
          }
          sawUnavailable = true;
          break;
        }
        if (sawOk) {
          activeDeleted = true;
          activeRevoked = false;
        } else if (sawSkipped || (!sawUnavailable && sawDeclined) || !foundAnyToken) {
          activeDeleted = true;
          activeRevoked = true;
        }
        if (activeDeleted) {
          const updated: PersistedTelegramState = {
            ...drained,
            activeWebhookDeleted: true,
            ...(activeRevoked ? { activeWebhookRevoked: true } : {}),
            activeCustodyMissing: undefined,
            sameBotBackupGenerations: undefined,
            updatedAt: clock(),
          };
          delete updated.activeCustodyMissing;
          delete updated.sameBotBackupGenerations;
          await saveState(updated);
          for (const gen of activeGenerations) {
            await removeGenerationFiles(gen);
          }
          drained = updated;
        } else if (drained.activeCustodyMissing) {
          const restored: PersistedTelegramState = {
            ...drained,
            activeCustodyMissing: undefined,
            updatedAt: clock(),
          };
          delete restored.activeCustodyMissing;
          await saveState(restored);
          drained = restored;
        }
      }

      const remainingDistinct = (drained.pendingCleanups ?? []).filter(
        (entry) => entry.botId !== drained.botId,
      );
      if (!activeDeleted || remainingDistinct.length > 0) {
        return {
          action,
          state: "unconfirmed",
          botId: drained.botId!,
          username: drained.username!,
          generation: drained.generation,
          webhookDeleted: false,
          ...(hasCleanupCustodyMissing(drained) ? { custodyMissing: true } : {}),
        };
      }

      const sameBotLeftovers = (drained.pendingCleanups ?? []).filter(
        (entry) => entry.botId === drained.botId,
      );
      const now = clock();
      const next: PersistedTelegramState = {
        schema: "pirate.web2-telegram-setup/1",
        state: "disconnected",
        generation: highestGeneration(drained),
        lastAllocatedGeneration: highestGeneration(drained),
        lastActive: { generation: drained.generation, botId: drained.botId! },
        disconnectedAt: now,
        stepSkipped: true,
        updatedAt: now,
      };
      await saveState(next);
      await syncActiveDeliveryFiles(next);
      for (const entry of sameBotLeftovers) {
        await removeGenerationFiles(entry.generation);
      }
      return {
        action,
        state: "disconnected",
        generation: next.generation,
        webhookDeleted: !activeRevoked,
      };
    }

    insist(false, "unknown_web2_action", 404);
  }

  async function readPollingSetup(retry: boolean) {
    const state = await loadState();
    if (retry && state.generation !== pollingGeneration) return;
    pollingGeneration = state.generation;
    if (state.state !== "connected" ||
        (state.polling !== "connected" && state.polling !== "conflict" && state.polling !== "declined") ||
        !state.botId || !await hasActiveSecrets(state)) return;
    const token = await readValidGenerationToken(state.generation, state.botId);
    if (!token) return;
    try {
      const secret = await readOptionalSecret(generationSecretPath(state.generation));
      if (!secret) return;
      try {
        const value = secret.toString("utf8");
        if (!WEBHOOK_SECRET_PATTERN.test(value)) return;
        return { state, apiBase: apiOrigin + "/bot" + token.toString("utf8") + "/", secret: value };
      } finally {
        secret.fill(0);
      }
    } finally {
      token.fill(0);
    }
  }

  const polling = primaryOrigin && telegramPolling(input.directory, async (ports, signal) => {
    const setup = await preparePolling(ports, signal, readPollingSetup);
    if (!setup) return;
    const { state, apiBase, secret } = setup;
    await pollTelegram({
      session: ports, signal, clock, state, origin: primaryOrigin, transport,
      apiBase, secret,
      async save(change) {
        await ports.assertHeld();
        signal.throwIfAborted();
        const updated = { ...state, ...change };
        await saveState(updated);
        Object.assign(state, change);
      },
    });
  });

  // The Wizard serializes actions. Drain the reader before changing state.json
  // so a late offset write can never resurrect a disconnected generation.
  async function change(...args: Parameters<typeof act>) {
    if (!polling) return act(...args);
    await polling.pause();
    try {
      return await act(...args);
    } finally {
      polling.resume();
    }
  }

  return {
    directory: input.directory,
    tokenPath,
    secretPath,
    generationTokenPath,
    generationSecretPath,
    statePath,
    read,
    act: polling ? change : act,
    ...(polling ? { startPolling: polling.startPolling } : {}),
  };
}

export type Web2TelegramSetup = Awaited<
  ReturnType<typeof createWeb2TelegramSetup>
>;
