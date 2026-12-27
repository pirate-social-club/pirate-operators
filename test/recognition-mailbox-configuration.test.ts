import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { hashJson } from "../packages/community/common.ts";
import { signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { acceptedIntent, originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { canonicalCatalog } from "../services/community-application.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { expectedAuthority } from "../services/member-reading.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";

test("collector lifetime inside the site's Directory and configuration cache", { timeout: 180_000 }, async t => {
  const f = await web2FirstSongFixture({ authorizationVersion: 2 });
  t.after(f.close);
  const { env, db, deployment } = f.application;
  const owner = await f.login();
  // Leave the sealed song at its first delivery, before any publication step.
  const sealed = new Error("sealed");
  let jobId = "";
  await assert.rejects(f.publish(owner, { async deliver(id) { jobId = id; throw sealed; } }), e => e === sealed);
  const intent = acceptedIntent(JSON.parse((await catalogObligation(db, jobId)).intent_json));
  const config = f.application.configuration(), profile = config.policies.recognition!;
  const selection = {
    schema: "pirate.recognition-collector/1" as const, communityId: config.communityId,
    installationId: config.installationId, configurationSha256: hashJson(config), publisher: config.publisher,
    siteOrigin: config.app.origin, serviceOrigin: profile.origin, signer: profile.signer,
  };
  const store = env.PUBLIC_RESULTS = createPublicResults();
  const member = async () => {
    const before = f.chain.rpcMethods.length;
    const result = await f.application.fetch("/api/session", { headers: { cookie: owner.cookie } });
    assert.equal(result.status, 200, await result.text());
    return f.chain.rpcMethods.slice(before).filter(m => m === "eth_getTransactionReceipt").length;
  };
  assert.ok(await member());
  assert.equal(await member(), 0);

  // Attribute detached continuations to the held read, excluding the ordinary
  // request and the collector's own recovery refresh.
  const stage = new AsyncLocalStorage<string>();
  for (const [target, pause] of [
    ["verification", "safe head"], ["opening", "retry"], ["reservation", "safe head"],
    ["closing", "confirmation"], ["final", "cache miss"],
  ] as const) for (const boundary of ["stop", "expiry", "live"]) {
    await t.test(`${target} at ${pause} under ${boundary}`, { timeout: 20_000 }, async t => {
      const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
      let holding = false, resumed = false, leaseUntil = 0, reads = 0, heads = 0, answers = 0;
      const calls: string[] = [];
      const active = () => stage.getStore() === target;
      const note = (call: string) => { if (active() && resumed) calls.push(call); };
      async function hold() {
        holding = true;
        held.resolve();
        await release.promise;
        resumed = true;
      }
      const send = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!active()) return send(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if (url !== deployment.rpcUrl) {
          note("gateway");
          return send(input, init);
        }
        const body = JSON.parse(String(init?.body));
        const batch: { method: string; params?: unknown[] }[] = Array.isArray(body) ? body : [body];
        for (const call of batch) note(call.method);
        const safe = batch.some(c => c.method === "eth_getBlockByNumber" && c.params?.[0] === "safe");
        // The reservation proves the owner at a safe block first, then reads the Directory.
        const directory = safe && ++heads === (target === "reservation" ? 2 : 1);
        if (!holding && directory && pause === "retry") {
          await hold();
          return new Response(null, { status: 503 });
        }
        const result = await send(input, init);
        const confirmation = batch.length === 1 && batch[0]!.method === "eth_getBlockByNumber" && !safe;
        if (!holding && ((directory && pause === "safe head") || (confirmation && pause === "confirmation"))) await hold();
        return result;
      });
      // Simulate a miss on the first cache lookup only. Keep native statements
      // for the actual identity check, atomic insert and readback.
      function observe<T extends object>(object: T): T {
        return new Proxy(object, { get(target, key) {
          const method = Reflect.get(target, key);
          if (typeof method !== "function") return method;
          return (...args: unknown[]) => {
            note(String(key));
            const result = method.apply(target, args);
            if (!active() || holding || pause !== "cache miss") return result;
            if (key === "prepare" || key === "bind") return observe(result);
            if (key === "first") return result.then(async (row: unknown) => {
              assert.ok(row);
              await hold();
              return null;
            });
            return result;
          };
        } });
      }
      const ports = canonicalCatalog({ ...env, DB: observe(db) }, config);
      const wire = target === "reservation"
        ? await signCanonicalRequest(reservationSigner, config, "authorize", {
          source: intent, operationId: originalOperationId(reservationId(intent)),
        })
        : await signCanonicalRequest(reservationSigner, config, "read", { jobId });
      const stop = new AbortController();
      function watch<T>(name: string, read: () => Promise<T>) {
        return stage.run(name, read).finally(() => { if (name === target) settled.resolve(); });
      }
      const site = runRecognitionCollector({
        ...ports,
        currentConfiguration(...args) {
          const name = ["startup", "verification", "opening", "closing", "final"][reads++] ?? "refresh";
          return watch(name, () => ports.currentConfiguration(...args));
        },
        authorizeRecognition(...args) {
          return watch("reservation", () => ports.authorizeRecognition(...args));
        },
      }, selection, async request => {
        const verb = new URL(request.url).pathname.split("/")[4];
        if (verb === "challenge") return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
        if (verb === "collect" && !leaseUntil) {
          leaseUntil = Date.now() + 2_000;
          return Response.json({ wire, generation: 1, leaseUntil });
        }
        if (verb === "answer") {
          await request.arrayBuffer();
          answers++;
          answered.resolve();
          return new Response(null, { status: 204 });
        }
        return new Promise<Response>(resolve => request.signal.addEventListener("abort",
          () => resolve(new Response(null, { status: 204 })), { once: true }));
      }, stop.signal);
      try {
        const exited = site.then(() => assert.fail("collector exited early"));
        await Promise.race([held.promise, exited]);
        assert.ok(leaseUntil > Date.now());
        assert.equal(await member(), 0);
        if (boundary === "stop") stop.abort();
        if (boundary === "expiry") await delay(leaseUntil - Date.now() + 10);
        release.resolve();
        await settled.promise;
        if (boundary === "live") await Promise.race([answered.promise, exited]);
      } finally {
        release.resolve();
        stop.abort();
        await site;
      }
      t.diagnostic(JSON.stringify({ target, pause, boundary, calls, answers }));
      assert.ok(resumed);
      assert.equal(await member(), 0);
      assert.equal(answers, Number(boundary === "live"));
      if (boundary !== "live") assert.deepEqual(calls, []);
      else assert.ok(calls.includes(pause === "cache miss" ? "batch" :
        pause === "confirmation" ? "prepare" : pause === "retry" ? "eth_getBlockByNumber" : "eth_call"));
    });
  }
  // A genuine change still invalidates what a member was using.
  assert.equal(expectedAuthority(store, config.communityId)?.at(-1)?.configurationRevision, 1);
  await f.chain.nextRevision();
  assert.equal((await canonicalCatalog(env, config).currentConfiguration()).configurationRevision, 2);
  assert.equal(expectedAuthority(store, config.communityId), undefined);
});
