// Disposable keys and one synthetic community for the launch signing tests.
// syntheticCommunity comes from test/recognition-signing.test.ts at 2c35b6bb,
// which does not export it. Every value is a fixture value.
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { bindWeb2RegistrationTransaction, prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import type { SharedRecognitionConfiguration } from "../../services/shared-recognition-configuration.ts";
import { a, web2DirectoryFixture } from "./web2-directory.ts";

export const root = join(import.meta.dirname, "../..");

export interface Finished { code: number | null; signal: string | null; stdout: string; stderr: string }

export function finished(file: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<Finished>((resolve) => {
    execFile(file, [...args], { cwd: root, env: {}, timeout: 60_000, ...options }, (error, stdout, stderr) => resolve({
      code: error ? typeof error.code === "number" ? error.code : null : 0, signal: error?.signal ?? null, stdout, stderr,
    }));
  });
}

export async function privateFiles(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "launch-signing-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    path: (name: string) => join(directory, name),
    async save(name: string, value: unknown) {
      const path = join(directory, name);
      await writeFile(path, value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600, flag: "wx" });
      return path;
    },
  };
}

export function disposableIssuer(keyId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    trust: { keyId, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    der: privateKey.export({ type: "pkcs8", format: "der" }),
  };
}

export async function syntheticCommunity() {
  const admission = { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH };
  const namespace = hashText("synthetic recognition namespace");
  // The schema accepts only the two provider addresses. Nothing here contacts them.
  const binding: SharedRecognitionConfiguration["binding"] = {
    schema: "pirate.managed-recognition-binding/1", namespace, catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "2", projectId: "1", identifyHost: "identify.synthetic.invalid",
    accessKeySha256: hashText("synthetic access key"), associationEvidenceSha256: hashText("synthetic association"),
  };
  const unhashed = { schema: "pirate.recognition-profile/1" as const, namespace,
    origin: "https://recognition.synthetic.invalid", signer: a("7"), providerBindingSha256: hashJson(binding) };
  const profile = { ...unhashed, sha256: hashJson(unhashed) };

  const f = await web2DirectoryFixture(1, "", { admission, moderationSigner: a("6"), recognition: profile },
    { chainId: 6343, controller: a("4") });
  const registrar = privateKeyToAccount(generatePrivateKey()), registrarAddress = registrar.address.toLowerCase() as Hex;
  const plan = prepareWeb2Registration(f.profile, f.config, f.records[0]!.pin.uri, registrarAddress, 1n);
  const limits = { nonce: 0, gas: 3_000_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const rawTransaction = await registrar.signTransaction({
    type: "eip1559", chainId: 6343, to: f.profile.directory, data: plan.data, value: 0n, ...limits });
  const original = await bindWeb2RegistrationTransaction(plan, rawTransaction, limits);

  const registrationInput = {
    schema: "pirate.managed-registration-input/1",
    admissionReference: "synthetic:admission/1",
    deployment: {
      schema: "pirate.community-deployment/2", origin: f.config.app.origin, name: f.config.app.label,
      planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
      ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
      directoryProfile: web2ProfileDocument(f.profile),
      posts: { address: f.config.postsContract, runtimeCodeHash: hashText("synthetic posts code"), deploymentBlock: "50" },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    },
    scope: { enrollmentId: hashText("synthetic enrollment"), hostInstallationId: "synthetic-host",
      controller: f.config.controller, ownerWallet: a("8"), policy: admission, publisher: f.config.publisher },
    grant: { validFrom: Math.floor(Date.now() / 1000) - 300,
      limits: { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" } },
    configurationSha256: hashJson(plan.config),
    registrationOriginal: { plan: planDocument(plan), rawTransaction, transactionHash: original.transactionHash },
    custody: { keyReference: "synthetic-publisher", generation: 1 },
    credential: { keyReference: "synthetic-credential", generation: 1, sha256: hashText("synthetic credential") },
    moderation: { budgetPeriod: "synthetic", requestCap: 8 },
  };
  const recognitionBody = (registration: unknown) => ({
    schema: "pirate.shared-recognition-service/1", profile, binding,
    journal: { epoch: hashText("synthetic epoch"), restoreAnchorSha256: hashText("synthetic restore anchor") },
    quotas: { service: 16, community: 8 }, communities: [registration],
  });
  return { communityId: f.config.communityId, bindingDigest: hashJson(binding), registrationInput, recognitionBody };
}
