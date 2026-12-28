import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openPrivateTrivia } from "../deploy/linux/trivia-private.ts";
import { privateFixture } from "./fixtures/trivia-private-host.ts";

test("absent installation leaves the dispatcher empty and the host owns only one startup", async t => {
  assert.equal(await openPrivateTrivia(), undefined);
  const x = await privateFixture(t, false);
  await assert.rejects(openPrivateTrivia(x.installation));
  const { revision } = await x.request();
  for (const kind of ["genius", "openrouter"] as const) {
    assert.notEqual((await x.request({ op: "prepare", revision, url: x.f.link })).status, 200);
    await x.save(kind);
  }
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
  await x.prepare();
  assert.equal(x.f.requests.length, 0);
});

test("readback and changes require authenticated owner, exact origin and trusted current publication", async t => {
  const x = await privateFixture(t);
  const { revision } = await x.request();
  const body = { op: "prepare", revision, url: x.f.link };
  for (const extra of [{ "sec-fetch-site": "" }, { origin: "https://other.invalid" }, { "x-fixture-principal": "poster" }, { "x-fixture-action": "" }])
    assert.equal((await x.request(body, "post", extra)).status, 403);
  for (const extra of [{ price: 1 }, { key: "value" }, { approved: true }, { author: "poster" }, { revision: "0".repeat(64) }])
    assert.notEqual((await x.request({ ...body, ...extra })).status, 200);
  assert.equal((await x.request(undefined, "unknown")).status, 403);
  x.state.proof = false;
  assert.equal((await x.request()).status, 403);
  x.state.proof = true;
  x.state.invalidHash = true;
  assert.equal((await x.request()).status, 403);
  x.state.invalidHash = false;
  x.state.emptyTransaction = true;
  assert.equal((await x.request()).status, 403);
  x.state.emptyTransaction = false;
  x.state.ordinal = 0;
  assert.equal((await x.request(body)).status, 403);
  x.state.ordinal = 1;
  x.state.visible = false;
  assert.equal((await x.request()).status, 403);
  x.state.visible = true;
  x.state.quarantined = true;
  assert.equal((await x.request()).status, 403);
  x.state.quarantined = false;
  x.state.active = false;
  assert.equal((await x.request()).status, 403);
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
});

test("a lost prepare reply is discoverable, and abandonment wins against a late admit", async t => {
  const x = await privateFixture(t);
  const { revision } = await x.request();
  await x.request({ op: "prepare", revision, url: x.f.link });
  await x.reopen();
  const { state, request } = await x.request();
  assert.equal(state, "prepared");
  assert.ok(request);
  const read = { op: "receipt", request, revision };
  const unknown = { ...read, request: "1".repeat(32) };
  assert.equal((await x.request(unknown)).state, "unconfirmed");
  assert.equal((await x.request({ ...unknown, op: "abandon" })).state, "unconfirmed");
  assert.equal((await x.request(read)).state, "prepared");
  assert.notEqual((await x.request({ op: "prepare", revision, url: x.f.link })).status, 200);
  x.state.custody = false;
  assert.equal((await x.request({ ...read, op: "abandon" })).state, "abandoned");
  x.state.custody = true;
  await x.reopen();
  assert.equal((await x.request({ ...read, op: "admit", url: x.f.link })).state, "abandoned");
  await x.host().wake();
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
  assert.equal(x.f.requests.length, 0);
});

test("admission wins, and a second context discovers the exact lost receipt without a second reservation", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  const { revision, request } = action;
  const admit = { op: "admit", ...action };
  await x.request(admit);
  await x.reopen();
  const second = await x.request();
  assert.equal(second.request, request);
  assert.equal(second.state, "running");
  assert.equal((await x.request({ op: "abandon", request, revision })).state, "running");
  x.state.custody = false;
  assert.equal((await x.request(admit)).state, "running");
  x.state.custody = true;
  assert.notEqual((await x.request({ ...admit, url: "https://genius.com/songs/42" })).status, 200);
  assert.equal(x.f.requests.length, 0);
  await Promise.all([x.host().wake(), x.host().wake()]);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
  assert.equal(x.state.calls, 3);
  const read = { op: "receipt", revision, request };
  assert.equal((await x.request(read)).state, "done");
  const refresh = await x.prepare("post", true);
  assert.equal((await x.request(read)).state, "done");
  assert.equal((await x.request({ op: "admit", ...refresh })).state, "running");
  await x.host().wake();
  assert.equal((await x.request({ op: "receipt", ...refresh })).state, "done");
  assert.deepEqual(x.ledger(), { jobs: 2, cents: 34 });
});

