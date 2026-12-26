// A song's files are stored while its catalog entry is still being made, with
// the site, its own pin service, the recognition service, the chain and the
// databases as a server runs them. Only the outside providers are simulated.
//
// Ways this can fail:
// - a file is public before the song has passed its identification;
// - a file is sent twice, at the next look, after a restart or in its own step;
// - the song is posted or shown before the catalog is ready;
// - a song that can never be posted leaves its files public;
// - the removal takes a file that another song of the same recording needs;
// - a removal without an answer lands after another song has stored the file;
// - a file without an answer arrives after its removal was taken as done,
//   because its record was made long before it was sent;
// - a file of a bucket that the owner has given up is asked of a later one.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { removeEarlyPins } from "../services/early-pin-removal.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
async function posting(f: Fixture, cookie: string, id: string) {
  const response = await f.application.fetch(`/api/jobs/${id}`, {
    headers: { cookie, "x-pirate-posting-steps": "1" },
  });
  assert.equal(response.status, 200);
  const view = await response.json() as { steps: { key: string; state: string; startedAt: number | null }[] };
  assert.equal("progress" in view, false);
  return view.steps;
}
const steps = ["pin_audio", "pin_lyrics", "pin_manifest"];

async function deliver(f: Fixture, jobId: string) {
  await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} } as Message<{ jobId: string }>] }, f.application.env);
  return loadJob(f.application.db, jobId);
}
async function shown(f: Fixture) {
  const response = await f.application.fetch("/api/feed");
  assert.equal(response.status, 200);
  return (await response.json() as { posts: unknown[] }).posts.length;
}
const pins = async (f: Fixture, jobId: string) =>
  (await f.operations(jobId)).filter((row) => steps.includes(row.step)).map((row) => [row.step, row.status]).sort();
/** A song that has passed its identification and is not in the catalog yet. */
async function identifiedSong(f: Fixture, owner: Awaited<ReturnType<Fixture["login"]>>) {
  const { jobId } = await f.publish(owner, { stopAtPendingRecording: true });
  const { reservation } = await f.recognitionSnapshot(jobId);
  assert.equal(reservation.state, "enrollment_pending");
  return { jobId, recordingId: reservation.recording_id! };
}

test("an identified song stores its files once while the catalog works, and is posted only when that is ready", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId, recordingId } = await identifiedSong(f, owner);
  assert.equal(f.sentPins().length, 0, "nothing was sent before the identification had passed");

  let registering: number | null = null;
  for (const look of ["first", "second", "after a restart"]) {
    if (look === "after a restart") await f.restartLocalPinner!();
    const job = await deliver(f, jobId);
    assert.deepEqual([job.phase, JSON.parse(job.progress_json).resumePhase], ["uncertain", "catalog_reserve"], look);
    assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]), look);
    const report = await posting(f, owner.cookie, jobId);
    assert.deepEqual(report.map(({ key, state }) => [key, state]), [
      ["checking", "done"], ["saving", "done"], ["registering", "current"], ["publishing", "todo"],
    ], look);
    registering ??= report[2]!.startedAt;
    assert.ok(registering);
    assert.equal(report[2]!.startedAt, registering, look);
    assert.equal(new Set(f.sentPins().map((pin) => pin.uri)).size, 3, look);
    assert.equal(f.sentPins().length, 3, look);
  }
  assert.equal(f.effects.broadcasts, 0, "no post without its catalog entry");
  assert.equal(await shown(f), 0);

  for (let n = 0; n < 6 && (await f.recognitionSnapshot(jobId)).recording.state !== "ready"; n++)
    await f.deliverPendingRecording(recordingId);
  assert.equal((await f.recognitionSnapshot(jobId)).recording.state, "ready");
  for (let n = 0; n < 12 && (await loadJob(f.application.db, jobId)).phase !== "published"; n++) {
    await f.chain.mine();
    await deliver(f, jobId);
  }
  assert.equal((await loadJob(f.application.db, jobId)).phase, "published");
  assert.equal(f.sentPins().length, 3, "its own steps took what was stored");
  assert.equal(f.effects.broadcasts, 1);
  assert.equal(await shown(f), 1);
  assert.deepEqual((await posting(f, owner.cookie, jobId)).map(step => step.state), Array(4).fill("done"));
});

