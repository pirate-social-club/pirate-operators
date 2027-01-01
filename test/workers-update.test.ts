// The owner's command for the hosted Workers, against the stand-in for Cloudflare of managed-worker-update.fixture.mjs. No
// network, account or token. The package build is replaced here, except for the site with a Mailbox; test/managed-worker-build.test.ts runs the real one too.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { A, CANARY, NAMESPACE, ORIGIN, P, R, TID, TOKEN, pack, reply, root, uuid, world } from "../harness/managed-worker-update.fixture.mjs";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { build, codeDigest, explain, updateWorkers } from "../harness/workers-update.ts";
import { isShippedSource } from "../harness/linux-full-target/build-local-installation.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { collectorInstallation } from "./fixtures/collector-package.ts";

const profile = { publishing: { origin: ORIGIN, registrations: [{ body: { scope: { communityId: "0x" + "7".repeat(64) }, grant: { sha256: "0x" + "8".repeat(64) } } }] } };
const OLD = pack("old", { extra: profile }), NEW = pack("new", { extra: profile });
const HALF = pack("half", { extra: profile, code: { recognition: "// recognition old" } });
const both = [`upload recognition`, `upload publish`, `deploy recognition`, `deploy publish`];

function deployment(installed: typeof OLD) {
  const { prefix, bundles, recognitionPolicy } = installed.p;
  return { schema: "pirate.managed-web2-deployment-verified/1", profileHash: installed.hash, publishingDatabase: { id: uuid(11) },
    publishingWorker: { name: prefix, versionId: uuid(1), bundleSha256: bundles[0].sha256 },
    recognitionWorker: { name: prefix + "-recognition", versionId: uuid(2), bundleSha256: bundles[1].sha256,
      ...(recognitionPolicy ? { mailbox: { scriptName: R, className: "Mailbox", storage: "sqlite", namespaceId: NAMESPACE } } : {}) } };
}

