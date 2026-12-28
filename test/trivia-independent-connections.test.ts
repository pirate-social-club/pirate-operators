// Exercise real private storage and the installation lease with synthetic
// credentials. No connection action may imply a write to the other provider.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { openTriviaVault } from "../deploy/linux/trivia-vault.ts";
import { openTriviaConnections } from "../deploy/linux/trivia-connections.ts";
import type { RouterCheck } from "../packages/community/trivia-settings.ts";

const model = "studio";
const geniusToken = "fixture-genius-never-return", routerToken = "fixture-router-never-return";
const receipt = (letter: string) => letter.repeat(32);
const genius = { op: "check", generation: 0, secret: geniusToken };
const router = { op: "check", generation: 0, secret: routerToken };
const save = { op: "save", generation: 0, requestId: receipt("a") };
const preferences = { model, maxCents: 72, dailyCents: 100 };
const disconnect = { op: "disconnect", generation: 1, requestId: receipt("b") };
const empty = { generation: 0, requestId: null, saved: null };
// One key was saved here, but not under the current controller revision.
const unowned = { ...empty, generation: 1 };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "independent-trivia-"));
  const key = randomBytes(32);
  t.after(async () => { key.fill(0); await rm(root, { recursive: true, force: true }); });
  const installationId = "1".repeat(64);
  const lease = await acquireOperation(root, "connections", installationId, {}, (await processIdentity(process.pid))!.pidNamespace);
  // Injected answers only. No provider adapter or transport is on this path.
  const checks: string[] = [];
  const state = {
    balance: 1, remaining: 2 as number | null, scope: true, management: false,
    controller: "1", tokens: 0, custody: true, offline: false, maxCents: 72, now: Date.UTC(2026, 11, 27),
  };
  const input = {
    root, installationId, lease, keyGeneration: 1, keyRef: "community-trivia" as const,
    channel: {
      async withKey<T>(ref: string, generation: number, action: (bytes: Uint8Array) => Promise<T>) {
        assert.equal(ref, "community-trivia");
        assert.equal(generation, 1);
        if (!state.custody) throw Error("unavailable");
        return action(key);
      },
    },
    now: () => state.now,
    controllerRevision: () => state.controller,
    async verifyToken(value: string): Promise<"ok" | "rejected"> {
      state.tokens++;
      return value === geniusToken ? "ok" : "rejected";
    },
    async verifyKey(value: string): Promise<RouterCheck | "offline" | "rejected"> {
      checks.push("key");
      if (state.offline) return "offline";
      if (value !== routerToken || state.management) return "rejected";
      return {
        balanceCents: state.scope ? state.balance * 100 : null,
        allowanceCents: state.remaining === null ? null : Math.round(state.remaining * 100),
        models: [{ id: model, name: "Studio", maxCents: state.maxCents, questionCents: 22 }],
      };
    },
  };
  async function open() {
    const service = await openTriviaConnections(input);
    t.after(() => service.dispose());
    return service;
  }
  const file = join(root, "community-trivia", "connection.json");
  return { input, open, file, state, checks, bytes: () => readFile(file, "utf8") };
}

// Write only the original sealed fixture format. The independent tests must
// never initialize the retired paired verifier or its search transport.
async function legacyRecord(input: Awaited<ReturnType<typeof fixture>>["input"]) {
  const vault = await openTriviaVault(input);
  const check = await input.verifyKey(routerToken);
  assert.ok(typeof check !== "string");
  const generation = 1;
  const view = { generation, requestId: save.requestId, saved: { model, dailyCents: preferences.dailyCents, check } };
  await vault.replace(await vault.withKey(async key => {
    const pair = { view, genius: vault.seal(key, "genius", generation, geniusToken),
      router: vault.seal(key, "router", generation, routerToken) };
    return { generation, ...vault.seal(key, "connection", generation, JSON.stringify(pair)) };
  }));
  return {
    async read() {
      const row = await vault.read();
      assert.ok(row && row.format === undefined && row.generation === generation);
      const pair = JSON.parse(row.json);
      assert.deepEqual(pair.view, view);
      return view;
    },
  };
}

async function saveBoth(f: Awaited<ReturnType<typeof fixture>>) {
  const service = await f.open();
  const g = await service.genius.act(genius), r = await service.openrouter.act(router);
  await service.genius.act({ ...save, checkId: g.checkId });
  await service.openrouter.act({ ...save, ...preferences, checkId: r.checkId });
  return service;
}

