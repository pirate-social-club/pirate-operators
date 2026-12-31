import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { isSharedConfiguration } from "../packages/community/config-manifest.ts";
import { responseDomain, signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { receiptHeader } from "../packages/recognition/collector-channel.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { linuxCollectorPeer } from "../services/linux-collector-peer.ts";
import { song } from "./fixtures/recognition-songs.ts";

const gate = () => Promise.withResolvers<void>();

function isResponseDomain(domain: unknown) {
  return typeof domain === "object" && domain !== null && "name" in domain && domain.name === responseDomain.name;
}

for (const phase of ["late response", "locked relay", "consumer cancel", "EOF"]) {
  test("collector drain during canonical " + phase, { timeout: 30_000 }, async t => {
    const { host, service, inputs } = await song(t, { named: true });
    const config = host.configuration, ports = host.ports.catalog!;
    assert.ok(isSharedConfiguration(config));
    const selection = {
      schema: "pirate.recognition-collector/1" as const, communityId: config.communityId,
      installationId: config.installationId, configurationSha256: hashJson(config), publisher: config.publisher,
      siteOrigin: config.app.origin, serviceOrigin: service.profile.origin, signer: service.profile.signer,
    };
    const wire = await signCanonicalRequest(inputs.signer, config, "find_publication",
      { postId: hashJson("absent publication"), revision: 1 });
    const held = gate(), resume = gate(), cancelling = gate(), release = gate(), exited = gate();
    let signatures = 0, answers = 0, cancels = 0, claimed = false;
    // Give only the signed canonical response a slow underlying cancel.
    const getBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
    const original = new ReadableStream<Uint8Array>({
      async cancel() {
        cancels++;
        cancelling.resolve();
        await release.promise;
        if (phase === "consumer cancel") throw Error("producer cleanup failed");
      },
    }, { highWaterMark: 0 });
    t.mock.getter(Response.prototype, "body", function(this: Response) {
      return phase !== "EOF" && this.headers.has(receiptHeader) ? original : getBody.call(this);
    });

    const bootId = "b".repeat(64), stopId = crypto.randomUUID();
    let pipe!: ReadableStreamDefaultController<Uint8Array>, job!: Promise<void>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { pipe = controller; } });
    const line = (value: unknown) => pipe.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
    line({ action: "start", appBootId: bootId });
    const init = { method: "POST", headers: { "content-type": "application/x-ndjson" }, body, duplex: "half" };
    const peer = await linuxCollectorPeer()(new Request("https://peer.invalid/collector", init), bootId,
      async () => ({ initialized: true, bootId }), async () => ({
        bootId, expiresAt: Date.now() + 60_000, lost: new AbortController().signal, check() {},
        run(session) {
          return runRecognitionCollector({
            ...ports, enter: session.enter,
            publisher: {
              ...ports.publisher,
              async signTypedData(data) {
                const result = await ports.publisher.signTypedData(data);
                if (isResponseDomain(data.domain)) {
                  signatures++;
                  if (phase === "late response") {
                    held.resolve();
                    await resume.promise;
                  }
                }
                return result;
              },
            },
          }, selection, async request => {
            const verb = new URL(request.url).pathname.split("/")[4];
            if (verb === "challenge")
              return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
            if (verb === "collect") {
              if (claimed) return new Promise<Response>(resolve => request.signal.addEventListener("abort",
                () => resolve(new Response(null, { status: 204 })), { once: true }));
              claimed = true;
              return Response.json({ wire, generation: 1, leaseUntil: Date.now() + 10_000 });
            }
            assert.equal(verb, "answer");
            answers++;
            if (phase === "EOF") assert.equal(await request.text(), "null");
            else {
              const reader = request.body!.getReader();
              if (phase === "consumer cancel") await reader.cancel();
              else {
                held.resolve();
                await reader.read();
              }
            }
            held.resolve();
            return new Response(null, { status: 204 });
          }, session.signal).finally(() => exited.resolve());
        },
      }), work => { job = work; });
    assert.equal(peer.status, 200);
    const receipt = peer.text().catch(() => null);
    const pending = async () => {
      await turn();
      assert.equal(await Promise.race([receipt, turn().then(() => "pending")]), "pending");
    };
    try {
      await Promise.race([held.promise, exited.promise.then(() => assert.fail("collector exited early"))]);
      line({ action: "stop", stopId });
      pipe.close();
      await exited.promise;
      if (phase === "late response") {
        await pending();
        resume.resolve();
      }
      if (phase !== "EOF") {
        await cancelling.promise;
        await pending();
      }
    } finally {
      resume.resolve();
      release.resolve();
      await job;
    }
    assert.equal(await receipt, JSON.stringify({ status: "drained", stopId }) + "\n");
    assert.equal(signatures, 1);
    assert.equal(answers, phase === "late response" ? 0 : 1);
    assert.equal(cancels, phase === "EOF" ? 0 : 1);
    t.diagnostic(JSON.stringify({ phase, signatures, answers, cancels }));
  });
}

