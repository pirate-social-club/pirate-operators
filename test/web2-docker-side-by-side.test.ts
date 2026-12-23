/** A start asks Docker its independent questions side by side and uses one answer
 * where nothing happened in between. Ways this could go wrong, written before
 * the code:
 * - records saved side by side lose their order, so the history no longer reads back;
 * - after one failed question another still runs when the start gives up;
 * - a failed question is waited for until the other one's limit;
 * - an answer that this controller never gave is taken for a check;
 * - a container is started without its own authority check right before it;
 * - a start is reported from the answer given before it;
 * - a foreign writer or a changed image is no longer noticed. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireOperation, createJSON, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, evidenceId } from "../deploy/linux/installed-records.ts";
import { createLocalController, type InstalledTarget } from "../deploy/linux/local-target-controller.ts";

const id = hash("container"), image = "sha256:" + hash("image");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "side-by-side-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "docker-config", "resources", "output", "data", "maintenance"])
    await mkdir(join(root, name), { mode: 0o700 });
  const socket = join(root, "docker.sock"), server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const Config = { Image: image, User: "1000:1000", Entrypoint: ["fixture"],
    Labels: { "io.pirate.installation": "side-by-side", "io.pirate.resource": "application" } };
  const container = { Id: id, Name: "/fixture-app", Image: image, Config,
    HostConfig: { Privileged: false, ReadonlyRootfs: true, PidMode: "", RestartPolicy: { Name: "no" }, CapDrop: ["ALL"] },
    Mounts: [{ Type: "bind", Source: join(root, "data"), Destination: "/data", RW: true }],
    State: { Status: "running", Running: true, Pid: 7, StartedAt: "2026-01-01T00:00:00Z" } };
  const state = join(root, "state.json"), log = join(root, "docker.log"), script = join(root, "docker.mjs");
  const set = (value: { rows: unknown[]; slow?: Record<string, number>; fail?: string }) => writeFile(state, JSON.stringify(value));
  await set({ rows: [container] });
  await writeFile(log, "");
  await writeFile(script, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(6), what = args[0] === "container" ? args[1] : args[0];
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
appendFileSync(${JSON.stringify(log)}, "begin " + what + " " + process.pid + "\\n");
await new Promise((resolve) => setTimeout(resolve, state.slow?.[what] ?? 0));
if (state.fail === what) process.exit(7);
if (what === "info") console.log(JSON.stringify({ ID: "fixture-daemon", Name: ${JSON.stringify(hostname())}, OSType: "linux", Architecture: "x86_64", Driver: "overlay2" }));
if (what === "ls") console.log(state.rows.map((row) => row.Id).join("\\n"));
if (what === "inspect") for (const row of state.rows) console.log(JSON.stringify(row));
if (what === "start") {
  state.rows[0].State = { ...state.rows[0].State, Status: "running", Running: true, Pid: 9, StartedAt: "2026-01-02T00:00:00Z" };
  writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
}
appendFileSync(${JSON.stringify(log)}, "end " + what + "\\n");
`, { mode: 0o700 });
  const holder = await processIdentity(process.pid);
  assert(holder);
  const control = join(root, "control"), lease = await acquireOperation(control, "side-by-side", "side-by-side", {}, holder.pidNamespace);
  await createJSON(join(root, "resources"), evidenceId("application"), { id, key: "application" });
  const target: InstalledTarget = {
    installationId: "side-by-side", daemonId: "fixture-daemon", docker: script, dockerSha256: hash(await readFile(script)),
    socket, dockerConfig: join(root, "docker-config"), stateRoot: root, maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"), outputDirectory: join(root, "output"), cwd: root,
    environment: { HOME: process.env.HOME }, hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
    containers: [{ key: "application", name: "fixture-app", imageId: image, configurationDigest: canonicalDigest(Config),
      ingress: false, user: "1000:1000", argv: ["fixture"], roles: ["application"], network: hash("network"), ports: [],
      mounts: [{ source: join(root, "data"), target: "/data", readOnly: false }] }],
  };
  const controller = await createLocalController(target, lease, { answerSeconds: 30, noticeMs: 60_000, notice() {} });
  t.after(() => controller.dispose());
  return { root, control, lease, controller, container, set,
    async asked() { const rows = (await readFile(log, "utf8")).split("\n").filter(Boolean); await writeFile(log, ""); return rows; } };
}
const never = () => new AbortController().signal;
const begun = (rows: string[]) => rows.filter((row) => row.startsWith("begin")).map((row) => row.split(" ")[1]);

/** The chain as the retained-operation reader walks it. */
async function history(control: string, count: number) {
  const document = async (name: string) => { const text = await readFile(join(control, name), "utf8"); return { sha256: hash(text), value: JSON.parse(text) }; };
  const { readdir } = await import("node:fs/promises"), names = (await readdir(control)).filter((x) => x.endsWith(".json"));
  assert(!(await readdir(control)).some((x) => x.startsWith(".unfinished")));
  const intent = await document(names.find((x) => x.startsWith("intent-"))!);
  const rows = (await Promise.all(names.filter((x) => /^[a-f0-9]{64}-\d{4}-/.test(x)).map(document))).sort((a, b) => a.value.sequence - b.value.sequence);
  assert(rows.length >= count);
  let previous = intent.sha256;
  rows.forEach((row, index) => { assert.deepEqual([row.value.sequence, row.value.previous], [index + 1, previous]); previous = row.sha256; });
  return rows.map((row) => row.value);
}

