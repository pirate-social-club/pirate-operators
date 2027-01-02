// The application's end and the service's stop can cross on their way. A drain
// that the service asked for stays a drain, whatever the application says after
// it. A refusal keeps its reason although the calls that it drops cause a stop.
// Real listener, both peers and the real lifetime. Each order is forced.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { listenCollectorAuthority } from "../deploy/linux/web2-collector-authority.ts";
import { collectorCallDropped, web2CollectorLifetime } from "../deploy/linux/web2-collector-lifetime.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { collectorVerifier } from "../services/linux-collector-authority.ts";
import { siteStart, startupCollector, type SitePins, type SiteVerifier } from "../services/linux-collector-binding.ts";
import { linuxCollectorPeer, type CollectorAdmission } from "../services/linux-collector-peer.ts";
import "./fixtures/service-user.ts";

type Run = Awaited<ReturnType<CollectorAdmission>>["run"];
const boot = "a".repeat(64), digest = "b".repeat(64), tx = `0x${digest}` as const;
const pins: SitePins = { choice: { generation: 1, targetDigest: digest }, installationId: "offline", planDigest: digest,
  originalSha256: tx, registrationTransaction: tx, managedProfileHash: tx, managedProfileGeneration: 1,
  attachmentDigest: tx, custodyBindingDigest: tx, selectionDigest: tx,
  safe: { schema: "pirate.linux-web2-enrollment-evidence/1", transactionHash: tx, registrationBlock: "4",
    registrationBlockHash: tx, safeBlock: "17", safeBlockHash: tx, observedAt: "101", configurationRevision: 1, configurationSha256: digest } };
const gate = () => Promise.withResolvers<void>();
const aborted = (signal: AbortSignal) => signal.aborted ? Promise.resolve() : once(signal, "abort").then(() => {});

async function site(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ca-"))), inputs = join(root, "inputs"), control = join(root, "control");
  for (const dir of [inputs, control]) await mkdir(dir, { mode: 0o700 });
  const { lease, closeControl } = await acquireWeb2ServiceControl(control, "offline", { ownerKind: "web2-service" });
  const host = await listenCollectorAuthority(lease, { installationId: "offline", stateRoot: root, allowedReadOnlyRoots: [inputs],
    allowedWritableRoots: [join(root, "data")], containers: [{ key: "application", ingress: true, user: process.getuid!() + ":" + process.getgid!(),
      mounts: [{ source: inputs, target: inputs, readOnly: true }] }] }, join(inputs, "readback.key"));
  /** `lost` is the service's own decision. `asking` holds the application's next call there. */
  const lost = new AbortController(), expiresAt = Date.now() + 60_000;
  const state = {
    asking: undefined as (() => Promise<void>) | undefined,
    check: undefined as (() => void) | undefined,
    localBeforeEnter: undefined as (() => Promise<void>) | undefined,
  };
  const verify: SiteVerifier = async (_stage, bootId) => ({ bootId, pins, expectedLoaded: JSON.stringify({ bootId, digest }), expiresAt,
    lost: lost.signal, check() { lost.signal.throwIfAborted(); state.check?.(); }, async beforeEnter() { await state.asking?.(); } });
  const callback = host.publish(boot, siteStart(boot, pins), verify), said = gate(), stopArrives = gate();
  const authoritySocket = join(inputs, "collector.sock");
  const send = (input: Request) => new Promise<Response>((resolve, reject) => {
    request({ socketPath: authoritySocket, path: new URL(input.url).pathname, method: input.method, agent: false, signal: input.signal },
      res => resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode,
        headers: { "content-type": res.headers["content-type"] ?? "" } }))).on("error", reject).end();
  });
  const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
  function serve(run: Run) {
    const startup = startupCollector(), application = linuxCollectorPeer(true), ready = async () => ({ initialized: true, bootId: boot }), wait = () => {};
    const server = createServer((req, res) => {
      const loss = new AbortController(), init = { method: "POST", headers: { "content-type": req.headers["content-type"]! }, duplex: "half" };
      res.once("close", () => loss.abort());
      // The opening goes on at once, the service's stop only when it may arrive.
      const frames = async function* () {
        let first = true;
        for await (const part of req) { if (!first) await stopArrives.promise; first = false; yield part as Uint8Array; }
        await stopArrives.promise;
      };
      const outer = new Request("http://private" + req.url, { ...init, signal: loss.signal, body: Readable.toWeb(Readable.from(frames())) } as RequestInit);
      void startup(outer, boot, ready, inner => application(new Request("http://private/collector", { ...init, body: inner.body } as RequestInit),
        boot, ready, async (bootId, signal) => {
          const grant = await collectorVerifier(send, "application", callback.id)("application", bootId, signal);
          return { ...grant, expectedStart: siteStart(bootId, grant.pins), async beforeEnter() {
            await state.localBeforeEnter?.();
            await grant.beforeEnter();
          }, run };
        }, wait), undefined, wait, send).then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        for await (const part of reply.body ?? []) { res.write(part); said.resolve(); }
        res.end();
      }).catch(() => res.destroy());
    });
    t.after(() => { server.close(); server.closeAllConnections(); });
    return once(server.listen(socketPath), "listening");
  }
  t.after(async () => {
    stopArrives.resolve();
    await host.close();
    await closeControl();
    await rm(root, { recursive: true, force: true });
  });
  const lifetime = web2CollectorLifetime({ bootId: boot, socketPath, generation: 1, exchangeId: callback.id,
    signal: AbortSignal.any([lost.signal, callback.signal]),
    async admit() { return { applied: true, bootId: boot, generation: 1, lost: lost.signal, expiresAt, pins }; } });
  return { state, lost, callback, authoritySocket, serve, said, stopArrives, run: () => lifetime.run() };
}

