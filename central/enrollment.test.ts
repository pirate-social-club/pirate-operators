import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import type { Hex } from "viem";
import { hostedFixture } from "../test/fixtures/hosted-community-enrollment.ts";
import { canonical, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { enrollmentTypedData, parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { loadEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { installationPlanCommitmentTypedData } from "../packages/community/web2-installation-commitment.ts";
import { authenticate, verifyTag } from "../packages/community/hns-verifier-exchange.ts";
import { primaryConfiguration, primaryRuntime } from "../services/hosted-primary-runtime.ts";
import worker from "./worker.ts";
import { createRegistration } from "./registration.ts";
import { createHostedEnrollmentClient } from "../packages/community-setup/hosted-enrollment-client.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { migrate, plan } from "./stack/offline.ts";

test("one shared registrar recovers two independent installations on a disposable chain", async t => {
  await assert.rejects(plan("mainnet"), /disabled/);
  const f = await hostedFixture({}, { chainId: 6343 });
  t.after(() => f.close());
  const directory = await mkdtemp(join(tmpdir(), "central-"));
  const open = () => new Miniflare({
    modules: true, script: "export default {}", compatibilityDate: "2026-08-06",
    d1Persist: directory, d1Databases: { DB: "registrar", COMMUNITIES: "communities" },
  });
  let storage = open();
  t.after(() => storage.dispose());
  let journal = await storage.getD1Database("DB");
  let communities = await storage.getD1Database("COMMUNITIES");
  const schemaContext = await migrate(journal, communities);

  // Only the private verifier and the two HTTPS sites are simulated.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const primary = primaryConfiguration({ keyId: "fixture", routes: [], shared: true,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") });
  const configuration = { schema: "pirate.hosted-community-runtime/1", schemaContext,
    primary, policy: policyDocument(f.policy), rpcUrl: "https://rpc.invalid/",
    configurationGateway: "https://gateway.invalid/ipfs/" };
  const before = await plan("testnet", configuration);
  assert.deepEqual(before.map(r => r.name).sort(), [
    "pirate-central-testnet", "pirate-central-testnet-communities", "pirate-central-testnet-registrar",
  ]);

  const signer = primaryRuntime(primary, {
    HOSTED_PRIMARY_KEYS: JSON.stringify({
      privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    }),
  });
  const hnsOrigin = "https://site.community";
  const requestKey = randomBytes(32), answerKey = randomBytes(32);
  const observed = { ipv4: [93, ...randomBytes(3)].join("."), ipv6: null, spkiSha256: randomBytes(32).toString("hex") };
  let fault = "", reads = 0, last: Response | undefined, priorReadback = "";
  const verifier = {
    verifierId: "testnet-fixture", requestKey: requestKey.toString("hex"), answerKey: answerKey.toString("hex"),
    async exchange(init: RequestInit) {
      assert.equal(init.redirect, "manual");
      assert.equal(init.method, "POST");
      const tag = new Headers(init.headers).get("x-pirate-request")!;
      const bytes = init.body as Uint8Array;
      await verifyTag(new Uint8Array(requestKey), tag, bytes);
      const request = JSON.parse(new TextDecoder().decode(bytes));
      const e = await loadEnrollment(journal, request.enrollmentId);
      const challenge = new URL(request.challenge);
      assert.equal(challenge.origin, e.plan.config.app.origin);
      assert.equal(challenge.pathname, "/.well-known/pirate-community.json");
      assert.equal(request.nonce, challenge.searchParams.get("nonce"));
      assert.equal(request.mode, challenge.origin === hnsOrigin ? "hns-primary" : "web2");
      assert.equal(request.planCommitment, e.plan.commitment);
      assert.equal(request.serviceOrigin, f.policy.serviceOrigin);
      assert.equal(request.network, "testnet");
      assert.equal(request.chainId, 6343);
      reads++;
      if (fault === "replay") return last!.clone();
      if (fault === "redirect") return new Response(null, { status: 302 });
      if (fault === "oversized") return new Response(new Uint8Array(130 * 1024), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
      const reply = await f.runtime.readInstallation!(request.challenge);
      const readback = fault === "old-proof" ? priorReadback : await reply.text();
      priorReadback = readback;
      const observation = {
        requestHash: fault === "mismatch" ? publicId() : hashJson(request),
        verifierId: fault === "other" ? "another" : request.verifierId,
        observedAt: request.issuedAt, validUntil: fault === "stale" ? request.issuedAt : request.validUntil,
        authority: fault === "fallback" || request.mode === "web2" ? "web2-dns" : "handshake-control-and-resolution",
        tlsVerified: fault !== "tls",
        peer: fault === "private" ? { ...observed, ipv4: "127.0.0.1" } : observed,
      };
      const body = new TextEncoder().encode(canonical(observation) + "\n" + readback);
      last = new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store",
        age: fault === "cached" ? "60" : "0",
        "x-pirate-answer": await authenticate(new Uint8Array(answerKey), body, fault === "tag" ? "" : tag) } });
      if (fault === "lost") throw new Error("lost verifier reply");
      return last.clone();
    },
  };
  await t.test("the installed client and service agree on the fixed v1 exchange", async () => {
    const example = JSON.parse(await readFile("central/prepare-v1.json", "utf8"));
    const policy = parsePolicyDocument(example.policy);
    const { profile, config, uri } = example.request;
    const intent = prepareWeb2Registration(parseWeb2ProfileDocument(profile), config, uri,
      policy.registrar, BigInt(policy.registrarRevision));
    const now = () => example.now;
    const service = createRegistration({
      ...f.runtime, primary: signer.primary, policy, now,
      readConfiguration: async reference => {
        assert.equal(reference, uri);
        return new Response(canonical(config));
      },
    }, communities, primary, 2, verifier);
    const client = createHostedEnrollmentClient(policy, async (input, init) => {
      const req = new Request(input, init);
      assert.equal(req.url, policy.serviceOrigin + "/prepare");
      assert.deepEqual(await req.clone().json(), example.request);
      const response = await service(req);
      assert.deepEqual(await response.clone().json(), example.reply);
      return response;
    }, now);
    const prepared = await client.prepare(intent);
    assert.equal(prepared.enrollmentId, example.reply.enrollmentId);
  });

  f.state.hostFingerprint = "1".repeat(64);
  const start = (enabled = true) => createRegistration({
    ...f.runtime, schemaContext, db: journal, primary: signer.primary,
    registrar: { ...f.runtime.registrar, assertCanSign: async () => f.state.clock + 600 },
    readInstallation: async () => assert.fail("shared enrollment must never read a site directly"),
  }, communities, primary, 2, enabled ? verifier : undefined);
  let handler = start();
  const post = (path: string, body: unknown) => f.post(path, body, handler);
  const count = () => communities.prepare("SELECT COUNT(*) AS n FROM communities").first("n");

  async function prepare(hns: boolean) {
    const actor = hns ? f.accounts.stranger : f.accounts.controller;
    const site = await f.permissionless(hns ? { origin: hnsOrigin, controller: actor.address,
      publisher: f.accounts.controller.address } : {});
    const mode = hns ? { hostnameMode: "hns-primary" } : {};
    const reply = await post("/prepare", { ...site.body, ...mode });
    assert.equal(reply.status, 200, JSON.stringify(reply));
    const e = await loadEnrollment(journal, reply.body.enrollmentId as Hex);
    const auth = { enrollmentId: e.id, controllerSignature: await actor.signTypedData(enrollmentTypedData(e)) };
    const installation = { enrollmentId: e.id, communityId: site.profile.communityId,
      installationId: site.profile.installationId, hostFingerprint: f.state.hostFingerprint,
      generation: 1, planId: "web2-" + e.id.slice(2), durableScope: "a".repeat(64),
      releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
      releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex, targetDigest: "d".repeat(64) };
    const redeem = { ...auth, ...mode, installationCommitment: {
      schema: "pirate.web2-installation-plan-commitment/1", ...installation,
      controllerSignature: await actor.signTypedData(installationPlanCommitmentTypedData(e.plan.profile, installation)),
    } };
    return { auth, redeem, ...site };
  }

  const [web, hns] = await Promise.all([prepare(false), prepare(true)]);
  const readiness = (network: string) => f.post("/readiness", { enrollmentId: hns.auth.enrollmentId },
    request => worker.fetch(request, {
      NETWORK: network, DB: journal, COMMUNITIES: communities, DAILY_SETTINGS_READS: "2",
      HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
      HOSTED_COMMUNITY_CONFIGURATION_JSON: canonical(configuration),
      HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(canonical(configuration)),
    }));
  assert.equal((await readiness("testnet")).body.registration, "closed");
  assert.equal((await readiness("mainnet")).status, 503);
  const unsafe = await f.permissionless({ origin: "https://127.0.0.1" });
  assert.equal((await post("/prepare", unsafe.body)).body.error, "installation_origin_invalid");
  const swapped = { ...web.auth, enrollmentId: hns.auth.enrollmentId };
  assert.equal((await post("/redeem", { ...hns.redeem, ...swapped })).status, 403);
  const admissions = () => communities.prepare("SELECT COUNT(*) AS n FROM installation_admissions").first("n");
  for (const site of [web, hns]) {
    assert.equal((await f.post("/redeem", site.redeem, start(false))).status, 503);
    assert.equal((await post("/redeem", { ...site.redeem, verifier: "other" })).status, 400);
  }
  assert.equal((await post("/redeem", { ...web.redeem, hostnameMode: "hns-primary" })).status, 503);
  assert.equal((await post("/redeem", { ...hns.redeem, hostnameMode: undefined })).status, 503);
  assert.equal(reads, 0);
  for (fault of ["lost", "replay", "tag", "redirect", "oversized", "cached", "mismatch", "other", "stale", "tls", "private", "fallback"]) {
    assert.equal((await post("/redeem", hns.redeem)).body.error, "hns_verifier_unavailable", fault);
  }
  fault = "old-proof";
  assert.equal((await post("/redeem", hns.redeem)).body.error, "installation_proof_invalid");
  fault = "";
  assert.equal((await post("/redeem", { ...web.redeem, installationCommitment: {
    ...web.redeem.installationCommitment, controllerSignature: hns.redeem.installationCommitment.controllerSignature,
  } })).body.error, "installation_plan_commitment_invalid");
  f.state.installationProofInvalid = true;
  assert.equal((await post("/redeem", web.redeem)).body.error, "installation_proof_invalid");
  f.state.installationProofInvalid = false;
  assert.equal(await admissions(), 0);
  assert.equal(await journal.prepare("SELECT COUNT(*) AS n FROM hosted_enrollments").first("n"), 0);
  assert.equal(f.state.registrarSignatures, 0);
  assert.equal(await count(), 0);
  assert.equal((await post("/settings", web.auth)).status, 409);

  // Hold the safe head behind inclusion. Lose the RPC response after send,
  // then discard the service replies and reopen both D1 files.
  f.state.heldSafe = "0x" + (await f.local.getBlock({ blockTag: "safe" })).number.toString(16) as Hex;
  f.state.dropSend = 1;
  await Promise.all([web, hns].map(site => post("/redeem", site.redeem)));
  assert.equal(f.state.dropSend, 0);
  const unsettled = await journal.prepare("SELECT state,receipt FROM hosted_operations").all();
  assert(unsettled.results.some(row => row.state === "dispatched" && row.receipt));
  assert.equal((await post("/settings", web.auth)).status, 409);
  assert.equal(await count(), 0);
  await storage.dispose();
  storage = open();
  journal = await storage.getD1Database("DB");
  communities = await storage.getD1Database("COMMUNITIES");
  handler = start();
  f.state.heldSafe = undefined;
  await f.mine();
  for (const site of [web, hns]) {
    // A competing nonce can require a retry. The winner must not be sent again.
    const retry = await post("/redeem", site.redeem);
    assert.equal(retry.status, 200, JSON.stringify(retry));
    await f.mine();
    const status = await post("/status", site.auth);
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.equal(!!status.body.primaryApproval, site === hns);
    assert.deepEqual(await post("/status", site.auth), status);
  }
  assert.equal(await count(), 2);
  assert.equal(await admissions(), 2);
  assert.equal(f.state.sendCount, 2);
  const ops = await journal.prepare("SELECT state,nonce,attempts,tx_hash FROM hosted_operations ORDER BY nonce").all();
  assert.deepEqual(ops.results.map(r => [r.state, r.attempts]), [["consumed", 1], ["consumed", 1]]);
  assert.notEqual(ops.results[0].nonce, ops.results[1].nonce);
  const initial = await communities.prepare("SELECT binding, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(hns.auth.enrollmentId).first<{ binding: string; observation: string }>();
  assert(initial);
  assert.equal(JSON.parse(initial.binding).generation, 1);
  assert.equal(JSON.parse(initial.binding).commitmentHash, hashJson(hns.redeem.installationCommitment));
  assert.deepEqual(JSON.parse(initial.observation).peer, observed);
  const changed = { ...web.redeem.installationCommitment, generation: 2 };
  assert.equal((await post("/redeem", { ...web.redeem, installationCommitment: changed })).status, 409);
  const move = async (actor = f.accounts.stranger) => {
    const message = { origin: hnsOrigin, communityId: hns.profile.communityId, installationId: hns.profile.installationId,
      enrollmentId: hns.auth.enrollmentId, previousSequence: "1", nonce: publicId(),
      validUntil: String(f.state.clock + 600), hostFingerprint: ("0x" + f.state.hostFingerprint) as Hex };
    const controllerSignature = await actor.signTypedData({
      domain: { name: "Pirate Handshake Primary", version: "1", chainId: 6343, verifyingContract: f.directory },
      primaryType: "PrimaryRecheck", types: { PrimaryRecheck: [
        { name: "origin", type: "string" }, { name: "communityId", type: "bytes32" },
        { name: "installationId", type: "bytes32" }, { name: "enrollmentId", type: "bytes32" },
        { name: "hostFingerprint", type: "bytes32" }, { name: "previousSequence", type: "uint64" },
        { name: "nonce", type: "bytes32" }, { name: "validUntil", type: "uint64" },
      ] }, message: { ...message, previousSequence: 1n, validUntil: BigInt(message.validUntil) },
    });
    return { schema: "pirate.hns-primary-recheck/1", message, controllerSignature };
  };
  f.state.hostFingerprint = "2".repeat(64);
  observed.spkiSha256 = randomBytes(32).toString("hex");
  const change = await move();
  const beforeMove = reads;
  assert.equal((await post("/primary-recheck", await move(f.accounts.controller))).status, 409);
  assert.equal(reads, beforeMove);
  fault = "replay";
  assert.equal((await post("/primary-recheck", change)).status, 503);
  fault = "";
  const moved = await post("/primary-recheck", change);
  assert.equal(moved.status, 200, JSON.stringify(moved));
  const approval = moved.body.primaryApproval as { body: Record<string, unknown> };
  assert.equal(approval.body.sequence, 2);
  assert.equal(approval.body.spkiSha256, observed.spkiSha256);
  assert.equal(approval.body.hostFingerprint, f.state.hostFingerprint);
  const afterMove = reads;
  assert.deepEqual(await post("/primary-recheck", change), moved);
  assert.equal((await post("/primary-recheck", await move())).body.error, "hns_primary_recheck_outdated");
  assert.equal(reads, afterMove);
  assert.deepEqual((await post("/status", hns.auth)).body.primaryApproval, approval);
  assert.deepEqual(await communities.prepare("SELECT binding, observation FROM installation_admissions WHERE enrollment_id=?")
    .bind(hns.auth.enrollmentId).first(), initial);
  assert.equal((await post("/settings", swapped)).status, 403);
  assert.equal((await post("/settings", { ...web.auth, communityId: hns.profile.communityId })).status, 400);
  const requests = await Promise.all(Array.from({ length: 3 }, () => post("/settings", web.auth)));
  assert.deepEqual(requests.map(r => r.status).sort(), [200, 200, 429]);
  for (const result of requests.filter(r => r.status === 200)) {
    assert.equal(result.body.communityId, web.profile.communityId);
    assert.equal(result.body.origin, web.config.app.origin);
  }
  await post("/status", web.auth);
  assert.equal((await post("/settings", web.auth)).status, 429);
  const other = await post("/settings", hns.auth);
  assert.equal(other.body.communityId, hns.profile.communityId);
  assert.equal(other.body.origin, hns.config.app.origin);
  assert.equal(other.body.remaining, 1);
  await f.rpc("evm_increaseTime", [f.policy.challengeSeconds + 1]);
  await f.mine();
  assert.equal((await post("/settings", hns.auth)).body.error, "enrollment_inactive");
  assert.equal(f.state.funderSignatures, 0);
  assert.deepEqual(await migrate(journal, communities), schemaContext);
  assert.equal(await count(), 2);
  assert.equal(await admissions(), 2);
  const after = await plan("testnet", configuration);
  assert.deepEqual(after, before);
  console.log(JSON.stringify({ offline: true, resources: before, newResources: after.filter(
    resource => !before.some(prior => prior.name === resource.name)), communities: await count(),
    transactions: ops.results, admissions: await admissions(), moveSequence: approval.body.sequence,
    verifierReads: reads, settings: requests.map(r => r.status).sort() }));
});
