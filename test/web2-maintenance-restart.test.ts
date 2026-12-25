import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { canonicalProfile } from "../deploy/linux/profile-canonical.ts";

const prior = {
  version: 1, scope: "a".repeat(64), name: "recovery",
  intervalSeconds: 300, retryDelaySeconds: 120, leaseMs: 180_000,
};
const current = { ...prior, intervalSeconds: 60 };
const authorized = JSON.stringify(prior);
const timeout = 30_000;

interface Status {
  nextAt: number;
  tick: string;
  scheduledAt: number;
  attempts: number;
  inFlight: boolean;
  last: null | {
    id: string;
    scheduledAt: number;
    completedAt: number;
    attempts: number;
    outcome: string;
  };
  alarm: number | null;
  identity: string;
  lease: string | null;
  deliveries: number[];
}

let script: string;
before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: "lab-clock-fixture.ts",
      contents: `
        import worker, { PersistentMaintenance as Scheduler }
          from "./deploy/linux/durable-maintenance-worker.ts";
        export default worker;

        // Keep the worker's constructor, routing and native alarm handler.
        export class PersistentMaintenance extends Scheduler {
          constructor(ctx, env) {
            const deliveries = [];
            // The server's clock runs ahead for as long as this process lives.
            const real = Date.now;
            if (env.AHEAD) Date.now = () => real() + Number(env.AHEAD);
            super(ctx, { ...env, CONSUMER: {
              async scheduled({ scheduledTime }) {
                deliveries.push(scheduledTime.getTime());
                if (env.TICK === "corrected") Date.now = real;
                if (["failed", "corrected"].includes(env.TICK)) throw new Error("fixture_outage");
                if (env.TICK === "interrupted") return new Promise(() => {});
                return { outcome: "ok", noRetry: false };
              }
            }});
            this.deliveries = deliveries;
          }
          async fetch(request) {
            if (this.env.AHEAD) {
              // workerd's own clock is right, so it would not ring for that time.
              const tick = this.alarm();
              if (this.env.TICK === "interrupted")
                while (!this.deliveries.length) await new Promise(done => setTimeout(done, 5));
              else await tick;
            }
            const response = await super.fetch(request);
            if (!response.ok) return response;
            const status = await response.json();
            const storage = this.ctx.storage;
            return Response.json({
              ...status, deliveries: this.deliveries,
              alarm: await storage.getAlarm(),
              identity: await storage.get("identity"),
              lease: (await storage.get("state")).tick.lease,
            });
          }
        }
      `,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2024",
    external: ["cloudflare:workers"],
    logLevel: "silent",
  });
  script = bundle.outputFiles[0].text;
});

// Open the same namespace only while the scheduler is stopped. This lets us
// seed rare states and inspect failed boots without triggering initialization.
const diskFixture = `
  import { DurableObject } from "cloudflare:workers";
  export class PersistentMaintenance extends DurableObject {
    async alarm() { throw new Error("unexpected fixture alarm"); }
    async fetch() {
      const storage = this.ctx.storage;
      if (this.env.SEED) {
        const state = JSON.parse(this.env.SEED);
        await storage.transaction(async tx => {
          await tx.put("identity", this.env.IDENTITY);
          await tx.put("state", state);
          if (state.nextAt > Date.now()) await tx.setAlarm(state.nextAt);
        });
        await storage.sync();
      }
      return Response.json({
        identity: await storage.get("identity"),
        state: await storage.get("state"),
        alarm: await storage.getAlarm(),
      });
    }
  }
  export default {
    fetch(request, env) {
      return env.MAINTENANCE_STATE.getByName(env.KEY).fetch(request);
    }
  };
`;