test("dispatch uncertainty survives reopening and cannot be abandoned or retried by either owner", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  const { revision, request } = action;
  await x.request({ op: "admit", ...action });
  x.state.fail = true;
  await x.host().wake();
  await x.reopen();
  x.state.fail = false;
  assert.equal((await x.request({ op: "abandon", revision, request })).state, "uncertain");
  assert.equal((await x.request({ op: "admit", ...action })).state, "uncertain");
  assert.notEqual((await x.request({ op: "prepare", revision, url: x.f.link })).status, 200);
  x.state.owner = "new-controller";
  assert.equal((await x.request()).status, 403);
  const other = { "x-fixture-principal": x.state.owner };
  const hold = await x.request(undefined, "post", other);
  assert.equal(hold.state, "held");
  assert.equal(hold.request, undefined);
  assert.notEqual((await x.request({ op: "prepare", revision, url: x.f.link }, "post", other)).status, 200);
  await x.host().wake();
  assert.equal(x.state.calls, 1);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
});

test("a changed generation or server quote cannot silently admit a prepared request", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  const admit = { op: "admit", ...action };
  x.state.input++;
  assert.notEqual((await x.request(admit)).status, 200);
  x.state.input--;
  await x.save("genius");
  assert.notEqual((await x.request(admit)).status, 200);
  assert.equal((await x.request()).state, "prepared");
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
});

for (const fault of ["owner", "edit", "withdraw", "credit", "rate", "expired", "model", "custody", "generation", "ceiling"] as const)
  test("wake checks " + fault + " again before dispatch", async t => {
    const x = await privateFixture(t);
    const action = await x.prepare();
    await x.request({ op: "admit", ...action });
    switch (fault) {
      case "ceiling": x.state.priorDay = true; break;
      case "owner": x.state.owner = "new-controller"; break;
      case "edit": x.state.ordinal += 2; break; // Rename and revert.
      case "withdraw": x.state.visible = false; break;
      case "credit": x.state.credit = 1; break;
      case "rate": x.state.input++; break;
      case "expired": x.state.now += 3_600_000; break;
      case "model": x.state.verified = false; break;
      case "custody": x.state.custody = false; break;
      case "generation": await x.save("openrouter"); break;
    }
    await x.host().wake();
    assert.equal(x.state.calls, 0);
    assert.deepEqual(x.ledger(), { jobs: 1, cents: 0 });
    if (fault === "edit") assert.notEqual((await x.request()).revision, action.revision);
    if (fault !== "owner" && fault !== "withdraw" && fault !== "edit")
      assert.equal((await x.request({ op: "receipt", revision: action.revision, request: action.request })).state, "failed");
  });

test("one daily allowance covers all posts, even when wakes overlap", async t => {
  const x = await privateFixture(t);
  for (const id of ["post", "second", "third"]) {
    const action = await x.prepare(id);
    assert.equal((await x.request({ op: "admit", ...action }, id)).state, "running");
  }
  await Promise.all([x.host().wake(), x.host().wake()]);
  assert.deepEqual(x.ledger(), { jobs: 3, cents: 68 });
  assert.equal(x.state.calls, 6);
});

test("only a current owner can release a prior unadmitted hold, with its exact opaque handle", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  x.state.owner = "new-controller";
  const other = { "x-fixture-principal": x.state.owner };
  const { hold, revision, state, request } = await x.request(undefined, "post", other);
  assert.equal(state, "held");
  assert.ok(hold && hold !== action.request);
  assert.equal(request, undefined);
  const abandon = { op: "release", hold, revision };
  assert.equal((await x.request(abandon)).status, 403);
  assert.equal((await x.request(abandon, "post", other)).state, "abandoned");
  x.state.owner = "operator";
  await x.prepare();
  x.state.owner = "new-controller";
  assert.notEqual((await x.request(abandon, "post", other)).state, "abandoned");
  assert.equal((await x.request(undefined, "post", other)).state, "held");
});

