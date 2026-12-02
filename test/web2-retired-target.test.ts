import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRetiredWeb2Target } from "../deploy/linux/web2-installation-reselection.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import type { LinuxWeb2PlanSummary } from "../packages/community-setup/linux-web2-profile.ts";
import { availablePort } from "./fixtures/linux-web2-installation.ts";

test("retirement uses the exact prior signed policy and inspects both generations' data", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web2-retired-target-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = [
    "database",
    "objects",
    "jobs",
    "scheduler",
    "readiness",
    "configuration",
    "new-database",
  ];
  for (const dir of directories) await mkdir(join(root, dir), { mode: 0o700 });
  const installationId = "installation-fixture",
    scope = "1".repeat(64);
  const digest = "a".repeat(64),
    release = `0x${digest}` as const;
  const path = (name: string) => join(root, name);
  const httpPort = await availablePort();
  let httpsPort = await availablePort();
  while (httpsPort === httpPort) httpsPort = await availablePort();
  const origin = "https://community.test";
  const original: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    generation: 13,
    issuedAt: 1,
    expiresAt: 2,
    bootstrapArtifactDigest: release,
    bootstrapSourceDigest: release,
    hostFingerprint: "host",
    origin,
    currentAdmissionFile: path("admission.json"),
    bindingDirectory: path("configuration"),
    nativeRuntimeDirectory: root,
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin,
      upstream: "https://127.0.0.1:455",
      upstreamServerName: "upstream.test",
      upstreamCaFile: path("ca"),
      upstreamCaSha256: digest,
      executable: path("caddy"),
      executableSha256: digest,
      configurationFile: path("Caddyfile"),
      dataDirectory: root,
      httpPort,
      httpsPort,
      tls: { kind: "local-fixture-ca" },
    },
    target: {
      installationId,
      daemonId: "fixture",
      docker: path("docker"),
      dockerSha256: digest,
      socket: path("docker.sock"),
      dockerConfig: root,
      stateRoot: root,
      maintenanceDirectory: root,
      resourceDirectory: root,
      outputDirectory: root,
      cwd: root,
      environment: {},
      hostWriters: [],
      allowedReadOnlyRoots: [],
      allowedWritableRoots: [root],
      containers: [
        {
          key: "application",
          name: "fixture",
          imageId: "sha256:" + digest,
          configurationDigest: digest,
          ingress: false,
          user: "1000:1000",
          argv: [],
          roles: ["application"],
          network: digest,
          ports: [],
          mounts: [{ source: root, target: "/state", readOnly: false }],
        },
      ],
    },
    graph: {
      installationId,
      durableScope: scope,
      releaseRoot: root,
      schemaPath: path("schema"),
      stateRoots: Object.fromEntries(directories.slice(0, -1).map((name) => [name, path(name)])),
      socket: path("app.sock"),
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: {},
      maintenanceConfiguration: {},
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1",
      tls: { keyFile: path("key"), certificateFile: path("cert") },
      migrationPlanFile: path("migration"),
      probePlanFile: path("probe"),
      readbackKeyFile: path("readback"),
    },
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "fixture-issuer",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const signed = signRecord(original, trust, privateKey.export({ type: "pkcs8", format: "der" }));
  const selected = path("prior-policy.json");
  await writeFile(selected, JSON.stringify(signed), { mode: 0o600 });
  const current = structuredClone(original);
  current.generation++;
  current.retiredBindingPolicyFile = selected;
  current.retiredBindingPolicyDigest = canonicalDigest(signed);
  current.graph.stateRoots.database = path("new-database");
  const prior: LinuxWeb2PlanSummary = {
    installationId,
    planId: "plan",
    planDigest: digest,
    binding: {
      generation: 13,
      planId: "plan",
      durableScope: scope,
      releaseArtifactDigest: release,
      releaseSourceDigest: release,
      hostFingerprint: "host",
      targetDigest: web2TargetDigest(original.target, original.ingress, original.nativeRuntimeDirectory),
    },
    summary: {
      communityId: release,
      name: "Community",
      origin,
      controller: "controller",
      publisher: "publisher",
      registrationTransaction: release,
      verifiedListing: false,
      namesEnabled: false,
      learningEnabled: false,
      danceEnabled: false,
    },
  };
  const verify = () => checkRetiredWeb2Target(current, prior, trust);
  await verify();
  for (const dir of ["database", "new-database"]) {
    await writeFile(path(dir + "/remaining"), "occupied");
    await assert.rejects(verify);
    await rm(path(dir + "/remaining"));
  }
  const other = structuredClone(signed);
  other.body.graph.stateRoots.database = path("new-database");
  await writeFile(selected, JSON.stringify(other));
  await assert.rejects(verify);
  current.retiredBindingPolicyDigest = canonicalDigest(other);
  await assert.rejects(verify);
  await writeFile(selected, JSON.stringify(signed));
  current.retiredBindingPolicyDigest = canonicalDigest(signed);
  const correct = prior.binding.targetDigest;
  prior.binding.targetDigest = "0".repeat(64);
  await assert.rejects(verify);
  prior.binding.targetDigest = correct;
  current.target.containers[0]!.mounts = [];
  await assert.rejects(verify);
  current.target.containers = structuredClone(original.target.containers);
  await verify();
  delete current.retiredBindingPolicyFile;
  await assert.rejects(verify);
});
