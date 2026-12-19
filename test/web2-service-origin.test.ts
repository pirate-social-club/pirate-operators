import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as backend from "../backend-production-web2.ts";
import {
  createProductionWeb2BootstrapInputs,
  validateProductionWeb2BootstrapConfiguration,
} from "../deploy/linux/web2-production-bootstrap.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import {
  fixtureOriginSigner,
  pairedNamedOrigin,
} from "./fixtures/paired-named-origin.ts";
import { hostedOriginFixture } from "./fixtures/web2-hosted-origin.ts";
import { web2Owner } from "./fixtures/web2-first-song-chain.ts";

async function provision(t: TestContext, kind: "ens" | "hns") {
  const f = await hostedOriginFixture(t);
  const installationId = f.inputs.hostInstallationId!;
  const named = await pairedNamedOrigin(
    f.directory,
    f.inputs.policy,
    installationId,
    kind,
    f.inputs.clock,
  );
  const { trust, sign } = fixtureOriginSigner("release");
  const binding = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    graph: { installationId, applicationBindings: [], secretBindings: [], actors: [] },
    target: { installationId },
    bootstrapArtifactDigest: "1".repeat(64),
    bootstrapSourceDigest: "2".repeat(64),
    origin: named.origin,
    ingress: named.ingress,
  };
  const cfg = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId,
    trust,
    bootstrap: sign({
      schema: "pirate.linux-web2-bootstrap-release/1",
      artifactDigest: binding.bootstrapArtifactDigest,
      sourceDigest: binding.bootstrapSourceDigest,
    }),
    bindingPolicy: sign(binding),
    controlDirectory: join(f.directory, "absent-control"),
    keyAuthenticationFile: join(f.directory, "unused"),
    keyAgent: { socket: "/unused", web2SigningDirectory: "/unused" },
    managedInputsFile: "/unused",
    managedInputsTrust: trust,
    rpcTransportUrl: f.inputs.deployment.rpcUrl,
    signingOrigin: "https://signing.example",
    wizardDirectory: f.directory,
    media: { keyRef: "media", keyGeneration: 1 },
    speech: { keyRef: "speech", keyGeneration: 1 },
    dns: { serverIpv4: "203.0.113.10" },
    canonicalIngress: { port: 443, caFile: "/unused" },
    wizard: { policy: policyDocument(f.inputs.policy) },
  };
  return { f, named, cfg, binding, sign };
}

for (const kind of ["ens", "hns"] as const)
  test(
    kind +
      " service admission pins a single kind and reservation across reopen",
    async (t) => {
      const { f, named, cfg } = await provision(t, kind);
      const admit = () =>
        validateProductionWeb2BootstrapConfiguration(
          cfg,
          named.forInstallation,
        );
      f.inputs.hostedOrigin = (await admit()).hostedOrigin;
      assert.deepEqual((await f.restart()).supportedCommunityAddresses, [kind]);
      assert.equal(named.count(), 0);
      const prepared = await f.prepare(named.address, {
        controller: web2Owner.address.toLowerCase(),
      });
      assert.equal(
        prepared.selection?.origin,
        cfg.bindingPolicy.body.ingress.origin,
      );
      f.inputs.hostedOrigin = (await admit()).hostedOrigin;
      assert.deepEqual((await f.restart()).selection, prepared.selection);
      assert.equal(named.count(), 1);
    },
  );

