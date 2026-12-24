// Test-first E2E subprocess suite for harness/managed-registration-cli.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { keccak256, serializeTransaction, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readPrivateJSON, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "../packages/community/web2-private-practice-activation.ts";
import {
  authenticatedManagedRegistration,
  selectionFor,
  type ManagedPublishingRegistration,
} from "../packages/release/managed-publishing-admission.ts";
import { ownerGrantDigest, requireOwnerGrantTime } from "../packages/release/owner-grant.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(import.meta.dirname, "..");
const CLI_PATH = join(REPO_ROOT, "harness/managed-registration-cli.ts");

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runRegistrationCli(args: readonly string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function writePrivateFile(filePath: string, data: string | Buffer): Promise<void> {
  await writeFile(filePath, data, { mode: 0o600 });
  await chmod(filePath, 0o600);
}

function makeEphemeralEd25519(keyId: string): { trust: TrustAnchor; pkcs8Der: Buffer } {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const pkcs8Der = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return { trust: { keyId, spki }, pkcs8Der };
}

function makeBaseDeployment(rpcUrl = "https://carrot.megaeth.com/rpc"): Web2CommunityDeploymentProfile {
  const communityKey = hashText("k2-managed-registration-community-key-1");
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = hashText("k2-managed-registration-installation-id-1");
  return {
    schema: "pirate.community-deployment/2",
    origin: "https://community.managed-test.invalid",
    name: "K2 Managed Registration Test",
    planId: "a".repeat(64),
    postingPeriod: "2026-12",
    rpcUrl,
    ipfsGateways: ["https://ipfs.managed-test.invalid"],
    managedOrigin: "https://publish.managed-test.invalid",
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x1000000000000000000000000000000000000001",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      deploymentBlock: "12345",
      communityId,
      communityKey,
      installationId,
    },
    posts: {
      address: "0x2000000000000000000000000000000000000002",
      runtimeCodeHash: hashText("k2-managed-registration-posts-code-1"),
      deploymentBlock: "12346",
    },
    freshness: {
      maxSafeBlockAgeSeconds: "300",
    },
  };
}

function makeBaseInput(overrides?: {
  rpcUrl?: string;
  publisher?: Address;
  validFrom?: number;
  omitValidFrom?: boolean;
  provisioningNowSeconds?: number;
  clockBackdateSeconds?: number;
  expiresAt?: number;
  songs?: number;
  pinBytes?: string;
  postFeeWei?: string;
  requestCap?: number;
  rawTransaction?: Hex;
  transactionHash?: Hex;
  custodyBindingDigest?: Hex;
  deploymentDigest?: Hex;
  deploymentMutate?: (d: Web2CommunityDeploymentProfile) => void;
}) {
  const deployment = makeBaseDeployment(overrides?.rpcUrl);
  const computedDeploymentDigest = hashJson(deployment);
  if (overrides?.deploymentMutate) {
    overrides.deploymentMutate(deployment);
  }
  const publisher: Address = overrides?.publisher ?? "0x5000000000000000000000000000000000000005";
  const rawTransaction: Hex =
    overrides?.rawTransaction ??
    serializeTransaction({
      type: "eip1559",
      chainId: 6343,
      nonce: 0,
      gas: 21_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      to: "0x1000000000000000000000000000000000000001",
      value: 0n,
      data: "0x",
    });
  const transactionHash: Hex = overrides?.transactionHash ?? keccak256(rawTransaction);
  const validFrom = overrides?.validFrom ?? Math.floor(Date.now() / 1000) - 300;

  return {
    schema: "pirate.managed-registration-input/1" as const,
    admissionReference: "k2-test:admission/2026-12-15/001",
    deployment,
    scope: {
      enrollmentId: hashText("k2-managed-registration-enrollment-1"),
      hostInstallationId: "host-k2-test-install-001",
      controller: "0x3000000000000000000000000000000000000003" as Address,
      ownerWallet: "0x4000000000000000000000000000000000000004" as Address,
      policy: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      publisher,
      ...(overrides?.deploymentDigest !== undefined
        ? { deploymentDigest: overrides.deploymentDigest }
        : overrides?.deploymentMutate
          ? { deploymentDigest: computedDeploymentDigest }
          : {}),
    },
    grant: {
      ...(overrides?.omitValidFrom ? {} : { validFrom }),
      ...(overrides?.provisioningNowSeconds !== undefined
        ? { provisioningNowSeconds: overrides.provisioningNowSeconds }
        : {}),
      ...(overrides?.clockBackdateSeconds !== undefined
        ? { clockBackdateSeconds: overrides.clockBackdateSeconds }
        : {}),
      ...(overrides?.expiresAt !== undefined ? { expiresAt: overrides.expiresAt } : {}),
      limits: {
        // The largest limits that may be signed, as the guide shows them.
        songs: overrides?.songs ?? 10_000_000,
        pinAdds: 30_000_000,
        pinBytes: overrides?.pinBytes ?? "219902325555200",
        recognitionRequests: 20_000_000,
        postFeeWei: overrides?.postFeeWei ?? "10000000000000000000",
      },
    },
    configurationSha256: hashText("k2-managed-registration-config-1"),
    registrationOriginal: {
      plan: { step: "k2-test-registration-plan", revision: 1 },
      rawTransaction,
      transactionHash,
    },
    custody: {
      keyReference: "kms/k2-test-publisher-key-1",
      generation: 1,
      ...(overrides?.custodyBindingDigest !== undefined
        ? { custodyBindingDigest: overrides.custodyBindingDigest }
        : {}),
    },
    credential: {
      keyReference: "vault/k2-test-agent-credential-1",
      generation: 1,
      sha256: hashText("k2-test-agent-credential-material-0001"),
    },
    moderation: {
      budgetPeriod: "2026-12",
      requestCap: overrides?.requestCap ?? 25,
    },
  };
}

