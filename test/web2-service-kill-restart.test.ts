/** The foreground service and its key agent are killed outright, then started
 * again by hand.
 *
 * A lost SSH session once ended an attended service with no chance to clean up.
 * It left `active-web2-service.json` and three community sockets behind, and
 * the next start stopped at each in turn. This runs the real service entry as a
 * disposable child over a populated installation, kills it with SIGKILL once
 * the site answers, and requires the next start to reach the same place. The
 * key agent is a second disposable child, killed the same way. Recovery then
 * also means decrypting a credential that was saved before the first kill.
 *
 * What can stop the next start, in the order it meets them:
 * 1. the control lease of a holder that no longer exists;
 * 2. a socket path that no process listens on any more;
 * 3. a Dance renderer that outlived its supervisor;
 * 4. an ingress that outlived its service and still holds the public port.
 * The key agent has a lease and a socket path of its own, and meets 1 and 2. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "../deploy/linux/community-dance-renderer-socket.ts";
import {
  communityDanceRendererSocket,
  communityPinSocket,
  communitySpeechSocket,
} from "../deploy/linux/community-release-path.ts";
import {
  readPrivateJSON,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2LocalInstallationConfiguration } from "../deploy/linux/web2-service.ts";
import { socketFetch } from "./fixtures/community-pin-socket.ts";
import {
  createBranchBInstallation,
  type BranchBInstallation,
} from "./fixtures/web2-branch-b-installation.ts";
import {
  keyAgentListening,
  prepareKeyAgent,
  saveSpeechCredential,
} from "./fixtures/web2-kill-restart-key-agent.ts";
import {
  httpsCall,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SERVICE = file("../deploy/linux/web2-service.ts");
const KEY_AGENT = file("../deploy/linux/web2-host-agent-cli.ts");
const LOADER = file("./fixtures/web2-kill-restart-loader.ts");
const BACKEND = file("./fixtures/web2-kill-restart-backend.ts");
const READY = "The private setup listener is ready on this server.";
const MAX_RECORD_BYTES = 16 * 1024 ** 2;
const START_BUDGET_MS = 120_000;
const STOP_BUDGET_MS = 30_000;

/** The service refuses a native runtime directory outside `/run`. */
async function createRuntimeDirectory() {
  const parent =
    [process.env.PIRATE_TEST_RUN_PARENT, process.env.XDG_RUNTIME_DIR].find(
      (path) => path?.startsWith("/run/"),
    ) ?? `/run/user/${process.getuid!()}`;
  const path = await realpath(await mkdtemp(join(parent, "web2-kill-")));
  await chmod(path, 0o700);
  return path;
}