test("a file whose answer was lost while the catalog works is only looked at again", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId } = await identifiedSong(f, owner);
  const { env } = f.application, service = env.COMMUNITY_PIN_SERVICE!;
  // The pin service stores every file, and the site hears nothing of it.
  env.COMMUNITY_PIN_SERVICE = { fetch: async (request: Request) => {
    await service.fetch(request);
    throw new Error("connection lost");
  } } as unknown as Fetcher;
  await deliver(f, jobId);
  env.COMMUNITY_PIN_SERVICE = service;
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "uncertain"]));
  const concurrent = await posting(f, owner.cookie, jobId);
  assert.deepEqual(concurrent.map(step => step.state), ["done", "current", "current", "todo"]);
  assert.ok(concurrent[1]!.startedAt);
  assert.equal(concurrent[1]!.startedAt, concurrent[2]!.startedAt);
  await deliver(f, jobId);
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]));
  assert.equal(f.sentPins().length, 3, "none was sent again");
});

test("a song that ends before its catalog entry takes its files back, and leaves the recording to another song", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), seconds = Math.floor(Date.now() / 1000), end = seconds + 60;
  await f.installOwnerWindow({ validFrom: seconds - 900, expiresAt: end });
  const { jobId, recordingId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  assert.ok(Date.now() < end * 1000, "SETUP TOO SLOW: the files were stored only after the end. Nothing was tested.");
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]));
  const stored = () => f.sentPins().map((pin) => ({ ...pin, there: f.chain.contents.has(pin.uri.slice(7)) }));
  const first = stored();
  assert.ok(first.length === 3 && first.every((pin) => pin.there));

  // A song that can still go on keeps its files.
  await communityScheduled(f.application.env).catch(() => {});
  assert.ok(stored().every((pin) => pin.there));

  // The recording is entered, and the site has not heard of it when the owner's
  // permission runs out and is renewed. That ends this song.
  for (let n = 0; n < 6 && (await f.recognitionSnapshot(jobId)).recording.state !== "ready"; n++)
    await f.deliverPendingRecording(recordingId);
  await f.recognitionStatus(jobId);
  assert.equal((await f.recognitionSnapshot(jobId)).reservation.state, "ready");
  assert.ok(Date.now() < end * 1000, "SETUP TOO SLOW: the recording was entered only after the end. Nothing was tested.");
  await new Promise((done) => setTimeout(done, Math.max(0, end * 1000 + 1000 - Date.now())));
  await deliver(f, jobId);
  await f.installOwnerWindow({ validFrom: end, expiresAt: end + 3600 });
  await deliver(f, jobId);
  assert.equal((await loadJob(f.application.db, jobId)).phase, "failed");

  // Its author posts the same recording again before anything is cleaned up.
  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
  await communityScheduled(f.application.env).catch(() => {});
  const audio = first.find((pin) => pin.type === "audio/mpeg")!.uri;
  for (const pin of stored()) {
    const old = first.some((before) => before.uri === pin.uri) && pin.uri !== audio;
    assert.equal(pin.there, !old, old ? "a file of the ended song is gone" : "the posted song keeps its files");
  }
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "failed"]));
  await f.assertPublicSong(again);

  // Asked again, and by a new process, the removal is already done.
  await f.restartLocalPinner!();
  await communityScheduled(f.application.env).catch(() => {});
  assert.ok(f.chain.contents.has(audio.slice(7)));
});