for (const [name, end] of Object.entries<Run>({
  "its next call is refused": async ({ signal, enter }) => { await enter(async () => {}).catch(() => {}); await aborted(signal); },
  "it reports that refusal": async ({ enter }) => { await enter(async () => {}); },
  "it finds a refusal of its own": async () => { throw Error("poll_refused_403"); },
})) test("a drain that the service asked for stays one although " + name + " before the stop arrives", { timeout: 20_000 }, async t => {
  const { lost, serve, said, stopArrives, run } = await site(t), entered = gate(), decided = gate();
  await serve(async session => {
    await session.enter(async () => {});
    entered.resolve();
    await decided.promise;
    await end(session);
  });
  const running = run();
  await entered.promise;
  lost.abort();
  decided.resolve();
  // The application's end is on its way before it has read the stop.
  await said.promise;
  stopArrives.resolve();
  assert.equal(await running, "drained");
});

test("a refusal keeps its reason although the stop for its dropped call arrives first", { timeout: 20_000 }, async t => {
  const { state, callback, serve, stopArrives, run } = await site(t), asking = gate(), settled = gate();
  stopArrives.resolve();
  let stopped = false;
  await serve(async ({ signal, enter }) => {
    await enter(async () => {});
    const open = gate();
    // One call stays open until the stop has arrived. Only then may the peer speak.
    void enter(async () => { open.resolve(); await settled.promise; }).catch(() => {});
    await open.promise;
    state.asking = async () => { asking.resolve(); await aborted(callback.signal); };
    void enter(async () => {}).catch(() => {});
    await asking.promise;
    signal.addEventListener("abort", () => { void aborted(callback.signal).then(() => {
      stopped = true;
      setTimeout(settled.resolve, 200);
    }); }, { once: true });
    throw Error("poll_refused_403");
  });
  assert.equal(await run(), "ended:poll_refused_403");
  assert(stopped);
});

test("a failing local entry keeps its reason although the stop for a dropped sibling arrives first", { timeout: 20_000 }, async t => {
  const { state, callback, serve, stopArrives, run } = await site(t), asking = gate(), settled = gate();
  stopArrives.resolve();
  t.signal.addEventListener("abort", () => settled.resolve(), { once: true });
  let stopped = false;
  await serve(async ({ signal, enter }) => {
    await enter(async () => {});
    const open = gate();
    // One call stays open until the stop has arrived. Only then may the peer speak.
    void enter(async () => { open.resolve(); await settled.promise; }).catch(() => {});
    await open.promise;
    state.asking = async () => { asking.resolve(); await aborted(callback.signal); };
    void enter(async () => {}).catch(() => {});
    await asking.promise;
    signal.addEventListener("abort", () => { void aborted(callback.signal).then(() => {
      stopped = true;
      setTimeout(settled.resolve, 200);
    }); }, { once: true });
    state.localBeforeEnter = async () => { throw Error("collector_held"); };
    await enter(async () => {}).catch(() => {});
    await aborted(signal);
  });
  assert.equal(await run(), "ended:collector_held");
  assert(stopped);
});