/** Live processes whose arguments match, with the parent each one has now. */
async function processes(match: (argv: string[]) => boolean) {
  const found: Array<{ pid: number; parent: number }> = [];
  for (const id of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(id)) continue;
    try {
      const argv = (await readFile(`/proc/${id}/cmdline`, "utf8")).split("\0");
      if (!match(argv)) continue;
      const stat = await readFile(`/proc/${id}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      found.push({ pid: Number(id), parent: Number(fields[1]) });
    } catch {
      /* It exited while being read. */
    }
  }
  return found;
}
/** Both paths are inside this test's own private root. */
const ingresses = (f: BranchBInstallation) =>
  processes((argv) => argv.includes(f.ingress.executable));
const renderers = (f: BranchBInstallation) =>
  processes((argv) =>
    argv.includes(join(f.wizardDir, "dance-renderer/config.json")),
  );
async function end(find: () => ReturnType<typeof processes>) {
  const deadline = Date.now() + STOP_BUDGET_MS;
  for (;;) {
    const live = await find();
    if (live.length === 0) return;
    assert(Date.now() < deadline, "a leftover process did not exit");
    for (const { pid } of live)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* It has already gone. */
      }
    await delay(50);
  }
}

const running = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;
async function exited(child: ChildProcess, budgetMs: number) {
  const deadline = Date.now() + budgetMs;
  while (running(child) && Date.now() < deadline) await delay(25);
  return !running(child);
}

/** Run one shipped entry point as a child, and wait until it is ready. */
async function startChild(
  name: string,
  args: string[],
  started: ChildProcess[],
  ready: (stdout: string) => boolean | Promise<boolean>,
) {
  const child = spawn(process.execPath, args, {
    // The signed target names this HOME. NODE_OPTIONS would be refused.
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TZ: "UTC",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  started.push(child);
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const deadline = Date.now() + START_BUDGET_MS;
  while (!(await ready(stdout))) {
    if (!running(child) || Date.now() >= deadline) {
      await delay(200); // Let the last of its output arrive.
      // stdout can carry a pairing code, so only stderr is ever shown.
      assert.fail(
        `the ${name} ${running(child) ? "was not ready in time" : "exited before it was ready"}\n` +
          stderr.slice(-6000),
      );
    }
    await delay(50);
  }
  assert(running(child), `the ${name} exited as it became ready`);
  return child;
}

/** The service says when its pairing listener is ready. */
async function startService(f: BranchBInstallation, started: ChildProcess[]) {
  await f.freshSafeBlock();
  return startChild(
    "service",
    ["--import", LOADER, SERVICE, f.serviceConfigurationFile],
    started,
    (stdout) => stdout.includes(READY),
  );
}

type KeyAgent = Awaited<ReturnType<typeof prepareKeyAgent>>;
/** The agent prints nothing, so it is ready once its socket answers. */
const startKeyAgent = (agent: KeyAgent, started: ChildProcess[]) =>
  startChild(
    "key agent",
    [KEY_AGENT, "--action", "serve", "--config", agent.configFile],
    started,
    () => keyAgentListening(agent.configuration.socket),
  );

async function killOutright(child: ChildProcess) {
  assert(running(child));
  child.kill("SIGKILL");
  assert(await exited(child, STOP_BUDGET_MS));
  assert.equal(child.signalCode, "SIGKILL");
}

test("a service and key agent killed with SIGKILL start again", {
  timeout: 900_000,
}, async (t) => {
  const runtimeDirectory = await createRuntimeDirectory();
  let f: BranchBInstallation;
  try {
    f = await createBranchBInstallation(t, { runtimeDirectory });
  } catch (error) {
    await rm(runtimeDirectory, { recursive: true, force: true });
    throw error;
  }
  // Registered after the fixture's own cleanup, which stops the container.
  t.after(() => rm(runtimeDirectory, { recursive: true, force: true }));

  const { runtimeProfileFile } =
    await readPrivateJSON<Web2LocalInstallationConfiguration>(
      f.serviceConfigurationFile,
      MAX_RECORD_BYTES,
    );
  const profile = await readPrivateJSON<{ frontPort: number }>(
    runtimeProfileFile,
  );
  await writeFile(
    runtimeProfileFile,
    JSON.stringify({ ...profile, backendConfigurationFile: BACKEND }) + "\n",
  );

  // The service uses the agent under test, not the one inside the fixture.
  const backendFile = join(
    dirname(f.serviceConfigurationFile),
    "service-secrets/backend.json",
  );
  const backend = await readPrivateJSON<{ keyAuthenticationFile: string }>(
    backendFile,
    MAX_RECORD_BYTES,
  );
  const original = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(f.dirs.plan, "web2-original.json"),
    MAX_RECORD_BYTES,
  );
  const agent = await prepareKeyAgent({
    root: f.root,
    trust: f.trust,
    signingKey: f.signingKey,
    bootstrap: f.gen4Bootstrap,
    policy: f.gen4Policy.body,
    registrationAuthority: original.body.registrationAuthority,
    keyAuthenticationFile: backend.keyAuthenticationFile,
    publisherKeyFile: join(f.dirs.secrets, "publisher.key"),
  });
  const { socket: keySocket, web2SigningDirectory } = agent.configuration;
  await writeFile(
    backendFile,
    JSON.stringify({
      ...backend,
      keyAgent: { socket: keySocket, web2SigningDirectory },
    }) + "\n",
  );

  const lockFile = join(f.dirs.control, "active-web2-service.json");
  const pinSocket = communityPinSocket(f.readbackKeyFile);
  const speechSocket = communitySpeechSocket(f.readbackKeyFile);
  const danceSocket = communityDanceRendererSocket(f.readbackKeyFile);
  const probe = (socket: string) =>
    socketFetch(socket, new Request("https://probe.invalid/"));

  /** The running service fetches the vault key from the agent and decrypts the
   * saved credential with it. Nothing is sent to the speech provider. */
  const keyOperation = async () => {
    const response = await socketFetch(
      speechSocket,
      new Request("https://probe.invalid/ready", { method: "POST" }),
    );
    return { status: response.status, body: await response.json() };
  };

  /** The site answers, and it is this service that holds everything behind it.
   * A 200 alone could come from what a killed service left running. */
  const assertServing = async (service: ChildProcess) => {
    const page = await fetch(`http://127.0.0.1:${profile.frontPort}/`, {
      headers: { connection: "close" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(page.status, 200);
    assert((await page.text()).includes('action="/pair"'));

    const site = {
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
    };
    await waitForUpstreamReady(site.port, site.ca, site.serverName, site.host);
    const feed = await httpsCall({ ...site, path: "/api/feed" });
    assert.equal(feed.status, 200, feed.body.toString("utf8"));
    assert.deepEqual(
      (await ingresses(f)).map(({ parent }) => parent),
      [service.pid],
      "one ingress, owned by this service",
    );

    const lock = JSON.parse(await readFile(lockFile, "utf8")) as {
      holder: { hostPid: number };
    };
    assert.equal(lock.holder.hostPid, service.pid);

    // Each listener refuses this path itself, so 404 means it is live.
    assert.equal((await probe(pinSocket)).status, 404, "pin socket");
    assert.equal((await probe(speechSocket)).status, 404, "speech socket");
    const health = await fetchCommunityDanceRendererSocket(
      await verifyCommunityDanceRendererSocket(f.readbackKeyFile),
      new Request("https://community-dance-renderer.internal/health"),
    );
    assert.equal(health.status, 200, "Dance renderer socket");
    assert.deepEqual(
      (await renderers(f)).map(({ parent }) => parent),
      [service.pid],
      "one Dance renderer, owned by this service",
    );

    assert.deepEqual(await keyOperation(), {
      status: 200,
      body: { ready: true },
    });

    // The community itself is never replaced by a control service restart.
    assert.deepEqual(
      (await f.docker.readState()).containers
        .filter((row) => row.State.Running)
        .map((row) => row.Id),
      [f.gen4ContainerId],
    );
  };

  /** Kill the service alone, and confirm it left what the incident left. */
  const killLeavingIncident = async (service: ChildProcess) => {
    const lock = await readFile(lockFile, "utf8");
    await killOutright(service);
    assert.equal(await readFile(lockFile, "utf8"), lock);
    for (const socket of [pinSocket, speechSocket, danceSocket])
      assert((await lstat(socket)).isSocket(), socket);
    for (const socket of [pinSocket, speechSocket])
      await assert.rejects(probe(socket), { code: "ECONNREFUSED" });
  };

  const started: ChildProcess[] = [];
  let serving: ChildProcess | undefined;
  try {
    let currentAgent = await startKeyAgent(agent, started);
    await saveSpeechCredential({
      configuration: agent.configuration,
      serviceControlDirectory: f.dirs.control,
      stateRoot: f.wizardDir,
    });
    const first = await startService(f, started);
    await assertServing(first);

    await t.test("past the lease and sockets it left", async () => {
      await killLeavingIncident(first);
      // The ingress is the service's child and survives it, still holding the
      // public port. A supervisor that ends the whole unit ends it too, so end
      // it here. That leaves only the lease, the sockets and the renderer.
      await end(() => ingresses(f));

      const second = await startService(f, started);
      await assertServing(second);
      serving = second;
    });

    await t.test("a replacement key agent serves the running site without a web restart", async () => {
      assert(serving, "the previous restart did not finish");
      const lock = await readFile(lockFile, "utf8");
      await killOutright(currentAgent);
      assert.equal((await keyOperation()).status, 503);
      currentAgent = await startKeyAgent(agent, started);
      await assertServing(serving);
      assert.equal(await readFile(lockFile, "utf8"), lock);
    });

    await t.test("with its key agent killed too", async () => {
      assert(serving, "the previous restart did not finish");
      const lock = await readFile(agent.lockFile, "utf8");
      await killOutright(currentAgent);
      assert.equal(await readFile(agent.lockFile, "utf8"), lock);
      assert((await lstat(keySocket)).isSocket());
      // The service still runs, so this shows the operation needs the agent.
      assert.equal((await keyOperation()).status, 503);
      await killLeavingIncident(serving);
      serving = undefined;
      await end(() => ingresses(f));

      // Follow the boot order with both processes gone.
      await startKeyAgent(agent, started);
      const third = await startService(f, started);
      await assertServing(third);
    });
  } finally {
    // Newest first, so a service stops before the agent it uses.
    for (const child of started.reverse()) {
      if (!running(child)) continue;
      child.kill("SIGTERM");
      if (await exited(child, STOP_BUDGET_MS)) continue;
      child.kill("SIGKILL");
      await exited(child, STOP_BUDGET_MS);
    }
    await end(() => ingresses(f));
    await end(() => renderers(f));
  }
});