// Ways to fail: the second bucket is asked for files of the first, and its "not
// there" is noted as removed; or the ended song asks for ever.
test("after a second return the files of a song from the first bucket are asked of no other", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId, recordingId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]));
  await f.replaceStorage();
  for (let n = 0; n < 12 && (await loadJob(f.application.db, jobId)).phase !== "failed"; n++) {
    if ((await f.recognitionSnapshot(jobId)).recording.state !== "ready") await f.deliverPendingRecording(recordingId);
    await deliver(f, jobId);
  }
  assert.equal((await loadJob(f.application.db, jobId)).phase, "failed");
  await f.replaceStorage({ last: 2 });
  for (let n = 0; n < 4; n++) await communityScheduled(f.application.env).catch(() => {});
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "failed"]));
  assert.equal((await f.application.db.prepare(
    "SELECT count(*) AS n FROM external_operations WHERE job_id=? AND error_code='early_pin_removal_impossible'",
  ).bind(jobId).first<number>("n")), 3);
  assert.deepEqual(f.pinJournal((journal) => ({ ...journal.prepare(
    `SELECT count(*) AS removed,count(i.operation_id) AS impossible FROM video_pin_removals r
     LEFT JOIN pin_removals_impossible i ON i.operation_id=r.operation_id WHERE r.completed=1`).get() })), { removed: 3, impossible: 3 });
});

// A copy may still have an abandoned song's confirmed audio row. Only
// another surviving reference should protect a new upload of the same bytes.
for (const shared of [false, true])
  test(`an abandoned recording after two returns ${shared ? "has another live use" : "cannot retain new audio"}`, { timeout: 240_000 }, async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
    t.after(f.close);
    t.mock.method(console, "warn", () => {});
    const owner = await f.login();
    await f.replaceStorage();
    const { jobId } = await identifiedSong(f, owner);
    await deliver(f, jobId);
    assert.deepEqual(await pins(f, jobId), steps.map(step => [step, "confirmed"]));
    const audio = f.sentPins().find(pin => pin.type === "audio/mpeg")!.uri;
    const cid = audio.slice(7);
    assert.ok(f.chain.contents.has(cid));
    // Reproduce the historical rows in the copy, keeping the actual new
    // song, its dispatch and its withdrawal on the installed service.
    f.pinJournal(db => {
      const copy = db.prepare(`INSERT INTO funded_pins SELECT ?,request_hash,grant_hash,intent_json,state,
        provider_receipt_json,result_json,created_at FROM funded_pins WHERE json_extract(intent_json,'$.uri')=? LIMIT 1`);
      for (const generation of shared ? [1, 2] : [1]) {
        const id = "other-song-" + generation;
        assert.equal(copy.run(id, audio).changes, 1);
        db.prepare("INSERT INTO pin_credentials VALUES(?,?)").run(id, generation);
      }
    });
    await f.replaceStorage({ last: 2 });
    let deletes = 0;
    f.pinner.transport = async (req, send) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/rm") && url.searchParams.get("arg") === cid) deletes++;
      return send(req);
    };
    await f.cancelRecognition(jobId);
    assert.equal((await deliver(f, jobId)).phase, "failed");
    for (let pass = 0; pass < 2; pass++) {
      await communityScheduled(f.application.env);
      assert.deepEqual(await pins(f, jobId), steps.map(step => [step, "failed"]));
      assert.deepEqual([f.chain.contents.has(cid), deletes], [shared, shared ? 0 : 1]);
      assert.equal(f.pinJournal(db => db.prepare("SELECT state FROM funded_pins WHERE operation_id='other-song-1'").get()?.state), "confirmed");
      await f.restartLocalPinner!();
    }
  });

// A held setup or song file lets service resume. Neither it nor a miss can
// settle a withdrawal from a generation with no original bucket evidence.
test("early song removals stay open on a legacy return across restart", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]));
  f.pinJournal(db => db.exec("DROP TABLE pin_bucket_names"));
  await f.replaceStorage({ last: 1, legacy: true });
  const roots = f.sentPins().map(pin => pin.uri.slice(7));
  assert.equal(roots.length, 3);
  f.chain.contents.delete(roots[0]!);
  await f.cancelRecognition(jobId);
  assert.equal((await deliver(f, jobId)).phase, "failed");
  for (let pass = 0; pass < 2; pass++) {
    await communityScheduled(f.application.env).catch(() => {});
    assert.equal(f.pinJournal(db => db.prepare("SELECT count(*) AS n FROM video_pin_removals WHERE completed=0").get()!.n), 3);
    assert.deepEqual(roots.map(root => f.chain.contents.has(root)), [false, true, true]);
    assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "confirmed"]));
    await f.restartLocalPinner!();
  }
});