test("a commit during a writer call fences all further work and retains the debit", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  await x.request({ op: "admit", ...action });
  const complete = x.installation.simulation.complete;
  x.installation.simulation.complete = async request => {
    const result = await complete(request);
    if (request.stage === "write") await x.save("genius");
    return result;
  };
  await x.host().wake();
  assert.equal((await x.request()).state, "uncertain");
  assert.equal(x.state.calls, 1);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
});

for (const change of ["quote", "expired", "edit", "day"] as const)
  test("dispatch and finish fences after a change to " + change, async t => {
    const x = await privateFixture(t);
    x.state.credit = 34;
    const action = await x.prepare();
    await x.request({ op: "admit", ...action });
    const complete = x.installation.simulation.complete;
    x.installation.simulation.complete = async request => {
      const result = await complete(request);
      if (x.state.calls === 1 && change === "expired") x.state.now = x.state.expires;
      if (x.state.calls === 1 && change === "quote") {
        x.state.now = x.state.expires;
        x.state.expires += 5_000;
      }
      if (x.state.calls === 3 && change === "edit") x.state.ordinal++;
      if (x.state.calls === 3 && change === "day") x.state.now += 86_400_000;
      return result;
    };
    await x.host().wake();
    assert.equal(x.state.calls, change === "expired" ? 1 : 3);
    assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
    if (change === "edit") assert.notEqual((await x.request()).revision, action.revision);
    else assert.equal((await x.request({ op: "receipt", revision: action.revision, request: action.request })).state,
      change === "expired" ? "uncertain" : "done");
  });

test("startup failure releases the coordinator slot without replacing the installation lease", async t => {
  const x = await privateFixture(t);
  await x.host().close();
  const broken = { ...x.installation, connections: { ...x.installation.connections, keyGeneration: 0 } };
  await assert.rejects(openPrivateTrivia(broken));
  await x.reopen();
  assert.equal((await x.request()).state, "none");
});

test("a settings read spanning a replacement cannot authorize admission", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  x.pauseRead(async () => { paused.resolve(); await resume.promise; });
  const response = x.request({ op: "admit", ...action });
  try {
    await paused.promise;
    await x.save("genius");
  } finally { resume.resolve(); }
  assert.notEqual((await response).status, 200);
  assert.equal((await x.request()).state, "prepared");
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
});

test("a wake during a pending completion does not lose a later admission", { timeout: 30_000 }, async t => {
  const x = await privateFixture(t);
  const complete = x.installation.simulation.complete;
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  x.installation.simulation.complete = async request => {
    waiting.resolve();
    await release.promise;
    return complete(request);
  };
  const first = await x.prepare();
  await x.request({ op: "admit", ...first });
  const running = x.host().wake();
  let second: Promise<unknown>;
  try {
    await waiting.promise;
    const next = await x.prepare("second");
    assert.equal((await x.request({ op: "admit", ...next }, "second")).state, "running");
    second = x.host().wake();
  } finally { release.resolve(); }
  assert.deepEqual(await running, { more: true });
  assert.deepEqual(await second, { more: false });
  assert.equal(x.state.calls, 6);
  assert.deepEqual(x.ledger(), { jobs: 2, cents: 68 });
});

test("a lost lease cannot release an intent, admit it, or even claim queued work", async t => {
  const x = await privateFixture(t);
  const action = await x.prepare();
  const { request, revision } = action;
  x.state.held = false;
  await x.request({ op: "abandon", request, revision });
  await x.request({ op: "admit", ...action });
  x.state.held = true;
  assert.equal((await x.request()).state, "prepared");
  await x.request({ op: "admit", ...action });
  x.state.held = false;
  await assert.rejects(x.host().wake());
  assert.equal(x.phase(), "queued");
  assert.equal(x.f.requests.length, 0);
  x.state.held = true;
  await x.host().wake();
  assert.equal(x.phase(), "done");
});

