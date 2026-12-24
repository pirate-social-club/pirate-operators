// The owner's command for the hosted Workers, against the stand-in for Cloudflare of managed-worker-update.fixture.mjs. No
// network, account or token. The package build is replaced here; test/managed-worker-build.test.ts runs the real one.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { A, CANARY, ORIGIN, P, R, TID, TOKEN, pack, reply, root, uuid, world } from "../harness/managed-worker-update.fixture.mjs";
import { codeDigest, explain, updateWorkers } from "../harness/workers-update.ts";
import { isShippedSource } from "../harness/linux-full-target/build-local-installation.ts";

const profile = { publishing: { origin: ORIGIN, registrations: [{ body: { scope: { communityId: "0x" + "7".repeat(64) }, grant: { sha256: "0x" + "8".repeat(64) } } }] } };
const OLD = pack("old", { extra: profile }), NEW = pack("new", { extra: profile });
const HALF = pack("half", { extra: profile, code: { recognition: "// recognition old" } });
const both = [`upload recognition`, `upload publish`, `deploy recognition`, `deploy publish`];

/** An installed site: the folder that the first installation left, and its Workers. */
function site(next = NEW) {
  const w = world({ old: OLD, next }), folder = mkdtempSync(join(root, "first-")), dir = join(folder, "attempt-1/journal/publishing-break");
  mkdirSync(join(dir, "state"), { recursive: true });
  const put = (path: string, value: unknown) => writeFileSync(join(dir, path), JSON.stringify(value), { mode: 0o600 });
  put("config.json", { accountId: A, cloudTokenId: "e".repeat(32), bootstrapTokenId: "f".repeat(32), packageDir: OLD.dir, stateDir: join(dir, "state"), profileHash: OLD.hash });
  put("state/deployment-verified.json", { profileHash: OLD.hash, publishingDatabase: { id: uuid(11) } });
  // An attempt that ended before it created anything.
  mkdirSync(join(folder, "attempt-2/journal/publishing-break/state"), { recursive: true });
  w.state = join(dir, "workers-update/state"); // The stand-in checks there that a plan is saved before each write.
  const s = { w, folder, said: [] as string[], built: 0, healthy: () => true };
  const fetcher = async (url: string, options: any) => {
    if (!String(url).startsWith(ORIGIN)) return w.fetch(url, options);
    assert(!JSON.stringify(options.headers).includes(TOKEN));
    return s.healthy() ? reply(200, { service: "pirate-managed-web2/1", profileHash: OLD.hash }) : reply(503, { error: CANARY });
  };
  const start = (workers = codeDigest()) => updateWorkers({ install: folder, workers }, { fetch: fetcher as unknown as typeof fetch, wait: async () => {},
    token: async () => TOKEN, say: line => { s.said.push(line); },
    build: async input => { s.built++; const { directory, inputs } = JSON.parse(readFileSync(input, "utf8")); assert.equal(inputs.prefix, P);
      mkdirSync(directory); cpSync(next.dir, join(directory, "deployment"), { recursive: true }); } });
  const serving = () => [R, P].map(name => Buffer.from(w.versionOf(name).modules[0].content_base64, "base64").toString());
  return { ...s, s, start, serving };
}
const code = (p: typeof OLD) => [p.code("recognition"), p.code("publish")];
async function stops(run: Promise<unknown>, error: string) {
  const caught = await run.then(() => assert.fail("not refused"), e => e), answer = explain(caught) as Record<string, any>;
  assert.equal(answer.error, error, caught?.stack);
  assert(answer.next);
  assert(!JSON.stringify(answer).includes(TOKEN) && !JSON.stringify(answer).includes(CANARY));
  return answer;
}

