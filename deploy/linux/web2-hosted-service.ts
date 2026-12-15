/** Named-mode Linux startup composition for hosted HNS and ENS installations.
 * Authenticates a signed installation registry against a pinned trust anchor,
 * maps each registered host installation to its precomputed hosted origin and
 * authenticated verifier/issuer ports, and delegates to web2-service.ts without
 * altering the ordinary Web2 CLI or exposing any CLI, environment, boot JSON,
 * or browser switch. */
import assert from "node:assert/strict";
import { dirname, isAbsolute, normalize } from "node:path";
import {
  ownHostedOriginPorts,
  requireHostedOriginPorts,
  type CommunityAddress,
  type HostedOriginPorts,
} from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import { exact, object } from "../../packages/community/common.ts";
import {
  parsePolicyDocument,
  type policyDocument,
} from "../../packages/community/hosted-enrollment.ts";
import {
  originScope,
  type OriginScope,
} from "../../services/hosted-name-verifier.ts";
import { hostedInstallationOrigin } from "../../services/hosted-origin-issuer.ts";
import { privateDirectory } from "./backend-state.ts";
import {
  assertIndependentTrustAnchors,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  launchWeb2LocalInstallation,
  openWeb2ServiceInputs,
  runWeb2Service,
  type SelectWeb2HostedOrigin,
  type Web2LocalInstallationConfiguration,
} from "./web2-service.ts";

export type HostedOriginScopeDocument = Omit<OriginScope, "policy"> & {
  policy: ReturnType<typeof policyDocument>;
};

export interface HostedInstallationRegistryEntryDocument {
  installationId: string;
  expectedOrigin: string;
  scope: HostedOriginScopeDocument;
}

export interface HostedInstallationRegistryDocument {
  schema: "pirate.web2-hosted-installation-registry/1";
  installations: readonly HostedInstallationRegistryEntryDocument[];
}

export interface VerifiedHostedInstallationEntry {
  readonly installationId: string;
  readonly expectedOrigin: string;
  readonly scope: OriginScope;
  readonly kinds: readonly CommunityAddress["kind"][];
}

export interface VerifiedHostedInstallationRegistry {
  readonly trust: TrustAnchor;
  readonly installations: ReadonlyMap<string, VerifiedHostedInstallationEntry>;
}

export interface HostedWeb2ServiceDependencies {
  /** Pinned Ed25519 trust anchor for the signed installation registry. */
  registryTrust: TrustAnchor;
  /** Private file (0600 in a 0700 directory) containing the signed registry. */
  registryFile?: string;
  /** Already-loaded signed registry record (mutually exclusive with registryFile). */
  registry?: SignedRecord<HostedInstallationRegistryDocument>;
  /** Resolve authenticated verifier and issuer ports for a verified entry.
   * Must fail closed whenever authenticated dependencies are unavailable. */
  resolvePorts(entry: VerifiedHostedInstallationEntry): HostedOriginPorts;
}

function assertPrivateRegistryPath(path: string) {
  assert(
    typeof path === "string" &&
      isAbsolute(path) &&
      normalize(path) === path &&
      path !== "/",
    "hosted_registry_path_invalid",
  );
}

/** Cryptographically verify a signed hosted installation registry and validate
 * every installation's OriginScope, pairwise trust independence, and
 * deterministic expectedOrigin. */
export function verifyHostedInstallationRegistry(
  record: SignedRecord<HostedInstallationRegistryDocument>,
  trust: TrustAnchor,
): VerifiedHostedInstallationRegistry {
  const pinnedTrust = structuredClone(trust);
  const body = verifyRecord(record, pinnedTrust);
  const root = object(body);
  exact(root, ["schema", "installations"]);
  assert(
    root.schema === "pirate.web2-hosted-installation-registry/1",
    "hosted_registry_schema_invalid",
  );
  assert(
    Array.isArray(root.installations) && root.installations.length > 0,
    "hosted_registry_empty",
  );

  const installations = new Map<string, VerifiedHostedInstallationEntry>();
  const origins = new Set<string>();

  for (const rawEntry of root.installations) {
    const entryObj = object(rawEntry);
    exact(entryObj, ["installationId", "expectedOrigin", "scope"]);
    assert(
      typeof entryObj.installationId === "string" &&
        entryObj.installationId.length > 0,
      "hosted_registry_installation_invalid",
    );
    assert(
      typeof entryObj.expectedOrigin === "string" &&
        entryObj.expectedOrigin.length > 0,
      "hosted_registry_expected_origin_invalid",
    );
    const scopeObj = object(entryObj.scope);
    exact(scopeObj, [
      "policy",
      "zone",
      "installation",
      "issuer",
      "verifier",
      "authorities",
    ]);
    const parsedPolicy = parsePolicyDocument(scopeObj.policy);
    const validated = originScope({
      policy: parsedPolicy,
      zone: scopeObj.zone as string,
      installation: scopeObj.installation as OriginScope["installation"],
      issuer: scopeObj.issuer as TrustAnchor,
      verifier: scopeObj.verifier as TrustAnchor,
      authorities: scopeObj.authorities as OriginScope["authorities"],
    });
    const scopeAnchors: TrustAnchor[] = [
      validated.scope.issuer,
      validated.scope.verifier,
      validated.scope.installation.trust,
      ...validated.kinds.map((kind) => validated.scope.authorities[kind]!),
    ];
    for (const anchor of scopeAnchors) {
      assertIndependentTrustAnchors(pinnedTrust, anchor);
    }

    assert(
      entryObj.installationId === validated.scope.installation.id,
      "hosted_registry_installation_mismatch",
    );
    const computedOrigin = hostedInstallationOrigin(validated.scope);
    assert(
      entryObj.expectedOrigin === computedOrigin,
      "hosted_registry_expected_origin_mismatch",
    );

    assert(
      !installations.has(entryObj.installationId),
      "hosted_registry_duplicate_installation",
    );
    assert(
      !origins.has(computedOrigin),
      "hosted_registry_duplicate_origin",
    );
    origins.add(computedOrigin);
    installations.set(entryObj.installationId, {
      installationId: entryObj.installationId,
      expectedOrigin: computedOrigin,
      scope: validated.scope,
      kinds: validated.kinds,
    });
  }

  return { trust: pinnedTrust, installations };
}