// Intercept only this test's atomic replacement, after its draft has synced.
function beforeRename(t: TestContext, path: string, pause: () => Promise<void>) {
  const rename = fs.promises.rename;
  const restore = () => { fs.promises.rename = rename; syncBuiltinESMExports(); };
  t.after(restore);
  fs.promises.rename = async (source, target) => {
    if (target === path) {
      restore();
      await pause();
    }
    return rename(source, target);
  };
  syncBuiltinESMExports();
}

function privateResult(...values: unknown[]) {
  for (const token of [geniusToken, routerToken]) assert.equal(JSON.stringify(values).includes(token), false);
}

test("Genius saves alone, check IDs cannot cross providers and skipping a replacement keeps the save", async t => {
  const f = await fixture(t);
  const { genius: g, openrouter: r } = await f.open();
  assert.deepEqual(await g.read(), empty);
  await g.act({ op: "skip", generation: 0 });
  const offer = await g.act(genius);
  assert.ok(offer.checkId);
  assert.equal(offer.check, undefined);
  await assert.rejects(r.act({ ...save, checkId: offer.checkId, ...preferences }), /trivia_check_expired/);
  await assert.rejects(g.act({ ...save, checkId: offer.checkId, ...preferences }), /invalid_fields/);
  await assert.rejects(f.bytes(), { code: "ENOENT" });
  await assert.rejects(g.act({ op: "unknown", generation: 0 }), /unknown_trivia_action/);
  await assert.rejects(g.act({ ...disconnect, generation: 0 }), /generation_changed/);
  await assert.rejects(g.act({ op: "refresh", generation: 0 }), /trivia_key_required/);
  await assert.rejects(g.act({ ...genius, secret: "invalid token" }), /trivia_key_invalid/);
  const confirm = { ...save, checkId: offer.checkId };
  assert.equal((await g.act(confirm)).state, "connection-saved");
  await assert.rejects(g.act(confirm), /generation_changed/);
  const saved = { generation: 1, requestId: save.requestId, ending: "turn", saved: true };
  assert.deepEqual(await g.read(), saved);
  assert.deepEqual(await r.read(), empty);
  assert.equal((await g.act({ ...genius, generation: 1, secret: "declined" })).state, "rejected");
  const replacement = await g.act({ ...genius, generation: 1 });
  await g.act({ op: "skip", generation: 1 });
  await assert.rejects(g.act({ ...save, generation: 1, requestId: receipt("d"), checkId: replacement.checkId }), /expired/);
  assert.deepEqual(await g.read(), saved);
  const checked = await g.act({ ...genius, generation: 1 });
  await assert.rejects(g.act({ ...save, generation: 1, checkId: checked.checkId }), /trivia_request_invalid/);
  await g.act({ ...save, generation: 1, requestId: receipt("d"), checkId: checked.checkId });
  assert.equal((await g.read()).generation, 2);
  privateResult(offer, await f.bytes(), await g.read());
  assert.deepEqual(f.checks, []);
  await g.act({ ...disconnect, generation: 2 });
  assert.equal((await g.read()).saved, null);
  assert.deepEqual(await r.read(), empty);
});

