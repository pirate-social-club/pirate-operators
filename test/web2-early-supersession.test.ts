import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { videoPinSchema } from "../deploy/linux/community-video-pins.ts";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import {
  inspectWeb2ManagedRenewal,
  inspectWeb2ManagedRenewalAttachment,
  type InstalledWeb2ManagedServiceInputs,
} from "../deploy/linux/web2-managed-service-inputs.ts";
import {
  claimOwnerWindow,
  isEarlySupersessionGrantPair,
  isPriorBudgetPeriod,
  isValidGrantWindowOrder,
  isWindowRetiredByActive,
  ownerBudgetKey,
  ownerEarlySupersessionTypedData,
  ownerGrantDigest,
  ownerLimitsDigest,
  reserveOwnerBudget,
  settleOwnerBudget,
  unsignedOwnerGrantDigest,
  validateOwnerGrant,
  verifyOwnerEarlySupersessionPermit,
  type OwnerBudgetGrant,
  type OwnerEarlySupersessionPermit,
} from "../packages/release/owner-grant.ts";
import {
  provisionManagedPublishingInputs,
  selectionFor,
  verifyEarlySupersessionHostDb,
  type EarlySupersessionHostFence,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../packages/release/managed-publishing-admission.ts";
import { settleVideoFee } from "../packages/community/publication-posting.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { planDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { provisionManagedWeb2Journals } from "../harness/managed-web2-health.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../harness/managed-package.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
} from "./fixtures/alchemy-d1-migrations.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { renewalApproval } from "../apps/community-wizard/src/web2-renewal.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";

const ownerAccount = privateKeyToAccount(
  "0x0000000000000000000000000000000000000000000000000000000000000007",
);
const controllerAccount = privateKeyToAccount(
  "0x0000000000000000000000000000000000000000000000000000000000000008",
);
const otherAccount = privateKeyToAccount(
  "0x0000000000000000000000000000000000000000000000000000000000000009",
);

export async function readPinnedManagedCommunity(r: ManagedPublishingRegistration) {
  return (r.registrationOriginal.plan as { config: unknown }).config;
}

async function offlineConfiguredPublishingAdmission() {
  const observer = new URL(
    "../services/shared-recognition-configuration.ts?offline-early",
    import.meta.url,
  ).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.includes("managed-publishing-admission.ts?offline-early") &&
        specifier === "./shared-recognition-configuration.ts"
      ) {
        return { url: observer, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      return url === observer
        ? {
            format: "module",
            shortCircuit: true,
            source: `export { readPinnedManagedCommunity } from ${JSON.stringify(import.meta.url)};`,
          }
        : next(url, context);
    },
  });
  const target = new URL(
    "../services/managed-publishing-admission.ts?offline-early",
    import.meta.url,
  ).href;
  try {
    return (
      (await import(target)) as typeof import("../services/managed-publishing-admission.ts")
    ).configuredPublishingAdmission;
  } finally {
    hook.deregister();
  }
}

function makeTrustIssuer(keyId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const keyBytes = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    trust,
    sign: <T>(body: T) => signRecord(body, trust, keyBytes),
  };
}

function makeHostLease(installationId: string, held = () => true) {
  return {
    installationId,
    async assertHeld() {
      if (!held()) throw new Error("operation_lease_lost");
    },
  };
}

async function execSqlFile(db: ReturnType<typeof openSqliteD1>, path: string) {
  await db.exec(await readFile(path, "utf8"));
}

async function applyRealHostSchema(
  host: ReturnType<typeof openSqliteD1>,
  communityId: Hex,
  communityOrigin: string,
) {
  for (const path of [
    "apps/community-wizard/infra/migrations/0001_setup.sql",
    "apps/community-wizard/infra/migrations/0002_first_song.sql",
    "apps/community-wizard/infra/migrations/0003_publication_journal.sql",
    "apps/community-wizard/infra/migrations/0012_owner_budget_windows.sql",
    "packages/community/catalog-obligation.sql",
  ]) {
    await execSqlFile(host, path);
  }
  await (host as unknown as D1Database)
    .prepare(
      "INSERT INTO application_identity(id, community_id, community_origin) VALUES(1, ?, ?)",
    )
    .bind(communityId, communityOrigin)
    .run();
}

async function applyPinJournalSchema(
  pin: ReturnType<typeof openSqliteD1>,
  installationId: string,
) {
  await pin.exec(`
${videoPinSchema}
CREATE TABLE IF NOT EXISTS pin_credentials (
  operation_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0)
);
CREATE TABLE IF NOT EXISTS pin_installation (
  id INTEGER PRIMARY KEY CHECK(id=1), installation_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_budget_windows (
  scope TEXT PRIMARY KEY, valid_from INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  limits_sha256 TEXT NOT NULL, CHECK(valid_from<expires_at)
);
CREATE TABLE IF NOT EXISTS owner_releases (
  job_id TEXT PRIMARY KEY, release_key TEXT NOT NULL UNIQUE, owner_scope TEXT NOT NULL,
  request_hash TEXT NOT NULL, context_json TEXT NOT NULL, admission_sha256 TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS funded_pins (
  operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, grant_hash TEXT NOT NULL,
  intent_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','running','uncertain','confirmed')),
  provider_receipt_json TEXT, result_json TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spending_budgets (
  scope TEXT NOT NULL, period TEXT NOT NULL, asset TEXT NOT NULL, ceiling TEXT NOT NULL,
  reserved TEXT NOT NULL DEFAULT '0', spent TEXT NOT NULL DEFAULT '0', version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS spending_reservations (
  reservation_id TEXT NOT NULL, scope TEXT NOT NULL, period TEXT NOT NULL, asset TEXT NOT NULL,
  request_hash TEXT NOT NULL, amount TEXT NOT NULL, actual TEXT,
  status TEXT NOT NULL CHECK(status IN ('reserved','settled')),
  PRIMARY KEY(reservation_id,scope,period,asset),
  FOREIGN KEY(scope,period,asset) REFERENCES spending_budgets(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS transaction_guards (
  guard_id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1)
);
`);
  await (pin as unknown as D1Database)
    .prepare("INSERT INTO pin_installation(id, installation_id) VALUES(1, ?)")
    .bind(installationId)
    .run();
}
async function applyManagedPubSchema(pub: ReturnType<typeof openSqliteD1>) {
  for (const path of [
    "apps/managed-moderation/migrations/0001_managed.sql",
    "apps/managed-moderation/migrations/0002_release_operations.sql",
    "apps/managed-moderation/migrations/0003_owner_curated.sql",
    "apps/managed-moderation/migrations/0004_owner_budget_windows.sql",
    "packages/release/schema/managed-publishing-admission.sql",
    "packages/release/schema/managed-publishing-admission-window-rotation.sql",
  ]) {
    await execSqlFile(pub, path);
  }
}

