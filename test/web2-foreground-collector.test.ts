// The service can lose the gate after inspection, a successor can inherit
// a stale slot, or a broken inner response can falsely acknowledge drain.
// Exercise the Unix transport. Only the local test process pairs the two
// verifier callbacks. No installed route can obtain them from the wire.
import assert from "node:assert/strict";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { createServer, request as unixRequest } from "node:http";
import { connect, createServer as relayServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { listenCollectorAuthority } from "../deploy/linux/web2-collector-authority.ts";
import { foregroundCollector, type CollectorSource } from "../deploy/linux/web2-foreground-collector.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import type { Web2HostAdmission } from "../deploy/linux/web2-profile-authority.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { proofHeader } from "../packages/recognition/collector-channel.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { startupCollector, type SiteVerifier } from "../services/linux-collector-binding.ts";
import { collectorSession, createCollectorSession } from "../services/linux-community.ts";
import { siteCollectorSelection } from "../services/linux-recognition-confirmation.ts";
import { servicePort } from "./fixtures/collector-service-port.ts";
import "./fixtures/service-user.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

const gate = () => Promise.withResolvers<void>();
async function bounded<T>(work: Promise<T>, stage: string) {
  const limit = Promise.withResolvers<never>();
  const timer = setTimeout(() => limit.reject(Error("timeout waiting for " + stage)), 8_000);
  try { return await Promise.race([work, limit.promise]); }
  finally { clearTimeout(timer); }
}

// With no prefetch, only a peer that consumed the opening and is reading
// for stop can pass this barrier. A connection or headers alone cannot.
function watchOpening(body: ReadableStream<Uint8Array>, waiting: () => void) {
  const reader = body.getReader();
  let complete = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (complete) waiting();
      const part = await reader.read();
      if (part.done) return controller.close();
      complete = part.value.includes(10);
      controller.enqueue(part.value);
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

type Snapshot = Awaited<ReturnType<CollectorSource["read"]>>;
interface Change {
  name: string;
  // Already so when the exchange is admitted.
  before?: Partial<Snapshot>;
  // Applied to the host's facts between two entries, or while one is reading.
  apply(facts: Snapshot, authority: AbortController): Partial<Snapshot> | void;
  reading?: boolean;
  accepted?: boolean;
  restore?(): Promise<void>;
}

// Everything compared before admission can change between two entries of an
// admitted exchange, and nothing already proved for it may hide that. Use the
// service's own socket and lease with the application's exact request lines.
async function changesBetweenEntries(t: TestContext, { lease, root, source, changes }: {
  lease: OperationLease; root: string; source: CollectorSource; changes: Change[];
}) {
  const { bootId } = source, inputs = join(root, "inputs");
  const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
  await mkdir(inputs, { mode: 0o700 });
  const target = { installationId: lease.installationId, stateRoot: root, allowedReadOnlyRoots: [inputs],
    allowedWritableRoots: [], containers: [{ key: "application", ingress: true,
      user: process.getuid!() + ":" + process.getgid!(), mounts: [{ source: inputs, target: inputs, readOnly: true }] }] };
  const { lost: _, ...facts } = await source.read(t.signal);
  let opened = Promise.withResolvers<string>(), stops = 0;
  const server = createServer(async (req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson", "x-pirate-boot": bootId }).flushHeaders();
    opened.resolve(req.url!.slice("/collector/".length));
    let frames = "";
    for await (const part of req) frames += part;
    stops++;
    res.end(JSON.stringify({ status: "drained", stopId: JSON.parse(frames.split("\n")[1]!).stopId }) + "\n");
  });
  server.listen(socketPath);
  await once(server, "listening");
  try {
    for (const change of changes) await t.test("refuses " + change.name, { timeout: 15_000 }, async () => {
      opened = Promise.withResolvers();
      stops = 0;
      const authority = new AbortController();
      const current: Snapshot = { ...structuredClone({ ...facts, ...change.before }), lost: authority.signal };
      let reads = 0, during: (() => void) | undefined;
      const holder = foregroundCollector(lease, t.signal, async () => {
        const { bind: _, ...fixed } = source;
        return { ...fixed, socketPath, listen: () => listenCollectorAuthority(lease, target, join(inputs, "readback.key")),
          async read() {
            reads++;
            during?.();
            // The host's own objects, not copies. A change may be made in place.
            const { safe } = current;
            return { ...current, safe: { ...safe, observedAt: safe.observedAt === facts.safe.observedAt
              ? String(Math.floor(Date.now() / 1000)) : safe.observedAt } };
          } };
      });
      const run = holder.run();
      try {
        const id = await Promise.race([opened.promise, run.then(() => assert.fail("ended before admission"))]);
        const ask = (step: string) => new Promise<number>((resolve, reject) => {
          unixRequest({ socketPath: join(inputs, "collector.sock"), method: "POST", agent: false,
            path: ["", id, bootId, step, crypto.randomUUID()].join("/") }, res => {
            res.resume();
            res.once("end", () => resolve(res.statusCode!));
          }).on("error", reject).end();
        });
        for (const step of ["startup/admit", "startup/enter", "application/admit", "application/enter", "application/enter"])
          assert.equal(await ask(step), 200, step);
        assert.equal(reads, 6, "every entry needs its own fresh read");
        const apply = () => { during = undefined; Object.assign(current, change.apply(current, authority)); };
        if (change.reading) during = apply;
        else apply();
        if (change.accepted) {
          assert.equal(await ask("application/enter"), 200);
          assert.equal(await ask("application/enter"), 200);
          assert.equal(reads, 8);
          assert.equal(stops, 0);
          current.holds = ["renewal"];
        }
        assert.equal(await ask("application/enter"), 403);
        assert.equal(await bounded(run, "drain"), "drained");
        assert.equal(stops, 1);
      } finally {
        await change.restore?.();
        t.mock.restoreAll();
        authority.abort();
        await holder.close();
      }
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

for (const [revision, disconnect] of [[1, false], [2, false], [1, true]] as const)
  test(disconnect ? "foreground Unix loss alone fences replacement through application drain" :
    "foreground service owns the boot through application drain, revision " + revision,
  { timeout: 120_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "holder-")));
    const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
    t.after(async () => {
      const failures = [];
      for (const dispose of cleanup) {
        try { await dispose(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "holder cleanup failed");
    });
    const control = join(root, "control"), socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
    await mkdir(control, { mode: 0o700 });
    const bootId = "b".repeat(64), observer = await servicePort(t, root, bootId);
    const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, authorizationVersion: 2,
      evidenceDirectory: join(root, "evidence"),
      offlineCollector: { targetDigest: observer.plan.targetDigest, transport: async () => assert.fail("no question") } });
    cleanup.unshift(site.close);
    const { application, chain } = site, { env, grant, deployment } = application;
    const original = env.NATIVE_APPLICATION_ORIGINAL_JSON!, activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
    const native = await web2NativeOriginal(original), plan = native.record.body;
    const { installationId, generation, targetDigest, draft, hostFingerprint, releaseArtifactDigest } = plan;
    const { scope, admissionReference } = JSON.parse(activation).body.attachment.selection;
    const { service, host } = await renewalFixture(), first = application.configuration();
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
    if (revision === 2) await chain.publishPrivatePracticeRevision(await chain.deployLearningResultsV5());
    const view = await application.directorySnapshot(), { config, configurationEvidence: { log } } = view;
    assert.equal(config.configurationRevision, revision);
    const template = renewalPractice(draft, root, false);
    template.learning!.contract = config.learningRecords;
    const practice = revision === 2 ? host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template,
      configurationRevision: 2, configurationUri: log.args.uri, configurationSha256: hashJson(config),
      activationTransactionHash: log.transactionHash })) : undefined;
    const profile = practice ? buildWeb2PrivatePracticeFromPolicy(deployment, native.durableScope, template)
      .applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text! : null;
    const practiceActivationDigest = practice ? canonicalDigest(practice.body) : null;
    const expectedLoaded = JSON.stringify({ bootId, digest: canonicalDigest(["pirate.linux-collector-loaded/1",
      bootId, generation, original, null, env.COMMUNITY_DEPLOYMENT_PROFILE_JSON, activation,
      env.RECOGNITION_PROFILE_JSON, profile, null, practiceActivationDigest]) });
    const child = { ...env, COMMUNITY_DEPLOYMENT_PROFILE_JSON: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!,
      NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest }),
      ...(profile && { COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: profile }),
      UPGRADE_HOLD: { fetch: async () => new Response(null, { status: 404 }) } as unknown as NonNullable<typeof env.UPGRADE_HOLD> };
    observer.boot(child, expectedLoaded);
    const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
    const issuedAt = Date.now() - 1000;
    const admission = host.sign<Web2HostAdmission>({ schema: "pirate.linux-web2-host-admission/1", installationId,
      directoryInstallationId: scope.installationId, communityId: scope.communityId, generation, hostFingerprint,
      releaseArtifactDigest, targetDigest, draftDigest: canonicalDigest(draft), revokedPlanIds: [],
      issuedAt, expiresAt: issuedAt + 180_000 });
    const slots = { original: service.sign(siteCollectorSelection(first)),
      ...(practice && { practice: service.sign(siteCollectorSelection(config)) }) };
    const policy = { generation, targetDigest, ...(practice && { expectedLearningRecords: config.learningRecords,
      privatePracticeDigest: practice.body.privatePracticeDigest }) };
    const receipt = chain.enrolled.receipt;
    let transition = new AbortController(), reads = 0, observations = 0;
    let pair: SiteVerifier | undefined;
    const events: string[] = [], grants: AbortSignal[] = [], sessions: AbortSignal[] = [], sends: AbortSignal[] = [];
    const state = { bootId, running, admission, primary: true, retired: true, holds: [] as string[],
      storagePins: [hashJson(first), ...(practice ? [hashJson(config)] : [])],
      activation, applied: application.discussionRenewal!.applied, registration, slots,
      practice: practice && { record: practice, applied: canonical({
        schema: "pirate.web2-private-practice-activation-applied/1", planId: plan.planId,
        planDigest: canonicalDigest(plan), activationDigest: practiceActivationDigest, containers: running,
        configurationRevision: 2, activationTransactionHash: log.transactionHash, learningRecords: config.learningRecords,
        restartElapsedMs: 1000, publishingActivationDigest: canonicalDigest(JSON.parse(activation).body) }) + "\n" } };
    const source: CollectorSource = {
      socketPath, bootId, expectedLoaded, original, policy, running: structuredClone(running),
      trust: host.trust, managedTrust: service.trust, managedProfileHash: hashText("actual Web2 fixture managed"),
      managedProfileGeneration: 2, bind(verify) {
        if (verify) events.push("bind");
        pair = verify && (async (stage, id, signal) => {
          events.push(stage);
          sessions.push(signal);
          const grant = await verify(stage, id, signal);
          grants.push(grant.lost);
          return grant;
        });
      },
      async observe(expected) { observations++; return observer.observe(expected); },
      async read() {
        reads++;
        const current = await application.directorySnapshot();
        assert.equal(current.eligibility.status, "available");
        assert.equal((await chain.client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
        return { ...state, lost: transition.signal, configuration: current.config,
          transaction: current.configurationEvidence.log.transactionHash, safe: {
            schema: "pirate.linux-web2-enrollment-evidence/1", registrationBlock: String(receipt.blockNumber),
            registrationBlockHash: receipt.blockHash, transactionHash: receipt.transactionHash,
            observedAt: String(Math.floor(Date.now() / 1000)), safeBlock: String(current.blockNumber),
            safeBlockHash: current.blockHash, configurationRevision: revision, configurationSha256: hashJson(current.config).slice(2),
          } };
      },
    };
    const lock = await acquireWeb2ServiceControl(control, installationId, { ownerKind: "web2-service" });
    cleanup.unshift(lock.closeControl);
    const holder = foregroundCollector(lock.lease, t.signal, source);
    let entered = gate(), release = gate(), stopped = gate(), broken = false, polls = 0;
    const startup = startupCollector(), jobs = new Set<Promise<void>>();
    function wait(job: Promise<void>) { jobs.add(job); void job.finally(() => jobs.delete(job)); }
    const app = createCollectorSession((...args) => pair!(...args), async request => {
      assert.equal(request.headers.get("x-pirate-collector-selection"), hashJson(siteCollectorSelection(config)));
      if (request.url.includes("/challenge/")) return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5000 });
      assert(request.headers.has(proofHeader));
      polls++;
      sends.push(request.signal);
      events.push("poll");
      request.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      entered.resolve();
      await release.promise;
      events.push("settled");
      return new Response(null, { status: 204 });
    });
    const ready = async () => { events.push("ready"); return { initialized: true, bootId }; };
    let innerRequest: Promise<string> | undefined, innerDrain = "";
    async function expectedDrain() {
      assert(innerRequest);
      const text = await bounded(innerRequest, "inner stop and EOF");
      const stop = /^.+\n\{"action":"stop","stopId":"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"\}\n$/.exec(text);
      assert(stop);
      return JSON.stringify({ status: "drained", stopId: stop[1] }) + "\n";
    }
    const binding = async (request: Request) => {
      events.push("binding");
      const trace = disconnect && polls === 0;
      if (trace || broken) innerRequest = request.clone().text().catch(() => "");
      const response = await app.fetch(request, child, { waitUntil: wait });
      if (trace) return new Response(response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { innerDrain += String.fromCharCode(...chunk); controller.enqueue(chunk); },
        flush() { events.push("inner EOF"); },
      })), response);
      if (!broken) return response;
      innerDrain = await response.text();
      events.push("corrupt");
      return new Response("wrong", response);
    };
    const unauthorized = () => new Request("http://private/collector", { method: "POST",
      headers: { "content-type": "application/x-ndjson", "x-pirate-readback-key": "a".repeat(64) },
      body: JSON.stringify({ action: "start", appBootId: bootId }) + "\n" });
    assert.equal((await startup(unauthorized(), bootId, ready, binding, undefined, wait)).status, 404);
    assert.equal((await collectorSession.fetch(unauthorized(), child, { waitUntil: wait })).status, 404);
    assert.equal(await foregroundCollector(lock.lease, t.signal).run(), "disabled");
    const waiting = gate();
    const server = createServer((req, res) => {
      const loss = new AbortController();
      res.once("close", () => loss.abort());
      const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
      const init = { method: req.method, headers: { "content-type": req.headers["content-type"]! },
        signal: loss.signal, body: disconnect && polls > 0 ? watchOpening(body, waiting.resolve) : body, duplex: "half" };
      void startup(new Request("http://private" + req.url, init), bootId, ready, binding, pair, wait).then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        res.end(await reply.text());
      }).catch(() => res.destroy());
    });
    server.listen(socketPath);
    await once(server, "listening");
    cleanup.unshift(async () => {
      release.resolve();
      await holder.close().catch(() => {});
      server.closeAllConnections();
      server.close();
      await bounded(Promise.allSettled(jobs), "peer cleanup");
    });
    const unconfirmed = { message: "web2_collector_drain_unconfirmed" };
    if (disconnect) {
      // Delay propagation back to the foreground. Otherwise its failed run
      // also revokes both local grants and can mask a missing inner stop.
      const path = join(await mkdtemp(join(root, "boot-")), "serve.sock");
      let front: Socket | undefined, back: Socket | undefined;
      const relay = relayServer(socket => {
        front = socket;
        back = connect(socketPath);
        socket.on("error", () => back?.destroy());
        back.on("error", () => socket.destroy());
        socket.pipe(back);
        back.pipe(socket, { end: false });
      });
      const originalHolder = foregroundCollector(lock.lease, t.signal, { ...source, socketPath: path });
      cleanup.unshift(async () => {
        back?.destroy();
        front?.destroy();
        relay.close();
        await originalHolder.close().catch(() => {});
      });
      relay.listen(path);
      await bounded(once(relay, "listening"), "relay");
      const run = originalHolder.run();
      assert.equal(await bounded(Promise.race([entered.promise, run]), "first poll"), undefined);
      const admitted = ["bind", "ready", "startup", "binding", "application"];
      assert.deepEqual(sessions.map(signal => signal.aborted), [false, false]);
      assert(sends.length && sends.every(signal => !signal.aborted));
      assert(front && back);
      back.destroy();
      assert.equal(await bounded(Promise.race([stopped.promise, run]), "poll abort from startup"), undefined);
      const expected = await expectedDrain();
      assert.deepEqual(sessions.map(signal => signal.aborted), [true, true]);
      assert(sends.every(signal => signal.aborted));
      assert.deepEqual(grants.map(signal => signal.aborted), [false, false]);
      assert(!transition.signal.aborted && !t.signal.aborted);
      await lock.lease.assertHeld();
      front.destroy();
      await bounded(assert.rejects(run, unconfirmed), "holder refusal");
      assert.equal(originalHolder.run(), run);
      await assert.rejects(originalHolder.change(async () => assert.fail("unsafe change")), unconfirmed);

      const held = release;
      // More than one of the parallel loops can enter before the socket closes.
      const heldPolls = polls;
      const pendingEvents = [...admitted, ...Array(heldPolls).fill("poll"), "bind"];
      entered = gate(); release = gate(); stopped = gate();
      cleanup.unshift(async () => held.resolve());
      const next = holder.run();
      assert.equal(await bounded(Promise.race([waiting.promise, next]), "replacement opening"), undefined);
      assert.deepEqual(events, pendingEvents);
      assert.equal(polls, heldPolls);
      assert.equal(innerDrain, "");
      held.resolve();
      assert.equal(await bounded(Promise.race([entered.promise, next]), "fresh poll"), undefined);
      assert.equal(innerDrain, expected);
      assert(polls > heldPolls);
      assert.deepEqual(events, [...pendingEvents, ...Array(heldPolls).fill("settled"), "inner EOF",
        ...admitted.slice(1), ...Array(polls - heldPolls).fill("poll")]);
      assert.equal(originalHolder.run(), run);
      const closing = holder.close();
      release.resolve();
      const [result] = await bounded(Promise.all([next, closing]), "successor drain");
      assert.equal(result, "drained");
      t.diagnostic(JSON.stringify({ revision, events, polls }));
      return;
    }
    for (const change of [{ primary: false }, { retired: false }, { holds: ["renewal"] }, { storagePins: [] },
      { running: [{ ...running[0]!, id: "2".repeat(64) }] }, { applied: state.applied + " " },
      { admission: host.sign({ ...admission.body, expiresAt: Date.now() }) },
      { admission: host.sign({ ...admission.body, generation: generation + 1 }) },
      { slots: { ...slots, original: service.sign({ ...slots.original.body, configurationSha256: hashJson("stale") }) } },
      ...(practice ? [{ slots: { ...slots, practice: slots.original } }] : [])]) {
      const before = { ...state };
      Object.assign(state, change);
      await assert.rejects(holder.run());
      Object.assign(state, before);
    }
    const stale = foregroundCollector(lock.lease, t.signal, { ...source,
      expectedLoaded: JSON.stringify({ bootId, digest: "0".repeat(64) }) });
    await assert.rejects(stale.run(), /collector_snapshot_unavailable/);
    await stale.close();
    const reading = gate(), resume = gate();
    const pending = foregroundCollector(lock.lease, t.signal, { ...source, async read(signal) {
      reading.resolve();
      await resume.promise;
      return source.read(signal);
    } });
    const late = pending.run();
    await reading.promise;
    const cancel = pending.close();
    resume.resolve();
    assert.equal(await late, "cancelled");
    await cancel;

    const lockFile = join(control, "active-web2-service.json");
    const forged = <T extends object>(record: SignedRecord<T>, body: Partial<T>) => ({ ...record, body: { ...record.body, ...body } });
    const clock = (ms: number) => { const at = Date.now() + ms; t.mock.method(Date, "now", () => at); };
    const safeBlock = (facts: Snapshot, by: number) => String(BigInt((facts.safe as { safeBlock: string }).safeBlock) + BigInt(by));
    const safe = (facts: Snapshot, change: object) => ({ safe: { ...facts.safe, ...change } as Snapshot["safe"] });
    const moved = canonicalDigest("another block");
    // Each of these facts was admitted, then changes under a running exchange.
    const { validFrom, expiresAt: grantEnds } = registration.body.grant;
    await changesBetweenEntries(t, { lease: lock.lease, root, changes: [
      { name: "a hold", apply: () => ({ holds: ["renewal"] }) },
      { name: "a lost primary", apply: () => ({ primary: false }) },
      { name: "an unretired predecessor", apply: () => ({ retired: false }) },
      { name: "another boot", apply: () => ({ bootId: "c".repeat(64) }) },
      { name: "another instance, changed in place", apply: facts => { facts.running[0]!.id = "2".repeat(64); } },
      { name: "a restarted instance", apply: () => ({ running: [{ ...running[0]!, startedAt: "2026-12-28T00:02:00Z" }] }) },
      { name: "missing storage pins", apply: () => ({ storagePins: [] }) },
      { name: "a renewed admission", apply: () => ({ admission: host.sign({ ...admission.body, expiresAt: admission.body.expiresAt + 1000 }) }) },
      { name: "a forged admission", apply: () => ({ admission: forged(admission, { revokedPlanIds: [plan.planId] }) }) },
      { name: "a later generation", apply: () => ({ admission: host.sign({ ...admission.body, generation: generation + 1 }) }) },
      { name: "another activation text", apply: () => ({ activation: activation + " " }) },
      { name: "a forged activation", apply: () => ({ activation: JSON.stringify(forged(JSON.parse(activation), { generation: 2 })) }) },
      { name: "another publishing receipt", apply: () => ({ applied: state.applied + " " }) },
      { name: "a newly signed slot", apply: () => ({ slots: { ...slots,
        original: service.sign({ ...slots.original.body, configurationSha256: hashJson("stale") }) } }) },
      { name: "a newly signed registration", apply: () => ({ registration: service.sign({ ...registration.body,
        credential: { ...registration.body.credential, sha256: hashJson("another") } }) }) },
      { name: "a forged registration", apply: () => ({ registration: forged(registration, { admissionReference: "another" }) }) },
      { name: "another configuration", apply: facts => ({ configuration: { ...facts.configuration,
        publisher: ("0x" + "1".repeat(40)) as Snapshot["configuration"]["publisher"] } }) },
      { name: "another activation transaction", apply: () => ({ transaction: "0x" + moved }) },
      ...(practice ? [
        { name: "removed practice", apply: () => ({ practice: undefined }) },
        { name: "another practice receipt", apply: (facts: Snapshot) => { facts.practice!.applied += " "; } },
        { name: "a forged practice activation", apply: (facts: Snapshot) => { facts.practice!.record.body.configurationRevision++; } },
        { name: "another practice slot", apply: () => ({ slots: { ...slots, practice: slots.original } }) },
      ] : [
        { name: "added practice", apply: () => ({ practice: { record: {} as never, applied: "" } }) },
      ]),
      { name: "a stale safe block", apply: facts => safe(facts, { observedAt: String(Math.floor(Date.now() / 1000) -
        Number(plan.registrationAuthority.maxSafeBlockAgeSeconds) - 1) }) },
      { name: "a safe block from the future", apply: facts => safe(facts, { observedAt: String(Math.floor(Date.now() / 1000) + 60) }) },
      { name: "a lower safe block", apply: facts => safe(facts, { safeBlock: safeBlock(facts, -1) }) },
      { name: "the same height with another hash", apply: facts => safe(facts, { safeBlockHash: "0x" + moved }) },
      { name: "an unsettled block", apply: facts => safe(facts, { includedBlock: "1" }) },
      { name: "another registration block", apply: facts => safe(facts, { registrationBlockHash: "0x" + moved }) },
      { name: "a higher safe block, until a hold", accepted: true,
        apply: facts => safe(facts, { safeBlock: safeBlock(facts, 1), safeBlockHash: "0x" + moved }) },
      { name: "the same start time in another spelling, until a hold", accepted: true,
        apply: () => ({ running: [{ ...running[0]!, startedAt: "2026-12-28T00:01:00.000Z" }] }) },
      { name: "an admission that expires during the read", reading: true, apply: () => clock(issuedAt + 180_000 - Date.now()) },
      { name: "a clock before the admission", reading: true, apply: () => clock(issuedAt - 1 - Date.now()) },
      { name: "a grant that expires during the read", reading: true, apply: () => clock(grantEnds * 1000 - Date.now()),
        before: { admission: host.sign({ ...admission.body, expiresAt: grantEnds * 1000 + 60_000 }) } },
      { name: "a clock before the grant", reading: true, apply: () => clock(validFrom * 1000 - 1 - Date.now()),
        before: { admission: host.sign({ ...admission.body, issuedAt: validFrom * 1000 - 60_000 }) } },
      { name: "authority lost during the read", reading: true, apply: (_, authority) => authority.abort() },
      { name: "a replaced authority signal", apply: () => ({ lost: new AbortController().signal }) },
      { name: "a displaced service lease", apply: () => { renameSync(lockFile, lockFile + ".held"); },
        restore: () => rename(lockFile + ".held", lockFile) },
    ], source: { ...source, observe: expected => observer.observe(expected) } });
    assert.equal(pair, undefined);
    assert.equal(polls, 0);
    const firstRun = holder.run();
    await Promise.race([entered.promise, firstRun.then(() => assert.fail("early stop"))]);
    assert(observations >= 4 && reads > observations);
    transition.abort();
    await stopped.promise;
    assert.equal(holder.run(), firstRun);
    let disposed = false;
    const changing = holder.change(async () => { disposed = true; });
    await turn();
    assert(!disposed);
    release.resolve();
    assert.equal(await firstRun, "drained");
    await changing;
    assert(disposed);
    transition = new AbortController();
    entered = gate(); release = gate(); stopped = gate();
    broken = revision === 2;
    const replacement = holder.run();
    await Promise.race([entered.promise, replacement.then(() => assert.fail("early replacement stop"))]);
    const closing = holder.close();
    await stopped.promise;
    release.resolve();
    if (broken) {
      await assert.rejects(replacement, /drain_unconfirmed/);
      await assert.rejects(closing, /drain_unconfirmed/);
      await assert.rejects(holder.close(), /drain_unconfirmed/);
      assert.equal(events.at(-1), "corrupt");
      assert.equal(innerDrain, await expectedDrain());
      // Restore the transport. Only the existing startup instance remembers
      // the bad receipt. A new foreground holder must reach that same boot.
      const before = [...events], beforePolls = polls;
      const fresh = foregroundCollector(lock.lease, t.signal, source);
      cleanup.unshift(async () => { await fresh.close().catch(() => {}); });
      broken = false;
      await bounded(assert.rejects(fresh.run(), unconfirmed), "same-boot refusal");
      await lock.lease.assertHeld();
      assert(!transition.signal.aborted && !t.signal.aborted);
      assert.deepEqual(events, [...before, "bind", "ready"]);
      assert.equal(polls, beforePolls);
      broken = true;
    } else {
      assert.equal(await replacement, "drained");
      await closing;
      assert.equal(await holder.run(), "disabled");
    }
    t.diagnostic(JSON.stringify({ revision, reads, observations, polls, broken }));
  });
