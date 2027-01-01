import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { hostedFixture, lower } from "../../test/fixtures/hosted-community-enrollment.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { enrollmentTypedData, planDocument } from "../../packages/community/hosted-enrollment.ts";
import { allOperations, loadEnrollment } from "../../packages/community/hosted-enrollment-store.ts";
import { authenticate, verifyTag } from "../../packages/community/hns-verifier-exchange.ts";
import { directoryV3Abi } from "../../packages/community/web2-directory.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { installationPlanCommitmentTypedData } from "../../packages/community/web2-installation-commitment.ts";
import { ownerGrantDigest } from "../../packages/release/owner-grant.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { primaryConfiguration } from "../../services/hosted-primary-runtime.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { createRegistration, type SharedVerifier } from "../registration.ts";
import { migrate as migrateCentral, migratePublishingDb } from "../stack/offline.ts";

export const origin = "https://publishing.example";
export function issuer(keyId: string) {
  const pair = generateKeyPairSync("ed25519");
  const trust = { keyId, spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const key = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, sign: <T>(body: T) => signRecord(body, trust, key) };
}

export async function migratePublishing(db: D1Database) {
  await migratePublishingDb(db);
}

async function migrate(registrar: D1Database, communities: D1Database) {
  return migrateCentral(registrar, communities);
}