/** An installed site: the folder that the first installation left, and its Workers. */
function site(next = NEW, installed = OLD) {
  const w = world({ old: installed, next }), folder = mkdtempSync(join(root, "first-")), dir = join(folder, "attempt-1/journal/publishing-break");
  mkdirSync(join(dir, "state"), { recursive: true });
  const put = (path: string, value: unknown) => writeFileSync(join(dir, path), JSON.stringify(value), { mode: 0o600 });
  put("config.json", { accountId: A, cloudTokenId: "e".repeat(32), bootstrapTokenId: "f".repeat(32), packageDir: installed.dir, stateDir: join(dir, "state"), profileHash: installed.hash });
  put("state/deployment-verified.json", deployment(installed));
  // An attempt that ended before it created anything.
  mkdirSync(join(folder, "attempt-2/journal/publishing-break/state"), { recursive: true });
  w.state = join(dir, "workers-update-" + P, "state"); // The stand-in checks there that a plan is saved before each write.
  const s = { w, folder, said: [] as string[], built: 0, hang: false, healthy: () => true };
  const fetcher = async (url: string, options: any) => {
    if (!String(url).startsWith(ORIGIN)) return w.fetch(url, options);
    assert(!JSON.stringify(options.headers).includes(TOKEN));
    const good = s.healthy();
    if (s.hang) return new Promise(() => {});
    return good ? reply(200, { service: "pirate-managed-web2/1", profileHash: installed.hash }) : reply(503, { error: CANARY });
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

const selected = { extra: { ...profile, recognitionPolicy: { kind: "hns-primary" } } };
const original = pack("old", selected), release = pack("new", selected);
const binding = (version: any) => version.bindings.find((b: any) => b.name === "RECOGNITION_MAILBOX");
for (const stage of ["install", "current", "applied"] as const) {
  test("same code cannot substitute a version or Mailbox at " + stage, async () => {
    const f = site(stage === "current" ? original : release, original), { w } = f;
    w.versionOf(R).exports_reconciliation = { created: ["Mailbox"], warnings: [], info: [] };
    if (stage === "applied") assert.equal((await f.start()).status, "updated");
    const before = [...w.writes];
    const refusal = stage === "applied" ? "new_version_unexpected" : "original_version_unknown";
    binding(w.versionOf(R)).namespace_id = "8".repeat(32);
    await stops(f.start(), stage === "applied" ? "new_version_changes_more_than_the_script" : "mailbox_unexpected");
    binding(w.versionOf(R)).namespace_id = NAMESPACE;
    for (const name of [R, P]) {
      const saved = w.serving(name), version = { ...structuredClone(w.versionOf(name)), id: uuid(w.ids++), number: w.number++ };
      delete version.exports_reconciliation;
      w.workers[name].versions[version.id] = version;
      w.push(name, version.id);
      await stops(f.start(), refusal);
      if (name === R) {
        binding(version).namespace_id = "8".repeat(32);
        await stops(f.start(), refusal);
      }
      w.push(name, saved);
      delete w.workers[name].versions[version.id];
    }
    assert.deepEqual(w.writes, before);
    assert.equal((await f.start()).status, stage === "install" ? "updated" : "current");
  });
}

test("a changed Mailbox report invalidates current even when the receipt still names the live version", async () => {
  const f = site(release, original);
  await f.start();
  f.w.versionOf(R).exports_reconciliation.updated = ["Mailbox"];
  await stops(f.start(), "upload_changes_the_mailbox");
  assert.deepEqual(f.w.writes, both);
});

test("a missing original Mailbox or a changed original version stops recovery before any write", async () => {
  const f = site(release, original), file = join(f.w.state, "../../state/deployment-verified.json");
  const put = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  put({ ...deployment(original), recognitionWorker: { ...deployment(original).recognitionWorker, mailbox: undefined } });
  await stops(f.start(), "mailbox_unexpected");
  assert.deepEqual(f.w.calls, []);
  const proof = deployment(original);
  put(proof);
  const cut = new Promise<void>(done => {
    f.w.hooks.deployed = (name: string) => { if (name === P) { done(); throw new Error("power cut"); } };
  });
  await Promise.race([cut, f.start().then(() => assert.fail("not cut"))]);
  f.w.hooks = {};
  put({ ...proof, recognitionWorker: { ...proof.recognitionWorker, versionId: uuid(90) } });
  await stops(f.start(), "original_version_unknown");
  assert(!readdirSync(f.w.state).includes("applied-1.json"));
  assert.deepEqual(f.w.writes, both);
  put(proof);
  assert.equal((await f.start()).status, "current");
});

test("current cannot return an applied receipt that names another original", async () => {
  const f = site(release, original);
  await f.start();
  const path = join(f.w.state, "applied-1.json"), receipt = JSON.parse(readFileSync(path, "utf8"));
  receipt.workers.recognition.installed.version = uuid(91);
  writeFileSync(path, JSON.stringify(receipt));
  await stops(f.start(), "receipt_names_other_workers");
  assert.deepEqual(f.w.writes, both);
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
  // The new code stays, but neither run calls that a success.
  for (const changed of [[R, P], []]) assert.deepEqual((await stops(g.start(), "publishing_does_not_answer")).changed, changed);
  assert.deepEqual([g.serving(), g.w.writes], [code(NEW), both]);
  g.s.healthy = () => true;
  assert.equal((await g.start()).status, "current");
});

test("a way back that is cut at any point is finished by the next run, with another token", async () => {
  // The two deployments of the way back, and the read before its record.
  for (const at of [P, R, "record"]) {
    const f = site();
    f.s.healthy = () => f.w.serving(P) === uuid(1);
    let back = 0;
    const cut = new Promise<void>(done => {
      const power = () => { done(); throw new Error("power cut"); };
      f.w.hooks.deployed = (name: string) => { if (f.w.serving(name) !== uuid(name === P ? 1 : 2)) return; back++; if (at === name) power(); };
      f.w.hooks.answer = () => { if (at === "record" && back === 2) power(); };
    });
    await Promise.race([cut, f.start().then(() => assert.fail("not cut"), e => { throw e; })]);
    f.w.hooks = {};
    f.w.token = { id: "9".repeat(32) };
    // The next run ends the way back, and then tries this release again. It is still bad, so the old code is back again.
    await stops(f.start(), "new_workers_do_not_answer");
    assert.deepEqual(f.serving(), code(OLD), at);
    f.s.healthy = () => true;
    assert.equal((await f.start()).status, "updated", at);
    assert.deepEqual(f.serving(), code(NEW));
  }
});

test("after a cut before the site was answered, the next run asks again and decides", async () => {
  for (const good of [true, false]) for (const receipt of [true, false]) {
    const f = site();
    // The cut comes in the wait, or already between the last deployment and its record.
    const cut = new Promise<void>(done => {
      if (receipt) f.s.healthy = () => { if (f.w.serving(P) === uuid(1)) return true; done(); f.s.hang = true; return false; };
      else f.w.hooks.deployed = (name: string) => { if (name === P) { done(); throw new Error("power cut"); } };
    });
    await Promise.race([cut, f.start().then(() => assert.fail("not cut"))]);
    f.w.hooks = {}; f.s.hang = false; f.w.token = { id: "9".repeat(32) };
    f.s.healthy = () => good || f.w.serving(P) === uuid(1);
    if (good) {
      assert.equal((await f.start()).status, "current");
      // Once it has answered, a later fault of the site takes no code back.
      f.s.healthy = () => false;
      await stops(f.start(), "publishing_does_not_answer");
      assert.deepEqual(f.serving(), code(NEW));
    } else {
      assert.equal((await stops(f.start(), "new_workers_do_not_answer")).rolledBack, true);
      assert.deepEqual(f.serving(), code(OLD));
    }
  }
});

test("one lost answer before the update does not switch the way back off", async () => {
  const f = site();
  let asked = 0;
  f.s.healthy = () => ++asked > 1 && f.w.serving(P) === uuid(1);
  assert.equal((await stops(f.start(), "new_workers_do_not_answer")).rolledBack, true);
  assert.deepEqual(f.serving(), code(OLD));
});

test("two sites with their config files in one folder do not touch each other's updates", async () => {
  const f = site(), dir = join(f.w.state, "../.."), other = pack("other", { extra: profile, prefix: "pirate-v1-other" }), file = join(dir, "other.json");
  const cut = new Promise<void>(done => { f.w.hooks.deployed = (name: string) => { if (name === P) { done(); throw new Error("power cut"); } }; });
  await Promise.race([cut, f.start().then(() => assert.fail("not cut"))]);
  f.w.hooks = {};
  mkdirSync(join(dir, "other-state"));
  const put = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  put(file, { ...JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), packageDir: other.dir, stateDir: join(dir, "other-state"), profileHash: other.hash });
  put(join(dir, "other-state/deployment-verified.json"), deployment(other));
  const home = join(f.w.state, ".."), files = () => readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map(name => [name, statSync(join(home, name)).mtimeMs]);
  const before = files(), writes = [...f.w.writes];
  let tokens = 0;
  const start = () => updateWorkers({ install: file, workers: codeDigest() }, { fetch: f.w.fetch, wait: async () => {}, say: () => {}, token: async () => { tokens++; return TOKEN; },
    build: async input => { const { directory } = JSON.parse(readFileSync(input, "utf8")); mkdirSync(directory); cpSync(other.dir, join(directory, "deployment"), { recursive: true }); } });
  // The stand-in's account has only the first site, so this run ends when it looks for its own Workers.
  await stops(start(), "worker_not_found");
  assert.deepEqual([files(), f.w.writes, tokens], [before, writes, 1]);
  // The first site's records under the name of the other one are refused before anything is asked.
  rmSync(join(dir, "workers-update-pirate-v1-other/state"), { recursive: true });
  cpSync(f.w.state, join(dir, "workers-update-pirate-v1-other/state"), { recursive: true });
  await stops(start(), "state_of_another_site");
  assert.deepEqual([files(), f.w.writes, tokens], [before, writes, 1]);
  assert.deepEqual([(await f.start()).status, f.s.built], ["current", 1]);
});

test("an older account with more than one page of Workers, versions and queues is updated", async () => {
  const f = site(), hex = (n: number) => n.toString(16).padStart(32, "0");
  f.w.others = Array.from({ length: 230 }, (_, i) => ({ id: hex(i + 1000), name: "other-" + i }));
  f.w.queues.unshift(...Array.from({ length: 130 }, (_, i) => ({ queue_id: hex(i + 5000), queue_name: "other-" + i, producers: [], consumers: [] })));
  for (const name of [P, R]) {
    const k = f.w.workers[name], now = f.w.versionOf(name);
    now.number = 151;
    k.versions = { ...Object.fromEntries(Array.from({ length: 150 }, (_, i) => [uuid(i + 1000), { ...now, id: uuid(i + 1000), number: i + 1 }])), [now.id]: now };
  }
  f.w.number = 200; f.w.ids = 3000;
  assert.equal((await f.start()).status, "updated");
  assert.deepEqual(f.serving(), code(NEW));
  // A newer version of somebody else is seen on the last page too.
  const g = site(), k = g.w.workers[P], now = g.w.versionOf(P);
  for (let i = 0; i < 120; i++) k.versions[uuid(i + 1000)] = { ...now, id: uuid(i + 1000), number: i < 119 ? -i : 9 };
  await stops(g.start(), "a_newer_version_exists");
});

test("a package folder that a power cut left with an empty file is built again", async () => {
  const f = site();
  await f.start();
  const folder = readdirSync(join(f.w.state, "..")).find(name => name.startsWith("package-"))!;
  writeFileSync(join(f.w.state, "..", folder, "deployment/worker/worker.mjs"), "");
  assert.deepEqual([(await f.start()).status, f.s.built], ["current", 2]);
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

// A site with a Handshake address: its recognition Worker has a Mailbox, and its package holds a policy of the host that has
// long expired. Ways this can fail: the package cannot be built again; it is built without the Mailbox; an expired policy
// opens the way for a first installation; the policy of another or a changed package is taken; the owner is told to repeat.
async function mailboxSite(t: test.TestContext) {
  const day = 86_400_000, before = Date.now() - 30 * day;
  t.mock.timers.enable({ apis: ["Date"], now: before });
  const { selected } = await collectorInstallation({ prefix: P, expiresAt: before + day });
  const made = await managedWeb2ServicesPackage(selected, "owned"), dir = await writeManagedWeb2ServicesPackage(join(mkdtempSync(join(root, "mailbox-")), "package"), made);
  t.mock.timers.reset();
  // The first installation ran older code of both Workers.
  const file = join(dir, "managed-web2-package.json"), p = JSON.parse(readFileSync(file, "utf8")), scripts: Record<string, string> = {};
  for (const [i, role] of ["publish", "recognition"].entries()) {
    const path = join(dir, p.bundles[i].path);
    scripts[role] = readFileSync(path, "utf8") + "\n// older\n";
    writeFileSync(path, scripts[role]!);
    Object.assign(p.bundles[i], { sha256: hashText(scripts[role]!), bytes: Buffer.byteLength(scripts[role]!) });
  }
  writeFileSync(file, canonical(p));
  const old = { dir, p, code: (role: string) => scripts[role]!, hash: hashText(canonical(p)) }, w = world({ old, next: old }), origin = p.publishing.origin as string;
  const set = (name: string, key: string, text: string) => { w.versionOf(name).bindings.find((b: any) => b.name === key).text = text; };
  for (const [name, role] of [[P, "publishing"], [R, "recognition"]] as const) {
    set(name, "MANAGED_CONFIGURATION_DIGEST", p.configurationDelivery[role]);
    set(name, "SERVICE_CONFIGURATION_TRUST_JSON", JSON.stringify(p.trust));
  }
  set(P, "SERVICE_ORIGIN", origin);
  for (const [id, folder] of [[uuid(11), "migrations"], [uuid(12), "recognition-migrations"]] as const)
    w.dbs[id].ledger = readdirSync(join(dir, folder)).sort().map((name, i) => ({ id: i + 1, name, hash: createHash("sha256").update(readFileSync(join(dir, folder, name))).digest("hex") }));
  const folder = mkdtempSync(join(root, "first-")), state = join(folder, "state");
  mkdirSync(state);
  const put = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  put(join(folder, "config.json"), { accountId: A, cloudTokenId: "e".repeat(32), bootstrapTokenId: "f".repeat(32), packageDir: dir, stateDir: state, profileHash: old.hash });
  put(join(state, "deployment-verified.json"), deployment(old));
  w.state = join(folder, "workers-update-" + P, "state");
  const start = () => updateWorkers({ install: folder, workers: codeDigest() }, { wait: async () => {}, token: async () => TOKEN, say: () => {}, build,
    fetch: (async (url: string, options: any) => String(url).startsWith(origin) ? reply(200, { service: "pirate-managed-web2/1", profileHash: old.hash }) : w.fetch(url, options)) as unknown as typeof fetch });
  return { selected, made, dir, p, old, w, folder, start };
}

test("a site with a Mailbox gets the new code from the real package build, long after its host policy expired", { timeout: 150_000 }, async t => {
  const { selected, made, dir, p, old, w, folder, start } = await mailboxSite(t);
  const mailbox = () => { const v = w.versionOf(R); return [v.exports, v.bindings.find((b: any) => b.name === "RECOGNITION_MAILBOX")]; }, was = structuredClone(mailbox());
  // A first installation still needs a policy that is valid now.
  await assert.rejects(managedWeb2ServicesPackage(selected, "owned"), /managed_host_policy_changed/);
  const done = await start();
  assert.deepEqual([done.status, done.changed, w.writes], ["updated", [R, P], both]);
  assert.deepEqual(mailbox(), was);
  const code = [P, R].map(name => hashText(Buffer.from(w.versionOf(name).modules[0].content_base64, "base64").toString()));
  assert.deepEqual(code, made.profile.bundles.map(b => b.sha256));
  const home = join(folder, "workers-update-" + P), built = JSON.parse(readFileSync(join(home, readdirSync(home).find(name => name.startsWith("package-"))!, "deployment/managed-web2-package.json"), "utf8"));
  assert.deepEqual([built.recognitionPolicy, built.configurationDelivery], [p.recognitionPolicy, p.configurationDelivery]);
  assert.equal((await start()).status, "current");

  // The policy comes only from the whole installed package with this digest, and only for the same values.
  const { packageInputs } = await import("../harness/workers-update.ts"), installed = { packageDir: dir, profileHash: old.hash }, inputs = packageInputs(p);
  const refused = async (reason: string, input: object) => {
    const path = join(mkdtempSync(join(root, "input-")), "input.json");
    writeFileSync(path, JSON.stringify({ directory: join(path, "../made"), ...input }), { mode: 0o600 });
    await assert.rejects(build(path), (e: any) => { assert.equal(e.more.reason, reason); return true; });
  };
  await Promise.all([
    refused("collector_selection_unexpected", { inputs }),
    refused("collector_selection_unexpected", { inputs: { ...inputs, recognitionPolicy: p.recognitionPolicy } }),
    refused("managed_host_policy_changed", { inputs: { ...inputs, installation: selected.installation } }),
    refused("managed_installed_package_differs", { inputs: { ...inputs, installation: selected.installation }, installed }),
    refused("managed_installed_package_differs", { inputs: { ...inputs, planId: hashText("another") }, installed }),
    refused("managed_installed_package_differs", { inputs: { ...inputs, prefix: "pirate-another" }, installed }),
    refused("managed_web2_package_changed", { inputs, installed: { ...installed, profileHash: hashText("another") } }),
  ]);
  writeFileSync(join(dir, "worker/recognition.mjs"), "changed");
  await refused("managed_web2_bundle_digest_mismatch", { inputs, installed });
});

test("a refusal about the Mailbox never tells the owner to repeat the command", async t => {
  const f = await mailboxSite(t);
  f.w.hooks.upload = (v: any, name: string) => { if (name === R) v.exports_reconciliation.created = ["Mailbox"]; };
  const upload = await stops(f.start(), "update_failed");
  assert.deepEqual([upload.cause.code, upload.rolledBack, f.w.serving(R)], ["upload_changes_the_mailbox", true, uuid(2)]);
  assert(!f.w.writes.some((x: string) => x.startsWith("deploy")));
  f.w.hooks = {};
  f.w.versionOf(R).exports.Mailbox.storage = "legacy-kv";
  const live = await stops(f.start(), "mailbox_unexpected");
  for (const { next } of [upload, live]) { assert.match(next, /Mailbox/); assert.match(next, /Do not repeat/); }
  assert.match(upload.next, /^The old code serves again\./);
});
