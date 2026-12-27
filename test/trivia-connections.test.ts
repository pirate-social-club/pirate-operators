// Pairing, stale checks, lost replies, provider refusal and damaged storage
// must never save a partial pair, start paid work or expose either key.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";
import { geniusToken, model, routerToken, triviaProviders } from "./fixtures/trivia-providers.ts";

const action = "trivia-setup";
const start = { op: "genius", generation: 0, secret: geniusToken, requestId: "a".repeat(32) };
const noSecrets = (value: unknown) => {
  for (const secret of [geniusToken, routerToken]) assert.equal(JSON.stringify(value).includes(secret), false);
};

test("an installation with only a speech key cannot accept a trivia secret", { timeout: 120_000 }, async t => {
  const f = await hostedWizardFixture({});
  t.after(f.close);
  assert.equal((await f.state()).trivia, undefined);
  assert.equal((await f.post(action, start)).status, 503);
});

test("the paired Wizard checks two keys and saves an encrypted, inactive connection", { timeout: 180_000 }, async t => {
  const { trivia, state, paths } = triviaProviders();
  state.custody = false;
  const f = await hostedWizardFixture({ trivia });
  t.after(f.close);
  const file = join(f.directory, "community-trivia", "connection.json");
  const send = async (body: object) => {
    const result = await f.send(action, body);
    noSecrets(result);
    assert.equal(result.outcome?.action, action);
    return result.outcome;
  };
  assert.equal((await f.state()).triviaUnavailable, true);
  assert.equal((await f.post(action, start)).status, 503);
  assert.deepEqual(paths, []);
  state.custody = true;
  const empty = { generation: 0, saved: null, requestId: null };
  assert.deepEqual((await f.state()).trivia, empty);
  assert.notEqual((await f.raw("POST", "/api/web2/" + action, start, { pair: false })).status, 200);
  assert.deepEqual(paths, []);
  const first = await send(start);
  assert.ok(first.checkId);
  assert.deepEqual((await f.state()).trivia, empty);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await send({ op: "cancel", checkId: first.checkId, generation: 0 });
  const router = { op: "router", secret: routerToken, generation: 0, checkId: first.checkId };
  assert.equal((await f.post(action, router)).status, 409);
  assert.deepEqual(paths, ["/search"]);
  router.checkId = (await send(start)).checkId!;
  for (const fault of ["offline", "redirect", "oversized", "management"] as const) {
    state[fault] = true;
    const result = await send(router);
    assert.equal(result.state, fault === "management" ? "rejected" : "offline");
    state[fault] = false;
  }
  state.scope = false;
  state.remaining = null;
  const opened = await send(router);
  assert.ok(opened.checkId);
  assert.equal(opened.check?.balanceCents, null);
  assert.equal(opened.check?.allowanceCents, null);
  assert.deepEqual(opened.check?.models.map(m => [m.id, m.maxCents, m.recommended]), [[model, 72, true]]);
  const save = { generation: 0, checkId: opened.checkId, op: "save", model, maxCents: 72, dailyCents: 100, requestId: "b".repeat(32) };
  async function review(patch: object = {}) {
    const reply = await send({ ...save, ...patch });
    assert.equal(reply.state, "review");
    assert.ok(reply.checkId && reply.checkId !== save.checkId);
    save.checkId = reply.checkId;
    return reply.check;
  }
  async function refresh() {
    const reply = await send({ op: "refresh", checkId: save.checkId, generation: 0 });
    assert.ok(reply.checkId && reply.checkId !== save.checkId);
    save.checkId = reply.checkId;
    return reply.check;
  }
  await review();
  state.scope = true;
  state.remaining = 2;
  for (const fault of ["routes", "structured"] as const) {
    state[fault] = false;
    assert.deepEqual((await refresh())?.models, []);
    state[fault] = true;
  }
  state.age = 90;
  assert.equal((await refresh())?.models[0]?.recommended, false);
  state.age = 1;
  state.balance = 4.02;
  state.usage = 3.02;
  assert.equal((await refresh())?.balanceCents, 100);
  state.usage = 0;
  state.balance = 1.15;
  assert.equal((await refresh())?.balanceCents, 115);
  state.rate = "unknown";
  assert.deepEqual((await refresh())?.models, []);
  state.rate = "0.00004";
  state.experimental = true;
  assert.deepEqual((await refresh())?.models.map(item => item.recommended), [true, false, false]);
  state.experimental = false;
  await refresh();
  for (const patch of [{ model: "other" }, { dailyCents: 71 }, { dailyCents: -1 }, { dailyCents: 72.5 }])
    await review(patch);
  state.balance = 0.999;
  assert.equal((await review())?.balanceCents, 99);
  state.balance = 1;
  state.remaining = 0.99;
  await review();
  state.remaining = 2;
  state.rate = "0.00005";
  const lost = { ...save };
  assert.equal((await review())?.models[0]?.maxCents, 80);
  const beforeReplay = paths.length;
  assert.equal((await f.post(action, lost)).status, 409);
  assert.equal(paths.length, beforeReplay);
  await review({ maxCents: 72 });
  save.maxCents = 80;
  assert.deepEqual((await f.state()).trivia, empty);
  assert.equal((await send(save)).state, "connection-saved");
  const saved = (await f.state()).trivia;
  assert.equal(saved?.generation, 1);
  assert.equal(saved?.requestId, save.requestId);
  assert.equal(saved?.saved?.model, model);
  assert.equal(saved?.saved?.dailyCents, 100);
  assert.equal(Object.hasOwn(saved!.saved!, "enabled"), false);
  noSecrets(await readFile(file, "utf8"));
  const count = paths.length;
  await f.restart();
  assert.deepEqual((await f.state()).trivia, saved);
  assert.equal((await f.post(action, save)).status, 409);
  assert.equal((await f.post(action, start)).status, 409);
  assert.equal(paths.length, count);
  assert.equal((await send({ ...start, generation: 1, secret: "declined" })).state, "rejected");
  assert.deepEqual((await f.state()).trivia, saved);
  assert.equal((await send({ ...start, generation: 1 })).state, "connection-saved");
  state.age = 35;
  state.balance = 0;
  const edit = { ...save, checkId: null, generation: 2, dailyCents: 200, requestId: "d".repeat(32) };
  state.rate = "0.00006";
  const increase = await send(edit);
  assert.equal(increase.state, "review");
  assert.equal(increase.check?.models[0]?.maxCents, 88);
  assert.equal((await send({ ...edit, checkId: increase.checkId, maxCents: 88 })).state, "connection-saved");
  const edited = (await f.state()).trivia?.saved;
  assert.equal(edited?.check.models[0]?.recommended, false);
  assert.equal(edited?.dailyCents, 200);
  const replaced = await send({ ...router, checkId: null, generation: 3 });
  assert.ok(replaced.checkId);
  const replace = { ...edit, maxCents: 88, generation: 3, requestId: "e".repeat(32), checkId: replaced.checkId };
  const insufficient = await send(replace);
  assert.equal(insufficient.state, "review");
  assert.deepEqual((await f.state()).trivia?.saved, edited);
  state.balance = 1;
  assert.equal((await send({ ...replace, checkId: insufficient.checkId })).state, "connection-saved");
  assert.equal((await send({ op: "disconnect", generation: 4, requestId: "c".repeat(32) })).state, "connection-saved");
  assert.equal((await f.state()).trivia?.saved, null);
  const expired = await send({ ...start, generation: 5 });
  state.now += 16 * 60_000;
  assert.equal((await f.post(action, { ...router, generation: 5, checkId: expired.checkId })).status, 409);
  await writeFile(file, "{}");
  await f.restart();
  assert.equal((await f.state()).triviaUnavailable, true);
  assert.ok(paths.every(path => ["/search", "/api/v1/key", "/api/v1/credits", "/api/v1/models/user", "/api/v1/endpoints/zdr"].includes(path)));
});
