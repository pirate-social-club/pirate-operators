import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bytes32, canonical, hashJson, publicId } from "../packages/community/common.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import { authorizeCanonicalRequest, canonicalResponse, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { collectorPost, collectorUrl, receiptHeader, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { acceptedIntent, originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { verifyReservation } from "../packages/recognition/reservation-receipt.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { verifyCatalogStatus } from "../packages/recognition/status-receipt.ts";
import type { RecognitionWake } from "../packages/recognition/wake.ts";
import { providerFetch } from "../packages/moderation/provider-http.ts";
import { ManagedPublishingJournal, provisionManagedPublishingInputs, revokeManagedPublishingAdmission } from "../packages/release/managed-publishing-admission.ts";
import { collectorRevisionSend } from "../services/recognition-revision-route.ts";
import { offlineWorker, routingSite } from "./fixtures/managed-recognition-routing.ts";
import { a, h } from "./fixtures/web2-directory.ts";

type Site = Awaited<ReturnType<typeof routingSite>>;

function recording(site: Site) {
  const audio = new Uint8Array(417 * 600);
  for (let i = 0; i < audio.length; i += 417) audio.set([0xff, 0xfb, 0x90, 0, site.config.communityKey.charCodeAt(2)], i);
  return audio;
}

async function snapshot(site: Site, submissionId = "same") {
  const config = site.revisions.at(-1)!;
  const { communityId, postsContract } = config, profile = config.policies.recognition!;
  const { ownerWallet, policy, validFrom, expiresAt } = site.registration.grant;
  const authorization = { schema: "pirate.owner-publishing-authorization/1", communityId, ownerWallet, policy, validFrom, expiresAt };
  const signature = await site.controller.signMessage({ message: { raw: hashJson(authorization) } });
  const jobId = "publication:" + submissionId, postId = hashJson({ submissionId });
  const intent = acceptedIntent({
    schema: "pirate.recognition-accepted-intent/1", namespace: profile.namespace, profileSha256: profile.sha256,
    communityId, communityOrigin: config.app.origin, configurationRevision: config.configurationRevision, jobId, submissionId,
    inputHash: h("1"), authoritySha256: h("2"), ownerAuthorizationSha256: hashJson(authorization),
    creatorKey: "eip155:6343:" + ownerWallet, postId, publicationRevision: 1, audioSha256: sha256(recording(site)), audioBytes: recording(site).length,
    audioObjectKey: "staging/" + submissionId, audioRevision: 1, audioEtag: "offline", metadataSha256: h("4"),
    termsRevision: 1, termsSha256: h("5"), allowsDerivatives: false, acceptedAt: Date.now(),
  });
  const context = { jobId, postId, recipient: ownerWallet, admissionId: h("6"), authorId: h("7"),
    lineage: "root", rating: "general", lyrics: createLyrics({ chainId: 6343, postsContract, communityId, postId }, "offline") };
  return { config, context, intent, ownerAuthorization: { authorization, signature }, title: "Offline", lyrics: "offline" };
}

function recognitionIdentity() {
  const key = generatePrivateKey();
  const binding = { schema: "pirate.managed-recognition-binding/1" as const, namespace: h("2"),
    catalogOrigin: "https://api-v2.acrcloud.com", bucketId: "1", projectId: "offline",
    identifyHost: "identify-eu-west-1.acrcloud.com", accessKeySha256: hashJson({ accessKey: "offline" }),
    associationEvidenceSha256: h("8") };
  const identity = { signer: privateKeyToAccount(key).address.toLowerCase(), providerBindingSha256: hashJson(binding) };
  return { key, binding, identity };
}