test("no settings access for receipt lookup, replay or abandoning a prepared intent", async t => {
  const x = await privateFixture(t);
  const one = await x.prepare();
  const other = await x.prepare("second");
  const admit = { op: "admit", ...one };
  await x.request(admit);
  const disconnect = { op: "disconnect", page: "d".repeat(32), generation: 1, requestId: "c".repeat(32) };
  assert.equal((await x.connect("genius", disconnect)).state, "connection-saved");
  x.state.channel = false;
  const reads = x.state.reads;
  assert.equal((await x.request({ op: "receipt", request: one.request, revision: one.revision })).state, "running");
  assert.equal((await x.request(admit)).state, "running");
  assert.equal((await x.request({ op: "abandon", request: other.request, revision: other.revision }, "second")).state, "abandoned");
  assert.equal(x.state.reads, reads);
});

for (const boundary of ["source", "writer", "finish"] as const)
  test("losing the lease at " + boundary + " leaves the committed phase for exclusive startup", async t => {
    const x = await privateFixture(t);
    const action = await x.prepare();
    await x.request({ op: "admit", ...action });
    const simulation = x.installation.simulation;
    const send = simulation.provider.send, complete = simulation.complete;
    simulation.provider.send = async request => {
      const result = await send(request);
      if (boundary === "source") x.state.held = false;
      return result;
    };
    simulation.complete = async request => {
      const result = await complete(request);
      if (x.state.calls === (boundary === "writer" ? 1 : 3)) x.state.held = false;
      return result;
    };
    await assert.rejects(x.host().wake());
    assert.equal(x.phase(), boundary === "source" ? "reading" : "dispatched");
    const before = x.state.calls;
    x.state.held = true;
    await x.reopen();
    assert.equal(x.phase(), boundary === "source" ? "queued" : "uncertain");
    if (boundary !== "source") await x.host().wake();
    assert.equal(x.state.calls, before);
    assert.equal(x.ledger().cents, boundary === "source" ? 0 : 34);
  });

test("close drains a dispatched wake without announcing a finished batch", { timeout: 30_000 }, async t => {
  const x = await privateFixture(t);
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  x.installation.simulation.complete = async () => {
    waiting.resolve();
    await release.promise;
    throw Error("late simulator reply");
  };
  const action = await x.prepare();
  await x.request({ op: "admit", ...action });
  const wake = assert.rejects(x.host().wake());
  await waiting.promise;
  const closed = x.host().close();
  release.resolve();
  await Promise.all([closed, wake]);
  await x.reopen();
  assert.equal(x.phase(), "uncertain");
  assert.equal(x.ledger().cents, 34);
});

test("a lost completion holds the post across a rename, a reversion and owner transfer without a new quote", async t => {
  const x = await privateFixture(t);
  const first = await x.prepare();
  await x.request({ op: "admit", ...first });
  x.state.fail = true;
  await x.host().wake();
  assert.equal(x.phase(), "uncertain");
  const reads = x.f.requests.length, title = x.state.title;
  let quotes = 0;
  const quote = x.installation.quote;
  x.installation.quote = pair => { quotes++; return quote(pair); };
  x.state.now += 86_400_000;
  x.state.expires += 86_400_000;
  await x.save("openrouter", 500);
  for (const next of ["Edited song", title]) {
    x.state.title = next;
    x.state.ordinal++;
    if (next === title) x.state.owner = "successor";
    const session = { "x-fixture-principal": x.state.owner };
    await x.reopen();
    const view = await x.request(undefined, "post", session);
    assert.equal(view.state, "held");
    assert.notEqual(view.revision, first.revision);
    assert.equal(view.request, undefined);
    assert.equal(view.hold, undefined);
    assert.equal((await x.request({ op: "release", revision: view.revision, hold: "a".repeat(64) }, "post", session)).state, "unconfirmed");
    for (const action of [{ url: x.f.link }, {}])
      assert.equal((await x.request({ op: "prepare", revision: view.revision, ...action }, "post", session)).status, 409);
    assert.equal((await x.request({ op: "admit", ...first }, "post", session)).status, 403);
    await x.host().wake();
    assert.equal(x.state.calls, 1);
    assert.equal(x.f.requests.length, reads);
    assert.equal(quotes, 0);
    assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
  }
});

