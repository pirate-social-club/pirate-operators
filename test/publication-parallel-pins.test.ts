// Both sealed files and the manifest that names them are pinned side by side
// under one lease. Each keeps its own durable operation, so nothing here may be
// added twice or skipped, and nothing is signed before all three are read back.
import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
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

test("audio, lyrics and the manifest that names them are added at the same time", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    let waiting = 0, together!: () => void;
    const all = new Promise<void>(resolve => { together = resolve; });
    h.onAdd(async (_kind, send) => {
      if (++waiting === 3) together();
      // Two adds alone never get past this point.
      await within(all, "the three files were not sent together");
      return send();
    });
    assert.equal(await h.step(), "pin_lyrics");
    assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"]);
    for (const step of ["pin_lyrics", "pin_manifest"]) assert.equal((await h.operation(step))!.status, "confirmed");
    assert.equal(await h.operation("publication"), null, "no posting is planned beside a pin");
    // The addresses the manifest gives are the ones its files were pinned at.
    const pinned = async (step: string) => JSON.parse((await h.operation(step))!.result_json!).pin as { uri: string; sha256: `0x${string}`; byteLength: number };
    const manifest = await pinned("pin_manifest");
    const { bytes } = await fetchPublicIpfs(manifest.uri, manifest.sha256, manifest.byteLength, h.f.ports.release.ipfs);
    const media = (JSON.parse(new TextDecoder().decode(bytes)) as { media: Array<{ role: string; uri: string; sha256: string; byteLength: number }> }).media;
    for (const role of ["audio", "lyrics"]) {
      const { uri, sha256, byteLength } = await pinned(`pin_${role}`), named = media.find(m => m.role === role)!;
      assert.deepEqual([named.uri, named.sha256, named.byteLength], [uri, sha256, byteLength], role);
    }
    await h.until("published");
    assert.equal(h.adds.length, 3, "audio, lyrics and one manifest");
    const { results } = await h.f.community.db.prepare("SELECT step, status, request_json FROM external_operations WHERE job_id=? ORDER BY rowid")
      .bind(h.jobId).all<Pick<ExternalOperation, "step" | "status" | "request_json">>();
    const steps = results.map(row => row.step);
    assert.deepEqual(steps.slice(0, 2), ["admission", "pin_audio"]);
    // Both companions start after audio is planned, but either can be recorded first.
    assert.deepEqual(steps.slice(2, 4).sort(), ["pin_lyrics", "pin_manifest"]);
    assert.deepEqual(steps.slice(4), ["publication"]);
    for (const row of results) {
      assert.equal(row.status, "confirmed", row.step);
      const { context } = JSON.parse(row.request_json);
      assert.equal(context.jobId, h.jobId);
      assert.equal(context.recipient.toLowerCase(), h.f.session.wallet.toLowerCase());
    }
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
      assert.equal((await h.operation("pin_manifest"))!.status, "confirmed", "the manifest does not wait for the lyrics");
      assert.equal(h.adds.length, reached ? 3 : 2);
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

/** Sends the audio only once the manifest is pinned; `answer` then says what becomes of it. */
function audioAfterManifest(h: Awaited<ReturnType<typeof harness>>, answer: (send: () => Promise<Response>) => Promise<Response>) {
  const { client } = h.f.ports.release, transport = client.transport;
  client.transport = async (request: Request) => {
    if (!(await request.clone().text()).includes('"role":"audio"')) return transport(request);
    for (let i = 0; (await h.operation("pin_manifest"))?.status !== "confirmed"; i++) {
      assert.ok(i < 400, "the manifest was never pinned beside the audio");
      await new Promise(done => setTimeout(done, 50));
    }
    return answer(() => transport(request));
  };
  return () => { client.transport = transport; };
}

test("an audio pin that fails after the manifest is pinned signs nothing and adds nothing twice", async () => {
  for (const reached of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      const restore = audioAfterManifest(h, async send => {
        if (reached) await send();
        throw new Error("fixture lost the audio request");
      });
      assert.equal(await h.step(), "uncertain");
      const manifest = (await h.operation("pin_manifest"))!;
      assert.equal(manifest.status, "confirmed");
      assert.notEqual((await h.operation("pin_audio"))!.status, "confirmed");
      assert.equal(await h.operation("publication"), null, "a pinned manifest alone never leads to a posting");
      assert.equal(h.adds.length, reached ? 3 : 2);
      restore();
      await h.until("published");
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], "no file is added twice");
      const settled = (await h.operation("pin_manifest"))!;
      assert.deepEqual([settled.operation_id, settled.request_hash, settled.result_json],
        [manifest.operation_id, manifest.request_hash, manifest.result_json], "the manifest pinned first is the one published");
      const budget = await h.f.managed.db.prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'").first<{ reserved: string; spent: string }>();
      assert.equal(BigInt(budget!.reserved) + BigInt(budget!.spent), 3n, "no fourth add is ever charged");
    } finally { await h.dispose(); }
  }
});

