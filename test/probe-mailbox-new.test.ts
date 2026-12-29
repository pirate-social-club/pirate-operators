import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type { PublicClient } from "viem";
import { canonical, hashJson } from "../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { publicationExecutionProfile } from "../packages/community/publication-profile.ts";
import { signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import type { CollectorPorts } from "../services/collector-operations.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { ownerSongRuntime } from "../services/first-song-runtime.ts";
import { catalogCommunityFixture } from "./fixtures/recognition-community.ts";
import { prepareSong } from "./fixtures/recognition-songs.ts";
import { publisher } from "./fixtures/release-admission.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";
import { rows } from "./recognition-reservation-helpers.ts";

for (const pause of ["owner block", "reserved", "source proof", "reservation proof", "reservation window", "RPC retry"]) {
  for (const boundary of ["stop", "lease expiry", "live claim"]) {
    test(`NEW collector authorization at ${pause} under ${boundary}`, { timeout: 30_000 }, async t => {
      const f = await renewalFixture(undefined, {
        publisher: publisher.address.toLowerCase() as `0x${string}`,
        recognition: { signer: reservationSigner.address.toLowerCase(), providerBindingSha256: hashJson("fixture") },
      });
      const config = f.draft.configuration, profile = config.policies.recognition!;
      const selection = selectionFor(f.config("collector", f.clock.now - 60, f.clock.now + 3600).registrations[0]!.body);
      const { ownerWallet, policy, communityId, validFrom, expiresAt } = selection.grant;
      const authorization = { schema: "pirate.owner-publishing-authorization/2" as const,
        ownerWallet, policy, communityId, validFrom, expiresAt };
      const signed = { authorization, signature: await f.controller.signTypedData(ownerAuthorizationTypedData(authorization, config)) };
      const attachment = { schema: "pirate.web2-publishing-attachment/1", selection, authorization: signed,
        custodyBindingDigest: f.custodyBindingDigest };
      const host = await catalogCommunityFixture(profile, async () => assert.fail("unexpected provider request"), {}, { ownerWallet });
      t.after(host.dispose);
      const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
      let reserving = false, resumed = false, directoryReads = 0, sourceReads = 0, answers = 0;
      // The loop reads the settings again 200 ms after a lost claim, for its
      // next poll. Its first read, before any claim, shows which check is its own.
      let loopCheck: unknown;
      async function hold() {
        held.resolve();
        await release.promise;
        resumed = true;
        if (pause === "reservation window" && boundary === "lease expiry") await delay(600);
      }
      let blocks = 0, retries = 0;
      // The first reservation batch claims the owner window. Keep every
      // statement native and let the real reservation finish after release.
      const db = new Proxy(host.community.db, { get(target, key) {
        if (key === "batch") return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements);
          if (reserving && !resumed && pause === "reservation window") await hold();
          return result;
        };
        const method = Reflect.get(target, key);
        return typeof method === "function" ? method.bind(target) : method;
      } });
      const runtime = ownerSongRuntime({
        DB: db, MEDIA: host.community.media, COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + "11".repeat(32),
        MANAGED_PROFILE_HASH: hashJson("fixture"), OWNER_GRANT_JSON: canonical(selection.grant),
        OWNER_AUTHORIZATION_JSON: canonical(signed), WEB2_PUBLISHING_ATTACHMENT_SHA256: hashJson(attachment),
        WEB2_PUBLISHING_ATTACHMENT_JSON: canonical({ ...attachment, digest: hashJson(attachment) }),
        WEB2_PUBLISHING_SELECTION_SHA256: selection.selectionDigest, OWNER_GRANT_ADMISSION_REFERENCE: selection.admissionReference,
        RECOGNITION_PROFILE_JSON: canonical(profile), CATALOG_ACCOUNT_FENCE: host.canonicalPorts.currentAccount,
      }, config, async check => {
        if (reserving && resumed && (!check || check !== loopCheck)) directoryReads++;
        return config;
      }, undefined, f.draft.deployment);
      const ports = runtime.catalog!;
      // The renewal fixture simulates the RPC and verifies the controller signature.
      // For the retry case keep the installed batching and retry transport.
      if (pause === "RPC retry") {
        t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
          if (!resumed) {
            await hold();
            return new Response(null, { status: 503 });
          }
          retries++;
          const calls = JSON.parse(String(init.body));
          const answer = async ({ id, method, params }: { id: number; method: string; params: { data: `0x${string}` }[] }) => {
            const block = await f.chain.client.getBlock({ blockTag: "safe" });
            const result = method === "eth_chainId" ? "0x18c7" :
              method === "eth_call" ? (await f.chain.client.call({ data: params[0].data, blockNumber: block.number! })).data :
              { number: "0x" + block.number!.toString(16), hash: block.hash, timestamp: "0x" + block.timestamp.toString(16) };
            return { jsonrpc: "2.0", id, result };
          };
          return Response.json(Array.isArray(calls) ? await Promise.all(calls.map(answer)) : await answer(calls));
        });
      } else ports.ownerVerification!.client = {
        ...f.chain.client,
        async call(args: Parameters<typeof f.chain.client.call>[0]) {
          const answer = await f.chain.client.call(args);
          if (!resumed && pause === (reserving ? "reservation proof" : "source proof")) await hold();
          return answer;
        },
        async getBlock(args: Parameters<PublicClient["getBlock"]>[0]) {
          if (resumed) blocks++;
          const block = await f.chain.client.getBlock(args);
          if (reserving && pause === "owner block" && args?.blockNumber !== undefined) await hold();
          return block;
        },
      } as unknown as PublicClient;
      const { intent } = await prepareSong({ ...host, authorization, profile: {
        ...host.profile, communityId: config.communityId, communityOrigin: config.app.origin,
        postsContract: config.postsContract, moderationSigner: config.policies.moderationSigner,
        execution: publicationExecutionProfile(runtime),
      } });
      const operationId = originalOperationId(reservationId(intent));
      const wire = await signCanonicalRequest(reservationSigner, config, "authorize", { source: intent, operationId });
      const stop = new AbortController();
      let leaseUntil = 0;
      // Observe actual reads on the source database. The reservation uses
      // the runtime's own database handle, outside this observer.
      function observe<T extends object>(target: T): T {
        return new Proxy(target, { get(object, key) {
          const method = Reflect.get(object, key);
          if (typeof method !== "function") return method;
          if (key === "withSession" || key === "prepare" || key === "bind")
            return (...args: unknown[]) => observe(method.apply(object, args));
          return (...args: unknown[]) => {
            if (key === "first" && resumed) sourceReads++;
            return method.apply(object, args);
          };
        } });
      }
      const site = runRecognitionCollector({
        ...ports, db: observe(host.community.db),
        currentConfiguration(check) {
          loopCheck ??= check;
          return (ports as CollectorPorts).currentConfiguration(check);
        },
        async authorizeRecognition(...args) {
          reserving = true;
          try {
            const window = await ports.authorizeRecognition(...args);
            if (pause === "reserved") await hold();
            return window;
          } finally {
            reserving = false;
            settled.resolve();
          }
        },
      }, {
        schema: "pirate.recognition-collector/1", communityId, installationId: config.installationId,
        configurationSha256: hashJson(config), publisher: config.publisher, siteOrigin: config.app.origin,
        serviceOrigin: profile.origin, signer: profile.signer,
      }, async request => {
        // Simulate one claim. Leave the other polls idle, with no redelivery.
        const verb = new URL(request.url).pathname.split("/")[4];
        if (verb === "challenge") return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
        if (verb === "collect" && !leaseUntil) {
          leaseUntil = Date.now() + 2_000;
          return Response.json({ wire, generation: 1, leaseUntil });
        }
        if (verb === "answer") {
          answers++;
          await request.arrayBuffer();
          answered.resolve();
        }
        return new Response(null, { status: 204 });
      }, stop.signal);
      try {
        const exited = site.then(() => assert.fail("collector exited before the hold"));
        await Promise.race([held.promise, exited]);
        assert.ok(leaseUntil > Date.now());
        if (boundary === "stop") stop.abort();
        if (boundary === "lease expiry") await delay(leaseUntil - Date.now() + 10);
        release.resolve();
        if (pause === "RPC retry" && boundary !== "live claim") await delay(1_500);
        else if (pause !== "source proof" || boundary === "live claim") await settled.promise;
        // Drain the continuation even if shutdown already detached the handler.
        if (boundary === "live claim") await Promise.race([answered.promise, exited]);
        await setImmediate();
      } finally {
        release.resolve();
        stop.abort();
        await site;
      }
      const reservations = await rows(ports.db, "spending_reservations");
      t.diagnostic(JSON.stringify({ pause, boundary, directoryReads, sourceReads, blocks, retries, answers, reservations: reservations.length }));
      assert.ok(resumed);
      const live = boundary === "live claim";
      if (pause === "RPC retry") assert.equal(retries > 0, live);
      if (pause.endsWith("proof")) assert.equal(blocks > 0, live);
      assert.equal(directoryReads, live && !["reserved", "reservation window"].includes(pause) ? 1 : 0);
      assert.equal(sourceReads > 0, live);
      assert.equal(answers, live ? 1 : 0);
      assert.deepEqual(reservations.map(r => r.reservation_id), live || pause === "reserved" || pause === "reservation window" ? [operationId] : []);
      if (pause === "reservation window" && !live) {
        await ports.authorizeRecognition(operationId, hashJson(intent));
        assert.deepEqual((await rows(ports.db, "spending_reservations")).map(r => r.reservation_id), [operationId]);
      }
    });
  }
}