test("an old prepared action requires explicit abandonment after an edit, then only fresh work can run", async t => {
  const x = await privateFixture(t);
  const old = await x.prepare();
  x.state.ordinal++;
  await x.reopen();
  const { state, revision, hold } = await x.request();
  assert.equal(state, "held");
  assert.match(hold, /^[a-f0-9]{64}$/);
  assert.equal((await x.request({ op: "prepare", revision, url: x.f.link })).status, 409);
  assert.equal((await x.request({ op: "release", revision, hold: "0".repeat(64) })).state, "unconfirmed");
  assert.equal((await x.request({ op: "release", revision, hold })).state, "abandoned");
  await x.reopen();
  assert.equal((await x.request({ op: "admit", ...old })).status, 403);
  assert.deepEqual(x.ledger(), { jobs: 0, cents: 0 });
  const action = await x.prepare();
  assert.equal((await x.request({ op: "admit", ...action })).state, "running");
  assert.notEqual((await x.request({ op: "release", revision, hold })).state, "abandoned");
  await x.host().wake();
  assert.equal((await x.request({ op: "receipt", revision, request: action.request })).state, "done");
  x.state.ordinal++;
  const resolved = await x.prepare();
  assert.notEqual(resolved.revision, revision);
  assert.equal((await x.request({ op: "admit", ...resolved })).state, "running");
  await x.host().wake();
  assert.deepEqual(x.ledger(), { jobs: 2, cents: 68 });
});

test("a successor can only release an old unadmitted request and an edit retires a queued job", async t => {
  const x = await privateFixture(t);
  const old = await x.prepare();
  x.state.ordinal++;
  x.state.owner = "successor";
  const session = { "x-fixture-principal": x.state.owner };
  const view = await x.request(undefined, "post", session);
  assert.equal(view.state, "held");
  assert.equal(view.request, undefined);
  assert.equal((await x.request({ op: "receipt", revision: view.revision, request: old.request }, "post", session)).state,
    "unconfirmed");
  const release = { op: "release", revision: view.revision, hold: view.hold };
  assert.equal((await x.request(release, "post", session)).state, "abandoned");
  x.state.owner = "operator";
  const queued = await x.prepare();
  await x.request({ op: "admit", ...queued });
  x.state.ordinal++;
  const pending = await x.request();
  assert.equal(pending.state, "held");
  assert.equal(pending.hold, undefined);
  assert.equal((await x.request({ op: "prepare", revision: pending.revision, url: x.f.link })).status, 409);
  assert.equal(x.phase(), "queued");
  await x.host().wake();
  assert.equal(x.phase(), "failed");
  const fresh = await x.prepare();
  assert.equal(x.state.calls, 0);
  assert.equal(x.f.requests.length, 0);
  assert.equal((await x.request()).request, fresh.request);
  assert.equal((await x.request({ op: "admit", ...queued })).status, 403);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 0 });
});

test("a restored post cannot inspect or release an intent at a higher saved position", async t => {
  const x = await privateFixture(t);
  const old = await x.request();
  x.state.ordinal = 2;
  await x.prepare();
  x.state.owner = "successor";
  const session = { "x-fixture-principal": x.state.owner };
  const held = await x.request(undefined, "post", session);
  assert.ok(held.hold);
  await x.reopen();
  x.state.ordinal = 1;
  assert.equal((await x.request(undefined, "post", session)).status, 403);
  assert.equal((await x.request({ op: "release", revision: old.revision, hold: held.hold }, "post", session)).status, 403);
  x.state.ordinal = 2;
  x.state.title = "Different at the same position";
  assert.equal((await x.request(undefined, "post", session)).status, 403);
  x.state.title = x.f.host.post.title;
  assert.equal((await x.request(undefined, "post", session)).hold, held.hold);
});

const checked = (page: string, generation = 1) => ({ op: "check", page, generation, secret: "simulated-input" });
const expired = { status: 409, error: "trivia_check_expired" };
const services = ["genius", "openrouter"] as const;
// What a new controller sees where an earlier one had saved a key once.
const nothing = { status: 200, generation: 1, requestId: null, saved: null };

