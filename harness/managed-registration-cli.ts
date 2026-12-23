import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Address, Hex } from "viem";
import { createJSON, privateDirectory, privateFile } from "../deploy/linux/backend-state.ts";
import {
  readPrivateJSON,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import { CommunityError, exact, hashJson, insist, integer, object, text } from "../packages/community/common.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "../packages/community/web2-private-practice-activation.ts";
import {
  authenticatedManagedRegistration,
  managedDigest,
  managedGrantScope,
  managedPublishingConfiguration,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
  type OwnerEarlySupersessionPermit,
} from "../packages/release/owner-grant.ts";
import {
  isWeb2Deployment,
  validateCommunityDeploymentProfile,
  type Web2CommunityDeploymentProfile,
} from "../services/community-deployment-profile.ts";

const MAX_SIGNER_KEY_BYTES = 4096;
const DEFAULT_CLOCK_BACKDATE_SECONDS = 300;
const MAX_CLOCK_BACKDATE_SECONDS = 3600;
const SAFE_ERROR_CODE_RE = /^[a-z][a-z0-9_]{1,79}$/;

function formatUtcSeconds(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export interface ManagedRegistrationSummary {
  readonly ok: true;
  readonly command: "generate" | "verify";
  readonly schema: "pirate.managed-publishing-registration/1";
  readonly issuerKeyId: string;
  readonly admissionReference: string;
  readonly serviceOrigin: string;
  readonly communityId: Hex;
  readonly enrollmentId: Hex;
  readonly deploymentDigest: Hex;
  readonly custodyBindingDigest: Hex;
  readonly ownerGrantDigest: Hex;
  readonly selectionDigest: Hex;
  readonly recordDigest: Hex;
  readonly validFrom: number;
  readonly expiresAt: number;
  readonly validFromUtc: string;
  readonly expiresAtUtc: string;
  readonly validFromIso: string;
  readonly expiresAtIso: string;
  readonly windowSeconds: number;
}

export interface ManagedConfigurationVerifySummary {
  readonly ok: true;
  readonly command: "verify";
  readonly schema: "pirate.managed-publishing-service/1";
  readonly origin: string;
  readonly registrationCount: number;
  readonly registrations: readonly ManagedRegistrationSummary[];
}

export function redactErrorCode(error: unknown): string {
  if (error instanceof CommunityError && SAFE_ERROR_CODE_RE.test(error.code)) return error.code;
  if (error && typeof error === "object") {
    const err = error as { code?: unknown; message?: unknown; name?: unknown };
    if (err.code === "ERR_ASSERTION" && typeof err.message === "string") {
      const code = err.message.split(/\r?\n/, 1)[0]?.trim();
      if (code && SAFE_ERROR_CODE_RE.test(code)) return code;
    }
    if (typeof err.code === "string") {
      if (err.code === "EEXIST") return "eexist";
      if (err.code === "ELOOP") return "symlink_forbidden";
      if (err.code === "ENOENT") return "file_not_found";
      if (err.code === "EACCES" || err.code === "EPERM") return "permission_denied";
      if (err.code === "ENOTDIR" || err.code === "EISDIR") return "invalid_file_type";
      if (err.code.startsWith("ERR_PARSE_ARGS")) return "invalid_cli_arguments";
      if (err.code.startsWith("ERR_OSSL") || err.code.startsWith("ERR_CRYPTO")) return "invalid_key_material";
    }
    if (err.name === "SyntaxError") return "invalid_json";
  }
  return "registration_cli_failed";
}

function requirePathOption(value: string | undefined, code: string): string {
  insist(typeof value === "string" && value.length > 0 && value.length <= 4096, code, 400);
  return resolve(value);
}

function parseTrustAnchor(raw: unknown): TrustAnchor {
  const row = object(raw);
  exact(row, ["keyId", "spki"]);
  return { keyId: text(row.keyId, 200), spki: text(row.spki, 8192) };
}

async function withSigningKey<T>(keyPath: string, action: (keyBytes: Uint8Array) => T): Promise<T> {
  const handle = await privateFile(keyPath, MAX_SIGNER_KEY_BYTES);
  let keyBytes: Buffer | undefined;
  try {
    keyBytes = await handle.readFile();
    insist(keyBytes.byteLength > 0 && keyBytes.byteLength <= MAX_SIGNER_KEY_BYTES, "registration_key_size_invalid", 400);
    return action(keyBytes);
  } finally {
    if (keyBytes) keyBytes.fill(0);
    await handle.close();
  }
}

function summarizeRegistration(
  command: "generate" | "verify",
  record: SignedRecord<ManagedPublishingRegistration>,
  verified: ManagedPublishingRegistration,
): ManagedRegistrationSummary {
  const selection = selectionFor(verified);
  return {
    ok: true,
    command,
    schema: verified.schema,
    issuerKeyId: verified.issuerKeyId,
    admissionReference: verified.admissionReference,
    serviceOrigin: verified.serviceOrigin,
    communityId: verified.scope.communityId,
    enrollmentId: verified.scope.enrollmentId,
    deploymentDigest: verified.scope.deploymentDigest,
    custodyBindingDigest: verified.custody.custodyBindingDigest,
    ownerGrantDigest: verified.grant.sha256 as Hex,
    selectionDigest: selection.selectionDigest,
    recordDigest: hashJson(record),
    validFrom: verified.grant.validFrom,
    expiresAt: verified.grant.expiresAt,
    validFromUtc: formatUtcSeconds(verified.grant.validFrom),
    expiresAtUtc: formatUtcSeconds(verified.grant.expiresAt),
    validFromIso: new Date(verified.grant.validFrom * 1000).toISOString(),
    expiresAtIso: new Date(verified.grant.expiresAt * 1000).toISOString(),
    windowSeconds: verified.grant.expiresAt - verified.grant.validFrom,
  };
}

export function buildRegistrationFromInput(rawInput: unknown, trust: TrustAnchor): ManagedPublishingRegistration {
  const row = object(rawInput);
  exact(row, [
    "schema",
    "admissionReference",
    "deployment",
    "scope",
    "grant",
    "configurationSha256",
    "registrationOriginal",
    "custody",
    "credential",
    "moderation",
    ...(Object.hasOwn(row, "serviceOrigin") ? ["serviceOrigin"] : []),
  ]);
  insist(row.schema === "pirate.managed-registration-input/1", "registration_input_schema_invalid", 400);

  const parsedDeployment = validateCommunityDeploymentProfile(row.deployment);
  insist(isWeb2Deployment(parsedDeployment), "managed_deployment_changed", 409);
  const deployment: Web2CommunityDeploymentProfile = parsedDeployment;
  const deploymentDigest = hashJson(deployment);

  const rawScope = object(row.scope);
  const optionalScopeKeys = ["deploymentDigest", "communityId", "installationId", "origin", "chainId", "postsContract"]
    .filter((key) => Object.hasOwn(rawScope, key));
  exact(rawScope, ["enrollmentId", "hostInstallationId", "controller", "ownerWallet", "policy", "publisher", ...optionalScopeKeys]);
  const scope = managedGrantScope({
    schema: "pirate.web2-owner-grant-scope/1",
    enrollmentId: rawScope.enrollmentId,
    installationId: rawScope.installationId ?? deployment.directoryProfile.installationId,
    hostInstallationId: rawScope.hostInstallationId,
    deploymentDigest: rawScope.deploymentDigest ?? deploymentDigest,
    communityId: rawScope.communityId ?? deployment.directoryProfile.communityId,
    origin: rawScope.origin ?? deployment.origin,
    controller: rawScope.controller,
    ownerWallet: rawScope.ownerWallet,
    policy: rawScope.policy,
    chainId: rawScope.chainId ?? 6343,
    postsContract: rawScope.postsContract ?? deployment.posts.address,
    publisher: rawScope.publisher,
  });

  const rawGrant = object(row.grant);
  const optionalGrantKeys = [
    "validFrom",
    "provisioningNowSeconds",
    "clockBackdateSeconds",
    "expiresAt",
    "earlySupersession",
  ].filter((key) => Object.hasOwn(rawGrant, key));
  exact(rawGrant, ["limits", ...optionalGrantKeys]);
  let validFrom: number;
  if (rawGrant.validFrom !== undefined) {
    insist(rawGrant.clockBackdateSeconds === undefined, "owner_grant_backdate_conflict", 400);
    validFrom = integer(rawGrant.validFrom, 1, Number.MAX_SAFE_INTEGER);
    const referenceNow =
      rawGrant.provisioningNowSeconds !== undefined
        ? integer(rawGrant.provisioningNowSeconds, 1, Number.MAX_SAFE_INTEGER)
        : integer(Math.floor(Date.now() / 1000), 1, Number.MAX_SAFE_INTEGER);
    insist(validFrom <= referenceNow, "owner_grant_future_valid_from", 400);
  } else {
    insist(rawGrant.provisioningNowSeconds !== undefined, "owner_grant_valid_from_required", 400);
    const provisioningNow = integer(rawGrant.provisioningNowSeconds, 1, Number.MAX_SAFE_INTEGER);
    const backdate =
      rawGrant.clockBackdateSeconds === undefined
        ? DEFAULT_CLOCK_BACKDATE_SECONDS
        : integer(rawGrant.clockBackdateSeconds, 0, MAX_CLOCK_BACKDATE_SECONDS);
    validFrom = integer(provisioningNow - backdate, 1, Number.MAX_SAFE_INTEGER);
  }
  const expiresAt =
    rawGrant.expiresAt === undefined
      ? validFrom + TEN_YEAR_OWNER_WINDOW_SECONDS
      : integer(rawGrant.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  insist(Number.isSafeInteger(expiresAt) && expiresAt > validFrom, "owner_grant_binding_invalid", 400);

  const rawLimits = object(rawGrant.limits);
  exact(rawLimits, ["songs", "pinAdds", "pinBytes", "recognitionRequests", "postFeeWei"]);
  const grantDraft: OwnerBudgetGrant = {
    schema: "pirate.owner-publishing-grant/1",
    sha256: `0x${"0".repeat(64)}`,
    communityId: scope.communityId,
    communityOrigin: scope.origin,
    ownerWallet: scope.ownerWallet,
    policy: { version: scope.policy.version, sha256: scope.policy.sha256 },
    destination: { chainId: scope.chainId, postsContract: scope.postsContract, publisher: scope.publisher },
    validFrom,
    expiresAt,
    limits: {
      songs: rawLimits.songs as number,
      pinAdds: rawLimits.pinAdds as number,
      pinBytes: rawLimits.pinBytes as string,
      recognitionRequests: rawLimits.recognitionRequests as number,
      postFeeWei: rawLimits.postFeeWei as string,
    },
    ...(rawGrant.earlySupersession !== undefined
      ? { earlySupersession: rawGrant.earlySupersession as OwnerEarlySupersessionPermit }
      : {}),
  };
  const grant = validateOwnerGrant({ ...grantDraft, sha256: ownerGrantDigest(grantDraft) });

  const rawCustody = object(row.custody);
  const optionalCustodyKeys = ["installationId", "publisher", "custodyBindingDigest"].filter((key) =>
    Object.hasOwn(rawCustody, key),
  );
  exact(rawCustody, ["keyReference", "generation", ...optionalCustodyKeys]);
  const custodyBase = {
    keyReference: text(rawCustody.keyReference, 256),
    generation: integer(rawCustody.generation, 1, Number.MAX_SAFE_INTEGER),
    installationId: rawCustody.installationId === undefined ? scope.hostInstallationId : text(rawCustody.installationId, 200),
    publisher: rawCustody.publisher === undefined ? scope.publisher : (text(rawCustody.publisher, 42) as Address),
  };
  const custodyBindingDigest =
    rawCustody.custodyBindingDigest === undefined ? hashJson(custodyBase) : managedDigest(rawCustody.custodyBindingDigest);

  const rawCredential = object(row.credential);
  exact(rawCredential, ["keyReference", "generation", "sha256"]);
  const rawModeration = object(row.moderation);
  exact(rawModeration, ["budgetPeriod", "requestCap"]);
  const rawOriginal = object(row.registrationOriginal);
  exact(rawOriginal, ["plan", "rawTransaction", "transactionHash"]);

  return {
    schema: "pirate.managed-publishing-registration/1",
    issuerKeyId: trust.keyId,
    admissionReference: text(row.admissionReference, 200),
    serviceOrigin: row.serviceOrigin === undefined ? deployment.managedOrigin : text(row.serviceOrigin, 512),
    scope,
    grant,
    deployment,
    configurationSha256: managedDigest(row.configurationSha256),
    registrationOriginal: {
      plan: rawOriginal.plan,
      rawTransaction: text(rawOriginal.rawTransaction, 65536) as Hex,
      transactionHash: managedDigest(rawOriginal.transactionHash),
    },
    custody: { ...custodyBase, custodyBindingDigest },
    credential: {
      keyReference: text(rawCredential.keyReference, 256),
      generation: integer(rawCredential.generation, 1, Number.MAX_SAFE_INTEGER),
      sha256: managedDigest(rawCredential.sha256),
    },
    moderation: {
      budgetPeriod: text(rawModeration.budgetPeriod, 64),
      requestCap: integer(rawModeration.requestCap, 1, 100),
    },
  };
}

async function handleGenerate(values: Record<string, string | undefined>): Promise<ManagedRegistrationSummary> {
  const inputPath = requirePathOption(values.input, "missing_input");
  const trustPath = requirePathOption(values.trust, "missing_trust");
  const keyPath = requirePathOption(values.key, "missing_key");
  const outputPath = requirePathOption(values.output, "missing_output");

  const trust = parseTrustAnchor(await readPrivateJSON<unknown>(trustPath));
  const registration = buildRegistrationFromInput(await readPrivateJSON<unknown>(inputPath), trust);
  const record = await withSigningKey(keyPath, (keyBytes) => signRecord(registration, trust, keyBytes));

  verifyRecord(record, trust);
  const verified = authenticatedManagedRegistration(record, trust);
  selectionFor(verified);
  managedPublishingConfiguration(
    {
      schema: "pirate.managed-publishing-service/1",
      origin: verified.serviceOrigin,
      journal: { epoch: verified.configurationSha256, restoreAnchorSha256: verified.configurationSha256 },
      registrations: [record],
      disabledAdmissionReferences: [],
    },
    trust,
  );

  const outputDir = dirname(outputPath);
  const outputFile = basename(outputPath);
  insist(outputFile.endsWith(".json"), "registration_output_name_invalid", 400);
  await privateDirectory(outputDir);
  await createJSON(outputDir, outputFile.slice(0, -5), record);
  return summarizeRegistration("generate", record, verified);
}

async function handleVerify(
  values: Record<string, string | undefined>,
): Promise<ManagedRegistrationSummary | ManagedConfigurationVerifySummary> {
  const recordPath = requirePathOption(values.record, "missing_record");
  const trustPath = requirePathOption(values.trust, "missing_trust");

  const trust = parseTrustAnchor(await readPrivateJSON<unknown>(trustPath));
  const parsed = object(await readPrivateJSON<unknown>(recordPath));
  if (parsed.schema === "pirate.managed-publishing-service/1") {
    const config = managedPublishingConfiguration(parsed as unknown as ManagedPublishingConfiguration, trust);
    return {
      ok: true,
      command: "verify",
      schema: config.schema,
      origin: config.origin,
      registrationCount: config.registrations.length,
      registrations: config.registrations.map((rec) =>
        summarizeRegistration("verify", rec, authenticatedManagedRegistration(rec, trust)),
      ),
    };
  }

  const record = parsed as unknown as SignedRecord<ManagedPublishingRegistration>;
  verifyRecord(record, trust);
  const verified = authenticatedManagedRegistration(record, trust);
  return summarizeRegistration("verify", record, verified);
}

export async function runCli(
  argv: readonly string[],
): Promise<ManagedRegistrationSummary | ManagedConfigurationVerifySummary> {
  process.umask(0o077);
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      input: { type: "string" },
      trust: { type: "string" },
      key: { type: "string" },
      output: { type: "string" },
      record: { type: "string" },
    },
  });
  insist(positionals.length === 1, "registration_command_required", 400);
  const command = positionals[0]!;
  if (command === "generate") return handleGenerate(values);
  if (command === "verify") return handleVerify(values);
  insist(false, "registration_command_unknown", 400);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.umask(0o077);
  runCli(process.argv.slice(2))
    .then((summary) => {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({ ok: false, error: redactErrorCode(error) })}\n`);
      process.exitCode = 1;
    });
}