test("OpenRouter saves alone after credit and price review, retaining an independent Genius offer", async t => {
  const f = await fixture(t);
  const { genius: g, openrouter: r } = await f.open();
  const checked = await r.act(router);
  assert.equal(checked.check?.models[0]?.maxCents, 72);
  assert.equal(checked.check?.models[0]?.questionCents, 22);
  f.state.balance = 0;
  const confirm = { ...save, ...preferences, checkId: checked.checkId };
  const low = await r.act(confirm);
  assert.equal(low.state, "review");
  assert.deepEqual(await r.read(), empty);
  f.state.balance = 2;
  f.state.maxCents = 80;
  const price = await r.act({ ...confirm, checkId: low.checkId });
  assert.equal(price.state, "review");
  assert.equal(price.check?.models[0]?.maxCents, 80);
  await assert.rejects(r.act(confirm), /expired/);
  assert.ok(f.checks.length > 0);
  const pending = await g.act(genius);
  await r.act({ ...confirm, checkId: price.checkId, maxCents: 80 });
  const saved = await r.read();
  assert.equal(saved.saved?.dailyCents, 100);
  assert.equal(saved.saved?.model, model);
  assert.deepEqual(await g.read(), empty);
  await g.act({ ...save, checkId: pending.checkId });
  assert.deepEqual(await r.read(), saved);
  const prior = await g.read();
  const replace = await r.act({ ...router, generation: 1 });
  f.state.offline = true;
  const edit = { ...confirm, generation: 1, requestId: receipt("e"), checkId: replace.checkId, maxCents: 80, dailyCents: 200 };
  assert.equal((await r.act(edit)).state, "offline");
  assert.deepEqual(await r.read(), saved);
  f.state.offline = false;
  assert.equal((await r.act(edit)).state, "connection-saved");
  assert.equal((await r.read()).saved?.dailyCents, 200);
  await r.act({ ...disconnect, generation: 2 });
  assert.deepEqual(await g.read(), prior);
  assert.equal((await r.read()).saved, null);
  privateResult(checked, saved, await f.bytes());
});

test("a pair saved without a controller shows nothing, is never checked and gives way only to newly typed keys", async t => {
  const f = await fixture(t);
  const legacy = await legacyRecord(f.input);
  const prior = await legacy.read();
  const original = await f.bytes(), before = f.checks.length;
  const split = await f.open();
  for (const port of [split.genius, split.openrouter]) {
    assert.deepEqual(await port.read(), unowned);
    await assert.rejects(port.act({ op: "refresh", generation: 1 }), /trivia_key_required/);
    await assert.rejects(port.act(disconnect), /generation_changed/);
    await port.act({ op: "skip", generation: 1 });
  }
  assert.deepEqual([f.checks.length, f.state.tokens], [before, 0]);
  const typed = await split.genius.act({ ...genius, generation: 1 });
  const confirm = { ...save, generation: 1, requestId: receipt("b"), checkId: typed.checkId };
  f.state.custody = false;
  await assert.rejects(split.genius.act(confirm), /unavailable/);
  f.state.custody = true;
  beforeRename(t, f.file, async () => { throw Error("interrupted migration"); });
  await assert.rejects(split.genius.act(confirm), /interrupted migration/);
  assert.equal(await f.bytes(), original);
  assert.deepEqual(await legacy.read(), prior);
  await split.genius.act(confirm);
  await split.dispose();
  await assert.rejects(legacy.read());
  const next = await f.open();
  assert.deepEqual(await next.genius.read(), { generation: 2, requestId: confirm.requestId, ending: "turn", saved: true });
  assert.deepEqual(await next.openrouter.read(), unowned);
  await assert.rejects(next.openrouter.act({ op: "refresh", generation: 1 }), /trivia_key_required/);
  assert.equal(f.checks.length, before);
  const offer = await next.openrouter.act({ ...router, generation: 1 });
  await next.openrouter.act({ ...save, ...preferences, checkId: offer.checkId, generation: 1, requestId: receipt("c") });
  assert.equal((await next.openrouter.read()).saved?.model, model);
  privateResult(await f.bytes());
  await writeFile(f.file, "{}");
  await assert.rejects(next.genius.read());
  await assert.rejects(next.openrouter.act({ ...disconnect, generation: 2 }));
  assert.equal(await f.bytes(), "{}");
});

test("a split record without a controller stays unusable for each service until its key is typed again", async t => {
  const f = await fixture(t);
  await saveBoth(f);
  const vault = await openTriviaVault(f.input), row = await vault.read();
  assert.ok(row);
  const records = JSON.parse(row.json), { generation } = row, format = "independent";
  for (const kind of ["genius", "router"]) {
    assert.equal(records[kind].controller, "1");
    delete records[kind].controller;
  }
  await vault.replace(await vault.withKey(async key =>
    ({ generation, format, ...vault.seal(key, format, generation, JSON.stringify(records)) })));
  const { genius: g, openrouter: r } = await f.open();
  const tokens = f.state.tokens, checks = f.checks.length;
  for (const port of [g, r]) {
    assert.deepEqual(await port.read(), unowned);
    await assert.rejects(port.act({ op: "refresh", generation: 1 }), /trivia_key_required/);
  }
  assert.deepEqual([f.state.tokens, f.checks.length], [tokens, checks]);
  const typed = await g.act({ ...genius, generation: 1 });
  await g.act({ ...save, generation: 1, requestId: receipt("c"), checkId: typed.checkId });
  assert.equal((await g.read()).saved, true);
  assert.deepEqual(await r.read(), unowned);
});

