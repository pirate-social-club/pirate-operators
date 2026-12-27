// Replay, closing a quote, changed authority, stale evidence and navigation
// must not dispatch another writer or restore a suppressed quiz.
import assert from "node:assert/strict";
import test from "node:test";
import { manualTrivia } from "../services/song-trivia-manual.ts";
import { validTrivia } from "../packages/community/song-trivia.ts";
import { passage, triviaFixture } from "./fixtures/trivia-manual.ts";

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

function extendedFixture() {
  const f = triviaFixture();
  function notes(count: number) {
    return Array.from({ length: count }, (_, i) => passage(i + 2,
      "During take " + (i + 2) + " the percussionist struck a hollow tube as a cue for a group of dancers waiting behind the stage curtain."));
  }
  f.notes = notes(9);
  const sent: number[] = [];
  const host: typeof f.host = { ...f.host, dailyCents: 400, complete: async request => {
    const data = JSON.parse(request.messages[1].content);
    f.stages.push(request.stage);
    if (request.stage === "write") {
      assert.ok(Buffer.byteLength(request.messages[1].content) <= 6000);
      assert.equal(data.limit, data.notes.length);
      const questions = data.notes.map(({ id }: { id: number }) => {
        sent.push(id);
        return { id, idea: "Cue " + id, question: "What was the signal for take " + (id - 1000) + "?",
          choices: ["Dancer entrance " + id, "Bass section entry", "Lead section entry", "Drum section entry"],
          answer: "A", evidence: "hollow tube as a cue" };
      });
      return { questions: [...questions, questions[0]] };
    }
    const correct = data.choices.findIndex((choice: string) => choice.startsWith("Dancer"));
    return { answer: "ABCD"[correct], reason: "ok", evidence: "hollow tube as a cue",
      explanation: "The performers could hear when to step into view." };
  } };
  return { f, host, notes, sent };
}

test("eligible passages set the English question count on creation and refresh across bounded requests", async () => {
  const { f, host, notes, sent } = extendedFixture();
  const service = manualTrivia(host);
  const first = await service.check("41");
  assert.ok(typeof first === "object");
  assert.equal(first.maxQuestions, 9);
  assert.equal(first.maxCents, 131);
  assert.ok(first.maxCents > 100);
  assert.equal(await service.confirm(first.quoteId), "applied");
  assert.equal(f.stages.length, 11);
  const original = service.view().quiz!;
  assert.ok(validTrivia(original));
  assert.equal(original.questions.length, 9);
  assert.equal(original.language, "en");
  assert.equal(validTrivia({ ...original, questions: [...original.questions, original.questions[8]] }), false);
  f.notes = notes(16);
  f.notes.push(passage(25, f.notes[0].annotations[0].body.plain));
  const update = await service.check();
  assert.ok(typeof update === "object");
  assert.equal(update.maxQuestions, 7);
  assert.equal(update.maxCents, 97);
  assert.equal(await service.confirm(update.quoteId), "applied");
  const revised = service.view().quiz!;
  assert.ok(validTrivia(revised));
  assert.equal(revised.questions.length, 16);
  assert.deepEqual(revised.questions.slice(0, 9), original.questions);
  assert.equal(await service.check(), "unchanged");
  assert.equal(sent.length, 16);
  assert.equal(new Set(sent).size, 16);
  assert.equal(f.stages.length, 19);
});

test("a changed budget stops dispatch and a failed second writer retains the previous set and reservation", async () => {
  const { f, host, notes } = extendedFixture();
  host.dailyCents = 100;
  const service = manualTrivia(host);
  assert.equal(await service.check("41"), "daily-limit");
  host.dailyCents = 400;
  const quote = await service.check("41");
  assert.ok(typeof quote === "object");
  host.dailyCents = quote.maxCents - 1;
  assert.equal(await service.confirm(quote.quoteId), "stale");
  assert.deepEqual(f.stages, []);
  host.dailyCents = quote.maxCents * 2;
  const next = await service.check("41");
  assert.ok(typeof next === "object");
  assert.equal(await service.confirm(next.quoteId), "applied");
  const prior = service.view().quiz;
  f.notes = notes(18);
  const refresh = await service.check();
  assert.ok(typeof refresh === "object");
  const complete = host.complete;
  let writers = 0;
  host.complete = async request => {
    if (request.stage === "write" && ++writers === 2) throw Error("interrupted");
    return complete(request);
  };
  await assert.rejects(service.confirm(refresh.quoteId), /trivia_completion_failed/);
  assert.equal(await service.confirm(refresh.quoteId), "stale");
  assert.deepEqual(service.view().quiz, prior);
  assert.equal(await service.check(), "daily-limit");
  assert.equal(writers, 2);
});

test("a malformed writer group stays eligible only on a fresh check", async () => {
  const { f, host } = extendedFixture();
  const complete = host.complete;
  let groups = 0;
  host.complete = async request => request.stage === "write" && ++groups === 2 ? null : complete(request);
  const service = manualTrivia(host);
  const first = await service.check("41");
  assert.ok(typeof first === "object");
  assert.equal(await service.confirm(first.quoteId), "applied");
  assert.equal(service.view().quiz?.questions.length, 8);
  assert.equal(await service.confirm(first.quoteId), "stale");
  assert.equal(groups, 2);
  const retry = await service.check();
  assert.ok(typeof retry === "object");
  assert.equal(retry.maxQuestions, 1);
  assert.equal(await service.confirm(retry.quoteId), "applied");
  assert.equal(service.view().quiz?.questions.length, 9);
  assert.equal(f.stages.filter(stage => stage === "verify").length, 9);
});

test("a rate change during the confirmation read expires the offer without charging", async () => {
  const f = triviaFixture();
  const send = f.host.provider.send;
  let change = false;
  f.host.provider.send = async request => {
    if (change) f.host.inputNanoUsd = 10000;
    return send(request);
  };
  const budget = { reserved: 0 };
  const service = manualTrivia(f.host, budget);
  const offer = await service.check("41");
  assert.ok(typeof offer === "object");
  change = true;
  assert.equal(await service.confirm(offer.quoteId), "stale");
  assert.deepEqual(f.stages, []);
  assert.equal(budget.reserved, 0);
});
