// A corrupt scan must never count as an absence. A stale confirmation,
// metadata, lyrics or an untrusted provider field must never reach the writer.
import assert from "node:assert/strict";
import test from "node:test";
import { selectTrivia } from "../packages/community/song-trivia.ts";
import { checkTriviaSource, confirmTriviaSource, type TriviaProvider } from "../services/song-trivia-reader.ts";
import type { Completion } from "../services/song-trivia-generation.ts";

const link = "https://genius.com/Harbor-lights-last-train-lyrics";
const post = { reference: link, title: "Last Train", artist: "Harbor Lights", postRevision: "post-1" };
const song = { id: 41, title: post.title, primary_artist: { name: post.artist }, url: link, lyrics: "private" };
const ticket = "The expired return ticket has no cash value. Keeping it makes the move feel reversible even though the narrator will never use it.";
const radio = "The red mark on the radio dial is not a storm warning. It marks a shared emergency frequency for two friends if the phones stop working.";
function passage(id: number, text = ticket) {
  return {
    id, type: "lyric", song_id: 41, annotatable: { id: 41 }, fragment: "private", classification: "artist",
    annotations: [{
      id: 1000 + id, verified: id === 1, state: "accepted", votes_total: id === 1 ? 0 : 3,
      hidden: false, deleted: false, body: { plain: text, dom: "private" }, authors: ["private"], url: "private",
    }],
  };
}
const page = (referents: unknown[], next_page: unknown = null) => ({ referents, next_page });
const pair = () => [passage(1), passage(2, radio)];
const reply = (response: object) => Response.json({ meta: { status: 200 }, response });

function simulation(read = (_page: number): object => page(pair()), metadata: unknown = song) {
  const requests: string[] = [];
  const provider: TriviaProvider = {
    identify: async input => input === link ? 41 : null,
    send: async request => {
      requests.push(request.url);
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.has("authorization"), false);
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.genius.com");
      assert.equal(url.searchParams.get("text_format"), "plain");
      if (url.pathname === "/songs/41") return reply({ song: metadata });
      assert.equal(url.pathname, "/referents");
      assert.equal(url.searchParams.get("song_id"), "41");
      assert.equal(url.searchParams.get("per_page"), "50");
      return reply(read(Number(url.searchParams.get("page"))));
    },
  };
  return { provider, requests };
}

test("recording failures stop before passages and do not invent an absence or a mismatch", async () => {
  const { requests, provider } = simulation();
  assert.equal((await checkTriviaSource({ ...post, reference: "00" }, 1, provider)).kind, "invalid");
  assert.equal((await checkTriviaSource(post, 1, { send: provider.send })).kind, "needs_id");
  assert.deepEqual(requests, []);
  for (const metadata of [null, {}, { ...song, title: 3 }, { ...song, url: null }, { ...song, primary_artist: {} }]) {
    const f = simulation(undefined, metadata);
    assert.equal((await checkTriviaSource(post, 1, f.provider)).kind, "unavailable");
    assert.equal(f.requests.length, 1);
  }
  const wrong = simulation(undefined, { ...song, title: "Last Train (Live)" });
  assert.equal((await checkTriviaSource(post, 1, wrong.provider)).kind, "mismatch");
  assert.equal(wrong.requests.length, 1);
});

test("only screened, distinct passages count and a verified badge alone never earns the artist exception", async () => {
  const one = passage(1);
  const second = passage(2, radio);
  for (const extra of [
    { ...second, type: "description" }, ...[
      { hidden: true }, { deleted: true }, { state: "rejected", verified: true },
      { state: "unreviewed" }, { votes_total: 0 }, { votes_total: -1, verified: true },
    ].map(fields => ({ ...second, annotations: [{ ...second.annotations[0], ...fields }] })),
  ]) {
    const result = await checkTriviaSource(post, 1, simulation(() => page([one, extra])).provider);
    assert.equal(result.kind, "complete");
    assert.equal(result.offer, undefined);
    assert.equal(result.passages, 1);
    assert.doesNotMatch(JSON.stringify(result), /private|expired|frequency/);
  }
  const empty = await checkTriviaSource(post, 1, simulation(() => page([])).provider);
  assert.equal(empty.kind, "complete");
  assert.equal(empty.annotationCount, 0);
});

test("malformed identities, state, linkage, prose or pagination invalidate the entire check", async () => {
  const last = passage(3);
  for (const bad of [
    { ...last, id: 0 }, { ...last, song_id: 42 }, { ...last, annotatable: { id: 42 } },
    { ...last, song_id: undefined, annotatable: undefined }, { ...last, annotations: null },
    { ...last, type: "unknown" }, { ...last, annotations: [] }, ...[
      { id: 1001 }, { id: -3 }, { state: "unknown" }, { votes_total: "2" }, { body: { dom: "private" } },
      { hidden: "yes" }, { verified: 1 }, { song_id: 42 }, { referent_id: 4 },
    ].map(fields => ({ ...last, annotations: [{ ...last.annotations[0], ...fields }] })),
  ]) {
    assert.deepEqual(await checkTriviaSource(post, 1, simulation(() => page([...pair(), bad])).provider), { kind: "incomplete" });
  }
  for (const data of [{}, { referents: pair() }, page(pair(), 2), page(pair(), 3), page(pair(), "private"),
    page([...pair(), passage(1)]), page(Array.from({ length: 51 }, (_, i) => passage(i + 1)))]) {
    assert.deepEqual(await checkTriviaSource(post, 1, simulation(() => data).provider), { kind: "incomplete" });
  }
});

