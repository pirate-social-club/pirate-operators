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
import { passage, reply, song, triviaFixture } from "./fixtures/trivia-manual.ts";

function setup(t: TestContext, limit = 100) {
  const dir = mkdtempSync(join(tmpdir(), "trivia-"));
  const path = join(dir, "fixture.db");
  const f = triviaFixture();
  const post = { communityId: "group", postId: "post", submissionId: "submission", order: 1,
    title: f.host.post.title, artist: f.host.post.artist, postRevision: "revision" };
  const policy = { genius: true, router: true, ownerId: "operator", dailyCents: limit, model: "simulator",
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
  policy.router = false;
  assert.throws(() => store.published(post, f.link));
  policy.router = true;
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
  assert.equal(store.phase(id), "reading");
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
  assert.deepEqual(next.store.queued(), [id]);
  await next.run(next.store.queued()[0]);
  assert.deepEqual(next.store.queued(), []);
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
    if (fault === "busy") {
      other.db.exec("ROLLBACK");
      assert.equal(other.store.phase(id), "dispatched");
    }
    if (db.isOpen) db.close();
    const next = open();
    next.store.recover();
    assert.deepEqual(next.store.queued(), []);
    await next.run(next.store.published(post, f.link));
    assert.equal(next.store.phase(id), "uncertain");
    assert.equal(next.store.study(post), undefined);
    assert.equal(next.store.reserved(), 34);
    assert.equal(f.stages.length, fault === "busy" ? 3 : 1);
  }
});