test("a song the recognition service gives up ends on the site and takes its early files back", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  const there = () => f.sentPins().filter((pin) => f.chain.contents.has(pin.uri.slice(7))).length;
  assert.equal(there(), 3);
  await f.cancelRecognition(jobId);
  const job = await deliver(f, jobId);
  assert.deepEqual([job.phase, (job as { error_code?: string | null }).error_code], ["failed", "recognition_original_unresolved"]);
  await communityScheduled(f.application.env).catch(() => {});
  assert.equal(there(), 0);
  const stopped = await posting(f, owner.cookie, jobId);
  assert.deepEqual(stopped.map(step => step.state), ["done", "stopped", "failed", "todo"]);
  assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "failed"]));
  assert.equal(f.effects.broadcasts, 0);
  assert.equal(await shown(f), 0);
});

test("a song the site ends while its recording is still being entered is cancelled, and can be posted again", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), seconds = Math.floor(Date.now() / 1000), end = seconds + 60;
  await f.installOwnerWindow({ validFrom: seconds - 900, expiresAt: end });
  const { jobId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  assert.ok(Date.now() < end * 1000, "SETUP TOO SLOW: the files were stored only after the end. Nothing was tested.");
  await new Promise((done) => setTimeout(done, Math.max(0, end * 1000 + 1000 - Date.now())));
  await deliver(f, jobId);
  await f.installOwnerWindow({ validFrom: end, expiresAt: end + 3600 });
  await deliver(f, jobId);
  assert.equal((await loadJob(f.application.db, jobId)).phase, "failed");
  assert.equal((await f.recognitionSnapshot(jobId)).reservation.state, "enrollment_pending");
  // The site's own minute look tells the service, which cannot ask it any more.
  await communityScheduled(f.application.env).catch(() => {});
  assert.equal((await f.recognitionSnapshot(jobId)).reservation.state, "cancelled");
  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
});

for (const repeated of [false, true]) test(`a file is stored again only after its removal without an answer is over, also after a restart${repeated ? " and after a repeat succeeded" : ""}`, { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId } = await identifiedSong(f, owner);
  await deliver(f, jobId);
  const audio = f.sentPins().find((pin) => pin.type === "audio/mpeg")!.uri, cid = audio.slice(7);
  const sent = () => f.sentPins().filter((pin) => pin.uri === audio).length;
  assert.equal(sent(), 1);
  await f.cancelRecognition(jobId);
  assert.equal((await deliver(f, jobId)).phase, "failed");
  f.loseNextRemoval(audio);
  await communityScheduled(f.application.env).catch(() => {});
  assert.ok(f.chain.contents.has(cid));
  assert.ok((await pins(f, jobId)).some(([step, status]) => step === "pin_audio" && status === "confirmed"), "the removal is still open");

  // Its author posts the same recording again while the removal is under way.
  let met = false;
  const again = await f.publish(owner, { deliver: async (id, run) => {
    await run();
    if (met || !(await pins(f, id)).some(([step, status]) => step === "pin_audio" && status === "uncertain")) return;
    met = true;
    assert.equal(sent(), 1, "not sent while the removal is open");
    await f.restartLocalPinner!();
    await run();
    assert.equal(sent(), 1, "nor after a restart");
    // Either the removal lands and the next look finds the file gone, or a
    // repeat removes it while the first request is still under way.
    if (!repeated) assert.ok(f.chain.contents.delete(cid));
    await communityScheduled(f.application.env).catch(() => {});
    assert.ok(!f.chain.contents.has(cid));
    assert.deepEqual(await pins(f, jobId), steps.map((step) => [step, "failed"]));
    // Changed: the first request can still arrive for an hour.
    f.pinnerClock(59);
    await f.restartLocalPinner!();
    await run();
    assert.equal(sent(), 1, "nor within the hour after the last request without an answer");
    f.pinnerClock(61);
  } });
  assert.ok(met, "the second song never met the open removal");
  assert.equal(again.job.phase, "published");
  assert.equal(sent(), 2);
  assert.ok(f.chain.contents.has(cid));
  await f.assertPublicSong(again);
});

