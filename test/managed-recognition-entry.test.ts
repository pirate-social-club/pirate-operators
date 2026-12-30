import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as LocalRequest, Response as LocalResponse } from "miniflare";
import { buildManagedWeb2WorkerBundle } from "../harness/managed-package.ts";
import { bytes32, canonical, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import { authorizeCanonicalRequest, canonicalResponse, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { collectorPost, collectorUrl, receiptHeader, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { provisionManagedPublishingInputs, revokeManagedPublishingAdmission } from "../packages/release/managed-publishing-admission.ts";
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";
import { collectorRevisionSend } from "../services/recognition-revision-route.ts";
import { provisionSharedRecognitionInputs } from "../services/shared-recognition-configuration.ts";
import { applySqliteFileWithAlchemySplitter, runAlchemyD1Migrations } from "./fixtures/alchemy-d1-migrations.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";

// As in recognition-collector-bundle, use the managed fixture's disposable chain,
// issuer and admission journal. Bundle the entry itself, without injecting a route.
test("managed recognition pins both slots on every event", { timeout: 120_000 }, async t => {
  const fixture = await managedServicesFixture();
  t.after(() => fixture.close());
  const { registration, chain } = fixture, { scope } = registration;
  const { publishing, recognition, trust } = fixture.packageInputs();
  const { profile, binding } = recognition.body;
  const { provisionSigner: sign } = await fixture.linuxInputs();
  const learningRecords = await chain.deployLearningResultsV5();
  const pinned = { ...publishing, privatePracticeTargets: { [scope.communityId]: learningRecords } };
  const original = sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
    configurationSha256: registration.configurationSha256, publisher: scope.publisher, siteOrigin: scope.origin,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const practice = sign({ ...original.body, configurationSha256: hashJson({
    ...chain.current(), configurationRevision: 2, learningRecords,
  }) });
  const selected = sign({ ...recognition.body, collector: { original, practice } });
  const wrong = sign({ ...recognition.body, collector: { original,
    practice: sign({ ...practice.body, configurationSha256: publicId() }) } });
  const bundle = await build({
    entryPoints: ["services/managed-recognition-entry.ts"], bundle: true, write: false, format: "esm",
    platform: "browser", target: "es2024", minify: true, legalComments: "none", external: ["node:*", "cloudflare:workers"],
  });
  const script = bundle.outputFiles[0].text;
  const ordinary = await buildManagedWeb2WorkerBundle("services/shared-recognition-worker.ts");
  // Only the disposable chain and its local configuration documents may leave workerd.
  let reads = 0;
  const blocked: string[] = [];
  const gateway = new URL(chain.deployment.rpcUrl);
  async function outboundService(request: LocalRequest) {
    const url = new URL(request.url);
    if (url.origin !== gateway.origin || !(url.href === gateway.href && request.method === "POST" ||
        url.pathname.startsWith("/ipfs/") && request.method === "GET")) {
      blocked.push(request.method + " " + url.origin + url.pathname);
      return new LocalResponse(null, { status: 403 });
    }
    reads++;
    const result = await fetch(url, { method: request.method, headers: Object.fromEntries(request.headers),
      body: request.method === "POST" ? await request.arrayBuffer() : undefined, redirect: "error" });
    return new LocalResponse(await result.arrayBuffer(), { status: result.status, headers: Object.fromEntries(result.headers) });
  }

  // Same public test inputs as managedServicesFixture, only on its disposable chain.
  const bindings = {
    MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(pinned), RECOGNITION_CONFIGURATION_JSON: canonical(selected),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust), RECOGNITION_SIGNER_PRIVATE_KEY: "0x" + "73".repeat(32),
    ACRCLOUD_HOST: binding.identifyHost, ACRCLOUD_ACCESS_KEY: "explicit-fixture-key",
    ACRCLOUD_ACCESS_SECRET: "fixture-only", ACRCLOUD_CATALOG_TOKEN: "fixture-only",
  };
  const common = {
    modules: true as const, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "recognition-db", ADMISSION_DB: "managed-db" }, queueProducers: { JOBS: "recognition" },
    bindings, outboundService,
  };
  const mailbox = { RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true } };
  const runtime = new Miniflare({
    workers: [
      { ...common, name: "selected", script, durableObjects: mailbox },
      { ...common, name: "unbound", script },
      { ...common, name: "ordinary", script: ordinary.outputFiles[0].text },
      { ...common, name: "missing", script, durableObjects: mailbox,
        bindings: { ...bindings, RECOGNITION_CONFIGURATION_JSON: canonical(recognition) } },
      { ...common, name: "wrong", script, durableObjects: mailbox,
        bindings: { ...bindings, RECOGNITION_CONFIGURATION_JSON: canonical(wrong) } },
      { ...common, name: "unpinned", script, durableObjects: mailbox,
        bindings: { ...bindings, MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing) } },
    ],
  });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB", "selected");
  const admission = await runtime.getD1Database("ADMISSION_DB", "selected");
  await runAlchemyD1Migrations(admission, "apps/managed-moderation/migrations");
  for (const name of ["managed-publishing-admission", "managed-publishing-admission-window-rotation"])
    await applySqliteFileWithAlchemySplitter(admission, `packages/release/schema/${name}.sql`);
  for (const name of ["schema", "operations-schema"])
    await applySqliteFileWithAlchemySplitter(db, `packages/recognition/${name}.sql`);
  await provisionManagedPublishingInputs(admission, pinned, trust);
  await provisionSharedRecognitionInputs(db, selected, trust);

  const gate = configuredPublishingAdmission({ DB: admission,
    MANAGED_PUBLISHING_CONFIGURATION_JSON: bindings.MANAGED_PUBLISHING_CONFIGURATION_JSON,
    SERVICE_CONFIGURATION_TRUST_JSON: bindings.SERVICE_CONFIGURATION_TRUST_JSON,
  });
  async function admit(action: "prepare" | "attach", body: unknown) {
    const result = await gate.fetch(new Request(publishing.origin + "/v1/managed-publishing/" + action, {
      method: "POST", body: canonical(body), headers: { "content-type": "application/json",
        authorization: "Bearer " + fixture.credential, "x-pirate-installation": scope.hostInstallationId,
        "x-pirate-admission": registration.admissionReference },
    }));
    assert.equal(result.status, 200);
    return await result.json();
  }
  assert.deepEqual(await admit("prepare", { scope }), fixture.selection);

  const send = (name: string) => async (request: Request) => {
    const init = { method: request.method, redirect: "manual" as const, headers: Object.fromEntries(request.headers),
      body: request.body ? await request.arrayBuffer() : undefined };
    const response = name === "selected"
      ? await runtime.dispatchFetch(request.url, { ...init, signal: request.signal })
      : await (await runtime.getWorker(name)).fetch(request.url, init);
    return new Response(response.status === 204 ? null : await response.arrayBuffer(), {
      status: response.status, headers: Object.fromEntries(response.headers),
    });
  };

  const worker = await runtime.getWorker("selected");
  const wake = () => [{ id: "wake", timestamp: new Date(), attempts: 1,
    body: { kind: "reservation", reservationId: publicId() } }];
  const selection = original.body;
  let postId = publicId();
  async function enroll() {
    const issuedAt = Math.floor(Date.now() / 1000);
    const request = await signRecognitionRequest(web2Publisher, {
      namespace: bytes32(profile.namespace), profileSha256: bytes32(profile.sha256), action: "catalog_enroll",
      communityId: bytes32(selection.communityId), communityOrigin: selection.siteOrigin, serviceOrigin: profile.origin,
      configurationRevision: chain.current().configurationRevision, nonce: publicId(), issuedAt, expiresAt: issuedAt + 120,
    }, { postId, publicationRevision: 1 });
    return new Request(profile.origin + "/v1/catalog/publications/enroll", {
      method: "POST", headers: { "content-type": "application/json" }, body: canonical(request),
    });
  }

  for (const name of ["missing", "wrong", "unpinned", "unbound", "ordinary"]) {
    const invalid = await runtime.getWorker(name);
    const refused = await send(name)(await enroll());
    assert.equal(refused.status, 503, name);
    assert.deepEqual(await refused.json(), { error: "recognition_configuration_unavailable" }, name);
    assert.notEqual((await invalid.scheduled()).outcome, "ok", name);
    assert.notEqual((await invalid.queue("recognition", wake())).outcome, "ok", name);
  }
  assert.equal(reads, 0);
  assert.equal((await worker.scheduled()).outcome, "ok");
  assert.equal((await worker.queue("recognition", wake())).outcome, "ok");
  const dispatch = send("selected");
  const poll = (slot: CollectorSelection, wait = false) => collectorPost(slot, web2Publisher,
    collectorRevisionSend(slot, dispatch), "/collect", wait ? { headers: { prefer: "wait=5" } } : {});
  const challenge = new Request(collectorUrl(selection, "/challenge/collect"), { method: "POST" });
  assert.equal((await dispatch(challenge)).status, 403);
  assert.equal((await poll(selection)).status, 503);
  await admit("attach", { selectionDigest: fixture.selection.selectionDigest });
  const before = reads;
  assert.equal((await poll(practice.body, true)).status, 204);
  assert.equal(reads, before);
  assert.equal((await poll(practice.body)).status, 403);

  // A synthetic empty site answers the real managed question with a signed null receipt.
  async function answer(slot: CollectorSelection) {
    const claim = await poll(slot, true);
    assert.equal(claim.status, 200);
    const { wire, generation } = await claim.json() as { wire: CanonicalWireRequest; generation: number };
    await authorizeCanonicalRequest(wire, chain.current());
    assert.equal(wire.payload.signer, profile.signer);
    assert.equal(wire.payload.action, "find_publication");
    assert.deepEqual(wire.body, { postId, revision: 1 });
    const reply = await canonicalResponse(wire, chain.current(), web2Publisher, null);
    return collectorPost(slot, web2Publisher, collectorRevisionSend(slot, dispatch),
      `/answer/${hashJson(wire)}/${generation}`, {
        body: await reply.arrayBuffer(), headers: { "x-answer-status": "200", "content-type": "application/json",
          [receiptHeader]: reply.headers.get(receiptHeader)! },
      });
  }
  for (const slot of [selection, practice.body]) {
    if (slot === practice.body) {
      postId = publicId();
      await chain.publishPrivatePracticeRevision(learningRecords);
      assert.equal((await poll(selection)).status, 403);
    }
    const [result, reply] = await Promise.all([dispatch(await enroll()), answer(slot)]);
    assert.equal(reply.status, 204);
    assert.equal(result.status, 403);
    assert.deepEqual(await result.json(), { error: "recognition_publication_unverified" });
  }
  assert.ok(reads > before);
  await revokeManagedPublishingAdmission(admission, registration.admissionReference);
  assert.equal((await poll(practice.body)).status, 403);
  assert.deepEqual(blocked, []);
  t.diagnostic(JSON.stringify({ entry: hashText(script), reads, blocked, slots: [hashJson(selection), hashJson(practice.body)] }));
});
