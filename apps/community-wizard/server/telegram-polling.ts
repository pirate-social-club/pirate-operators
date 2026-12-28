import { setTimeout as delay } from "node:timers/promises";
import { insist } from "../../../packages/community/common.ts";
import { readJson } from "../../../packages/telegram/security.ts";

export interface TelegramPollingPorts {
  assertHeld(): Promise<void>;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  deliver(request: Request): Promise<Response>;
}

export interface TelegramPollingState {
  polling?: "connected" | "declined" | "conflict";
  nextUpdate?: { offset: number; at: number };
  lastRefusal?: { updateId: number; status: number };
}

interface PollingSession extends Required<TelegramPollingPorts> {
  held: boolean;
  lost: boolean;
  observed?: {
    generation: number;
    polling: TelegramPollingState["polling"];
    retryAt: number;
  };
}

// Only temporary I/O failures allow another ownership check. A missing,
// replaced or invalid lease must end this reader.
const readErrors = new Set(["EIO", "EINTR", "EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ENOMEM", "ESTALE", "ETIMEDOUT"]);

const transientRead = (error: unknown) => readErrors.has((error as NodeJS.ErrnoException)?.code ?? "");
const initialBackoff = 1000;
const nextBackoff = (ms: number) => Math.min(ms * 2, 60_000);

// Stay in the same abortable reader. Recheck ownership before retrying the
// state and custody reads. The live poll loop handles subsequent errors.
export async function preparePolling<T>(
  session: PollingSession,
  signal: AbortSignal,
  read: (retry: boolean) => Promise<T>,
) {
  let backoff = initialBackoff;
  let retry = false;
  while (!signal.aborted && !session.lost) {
    try {
      if (retry) await session.assertHeld();
      signal.throwIfAborted();
      return await read(retry);
    } catch (error) {
      if (signal.aborted || session.lost || !transientRead(error))
        throw error;
      session.held = false;
      await session.wait(backoff, signal);
      backoff = nextBackoff(backoff);
      retry = true;
    }
  }
}

// The installation lease excludes other processes. Also refuse a second loop
// opened under the same lease, including through another setup handle.
const active = new Set<string>();
export function telegramPolling(
  directory: string,
  run: (ports: PollingSession, signal: AbortSignal) => Promise<void>,
) {
  let owner: PollingSession | undefined;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;

  function resume() {
    if (!owner || owner.lost || running) return;
    controller = new AbortController();
    const { signal } = controller;
    running = run(owner, signal).catch(() => {
      // Never log transport errors. They can contain the Bot API URL.
      if (!signal.aborted) console.error("telegram_polling_stopped");
    }).finally(() => { running = undefined; });
  }
  async function pause() {
    controller?.abort();
    await running;
    running = undefined;
  }
  async function startPolling(ports: TelegramPollingPorts) {
    const session: PollingSession = {
      held: false, lost: false,
      deliver: ports.deliver,
      wait: ports.wait ?? ((ms, signal) => delay(ms, undefined, { signal })),
      async assertHeld() {
        try {
          await ports.assertHeld();
          session.held = true;
        } catch (error) {
          session.held = false;
          session.lost = !transientRead(error);
          throw error;
        }
      },
    };
    try {
      await session.assertHeld();
    } catch (error) {
      if (session.lost) throw error;
    }
    insist(!active.has(directory), "telegram_polling_active", 409);
    active.add(directory);
    owner = session;
    resume();
    let stopping: Promise<void> | undefined;
    return () => stopping ??= (async () => {
      owner = undefined;
      await pause();
      active.delete(directory);
    })();
  }
  const reading = () => Boolean(owner?.held && running && !controller?.signal.aborted);
  function status(state: TelegramPollingState & { generation: number }) {
    const current = owner?.observed;
    return current && current.generation === state.generation ? current.polling : state.polling;
  }
  return { startPolling, pause, resume, reading, status };
}

