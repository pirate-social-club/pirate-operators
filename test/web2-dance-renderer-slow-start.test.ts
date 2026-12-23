/** Failure modes written down before the code:
 * 1. One slow ffmpeg or ffprobe probe ends an attended start or an upgrade,
 *    which nothing starts again.
 * 2. The renderer misses its 15 s readiness limit once, while its modules load
 *    from a cold disk, and that ends the same commands.
 * 3. A tool that never answers is tried for ever, or the refusal hides which
 *    limit was missed.
 * 4. A missing tool or a wrong version is tried again, although waiting cannot
 *    change it.
 * 5. A failed attempt leaves its renderer running beside the next one.
 * 6. A killed renderer that is still blocked on the disk makes the next attempt
 *    refuse, instead of waiting for it.
 * 7. The permanent unit, which systemd restarts, starts to retry inside.
 * 8. The attended setting is lost between the unit and the service.
 * 9. A service that was told to stop keeps trying.
 *
 * The time limits are the real ones. Only the tools are stand-ins. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { openInstalledCommunityDanceRenderer } from "../deploy/linux/community-dance-renderer-bootstrap.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { installedWeb2UpgradeDanceRenderer } from "../deploy/linux/web2-upgrade-dance-renderer.ts";

const INSTALLATION = "slow-start-fixture";
const source = (name: string) => new URL("../deploy/linux/" + name, import.meta.url).href;

/** Tools whose calls are counted together. The calls numbered in `slow` take
 * longer than the 5 s limit, and "all" makes every call slow. */
async function installation(t: TestContext, slow: number[] | "all", version = "6.1.1") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slow-start-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), wizardDirectory = join(root, "wizard"), sockets = join(root, "sockets");
  for (const path of [bin, wizardDirectory, sockets]) await mkdir(path, { mode: 0o700 });
  const calls = join(root, "calls"), readbackKeyFile = join(sockets, "readback.key");
  await writeFile(calls, "");
  await writeFile(readbackKeyFile, "key\n", { mode: 0o600 });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    await writeFile(join(bin, tool), `#!/bin/sh
echo "${tool} $*" >> ${calls}
case " ${slow === "all" ? "$(wc -l < " + calls + ")" : slow.join(" ")} " in *" $(wc -l < ${calls}) "*) exec sleep 30;; esac
case "$*" in *-encoders*) echo " V..... libx264"; echo " A..... aac";; *) echo "${tool} version ${version}";; esac
`);
    await chmod(join(bin, tool), 0o700);
  }
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "slow-start", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const sign = <T>(body: T) =>
    signRecord(body, trust, new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" })));
  const policy = sign({
    installationId: INSTALLATION, privatePractice: { dance: {} }, graph: { readbackKeyFile },
  } as unknown as Web2RuntimeBindingPolicy);
  const lease = { installationId: INSTALLATION } as OperationLease;
  return {
    root, bin, wizardDirectory, readbackKeyFile, trust, sign, policy, lease,
    calls: async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean),
    open: (start?: { attempts?: number; signal?: AbortSignal }) =>
      openInstalledCommunityDanceRenderer(
        wizardDirectory,
        { policy, trust, lease },
        { ffmpegPath: join(bin, "ffmpeg"), ffprobePath: join(bin, "ffprobe") },
        start,
      ),
    /** Renderers of this installation that still run. */
    async renderers() {
      const found: string[] = [];
      for (const id of (await readdir("/proc")).filter((name) => /^\d+$/.test(name))) {
        const line = await readFile(`/proc/${id}/cmdline`, "utf8").catch(() => "");
        if (line.includes("community-dance-renderer-main.ts") && line.includes(root)) found.push(id);
      }
      return found;
    },
  };
}

/** The reason of every retry that this process reports. */
function retries(t: TestContext) {
  const reasons: string[] = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    for (const line of String(chunk).split("\n"))
      if (line.includes('"community-dance-renderer-start-retrying"')) reasons.push(JSON.parse(line).reason);
    return write(chunk);
  });
  return reasons;
}

