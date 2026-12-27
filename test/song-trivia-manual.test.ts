// Replay, closing a quote, changed authority, stale evidence and navigation
// must not dispatch another writer or restore a suppressed quiz.
import assert from "node:assert/strict";
import test from "node:test";
import { manualTrivia } from "../services/song-trivia-manual.ts";
import { triviaFixture } from "./fixtures/trivia-manual.ts";

test("only the checking owner may confirm once and only while the recording still agrees", async () => {
  const f = triviaFixture();
  const actions = manualTrivia(f.host);
  assert.equal(actions.view().quiz, undefined);
  assert.equal(f.requests.length, 0);
  f.role = "publisher";
  assert.equal(await actions.check("41"), "eligible");
  assert.equal(await actions.confirm("unknown"), "stale");
  f.role = "owner";
  const check = async () => {
    const offer = await actions.check(f.link);
    assert.equal(typeof offer, "object");
    if (typeof offer !== "object") throw Error();
    assert.deepEqual(Object.keys(offer).sort(), ["artist", "maxCents", "maxQuestions", "passages", "quoteId", "songId", "title"]);
    return offer.quoteId;
  };
  const cancelled = await check();
  actions.cancel();
  assert.equal(await actions.confirm(cancelled), "stale");
  const replaced = await check();
  const current = await check();
  assert.equal(await actions.confirm(replaced), "stale");
  f.actor = "another_session";
  assert.equal(await actions.confirm(current), "stale");
  const switched = await check();
  f.role = "publisher";
  assert.equal(await actions.confirm(switched), "stale");
  f.role = "owner";
  const changed = await check();
  f.notes[0].annotations[0].body.plain += " Changed.";
  assert.equal(await actions.confirm(changed), "stale");
  const fresh = await check();
  assert.deepEqual(f.stages, []);
  const first = actions.confirm(fresh);
  assert.equal(await actions.confirm(fresh), "stale");
  assert.equal(await first, "applied");
  assert.equal(await actions.confirm(fresh), "stale");
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
  const quiz = actions.view().quiz;
  assert.equal(quiz?.questions.length, 2);
  assert.equal(await actions.check(), "unchanged");
  assert.deepEqual(actions.view().quiz, quiz);
  const count = f.requests.length;
  await actions.hide(true);
  assert.equal(actions.view().quiz, undefined);
  assert.equal(await actions.check(), "stale");
  await actions.hide(false);
  assert.deepEqual(actions.view().quiz, quiz);
  assert.equal(f.requests.length, count);
  f.broken = true;
  assert.equal(await actions.check(), "incomplete");
  assert.deepEqual(actions.view().quiz, quiz);
  f.broken = false;
  f.notes.pop();
  await actions.check();
  assert.equal(actions.view().quiz, undefined);
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
});

test("revoking an active operation before a solver prevents further calls and publication", async () => {
  const f = triviaFixture();
  const actions = manualTrivia({
    ...f.host,
    complete: async request => {
      const answer = await f.host.complete(request);
      f.role = "publisher";
      return answer;
    },
  });
  const offer = await actions.check("41");
  assert.ok(typeof offer === "object");
  assert.equal(await actions.confirm(offer.quoteId), "stale");
  assert.deepEqual(f.stages, ["write"]);
  assert.equal(actions.view().quiz, undefined);
});

test("a failed writer consumes its offer without automatic retry or leaked provider details", async () => {
  const f = triviaFixture();
  let calls = 0;
  const actions = manualTrivia({
    ...f.host,
    complete: async () => { calls++; throw Error("private-field-marker"); },
  });
  const quote = await actions.check("41");
  assert.ok(typeof quote === "object");
  await assert.rejects(actions.confirm(quote.quoteId), { message: "trivia_completion_failed" });
  assert.equal(await actions.confirm(quote.quoteId), "stale");
  assert.equal(calls, 1);
  assert.equal(actions.view().quiz, undefined);
});

