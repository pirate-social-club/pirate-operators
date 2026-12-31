// Join the restart test's private sockets to the first-song mailbox fixture.
// A signed poll alone cannot prove that later operations are admitted, that
// the selected site answers, or that the original lookup is charged just once.
import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, request as unixRequest } from "node:http";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Readable } from "node:stream";
import test from "node:test";
import { canonical, hashJson } from "../packages/community/common.ts";
import { collectorUrl, verifyCollectorProof } from "../packages/recognition/collector-channel.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { recordingId } from "../packages/recognition/model.ts";
import { startupCollector } from "../services/linux-collector-binding.ts";
import { collectorSession, createCollectorSession } from "../services/linux-community.ts";
import "./fixtures/service-user.ts";
import "./fixtures/primary-service-key.ts";

// The registrar's test key has to be in place before these are loaded.
const { installedCollection } = await import("../deploy/linux/web2-service.ts");
const { collectorSong } = await import("./fixtures/web2-collector-song.ts");

function callbackTiming() {
  const active = new Set<{ start: number }>();
  const totals = { ok: 0, refused: 0, broken: 0, aborted: 0, maxMs: 0, peak: 0 };
  return {
    begin() {
      const item = { start: performance.now() };
      active.add(item);
      totals.peak = Math.max(totals.peak, active.size);
      return (status: number | undefined, aborted: boolean) => {
        active.delete(item);
        totals.maxMs = Math.max(totals.maxMs, Math.round(performance.now() - item.start));
        if (aborted) totals.aborted++;
        else if (status === 200) totals.ok++;
        else if (status) totals.refused++;
        else totals.broken++;
      };
    },
    snapshot() {
      const oldest = active.values().next().value;
      return { ...totals, pending: active.size, oldestMs: oldest ? Math.round(performance.now() - oldest.start) : 0 };
    },
  };
}

// Stand in for workerd's HTTP binding only. Both recipients must reach
// the service's own listener, including every later operation callback.
function callback(socketPath: string, paths: string[], timing: ReturnType<typeof callbackTiming>) {
  return (input: Request) => new Promise<Response>((resolve, reject) => {
    const path = new URL(input.url).pathname;
    paths.push(path);
    const finish = timing.begin();
    let response: IncomingMessage | undefined;
    const call = unixRequest({ socketPath, path, method: input.method, signal: input.signal, agent: false }, res => {
      response = res;
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status: res.statusCode, headers: { "content-type": res.headers["content-type"]! },
      }));
    });
    call.once("close", () => finish(response?.complete ? response.statusCode : undefined, input.signal.aborted));
    call.on("error", reject).end();
  });
}

