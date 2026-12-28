import assert from "node:assert/strict";
import test from "node:test";
import { accountSession, bindMemberAction } from "../packages/community/accounts.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { passage } from "./fixtures/trivia-manual.ts";
import { ownerBridge } from "./fixtures/trivia-owner-bridge.ts";

const options = { timeout: 180_000 };

test("private inspection uses the current signed-in controller, the witnessed song and fresh session on return", options, async t => {
  const b = await ownerBridge(t);
  const { controller, member, db } = b.app;
  const spoof = { "x-fixture-principal": "operator", "x-fixture-action": "yes" };
  assert.equal((await b.read(controller)).status, 403); // no accepted tip
  b.app.accept(1);
  const { revision } = await b.read(controller);
  assert.match(revision, /^[a-f0-9]{64}$/);
  const action = { op: "prepare", revision, url: b.url };
  const { community } = b.app;
  await db.prepare(`INSERT INTO public_configurations
    VALUES(?,999,'test','test','test','{}','0','test','test')`).bind(community).run();
  assert.equal((await b.read(controller, action)).status, 503);
  await db.prepare("DELETE FROM public_configurations WHERE community_id=? AND revision=999").bind(community).run();
  for (const body of [undefined, action]) {
    for (const headers of [{ cookie: "" }, { origin: "https://other.invalid" }, { "sec-fetch-site": "cross-site" }]) {
      assert.equal((await b.read(controller, body, headers)).status, 403);
    }
    assert.equal((await b.read(member, body, spoof)).status, 403);
  }
  assert.equal((await b.read(controller, action, { ...spoof, "x-csrf-token": "" })).status, 403);
  assert.equal((await b.read(controller, { ...action, role: "owner" })).status, 400);

  const account = await db.prepare("SELECT account_id FROM credential_bindings WHERE subject=?")
    .bind(controller.session.mossAddress.toLowerCase()).first<string>("account_id");
  assert.ok(account);
  await db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'{}')").bind(blockKey(account)).run();
  assert.equal((await b.read(controller)).status, 403);
  await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(account)).run();
  await b.app.change({ title: "A new title" });
  assert.equal((await b.read(controller)).status, 403); // observer has not accepted the edit
  b.app.accept(2);
  const current = await b.read(controller);
  assert.equal(current.state, "none");
  assert.notEqual(current.revision, revision);
  assert.equal((await b.read(controller, action)).status, 403);
  const logout = async () => assert.equal((await controller.write("/api/logout", "POST", "{}", { "content-type": "application/json" })).status, 200);
  b.server.pauseRead(logout);
  assert.equal((await b.read(controller, { ...action, revision: current.revision })).status, 403);
  assert.equal((await b.read(controller)).status, 403);
  const fresh = await b.app.signInController();
  assert.equal((await b.read(fresh)).state, "none");
  await db.prepare("DELETE FROM song_publication_order WHERE ordinal=1").run();
  await b.restart();
  assert.equal((await b.read(fresh)).status, 403);
  assert.deepEqual(b.effects(), { jobs: 0, cents: 0, sends: 0, calls: 0 });
});