test("one managed mailbox service routes independent Web2 and Handshake reservations", { timeout: 35_000 }, async t => {
  const { worker, boxes, DB, ADMISSION_DB, RECOGNITION_MAILBOX } = await offlineWorker(t);
  const { configuredRecognitionRuntime, provisionSharedRecognitionInputs, trustedRecognitionConfiguration } =
    await import("../services/shared-recognition-configuration.ts");
  const { key, binding, identity } = recognitionIdentity();
  const web = await routingSite("a", "https://community.example", identity);
  const hns = await routingSite("b", "https://site.hnstest", identity);
  const { sign, trust } = web.service;
  const profile = web.config.policies.recognition!;
  const first = web.config.communityId, second = hns.config.communityId;
  const learningRecords = a("9");
  const successor = { ...hns.config, configurationRevision: 2, learningRecords };
  const communities = [sign(web.registration), sign(hns.registration)];
  const publishing = { ...web.publishing, registrations: communities, privatePracticeTargets: { [second]: learningRecords } };
  const select = (config: Site["config"]) => sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: config.communityId, installationId: config.installationId,
    configurationSha256: hashJson(config), publisher: config.publisher, siteOrigin: config.app.origin,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const left = { original: select(web.config) }, right = { original: select(hns.config), practice: select(successor) };
  const collectors = { [second]: right, [first]: left };
  const quotas = { service: 3, community: 1 };
  const base = { schema: "pirate.shared-recognition-service/1" as const, profile, binding, communities, quotas,
    journal: { epoch: h("4"), restoreAnchorSha256: h("5") } };
  const record = sign({ ...base, collectors });
  const wakes: RecognitionWake[] = [];
  const env = {
    DB, ADMISSION_DB, RECOGNITION_MAILBOX, JOBS: { async send(wake: RecognitionWake) { wakes.push(wake); } },
    MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing), RECOGNITION_CONFIGURATION_JSON: canonical(record),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust), RECOGNITION_SIGNER_PRIVATE_KEY: key,
    ACRCLOUD_HOST: binding.identifyHost, ACRCLOUD_ACCESS_KEY: "offline", ACRCLOUD_ACCESS_SECRET: "offline",
    ACRCLOUD_CATALOG_TOKEN: "offline-only",
  } as unknown as Parameters<typeof worker.fetch>[1];
  const send = (request: Request) => worker.fetch(request as Parameters<typeof worker.fetch>[0], env);
  const managed = { mailbox: RECOGNITION_MAILBOX };
  const single = sign({ ...base, communities: [communities[0]], collector: left });
  assert.ok(configuredRecognitionRuntime({ ...env, RECOGNITION_CONFIGURATION_JSON: canonical(single) }, "effect", managed).collect);
  await provisionSharedRecognitionInputs(DB, record, trust);
  assert.throws(() => configuredRecognitionRuntime(env), /collector_selection_unexpected/);
  for (const invalid of [
    { collector: left }, { collectors, collector: left }, { collectors: { [first]: left } },
    { collectors: { ...collectors, [publicId()]: left } }, { collectors: { [first]: right, [second]: left } },
    { collectors: { ...collectors, [second]: { ...right, practice: hns.service.sign(right.practice.body) } } },
    { collectors: { ...collectors, [first]: { original: sign({ ...left.original.body, installationId: publicId() }) } } },
    { collectors: { ...collectors, [second]: { ...right, practice: sign({ ...right.practice.body, siteOrigin: web.config.app.origin }) } } },
  ]) assert.throws(() => trustedRecognitionConfiguration(sign({ ...base, ...invalid }), trust));
  const stale = sign({ ...base, collectors: { ...collectors,
    [second]: { ...right, practice: sign({ ...right.practice.body, configurationSha256: publicId() }) } } });
  assert.throws(() => configuredRecognitionRuntime({ ...env, RECOGNITION_CONFIGURATION_JSON: canonical(stale) }, "effect", managed),
    /collector_installation_changed/);
  for (const privatePracticeTargets of [{}, { [first]: learningRecords }, { [second]: a("8") }]) {
    const changed = { ...env, MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical({ ...publishing, privatePracticeTargets }) };
    assert.throws(() => configuredRecognitionRuntime(changed, "effect", managed), /invalid_fields|collector_installation_changed/);
  }
  await provisionManagedPublishingInputs(ADMISSION_DB, publishing, trust);
  const journal = new ManagedPublishingJournal(ADMISSION_DB, publishing);
  for (const { body } of communities) {
    const { selectionDigest } = await journal.prepare(body);
    await journal.beginAttach(body, selectionDigest);
    await journal.finishAttach(body, selectionDigest, Math.floor(Date.now() / 1000));
  }
  const poll = (slot: CollectorSelection, site: Site) =>
    collectorPost(slot, site.publisher, collectorRevisionSend(slot, send), "/collect", {});
  const one = left.original.body, two = right.practice.body;
  const challenge = () => new Request(collectorUrl(one, "/challenge/collect"), { method: "POST" });
  assert.equal((await collectorRevisionSend(two, send)(challenge())).status, 403);
  assert.equal((await collectorRevisionSend({ ...one, installationId: publicId() }, send)(challenge())).status, 403);
  assert.equal(boxes.size, 0);
  assert.equal((await poll(one, hns)).status, 403);
  assert.equal((await poll(right.original.body, hns)).status, 204);
  assert.equal((await poll(two, hns)).status, 403);
  hns.revisions.push(successor);
  assert.equal((await poll(right.original.body, hns)).status, 403);

  type Song = Awaited<ReturnType<typeof snapshot>>;
  async function answer(site: Site, slot: CollectorSelection, data: Song, signal: AbortSignal) {
    const result = await collectorPost(slot, site.publisher, collectorRevisionSend(slot, send), "/collect",
      { headers: { prefer: "wait=5" }, signal }).catch(error => {
        if (!signal.aborted || error !== signal.reason) throw error;
      });
    if (!result || result.status === 204) return;
    assert.equal(result.status, 200);
    const { wire, generation } = await result.json() as { wire: CanonicalWireRequest; generation: number };
    await authorizeCanonicalRequest(wire, data.config);
    const { action } = wire.payload;
    const upload = action === "audio";
    const { validFrom, expiresAt } = site.registration.grant;
    assert.ok(action === "read" || action === "authorize" || upload);
    assert.deepEqual(wire.body, action === "read" ? { jobId: data.intent.jobId } : {
      source: data.intent, ...(upload ? {} : { operationId: originalOperationId(reservationId(data.intent)) }),
    });
    const reply = await canonicalResponse(wire, data.config, site.publisher, upload ? recording(site) :
      action === "read" ? data : { authorized: true, validFrom, expiresAt });
    const sent = await collectorPost(slot, site.publisher, collectorRevisionSend(slot, send),
      `/${upload ? "upload" : "answer"}/${hashJson(wire)}/${generation}`, { body: await reply.arrayBuffer(), headers: {
        "x-answer-status": "200", "content-type": reply.headers.get("content-type")!, [receiptHeader]: reply.headers.get(receiptHeader)!,
      } });
    assert.equal(sent.status, upload ? 200 : 204);
  }
  async function serve<T>(site: Site, slot: CollectorSelection, data: Song, task: Promise<T>) {
    const stop = new AbortController();
    const watch = task.finally(() => stop.abort());
    // Stop the last idle poll as soon as the real handler returns.
    const peer = async () => {
      while (!stop.signal.aborted && !t.signal.aborted) await answer(site, slot, data, stop.signal);
    };
    const [result] = await Promise.all([watch, peer()]);
    return result;
  }
  async function request(site: Site, slot: CollectorSelection, data: Song, status = false, copies = 1) {
    const { intent } = data, issuedAt = Math.floor(Date.now() / 1000);
    const wire = await signRecognitionRequest(site.publisher, { namespace: bytes32(profile.namespace),
      profileSha256: bytes32(profile.sha256), action: status ? "intent_status" : "intent_reserve",
      communityId: data.config.communityId, communityOrigin: slot.siteOrigin, serviceOrigin: profile.origin,
      configurationRevision: intent.configurationRevision, nonce: publicId(), issuedAt, expiresAt: issuedAt + 120,
    }, { jobId: intent.jobId });
    return Promise.all(Array.from({ length: copies }, async () => {
      const reply = await serve(site, slot, data, send(new Request(profile.origin + "/v1/reservations" + (status ? "/status" : ""), {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
      })));
      assert.equal(reply.status, 202, await reply.clone().text());
      const { receipt } = await reply.json() as { receipt: unknown };
      return verifyReservation(receipt, profile, { purpose: "accepted_intent", communityId: slot.communityId,
        configurationRevision: intent.configurationRevision, requestSha256: hashJson(wire),
        intentSha256: hashJson(intent), reservationId: reservationId(intent) }, Math.floor(Date.now() / 1000));
    }));
  }
  const x = await snapshot(web), y = await snapshot(hns);
  const [[accepted], retries] = await Promise.all([request(web, one, x), request(hns, two, y, false, 2)]);
  assert.equal(accepted.state, "queued");
  assert.notEqual(accepted.reservationId, retries[0].reservationId);
  assert.equal(retries[0].reservationId, retries[1].reservationId);
  assert.equal(boxes.size, 3);
  assert.equal((await DB.prepare("SELECT count(*) AS n FROM shared_recognition_reservations").first("n")), 2);
  // Lose all wake messages. Scheduled recovery must find each job once.
  wakes.length = 0;
  await worker.scheduled({} as ScheduledController, env);
  assert.deepEqual(wakes.map(wake => {
    assert.equal(wake.kind, "reservation");
    return wake.reservationId;
  }).sort(), [accepted.reservationId, retries[0].reservationId].sort());
  const deliver = async (data: Song) => {
    const body = { kind: "reservation", reservationId: reservationId(data.intent) };
    let outcome = "";
    const message = { body, attempts: 1, ack() { outcome = "ack"; }, retry() { outcome = "retry"; } };
    await worker.queue({ messages: [message] } as unknown as Parameters<typeof worker.queue>[0], env);
    return outcome;
  };
  // A simulated music match has a signed terminal result without an upload.
  // Redeliver the Handshake wake while its journaled lookup is still in flight.
  let concurrent = "", lookups = 0;
  const provider = t.mock.method(providerFetch, "request", async (request: Request) => {
    assert.equal(new URL(request.url).pathname, "/v1/identify");
    if (++lookups === 2) concurrent = await deliver(y);
    return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-match" }] } });
  });
  assert.equal(await serve(web, one, x, deliver(x)), "ack");
  assert.equal(provider.mock.callCount(), 1);
  const extra = await snapshot(web, "extra");
  await request(web, one, extra);
  assert.equal(await serve(web, one, extra, deliver(extra)), "retry");
  // The queue masks database errors. Confirm the actual refusal at the same limit.
  await assert.rejects(new ReservationStore(DB, profile.namespace).begin(extra.intent, quotas), /recognition_quota_exhausted/);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(await serve(hns, two, y, deliver(y)), "ack");
  assert.equal(concurrent, "ack");
  assert.equal(await deliver(y), "ack");
  const before = wakes.length;
  const [recovered] = await request(hns, two, y, true);
  assert.equal(recovered.reservationId, retries[0].reservationId);
  assert.equal(recovered.state, "recognition_music_match");
  assert.equal(wakes.length, before);
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(await DB.prepare("SELECT count(*) AS n FROM shared_recognition_quota_charges").first("n"), 4);
  assert.equal(await DB.prepare("SELECT count(*) AS n FROM shared_recognition_original_calls").first("n"), 2);

  hns.revisions[1] = { ...successor, learningRecords: a("8") };
  assert.equal((await poll(two, hns)).status, 409);
  hns.revisions[1] = { ...successor, installationId: publicId() };
  assert.equal((await poll(two, hns)).status, 409);
  assert.equal((await poll(one, web)).status, 204);
  await revokeManagedPublishingAdmission(ADMISSION_DB, web.registration.admissionReference);
  assert.equal((await poll(one, web)).status, 403);
  t.diagnostic(JSON.stringify({ mailboxCount: boxes.size, first: accepted.reservationId,
    recovered: recovered.reservationId, redelivery: concurrent, simulatedLookups: provider.mock.callCount() }));
});

