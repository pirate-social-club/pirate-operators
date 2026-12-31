// A service can start empty, race a late source with setup, or reuse a
// pre-activation boot. A failed change, hold, or uncertain drain must not
// admit its replacement. A socket alone cannot admit a poll. A dropped
// connection must stop work even while the signed send refuses to settle.
import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, request as unixRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { foregroundCollector, type CollectorSource } from "../deploy/linux/web2-foreground-collector.ts";
import type { Web2HostAdmission } from "../deploy/linux/web2-profile-authority.ts";
import { serviceCollector } from "../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { collectorUrl, verifyCollectorProof } from "../packages/recognition/collector-channel.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { startupCollector } from "../services/linux-collector-binding.ts";
import { collectorLoaded, collectorSession, createCollectorSession } from "../services/linux-community.ts";
import { siteCollectorSelection } from "../services/linux-recognition-confirmation.ts";
import "./fixtures/service-user.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const gate = () => Promise.withResolvers<void>();
async function service(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "restart-")));
  const control = join(root, "control");
  const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const dispose of cleanup) await dispose(); });
  await mkdir(control, { mode: 0o700 });
  const lock = await acquireWeb2ServiceControl(control, "web2-first-song-fixture-installation", { ownerKind: "web2-service" });
  cleanup.unshift(lock.closeControl);
  return { lease: lock.lease, root, cleanup };
}

test("only the last successful change can resume a started collector", { timeout: 15_000 }, async t => {
  const { lease } = await service(t);
  const disabled = foregroundCollector(lease, t.signal);
  disabled.start();
  assert.equal(await disabled.change(async () => 42), 42);
  assert.equal(await disabled.run(), "disabled");
  await disabled.close();

  let calls = 0;
  const holder = foregroundCollector(lease, t.signal, async () => { calls++; return undefined; });
  await holder.change(async () => {});
  assert.equal(calls, 0);
  assert.equal(await holder.run(), "disabled");
  const finish = gate();
  const slow = holder.change(() => finish.promise);
  await holder.change(async () => {});
  assert.equal(await holder.run(), "disabled");
  assert.equal(calls, 1);
  finish.resolve();
  await slow;
  await turn();
  assert.equal(calls, 2);

  const pending = gate();
  const last = holder.change(() => pending.promise);
  await assert.rejects(holder.change(async () => { throw Error("setup failed"); }), /setup failed/);
  pending.resolve();
  await last;
  await turn();
  assert.equal(calls, 2);
  const shutdown = gate();
  const changing = holder.change(() => shutdown.promise);
  await holder.close();
  shutdown.resolve();
  await changing;
  await turn();
  assert.equal(calls, 2);
  assert.equal(await holder.run(), "disabled");

  const reading = gate(), release = gate();
  const delayed = foregroundCollector(lease, t.signal, async () => {
    reading.resolve();
    await release.promise;
    throw Error("cancelled lookup");
  });
  const pendingRead = delayed.run();
  await reading.promise;
  const closing = delayed.close();
  release.resolve();
  assert.equal(await pendingRead, "cancelled");
  await closing;
  assert.equal(await delayed.run(), "disabled");
});

// Stand in for a private binding. Each recipient crosses the Unix boundary.
function callback(socketPath: string, paths: string[]) {
  return (input: Request) => new Promise<Response>((resolve, reject) => {
    const path = new URL(input.url).pathname;
    paths.push(path);
    const call = unixRequest({ socketPath, path, method: input.method, signal: input.signal, agent: false }, res => {
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status: res.statusCode, headers: { "content-type": res.headers["content-type"]! },
      }));
    });
    call.on("error", reject).end();
  });
}

// Match each response to its own request, including the complete stop line.
function expectedReceipt(frames: string) {
  const stop = /^.+\n\{"action":"stop","stopId":"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"\}\n$/.exec(frames);
  assert(stop);
  return JSON.stringify({ status: "drained", stopId: stop[1] }) + "\n";
}