test("an empty first attempt leaves the field open and only a new explicit confirmation can retry", async () => {
  const f = triviaFixture();
  let empty = true;
  const actions = manualTrivia({ ...f.host, complete: request => empty ? Promise.resolve({ questions: [] }) : f.host.complete(request) });
  const offer = await actions.check("41");
  assert.ok(typeof offer === "object");
  assert.equal(await actions.confirm(offer.quoteId), "empty");
  assert.equal(actions.view().linked, false);
  assert.equal(await actions.confirm(offer.quoteId), "stale");
  empty = false;
  const next = await actions.check(f.link);
  assert.ok(typeof next === "object");
  assert.notEqual(next.quoteId, offer.quoteId);
  assert.deepEqual(f.stages, []);
  assert.equal(await actions.confirm(next.quoteId), "applied");
  assert.equal(actions.view().quiz?.questions.length, 2);
  f.role = "publisher";
  await assert.rejects(actions.hide(true));
  assert.equal(actions.view().hidden, false);
});

test("leaving during a read aborts the transport and prevents late effects", async () => {
  const f = triviaFixture();
  const start = Promise.withResolvers<AbortSignal>();
  const actions = manualTrivia({ ...f.host, provider: {
    send: request => { start.resolve(request.signal); return new Promise(() => {}); },
  } });
  const pending = actions.check("41");
  const signal = await start.promise;
  actions.cancel();
  assert.ok(signal.aborted);
  assert.equal(await pending, "stale");
  assert.equal(actions.view().linked, false);
  assert.deepEqual(f.stages, []);
});

test("an edited passage needs a second offer and an update preserves the other question", async () => {
  const f = triviaFixture();
  const actions = manualTrivia(f.host);
  const first = await actions.check(f.link);
  assert.ok(typeof first === "object");
  assert.equal(await actions.confirm(first.quoteId), "applied");
  const before = actions.view().quiz!;
  f.notes[1].annotations[0].body.plain += " Edited.";
  const update = await actions.check();
  assert.ok(typeof update === "object");
  assert.equal(update.maxQuestions, 1);
  assert.equal(actions.view().quiz, undefined);
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
  assert.equal(await actions.confirm(update.quoteId), "applied");
  const after = actions.view().quiz!;
  assert.deepEqual(after.questions[0], before.questions[0]);
  assert.notEqual(after.questions[1].id, before.questions[1].id);
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(f.stages, ["write", "verify", "verify", "write", "verify"]);
});

test("a mismatch suppresses an existing quiz and a successful check restores the same revision", async () => {
  const f = triviaFixture();
  let different = false;
  const actions = manualTrivia({ ...f.host, provider: {
    ...f.host.provider,
    send: request => different ? Promise.resolve(Response.json({
      meta: { status: 200 }, response: { song: { id: 41, title: "Last Train (Live)", primary_artist: { name: "Harbor Lights" } } },
    })) : f.host.provider.send(request),
  } });
  const first = await actions.check("41");
  assert.ok(typeof first === "object");
  assert.equal(await actions.confirm(first.quoteId), "applied");
  const initial = actions.view().quiz!;
  different = true;
  assert.equal(await actions.check(), "mismatch");
  assert.equal(actions.view().quiz, undefined);
  different = false;
  assert.equal(await actions.check(), "restored");
  assert.deepEqual(actions.view().quiz, initial);
  assert.deepEqual(f.stages, ["write", "verify", "verify"]);
});

test("lost access during a check or before the first completion is distinct from changed notes", async () => {
  const f = triviaFixture();
  let allowed = true, revoke = false;
  const actions = manualTrivia({ ...f.host,
    access: () => allowed ? f.host.access() : undefined,
    provider: { ...f.host.provider, send: async request => {
      const response = await f.host.provider.send(request);
      if (revoke && request.url.includes("/referents")) allowed = false;
      return response;
    } },
  });
  revoke = true;
  assert.equal(await actions.check("41"), "no-access");
  allowed = true;
  revoke = false;
  const offer = await actions.check("41");
  assert.ok(typeof offer === "object");
  revoke = true;
  assert.equal(await actions.confirm(offer.quoteId), "no-access");
  assert.equal(actions.view().allowed, false);
  assert.deepEqual(f.stages, []);
});