test("a checked key is not the saved one, and only the page that checked it can save it", async t => {
  const x = await privateFixture(t);
  const page = "1".repeat(32), work = await x.prepare();
  const before = await x.connect("openrouter");
  const { state, checkId } = await x.connect("openrouter", checked(page));
  assert.equal(state, "ok");
  // Neither the saved view nor work under the saved key notices the check.
  assert.deepEqual(await x.connect("openrouter"), before);
  assert.equal((await x.request({ op: "admit", ...work })).state, "running");
  await x.host().wake();
  assert.equal(x.phase(), "done");
  const save = { op: "save", generation: 1, checkId, requestId: "a".repeat(32) };
  const settings = { model: "simulator", dailyCents: 90, maxCents: 72 };
  assert.deepEqual(await x.connect("openrouter", { ...save, ...settings, page: "2".repeat(32) }), expired);
  assert.deepEqual(await x.connect("genius", { ...save, page }), expired);
  await x.reopen();
  assert.deepEqual(await x.connect("openrouter", { ...save, ...settings, page }), expired);
  assert.deepEqual(await x.connect("openrouter"), before);

  const again = { ...save, ...settings, page, checkId: (await x.connect("openrouter", checked(page))).checkId };
  await x.connect("openrouter", again); // The reply is lost with the process.
  await x.reopen();
  const { generation, requestId, saved } = await x.connect("openrouter");
  assert.deepEqual([generation, requestId, saved.dailyCents], [2, again.requestId, 90]);
  assert.deepEqual(await x.connect("openrouter", again), { status: 409, error: "trivia_generation_changed" });
  assert.equal((await x.connect("openrouter")).generation, 2);
  assert.equal((await x.connect("genius")).generation, 1);
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
});

test("connections refuse another origin, a missing write token, another account and malformed input", async t => {
  const x = await privateFixture(t);
  const before = await x.connect("genius"), page = "1".repeat(32);
  for (const extra of [{ origin: "https://other.invalid" }, { "sec-fetch-site": "cross-site" }, { "x-fixture-principal": "poster" }]) {
    assert.deepEqual(await x.connect("genius", undefined, extra), { status: 403 });
    assert.deepEqual(await x.connect("genius", checked(page), extra), { status: 403 });
  }
  assert.deepEqual(await x.connect("genius", checked(page), { "x-fixture-action": "" }), { status: 403 });
  for (const body of [checked("guess"), { ...checked(page), role: "owner" }, { op: "check", generation: 1, secret: "simulated-input" }])
    assert.deepEqual(await x.connect("genius", body), { status: 400 });
  assert.deepEqual(await x.connect("genius", { ...checked(page), secret: "two words" }), { status: 400, error: "trivia_key_invalid" });
  assert.deepEqual(await x.connect("genius", { op: "export", page, generation: 1 }), { status: 404 });
  assert.deepEqual(await x.connect("genius"), before);
});

test("control that changes hands during a check withholds the answer, even for the same account", async t => {
  const x = await privateFixture(t);
  const page = "1".repeat(32), { ending, ...before } = await x.connect("genius");
  assert.equal(ending, "nput");
  let during = async () => {};
  x.installation.connections.verifyToken = async () => { await during(); return "ok"; };
  during = async () => { assert.deepEqual(await x.connect("genius", checked(page)), { status: 409 }); };
  assert.equal((await x.connect("genius", checked(page))).state, "ok");
  during = async () => { x.state.controllerRevision++; };
  assert.deepEqual(await x.connect("genius", checked(page)), { status: 403 });
  assert.deepEqual(await x.connect("genius"), { ...before, requestId: null, saved: null });
});

