import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { sha256 } from "viem";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { reserveStem, stemSlots, uploadStem } from "../packages/community/stems.ts";
import { reserveOwnerSubmission, sealSubmission } from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import { canonicalPath } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { acceptedIntent } from "../packages/recognition/intent.ts";
import { reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";

// Bind only the synthetic account already in the fixture. No login or publishing.
async function song(t: TestContext) {
  const service = await reservationFixture();
  t.after(() => service.dispose());
  const host = service.apps[0]!.f;
  const { community: { db, media }, session, profile, authorization, managed, configuration } = host;
  await db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
    .bind(session.binding_id, session.account_id, session.wallet, Date.now()).run();
  const audio = new Uint8Array(managed.audio);
  const { submission_id: id } = await reserveOwnerSubmission(db, session, profile, authorization, {
    title: "Offline sample", language: "en", lyrics: managed.lyrics,
    original: true, acceptedPolicy: authorization.policy.version, rating: "general",
    terms: { revision: 1, allowsDerivatives: false },
    audioSha256: sha256(audio), audioBytes: audio.length,
  }, "recognition-mailbox");
  const upload = () => new Request(configuration.app.origin + "/fixture", {
    method: "PUT", body: audio, headers: { "content-type": "audio/mpeg" },
  });
  await uploadAudio(db, media, session.account_id, id, upload());
  for (const slot of stemSlots) {
    await reserveStem(db, session.account_id, id, slot, { sha256: sha256(audio), byteLength: audio.length });
    await uploadStem(db, media, session.account_id, id, slot, upload());
  }
  const { jobId } = await sealSubmission(db, media, session, profile, id, Date.now(), authorization);
  const intent = acceptedIntent(JSON.parse((await catalogObligation(db, jobId)).intent_json));
  const inputs = {
    currentConfiguration: host.current,
    signer: reservationSigner,
    chain: { client: host.posts.client, posts: host.posts.profile },
  };
  const offline = t.mock.method(globalThis, "fetch", async () => { throw new Error("origin unreachable"); });
  return { host, service, inputs, jobId, intent, audio, offline };
}

test("default recognition needs the origin for both the snapshot and audio", async (t) => {
  const { inputs, jobId, intent, offline } = await song(t);
  const client = canonicalCommunityClient(inputs);
  await assert.rejects(client.read(jobId), /origin unreachable/);
  await assert.rejects(client.audio(intent), /origin unreachable/);
  const config = await inputs.currentConfiguration();
  assert.equal(offline.mock.callCount(), 2);
  for (const { arguments: [request] } of offline.mock.calls) {
    assert.ok(request instanceof Request);
    assert.equal(request.url, config.app.origin + canonicalPath);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
  }
});

test("the site supplies a sealed snapshot and the exact audio while its origin is unreachable", async (t) => {
  const { inputs, jobId, intent, audio, offline } = await song(t);
  const client = canonicalCommunityClient(inputs);
  const snapshot = await client.read(jobId);
  assert.deepEqual(snapshot.intent, intent);
  assert.equal(snapshot.title, "Offline sample");
  assert.deepEqual(await client.audio(intent), audio);
  assert.equal(offline.mock.callCount(), 0);
});
