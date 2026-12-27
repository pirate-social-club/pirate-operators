// Publication receipts, duplicate delivery and competing songs must not spend
// twice, block posting or leak results across versions or communities.
import assert from "node:assert/strict";
import test from "node:test";
import { simulatedTriviaDay } from "../services/song-trivia-jobs.ts";
import { triviaFixture } from "./fixtures/trivia-manual.ts";

function setup(limit = 100) {
  const access = { owner: true, genius: true, router: true, dailyCents: limit };
  const jobs = simulatedTriviaDay("community", () => access);
  function song(id: string) {
    const f = triviaFixture();
    const post = { communityId: "community", postId: id, submissionId: "submission-" + id, postRevision: "revision-" + id };
    const host = { ...f.host, post: { ...f.host.post, postRevision: "revision-" + id } };
    const record = jobs.register(post, host);
    const event = { ...post, url: f.link };
    return { f, host, record, event };
  }
  return { jobs, song, access };
}

test("successful publication starts once, survives listener dismissal and can be refreshed by the owner", async () => {
  const { jobs, song, access } = setup();
  const { record, event, f, host } = song("one");
  const menu = record.owner;
  for (const url of ["", "41", "https://other.invalid/a-lyrics"]) jobs.published({ ...event, url });
  jobs.published({ ...event, submissionId: "wrong" });
  jobs.published({ ...event, communityId: "other" });
  for (const key of ["genius", "router"] as const) {
    access[key] = false;
    assert.equal(jobs.ready(), false);
    jobs.published(event);
    access[key] = true;
  }
  assert.deepEqual(f.requests, []);
  const history: string[] = [];
  const close = menu.subscribe(() => history.push(menu.read().state));
  jobs.published(event);
  jobs.published(event);
  assert.deepEqual(history, ["running"]);
  close();
  assert.equal(jobs.register(event, host).owner.read().state, "running");
  menu.generate();
  await record.settled();
  assert.deepEqual(history, ["running"]);
  assert.deepEqual(menu.read(), { state: "added", count: 2, linked: true });
  assert.equal(record.study()?.questions.length, 2);
  assert.equal(jobs.reserved(), 34);
  jobs.published(event);
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
  access.router = false;
  assert.equal(record.study()?.questions.length, 2);
  access.router = true;
  const reads = f.requests.length;
  access.owner = false;
  menu.generate();
  assert.equal(f.requests.length, reads);
  access.owner = true;
  menu.generate();
  await record.settled();
  assert.equal(menu.read().state, "unchanged");
  assert.equal(jobs.reserved(), 34);
});

test("concurrent songs share a single daily ceiling even with a lost completion reply", async () => {
  const { jobs, song } = setup(34);
  const first = song("first"), second = song("second");
  let attempts = 0;
  for (const item of [first, second]) {
    item.host.complete = async () => { attempts++; throw Error("reply lost"); };
    jobs.published(item.event);
  }
  await Promise.all([first.record.settled(), second.record.settled()]);
  assert.equal(jobs.reserved(), 34);
  assert.equal(attempts, 1);
  assert.equal(first.record.owner.read().state, "failed");
  assert.equal(second.record.owner.read().state, "failed");
  assert.equal(first.record.study(), undefined);
  for (const item of [first, second]) jobs.published(item.event);
  await Promise.all([first.record.settled(), second.record.settled()]);
  assert.equal(attempts, 1);
  assert.equal(jobs.reserved(), 34);
});

test("manual add requires an owner and a valid link, and revocation during generation stops verification", async () => {
  const { song, access } = setup();
  const { f, record, host } = song("third");
  access.owner = false;
  record.owner.generate(f.link);
  access.owner = true;
  record.owner.generate("https://other.invalid/a-lyrics");
  assert.deepEqual(f.requests, []);
  host.complete = async request => {
    access.owner = false;
    return f.host.complete(request);
  };
  record.owner.generate(f.link);
  await record.settled();
  assert.deepEqual(f.stages, ["write"]);
  assert.equal(record.study(), undefined);
});

test("late registration and delivery never reactivate an older revision even while running", async () => {
  for (const finish of [true, false]) {
    const { jobs, song, access } = setup();
    const { event, host, record, f } = song("versioned");
    access.owner = false;
    jobs.published(event);
    if (finish) await record.settled();
    assert.equal(record.owner.read().state, finish ? "added" : "running");
    const changed = { ...event, postRevision: "second" };
    const next = jobs.register(changed, { ...host, post: { ...host.post, postRevision: changed.postRevision } }, 2);
    assert.equal(jobs.register(event, host), record);
    jobs.published(event);
    await record.settled();
    assert.equal(next.owner.read().state, "idle");
    assert.equal(record.study(), undefined);
    assert.equal(jobs.reserved(), finish ? 34 : 0);
    jobs.published(changed);
    await next.settled();
    assert.equal(next.owner.read().state, "added");
    assert.equal(f.stages.filter(stage => stage === "write").length, finish ? 2 : 1);
  }
});

test("a failed refresh preserves supported questions and suppresses edited sources consistently", async () => {
  for (const fault of ["budget", "completion"]) {
    const { jobs, song, access } = setup();
    const { record, event, host, f } = song("edited");
    record.owner.generate(f.link);
    await record.settled();
    jobs.published(event);
    assert.equal(record.study()?.questions.length, 2);
    assert.equal(jobs.reserved(), 34);
    f.notes[1].annotations[0].body.plain += " Corrected.";
    if (fault === "budget") access.dailyCents = 34;
    else host.complete = async () => { throw Error("failed"); };
    record.owner.generate();
    await record.settled();
    assert.equal(record.owner.read().state, "failed");
    assert.equal(record.study(), undefined);
  }
});

test("a rate increase after registration or during the confirmation read cannot spend an earlier quote", async () => {
  for (const when of ["registered", "confirming"]) {
    const { song, jobs } = setup(34);
    const { record, event, f, host } = song("rates");
    if (when === "registered") host.inputNanoUsd *= 2;
    else {
      const original = host.provider.send;
      host.provider.send = async request => {
        if (f.requests.length === 2) host.inputNanoUsd *= 2;
        return original(request);
      };
    }
    jobs.published(event);
    await record.settled();
    assert.deepEqual(f.stages, []);
    assert.equal(jobs.reserved(), 0);
    assert.equal(record.owner.read().state, "failed");
  }
});

test("a published receipt runs independently of publisher sign-out and later connection loss leaves Study usable", async () => {
  const { jobs, song, access } = setup();
  const { f, record, event } = song("publisher");
  access.owner = false;
  f.role = "publisher";
  jobs.published(event);
  f.actor = "";
  await record.settled();
  assert.equal(record.study()?.questions.length, 2);
  assert.equal(jobs.reserved(), 34);
  access.router = false;
  assert.equal(record.study()?.questions.length, 2);
});

test("installing a newer revision aborts old reads and an unknown older revision cannot replace it", async () => {
  const { jobs, song } = setup();
  const { host, record, event } = song("retire");
  const started = Promise.withResolvers<AbortSignal>();
  host.provider.send = async request => {
    started.resolve(request.signal);
    return new Promise<Response>(() => {});
  };
  jobs.published(event);
  const signal = await started.promise;
  const revise = (revision: string, order: number) => jobs.register({ ...event, postRevision: revision },
    { ...host, post: { ...host.post, postRevision: revision } }, order);
  const newer = revise("current", 3);
  assert.equal(signal.aborted, true);
  await record.settled();
  assert.throws(() => revise("late", 2), /publication_order/);
  assert.equal(jobs.reserved(), 0);
  assert.equal(newer.owner.read().state, "idle");
});
