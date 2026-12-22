import { randomBytes } from "node:crypto";
import { keccak256, stringToHex, type Hex } from "viem";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { policyDocument, parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { danceSourceHash } from "../../packages/dance-chain/v2/wire.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";

export const a = (n: string) => ("0x" + n.repeat(40)) as Hex;
export const h = (n: string) => ("0x" + n.repeat(64)) as Hex;

/** An invented key, and a binding made as the operator's tooling must make it. */
export const recognitionKey = "invented-access-key-5f1c";
export const recognitionBinding = (change: object = {}) => ({
  schema: "pirate.managed-recognition-binding/1", namespace: h("2"), catalogOrigin: "https://api-v2.acrcloud.com",
  bucketId: "710001", projectId: "720002", identifyHost: "identify-eu-west-1.acrcloud.com",
  accessKeySha256: hashJson({ accessKey: recognitionKey }) as string, associationEvidenceSha256: h("4"), ...change });
export function recognitionProfileFor(binding: object, change: object = {}) {
  const profile = { schema: "pirate.recognition-profile/1", namespace: h("2"), origin: "https://recognition.example",
    signer: a("7"), providerBindingSha256: hashJson(binding), ...change };
  return { ...profile, sha256: hashJson(profile) };
}

/** The operator's public services file. Every address and service is invented. */
export async function hostServicesFixture(communityId: Hex, features: string[]) {
  const fixture = await renewalFixture(randomBytes(32).toString("base64url"), { publisher: a("1") });
  const now = fixture.clock.now;
  const { body } = fixture.installed(fixture.config("offline-setup", now - 30, now + 3600));
  const policy = policyDocument(parsePolicyDocument(body.publisherPolicy));
  const domain = { chainId: 6343n, verifier: a("c"), communityId };
  const pin = { directory: a("b"), directoryRuntimeHash: hashText("directory"), learningRecords: a("d"),
    learningRecordsRuntimeHash: hashText("learning"), posts: a("e"), postsRuntimeHash: hashText("posts"),
    executionRule: keccak256(stringToHex("directory-current-publisher/1")), deploymentBlock: 10n, runtimeCodeHash: hashText("dance") };
  const publicity = "The recording stays private.";
  return {
    schema: "pirate.web2-host-services/1", communityId, chainRpcUrl: "https://rpc.example/rpc",
    signing: { origin: "https://sign.example", closureSha256: "5".repeat(64) }, managedInputsTrust: fixture.host.trust,
    enrollment: { notice: "offline", policy },
    deployment: { freshness: { maxSafeBlockAgeSeconds: String(policy.maxSafeBlockAgeSeconds) },
      ipfsGateways: ["https://one.example", "https://two.example"], managedOrigin: "https://managed.example",
      postingPeriod: "open", posts: { address: a("e"), runtimeCodeHash: hashText("posts"), deploymentBlock: "10" } },
    signingKeyId: "feed", moderationSigner: a("6"), recognition: recognitionProfileFor(recognitionBinding()),
    controller: a("8"), funding: { publisherMinimumWei: "1000" }, publishingWindow: { validFrom: now - 60, expiresAt: now + 315360000 },
    ...(features.some(f => f === "study" || f === "karaoke") ? { learning: { contract: a("d"), paymentToken: a("1"),
      speechAdmission: { keyGeneration: "gen-1", dailyUnits: 50, websiteStudyReservedUnits: 10, telegramTrialUnits: 0,
        perAccountDailyUnits: 5 } } } : {}),
    ...(features.includes("dance") ? { dance: {
      source: { schema: "pirate.dance-canonical-source/2", domain: { ...domain, chainId: "6343" }, pin: { ...pin, deploymentBlock: "10" },
        sourceHash: danceSourceHash(domain, pin), capturePolicy: a("f"), capturePolicyRuntimeHash: hashText("capture") },
      captureTtlMs: 600_000, rulesDocument: "rules", rubricText: "Stay on rhythm.",
      consent: { version: "private-review-v2", text: "Your dance is judged. " + publicity, publicityText: publicity, admission: "admitted" },
      ownerWindow: { validFromSeconds: now - 60, expiresAtSeconds: now + 315360000 } } } : {}),
    ...(features.includes("live") ? { live: { hostWallet: a("9"), swarmNodeUrl: "https://writer.example",
      swarmGatewayUrl: "https://gateway.example", postageBatchId: "4".repeat(64) } } : {}),
    ...(features.includes("rewards") ? { rewards: { token: a("1"), decimals: 18, operatorWallet: a("2"), payoutWallet: a("3"),
      veryAppId: "fixture-only", rpcUrl: "https://reward-rpc.example/rpc",
      group: { numerator: "1", denominator: "2", prizeAtomic: "1000", delayMs: 3_600_000, sealMarginMs: 600_000 } } } : {}),
  };
}
