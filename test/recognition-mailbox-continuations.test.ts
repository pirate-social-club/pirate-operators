import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { isSharedConfiguration } from "../packages/community/config-manifest.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import { canonicalPath, signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { song } from "./fixtures/recognition-songs.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";
import { rows } from "./recognition-reservation-helpers.ts";

for (const publication of [false, true]) {
  test(`collector continuations on a ${publication ? "confirmed" : "sealed"} song`, { timeout: 120_000 }, async t => {
    const { service, host, jobId, intent, offline } = await song(t, { named: true });
    const config = host.configuration, ports = host.ports.catalog!;
    assert.ok(isSharedConfiguration(config));
    const selection = {
      schema: "pirate.recognition-collector/1" as const, communityId: config.communityId,
      installationId: config.installationId, configurationSha256: hashJson(config), publisher: config.publisher,
      siteOrigin: config.app.origin, serviceOrigin: service.profile.origin, signer: service.profile.signer,
    };
    // Use the real publication driver with the fixture chain, storage and provider.
    if (publication) {
      for (let i = 0; i < 30; i++) {
        await service.recoverShared();
        for (let n = 0; n < 6 && service.wakes.length; n++) await service.deliverShared();
        host.posts.mine();
        // A pending catalog decision or unmined receipt parks the job.
        // Resume the same operation through the normal account check.
        const phase = await Effect.runPromise(publicationStep(ports.db, jobId, firstSongDriver(host.ports)));
        if (phase === "uncertain") await resumeUncertainJob(ports.db, jobId, host.session.account_id);
        if ((await catalogObligation(ports.db, jobId)).chain_receipt_json) break;
      }
      const job = await loadJob(ports.db, jobId);
      const { executeErrorCode, reconcileErrorCode } = JSON.parse(job.progress_json);
      t.diagnostic(JSON.stringify({ phase: job.phase, executeErrorCode, reconcileErrorCode }));
      assert.ok((await catalogObligation(ports.db, jobId)).chain_receipt_json);
    }
    const before = await rows(ports.db, "spending_reservations");
    const pauses = publication ? ["confirmed operation", "fee receipt"] :
      ["job", "obligation", "owner record", "audio object", "closing configuration", "answer challenge"];
    for (const pause of pauses) for (const boundary of ["stop", "lease expiry", "live claim"]) {
      await t.test(`${pause} under ${boundary}`, { timeout: 15_000 }, async t => {
        const wire = publication
          ? await signCanonicalRequest(reservationSigner, config, "find_publication", { postId: intent.postId, revision: 1 })
          : await signCanonicalRequest(reservationSigner, config, "audio", { source: intent });
        const stop = new AbortController();
        const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
        let holding = false, resumed = false, started = false, leaseUntil = 0, receipts = 0;
        const calls: string[] = [];
        const note = (name: string) => { if (resumed) calls.push(name); };
        async function hold(name: string) {
          if (holding || name !== pause) return;
          holding = true;
          held.resolve();
          await release.promise;
          resumed = true;
        }
        // Intercept completed results by their data. Observe subsequent I/O at
        // invocation, including the first call on a previously returned handle.
        function observe<T extends object>(target: T): T {
          return new Proxy(target, { get(object, key) {
            const method = Reflect.get(object, key);
            if (typeof method !== "function") return method;
            if (key === "withSession" || key === "prepare" || key === "bind")
              return (...args: unknown[]) => observe(method.apply(object, args));
            return async (...args: unknown[]) => {
              note(String(key));
              const result = await method.apply(object, args);
              if (key === "first" && result) {
                started = true;
                if (result.phase && result.job_id) await hold("job");
                if (result.reservation_id && result.intent_json) await hold("obligation");
                if (result.step === "publication" && result.status === "confirmed" && ++confirmed === 2)
                  await hold("confirmed operation");
              }
              if (key === "get" && result) {
                await hold("audio object");
                return observe(result);
              }
              if (key === "getTransactionReceipt" && ++receipts === 2) await hold("fee receipt");
              return result;
            };
          } });
        }
        let confirmed = 0, records = 0;
        const observed = {
          ...ports, db: observe(ports.db), media: observe(ports.media), publisher: observe(ports.publisher),
          posting: { ...ports.posting, client: observe(ports.posting.client),
            db: new Proxy(ports.posting.db, { get(target, key) {
              const method = Reflect.get(target, key);
              if (key === "batch") return (...args: unknown[]) => {
                note("budget"); return method.apply(target, args);
              };
              return typeof method === "function" ? method.bind(target) : method;
            } }) },
          currentAccount: observe(ports).currentAccount,
          async ownerAuthorization() {
            note("owner");
            const value = await ports.ownerAuthorization();
            if (++records === 2) await hold("owner record");
            return value;
          },
          async currentConfiguration() {
            const value = await ports.currentConfiguration();
            if (started) await hold("closing configuration");
            return value;
          },
        };
        const site = runRecognitionCollector(observed, selection, async request => {
          const [, , , , verb, path] = new URL(request.url).pathname.split("/");
          if (verb === "challenge") {
            if (path !== "collect") await hold("answer challenge");
            return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
          }
          if (verb === "collect") {
            if (leaseUntil) return new Promise<Response>(resolve => {
              request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 204 })), { once: true });
            });
            leaseUntil = Date.now() + 2_000;
            return Response.json({ wire, generation: 1, leaseUntil });
          }
          note(verb);
          await request.arrayBuffer();
          answered.resolve();
          return new Response(null, { status: verb === "upload" ? 200 : 204 });
        }, stop.signal);
        const live = boundary === "live claim";
        try {
          const exited = site.then(() => assert.fail("collector exited before completion"));
          await Promise.race([held.promise, exited]);
          assert.ok(leaseUntil > Date.now());
          if (boundary === "stop") stop.abort();
          if (boundary === "lease expiry") await delay(leaseUntil - Date.now() + 10);
          // An independent caller still uses the same ports while this result is held.
          if (!live && pause === "job") {
            const response = await communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
              method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
            }), observed);
            assert.equal((await response.arrayBuffer()).byteLength, intent.audioBytes);
          }
          release.resolve();
          if (live) await Promise.race([answered.promise, exited]);
          await setImmediate();
        } finally {
          release.resolve();
          stop.abort();
          await site;
        }
        t.diagnostic(JSON.stringify({ pause, boundary, calls }));
        assert.ok(resumed);
        if (!live) assert.deepEqual(calls, []);
        else {
          assert.ok(calls.includes("signTypedData"));
          assert.equal(calls.filter(name => name === (publication ? "answer" : "upload")).length, 1);
          if (publication) assert.ok(calls.includes("budget"));
          if (pause === "audio object") assert.ok(calls.includes("arrayBuffer"));
        }
        assert.deepEqual(await rows(ports.db, "spending_reservations"), before);
      });
    }
    assert.equal(offline.mock.callCount(), 0);
  });
}