async function lab(t: TestContext) {
  const directory = await mkdtemp(join(process.cwd(), ".lab-clock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  async function run<T>(
    source: string, bindings: Record<string, string>,
    inspect: (runtime: Miniflare) => Promise<T>,
  ) {
    const runtime = new Miniflare({
      modules: true, script: source, bindings,
      compatibilityDate: "2026-08-06",
      durableObjects: { MAINTENANCE_STATE: { className: "PersistentMaintenance", useSQLite: true } },
      durableObjectsPersist: directory,
    });
    try {
      return await inspect(runtime);
    } finally {
      await runtime.dispose();
    }
  }

  const url = "https://fixture.example/status";
  function schedulerBindings(config: typeof prior, predecessor?: string) {
    const bindings: Record<string, string> = { MAINTENANCE_CONFIGURATION: JSON.stringify(config) };
    if (predecessor !== undefined) bindings.MAINTENANCE_PREDECESSOR_CONFIGURATION = predecessor;
    return bindings;
  }

  function boot(config: typeof prior, predecessor?: string, waitForDelivery = false, budget = 5000) {
    return bootBindings(schedulerBindings(config, predecessor), waitForDelivery, budget);
  }

  /** `before` is what had already been delivered when this start began. */
  function bootBindings(bindings: Record<string, string>, waitForDelivery = false, budget = 5000, before?: string) {
    return run(script, bindings, async runtime => {
      const deadline = Date.now() + budget;
      for (;;) {
        const response = await runtime.dispatchFetch(url);
        const body = await response.text();
        assert.equal(response.status, 200, body);
        const status = JSON.parse(body) as Status;
        if (!waitForDelivery) return status;
        if (status.last && status.last.id !== before) {
          assert.deepEqual(status.deliveries, [status.last.scheduledAt]);
          return status;
        }
        assert.ok(Date.now() < deadline, "native maintenance alarm did not settle");
        await delay(25);
      }
    });
  }

  function refuse(config: typeof prior, predecessor?: string, spoof = false, code = script) {
    return run(code, schedulerBindings(config, predecessor), async runtime => {
      const response = await runtime.dispatchFetch(url, {
        headers: spoof ? { MAINTENANCE_PREDECESSOR_CONFIGURATION: authorized } : {},
      });
      const body = await response.text();
      assert.ok(response.status >= 400, "unexpected admission " + body);
      assert.equal(typeof JSON.parse(body).error, "string");
    });
  }

  function disk(seed?: unknown) {
    return run(diskFixture, {
      KEY: prior.scope + ":" + prior.name, IDENTITY: authorized,
      SEED: seed === undefined ? "" : JSON.stringify(seed),
    }, async runtime => {
      const response = await runtime.dispatchFetch(url);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      return JSON.parse(body);
    });
  }
  return { boot, bootBindings, refuse, disk };
}

function renderClock(maintenanceConfiguration: unknown, predecessor?: unknown) {
  const release = canonicalProfile({
    installationId: "fixture", durableScope: prior.scope, releaseRoot: "/release",
    schemaPath: "/release/workerd.capnp", socket: "/control", listenAddress: "127.0.0.1:443",
    stateRoots: { database: "/db", objects: "/objects", jobs: "/jobs", scheduler: "/clock", readiness: "/ready" },
    tls: { keyFile: "/key", certificateFile: "/cert" }, directoryRuntimeBinding: "{}",
    migrationPlanFile: "/plan", probePlanFile: "/probe", readbackKeyFile: "/readback",
    applicationBindings: [], actors: [], requiredRoles: [], allowedOrigins: [], secretBindings: [],
    queueConfiguration: { scope: prior.scope }, maintenanceConfiguration,
    ...(predecessor === undefined ? {} : { maintenancePredecessorConfiguration: predecessor }),
  });
  return renderFullNativeConfig(JSON.parse(release), "serve", "b".repeat(64));
}

function renderedBindings(config: string) {
  const scheduler = config.match(/\(name="scheduler",worker=[\s\S]*?bindings=\[([^\]]*)\]/);
  assert.ok(scheduler);
  const bindings: Record<string, string> = {};
  for (const match of scheduler[1]!.matchAll(/\(name="(MAINTENANCE_(?:PREDECESSOR_)?CONFIGURATION)",text=("(?:\\.|[^"\\])*")\)/g)) {
    bindings[match[1]!] = JSON.parse(match[2]!);
  }
  return bindings;
}

test("sorted native release migrates the persisted 300s clock once and restarts at 60s", { timeout }, async t => {
  const { bootBindings } = await lab(t);
  const first = await bootBindings(renderedBindings(renderClock(prior)), true);
  assert.equal(first.identity, authorized);
  const upgrade = renderedBindings(renderClock(current, prior));
  const start = Date.now();
  const migrated = await bootBindings(upgrade);
  assert.deepEqual(JSON.parse(upgrade.MAINTENANCE_PREDECESSOR_CONFIGURATION!), prior);
  assert.ok(migrated.nextAt >= start + 60_000 && migrated.nextAt <= Date.now() + 60_000);
  assert.deepEqual(migrated, {
    ...first, identity: JSON.stringify(current), deliveries: [],
    nextAt: migrated.nextAt, scheduledAt: migrated.nextAt, alarm: migrated.nextAt,
  });
  assert.deepEqual(await bootBindings(upgrade), migrated);
  const unchanged = renderClock(current);
  assert.doesNotMatch(unchanged, /MAINTENANCE_PREDECESSOR_CONFIGURATION/);
  assert.deepEqual(await bootBindings(renderedBindings(unchanged)), migrated);
});

test("native renderer refuses invalid maintenance transitions", () => {
  assert.throws(() => renderClock(current, { ...prior, intervalSeconds: 120 }));
  assert.throws(() => renderClock(current, { ...prior, scope: "c".repeat(64) }));
  assert.throws(() => renderClock({ ...current, scope: "c".repeat(64) }, prior));
  assert.throws(() => renderClock(current, { ...prior, name: "other" }));
  assert.throws(() => renderClock(current, { ...prior, retryDelaySeconds: 90 }));
  assert.throws(() => renderClock({ ...current, leaseMs: 90_000 }, prior));
  assert.throws(() => renderClock(current, { ...prior, extra: true }));
  assert.throws(() => renderClock(current, current));
});

test("ordinary boot delivers a native alarm and unchanged restart keeps the clock", { timeout }, async t => {
  const { boot } = await lab(t);
  const first = await boot(prior, undefined, true);
  assert.ok(first.last);
  assert.equal(first.last.outcome, "ok");
  assert.equal(first.last.attempts, 1);
  assert.equal(first.attempts, 0);
  assert.equal(first.inFlight, false);
  assert.equal(first.lease, null);
  assert.equal(first.identity, authorized);
  assert.equal(first.scheduledAt, first.last.scheduledAt + 300_000);
  assert.equal(first.nextAt, first.scheduledAt);
  assert.equal(first.alarm, first.nextAt);
  assert.deepEqual(await boot(prior), { ...first, deliveries: [] });
});

test("forbidden changes and malformed bindings leave the prior disk intact", { timeout }, async t => {
  const { boot, refuse, disk } = await lab(t);
  await boot(prior, undefined, true);
  const original = await disk();
  await refuse(current);
  await refuse(current, undefined, true);
  await refuse({ ...prior, intervalSeconds: 120 }, authorized);
  await refuse({ ...current, retryDelaySeconds: 90 }, authorized);
  await refuse({ ...current, leaseMs: 90_000 }, authorized);
  await refuse(current, JSON.stringify({ ...prior, leaseMs: 90_000 }));
  await refuse(current, JSON.stringify({ ...prior, extra: true }));
  await refuse(current, "{");
  assert.deepEqual(await disk(), original);
});

test("a matching predecessor at any other interval cannot authorize 60s", { timeout }, async t => {
  const { boot, refuse, disk } = await lab(t);
  const other = { ...prior, intervalSeconds: 120 };
  await boot(other, undefined, true);
  const original = await disk();
  await refuse(current, JSON.stringify(other));
  assert.deepEqual(await disk(), original);
});

test("authorized restart advances the idle tick and persists the new identity and alarm", { timeout }, async t => {
  const { boot, disk } = await lab(t);
  const first = await boot(prior, undefined, true);
  assert.ok(first.last);
  const start = Date.now();
  const migrated = await boot(current, authorized);
  const end = Date.now();
  assert.ok(migrated.nextAt >= start + 60_000 && migrated.nextAt <= end + 60_000);
  assert.ok(migrated.nextAt < first.nextAt);
  assert.deepEqual(migrated, {
    ...first, identity: JSON.stringify(current), deliveries: [],
    nextAt: migrated.nextAt, scheduledAt: migrated.nextAt, alarm: migrated.nextAt,
  });
  const stored = await disk();
  assert.equal(stored.identity, JSON.stringify(current));
  assert.equal(stored.alarm, migrated.nextAt);
  assert.deepEqual(stored.state, {
    nextAt: migrated.nextAt, last: first.last,
    tick: { id: first.tick, scheduledAt: migrated.nextAt, attempts: 0, lease: null },
  });
  assert.deepEqual(await boot(current, authorized), migrated);
  assert.deepEqual(await boot(current), migrated);
});

test("authorized restart cannot initialize an empty disk", { timeout }, async t => {
  const { refuse, disk } = await lab(t);
  await refuse(current, authorized);
  assert.deepEqual(await disk(), { alarm: null });
});

function idle(at: number) {
  return { nextAt: at, tick: { id: randomUUID(), scheduledAt: at, attempts: 0, lease: null }, last: null };
}

for (const kind of ["earlier", "leased", "retry"]) {
  test("migration preserves the " + kind + " tick and deadline", { timeout }, async t => {
    const { boot, disk } = await lab(t);
    const now = Date.now();
    const state = kind === "earlier" ? idle(now + 25_000) : {
      nextAt: now + 110_000, last: null,
      tick: { id: randomUUID(), scheduledAt: now - 10_000, attempts: 1,
        lease: kind === "leased" ? randomUUID() : null },
    };
    await disk(state);
    const migrated = await boot(current, authorized);
    assert.equal(migrated.alarm, state.nextAt);
    assert.deepEqual(await disk(), { identity: JSON.stringify(current), state, alarm: state.nextAt });
  });
}

test("an overdue tick reaches the consumer with its original time and settles at 60s", { timeout }, async t => {
  const { boot, disk } = await lab(t);
  const state = idle(Date.now() - 5_000);
  await disk(state);
  const settled = await boot(current, authorized, true);
  assert.deepEqual(settled.deliveries, [state.tick.scheduledAt]);
  assert.equal(settled.last?.id, state.tick.id);
  assert.equal(settled.last?.scheduledAt, state.tick.scheduledAt);
  assert.equal(settled.nextAt, state.tick.scheduledAt + 60_000);
  assert.equal(settled.alarm, settled.nextAt);
});

// Without this no minute job runs until the wrong date: no post, no payout and
// no drawing step either.
for (const kind of ["finished", "failed", "interrupted"])
  test("a restart after the clock was put right goes on at once after a " + kind + " tick", { timeout }, async t => {
    const { bootBindings } = await lab(t);
    const ahead = 31 * 86_400_000;
    const wrong = await bootBindings({ MAINTENANCE_CONFIGURATION: authorized, AHEAD: String(ahead), TICK: kind });
    assert.equal(wrong.deliveries.length, 1);
    assert.ok(wrong.nextAt > Date.now() + ahead - 60_000, "it waits for the wrong date");

    const start = Date.now();
    const right = await bootBindings({ MAINTENANCE_CONFIGURATION: authorized }, true, 5000, wrong.last?.id);
    assert.equal(right.deliveries.length, 1);
    assert.equal(right.last?.id, wrong.tick, "the same tick goes on");
    assert.equal(right.last?.attempts, wrong.attempts + 1);
    assert.ok(right.nextAt > start && right.nextAt <= Date.now() + 300_000, "and the one after it comes in time");
    assert.equal(right.alarm, right.nextAt);
  });

test("a tick begun under the wrong clock that fails after the correction does not move the next one", { timeout }, async t => {
  const { bootBindings } = await lab(t);
  const ahead = 31 * 86_400_000;
  const config = { MAINTENANCE_CONFIGURATION: JSON.stringify({ ...prior, retryDelaySeconds: 2 }) };
  const failed = await bootBindings({ ...config, AHEAD: String(ahead), TICK: "corrected" });
  assert.ok(failed.scheduledAt > Date.now() + ahead - 60_000 && failed.nextAt <= Date.now() + 2_000,
    "only its own date is wrong, the retry is near");
  const retried = await bootBindings(config, true, 10_000);
  assert.equal(retried.last?.id, failed.tick);
  assert.equal(retried.last?.outcome, "ok");
  assert.ok(retried.nextAt <= Date.now() + 300_000, "the one after it comes in time");
  assert.equal(retried.alarm, retried.nextAt);
});

test("a far tick of the version before is brought back by the start that takes it over", { timeout }, async t => {
  const { boot, disk } = await lab(t);
  const state = idle(Date.now() + 31 * 86_400_000);
  await disk(state);
  const settled = await boot(current, authorized, true);
  assert.equal(settled.identity, JSON.stringify(current));
  assert.equal(settled.last?.id, state.tick.id);
  assert.ok(settled.nextAt <= Date.now() + 60_000);
});

test("unexpected persisted state aborts migration without changing identity", { timeout }, async t => {
  const { refuse, disk } = await lab(t);
  const original = await disk({ ...idle(Date.now() + 300_000), extra: true });
  await refuse(current, authorized);
  assert.deepEqual(await disk(), original);
});

// Pre-commit and post-commit interruption fixtures use the same v1 SQLite namespace.
for (const point of ["before-commit", "after-commit"]) {
  test("restart recovers the exact clock after an interruption " + point, { timeout }, async t => {
    const { boot, refuse, disk } = await lab(t);
    const state = idle(Date.now() + 280_000);
    const original = await disk(state);
    const needle = point === "before-commit" ? "await tx.setAlarm(at);" : "await this.ctx.storage.sync();";
    const marker = script.indexOf(needle);
    assert.ok(marker > 0, "fault point absent");
    const broken = script.replace(needle, needle + ' throw new Error("synthetic-transaction-interruption");');
    assert.notEqual(broken, script);
    await refuse(current, authorized, false, broken);
    const interrupted = await disk();
    if (point === "before-commit") {
      assert.deepEqual(interrupted, original);
    } else {
      assert.equal(interrupted.identity, JSON.stringify(current));
      assert.equal(interrupted.state.tick.id, state.tick.id);
      assert.equal(interrupted.alarm, interrupted.state.nextAt);
      assert.ok(interrupted.alarm < state.nextAt);
    }
    const finished = await boot(current, authorized);
    assert.equal(finished.tick, state.tick.id);
    assert.equal(finished.alarm, finished.nextAt);
    const durable = await disk();
    if (point === "after-commit") assert.deepEqual(durable, interrupted);
    assert.deepEqual(await boot(current), finished);
  });
}

test("the migrated alarm actually wakes in the new runtime and reschedules at 60 seconds", { timeout: 95_000 }, async t => {
  const { boot, disk } = await lab(t);
  const state = idle(Date.now() + 290_000);
  await disk(state);
  const migrated = await boot(current, authorized);
  assert.equal(migrated.alarm, migrated.nextAt);
  assert.ok(migrated.alarm && migrated.alarm < state.nextAt);
  const settled = await boot(current, undefined, true, 80_000);
  assert.deepEqual(settled.deliveries, [migrated.scheduledAt]);
  assert.equal(settled.last?.id, state.tick.id);
  assert.equal(settled.last?.attempts, 1);
  assert.equal(settled.last?.outcome, "ok");
  assert.equal(settled.scheduledAt, migrated.scheduledAt + 60_000);
  assert.notEqual(settled.tick, migrated.tick);
  assert.equal(settled.nextAt, settled.scheduledAt);
  assert.equal(settled.alarm, settled.nextAt);
  assert.deepEqual(await boot(current), { ...settled, deliveries: [] });
});