for (const arrives of [true, false]) test(`a file without an answer is looked for until an hour after its song was given up${arrives ? ", and removed if it arrives" : ""}`, { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { jobId } = await identifiedSong(f, owner);
  f.loseNextPinAcknowledgement("audio");
  await deliver(f, jobId);
  const cid = f.sentPins().find((pin) => pin.type === "audio/mpeg")!.uri.slice(7), bytes = f.chain.contents.get(cid)!;
  assert.ok(f.chain.contents.delete(cid), "it has not arrived yet");
  const audio = async () => (await pins(f, jobId)).find(([step]) => step === "pin_audio")![1];
  assert.equal(await audio(), "uncertain");
  await f.cancelRecognition(jobId);
  assert.equal((await deliver(f, jobId)).phase, "failed");
  const look = () => communityScheduled(f.application.env).catch(() => {});
  // The song is given up 90 minutes after the file's record was made.
  f.pinnerClock(90);
  await look();
  assert.equal(await audio(), "uncertain", "the age of the record proves nothing");
  f.pinnerClock(149);
  await f.restartLocalPinner!();
  await look();
  assert.equal(await audio(), "uncertain", "nor does an hour that is not over");
  if (arrives) f.chain.contents.set(cid, bytes);
  else f.pinnerClock(151);
  await look();
  assert.equal(await audio(), "failed");
  assert.ok(!f.chain.contents.has(cid));
  assert.equal(f.sentPins().filter((pin) => pin.uri === "ipfs://" + cid).length, 1);
});

// Ways to fail: the oldest removals are asked for each time, so as many stuck ones as fit
// into one look hold up every later one for ever.
test("removals that keep failing do not hold up the others", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE publication_jobs(job_id TEXT, phase TEXT, lease_until INTEGER, authority_json TEXT, updated_at INTEGER);
    CREATE TABLE external_operations(operation_id TEXT, job_id TEXT, step TEXT, status TEXT, prepared_json TEXT, started_at INTEGER,
      completed_at INTEGER, error_code TEXT)`);
  const authority = JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH } });
  for (let n = 0; n < 9; n++) {
    sqlite.prepare("INSERT INTO publication_jobs VALUES(?,'failed',0,?,?)").run(`job_${n}`, authority, n);
    sqlite.prepare("INSERT INTO external_operations VALUES(?,?,'pin_audio','confirmed',NULL,1,2,NULL)").run(`operation_${n}`, `job_${n}`);
  }
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...bound: SQLInputValue[]) => statement(sql, bound),
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => sqlite.prepare(sql).run(...values),
  });
  const db = { prepare: statement, withSession: () => db } as unknown as D1Database;
  const publisher = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const release = () => ({ communityStorage: true, client: { origin: "https://site.example", publisher,
    configuration: { publisher: publisher.address.toLowerCase(), communityId: `0x${"22".repeat(32)}`, configurationRevision: "1",
      app: { origin: "https://site.example" } },
    // The eight oldest can never be removed.
    transport: async (request: Request) => (await request.text()).includes("job_8")
      ? Response.json({ removed: true }) : Response.json({ error: "early_pin_removal_pending" }, { status: 503 }) } }) as unknown as ReturnType<Parameters<typeof removeEarlyPins>[1]>;
  const state = () => sqlite.prepare("SELECT status FROM external_operations WHERE job_id='job_8'").get()!.status;
  // Each look takes six of nine, so a hundred misses in a row do not happen.
  for (let looks = 0; looks < 100 && state() === "confirmed"; looks++) await removeEarlyPins(db, release).catch(() => {});
  assert.equal(state(), "failed");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM external_operations WHERE status='confirmed'").get()!.n, 8);
});