test("internal member actions cannot enter, acquire a write lease or receive a private reply", options, async t => {
  const b = await ownerBridge(t);
  b.app.accept(1);
  const { controller, member, community: communityId, origin, db } = b.app;
  const context = { communityId, origin };
  const session = await accountSession(b.request(controller), db, context);
  const { revision } = await b.read(controller);
  assert.match(revision, /^[a-f0-9]{64}$/);
  const prepare = { op: "prepare", revision, url: b.url };
  const before = b.snapshot();
  b.offline(true); // Reaching Directory refresh instead of refusing at entry would return 503.
  for (const named of [undefined, { communityId, origin: "https://member.invalid" }]) {
    for (const body of [undefined, prepare]) {
      const request = b.request(controller, body);
      bindMemberAction(request, context, session, named);
      assert.deepEqual(await b.dispatch(request), { status: 403 });
    }
  }
  b.offline(false);
  assert.deepEqual(b.snapshot(), before);

  // A fresh ordinary request passes entry. Change just its authority while
  // settings are open, before the host can quote or persist an intent.
  for (const change of [
    (request: Request) => bindMemberAction(request, context, session),
    (request: Request) => request.headers.set("cookie", member.cookie),
  ]) {
    const request = b.request(controller, prepare);
    const prior = b.snapshot();
    b.server.pauseRead(async () => { change(request); });
    assert.deepEqual(await b.dispatch(request), { status: 403 });
    const after = b.snapshot();
    assert.ok(after.settings > prior.settings);
    assert.deepEqual(after, { ...prior, settings: after.settings });
  }

  const prepared = await b.read(controller, prepare);
  assert.equal(prepared.state, "prepared");
  const admit = { ...prepare, op: "admit", request: prepared.request };
  const request = b.request(controller, admit);
  const prior = b.snapshot();
  const lost = await b.dispatch(request, async () => {
    bindMemberAction(request, context, session, { communityId, origin: "https://member.invalid" });
  });
  assert.deepEqual(lost, { status: 403 });
  const committed = b.snapshot();
  assert.deepEqual(committed.effects, { jobs: 1, cents: 0, calls: 0, sends: 0 });
  assert.equal(committed.quotes, prior.quotes + 1);
  assert.equal(committed.wakes, prior.wakes);
  const receipt = { op: "receipt", request: prepared.request, revision };
  const running = { status: 200, state: "running", request: prepared.request, revision };
  assert.deepEqual(await b.read(controller, receipt), running);
  assert.deepEqual(await b.read(controller, admit), running);
  assert.deepEqual(b.snapshot(), committed);

  await db.prepare("UPDATE community_sessions SET expires_at=? WHERE session_hash=?")
    .bind(Date.now() - 1, session.session_hash).run();
  for (const body of [undefined, receipt]) assert.deepEqual(await b.read(controller, body), { status: 403 });
  assert.deepEqual(b.snapshot(), committed);
});

test("lost admit before delivery stays prepared, admission before loss returns only its own count after restart", options, async t => {
  const b = await ownerBridge(t);
  b.app.accept(1);
  const { controller } = b.app;
  const send = (body?: object) => b.read(controller, body);
  const { revision } = await send();
  const prepare = { op: "prepare", revision, url: b.url };
  const first = await send(prepare);
  assert.equal(first.state, "prepared");
  // No admission arrived. Neither rediscovery nor receipt reads may deliver it.
  const lost = { op: "receipt", request: first.request, revision };
  await b.restart();
  const before = b.snapshot();
  assert.equal((await send()).request, first.request);
  assert.equal((await send({ ...lost, request: "0".repeat(32) })).state, "unconfirmed");
  for (let i = 0; i < 2; i++) assert.equal((await send(lost)).state, "prepared");
  assert.deepEqual(b.effects(), { jobs: 0, cents: 0, sends: 0, calls: 0 });
  assert.deepEqual(b.snapshot(), before);
  assert.equal((await send(prepare)).status, 409);
  assert.equal((await send({ ...lost, op: "abandon" })).state, "abandoned");
  assert.equal((await send({ ...lost, op: "admit", url: b.url })).state, "abandoned");

  const { request } = await send(prepare);
  assert.notEqual(request, first.request);
  const receipt = { op: "receipt", request, revision };
  for (const op of ["receipt", "admit"]) {
    const body = { ...receipt, op, ...(op === "admit" ? { url: b.url } : {}) };
    assert.equal((await b.read(controller, body, { "x-csrf-token": "wrong" })).status, 403);
    assert.equal((await b.read(b.app.member, body, { "x-fixture-principal": "operator" })).status, 403);
  }
  await send({ ...receipt, op: "admit", url: b.url }); // drop acknowledgement
  await b.restart();
  assert.equal((await send()).request, request);
  assert.deepEqual(await send(receipt), { status: 200, revision, state: "running", request });
  assert.equal((await send(receipt)).state, "running");
  assert.deepEqual(b.effects(), { jobs: 1, cents: 0, sends: 0, calls: 0 });
  await b.wake();
  await b.restart();
  const after = b.effects(), snapshot = b.snapshot();
  assert.equal(after.calls, 3);
  assert.equal(after.cents, 34);
  const result = { status: 200, request, revision, state: "done", added: 2 };
  assert.deepEqual(await send(receipt), result);
  assert.deepEqual(await send(receipt), result);
  assert.deepEqual(b.effects(), after);
  assert.deepEqual(b.snapshot(), snapshot);
  const refresh = await send({ op: "prepare", revision });
  const other = { op: "receipt", request: refresh.request, revision };
  await send({ ...other, op: "admit" });
  await b.wake();
  assert.deepEqual(await send(other), { status: 200, revision, request: other.request, state: "done", added: 0 });
  assert.deepEqual(await send(receipt), result);
  assert.equal(b.effects().calls, 3);
  assert.equal(b.effects().cents, 34);
  // Losing a later Refresh response must not withdraw either valid question.
  const { quiz } = b.snapshot();
  assert.ok(quiz);
  b.server.f.notes.push(passage(3, "The clock stopped during a power cut. Its hands stayed at midnight so everyone would remember the evening."));
  b.server.state.fail = true;
  const next = await send({ op: "prepare", revision });
  const pendingRefresh = { revision, request: next.request };
  assert.equal((await send({ ...pendingRefresh, op: "admit" })).state, "running");
  await b.wake();
  await b.restart();
  const held = b.snapshot();
  assert.equal(held.quiz, quiz);
  assert.equal(held.effects.calls, 4);
  assert.ok(held.effects.cents > after.cents);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await send({ ...pendingRefresh, op: "receipt" }), { ...pendingRefresh, status: 200, state: "uncertain" });
  }
  assert.deepEqual(b.snapshot(), held);
  await b.app.revokePublisher();
  assert.equal((await send(receipt)).status, 403);
});

