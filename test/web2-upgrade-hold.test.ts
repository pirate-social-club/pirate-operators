/** How a new version could still work, or never work, during an upgrade,
 * written before the hold:
 * 1. The queue, the minute job, the Telegram alarm or the operator's alarm does
 *    something that the database of the way back does not know.
 * 2. A power cut or a restart of the container forgets the hold.
 * 3. The upgrade is finished and the hold stays, so the site never posts again.
 * 4. An alarm that is held is lost, and its work waits for ever.
 * 5. An upgrade that refuses before the stop leaves its journal, and the old
 *    version, which still runs and serves, does no work from then on.
 * 6. A journal that cannot be read, or a phase in which the new container can
 *    exist or that this version does not know, counts as an earlier phase.
 * This runs the real workers and the rendered configuration in workerd. Only
 * the consumer behind the queue and the minute job is a stand-in that counts. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { returnPermit } from "./fixtures/return-files.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";

const require = createRequire(import.meta.url), scope = "a".repeat(64);

/** Counts every alarm, and every alarm that went on to use its environment. */
const watched = `
  function watched(Real) {
    return class extends Real {
      constructor(ctx, env) {
        const seen = { alarms: 0, worked: 0 };
        let inside = false, used = false;
        super(ctx, new Proxy(env, { get(target, key) {
          if (inside && key !== "UPGRADE_HOLD") used = true;
          return Reflect.get(target, key);
        } }));
        this.storage = ctx.storage;
        this.seen = seen;
        this.observe = async (run) => {
          seen.alarms++; inside = true; used = false;
          try { await run(); } catch {} finally { inside = false; if (used) seen.worked++; }
        };
      }
      async fetch(request) {
        if (new URL(request.url).pathname === "/arm") await this.storage.setAlarm(Date.now() + 1);
        return Response.json(this.seen);
      }
      alarm() { return this.observe(() => super.alarm()); }
    };
  }
`;
const application = `
  import { TelegramSignupFreeState as Telegram } from "./services/linux-community.ts";
  import { heldAfterReturn } from "./services/return-hold.ts";
  ${watched}
  export class TelegramSignupFreeState extends watched(Telegram) {}
  const seen = { jobs: 0, ticks: 0 };
  export default {
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (pathname === "/returned") {
        const DB = { withSession: () => ({ prepare: () => ({ bind: () => ({ first: async () => null }) }) }) }; // No release.
        return Response.json({ held: await heldAfterReturn({ UPGRADE_HOLD: env.UPGRADE_HOLD, DB }, "payouts") });
      }
      if (pathname === "/arm") {
        await env.JOBS.send({ waiting: true });
        await env.CLOCK.fetch("http://private/status");
      }
      const ask = async (space) => (await space.get(space.idFromName("one")).fetch("http://one" + pathname)).json();
      return Response.json({ ...seen, telegram: await ask(env.TELEGRAM_SIGNUP_FREE), operator: await ask(env.OPERATOR_STATE) });
    },
    async queue(batch) { seen.jobs += batch.messages.length; },
    async scheduled() { seen.ticks++; },
  };
`;
const operator = `
  import { ServiceState as Service } from "./services/karaoke-audio-runtime.ts";
  ${watched}
  export class ServiceState extends watched(Service) {}
  export default { fetch() { return new Response(null, { status: 404 }); } };
`;
const unused = `
  import { DurableObject } from "cloudflare:workers";
  export class D1DatabaseObject extends DurableObject {}
  export class R2BucketObject extends DurableObject {}
  export class HandlerReadbackAudit extends DurableObject {}
  export class BootAdmission extends DurableObject {}
  export default { fetch() { return new Response(null, { status: 404 }); } };
`;

interface Alarms { alarms: number; worked: number }
interface Seen { jobs: number; ticks: number; telegram: Alarms; operator: Alarms }

