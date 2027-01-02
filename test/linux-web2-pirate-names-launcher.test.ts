import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { fallbackUserName } from "../apps/web/src/shell/fallback-name.ts";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  renderFullNativeConfig,
  type NativeGraph,
} from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import {
  applyWeb2PirateNamesToGraph,
  assertDurablePirateNamesSigningKeyPath,
  assertDurablePirateNamesSigningKeyStorage,
  assertNoDirectPirateNamesGraphBindings,
  DEFAULT_PIRATE_NAMES_AUDIENCE,
  DEFAULT_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS,
  ensureWeb2PirateNamesSigningKey,
  exportWeb2PirateNamesIssuerEntry,
  LINUX_RAMFS_MAGIC,
  LINUX_TMPFS_MAGIC,
  PIRATE_NAMES_PROXY_CONFIG_BINDING,
  PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING,
  validateWeb2PirateNamesPolicy,
  verifyWeb2PirateNamesSecretCustody,
  WEB2_PIRATE_NAMES_POLICY_SCHEMA,
  type Web2PirateNamesPolicySelection,
} from "../deploy/linux/web2-pirate-names-release.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import type { V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import { isCanonicalSharedLabel } from "../packages/community-names/v4-codec.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { startPirateNameClaimServer } from "../services/pirate-name-claim-server.ts";
import type {
  PirateClaimSuggestionView,
  PirateClaimView,
  PirateNameMineView,
} from "../services/pirate-name-claim-service.ts";
import { leaseDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { ensureRfc1918Peer } from "./fixtures/rfc1918-peer.ts";

const execFileAsync = promisify(execFile);
const WORKSPACE_ROOT = process.cwd();

const MEMBER_KEY = ("0x" + "51".repeat(32)) as Hex;
const SECOND_MEMBER_KEY = ("0x" + "61".repeat(32)) as Hex;

// Exact golden digests computed on unmodified origin/main (dc53cbc6) before
// adding optional pirateNames fields, pinning byte-for-byte invariance.
const GOLDEN_ORIGIN_MAIN_POLICY_DIGEST =
  "8de8d795b99f7b48a4bca2aed50af5bf9b385347251a6501cf5a2d6d48948c0a";
const GOLDEN_ORIGIN_MAIN_GRAPH_DIGEST =
  "51076402f579bb29cad7c020dd9042b4dcdc10ffde244a094b7e00227213f4ea";
const GOLDEN_ORIGIN_MAIN_RENDERED_CONFIG_SHA256 =
  "b47697ebe47bad6c727f26d400928df92f319af470651ded9f8f657bb3e6efbb";
const GOLDEN_ORIGIN_MAIN_BOOTSTRAP_DIGEST =
  "84b1382df88593b8640d6b006d50159198cebf390197a76d07548cfa982d4d3b";

function shaHex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function shaFile(filePath: string): Promise<string> {
  return shaHex(await readFile(filePath));
}

async function reservePort(host = "127.0.0.1"): Promise<number> {
  const srv = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.serverName,
        ca: input.ca,
        agent: false,
        method: input.method ?? "GET",
        path: input.path,
        headers: { host: input.host, ...(input.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.setTimeout(25_000, () => req.destroy(new Error("https_call_timeout")));
    req.on("error", reject);
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`wait_timeout:${label}`);
}

async function restoreWritableDir(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritableDir(target);
      else if (entry.isFile()) await chmod(target, 0o600).catch(() => {});
    }
  } catch {
    // Best-effort cleanup for sealed release trees.
  }
}

function cookiePairFromSetCookie(
  setCookie: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const session = list.find((item) => item.includes("="));
  assert(session, "expected Set-Cookie header");
  return session.split(";")[0]!;
}

