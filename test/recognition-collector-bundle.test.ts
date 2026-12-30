import assert from "node:assert/strict";
import test from "node:test";
import { bytes32, canonical, hashJson, publicId } from "../packages/community/common.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import { canonicalPath, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { collectorPost, collectorUrl, receiptHeader } from "../packages/recognition/collector-channel.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { collectorBundle } from "./fixtures/recognition-collector-bundle.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";

test("bundled recognition asks the admitted site through its SQLite mailbox", { timeout: 120_000 }, async t => {
  const { selected, ordinary, unbound, selection, profile, catalog, attach, revoke, blocked } = await collectorBundle(t);
  const challenge = () => new Request(collectorUrl(selection, "/challenge/collect"), { method: "POST" });
  const disabled = await ordinary(challenge());
  assert.equal(disabled.status, 404);
  assert.deepEqual(await disabled.json(), { error: "not_found" });

  const postId = publicId();
  async function enroll() {
    const issuedAt = Math.floor(Date.now() / 1000);
    const request = await signRecognitionRequest(web2Publisher, {
      namespace: bytes32(profile.namespace), profileSha256: bytes32(profile.sha256), action: "catalog_enroll",
      communityId: bytes32(selection.communityId), communityOrigin: selection.siteOrigin, serviceOrigin: profile.origin,
      configurationRevision: 1, nonce: publicId(), issuedAt, expiresAt: issuedAt + 120,
    }, { postId, publicationRevision: 1 });
    return new Request(profile.origin + "/v1/catalog/publications/enroll", {
      method: "POST", headers: { "content-type": "application/json" }, body: canonical(request),
    });
  }

  // Do not long-poll an empty mailbox here. Only an immediate poll checks admission.
  const poll = () => collectorPost(selection, web2Publisher, selected, "/collect", {});
  assert.equal((await poll()).status, 503);
  await attach();
  assert.equal((await poll()).status, 204);
  for (const request of [challenge(), await enroll()]) {
    const missing = await unbound(request);
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: "recognition_configuration_unavailable" });
  }

  // A real catalog lookup for an unpublished ID triggers the Worker's own signed
  // question. The empty site must answer before recognition can refuse enrollment.
  async function answerLookup() {
    const claim = await collectorPost(selection, web2Publisher, selected, "/collect", {
      headers: { prefer: "wait=5" }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(claim.status, 200);
    const { wire, generation } = await claim.json() as { wire: CanonicalWireRequest; generation: number };
    assert.equal(wire.payload.signer, profile.signer);
    assert.equal(wire.payload.action, "find_publication");
    assert.deepEqual(wire.body, { postId, revision: 1 });
    const reply = await communityCanonicalFetch(new Request(selection.siteOrigin + canonicalPath, {
      method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
    }), catalog);
    assert.equal(reply.status, 200);
    const body = await reply.arrayBuffer();
    assert.equal(new TextDecoder().decode(body), "null");
    return collectorPost(selection, web2Publisher, selected, `/answer/${hashJson(wire)}/${generation}`, {
      body, headers: { "x-answer-status": String(reply.status), "content-type": reply.headers.get("content-type")!,
        [receiptHeader]: reply.headers.get(receiptHeader)! },
    });
  }
  const enrollment = selected(await enroll()).then(async result => {
    const body = await result.clone().json() as { error?: string };
    t.diagnostic(JSON.stringify({ selectedEnrollment: result.status,
      unavailable: body.error === "recognition_service_unavailable",
      unverified: body.error === "recognition_publication_unverified" }));
    return result;
  });
  const [result, answer] = await Promise.all([enrollment, answerLookup()]);
  assert.equal(answer.status, 204);
  assert.equal(result.status, 403);
  assert.deepEqual(await result.json(), { error: "recognition_publication_unverified" });

  assert.deepEqual(blocked, []);

  // The same signed operation on the ordinary entry still tries direct HTTPS.
  // Deny it in Miniflare before it can reach a site.
  const direct = await ordinary(await enroll());
  assert.equal(direct.status, 503);
  assert.deepEqual(await direct.json(), { error: "canonical_community_unavailable" });
  assert.deepEqual(blocked, ["POST " + selection.siteOrigin + canonicalPath]);

  await revoke();
  assert.equal((await poll()).status, 403);
});