test("dynamic recognition counts verified communities across registration history", async t => {
  const { DB, ADMISSION_DB } = await offlineWorker(t);
  const { configuredDynamicRecognitionRuntime, provisionSharedRecognitionPolicy } =
    await import("../services/shared-recognition-configuration.ts");
  const { recognitionWorker } = await import("../services/shared-recognition-worker.ts");
  const { key, binding, identity } = recognitionIdentity();
  const first = await routingSite("a", "https://first.example", identity);
  const second = await routingSite("b", "https://second.example", identity);
  const { sign, trust } = first.service, profile = first.config.policies.recognition!;
  const publishing = { ...first.publishing, registrations: [sign(first.registration), sign(second.registration)] };
  await provisionManagedPublishingInputs(ADMISSION_DB, publishing, trust);
  const journal = new ManagedPublishingJournal(ADMISSION_DB, publishing);
  for (const { body } of publishing.registrations) {
    const { selectionDigest } = await journal.prepare(body);
    await journal.beginAttach(body, selectionDigest);
    await journal.finishAttach(body, selectionDigest, Math.floor(Date.now() / 1000));
  }
  const policy = sign({ schema: "pirate.shared-recognition-service-policy/1" as const, profile, binding,
    journal: { epoch: h("4"), restoreAnchorSha256: h("5") }, quotas: { service: 3, community: 1 },
    publishingOrigin: publishing.origin, publishingJournal: publishing.journal, maxCommunities: 2 });
  await provisionSharedRecognitionPolicy(DB, policy, trust);

  const song = await snapshot(first), { intent } = song;
  const reservations = new ReservationStore(DB, profile.namespace);
  await reservations.accept(intent);
  await reservations.cancel(intent, h("6"));
  const catalog = new RecognitionStore(DB, profile.namespace);
  const publication = { namespace: profile.namespace, communityId: second.config.communityId,
    postId: h("3"), publicationRevision: 1, configurationRevision: 1, creatorKey: intent.creatorKey,
    audioSha256: h("7"), audioBytes: 100, audioObjectKey: "offline", audioRevision: 1,
    termsRevision: 1, termsSha256: h("5"), allowsDerivatives: false, publicationEvidenceSha256: h("9") };
  const { association } = await catalog.enroll(publication, await catalog.catalogRevision());
  await catalog.withdraw(publication, h("8"));

  const wakes: RecognitionWake[] = [];
  const worker = recognitionWorker([], (env, purpose) => configuredDynamicRecognitionRuntime(env, purpose, {
    httpsTransport: () => () => async request => {
      const wire = await request.json() as CanonicalWireRequest;
      await authorizeCanonicalRequest(wire, first.config);
      assert.equal(wire.payload.action, "read");
      return canonicalResponse(wire, first.config, first.publisher, song);
    },
  }));
  const env = { DB, ADMISSION_DB, JOBS: { async send(wake: RecognitionWake) { wakes.push(wake); } },
    RECOGNITION_SERVICE_POLICY_JSON: canonical(policy), SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    RECOGNITION_SIGNER_PRIVATE_KEY: key, ACRCLOUD_HOST: binding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline", ACRCLOUD_ACCESS_SECRET: "offline", ACRCLOUD_CATALOG_TOKEN: "offline-only",
  } as unknown as Parameters<typeof worker.fetch>[1];
  async function request(site: Site, action: "intent_status" | "catalog_status" | "intent_reserve") {
    const issuedAt = Math.floor(Date.now() / 1000);
    const wire = await signRecognitionRequest(site.publisher, { namespace: bytes32(profile.namespace),
      profileSha256: bytes32(profile.sha256), action, communityId: site.config.communityId,
      communityOrigin: site.config.app.origin, serviceOrigin: profile.origin, configurationRevision: 1,
      nonce: publicId(), issuedAt, expiresAt: issuedAt + 120,
    }, action === "catalog_status" ? { associationId: association.association_id } : { jobId: intent.jobId });
    const path = action === "catalog_status" ? "/v1/catalog/publications/status" :
      action === "intent_status" ? "/v1/reservations/status" : "/v1/reservations";
    const response = await worker.fetch(new Request(profile.origin + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
    }) as Parameters<typeof worker.fetch>[0], env);
    return { status: response.status, requestSha256: hashJson(wire), ...await response.json() as { receipt?: unknown; error?: string } };
  }
  async function statuses() {
    const reservation = await request(first, "intent_status"), listing = await request(second, "catalog_status");
    assert.deepEqual([reservation.status, listing.status], [202, 200]);
    await verifyReservation(reservation.receipt, profile, { purpose: "accepted_intent", state: "cancelled",
      communityId: first.config.communityId, requestSha256: reservation.requestSha256,
      reservationId: reservationId(intent), intentSha256: hashJson(intent) }, Math.floor(Date.now() / 1000));
    const receipt = await verifyCatalogStatus(listing.receipt, { publication, communityOrigin: second.config.app.origin,
      connection: { ...profile, profileSha256: profile.sha256 }, requestSha256: listing.requestSha256 });
    assert.equal(receipt.payload.state, "withdrawn");
  }
  const add = (r: Site["registration"], state: string) => ADMISSION_DB.prepare(
    "INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state) VALUES(?,?,?,?)",
  ).bind(r.admissionReference, r.scope.enrollmentId, canonical(sign(r)), state).run();
  const change = (ref: string, state: string) => ADMISSION_DB.prepare(
    "UPDATE managed_publishing_registrations SET state=? WHERE admission_reference=?",
  ).bind(state, ref).run();

  await statuses();
  // Only the two original rows are attached. Lower-priority rows must never win.
  await add({ ...first.registration, admissionReference: "0-earlier" }, "superseded");
  await statuses();
  await change("0-earlier", "revoked");
  await statuses();
  const third = await routingSite("c", "https://third.example", identity);
  await add(third.registration, "disabled");
  for (let i = 0; i < 65; i++) await add({ ...first.registration, admissionReference: "later-" + i }, "superseded");
  await change(first.registration.admissionReference, "superseded");
  await change(second.registration.admissionReference, "revoked");
  await statuses();
  for (const site of [first, second]) assert.equal((await request(site, "intent_reserve")).status, 403);
  assert.deepEqual(wakes, []);

  // Distinct originals for the same community may not both authorize effects.
  await change(first.registration.admissionReference, "active");
  await add({ ...first.registration, admissionReference: "other-active",
    scope: { ...first.registration.scope, enrollmentId: publicId() } }, "active");
  await assert.rejects(configuredDynamicRecognitionRuntime(env, "effect"), /recognition_community_configuration_changed/);
  await statuses();

  await change(third.registration.admissionReference, "revoked");
  await assert.rejects(configuredDynamicRecognitionRuntime(env, "read"), /recognition_configuration_unavailable/);
  await change(third.registration.admissionReference, "disabled");
  // Even a losing duplicate on a later page must match its row and issuer.
  const replace = (record: unknown) => ADMISSION_DB.prepare(
    "UPDATE managed_publishing_registrations SET record_json=? WHERE admission_reference='0-earlier'",
  ).bind(canonical(record)).run();
  await replace(sign(first.registration));
  await assert.rejects(configuredDynamicRecognitionRuntime(env, "read"), /recognition_admission_changed/);
  await replace(second.service.sign({ ...first.registration, admissionReference: "0-earlier" }));
  await assert.rejects(configuredDynamicRecognitionRuntime(env, "read"), /record_signature_invalid/);
});
