import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { hashJson } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { proofHeader, type CollectorSelection, type CollectorSend } from "../packages/recognition/collector-channel.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { collectorFetch } from "../services/collector-operations.ts";
import { linuxCollectorPeer } from "../services/linux-collector-peer.ts";
import { linuxCollectorSession } from "../services/linux-collector-session.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";

const gate = () => Promise.withResolvers<void>();
const bootId = "a".repeat(64), stopId = "12345678-1234-4abc-8123-123456789abc";
const receipt = JSON.stringify({ status: "drained", stopId }) + "\n";
const challenge = () => Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });

async function installation(t: TestContext) {
  const site = await web2FirstSongFixture({ authorizationVersion: 2, nativeOriginal: true });
  t.after(site.close);
  const { env, deployment, grant } = site.application;
  const target = site.application.configuration(), configurationSha256 = hashJson(target);
  const { scope, admissionReference } = JSON.parse(env.WEB2_PUBLISHING_ATTACHMENT_JSON!).selection;
  const { service: { trust, sign } } = await renewalFixture();
  const { plan, transactionHash, rawTransaction } = site.chain.original;
  const custody = { keyReference: "publisher", generation: 1,
    installationId: scope.hostInstallationId, publisher: target.publisher };
  const registration = sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: trust.keyId, scope, grant,
    serviceOrigin: deployment.managedOrigin, admissionReference, deployment, configurationSha256,
    registrationOriginal: { plan: planDocument(plan), transactionHash, rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const profile = target.policies.recognition!;
  const original = sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: target.communityId,
    installationId: target.installationId, configurationSha256, publisher: target.publisher,
    siteOrigin: target.app.origin, serviceOrigin: profile.origin, signer: profile.signer,
  });
  const selection = { selected: true, registration, trust, collector: { original } };
  return { site, input: { activatedEnv: env, target, configurationSha256, selection } };
}

// Observe both the receipt and the peer's waitUntil lifetime. A broken link
// cannot deliver a receipt but still has to keep the previous owner busy.
async function open(input: Parameters<typeof linuxCollectorSession>[0]) {
  return openRun(linuxCollectorSession(input));
}

async function openRun(run: ReturnType<typeof linuxCollectorSession>, peer = linuxCollectorPeer(),
  events: string[] = []) {
  let pipe!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { pipe = c; } });
  const line = (value: unknown) => pipe.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
  const init = { method: "POST", headers: { "content-type": "application/x-ndjson" }, body, duplex: "half" };
  const lost = new AbortController(), stopped = gate();
  let finished = false, job!: Promise<void>;
  line({ action: "start", appBootId: bootId });
  const response = await peer(new Request("https://peer.invalid/collector", init), bootId,
    async () => { events.push("read"); return { bootId, initialized: true }; },
    async () => {
      events.push("admit");
      return {
        bootId, expiresAt: Date.now() + 90_000, lost: lost.signal,
        check() { lost.signal.throwIfAborted(); },
        run(session) {
          session.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
          return run(session);
        },
      };
    }, work => { job = work.then(() => { finished = true; }); });
  assert.equal(response.status, 200);
  const text = response.text();
  const result = text.catch(() => null);
  return {
    text, result, job, stopped: stopped.promise,
    get finished() { return finished; },
    async stop(revoke = false) {
      if (revoke) lost.abort();
      if (revoke) await stopped.promise;
      line({ action: "stop", stopId });
      pipe.close();
      await stopped.promise;
    },
    async pending() {
      await turn();
      assert.equal(finished, false);
      assert.equal(await Promise.race([result, turn().then(() => "pending")]), "pending");
    },
  };
}

test("unselected, stale and terminally refused sessions cannot restart or drain cleanly",
  { timeout: 120_000 }, async t => {
    const { input } = await installation(t);
    let calls = 0;
    const pinnedSend = async () => { calls++; return new Response(null, { status: 403 }); };
    for (const options of [
      { ...input, selection: { ...input.selection, selected: false, collector: undefined } },
      { ...input, configurationSha256: hashJson("wrong installation") },
    ]) {
      const peer = await open({ ...options, pinnedSend });
      assert.equal(await peer.result, null);
      await peer.job;
      assert.equal(calls, 0);
    }
    const refused = await open({ ...input, pinnedSend });
    assert.equal(await refused.result, null);
    await refused.job;
    assert.ok(calls > 0 && calls <= 3);
  });