test("an audio pin refused for good after the manifest is pinned holds the song", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    audioAfterManifest(h, async () => Response.json({ error: "funding_cap_exhausted" }, { status: 409 }));
    assert.equal(await h.step(), "held");
    assert.equal((await h.operation("pin_manifest"))!.status, "confirmed");
    assert.equal(await h.operation("publication"), null);
    assert.deepEqual(h.adds, ["json", "json"], "only the two small files were pinned");
  } finally { await h.dispose(); }
});

test("an older pin service that refuses the early manifest costs nothing but the time it would have saved", async () => {
  // Its answer to a manifest whose files are not confirmed yet, on its own and
  // with the audio's answer lost as well.
  for (const audioAnswerLost of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      const { client } = h.f.ports.release, transport = client.transport;
      let refused = 0, lost = 0;
      client.transport = async (request: Request) => {
        const body = await request.clone().text(), early = await h.phase() === "pin_audio";
        if (early && body.includes('"role":"post_manifest"')) {
          refused++;
          return Response.json({ error: "release_dependency_not_ready" }, { status: 409 });
        }
        const answer = await transport(request);
        if (early && audioAnswerLost && lost === 0 && body.includes('"role":"audio"')) {
          lost++;
          throw new Error("fixture lost the audio answer");
        }
        return answer;
      };
      assert.equal(await h.step(), audioAnswerLost ? "uncertain" : "pin_lyrics");
      assert.deepEqual([refused, lost], [1, audioAnswerLost ? 1 : 0]);
      const early = (await h.operation("pin_manifest"))!;
      assert.equal(early.status, "uncertain", "the refusal is not taken as final");
      assert.deepEqual([...h.adds].sort(), ["audio", "json"]);
      // Reaching the end proves that the song is never held: that would be final.
      await h.until("published");
      assert.equal(refused, 1, "the manifest is sent again only in its own step");
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], "exactly three adds");
      const settled = (await h.operation("pin_manifest"))!;
      assert.deepEqual([settled.operation_id, settled.request_hash, settled.status], [early.operation_id, early.request_hash, "confirmed"]);
      const budget = await h.f.managed.db.prepare("SELECT reserved,spent FROM spending_budgets WHERE asset='pin_adds'").first<{ reserved: string; spent: string }>();
      assert.equal(BigInt(budget!.reserved) + BigInt(budget!.spent), 3n, "no fourth add is ever charged");
    } finally { await h.dispose(); }
  }
});

test("a restart between the pinned manifest and the audio finishes with that same manifest", async () => {
  for (const delivered of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      let hung!: () => void;
      const dead = new Promise<void>(resolve => { hung = resolve; });
      const restore = audioAfterManifest(h, async send => {
        if (delivered) await send();
        hung();
        // The worker is gone: nothing it waited for ever returns.
        return new Promise<Response>(() => {});
      });
      void h.step().catch(() => undefined);
      await within(dead, "the audio was never in flight");
      const manifest = (await h.operation("pin_manifest"))!;
      assert.deepEqual([(await h.operation("pin_audio"))!.status, manifest.status], ["running", "confirmed"]);
      restore();
      h.expireLease();
      assert.equal(await h.step(), "pin_lyrics");
      await h.until("published");
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], delivered ? "found at the provider" : "sent once after recovery");
      assert.equal((await h.operation("pin_manifest"))!.result_json, manifest.result_json);
    } finally { await h.dispose(); }
  }
});