test("golden origin/main digest invariance, policy validation, host key custody, lost-key refusal, and CLI export", async (t) => {
  // 1. Golden digest check: policies, graphs, workerd config, and bootstrap
  // without pirateNames serialize and hash byte-for-byte as on origin/main.
  const goldenGraphBase: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    installationId: "inst-golden-origin-main",
    durableScope: "a".repeat(64),
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      configuration: "/var/lib/pirate/cfg",
      database: "/var/lib/pirate/db",
      objects: "/var/lib/pirate/obj",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/sched",
      readiness: "/var/lib/pirate/ready",
    },
    socket: "/run/user/1000/golden.sock",
    applicationBindings: [],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: "a".repeat(64) },
    maintenanceConfiguration: { scope: "a".repeat(64) },
    allowedOrigins: ["https://rpc.example.test"],
    secretBindings: [
      {
        name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
        path: "/var/lib/pirate/sec/publisher.key",
      },
    ],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/etc/ssl/key.pem", certificateFile: "/etc/ssl/cert.pem" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/etc/pirate/probe.json",
    readbackKeyFile: "/etc/pirate/readback.key",
  };
  const goldenPolicy: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: "inst-golden-origin-main",
    generation: 1,
    issuedAt: 1765152000000,
    expiresAt: 1765238400000,
    origin: "https://golden.example.test",
    hostFingerprint: "3".repeat(64),
    graph: goldenGraphBase,
    target: {
      installationId: "inst-golden-origin-main",
      daemonId: "golden-daemon",
      docker: "/usr/bin/docker",
      dockerSha256: "4".repeat(64),
      socket: "/run/docker.sock",
      dockerConfig: "/var/lib/pirate/docker",
      stateRoot: "/var/lib/pirate",
      maintenanceDirectory: "/var/lib/pirate/maint",
      resourceDirectory: "/var/lib/pirate/resources",
      outputDirectory: "/var/lib/pirate/raw",
      cwd: "/var/lib/pirate",
      environment: { HOME: "/var/lib/pirate" },
      hostWriters: [],
      allowedReadOnlyRoots: ["/opt/pirate/release"],
      allowedWritableRoots: ["/var/lib/pirate", "/var/lib/pirate/cfg"],
      containers: [],
    },
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin: "https://golden.example.test",
      upstream: "https://127.0.0.1:8443",
      upstreamServerName: "golden.example.test",
      upstreamCaFile: "/etc/ssl/cert.pem",
      upstreamCaSha256: "5".repeat(64),
      executable: "/usr/bin/caddy",
      executableSha256: "6".repeat(64),
      configurationFile: "/var/lib/pirate/Caddyfile",
      dataDirectory: "/var/lib/pirate/caddy",
      httpPort: 80,
      httpsPort: 443,
      tls: { kind: "local-fixture-ca" },
    },
    currentAdmissionFile: "/var/lib/pirate/cfg/web2-host-admission.json",
    bindingDirectory: "/var/lib/pirate/cfg",
    nativeRuntimeDirectory: "/run/user/1000/golden",
  };
  const goldenFullGraph: NativeGraph = {
    ...goldenGraphBase,
    directoryRuntimeBinding: '{"schema":"pirate.community-deployment/2"}',
  };
  const goldenBootstrap = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: "inst-golden-origin-main",
    controlDirectory: "/var/lib/pirate/control",
    bindingPolicy: { body: goldenPolicy, keyId: "k1", signature: "sig" },
  };

  assert.equal(Object.hasOwn(goldenPolicy, "pirateNames"), false);
  assert.equal(canonicalDigest(goldenPolicy), GOLDEN_ORIGIN_MAIN_POLICY_DIGEST);
  assert.equal(
    canonicalDigest(goldenFullGraph),
    GOLDEN_ORIGIN_MAIN_GRAPH_DIGEST,
  );
  assert.equal(
    shaHex(renderFullNativeConfig(goldenFullGraph, "serve", "1".repeat(64))),
    GOLDEN_ORIGIN_MAIN_RENDERED_CONFIG_SHA256,
  );
  assert.equal(
    canonicalDigest(goldenBootstrap),
    GOLDEN_ORIGIN_MAIN_BOOTSTRAP_DIGEST,
  );

  const absentResult = applyWeb2PirateNamesToGraph(goldenFullGraph, undefined);
  assert.equal(absentResult.pirateNamesEnabled, false);
  assert.equal(
    canonicalDigest(absentResult.graph),
    GOLDEN_ORIGIN_MAIN_GRAPH_DIGEST,
  );
  const disabledResult = applyWeb2PirateNamesToGraph(goldenFullGraph, {
    schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
    enabled: false,
  });
  assert.equal(disabledResult.pirateNamesEnabled, false);
  assert.equal(
    canonicalDigest(disabledResult.graph),
    GOLDEN_ORIGIN_MAIN_GRAPH_DIGEST,
  );
  await verifyWeb2PirateNamesSecretCustody(goldenFullGraph);

  // 2. Unit policy validation, strict HTTPS, token lifetime bounds, issuer == host.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pw2-names-unit-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const secDir = join(dir, "secrets");
  const pubDir = join(dir, "public");
  await mkdir(secDir, { mode: 0o700 });
  await mkdir(pubDir, { mode: 0o755 });
  const signingKeyFile = join(secDir, "pirate-names-issuer.pkcs8.pem");
  const publicKeyFile = join(pubDir, "pirate-names-issuer.spki.pem");
  const publisherKeyFile = join(secDir, "publisher.key");
  await writeFile(publisherKeyFile, `0x${"55".repeat(32)}\n`, { mode: 0o600 });

  const communityOrigin = "https://names-unit.example";
  const communityHost = "names-unit.example";
  const communityId = ("0x" + "ab".repeat(32)) as Hex;

  const validPolicy: Web2PirateNamesPolicySelection = {
    schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
    enabled: true,
    claimServiceBaseUrl: "https://names-testnet.pirate.sc",
    audience: DEFAULT_PIRATE_NAMES_AUDIENCE,
    issuer: communityHost,
    keyId: "launch-20261208",
    signingKeyFile,
    publicKeyFile,
  };

  validateWeb2PirateNamesPolicy(
    { schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA, enabled: false },
    communityOrigin,
  );
  validateWeb2PirateNamesPolicy(validPolicy, communityOrigin);
  assert.ok(DEFAULT_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS <= 120);

  // Disabled policy refuses extra fields.
  assert.throws(
    () =>
      validateWeb2PirateNamesPolicy({
        schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
        enabled: false,
        issuer: communityHost,
      } as unknown as Web2PirateNamesPolicySelection),
    /web2_pirate_names_policy_unknown_field:issuer/,
  );

  // Inline secret literal fields are refused.
  for (const field of ["signingKeyPem", "privateKey", "secret", "token"]) {
    assert.throws(
      () =>
        validateWeb2PirateNamesPolicy({
          ...validPolicy,
          [field]: "not-allowed",
        } as unknown as Web2PirateNamesPolicySelection),
      /web2_pirate_names_policy_secret_literal_refused/,
    );
  }

  // Strict HTTPS rejects non-HTTPS, credentials, queries, and fragments.
  for (const badUrl of [
    "http://127.0.0.1:8787",
    "http://names-testnet.pirate.sc",
    "https://user:pass@names-testnet.pirate.sc",
    "https://names-testnet.pirate.sc/?a=1",
    "https://names-testnet.pirate.sc/#frag",
  ]) {
    assert.throws(
      () =>
        validateWeb2PirateNamesPolicy(
          { ...validPolicy, claimServiceBaseUrl: badUrl },
          communityOrigin,
        ),
      /web2_pirate_names_claim_url_invalid/,
    );
  }

  // Token lifetime: 1..300 only; anything larger or invalid fails at policy and bind time.
  for (const badLifetime of [0, -1, 301, 600, 60.5, Number.NaN]) {
    assert.throws(
      () =>
        validateWeb2PirateNamesPolicy(
          { ...validPolicy, tokenLifetimeSeconds: badLifetime },
          communityOrigin,
        ),
      /web2_pirate_names_token_lifetime_invalid/,
    );
  }
  validateWeb2PirateNamesPolicy(
    { ...validPolicy, tokenLifetimeSeconds: 120, timeoutMs: 15_000 },
    communityOrigin,
  );
  validateWeb2PirateNamesPolicy(
    { ...validPolicy, tokenLifetimeSeconds: 300 },
    communityOrigin,
  );
  for (const badTimeout of [499, 30_001, 1000.5]) {
    assert.throws(
      () =>
        validateWeb2PirateNamesPolicy(
          { ...validPolicy, timeoutMs: badTimeout },
          communityOrigin,
        ),
      /web2_pirate_names_timeout_ms_invalid/,
    );
  }

  // Issuer must equal community HTTPS host and never contain colons.
  assert.throws(
    () =>
      validateWeb2PirateNamesPolicy(
        { ...validPolicy, issuer: "other-host.example" },
        communityOrigin,
      ),
    /web2_pirate_names_issuer_must_match_community_host/,
  );
  assert.throws(
    () =>
      validateWeb2PirateNamesPolicy(
        { ...validPolicy, issuer: "https://names-unit.example" },
        communityOrigin,
      ),
    /web2_pirate_names_issuer_invalid/,
  );

  // Distinct key paths required.
  assert.throws(
    () =>
      validateWeb2PirateNamesPolicy(
        { ...validPolicy, publicKeyFile: signingKeyFile },
        communityOrigin,
      ),
    /web2_pirate_names_key_paths_must_be_distinct/,
  );

  // Direct PIRATE_NAMES_* bindings in base graph are refused.
  assert.throws(
    () =>
      assertNoDirectPirateNamesGraphBindings({
        ...goldenFullGraph,
        applicationBindings: [
          { name: PIRATE_NAMES_PROXY_CONFIG_BINDING, text: "{}" },
        ],
      }),
    /web2_pirate_names_direct_graph_binding_refused/,
  );

  // Claim service origin must be in allowedOrigins when enabled.
  const unitGraph: NativeGraph = {
    ...goldenFullGraph,
    allowedOrigins: ["https://rpc.example.test"],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
  };
  assert.throws(
    () =>
      applyWeb2PirateNamesToGraph(
        unitGraph,
        validPolicy,
        communityId,
        communityOrigin,
      ),
    /web2_pirate_names_claim_origin_not_allowed/,
  );

  // Distinct secret files enforced.
  const graphWithClaimOrigin: NativeGraph = {
    ...unitGraph,
    allowedOrigins: [
      "https://rpc.example.test",
      "https://names-testnet.pirate.sc",
    ],
  };
  assert.throws(
    () =>
      applyWeb2PirateNamesToGraph(
        graphWithClaimOrigin,
        { ...validPolicy, signingKeyFile: publisherKeyFile },
        communityId,
        communityOrigin,
      ),
    /web2_pirate_names_secret_files_must_be_distinct/,
  );

  // CommunityId mismatch between policy and runtime refused.
  assert.throws(
    () =>
      applyWeb2PirateNamesToGraph(
        graphWithClaimOrigin,
        { ...validPolicy, communityId: ("0x" + "cd".repeat(32)) as Hex },
        communityId,
        communityOrigin,
      ),
    /web2_pirate_names_community_id_mismatch/,
  );

  // 3. Host key generation, SPKI export, idempotency, mismatch, and lost-key refusal.
  const generated = await ensureWeb2PirateNamesSigningKey({
    signingKeyFile,
    publicKeyFile,
    allowVolatileForTest: true,
  });
  assert.equal(generated.created, true);
  assert.match(
    generated.publicKeyPem,
    /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n$/,
  );
  assert.equal((await lstat(signingKeyFile)).mode & 0o777, 0o600);
  assert.equal((await lstat(publicKeyFile)).mode & 0o777, 0o644);
  assert.equal(
    (await readFile(publicKeyFile, "utf8")).trim(),
    generated.publicKeyPem.trim(),
  );

  // Idempotent re-run keeps the exact same keypair.
  const secondEnsure = await ensureWeb2PirateNamesSigningKey({
    signingKeyFile,
    publicKeyFile,
    allowVolatileForTest: true,
  });
  assert.equal(secondEnsure.created, false);
  assert.equal(secondEnsure.publicKeyPem, generated.publicKeyPem);
  assert.equal(secondEnsure.publicKeySha256, generated.publicKeySha256);

  // Missing public key file is restored from existing signing key.
  await rm(publicKeyFile);
  const restoredPub = await ensureWeb2PirateNamesSigningKey({
    signingKeyFile,
    publicKeyFile,
    allowVolatileForTest: true,
  });
  assert.equal(restoredPub.created, false);
  assert.equal(restoredPub.publicKeyPem, generated.publicKeyPem);

  // Mismatched public key file is refused.
  const otherPubPem = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "pem", type: "spki" })
    .toString();
  await writeFile(publicKeyFile, otherPubPem, { mode: 0o644 });
  await assert.rejects(
    () =>
      ensureWeb2PirateNamesSigningKey({
        signingKeyFile,
        publicKeyFile,
        allowVolatileForTest: true,
      }),
    /web2_pirate_names_public_key_mismatch/,
  );
  await writeFile(publicKeyFile, generated.publicKeyPem, { mode: 0o644 });

  // Export issuer helper & CLI output exact public JSON and zero private key bytes.
  const privPemForLeakCheck = await readFile(signingKeyFile, "utf8");
  const privBodyLine = privPemForLeakCheck
    .split(/\r?\n/)
    .find((line) => line.length > 16 && !line.startsWith("-----"))!;
  const issuerEntry = await exportWeb2PirateNamesIssuerEntry({
    signingKeyFile,
    publicKeyFile,
    issuer: communityHost,
    communityId,
    keyId: "launch-20261208",
    expectedOrigin: communityOrigin,
  });
  assert.deepEqual(issuerEntry, {
    issuer: communityHost,
    communityId,
    keyId: "launch-20261208",
    publicKeyPem: generated.publicKeyPem,
  });

  const cliOut = await execFileAsync(process.execPath, [
    join(WORKSPACE_ROOT, "deploy/linux/web2-pirate-names-release.ts"),
    "export-issuer",
    "--signing-key-file",
    signingKeyFile,
    "--public-key-file",
    publicKeyFile,
    "--issuer",
    communityHost,
    "--community-id",
    communityId,
    "--key-id",
    "launch-20261208",
    "--origin",
    communityOrigin,
  ]);
  assert.equal(cliOut.stdout.includes(privBodyLine), false);
  assert.equal(cliOut.stderr.includes(privBodyLine), false);
  assert.deepEqual(JSON.parse(cliOut.stdout), issuerEntry);

  // Enabled graph passes custody check; symlink / 0644 / wrong host fail closed.
  const enabledResult = applyWeb2PirateNamesToGraph(
    graphWithClaimOrigin,
    validPolicy,
    communityId,
    communityOrigin,
  );
  assert.equal(enabledResult.pirateNamesEnabled, true);
  assert.equal(
    JSON.stringify(enabledResult.graph).includes(privBodyLine),
    false,
  );
  await verifyWeb2PirateNamesSecretCustody(
    enabledResult.graph,
    communityId,
    communityOrigin,
    { allowVolatileForTest: true },
  );
  await assert.rejects(
    () =>
      verifyWeb2PirateNamesSecretCustody(
        enabledResult.graph,
        communityId,
        "https://wrong-host.example",
        { allowVolatileForTest: true },
      ),
    /web2_pirate_names_issuer_must_match_community_host/,
  );

  // Volatile locations (/run, /var/run, /dev/shm, /tmp, /var/tmp) and tmpfs/ramfs
  // filesystems are refused on the durable storage path so keys survive reboot.
  for (const volatilePath of [
    "/run/pirate/pirate-names-issuer.pkcs8.pem",
    "/var/run/pirate/pirate-names-issuer.pkcs8.pem",
    "/dev/shm/pirate/pirate-names-issuer.pkcs8.pem",
    "/tmp/pirate/pirate-names-issuer.pkcs8.pem",
    "//tmp/pirate/pirate-names-issuer.pkcs8.pem",
    "/var/tmp/pirate/pirate-names-issuer.pkcs8.pem",
  ]) {
    assert.throws(
      () => assertDurablePirateNamesSigningKeyPath(volatilePath),
      /web2_pirate_names_signing_key_volatile_path_refused/,
    );
    await assert.rejects(
      () => assertDurablePirateNamesSigningKeyStorage(volatilePath),
      /web2_pirate_names_signing_key_volatile_path_refused/,
    );
    await assert.rejects(
      () =>
        ensureWeb2PirateNamesSigningKey({
          signingKeyFile: volatilePath,
          publicKeyFile,
        }),
      /web2_pirate_names_signing_key_volatile_path_refused/,
    );
    await assert.rejects(
      () =>
        verifyWeb2PirateNamesSecretCustody(
          {
            ...enabledResult.graph,
            secretBindings: enabledResult.graph.secretBindings.map((s) =>
              s.name === PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING
                ? { ...s, path: volatilePath }
                : s,
            ),
          },
          communityId,
          communityOrigin,
        ),
      /web2_pirate_names_signing_key_volatile_path_refused/,
    );
  }
  await assert.rejects(
    () =>
      assertDurablePirateNamesSigningKeyStorage(
        "/var/lib/pirate/secrets/pirate-names-issuer.pkcs8.pem",
        { statfsFn: async () => ({ type: LINUX_TMPFS_MAGIC }) },
      ),
    /web2_pirate_names_signing_key_tmpfs_refused/,
  );
  await assert.rejects(
    () =>
      assertDurablePirateNamesSigningKeyStorage(
        "/var/lib/pirate/secrets/pirate-names-issuer.pkcs8.pem",
        { statfsFn: async () => ({ type: LINUX_RAMFS_MAGIC }) },
      ),
    /web2_pirate_names_signing_key_tmpfs_refused/,
  );
  // Real tmpfs mount symlinked from a non-volatile path is also refused.
  const volatileSymlinkDir = join(dir, "link-to-shm");
  await symlink("/dev/shm", volatileSymlinkDir);
  await assert.rejects(
    () =>
      assertDurablePirateNamesSigningKeyStorage(
        join(volatileSymlinkDir, "pirate-names-issuer.pkcs8.pem"),
      ),
    /web2_pirate_names_signing_key_volatile_path_refused/,
  );

  // Symlinked secret key fails closed.
  const symKeyFile = join(secDir, "symlink-key.pem");
  await symlink(signingKeyFile, symKeyFile);
  await assert.rejects(() =>
    verifyWeb2PirateNamesSecretCustody(
      {
        ...enabledResult.graph,
        secretBindings: enabledResult.graph.secretBindings.map((s) =>
          s.name === PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING
            ? { ...s, path: symKeyFile }
            : s,
        ),
      },
      communityId,
      communityOrigin,
      { allowVolatileForTest: true },
    ),
  );

  // Lost signing key while publicKeyFile exists MUST refuse (never mint a new identity).
  await rm(signingKeyFile);
  await assert.rejects(
    () =>
      ensureWeb2PirateNamesSigningKey({
        signingKeyFile,
        publicKeyFile,
        allowVolatileForTest: true,
      }),
    /web2_pirate_names_signing_key_lost_public_key_exists/,
  );
  await assert.rejects(() => lstat(signingKeyFile));
  // Launcher custody also refuses missing key and never regenerates it.
  await assert.rejects(() =>
    verifyWeb2PirateNamesSecretCustody(
      enabledResult.graph,
      communityId,
      communityOrigin,
      { allowVolatileForTest: true },
    ),
  );
  await assert.rejects(() => lstat(signingKeyFile));

  // buildCompleteLinuxArtifacts refuses pirateNames:true without Web2 profile.
  await assert.rejects(
    () =>
      buildCompleteLinuxArtifacts({
        pirateNames: true,
      } as Parameters<typeof buildCompleteLinuxArtifacts>[0]),
    /web2_pirate_names_requires_web2_profile/,
  );
});

