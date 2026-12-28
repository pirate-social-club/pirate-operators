import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { recoverMessageAddress } from "viem";
import { hashJson } from "../packages/community/common.ts";
import { publicTrivia } from "../services/community-trivia-public.ts";
import type { AcceptedOrder } from "../services/trivia-publication-order.ts";
import { privateFixture } from "./fixtures/trivia-private-host.ts";

const post = hashJson("post"), minute = 60_000, day = 86_400_000;
const id = () => randomBytes(16).toString("hex");
const songs = "/api/trivia/songs/";

async function server(t: TestContext) {
  const x = await privateFixture(t);
  async function call(path: string, body?: object, extra = {}) {
    const { origin } = x.installation;
    const response = await x.host().handle(new Request(origin + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { origin, "content-type": "application/json", "x-fixture-action": "yes", "x-fixture-principal": "operator", ...extra },
    }));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.doesNotMatch(text, /simulated-input|private-field-marker|genius\.com|operator|successor|controller/);
    return { status: response.status, ...JSON.parse(text) };
  }
  const read = (extra = {}) => call(songs + post, undefined, extra);
  async function press(request = id(), extra = {}) {
    const { revision, linked } = await read(extra);
    const body = { op: "generate", revision, request, ...(linked ? {} : { url: x.f.link }) };
    return { body, answer: await call(songs + post, body, extra) };
  }
  const restart = () => x.reopen();
  /** The ledger as a restored older copy leaves it. The witness stays. */
  async function older(copy: string) { await x.host().close(); await copyFile(copy, x.file); await x.reopen(); }
  async function keep(name: string) {
    const copy = join(x.installation.connections.root, name);
    await x.host().close();
    await copyFile(x.file, copy);
    await x.reopen();
    return copy;
  }
  return { ...x, call, read, press, restart, older, keep };
}

test("one press makes one set of questions, whatever is repeated, and the site signs what it shows", async t => {
  const x = await server(t);
  assert.deepEqual(await x.call("/api/trivia"), { status: 200, ready: true });
  assert.equal((await x.call("/api/trivia", undefined, { "x-fixture-principal": "member" })).status, 403);
  const before = await x.read();
  assert.deepEqual([before.state, before.linked], ["none", false]);
  assert.deepEqual(await x.call(songs + post + "?request=" + id()), { status: 200, revision: before.revision, state: "unconfirmed" });
  assert.equal((await x.call(songs + hashJson("unknown"))).status, 404);

  const { body, answer } = await x.press();
  assert.equal(answer.state, "running");
  assert.deepEqual(await x.call(songs + post, body), answer);
  assert.deepEqual(await x.call(songs + post, { ...body, request: id() }), { status: 409, error: "trivia_busy" });
  await x.restart();
  assert.deepEqual(await x.call(songs + post, body), answer);
  await x.host().wake();
  const done = await x.call(songs + post + "?request=" + body.request);
  assert.deepEqual([done.state, done.linked, done.added], ["done", true, 2]);
  assert.deepEqual(await x.call(songs + post, body), done);
  assert.equal(x.state.calls, 3);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });

  const signerKey = `0x${"5".repeat(64)}` as const, now = () => 1_000;
  const show = (postId: string) => publicTrivia({ communityId: x.installation.community, postId, signerKey, now,
    read: async value => (await x.host().questions(value)).json() });
  const { signature, ...shown } = await (await show(post)).json() as Record<string, any>;
  assert.equal(await recoverMessageAddress({ message: hashJson(shown), signature }), shown.signer);
  assert.equal(shown.questions.length, 2);
  assert.deepEqual(Object.keys(shown.questions[0]).sort(), ["correctOptionId", "id", "options", "prompt"]);
  assert.equal((await show(hashJson("second"))).status, 204);
  x.state.visible = false;
  assert.equal((await show(post)).status, 204);
  x.state.visible = true;

  x.state.ordinal++; // The owner edits the song.
  assert.deepEqual(await x.call(songs + post, { ...body, request: id() }), { status: 409, error: "trivia_song_changed" });
});