// Real hosted preparation, installation proof, registration and settlement.
// The HTTPS installation and private verifier observation are local fixtures.
export async function setup(f: Awaited<ReturnType<typeof hostedFixture>>, registrar: D1Database,
  communities: D1Database, primary: ReturnType<typeof issuer>) {
  const schemaContext = await migrate(registrar, communities);
  const route = { origin: "https://site.community", binding: "HNS_LOCAL",
    endpoint: "https://verifier.invalid/check", serviceId: randomUUID() };
  const routes = primaryConfiguration({ ...primary.trust, routes: [route] });
  const peer = { ipv4: [93, ...randomBytes(3)].join("."), ipv6: null, spkiSha256: randomBytes(32).toString("hex") };
  const requestKey = randomBytes(32), answerKey = randomBytes(32);
  const verifier: SharedVerifier = {
    verifierId: "testnet-fixture",
    requestKey: requestKey.toString("hex"),
    answerKey: answerKey.toString("hex"),
    async exchange(init: RequestInit) {
      assert.equal(init.redirect, "manual");
      assert.equal(init.method, "POST");
      const tag = new Headers(init.headers).get("x-pirate-request")!;
      const bytes = init.body as Uint8Array;
      await verifyTag(new Uint8Array(requestKey), tag, bytes);
      const request = JSON.parse(new TextDecoder().decode(bytes));
      const reply = await f.runtime.readInstallation!(request.challenge);
      const readback = await reply.text();
      const observation = {
        requestHash: hashJson(request),
        verifierId: request.verifierId,
        observedAt: request.issuedAt,
        validUntil: request.validUntil,
        authority: request.mode === "hns-primary" ? "handshake-control-and-resolution" : "web2-dns",
        tlsVerified: true,
        peer,
      };
      const body = new TextEncoder().encode(canonical(observation) + "\n" + readback);
      return new Response(body, {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          age: "0",
          "x-pirate-answer": await authenticate(new Uint8Array(answerKey), body, tag),
        },
      });
    },
  };
  f.state.hostFingerprint = randomBytes(32).toString("hex");
  const handler = createRegistration({
    ...f.runtime, db: registrar, schemaContext,
    primary: { listed: () => false, installation: () => undefined,
      practice: () => undefined, sign: async body => primary.sign(body) },
    registrar: { ...f.runtime.registrar, assertCanSign: async () => f.state.clock + 600 },
    readInstallation: async () => assert.fail("shared enrollment must never read a site directly"),
  }, communities, routes, 1, verifier);
  const post = (path: string, body: unknown) => f.post(path, body, handler);
  async function enroll(hns: boolean) {
    const actor = hns ? f.accounts.stranger : f.accounts.controller;
    const { config, body } = await f.permissionless(hns ? { origin: route.origin, controller: actor.address,
      publisher: f.accounts.controller.address } : {});
    const profile = { schema: "pirate.recognition-profile/1" as const, namespace: hashText("catalog"),
      origin: "https://recognition.example", signer: lower(f.accounts.admin.address), providerBindingSha256: hashText("local") };
    const policy = { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH };
    config.policies = { admission: policy, moderationSigner: lower(f.accounts.funder.address),
      recognition: { ...profile, sha256: hashJson(profile) } };
    const bytes = new TextEncoder().encode(canonical(config));
    const { uri } = await preparePin(bytes, "application/json");
    f.pins.set(uri, bytes);
    const mode = hns ? { hostnameMode: "hns-primary" } : {};
    const prepared = await post("/prepare", { ...body, uri, ...mode });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const e = await loadEnrollment(registrar, prepared.body.enrollmentId as Hex);
    const auth = { enrollmentId: e.id, controllerSignature: await actor.signTypedData(enrollmentTypedData(e)) };
    const { communityId, installationId, publisher, controller, postsContract } = config;
    const ids = { communityId, installationId, enrollmentId: e.id };
    const installation = { ...ids, generation: 1, hostFingerprint: f.state.hostFingerprint,
      planId: "web2-" + e.id.slice(2), durableScope: "a".repeat(64), targetDigest: "d".repeat(64),
      releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex, releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex };
    const redeemed = await post("/redeem", { ...auth, ...mode, installationCommitment: {
      schema: "pirate.web2-installation-plan-commitment/1", ...installation,
      controllerSignature: await actor.signTypedData(installationPlanCommitmentTypedData(e.plan.profile, installation)),
    } });
    assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
    await f.mine();
    const status = await post("/status", auth);
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(!!status.body.primaryApproval, hns);
    const [op] = await allOperations(registrar, e.id);
    assert(op?.state === "consumed" && op.raw && op.tx_hash);
    const deployment = { schema: "pirate.community-deployment/2" as const, name: config.app.label,
      origin: config.app.origin, planId: e.id.slice(2), postingPeriod: "local", managedOrigin: origin,
      rpcUrl: f.proxyUrl + "/", ipfsGateways: [f.proxyUrl], directoryProfile: body.profile, posts: f.posts,
      freshness: { maxSafeBlockAgeSeconds: "600" } };
    const hostInstallationId = "host-" + randomUUID(), credential = randomBytes(32).toString("base64url");
    const custody = { keyReference: "publisher", generation: 1, installationId: hostInstallationId, publisher };
    const ownerWallet = lower(actor.address), now = Math.floor(Date.now() / 1000);
    const grant = { schema: "pirate.owner-publishing-grant/1" as const, sha256: "", communityId,
      communityOrigin: config.app.origin, ownerWallet, policy, destination: { chainId: 6343, postsContract, publisher },
      validFrom: now - 30, expiresAt: now + 1800,
      limits: { songs: hns ? 2 : 1, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" } };
    grant.sha256 = ownerGrantDigest(grant);
    const registration: ManagedPublishingRegistration = {
      schema: "pirate.managed-publishing-registration/1", issuerKeyId: "publishing",
      admissionReference: "local:" + randomUUID(), serviceOrigin: origin, grant, deployment,
      scope: { schema: "pirate.web2-owner-grant-scope/1", ...ids, hostInstallationId, chainId: 6343, postsContract,
        publisher, controller, policy, ownerWallet, origin: config.app.origin, deploymentDigest: hashJson(deployment) },
      configurationSha256: hashJson(config),
      registrationOriginal: { plan: planDocument(e.plan), rawTransaction: op.raw, transactionHash: op.tx_hash },
      custody: { ...custody, custodyBindingDigest: hashJson(custody) },
      credential: { generation: 1, keyReference: "admission", sha256: hashText(credential) },
      moderation: { budgetPeriod: "local", requestCap: 3 },
    };
    async function activateLearning() {
      const { directory, operatorPayments } = config;
      const deployed = await f.wallet.deployContract({ ...f.compiled.LearningResultsV5!,
        args: [directory, body.profile.directoryCodeHash, communityId] });
      const receipt = await f.local.waitForTransactionReceipt({ hash: deployed });
      assert(receipt.status === "success" && receipt.contractAddress);
      const learningRecords = lower(receipt.contractAddress);
      const bytes = new TextEncoder().encode(canonical({ ...config, configurationRevision: 2, learningRecords }));
      const pin = await preparePin(bytes, "application/json");
      f.pins.set(pin.uri, bytes);
      const hash = await f.wallet.writeContract({ account: actor, address: directory,
        abi: directoryV3Abi, functionName: "configure", args: [communityId, 1n, {
          controller, publisher, operatorPayments, learningRecords, sha256Digest: pin.sha256, uri: pin.uri,
        }] });
      assert.equal((await f.local.waitForTransactionReceipt({ hash })).status, "success");
      await f.mine();
      return { chainId: registration.scope.chainId, communityId, installationId, directory, learningRecords };
    }
    return { actor, config, credential, registration, activateLearning, settings: () => post("/settings", auth) };
  }
  return enroll;
}