test("multi-page evidence must agree twice within the cap, regardless of ordinary vote changes", async () => {
  const full = (start = 1) => Array.from({ length: 50 }, (_, i) => passage(start + i));
  for (const change of ["votes", "text", "eligibility", "duplicate", "truncated", "overflow"]) {
    let pass = 0;
    const f = simulation(n => {
      if (change === "overflow") return page(full((n - 1) * 50 + 1), n + 1);
      if (n === 1) { pass++; return page(full(), 2); }
      const last = passage(change === "duplicate" ? 1 : 51, radio);
      if (pass === 2) {
        if (change === "truncated") return page([]);
        if (change === "text") last.annotations[0].body.plain += " Changed.";
        last.annotations[0].votes_total = change === "eligibility" ? 0 : 4;
      }
      return page([last]);
    });
    const result = await checkTriviaSource(post, 1, f.provider);
    if (change === "votes") {
      assert.equal(result.kind, "complete");
      assert.equal(result.offer?.maxQuestions, 2);
      assert.equal(result.offer?.maxCalls, 3);
      assert.equal(f.requests.length, 5);
    } else assert.deepEqual(result, { kind: "incomplete" });
    if (change === "overflow") assert.equal(f.requests.length, 4);
  }
});

test("redirects, declined access, corrupt replies, oversized and stalled bodies never yield partial evidence", async () => {
  for (const [response, kind] of [
    [new Response("private", { status: 403 }), "declined"],
    [Response.json({ meta: { status: 401 } }), "declined"],
    [Response.redirect("https://example.invalid"), "incomplete"],
    [new Response("private"), "incomplete"],
    [reply({ ...page(pair()), padding: "x".repeat(2_000_000) }), "incomplete"],
    [new Response(new ReadableStream()), "incomplete"],
  ] as const) {
    const f = simulation();
    const provider = { ...f.provider, send: async (request: Request) =>
      request.url.includes("/referents") ? response : f.provider.send(request) };
    const result = await checkTriviaSource(post, 1, { ...provider, timeoutMs: 100 });
    assert.deepEqual(result, { kind });
  }
});

const questions = [
  { id: 1001, idea: "Reversible move", question: "In the annotation, why keep the expired ticket?",
    choices: ["To imagine going back", "To claim a late refund", "To recall a first trip", "To prove a past journey"],
    answer: "A", evidence: "makes the move feel reversible" },
  { id: 1002, idea: "Radio meeting point", question: "What does the annotation say the red mark on the dial identifies?",
    choices: ["A severe weather alert", "A backup meeting point", "A local music broadcast", "A nightly news bulletin"],
    answer: "B", evidence: "a shared emergency frequency" },
];

test("check, confirm, listen and recheck use one recording, revalidate changes and preserve missing slots", async () => {
  const stages: string[] = [];
  const complete: Completion = async request => {
    stages.push(request.stage);
    assert.doesNotMatch(JSON.stringify(request), /private|Last Train|Harbor Lights|genius\.com/);
    const data = JSON.parse(request.messages[1].content);
    if (request.stage === "write") {
      assert.deepEqual(data.notes, [{ id: 1001, text: ticket }, { id: 1002, text: radio }]);
      return { questions };
    }
    const q = questions[data.note === ticket ? 0 : 1];
    return { answer: "ABCD"[data.choices.indexOf(q.choices[q.answer === "A" ? 0 : 1])],
      evidence: q.evidence, reason: "ok", explanation: "The detail points to a way to stay connected." };
  };
  const f = simulation();
  const plan = await checkTriviaSource(post, 1, f.provider);
  assert.equal(plan.kind, "complete");
  assert.equal(f.requests.length, 2);
  assert.ok(plan.offer);
  assert.doesNotMatch(JSON.stringify(plan), /private|expired|frequency/);
  const edited = simulation(() => page([passage(1, ticket + " Edited."), passage(2, radio)]));
  const stale = await confirmTriviaSource(post, 2, edited.provider, plan.next, plan.offer, complete);
  assert.equal(stale.kind, "stale");
  assert.deepEqual(stages, []);
  const result = await confirmTriviaSource(post, 3, f.provider, plan.next, plan.offer, complete);
  assert.equal(result.kind, "applied");
  assert.deepEqual(stages, ["write", "verify", "verify"]);
  assert.equal(f.requests.length, 4);
  assert.ok(result.quiz);
  assert.equal(selectTrivia(result.quiz, [], ["en"]).questions.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /private|frequency|makes the move feel reversible/);
  const saved = { ...post, reference: "41" };
  const missing = await checkTriviaSource(saved, 4, simulation(() => page([passage(1)])).provider, result.next);
  assert.equal(missing.kind, "complete");
  assert.equal(missing.quiz, undefined);
  assert.equal(missing.openSlots, 3);
  assert.deepEqual(missing.next.absent, [result.next.items[1].id]);
  const removed = passage(2, radio);
  removed.annotations[0].hidden = true;
  const hidden = await checkTriviaSource(saved, 5, simulation(() => page([passage(1), removed])).provider, result.next);
  assert.equal(hidden.kind, "complete");
  assert.equal(hidden.openSlots, 4);
  assert.deepEqual(hidden.removed, [result.next.items[1].id]);
  assert.deepEqual(stages, ["write", "verify", "verify"]);
});