test("stop waits for a detached Directory read and the cancellation of its late RPC body",
  { timeout: 120_000 }, async t => {
    const { input, site } = await installation(t);
    const entered = gate(), headers = gate(), cancelling = gate(), release = gate();
    const send = globalThis.fetch;
    let polls = 0;
    const mock = t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if ((url instanceof Request ? url.url : String(url)) !== site.application.deployment.rpcUrl)
        return send(url, init);
      entered.resolve();
      await headers.promise;
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { cancelling.resolve(); return release.promise; },
      }));
    });
    const start = () => open({ ...input, pinnedSend: async () => { polls++; throw Error(); } });
    const peer = await start();
    try {
      await entered.promise;
      await peer.stop();
      await peer.pending();
      headers.resolve();
      await cancelling.promise;
      await peer.pending();
    } finally {
      headers.resolve();
      release.resolve();
      await peer.job;
    }
    assert.equal(await peer.result, receipt);

    // A refused RPC returns its status immediately. Even when the read
    // settles before the stop, the underlying cancel still owns the slot.
    for (const throttleFirst of [false, true]) {
      const throttle = gate(), discard = gate(), discarded = gate();
      let calls = 0, cancels = 0;
      mock.mock.mockImplementation(async () => {
        const first = calls++ === 0 && throttleFirst;
        return new Response(new ReadableStream<Uint8Array>({
          cancel() {
            cancels++;
            if (first) return throttle.promise;
            discarded.resolve();
            return discard.promise;
          },
        }), { status: first ? 429 : 403 });
      });
      const denied = await start();
      try {
        await discarded.promise;
        await denied.stopped;
        await denied.pending();
        if (throttleFirst) {
          discard.resolve();
          await denied.pending();
        }
      } finally {
        discard.resolve();
        throttle.resolve();
        await denied.job;
      }
      assert.equal(await denied.result, null);
      assert.equal(cancels, calls);
      assert.equal(polls, 0);
      t.diagnostic(JSON.stringify({ throttleFirst, calls, cancels, polls }));
    }
    mock.mock.restore();
  });

test("a stopped content read keeps the peer until the first upstream cancel settles",
  { timeout: 10_000 }, async () => {
    const reading = gate(), cancelling = gate(), release = gate();
    const peer = await openRun(async session => {
      const check = Object.assign(() => session.check(), { signal: session.signal });
      const send = collectorFetch(check, async () => new Response(new ReadableStream<Uint8Array>({
        pull() { reading.resolve(); },
        cancel() { cancelling.resolve(); return release.promise; },
      }, { highWaterMark: 0 })), session.enter);
      const response = await send(new Request("https://content.invalid/ipfs/document"));
      await assert.rejects(response.arrayBuffer(), { name: "AbortError" });
    });
    try {
      await reading.promise;
      await peer.stop();
      await cancelling.promise;
      await peer.pending();
    } finally {
      release.resolve();
      await peer.job;
    }
    assert.equal(await peer.result, receipt);
  });

test("grant loss waits for signed polls, a locked response and a late response to finish cancelling",
  { timeout: 120_000 }, async t => {
    const { input } = await installation(t);
    const reading = gate(), late = gate(), headers = gate(), first = gate(), last = gate();
    const cancelling = [gate(), gate()];
    const routes: (string | null)[] = [];
    let proofs = 0;
    const pinnedSend: CollectorSend = async request => {
      routes.push(request.headers.get("x-pirate-collector-selection"));
      if (!request.headers.has(proofHeader)) return challenge();
      const i = proofs++;
      if (i >= 2) return new Response(null, { status: 204 });
      if (i === 1) { late.resolve(); await headers.promise; }
      return new Response(new ReadableStream<Uint8Array>({
        pull() { reading.resolve(); },
        cancel() { cancelling[i]!.resolve(); return i ? last.promise : first.promise; },
      }, { highWaterMark: 0 }));
    };
    const peer = await open({ ...input, pinnedSend });
    try {
      await Promise.all([reading.promise, late.promise]);
      await peer.stop(true);
      await cancelling[0]!.promise;
      await peer.pending();
      headers.resolve();
      await cancelling[1]!.promise;
      first.resolve();
      await peer.pending();
    } finally {
      headers.resolve();
      first.resolve();
      last.resolve();
      await peer.job;
    }
    assert.equal(await peer.result, receipt);
    assert.ok(proofs >= 2 && proofs <= 3);
    assert.ok(routes.every(route => route === hashJson(input.selection.collector.original.body)));
    t.diagnostic(JSON.stringify({ proofs, cancelled: cancelling.length }));
  });

