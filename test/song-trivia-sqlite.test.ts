// Real file handles, independent worker threads and simulated provider
// replies exercise the receipt, restart, visibility and accounting boundaries.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import * as Effect from "effect/Effect";
import { transition } from "../services/song-trivia-machine.ts";
import { triviaStore } from "../services/song-trivia-sqlite.ts";
import { triviaStep } from "../services/song-trivia-step.ts";
import { triviaFixture } from "./fixtures/trivia-manual.ts";

function setup(t: TestContext, limit = 100) {
  const dir = mkdtempSync(join(tmpdir(), "trivia-"));
  const path = join(dir, "fixture.db");
  const f = triviaFixture();
  const post = { communityId: "group", postId: "post", submissionId: "submission", order: 1,
    title: f.host.post.title, artist: f.host.post.artist, postRevision: "revision" };
  const policy = { ready: true, ownerId: "operator", dailyCents: limit, model: "simulator",
    inputNanoUsd: 8000, outputNanoUsd: 40000, now: Date.UTC(2026, 11, 27) };
  const handles: DatabaseSync[] = [];
  t.after(() => {
    for (const db of handles) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const db = new DatabaseSync(path);
    handles.push(db);
    const store = triviaStore(db, post.communityId, () => policy);
    return { db, store, run: (id: string) => Effect.runPromise(triviaStep(store, id, f.host)) };
  }
  const first = open();
  first.store.register(post);
  return { ...first, post, path, open, f, policy };
}

test("a lost publication reply and restart replay one result, without source material or a retained URL", async t => {
  const { post, f, db, store, open, run, policy } = setup(t);
  policy.ready = false;
  assert.throws(() => store.published(post, f.link));
  policy.ready = true;
  for (const url of ["", "41", "https://other.invalid/lyrics"]) assert.throws(() => store.published(post, url));
  assert.throws(() => store.published({ ...post, submissionId: "other" }, f.link));
  const id = store.published(post, f.link + "?secret=marker#private");
  assert.equal(store.published(post, f.link), id);
  assert.throws(() => store.published(post, f.link.replace("train", "boat")));
  assert.throws(() => store.manual(post, "operator", "collision", f.link));
  await run(id);
  assert.equal(store.phase(id), "done");
  const quiz = store.study(post);
  assert.equal(quiz?.questions.length, 2);
  assert.deepEqual(store.status(post), { state: "added", linked: true, count: 2 });
  assert.equal(store.reserved(), 34);
  const rows = ["trivia_jobs", "trivia_posts"].map(table => db.prepare("SELECT * FROM " + table).all());
  for (const value of [f.link, "private-field-marker", "secret=marker", f.notes[0].annotations[0].body.plain])
    assert.equal(JSON.stringify(rows).includes(value), false);
  db.close();
  const next = open();
  next.store.register(post);
  next.store.recover();
  await next.run(next.store.published(post, f.link));
  assert.deepEqual(next.store.study(post), quiz);
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
  assert.equal(next.store.reserved(), 34);
});

test("invalid transitions and a busy database cannot dispatch", async t => {
  for (const phase of ["done", "failed", "stale", "uncertain"] as const)
    for (const event of ["claim", "reserve", "recover", "added", "fail"] as const)
      assert.throws(() => transition(phase, event), /transition/);
  assert.throws(() => transition("reading", "added"), /transition/);
  assert.throws(() => transition("queued", "reserve"), /transition/);
  const { post, open, store, f, run } = setup(t);
  const lock = open();
  const id = store.published(post, f.link);
  const send = f.host.provider.send;
  f.host.provider.send = async request => {
    const response = await send(request);
    if (f.requests.length === 4) lock.db.exec("BEGIN IMMEDIATE");
    return response;
  };
  await assert.rejects(run(id));
  lock.db.exec("ROLLBACK");
  assert.equal(store.reserved(), 0);
  assert.deepEqual(f.stages, []);
  store.recover();
  await run(id);
  assert.equal(store.phase(id), "done");
});

test("recovery rotates a reading claim and ignores the old worker after a successful replacement", async t => {
  const { f, store, post, run, open } = setup(t);
  const id = store.manual(post, "operator", "click", f.link);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const send = f.host.provider.send;
  f.host.provider.send = async request => {
    f.host.provider.send = send;
    entered.resolve();
    await resume.promise;
    return send(request);
  };
  const old = run(id);
  await entered.promise;
  const next = open();
  assert.equal(next.store.phase(id), "reading");
  next.store.recover();
  assert.equal(next.store.phase(id), "queued");
  await next.run(id);
  resume.resolve();
  await assert.rejects(old);
  assert.equal(store.manual(post, "operator", "click", f.link), id);
  assert.throws(() => store.manual(post, "operator", "click"));
  assert.throws(() => store.published(post, f.link));
  assert.equal(store.phase(id), "done");
  assert.equal(f.stages.length, 3);
});

test("dispatched crash, lost completion reply and busy final commit are terminal uncertain", async t => {
  for (const fault of ["crash", "lost", "busy"]) {
    const { f, store, db, post, run, open } = setup(t);
    const other = open();
    const id = store.published(post, f.link);
    const complete = f.host.complete;
    f.host.complete = async request => {
      const reply = await complete(request);
      assert.equal(other.store.phase(id), "dispatched");
      assert.equal(other.store.reserved(), 34);
      if (fault === "crash") db.close();
      if (fault === "lost") throw Error("lost reply");
      if (fault === "busy" && f.stages.length === 3) other.db.exec("BEGIN IMMEDIATE");
      return reply;
    };
    await assert.rejects(run(id));
    if (fault === "busy") other.db.exec("ROLLBACK");
    if (db.isOpen) db.close();
    const next = open();
    next.store.recover();
    await next.run(next.store.published(post, f.link));
    assert.equal(next.store.phase(id), "uncertain");
    assert.equal(next.store.study(post), undefined);
    assert.equal(next.store.reserved(), 34);
    assert.equal(f.stages.length, fault === "busy" ? 3 : 1);
  }
});

test("a superseded dispatch can neither publish nor reclaim its budget", async t => {
  const { f, store, post, run, open } = setup(t, 34);
  const newer = { ...post, order: 2, postRevision: "new" };
  const id = store.published(post, f.link);
  const other = open();
  f.host.complete = async () => {
    other.store.register(newer);
    return {};
  };
  await assert.rejects(run(id));
  store.recover();
  assert.equal(store.phase(id), "uncertain");
  assert.throws(() => store.register({ ...post, order: 3 }));
  assert.throws(() => store.register({ ...newer, title: "wrong" }));
  assert.throws(() => store.register({ ...newer, postId: "wrong" }));
  assert.throws(() => store.register({ ...newer, order: 1, postRevision: "older" }));
  assert.throws(() => store.published(post, f.link));
  const next = store.published(newer, f.link);
  await assert.rejects(run(next));
  assert.equal(store.phase(next), "failed");
  assert.equal(store.reserved(), 34);
  assert.equal(store.study(newer), undefined);
});

test("owner revocation, exact prices and UTC day are checked before each completion", async t => {
  for (const fault of ["owner", "rate", "model", "connection", "midnight"]) {
    const { f, policy, store, post, run } = setup(t);
    const id = store.manual(post, "operator", "manual", f.link);
    if (fault === "midnight") {
      const complete = f.host.complete;
      f.host.complete = async request => {
        policy.now += 86_400_000;
        return complete(request);
      };
    } else if (fault === "owner") policy.ownerId = "changed";
    else if (fault === "connection") policy.ready = false;
    else if (fault === "rate") policy.inputNanoUsd++;
    else policy.model = "replacement";
    await assert.rejects(run(id));
    assert.equal(store.phase(id), fault === "midnight" ? "uncertain" : "failed");
    assert.equal(f.stages.length, fault === "midnight" ? 1 : 0);
    assert.equal(store.reserved(), 0);
    assert.equal(store.study(post), undefined);
  }
});

test("independent workers racing at the final source read cannot both reserve the daily balance", async t => {
  const { store, path, policy, post, f } = setup(t, 34);
  const second = { ...post, postId: "second", submissionId: "other" };
  store.register(second);
  const barrier = new SharedArrayBuffer(4);
  function race(id: string) {
    return new Promise<{ calls: number; phase: string }>((resolve, reject) => {
      const worker = new Worker(new URL("./fixtures/trivia-reserve-worker.ts", import.meta.url),
        { workerData: { path, policy, id, barrier } });
      let answer: { calls: number; phase: string };
      worker.once("message", value => { answer = value; });
      worker.once("error", reject);
      worker.once("exit", code => code || !answer ? reject(Error("worker failed")) : resolve(answer));
    });
  }
  const results = await Promise.all([post, second].map(entry => race(store.published(entry, f.link))));
  assert.equal(Atomics.load(new Int32Array(barrier), 0), 2);
  assert.deepEqual(results.map(row => row.phase).sort(), ["done", "failed"]);
  assert.deepEqual(results.map(row => row.calls).sort(), [0, 3]);
  assert.equal(store.reserved(), 34);
});

test("incomplete refresh preserves the quiz, mismatch suppresses it, withdrawal fences queued work", async t => {
  const { store, post, f, open, run } = setup(t);
  await run(store.published(post, f.link));
  f.broken = true;
  await assert.rejects(run(store.manual(post, "operator", "incomplete")));
  assert.equal(open().store.study(post)?.questions.length, 2);
  f.broken = false;
  const send = f.host.provider.send;
  f.host.provider.send = async request => {
    const response = await send(request);
    if (!request.url.includes("/songs/")) return response;
    const body = await response.json();
    body.response.song.title = "Other recording";
    return Response.json(body);
  };
  await assert.rejects(run(store.manual(post, "operator", "mismatch")));
  assert.equal(open().store.study(post), undefined);
  assert.equal(store.status(post).linked, true);
  f.host.provider.send = send;
  await run(store.manual(post, "operator", "restore"));
  assert.equal(store.study(post)?.questions.length, 2);
  const id = store.manual(post, "operator", "withdraw");
  store.withdraw(post);
  store.recover();
  assert.equal(store.phase(id), "stale");
  assert.equal(store.study(post), undefined);
  assert.throws(() => store.manual(post, "operator", "retry"));
  assert.equal(f.stages.length, 3);
});

test("a changed annotation stays withdrawn after budget refusal and after restart", async t => {
  const { store, post, f, open, run } = setup(t, 34);
  await run(store.published(post, f.link));
  f.notes[1].annotations[0].body.plain += " Corrected.";
  const id = store.manual(post, "operator", "refresh");
  await assert.rejects(run(id));
  assert.equal(store.phase(id), "failed");
  assert.equal(open().store.study(post), undefined);
  assert.equal(store.reserved(), 34);
});
