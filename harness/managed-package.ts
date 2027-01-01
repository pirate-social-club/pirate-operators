import { ownedManagedPackageDependencies } from "./managed-install-dependencies.ts";
import { collectorEntry, hashWorkerSources, loadWorkerBuild, workerSources, type WorkerBuildPin } from "./managed-worker-prebundle.ts";
import { preparedDeliveryModule } from './managed-configuration-delivery.ts';
import { sha256, type Hex } from "viem";
import { firstSongGrant, releaseGrantPath } from "./first-song-upgrade.ts";
import { ownedModuleGraph } from "./owned-module-graph.ts";
import { lstat, realpath, readFile, copyFile, writeFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { privateDirectory } from "../apps/community-wizard/server/state.ts";
import { bytes32, canonical, exact, hashJson, hashText, insist, object, text } from "../packages/community/common.ts";
import { SUPPORTED_SIGNING_PURPOSES } from "../packages/community-setup/operator-signing-preflight.ts";
export const MANAGED_GATE_EXECUTION_SECONDS = 900;
export const managedPrefix = "pirate-managed-firstsong-20261105";
export const managedOrigin = `https://${managedPrefix}.piratesocialclub.workers.dev`;
import { MANAGED_MIGRATIONS, managedMigrations } from "./package-migrations.ts";
import { managedUpdate } from "./managed-update-pin.ts";
import { publishedStateRepairPath } from "./published-state.ts";
import {
  linkRetainedDependencies,
  managedDependencyModules,
  verifyManagedDependencies,
} from "./community-dependencies.ts";
import {
  managedPublishingProfile,
  publishingReleaseSelection,
  type PublishingReleaseSelection,
} from "./publishing-release-profile.ts";
/** Default builds are the deployed registered profile; owner publishing adds 0004. */
export async function managedPackage(
  options: { publishing?: PublishingReleaseSelection } = {},
) {
  const publishing = options.publishing
    ? publishingReleaseSelection(options.publishing)
    : undefined;
  const migrations = managedMigrations(!!publishing);
  // The retained binary is the one the managed deployment runs.
  const cli = await promisify(execFile)(
    join(managedDependencyModules, ".bin/alchemy"),
    ["--version"],
    {
      cwd: resolve("apps/managed-moderation"),
      timeout: 30000,
      maxBuffer: 65536,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CI: "true",
        DO_NOT_TRACK: "1",
        NO_COLOR: "1",
      },
    },
  );
  insist(/2\.0\.0-beta\.85/.test(cli.stdout), "managed_cli_version_mismatch");
  const bundle = await build({
    entryPoints: ["services/managed-moderation.ts"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2024",
    external: ["node:*"],
    minify: true,
    metafile: true,
    logLevel: "silent",
    legalComments: "none",
  });
  const bytes = bundle.outputFiles![0]!.contents;
  const operations = await build({
    entryPoints: ["harness/managed-service.ts"],
    bundle: true,
    write: false,
    platform: "node",
    packages: "external",
    metafile: true,
    logLevel: "silent",
  });
  const files = [
    ...(await ownedModuleGraph("harness/published-replay.ts")),
    ...Object.keys(operations.metafile!.inputs).filter(
      (p) => !p.includes("node_modules/"),
    ),
    ...Object.keys(bundle.metafile!.inputs).filter(
      (p) => !p.includes("node_modules/"),
    ),
    "harness/published-replay.ts",
    "package.json",
    "package-lock.json",
    "apps/managed-moderation/package.json",
    "apps/managed-moderation/package-lock.json",
    "apps/managed-moderation/alchemy.run.ts",
    "apps/managed-moderation/encrypted-state.ts",
    "apps/managed-moderation/protected-data.ts",
    ...migrations.map((name) => `apps/managed-moderation/migrations/${name}`),
    "docs/deployments/first-song-managed-20261105.published-state.json",
    publishedStateRepairPath,
    releaseGrantPath,
    "docs/deployments/first-song-managed-20261105.dedicated-signer-readiness.json",
    "apps/community-wizard/infra/encrypted-state.ts",
    "apps/community-wizard/infra/protected-data.ts",
    "apps/community-wizard/server/infisical-auth.ts",
    "apps/community-wizard/server/operator.ts",
    "apps/community-wizard/server/state.ts",
    "apps/community-wizard/server/model.ts",
    "apps/community-wizard/server/state-inspection.ts",
    "apps/community-wizard/server/diagnostics.ts",
    "apps/community-wizard/package-lock.json",
    "harness/managed-package.ts",
    "harness/managed-update-pin.ts",
    "harness/managed-service.ts",
    "harness/managed-inventory.ts",
    "harness/managed-update.ts",
    "harness/worker-modules.ts",
    "docs/deployments/first-song-managed-20261105.moderation-plan-v1.json",
    "docs/deployments/first-song-managed-20261105.moderation-setup.json",
    "docs/deployments/first-song-managed-20261105.moderation-plan-v9.json",
    "docs/deployments/first-song-managed-20261105.owner-publishing-rollout.json",
  ];
  const hashes = Object.fromEntries(
    await Promise.all(
      [...new Set(files)]
        .sort()
        .map(async (path) => [path, hashText(await readFile(path, "utf8"))]),
    ),
  );
  const contracts = JSON.parse(
    await readFile(
      "docs/deployments/first-song-managed-20261105.contracts.json",
      "utf8",
    ),
  );
  const pairings = [
    {
      communityId: contracts.communityId,
      registry: contracts.registry.address,
      directory: contracts.directory.address,
      controller: contracts.registry.admin.toLowerCase(),
      communityOrigin: contracts.profile.origin,
      serviceOrigin: managedOrigin,
      enabled: true,
      budgetPeriod: "first-song-20261105-v1",
      requestCap: 24,
    },
  ];
  const directoryProfiles = [
    {
      chainId: 6343,
      communityId: contracts.communityId,
      registry: contracts.registry.address,
      directory: contracts.directory.address,
      deploymentBlock: contracts.directory.blockNumber,
      directoryCodeHash: contracts.directory.runtimeCodeHash,
    },
  ];
  const releaseGrant = await firstSongGrant();
  const base = {
    schema: "pirate.managed-service-plan/1",
    accountId: "08a4c22cf52e2ecae883e36f80a33f4a",
    prefix: managedPrefix,
    origin: managedOrigin,
    update: managedUpdate,
    resources: {
      worker: managedPrefix,
      database: `${managedPrefix}-db`,
      media: `${managedPrefix}-media`,
      jobs: `${managedPrefix}-jobs`,
      consumer: managedPrefix,
    },
    sourceHashes: hashes,
    releaseGrant,
    curatedState: JSON.parse(
      await readFile(
        "docs/deployments/first-song-managed-20261105.published-state.json",
        "utf8",
      ),
    ),
    // The reviewed managed-state successor; the published state stays as is.
    curatedStateRepair: JSON.parse(
      await readFile(publishedStateRepairPath, "utf8"),
    ),
    registrationCredential: {
      ...JSON.parse(
        await readFile(
          "docs/deployments/first-song-managed-20261105.dedicated-signer-readiness.json",
          "utf8",
        ),
      ).source,
      targetChain: 1315,
    },
    migrations,
    bundleSha256: hashText(bundle.outputFiles![0]!.text),
    bundleBytes: bytes.length,
    pairings,
    directoryProfiles,
    moderationSigner: "0xa67ac40bc3d5e1b25d7da5ca2e8585f335a37329",
    serviceBudgetPeriod: "first-song-20261105-v1",
    serviceRequestCap: 24,
    acrHost: "identify-eu-west-1.acrcloud.com",
    providerCredentials: {
      projectId: "fac45f92-9450-42fb-8c2f-f20d043fdfab",
      environment: "staging",
      sourcePath: "/services/api-next",
      targetPath: `/services/${managedPrefix}`,
    },
    stateProtection: {
      projectId: "43d2261a-f739-428f-92f2-5f907db24c07",
      environment: "staging",
      path: "/communities/first-song-20261105-runner",
    },
    secretNames: [
      "ACRCLOUD_ACCESS_KEY",
      "ACRCLOUD_ACCESS_SECRET",
      "OPENAI_API_KEY",
      "MODERATION_SIGNER_PRIVATE_KEY",
      "FILEBASE_IPFS_TOKEN",
      "REGISTRATION_OPERATOR_PRIVATE_KEY",
    ],
    bounds: {
      executionSeconds: MANAGED_GATE_EXECUTION_SECONDS,
      healthSeconds: 60,
      providerRequests: 24,
      registrationTransactions: 1,
      publicPins: 5,
      maximumRegistrationFee: releaseGrant.registration.maximumTotalFee,
      paymentDeposits: 0,
    },
    recovery:
      "Keep the same encrypted Alchemy state and D1 provider journals. Reconcile task-owned resources after an interrupted apply. Unknown paid provider sends cannot be replayed.",
  };
  // Owner publishing replaces the registered grant and registration signer
  // requirements with the owner grant; the rest of the profile is unchanged.
  const profile = (
    publishing ? managedPublishingProfile(base, publishing) : base
  ) as typeof base & {
    ownerGrant?: PublishingReleaseSelection["ownerGrant"];
    signerSource?: Record<string, unknown>;
  };
  return { profile, profileHash: hashJson(profile), bytes };
}
/** Not copyFile: it keeps the mode of the source, which depends on the umask of the checkout, and for root also its owner. */
async function copyMigration(source: string, target: string) {
  await writeFile(target, await readFile(source), { mode: 0o600 });
}
export async function writeManagedPackage(
  directory: string,
  bytes: Uint8Array,
  migrations: readonly string[] = MANAGED_MIGRATIONS,
  // The retained dependency tree the preservation record names for this runner.
  dependencies: { modules: string; verify(): Promise<void> } = {
    modules: managedDependencyModules,
    verify: verifyManagedDependencies,
  },
) {
  const cwd = join(directory, "deployment");
  for (const path of [
    directory,
    cwd,
    join(cwd, "worker"),
    join(cwd, "migrations"),
  ])
    await privateDirectory(path);
  await writeFile(
    join(cwd, "package.json"),
    '{"private":true,"type":"module"}\n',
    { mode: 0o600 },
  );
  const source = await readFile(
    "apps/managed-moderation/alchemy.run.ts",
    "utf8",
  );
  await writeFile(join(cwd, "alchemy.run.ts"), source, { mode: 0o600 });
  await writeFile(join(cwd, "worker/worker.mjs"), bytes, { mode: 0o600 });
  for (const name of migrations)
    await copyMigration(
      `apps/managed-moderation/migrations/${name}`,
      join(cwd, "migrations", name),
    );
  for (const file of ["encrypted-state.ts", "protected-data.ts"])
    await copyFile(`apps/managed-moderation/${file}`, join(cwd, file));
  await linkRetainedDependencies(join(cwd, "node_modules"), dependencies);
  return cwd;
}

export interface ManagedPackageDependencyInput {
  readonly modules: string;
  verify(): Promise<void>;
  readonly provenance: Readonly<{ kind: string; modules: string; manifestSha256: string; lockSha256: string; installedLockSha256?: string; treeSha256?: string }>;
}
async function freshPackageDependencies(input?: ManagedPackageDependencyInput) {
  if (!input) return Object.freeze({ modules: managedDependencyModules, verify: verifyManagedDependencies,
    provenance: Object.freeze({ kind: "historical-retained", modules: managedDependencyModules,
      manifestSha256: hashText(await readFile("apps/managed-moderation/package.json", "utf8")).slice(2),
      lockSha256: hashText(await readFile("apps/managed-moderation/package-lock.json", "utf8")).slice(2) }) });
  insist(input.modules === input.provenance.modules && input.modules === await realpath(input.modules), "fresh_dependency_input_changed");
  const modules = input.modules, provenance = Object.freeze(structuredClone(input.provenance));
  await input.verify();
  return Object.freeze({ modules, provenance, async verify() {
    insist(input.modules === modules && canonical(input.provenance) === canonical(provenance) && await realpath(modules) === modules, "fresh_dependency_input_changed");
    await input.verify();
  } });
}
async function freshWriterDependencies(selected: ManagedPackageDependencyInput, override?: Parameters<typeof writeManagedPackage>[3]) {
  insist(!override || override.modules === selected.modules && override.verify === selected.verify, "fresh_dependency_selection_changed");
  await selected.verify(); return selected;
}

import { managedDigest, managedPrivatePracticeTarget, managedPublishingConfiguration, type ManagedPublishingConfiguration } from "../packages/release/managed-publishing-admission.ts";
import { trustedRecognitionConfiguration, type SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { collectorSelector, type CollectorRevisions } from "../packages/recognition/collector-selection.ts";

// The launch review supplies the two independent preview pins. Never ship the host's policy or paths.
interface Installation {
  hostPolicy: SignedRecord<unknown>;
  trust: TrustAnchor;
  hostPolicyHash: Hex;
  issuerHash: Hex;
}
export interface RecognitionPolicy {
  kind: "hns-primary";
  hostPolicyHash: Hex;
  issuerHash: Hex;
  registrationDigest: Hex;
}

function installedPolicy(input: Installation | undefined, publishing: ManagedPublishingConfiguration): RecognitionPolicy | undefined {
  if (input === undefined) return;
  exact(object(input), ["hostPolicy", "trust", "hostPolicyHash", "issuerHash"]);
  const { hostPolicy, trust, hostPolicyHash, issuerHash } = input;
  exact(object(trust), ["keyId", "spki"]);
  exact(object(hostPolicy), ["schema", "keyId", "body", "signature"]);
  insist(hashJson(hostPolicy) === hostPolicyHash && hashJson(trust) === issuerHash &&
    publishing.registrations.length === 1, "managed_host_policy_changed", 409);
  const policy = object(verifyRecord(hostPolicy, trust)), ingress = publicIngressFrom(policy.ingress);
  const registration = publishing.registrations[0]!, { scope, deployment } = registration.body;
  const id = scope.hostInstallationId, now = Date.now();
  insist(policy.schema === "pirate.web2-runtime-binding-policy/1" && policy.installationId === id &&
    object(policy.graph).installationId === id && object(policy.target).installationId === id &&
    policy.origin === scope.origin && ingress.origin === scope.origin &&
    (policy.preassignedCommunityKey === undefined || policy.preassignedCommunityKey === deployment.directoryProfile.communityKey) &&
    (policy.publisherCustody === undefined || object(policy.publisherCustody).publisher === scope.publisher) &&
    typeof policy.issuedAt === "number" && Number.isSafeInteger(policy.issuedAt) && policy.issuedAt <= now &&
    typeof policy.expiresAt === "number" && Number.isSafeInteger(policy.expiresAt) && policy.expiresAt > now,
    "managed_host_policy_changed", 409);
  if (ingress.tls.kind === "hns-primary")
    return { kind: ingress.tls.kind, hostPolicyHash, issuerHash, registrationDigest: hashJson(registration) };
}

/** An update builds the package of an installed site again. The policy was checked, also its end, when that package was made,
 * and the signed registration still names it. By now it has usually expired, and nothing keeps the signed policy itself. So the
 * selection is taken from the installed package, and only for the same values. A new installation always needs a valid policy. */
function carriedPolicy(installed: InstalledPackage, selected: PackageInput): RecognitionPolicy | undefined {
  const { identity, prefix, publishing, recognition, trust, recognitionPolicy } = installed;
  insist(selected.installation === undefined && canonical({ planId: identity.planId, prefix, publishing, recognition, trust }) ===
    canonical({ planId: selected.planId, prefix: selected.prefix, publishing: selected.publishing, recognition: selected.recognition,
      trust: selected.trust }), "managed_installed_package_differs", 409);
  return recognitionPolicy;
}

// Called after both configurations have been authenticated, on build and on pinned reload.
export function checkRecognitionPolicy(policy: RecognitionPolicy | undefined, publishing: ManagedPublishingConfiguration,
  recognition: SharedRecognitionConfiguration & { collector?: CollectorRevisions }, trust: TrustAnchor) {
  if (policy === undefined) {
    insist(!Object.hasOwn(recognition, "collector"), "collector_selection_unexpected", 409);
    return;
  }
  exact(object(policy), ["kind", "hostPolicyHash", "issuerHash", "registrationDigest"]);
  managedDigest(policy.hostPolicyHash);
  managedDigest(policy.issuerHash);
  const registration = publishing.registrations[0];
  insist(policy.kind === "hns-primary" && publishing.registrations.length === 1 && recognition.communities.length === 1 &&
    hashJson(registration) === policy.registrationDigest && hashJson(recognition.communities[0]) === policy.registrationDigest &&
    publishing.disabledAdmissionReferences.length === 0,
    "managed_recognition_admission_changed", 409);
  const { scope, registrationOriginal } = registration.body;
  const expectedLearningRecords = managedPrivatePracticeTarget(publishing, scope.communityId);
  insist(Object.keys(publishing.privatePracticeTargets ?? {}).length === Number(expectedLearningRecords !== undefined),
    "managed_recognition_target_changed", 409);
  const original = parsePlan(registrationOriginal.plan).config;
  insist(canonical(original.policies.recognition) === canonical(recognition.profile) &&
    recognition.binding.namespace === recognition.profile.namespace &&
    hashJson(recognition.binding) === recognition.profile.providerBindingSha256, "managed_recognition_profile_changed", 409);
  collectorSelector({ selected: true, collector: recognition.collector, registration, trust, expectedLearningRecords })(original);
}

export const MANAGED_WEB2_WORKER_ENTRIES = [
  { kind: "publishing", entry: "services/managed-publishing-worker.ts" },
  { kind: "recognition", entry: "services/shared-recognition-worker.ts" },
] as const;

export type ManagedWeb2WorkerKind =
  (typeof MANAGED_WEB2_WORKER_ENTRIES)[number]["kind"];

// The two recognition applications share a service role but have distinct reviewed bytes.
export function reviewedWorkerKind(entry: string) {
  if (entry === collectorEntry) return "selected-recognition" as const;
  const application = MANAGED_WEB2_WORKER_ENTRIES.find(worker => worker.entry === entry);
  insist(application, "collector_bundle_review_required", 409);
  return application.kind;
}

function workerEntries(collector: boolean) {
  return MANAGED_WEB2_WORKER_ENTRIES.map(({ kind, entry }) => ({
    kind, entry: collector && kind === "recognition" ? collectorEntry : entry,
  } as const));
}

export async function buildManagedWeb2WorkerBundle(
  entry: (typeof MANAGED_WEB2_WORKER_ENTRIES)[number]["entry"] | typeof collectorEntry,
) {
  return build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2024",
    external: entry === collectorEntry ? ["node:*", "cloudflare:workers"] : ["node:*"],
    minify: true,
    metafile: true,
    logLevel: "silent",
    legalComments: "none",
  });
}