test("one start survives a slow call of every probe, in the supervisor and in the renderer", async (t) => {
  // Attempts 1 to 4 end at calls 1, 3, 6 and 10. Call 10 is the renderer's own.
  const f = await installation(t, [1, 3, 6, 10]), reasons = retries(t);
  const started = Date.now();
  const renderer = await f.open({ attempts: 5 });
  t.after(() => renderer.close());
  assert(Date.now() - started >= 20_000, "each slow call used its whole 5 s limit");
  assert.deepEqual(reasons, [
    `dance_renderer_probe_timeout:${f.bin}/ffmpeg -version:5000ms`,
    `dance_renderer_probe_timeout:${f.bin}/ffprobe -version:5000ms`,
    `dance_renderer_probe_timeout:${f.bin}/ffmpeg -hide_banner -encoders:5000ms`,
    "community_dance_renderer_exited_before_ready",
  ]);
  assert.equal(renderer.ffmpeg.ffmpegVersion, "6.1.1");
  assert.deepEqual(await f.renderers(), [String(renderer.childPid())]);
});

test("the next attempt waits for a killed renderer that takes over 5 s to go", async (t) => {
  const f = await installation(t, [1]);
  const config = join(f.root, "earlier.json");
  await writeFile(config, JSON.stringify({
    schema: "pirate.community-dance-renderer-config/1", readbackKeyFile: f.readbackKeyFile,
    tempRoot: f.root, audioCacheDir: f.root, ipfsGateways: [],
  }), { mode: 0o600 });
  // No process can be made to outlive SIGKILL, so one that looks like the
  // renderer is replaced each time it is killed, for 7 s after the first try.
  let until = 0;
  const linger = () => {
    if (Date.now() >= until) return;
    spawn("/bin/sh", ["-c", "sleep 60 & wait", "community-dance-renderer-main.ts", config], { stdio: "ignore", detached: true })
      .once("exit", linger);
  };
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    if (String(chunk).includes("start-retrying")) { until = Date.now() + 7_000; linger(); }
    return write(chunk);
  });
  const renderer = await f.open({ attempts: 2 });
  t.after(() => renderer.close());
  assert(until > 0 && Date.now() >= until, "the second attempt began only once the other was gone");
  assert.deepEqual(await f.renderers(), [String(renderer.childPid())]);
});

test("a tool that never answers is refused after the last attempt, and names the limit", async (t) => {
  const f = await installation(t, "all"), reasons = retries(t);
  await assert.rejects(f.open({ attempts: 2 }), {
    message: `community_dance_renderer_start_attempts_exhausted:2:dance_renderer_probe_timeout:${f.bin}/ffmpeg -version:5000ms`,
  });
  assert.equal((await f.calls()).length, 2);
  assert.equal(reasons.length, 1);
  assert.deepEqual(await f.renderers(), []);
});

test("a wrong version and a missing tool are refused at the first attempt", async (t) => {
  const wrong = await installation(t, [], "7.0.0"), reasons = retries(t);
  await assert.rejects(wrong.open({ attempts: 5 }), /^Error: dance_renderer_ffmpeg_version_unpinned:7\.0\.0/);
  assert.equal((await wrong.calls()).length, 2);
  const missing = await installation(t, []);
  await rm(join(missing.bin, "ffprobe"));
  await assert.rejects(missing.open({ attempts: 5 }), /^Error: dance_renderer_ffprobe_missing:.*ENOENT/);
  assert.equal((await missing.calls()).length, 1);
  assert.deepEqual(reasons, []);
});

test("a start that was told to stop does not try again", async (t) => {
  const f = await installation(t, "all"), reasons = retries(t);
  await assert.rejects(f.open({ attempts: 5, signal: AbortSignal.timeout(1_000) }), /^Error: dance_renderer_probe_timeout:/);
  assert.equal((await f.calls()).length, 1);
  assert.deepEqual(reasons, []);
});

