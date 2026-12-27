import { setTimeout as delay } from "node:timers/promises";
import { insist } from "../../../packages/community/common.ts";
import { readJson } from "../../../packages/telegram/security.ts";

export interface TelegramPollingPorts {
  assertHeld(): Promise<void>;
  deliver(request: Request): Promise<Response>;
}

export interface TelegramPollingState {
  polling?: "connected" | "declined" | "conflict";
  nextUpdate?: { offset: number; at: number };
  lastRefusal?: { updateId: number; status: number };
}

// The installation lease excludes other processes. Also refuse a second loop
// opened under the same lease, including through another setup handle.
const active = new Set<string>();
export function telegramPolling(
  directory: string,
  run: (ports: TelegramPollingPorts, signal: AbortSignal) => Promise<void>,
) {
  let owner: TelegramPollingPorts | undefined;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;

  function resume() {
    if (!owner || running) return;
    controller = new AbortController();
    const { signal } = controller;
    running = run(owner, signal).catch(() => {
      // Never log transport errors. They can contain the Bot API URL.
      if (!signal.aborted) console.error("telegram_polling_stopped");
    });
  }
  async function pause() {
    controller?.abort();
    await running;
    running = undefined;
  }
  async function startPolling(ports: TelegramPollingPorts) {
    await ports.assertHeld();
    insist(!active.has(directory), "telegram_polling_active", 409);
    active.add(directory);
    owner = ports;
    resume();
    let stopping: Promise<void> | undefined;
    return () => stopping ??= (async () => {
      owner = undefined;
      await pause();
      active.delete(directory);
    })();
  }
  return { startPolling, pause, resume };
}

const timeout = 30;
const maxAgeSeconds = 86_400;
type BotReply = {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export async function pollTelegram(input: TelegramPollingPorts & {
  origin: string;
  apiBase: string;
  secret: string;
  transport: typeof fetch;
  signal: AbortSignal;
  clock(): number;
  state: TelegramPollingState;
  save(change: TelegramPollingState): Promise<void>;
}) {
  const { signal, clock, state } = input;
  let next = state.nextUpdate;
  let backoff = 1000;
  let emptyDelay = 1000;

  async function call(method: "getUpdates" | "answerCallbackQuery", body: object) {
    const response = await input.transport(input.apiBase + method, {
      method: "POST", redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(method === "getUpdates" ? 40_000 : 5000)]),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if ([401, 404, 409].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      return { reply: {} as BotReply, status: response.status };
    }
    const reply = await readJson(response, 128 * 1024) as BotReply;
    return { reply, status: response.ok ? reply.error_code ?? response.status : response.status };
  }

  async function handle(update: { update_id: number; callback_query?: { id?: string } }) {
    await input.assertHeld();
    signal.throwIfAborted();
    const response = await input.deliver(new Request(input.origin + "/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": input.secret,
      },
      body: JSON.stringify(update),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    }));
    const body = await readJson(response) as {
      ok?: boolean; method?: string; callback_query_id?: string; error?: string;
    };
    const updateId = update.update_id;
    if (!response.ok) {
      // Only a definitive refusal of this message can be passed over.
      // Wrong credentials, missing routes and alarm failures must retry.
      insist([400, 403, 409, 413].includes(response.status) &&
        /^telegram_(update_|callback_|voice_|identity_|private_chat_|forwarded_message_|body_too_large)/.test(body.error ?? ""),
        "telegram_delivery_failed");
      return { lastRefusal: { updateId, status: response.status } };
    }
    if (body.method === "answerCallbackQuery") {
      const id = body.callback_query_id;
      insist(typeof id === "string" && id === update.callback_query?.id, "telegram_callback_invalid");
      // Webhooks send this in the HTTP response. With polling the answer is
      // a separate, time-limited courtesy and cannot undo an accepted receipt.
      await input.assertHeld();
      signal.throwIfAborted();
      await call("answerCallbackQuery", { callback_query_id: id }).catch(() => undefined);
    } else {
      insist(body.ok === true, "telegram_delivery_failed");
    }
    return {};
  }

  while (!signal.aborted) {
    await input.assertHeld();
    signal.throwIfAborted();
    // A bot silent for a week may restart at a random lower number. After
    // the queue retention window, ask for the oldest outstanding item.
    const age = next ? clock() - next.at : -1;
    const offset = next && Number.isSafeInteger(next.at) && Number.isSafeInteger(next.offset) && next.offset > 0 &&
      age >= 0 && age < maxAgeSeconds ? next.offset : 0;
    let wait = 0;
    try {
      const started = performance.now();
      const { reply, status } = await call("getUpdates", {
        offset, timeout, limit: 1, allowed_updates: ["message", "callback_query"],
      });
      signal.throwIfAborted();
      if (status === 401 || status === 404 || status === 409) {
        await input.save({ polling: status === 409 ? "conflict" : "declined" });
        return;
      }
      const retry = reply.parameters?.retry_after;
      if (typeof retry === "number" && Number.isFinite(retry))
        wait = Math.min(86_400, retry) * 1000;
      insist(status === 200 && reply.ok === true && Array.isArray(reply.result) &&
        reply.result.length <= 1, "telegram_poll_unavailable");
      if (reply.result.length) {
        const update = reply.result[0];
        insist(Number.isSafeInteger(update?.update_id) && update.update_id >= offset &&
          update.update_id < Number.MAX_SAFE_INTEGER, "telegram_update_invalid");
        const change = await handle(update);
        signal.throwIfAborted();
        const nextUpdate = { offset: update.update_id + 1, at: clock() };
        await input.save({ ...change, nextUpdate });
        next = nextUpdate;
        emptyDelay = 1000;
      } else {
        // A proxy that returns an empty list immediately must not create
        // a busy loop. Ordinary long polls already provide the idle delay.
        if (performance.now() - started < timeout * 500) {
          wait = emptyDelay;
          emptyDelay = Math.min(emptyDelay * 2, timeout * 1000);
        } else {
          emptyDelay = 1000;
        }
      }
      backoff = 1000;
    } catch {
      if (signal.aborted) return;
      wait = Math.max(wait, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
    if (wait) await delay(wait, undefined, { signal });
  }
}