export async function buildManagedWeb2DeliveryModules(
  publishing: unknown,
  recognition: unknown,
  collector = false,
) {
  const entries = workerEntries(collector);
  const bundles = await Promise.all(entries.map(({ entry }) => buildManagedWeb2WorkerBundle(entry)));
  const deliveryModules = bundles.map((bundle, index) =>
    preparedDeliveryModule(
      bundle.outputFiles![0]!.text,
      reviewedWorkerKind(entries[index]!.entry),
      publishing,
      recognition,
    ),
  );
  return { bundles, deliveryModules };
}

interface PackageInput {
  prefix: string; planId: Hex; operatorSigning?: OperatorSigningBuildInputs; publishing: ManagedPublishingConfiguration;
  recognition: SignedRecord<SharedRecognitionConfiguration>; trust: TrustAnchor;
  installation?: Installation;
  admissionMigrationName: string; admissionWindowRotationMigrationName: string; recognitionMigrationName: string;
  /** Integration may select another ordinal. It must follow the schema it extends. */
  recognitionOperationsMigrationName?: string;
}
type InstalledPackage = Pick<PackageInput, "prefix" | "publishing" | "recognition" | "trust"> &
  { identity: { planId: Hex }; recognitionPolicy?: RecognitionPolicy };

/** Separate fresh-service selection. The deployed historical plan above is never
 * rewritten. Migration names are supplied by integration after ordinal review.
 * `installed` is only for an update: the profile that loadManagedWeb2Package has
 * authenticated against the digest of the installed package. */