test("a renderer whose modules load too slowly once is replaced, but only when retries are allowed", async (t) => {
  const f = await installation(t, []), reasons = retries(t);
  // Every renderer loads this first. A turn in the file makes one load slow.
  const turns = join(f.root, "slow-loads"), preload = join(f.root, "preload.mjs");
  await writeFile(preload, `import { readFileSync, writeFileSync } from "node:fs";
const left = Number(readFileSync(${JSON.stringify(turns)}, "utf8"));
writeFileSync(${JSON.stringify(turns)}, String(Math.max(0, left - 1)));
if (left > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
`);
  const execArgv = process.execArgv;
  process.execArgv = [...execArgv, "--import", preload];
  t.after(() => { process.execArgv = execArgv; });

  await writeFile(turns, "1");
  await assert.rejects(f.open(), /^Error: community_dance_renderer_ready_timeout:/);
  assert.deepEqual(reasons, []);

  await writeFile(turns, "2");
  await assert.rejects(f.open({ attempts: 2 }), /^Error: community_dance_renderer_start_attempts_exhausted:2:community_dance_renderer_ready_timeout:/);
  assert.equal(reasons.length, 1);

  await writeFile(turns, "1");
  const renderer = await f.open({ attempts: 2 });
  t.after(() => renderer.close());
  assert.equal(reasons.length, 2);
  assert.match(reasons[1]!, /^community_dance_renderer_ready_timeout:/);
  assert.deepEqual(await f.renderers(), [String(renderer.childPid())]);
});

/** The persisted boot entry that the service and the upgrade commands read. */
async function bootEntry(f: Awaited<ReturnType<typeof installation>>, backendFile: string) {
  const pairingNonceDirectory = join(f.root, "pairing"), secrets = join(f.root, "service-secrets");
  for (const path of [pairingNonceDirectory, secrets]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(secrets, "backend.json"), JSON.stringify({ bindingPolicy: f.policy }), { mode: 0o600 });
  const servers = [createServer(), createServer()];
  for (const server of servers) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
  const [frontPort, innerPort] = servers.map((server) => (server.address() as AddressInfo).port);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  const runtimeProfileFile = join(f.root, "web2-runtime-profile.json"), configurationFile = join(f.root, "web2-local-installation.json");
  await writeFile(runtimeProfileFile, JSON.stringify({
    schema: "pirate.linux-web2-runtime/1", installationId: INSTALLATION, backendConfigurationFile: backendFile,
    wizardDirectory: f.wizardDirectory, pairingNonceDirectory, frontPort, innerPort,
  }), { mode: 0o600 });
  await writeFile(configurationFile, JSON.stringify({
    schema: "pirate.web2-local-installation/1", release: f.sign({}), trust: f.trust, runtimeProfileFile,
  }), { mode: 0o600 });
  return configurationFile;
}

test("the upgrade commands' renderer survives one slow probe", async (t) => {
  const f = await installation(t, [1]), reasons = retries(t);
  const path = process.env.PATH;
  process.env.PATH = `${f.bin}:/usr/bin:/bin`;
  t.after(() => { process.env.PATH = path; });
  const open = installedWeb2UpgradeDanceRenderer({
    serviceConfigurationFile: await bootEntry(f, join(f.root, "backend.mjs")),
    installationId: INSTALLATION, trust: f.trust, lease: f.lease,
  });
  const renderer = await open(f.policy);
  assert.deepEqual(reasons, ["dance_renderer_probe_timeout:ffmpeg -version:5000ms"]);
  assert.equal((await f.renderers()).length, 1);
  await renderer.close();
  assert.deepEqual(await f.renderers(), []);
});

/** The real boot wrapper, service and renderer. Release verification, the
 * runtime binder and the backend are stand-ins. */