test("host-side authority 403 on post-check or pending cap drains cleanly without collector_ended", { timeout: 20_000 }, async t => {
  for (const cause of ["post_check", "pending_cap"] as const) {
    const { state, callback, serve, stopArrives, run } = await site(t), entered = gate(), release = gate();
    const unlock = () => release.resolve();
    callback.signal.addEventListener("abort", unlock, { once: true });
    t.signal.addEventListener("abort", unlock, { once: true });
    stopArrives.resolve();
    let enteredVerify = 0, filledBeforeOverflow = false, overflowStarted = 0, overflowEnded = 0;
    await serve(async ({ signal, enter }) => {
      await enter(async () => {});
      entered.resolve();
      if (cause === "post_check") {
        let checks = 0;
        state.asking = async () => { state.check = () => { if (++checks === 2) throw Error("host_refused"); }; };
        await enter(async () => {}).catch(() => {});
      } else {
        let inFlight = 0;
        const full = gate();
        state.asking = async () => {
          enteredVerify++;
          if (++inFlight === 64) full.resolve();
          await release.promise;
        };
        const burst = Array.from({ length: 64 }, () => enter(async () => {}).catch(() => {}));
        await Promise.race([full.promise, aborted(callback.signal)]);
        if (!callback.signal.aborted && inFlight === 64) {
          filledBeforeOverflow = true;
          overflowStarted = Date.now();
          await enter(async () => {}).catch(() => {});
          overflowEnded = Date.now();
        }
        release.resolve();
        await Promise.all(burst);
      }
      await aborted(signal);
    });
    const running = run();
    await entered.promise;
    assert.equal(await running, "drained", cause);
    assert.equal(callback.signal.aborted, true, cause);
    assert.notEqual(callback.signal.reason, collectorCallDropped, cause);
    if (cause === "pending_cap") {
      assert.equal(filledBeforeOverflow, true, "exchange stopped before all 64 burst requests entered");
      assert.equal(enteredVerify, 64, "request 65 must not enter verification");
      assert(overflowEnded - overflowStarted < 2_000, "overflow took too long: " + (overflowEnded - overflowStarted));
    }
  }
});

test("reaping an unclaimed authority socket leaves a healthy exchange alive", { timeout: 25_000 }, async t => {
  const { lost, callback, authoritySocket, serve, stopArrives, run } = await site(t);
  const entered = gate(), checkAgain = gate(), afterReap = gate();
  stopArrives.resolve();
  const unlock = () => checkAgain.resolve();
  callback.signal.addEventListener("abort", unlock, { once: true });
  t.signal.addEventListener("abort", unlock, { once: true });
  await serve(async ({ signal, enter }) => {
    await enter(async () => {});
    entered.resolve();
    await checkAgain.promise;
    if (!signal.aborted) {
      await enter(async () => {});
      afterReap.resolve();
    }
    await aborted(signal);
  });
  const running = run();
  await entered.promise;
  const idle = connect(authoritySocket);
  t.after(() => idle.destroy());
  await once(idle, "connect");
  idle.write("POST / HTTP/1.1\r\n");
  await once(idle, "close");
  assert.equal(callback.signal.aborted, false, "unclaimed socket reap must not abort active exchange");
  checkAgain.resolve();
  await afterReap.promise;
  lost.abort();
  assert.equal(await running, "drained");
});

test("reaping a socket with a pending owned authority request drains cleanly without collector_ended", { timeout: 25_000 }, async t => {
  const { state, callback, authoritySocket, serve, stopArrives, run } = await site(t);
  const entered = gate(), asking = gate(), release = gate();
  const unlock = () => release.resolve();
  callback.signal.addEventListener("abort", unlock, { once: true });
  t.signal.addEventListener("abort", unlock, { once: true });
  stopArrives.resolve();
  await serve(async ({ signal, enter }) => {
    await enter(async () => {});
    entered.resolve();
    await aborted(signal);
  });
  const running = run();
  await entered.promise;
  const delayed = connect(authoritySocket);
  t.after(() => delayed.destroy());
  await once(delayed, "connect");
  await new Promise(resolve => setTimeout(resolve, 10_500));
  assert.equal(callback.signal.aborted, false);
  state.asking = async () => { asking.resolve(); await release.promise; };
  const askedAt = Date.now();
  delayed.write(`POST /${callback.id}/${boot}/application/enter/${randomUUID()} HTTP/1.1\r\nHost: private\r\nContent-Length: 0\r\n\r\n`);
  await asking.promise;
  assert.equal(await running, "drained");
  assert(Date.now() - askedAt < 4_000, "expected connection reaper before 5s ask timeout");
  assert.equal(callback.signal.aborted, true);
  assert.notEqual(callback.signal.reason, collectorCallDropped);
});