export async function managedWeb2ServicesPackage(input: PackageInput, dependencies?: ManagedPackageDependencyInput | "owned",
  workerBuild?: WorkerBuildPin, installed?: InstalledPackage) {
  const selected = structuredClone(input), identity = managedFreshStackIdentity({ prefix: input.prefix, planId: input.planId,
    packageProfile: "managed-web2", state: { store: "pirate-encrypted-local", stack: input.prefix } });
  // A newly selected owned graph is already verified. External inputs still
  // require a current check. Writers and the final link recheck either path.
  const dependencyInput = dependencies === "owned" ? await ownedManagedPackageDependencies()
    : await freshPackageDependencies(dependencies);
  if (dependencies !== "owned") await dependencyInput.verify();
  const publishing = managedPublishingConfiguration(selected.publishing, selected.trust),
    recognition = trustedRecognitionConfiguration(selected.recognition, selected.trust);

  const recognitionOperationsMigrationName = selected.recognitionOperationsMigrationName ?? "0002_recognition_operations.sql";
  for (const name of [
    selected.admissionMigrationName,
    selected.admissionWindowRotationMigrationName,
    selected.recognitionMigrationName,
    recognitionOperationsMigrationName,
  ])
    insist(/^[0-9]{4}_[a-z0-9_-]+\.sql(?![\s\S])/.test(name), "reviewed_schema_migration_name_required");
  const migrations = managedMigrations(true);
  insist(
    !migrations.includes(selected.admissionMigrationName) &&
      !migrations.includes(selected.admissionWindowRotationMigrationName) &&
      selected.admissionWindowRotationMigrationName !== selected.admissionMigrationName,
    "managed_migration_name_conflict",
  );
  const migrationOrdinal = (name: string) => Number.parseInt(name.slice(0, 4), 10);
  const maxBaseOrdinal = Math.max(...migrations.map(migrationOrdinal));
  insist(
    migrationOrdinal(selected.admissionMigrationName) > maxBaseOrdinal &&
      migrationOrdinal(selected.admissionWindowRotationMigrationName) >
        migrationOrdinal(selected.admissionMigrationName) &&
      migrationOrdinal(recognitionOperationsMigrationName) > migrationOrdinal(selected.recognitionMigrationName),
    "managed_migration_order_invalid",
  );
  insist(recognition.communities.every(r => publishing.registrations.some(p => hashJson(p) === hashJson(r))),
    "managed_recognition_admission_changed");
  const recognitionPolicy = installed ? carriedPolicy(installed, selected) : installedPolicy(selected.installation, publishing);
  checkRecognitionPolicy(recognitionPolicy, publishing, recognition, selected.trust);
  const collector = recognitionPolicy !== undefined;
  const prepared = workerBuild && await loadWorkerBuild(workerBuild, collector);
  const fresh = prepared ? undefined : await buildManagedWeb2DeliveryModules(publishing, selected.recognition, collector);
  const deliveryModules = prepared
    ? workerEntries(collector).map(({ kind, entry }) => preparedDeliveryModule(
        prepared[kind], reviewedWorkerKind(entry), publishing, selected.recognition))
    : fresh!.deliveryModules;
  const deliveredBytes = deliveryModules.map(item=>new TextEncoder().encode(item.text));
  const helper = selected.operatorSigning ? await pinnedOperatorSigningAssets(selected.operatorSigning) : null;
  const sources = [...new Set([
    ...(prepared ? Object.keys(prepared.sources) : await workerSources(fresh!.bundles)),
    "packages/release/schema/managed-publishing-admission.sql",
    "packages/release/schema/managed-publishing-admission-window-rotation.sql",
    "packages/recognition/schema.sql",
    "packages/recognition/operations-schema.sql",
    "apps/managed-moderation/alchemy.run.ts", "apps/managed-moderation/encrypted-state.ts", "apps/managed-moderation/protected-data.ts",
    "apps/managed-moderation/package.json", "apps/managed-moderation/package-lock.json", "package.json", "package-lock.json",
    ...migrations.map(name => "apps/managed-moderation/migrations/" + name),
    "docs/self-hosting/managed-first-song-services.md",
  ])].sort();
  const sourceHashes = hashWorkerSources(sources);
  if (prepared) {
    for (const [name, expected] of Object.entries(prepared.sources))
      insist(sourceHashes[name] === expected, "install_prebundle_source_changed");
  }
  const profile = { schema: "pirate.managed-web2-services-package/1", packageProfile: "managed-web2" as const, prefix: selected.prefix, identity,
    operatorSigning: helper?.closure ?? null, operatorSigningSources: helper?.sourceHashes ?? {},
    publishing, recognition: selected.recognition, trust: selected.trust,
    ...(recognitionPolicy ? { recognitionPolicy } : {}),
    admissionMigrationName: selected.admissionMigrationName,
    admissionWindowRotationMigrationName: selected.admissionWindowRotationMigrationName,
    recognitionMigrationName: selected.recognitionMigrationName,
    recognitionOperationsMigrationName,
    migrations, sourceHashes, dependencies: { manifest: sourceHashes["apps/managed-moderation/package.json"],
      lock: sourceHashes["apps/managed-moderation/package-lock.json"], verifier: dependencyInput.provenance.kind, selection: dependencyInput.provenance },
    configurationDelivery:{schema:"pirate.embedded-managed-configuration/1",publishing:deliveryModules[0]!.digest,recognition:deliveryModules[1]!.digest},
    bundles: deliveryModules.map((module, i) => ({ path: i===0?"worker/worker.mjs":"worker/recognition.mjs",
      sha256:hashText(module.text),bytes:deliveredBytes[i]!.length})),
    compatibilityDate: "2026-11-15", provisioning: "separate explicit signed admission and journal provisioning required",
    recovery: "Retain exact D1 journals and encrypted Alchemy state; unknown provider sends never authorize a replacement.",
  };
  return { dependencyInput, profile, profileHash: hashJson(profile), bytes: deliveredBytes[0]!,
    recognitionBytes: deliveredBytes[1]!, signingAssets: helper?.files ?? [] };
}
export async function writeManagedWeb2ServicesPackage(directory: string, pkg: Awaited<ReturnType<typeof managedWeb2ServicesPackage>>,
  dependencies?: Parameters<typeof writeManagedPackage>[3]) {
  insist(hashJson(pkg.profile) === pkg.profileHash && pkg.profile.packageProfile === "managed-web2" &&
    hashText(new TextDecoder("utf-8", { fatal: true }).decode(pkg.bytes)) === pkg.profile.bundles[0]!.sha256 &&
    hashText(new TextDecoder("utf-8", { fatal: true }).decode(pkg.recognitionBytes)) === pkg.profile.bundles[1]!.sha256 &&
    hashText(await readFile("packages/release/schema/managed-publishing-admission.sql", "utf8")) === pkg.profile.sourceHashes["packages/release/schema/managed-publishing-admission.sql"] &&
    hashText(await readFile("packages/release/schema/managed-publishing-admission-window-rotation.sql", "utf8")) === pkg.profile.sourceHashes["packages/release/schema/managed-publishing-admission-window-rotation.sql"] &&
    hashText(await readFile("packages/recognition/schema.sql", "utf8")) === pkg.profile.sourceHashes["packages/recognition/schema.sql"] &&
    hashText(await readFile("packages/recognition/operations-schema.sql", "utf8")) === pkg.profile.sourceHashes["packages/recognition/operations-schema.sql"], "managed_web2_package_changed");
  managedFreshStackIdentity(pkg.profile.identity);
  await newManagedPackageDirectory(directory);
  const cwd = await writeManagedPackage(directory, pkg.bytes, pkg.profile.migrations, await freshWriterDependencies(pkg.dependencyInput, dependencies));
  await privateDirectory(join(cwd, "recognition-migrations"));
  await writeFile(join(cwd, "worker/recognition.mjs"), pkg.recognitionBytes, { mode: 0o600 });
  await copyMigration("packages/release/schema/managed-publishing-admission.sql", join(cwd, "migrations", pkg.profile.admissionMigrationName));
  await copyMigration("packages/release/schema/managed-publishing-admission-window-rotation.sql", join(cwd, "migrations", pkg.profile.admissionWindowRotationMigrationName));
  await copyMigration("packages/recognition/schema.sql", join(cwd, "recognition-migrations", pkg.profile.recognitionMigrationName));
  await copyMigration("packages/recognition/operations-schema.sql", join(cwd, "recognition-migrations", pkg.profile.recognitionOperationsMigrationName));
  if (pkg.profile.operatorSigning) await writeSigningAssets(cwd, pkg.profile.operatorSigning, pkg.signingAssets);
  await writeFile(join(cwd, "managed-web2-package.json"), canonical(pkg.profile), { mode: 0o600 });
  return cwd;
}