test("both old Workers get the new code, and everything else of them stays", async () => {
  const f = site(), kept = () => [P, R].map(name => { const { bindings, limits, compatibility_date } = f.w.versionOf(name); return { bindings, limits, compatibility_date, crons: f.w.workers[name].crons, domains: f.w.workers[name].domains }; });
  const before = structuredClone([kept(), f.w.queues, f.w.dbs, f.w.routes]), done = await f.start();
  assert.deepEqual([done.status, done.changed, f.w.writes], ["updated", [R, P], both]);
  assert.deepEqual(f.serving(), code(NEW));
  assert.deepEqual([kept(), f.w.queues, f.w.dbs, f.w.routes], before);
  assert.match(done.receipt!, /^[0-9a-f]{64}$/);
  assert(["Workers Scripts: Edit", "D1: Read", "Queues: Read", "Workers R2 Storage: Read", A].every(text => f.said.join("\n").includes(text)));
  // The token is in no file and in no line, and every file is private.
  for (const name of readdirSync(f.folder, { recursive: true, encoding: "utf8" })) {
    const path = join(f.folder, name), info = statSync(path);
    assert.equal(info.mode & 0o077, 0, name);
    if (info.isFile()) assert(!readFileSync(path, "utf8").includes(TOKEN), name);
  }
  assert(!f.said.join("\n").includes(TOKEN));
});

test("current Workers are left alone, also on a second run", async () => {
  const fresh = site(OLD);
  assert.deepEqual([(await fresh.start()).status, fresh.w.writes], ["current", []]);
  const f = site(), first = await f.start(), again = await f.start();
  assert.deepEqual([again.status, again.changed, again.receipt, again.versions], ["current", [], first.receipt, first.versions]);
  assert.deepEqual([f.w.writes, f.s.built], [both, 1]);
});

test("only the one old Worker is changed", async () => {
  const f = site(HALF), done = await f.start();
  assert.deepEqual([done.changed, f.w.writes, f.w.serving(R)], [[P], ["upload publish", "deploy publish"], uuid(2)]);
});

