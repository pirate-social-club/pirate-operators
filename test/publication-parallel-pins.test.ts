// The two sealed files are pinned side by side under one lease. Each keeps its
// own durable operation, so nothing here may be added twice or skipped.
import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { publicationStep, type PublicationDriver } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob, type ExternalOperation } from "../packages/community/publication-store.ts";
import { runCommunityJob } from "../services/community-jobs.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";

/** Fails instead of waiting forever when the pins do not overlap. */
async function within<T>(wait: Promise<T>, missing: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([wait, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(missing)), 20_000); })]);
  } finally { clearTimeout(timer); }
}

async function harness(limits: Parameters<typeof ownerSongFixture>[0] = {}) {
  const f = await ownerSongFixture(limits);
  const provider = f.managed.service.pinTransport;
  /** Every real add, in the order it reached the provider. */
  const adds: Array<"audio" | "json"> = [];
  let around = async (_kind: "audio" | "json", send: () => Promise<Response>) => send();
  f.managed.service.pinTransport = async (request: Request) => {
    if (new URL(request.url).pathname !== "/api/v0/add") return provider(request);
    const form = await request.clone().formData();
    const kind = (form.get("file") as File).type === "audio/mpeg" ? "audio" as const : "json" as const;
    return around(kind, () => { adds.push(kind); return provider(request); });
  };
  const { sealed } = await f.addSong("Side by side", "side-by-side-key-0001");
  let offset = 0;
  const db = f.community.db, jobId = sealed.jobId;
  const step = (driver: PublicationDriver = firstSongDriver(f.ports)) =>
    Effect.runPromise(publicationStep(db, jobId, driver, { now: () => Date.now() + offset }));
  const operation = (name: string) =>
    db.prepare("SELECT * FROM external_operations WHERE job_id=? AND step=?").bind(jobId, name).first<ExternalOperation>();
  return {
    f, adds, step, operation, jobId,
    onAdd(hook: typeof around) { around = hook; },
    /** The worker holding the lease is gone and its lease has run out. */
    expireLease() { offset += 180_001; },
    phase: async () => (await loadJob(db, jobId)).phase,
    async until(phase: string) {
      for (let i = 0; i < 40; i++) {
        const job = await loadJob(db, jobId);
        if (job.phase === phase) return;
        if (job.phase === "uncertain") {
          await f.managed.runQueued();
          if (JSON.parse(job.progress_json).resumePhase === "publication") f.posts.mine();
          await resumeUncertainJob(db, jobId, f.session.account_id);
          continue;
        }
        await step();
      }
      assert.fail(`never reached ${phase}: ${JSON.stringify(await loadJob(db, jobId))}`);
    },
    dispose: () => f.dispose(),
  };
}

test("audio and lyrics are added at the same time and the manifest only after both are confirmed", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    let waiting = 0, together!: () => void;
    const both = new Promise<void>(resolve => { together = resolve; });
    let beforeManifest: Array<string | undefined> = [];
    h.onAdd(async (_kind, send) => {
      if (++waiting === 2) together();
      if (waiting === 3) beforeManifest = [(await h.operation("pin_audio"))?.status, (await h.operation("pin_lyrics"))?.status];
      // One add alone never gets past this point.
      await within(both, "the second file was not sent");
      return send();
    });
    assert.equal(await h.step(), "pin_lyrics");
    assert.deepEqual([...h.adds].sort(), ["audio", "json"]);
    assert.equal((await h.operation("pin_lyrics"))!.status, "confirmed");
    await h.until("published");
    assert.deepEqual(beforeManifest, ["confirmed", "confirmed"]);
    assert.equal(h.adds.length, 3, "audio, lyrics and one manifest");
    const order = await h.f.community.db.prepare("SELECT step FROM external_operations WHERE job_id=? ORDER BY rowid").bind(h.jobId).all<{ step: string }>();
    assert.deepEqual(order.results.map(r => r.step), ["admission", "pin_audio", "pin_lyrics", "pin_manifest", "publication"]);
  } finally { await h.dispose(); }
});