/** Identity is checked before selecting the encrypted Alchemy namespace. */
export function managedFreshStackIdentity(input: {
  prefix: string; packageProfile: "managed-web2" | "operator-signing-only" | "hosted-enrollment"; planId: Hex;
  state: { store: "pirate-encrypted-local"; stack: string };
}) {
  const i = structuredClone(input); exact(object(i), ["prefix", "packageProfile", "planId", "state"]); exact(object(i.state), ["store", "stack"]);
  insist(/^pirate-[a-z0-9-]{1,48}(?![\s\S])/.test(i.prefix) && !i.prefix.startsWith(managedPrefix) &&
    ["managed-web2", "operator-signing-only", "hosted-enrollment"].includes(i.packageProfile) && i.planId.length === 66 &&
    i.state.store === "pirate-encrypted-local" && i.state.stack === i.prefix, "fresh_managed_stack_identity_required");
  bytes32(i.planId); return i;
}
/** Bounded intake for W1's committed moss-signing.html / manifest contract.
 * Root must supply and verify the actual emitted artifact/manifest pin before
 * any package gate. No artifact is built or inferred by this declaration. */
export interface OperatorSigningBuildInputs {
  directory: string; manifestPath: string; manifestSha256: Hex; entryKey: string; htmlFile: string;
  origin: string; contentSecurityPolicy: string;
}
async function pinnedOperatorSigningAssets(input: OperatorSigningBuildInputs) {
  const i = structuredClone(input), root = await realpath(resolve("."));
  const relativeFile = (value: string) => { text(value, 1024); insist(value.length > 0 && !isAbsolute(value) &&
    !/[\\\x00-\x1f\x7f\u2028\u2029]/.test(value) && value.split("/").every(part => part !== ".." && part !== "." && part.length > 0), "operator_signing_build_path_invalid"); return value; };
  const directory = await realpath(resolve(relativeFile(i.directory)));
  insist(!relative(root, directory).startsWith("..") && directory !== root, "operator_signing_build_outside_repository");
  async function file(path: string) {
    const source = resolve(directory, relativeFile(path)), info = await lstat(source);
    insist(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= 2 * 1024 * 1024 &&
      (await realpath(source)).startsWith(directory + "/"), "operator_signing_build_asset_invalid");
    return { bytes: new Uint8Array(await readFile(source)), source: relative(root, source) };
  }
  const manifestFile = await file(i.manifestPath); insist(i.manifestSha256.length === 66, "operator_signing_manifest_pin_required"); bytes32(i.manifestSha256);
  insist(sha256(manifestFile.bytes) === i.manifestSha256 && manifestFile.bytes.length <= 512 * 1024,
    "operator_signing_manifest_changed");
  const manifest = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestFile.bytes))), entry = object(manifest[i.entryKey]);
  insist(basename(relativeFile(i.entryKey)) === "moss-signing.html" && basename(relativeFile(i.htmlFile)) === "moss-signing.html" &&
    entry.src === i.entryKey && entry.isEntry === true, "operator_signing_entry_contract_unavailable");
  const pending = [i.entryKey], visited = new Set<string>(), paths = new Set<string>();
  while (pending.length) {
    const key = pending.pop()!; if (visited.has(key)) continue; visited.add(key); insist(visited.size <= 64, "operator_signing_manifest_limit");
    const chunk = object(manifest[key]); paths.add(relativeFile(text(chunk.file, 1024)));
    for (const field of ["imports", "dynamicImports", "css", "assets"]) {
      if (chunk[field] === undefined) continue;
      const values = chunk[field]; insist(Array.isArray(values) && values.length <= 64, "operator_signing_manifest_invalid");
      for (const value of values) { const name = relativeFile(text(value, 1024)); if (field === "imports" || field === "dynamicImports") pending.push(name); else paths.add(name); }
    }
  }
  insist(paths.size <= 63, "operator_signing_manifest_limit");
  const html = await file(i.htmlFile), files = [{ path: "/operator-signing", bytes: html.bytes }],
    sourceHashes: Record<string, string> = { [manifestFile.source]: i.manifestSha256, [html.source]: sha256(html.bytes) };
  for (const path of paths) { const asset = await file(path); files.push({ path: "/" + path, bytes: asset.bytes }); sourceHashes[asset.source] = sha256(asset.bytes); }
  const contentType = (path: string) => path === "/operator-signing" ? "text/html" : path.endsWith(".js") ? "text/javascript" :
    path.endsWith(".css") ? "text/css" : path.endsWith(".png") ? "image/png" : path.endsWith(".svg") ? "image/svg+xml" : path.endsWith(".woff2") ? "font/woff2" : "unavailable";
  insist(files.reduce((total, file) => total + file.bytes.length, 0) <= 32 * 1024 * 1024, "operator_signing_closure_limit");
  const { operatorSigningClosure } = await import("../services/managed-publishing-worker.ts");
  const closure = operatorSigningClosure({
    schema: "pirate.operator-signing-closure/1",
    origin: i.origin,
    contentSecurityPolicy: i.contentSecurityPolicy,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: files.map(f => ({ path: f.path, sha256: sha256(f.bytes), contentType: contentType(f.path) })),
  });
  return { closure, files, sourceHashes };
}
async function writeSigningAssets(cwd: string, closure: import("../services/managed-publishing-worker.ts").OperatorSigningClosure,
  files: { path: string; bytes: Uint8Array }[]) {
  insist(files.length === closure.files.length && new Set(files.map(file => file.path)).size === files.length, "operator_signing_closure_changed");
  for (const file of files) {
    insist(closure.files.some(pin => pin.path === file.path && pin.sha256 === sha256(file.bytes)), "operator_signing_asset_changed");
    const target = join(cwd, "operator-signing", file.path.slice(1)); await privateDirectory(resolve(target, ".."));
    await writeFile(target, file.bytes, { mode: 0o600 });
  }
}
export async function managedSigningHelperPackage(input: { identity: Parameters<typeof managedFreshStackIdentity>[0]; assets: OperatorSigningBuildInputs }, dependencies?: ManagedPackageDependencyInput) {
  const identity = managedFreshStackIdentity(input.identity); insist(identity.packageProfile === "operator-signing-only", "operator_signing_profile_required");
  const dependencyInput = await freshPackageDependencies(dependencies); await dependencyInput.verify(); const helper = await pinnedOperatorSigningAssets(input.assets),
    bundle = await build({ entryPoints: ["services/managed-publishing-worker.ts"], bundle: true, write: false, platform: "browser", format: "esm",
      target: "es2024", external: ["node:*"], metafile: true, logLevel: "silent" });
  const sourceHashes = { ...helper.sourceHashes, ...Object.fromEntries(await Promise.all([
    ...(await ownedModuleGraph("harness/managed-package.ts")),
    ...Object.keys(bundle.metafile!.inputs).filter(path => !path.includes("node_modules/")), "apps/managed-moderation/alchemy.run.ts",
    "apps/managed-moderation/encrypted-state.ts", "apps/managed-moderation/protected-data.ts", "apps/managed-moderation/package.json",
    "apps/managed-moderation/package-lock.json", "package.json", "package-lock.json",
  ].map(async path => [path, sha256(new Uint8Array(await readFile(path)))]))) };
  const bytes = bundle.outputFiles![0]!.contents, profile = { schema: "pirate.managed-signing-helper-package/1", packageProfile: identity.packageProfile,
    prefix: identity.prefix, identity, operatorSigning: helper.closure, sourceHashes, bundleSha256: sha256(bytes), dependencies: dependencyInput.provenance, compatibilityDate: "2026-11-15" };
  return { dependencyInput, profile, profileHash: hashJson(profile), bytes, signingAssets: helper.files };
}
export async function writeManagedSigningHelperPackage(directory: string, pkg: Awaited<ReturnType<typeof managedSigningHelperPackage>>,
  dependencies?: Parameters<typeof writeManagedPackage>[3]) {
  managedFreshStackIdentity(pkg.profile.identity);
  insist(pkg.profile.packageProfile === "operator-signing-only" && hashJson(pkg.profile) === pkg.profileHash && sha256(pkg.bytes) === pkg.profile.bundleSha256,
    "operator_signing_package_changed");
  await newManagedPackageDirectory(directory);
  const cwd = await writeManagedPackage(directory, pkg.bytes, [], await freshWriterDependencies(pkg.dependencyInput, dependencies));
  await writeSigningAssets(cwd, pkg.profile.operatorSigning, pkg.signingAssets);
  await writeFile(join(cwd, "managed-web2-package.json"), canonical(pkg.profile), { mode: 0o600 }); return cwd;
}