const timeout = 30;
const maxAgeSeconds = 86_400;
type BotReply = {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export async function pollTelegram(input: {
  session: PollingSession;
  origin: string;
  apiBase: string;
  secret: string;
  transport: typeof fetch;
  signal: AbortSignal;
  clock(): number;
  state: TelegramPollingState & { generation: number };
  save(change: TelegramPollingState): Promise<void>;
}) {
  const { signal, clock, state, session } = input;
  // A full disk can leave the saved status behind. Keep the current answer
  // through Wizard pauses, but never carry it to a replacement generation.
  if (!session.observed || session.observed.generation !== state.generation)
    session.observed = { generation: state.generation, polling: state.polling, retryAt: 0 };
  const observed = session.observed;
  let next = state.nextUpdate;
  let backoff = initialBackoff;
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
    await session.assertHeld();
    signal.throwIfAborted();
    const response = await session.deliver(new Request(input.origin + "/api/telegram/webhook", {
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
      insist(
        (response.status === 400 && (body.error === "telegram_update_invalid" || body.error === "telegram_identity_invalid")) ||
        (response.status === 409 && body.error === "telegram_update_conflict") ||
        (response.status === 413 && body.error === "telegram_body_too_large"),
        "telegram_delivery_failed",
      );
      return { lastRefusal: { updateId, status: response.status } };
    }
    if (body.method === "answerCallbackQuery") {
      const id = body.callback_query_id;
      insist(typeof id === "string" && id === update.callback_query?.id, "telegram_callback_invalid");
      // Webhooks send this in the HTTP response. With polling the answer is
      // a separate, time-limited courtesy and cannot undo an accepted receipt.
      await session.assertHeld();
      signal.throwIfAborted();
      await call("answerCallbackQuery", { callback_query_id: id }).catch(() => undefined);
    } else {
      insist(body.ok === true, "telegram_delivery_failed");
    }
    return {};
  }

  // A Wizard action can interrupt a delay. Preserve the remaining pause
  // for this reader only. A fresh service start tries immediately.
  if (!session.held) await session.wait(backoff, signal);
  const remaining = observed.retryAt - performance.now();
  if (remaining > 0) await session.wait(remaining, signal);
  while (!signal.aborted) {
    // A bot silent for a week may restart at a random lower number. After
    // the queue retention window, ask for the oldest outstanding item.
    const age = next ? clock() - next.at : -1;
    const offset = next && Number.isSafeInteger(next.at) && Number.isSafeInteger(next.offset) && next.offset > 0 &&
      age >= 0 && age < maxAgeSeconds ? next.offset : 0;
    let wait = 0;
    let refused = false;
    try {
      await session.assertHeld();
      signal.throwIfAborted();
      const started = performance.now();
      const { reply, status } = await call("getUpdates", {
        offset, timeout, limit: 1, allowed_updates: ["message", "callback_query"],
      });
      signal.throwIfAborted();
      if (status === 401 || status === 404 || status === 409) {
        const warning = status === 409 ? "conflict" : "declined";
        refused = true;
        wait = warning === "declined" ? 900_000 : observed.polling === "conflict" ? 300_000 : 60_000;
        observed.polling = warning;
        observed.retryAt = performance.now() + wait;
        if (state.polling !== warning) await input.save({ polling: warning });
        await session.wait(wait, signal);
        continue;
      }
      const retry = reply.parameters?.retry_after;
      if (typeof retry === "number" && Number.isFinite(retry))
        wait = Math.min(86_400, retry) * 1000;
      insist(status === 200 && reply.ok === true && Array.isArray(reply.result) &&
        reply.result.length <= 1, "telegram_poll_unavailable");
      const update = reply.result[0];
      if (reply.result.length)
        insist(Number.isSafeInteger(update?.update_id) && update.update_id >= offset &&
          update.update_id < Number.MAX_SAFE_INTEGER, "telegram_update_invalid");
      observed.polling = "connected";
      observed.retryAt = 0;
      if (state.polling !== "connected") await input.save({ polling: "connected" });
      if (update) {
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
      backoff = initialBackoff;
    } catch {
      if (signal.aborted || session.lost) return;
      wait = Math.max(wait, backoff);
      // A network error during a warning is not proof of recovery.
      if (!refused && session.held && observed.polling !== "connected") {
        wait = Math.max(wait, observed.polling === "declined" ? 900_000 : 300_000);
        observed.retryAt = performance.now() + wait;
      }
      backoff = nextBackoff(backoff);
    }
    if (wait) await session.wait(wait, signal);
  }
}