test("a transfer ends an unsaved check and stops a refresh before the stored key is opened or sent", async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const early = await g.act(genius);
  f.state.controller = "2";
  await assert.rejects(g.act({ ...save, checkId: early.checkId }), /trivia_check_expired/);
  await assert.rejects(f.bytes(), { code: "ENOENT" });
  const own = await g.act(genius);
  await g.act({ ...save, checkId: own.checkId });
  const { tokens } = f.state, bytes = await f.bytes();
  const original = f.input.channel.withKey;
  let calls = 0;
  f.input.channel.withKey = async (ref, generation, action) => {
    if (++calls === 2) f.state.controller = "3";
    return original(ref, generation, action);
  };
  await assert.rejects(g.act({ op: "refresh", generation: 1 }), /generation_changed/);
  assert.deepEqual([calls, f.state.tokens], [2, tokens]);
  assert.equal(await f.bytes(), bytes);
});

test("a transfer during the final rename leaves a key that no later controller can use", async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const offer = await g.act(genius);
  beforeRename(t, f.file, async () => { f.state.controller = "2"; });
  await g.act({ ...save, checkId: offer.checkId });
  const { tokens } = f.state;
  for (const controller of ["2", "3"]) { // Handed over, then handed back.
    f.state.controller = controller;
    for (const port of [g, (await f.open()).genius]) {
      assert.deepEqual(await port.read(), unowned);
      await assert.rejects(port.act({ op: "refresh", generation: 1 }), /trivia_key_required/);
    }
  }
  assert.equal(f.state.tokens, tokens);
});

test("expiry, skip, simultaneous commits and disposal cannot resurrect an earlier check or drop another save", async t => {
  const f = await fixture(t);
  const service = await f.open();
  const { genius: g, openrouter: r } = service;
  const old = await r.act(router);
  f.state.now += 16 * 60_000;
  await assert.rejects(r.act({ ...save, ...preferences, checkId: old.checkId }), /expired/);
  const skipped = await r.act(router);
  await r.act({ op: "skip", generation: 0 });
  await assert.rejects(r.act({ ...save, ...preferences, checkId: skipped.checkId }), /expired/);
  const [one, two] = await Promise.all([g.act(genius), r.act(router)]);
  await Promise.all([g.act({ ...save, checkId: one.checkId }), r.act({ ...save, ...preferences, checkId: two.checkId })]);
  assert.equal((await g.read()).saved, true);
  assert.equal((await r.read()).saved?.model, model);
  const refresh = await g.act({ op: "refresh", generation: 1 });
  assert.equal(refresh.state, "ok");
  service.dispose();
  await assert.rejects(g.act(disconnect), /disposed/);
  const reopened = await f.open();
  await assert.rejects(reopened.genius.act({ ...save, generation: 1, checkId: refresh.checkId, requestId: receipt("d") }), /expired/);
  assert.equal((await reopened.genius.read()).saved, true);
});

test("skip invalidates an unfinished check and an expired confirmation cannot commit after a delayed credit check", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let confirming = false;
  const service = await openTriviaConnections({
    ...f.input,
    async verifyToken(value) {
      started.resolve();
      await release.promise;
      return f.input.verifyToken(value);
    },
    async verifyKey(value) {
      if (confirming) f.state.now += 16 * 60_000;
      return f.input.verifyKey(value);
    },
  });
  t.after(() => service.dispose());
  const check = service.genius.act(genius);
  await started.promise;
  await service.genius.act({ op: "skip", generation: 0 });
  release.resolve();
  await assert.rejects(check, /expired/);
  const quote = await service.openrouter.act(router);
  confirming = true;
  await assert.rejects(service.openrouter.act({ ...save, ...preferences, checkId: quote.checkId }), /expired/);
  await assert.rejects(f.bytes(), { code: "ENOENT" });
});