async function buildEarlySuccessorGrant(input: {
  prior: OwnerBudgetGrant;
  priorAdmissionReference: string;
  successorAdmissionReference: string;
  validFrom: number;
  expiresAt: number;
  limits?: Partial<OwnerBudgetGrant["limits"]>;
  signer?: ReturnType<typeof privateKeyToAccount>;
  mutatePermit?: (
    permit: Omit<OwnerEarlySupersessionPermit, "signature">,
  ) => void;
}): Promise<OwnerBudgetGrant> {
  const base = {
    schema: "pirate.owner-publishing-grant/1" as const,
    communityId: input.prior.communityId,
    communityOrigin: input.prior.communityOrigin,
    ownerWallet: input.prior.ownerWallet,
    policy: structuredClone(input.prior.policy),
    destination: structuredClone(input.prior.destination),
    validFrom: input.validFrom,
    expiresAt: input.expiresAt,
    limits: {
      ...structuredClone(input.prior.limits),
      ...(input.limits ?? {}),
    },
  };
  const unsignedDigest = unsignedOwnerGrantDigest({
    ...base,
    sha256: "0x" + "00".repeat(32),
  });
  const unsignedPermit: Omit<OwnerEarlySupersessionPermit, "signature"> = {
    schema: "pirate.owner-early-supersession-permit/1",
    communityId: input.prior.communityId as Hex,
    ownerWallet: input.prior.ownerWallet as Address,
    chainId: input.prior.destination.chainId,
    postsContract: input.prior.destination.postsContract as Address,
    priorGrantSha256: input.prior.sha256 as Hex,
    priorValidFrom: input.prior.validFrom,
    priorExpiresAt: input.prior.expiresAt,
    priorLimitsSha256: ownerLimitsDigest(input.prior) as Hex,
    priorAdmissionReference: input.priorAdmissionReference,
    successorUnsignedGrantSha256: unsignedDigest as Hex,
    successorValidFrom: input.validFrom,
    successorExpiresAt: input.expiresAt,
    successorAdmissionReference: input.successorAdmissionReference,
  };
  input.mutatePermit?.(unsignedPermit);
  const signature = await (input.signer ?? ownerAccount).signTypedData(
    ownerEarlySupersessionTypedData(unsignedPermit),
  );
  const withPermit = {
    ...base,
    earlySupersession: { ...unsignedPermit, signature },
  };
  return validateOwnerGrant({
    ...withPermit,
    sha256: ownerGrantDigest({ ...withPermit, sha256: "0x" + "00".repeat(32) }),
  });
}

function makeBaseGrant(validFrom: number, expiresAt: number): OwnerBudgetGrant {
  const body = {
    schema: "pirate.owner-publishing-grant/1" as const,
    communityId: hashText("early-supersession-community"),
    communityOrigin: "https://early.pirate.test",
    ownerWallet: ownerAccount.address.toLowerCase(),
    policy: {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    },
    destination: {
      chainId: 6343,
      postsContract: "0x1111111111111111111111111111111111111111",
      publisher: "0x2222222222222222222222222222222222222222",
    },
    validFrom,
    expiresAt,
    limits: {
      songs: 5,
      pinAdds: 25,
      pinBytes: String(50 * 1024 * 1024),
      recognitionRequests: 25,
      postFeeWei: "10000000000000000",
    },
  };
  return validateOwnerGrant({
    ...body,
    sha256: ownerGrantDigest({ ...body, sha256: "0x" + "00".repeat(32) }),
  });
}