for (const ending of ["bad receipt", "disconnect", "close"])
test("first activation starts signed collection without restarting the service, then " + ending, { timeout: 120_000 }, async t => {
  const { lease, root, cleanup } = await service(t);
  const inputs = join(root, "inputs"), path = join(inputs, "collector.sock");
  await mkdir(inputs, { mode: 0o700 });
  const target = { installationId: lease.installationId, stateRoot: root, allowedReadOnlyRoots: [inputs],
    allowedWritableRoots: [], containers: [{ key: "application", ingress: true,
      user: process.getuid!() + ":" + process.getgid!(), mounts: [{ source: inputs, target: inputs, readOnly: true }] }] };
  let source: Omit<CollectorSource, "bind"> | undefined;
  const attempts: string[] = [];
  const late = gate(), releaseLate = gate(), cancelled = gate();
  const holder = serviceCollector(lease, t.signal, async signal => {
    const current = source;
    attempts.push(current?.bootId ?? "absent");
    if (attempts.length === 2) {
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      late.resolve();
      await releaseLate.promise;
    }
    return current && { source: current, target, readbackKeyFile: join(inputs, "readback.key") };
  });
  holder.start();
  await turn();
  assert.deepEqual(attempts, ["absent"]);
  await assert.rejects(lstat(path), { code: "ENOENT" });

  const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, authorizationVersion: 2,
    evidenceDirectory: join(root, "evidence"),
    offlineCollector: { targetDigest: "d".repeat(64), transport: async () => assert.fail("no question") } });
  cleanup.unshift(site.close);
  const { application, chain } = site, { env, grant, deployment } = application;
  const original = env.NATIVE_APPLICATION_ORIGINAL_JSON!, activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const { record: { body: plan } } = await web2NativeOriginal(original);
  const { installationId, generation, targetDigest, draft, hostFingerprint, releaseArtifactDigest } = plan;
  const { scope, admissionReference } = JSON.parse(activation).body.attachment.selection;
  const { service: issuer, host } = await renewalFixture(), first = application.configuration();
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const registration = issuer.sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: issuer.trust.keyId,
    scope, grant, admissionReference, deployment, serviceOrigin: deployment.managedOrigin,
    configurationSha256: hashJson(first), registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
  const issuedAt = Date.now() - 1000;
  const admission = host.sign<Web2HostAdmission>({ schema: "pirate.linux-web2-host-admission/1", installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, generation, hostFingerprint,
    releaseArtifactDigest, targetDigest, draftDigest: canonicalDigest(draft), revokedPlanIds: [],
    issuedAt, expiresAt: issuedAt + 180_000 });
  const selection = siteCollectorSelection(first), slots = { original: issuer.sign(selection) };
  const receipt = chain.enrolled.receipt;
  const observed: string[] = [], polls: string[] = [], challenges = new Set<string>();
  const jobs = new Set<Promise<void>>();
  function wait(job: Promise<void>) { jobs.add(job); void job.finally(() => jobs.delete(job)); }
  const held = gate();
  async function boot(bootId: string, holds: string[] = []) {
    const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
    const expectedLoaded = JSON.stringify({ bootId, digest: canonicalDigest(["pirate.linux-collector-loaded/1",
      bootId, generation, original, null, env.COMMUNITY_DEPLOYMENT_PROFILE_JSON, activation,
      env.RECOGNITION_PROFILE_JSON, null, null, null]) });
    const child = { ...env, COMMUNITY_DEPLOYMENT_PROFILE_JSON: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!,
      NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest: null }),
      UPGRADE_HOLD: { fetch: async () => new Response(null, { status: 404 }) } as unknown as NonNullable<typeof env.UPGRADE_HOLD> };
    const lost = new AbortController();
    const input: Omit<CollectorSource, "bind"> = {
      socketPath, bootId, expectedLoaded, original, policy: { generation, targetDigest }, running,
      trust: host.trust, managedTrust: issuer.trust, managedProfileHash: hashText("actual Web2 fixture managed"),
      managedProfileGeneration: 2,
      async observe(expected) {
        observed.push(bootId);
        const loaded = await collectorLoaded.fetch(new Request("http://private/loaded"), child);
        const bytes = await loaded.text();
        assert.equal(bytes, expected);
        return JSON.parse(bytes);
      },
      async read() {
        const current = await application.directorySnapshot();
        assert.equal(current.eligibility.status, "available");
        if (holds.length) held.resolve();
        return { bootId, running, admission, primary: true, retired: true, holds, storagePins: [hashJson(first)],
          activation, applied: application.discussionRenewal!.applied, registration, slots,
          lost: lost.signal, configuration: current.config, transaction: current.configurationEvidence.log.transactionHash,
          safe: { schema: "pirate.linux-web2-enrollment-evidence/1", registrationBlock: String(receipt.blockNumber),
            registrationBlockHash: receipt.blockHash, transactionHash: receipt.transactionHash,
            observedAt: String(Math.floor(Date.now() / 1000)), safeBlock: String(current.blockNumber),
            safeBlockHash: current.blockHash, configurationRevision: 1, configurationSha256: hashJson(current.config).slice(2) } };
      },
    };
    const entered = gate(), release = gate(), exchange = gate();
    const signals: AbortSignal[] = [], events: string[] = [];
    let verified = 0, cancelBy = 0;
    // The server can fail before the foreground observes the broken socket.
    // Keep that failure for the test even when the holder rejects as expected.
    void exchange.promise.catch(entered.reject);
    const startupPaths: string[] = [], appPaths: string[] = [];
    const startupSend = callback(path, startupPaths);
    const sessionEnv = { ...child, COLLECTOR_AUTHORITY: { fetch: callback(path, appPaths) } };
    async function managed(request: Request) {
      assert.equal(request.headers.get("x-pirate-collector-selection"), hashJson(selection));
      if (request.url === collectorUrl(selection, "/challenge/collect")) {
        const nonce = hashJson(crypto.randomUUID());
        challenges.add(nonce);
        return Response.json({ nonce, expiresAt: Date.now() + 5000 });
      }
      assert.equal(request.url, collectorUrl(selection, "/collect"));
      const proof = await verifyCollectorProof(selection, "/collect", request.headers);
      assert(proof && challenges.delete(proof.nonce));
      polls.push(bootId);
      if (++verified === 3) entered.resolve();
      await release.promise;
      return new Response(null, { status: 204 });
    }
    const app = createCollectorSession(undefined, request => {
      const signed = request.url === collectorUrl(selection, "/collect");
      if (signed) signals.push(request.signal);
      const work = managed(request);
      void work.then(() => { if (signed) events.push("settled"); }, error => entered.reject(error));
      return work;
    });
    const startup = startupCollector(), ready = async () => ({ initialized: true, bootId });
    const outer: string[] = [], inner: string[] = [], drained = gate();
    let innerFrames: Promise<string> | undefined, innerReply = "";
    const binding = async (request: Request) => {
      inner.push(request.url);
      innerFrames = request.clone().text();
      void innerFrames.catch(exchange.reject);
      // Start before the application can start any of its 10s poll clocks,
      // including time spent getting and signing each challenge.
      cancelBy = performance.now() + 8_000;
      const timer = setTimeout(() => entered.reject(Error("three signed polls required")), 8_000);
      void entered.promise.then(() => clearTimeout(timer), () => clearTimeout(timer));
      const reply = await app.fetch(request, sessionEnv, { waitUntil: wait });
      return new Response(reply.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!innerReply && chunk.length) events.push("inner receipt");
          innerReply += String.fromCharCode(...chunk);
          controller.enqueue(chunk);
        },
        flush() { events.push("inner EOF"); drained.resolve(); },
      })), reply);
    };
    const probe = () => new Request("http://private/collector/" + crypto.randomUUID(), { method: "POST" });
    assert.equal((await collectorSession.fetch(probe(), sessionEnv, { waitUntil: wait })).status, 404);
    assert.equal((await app.fetch(probe(), child, { waitUntil: wait })).status, 404);
    assert.equal((await startup(probe(), bootId, ready, binding, undefined, wait)).status, 404);
    assert.deepEqual(appPaths, []);
    let broken = false, cut = false, disconnect: (() => void) | undefined;
    const server = createServer((req, res) => {
      outer.push(req.url!);
      disconnect = () => { cut = true; res.destroy(); };
      const loss = new AbortController();
      res.once("close", () => loss.abort());
      const init = { method: req.method, headers: { "content-type": req.headers["content-type"]! },
        signal: loss.signal, body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" };
      const incoming = new Request("http://private" + req.url, init);
      const frames = incoming.clone().text();
      void frames.catch(error => { if (!cut) exchange.reject(error); });
      void startup(incoming, bootId, ready, binding, undefined, wait, startupSend).then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        let receipt: string;
        try { receipt = await reply.text(); }
        catch (error) {
          if (!cut) throw error;
          assert.match(String(error), /collector_interrupted/);
          assert(!broken && res.destroyed && !res.writableFinished && !req.complete);
          events.push("disconnected");
          return;
        }
        assert(!cut && req.complete);
        assert.equal(receipt, expectedReceipt(await frames));
        events.push("valid outer EOF");
        const output = broken ? "wrong" : receipt;
        const sent = finished(res);
        res.end(output);
        await sent;
        assert(res.writableFinished);
        events.push(output === receipt ? "sent original" : "sent wrong");
      }).then(exchange.resolve, error => { exchange.reject(error); res.destroy(); });
    });
    server.listen(socketPath);
    await once(server, "listening");
    cleanup.unshift(async () => {
      release.resolve();
      server.closeAllConnections();
      server.close();
    });
    return { input, entered: entered.promise, release: release.resolve, exchange: exchange.promise,
      async stopped() {
        const timeout = gate();
        const timer = setTimeout(() => timeout.reject(Error("poll cancellation overdue")), Math.max(0, cancelBy - performance.now()));
        try {
          await Promise.race([timeout.promise, Promise.all(signals.map(signal =>
            signal.aborted ? undefined : new Promise<void>(resolve =>
              signal.addEventListener("abort", () => resolve(), { once: true }))))]);
          assert(performance.now() < cancelBy, "poll cancellation overdue");
          assert.equal(signals.length, 3);
          for (const signal of signals) {
            assert(signal.aborted);
            assert.equal(signal.reason.name, "AbortError");
          }
          assert.deepEqual(events, []);
        } finally { clearTimeout(timer); }
      },
      completed() { events.push("completed"); },
      async checkDrain(end: "replacement" | "close" | "bad receipt" | "disconnect") {
        await exchange.promise;
        assert(innerFrames);
        assert.equal(innerReply, expectedReceipt(await innerFrames));
        assert.equal(signals.length, 3);
        assert.deepEqual(events, ["settled", "settled", "settled", "inner receipt", "inner EOF",
          ...(end === "disconnect" ? ["disconnected"] :
            ["valid outer EOF", end === "bad receipt" ? "sent wrong" : "sent original", "completed"])]);
        t.diagnostic(JSON.stringify({ end, events }));
      },
      breakReceipt() { broken = true; }, disconnect() { disconnect!(); }, drained: drained.promise,
      check() {
        assert.equal(signals.length, 3);
        assert(signals.every(signal => !signal.aborted));
        assert(performance.now() < cancelBy);
        assert(observed.filter(value => value === bootId).length >= 3);
        assert.equal(outer.length, 1);
        assert.match(outer[0]!, /^\/collector\/[a-f0-9-]{36}$/);
        assert.deepEqual(inner, ["http://private" + outer[0]]);
        const prefix = outer[0]!.slice("/collector".length) + "/" + bootId + "/";
        const stages = (paths: string[]) => paths.map(value => {
          assert(value.startsWith(prefix));
          return value.slice(prefix.length, value.lastIndexOf("/"));
        });
        assert.deepEqual(stages(startupPaths), ["startup/admit", "startup/enter"]);
        const calls = stages(appPaths);
        assert.equal(calls[0], "application/admit");
        assert(calls.length > 1 && calls.slice(1).every(call => call === "application/enter"));
        assert.equal(new Set(appPaths).size, appPaths.length);
      } };
  }

  const prepared = await boot("a".repeat(64)), applied = await boot("b".repeat(64), ["activation"]);
  const active = await boot("c".repeat(64)), next = await boot("d".repeat(64));
  cleanup.unshift(async () => {
    releaseLate.resolve();
    for (const child of [prepared, applied, active, next]) child.release();
    await holder.close().catch(() => {});
    await Promise.allSettled(jobs);
  });
  await holder.change(async () => { source = prepared.input; });
  await late.promise;
  const preparing = holder.run();
  assert.equal(holder.run(), preparing);
  const apply = holder.change(async () => { source = applied.input; });
  await cancelled.promise;
  assert.equal(source, prepared.input);
  releaseLate.resolve();
  assert.equal(await preparing, "cancelled");
  await apply;
  await held.promise;
  await assert.rejects(holder.run(), /collector_held/);
  assert.deepEqual(observed, []);
  assert.deepEqual(polls, []);

  await assert.rejects(lstat(path), { code: "ENOENT" });
  await holder.change(async () => { source = active.input; });
  await active.entered;
  assert.deepEqual(attempts, ["absent", prepared.input.bootId, applied.input.bootId, active.input.bootId]);
  assert.deepEqual([...new Set(polls)], [active.input.bootId]);
  active.check();
  let replacing = false;
  const replace = holder.change(async () => {
    active.completed();
    replacing = true;
    await assert.rejects(lstat(path), { code: "ENOENT" });
    source = next.input;
  });
  await active.stopped();
  await turn();
  assert(!replacing);
  assert.equal(source, active.input);
  assert.equal(attempts.length, 4);
  active.release();
  await Promise.all([replace, active.exchange]);
  await active.checkDrain("replacement");
  await active.drained;
  await next.entered;
  assert.deepEqual([...new Set(polls)], [active.input.bootId, next.input.bootId]);

  next.check();
  assert.equal(attempts.length, 5);
  const runningAttempt = holder.run();
  if (ending === "close") {
    let closed = false;
    const closing = holder.close().then(() => { next.completed(); closed = true; });
    await next.stopped();
    await turn();
    assert(!closed);
    assert((await lstat(path)).isSocket());
    next.release();
    const [result] = await Promise.all([runningAttempt, closing, next.exchange]);
    assert.equal(result, "drained");
    await next.checkDrain("close");
    await assert.rejects(lstat(path), { code: "ENOENT" });
    return;
  }
  if (ending === "disconnect") {
    const failed = assert.rejects(runningAttempt, /drain_unconfirmed/);
    let drained = false;
    void next.drained.then(() => { drained = true; });
    next.disconnect();
    await next.stopped();
    await failed;
    assert(!drained);
    await assert.rejects(holder.change(async () => assert.fail("lost connection")), /drain_unconfirmed/);
    next.release();
    await next.checkDrain("disconnect");
    await next.drained;
    await assert.rejects(holder.close(), /drain_unconfirmed/);
    return;
  }
  next.breakReceipt();
  const refused = assert.rejects(holder.change(async () => assert.fail("unconfirmed drain")), /drain_unconfirmed/)
    .then(() => next.completed());
  await next.stopped();
  next.release();
  await Promise.all([refused, next.exchange]);
  await next.checkDrain("bad receipt");
  await assert.rejects(holder.run(), /drain_unconfirmed/);
  await assert.rejects(holder.close(), /drain_unconfirmed/);
  assert.equal(attempts.length, 5);
  t.diagnostic(JSON.stringify({ attempts, observations: observed.length, signedPolls: polls.length }));
});
