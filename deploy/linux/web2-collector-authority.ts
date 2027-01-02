import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, linkSync, lstatSync, mkdtempSync, openSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { siteStart, type SiteVerifier } from "../../services/linux-collector-start.ts";
import { privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import { reclaimDeadSocket } from "./community-dead-socket.ts";
import { collectorCallDropped } from "./web2-collector-lifetime.ts";
import type { InstalledContainer, InstalledTarget } from "./local-target-controller.ts";

type Target = Pick<InstalledTarget, "installationId" | "stateRoot" | "allowedReadOnlyRoots" | "allowedWritableRoots"> &
  { containers: Pick<InstalledContainer, "key" | "ingress" | "user" | "mounts">[] };
type Decision = Awaited<ReturnType<SiteVerifier>>;

async function location(lease: OperationLease, target: Target, readbackKeyFile: string) {
  const { stateRoot, containers, installationId } = target;
  const inputs = join(stateRoot, "inputs"), control = join(stateRoot, "control");
  const path = join(inputs, "collector.sock"), [app] = containers;
  assert(installationId === lease.installationId && dirname(lease.directory) === control &&
    readbackKeyFile === join(inputs, "readback.key") && Buffer.byteLength(path) <= 107);
  assert(containers.length === 1 && app?.key === "application" && app.ingress &&
    process.getuid!() > 0 && app.user === process.getuid!() + ":" + process.getgid!() && target.allowedReadOnlyRoots.includes(inputs));
  const overlaps = (p: string) => {
    assert(resolve(p) === p && p !== "/");
    return p === inputs || p.startsWith(inputs + "/") || inputs.startsWith(p + "/");
  };
  const mounts = app.mounts.filter(m => overlaps(m.source) || overlaps(m.target));
  assert(!target.allowedWritableRoots.some(overlaps) && mounts.length === 1 &&
    mounts[0]!.source === inputs && mounts[0]!.target === inputs && mounts[0]!.readOnly === true);
  for (const dir of [stateRoot, control, inputs]) await privateDirectory(dir);
  // A maintenance operation can also have a lease. Check the immutable
  // owner record pinned by this lease before accepting its verifier.
  await lease.assertHeld();
  const file = await privateFile(join(control, "active-web2-service.json"), 65536);
  try {
    const owner = JSON.parse(await file.readFile("utf8"));
    assert(owner.schema === "pirate.web2-service-control/1" && owner.ownerKind === "web2-service" &&
      owner.operationId === lease.operationId && owner.installationId === installationId);
  } finally { await file.close(); }
  await lease.assertHeld();
  return { inputs, path };
}

// libuv unlinks its bind name on close, even after replacement. Bind in
// a fresh private directory, publish by exclusive link, and keep the
// removed directory pinned until close. The public name is never libuv's.
async function publishSocket(server: Server, inputs: string, path: string, lease: OperationLease) {
  const parents = [dirname(inputs), inputs].map(name => ({ name, info: lstatSync(name, { bigint: true }) }));
  function checkParents() {
    for (const { name, info } of parents) {
      const live = lstatSync(name, { bigint: true });
      assert(live.isDirectory() && realpathSync(name) === name && live.uid === BigInt(process.getuid!()) &&
        (live.mode & 0o7777n) === 0o700n && live.dev === info.dev && live.ino === info.ino);
    }
  }
  checkParents();
  // Only reclaim a fully published socket. Recheck the lease,
  // private parents and original entry on both sides of the refusal probe.
  const prior = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (prior) {
    await reclaimDeadSocket(path, async () => {
      await lease.assertHeld();
      checkParents();
      const live = lstatSync(path, { bigint: true });
      assert(live.isSocket() && live.dev === prior.dev && live.ino === prior.ino &&
        live.ctimeNs === prior.ctimeNs && live.uid === BigInt(process.getuid!()) &&
        live.nlink === 1n && (live.mode & 0o7777n) === 0o600n, "collector_socket_changed");
    });
    checkParents();
  }
  const dir = mkdtempSync(join(inputs, ".collector-"));
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const staged = "/proc/self/fd/" + fd + "/s";
  const stop = async () => {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    closeSync(fd);
  };
  try {
    server.listen(staged);
    await once(server, "listening");
    chmodSync(staged, 0o600);
    const own = lstatSync(staged, { bigint: true });
    assert(own.isSocket() && own.uid === BigInt(process.getuid!()) && own.nlink === 1n);
    await lease.assertHeld();
    checkParents();
    linkSync(staged, path);
    unlinkSync(staged);
    rmdirSync(dir);
    function check() {
      checkParents();
      const live = lstatSync(path, { bigint: true });
      assert(live.isSocket() && live.dev === own.dev && live.ino === own.ino && live.uid === own.uid &&
        live.nlink === 1n && (live.mode & 0o7777n) === 0o600n, "collector_socket_changed");
    }
    return { check, async close() {
      try {
        check();
        unlinkSync(path);
      } finally { await stop(); }
    } };
  } catch (error) {
    await stop();
    rmdirSync(dir);
    throw error;
  }
}

// One instance per held exchange, created only after foreground inspection.
// The id correlates the two private requests, including identical reopens.
// No fact about the installation or lease comes from the callback request.
function exchange(lease: OperationLease, boot: string, opening: string, verify: SiteVerifier) {
  const id = randomUUID(), stopped = new AbortController(), signal = stopped.signal;
  const pending = new Set<Promise<string>>();
  const until = Date.now() + 15_000;
  const openingTimer = setTimeout(() => stopped.abort(), 15_000);
  signal.addEventListener("abort", () => clearTimeout(openingTimer), { once: true });
  let startup: Decision | undefined, application: Decision | undefined;
  let phase = "startup/admit";

  function check(grant: Decision) {
    signal.throwIfAborted();
    grant.lost.throwIfAborted();
    grant.check();
    assert(grant.bootId === boot && Number.isSafeInteger(grant.expiresAt) && Date.now() < grant.expiresAt &&
      grant.expectedLoaded.length <= 192 && grant.pins.installationId === lease.installationId && siteStart(boot, grant.pins) === opening);
    if (startup) assert(grant.expectedLoaded === startup.expectedLoaded &&
      grant.expiresAt === startup.expiresAt && grant.lost === startup.lost);
  }

  function ask(path: string) {
    const parts = /^\/([a-f0-9-]{36})\/([a-f0-9]{64})\/(startup|application)\/(admit|enter)\/[a-f0-9-]{36}$/.exec(path);
    assert(parts && parts[1] === id && parts[2] === boot);
    const stage = parts[3] === "startup" ? "startup" : "application";
    const admit = parts[4] === "admit";
    assert(phase === stage + "/" + parts[4]);
    if (signal.aborted || pending.size >= 64) {
      stopped.abort();
      assert(false);
    }
    // Claim before any await. Only application operations may overlap.
    if (phase !== "application/enter") phase = "checking";
    const deadline = Date.now() + 5_000;
    const timer = setTimeout(() => stopped.abort(), 5_000);
    const work: Promise<string> = Promise.resolve().then(async () => {
      await lease.assertHeld();
      signal.throwIfAborted();
      if (startup) check(startup);
      assert(Date.now() < deadline && (application || Date.now() < until));
      const grant = admit ? await verify(stage, boot, signal) : stage === "startup" ? startup! : application!;
      check(grant);
      if (!admit) await grant.beforeEnter();
      await lease.assertHeld();
      check(grant);
      assert(Date.now() < deadline && (application || Date.now() < until));
      if (stage === "startup") {
        startup = grant;
        phase = admit ? "startup/enter" : "application/admit";
      } else {
        if (admit) clearTimeout(openingTimer);
        application = grant;
        phase = "application/enter";
      }
      return JSON.stringify(admit ? [path, grant.expiresAt, grant.expectedLoaded, opening] : [path]);
    }).catch(error => { stopped.abort(); throw error; }).finally(() => {
      clearTimeout(timer);
      pending.delete(work);
    });
    pending.add(work);
    return work;
  }
  return {
    id, signal, ask, check() { check(application ?? startup!); },
    fail: () => stopped.abort(),
    dropped: () => stopped.abort(collectorCallDropped),
    async retire() {
      stopped.abort();
      await Promise.allSettled(pending);
    },
  };
}

// Offline adapter only. The existing serve.sock stream still owns stop,
// body completion and drain. Never infer a clean stop from callback EOF.
export async function listenCollectorAuthority(lease: OperationLease, target: Target, readbackKeyFile: string) {
  const { inputs, path } = await location(lease, target, readbackKeyFile);
  let current: ReturnType<typeof exchange> | undefined, closing: Promise<void> | undefined;
  const reaped = new WeakSet<Socket>();
  const ownedSockets = new WeakMap<Socket, ReturnType<typeof exchange>>();
  const server = createServer({ maxHeaderSize: 2048 }, async (req, res) => {
    const active = current;
    let owned = false;
    try {
      assert(active && !closing && req.method === "POST" && req.url && !req.headers["transfer-encoding"] &&
        !req.headers["content-encoding"] && (req.headers["content-length"] ?? "0") === "0");
      try { socket.check(); }
      catch (error) { active.fail(); throw error; }
      const answer = active.ask(req.url);
      owned = true;
      ownedSockets.set(req.socket, active);
      res.once("finish", () => ownedSockets.delete(req.socket));
      res.once("close", () => {
        ownedSockets.delete(req.socket);
        if (!res.writableFinished && !reaped.has(req.socket)) active.dropped();
      });
      const body = await new Promise<string>((resolve, reject) => {
        const abort = () => reject(active.signal.reason ?? Error("aborted"));
        if (active.signal.aborted) return abort();
        active.signal.addEventListener("abort", abort, { once: true });
        void answer.then(resolve, reject).finally(() => active.signal.removeEventListener("abort", abort));
      });
      assert(active === current && !closing && !res.destroyed);
      socket.check();
      active.check();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
    } catch {
      if (owned) active?.fail();
      if (!res.destroyed) res.writeHead(403).end();
    }
  });
  server.maxConnections = 68;
  server.maxRequestsPerSocket = 1;
  server.on("connection", client => {
    const timer = setTimeout(() => {
      reaped.add(client);
      ownedSockets.get(client)?.fail();
      client.destroy();
    }, 12_000);
    client.once("close", () => clearTimeout(timer));
  });
  const socket = await publishSocket(server, inputs, path, lease);
  return {
    publish(boot: string, opening: string, verify: SiteVerifier) {
      assert(!current && !closing && /^[a-f0-9]{64}$/.test(boot) && opening.length <= 4096);
      socket.check();
      const active = current = exchange(lease, boot, opening, verify);
      return { id: active.id, signal: active.signal, async retire() {
        await active.retire();
        if (current === active) current = undefined;
      } };
    },
    close() {
      return closing ??= (async () => {
        await current?.retire();
        await socket.close();
      })();
    },
  };
}