async function newManagedPackageDirectory(directory: string) {
  try { await lstat(join(directory, "deployment")); }
  catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("fresh_managed_package_directory_required");
}

import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { primaryMigration } from "../packages/community/hosted-enrollment-store.ts";
import { hostedCommunityConfiguration, type HostedCommunityConfiguration } from "../services/hosted-community-runtime.ts";
import { policyDocument, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";

/** Separate fresh hosted D1, no adoption of historical or managed journals. */
export async function hostedCommunityPackage(input: {
  identity: Parameters<typeof managedFreshStackIdentity>[0]; policy: HostedPolicy; rpcUrl: string; configurationGateway: string;
  primary?: HostedCommunityConfiguration["primary"];
}, dependencies?: ManagedPackageDependencyInput) {
  const selected = structuredClone(input), identity = managedFreshStackIdentity(selected.identity);
  insist(identity.packageProfile === "hosted-enrollment", "hosted_package_profile_required");
  const dependencyInput = await freshPackageDependencies(dependencies); await dependencyInput.verify();
  const sql = new Uint8Array(await readFile("packages/community/schema/hosted-enrollment.sql"));
  // Use the retained installed format's actual name/hash parser, rather than a
  // second ledger algorithm. Only a generated local copy receives an ordinal.
  const dir = await mkdtemp(join(tmpdir(), "hosted-package-schema-"));
  let migrations: { name: string; hash: string }[];
  try {
    await writeFile(join(dir, "0001_hosted_enrollment.sql"), sql, { mode: 0o600 });
    if (selected.primary) await writeFile(join(dir, primaryMigration.name), primaryMigration.sql, { mode: 0o600 });
    const wizard = createRequire(join(dependencyInput.modules, "../package.json")), cloud = createRequire(wizard.resolve("@alchemy.run/cloudflare/D1/Database")),
      E = await import(pathToFileURL(wizard.resolve("effect/Effect")).href),
      N = await import(pathToFileURL(wizard.resolve("@effect/platform-node/NodeServices")).href),
      M = await import(pathToFileURL(cloud.resolve("@alchemy.run/sql/Migrations")).href);
    const records: Array<{ name: string; hash: string }> = await E.runPromise(M.readMigrationRecords(dir).pipe(E.provide(N.layer)));
    migrations = records.map(row => ({ name: row.name, hash: row.hash }));
  } finally { await rm(dir, { recursive: true }); }
  const configuration = hostedCommunityConfiguration({ schema: "pirate.hosted-community-runtime/1", policy: policyDocument(selected.policy),
    rpcUrl: selected.rpcUrl, configurationGateway: selected.configurationGateway,
    ...(selected.primary ? { primary: selected.primary } : {}),
    schemaContext: { schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations", migrations } });
  const bundle = await build({ entryPoints: ["services/hosted-community-worker.ts"], bundle: true, write: false,
    platform: "browser", format: "esm", target: "es2024", external: ["node:*"], minify: true, metafile: true, logLevel: "silent", legalComments: "none" });
  const sources = [...new Set([...(await ownedModuleGraph("harness/managed-package.ts")),
    ...Object.keys(bundle.metafile!.inputs).filter(path => !path.includes("node_modules/")), "packages/community/schema/hosted-enrollment.sql",
    "apps/managed-moderation/alchemy.run.ts", "apps/managed-moderation/encrypted-state.ts", "apps/managed-moderation/protected-data.ts",
    "apps/managed-moderation/package.json", "apps/managed-moderation/package-lock.json", "package.json", "package-lock.json",
    "docs/self-hosting/managed-first-song-services.md"])].sort();
  const sourceHashes = Object.fromEntries(await Promise.all(sources.map(async path => [path, sha256(new Uint8Array(await readFile(path)))])));
  const bytes = bundle.outputFiles[0]!.contents, profile = { schema: "pirate.hosted-community-package/1", packageProfile: "hosted-enrollment" as const,
    prefix: identity.prefix, identity, configuration, sourceHashes, migrations, bundleSha256: sha256(bytes), compatibilityDate: "2026-08-06",
    dependencies: { manifest: sourceHashes["apps/managed-moderation/package.json"], lock: sourceHashes["apps/managed-moderation/package-lock.json"], verifier: dependencyInput.provenance.kind, selection: dependencyInput.provenance } };
  return { dependencyInput, profile, profileHash: hashJson(profile), bytes, sql };
}
export async function writeHostedCommunityPackage(directory: string, pkg: Awaited<ReturnType<typeof hostedCommunityPackage>>,
  dependencies?: Parameters<typeof writeManagedPackage>[3]) {
  managedFreshStackIdentity(pkg.profile.identity);
  const config = hostedCommunityConfiguration(pkg.profile.configuration);
  insist(pkg.profile.packageProfile === "hosted-enrollment" && pkg.profile.identity.packageProfile === "hosted-enrollment" &&
    pkg.profile.prefix === pkg.profile.identity.prefix && hashJson(pkg.profile) === pkg.profileHash && sha256(pkg.bytes) === pkg.profile.bundleSha256 &&
    config.schemaContext.migrations.length === (config.primary ? 2 : 1) && config.schemaContext.migrations[0]!.hash === sha256(pkg.sql).slice(2) &&
    canonical(pkg.profile.migrations) === canonical(config.schemaContext.migrations), "hosted_package_changed");
  await newManagedPackageDirectory(directory);
  const cwd = await writeManagedPackage(directory, pkg.bytes, [], await freshWriterDependencies(pkg.dependencyInput, dependencies));
  if (config.primary) await writeFile(join(cwd, "migrations", primaryMigration.name), primaryMigration.sql, { mode: 0o600 });
  await writeFile(join(cwd, "migrations/0001_hosted_enrollment.sql"), pkg.sql, { mode: 0o600 });
  await writeFile(join(cwd, "managed-web2-package.json"), canonical(pkg.profile), { mode: 0o600 });
  return cwd;
}