test("a returned community finds its own requests again, but no key from before the transfer, saved or not", async t => {
  const x = await privateFixture(t);
  const page = "1".repeat(32);
  const { checkId } = await x.connect("genius", checked(page));
  const sent = await x.prepare("second"), waiting = await x.prepare();
  await x.request({ op: "admit", ...sent }, "second");
  x.state.fail = true;
  await x.host().wake();
  x.state.fail = false;
  const session = x.transfer("successor");
  assert.deepEqual(await x.connect("genius"), { status: 403 });
  for (const id of ["post", "second"]) {
    const view = await x.request(undefined, id, session);
    assert.equal(view.state, "held");
    assert.equal(view.request, undefined);
  }
  x.transfer("operator");
  // The same process still runs, so only the revision can tell the two apart.
  assert.deepEqual(await x.connect("genius", { op: "save", page, generation: 1, checkId, requestId: "b".repeat(32) }), expired);
  assert.deepEqual(await x.connect("genius"), nothing);
  await x.reopen();
  const { request, revision } = sent;
  assert.deepEqual(await x.request({ op: "receipt", request, revision }, "second"), { status: 200, revision, request, state: "uncertain" });
  assert.equal((await x.request({ op: "prepare", revision, url: x.f.link }, "second")).status, 409);
  const mine = await x.request();
  assert.deepEqual([mine.state, mine.request], ["prepared", waiting.request]);
  assert.equal((await x.request({ op: "admit", ...waiting })).status, 403);
  for (const kind of services) await x.save(kind);
  assert.equal((await x.request({ op: "admit", ...waiting })).status, 403);
  assert.equal((await x.request({ op: "abandon", request: waiting.request, revision: waiting.revision })).state, "abandoned");
  const fresh = await x.prepare();
  for (let i = 0; i < 2; i++) assert.equal((await x.request({ op: "admit", ...fresh })).state, "running");
  await x.host().wake();
  assert.equal((await x.request({ op: "receipt", request: fresh.request, revision: fresh.revision })).added, 2);
  assert.equal(x.state.calls, 4);
  assert.deepEqual(x.ledger(), { jobs: 2, cents: 68 });
});

test("a closed page forgets its key and abandoned pages make room for new ones", async t => {
  const x = await privateFixture(t);
  const page = (n: number) => String(n).padStart(32, "0");
  const save = (n: number, checkId: string) =>
    x.connect("genius", { op: "save", page: page(n), generation: 1, checkId, requestId: "c".repeat(32) });
  const closed = await x.connect("genius", checked(page(0)));
  assert.equal((await x.connect("genius", { op: "close", page: page(0) })).state, "ok");
  assert.deepEqual(await save(0, closed.checkId), expired);
  await x.connect("genius", { op: "close", page: page(0) });
  const offers: string[] = [];
  for (let n = 1; n <= 9; n++) offers[n] = (await x.connect("genius", checked(page(n)))).checkId;
  assert.deepEqual(await save(1, offers[1]!), expired);
  assert.equal((await save(9, offers[9]!)).state, "connection-saved");
  assert.equal((await x.connect("genius")).generation, 2);
});

test("an earlier controller's keys are not shown, checked or used, and a new controller needs both of their own", async t => {
  const x = await privateFixture(t);
  const old = await x.prepare();
  const session = x.transfer("successor");
  const { checks } = x.state;
  const page = "1".repeat(32);
  for (const restart of [false, true]) {
    if (restart) await x.reopen();
    for (const kind of services) {
      const settings = kind === "genius" ? {} : { model: "simulator", dailyCents: 100, maxCents: 72 };
      const act = (body: object) => x.connect(kind, { page, generation: 1, ...body }, session);
      assert.deepEqual(await x.connect(kind, undefined, session), nothing);
      assert.deepEqual(await act({ op: "refresh" }), { status: 409, error: "trivia_key_required" });
      assert.deepEqual(await act({ op: "save", checkId: "a".repeat(48), requestId: "b".repeat(32), ...settings }), expired);
      assert.deepEqual(await act({ op: "disconnect", requestId: "c".repeat(32) }), { status: 409, error: "trivia_generation_changed" });
    }
  }
  assert.equal((await x.request({ op: "admit", ...old }, "post", session)).state, "unconfirmed");
  const { revision, hold } = await x.request(undefined, "post", session);
  assert.equal((await x.request({ op: "release", revision, hold }, "post", session)).state, "abandoned");
  const prepare = { op: "prepare", revision, url: x.f.link };
  assert.equal((await x.request(prepare, "post", session)).status, 403);
  assert.equal(x.state.checks, checks);
  await x.save("genius", 100, session);
  assert.deepEqual(await x.connect("openrouter", undefined, session), nothing);
  assert.equal((await x.request(prepare, "post", session)).status, 403);
  assert.deepEqual([x.ledger(), x.state.calls, x.f.requests.length], [{ jobs: 0, cents: 0 }, 0, 0]);
  await x.save("openrouter", 100, session);
  const action = await x.prepare("post", false, session);
  assert.equal((await x.request({ op: "admit", ...action }, "post", session)).state, "running");
  await x.host().wake();
  assert.equal(x.phase(), "done");
  assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
});