test("an unavailable verifier cannot leak its input or leave an older replacement eligible", async t => {
  const f = await fixture(t);
  const service = await openTriviaConnections({
    ...f.input,
    async verifyToken(value) {
      if (value === geniusToken) throw Error(value);
      return "ok";
    },
    async verifyKey(value) { throw Error(value); },
  });
  t.after(() => service.dispose());
  const older = await service.genius.act({ ...genius, secret: "temporary" });
  assert.deepEqual(await service.genius.act(genius), { state: "offline" });
  assert.deepEqual(await service.openrouter.act(router), { state: "offline" });
  await assert.rejects(service.genius.act({ ...save, checkId: older.checkId }), /expired/);
  await assert.rejects(f.bytes(), { code: "ENOENT" });
});

test("skip cannot claim success after a save has begun its atomic replacement", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const checked = await g.act(genius);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  beforeRename(t, f.file, async () => {
    started.resolve();
    await finish.promise;
  });
  const saving = g.act({ ...save, checkId: checked.checkId });
  await started.promise;
  const skipping = assert.rejects(g.act({ op: "skip", generation: 0 }), /trivia_generation_changed/);
  try {
    assert.deepEqual(await g.read(), empty);
  } finally {
    finish.resolve();
  }
  assert.equal((await saving).state, "connection-saved");
  await skipping;
  assert.equal((await g.read()).requestId, save.requestId);
});

test("a stale skip cannot invalidate a current replacement check", async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const offer = await g.act(genius);
  await g.act({ ...save, checkId: offer.checkId });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const next = await openTriviaConnections({
    ...f.input,
    async verifyToken(value) {
      started.resolve();
      await finish.promise;
      return f.input.verifyToken(value);
    },
  });
  t.after(() => next.dispose());
  const replacement = next.genius.act({ ...genius, generation: 1 });
  await started.promise;
  try {
    await assert.rejects(next.genius.act({ op: "skip", generation: 0 }), /trivia_generation_changed/);
  } finally {
    finish.resolve();
  }
  assert.equal((await replacement).state, "ok");
  assert.equal((await g.read()).requestId, save.requestId);
});

test("refused keys expire, low credit blocks replacement but permits saved preference edits", async t => {
  const f = await fixture(t);
  const { openrouter: r } = await f.open();
  const declined = await r.act(router);
  const submit = { ...save, ...preferences, checkId: declined.checkId };
  f.state.management = true;
  assert.equal((await r.act(submit)).state, "rejected");
  f.state.management = false;
  await assert.rejects(r.act(submit), /expired/);
  let offer = await r.act(router);
  async function review(change: object = {}) {
    offer = await r.act({ ...submit, checkId: offer.checkId, ...change });
    assert.equal(offer.state, "review");
  }
  f.state.scope = false;
  f.state.remaining = null;
  await review();
  f.state.scope = true;
  f.state.remaining = 0.99;
  await review();
  f.state.remaining = 2;
  await review({ dailyCents: 0 });
  await review({ model: "unknown" });
  assert.equal((await r.act({ ...submit, checkId: offer.checkId })).state, "connection-saved");
  f.state.balance = 0;
  const replace = await r.act({ ...router, generation: 1 });
  const edit = { ...submit, requestId: receipt("c"), generation: 1, dailyCents: 200 };
  assert.equal((await r.act({ ...edit, checkId: replace.checkId })).state, "review");
  const refresh = await r.act({ op: "refresh", generation: 1 });
  assert.equal((await r.act({ ...edit, checkId: refresh.checkId })).state, "connection-saved");
  assert.equal((await r.read()).saved?.dailyCents, 200);
});

test("a new controller's first save removes the earlier sibling key and corruption fails closed", async t => {
  const f = await fixture(t);
  const { genius: g, openrouter: r } = await saveBoth(f);
  f.state.controller = "2";
  const typed = await r.act({ ...router, generation: 1 });
  await r.act({ ...save, ...preferences, generation: 1, requestId: receipt("c"), checkId: typed.checkId });
  assert.deepEqual(await g.read(), unowned);
  const row = await (await openTriviaVault(f.input)).read();
  assert.ok(row);
  assert.equal(JSON.parse(row.json).genius.credential, null);
  const bytes = await f.bytes();
  const record = JSON.parse(bytes);
  for (const broken of [bytes.slice(0, -1), JSON.stringify({ ...record, tag: "" }), JSON.stringify({ ...record, format: "unknown" })]) {
    await writeFile(f.file, broken);
    await assert.rejects(g.read());
    await assert.rejects(g.act(disconnect));
    assert.equal(await f.bytes(), broken);
  }
});