for (const ending of ["stop", "refusal", "refusal then stop"])
test(`${ending} cannot acknowledge an entered authorization while its reservation is returning`,
  { timeout: 120_000 }, async t => {
    const { site, input } = await installation(t);
    const db = site.application.db, sealed = Error("sealed");
    let jobId = "";
    await assert.rejects(site.publish(await site.login(), {
      async deliver(id) { jobId = id; throw sealed; },
    }), error => error === sealed);
    const source = JSON.parse((await catalogObligation(db, jobId)).intent_json);
    const operationId = hashJson({ jobId, action: "authorize" });
    const wire = await signCanonicalRequest(reservationSigner, input.target, "authorize", { source, operationId });
    const held = gate(), release = gate();
    const count = async () => (await db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE reservation_id=?")
      .bind(operationId).first<{ n: number }>())!.n;
    const observed = new Proxy(db, { get(target, key) {
      if (key === "batch") return async (statements: D1PreparedStatement[]) => {
        const result = await target.batch(statements);
        if (await count()) { held.resolve(); await release.promise; }
        return result;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const shared = linuxCollectorPeer(), sibling = gate(), deny = gate();
    let claimed = false, answers = 0, refuse = false;
    const peer = await openRun(linuxCollectorSession({ ...input, activatedEnv: { ...input.activatedEnv, DB: observed },
      async pinnedSend(request) {
        if (!request.headers.has(proofHeader)) return challenge();
        if (!request.url.endsWith("/collect")) answers++;
        if (claimed && refuse && request.url.endsWith("/collect")) {
          refuse = false;
          sibling.resolve();
          await deny.promise;
          return new Response(null, { status: 403 });
        }
        if (claimed) return new Response(null, { status: 204 });
        claimed = true;
        return Response.json({ wire, generation: 1, leaseUntil: Date.now() + 30_000 });
      },
    }), shared);
    const events: string[] = [];
    let replacement: ReturnType<typeof openRun> | undefined;
    try {
      await held.promise;
      if (ending === "stop") {
        await peer.stop();
        await peer.pending();
      } else {
        // Let a signed sibling poll refuse while the batch is returning.
        refuse = true;
        await sibling.promise;
        if (ending === "refusal") t.mock.timers.enable({ apis: ["setTimeout"] });
        deny.resolve();
        assert.equal(await Promise.race([peer.stopped.then(() => true), turn()]), true);
        if (ending === "refusal then stop") {
          await peer.stop();
          await peer.pending();
        } else {
          t.mock.timers.tick(10_000);
          t.mock.timers.reset();
          await assert.rejects(Promise.race([peer.text, turn()]), /collector_interrupted/);
        }
        replacement = openRun(async ({ signal }) => {
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        }, shared, events);
        await turn();
        assert.equal(peer.finished, false);
        assert.deepEqual(events, []);
      }
    } finally {
      deny.resolve();
      release.resolve();
      await peer.job;
    }
    if (replacement) {
      const fresh = await replacement;
      await turn();
      await fresh.stop();
      await fresh.job;
      assert.deepEqual(events, ["read", "admit"]);
      assert.equal(await fresh.result, receipt);
      await assert.rejects(peer.text, /collector_interrupted/);
    } else assert.equal(await peer.result, receipt);
    assert.deepEqual([await count(), answers], [1, 0]);
    t.diagnostic(JSON.stringify({ ending, events, answers, reservations: await count() }));
  });