async function boot(t: TestContext, environment: Record<string, string>, retained = "null") {
  const f = await installation(t, [1]);
  const loader = join(f.root, "loader.mjs"), backendFile = join(f.root, "backend.mjs");
  const releaseShim = join(f.root, "release.mjs"), binderShim = join(f.root, "binder.mjs");
  const configurationFile = await bootEntry(f, backendFile);
  await writeFile(backendFile, `import { createServer } from "node:http";
import { once } from "node:events";
export const createWeb2BootstrapInputs = async () => ({
  binding: { bootstrap: ${JSON.stringify(f.sign({}))}, trust: ${JSON.stringify(f.trust)}, policy: ${JSON.stringify(f.policy)},
    lease: { installationId: ${JSON.stringify(INSTALLATION)}, assertHeld: async () => {} } },
  communityDanceRenderer: {},
  async closeControl() {
    // The renderer of this installation has to be gone before the lease is.
    const { readdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const running = readdirSync("/proc").filter((id) => /^\\d+$/.test(id)).filter((id) => {
      try {
        const line = readFileSync("/proc/" + id + "/cmdline", "utf8");
        return line.includes("community-dance-renderer-main.ts") && line.includes(${JSON.stringify(f.root)});
      } catch { return false; }
    });
    writeFileSync(${JSON.stringify(join(f.root, "at-close"))}, String(running.length));
  },
  async createWizard() {
    const server = createServer((_req, res) => res.end("{}"));
    return { server,
      listen: async (port) => { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
      close: () => new Promise((resolve) => server.close(() => resolve())) };
  },
});\n`);
  await writeFile(releaseShim, `export const verifyWeb2BootstrapRelease = async () => (${JSON.stringify({
    root: join(f.root, "release"), sourceHead: "fixture", artifactDigest: "fixture", execution: { nodeVersion: process.version },
  })});
export const installedExecutionPaths = () => (${JSON.stringify({
    backend: backendFile, node: await realpath(process.execPath), loader, wizardDist: f.root,
    main: fileURLToPath(source("web2-service.ts")),
  })});\n`);
  await writeFile(binderShim, `export * from ${JSON.stringify(source("web2-runtime-binding.ts"))};
export const createWeb2RuntimeBinder = async () => ({ retained: async () => ${retained} });\n`);
  await writeFile(loader, `import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const parents = ${JSON.stringify([source("web2-service.ts"), source("web2-service-boot.ts")])};
const shims = { "./installed-release.ts": ${JSON.stringify(releaseShim)}, "./web2-runtime-binding.ts": ${JSON.stringify(binderShim)} };
registerHooks({ resolve(specifier, context, next) {
  return parents.includes(context.parentURL) && Object.hasOwn(shims, specifier)
    ? { shortCircuit: true, url: pathToFileURL(shims[specifier]).href } : next(specifier, context);
} });\n`);
  const child = spawn(
    process.execPath, ["--import", loader, fileURLToPath(source("web2-service-boot.ts")), configurationFile],
    { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { PATH: `${f.bin}:/usr/bin:/bin`, HOME: f.root, ...environment } },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const ended = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(async () => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* It has ended. */ }
    for (const id of await f.renderers()) process.kill(Number(id), "SIGKILL");
  });
  return { ...f, child, ended, errors: () => errors, paired: once(child.stdout, "data").then(() => true) };
}

test("an attended service starts after one slow probe and still stops cleanly", async (t) => {
  const f = await boot(t, { PIRATE_WEB2_ATTENDED: "1" });
  assert.equal(await Promise.race([f.paired, f.ended]), true, f.errors());
  assert.match(f.errors(), /"community-dance-renderer-start-retrying","attempt":1,"attempts":5,"reason":"dance_renderer_probe_timeout:ffmpeg -version:5000ms"/);
  f.child.kill("SIGTERM");
  assert.deepEqual(await f.ended, [0, null], f.errors());
  assert.deepEqual(await f.renderers(), []);
});

test("the permanent unit's service still ends on the first slow probe, for systemd to restart", async (t) => {
  const f = await boot(t, {});
  assert.deepEqual(await Promise.race([f.paired, f.ended]), [1, null], f.errors());
  assert.match(f.errors(), /dance_renderer_probe_timeout:ffmpeg -version:5000ms/);
  assert.doesNotMatch(f.errors(), /start-retrying|attempts_exhausted/);
  assert.equal((await f.calls()).length, 1);
});

test("a renderer that still starts when the installation is refused is gone before the lease is", async (t) => {
  const f = await boot(t, { PIRATE_WEB2_ATTENDED: "1" }, `{ throw new Error("installation_refused_fixture"); }`);
  assert.deepEqual(await Promise.race([f.paired, f.ended]), [1, null], f.errors());
  assert.match(f.errors(), /installation_refused_fixture/);
  assert.equal(await readFile(join(f.root, "at-close"), "utf8"), "0");
  assert.deepEqual(await f.renderers(), []);
});