async function offlineFixture(now: number) {
  const issuer = makeTrustIssuer("early-test-issuer");
  const hostIssuer = makeTrustIssuer("early-test-host-issuer");
  const policy = {
    version: CATALOG_OWNER_POLICY_VERSION,
    sha256: CATALOG_OWNER_POLICY_HASH,
  };
  const serviceOrigin = "https://managed.example";
  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("2"),
    origin: serviceOrigin,
    signer: a("7"),
    providerBindingSha256: h("3"),
  };
  const recognitionProfile = {
    ...recognitionBody,
    sha256: hashJson(recognitionBody),
  };
  const dir = await web2DirectoryFixture(1, "", {
    admission: policy,
    moderationSigner: a("6"),
    recognition: recognitionProfile,
  });
  const chainId = 6343;
  const communityId = directoryInstanceId(chainId, dir.config.communityKey);
  const profile = { ...dir.profile, chainId, communityId } as const;
  const config = { ...dir.config, chainId, communityId };
  const pin = await preparePin(
    new TextEncoder().encode(canonical(config)),
    "application/json",
  );
  const { installationId, postsContract, publisher, controller, app } = config;
  const deployment: ManagedPublishingRegistration["deployment"] = {
    schema: "pirate.community-deployment/2",
    name: app.label,
    origin: app.origin,
    planId: "2".repeat(64),
    postingPeriod: "offline",
    rpcUrl: "http://127.0.0.1",
    ipfsGateways: ["http://127.0.0.1"],
    managedOrigin: serviceOrigin,
    directoryProfile: web2ProfileDocument(profile),
    posts: {
      address: postsContract,
      runtimeCodeHash: h("3"),
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "120" },
  };
  const custodyBase = {
    keyReference: "fixture",
    generation: 1,
    installationId: "offline-host",
    publisher,
  };
  const ownerWallet = ownerAccount.address.toLowerCase() as Address;
  const destination = { chainId, publisher, postsContract } as const;
  const scope: ManagedPublishingRegistration["scope"] = {
    schema: "pirate.web2-owner-grant-scope/1",
    enrollmentId: h("b"),
    installationId,
    hostInstallationId: custodyBase.installationId,
    deploymentDigest: hashJson(deployment),
    communityId,
    origin: app.origin,
    controller,
    ownerWallet,
    policy,
    ...destination,
  };
  const bearer = "offline".repeat(6);
  const plan = planDocument(
    prepareWeb2Registration(profile, config, pin.uri, a("9"), 1n),
  );
  const rawTransaction = "0x1234" as Hex;
  const registrationOriginal = {
    plan,
    rawTransaction,
    transactionHash: keccak256(rawTransaction),
  };
  const makeReg = (
    admissionReference: string,
    grant: OwnerBudgetGrant,
  ): ManagedPublishingRegistration => ({
    schema: "pirate.managed-publishing-registration/1",
    issuerKeyId: issuer.trust.keyId,
    admissionReference,
    serviceOrigin,
    scope,
    grant,
    deployment,
    configurationSha256: hashJson(config),
    registrationOriginal,
    custody: { ...custodyBase, custodyBindingDigest: hashJson(custodyBase) },
    credential: {
      keyReference: "credential",
      generation: 1,
      sha256: hashText(bearer),
    },
    moderation: { budgetPeriod: "p1", requestCap: 10 },
  });
  const r1Grant = validateOwnerGrant({
    schema: "pirate.owner-publishing-grant/1",
    sha256: ownerGrantDigest({
      schema: "pirate.owner-publishing-grant/1",
      sha256: "",
      communityId,
      communityOrigin: app.origin,
      ownerWallet,
      policy,
      destination,
      validFrom: now - 60,
      expiresAt: now + 3600,
      limits: {
        songs: 2,
        pinAdds: 10,
        pinBytes: "16777216",
        recognitionRequests: 8,
        postFeeWei: "90000000000000",
      },
    }),
    communityId,
    communityOrigin: app.origin,
    ownerWallet,
    policy,
    destination,
    validFrom: now - 60,
    expiresAt: now + 3600,
    limits: {
      songs: 2,
      pinAdds: 10,
      pinBytes: "16777216",
      recognitionRequests: 8,
      postFeeWei: "90000000000000",
    },
  });
  const r1 = makeReg("adm-w1", r1Grant);
  const { communityKey: _ck, communityId: _cid, installationId: _iid, ...policyDeployment } = profile;
  const publisherPolicy = policyDocument({
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "early-supersession-pilot",
    serviceOrigin,
    deployment: policyDeployment,
    registrar: a("9"),
    funder: a("9"),
    registrarRevision: "1",
    noticeSha256: h("9"),
    inviteMaxSeconds: 3600,
    challengeSeconds: 300,
    maxSafeBlockAgeSeconds: 120,
    broadcastRetrySeconds: 30,
    maxBroadcastAttempts: 3,
    registrationGas: "200000",
    topupGas: "21000",
    maxFeePerGas: "1000000000",
    maxPriorityFeePerGas: "100000000",
    extraFeeCeiling: "0",
    extraFeeField: "none",
    globalCeiling: "100000000000000000",
    communityCeiling: "10000000000000000",
    recipientCeiling: "10000000000000000",
    controllerInitialWei: "1000000000000000",
    publisherInitialWei: "1000000000000000",
  });
  const journal = { epoch: h("1"), restoreAnchorSha256: h("2") };
  const recognitionConfig = (
    communities: ReturnType<typeof issuer.sign<ManagedPublishingRegistration>>[],
  ) =>
    issuer.sign({
      schema: "pirate.shared-recognition-service/1" as const,
      profile: recognitionProfile,
      binding: {
        schema: "pirate.managed-recognition-binding/1" as const,
        namespace: recognitionProfile.namespace,
        catalogOrigin: "https://api-v2.acrcloud.com",
        projectId: "project-1",
        bucketId: "bucket-1",
        identifyHost: "identify-us-west-2.acrcloud.com",
        accessKeySha256: h("4"),
        associationEvidenceSha256: h("5"),
        sha256: recognitionProfile.providerBindingSha256,
      },
      quotas: { service: 100, community: 20 },
      journal,
      communities,
    });
  return {
    issuer,
    hostIssuer,
    r1,
    makeReg,
    bearer,
    serviceOrigin,
    journal,
    publisherPolicy,
    recognitionConfig,
    installedRecord: (
      signedReg: ReturnType<typeof issuer.sign<ManagedPublishingRegistration>>,
    ) =>
      hostIssuer.sign<InstalledWeb2ManagedServiceInputs>({
        schema: "pirate.linux-web2-managed-service-inputs/1",
        installationId: r1.scope.hostInstallationId,
        serviceTrust: issuer.trust,
        registration: signedReg,
        publisherPolicy,
      }),
  };
}