test("the form's link waits for its song, belongs to one owner and ends with a restart", async t => {
  const x = await server(t);
  const { publication } = x.installation;
  let published = false;
  x.installation.publication = (...args) => published ? publication(...args) : undefined;
  x.installation.submission = (value, account) => value === "submission" && account === "operator" ? post : undefined;
  const keep = () => x.call("/api/trivia/links", { submission: "submission", url: x.f.link });
  assert.equal((await x.call("/api/trivia/links", { submission: "another", url: x.f.link })).status, 404);
  assert.equal((await x.call("/api/trivia/links", { submission: "submission", url: "https://example.com/a-lyrics" })).status, 400);
  assert.deepEqual(await keep(), { status: 200, state: "kept" });
  await x.restart();
  published = true;
  await x.host().wake();
  assert.equal((await x.read()).state, "none");

  published = false;
  assert.equal((await keep()).state, "kept");
  assert.equal((await keep()).state, "kept");
  await x.host().wake();
  published = true;
  assert.equal((await x.read()).state, "running");
  await x.host().wake();
  assert.deepEqual(await x.read().then(row => [row.state, row.linked]), ["none", true]);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
  assert.equal((await keep()).status, 409);
});

test("a link from before a transfer starts nothing", async t => {
  const x = await server(t);
  x.installation.submission = () => post;
  await x.call("/api/trivia/links", { submission: "submission", url: x.f.link });
  x.transfer("operator");
  await x.host().wake();
  assert.equal((await x.read()).state, "none");
  assert.equal(x.state.calls, 0);
});

test("an unanswered call is settled later, never repeated, and stays in that day's limit", async t => {
  const x = await server(t);
  let total: number | null = 5_000_000;
  x.installation.usage = async () => total;
  x.state.fail = true;
  const { body } = await x.press();
  await x.host().wake();
  assert.equal((await x.read()).state, "uncertain");
  x.state.fail = false;
  await x.restart();
  await x.host().wake();
  assert.equal((await x.call(songs + post, { ...body, request: id() })).error, "trivia_busy");

  total = null; // The provider does not answer, so ten minutes decide nothing.
  x.state.now += 11 * minute;
  await x.host().wake();
  assert.equal((await x.read()).state, "uncertain");
  total = 5_000_000;
  await x.host().wake();
  assert.equal((await x.call(songs + post + "?request=" + body.request)).state, "lost");
  assert.equal((await x.call(songs + post, body)).state, "lost");
  assert.equal((await x.read()).state, "none");
  assert.equal(x.state.calls, 1);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });

  // 100 cents a day: 34 are gone, two more songs would need 68.
  assert.equal((await x.press()).answer.state, "running");
  await x.host().wake();
  assert.equal(x.state.calls, 4);
  assert.deepEqual(x.ledger(), { jobs: 2, cents: 68 });
});

for (const from of ["before the press", "before the call"] as const)
  test("a ledger restored from " + from + " pays for nothing twice and keeps the day's limit", async t => {
    const x = await server(t);
    x.installation.usage = async () => 0;
    x.state.credit = 60;
    const early = await x.keep("early.db");
    const { body } = await x.press();
    const queued = await x.keep("queued.db");
    await x.host().wake();
    assert.equal((await x.call(songs + post, body)).state, "done");
    assert.equal(x.state.calls, 3);

    await x.older(from === "before the press" ? early : queued);
    await x.host().wake();
    assert.equal((await x.call(songs + post, body)).state, "lost");
    assert.equal(x.state.calls, 3);
    // A new press is the owner's own decision. The witness still counts the day.
    const { answer } = await x.press();
    assert.equal(answer.state, "running");
    await x.host().wake();
    assert.equal(x.state.calls, 3);
    assert.equal((await x.call(songs + post + "?request=" + answer.request)).state, "failed");
    x.state.now += day;
    x.state.expires += day;
    assert.equal((await x.press()).answer.state, "running");
    await x.host().wake();
    assert.equal(x.state.calls, 6);
  });

