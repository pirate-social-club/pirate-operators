import assert from "node:assert/strict";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostedOriginOriginal } from "../apps/community-wizard/server/web2-hosted-origin.ts";
import {
  verifyRecord,
} from "../deploy/linux/installed-records.ts";
import {
  createHostedOriginSelector,
  readPrivateHostedInstallationRegistry,
  verifyHostedInstallationRegistry,
  type HostedInstallationRegistryDocument,
  type HostedWeb2ServiceDependencies,
} from "../deploy/linux/web2-hosted-service.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import { hashJson } from "../packages/community/common.ts";
import { hostedInstallationOrigin } from "../services/hosted-origin-issuer.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import {
  fixtureOriginSigner,
  pairedNamedOrigin,
} from "./fixtures/paired-named-origin.ts";
import { hostedOriginFixture } from "./fixtures/web2-hosted-origin.ts";
import { web2Owner } from "./fixtures/web2-first-song-chain.ts";

async function provisionHostedStartup(
  t: TestContext,
  kind: "ens" | "hns",
  name?: string,
) {
  const f = await hostedOriginFixture(t);
  const installationId = f.inputs.hostInstallationId!;
  const named = await pairedNamedOrigin(
    f.directory,
    f.inputs.policy,
    installationId,
    kind,
    f.inputs.clock,
    name ? { name } : undefined,
  );
  const releaseSigner = fixtureOriginSigner("release");
  const registrySigner = fixtureOriginSigner("hosted-registry");
  const registryDoc: HostedInstallationRegistryDocument = {
    schema: "pirate.web2-hosted-installation-registry/1",
    installations: [
      {
        installationId,
        expectedOrigin: named.origin,
        scope: {
          ...named.scope,
          policy: policyDocument(named.scope.policy),
        },
      },
    ],
  };
  const signedRegistry = registrySigner.sign(registryDoc);
  const registryDir = join(f.directory, "hosted-registry");
  await mkdir(registryDir, { mode: 0o700 });
  const registryFile = join(registryDir, "installations.json");
  await writeFile(registryFile, JSON.stringify(signedRegistry), {
    mode: 0o600,
  });

  const binding = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    graph: { installationId },
    bootstrapArtifactDigest: "1".repeat(64),
    bootstrapSourceDigest: "2".repeat(64),
    origin: named.origin,
    ingress: named.ingress,
  };
  const cfg = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId,
    trust: releaseSigner.trust,
    bootstrap: releaseSigner.sign({
      schema: "pirate.linux-web2-bootstrap-release/1",
      artifactDigest: binding.bootstrapArtifactDigest,
      sourceDigest: binding.bootstrapSourceDigest,
    }),
    bindingPolicy: releaseSigner.sign(binding),
    controlDirectory: join(f.directory, "absent-control"),
    keyAuthenticationFile: join(f.directory, "unused"),
    keyAgent: { socket: "/unused", web2SigningDirectory: "/unused" },
    managedInputsFile: "/unused",
    managedInputsTrust: releaseSigner.trust,
    rpcTransportUrl: f.inputs.deployment.rpcUrl,
    signingOrigin: "https://signing.example",
    wizardDirectory: f.directory,
    media: { keyRef: "media", keyGeneration: 1 },
    speech: { keyRef: "speech", keyGeneration: 1 },
    dns: { serverIpv4: "203.0.113.10" },
    canonicalIngress: { port: 443, caFile: "/unused" },
    wizard: { policy: policyDocument(f.inputs.policy) },
  };

  const secretsDir = join(f.directory, "service-secrets");
  await mkdir(secretsDir, { mode: 0o700 });
  const backendFile = join(secretsDir, "backend.json");
  await writeFile(backendFile, JSON.stringify(cfg), { mode: 0o600 });

  const configurationFile = join(f.directory, "web2-local-installation.json");
  const runtimeProfileFile = join(f.directory, "runtime.json");
  const backendPath = fileURLToPath(
    new URL("../backend-production-web2.ts", import.meta.url),
  );
  await writeFile(
    runtimeProfileFile,
    JSON.stringify({
      schema: "pirate.linux-web2-runtime/1",
      installationId,
      backendConfigurationFile: backendPath,
      wizardDirectory: f.directory,
      pairingNonceDirectory: secretsDir,
      frontPort: 21011,
      innerPort: 21012,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    configurationFile,
    JSON.stringify({
      schema: "pirate.web2-local-installation/1",
      runtimeProfileFile,
      trust: releaseSigner.trust,
      release: {
        root: join(f.directory, "release"),
        execution: { nodeVersion: process.version },
        backend: backendPath,
      },
    }),
    { mode: 0o600 },
  );

  const hosted: HostedWeb2ServiceDependencies = {
    registryTrust: registrySigner.trust,
    registryFile,
    resolvePorts(entry) {
      assert.equal(entry.installationId, installationId);
      return named.ports;
    },
  };

  return {
    f,
    named,
    installationId,
    releaseSigner,
    registrySigner,
    registryDoc,
    signedRegistry,
    registryDir,
    registryFile,
    binding,
    cfg,
    backendFile,
    configurationFile,
    runtimeProfileFile,
    hosted,
  };
}

async function withInstalledServiceHooks<T>(
  run: (mod: {
    runWeb2Service: typeof import("../deploy/linux/web2-service.ts").runWeb2Service;
    runHostedWeb2Service: typeof import("../deploy/linux/web2-hosted-service.ts").runHostedWeb2Service;
    openHostedWeb2ServiceInputs: typeof import("../deploy/linux/web2-hosted-service.ts").openHostedWeb2ServiceInputs;
  }) => Promise<T>,
): Promise<T> {
  const tag = `?hosted-entry-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const serviceUrl = new URL("../deploy/linux/web2-service.ts" + tag, import.meta.url);
  const hostedUrl = new URL("../deploy/linux/web2-hosted-service.ts" + tag, import.meta.url);
  const nodePath = await realpath(process.execPath);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === hostedUrl.href && specifier === "./web2-service.ts") {
        return { shortCircuit: true, url: serviceUrl.href };
      }
      if (context.parentURL === serviceUrl.href && specifier === "./installed-release.ts") {
        const source = `
          export const verifyWeb2BootstrapRelease = record => record;
          export const installedExecutionPaths = record => ({
            node: ${JSON.stringify(nodePath)}, loader: "fixture-loader", backend: record.backend
          });
        `;
        return {
          shortCircuit: true,
          url: "data:text/javascript," + encodeURIComponent(source),
        };
      }
      return next(specifier, context);
    },
  });
  const previousFlags = process.execArgv;
  const { NODE_PATH, NODE_OPTIONS } = process.env;
  try {
    delete process.env.NODE_PATH;
    delete process.env.NODE_OPTIONS;
    process.execArgv = ["--import", "fixture-loader"];
    const serviceMod = await import(serviceUrl.href);
    const hostedMod = await import(hostedUrl.href);
    return await run({
      runWeb2Service: serviceMod.runWeb2Service,
      runHostedWeb2Service: hostedMod.runHostedWeb2Service,
      openHostedWeb2ServiceInputs: hostedMod.openHostedWeb2ServiceInputs,
    });
  } finally {
    if (NODE_PATH !== undefined) process.env.NODE_PATH = NODE_PATH;
    if (NODE_OPTIONS !== undefined) process.env.NODE_OPTIONS = NODE_OPTIONS;
    process.execArgv = previousFlags;
    hooks.deregister();
  }
}

test("authenticated installation registry refuses untrusted, tampered, duplicate, or drifted records", async (t) => {
  const {
    named,
    installationId,
    registrySigner,
    registryDoc,
    signedRegistry,
    registryDir,
    registryFile,
  } = await provisionHostedStartup(t, "ens");
  const rogue = fixtureOriginSigner("rogue");

  // Untrusted signer
  assert.throws(
    () => verifyHostedInstallationRegistry(signedRegistry, rogue.trust),
    /record_issuer_mismatch/,
  );

  // Tampered expectedOrigin after signing
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        {
          ...signedRegistry,
          body: {
            ...registryDoc,
            installations: [
              {
                ...registryDoc.installations[0]!,
                expectedOrigin: "https://sibling.hosted.example",
              },
            ],
          },
        },
        registrySigner.trust,
      ),
    /record_signature_invalid/,
  );

  // Signed record attempting to override deterministic expectedOrigin
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        registrySigner.sign({
          ...registryDoc,
          installations: [
            {
              ...registryDoc.installations[0]!,
              expectedOrigin: "https://sibling.hosted.example",
            },
          ],
        }),
        registrySigner.trust,
      ),
    /hosted_registry_expected_origin_mismatch/,
  );

  // Signed record with mismatched installationId vs scope.installation.id
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        registrySigner.sign({
          ...registryDoc,
          installations: [
            {
              ...registryDoc.installations[0]!,
              installationId: "other-host",
            },
          ],
        }),
        registrySigner.trust,
      ),
    /hosted_registry_installation_mismatch/,
  );

  // Empty registry
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        registrySigner.sign({
          schema: "pirate.web2-hosted-installation-registry/1",
          installations: [],
        }),
        registrySigner.trust,
      ),
    /hosted_registry_empty/,
  );

  // Duplicate installationId
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        registrySigner.sign({
          schema: "pirate.web2-hosted-installation-registry/1",
          installations: [
            registryDoc.installations[0]!,
            registryDoc.installations[0]!,
          ],
        }),
        registrySigner.trust,
      ),
    /hosted_registry_duplicate_installation/,
  );

  // Registry trust reusing an OriginScope trust anchor
  const reusedIssuer = fixtureOriginSigner("issuer");
  const reusedScope = { ...named.scope, issuer: reusedIssuer.trust };
  assert.throws(
    () =>
      verifyHostedInstallationRegistry(
        reusedIssuer.sign({
          schema: "pirate.web2-hosted-installation-registry/1",
          installations: [
            {
              ...registryDoc.installations[0]!,
              expectedOrigin: hostedInstallationOrigin(reusedScope),
              scope: {
                ...registryDoc.installations[0]!.scope,
                issuer: reusedIssuer.trust,
              },
            },
          ],
        }),
        reusedIssuer.trust,
      ),
    /separate_independent_custody_/,
  );

  // Relative or non-private registryFile path
  await assert.rejects(
    readPrivateHostedInstallationRegistry("installations.json", registrySigner.trust),
    /hosted_registry_path_invalid/,
  );
  await chmod(registryFile, 0o644);
  await assert.rejects(
    readPrivateHostedInstallationRegistry(registryFile, registrySigner.trust),
    /private_/,
  );
  await chmod(registryFile, 0o600);
  await chmod(registryDir, 0o755);
  await assert.rejects(
    readPrivateHostedInstallationRegistry(registryFile, registrySigner.trust),
    /private_/,
  );
  await chmod(registryDir, 0o700);

  // Selector fails closed for unknown installation and drifted ports
  const verified = await readPrivateHostedInstallationRegistry(
    registryFile,
    registrySigner.trust,
  );
  const selector = createHostedOriginSelector(verified, () => named.ports);
  assert.throws(
    () => selector("unknown-installation"),
    /hosted_installation_not_registered/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => undefined!)(installationId),
    /hosted_origin_ports_required/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => ({
        ...named.ports,
        issuer: { ...named.ports.issuer, zone: "other.example" },
      }))(installationId),
    /hosted_origin_zone_mismatch/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => ({
        ...named.ports,
        issuer: { ...named.ports.issuer, trust: rogue.trust },
      }))(installationId),
    /hosted_origin_issuer_trust_mismatch/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => ({
        ...named.ports,
        verifier: { ...named.ports.verifier, trust: rogue.trust },
      }))(installationId),
    /hosted_origin_verifier_trust_mismatch/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => ({
        ...named.ports,
        verifier: { ...named.ports.verifier, kinds: ["ens", "hns"] },
      }))(installationId),
    /hosted_origin_kinds_mismatch/,
  );
  assert.throws(
    () =>
      createHostedOriginSelector(verified, () => ({
        ...named.ports,
        expectedOrigin: "https://sibling.hosted.example",
      }))(installationId),
    /hosted_origin_expected_mismatch/,
  );
  assert.equal(named.count(), 0);
});

test("hosted Linux startup fails closed when dependencies are missing or mismatched while ordinary Web2 stays unchanged", async (t) => {
  const {
    named,
    registrySigner,
    registryFile,
    signedRegistry,
    binding,
    cfg,
    backendFile,
    configurationFile,
    hosted,
    releaseSigner,
  } = await provisionHostedStartup(t, "ens");

  await withInstalledServiceHooks(
    async ({ runWeb2Service, runHostedWeb2Service }) => {
      // Ordinary CLI/service path works without any hosted registry or selector
      // (stops only at the intentionally absent control directory).
      await assert.rejects(runWeb2Service(configurationFile), {
        code: "ENOENT",
        path: cfg.controlDirectory,
      });

      // Missing registry source fails closed before touching control lock.
      await assert.rejects(
        runHostedWeb2Service(configurationFile, {
          registryTrust: registrySigner.trust,
          resolvePorts: hosted.resolvePorts,
        }),
        /hosted_registry_source_required/,
      );

      // Both registryFile and registry provided is refused.
      await assert.rejects(
        runHostedWeb2Service(configurationFile, {
          ...hosted,
          registry: signedRegistry,
        }),
        /hosted_registry_source_required/,
      );

      // Missing resolvePorts fails closed.
      await assert.rejects(
        runHostedWeb2Service(configurationFile, {
          registryTrust: registrySigner.trust,
          registryFile,
          resolvePorts: undefined!,
        }),
        /hosted_origin_ports_resolver_required/,
      );

      // Unavailable authenticated dependency fails closed before control acquisition.
      await assert.rejects(
        runHostedWeb2Service(configurationFile, {
          registryTrust: registrySigner.trust,
          registryFile,
          resolvePorts() {
            throw new Error("hosted_observer_unavailable");
          },
        }),
        /hosted_observer_unavailable/,
      );

      // Valid authenticated registry + ports reaches control acquisition on the real startup path.
      await assert.rejects(runHostedWeb2Service(configurationFile, hosted), {
        code: "ENOENT",
        path: cfg.controlDirectory,
      });

      // Mismatched signed bindingPolicy origin is refused before control acquisition.
      await writeFile(
        backendFile,
        JSON.stringify({
          ...cfg,
          bindingPolicy: releaseSigner.sign({
            ...binding,
            origin: "https://sibling.hosted.example",
            ingress: {
              ...binding.ingress,
              origin: "https://sibling.hosted.example",
            },
          }),
        }),
        { mode: 0o600 },
      );
      await assert.rejects(
        runHostedWeb2Service(configurationFile, hosted),
        /web2_binding_origin_changed/,
      );

      // Ambient Node loader environment variable is refused on the hosted startup path.
      process.env.NODE_OPTIONS = "--no-warnings";
      try {
        await assert.rejects(
          runHostedWeb2Service(configurationFile, hosted),
          /ambient_node_loader_refused/,
        );
      } finally {
        delete process.env.NODE_OPTIONS;
      }
    },
  );
  assert.equal(named.count(), 0);
});

const hostedStartupCases: ReadonlyArray<{
  kind: "ens" | "hns";
  name?: string;
  label: string;
}> = [
  { kind: "ens", label: "ens" },
  { kind: "hns", label: "hns" },
  { kind: "hns", name: "records.sound", label: "hns child (records.sound)" },
];

for (const { kind, name, label } of hostedStartupCases) {
  test(
    label +
      " hosted Linux startup verifies trust and preserves reservation across restart",
    async (t) => {
      const {
        f,
        named,
        installationId,
        cfg,
        configurationFile,
        registrySigner,
        registryFile,
        hosted,
      } = await provisionHostedStartup(t, kind, name);

      // Startup 1: authenticate persisted registry file and verify through the actual Linux startup path.
      await withInstalledServiceHooks(async ({ runHostedWeb2Service }) => {
        await assert.rejects(runHostedWeb2Service(configurationFile, hosted), {
          code: "ENOENT",
          path: cfg.controlDirectory,
        });
      });

      const admitFromDisk = async () => {
        const verified = await readPrivateHostedInstallationRegistry(
          registryFile,
          registrySigner.trust,
        );
        const select = createHostedOriginSelector(verified, hosted.resolvePorts);
        return validateProductionWeb2BootstrapConfiguration(cfg, select);
      };

      f.inputs.hostedOrigin = (await admitFromDisk()).hostedOrigin;
      const firstBoot = await f.restart();
      assert.deepEqual(firstBoot.supportedCommunityAddresses, [kind]);
      assert.equal(named.count(), 0);

      const controller = web2Owner.address.toLowerCase();
      const prepared = await f.prepare(named.address, { controller });
      assert.equal(prepared.selection?.origin, named.origin);
      assert.equal(new URL(prepared.selection!.origin).protocol, "https:");
      assert.equal(named.count(), 1);

      const persisted = (await f.read()) as {
        hostedOrigin?: HostedOriginOriginal;
        request?: { originOperationId?: string };
      };
      assert.ok(persisted.hostedOrigin);
      const { binding, verification, allocation } = persisted.hostedOrigin;
      assert.ok(allocation);
      assert.equal(binding.schema, "pirate.community-origin-binding/1");
      assert.deepEqual(binding.communityAddress, named.address);
      assert.equal(binding.displayName, named.address.name);
      assert.equal(binding.controller, controller);
      assert.equal(binding.hostInstallationId, installationId);
      assert.equal(binding.zone, named.scope.zone);

      const expectedOperationId = hashJson(binding);
      const verifiedName = verifyRecord(verification, named.scope.verifier);
      assert.equal(verifiedName.schema, "pirate.verified-community-name/1");
      assert.equal(verifiedName.operationId, expectedOperationId);

      const allocatedOrigin = verifyRecord(allocation, named.scope.issuer);
      assert.equal(allocatedOrigin.schema, "pirate.allocated-community-origin/1");
      assert.equal(allocatedOrigin.operationId, expectedOperationId);
      assert.equal(allocatedOrigin.origin, named.origin);
      assert.equal(new URL(allocatedOrigin.origin).protocol, "https:");
      assert.equal(persisted.request?.originOperationId, expectedOperationId);

      // Restart 2: re-read the persisted signed registry from disk, re-verify startup,
      // and confirm identical selection and persisted binding with zero duplicate reservation.
      await withInstalledServiceHooks(async ({ runHostedWeb2Service }) => {
        await assert.rejects(runHostedWeb2Service(configurationFile, hosted), {
          code: "ENOENT",
          path: cfg.controlDirectory,
        });
      });
      f.inputs.hostedOrigin = (await admitFromDisk()).hostedOrigin;
      const secondBoot = await f.restart();
      assert.deepEqual(secondBoot.supportedCommunityAddresses, [kind]);
      assert.deepEqual(secondBoot.selection, prepared.selection);
      assert.deepEqual((await f.read()).hostedOrigin, persisted.hostedOrigin);
      assert.equal(named.count(), 1);

      // Restart 3 (negative): tampering with the persisted registry fails closed on restart.
      const tampered = JSON.parse(
        await (await import("node:fs/promises")).readFile(registryFile, "utf8"),
      );
      tampered.body.installations[0].expectedOrigin =
        "https://tampered.hosted.example";
      await writeFile(registryFile, JSON.stringify(tampered), { mode: 0o600 });
      await withInstalledServiceHooks(async ({ runHostedWeb2Service }) => {
        await assert.rejects(
          runHostedWeb2Service(configurationFile, hosted),
          /record_signature_invalid/,
        );
      });
      assert.equal(named.count(), 1);
    },
  );
}