test("early supersession permit validation, browser-safe ordering predicates, host-only claimOwnerWindow advancement, and A->B->C video fee settlement", async () => {
  const prior = makeBaseGrant(1000, 2000);
  const unsignedOverlap = makeBaseGrant(1400, 2400);
  const nonOverlap = makeBaseGrant(2000, 3000);

  assert.equal(isValidGrantWindowOrder(prior, nonOverlap), true);
  assert.equal(isValidGrantWindowOrder(prior, unsignedOverlap), false);
  assert.equal(isEarlySupersessionGrantPair(prior, unsignedOverlap), false);

  const validB = await buildEarlySuccessorGrant({
    prior,
    priorAdmissionReference: "adm-w1",
    successorAdmissionReference: "adm-w2",
    validFrom: 1400,
    expiresAt: 2400,
    limits: { songs: 10 },
  });
  const validC = await buildEarlySuccessorGrant({
    prior: validB,
    priorAdmissionReference: "adm-w2",
    successorAdmissionReference: "adm-w3",
    validFrom: 1600,
    expiresAt: 2600,
    limits: { songs: 15 },
  });

  assert.equal(
    isValidGrantWindowOrder(prior, validB, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
    }),
    true,
  );
  assert.equal(
    isValidGrantWindowOrder(prior, validB, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-wrong",
    }),
    false,
  );
  // isPriorBudgetPeriod allows A across two renewals A->B->C.
  assert.equal(
    isPriorBudgetPeriod(
      { validFrom: prior.validFrom, expiresAt: prior.expiresAt },
      validC,
    ),
    true,
  );
  assert.equal(
    isPriorBudgetPeriod(
      { validFrom: validC.validFrom, expiresAt: validC.expiresAt },
      validC,
    ),
    false,
  );
  // Non-overlapping window is retired.
  assert.equal(
    isWindowRetiredByActive(
      { validFrom: 1000, expiresAt: 1400 },
      { validFrom: 1400, expiresAt: 2400 },
      1500,
    ),
    true,
  );
  // Unrelated overlapping window WITHOUT matching earlySupersedes MUST NOT be retired.
  assert.equal(
    isWindowRetiredByActive(
      { validFrom: 1000, expiresAt: 2000 },
      { validFrom: 1400, expiresAt: 2400 },
      1500,
    ),
    false,
  );
  // A different predecessor expiry keeps the window active.
  assert.equal(
    isWindowRetiredByActive(
      { validFrom: 1000, expiresAt: 2000 },
      {
        validFrom: 1400,
        expiresAt: 2400,
        earlySupersedes: { validFrom: 1000, expiresAt: 2001 },
      },
      1500,
    ),
    false,
  );
  // Overlapping window matching the active registration's signed earlySupersedes IS retired.
  assert.equal(
    isWindowRetiredByActive(
      { validFrom: 1000, expiresAt: 2000 },
      {
        validFrom: 1400,
        expiresAt: 2400,
        earlySupersedes: { validFrom: 1000, expiresAt: 2000 },
      },
      1500,
    ),
    true,
  );

  await verifyOwnerEarlySupersessionPermit(prior, validB, {
    previousAdmissionReference: "adm-w1",
    successorAdmissionReference: "adm-w2",
    now: 1500,
  });

  await assert.rejects(
    verifyOwnerEarlySupersessionPermit(prior, validB, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
      now: 1399,
    }),
    /owner_grant_outside_window/,
  );

  const controllerSigned = await buildEarlySuccessorGrant({
    prior,
    priorAdmissionReference: "adm-w1",
    successorAdmissionReference: "adm-w2",
    validFrom: 1400,
    expiresAt: 2400,
    signer: controllerAccount,
  });
  await assert.rejects(
    verifyOwnerEarlySupersessionPermit(prior, controllerSigned, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
      now: 1500,
    }),
    /owner_early_supersession_permit_invalid/,
  );

  const wrongOwnerSigned = await buildEarlySuccessorGrant({
    prior,
    priorAdmissionReference: "adm-w1",
    successorAdmissionReference: "adm-w2",
    validFrom: 1400,
    expiresAt: 2400,
    signer: otherAccount,
  });
  await assert.rejects(
    verifyOwnerEarlySupersessionPermit(prior, wrongOwnerSigned, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
      now: 1500,
    }),
    /owner_early_supersession_permit_invalid/,
  );

  const wrongPrior = makeBaseGrant(1000, 2001);
  await assert.rejects(
    verifyOwnerEarlySupersessionPermit(wrongPrior, validB, {
      previousAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
      now: 1500,
    }),
    /owner_early_supersession_permit_mismatch/,
  );

  await assert.rejects(
    buildEarlySuccessorGrant({
      prior,
      priorAdmissionReference: "adm-same",
      successorAdmissionReference: "adm-same",
      validFrom: 1400,
      expiresAt: 2400,
    }),
    /owner_grant_binding_invalid/,
  );

  await assert.rejects(
    buildEarlySuccessorGrant({
      prior,
      priorAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2",
      validFrom: 1000,
      expiresAt: 2400,
    }),
    /owner_grant_binding_invalid/,
  );

  const host = openSqliteD1(":memory:");
  const managed = openSqliteD1(":memory:");
  const hostDb = host as unknown as D1Database;
  const managedDb = managed as unknown as D1Database;
  try {
    await applyRealHostSchema(
      host,
      prior.communityId as Hex,
      prior.communityOrigin,
    );
    await applyManagedPubSchema(managed);

    await claimOwnerWindow(hostDb, prior, 1200);
    await claimOwnerWindow(managedDb, prior, 1200);

    await assert.rejects(
      claimOwnerWindow(hostDb, unsignedOverlap, 1500),
      /owner_budget_window_overlap/,
    );
    await assert.rejects(
      claimOwnerWindow(managedDb, validB, 1500),
      /owner_budget_window_overlap/,
    );
    await assert.rejects(
      claimOwnerWindow(hostDb, controllerSigned, 1500),
      /owner_early_supersession_permit_invalid/,
    );

    const wrongLimits = await buildEarlySuccessorGrant({
      prior,
      priorAdmissionReference: "adm-w1",
      successorAdmissionReference: "adm-w2-wrong-limits",
      validFrom: 1400,
      expiresAt: 2400,
      mutatePermit: (p) => {
        p.priorLimitsSha256 = hashText("wrong-limits") as Hex;
      },
    });
    await assert.rejects(
      claimOwnerWindow(hostDb, wrongLimits, 1500),
      /owner_budget_window_overlap/,
    );

    // Reserve a video fee in A, verify it blocks host early advance while reserved,
    // settle it, advance A -> B -> C, and also verify settleVideoFee addresses
    // a video fee from A while active grant is C (two renewals later!).
    await reserveOwnerBudget(
      hostDb,
      prior,
      "post_fee_wei",
      "video-op-1:fee",
      hashText("video-req-1"),
      "100",
      1200,
    );
    await assert.rejects(
      claimOwnerWindow(hostDb, validB, 1500),
      /owner_budget_window_overlap/,
    );
    await settleOwnerBudget(hostDb, prior, "post_fee_wei", "video-op-1:fee", "100");

    const advancedB = await claimOwnerWindow(hostDb, validB, 1500);
    assert.equal(advancedB.period, `${validB.validFrom}-${validB.expiresAt}`);
    const advancedC = await claimOwnerWindow(hostDb, validC, 1700);
    assert.equal(advancedC.period, `${validC.validFrom}-${validC.expiresAt}`);

    // Reconcile/settle a video fee reserved in A while current grant is C (after A->B->C).
    await settleVideoFee(
      {
        operation_id: "video-op-1",
        job_id: "video-job-1",
        step: "publication",
        request_hash: hashText("video-req-1"),
        request_json: "{}",
        status: "running",
        prepared_json: canonical({
          replay: {
            kind: "same_signed_transaction",
            signedTransaction: "0x1234",
            transactionHash: keccak256("0x1234"),
          },
          payload: { maximumFee: "100" },
        }),
        result_json: null,
        provider_id: null,
      },
      {
        videoRevision: 2,
        db: hostDb,
        ownerGrant: validC,
      } as never,
      "100",
    );
  } finally {
    host.close();
    managed.close();
  }
});