test("a lyrics pin that fails beside the audio leaves the audio pinned and is settled in its own step", async () => {
  for (const reached of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      const { client } = h.f.ports.release, transport = client.transport;
      client.transport = async (request: Request) => {
        if (!(await request.clone().text()).includes('"role":"lyrics"')) return transport(request);
        if (reached) await transport(request);
        throw new Error("fixture lost the lyrics request");
      };
      assert.equal(await h.step(), "pin_lyrics", "the audio pin still moves the song on");
      const lyrics = (await h.operation("pin_lyrics"))!;
      assert.notEqual(lyrics.status, "confirmed");
      assert.equal((await h.operation("pin_audio"))!.status, "confirmed");
      assert.equal(h.adds.length, reached ? 2 : 1);
      client.transport = transport;
      await h.until("published");
      const settled = (await h.operation("pin_lyrics"))!;
      assert.deepEqual([settled.operation_id, settled.request_hash, settled.status], [lyrics.operation_id, lyrics.request_hash, "confirmed"]);
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], "no file is added twice");
      const budget = await h.f.managed.db.prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'").first<{ reserved: string; spent: string }>();
      assert.equal(BigInt(budget!.reserved) + BigInt(budget!.spent), 3n, "no second add is ever charged");
    } finally { await h.dispose(); }
  }
});

test("a worker that dies with both files in flight is recovered without adding either twice", async () => {
  for (const delivered of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      let stuck = 0, bothStuck!: () => void;
      const dead = new Promise<void>(resolve => { bothStuck = resolve; });
      // The request leaves the worker and nothing it starts ever returns.
      const transport = h.f.ports.release.client.transport;
      h.f.ports.release.client.transport = async (request: Request) => {
        if (delivered) await transport(request);
        if (++stuck === 2) bothStuck();
        return new Promise<Response>(() => {});
      };
      void h.step().catch(() => undefined);
      await within(dead, "both files were never in flight");
      assert.deepEqual([(await h.operation("pin_audio"))!.status, (await h.operation("pin_lyrics"))!.status], ["running", "running"]);
      h.f.ports.release.client.transport = transport;
      assert.equal(await h.step(), "pin_audio", "the dead worker's lease still holds the song");
      assert.equal(h.adds.length, delivered ? 2 : 0);
      h.expireLease();
      assert.equal(await h.step(), "pin_lyrics");
      assert.equal((await h.operation("pin_lyrics"))!.status, "running", "a file already in flight is not started again beside the audio");
      await h.until("published");
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], delivered ? "found at the provider" : "sent once after recovery");
    } finally { await h.dispose(); }
  }
});

test("an owner who is no longer authorized when the files are sent stops both", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    const { ports } = h.f, authorization = ports.ownerAuthorization;
    const driver = firstSongDriver(ports);
    const prepared: string[] = [];
    const outcome = await h.step({
      ...driver,
      async prepare(operation, job) {
        const result = await driver.prepare(operation, job);
        prepared.push(operation.step);
        return result;
      },
      async execute(operation, job) {
        ports.ownerAuthorization = { ...authorization, signature: `0x${"11".repeat(65)}` as `0x${string}` };
        return driver.execute(operation, job);
      },
    });
    assert.deepEqual(prepared.sort(), ["pin_audio", "pin_lyrics"]);
    assert.equal(outcome, "uncertain");
    assert.deepEqual(h.adds, [], "nothing was added");
    ports.ownerAuthorization = authorization;
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});

test("one leased pin step asks whether services are ready once, and asks again after a refusal", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    let checks = 0, refuse = true;
    h.f.ports.checkServices = async () => {
      checks++;
      if (refuse) throw Object.assign(new Error("release_service_unavailable"), { code: "release_service_unavailable" });
    };
    await assert.rejects(h.step());
    assert.deepEqual(h.adds, [], "nothing is pinned while services are refused");
    h.expireLease();
    refuse = false;
    checks = 0;
    assert.equal(await h.step(), "pin_lyrics");
    assert.equal(checks, 1, "both files share one check");
    assert.equal(await h.step(), "pin_manifest");
    assert.equal(checks, 1, "a file already pinned needs no check");
    assert.equal(await h.step(), "publication");
    assert.equal(checks, 2, "the manifest asks once for itself");
  } finally { await h.dispose(); }
});