test("nothing is signed until the audio, the lyrics and the manifest are each read back", async () => {
  const h = await harness();
  try {
    await h.until("publication");
    const { release } = h.f.ports, read = release.ipfs!;
    for (const step of ["pin_audio", "pin_lyrics", "pin_manifest"]) {
      const cid = (JSON.parse((await h.operation(step))!.result_json!).pin.uri as string).slice(7);
      let asked = 0;
      release.ipfs = async (request: Request) => {
        if (!request.url.includes(cid)) return read(request);
        asked++;
        return new Response("gone", { status: 404 });
      };
      await assert.rejects(h.step(), step);
      assert.ok(asked > 0, `${step} was asked for`);
      assert.equal((await h.operation("publication"))!.prepared_json, null, `no signed posting without ${step}`);
      h.expireLease();
    }
    release.ipfs = read;
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});

test("a worker that dies with all three files in flight is recovered without adding any twice", async () => {
  for (const delivered of [false, true]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      let stuck = 0, allStuck!: () => void;
      const dead = new Promise<void>(resolve => { allStuck = resolve; });
      // The request leaves the worker and nothing it starts ever returns.
      const transport = h.f.ports.release.client.transport;
      h.f.ports.release.client.transport = async (request: Request) => {
        if (delivered) await transport(request);
        if (++stuck === 3) allStuck();
        return new Promise<Response>(() => {});
      };
      void h.step().catch(() => undefined);
      await within(dead, "the three files were never in flight");
      for (const step of ["pin_audio", "pin_lyrics", "pin_manifest"]) assert.equal((await h.operation(step))!.status, "running", step);
      h.f.ports.release.client.transport = transport;
      assert.equal(await h.step(), "pin_audio", "the dead worker's lease still holds the song");
      assert.equal(h.adds.length, delivered ? 3 : 0);
      h.expireLease();
      assert.equal(await h.step(), "pin_lyrics");
      for (const step of ["pin_lyrics", "pin_manifest"])
        assert.equal((await h.operation(step))!.status, "running", "a file already in flight is not started again beside the audio");
      await h.until("published");
      assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"], delivered ? "found at the provider" : "sent once after recovery");
    } finally { await h.dispose(); }
  }
});

test("an owner who is no longer authorized when the files are sent stops all three", async () => {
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
    assert.deepEqual(prepared.sort(), ["pin_audio", "pin_lyrics", "pin_manifest"]);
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
    assert.equal(checks, 1, "all three files share one check");
    assert.equal(await h.step(), "pin_manifest");
    assert.equal(checks, 1, "a file already pinned needs no check");
    assert.equal(await h.step(), "publication");
    assert.equal(checks, 1, "nor does the manifest pinned beside them");
  } finally { await h.dispose(); }
});

test("a grant with one add left pins one file, holds the song and signs nothing", async () => {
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
    assert.equal(await h.operation("publication"), null);
  } finally { await h.dispose(); }
});

/** Runs one queue delivery that opened with a Directory read. `changed` names a
 * step whose operation stops matching what this delivery validated. The first
 * read of the job at revision `loseReadAt` fails after that revision is saved. */
async function openedDelivery(h: Awaited<ReturnType<typeof harness>>, changed?: "pin_lyrics" | "pin_manifest", loseReadAt?: number) {
  const wakes: Array<{ jobId: string; revision?: number }> = [];
  const real = h.f.ports.db;
  const recheck = new RegExp(`step='${changed}'\\s+AND status='confirmed'`);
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

test("a delivery that validated lyrics and manifest beside the audio moves past all three", async () => {
  const h = await harness();
  try {
    await h.until("pin_audio");
    const before = await loadJob(h.f.community.db, h.jobId);
    const { phase, wakes } = await openedDelivery(h);
    assert.equal(phase, "publication");
    const after = await loadJob(h.f.community.db, h.jobId);
    assert.equal(after.phase, "publication");
    assert.equal(after.revision, before.revision + 3, "each step is still committed on its own");
    assert.equal(after.lease_token, null);
    assert.deepEqual(wakes, [{ jobId: h.jobId, revision: after.revision }], "one wake, for the posting");
    assert.deepEqual([...h.adds].sort(), ["audio", "json", "json"]);
    const progress = JSON.parse(after.progress_json);
    for (const step of ["pin_lyrics", "pin_manifest"])
      assert.deepEqual(progress[step], JSON.parse((await h.operation(step))!.result_json!), "the saved result is the one recorded");
    await h.until("published");
    assert.equal(h.adds.length, 3);
  } finally { await h.dispose(); }
});

test("a pin that no longer matches what the delivery validated gets a step of its own", async () => {
  for (const changed of ["pin_lyrics", "pin_manifest"] as const) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      const { phase, wakes } = await openedDelivery(h, changed);
      assert.equal(phase, changed);
      const after = await loadJob(h.f.community.db, h.jobId);
      assert.deepEqual([after.phase, after.lease_token], [changed, null]);
      assert.deepEqual(wakes, [{ jobId: h.jobId, revision: after.revision }]);
      await h.until("published");
      assert.equal(h.adds.length, 3);
    } finally { await h.dispose(); }
  }
});

test("a lost read after a step beside the audio is saved still wakes the posting", async () => {
  for (const saved of [2, 3]) {
    const h = await harness();
    try {
      await h.until("pin_audio");
      const { revision } = await loadJob(h.f.community.db, h.jobId);
      const { phase, wakes } = await openedDelivery(h, undefined, revision + saved);
      assert.equal(phase, "publication");
      assert.deepEqual(wakes, [{ jobId: h.jobId, revision: revision + 3 }]);
      await h.until("published");
      assert.equal(h.adds.length, 3);
    } finally { await h.dispose(); }
  }
});