test(
  "packaged Linux Web2 release builder and normal full-launch.mjs qualify .pirate names proxy end-to-end against local startPirateNameClaimServer",
  { timeout: 240_000 },
  async (t) => {
    const cleanups: Array<() => Promise<void>> = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        await fn().catch(() => {});
      }
    });

    const member = privateKeyToAccount(MEMBER_KEY);
    const secondMember = privateKeyToAccount(SECOND_MEMBER_KEY);

    const canonicalSourceRoot = await realpath(WORKSPACE_ROOT);
    const repoReq = createRequire(join(canonicalSourceRoot, "package.json"));
    const workerdPath = await realpath(
      repoReq.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    );
    const workerdSchemaPath = await realpath(
      repoReq.resolve("workerd/workerd.capnp"),
    );
    const esbuildCLIPath = await realpath(
      repoReq.resolve("esbuild/bin/esbuild"),
    );
    const esbuildNativePath = await realpath(
      repoReq.resolve("@esbuild/linux-x64/bin/esbuild"),
    );
    const mfPkgPath = await realpath(repoReq.resolve("miniflare/package.json"));
    const mfWorkersDir = join(dirname(mfPkgPath), "dist/src/workers");
    const nodeExecPath = await realpath(process.execPath);

    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "pw2-names-launcher-")),
    );
    await chmod(sandbox, 0o700);
    cleanups.push(async () => {
      await restoreWritableDir(sandbox);
      await rm(sandbox, { recursive: true, force: true });
    });

    const tsxPkgPath = join(sandbox, "tsx-package.json");
    const tsxLoaderPath = join(sandbox, "tsx-loader.mjs");
    await writeFile(
      tsxPkgPath,
      JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n",
    );
    await writeFile(tsxLoaderPath, "export {};\n");

    const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
      ? process.env.PIRATE_TEST_RUN_PARENT
      : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
        ? process.env.XDG_RUNTIME_DIR
        : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(
      join(runParent, "pw2-names-"),
    );
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() =>
      rm(privateRuntimeDirectory, { recursive: true, force: true }),
    );

    const hasAmbientAncestor = async (dir: string) => {
      for (let parent = await realpath(dir); ; parent = dirname(parent)) {
        for (const name of [".git", "node_modules"]) {
          try {
            await lstat(join(parent, name));
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (dirname(parent) === parent) return false;
      }
    };
    let releaseRoot = join(sandbox, "release");
    if (await hasAmbientAncestor(sandbox)) {
      const releaseParent = await mkdtemp(join(runParent, "pw2-names-rel-"));
      await chmod(releaseParent, 0o700);
      cleanups.push(async () => {
        await restoreWritableDir(releaseParent);
        await rm(releaseParent, { recursive: true, force: true });
      });
      releaseRoot = join(releaseParent, "release");
    }

    const rawOutputDir = join(sandbox, "raw");
    const leaseDir = join(sandbox, "lease");
    const stateBase = join(sandbox, "state");
    const planDir = join(stateBase, "configuration");
    const disabledStateBase = join(sandbox, "disabled-state");
    const disabledPlanDir = join(disabledStateBase, "configuration");
    const wizardDir = join(sandbox, "wizard-state");
    const wizardDistDir = join(sandbox, "wizard-dist");
    const assetFixtureDir = join(sandbox, "assets-src");
    const secretsDir = join(sandbox, "sec");
    const tlsDir = join(sandbox, "tls");
    const maintenanceDir = join(sandbox, "maint");
    const dockerConfigDir = join(sandbox, "docker-cfg");
    const resourcesDir = join(sandbox, "resources");
    const dirs = {
      database: join(stateBase, "database"),
      objects: join(stateBase, "objects"),
      jobs: join(stateBase, "jobs"),
      scheduler: join(stateBase, "scheduler"),
      readiness: join(stateBase, "readiness"),
    };
    const disabledDirs = {
      database: join(disabledStateBase, "database"),
      objects: join(disabledStateBase, "objects"),
      jobs: join(disabledStateBase, "jobs"),
      scheduler: join(disabledStateBase, "scheduler"),
      readiness: join(disabledStateBase, "readiness"),
    };
    for (const d of [
      rawOutputDir,
      leaseDir,
      stateBase,
      planDir,
      disabledStateBase,
      disabledPlanDir,
      wizardDir,
      wizardDistDir,
      assetFixtureDir,
      secretsDir,
      tlsDir,
      maintenanceDir,
      dockerConfigDir,
      resourcesDir,
      ...Object.values(dirs),
      ...Object.values(disabledDirs),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }

    // 1. Register Web2 community on local Anvil + Directory V3 via hostedFixture.
    const hosted = await hostedFixture(
      { challengeSeconds: 20 },
      { chainId: 6343 },
    );
    cleanups.push(() => hosted.close());
    hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

    const originHost = "names-launcher.example";
    const origin = `https://${originHost}`;
    const recognitionSigner = privateKeyToAccount(`0x${"67".repeat(32)}`);
    const recognitionPublicProfile = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("names-launcher-recognition-ns") as Hex,
      origin: "https://recognition.names-launcher.example",
      signer: recognitionSigner.address.toLowerCase() as Address,
      providerBindingSha256: hashText("names-launcher-provider") as Hex,
    };
    const recognitionProfile = {
      ...recognitionPublicProfile,
      sha256: hashJson(recognitionPublicProfile) as Hex,
    };
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    input.config.policies.admission = {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    };
    input.config.policies.recognition = recognitionProfile;
    const configurationBytes = new TextEncoder().encode(
      canonical(input.config),
    );
    const configurationPin = await preparePin(
      configurationBytes,
      "application/json",
    );
    hosted.pins.set(configurationPin.uri, configurationBytes);
    input.body.config = input.config;
    input.body.uri = configurationPin.uri;
    const prepared = await hosted.prepare(input);
    const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
    assert.equal(redeemed.status, 200);
    await hosted.mine();
    const registrationTxHash = (
      redeemed.body as {
        operations: Array<{ kind: string; transactionHash?: Hex }>;
      }
    ).operations.find((op) => op.kind === "registration")?.transactionHash;
    assert(registrationTxHash);
    const regReceipt = await hosted.client.getTransactionReceipt({
      hash: registrationTxHash,
    });

    const communityId = input.config.communityId;
    const installationId = input.config.installationId;
    const durableScope = shaHex("scope:" + installationId);

    // 2. Offline RFC1918 fixture router for RPC, IPFS, and local startPirateNameClaimServer.
    const { peer: fixturePeer, cleanup: cleanupFixturePeer } =
      await ensureRfc1918Peer();
    cleanups.push(cleanupFixturePeer);

    let claimServerUrl: string | null = null;
    let claimServiceUnreachable = false;
    const capturedAuthHeaders: string[] = [];

    const hostedUrl = new URL(hosted.proxyUrl);
    const fixturePort = await reservePort(fixturePeer);

    const fixtureServer = createHttpServer(async (req, res) => {
      try {
        const url = new URL(
          req.url ?? "/",
          `http://${fixturePeer}:${fixturePort}`,
        );
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyBuf = Buffer.concat(chunks);

        if (url.pathname.startsWith("/fixture/ipfs/ipfs/")) {
          const cid = url.pathname.slice("/fixture/ipfs/ipfs/".length);
          const pinned = hosted.pins.get(`ipfs://${cid}`);
          if (!pinned) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(pinned.byteLength),
          });
          res.end(pinned);
          return;
        }

        if (url.pathname.startsWith("/fixture/pirate-names/")) {
          const subPath =
            url.pathname.slice("/fixture/pirate-names".length) + url.search;
          const auth = req.headers.authorization;
          if (typeof auth === "string") capturedAuthHeaders.push(auth);
          if (claimServiceUnreachable || !claimServerUrl) {
            // Abruptly destroy the socket to simulate an unreachable upstream service.
            req.socket.destroy();
            return;
          }
          const target = new URL(claimServerUrl);
          const fwd = httpRequest(
            {
              hostname: target.hostname,
              port: Number(target.port),
              path: subPath,
              method: req.method,
              headers: {
                accept: String(req.headers.accept ?? "application/json"),
                ...(auth ? { authorization: auth } : {}),
                ...(req.headers["content-type"]
                  ? { "content-type": String(req.headers["content-type"]) }
                  : {}),
                host: target.host,
              },
            },
            (up) => {
              res.writeHead(up.statusCode ?? 502, up.headers);
              up.pipe(res);
            },
          );
          fwd.on("error", () => {
            req.socket.destroy();
          });
          fwd.end(bodyBuf);
          return;
        }

        const stripped =
          url.pathname.replace(/^\/fixture\/rpc/, "") + url.search;
        const fwd = httpRequest(
          {
            hostname: hostedUrl.hostname,
            port: Number(hostedUrl.port),
            path: stripped || "/",
            method: req.method,
            headers: { ...req.headers, host: hostedUrl.host },
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        fwd.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(String(err));
        });
        fwd.end(bodyBuf);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      }
    });
    await new Promise<void>((resolve, reject) => {
      fixtureServer.once("error", reject);
      fixtureServer.listen(fixturePort, fixturePeer, () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => fixtureServer.close(() => resolve())),
    );

    // 3. Build a REAL sealed Linux Web2 release via buildCompleteLinuxArtifacts({ profile: "web2-first-song/1", pirateNames: true }).
    await writeFile(
      join(assetFixtureDir, "index.html"),
      "<!doctype html><html><body>Names Launcher Release</body></html>\n",
    );
    await writeFile(
      join(wizardDistDir, "index.html"),
      "<!doctype html><html><body>Wizard</body></html>\n",
    );
    const stubBackendPath = join(sandbox, "stub-backend.ts");
    await writeFile(stubBackendPath, "export const backendReady = true;\n");

    const migrationDir = join(
      canonicalSourceRoot,
      "apps/community-wizard/infra/migrations",
    );
    const migrationSelection = {
      studyGraderV5: true,
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    };
    const baseMigrations = communityMigrations(
      await readdir(migrationDir),
      migrationSelection,
    );
    const split = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      migrationDir,
      JSON.stringify(baseMigrations),
    ]);
    const migrations = JSON.parse(split.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    const overlayNames = [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ];
    const overlaySplit = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      canonicalSourceRoot,
      JSON.stringify(overlayNames),
      "web2-first-song/1",
    ]);
    const web2Schema: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: JSON.parse(overlaySplit.stdout) as Web2SchemaPlan["overlays"],
    };

    const selfPid = await processIdentity(process.pid);
    assert(selfPid);
    const lease = await acquireOperation(
      leaseDir,
      "names-launcher-qual-1",
      installationId,
      { test: "linux-web2-pirate-names-launcher" },
      selfPid.pidNamespace,
    );

    const pins = JSON.parse(
      await readFile(
        join(canonicalSourceRoot, "deploy/linux/backend-pins.json"),
        "utf8",
      ),
    ) as {
      backendLicenseSha256: string;
      workerdLicenseSha256: string;
    };
    const requiredBackendSources = [
      "deploy/linux/local-install-main.ts",
      "deploy/linux/web2-local-installation.ts",
      "deploy/linux/web2-launch.ts",
      "deploy/linux/local-installation.ts",
      "deploy/linux/web2-service.ts",
      "deploy/linux/web2-runtime-binding.ts",
      "deploy/linux/web2-pirate-names-release.ts",
      "packages/community/web2-native-business-binding.ts",
    ];
    const backendModules = [
      ...(await Promise.all(
        requiredBackendSources.map(async (rel) => {
          const source = await realpath(join(canonicalSourceRoot, rel));
          return {
            source,
            output: `source/${rel}`,
            sha256: await shaFile(source),
          };
        }),
      )),
      {
        source: stubBackendPath,
        output: "source/backend.ts",
        sha256: await shaFile(stubBackendPath),
      },
    ];
    const nativeModuleSpecs = [
      ["d1/database.worker.js", "database.worker.js"],
      ["r2/bucket.worker.js", "bucket.worker.js"],
      ["shared/object-entry.worker.js", "object-entry.worker.js"],
      ["shared/index.worker.js", "shared.worker.js"],
      ["shared/zod.worker.js", "zod.worker.js"],
    ] as const;
    const nativeModules = await Promise.all(
      nativeModuleSpecs.map(async ([rel, output]) => {
        const path = await realpath(join(mfWorkersDir, rel));
        return { path, output, sha256: await shaFile(path) };
      }),
    );

    const builtComplete = await buildCompleteLinuxArtifacts({
      profile: "web2-first-song/1",
      pirateNames: true,
      sourceRoot: canonicalSourceRoot,
      assetDirectory: assetFixtureDir,
      output: releaseRoot,
      rawOutputDirectory: rawOutputDir,
      lease,
      migrations: migrationSelection,
      node: nodeExecPath,
      nodeSha256: await shaFile(nodeExecPath),
      esbuildCLI: esbuildCLIPath,
      esbuildCLISha256: await shaFile(esbuildCLIPath),
      esbuildNative: esbuildNativePath,
      esbuildNativeSha256: await shaFile(esbuildNativePath),
      signal: AbortSignal.timeout(120_000),
      environment: {
        HOME: process.env.HOME,
        PATH: "/usr/bin:/bin",
        TZ: "UTC",
        TMPDIR: tmpdir(),
      },
      backendModules,
      toolchainModules: [
        {
          source: tsxPkgPath,
          output: "toolchain/node_modules/tsx/package.json",
          sha256: await shaFile(tsxPkgPath),
        },
        {
          source: tsxLoaderPath,
          output: "toolchain/node_modules/tsx/dist/loader.mjs",
          sha256: await shaFile(tsxLoaderPath),
        },
      ],
      wizardFiles: [
        {
          source: join(wizardDistDir, "index.html"),
          path: "index.html",
          sha256: await shaFile(join(wizardDistDir, "index.html")),
        },
      ],
      actorModules: [],
      migrationPlan: migrations,
      web2Schema,
      native: { path: workerdPath, sha256: await shaFile(workerdPath) },
      schema: {
        path: workerdSchemaPath,
        sha256: await shaFile(workerdSchemaPath),
      },
      licenses: [
        {
          path: join(canonicalSourceRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"),
          output: "licenses/UPSTREAM-LICENSE-MIT",
          sha256: pins.backendLicenseSha256,
        },
        {
          path: join(canonicalSourceRoot, "deploy/linux/WORKERD-LICENSE"),
          output: "licenses/WORKERD-LICENSE",
          sha256: pins.workerdLicenseSha256,
        },
      ],
      nativeModules,
    });
    assert.ok(Object.hasOwn(builtComplete.files, "application.mjs"));
    assert.ok(Object.hasOwn(builtComplete.files, "full-launch.mjs"));
    assert.ok(
      Object.hasOwn(
        builtComplete.files,
        "source/deploy/linux/web2-pirate-names-release.ts",
      ),
    );

    // 4. TLS cert, 0600 secret files, signed bootstrap release, and fake Docker binary.
    const tlsKeyFile = join(tlsDir, "server.key");
    const tlsCertFile = join(tlsDir, "server.crt");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      tlsKeyFile,
      "-out",
      tlsCertFile,
      "-days",
      "1",
      "-subj",
      `/CN=${originHost}`,
      "-addext",
      `subjectAltName=DNS:${originHost},IP:127.0.0.1`,
    ]);
    const tlsCa = await readFile(tlsCertFile);

    const readbackKeyFile = join(privateRuntimeDirectory, "readback.key");
    const publisherKeyFile = join(secretsDir, "publisher.key");
    const probePlanFile = join(secretsDir, "probe-plan.json");
    await writeFile(readbackKeyFile, shaHex("readback-key"), { mode: 0o600 });
    await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
      mode: 0o600,
    });
    await writeFile(probePlanFile, JSON.stringify({ probes: [] }), {
      mode: 0o600,
    });

    const { publicKey: releasePub, privateKey: releasePriv } =
      generateKeyPairSync("ed25519");
    const releaseTrust: TrustAnchor = {
      keyId: shaHex(releasePub.export({ format: "der", type: "spki" })),
      spki: releasePub
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    };
    const releasePkcs8 = releasePriv.export({ format: "der", type: "pkcs8" });
    const bootstrapBody: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: builtComplete.execution,
      files: builtComplete.files,
      sourceHashes: builtComplete.sourceHashes,
      artifactDigest: "0x" + canonicalDigest(builtComplete.files),
      sourceDigest: "0x" + canonicalDigest(builtComplete.sourceHashes),
      imageId: "sha256:" + "c".repeat(64),
    };
    const signedBootstrap = signRecord(
      bootstrapBody,
      releaseTrust,
      releasePkcs8,
    );

    const daemonId = "offline-names-launcher-daemon";
    const dockerSocketPath = join(privateRuntimeDirectory, "docker.sock");
    const dockerSocketServer = createNetServer();
    await new Promise<void>((resolve, reject) => {
      dockerSocketServer.once("error", reject);
      dockerSocketServer.listen(dockerSocketPath, () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) =>
          dockerSocketServer.close(() => resolve()),
        ),
    );
    const fakeDockerPath = join(sandbox, "fake-docker.mjs");
    await writeFile(
      fakeDockerPath,
      `#!${process.execPath}
import { hostname } from "node:os";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: ${JSON.stringify(daemonId)},
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  process.stdout.write("");
} else {
  process.exit(1);
}
`,
      { mode: 0o700 },
    );
    const fakeDockerResolved = await realpath(fakeDockerPath);
    const fakeDockerSha256 = await shaFile(fakeDockerResolved);
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId,
      stateRoot: stateBase,
    });

    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("names-launcher-plan").slice(2),
      postingPeriod: "names-launcher-period",
      rpcUrl: "https://rpc.fixture.test",
      ipfsGateways: ["https://ipfs.fixture.test"],
      managedOrigin: "https://managed.fixture.test",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "3600" },
    };
    const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: input.config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: prepared.e.id,
        communityId,
        installationId,
        profile: deployment.directoryProfile,
        configurationUri: input.body.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: registrationTxHash,
            receipt: {
              transactionHash: regReceipt.transactionHash,
              blockNumber: String(regReceipt.blockNumber),
              blockHash: regReceipt.blockHash,
              status: regReceipt.status,
            },
          },
        ],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });

    const claimOrigin = "https://names-claim.fixture.test";
    const baseFixtureRoutes = [
      {
        origin: "https://rpc.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/ipfs`,
      },
    ];
    const enabledFixtureRoutes = [
      ...baseFixtureRoutes,
      {
        origin: claimOrigin,
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/pirate-names`,
      },
    ];
    const fixtureFetch: typeof fetch = (reqInput, init) => {
      const req = new Request(reqInput, init);
      const u = new URL(req.url);
      const route = baseFixtureRoutes.find((r) => r.origin === u.origin);
      assert.ok(route, `unexpected fixture fetch origin: ${u.origin}`);
      return fetch(new Request(route.upstream + u.pathname + u.search, req), {
        redirect: "manual",
      });
    };
    const binderClient = createPublicClient({
      chain: { ...foundry, id: 6343 },
      transport: http(deployment.rpcUrl, {
        retryCount: 0,
        fetchFn: fixtureFetch,
      }),
      cacheTime: 0,
    });
    const {
      communityId: _cid,
      communityKey: _ckey,
      installationId: _iid,
      ...directoryDeployment
    } = deployment.directoryProfile;
    const binderChain = {
      client: binderClient,
      send: communityIpfsTransport(deployment, fixtureFetch),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 3600n,
      deployment: directoryDeployment,
      registrar: hosted.policy.registrar,
      registrarRevision: BigInt(hosted.policy.registrarRevision),
    };

    // The signed HTTPS port must survive gaps between boots while Anvil
    // and the claim server acquire ephemeral ports in the same namespace.
    const applicationPort = await leaseDistinctLoopbackPorts(1);
    cleanups.push(applicationPort.release);
    const listenPort = applicationPort.ports[0]!;
    const dummyDigest = "e".repeat(64);
    const makeBindingPolicy = async (
      bindingDir: string,
      admissionFile: string,
      pirateNames?: Web2PirateNamesPolicySelection,
      stateDirs: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      } = dirs,
    ): Promise<Web2RuntimeBindingPolicy> => {
      const namesOn = Boolean(pirateNames?.enabled);
      return {
        schema: "pirate.web2-runtime-binding-policy/1",
        bootstrapArtifactDigest: bootstrapBody.artifactDigest,
        bootstrapSourceDigest: bootstrapBody.sourceDigest,
        installationId,
        generation: 1,
        issuedAt: Date.now() - 60_000,
        expiresAt: Date.now() + 86_400_000,
        origin,
        hostFingerprint,
        graph: {
          installationId,
          durableScope,
          releaseRoot,
          schemaPath: join(releaseRoot, "workerd.capnp"),
          stateRoots: {
            configuration: bindingDir,
            ...stateDirs,
          },
          socket: join(privateRuntimeDirectory, "control.sock"),
          applicationBindings: [
            { name: "APPLICATION_PROFILE_HASH", text: "0x" + "1".repeat(64) },
          ],
          actors: [],
          requiredRoles: [
            "application",
            "database",
            "objects",
            "jobs",
            "scheduler",
            "assets",
          ],
          queueConfiguration: {
            version: 1,
            scope: durableScope,
            name: "community-jobs",
            batchSize: 1,
            maxAttempts: 3,
            leaseMs: 30_000,
            retryDelaySeconds: 5,
            defaultDelaySeconds: 0,
            maxEntries: 1000,
            maxBytes: 1_048_576,
          },
          maintenanceConfiguration: {
            version: 1,
            scope: durableScope,
            name: "community-maintenance",
            intervalSeconds: 60,
            retryDelaySeconds: 15,
            leaseMs: 30_000,
          },
          allowedOrigins: namesOn
            ? [
                origin,
                "https://rpc.fixture.test",
                "https://ipfs.fixture.test",
                claimOrigin,
              ]
            : [origin, "https://rpc.fixture.test", "https://ipfs.fixture.test"],
          secretBindings: [
            { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
          ],
          listenAddress: `127.0.0.1:${listenPort}`,
          tls: { keyFile: tlsKeyFile, certificateFile: tlsCertFile },
          migrationPlanFile: join(releaseRoot, "migration-plan.json"),
          probePlanFile,
          readbackKeyFile,
          fixtureTransport: {
            schema: "pirate.linux-local-fixture-transport/1",
            peer: fixturePeer,
            routes: namesOn ? enabledFixtureRoutes : baseFixtureRoutes,
          },
        },
        target: {
          installationId,
          daemonId,
          docker: fakeDockerResolved,
          dockerSha256: fakeDockerSha256,
          socket: await realpath(dockerSocketPath),
          dockerConfig: dockerConfigDir,
          stateRoot: stateBase,
          maintenanceDirectory: maintenanceDir,
          resourceDirectory: resourcesDir,
          outputDirectory: rawOutputDir,
          cwd: sandbox,
          environment: { HOME: process.env.HOME },
          hostWriters: [],
          allowedReadOnlyRoots: [releaseRoot],
          allowedWritableRoots: [stateBase, bindingDir],
          containers: [
            {
              key: "community",
              name: "pirate-web2-community",
              imageId: bootstrapBody.imageId,
              configurationDigest: dummyDigest,
              ingress: true,
              user: "1000:1000",
              argv: [
                process.execPath,
                join(releaseRoot, "full-launch.mjs"),
                join(bindingDir, "web2-launch.json"),
              ],
              roles: [
                "application",
                "database",
                "objects",
                "jobs",
                "scheduler",
                "assets",
              ],
              network: "pirate-offline",
              mounts: [
                {
                  source: releaseRoot,
                  target: "/opt/pirate/release",
                  readOnly: true,
                },
                {
                  source: stateBase,
                  target: "/var/lib/pirate",
                  readOnly: false,
                },
              ],
              ports: [
                { ip: "127.0.0.1", host: listenPort, container: listenPort },
              ],
            },
          ],
        },
        ingress: {
          schema: "pirate.linux-public-ingress/1",
          origin,
          upstream: `https://127.0.0.1:${listenPort}`,
          upstreamServerName: originHost,
          upstreamCaFile: tlsCertFile,
          upstreamCaSha256: await shaFile(tlsCertFile),
          executable: "/usr/bin/caddy",
          executableSha256: dummyDigest,
          configurationFile: join(sandbox, "Caddyfile"),
          dataDirectory: join(sandbox, "caddy"),
          httpPort: 80,
          httpsPort: 443,
          tls: { kind: "local-fixture-ca" },
        },
        currentAdmissionFile: admissionFile,
        bindingDirectory: bindingDir,
        ...(pirateNames ? { pirateNames } : {}),
        nativeRuntimeDirectory: privateRuntimeDirectory,
      };
    };

    const bindAndWriteLaunchConfig = async (
      bindingDir: string,
      pirateNames?: Web2PirateNamesPolicySelection,
      stateDirs?: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      },
    ) => {
      const admissionFile = join(bindingDir, "web2-host-admission.json");
      const policy = await makeBindingPolicy(
        bindingDir,
        admissionFile,
        pirateNames,
        stateDirs,
      );
      const signedPolicy = signRecord(policy, releaseTrust, releasePkcs8);
      const binder = await createWeb2RuntimeBinder(
        {
          bootstrap: signedBootstrap,
          trust: releaseTrust,
          policy: signedPolicy,
          lease,
          chain: binderChain,
          now: () => Date.now(),
          signRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signApplicationRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signAdmission: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signProfile: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
        },
        wizardDir,
      );
      const hostInputs = await binder.bind(draft);
      const targetDigest = web2TargetDigest(
        policy.target,
        policy.ingress,
        policy.nativeRuntimeDirectory,
      );
      const installPlan: Web2InstallPlan = {
        schema: "pirate.linux-web2-install-plan/1",
        installationId,
        planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
        generation: 1,
        durableScope,
        hostFingerprint,
        releaseArtifactDigest: hostInputs.release.body.artifactDigest,
        releaseSourceDigest: hostInputs.release.body.sourceDigest,
        targetDigest,
        draft,
        enrollment: {
          schema: "pirate.linux-web2-enrollment-evidence/1",
          transactionHash: registrationTxHash,
          registrationBlock: String(regReceipt.blockNumber),
          registrationBlockHash: regReceipt.blockHash,
          safeBlock: String(regReceipt.blockNumber),
          safeBlockHash: regReceipt.blockHash,
          observedAt: String(hosted.state.clock),
          configurationRevision: input.config.configurationRevision,
          configurationSha256: hashText(canonical(draft.configuration)),
        },
        registrationAuthority: {
          registrar: hosted.policy.registrar,
          registrarRevision: String(hosted.policy.registrarRevision),
          maxSafeBlockAgeSeconds: "3600",
        },
      };
      const signedOriginal = signRecord(installPlan, releaseTrust, releasePkcs8);
      await writeFile(
        join(bindingDir, "web2-original.json"),
        JSON.stringify(signedOriginal) + "\n",
        { mode: 0o600 },
      );
      const launchConfig: Web2LaunchConfiguration = {
        schema: "pirate.linux-web2-launch/1",
        release: hostInputs.release,
        applicationRelease: hostInputs.applicationRelease,
        trust: releaseTrust,
        currentAdmissionFile: admissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory,
        maintenanceDirectory: maintenanceDir,
      };
      const launchConfigPath = join(bindingDir, "web2-launch.json");
      await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
        mode: 0o600,
      });
      return { policy, signedPolicy, launchConfigPath, hostInputs };
    };

    const spawnLauncher = (launchConfigPath: string, label: string) => {
      const output: string[] = [];
      const child = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
        {
          cwd: releaseRoot,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: process.env.HOME,
            TZ: "UTC",
            TMPDIR: tmpdir(),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (d) => output.push(String(d)));
      child.stderr?.on("data", (d) => output.push(String(d)));
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        const res = await Promise.race([
          exited,
          new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
        ]);
        if (!res) {
          child.kill("SIGKILL");
          return exited;
        }
        return res;
      };
      return { child, exited, stop, logs: () => output.join(""), label };
    };

    const waitLauncherHttpsReady = async (
      launcher: ReturnType<typeof spawnLauncher>,
    ) => {
      await waitForCondition(
        async () => {
          if (launcher.child.exitCode !== null) {
            throw new Error(
              `launcher(${launcher.label}) exited early with ${launcher.child.exitCode}:\n${launcher.logs()}`,
            );
          }
          try {
            const res = await httpsCall({
              port: listenPort,
              ca: tlsCa,
              serverName: originHost,
              host: originHost,
              path: "/api/feed",
              method: "GET",
            });
            return res.status === 200;
          } catch {
            return false;
          }
        },
        30_000,
        `launcher_ready_${launcher.label}`,
      );
    };

    const signIn = async (account: ReturnType<typeof privateKeyToAccount>) => {
      const challengeRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/auth/challenge",
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ address: account.address }),
      });
      assert.equal(
        challengeRes.status,
        200,
        `challenge failed: ${challengeRes.body.toString("utf8")}`,
      );
      const { id, message } = JSON.parse(
        challengeRes.body.toString("utf8"),
      ) as { id: string; message: string };
      const signature = await account.signMessage({ message });
      const verifyRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/auth/verify",
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ id, signature }),
      });
      assert.equal(
        verifyRes.status,
        200,
        `verify failed: ${verifyRes.body.toString("utf8")}`,
      );
      const cookie = cookiePairFromSetCookie(verifyRes.headers["set-cookie"]);
      const sessionRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/session",
        method: "GET",
        headers: { cookie },
      });
      assert.equal(sessionRes.status, 200);
      const session = JSON.parse(sessionRes.body.toString("utf8")) as {
        authenticated: boolean;
        authorId: string;
        csrf: string;
      };
      return { cookie, session };
    };

    // 5. PART A — UNCONFIGURED INSTALL (no pirateNames field, no claimOrigin in allowedOrigins) -> 404.
    const disabledBound = await bindAndWriteLaunchConfig(
      disabledPlanDir,
      undefined,
      disabledDirs,
    );
    assert.equal(Object.hasOwn(disabledBound.policy, "pirateNames"), false);
    assert.equal(
      disabledBound.hostInputs.release.body.graph.allowedOrigins.includes(
        claimOrigin,
      ),
      false,
    );
    assert.equal(
      disabledBound.hostInputs.release.body.graph.applicationBindings.some(
        (b) => b.name.startsWith("PIRATE_NAMES_"),
      ),
      false,
    );

    const disabledLauncher = spawnLauncher(
      disabledBound.launchConfigPath,
      "disabled",
    );
    cleanups.push(async () => {
      await disabledLauncher.stop();
    });
    await waitLauncherHttpsReady(disabledLauncher);

    const disabledSignedOutMine = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
    });
    assert.equal(disabledSignedOutMine.status, 404);

    const disabledAuth = await signIn(member);
    const disabledSignedInMine = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
      headers: { cookie: disabledAuth.cookie },
    });
    assert.equal(disabledSignedInMine.status, 404);

    const disabledExit = await disabledLauncher.stop();
    assert.equal(
      disabledExit.code,
      0,
      `disabled launcher exit: ${disabledLauncher.logs()}`,
    );

    // 6. PART B — ENABLED INSTALL: production binder refuses volatile signingKeyFile, then host key generation + SPKI handoff.
    const signingKeyFile = join(secretsDir, "pirate-names-issuer.pkcs8.pem");
    const publicKeyFile = join(planDir, "pirate-names-issuer.spki.pem");
    const keyId = "launch-20261208";
    const audience = DEFAULT_PIRATE_NAMES_AUDIENCE;

    // Production binder (without fixtureTransport) refuses volatile /run, /dev/shm, /tmp, /var/tmp signingKeyFile.
    for (const volatilePath of [
      "/run/pirate/pirate-names-issuer.pkcs8.pem",
      "/dev/shm/pirate/pirate-names-issuer.pkcs8.pem",
      "/tmp/pirate/pirate-names-issuer.pkcs8.pem",
      "/var/tmp/pirate/pirate-names-issuer.pkcs8.pem",
    ]) {
      const prodPolicy = await makeBindingPolicy(
        planDir,
        join(planDir, "web2-host-admission.json"),
        {
          schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
          enabled: true,
          claimServiceBaseUrl: claimOrigin,
          audience,
          issuer: originHost,
          keyId,
          signingKeyFile: volatilePath,
          publicKeyFile,
          tokenLifetimeSeconds: 60,
        },
        dirs,
      );
      delete prodPolicy.graph.fixtureTransport;
      await assert.rejects(
        () =>
          createWeb2RuntimeBinder(
            {
              bootstrap: signedBootstrap,
              trust: releaseTrust,
              policy: signRecord(prodPolicy, releaseTrust, releasePkcs8),
              lease,
              chain: binderChain,
              now: () => Date.now(),
              signRelease: async (body) =>
                signRecord(body, releaseTrust, releasePkcs8),
              signApplicationRelease: async (body) =>
                signRecord(body, releaseTrust, releasePkcs8),
              signAdmission: async (body) =>
                signRecord(body, releaseTrust, releasePkcs8),
              signProfile: async (body) =>
                signRecord(body, releaseTrust, releasePkcs8),
            },
            wizardDir,
          ),
        /web2_pirate_names_signing_key_volatile_path_refused/,
      );
    }

    // Production bootstrap (createProductionWeb2BootstrapInputs) also refuses volatile signingKeyFile.
    const volatileBootstrapPolicy = await makeBindingPolicy(
      planDir,
      join(planDir, "web2-host-admission.json"),
      {
        schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
        enabled: true,
        claimServiceBaseUrl: claimOrigin,
        audience,
        issuer: originHost,
        keyId,
        signingKeyFile: "/run/pirate/pirate-names-issuer.pkcs8.pem",
        publicKeyFile,
        tokenLifetimeSeconds: 60,
      },
      dirs,
    );
    delete volatileBootstrapPolicy.graph.fixtureTransport;
    const volatileBootstrapFile = join(secretsDir, "volatile-backend.json");
    await writeFile(
      volatileBootstrapFile,
      JSON.stringify({
        schema: "pirate.production-web2-bootstrap/1",
        installationId,
        controlDirectory: leaseDir,
        bootstrap: signedBootstrap,
        trust: releaseTrust,
        bindingPolicy: signRecord(
          volatileBootstrapPolicy,
          releaseTrust,
          releasePkcs8,
        ),
        keyAuthenticationFile: readbackKeyFile,
        keyAgent: {
          socket: join(privateRuntimeDirectory, "key-agent.sock"),
          web2SigningDirectory: secretsDir,
        },
        managedInputsFile: join(secretsDir, "managed-inputs.json"),
        managedInputsTrust: releaseTrust,
        rpcTransportUrl: "https://rpc.fixture.test",
        signingOrigin: origin,
        wizardDirectory: wizardDir,
        media: { keyRef: "media-key", keyGeneration: 1 },
        speech: { keyRef: "speech-key", keyGeneration: 1 },
        dns: { serverIpv4: "127.0.0.1" },
        canonicalIngress: { port: listenPort, caFile: tlsCertFile },
        wizard: { notice: "test", deployment, configuration: input.config, policy: {} },
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => createProductionWeb2BootstrapInputs(volatileBootstrapFile),
      /web2_pirate_names_signing_key_volatile_path_refused/,
    );

    const enabledBound = await bindAndWriteLaunchConfig(
      planDir,
      {
        schema: WEB2_PIRATE_NAMES_POLICY_SCHEMA,
        enabled: true,
        claimServiceBaseUrl: claimOrigin,
        audience,
        issuer: originHost,
        keyId,
        signingKeyFile,
        publicKeyFile,
        tokenLifetimeSeconds: 60,
        timeoutMs: 15_000,
      },
      dirs,
    );

    // Key was generated on host with 0600 custody and matching SPKI exposed at publicKeyFile.
    assert.equal((await lstat(signingKeyFile)).mode & 0o777, 0o600);
    assert.equal((await lstat(publicKeyFile)).mode & 0o777, 0o644);
    const exportedIssuer = await exportWeb2PirateNamesIssuerEntry({
      signingKeyFile,
      publicKeyFile,
      issuer: originHost,
      communityId,
      keyId,
      expectedOrigin: origin,
    });
    assert.equal(
      (await readFile(publicKeyFile, "utf8")).trim(),
      exportedIssuer.publicKeyPem.trim(),
    );

    // Assert zero signing key material in signed graph, launch/bound files, or plain bindings.
    const signingKeyPemForLeakCheck = await readFile(signingKeyFile, "utf8");
    const signingKeyBodyLine = signingKeyPemForLeakCheck
      .split(/\r?\n/)
      .find((line) => line.length > 16 && !line.startsWith("-----"))!;
    assert.ok(signingKeyBodyLine.length > 16);

    const assertNoKeyLeak = (label: string, text: string) => {
      assert.equal(
        text.includes(signingKeyPemForLeakCheck),
        false,
        `full signing key leaked in ${label}`,
      );
      assert.equal(
        text.includes(signingKeyBodyLine),
        false,
        `signing key body leaked in ${label}`,
      );
      assert.equal(
        text.includes("BEGIN PRIVATE KEY"),
        false,
        `private key PEM header leaked in ${label}`,
      );
    };

    for (const fileName of [
      "web2-binding-intent.json",
      "web2-bound-runtime.json",
      "web2-launch.json",
      "web2-original.json",
    ]) {
      assertNoKeyLeak(fileName, await readFile(join(planDir, fileName), "utf8"));
    }
    assertNoKeyLeak("signedPolicy", JSON.stringify(enabledBound.signedPolicy));
    assertNoKeyLeak(
      "applicationBindings",
      JSON.stringify(
        enabledBound.hostInputs.release.body.graph.applicationBindings,
      ),
    );
    assert.equal(
      enabledBound.hostInputs.release.body.graph.secretBindings.some(
        (s) =>
          s.name === PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING &&
          s.path === signingKeyFile,
      ),
      true,
    );

    // 7. Start live local V4 stack and startPirateNameClaimServer trusting ONLY the exposed SPKI public PEM.
    const v4Stack = await startLocalV4Stack();
    cleanups.push(() => v4Stack.dispose());
    const pirate = await v4Stack.admitTld({
      tld: "pirate",
      authTag: "pirate-packaged-epoch-1",
      scopeTag: "pirate-packaged-scope-1",
      communityId,
    });
    const proofs: V4ScopeProofPort = {
      async verifyNamespace() {
        return {
          namespaceAuthorizationHash: pirate.authHash,
          validUntil: (await v4Stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
      async verifyScope() {
        return {
          evidenceHash: pirate.scopeAuth.evidenceHash,
          validUntil: (await v4Stack.currentNow()) + 3600n,
          finish: async () => {},
        };
      },
    };
    const claimServer = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "pirate",
        sqlitePath: join(sandbox, "pirate-names-claims.sqlite"),
        rpcUrl: v4Stack.rpcUrl,
        source: v4Stack.source,
        expectedSourceSha256: v4Stack.expectedSourceSha256,
        maxSourceAgeSeconds: 300,
        authorization: pirate.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 500_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("packaged-names-budget")),
          budgetLimitWei: 10_000_000_000_000_000n,
        },
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [exportedIssuer],
        },
        suggestMaxAttempts: 6,
      },
      proofs,
      sourceOptions: v4Stack.sourceOptions,
      signGrant: (typedData) =>
        v4Stack.accounts.grantSigner.signTypedData(typedData as never),
      submitterAddress: v4Stack.accounts.submitter.address,
      signSubmitterTx: async (tx) =>
        (await v4Stack.accounts.submitter.signTransaction(
          tx,
        )) as TransactionSerializedEIP1559,
      afterBroadcast: async () => {
        await v4Stack.settle();
      },
    });
    cleanups.push(() => claimServer.close());
    claimServerUrl = claimServer.url;

    // 8. Launcher custody checks: bad mode (0644), missing key (no regen), and invalid key fail closed without key leakage.
    await chmod(signingKeyFile, 0o644);
    const badPermLauncher = spawnLauncher(
      enabledBound.launchConfigPath,
      "bad-perm",
    );
    const badPermExit = await badPermLauncher.exited;
    assert.notEqual(badPermExit.code, 0);
    assertNoKeyLeak("bad-perm logs", badPermLauncher.logs());
    await chmod(signingKeyFile, 0o600);

    const backupKeyFile = join(secretsDir, "pirate-names-issuer.backup.pem");
    await rename(signingKeyFile, backupKeyFile);
    const missingKeyLauncher = spawnLauncher(
      enabledBound.launchConfigPath,
      "missing-key",
    );
    const missingKeyExit = await missingKeyLauncher.exited;
    assert.notEqual(missingKeyExit.code, 0);
    await assert.rejects(() => lstat(signingKeyFile));
    assertNoKeyLeak("missing-key logs", missingKeyLauncher.logs());

    await writeFile(signingKeyFile, "not-a-valid-ed25519-pem\n", {
      mode: 0o600,
    });
    const invalidKeyLauncher = spawnLauncher(
      enabledBound.launchConfigPath,
      "invalid-key",
    );
    const invalidKeyExit = await invalidKeyLauncher.exited;
    assert.notEqual(invalidKeyExit.code, 0);
    assert.match(
      invalidKeyLauncher.logs(),
      /web2_pirate_names_signing_key_invalid/,
    );
    assert.equal(
      invalidKeyLauncher.logs().includes("not-a-valid-ed25519-pem"),
      false,
    );
    await rm(signingKeyFile);
    await rename(backupKeyFile, signingKeyFile);

    // 9. Healthy boot #1 via real full-launch.mjs + compiled workerd.
    const launcher1 = spawnLauncher(enabledBound.launchConfigPath, "boot-1");
    cleanups.push(async () => {
      await launcher1.stop();
    });
    await waitLauncherHttpsReady(launcher1);

    // Signed-out request -> 401 before minting any upstream token.
    const signedOutMine = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
    });
    assert.equal(signedOutMine.status, 401);
    assert.equal(capturedAuthHeaders.length, 0);

    // Signed-in member gets /mine 200 with claim: null.
    const auth1 = await signIn(member);
    const mineBeforeRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
      headers: { cookie: auth1.cookie },
    });
    assert.equal(
      mineBeforeRes.status,
      200,
      `mine before failed: ${mineBeforeRes.body.toString("utf8")}`,
    );
    assert.deepEqual(
      JSON.parse(mineBeforeRes.body.toString("utf8")) as PirateNameMineView,
      { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: null },
    );

    // Signed-in /suggest returns a canonical free label.
    const suggestRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/suggest",
      headers: { cookie: auth1.cookie },
    });
    assert.equal(suggestRes.status, 200);
    const suggestion = JSON.parse(
      suggestRes.body.toString("utf8"),
    ) as PirateClaimSuggestionView;
    assert.ok(isCanonicalSharedLabel(suggestion.label, 8));

    // Signed-in claim attempts with missing CSRF, wrong CSRF, or wrong Origin -> 403.
    const missingCsrfRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/claims",
      method: "POST",
      headers: {
        origin,
        cookie: auth1.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "packaged-claim-csrf-miss",
        label: suggestion.label,
      }),
    });
    assert.equal(missingCsrfRes.status, 403);

    const wrongCsrfRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/claims",
      method: "POST",
      headers: {
        origin,
        cookie: auth1.cookie,
        "x-csrf-token": "wrong-csrf-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "packaged-claim-csrf-wrong",
        label: suggestion.label,
      }),
    });
    assert.equal(wrongCsrfRes.status, 403);

    const wrongOriginRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/claims",
      method: "POST",
      headers: {
        origin: "https://evil.example",
        cookie: auth1.cookie,
        "x-csrf-token": auth1.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "packaged-claim-origin-wrong",
        label: suggestion.label,
      }),
    });
    assert.equal(wrongOriginRes.status, 403);

    // Valid signed-in claim settles on-chain through compiled workerd -> local startPirateNameClaimServer.
    const claimRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/claims",
      method: "POST",
      headers: {
        origin,
        cookie: auth1.cookie,
        "x-csrf-token": auth1.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "packaged-claim-00001",
        label: suggestion.label,
      }),
    });
    assert.equal(
      claimRes.status,
      200,
      `claim failed: ${claimRes.body.toString("utf8")}`,
    );
    const settled = JSON.parse(
      claimRes.body.toString("utf8"),
    ) as PirateClaimView;
    assert.equal(settled.state, "consumed");
    assert.equal(settled.label, suggestion.label);
    assert.equal(settled.name, `${suggestion.label}.pirate`);
    assert.equal(settled.recipient, getAddress(member.address));
    assert.ok(settled.receipt);

    const mineAfterRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
      headers: { cookie: auth1.cookie },
    });
    assert.equal(mineAfterRes.status, 200);
    assert.deepEqual(
      JSON.parse(mineAfterRes.body.toString("utf8")) as PirateNameMineView,
      { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: settled },
    );

    // Stop boot #1 cleanly and verify zero key material in logs.
    const exit1 = await launcher1.stop();
    assert.equal(exit1.code, 0, `boot-1 exit failed: ${launcher1.logs()}`);
    assertNoKeyLeak("boot-1 logs", launcher1.logs());

    // 10. Healthy boot #2 (service restart + fresh SIWE sign-in): /mine returns the exact same settled handle.
    const launcher2 = spawnLauncher(enabledBound.launchConfigPath, "boot-2");
    cleanups.push(async () => {
      await launcher2.stop();
    });
    await waitLauncherHttpsReady(launcher2);

    const signedOutAfterRestart = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
    });
    assert.equal(signedOutAfterRestart.status, 401);

    const auth2 = await signIn(member);
    assert.notEqual(auth2.cookie, auth1.cookie);
    const mineAfterRestartRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
      headers: { cookie: auth2.cookie },
    });
    assert.equal(mineAfterRestartRes.status, 200);
    assert.deepEqual(
      JSON.parse(
        mineAfterRestartRes.body.toString("utf8"),
      ) as PirateNameMineView,
      { schema: "pirate.v4-name-mine/1", tld: "pirate", claim: settled },
    );

    // 11. Unreachable claim service -> safe 503, community stays up, and picker fallback name still works.
    claimServiceUnreachable = true;
    const secondAuth = await signIn(secondMember);
    const unreachableMineRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/mine",
      headers: { cookie: secondAuth.cookie },
    });
    assert.equal(unreachableMineRes.status, 503);
    const unreachableMineBody = unreachableMineRes.body.toString("utf8");
    assertNoKeyLeak("unreachable /mine response", unreachableMineBody);
    assert.equal(
      (JSON.parse(unreachableMineBody) as { error: string }).error,
      "claim_service_unavailable",
    );

    const unreachableClaimRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/pirate-names/claims",
      method: "POST",
      headers: {
        origin,
        cookie: secondAuth.cookie,
        "x-csrf-token": secondAuth.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: "packaged-claim-outage-1",
        label: "fallbacklabel1",
      }),
    });
    assert.equal(unreachableClaimRes.status, 503);
    assert.equal(
      (
        JSON.parse(unreachableClaimRes.body.toString("utf8")) as {
          error: string;
        }
      ).error,
      "claim_service_unavailable",
    );

    // Community session/feed remain healthy and deterministic fallback display name works.
    const fallbackFeedRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/feed",
      headers: { cookie: secondAuth.cookie },
    });
    assert.equal(fallbackFeedRes.status, 200);
    const fallbackName = fallbackUserName(secondAuth.session.authorId);
    assert.match(fallbackName, /^User [0-9A-HJKMNP-TV-Z]{6}$/);
    assert.equal(fallbackUserName(secondAuth.session.authorId), fallbackName);

    const exit2 = await launcher2.stop();
    assert.equal(exit2.code, 0, `boot-2 exit failed: ${launcher2.logs()}`);
    assertNoKeyLeak("boot-2 logs", launcher2.logs());
  },
);