for (const phase of ["cancel", "rejected cancel", "read"]) {
  test("collector drain during audio get: " + phase, { timeout: 30_000 }, async t => {
    const { host, service, inputs, intent, audio } = await song(t, { named: true });
    const config = host.configuration, ports = host.ports.catalog!;
    assert.ok(isSharedConfiguration(config));
    const selection = {
      schema: "pirate.recognition-collector/1" as const, communityId: config.communityId,
      installationId: config.installationId, configurationSha256: hashJson(config), publisher: config.publisher,
      siteOrigin: config.app.origin, serviceOrigin: service.profile.origin, signer: service.profile.signer,
    };
    const wire = await signCanonicalRequest(inputs.signer, config, "audio", { source: intent });
    const getting = gate(), deliver = gate(), cancelling = gate(), release = gate(), uploaded = gate(), exited = gate();
    let gets = 0, reads = 0, pulls = 0, signatures = 0, sends = 0, claimed = false;
    // Simulate only the delayed audio object. Keep the sealed-media checks on the fixture bucket.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(audio); controller.close(); },
      async cancel() {
        cancelling.resolve();
        await release.promise;
        if (phase === "rejected cancel") throw Error("media cleanup failed");
      },
    }, { highWaterMark: 0 });
    const cancel = t.mock.method(stream, "cancel");
    const media = new Proxy(ports.media, { get(target, key) {
      const method = Reflect.get(target, key, target);
      if (key !== "get") return typeof method === "function" ? method.bind(target) : method;
      return async (name: string) => {
        if (name !== intent.audioObjectKey) return target.get(name);
        gets++;
        getting.resolve();
        await deliver.promise;
        return { body: stream, arrayBuffer() { reads++; return new Response(stream).arrayBuffer(); } };
      };
    } });

    const peer = linuxCollectorPeer(), bootId = "b".repeat(64), stopId = crypto.randomUUID();
    const initialized = async () => ({ initialized: true, bootId });
    const jobs: Promise<void>[] = [];
    const track = (job: Promise<void>) => { jobs.push(job); };
    function channel() {
      let pipe!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(controller) { pipe = controller; } });
      const line = (value: unknown) => pipe.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
      line({ action: "start", appBootId: bootId });
      const init = { method: "POST", headers: { "content-type": "application/x-ndjson" }, body, duplex: "half" };
      const request = new Request("https://peer.invalid/collector", init);
      return { request, stop() { line({ action: "stop", stopId }); pipe.close(); } };
    }
    const first = channel();
    let stopped = false;
    const reply = await peer(first.request, bootId, initialized, async () => ({
      bootId, expiresAt: Date.now() + 60_000, lost: new AbortController().signal, check() {},
      run(session) {
        return runRecognitionCollector({
          ...ports, media, enter: session.enter,
          publisher: {
            ...ports.publisher,
            async signTypedData(data) {
              if (isResponseDomain(data.domain)) signatures++;
              return ports.publisher.signTypedData(data);
            },
          },
        }, selection, async request => {
          const verb = new URL(request.url).pathname.split("/")[4];
          if (verb === "challenge")
            return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
          if (verb === "collect") {
            if (claimed) return new Response(null, { status: 204 });
            claimed = true;
            return Response.json({ wire, generation: 1, leaseUntil: Date.now() + 10_000 });
          }
          sends++;
          assert.equal(verb, "upload");
          assert.deepEqual(new Uint8Array(await request.arrayBuffer()), new Uint8Array(audio));
          uploaded.resolve();
          return new Response(null, { status: 200 });
        }, session.signal).finally(() => exited.resolve());
      },
    }), track);
    assert.equal(reply.status, 200);
    const receipt = reply.text().catch(() => null);
    const live = (event: Promise<void>) =>
      Promise.race([event, exited.promise.then(() => assert.fail("collector exited early"))]);
    let openings = 0, admissions = 0;
    try {
      await live(getting.promise);
      if (phase === "read") {
        deliver.resolve();
        await live(uploaded.promise);
      }
      first.stop();
      stopped = true;
      await exited.promise;
      if (phase !== "read") {
        // Refuse the probe at admission so it cannot start another collector.
        const next = peer(channel().request, bootId, async () => { openings++; return initialized(); },
          async () => { admissions++; throw Error("replacement probe"); }, track);
        const pending = async () => {
          await turn();
          assert.equal(await Promise.race([receipt, turn().then(() => "pending")]), "pending");
          assert.deepEqual([openings, admissions, reads, pulls, signatures, sends], [0, 0, 0, 0, 0, 0]);
        };
        await pending();
        deliver.resolve();
        await Promise.race([cancelling.promise, receipt.then(() => assert.fail("drained without cancel"))]);
        await pending();
        release.resolve();
        await next;
        assert.deepEqual([openings, admissions], [1, 1]);
      }
    } finally {
      deliver.resolve();
      release.resolve();
      if (!stopped) first.stop();
      await Promise.all(jobs);
    }
    assert.equal(await receipt, JSON.stringify({ status: "drained", stopId }) + "\n");
    assert.equal(gets, 1);
    const count = phase === "read" ? 1 : 0;
    assert.deepEqual([reads, pulls, signatures, sends, cancel.mock.callCount()], [count, count, count, count, 1 - count]);
    t.diagnostic(JSON.stringify({ phase, gets, reads, pulls, signatures, sends, cancels: cancel.mock.callCount() }));
  });
}