test("a call that was open when the older ledger came back holds its song until it is settled", async t => {
  const x = await server(t);
  x.installation.usage = async () => 0;
  const early = await x.keep("early.db");
  x.state.fail = true;
  await x.press();
  await x.host().wake();
  await x.older(early);
  await x.host().wake();
  assert.equal((await x.read()).state, "held");
  assert.equal((await x.press()).answer.error, "trivia_busy");
  x.state.now += 11 * minute;
  await x.host().wake();
  assert.equal((await x.read()).state, "none");
  assert.equal(x.state.calls, 1);
});

test("waiting work from an old copy of the whole folder ends without a call", async t => {
  const x = await server(t);
  const { body } = await x.press();
  x.state.now += 120 * minute;
  x.state.expires += 120 * minute;
  await x.restart();
  await x.host().wake();
  assert.equal((await x.call(songs + post, body)).state, "failed");
  assert.equal(x.state.calls, 0);
});

test("nothing is sent before the witness has it, and a ledger without its witness does not open", async t => {
  const x = await server(t);
  let reads = 0;
  x.installation.usage = async () => { reads++; x.state.held = false; return 0; };
  await x.press();
  await assert.rejects(x.host().wake());
  assert.deepEqual([x.state.calls, reads], [0, 1]);
  x.state.held = true;
  await x.host().close();
  await rm(join(x.installation.connections.root, "community-trivia", "witness.json"));
  await assert.rejects(x.reopen(), { message: "trivia_corrupt" });
});

test("a key replaced just before the call ends the job without one, and the song is free again", async t => {
  const x = await server(t);
  const { simulation } = x.installation, { send } = simulation.provider;
  let sends = 0;
  x.installation.usage = async () => 0;
  simulation.provider.send = async request => {
    if (++sends === 1) await x.save("genius");
    return send(request);
  };
  await x.press();
  await x.host().wake();
  await x.host().wake();
  assert.equal(x.state.calls, 0);
  assert.equal((await x.read()).state, "none");
  assert.equal((await x.press()).answer.state, "running");
  await x.host().wake();
  assert.equal(x.state.calls, 3);
});

test("a controller revision that was seen once is never undercut, not even after a restart", async t => {
  const x = await server(t);
  x.state.controllerRevision = 5n;
  assert.deepEqual(await x.call("/api/trivia"), { status: 200, ready: false });
  await x.save("openrouter");
  await x.save("genius");
  assert.equal((await x.call("/api/trivia")).ready, true);
  for (const again of [false, true]) {
    if (again) await x.restart();
    x.state.controllerRevision = 1n;
    assert.equal((await x.call("/api/trivia")).status, 403);
    assert.equal((await x.connect("genius")).status, 403);
    x.state.controllerRevision = 5n;
    assert.equal((await x.call("/api/trivia")).ready, true);
  }
});

test("the site's database may run ahead of the witness, but one that fell behind is refused", async t => {
  const x = await server(t);
  const events = [id(), id(), id()];
  let changes: AcceptedOrder["changes"] = [];
  const at = (list: string[], withdrawn = false) => {
    changes = list.map((eventId, i) => ({ eventId, title: "Song", artist: "Artist", withdrawn: withdrawn && i === list.length - 1 }));
    x.state.ordinal = list.length;
  };
  x.installation.order = () => ({ configurationRevision: 1, submission: "s", inputHash: "h", transaction: "t", blockHash: "b", blockNumber: "1", changes });
  const status = async () => (await x.read()).status;
  at(events.slice(0, 1));
  assert.equal(await status(), 200);
  // A stop between the two writes: the site has two more changes than the witness.
  await x.host().close();
  at(events);
  await x.reopen();
  assert.equal(await status(), 200);
  await x.restart();
  at(events.slice(0, 2)); // An older database came back.
  assert.equal(await status(), 404);
  const another = [...events.slice(0, 2), id()];
  at(another); // As long as before, but another change.
  assert.equal(await status(), 404);
  at([...another, id()]); // Edited again by the owner.
  assert.equal(await status(), 200);
  at([...another, id(), id()], true);
  await status();
  at([...another, id(), id(), id()]); // A withdrawal is final.
  assert.equal(await status(), 404);
});