// With a new settings file the generations start again, so the same numbers
// return. Then only the revision kept with the request can tell them apart.
for (const how of ["in one process", "with a restart at each step", "with a new settings file"] as const)
  test("an admitted request ends without a call after a transfer there and back, " + how, async t => {
    const x = await privateFixture(t);
    const action = await x.prepare();
    assert.equal((await x.request({ op: "admit", ...action })).state, "running");
    const restart = async () => { if (how !== "in one process") await x.reopen(); };
    await restart();
    x.transfer("successor");
    await restart();
    x.transfer("operator");
    if (how === "with a new settings file") {
      await x.host().close();
      await rm(join(x.installation.connections.root, "community-trivia", "connection.json"));
    }
    await restart();
    if (how === "with a new settings file") for (const kind of services) {
      await x.save(kind);
      assert.equal((await x.connect(kind)).generation, 1);
    }
    await x.host().wake();
    const { request, revision } = action;
    assert.equal((await x.request({ op: "receipt", request, revision })).state, "failed");
    await x.host().wake();
    assert.deepEqual([x.ledger(), x.state.calls, x.f.requests.length], [{ jobs: 1, cents: 0 }, 0, 0]);
  });

for (const returned of [false, true])
  test("a transfer between two calls of one request allows no second call" + (returned ? ", even once handed back" : ""), async t => {
    const x = await privateFixture(t);
    const action = await x.prepare();
    await x.request({ op: "admit", ...action });
    const complete = x.installation.simulation.complete;
    let session = {};
    x.installation.simulation.complete = async request => {
      const result = await complete(request);
      session = x.transfer("successor");
      if (returned) session = x.transfer("operator");
      return result;
    };
    await x.host().wake();
    x.installation.simulation.complete = complete;
    await x.reopen();
    for (const kind of services) await x.save(kind, 100, session);
    // New keys neither settle the open call nor release the post or the money.
    assert.equal((await x.request(undefined, "post", session)).state, returned ? "uncertain" : "held");
    const { revision } = action;
    assert.equal((await x.request({ op: "prepare", revision, url: x.f.link }, "post", session)).status, 409);
    await x.host().wake();
    assert.equal(x.state.calls, 1);
    assert.deepEqual(x.ledger(), { jobs: 1, cents: 34 });
  });

test("requests stored before the controller was recorded never run, and an uncertain one still holds its post", async t => {
  const x = await privateFixture(t);
  const sent = await x.prepare("second"), queued = await x.prepare("third"), waiting = await x.prepare();
  await x.request({ op: "admit", ...sent }, "second");
  x.state.fail = true;
  await x.host().wake();
  x.state.fail = false;
  assert.equal((await x.request({ op: "admit", ...queued }, "third")).state, "running");
  const sends = x.f.requests.length;
  await x.host().close();
  const db = new DatabaseSync(x.file);
  try { db.exec("ALTER TABLE trivia_intents DROP COLUMN controller"); } finally { db.close(); }
  for (let i = 0; i < 2; i++) await x.reopen();
  assert.equal((await x.request({ op: "admit", ...waiting })).status, 403);
  await x.host().wake();
  const receipt = ({ request, revision }: typeof sent) => ({ op: "receipt", request, revision });
  assert.equal((await x.request(receipt(queued), "third")).state, "failed");
  assert.equal((await x.request(receipt(sent), "second")).state, "uncertain");
  assert.equal((await x.request({ op: "prepare", revision: sent.revision, url: x.f.link }, "second")).status, 409);
  assert.equal((await x.request({ ...receipt(waiting), op: "abandon" })).state, "abandoned");
  assert.deepEqual([x.ledger(), x.state.calls, x.f.requests.length], [{ jobs: 2, cents: 34 }, 1, sends]);
  // The same controller's keys still match, so a new request works.
  const fresh = await x.prepare();
  await x.request({ op: "admit", ...fresh });
  await x.host().wake();
  assert.equal((await x.request(receipt(fresh))).state, "done");
});