async function installed(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hold-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(root, ...parts), release = at("release");
  await mkdir(at("release", "assets"), { recursive: true });
  const stateRoots = Object.fromEntries(["configuration", "database", "objects", "jobs", "scheduler", "readiness", "telegram", "operator"]
    .map((role) => [role, at("state", role)]));
  for (const path of Object.values(stateRoots)) await mkdir(path, { recursive: true });
  const bundle = (output: string, input: { entryPoints: string[] } | { stdin: { contents: string; resolveDir: string } }) =>
    build({ ...input, bundle: true, format: "esm", platform: "browser", target: "es2024",
      external: ["cloudflare:workers", "node:*"], outfile: join(release, output), logLevel: "silent" });
  await Promise.all([
    bundle("queue.mjs", { entryPoints: ["deploy/linux/durable-queue-worker.ts"] }),
    bundle("maintenance.mjs", { entryPoints: ["deploy/linux/durable-maintenance-worker.ts"] }),
    bundle("application.mjs", { stdin: { contents: application, resolveDir: process.cwd() } }),
    bundle("operator.mjs", { stdin: { contents: operator, resolveDir: process.cwd() } }),
    ...["object-entry.worker.js", "database.worker.js", "bucket.worker.js", "assets.worker.mjs", "egress-policy.worker.mjs",
      "deny.worker.mjs", "selected-handler-observer.worker.mjs", "full-startup.worker.mjs"].map((name) => writeFile(join(release, name), unused)),
    ...["shared.worker.js", "zod.worker.js"].map((name) => writeFile(join(release, name), "export default {};")),
    writeFile(join(release, "full-gateway.worker.mjs"), "export default { fetch: (request, env) => env.APPLICATION.fetch(request) };"),
    copyFile(require.resolve("workerd/workerd.capnp"), join(release, "workerd.capnp")),
    ...["asset-index.json", "probe.json", "readback"].map((name) => writeFile(join(release, name), "{}")),
    promisify(execFile)("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
      "-subj", "/CN=hold.test", "-keyout", at("key.pem"), "-out", at("cert.pem")]),
  ]);
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(Error("no port")));
    });
  });
  const graph: NativeGraph = {
    installationId: "hold", durableScope: scope, releaseRoot: release, schemaPath: join(release, "workerd.capnp"),
    stateRoots, socket: at("control.sock"), listenAddress: "127.0.0.1:" + port,
    tls: { keyFile: at("key.pem"), certificateFile: at("cert.pem") }, directoryRuntimeBinding: "{}",
    migrationPlanFile: at("plan.json"), probePlanFile: join(release, "probe.json"), readbackKeyFile: join(release, "readback"),
    applicationBindings: [{ name: "CLOCK", service: "scheduler" },
      { name: "OPERATOR_STATE", durable: { service: "operator", className: "ServiceState" } }],
    actors: [{ service: "operator", module: "operator.mjs", role: "operator", bindings: [{ name: "ROLE", text: "operator" }],
      namespaces: [{ className: "ServiceState", key: "operator-state-v1-" + scope }] }],
    requiredRoles: [], allowedOrigins: [], secretBindings: [],
    queueConfiguration: { version: 1, scope, name: "jobs", batchSize: 10, maxAttempts: 3, leaseMs: 30_000,
      retryDelaySeconds: 60, defaultDelaySeconds: 0, maxEntries: 100, maxBytes: 1_000_000 },
    maintenanceConfiguration: { version: 1, scope, name: "recovery", intervalSeconds: 60, retryDelaySeconds: 60, leaseMs: 60_000 },
  };
  const config = at("serve.capnp");
  await writeFile(config, renderFullNativeConfig(graph, "serve", "b".repeat(64), undefined, graph.socket,
    false, false, false, false, undefined, stateRoots.configuration));

  const ask = <T = Seen>(path: string) => new Promise<T>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, rejectUnauthorized: false }, async (response) => {
      try {
        let text = "";
        for await (const chunk of response) text += chunk;
        assert.equal(response.statusCode, 200, text);
        resolve(JSON.parse(text));
      } catch (error) { reject(error); }
    }).once("error", reject).end();
  });
  const start = async () => {
    await rm(graph.socket, { force: true });
    let output = "";
    const child = spawn(require.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
      ["serve", "--experimental", "--import-path", "/", config], { stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (bytes) => { output += bytes; });
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const cut = async () => { child.kill("SIGKILL"); await gone; };
    t.after(cut);
    for (const deadline = Date.now() + 20_000; ;) {
      try { await ask("/seen"); return cut; } catch (error) {
        assert.ok(child.exitCode === null && Date.now() < deadline, String(error) + "\n" + output);
        await delay(50);
      }
    }
  };
  return { start, ask, journal: join(stateRoots.configuration!, UPGRADE_JOURNAL), returnHold: join(stateRoots.configuration!, RETURN_HOLD) };
}