test("a held result cannot cross controller transfer, restart or rename and cannot cause another dispatch", options, async t => {
  const b = await ownerBridge(t);
  b.app.accept(1);
  const { controller, member } = b.app;
  const { revision } = await b.read(controller);
  const { request } = await b.read(controller, { op: "prepare", revision, url: b.url });
  const receipt = { op: "receipt", revision, request };
  await b.read(controller, { ...receipt, op: "admit", url: b.url });
  b.server.state.fail = true;
  await b.wake();
  const spent = b.effects();
  assert.equal(spent.calls, 1);
  assert.equal(spent.cents, 34);
  await b.restart();
  assert.deepEqual(await b.read(controller, receipt), { status: 200, revision, state: "uncertain", request });
  const late = await b.read(controller, receipt, {}, b.app.transfer);
  assert.deepEqual(late, { status: 403 });
  assert.equal((await b.read(controller)).status, 403);
  assert.deepEqual(await b.read(member, receipt), { status: 200, revision, state: "unconfirmed" });
  assert.deepEqual(await b.read(member), { status: 200, revision, state: "held" });
  await b.app.change({ title: "Revised" });
  b.app.accept(2);
  await b.restart();
  assert.equal((await b.read(member, receipt)).status, 403);
  const current = await b.read(member);
  assert.equal(current.state, "held");
  assert.notEqual(current.revision, revision);
  assert.equal(current.request, undefined);
  for (const url of [undefined, b.url]) {
    assert.equal((await b.read(member, { op: "prepare", revision: current.revision, url })).status, 409);
  }
  await b.wake();
  assert.deepEqual(b.effects(), spent);
});
test("a transfer during settings read leaves no intent, only the new controller's own keys work and a lost Directory cannot consume queued work", options, async t => {
  const b = await ownerBridge(t);
  b.app.accept(1);
  const { controller, member } = b.app;
  const { revision } = await b.read(controller);
  const prepare = { op: "prepare", revision, url: b.url };
  // Lose authority inside the host after the entry check and first settings
  // read. A later fresh viewer must not discover an unauthorized intent.
  b.server.pauseRead(async () => { b.offline(true); });
  assert.equal((await b.read(controller, prepare)).status, 503);
  b.offline(false);
  assert.equal((await b.read(controller)).state, "none");
  b.server.pauseRead(b.app.transfer);
  assert.equal((await b.read(controller, prepare)).status, 403);
  assert.equal((await b.read(member)).state, "none");
  assert.equal((await b.read(member, prepare)).status, 403);
  for (const kind of ["genius", "openrouter"] as const)
    assert.deepEqual(await b.connect(member, kind), { status: 200, generation: 1, requestId: null, saved: null });
  await b.enterKeys(member);
  const { request } = await b.read(member, prepare);
  assert.equal((await b.read(member, { ...prepare, op: "admit", request })).state, "running");
  b.offline(true);
  assert.equal((await b.read(member)).status, 503);
  await assert.rejects(b.wake());
  b.offline(false);
  b.server.pauseRead(async () => { b.offline(true); });
  await assert.rejects(b.wake());
  b.offline(false);
  assert.equal(b.server.phase(), "queued");
  assert.deepEqual(b.effects(), { jobs: 1, cents: 0, sends: 0, calls: 0 });
  await b.wake();
  assert.equal((await b.read(member, { op: "receipt", revision, request })).added, 2);
});