test("a grant with one add left pins one file, holds the song and never pins the manifest", async () => {
  const h = await harness({ pinAdds: 1 });
  try {
    await h.until("pin_audio");
    for (let i = 0; i < 6 && !["held", "failed"].includes(await h.phase()); i++) {
      if (await h.phase() === "uncertain") await resumeUncertainJob(h.f.community.db, h.jobId, h.f.session.account_id);
      else await h.step();
    }
    const job = await loadJob(h.f.community.db, h.jobId) as Awaited<ReturnType<typeof loadJob>> & { error_code?: string };
    assert.deepEqual([job.phase, job.error_code], ["held", "funding_cap_exhausted"]);
    assert.equal(h.adds.length, 1);
    assert.equal(await h.operation("pin_manifest"), null);
  } finally { await h.dispose(); }
});

/** Runs one queue delivery that opened with a Directory read. `changed` makes
 * the lyrics operation stop matching what this delivery validated. The first
 * read of the job at revision `loseReadAt` fails after that revision is saved. */
async function openedDelivery(h: Awaited<ReturnType<typeof harness>>, changed = false, loseReadAt?: number) {
  const wakes: Array<{ jobId: string; revision?: number }> = [];
  const real = h.f.ports.db;
  const recheck = /step='pin_lyrics'\s+AND status='confirmed'/;
  const session = (inner: D1DatabaseSession) => new Proxy(inner, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => {
        const statement = target.prepare(changed && recheck.test(sql) ? sql + " AND 0" : sql);
        if (sql !== "SELECT * FROM publication_jobs WHERE job_id=?") return statement;
        return { bind: (...values: unknown[]) => ({ first: async () => {
          const row = await statement.bind(...values).first<{ revision: number }>();
          if (loseReadAt !== undefined && row?.revision === loseReadAt) {
            loseReadAt = undefined;
            throw new Error("fixture lost the read");
          }
          return row;
        } }) };
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const db = new Proxy(real, {
    get(target, key) {
      if (key === "withSession") return (mode?: string) => session(target.withSession(mode));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const phase = await runCommunityJob({ ...h.f.ports, db }, { send: async wake => { wakes.push(wake); } },
    h.jobId, undefined, { configuration: h.f.ports.managed.configuration });
  return { phase, wakes };
}

test("a delivery that validated the lyrics beside the audio moves past both", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    const before = await loadJob(h.f.community.db, h.jobId);
    const { phase, wakes } = await openedDelivery(h);
    assert.equal(phase, "pin_manifest");
    const after = await loadJob(h.f.community.db, h.jobId);
    assert.equal(after.phase, "pin_manifest");
    assert.equal(after.revision, before.revision + 2, "each step is still committed on its own");
    assert.equal(after.lease_token, null);
    assert.deepEqual(wakes, [{ jobId: h.jobId, revision: after.revision }], "one wake, for the manifest");
    assert.deepEqual([...h.adds].sort(), ["audio", "json"]);
    const progress = JSON.parse(after.progress_json), lyrics = (await h.operation("pin_lyrics"))!;
    assert.deepEqual(progress.pin_lyrics, JSON.parse(lyrics.result_json!), "the saved result is the one recorded");
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});

test("lyrics that no longer match what the delivery validated get a step of their own", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    const { phase, wakes } = await openedDelivery(h, true);
    assert.equal(phase, "pin_lyrics");
    const after = await loadJob(h.f.community.db, h.jobId);
    assert.deepEqual([after.phase, after.lease_token], ["pin_lyrics", null]);
    assert.deepEqual(wakes, [{ jobId: h.jobId, revision: after.revision }]);
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});

test("a lost read after the lyrics step is saved still wakes the manifest", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    const { revision } = await loadJob(h.f.community.db, h.jobId);
    const { phase, wakes } = await openedDelivery(h, false, revision + 2);
    assert.equal(phase, "pin_manifest");
    assert.deepEqual(wakes, [{ jobId: h.jobId, revision: revision + 2 }]);
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});
