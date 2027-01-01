import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { hostedFixture } from "../../test/fixtures/hosted-community-enrollment.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { MOSS_WINDOW_PROTOCOL, signingWire } from "../../apps/community-wizard/src/web2-moss-window.ts";
import { checkedSigningRequest } from "../../apps/community-wizard/src/web2-primary-signing.ts";
import { reserveOwnerBudget, settleOwnerBudget } from "../../packages/release/owner-grant.ts";
import { revokeManagedPublishingAdmission, selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import { issuer, migratePublishing, origin, setup } from "./fixture.ts";
import { createPublishing } from "./publishing.ts";

test("a single service reads two settled registrations and isolates their proofs and counters", async t => {
  const f = await hostedFixture({}, { chainId: 6343 });
  t.after(() => f.close());
  const directory = await mkdtemp(join(tmpdir(), "publishing-"));
  const open = () => new Miniflare({ modules: true, script: "export default {}", compatibilityDate: "2026-08-06",
    d1Persist: directory, d1Databases: ["registrar", "communities", "publishing"],
    r2Buckets: ["media"], queueProducers: ["jobs"] });
  let storage = open();
  t.after(() => storage.dispose());
  const authority = issuer("publishing"), primary = issuer("primary");
  const journal = { epoch: hashText("publishing"), restoreAnchorSha256: hashText("empty publishing database") };
  let target: typeof verified | undefined;
  async function start() {
    const db = await storage.getD1Database("publishing");
    const registrar = await storage.getD1Database("registrar"), communities = await storage.getD1Database("communities");
    const service = createPublishing({ registrar, communities, trust: authority.trust, primaryTrust: primary.trust,
      async verifiedLearning(scope) {
        return scope.communityId === target?.communityId ? target : undefined;
      },
      origin, journal, runtime: {
        DB: db, MEDIA: await storage.getR2Bucket("media") as unknown as R2Bucket,
        JOBS: await storage.getQueueProducer<{ admissionId: string }>("jobs"),
        SERVICE_ORIGIN: origin, SERVICE_PROFILE_HASH: hashText("local"), SERVICE_BUDGET_PERIOD: "local",
        SERVICE_REQUEST_CAP: "10", MODERATION_SIGNER_PRIVATE_KEY: "0x" + "3".padStart(64, "0"),
        ACRCLOUD_HOST: "", ACRCLOUD_ACCESS_KEY: "", ACRCLOUD_ACCESS_SECRET: "", OPENAI_API_KEY: "",
      } });
    return { service, db, registrar, communities };
  }
  let { service, db, registrar, communities } = await start();
  await migratePublishing(db);
  const enroll = await setup(f, registrar, communities, primary);
  const web = await enroll(false);
  type Site = typeof web;
  const post = (site: Site, path: string, body: unknown, credential = site.credential) =>
    service.fetch(new Request(origin + "/v1/managed-publishing/" + path, { method: "POST",
      headers: { "content-type": "application/json", "x-pirate-admission": site.registration.admissionReference,
        "x-pirate-installation": site.registration.scope.hostInstallationId, authorization: "Bearer " + credential },
      body: canonical(body) }));
  const prepare = (site: Site) => post(site, "prepare", { scope: site.registration.scope });
  const selection = (site: Site) => ({ selectionDigest: selectionFor(site.registration).selectionDigest });
  const health = (site: Site, grant = site.registration.grant.sha256) => service.fetch(new Request(origin + "/health", {
    headers: { "x-pirate-community": site.config.communityId, "x-pirate-owner-grant": grant,
      "x-pirate-pin-custody": "community" } }));
  const provision = (site: Site) => service.provision(authority.sign(site.registration));
  async function attach(site: Site) {
    const prepared = await prepare(site);
    assert.equal(prepared.status, 200, await prepared.clone().text());
    assert.deepEqual(await prepared.json(), selectionFor(site.registration));
    const reply = await post(site, "attach", selection(site));
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal((await health(site)).status, 200);
    return reply.json();
  }

  assert.equal((await web.settings()).body.origin, web.config.app.origin);
  assert.equal((await web.settings()).status, 429);
  assert.equal((await prepare(web)).ok, false);
  await assert.rejects(service.provision(primary.sign(web.registration)));
  await provision(web);
  const original = await attach(web);

  // The same running handler picks up a newly approved Handshake site.
  const hns = await enroll(true);
  assert.equal((await hns.settings()).body.origin, hns.config.app.origin);
  const id = hns.registration.scope.enrollmentId;
  const state = (value: string) => registrar.prepare("UPDATE hosted_operations SET state=? WHERE enrollment_id=?")
    .bind(value, id).run();
  await state("dispatched");
  await assert.rejects(provision(hns), /central_registration_pending/);
  await state("consumed");
  const approval = await registrar.prepare("SELECT record FROM hosted_primary WHERE enrollment_id=? AND sequence=1")
    .bind(id).first<string>("record");
  assert(approval);
  const changeApproval = (record: string) => registrar.prepare("UPDATE hosted_primary SET record=? WHERE enrollment_id=? AND sequence=1")
    .bind(record, id).run();
  await changeApproval(canonical(authority.sign(JSON.parse(approval).body)));
  await assert.rejects(provision(hns));
  await changeApproval(approval);
  await provision(hns);
  const replace = (record: string) => db.prepare(
    "UPDATE managed_publishing_registrations SET record_json=? WHERE original_id=?").bind(record, id).run();
  const issued = authority.sign(hns.registration);
  await replace(canonical({ ...issued, signature: authority.sign(web.registration).signature }));
  assert.equal((await prepare(hns)).ok, false);
  assert.equal((await health(web)).status, 200);
  await replace(canonical(issued));
  assert.equal((await post(hns, "prepare", { scope: web.registration.scope })).status, 409);
  assert.equal((await post(hns, "prepare", { scope: hns.registration.scope }, web.credential)).status, 403);
  assert.equal((await post(hns, "attach", selection(web))).status, 409);
  // Revision 2 needs independent installation evidence even when the directory
  // and the Learning contract agree. The other site stays on revision 1.
  const verified = await hns.activateLearning();
  const refused = async (code: string) => {
    const response = await prepare(hns);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: code });
  };
  await refused("managed_canonical_scope_changed");
  target = { ...verified, learningRecords: web.config.postsContract };
  await refused("managed_canonical_scope_changed");
  target = { ...verified, installationId: web.config.installationId };
  await refused("central_learning_scope_changed");
  assert.equal((await health(web)).status, 200);
  target = verified;
  const second = await attach(hns);
  assert.notDeepEqual(original, second);
  assert.equal((await health(web, hns.registration.grant.sha256)).status, 409);
  assert.equal((await service.fetch(new Request(origin + "/operator-signing"))).status, 404);

  async function signed(site: Site) {
    const { ownerWallet, policy, validFrom, expiresAt, communityId } = site.registration.grant;
    const authorization = { schema: "pirate.owner-publishing-authorization/2" as const,
      communityId, ownerWallet, policy, validFrom, expiresAt };
    const typed = ownerAuthorizationTypedData(authorization, site.config);
    const data = signingWire(typed);
    const request = checkedSigningRequest({ protocol: MOSS_WINDOW_PROTOCOL, kind: "request",
      channel: hashText(communityId), purpose: "owner-authorization", expectedController: site.config.controller,
      network: "testnet", data, requestDigest: hashJson(data) }, "http://localhost:8080", "https://signing.example");
    return { authorization, signature: await site.actor.signTypedData(typed), digest: request.requestDigest };
  }
  const a = await signed(web), b = await signed(hns);
  const authorize = (site: Site, { authorization, signature, digest }: typeof a) =>
    service.authorize(site.config.communityId, { authorization, signature }, digest);
  await assert.rejects(authorize(web, b));
  await assert.rejects(authorize(hns, { ...b, digest: a.digest }));
  await assert.rejects(authorize(hns, { ...b, signature: a.signature }), /untrusted_owner_authorization_signer/);
  async function song(site: Site, result: typeof a, operationId: string) {
    const { grant, gate } = await authorize(site, result);
    const requestHash = hashJson({ operationId, communityId: site.config.communityId });
    await reserveOwnerBudget(db, grant, "songs", operationId, requestHash, "1", undefined,
      () => gate.reservationCondition(grant, { operationId, requestHash, asset: "songs", requested: "1" }));
    await settleOwnerBudget(db, grant, "songs", operationId, "1");
  }
  await song(web, a, "song-one");
  await song(hns, b, "song-two");
  await storage.dispose();
  storage = open();
  ({ service, db, communities, registrar } = await start());
  await provision(web);
  assert.deepEqual(await post(web, "attach", selection(web)).then(r => r.json()), original);
  assert.deepEqual(await post(hns, "reconcile", selection(hns)).then(r => r.json()), second);
  target = undefined;
  await assert.rejects(authorize(hns, b), /managed_canonical_scope_changed/);
  assert.equal((await health(hns)).status, 409);
  target = verified;
  assert.equal((await health(hns)).status, 200);
  await song(web, a, "song-one");
  await assert.rejects(song(web, a, "over-limit"), /funding_cap_exhausted/);
  const update = (settings: string) => communities.prepare("UPDATE communities SET settings=? WHERE enrollment_id=?")
    .bind(settings, id).run();
  const settings = await communities.prepare("SELECT settings FROM communities WHERE enrollment_id=?").bind(id).first<string>("settings");
  assert(settings);
  await update(canonical({ ...JSON.parse(settings), publisher: web.config.publisher }));
  assert.equal((await health(hns)).ok, false);
  await assert.rejects(authorize(hns, b));
  assert.equal((await health(web)).status, 200);
  await update(settings);
  const saved = await authorize(web, a);
  await assert.rejects(saved.gate.beforeDispatch(hns.registration.grant, { operationId: "cross", requestHash: b.digest }));
  await revokeManagedPublishingAdmission(db, web.registration.admissionReference);
  await assert.rejects(saved.gate.beforeDispatch(saved.grant, { operationId: "later", requestHash: a.digest }));
  await assert.rejects(authorize(web, a));
  assert.equal((await health(web)).ok, false);
  assert.deepEqual(await post(web, "reconcile", selection(web)).then(r => r.json()), original);
  await song(hns, b, "song-three");
  const rows = await db.prepare("SELECT ceiling,spent,reserved FROM spending_budgets WHERE asset='songs' ORDER BY ceiling").all();
  assert.deepEqual(rows.results, [{ ceiling: "1", spent: "1", reserved: "0" }, { ceiling: "2", spent: "2", reserved: "0" }]);
  assert.equal(f.state.sendCount, 2);
  t.diagnostic(canonical({ registrations: f.state.sendCount, web: original, hns: second, songs: rows.results }));
});