test("a superseded dispatch can neither publish nor reclaim its budget", async t => {
  const { f, store, post, run, open, policy, db } = setup(t, 34);
  const newer = { ...post, order: 2, postRevision: "new" };
  const id = store.published(post, f.link);
  const other = open();
  let completions = 0;
  f.host.complete = async () => {
    completions++;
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
  const calls = f.requests.length;
  assert.throws(() => store.published(newer, f.link), /trivia_busy/);
  assert.equal(store.reserved(), 34);
  db.close();
  other.db.close();
  policy.ownerId = "successor";
  const next = open();
  next.store.recover();
  assert.throws(() => next.store.published(newer, f.link), /trivia_busy/);
  assert.throws(() => next.store.manual(newer, "successor", "new", f.link), /trivia_busy/);
  await next.run(id);
  assert.deepEqual(next.store.queued(), []);
  assert.equal(next.store.phase(id), "uncertain");
  assert.equal(next.store.reserved(), 34);
  assert.equal(next.store.study(newer), undefined);
  assert.equal(f.requests.length, calls);
  assert.equal(next.db.prepare("SELECT count(*) AS n FROM trivia_jobs").get()?.n, 1);

  // The earlier dispatch also consumed the shared allowance for other songs.
  const separate = { ...post, postId: "separate", submissionId: "separate" };
  next.store.register(separate);
  const second = next.store.published(separate, f.link);
  await assert.rejects(next.run(second));
  assert.equal(next.store.phase(second), "failed");
  assert.equal(next.store.reserved(), 34);
  assert.equal(next.store.study(separate), undefined);
  assert.equal(completions, 1);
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
    else if (fault === "connection") policy.router = false;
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
  const { store, post, f, open, run, policy } = setup(t);
  await run(store.published(post, f.link));
  f.broken = true;
  await assert.rejects(run(store.manual(post, "operator", "incomplete")));
  assert.equal(open().store.study(post)?.questions.length, 2);
  f.broken = false;
  const send = f.host.provider.send;
  f.host.provider.send = async request => {
    const response = await send(request);
    if (!request.url.includes("/songs/")) return response;
    return reply({ song: { ...song, title: "Other recording" } });
  };
  await assert.rejects(run(store.manual(post, "operator", "mismatch")));
  assert.equal(open().store.study(post), undefined);
  assert.equal(store.status(post).linked, true);
  f.host.provider.send = async request => {
    const response = await send(request);
    if (request.url.includes("/referents")) policy.router = false;
    return response;
  };
  await assert.rejects(run(store.manual(post, "operator", "lapsed")));
  assert.equal(store.study(post), undefined);
  policy.router = true;
  f.host.provider.send = send;
  f.notes.push(passage(3, "A red light on the tower indicates the ferry has departed. The beacon changes color once it is clear of the harbor."));
  await run(store.manual(post, "operator", "restore"));
  assert.deepEqual(store.status(post), { state: "unchanged", linked: true });
  assert.equal(store.study(post)?.questions.length, 2);
  const id = store.manual(post, "operator", "withdraw");
  store.withdraw(post);
  store.recover();
  assert.equal(store.phase(id), "stale");
  assert.equal(store.study(post), undefined);
  assert.throws(() => store.manual(post, "operator", "retry"));
  assert.deepEqual(f.stages, ["write", "verify", "verify", "write"]);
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

test("damaged stored results fail the accepted refresh without a new source read or an immortal claim", async t => {
  const { store, post, f, db, run, open } = setup(t);
  await run(store.published(post, f.link));
  const count = f.requests.length;
  const id = store.manual(post, "operator", "broken");
  db.exec("UPDATE trivia_posts SET snapshot='{}'");
  await assert.rejects(run(id));
  const next = open();
  next.store.recover();
  assert.equal(next.store.phase(id), "failed");
  assert.equal(next.store.status(post).state, "failed");
  assert.equal(next.store.study(post), undefined);
  assert.equal(f.requests.length, count);
  assert.equal(next.store.reserved(), 34);
  assert.equal(db.prepare("SELECT snapshot FROM trivia_posts").get()?.snapshot, "{}");
});

test("interrupting the Effect during dispatch never starts a verifier or accepts a late result", async t => {
  const { store, f, post } = setup(t);
  const id = store.published(post, f.link);
  const controller = new AbortController();
  const complete = f.host.complete;
  f.host.complete = async request => {
    const reply = await complete(request);
    controller.abort();
    return reply;
  };
  await assert.rejects(Effect.runPromise(triviaStep(store, id, f.host), { signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.stages, ["write"]);
  assert.equal(store.phase(id), "uncertain");
  assert.equal(store.study(post), undefined);
  assert.equal(store.reserved(), 34);
});

test("queued work is discoverable after all handles close and stale workers cannot use another community", async t => {
  const { post, policy, store, run, f, db, open } = setup(t, 34);
  const first = store.published(post, f.link);
  const second = { ...post, postId: "second", submissionId: "submission-two" };
  store.register(second);
  const secondId = store.published(second, f.link);
  db.close();
  const next = open();
  next.store.recover();
  assert.deepEqual(next.store.queued(1), [first]);
  assert.deepEqual(next.store.queued(), [first, secondId]);
  const other = triviaStore(next.db, "elsewhere", () => policy);
  assert.deepEqual(other.queued(), []);
  await assert.rejects(Effect.runPromise(triviaStep(other, first, f.host)));
  await assert.rejects(run(first));
  const send = f.host.provider.send;
  f.host.provider.send = async request => {
    const response = await send(request);
    if (f.requests.length === 4) policy.outputNanoUsd++;
    return response;
  };
  await assert.rejects(next.run(first));
  assert.deepEqual(f.stages, []);
  policy.outputNanoUsd--;
  await next.run(secondId);
  assert.equal(next.store.reserved(), 34);
  assert.equal(other.reserved(), 0);
});

test("a replacement alongside one retained question counts only the new acceptance", async t => {
  const { store, post, f, run, open } = setup(t);
  await run(store.published(post, f.link));
  const initial = store.study(post)!;
  f.notes[1].annotations[0].body.plain += " Corrected.";
  await run(store.manual(post, "operator", "replace"));
  const next = open().store;
  const quiz = next.study(post)!;
  assert.equal(quiz.questions.length, 2);
  assert.equal(quiz.questions[0].id, initial.questions[0].id);
  assert.notEqual(quiz.questions[1].id, initial.questions[1].id);
  assert.deepEqual(next.status(post), { state: "added", linked: true, count: 1 });
});

test("manual refusals bind busy requests only after validation and a failed Add consumes auto", async t => {
  const { store, f, post, run, policy, open } = setup(t);
  const add = (key: string, link = f.link) => store.manual(post, "operator", key, link);
  policy.genius = false;
  assert.throws(() => add("retry"), /denied/);
  policy.genius = true;
  const id = add("retry");
  assert.throws(() => add("blocked"), /busy/);
  assert.throws(() => add("blocked", "https://genius.com/songs/41"), /invalid/);
  policy.inputNanoUsd = 0;
  assert.throws(() => add("bad-rate"), /invalid/);
  policy.inputNanoUsd = 8000;
  f.host.complete = async () => ({ questions: [] });
  await run(id);
  assert.equal(store.status(post).linked, false);
  assert.throws(() => open().store.published(post, f.link), /invalid/);
  assert.throws(() => add("blocked"), /busy/);
  assert.equal(store.phase(add("bad-rate")), "queued");
});

test("crossing midnight on the last reply publishes and keeps only the original day charged", async t => {
  const { post, store, policy, f, run } = setup(t, 34);
  const today = policy.now;
  const complete = f.host.complete;
  f.host.complete = async request => {
    const answer = await complete(request);
    if (f.stages.length === 3) policy.now += 86_400_000;
    return answer;
  };
  await run(store.published(post, f.link));
  assert.equal(store.study(post)?.questions.length, 2);
  assert.equal(store.reserved(), 0);
  const other = { ...post, postId: "second", submissionId: "more" };
  store.register(other);
  await run(store.published(other, f.link));
  assert.equal(store.reserved(), 34);
  policy.now = today;
  assert.equal(store.reserved(), 34);
});

test("a changed model, rate, withdrawal or lost access after dispatch fences the next call", async t => {
  for (const reason of ["model", "rates", "withdraw", "owner", "genius", "router"]) {
    const { post, f, store, policy } = setup(t);
    const id = store.manual(post, "operator", "click", f.link);
    const complete = f.host.complete;
    f.host.complete = async request => {
      assert.equal((request as typeof request & { model: string }).model, "simulator");
      const reply = await complete(request);
      if (reason === "model") policy.model = "different";
      if (reason === "rates") policy.inputNanoUsd++;
      if (reason === "withdraw") store.withdraw(post);
      if (reason === "owner") policy.ownerId = "changed";
      if (reason === "genius") policy.genius = false;
      if (reason === "router") policy.router = false;
      return reply;
    };
    const fault = await Effect.runPromise(Effect.flip(triviaStep(store, id, f.host)));
    assert.equal(fault.code, reason === "withdraw" ? "fenced" : "denied");
    assert.deepEqual(f.stages, ["write"]);
    assert.equal(store.phase(id), "uncertain");
    assert.equal(store.reserved(), 34);
    assert.equal(store.study(post), undefined);
  }
});

test("a single rolled-back write leaves the claim for recovery even when the next transaction can proceed", async t => {
  const { post, f, db, store, run } = setup(t);
  const id = store.published(post, f.link);
  db.exec(`CREATE TRIGGER refuse_reservation BEFORE UPDATE OF amount ON trivia_jobs
    BEGIN SELECT RAISE(ROLLBACK, 'fixture write failure'); END`);
  const fault = await Effect.runPromise(Effect.flip(triviaStep(store, id, f.host)));
  assert.equal(fault.code, "storage");
  assert.equal(store.phase(id), "reading");
  assert.equal(db.isTransaction, false);
  assert.deepEqual(f.stages, []);
  db.exec("DROP TRIGGER refuse_reservation");
  store.recover();
  await run(id);
  assert.equal(store.phase(id), "done");
});

test("a storage fault inside the recording lookup is not a provider refusal", async t => {
  const { store, post, f } = setup(t);
  const id = store.manual(post, "operator", "request", f.link);
  const authorize = store.authorize;
  let reads = 0;
  const interrupted = { ...store, authorize(ticket: Parameters<typeof authorize>[0]) {
    if (++reads === 2) throw Error("temporary read failure");
    authorize(ticket);
  } };
  const fault = await Effect.runPromise(Effect.flip(triviaStep(interrupted, id, f.host)));
  assert.equal(fault.code, "storage");
  assert.equal(store.phase(id), "reading");
  assert.equal(store.reserved(), 0);
  store.recover();
  assert.equal(store.phase(id), "queued");
});

test("a before-dispatch supersession is definitive and retires the stale claim", async t => {
  const { post, f, store, run } = setup(t);
  const id = store.published(post, f.link);
  const old = store.claim(id)!;
  const updated = { ...post, order: 2, postRevision: "edited" };
  store.register(updated);
  assert.equal(store.phase(id), "stale");
  assert.throws(() => store.finish(old), /trivia_fenced/);
  assert.equal(store.reserved(), 0);
  const fresh = store.published(updated, f.link);
  await run(fresh);
  assert.equal(store.phase(fresh), "done");
  assert.equal(store.study(updated)?.questions.length, 2);
  assert.equal(store.study(post), undefined);
});

test("reopening an older queue cannot run a second job beside an earlier uncertain dispatch", async t => {
  const { f, db, store, open, post, run } = setup(t);
  const first = store.published(post, f.link);
  f.host.complete = async () => { throw Error("missing acknowledgement"); };
  await assert.rejects(run(first));
  const reads = f.requests.length;
  assert.equal(store.phase(first), "uncertain");
  const later = { ...post, order: 2, postRevision: "after-loss" };
  store.register(later);
  // A pre-change file could contain both rows. Preserve that state on disk
  // and exercise recovery rather than asking the new admission code to allow it.
  db.prepare(`INSERT INTO trivia_jobs(id,binding,community,digest,reference,phase,model,input,output)
      SELECT 'old-queue',p.binding,p.community,j.digest,?,'queued',j.model,j.input,j.output
      FROM trivia_posts p JOIN trivia_jobs j ON p.community=j.community WHERE p.active=1 AND j.id=?`).run(f.link, first);
  db.close();
  const next = open();
  next.store.recover();
  assert.deepEqual(next.store.queued(), ["old-queue"]);
  await assert.rejects(next.run("old-queue"), /trivia_busy/);
  assert.equal(next.store.phase("old-queue"), "failed");
  assert.equal(next.store.phase(first), "uncertain");
  assert.equal(next.store.reserved(), 34);
  assert.equal(next.store.study(later), undefined);
  assert.equal(f.requests.length, reads);
});