function assertRedactedFailure(result: CliResult, expectedCode: string, forbiddenSubstrings: readonly string[]) {
  assert.equal(result.code, 1, `expected exit code 1, got ${result.code}; stdout=${result.stdout}`);
  assert.equal(result.stdout, "", "failed CLI must not print stdout");
  const parsed = JSON.parse(result.stderr) as { ok: boolean; error: string };
  assert.deepEqual(parsed, { ok: false, error: expectedCode });
  for (const forbidden of forbiddenSubstrings) {
    assert.equal(result.stderr.includes(forbidden), false, `stderr leaked forbidden substring`);
  }
}

async function createWorkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pirate-k2-reg-cli-"));
  await chmod(dir, 0o700);
  return realpath(dir);
}

test("generate and verify signed registration with Approval 3 ten-year default window", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-01");
    const inputPath = join(workDir, "input.json");
    const trustPath = join(workDir, "trust.json");
    const keyPath = join(workDir, "custody-key.der");
    const outDir = join(workDir, "out");
    await mkdir(outDir, { mode: 0o700 });
    await chmod(outDir, 0o700);
    const outPath = join(outDir, "registration-01.json");

    const validFrom = Math.floor(Date.now() / 1000) - 300;
    const input = makeBaseInput({ validFrom });
    await writePrivateFile(inputPath, JSON.stringify(input));
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(keyPath, pkcs8Der);

    const gen = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      outPath,
    ]);
    assert.equal(gen.code, 0, gen.stderr);
    assert.equal(gen.stderr, "");

    const genSummary = JSON.parse(gen.stdout) as Record<string, unknown>;
    assert.equal(genSummary.ok, true);
    assert.equal(genSummary.command, "generate");
    assert.equal(genSummary.schema, "pirate.managed-publishing-registration/1");
    assert.equal(genSummary.issuerKeyId, trust.keyId);
    assert.equal(genSummary.admissionReference, input.admissionReference);
    assert.equal(genSummary.validFrom, validFrom);
    assert.equal(genSummary.expiresAt, validFrom + TEN_YEAR_OWNER_WINDOW_SECONDS);
    assert.equal(genSummary.validFromUtc, expectedUtc(validFrom));
    assert.equal(genSummary.expiresAtUtc, expectedUtc(validFrom + TEN_YEAR_OWNER_WINDOW_SECONDS));
    assert.equal(genSummary.windowSeconds, TEN_YEAR_OWNER_WINDOW_SECONDS);
    assert.equal(gen.stdout.includes(workDir), false);
    assert.equal(gen.stdout.includes(pkcs8Der.toString("base64")), false);

    const outStat = await lstat(outPath);
    assert.equal(outStat.isFile(), true);
    assert.equal(outStat.isSymbolicLink(), false);
    assert.equal(outStat.mode & 0o777, 0o600);

    const record = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(outPath);
    const authenticated = authenticatedManagedRegistration(record, trust);
    const selection = selectionFor(authenticated);

    assert.equal(authenticated.grant.expiresAt - authenticated.grant.validFrom, TEN_YEAR_OWNER_WINDOW_SECONDS);
    assert.equal(authenticated.grant.sha256, ownerGrantDigest(authenticated.grant));
    assert.equal(authenticated.scope.deploymentDigest, hashJson(authenticated.deployment));
    assert.equal(genSummary.deploymentDigest, authenticated.scope.deploymentDigest);
    assert.equal(genSummary.custodyBindingDigest, authenticated.custody.custodyBindingDigest);
    assert.equal(genSummary.ownerGrantDigest, authenticated.grant.sha256);
    assert.equal(genSummary.selectionDigest, selection.selectionDigest);
    assert.equal(genSummary.recordDigest, hashJson(record));

    const ver = await runRegistrationCli(["verify", "--record", outPath, "--trust", trustPath]);
    assert.equal(ver.code, 0, ver.stderr);
    assert.equal(ver.stderr, "");
    const verSummary = JSON.parse(ver.stdout) as Record<string, unknown>;
    assert.deepEqual(verSummary, { ...genSummary, command: "verify" });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("generate rejects public_fixture_key_forbidden on non-local RPC and cap exceedance", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-02");
    const trustPath = join(workDir, "trust.json");
    const keyPath = join(workDir, "custody-key.der");
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(keyPath, pkcs8Der);

    const publicFixturePublisher = privateKeyToAccount(`0x${"11".repeat(32)}` as Hex).address.toLowerCase() as Address;
    const cases: Array<{ name: string; input: ReturnType<typeof makeBaseInput>; expected: string }> = [
      {
        name: "public-fixture-nonlocal",
        input: makeBaseInput({ rpcUrl: "https://carrot.megaeth.com/rpc", publisher: publicFixturePublisher }),
        expected: "public_fixture_key_forbidden",
      },
      {
        name: "request-cap-exceeded",
        input: makeBaseInput({ requestCap: 101 }),
        expected: "invalid_integer",
      },
      {
        name: "songs-cap-exceeded",
        input: makeBaseInput({ songs: 10_000_001 }),
        expected: "invalid_integer",
      },
      {
        name: "pin-bytes-exceeded",
        input: makeBaseInput({ pinBytes: String(200n * 1024n ** 4n + 1n) }),
        expected: "owner_grant_exceeds_test_bounds",
      },
      {
        name: "post-fee-exceeded",
        input: makeBaseInput({ postFeeWei: "10000000000000000001" }),
        expected: "owner_grant_exceeds_test_bounds",
      },
    ];

    for (const c of cases) {
      const inputPath = join(workDir, `${c.name}-input.json`);
      const outPath = join(workDir, `${c.name}-out.json`);
      await writePrivateFile(inputPath, JSON.stringify(c.input));
      const res = await runRegistrationCli([
        "generate",
        "--input",
        inputPath,
        "--trust",
        trustPath,
        "--key",
        keyPath,
        "--output",
        outPath,
      ]);
      assertRedactedFailure(res, c.expected, [workDir, keyPath, inputPath]);
      await assert.rejects(lstat(outPath), { code: "ENOENT" });
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("generate rejects tampered rawTransaction, custodyBindingDigest, deployment, and wrong signer key", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-03");
    const wrong = makeEphemeralEd25519("k2-custody-ed25519-wrong");
    const trustPath = join(workDir, "trust.json");
    const keyPath = join(workDir, "custody-key.der");
    const wrongKeyPath = join(workDir, "wrong-key.der");
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(keyPath, pkcs8Der);
    await writePrivateFile(wrongKeyPath, wrong.pkcs8Der);

    const base = makeBaseInput();
    const tamperedRawTx = `${base.registrationOriginal.rawTransaction.slice(0, -2)}ff` as Hex;

    const cases: Array<{
      name: string;
      input: ReturnType<typeof makeBaseInput>;
      signerPath: string;
      expected: string;
    }> = [
      {
        name: "tampered-raw-tx",
        input: makeBaseInput({
          rawTransaction: tamperedRawTx,
          transactionHash: base.registrationOriginal.transactionHash,
        }),
        signerPath: keyPath,
        expected: "managed_registration_original_invalid",
      },
      {
        name: "tampered-custody-digest",
        input: makeBaseInput({ custodyBindingDigest: hashText("tampered-custody-binding") }),
        signerPath: keyPath,
        expected: "managed_custody_unavailable",
      },
      {
        name: "tampered-deployment",
        input: makeBaseInput({
          deploymentMutate: (d) => {
            d.name = "Tampered Deployment Name";
          },
        }),
        signerPath: keyPath,
        expected: "managed_deployment_changed",
      },
      {
        name: "wrong-signer-key",
        input: makeBaseInput(),
        signerPath: wrongKeyPath,
        expected: "record_signature_invalid",
      },
    ];

    for (const c of cases) {
      const inputPath = join(workDir, `${c.name}-input.json`);
      const outPath = join(workDir, `${c.name}-out.json`);
      await writePrivateFile(inputPath, JSON.stringify(c.input));
      const res = await runRegistrationCli([
        "generate",
        "--input",
        inputPath,
        "--trust",
        trustPath,
        "--key",
        c.signerPath,
        "--output",
        outPath,
      ]);
      assertRedactedFailure(res, c.expected, [workDir, c.signerPath, inputPath]);
      await assert.rejects(lstat(outPath), { code: "ENOENT" });
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("generate enforces O_EXCL EEXIST and rejects symlinks on inputs, key, and output", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-04");
    const inputPath = join(workDir, "input.json");
    const trustPath = join(workDir, "trust.json");
    const keyPath = join(workDir, "custody-key.der");
    const outPath = join(workDir, "registration-once.json");

    await writePrivateFile(inputPath, JSON.stringify(makeBaseInput()));
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(keyPath, pkcs8Der);

    const first = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      outPath,
    ]);
    assert.equal(first.code, 0, first.stderr);
    const originalStat = await lstat(outPath);
    const originalBytes = await readFile(outPath, "utf8");

    const second = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      outPath,
    ]);
    assertRedactedFailure(second, "eexist", [workDir, outPath]);
    assert.equal((await lstat(outPath)).ino, originalStat.ino);
    assert.equal(await readFile(outPath, "utf8"), originalBytes);

    const symlinkInput = join(workDir, "input-link.json");
    await symlink(inputPath, symlinkInput);
    const resInputLink = await runRegistrationCli([
      "generate",
      "--input",
      symlinkInput,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      join(workDir, "from-link-input.json"),
    ]);
    assertRedactedFailure(resInputLink, "backend_file_not_canonical", [workDir, symlinkInput]);

    const symlinkKey = join(workDir, "key-link.der");
    await symlink(keyPath, symlinkKey);
    const resKeyLink = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      symlinkKey,
      "--output",
      join(workDir, "from-link-key.json"),
    ]);
    assertRedactedFailure(resKeyLink, "backend_file_not_canonical", [workDir, symlinkKey]);

    const symlinkOutTarget = join(workDir, "target-out.json");
    const symlinkOut = join(workDir, "out-link.json");
    await symlink(symlinkOutTarget, symlinkOut);
    const resOutLink = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      symlinkOut,
    ]);
    assertRedactedFailure(resOutLink, "eexist", [workDir, symlinkOut]);
    await assert.rejects(lstat(symlinkOutTarget), { code: "ENOENT" });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("verify rejects tampered signed registration and mismatched trust anchor", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-05");
    const other = makeEphemeralEd25519("k2-custody-ed25519-other");
    const inputPath = join(workDir, "input.json");
    const trustPath = join(workDir, "trust.json");
    const otherTrustPath = join(workDir, "other-trust.json");
    const keyPath = join(workDir, "custody-key.der");
    const outPath = join(workDir, "registration-valid.json");
    const tamperedPath = join(workDir, "registration-tampered.json");

    await writePrivateFile(inputPath, JSON.stringify(makeBaseInput()));
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(otherTrustPath, JSON.stringify(other.trust));
    await writePrivateFile(keyPath, pkcs8Der);

    const gen = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      outPath,
    ]);
    assert.equal(gen.code, 0, gen.stderr);

    const record = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(outPath);
    const tampered = structuredClone(record);
    tampered.body.moderation.requestCap = 26;
    await writePrivateFile(tamperedPath, JSON.stringify(tampered));

    const verTampered = await runRegistrationCli([
      "verify",
      "--record",
      tamperedPath,
      "--trust",
      trustPath,
    ]);
    assertRedactedFailure(verTampered, "record_signature_invalid", [workDir, tamperedPath]);

    const verWrongTrust = await runRegistrationCli([
      "verify",
      "--record",
      outPath,
      "--trust",
      otherTrustPath,
    ]);
    assertRedactedFailure(verWrongTrust, "record_issuer_mismatch", [workDir, otherTrustPath]);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