test("managed early supersession enforces attached prior, host lease/schema fence, atomic budget/hold guards, interrupted recovery, A->B->C with unused B, and mixed-version both directions", async () => {
  const configuredPublishingAdmission = await offlineConfiguredPublishingAdmission();
  const now = Math.floor(Date.now() / 1000);
  const fx = await offlineFixture(now);
  const { issuer, hostIssuer, r1 } = fx;
  const signedR1 = issuer.sign(r1);
  const basePublishing: ManagedPublishingConfiguration = {
    schema: "pirate.managed-publishing-service/1",
    origin: fx.serviceOrigin,
    journal: fx.journal,
    registrations: [signedR1],
    disabledAdmissionReferences: [],
  };
  const baseRecognition = fx.recognitionConfig([signedR1]);
  const work = await mkdtemp(join(tmpdir(), "pirate-early-super-"));
  const pub = openSqliteD1(":memory:");
  const pubFresh = openSqliteD1(":memory:");
  const rec = openSqliteD1(":memory:");
  const host = openSqliteD1(":memory:");
  const pinJournal = openSqliteD1(":memory:");
  const wrongHost = openSqliteD1(":memory:");
  const emptyHost = openSqliteD1(":memory:");
  const pubDb = pub as unknown as D1Database;
  const pubFreshDb = pubFresh as unknown as D1Database;
  const recDb = rec as unknown as D1Database;
  const hostDb = host as unknown as D1Database;
  const pinJournalDb = pinJournal as unknown as D1Database;
  const wrongHostDb = wrongHost as unknown as D1Database;
  const emptyHostDb = emptyHost as unknown as D1Database;
  try {
    const deps = await ownedManagedPackageDependencies();
    const buildPkg = async (
      name: string,
      publishing: ManagedPublishingConfiguration,
      recognition: typeof baseRecognition,
    ) => {
      const built = await managedWeb2ServicesPackage(
        {
          prefix: "pirate-early-test-pkg",
          planId: hashText(`early-plan-${name}`),
          publishing,
          recognition,
          trust: issuer.trust,
          admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
          admissionWindowRotationMigrationName:
            LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
          recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
        },
        deps,
      );
      const dir = await writeManagedWeb2ServicesPackage(join(work, name), built);
      return { built, dir };
    };

    const pkg1 = await buildPkg("pkg-w1", basePublishing, baseRecognition);
    await applyManagedPubSchema(pub);
    await applyManagedPubSchema(pubFresh);
    await execSqlFile(rec, "packages/recognition/schema.sql");
    await applyRealHostSchema(host, r1.scope.communityId, r1.scope.origin);
    await applyPinJournalSchema(pinJournal, r1.scope.hostInstallationId);
    await applyRealHostSchema(
      wrongHost,
      hashText("wrong-community"),
      "https://wrong.pirate.test",
    );

    const earlyStart = now - 10;
    const earlyEnd = earlyStart + 7200;
    const w2Ref = `${r1.admissionReference}:early-2`;
    const w2Grant = await buildEarlySuccessorGrant({
      prior: r1.grant,
      priorAdmissionReference: r1.admissionReference,
      successorAdmissionReference: w2Ref,
      validFrom: earlyStart,
      expiresAt: earlyEnd,
      limits: { songs: r1.grant.limits.songs + 2 },
    });
    const r2 = fx.makeReg(w2Ref, w2Grant);
    const signedR2 = issuer.sign(r2);
    const w2Config: ManagedPublishingConfiguration = {
      ...basePublishing,
      registrations: [signedR2],
      disabledAdmissionReferences: [r1.admissionReference],
    };

    let leaseHeld = true;
    const hostFence: EarlySupersessionHostFence = {
      db: hostDb,
      lease: makeHostLease(r1.scope.hostInstallationId, () => leaseHeld),
      pinJournalDb,
    };

    // Permit with NO prior rejects before ordinary provisioning.
    await assert.rejects(
      provisionManagedPublishingInputs(pubFreshDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /owner_early_supersession_permit_mismatch/,
    );

    // Provision W1 via sole-writer provisionManagedWeb2Journals.
    await provisionManagedWeb2Journals({
      packageDir: pkg1.dir,
      expectedProfileHash: pkg1.built.profileHash,
      stateDir: join(work, "state"),
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
      nowSeconds: now,
    });

    // Unattached W1 rejects early supersession.
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /managed_original_conflict/,
    );

    // Attach W1 on pubDb.
    const sel1 = selectionFor(r1);
    await pubDb
      .prepare(
        `INSERT INTO managed_publishing_admissions(original_id,admission_reference,selection_digest,selection_json,registration_json,state,attached_at)
         VALUES(?,?,?,?,?,'attached',?)`,
      )
      .bind(
        r1.scope.enrollmentId,
        r1.admissionReference,
        sel1.selectionDigest,
        canonical(sel1),
        canonical(r1),
        r1.grant.validFrom + 1,
      )
      .run();

    // Mixed-version direction 1: host client tries renewal against Worker still on W1.
    const workerOnW1 = configuredPublishingAdmission({
      DB: pubDb,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(basePublishing),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(issuer.trust),
    });
    const installedW1 = fx.installedRecord(signedR1);
    const installedW2 = fx.installedRecord(signedR2);
    const secretChannel = {
      withSecret: async <T>(
        _ref: string,
        _gen: number,
        fn: (bytes: Uint8Array) => Promise<T>,
      ) => fn(Buffer.from(fx.bearer, "utf8")),
    };
    await assert.rejects(
      inspectWeb2ManagedRenewal({
        previous: installedW1,
        successor: installedW2,
        trust: hostIssuer.trust,
        key: secretChannel,
        lease: makeHostLease(r1.scope.hostInstallationId),
        now: () => now,
        currentInstalled: async () => ({
          previous: installedW1,
          successor: installedW2,
        }),
        transport: (req) => workerOnW1.fetch(req),
      }),
      /managed_service_transport_unknown|managed_service_refused/,
    );

    // Prior NOT disabled, host fence absent, wrong lease, dropped lease, wrong host DB, missing host schema -> fail closed.
    await assert.rejects(
      provisionManagedPublishingInputs(
        pubDb,
        { ...w2Config, disabledAdmissionReferences: [] },
        issuer.trust,
        now,
        { earlySupersessionHost: hostFence },
      ),
      /managed_early_supersession_prior_not_disabled/,
    );
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now),
      /managed_early_supersession_host_evidence_required/,
    );
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: {
          db: hostDb,
          lease: makeHostLease("wrong-installation-id"),
          pinJournalDb: null,
        },
      }),
      /managed_early_supersession_host_mismatch/,
    );
    // Omitting pinJournalDb (undefined instead of D1Database | null) MUST refuse!
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: {
          db: hostDb,
          lease: hostFence.lease,
        } as unknown as EarlySupersessionHostFence,
      }),
      /managed_early_supersession_pin_journal_required/,
    );
    leaseHeld = false;
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /operation_lease_lost/,
    );
    leaseHeld = true;
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: { db: wrongHostDb, lease: hostFence.lease, pinJournalDb: null },
      }),
      /managed_early_supersession_host_mismatch/,
    );
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: { db: emptyHostDb, lease: hostFence.lease, pinJournalDb: null },
      }),
      /managed_early_supersession_host_schema_incompatible/,
    );

    // Custody change on early successor -> refuse.
    const changedCustody = structuredClone(r2);
    changedCustody.custody.generation += 1;
    const { custodyBindingDigest: _d, ...custBody } = changedCustody.custody;
    changedCustody.custody.custodyBindingDigest = hashJson(custBody);
    await assert.rejects(
      provisionManagedPublishingInputs(
        pubDb,
        { ...w2Config, registrations: [issuer.sign(changedCustody)] },
        issuer.trust,
        now,
        { earlySupersessionHost: hostFence },
      ),
      /managed_original_conflict/,
    );

    // Seed catalog owner-song charge (stays 'reserved' permanently) + pin_adds hold.
    const songJobId = "catalog-song-job-1";
    await reserveOwnerBudget(
      pubDb,
      r1.grant,
      "songs",
      `owner-song:${songJobId}`,
      hashText("song-1-req"),
      "1",
      now,
    );
    await reserveOwnerBudget(
      pubDb,
      r1.grant,
      "pin_adds",
      "pin-op-1:adds",
      hashText("pin-1-req"),
      "1",
      now,
    );

    // Seed host DB submission + active/parked job states -> all block early cutover.
    await hostDb
      .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acc-1',?,1)")
      .bind(hashText("author-1"))
      .run();
    await hostDb
      .prepare(
        `INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,object_etag,created_at,sealed_at)
         VALUES('sub-1','acc-1',?,?,'idem-1',?,'{}',?,'{}',?,100,'audio/sub-1','sealed','etag-1',1,1)`,
      )
      .bind(
        hashText("author-1"),
        hashText("post-1"),
        hashText("req-sub-1"),
        r1.grant.ownerWallet,
        hashText("audio-1"),
      )
      .run();
    await hostDb
      .prepare(
        `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
         VALUES(?,?,?,?,?,0,1,1)`,
      )
      .bind(songJobId, "sub-1", hashText("in-1"), "{}", "pin_audio")
      .run();
    for (const phase of ["pin_audio", "held", "uncertain", "blocked", "needs_evidence"]) {
      await hostDb
        .prepare("UPDATE publication_jobs SET phase=? WHERE job_id=?")
        .bind(phase, songJobId)
        .run();
      await assert.rejects(
        provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
          earlySupersessionHost: hostFence,
        }),
        /managed_early_supersession_host_jobs_active/,
      );
    }

    // Settle job + operation + catalog obligation on host DB.
    await hostDb
      .prepare(
        `INSERT INTO external_operations(operation_id,job_id,step,request_hash,request_json,status)
         VALUES('op-1',?,'publication',?,'{}','running')`,
      )
      .bind(songJobId, hashText("op-1"))
      .run();
    await hostDb
      .prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?")
      .bind(songJobId)
      .run();
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /managed_early_supersession_host_jobs_active/,
    );
    await hostDb
      .prepare("UPDATE external_operations SET status='confirmed' WHERE operation_id='op-1'")
      .run();
    await hostDb
      .prepare(
        `INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state)
         VALUES(?,'{}',?,'res-1','posting')`,
      )
      .bind(songJobId, hashText("intent-1"))
      .run();
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /managed_early_supersession_host_jobs_active/,
    );
    await hostDb
      .prepare("UPDATE publication_catalog_obligations SET state='complete' WHERE job_id=?")
      .bind(songJobId)
      .run();

    // Seed pinJournalDb with retained reserved owner-song:<songJobId> AND a pending pin_adds hold!
    await reserveOwnerBudget(
      pinJournalDb,
      r1.grant,
      "songs",
      `owner-song:${songJobId}`,
      hashText("pin-song-1-req"),
      "1",
      now,
    );
    await reserveOwnerBudget(
      pinJournalDb,
      r1.grant,
      "pin_adds",
      "pin-local-1:adds",
      hashText("pin-local-1-req"),
      "1",
      now,
    );

    // Managed pin_adds hold still reserved -> atomic guard blocks!
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /managed_early_supersession_pending_holds/,
    );

    // Settle managed pin_adds hold; pinJournalDb still has pending pin_adds -> still blocks!
    await settleOwnerBudget(pubDb, r1.grant, "pin_adds", "pin-op-1:adds", "1");
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /managed_early_supersession_pending_holds/,
    );
    // Settle pinJournalDb pin_adds; retained reserved owner-song:<songJobId> stays reserved in BOTH pubDb and pinJournalDb!
    await settleOwnerBudget(pinJournalDb, r1.grant, "pin_adds", "pin-local-1:adds", "1");

    // Preexisting mismatched successor spending_budgets ceiling -> atomic guard blocks without partial supersession!
    const w2Key = ownerBudgetKey(w2Grant, "songs");
    await pubDb
      .prepare("INSERT INTO spending_budgets(scope,period,asset,ceiling) VALUES(?,?,'songs','999')")
      .bind(w2Key.scope, w2Key.period)
      .run();
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: hostFence,
      }),
      /budget_profile_changed/,
    );
    const r1StillActive = await pubDb
      .prepare("SELECT state FROM managed_publishing_registrations WHERE admission_reference=?")
      .bind(r1.admissionReference)
      .first<{ state: string }>();
    assert.equal(r1StillActive?.state, "active");
    await pubDb
      .prepare("DELETE FROM spending_budgets WHERE scope=? AND period=?")
      .bind(w2Key.scope, w2Key.period)
      .run();

    // Seed host DB with A's window and verify unrelated older host window fails preflight.
    await claimOwnerWindow(hostDb, r1.grant, now);
    const staleGrant = makeBaseGrant(r1.grant.validFrom - 500, r1.grant.validFrom - 100);
    await wrongHostDb
      .prepare("UPDATE application_identity SET community_id=?, community_origin=? WHERE id=1")
      .bind(r1.scope.communityId, r1.scope.origin)
      .run();
    await wrongHostDb
      .prepare("INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)")
      .bind(
        ownerBudgetKey(r1.grant, "songs").scope,
        staleGrant.validFrom,
        staleGrant.expiresAt,
        ownerLimitsDigest(staleGrant),
      )
      .run();
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now, {
        earlySupersessionHost: { db: wrongHostDb, lease: hostFence.lease, pinJournalDb: null },
      }),
      /managed_early_supersession_host_window_mismatch/,
    );

    // Provision W2 via sole-writer provisionManagedWeb2Journals!
    const pkg2 = await buildPkg("pkg-w2", w2Config, fx.recognitionConfig([signedR2]));
    await assert.rejects(
      provisionManagedWeb2Journals({
        packageDir: pkg2.dir,
        expectedProfileHash: pkg2.built.profileHash,
        stateDir: join(work, "state"),
        publishingDb: pubDb,
        recognitionDb: recDb,
        soleWriterVerified: true,
        nowSeconds: now,
      }),
      /managed_early_supersession_host_evidence_required/,
    );
    await provisionManagedWeb2Journals({
      packageDir: pkg2.dir,
      expectedProfileHash: pkg2.built.profileHash,
      stateDir: join(work, "state"),
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
      nowSeconds: now,
      earlySupersessionHost: hostFence,
    });

    // Simulate interrupted provisioning (state='provisioning') and verify retry
    // rechecks host/lease/permit and completes cleanly.
    await pubDb
      .prepare("UPDATE managed_publishing_registrations SET state='provisioning' WHERE admission_reference=?")
      .bind(w2Ref)
      .run();
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, w2Config, issuer.trust, now),
      /managed_early_supersession_host_evidence_required/,
    );
    await provisionManagedWeb2Journals({
      packageDir: pkg2.dir,
      expectedProfileHash: pkg2.built.profileHash,
      stateDir: join(work, "state"),
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
      nowSeconds: now,
      earlySupersessionHost: hostFence,
    });
    // Idempotent retry when active succeeds cleanly.
    await provisionManagedWeb2Journals({
      packageDir: pkg2.dir,
      expectedProfileHash: pkg2.built.profileHash,
      stateDir: join(work, "state"),
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
      nowSeconds: now,
      earlySupersessionHost: hostFence,
    });

    // Old host under A MUST immediately refuse new spend BEFORE any B fee!
    await assert.rejects(
      reserveOwnerBudget(
        hostDb,
        r1.grant,
        "post_fee_wei",
        "stale-a-fee-1",
        hashText("stale-a-req"),
        "100",
        now,
      ),
      /owner_budget_window_overlap|owner_budget_window_superseded/,
    );

    // Preserved catalog owner-song charge remains 'reserved'.
    const preserved = await pubDb
      .prepare("SELECT status, amount FROM spending_reservations WHERE reservation_id=? AND asset='songs'")
      .bind(`owner-song:${songJobId}`)
      .first<{ status: string; amount: string }>();
    assert.deepEqual(preserved, { status: "reserved", amount: "1" });

    // Mixed-version direction 2: Worker is on W2 while Host still uses W1.
    const workerOnW2 = configuredPublishingAdmission({
      DB: pubDb,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(w2Config),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(issuer.trust),
    });
    await assert.rejects(
      workerOnW2.forCommunity(r1.scope.communityId, "effect"),
      /managed_attachment_unavailable/,
    );
    assert.equal(
      (await workerOnW2.forCommunity(r1.scope.communityId, "read", songJobId))
        .admissionReference,
      r1.admissionReference,
    );

    // Recover via actual inspectWeb2ManagedRenewal -> prepare -> inspectWeb2ManagedRenewalAttachment -> renewal-attach!
    const renewalInput = {
      previous: installedW1,
      successor: installedW2,
      trust: hostIssuer.trust,
      key: secretChannel,
      lease: makeHostLease(r1.scope.hostInstallationId),
      now: () => now,
      currentInstalled: async () => ({
        previous: installedW1,
        successor: installedW2,
      }),
      transport: (req: Request) => workerOnW2.fetch(req),
    };
    const inspected = await inspectWeb2ManagedRenewal(renewalInput);
    assert.equal(inspected.successorAdmission, null);
    await inspected.prepare(r2.scope, {} as never);

    // Generic /attach bypass on early successor MUST refuse (renewal-attach only).
    const genericAttach = await workerOnW2.fetch(
      new Request(`${r2.serviceOrigin}/v1/managed-publishing/attach`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fx.bearer}`,
          "x-pirate-installation": r2.scope.hostInstallationId,
          "x-pirate-admission": r2.admissionReference,
        },
        body: canonical({ selectionDigest: selectionFor(r2).selectionDigest }),
      }),
    );
    assert.equal(genericAttach.status, 409);
    assert.equal(
      ((await genericAttach.json()) as { error: string }).error,
      "managed_renewal_attach_required",
    );

    const attachment = await inspectWeb2ManagedRenewalAttachment(renewalInput);
    const attachedObs = await attachment.attach(selectionFor(r2).selectionDigest);
    assert.equal(attachedObs.state, "attached");

    // Replay of superseded W1 refuses.
    await assert.rejects(
      provisionManagedPublishingInputs(pubDb, basePublishing, issuer.trust, now),
      /managed_admission_revoked/,
    );

    // Chain A -> B -> C where B was NEVER used for any fee, and older
    // superseded A still overlaps C.
    const w3Ref = `${r1.admissionReference}:early-3`;
    const w3Start = earlyStart + 2;
    const w3Now = Math.max(now, w3Start);
    assert(w3Start < r1.grant.expiresAt);
    const w3Grant = await buildEarlySuccessorGrant({
      prior: w2Grant,
      priorAdmissionReference: w2Ref,
      successorAdmissionReference: w3Ref,
      validFrom: w3Start,
      expiresAt: earlyEnd + 3600,
      limits: { songs: w2Grant.limits.songs + 2 },
    });
    const r3 = fx.makeReg(w3Ref, w3Grant);
    const signedR3 = issuer.sign(r3);
    const w3Config: ManagedPublishingConfiguration = {
      ...basePublishing,
      registrations: [signedR3],
      disabledAdmissionReferences: [r1.admissionReference, w2Ref],
    };
    await provisionManagedPublishingInputs(pubDb, w3Config, issuer.trust, w3Now, {
      earlySupersessionHost: hostFence,
    });
    // First fee under C on hostDb AND first pin under C on pinJournalDb succeed
    // even though B was never used and historical owner-song:<songJobId> stays reserved!
    await reserveOwnerBudget(
      hostDb,
      w3Grant,
      "post_fee_wei",
      "first-c-fee-1",
      hashText("first-c-req"),
      "100",
      w3Now,
    );
    await settleOwnerBudget(hostDb, w3Grant, "post_fee_wei", "first-c-fee-1", "100");
    await reserveOwnerBudget(
      pinJournalDb,
      w3Grant,
      "pin_adds",
      "first-c-pin-1:adds",
      hashText("first-c-pin-req"),
      "1",
      w3Now,
    );
    await settleOwnerBudget(pinJournalDb, w3Grant, "pin_adds", "first-c-pin-1:adds", "1");
    const preservedPinSong = await pinJournalDb
      .prepare("SELECT status, amount FROM spending_reservations WHERE reservation_id=? AND asset='songs'")
      .bind(`owner-song:${songJobId}`)
      .first<{ status: string; amount: string }>();
    assert.deepEqual(preservedPinSong, { status: "reserved", amount: "1" });
    const workerOnW3 = configuredPublishingAdmission({
      DB: pubDb,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(w3Config),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(issuer.trust),
    });
    const installedW3 = fx.installedRecord(signedR3);
    const inspected23 = await inspectWeb2ManagedRenewal({
      previous: installedW2,
      successor: installedW3,
      trust: hostIssuer.trust,
      key: secretChannel,
      lease: makeHostLease(r1.scope.hostInstallationId),
      now: () => w3Now,
      currentInstalled: async () => ({
        previous: installedW2,
        successor: installedW3,
      }),
      transport: (req) => workerOnW3.fetch(req),
    });
    assert.equal(inspected23.previousAdmission.state, "attached");
    assert.equal(inspected23.successorAdmission, null);

    const evidence = await verifyEarlySupersessionHostDb(hostDb, {
      communityId: r1.scope.communityId,
      communityOrigin: r1.scope.origin,
      priorGrant: w3Grant,
      nowMs: w3Now * 1000,
    });
    assert.deepEqual(evidence.drainedOwnerSongJobIds, [songJobId]);
    assert.ok((await readFile(join(work, "state", "services-initialized.json"), "utf8")).length > 0);
  } finally {
    await rm(work, { recursive: true, force: true });
    pub.close();
    pubFresh.close();
    rec.close();
    host.close();
    pinJournal.close();
    wrongHost.close();
    emptyHost.close();
  }
});

test("browser renewalApproval accepts valid early-supersession successor grant and rejects unsigned overlap", async () => {
  const prior = makeBaseGrant(1000, 2000);
  const unsignedOverlap = makeBaseGrant(1400, 2400);
  const validEarly = await buildEarlySuccessorGrant({
    prior,
    priorAdmissionReference: "adm-w1",
    successorAdmissionReference: "adm-w2",
    validFrom: 1400,
    expiresAt: 2400,
  });
  const directory = "0x3333333333333333333333333333333333333333" as Address;
  const controller = controllerAccount.address.toLowerCase();
  const oldAuth = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: prior.communityId,
    ownerWallet: prior.ownerWallet,
    policy: prior.policy,
    validFrom: prior.validFrom,
    expiresAt: prior.expiresAt,
  };
  const cfg = {
    schema: "pirate.community-config/4" as const,
    chainId: 6343,
    communityId: prior.communityId as Hex,
    directory,
  };
  const oldTypedData = signingWire(ownerAuthorizationTypedData(oldAuth, cfg));

  const buildViews = (nextGrant: OwnerBudgetGrant) => {
    const reviewDigest = hashText("review-digest-1");
    const nextSelectionDigest = hashText(`sel-${nextGrant.sha256}`);
    const nextAuth = {
      schema: "pirate.owner-publishing-authorization/2" as const,
      communityId: nextGrant.communityId,
      ownerWallet: nextGrant.ownerWallet,
      policy: nextGrant.policy,
      validFrom: nextGrant.validFrom,
      expiresAt: nextGrant.expiresAt,
    };
    const nextTypedData = signingWire(ownerAuthorizationTypedData(nextAuth, cfg));
    const requestDigest = hashJson({
      reviewDigest,
      selectionDigest: nextSelectionDigest,
      typedData: nextTypedData,
    });
    const base = {
      revision: 1,
      selection: {
        communityId: prior.communityId,
        origin: prior.communityOrigin,
        controller,
        publisher: prior.destination.publisher,
      },
      policy: { chainId: 6343 },
      publishing: {
        attached: true,
        authorized: true,
        selection: { grant: prior, selectionDigest: hashText("sel-prior") },
        authorization: oldAuth,
        typedData: oldTypedData,
        requestDigest: hashJson(oldTypedData),
        renewal: {
          state: "pending" as const,
          reviewDigest,
          selection: { grant: nextGrant, selectionDigest: nextSelectionDigest },
        },
      },
    };
    const reply = {
      ...base,
      revision: 2,
      renewalConsent: {
        reviewDigest,
        selectionDigest: nextSelectionDigest,
        requestDigest,
        authorized: false,
        typedData: nextTypedData,
      },
    };
    return { reviewed: base as never, reply: reply as never };
  };

  assert.throws(
    () =>
      renewalApproval(
        buildViews(unsignedOverlap).reviewed,
        buildViews(unsignedOverlap).reply,
        1500,
      ),
    /web2_renewal_review_changed/,
  );
  const good = buildViews(validEarly);
  const approved = renewalApproval(good.reviewed, good.reply, 1500);
  assert.equal(approved.binding.ownerWallet, validEarly.ownerWallet);
  assert.equal(approved.wallet?.expectedController, controller);
});
