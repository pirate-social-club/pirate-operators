import { DurableObject } from "cloudflare:workers";
import { integer, QueueFailure, requireQueue } from "./durable-queue-store.ts";
import { heldForUpgrade, type UpgradeHold } from "../../services/upgrade-hold.ts";

// A fixed-interval recovery scan for the actual community scheduled handler.
// Missed intervals coalesce; this is not a general cron/workflows replacement.
interface MaintenanceConfiguration {
  version: 1; scope: string; name: string;
  intervalSeconds: number; retryDelaySeconds: number; leaseMs: number;
}
interface Tick {
  id: string; scheduledAt: number; attempts: number; lease: string | null;
}
interface MaintenanceState {
  nextAt: number; tick: Tick;
  last: { id: string; scheduledAt: number; completedAt: number; attempts: number; outcome: "ok" | "failed-no-retry" } | null;
}
interface MaintenanceEnvironment extends UpgradeHold {
  MAINTENANCE_CONFIGURATION: string;
  // Only the private controller may set this scheduler binding after verification.
  MAINTENANCE_PREDECESSOR_CONFIGURATION?: string;
  MAINTENANCE_STATE: DurableObjectNamespace;
  CONSUMER: { scheduled(options: { scheduledTime: Date }): Promise<unknown> };
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && value.length === 36 &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
function configuration(json: string): MaintenanceConfiguration {
  const c: unknown = JSON.parse(json);
  requireQueue(object(c) && Object.keys(c).length === 6 && c.version === 1 &&
    typeof c.scope === "string" && c.scope.length === 64 && /^[a-f0-9]{64}$/.test(c.scope) &&
    typeof c.name === "string" && c.name.length > 0 && c.name.length <= 64 &&
    /^[a-z]/.test(c.name) && !/[^a-z0-9_-]/.test(c.name) &&
    integer(c.intervalSeconds, 1, 86400) && integer(c.retryDelaySeconds, 1, 86400) &&
    integer(c.leaseMs, 30_000, 3_600_000), "maintenance_config_invalid");
  return Object.freeze({ version: 1, scope: c.scope, name: c.name, intervalSeconds: c.intervalSeconds,
    retryDelaySeconds: c.retryDelaySeconds, leaseMs: c.leaseMs });
}
function schedulerConfiguration(env: MaintenanceEnvironment) {
  const current = configuration(env.MAINTENANCE_CONFIGURATION);
  const binding = env.MAINTENANCE_PREDECESSOR_CONFIGURATION;
  if (binding === undefined) return { current, predecessor: undefined };
  // Both identities use the same fixed field order as the original v1 writer.
  const predecessor = JSON.stringify(configuration(binding));
  requireQueue(current.intervalSeconds === 60 &&
    predecessor === JSON.stringify({ ...current, intervalSeconds: 300 }),
    "maintenance_transition_invalid");
  return { current, predecessor };
}
function unavailable(error: unknown) {
  return Response.json({ error: error instanceof QueueFailure ? error.message : "maintenance_internal_failure" },
    { status: error instanceof QueueFailure ? error.status : 503 });
}
export class PersistentMaintenance extends DurableObject<MaintenanceEnvironment> {
  readonly #config: MaintenanceConfiguration;
  readonly #ready: Promise<void>;
  constructor(ctx: DurableObjectState, env: MaintenanceEnvironment) {
    super(ctx, env);
    requireQueue(typeof env.CONSUMER?.scheduled === "function", "maintenance_native_consumer_binding_missing");
    const { current, predecessor } = schedulerConfiguration(env);
    this.#config = current;
    this.#ready = ctx.blockConcurrencyWhile(() => this.#initialize(predecessor));
  }
  async #state(tx: DurableObjectTransaction) {
    const state = await tx.get<MaintenanceState>("state");
    requireQueue(state && Object.keys(state).length === 3 && integer(state.nextAt, 0, 8_640_000_000_000_000) &&
      state.tick && Object.keys(state.tick).length === 4 && uuid(state.tick.id) &&
      integer(state.tick.scheduledAt, 0, 8_640_000_000_000_000) && integer(state.tick.attempts, 0, Number.MAX_SAFE_INTEGER) &&
      (state.tick.lease === null || uuid(state.tick.lease)),
    "maintenance_state_invalid");
    const last = state.last;
    requireQueue(last === null || (object(last) && Object.keys(last).length === 5 && uuid(last.id) &&
      integer(last.scheduledAt, 0, 8_640_000_000_000_000) && integer(last.completedAt, 0, 8_640_000_000_000_000) &&
      integer(last.attempts, 1, Number.MAX_SAFE_INTEGER) && ["ok", "failed-no-retry"].includes(last.outcome)),
    "maintenance_last_result_invalid");
    return state;
  }
  async #initialize(predecessor: string | undefined) {
    const now = Date.now(), id = crypto.randomUUID();
    await this.ctx.storage.transaction(async (tx) => {
      const expected = JSON.stringify(this.#config), existing = await tx.get<string>("identity");
      if (existing === undefined) {
        requireQueue(predecessor === undefined, "maintenance_predecessor_missing");
        requireQueue((await tx.list({ limit: 1 })).size === 0, "maintenance_existing_state_not_adopted");
        await tx.put("identity", expected);
        const state: MaintenanceState = { nextAt: now, tick: { id, scheduledAt: now, attempts: 0, lease: null }, last: null };
        await tx.put("state", state);
      } else requireQueue(existing === expected || existing === predecessor, "maintenance_identity_or_config_changed");
      const state = await this.#state(tx);
      const alarm = await tx.getAlarm();
      if (predecessor !== undefined) {
        // A v1 scheduler owns exactly identity and state. Check on replay too.
        requireQueue((await tx.list({ limit: 3 })).size === 2, "maintenance_unexpected_storage");
        requireQueue(alarm === null || integer(alarm, 0, 8_640_000_000_000_000), "maintenance_alarm_invalid");
        const { tick } = state;
        // Wall-clock corrections can move a retry deadline before the original tick.
        if (tick.attempts === 0) requireQueue(tick.lease === null &&
          state.nextAt === tick.scheduledAt, "maintenance_state_invalid");
      }
      // Nothing here waits longer than this. A later time was stored by a clock
      // that ran ahead, and no tick would run until that date.
      const longest = Math.max(this.#config.leaseMs, 1000 * Math.max(this.#config.intervalSeconds,
        this.#config.retryDelaySeconds, predecessor === undefined ? 0 : configuration(predecessor).intervalSeconds));
      if (state.nextAt > now + longest) {
        state.nextAt = now;
        // The tick after this one is counted from here.
        state.tick.scheduledAt = Math.min(state.tick.scheduledAt, now);
        await tx.put("state", state);
        await tx.setAlarm(now + 1);
      }
      if (predecessor !== undefined && existing === predecessor) {
        await tx.put("identity", expected);
        // A retry has a null lease too. Only idle ticks follow the new interval.
        const at = Math.min(state.nextAt, now + this.#config.intervalSeconds * 1000);
        if (state.tick.attempts === 0 && at < state.nextAt) {
          state.tick.scheduledAt = at;
          state.nextAt = at;
          await tx.put("state", state);
          await tx.setAlarm(at);
          return;
        }
      }
      if (alarm === null) await tx.setAlarm(Math.max(now + 1, state.nextAt));
    });
    await this.ctx.storage.sync();
  }
  async #claim(): Promise<Tick | null> {
    const lease = crypto.randomUUID();
    const tick = await this.ctx.storage.transaction(async (tx) => {
      const state = await this.#state(tx), now = Date.now();
      if (state.nextAt > now) { await tx.setAlarm(state.nextAt); return null; }
      requireQueue(state.tick.attempts < Number.MAX_SAFE_INTEGER, "maintenance_attempt_counter_exhausted");
      state.tick.attempts++; state.tick.lease = lease; state.nextAt = now + this.#config.leaseMs;
      await tx.put("state", state); await tx.setAlarm(state.nextAt); return { ...state.tick };
    });
    await this.ctx.storage.sync(); return tick;
  }
  async #settle(tick: Tick, result: { outcome: string; noRetry: boolean }) {
    const nextId = crypto.randomUUID();
    await this.ctx.storage.transaction(async (tx) => {
      const state = await this.#state(tx), now = Date.now();
      requireQueue(tick.lease !== null && state.tick.id === tick.id && state.tick.lease === tick.lease &&
        state.tick.attempts === tick.attempts, "maintenance_lease_changed");
      if (result.outcome === "ok" || result.noRetry) {
        state.last = { id: tick.id, scheduledAt: tick.scheduledAt, completedAt: now, attempts: tick.attempts,
          outcome: result.outcome === "ok" ? "ok" : "failed-no-retry" };
        const interval = this.#config.intervalSeconds * 1000;
        // Coalesce offline periods. Recovery scans current durable app state;
        // do not replay an unbounded sequence of missed cron timestamps.
        // A tick from a clock that ran ahead must not set the next one after it.
        const from = Math.min(tick.scheduledAt, now);
        const scheduledAt = from + Math.max(1, Math.floor((now - from) / interval) + 1) * interval;
        state.tick = { id: nextId, scheduledAt, attempts: 0, lease: null }; state.nextAt = scheduledAt;
      } else {
        state.tick.lease = null; state.nextAt = now + this.#config.retryDelaySeconds * 1000;
      }
      await tx.put("state", state); await tx.setAlarm(Math.max(now + 1, state.nextAt));
    });
    await this.ctx.storage.sync();
  }
  async alarm(): Promise<void> {
    await this.#ready;
    if (await heldForUpgrade(this.env, this.ctx.storage)) return;
    const tick = await this.#claim(); if (!tick) return;
    let result = { outcome: "exception", noRetry: false };
    try {
      const response = await this.env.CONSUMER.scheduled({ scheduledTime: new Date(tick.scheduledAt) });
      requireQueue(object(response) && typeof response.outcome === "string" && typeof response.noRetry === "boolean",
        "maintenance_consumer_result_invalid");
      result = { outcome: response.outcome, noRetry: response.noRetry };
    } catch {
      // Persist an actual retry; never replace a failed real handler with an
      // invented successful tick or log a potentially secret error body.
    }
    await this.#settle(tick, result);
  }
  async fetch(request: Request): Promise<Response> {
    try {
      await this.#ready;
      const url = new URL(request.url);
      requireQueue(request.method === "GET" && url.pathname === "/status" && url.search === "", "maintenance_route_missing", 404);
      const state = await this.ctx.storage.transaction((tx) => this.#state(tx));
      return Response.json({ nextAt: state.nextAt, tick: state.tick.id, scheduledAt: state.tick.scheduledAt,
        attempts: state.tick.attempts, inFlight: state.tick.lease !== null, last: state.last });
    } catch (error) { return unavailable(error); }
  }
}

// Private-only initialization/health service. The admitted startup controller
// must initialize/read this before opening application ingress. That controller
// and real alarm restart qualification are not implemented by this module.
export default {
  async fetch(request: Request, env: MaintenanceEnvironment): Promise<Response> {
    try {
      const { current: config } = schedulerConfiguration(env);
      return await env.MAINTENANCE_STATE.get(env.MAINTENANCE_STATE.idFromName(config.scope + ":" + config.name)).fetch(request);
    } catch (error) { return unavailable(error); }
  },
} satisfies ExportedHandler<MaintenanceEnvironment>;