test("every missing right is named before anything is changed", async () => {
  const cases: [RegExp | "write", string][] = [["write", "Workers Scripts: Edit"], [/\/workers\/workers\?/, "Workers Scripts: Edit"], [/\/d1\/database\/[^/]+$/, "D1: Read"],
    [/\/queues/, "Queues: Read"], [/\/r2\//, "Workers R2 Storage: Read"]];
  for (const [path, right] of cases) {
    const f = site();
    if (path === "write") f.w.writer = false; else f.w.hooks.before = (_: string, at: string) => path.test(at) ? "refuse" : undefined;
    assert.deepEqual((await stops(f.start(), "token_lacks_rights")).missing, [right]);
    assert.deepEqual(f.w.writes, []);
  }
  const f = site();
  f.w.writer = false; f.w.hooks.before = (_: string, at: string) => /\/queues|\/r2\//.test(at) ? "refuse" : undefined;
  assert.deepEqual((await stops(f.start(), "token_lacks_rights")).missing, ["Workers Scripts: Edit", "Queues: Read", "Workers R2 Storage: Read"]);
  const query = site();
  query.w.hooks.before = (_: string, at: string) => at.endsWith("/query") ? "refuse" : undefined;
  assert.match((await stops(query.start(), "provider_refused")).next, /D1: Edit/);
  assert.deepEqual(query.w.writes, []);
});

test("a token of the first installation, one that lasts, and tools of another release are refused", async () => {
  const f = site(), day = 86_400_000, until = (ms: number) => ({ expires_on: new Date(Date.now() + ms).toISOString() });
  for (const [token, error] of [[{ id: "e".repeat(32) }, "token_of_the_first_installation"], [{ id: "f".repeat(32) }, "token_of_the_first_installation"],
    [{ expires_on: undefined }, "token_must_end_within_a_week"], [until(30 * day), "token_must_end_within_a_week"], [until(60_000), "token_ends_too_soon"], [{ status: "disabled" }, "token_not_accepted"]] as const) {
    f.w.token = token;
    await stops(f.start(), error);
  }
  f.w.calls.length = 0;
  await stops(f.start("0".repeat(64)), "tools_of_another_release");
  assert.deepEqual([f.w.calls, f.w.writes], [[], []]);
});

test("a refusal at the second Worker brings the first one back, and a second run goes on", async () => {
  for (const at of ["upload", "deploy"]) {
    const f = site();
    f.w.hooks.before = (method: string, path: string) => method === "POST" && (at === "deploy" ? path.endsWith(`/${P}/deployments`) : path.endsWith("1".repeat(32) + "/versions")) ? "refuse" : undefined;
    const answer = await stops(f.start(), "update_failed");
    assert.equal(answer.rolledBack, true);
    assert.match(answer.next, /^The old code serves again\. The token lacks this right: Workers Scripts: Edit/);
    assert.deepEqual(f.serving(), code(OLD));
    delete f.w.hooks.before;
    assert.equal((await f.start()).status, "updated");
    assert.deepEqual(f.serving(), code(NEW));
  }
});

test("after a power cut at any write, a second run with another token finishes the update", async () => {
  // The write that Cloudflare still did, and the ones that the second run needs.
  for (const [hook, name] of [["uploaded", R], ["uploaded", P], ["deployed", R], ["deployed", P]] as const) {
    const f = site();
    const cut = new Promise<void>(done => { f.w.hooks[hook] = (at: string) => { if (at === name) { done(); throw new Error("power cut"); } }; });
    await Promise.race([cut, f.start().then(() => assert.fail("not cut"))]);
    f.w.hooks = {};
    f.w.token = { id: "9".repeat(32) };
    const done = await f.start(), last = hook === "deployed" && name === P;
    assert.deepEqual([done.status, f.serving()], [last ? "current" : "updated", code(NEW)], hook + name);
    assert.match(done.receipt!, /^[0-9a-f]{64}$/);
    assert.equal((await f.start()).status, "current");
  }
});

test("an unanswered upload of somebody else stops the command", async () => {
  const f = site(), foreign = { ...structuredClone(f.w.versionOf(P)), id: uuid(77), number: 5, annotations: { "workers/message": "managed-worker-update " + "0".repeat(16) } };
  f.w.workers[P].versions[foreign.id] = foreign;
  await stops(f.start(), "a_newer_version_exists");
  assert.deepEqual(f.w.writes, []);
});

test("new Workers that do not answer the site go back, unless they did not answer before either", async () => {
  const f = site();
  f.s.healthy = () => f.w.serving(P) === uuid(1);
  assert.equal((await stops(f.start(), "new_workers_do_not_answer")).rolledBack, true);
  assert.deepEqual(f.serving(), code(OLD));
  const g = site();
  g.s.healthy = () => false;
  assert.equal((await g.start()).status, "updated");
  assert.match(g.said.join("\n"), /did not answer the site before the update/);
});

test("an unexpected error gives a fixed answer", () => {
  assert.equal(explain(new Error(`bad header Bearer ${TOKEN}`)).error, "workers_update_unconfirmed");
  assert(!JSON.stringify(explain(new Error(TOKEN))).includes(TOKEN));
  assert.equal(TID.length, 32);
});

test("the end of a site upgrade names the command only when the Workers' code differs", async () => {
  const pins = "harness/managed-configuration-delivery.ts";
  assert(isShippedSource(pins));
  const release = (name: string, text?: string | Buffer) => {
    const at = join(mkdtempSync(join(root, "release-")), name);
    mkdirSync(join(at, "source/harness"), { recursive: true });
    if (text !== undefined) writeFileSync(join(at, "source", pins), text);
    return at;
  };
  const now = readFileSync(join(import.meta.dirname, "..", pins)), next = release("new", now);
  assert.equal(createHash("sha256").update(now).digest("hex"), codeDigest());
  const ask = async (prior: string, root: string) => JSON.parse((await promisify(execFile)("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("cli", sys.argv[1])
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
print(json.dumps(cli.workers(sys.argv[2], {"root": sys.argv[3], "sourceHead": "c" * 40})))`,
    join(import.meta.dirname, "../deploy/linux/web2-upgrade-host-cli.py"), prior, root])).stdout) as { workers?: Record<string, string> };
  assert.deepEqual(await ask(release("same", now), next), {});
  assert.deepEqual(await ask(release("old", "earlier"), release("without")), {});
  for (const [prior, reason] of [[release("changed", "earlier"), "worker_code_changed"], [release("before"), "earlier_worker_code_unknown"]] as const) {
    const { workers } = await ask(prior, next);
    assert.deepEqual([workers!.reason, workers!.sourceHead], [reason, "c".repeat(40)]);
    assert(workers!.command!.endsWith(` --workers ${codeDigest()}`));
  }
});