test("two writers on one lease cannot both replace the same generation", async t => {
  const f = await fixture(t);
  const a = (await f.open()).genius, b = (await f.open()).genius;
  const first = await a.act(genius), second = await b.act(genius);
  const results = await Promise.allSettled([
    a.act({ ...save, checkId: first.checkId }),
    b.act({ ...save, checkId: second.checkId, requestId: receipt("b") }),
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await a.read()).generation, 1);
  assert.deepEqual(await a.read(), await b.read());
});

test("a new check after rename survives the previous writer finishing and disposal drains a committed write", async t => {
  const f = await fixture(t);
  const service = await f.open();
  const g = service.genius;
  const first = await g.act(genius);
  const renamed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const rename = fs.promises.rename;
  t.after(() => { fs.promises.rename = rename; syncBuiltinESMExports(); });
  fs.promises.rename = async (source, target) => {
    await rename(source, target);
    if (target === f.file) {
      fs.promises.rename = rename;
      syncBuiltinESMExports();
      renamed.resolve();
      await finish.promise;
    }
  };
  syncBuiltinESMExports();
  const saving = g.act({ ...save, checkId: first.checkId });
  await renamed.promise;
  const second = await g.act({ ...genius, generation: 1 });
  finish.resolve();
  await saving;
  await g.act({ ...save, checkId: second.checkId, generation: 1, requestId: receipt("c") });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  beforeRename(t, f.file, async () => { started.resolve(); await release.promise; });
  const write = g.act({ ...disconnect, generation: 2 });
  await started.promise;
  let drained = false;
  const disposing = service.dispose().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  release.resolve();
  await disposing;
  assert.equal((await (await f.open()).genius.read()).saved, null);
  await write;
});

test("skipping a pending check during a disconnect cannot cancel the disconnect", async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const checked = await g.act(genius);
  await g.act({ ...save, checkId: checked.checkId });
  await g.act({ ...genius, generation: 1 });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = f.input.channel.withKey;
  let calls = 0;
  f.input.channel.withKey = async (ref, generation, action) => {
    if (++calls === 3) {
      started.resolve();
      await release.promise;
    }
    return original(ref, generation, action);
  };
  const write = g.act(disconnect);
  await started.promise;
  const skip = assert.rejects(g.act({ op: "skip", generation: 1 }), /generation_changed/);
  await g.read();
  release.resolve();
  await write;
  await skip;
  assert.equal((await g.read()).saved, null);
});

test("a delayed skip cannot consume a check staged for a later saved revision", async t => {
  const f = await fixture(t);
  const { genius: g } = await f.open();
  const checked = await g.act(genius);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  beforeRename(t, f.file, async () => { started.resolve(); await finish.promise; });
  const saving = g.act({ ...save, checkId: checked.checkId });
  await started.promise;
  const skipping = assert.rejects(g.act({ op: "skip", generation: 0 }), /generation_changed/);
  finish.resolve();
  await saving;
  const next = await g.act({ ...genius, generation: 1 });
  await skipping;
  assert.equal((await g.act({ ...save, checkId: next.checkId, generation: 1, requestId: receipt("d") })).state, "connection-saved");
});

test("a higher displayed question price requires review even at the same setup minimum", async t => {
  const f = await fixture(t);
  let questionCents = 22;
  const service = await openTriviaConnections({ ...f.input, verifyKey: async () => ({
    balanceCents: 100, allowanceCents: null,
    models: [{ id: model, name: "Studio", maxCents: 72, questionCents }],
  }) });
  t.after(() => service.dispose());
  const port = service.openrouter;
  const first = await port.act(router);
  questionCents = 23;
  const body = { ...save, ...preferences, checkId: first.checkId };
  const revised = await port.act(body);
  assert.equal(revised.state, "review");
  assert.equal(revised.check?.models[0].questionCents, 23);
  assert.deepEqual(await port.read(), empty);
  await assert.rejects(port.act(body), /expired/);
  await port.act({ ...body, requestId: receipt("e"), checkId: revised.checkId });
  assert.equal((await port.read()).saved?.check.models[0].questionCents, 23);
});