test("an ordinary configuration change keeps the saved keys and a prepared request, a transfer ends both", options, async t => {
  const b = await ownerBridge(t);
  b.app.accept(1);
  const { controller, member } = b.app;
  const { revision } = await b.read(controller);
  const saved = await b.connect(controller, "openrouter");
  assert.ok(saved.saved);
  const { request } = await b.read(controller, { op: "prepare", revision, url: b.url });
  await b.app.reconfigure();
  assert.deepEqual(await b.connect(controller, "openrouter"), saved);
  assert.equal((await b.read(controller, { op: "admit", revision, request, url: b.url })).state, "running");
  await b.wake();
  assert.equal((await b.read(controller, { op: "receipt", revision, request })).added, 2);
  const spent = b.effects();
  await b.app.transfer();
  assert.deepEqual(await b.connect(member, "openrouter"), { status: 200, generation: 1, requestId: null, saved: null });
  assert.equal((await b.read(member, { op: "prepare", revision })).status, 403);
  assert.deepEqual(b.effects(), spent);
});

test("the settings pages answer only the signed-in controller, and a lost save is settled by reading it back", options, async t => {
  const b = await ownerBridge(t);
  const { controller, member, community: communityId, origin, db } = b.app;
  const page = "1".repeat(32), check = { op: "check", page, generation: 1, secret: "simulated-input" };
  // No song has been accepted. The connections do not depend on one.
  const before = await b.connect(controller, "genius");
  assert.deepEqual([before.status, before.generation, before.saved], [200, 1, true]);
  for (const body of [undefined, check]) {
    for (const headers of [{ cookie: "" }, { origin: "https://other.invalid" }, { "sec-fetch-site": "cross-site" }])
      assert.deepEqual(await b.connect(controller, "genius", body, headers), { status: 403 });
    assert.deepEqual(await b.connect(member, "genius", body, { "x-fixture-principal": "operator" }), { status: 403 });
  }
  assert.deepEqual(await b.connect(controller, "genius", check, { "x-csrf-token": "wrong" }), { status: 403 });
  const context = { communityId, origin };
  const session = await accountSession(b.request(controller), db, context);
  for (const named of [undefined, { communityId, origin: "https://member.invalid" }]) {
    const request = b.request(controller, check, {}, "/private/trivia-connections/genius");
    bindMemberAction(request, context, session, named);
    assert.deepEqual(await b.dispatch(request), { status: 403 });
  }
  assert.deepEqual(await b.connect(controller, "genius"), before);

  const { checkId } = await b.connect(controller, "genius", check);
  const save = { op: "save", page, generation: 1, checkId, requestId: "a".repeat(32) };
  const lost = await b.connect(controller, "genius", save, {}, async () => { b.offline(true); });
  assert.deepEqual(lost, { status: 503, state: "unconfirmed" });
  b.offline(false);
  await b.restart();
  const settled = { status: 200, generation: 2, requestId: save.requestId, ending: "nput", saved: true };
  assert.deepEqual(await b.connect(controller, "genius"), settled);
  assert.deepEqual(await b.connect(controller, "genius", save), { status: 409, error: "trivia_generation_changed" });

  // Control passes on while the next save waits for the key service.
  const next = await b.connect(controller, "genius", { ...check, generation: 2 });
  const late = { ...save, generation: 2, checkId: next.checkId, requestId: "b".repeat(32) };
  b.server.pauseRead(b.app.transfer);
  assert.deepEqual(await b.connect(controller, "genius", late), { status: 403 });
  assert.deepEqual(await b.connect(controller, "genius"), { status: 403 });
  assert.deepEqual(await b.connect(member, "genius"), { status: 200, generation: 2, requestId: null, saved: null });
  assert.deepEqual(await b.connect(member, "genius", late), { status: 409, error: "trivia_check_expired" });
  const own = await b.ports(member).genius.open();
  const offer = await own.act({ op: "check", generation: 2, secret: "simulated-input" });
  assert.ok(offer.checkId);
  await own.act({ op: "save", generation: 2, checkId: offer.checkId, requestId: "c".repeat(32) });
  assert.equal((await own.read()).generation, 3);
  await own.dispose();
  assert.deepEqual(b.effects(), { jobs: 0, cents: 0, sends: 0, calls: 0 });
});