test("independent questions overlap and their records still form one history", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await f.set({ rows: [f.container], slow: { info: 400, ls: 400 } });
  assert.equal((await f.controller.inspectHost(never())).resources[0]!.actual.Id, id);
  const rows = await f.asked();
  assert.deepEqual(begun(rows).sort(), ["info", "inspect", "ls"]);
  assert(rows.findIndex((row) => row.startsWith("end")) >= 2, "both first questions begin before either ends");
  await Promise.all(Array.from({ length: 20 }, (_, n) => f.lease.record("burst", { n })));
  const seen = await history(f.control, 27);
  assert.deepEqual(seen.filter((row) => row.phase === "burst").map((row) => row.facts.n).sort((a, b) => a - b), Array.from({ length: 20 }, (_, n) => n));
  for (const name of ["target-000001", "target-000002", "target-000003"])
    assert.deepEqual(seen.filter((row) => row.phase.startsWith(name)).map((row) => row.phase.slice(14)), ["launch", "exit"]);
});

test("a failed question ends the other one at once and nothing is left running", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.set({ rows: [f.container], slow: { info: 300, ls: 25_000 }, fail: "info" });
  const began = performance.now();
  await assert.rejects(f.controller.inspectHost(never()), /backend_command_failed_or_custody_uncertain/);
  assert(performance.now() - began < 10_000);
  for (const row of await f.asked())
    if (row.startsWith("begin")) assert.equal(await processIdentity(Number(row.split(" ")[2])), null);
  await history(f.control, 5);
});

test("an authority check is used once, only if it is real, and never instead of the check before an effect", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  let checks = 0;
  const current = async () => { checks++; return f.controller.inspectHost(never()); };
  const checked = await current();
  await f.asked();
  assert.equal(await f.controller.start(never(), current, checked), checked);
  assert.deepEqual([checks, await f.asked()], [1, []], "a running container needs no further question");
  await f.controller.start(never(), current, { ...checked });
  assert.deepEqual(begun(await f.asked()).sort(), ["info", "inspect", "ls"], "a copy is not an answer");
  await f.controller.start(never(), async () => {});
  assert.equal(begun(await f.asked()).length, 3, "a check without an answer is followed by a question");

  await f.set({ rows: [{ ...f.container, State: { Status: "exited", Running: false, Pid: 0, StartedAt: "2026-01-01T00:00:00Z" } }] });
  const stopped = await current();
  await f.asked();
  checks = 0;
  const after = await f.controller.start(never(), current, stopped);
  const order = begun(await f.asked());
  assert.equal(checks, 1);
  assert.deepEqual([order.indexOf("start"), order.length], [3, 7], "checked right before the start and asked again after it");
  assert.equal(after.resources[0]!.actual.State.StartedAt, "2026-01-02T00:00:00Z");

  await f.set({ rows: [{ ...f.container, State: { Status: "exited", Running: false, Pid: 0 } }] });
  const old = await current();
  await f.asked();
  await assert.rejects(f.controller.start(never(), async () => { throw new Error("authority_gone"); }, old), /authority_gone/);
  assert(!begun(await f.asked()).includes("start"));
});

test("a foreign writer and a changed image still stop the start", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await f.set({ rows: [f.container, { Id: hash("foreign"), Name: "/foreign", Mounts: [{ Type: "bind", Source: f.root, RW: true }] }] });
  await assert.rejects(f.controller.inspectHost(never()), /unregistered_state_writer/);
  await f.set({ rows: [{ ...f.container, Image: "sha256:" + hash("other") }] });
  await assert.rejects(f.controller.inspectHost(never()), /container_identity_or_config_conflict/);
});