test("first song uses the activated service socket through settlement and drain", { timeout: 180_000 }, async t => {
  const started = performance.now();
  const root = await realpath(await mkdtemp(join(tmpdir(), "post-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { child, site, mailbox, selected, bootId, socketPath, authority, binding, ports, cost } = await collectorSong(t, root);
  const reasons: string[] = [];
  const startupPaths: string[] = [], appPaths: string[] = [];
  const timing = callbackTiming();
  const startupSend = callback(authority, startupPaths, timing);
  const env = { ...child, COLLECTOR_AUTHORITY: { fetch: callback(authority, appPaths, timing) } };
  const ready = async () => ({ initialized: true, bootId });
  const jobs: Promise<void>[] = [];
  let ended = 0;
  const wait = (job: Promise<void>) => { jobs.push(job.finally(() => { ended++; })); };
  const startup = startupCollector(), polling = Promise.withResolvers<void>();
  const nonces = new Set<string>();
  const traffic = { claims: 0, reclaimed: 0, expiredAtArrival: 0, conflicts: 0, errors: 0, cancelled: 0,
    delivered: 0, deliveryMaxMs: 0 };
  const arrived = new Map<string, number>();
  const app = createCollectorSession(undefined, async request => {
    if (request.url === collectorUrl(selected, "/collect")) {
      const proof = await verifyCollectorProof(selected, "/collect", request.headers);
      assert(proof && !nonces.has(proof.nonce));
      nonces.add(proof.nonce);
      if (nonces.size === 3) polling.resolve();
    }
    try {
      const response = await mailbox.collect(request);
      if (response.status === 200 && request.url === collectorUrl(selected, "/collect")) {
        // Only small poll envelopes. Never tee an audio stream or log a claim.
        const { wire, generation, leaseUntil } = await response.clone().json() as
          { wire: unknown; generation: number; leaseUntil: number };
        arrived.set(hashJson(wire) + "/" + generation, performance.now());
        traffic.claims++;
        if (generation > 1) traffic.reclaimed++;
        if (leaseUntil <= Date.now()) traffic.expiredAtArrival++;
      } else if (response.status === 409) traffic.conflicts++;
      else if (!response.ok) traffic.errors++;
      else if (!request.url.includes("/challenge/")) {
        const at = arrived.get(request.url.split("/").slice(-2).join("/"));
        if (at !== undefined) {
          traffic.delivered++;
          traffic.deliveryMaxMs = Math.max(traffic.deliveryMaxMs, Math.round(performance.now() - at));
        }
      }
      return response;
    } catch (error) {
      if (request.signal.aborted) traffic.cancelled++;
      else traffic.errors++;
      throw error;
    }
  });
  const probe = () => new Request("http://private/collector/" + crypto.randomUUID(), { method: "POST" });
  assert.equal((await collectorSession.fetch(probe(), env, { waitUntil: wait })).status, 404);
  assert.equal((await app.fetch(probe(), child, { waitUntil: wait })).status, 404);
  assert.equal((await startup(probe(), bootId, ready, request => app.fetch(request, env, { waitUntil: wait }),
    undefined, wait)).status, 404);

  const exchange = Promise.withResolvers<void>();
  const outer: string[] = [], inner: string[] = [];
  const server = createServer((req, res) => {
    outer.push(req.url!);
    const loss = new AbortController();
    res.once("close", () => loss.abort());
    const init = { method: req.method, headers: { "content-type": req.headers["content-type"]! },
      signal: loss.signal, body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" };
    const incoming = new Request("http://private" + req.url, init);
    const frames = incoming.clone().text();
    void frames.catch(exchange.reject);
    void startup(incoming, bootId, ready, request => {
      inner.push(request.url);
      return app.fetch(request, env, { waitUntil: wait });
    }, undefined, wait, startupSend).then(async reply => {
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.flushHeaders();
      const receipt = await reply.text();
      const stop = /^.+\n\{"action":"stop","stopId":"([a-f0-9-]{36})"\}\n$/.exec(await frames);
      assert(stop && req.complete);
      assert.equal(receipt, JSON.stringify({ status: "drained", stopId: stop[1] }) + "\n");
      res.end(receipt);
    }).then(exchange.resolve, error => { exchange.reject(error); res.destroy(); });
  });
  let rounds = 0, phase = "startup", holderState = "idle", wireState = "waiting";
  // Emit while the test is still alive, including on timeout. Only counts,
  // fixed states and durations, with at most 18 periodic samples.
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let cpu = process.cpuUsage(), sampled = started;
  // Load and loop delay since the previous sample, beside the counts they slow.
  function machine() {
    const now = performance.now(), used = process.cpuUsage(cpu);
    const values = { load: Math.round(loadavg()[0]! * 10) / 10,
      cpu: Math.round((used.user + used.system) / (now - sampled) / 10) / 100, loopMeanMs: Math.round(loop.mean / 1e6),
      loopP99Ms: Math.round(loop.percentile(99) / 1e6), loopMaxMs: Math.round(loop.max / 1e6) };
    loop.reset();
    cpu = process.cpuUsage();
    sampled = now;
    return values;
  }
  function sample(reason: string) {
    console.log(JSON.stringify({ event: "bridge_post", reason, ms: Math.round(performance.now() - started),
      phase, rounds, holderState, wireState, jobs: jobs.length, ended, reasons,
      startup: startupPaths.length, application: appPaths.length, callbacks: timing.snapshot(),
      rpc: site.chain.rpcMethods.length, documents: site.chain.documentReads.length,
      polls: mailbox.polls, audio: mailbox.audio, answers: mailbox.answers, traffic,
      cost: cost.snapshot(), machine: machine() }));
  }
  let samples = 0;
  const timer = setInterval(() => {
    sample("interval");
    if (++samples === 18) clearInterval(timer);
  }, 10_000);
  const aborted = () => { clearInterval(timer); sample("abort"); };
  t.signal.addEventListener("abort", aborted, { once: true });
  void exchange.promise.then(() => { wireState = "receipt"; }, () => { wireState = "failed"; sample("wire"); });
  // The service's own wiring and times, with the one switch set to on.
  const collection = installedCollection({ binding, collector: ports }, t.signal, true, { report: reason => { reasons.push(reason); } });
  const holder = collection.collector;
  collection.attach(ports.installation);
  try {
    server.listen(socketPath);
    await once(server, "listening");
    holder.start();
    assert.equal(await holder.run(), "disabled");
    assert.equal(mailbox.polls, 0);
    assert.deepEqual([outer, startupPaths, appPaths], [[], [], []]);
    await assert.rejects(lstat(authority), { code: "ENOENT" });

    await holder.change(async () => { site.chain.releaseSafe(); });
    phase = "opening";
    holderState = "running";
    const running = holder.run();
    void running.then(result => { holderState = result; sample("holder"); },
      () => { holderState = "failed"; sample("holder"); });
    await Promise.race([polling.promise, running.then(() => assert.fail("ended before signed polls")),
      exchange.promise.then(() => assert.fail("early drain"))]);
    assert((await lstat(authority)).isSocket());
    const before = appPaths.length;
    assert(before > 1 && mailbox.polls >= 3);
    const charges = async () => (await site.application.db.prepare(
      "SELECT reservation_id,request_hash,amount,status,actual FROM spending_reservations WHERE asset='recognition_requests'"
    ).all()).results;
    phase = "posting";
    sample("polling");
    const posting = site.publish(await site.login(), {
      async deliver(_id, run) {
        rounds++;
        await run();
      },
    });
    const claim = await Promise.race([mailbox.held.promise, posting.then(() => assert.fail("missing authorization"))]);
    sample("authorization");
    const heldCharges = await charges();
    mailbox.release.resolve();
    const song = await posting;
    assert.deepEqual(heldCharges, []);
    assert.equal(song.job.phase, "published");
    assert.equal(claim.source.configurationRevision, 2);
    assert.equal(claim.source.jobId, song.jobId);
    const { post } = await site.assertPublicSong(song);
    assert.equal(post.manifest.postId, claim.source.postId);
    assert(appPaths.length > before);

    phase = "closing";
    sample("published");
    assert.equal(holderState, "running");
    assert.equal(ended, 0);
    const [result] = await Promise.all([running, collection.close(), exchange.promise]);
    assert.equal(result, "drained");
    await Promise.all(jobs);
    sample("drained");
    assert.equal(await holder.run(), "disabled");
    await assert.rejects(lstat(authority), { code: "ENOENT" });
    assert.equal(outer.length, 1);
    assert.match(outer[0]!, /^\/collector\/[a-f0-9-]{36}$/);
    assert.deepEqual(inner, ["http://private" + outer[0]]);
    const prefix = outer[0]!.slice("/collector".length) + "/" + bootId + "/";
    const stages = (paths: string[]) => paths.map(path => {
      assert(path.startsWith(prefix));
      return path.slice(prefix.length, path.lastIndexOf("/"));
    });
    assert.deepEqual(stages(startupPaths), ["startup/admit", "startup/enter"]);
    const calls = stages(appPaths);
    assert.equal(calls[0], "application/admit");
    assert(calls.slice(1).every(call => call === "application/enter"));
    assert.equal(new Set(appPaths).size, appPaths.length);

    const { reservation, recording, originalCall } = await site.recognitionSnapshot(song.jobId);
    assert.equal(reservation.reservation_id, reservationId(claim.source));
    assert.equal(reservation.state, "committed");
    const sourceSha256 = hashJson(claim.source);
    assert.equal(reservation.intent_sha256, sourceSha256);
    assert(reservation.intent_json === canonical(claim.source));
    const operation = originalOperationId(reservation.reservation_id);
    assert.equal(claim.operationId, operation);
    assert.equal(originalCall.operation_id, operation);
    assert.equal(originalCall.state, "received");
    assert.equal(originalCall.request_sha256, hashJson({ intent: sourceSha256, operation }));
    assert(originalCall.receipt_json);

    assert.equal(recording.recording_id, reservation.recording_id);
    assert.equal(recording.recording_id, recordingId(claim.source));
    assert.equal(recording.state, "ready");
    assert.equal(recording.namespace, claim.source.namespace);
    assert(recording.creator_key === claim.source.creatorKey);
    assert.equal(recording.audio_sha256, claim.source.audioSha256);
    assert.equal(recording.audio_bytes, claim.source.audioBytes);
    assert(recording.provider_file_id && recording.provider_match_id);
    // A new recording starts at enrollment round zero, even if a claim was retried.
    // Only the original lookup is settled by the site's catalog validation.
    const verification = hashJson({ purpose: "recognition-effect/2", recordingId: recording.recording_id,
      effect: "verify", round: 0, sourceSha256 });
    assert.notEqual(verification, operation);
    const rows = await charges();
    assert.equal(rows.length, 2);
    assert.deepEqual(new Set(rows), new Set([
      { reservation_id: operation, request_hash: sourceSha256, amount: "1", status: "settled", actual: "1" },
      { reservation_id: verification, request_hash: sourceSha256, amount: "1", status: "reserved", actual: null },
    ]));
    const budgets = await site.application.db.prepare(
      "SELECT reserved,spent FROM spending_budgets WHERE asset='recognition_requests'"
    ).all();
    assert.deepEqual(budgets.results, [{ reserved: "1", spent: "1" }]);
    assert.equal(mailbox.polls, nonces.size);
    assert.equal(mailbox.direct, 0);
    assert.ok(mailbox.audio > 0 && mailbox.answers > 0);
    assert.equal(site.effects.catalogUploads, 1);
    assert.equal(site.effects.broadcasts, 1);
    t.diagnostic(JSON.stringify({ revision: 2, selection: hashJson(selected), signedPolls: nonces.size,
      entries: calls.length - 1, audio: mailbox.audio, answers: mailbox.answers, direct: mailbox.direct,
      post: post.manifest.postId, charges: rows, budgets: budgets.results, catalogUploads: site.effects.catalogUploads,
      broadcasts: site.effects.broadcasts, stop: result }));
  } finally {
    clearInterval(timer);
    t.signal.removeEventListener("abort", aborted);
    sample("cleanup");
    loop.disable();
    mailbox.release.resolve();
    await collection.close().catch(() => {});
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  }
});