/** Read and cryptographically verify a private hosted installation registry
 * file (0600 inside a 0700 directory). */
export async function readPrivateHostedInstallationRegistry(
  registryFile: string,
  trust: TrustAnchor,
): Promise<VerifiedHostedInstallationRegistry> {
  assertPrivateRegistryPath(registryFile);
  await privateDirectory(dirname(registryFile));
  const record = await readPrivateJSON<
    SignedRecord<HostedInstallationRegistryDocument>
  >(registryFile, 16 * 1024 ** 2);
  return verifyHostedInstallationRegistry(record, trust);
}

/** Build a fail-closed SelectWeb2HostedOrigin callback backed by a verified
 * installation registry and an authenticated port resolver. */
export function createHostedOriginSelector(
  registry: VerifiedHostedInstallationRegistry,
  resolvePorts: (entry: VerifiedHostedInstallationEntry) => HostedOriginPorts,
): SelectWeb2HostedOrigin {
  assert(
    typeof resolvePorts === "function",
    "hosted_origin_ports_resolver_required",
  );
  return (installationId: string) => {
    const entry = registry.installations.get(installationId);
    assert(entry, "hosted_installation_not_registered");
    const owned = ownHostedOriginPorts(resolvePorts(entry));
    assert(owned, "hosted_origin_ports_required");
    if (owned.expectedOrigin !== undefined) {
      assert.equal(
        owned.expectedOrigin,
        entry.expectedOrigin,
        "hosted_origin_expected_mismatch",
      );
    }
    assert.equal(
      owned.issuer.zone,
      entry.scope.zone,
      "hosted_origin_zone_mismatch",
    );
    assert(
      owned.issuer.trust.keyId === entry.scope.issuer.keyId &&
        canonicalPublicKeyIdentity(owned.issuer.trust) ===
          canonicalPublicKeyIdentity(entry.scope.issuer),
      "hosted_origin_issuer_trust_mismatch",
    );
    assert(
      owned.verifier.trust.keyId === entry.scope.verifier.keyId &&
        canonicalPublicKeyIdentity(owned.verifier.trust) ===
          canonicalPublicKeyIdentity(entry.scope.verifier),
      "hosted_origin_verifier_trust_mismatch",
    );
    assert.deepEqual(
      [...owned.verifier.kinds].sort(),
      [...entry.kinds].sort(),
      "hosted_origin_kinds_mismatch",
    );
    const pinned = { ...owned, expectedOrigin: entry.expectedOrigin };
    for (const kind of entry.kinds) {
      requireHostedOriginPorts(pinned, kind);
    }
    return pinned;
  };
}

async function resolveHostedSelector(
  dependencies: HostedWeb2ServiceDependencies,
): Promise<SelectWeb2HostedOrigin> {
  assert(
    dependencies && typeof dependencies === "object",
    "hosted_service_dependencies_required",
  );
  assert(
    typeof dependencies.resolvePorts === "function",
    "hosted_origin_ports_resolver_required",
  );
  const hasFile = dependencies.registryFile !== undefined;
  const hasRecord = dependencies.registry !== undefined;
  assert(hasFile !== hasRecord, "hosted_registry_source_required");
  const verified = hasFile
    ? await readPrivateHostedInstallationRegistry(
        dependencies.registryFile!,
        dependencies.registryTrust,
      )
    : verifyHostedInstallationRegistry(
        dependencies.registry!,
        dependencies.registryTrust,
      );
  return createHostedOriginSelector(verified, dependencies.resolvePorts);
}

/** Verify the hosted installation registry, build its selector, and open
 * verified foreground Web2 service inputs on the actual Linux startup path. */
export async function openHostedWeb2ServiceInputs(
  config: Web2LocalInstallationConfiguration,
  configurationFile: string,
  dependencies: HostedWeb2ServiceDependencies,
) {
  const selectHostedOrigin = await resolveHostedSelector(dependencies);
  return openWeb2ServiceInputs(config, configurationFile, selectHostedOrigin);
}

/** Verify the hosted installation registry and launch the paired Linux Web2
 * local installation in hosted naming mode. */
export async function launchHostedWeb2LocalInstallation(
  config: Web2LocalInstallationConfiguration,
  configurationFile: string,
  dependencies: HostedWeb2ServiceDependencies,
  signal?: AbortSignal,
) {
  const selectHostedOrigin = await resolveHostedSelector(dependencies);
  return launchWeb2LocalInstallation(
    config,
    configurationFile,
    signal,
    selectHostedOrigin,
  );
}

/** Verify the hosted installation registry and run the persistent Linux Web2
 * host service in hosted naming mode. Ordinary CLI callers remain unchanged. */
export async function runHostedWeb2Service(
  configurationFile: string,
  dependencies: HostedWeb2ServiceDependencies,
) {
  const selectHostedOrigin = await resolveHostedSelector(dependencies);
  return runWeb2Service(configurationFile, selectHostedOrigin);
}
