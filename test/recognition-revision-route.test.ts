import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as LocalRequest, Response as LocalResponse } from "miniflare";
import { bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, CommunityError, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { canonicalPath, signCanonicalRequest, verifyCanonicalResponse } from "../packages/recognition/canonical-protocol.ts";
import { collectorPost, collectorUrl, receiptHeader, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { ownerSongRuntime } from "../services/first-song-runtime.ts";
import { linuxRecognitionCollector } from "../services/linux-recognition-collector.ts";
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";
import { collectorRevisionSend, recognitionRevisionRoute } from "../services/recognition-revision-route.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2Controller, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

test("one successor collector waits across different safe heads and answers after convergence",
  { timeout: 120_000 }, async t => {
    const f = await managedServicesFixture();
    t.after(f.close);
    const { chain, registration: { scope, grant } } = f;
    const { publishing, recognition, trust } = f.packageInputs();
    const { profile } = recognition.body;
    const { provisionSigner: sign, record } = await f.linuxInputs();
    const { registration } = record.body;
    const expectedLearningRecords = await chain.deployLearningResultsV5();
    const privatePracticeTargets = { [scope.communityId]: expectedLearningRecords };
    await f.setPrivatePracticeTargets(privatePracticeTargets);
    assert.equal((await f.prepare()).status, 200);
    assert.equal((await f.attach()).status, 200);
    const managed = configuredPublishingAdmission({ DB: f.db,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical({ ...publishing, privatePracticeTargets }),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    });

    // The gateway holds only the managed safe tag. The site's direct client sees the new safe head.
    const held = await chain.holdSafe();
    const first = (await managed.attached(scope.communityId)).configuration;
    const original = sign<CollectorSelection>({
      schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
      publisher: scope.publisher, siteOrigin: scope.origin, serviceOrigin: profile.origin, signer: profile.signer,
      configurationSha256: hashJson(first),
    });
    const practice = sign({ ...original.body, configurationSha256: hashJson({
      ...first, configurationRevision: 2, learningRecords: expectedLearningRecords,
    }) });
    const inputs = { selected: true as const, registration, trust, collector: { original, practice }, expectedLearningRecords };
    const route = recognitionRevisionRoute(inputs);
    assert.throws(() => recognitionRevisionRoute({ ...inputs, collector: { original, practice: original } }),
      /collector_installation_changed/);
    const originalOnly = recognitionRevisionRoute({ ...inputs, collector: { original }, expectedLearningRecords: undefined });
    await chain.publishPrivatePracticeRevision(expectedLearningRecords);
    async function siteCurrent() {
      const read = await readWeb2Community(chain.client, chain.profile, {
        now: () => BigInt(Math.floor(Date.now() / 1000)), maxSafeBlockAgeSeconds: 600n,
      }, communityIpfsTransport(chain.deployment));
      assert.equal(read.eligibility.status, "available");
      return read.config;
    }
    const second = await siteCurrent();
    assert.equal(second.configurationRevision, 2);
    assert.equal((await managed.attached(scope.communityId)).configuration.configurationRevision, 1);
    const selection = collectorSelector(inputs)(second)!.body;
    assert.deepEqual(selection, practice.body);

    // Only the current authority read crosses this test binding. The real handler owns proofs and SQLite.
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), contents: `
        import { CommunityError } from "./packages/community/common.ts";
        import { recognitionRevisionRoute } from "./services/recognition-revision-route.ts";
        export { Mailbox } from "./services/recognition-mailbox.ts";
        let route;
        export default { fetch(request, env) {
          route ??= recognitionRevisionRoute(${canonical(inputs)});
          return route.fetch(request, env.MAILBOX, async id => {
            const result = await env.CURRENT.fetch("https://registry.invalid/" + id);
            if (!result.ok) throw new CommunityError("authority_refused", result.status);
            return result.json();
          });
        } };
      ` },
      bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
      external: ["cloudflare:workers", "node:*"],
    });
    let reads = 0, revokeAfterRead = false;
    const worker = new Miniflare({
      modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"], durableObjects: { MAILBOX: { className: "Mailbox", useSQLite: true } },
      serviceBindings: { CURRENT: async (request: LocalRequest) => {
        reads++;
        try {
          const { configuration } = await managed.attached(new URL(request.url).pathname.slice(1));
          if (revokeAfterRead) {
            revokeAfterRead = false;
            await f.revoke();
          }
          return LocalResponse.json(configuration);
        } catch (error) {
          if (!(error instanceof CommunityError)) throw error;
          return new LocalResponse(null, { status: error.status });
        }
      } },
    });
    t.after(() => worker.dispose());
    async function send(request: Request) {
      const reply = await worker.dispatchFetch(request.url, {
        method: request.method, signal: request.signal, headers: Object.fromEntries(request.headers),
        body: request.body ? await request.arrayBuffer() : undefined,
      });
      return new Response(reply.status === 204 ? null : await reply.arrayBuffer(), {
        status: reply.status, headers: Object.fromEntries(reply.headers),
      });
    }
    const challenge = () => new Request(collectorUrl(selection, "/challenge/collect"), { method: "POST" });
    const originalSend = collectorRevisionSend(original.body, send);
    const successorSend = collectorRevisionSend(selection, send);
    const poll = () => collectorPost(selection, web2Publisher, successorSend, "/collect", {});
    assert.equal((await send(challenge())).status, 403);
    assert.equal((await collectorRevisionSend({ ...selection, installationId: publicId() }, send)(challenge())).status, 403);
    assert.equal((await collectorPost(selection, web2Publisher, originalSend, "/collect", {})).status, 403);
    const split = (request: Request) => request.url.includes("/challenge/") ? originalSend(request) : successorSend(request);
    assert.equal((await collectorPost(selection, web2Publisher, split, "/collect", {})).status, 403);
    assert.equal(reads, 0);
    assert.equal((await collectorPost(original.body, web2Publisher, originalSend, "/collect", {})).status, 204);
    assert.equal((await poll()).status, 403);
    assert.equal(reads, 2);

    const site = await communityRuntime();
    t.after(() => site.dispose());
    await applyCatalogObligations(site.db);
    const authorization = { schema: "pirate.owner-publishing-authorization/1", communityId: grant.communityId,
      ownerWallet: grant.ownerWallet, policy: grant.policy, validFrom: grant.validFrom, expiresAt: grant.expiresAt };
    const signature = await web2Controller.signMessage({ message: { raw: hashJson(authorization) } });
    const { catalog } = ownerSongRuntime({
      DB: site.db, MEDIA: site.media, COMMUNITY_PUBLISHER_PRIVATE_KEY: bytesToHex(f.publisherKey),
      OWNER_GRANT_JSON: canonical(grant), OWNER_AUTHORIZATION_JSON: canonical({ authorization, signature }),
      MANAGED_PROFILE_HASH: hashText("managed fixture profile"), RECOGNITION_PROFILE_JSON: canonical(profile),
      async CATALOG_ACCOUNT_FENCE() { throw Error("empty catalog has no accounts"); },
    }, second, siteCurrent, undefined, chain.deployment);
    assert.ok(catalog);
    const idle = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
    let claims = 0, answers = 0;
    const owner = linuxRecognitionCollector(), lease = new AbortController();
    const before = reads, tags = chain.blockTags.length;
    const lifetime = owner.start(lease.signal, { ports: catalog, selection, async send(request) {
      const response = await successorSend(request);
      const verb = new URL(request.url).pathname.split("/")[4];
      if (verb === "collect" && response.status === 204) idle.resolve();
      if (verb === "collect" && response.status === 200) claims++;
      if (verb === "answer" && response.status === 204) { answers++; answered.resolve(); }
      return response;
    } });
    const watch = <T>(task: Promise<T>) => Promise.race([task, lifetime.then(() => assert.fail("collector exited"))]);
    try {
      await watch(idle.promise);
      const idleReads = reads - before;
      assert.equal(idleReads, 0);
      assert.equal(chain.blockTags.length, tags);
      chain.releaseSafe();
      const current = (await managed.attached(scope.communityId)).configuration;
      assert.deepEqual(current, second);
      // Public disposable recognition signer from managedServicesFixture.
      const signer = privateKeyToAccount(`0x${"73".repeat(32)}`);
      assert.throws(() => originalOnly.transport(current, signer, send), /collector_selection_stale/);
      const ask = route.transport(current, signer, send);
      const wire = await signCanonicalRequest(signer, current, "find_publication", { postId: publicId(), revision: 1 });
      const request = () => new Request(selection.siteOrigin + canonicalPath, {
        method: "POST", body: canonical(wire), headers: { "content-type": "application/json" },
      });
      const response = await watch(ask(request()));
      assert.equal(response.status, 200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      await verifyCanonicalResponse(JSON.parse(response.headers.get(receiptHeader)!), wire, current, bytes);
      assert.equal(new TextDecoder().decode(bytes), "null");
      await watch(answered.promise);
      assert.deepEqual([claims, answers], [1, 1]);
      // More than one waiter can wake and recheck authority for the same question.
      assert.ok(reads - before >= 3);
      assert.equal((await watch(ask(request()))).status, 409);
      assert.equal((await collectorPost(original.body, web2Publisher, originalSend, "/collect", {})).status, 403);
      // Revoke after the next open's successful read. Its waiting readers must check again.
      const denied = await signCanonicalRequest(signer, current, "find_publication", { postId: publicId(), revision: 1 });
      revokeAfterRead = true;
      const [unanswered] = await Promise.all([
        collectorPost(selection, signer, successorSend, "/open", {
          body: canonical(denied), headers: { "content-type": "application/json",
            "x-pirate-question-sha256": hashJson(denied), "x-wait-ms": "5000" },
        }),
        assert.rejects(lifetime, { code: "collector_unavailable", status: 403 }),
      ]);
      assert.equal(unanswered.status, 504);
      assert.equal(owner.start(lease.signal, { ports: catalog, selection, send: successorSend }), lifetime);
      assert.equal((await poll()).status, 403);
      assert.deepEqual([claims, answers], [1, 1]);
      t.diagnostic(JSON.stringify({ held: String(held), idleReads, claims, answers, wire: hashJson(wire) }));
    } finally {
      lease.abort();
      await owner.stop();
    }
  });