test("installed backend refuses mismatched named service inputs before control acquisition", async (t) => {
  const { f, named, cfg, binding, sign } = await provision(t, "ens");
  const previous = process.argv;
  t.after(() => {
    process.argv = previous;
  });
  process.argv = [
    ...previous.slice(0, 2),
    join(f.directory, "unrelated", "other.json"),
  ];
  const dir = join(f.directory, "service-secrets");
  await mkdir(dir, { mode: 0o700 });
  const file = join(dir, "backend.json");
  const save = (value: unknown) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await save(cfg);
  // Simulate only the installed release and pinned loader. Exercise the real
  // service, signed backend policy and selector with an unrelated CLI path.
  const configurationFile = join(f.directory, "web2-local-installation.json");
  const runtimeProfileFile = join(f.directory, "runtime.json");
  const backendPath = fileURLToPath(new URL("../backend-production-web2.ts", import.meta.url));
  await writeFile(runtimeProfileFile, JSON.stringify({
    schema: "pirate.linux-web2-runtime/1",
    installationId: cfg.installationId,
    backendConfigurationFile: backendPath,
    wizardDirectory: f.directory,
    pairingNonceDirectory: dir,
    frontPort: 21001,
    innerPort: 21002,
  }), { mode: 0o600 });
  await writeFile(configurationFile, JSON.stringify({
    schema: "pirate.web2-local-installation/1",
    runtimeProfileFile,
    trust: cfg.trust,
    release: {
      root: join(f.directory, "release"),
      execution: { nodeVersion: process.version },
      backend: backendPath,
    },
  }), { mode: 0o600 });
  const service = new URL("../deploy/linux/web2-service.ts?programmatic", import.meta.url);
  const nodePath = await realpath(process.execPath);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === service.href && specifier === "./installed-release.ts") {
        const source = `
          export const verifyWeb2BootstrapRelease = record => record;
          export const installedExecutionPaths = record => ({
            node: ${JSON.stringify(nodePath)}, loader: "fixture-loader", backend: record.backend
          });
        `;
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  const previousFlags = process.execArgv;
  const { NODE_PATH, NODE_OPTIONS } = process.env;
  try {
    delete process.env.NODE_PATH;
    delete process.env.NODE_OPTIONS;
    const { runWeb2Service } = await import(service.href);
    process.execArgv = ["--import", "fixture-loader"];
    await assert.rejects(runWeb2Service(configurationFile), {
      code: "ENOENT", path: cfg.controlDirectory,
    });
    await assert.rejects(
      runWeb2Service(configurationFile, () => ({
        ...named.ports, expectedOrigin: "https://sibling.hosted.example",
      })),
      /web2_binding_origin_changed/,
    );
  } finally {
    if (NODE_PATH !== undefined) process.env.NODE_PATH = NODE_PATH;
    if (NODE_OPTIONS !== undefined) process.env.NODE_OPTIONS = NODE_OPTIONS;
    process.execArgv = previousFlags;
    hooks.deregister();
  }

  assert.equal(
    (await validateProductionWeb2BootstrapConfiguration(cfg)).hostedOrigin,
    undefined,
  );
  const sibling = "https://sibling.hosted.example";
  const invalidPath = /installed_web2_service_configuration_required/;
  await assert.rejects(backend.createWeb2BootstrapInputs("backend.json"), invalidPath);
  await assert.rejects(
    backend.createHostedWeb2BootstrapInputs("backend.json", named.forInstallation),
    invalidPath,
  );
  const open = backend.createHostedWeb2BootstrapInputs.bind(null, file);
  await assert.rejects(
    open(() => ({ ...named.ports, expectedOrigin: sibling })),
    /web2_binding_origin_changed/,
  );
  await assert.rejects(
    open(() => ({
      ...named.ports,
      expectedOrigin: named.origin,
      verifier: undefined!,
    })),
    /web2_hosted_origin_required/,
  );
  await assert.rejects(
    open(() => ({
      ...named.ports,
      expectedOrigin: named.origin,
      issuer: { ...named.ports.issuer, zone: "other.example" },
    })),
    /web2_origin_zone_invalid/,
  );
  await assert.rejects(
    open(() => ({
      ...named.ports,
      expectedOrigin: named.origin,
      verifier: { ...named.ports.verifier, kinds: [] },
    })),
    /web2_hosted_origin_required/,
  );
  await assert.rejects(
    createProductionWeb2BootstrapInputs(
      file,
      {
        dnsResolver: {
          resolve4: async () => [],
          resolve6: async () => [],
          resolveTxt: async () => [],
        },
      },
      named.forInstallation,
    ),
    /web2_address_mode_conflict/,
  );
  // Both admitted paths stop at the intentionally absent private host directory.
  const stopped = { code: "ENOENT", path: cfg.controlDirectory };
  await assert.rejects(open(named.forInstallation), stopped);
  await assert.rejects(backend.createWeb2BootstrapInputs(file), stopped);
  await save({
    ...cfg,
    bindingPolicy: sign({
      ...binding,
      ingress: { ...binding.ingress, origin: sibling },
    }),
  });
  await assert.rejects(
    open(named.forInstallation),
    /web2_binding_origin_changed/,
  );
  await save({
    ...cfg,
    bindingPolicy: {
      ...cfg.bindingPolicy,
      body: { ...binding, origin: sibling },
    },
  });
  await assert.rejects(
    open(() => assert.fail("unverified installation lookup")),
    /record_signature_invalid/,
  );
  await save({ ...cfg, hostedOrigin: { expectedOrigin: named.origin } });
  await assert.rejects(
    backend.createWeb2BootstrapInputs(file),
    /production_web2_configuration_keys_changed/,
  );
  assert.equal(named.count(), 0);
});