function expectedUtc(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

test("generate backdates validFrom for clock drift, enforces exclusive expiresAt and UTC summary parity", async () => {
  const workDir = await createWorkDir();
  try {
    const { trust, pkcs8Der } = makeEphemeralEd25519("k2-custody-ed25519-06");
    const trustPath = join(workDir, "trust.json");
    const keyPath = join(workDir, "custody-key.der");
    await writePrivateFile(trustPath, JSON.stringify(trust));
    await writePrivateFile(keyPath, pkcs8Der);

    const provisioningNowSeconds = 1_797_379_200; // 2026-12-16 00:00:00 UTC
    const expectedValidFrom = provisioningNowSeconds - 300; // 2026-12-15 23:55:00 UTC
    const expectedExpiresAt = expectedValidFrom + TEN_YEAR_OWNER_WINDOW_SECONDS;

    const inputPath = join(workDir, "backdate-input.json");
    const outPath = join(workDir, "backdate-registration.json");
    await writePrivateFile(
      inputPath,
      JSON.stringify(makeBaseInput({ omitValidFrom: true, provisioningNowSeconds })),
    );

    const gen = await runRegistrationCli([
      "generate",
      "--input",
      inputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      outPath,
    ]);
    assert.equal(gen.code, 0, gen.stderr);
    const genSummary = JSON.parse(gen.stdout) as Record<string, unknown>;
    assert.equal(genSummary.validFrom, expectedValidFrom);
    assert.equal(genSummary.expiresAt, expectedExpiresAt);
    assert.equal(genSummary.windowSeconds, TEN_YEAR_OWNER_WINDOW_SECONDS);
    assert.equal(genSummary.validFromUtc, "2026-12-15 23:55:00 UTC");
    assert.equal(genSummary.expiresAtUtc, expectedUtc(expectedExpiresAt));
    assert.match(String(genSummary.validFromUtc), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    assert.match(String(genSummary.expiresAtUtc), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);

    const record = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(outPath);
    const authenticated = authenticatedManagedRegistration(record, trust);
    const grant = authenticated.grant;

    // Valid at validFrom, at provisioningNowSeconds, at -120s drift, and at expiresAt - 1.
    requireOwnerGrantTime(grant, expectedValidFrom);
    requireOwnerGrantTime(grant, provisioningNowSeconds);
    requireOwnerGrantTime(grant, provisioningNowSeconds - 120);
    requireOwnerGrantTime(grant, expectedExpiresAt - 1);

    // Invalid before validFrom and at exclusive expiresAt.
    assert.throws(() => requireOwnerGrantTime(grant, expectedValidFrom - 1), /owner_grant_outside_window/);
    assert.throws(() => requireOwnerGrantTime(grant, expectedExpiresAt), /owner_grant_outside_window/);

    // Verify subcommand preserves identical UTC summary parity.
    const ver = await runRegistrationCli(["verify", "--record", outPath, "--trust", trustPath]);
    assert.equal(ver.code, 0, ver.stderr);
    const verSummary = JSON.parse(ver.stdout) as Record<string, unknown>;
    assert.equal(verSummary.validFromUtc, genSummary.validFromUtc);
    assert.equal(verSummary.expiresAtUtc, genSummary.expiresAtUtc);
    assert.deepEqual(verSummary, { ...genSummary, command: "verify" });

    // Explicit validFrom <= provisioningNowSeconds succeeds.
    const explicitInputPath = join(workDir, "explicit-valid-from.json");
    const explicitOutPath = join(workDir, "explicit-registration.json");
    await writePrivateFile(
      explicitInputPath,
      JSON.stringify(
        makeBaseInput({
          validFrom: provisioningNowSeconds - 120,
          provisioningNowSeconds,
        }),
      ),
    );
    const explicitGen = await runRegistrationCli([
      "generate",
      "--input",
      explicitInputPath,
      "--trust",
      trustPath,
      "--key",
      keyPath,
      "--output",
      explicitOutPath,
    ]);
    assert.equal(explicitGen.code, 0, explicitGen.stderr);
    const explicitSummary = JSON.parse(explicitGen.stdout) as Record<string, unknown>;
    assert.equal(explicitSummary.validFrom, provisioningNowSeconds - 120);
    assert.equal(explicitSummary.validFromUtc, expectedUtc(provisioningNowSeconds - 120));

    // Fail-closed controls: future validFrom, out-of-range backdate, and conflicting inputs.
    const invalidCases: Array<{
      name: string;
      input: ReturnType<typeof makeBaseInput>;
      expected: string;
    }> = [
      {
        name: "future-valid-from",
        input: makeBaseInput({ validFrom: provisioningNowSeconds + 1, provisioningNowSeconds }),
        expected: "owner_grant_future_valid_from",
      },
      {
        name: "future-valid-from-actual-clock",
        input: makeBaseInput({ validFrom: Math.floor(Date.now() / 1000) + 3600 }),
        expected: "owner_grant_future_valid_from",
      },
      {
        name: "backdate-negative",
        input: makeBaseInput({ omitValidFrom: true, provisioningNowSeconds, clockBackdateSeconds: -1 }),
        expected: "invalid_integer",
      },
      {
        name: "backdate-exceeds-max",
        input: makeBaseInput({ omitValidFrom: true, provisioningNowSeconds, clockBackdateSeconds: 3601 }),
        expected: "invalid_integer",
      },
      {
        name: "valid-from-and-backdate-conflict",
        input: makeBaseInput({ validFrom: provisioningNowSeconds - 60, provisioningNowSeconds, clockBackdateSeconds: 60 }),
        expected: "owner_grant_backdate_conflict",
      },
      {
        name: "missing-valid-from-and-provisioning-now",
        input: makeBaseInput({ omitValidFrom: true }),
        expected: "owner_grant_valid_from_required",
      },
    ];

    for (const c of invalidCases) {
      const badInputPath = join(workDir, `${c.name}.json`);
      const badOutPath = join(workDir, `${c.name}-out.json`);
      await writePrivateFile(badInputPath, JSON.stringify(c.input));
      const res = await runRegistrationCli([
        "generate",
        "--input",
        badInputPath,
        "--trust",
        trustPath,
        "--key",
        keyPath,
        "--output",
        badOutPath,
      ]);
      assertRedactedFailure(res, c.expected, [workDir, badInputPath, keyPath]);
      await assert.rejects(lstat(badOutPath), { code: "ENOENT" });
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