test("the running site sees the hold of a return, and holds when it cannot read it", { timeout: 90_000 }, async (t) => {
  const { start, ask, returnHold } = await installed(t);
  await start();
  const held = async () => (await ask<{ held: boolean }>("/returned")).held;
  assert.equal(await held(), false);
  for (const text of [JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256: scope, returnId: scope }), '{"schema":']) {
    await writeFile(returnHold, text, { mode: 0o600 });
    assert.equal(await held(), true, text);
  }
  await rm(returnHold);
  assert.equal(await held(), false);
  // The hold is gone, and the permit beside it says that this site came back.
  const permit = join(dirname(returnHold), "web2-return.json");
  for (const text of [JSON.stringify(returnPermit({ schema: "pirate.community-return-hold/1", copySha256: scope, returnId: scope })), "{"]) {
    await writeFile(permit, text, { mode: 0o600 });
    assert.equal(await held(), true, text);
  }
  await rm(permit);
  await mkdir(permit);
  assert.equal(await held(), true, "something else has its name");
  await rm(permit, { recursive: true });
  assert.equal(await held(), false);
});

test("the old version works on beside the journal of an upgrade that has not stopped it", { timeout: 90_000 }, async (t) => {
  const { start, ask, journal } = await installed(t);
  const held = ['{"phase":', '{}', ...["creating", "created", "a later phase"].map((phase) => JSON.stringify({ phase }))];
  await writeFile(journal, held[0]!, { mode: 0o600 });
  await start();
  await ask("/arm");
  for (const text of held) {
    await writeFile(journal, text, { mode: 0o600 });
    await delay(2500);
    const seen = await ask("/seen");
    assert.deepEqual([seen.jobs, seen.ticks, seen.telegram.worked, seen.operator.worked], [0, 0, 0, 0], text);
  }
  await writeFile(journal, JSON.stringify({ phase: "prepared" }), { mode: 0o600 });
  for (const deadline = Date.now() + 15_000; ;) {
    const seen = await ask("/seen");
    if (seen.jobs && seen.ticks && seen.telegram.worked && seen.operator.worked) break;
    assert.ok(Date.now() < deadline, "the old version does no work " + JSON.stringify(seen));
    await delay(100);
  }
});

test("a new version begins no work of its own until the upgrade journal is gone", { timeout: 90_000 }, async (t) => {
  const { start, ask, journal } = await installed(t);
  await writeFile(journal, JSON.stringify({ phase: "starting" }), { mode: 0o600 });
  const cut = await start();
  await ask("/arm");
  const idle = async (during: string) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const seen = await ask("/seen");
      assert.deepEqual([seen.jobs, seen.ticks, seen.telegram.worked, seen.operator.worked], [0, 0, 0, 0], during);
      // Two held alarms each: they fired, did nothing, and asked again.
      if (seen.telegram.alarms >= 2 && seen.operator.alarms >= 2) return;
      assert.ok(Date.now() < deadline, during + ": the held alarms are lost " + JSON.stringify(seen));
      await delay(100);
    }
  };
  await idle("while the upgrade is checked");
  await cut();
  await start();
  await idle("after a power cut");

  await rm(journal);
  for (const deadline = Date.now() + 15_000; ;) {
    const seen = await ask("/seen");
    if (seen.jobs && seen.ticks && seen.telegram.worked && seen.operator.worked) {
      assert.equal(seen.jobs, 1);
      break;
    }
    assert.ok(Date.now() < deadline, "the hold did not end " + JSON.stringify(seen));
    await delay(100);
  }
});
