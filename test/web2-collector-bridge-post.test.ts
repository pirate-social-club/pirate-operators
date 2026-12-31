// Join the restart test's private sockets to the first-song mailbox fixture.
// A signed poll alone cannot prove that later operations are admitted, that
// the selected site answers, or that the original lookup is charged just once.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, request as unixRequest } from "node:http";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { canonicalDigest, verifyRecord } from "../deploy/linux/installed-records.ts";
import type { CollectorSource } from "../deploy/linux/web2-foreground-collector.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import type { Web2HostAdmission } from "../deploy/linux/web2-profile-authority.ts";
import { serviceCollector } from "../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { evaluateWeb2Eligibility } from "../packages/community/web2-directory-reader.ts";
import { web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { collectorUrl, verifyCollectorProof } from "../packages/recognition/collector-channel.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { recordingId } from "../packages/recognition/model.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { startupCollector } from "../services/linux-collector-binding.ts";
import { collectorLoaded, collectorSession, createCollectorSession } from "../services/linux-community.ts";
import { siteCollectorSelection } from "../services/linux-recognition-confirmation.ts";
import { keptD1Handles } from "./fixtures/kept-d1-handles.ts";
import { postMailbox } from "./fixtures/service-post-mailbox.ts";
import "./fixtures/service-user.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

// Synthetic host inputs as in web2-service-post. Only the foreground gets
// the guarded source. The application loads its own profile and bindings.
async function installation(t: TestContext, root: string, socketPath: string) {
  let mailbox!: Awaited<ReturnType<typeof postMailbox>>;
  const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, authorizationVersion: 2,
    evidenceDirectory: join(root, "evidence"),
    offlineCollector: { targetDigest: "d".repeat(64), transport: request => mailbox.question(request) } });
  t.after(site.close);
  const { application, chain } = site, { env, deployment, grant } = application;
  const original = env.NATIVE_APPLICATION_ORIGINAL_JSON!, activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const native = await web2NativeOriginal(original), plan = native.record.body;
  const { installationId, generation, draft, targetDigest, hostFingerprint, releaseArtifactDigest } = plan;
  const publishing = web2PublishingActivationBody(verifyRecord(JSON.parse(activation), native.trust), plan);
  const { scope, admissionReference } = publishing.attachment.selection;
  const { host, service } = await renewalFixture(), first = application.configuration();
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const registration = service.sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: service.trust.keyId,
    scope, grant, admissionReference, deployment, serviceOrigin: deployment.managedOrigin,
    configurationSha256: hashJson(first), registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const learning = await chain.deployLearningResultsV5();
  const prior = await chain.holdSafe();
  const second = await chain.publishPrivatePracticeRevision(learning);
  assert.deepEqual(await application.liveConfiguration(), first);
  chain.releaseSafe();
  const approved = await application.directorySnapshot();
  assert.deepEqual(approved.config, second);
  const { log } = approved.configurationEvidence;
  const template = renewalPractice(draft, root, false);
  template.learning!.contract = second.learningRecords;
  const record = host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template,
    configurationRevision: 2, configurationUri: log.args.uri, configurationSha256: hashJson(second),
    activationTransactionHash: log.transactionHash }));
  const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
  const practiceActivationDigest = canonicalDigest(record.body);
  const applied = canonical({ schema: "pirate.web2-private-practice-activation-applied/1",
    planId: plan.planId, planDigest: canonicalDigest(plan), activationDigest: practiceActivationDigest,
    containers: running, configurationRevision: 2, activationTransactionHash: log.transactionHash,
    learningRecords: second.learningRecords, restartElapsedMs: 1000, publishingActivationDigest: canonicalDigest(publishing) }) + "\n";
  const slots = { original: service.sign(siteCollectorSelection(first)), practice: service.sign(siteCollectorSelection(second)) };
  mailbox = await postMailbox(t, site, { selected: true, registration, trust: service.trust,
    expectedLearningRecords: second.learningRecords, collector: slots });

  // Rewind only the simulated safe head for the first service lookup.
  await chain.holdSafe(prior);
  const profile = buildWeb2PrivatePracticeFromPolicy(draft.deployment, native.durableScope, template);
  const practice = profile.applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  const bootId = "b".repeat(64), deploymentText = env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!;
  const expectedLoaded = JSON.stringify({ bootId, digest: canonicalDigest(["pirate.linux-collector-loaded/1",
    bootId, generation, original, null, deploymentText, activation, env.RECOGNITION_PROFILE_JSON,
    practice, null, practiceActivationDigest]) });
  const child = { ...env, DB: keptD1Handles(env.DB),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: deploymentText, COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: practice,
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest }),
    UPGRADE_HOLD: { fetch: async () => new Response(null, { status: 404 }) } as unknown as NonNullable<typeof env.UPGRADE_HOLD> };
  const issuedAt = Date.now() - 1000;
  const admission = host.sign<Web2HostAdmission>({ schema: "pirate.linux-web2-host-admission/1", installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, generation, hostFingerprint,
    releaseArtifactDigest, targetDigest, draftDigest: canonicalDigest(draft), revokedPlanIds: [],
    issuedAt, expiresAt: issuedAt + 180_000 });
  const receipt = chain.enrolled.receipt, lost = new AbortController();
  // The application enters the host guard even for its individual RPC and
  // gateway calls. Keep the simulated host's own full scan outside that path.
  const fixed = structuredClone({ bootId, running, admission, primary: true, retired: true, holds: [] as string[],
    storagePins: [hashJson(first), hashJson(second)], activation, applied: application.discussionRenewal!.applied,
    practice: { record, applied }, registration, slots });
  const maxAge = BigInt(plan.registrationAuthority.maxSafeBlockAgeSeconds);
  const hostStats = { reads: 0, refreshes: 0, refreshing: false, maxMs: 0, invalid: false };
  let current: typeof approved | undefined;
  function invalidate() {
    current = undefined;
    hostStats.invalid = true;
    lost.abort();
  }
  async function refresh(signal: AbortSignal) {
    const started = performance.now();
    hostStats.refreshing = true;
    try {
      signal.throwIfAborted();
      lost.signal.throwIfAborted();
      const view = await application.directorySnapshot();
      signal.throwIfAborted();
      lost.signal.throwIfAborted();
      const prior = current ?? approved;
      assert.equal(view.eligibility.status, "available");
      assert.equal(hashJson(view.config), slots.practice.body.configurationSha256);
      assert.equal(view.configurationEvidence.log.transactionHash, log.transactionHash);
      assert(view.blockNumber >= prior.blockNumber);
      if (view.blockNumber === prior.blockNumber) assert.equal(view.blockHash, prior.blockHash);
      current = structuredClone(view);
      hostStats.refreshes++;
    } catch (error) {
      invalidate();
      throw error;
    } finally {
      hostStats.refreshing = false;
      hostStats.maxMs = Math.max(hostStats.maxMs, Math.round(performance.now() - started));
    }
  }
  const source: Omit<CollectorSource, "bind"> = {
    socketPath, bootId, expectedLoaded, original, running, trust: host.trust, managedTrust: service.trust,
    managedProfileHash: hashText("actual Web2 fixture managed"), managedProfileGeneration: 2,
    policy: { generation, targetDigest, expectedLearningRecords: second.learningRecords,
      privatePracticeDigest: hashJson(template) },
    async observe(expected) {
      const response = await collectorLoaded.fetch(new Request("http://private/loaded"), child);
      assert.equal(response.status, 200);
      const bytes = await response.text();
      assert.equal(bytes, expected);
      return JSON.parse(bytes);
    },
    async read(signal) {
      signal.throwIfAborted();
      lost.signal.throwIfAborted();
      hostStats.reads++;
      const view = current;
      // Never re-stamp a cached head. Re-evaluate the authenticated snapshot
      // against the original freshness policy on every entry.
      if (!view || evaluateWeb2Eligibility(view.verificationSnapshot,
        BigInt(Math.floor(Date.now() / 1000)), maxAge).status !== "available") {
        invalidate();
        throw Error("fixture_host_snapshot_unavailable");
      }
      return { ...structuredClone(fixed), lost: lost.signal, configuration: structuredClone(view.config),
        transaction: view.configurationEvidence.log.transactionHash,
        safe: { schema: "pirate.linux-web2-enrollment-evidence/1", registrationBlock: String(receipt.blockNumber),
          registrationBlockHash: receipt.blockHash, transactionHash: receipt.transactionHash,
          observedAt: String(view.verificationSnapshot.capturedAt), safeBlock: String(view.blockNumber),
          safeBlockHash: view.blockHash, configurationRevision: 2, configurationSha256: hashJson(view.config).slice(2) } };
    },
  };
  return { source, child, site, mailbox, installationId, selected: slots.practice.body, refresh, invalidate, hostStats };
}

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

