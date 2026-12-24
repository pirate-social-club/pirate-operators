/** How jobs that failed for good could still stop a site, written before the change:
 * 1. They count toward the store's limits until every new post is refused.
 * 2. A site that is already full stays full after the upgrade.
 * 3. Few but large failed jobs fill the bytes before the count matters.
 * 4. The room comes from waiting jobs, or a store full of waiting jobs takes more.
 * 5. The numbers no longer match the rows, so the backup check or an earlier
 *    version after a way back refuses the store.
 * 6. Clearing a store that is full to its real limits takes longer than the
 *    start allows, so the site does not come up at all.
 * This runs the real store on workerd's own storage. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { readQueueStateSummary } from "../deploy/linux/web2-append-only-backup.ts";

const LIMITS = { maxEntries: 40, maxBytes: 200_000 };
// The limits of an installed site (web2-host-compose.ts), and how long
// full-launch.ts waits for one answer while the site starts.
const INSTALLED = { maxEntries: 1000, maxBytes: 16_777_216 };
const START_MS = 3000;
const worker = (limits: typeof LIMITS) => `
  import { DurableObject } from "cloudflare:workers";
  import { DurableQueueStore } from "./deploy/linux/durable-queue-store.ts";
  const config = { version: 1, scope: "a".repeat(64), name: "jobs", batchSize: 10, maxAttempts: 1, leaseMs: 30000,
    retryDelaySeconds: 0, defaultDelaySeconds: 0, ...${JSON.stringify(limits)} };
  export class Queue extends DurableObject {
    alarm() {}
    async fetch(request) {
      const { act, ids, size } = await request.json(), storage = this.ctx.storage;
      const body = () => new Uint8Array(size ?? 10);
      // The rows and numbers that the version before this one left behind.
      if (act === "leave") {
        await storage.put("identity", JSON.stringify(config));
        await storage.put("stats", { pending: 0, dead: ids.length, bytes: ids.length * body().length, pendingBytes: 0 });
        for (const [i, id] of ids.entries()) void storage.put("d:" + id, { id, timestamp: 1, format: "json", body: body(),
          attempts: 1, nextAt: 1, lease: null, deadAt: 1000 + i, reason: "consumer-failed-attempt-limit" });
        await storage.sync();
        return Response.json({});
      }
      const store = new DurableQueueStore(storage, config);
      await store.initialize();
      let refused = null;
      try {
        if (act === "add") await store.enqueue(ids.map((id) => ({ id, format: "json", body: body(), delaySeconds: 0 })));
        if (act === "fail") {
          const rows = await store.claim();
          await store.settle(rows, rows.map(({ id }) => ({ id, ack: false, delaySeconds: 0 })));
        }
      } catch (error) { refused = error.message; }
      const rows = async (prefix) => [...(await storage.list({ prefix })).values()];
      const waiting = await rows("m:"), dead = await rows("d:");
      return Response.json({ refused, metrics: await store.metrics(), waiting: waiting.length, dead: dead.map(({ id }) => id),
        bytes: [...waiting, ...dead].reduce((sum, row) => sum + row.body.length, 0) });
    }
  }
  export default { fetch: (request, env) => env.QUEUE.get(env.QUEUE.idFromName("one")).fetch(request) };
`;
interface Answer {
  refused: string | null; waiting: number; dead: string[]; bytes: number;
  metrics: { backlogCount: number; deadCount: number; retainedBytes: number };
}

async function queue(t: TestContext, limits = LIMITS, root?: string) {
  if (!root) {
    const created = root = await mkdtemp(join(tmpdir(), "queue-full-"));
    t.after(() => rm(created, { recursive: true, force: true }));
  }
  const { outputFiles } = await build({ stdin: { contents: worker(limits), resolveDir: process.cwd() }, bundle: true, format: "esm",
    platform: "browser", target: "es2024", external: ["cloudflare:workers"], write: false, logLevel: "silent" });
  const runtime = new Miniflare({ modules: true, script: outputFiles[0]!.text, compatibilityDate: "2026-07-01",
    durableObjects: { QUEUE: { className: "Queue", useSQLite: true } }, durableObjectsPersist: root });
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= runtime.dispose();
  t.after(stop);
  const ask = async (act: string, ids: string[] = [], size?: number) => {
    const response = await runtime.dispatchFetch("http://queue", { method: "POST", body: JSON.stringify({ act, ids, size }) });
    const answer = await response.json() as Answer;
    if (act === "leave") return answer;
    // The numbers match the rows and stay inside what an earlier version accepts.
    assert.deepEqual([answer.metrics.backlogCount, answer.metrics.deadCount, answer.metrics.retainedBytes],
      [answer.waiting, answer.dead.length, answer.bytes]);
    assert.ok(answer.waiting + answer.dead.length <= limits.maxEntries && answer.bytes <= limits.maxBytes);
    return answer;
  };
  await runtime.ready;
  return { ask, stop, root };
}
const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + String(i).padStart(3, "0"));

test("jobs that failed for good never take the room of new ones", { timeout: 60_000 }, async (t) => {
  const { ask, stop, root } = await queue(t);
  for (let round = 0; round < 6; round++) {
    assert.equal((await ask("add", names(`round${round}-`, 10))).refused, null, `round ${round}`);
    const { dead } = await ask("fail");
    assert.equal(dead.length, 10);
  }
  // Every place is for work that waits, and no waiting job is dropped for more.
  const full = await ask("add", names("waiting", LIMITS.maxEntries));
  assert.deepEqual([full.refused, full.waiting, full.dead], [null, LIMITS.maxEntries, []]);
  const more = await ask("add", ["one-more"]);
  assert.deepEqual([more.refused, more.waiting], ["queue_capacity_exhausted", LIMITS.maxEntries]);
  // A refusal does not cost the operator the failed jobs that are left.
  const { dead } = await ask("fail");
  const refused = await ask("add", names("too-many", LIMITS.maxEntries));
  assert.deepEqual([refused.refused, refused.dead], ["queue_capacity_exhausted", dead]);
  await stop();
  const summary = await readQueueStateSummary(root);
  assert.deepEqual([summary.deadMessages, summary.pendingMessages, summary.unknownEntries], [dead.length, refused.waiting, 0]);
});

test("a site that is already full of failed jobs works again after the upgrade", { timeout: 60_000 }, async (t) => {
  const { ask, stop, root } = await queue(t);
  const old = names("old", LIMITS.maxEntries);
  await ask("leave", old);
  const { refused, dead } = await ask("add", ["new"]);
  assert.equal(refused, null);
  assert.deepEqual(dead, old.slice(-10), "the operator keeps the newest");
  await stop();
  const summary = await readQueueStateSummary(root);
  assert.deepEqual([summary.deadMessages, summary.pendingMessages, summary.unknownEntries], [10, 1, 0]);
});

test("a few large failed jobs that fill the store give way too", { timeout: 60_000 }, async (t) => {
  const { ask } = await queue(t);
  await ask("leave", names("large", 4), LIMITS.maxBytes / 4);
  const { refused, dead, waiting } = await ask("add", ["new"]);
  assert.deepEqual([refused, dead, waiting], [null, ["large001", "large002", "large003"], 1]);
});

test("a store that is full to its real limits is cleared well inside the time a start has", { timeout: 60_000 }, async (t) => {
  const before = await queue(t, INSTALLED);
  const old = names("old", INSTALLED.maxEntries), size = Math.floor(INSTALLED.maxBytes / INSTALLED.maxEntries);
  await before.ask("leave", old, size);
  await before.stop();
  assert.equal((await readQueueStateSummary(before.root)).deadMessages, INSTALLED.maxEntries);
  // A new process, so nothing of the store is in memory, as after an upgrade.
  const after = await queue(t, INSTALLED, before.root);
  const started = performance.now();
  const first = await after.ask("start");
  const elapsed = Math.round(performance.now() - started);
  t.diagnostic(`first start with ${INSTALLED.maxEntries} failed jobs and ${INSTALLED.maxEntries * size} bytes: ${elapsed} ms`);
  assert.deepEqual([first.dead, first.bytes], [old.slice(-10), 10 * size]);
  assert.ok(elapsed < START_MS, `${elapsed} ms`);
  assert.equal((await after.ask("add", ["new"])).refused, null);
});
