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
  const f = await hostedWizardFixture({ trivia });
  t.after(f.close);
  const file = join(f.directory, "community-trivia", "connection.json");
  const send = async (body: object) => {
    const result = await f.send(action, body);
    noSecrets(result);
    assert.equal(result.outcome?.action, action);
    return result.outcome;
  };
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
  const refresh = { op: "refresh", checkId: opened.checkId, generation: 0 };
  const save = { ...refresh, op: "save", model, dailyCents: 100, requestId: "b".repeat(32) };
  assert.equal((await send(save)).state, "review");
  state.scope = true;
  state.remaining = 2;
  for (const fault of ["routes", "structured"] as const) {
    state[fault] = false;
    assert.deepEqual((await send(refresh)).check?.models, []);
    state[fault] = true;
  }
  state.age = 30;
  assert.deepEqual((await send(refresh)).check?.models, []);
  state.age = 1;
  state.rate = "unknown";
  assert.deepEqual((await send(refresh)).check?.models, []);
  state.rate = "0.00004";
  await send(refresh);
  for (const patch of [{ model: "other" }, { dailyCents: 71 }, { dailyCents: -1 }, { dailyCents: 72.5 }])
    assert.equal((await send({ ...save, ...patch })).state, "review");
  state.balance = 0.999;
  assert.equal((await send(save)).check?.balanceCents, 99);
  state.balance = 1;
  state.remaining = 0.99;
  assert.equal((await send(save)).state, "review");
  state.remaining = 2;
  state.rate = "0.00005";
  assert.equal((await send(save)).state, "review", "a higher quote must be displayed before saving");
  assert.deepEqual((await f.state()).trivia, empty);
  assert.equal((await send(save)).state, "saved");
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
  assert.equal((await send({ ...start, generation: 1 })).state, "saved");
  assert.equal((await send({ op: "disconnect", generation: 2, requestId: "c".repeat(32) })).state, "saved");
  assert.equal((await f.state()).trivia?.saved, null);
  const expired = await send({ ...start, generation: 3 });
  state.now += 16 * 60_000;
  assert.equal((await f.post(action, { ...router, generation: 3, checkId: expired.checkId })).status, 409);
  await writeFile(file, "{}");
  await f.restart();
  assert.equal((await f.state()).triviaUnavailable, true);
  assert.ok(paths.every(path => ["/search", "/api/v1/key", "/api/v1/credits", "/api/v1/models/user", "/api/v1/endpoints/zdr"].includes(path)));
});