// Split one guarded entry from outside: lease checks, the source read, and the
// host's own verification between that read and the next lease check.
function inspectTiming() {
  const entry = new AsyncLocalStorage<{ readAt: number }>();
  const totals = { entries: 0, readMs: 0, verifyMs: 0, verifyMaxMs: 0, leaseChecks: 0, leaseMs: 0 };
  return {
    lease<T extends { assertHeld(): Promise<void> }>(lease: T): T {
      return { ...lease, async assertHeld() {
        const started = performance.now(), open = entry.getStore();
        if (open?.readAt) {
          totals.verifyMs += started - open.readAt;
          totals.verifyMaxMs = Math.max(totals.verifyMaxMs, started - open.readAt);
          open.readAt = 0;
        }
        try { await lease.assertHeld(); }
        finally {
          totals.leaseChecks++;
          totals.leaseMs += performance.now() - started;
        }
      } };
    },
    read<A extends unknown[], R>(work: (...args: A) => Promise<R>) {
      return async (...args: A) => {
        const started = performance.now(), open = { readAt: 0 };
        entry.enterWith(open);
        try { return await work(...args); }
        finally {
          totals.entries++;
          open.readAt = performance.now();
          totals.readMs += open.readAt - started;
        }
      };
    },
    snapshot: () => Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Math.round(value)])),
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
  const control = join(root, "control"), inputs = join(root, "inputs"), authority = join(inputs, "collector.sock");
  const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
  await mkdir(control, { mode: 0o700 });
  await mkdir(inputs, { mode: 0o700 });
  const { source, child, site, mailbox, installationId, selected, refresh, invalidate, hostStats } =
    await installation(t, root, socketPath)
      .finally(() => { t.after(() => rm(root, { recursive: true, force: true })); });
  const { bootId } = source;
  const target = { installationId, stateRoot: root, allowedReadOnlyRoots: [inputs], allowedWritableRoots: [],
    containers: [{ key: "application", ingress: true, user: process.getuid!() + ":" + process.getgid!(),
      mounts: [{ source: inputs, target: inputs, readOnly: true }] }] };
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
  const lock = await acquireWeb2ServiceControl(control, installationId, { ownerKind: "web2-service" });
  let lookups = 0, rounds = 0, phase = "startup", holderState = "idle", wireState = "waiting";
  // Emit while the test is still alive, including on timeout. Only counts,
  // fixed states and durations, with at most 18 periodic samples.
  const inspecting = inspectTiming(), loop = monitorEventLoopDelay({ resolution: 10 });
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
      phase, rounds, holderState, wireState, jobs: jobs.length, ended, lookups, hostStats,
      startup: startupPaths.length, application: appPaths.length, callbacks: timing.snapshot(),
      rpc: site.chain.rpcMethods.length, documents: site.chain.documentReads.length,
      polls: mailbox.polls, audio: mailbox.audio, answers: mailbox.answers, traffic,
      inspect: inspecting.snapshot(), machine: machine() }));
  }
  let samples = 0;
  const timer = setInterval(() => {
    sample("interval");
    if (++samples === 18) clearInterval(timer);
  }, 10_000);
  const aborted = () => { clearInterval(timer); sample("abort"); invalidate(); };
  t.signal.addEventListener("abort", aborted, { once: true });
  void exchange.promise.then(() => { wireState = "receipt"; }, () => { wireState = "failed"; sample("wire"); });
  const holder = serviceCollector(inspecting.lease(lock.lease), t.signal, async signal => {
    lookups++;
    const current = await site.application.liveConfiguration();
    if (current.configurationRevision === 1) return;
    assert.equal(hashJson(current), selected.configurationSha256);
    await refresh(signal);
    return { source: { ...source, read: inspecting.read(source.read) }, target, readbackKeyFile: join(inputs, "readback.key") };
  });
  try {
    server.listen(socketPath);
    await once(server, "listening");
    holder.start();
    assert.equal(await holder.run(), "disabled");
    assert.equal(mailbox.polls, 0);
    assert.deepEqual([outer, startupPaths, appPaths], [[], [], []]);
    await assert.rejects(lstat(authority), { code: "ENOENT" });

    await holder.change(async () => { site.chain.releaseSafe(); });
    assert.equal(lookups, 2, "activation must start the second lookup without a manual run");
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
        await refresh(t.signal);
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
    const [result] = await Promise.all([running, holder.close(), exchange.promise]);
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
    invalidate();
    mailbox.release.resolve();
    await holder.close().catch(() => {});
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await lock.closeControl();
  }
});
