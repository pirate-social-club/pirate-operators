/** Persistent Linux Web2 host managed key agent library (Row 6).
 *
 * Operator usage (via deploy/linux/web2-host-agent-cli.ts):
 *   1. --action emit-unit   --config <abs-0600-json>  (writes private 0600 unit)
 *   2. Administrator installs unit to /etc/systemd/system/<unit> (0644) and
 *      runs `systemctl enable <unit>` outside this tool.
 *   3. --action verify-unit --config <abs-0600-json>  (read-only enablement check)
 *   4. --action serve       --config <abs-0600-json>  (runs managed key agent;
 *      signals Type=notify readiness via systemd-notify --ready when NOTIFY_SOCKET
 *      is set so dependent host services order After= this unit).
 *
 * The running host service checks the replacement socket and authenticates
 * the agent for the same installation and issuer before its next request.
 * Offline clients stay pinned to the original socket. After a crash the
 * agent can reclaim its own lease only after proving the prior owner dead.
 * It removes a matching private socket only if it refuses a connection.
 */
import assert from "node:assert/strict";
import { policyDockerBinary } from "./web2-docker-transition.ts";
import { policyMaintenance } from "./web2-maintenance-transition.ts";
import { verifyLiveSigningPolicy } from "./web2-live-release.ts";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { lstat, readFile, readlink, realpath, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve as resolvePath } from "node:path";
import { reclaimDeadSocket } from "./community-dead-socket.ts";
import { installationReference, privateDirectory, privateFile, writePrivateFileOnce, type OperationLease } from "./backend-state.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { installedExecutionPaths, verifyWeb2BootstrapRelease, type InstalledArtifactVerificationScope, type Web2BootstrapRelease } from "./installed-release.ts";
import { validateAttendedGate, type AttendedGate } from "./web2-attended-import.ts";
import { startManagedKeyAgent, type ManagedKeyChannelClock, type Web2SigningAdmission } from "./managed-key-channel.ts";
import {
  createPinnedHttpsFirstGrantTransport,
  FIRST_GRANT_TRANSPORT_TIMEOUT_MS,
  validateFirstGrantTransportConfig,
  type FirstGrantBootstrapEvidence,
  type FirstGrantHttpTransport,
  type FirstGrantTransportConfig,
} from "./web2-grant-transport.ts";
import { selectedWeb2Network } from "./web2-network-profile.ts";
import { CommunityError } from "../../packages/community/common.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { directoryInstanceId, sharedBytes32 } from "../../packages/community/shared-identity.ts";
import type { Hex } from "viem";
import { emittedAgentPath, upgradeSigningGuard } from "./web2-upgrade-agent.ts";
import type { RegisteredPlanPolicy } from "./web2-plan-signing.ts";
import { manualEntrance, requireCanonicalTrust } from "./shared-ingress.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "./web2-service-lease.ts";

export interface Web2HostAgentKeyEntry {
  ref: string;
  generation: number;
  path: string;
  bytes: number;
  attended?: AttendedGate;
}

export interface Web2HostAgentSystemdConfig {
  unitName: string;
  /** Must be "/etc/systemd/system" (live) or an explicit offline root ending
   * with "/etc/systemd/system" (staged). Never written by this tool. */
  systemDirectory: string;
  serviceUser: string;
}

export interface Web2HostAgentConfig {
  schema: "pirate.linux-web2-host-agent/1";
  installationId: string;
  trust: TrustAnchor;
  issuerDigest: string;
  /** Dedicated separate private 0700 control directory for this agent's lease
   * (disjoint from the host service control directory and captured roots). */
  controlDirectory: string;
  agentDirectory: string;
  socket: string;
  web2SigningDirectory: string;
  keyAuthenticationFile: string;
  signingKeyFile: string;
  bootstrapFile: string;
  bindingPolicyFile: string;
  /** Installed separately after verifying the controller approval and the
   * exact signed upgrade bundle. Never derive these pins from the journal. */
  upgrade?: {
    originalPlanDigest: string;
    priorPolicyDigest: string;
    successorPolicyDigest: string;
    successorBootstrapDigest: string;
    controllerApprovalDigest: string;
  };
  registrationAuthority: RegisteredPlanPolicy["registrationAuthority"];
  keys: Web2HostAgentKeyEntry[];
  /** Optional first-grant bootstrap evidence file for generation-1 shared
   * installations before attended import completes. Never uses ambient fetch:
   * requires either `allowLiveHttps: true` (pinned strictly to the signed
   * `serviceOrigin` grant routes) or an explicit `firstGrantTransport`. */
  firstGrant?: {
    evidenceFile: string;
    allowLiveHttps?: boolean;
    timeoutMs?: number;
  };
  capturedRoots?: string[];
  systemd?: Web2HostAgentSystemdConfig;
}

export interface Web2HostAgentUnitProof {
  enabled: boolean;
  enablementScope: "live" | "staged";
  systemdExecuted: false;
  notifyType: "notify";
  unitName: string;
  emittedUnitPath: string;
  unitPath: string;
  symlinkPath: string;
  symlinkTarget?: string;
  execStart: string;
  unitSha256: string;
  wantedBy: "multi-user.target";
  userLingerUsed: false;
  standardOutputSuppressed: true;
  emittedStatus?: "created" | "reused";
}

const ED25519_PKCS8_BYTES = 48;
const MIN_EPOCH_MS = 1_000_000_000_000;
const HEX64 = /^[a-f0-9]{64}$/;
const ETH_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/;
const UNIT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,120}\.service$/;
const UNSAFE_ARGV_CHARS = /[\s"'`$%;&|<>\\*?[\]{}()\x00-\x1f\x7f]/;

function absPath(value: unknown, code = "web2_agent_path_invalid"): string {
  assert(
    typeof value === "string" &&
      value.length > 1 &&
      value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      isAbsolute(value) &&
      normalize(value) === value &&
      !value.endsWith("/"),
    code,
  );
  return value;
}

function exactKeys(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), code);
  assert.deepEqual(Object.keys(value as Record<string, unknown>).sort(), [...keys].sort(), code);
  return value as Record<string, unknown>;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function resolveDeepestPath(target: string): Promise<string> {
  const clean = absPath(target);
  const tail: string[] = [];
  let cur = clean;
  for (;;) {
    try {
      const resolved = await realpath(cur);
      return tail.length ? join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cur);
      if (parent === cur) return clean;
      tail.push(cur.slice(parent === "/" ? 1 : parent.length + 1));
      cur = parent;
    }
  }
}

async function assertDisjointFromRoots(target: string, roots: readonly string[]): Promise<void> {
  const canonicalTarget = await resolveDeepestPath(target);
  for (const root of roots) {
    const cleanRoot = absPath(root);
    const canonicalRoot = await resolveDeepestPath(cleanRoot);
    assert(
      !pathsOverlap(target, cleanRoot) && !pathsOverlap(canonicalTarget, canonicalRoot),
      "web2_agent_directory_overlap_refused",
    );
  }
}

function assertNonRootServiceUser(serviceUser: string): void {
  assert(/^[a-z_][a-z0-9_-]{0,31}$/.test(serviceUser), "web2_agent_systemd_user_invalid");
  assert(serviceUser !== "root", "web2_agent_systemd_root_user_refused");
  const uid = process.getuid?.();
  assert(uid !== undefined && uid !== 0, "web2_agent_systemd_root_user_refused");
  assert.equal(serviceUser, userInfo().username, "web2_agent_systemd_user_uid_mismatch");
}

function assertSystemdSystemDirectory(dir: string): { path: string; scope: "live" | "staged" } {
  const clean = absPath(dir, "web2_agent_systemd_path_invalid");
  assert(
    !/(?:^|\/)(?:\.config\/systemd|systemd\/user|linger)(?:\/|$)/.test(clean),
    "web2_agent_systemd_user_linger_refused",
  );
  if (clean === "/etc/systemd/system") return { path: clean, scope: "live" };
  assert(clean.endsWith("/etc/systemd/system"), "web2_agent_systemd_root_invalid");
  return { path: clean, scope: "staged" };
}

function assertUnitName(name: string): string {
  assert(
    typeof name === "string" && UNIT_NAME_RE.test(name) && !name.includes(".."),
    "web2_agent_systemd_unit_name_invalid",
  );
  return name;
}

export function renderWeb2HostAgentSystemdUnit(input: {
  installationId: string;
  unitName: string;
  serviceUser: string;
  execStart: string;
}): string {
  assertUnitName(input.unitName);
  assertNonRootServiceUser(input.serviceUser);
  assert(installationReference(input.installationId), "web2_agent_installation_id_invalid");
  return [
    "[Unit]",
    `Description=Pirate Web2 Managed Key Agent (${input.installationId})`,
    "After=local-fs.target",
    "",
    "[Service]",
    "Type=notify",
    "NotifyAccess=all",
    `User=${input.serviceUser}`,
    `ExecStart=${input.execStart}`,
    "StandardOutput=null",
    "StandardError=journal",
    "Restart=on-failure",
    "RestartSec=5",
    "Environment=PATH=/usr/bin:/bin",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function validateWeb2HostAgentSystemdUnit(
  unitContent: string,
  expected: { installationId: string; unitName: string; serviceUser: string; execStart: string },
): string {
  assert(
    !/enable-linger|loginctl|systemd\/user|--user|NODE_PATH|NODE_OPTIONS/i.test(unitContent),
    "web2_agent_systemd_user_linger_refused",
  );
  assert.equal(unitContent, renderWeb2HostAgentSystemdUnit(expected), "web2_agent_systemd_unit_content_mismatch");
  return createHash("sha256").update(unitContent, "utf8").digest("hex");
}

function resolveAgentExecStart(bootstrap: Web2BootstrapRelease, configFile: string): string {
  const execution = installedExecutionPaths(bootstrap);
  assert(
    Object.hasOwn(bootstrap.files, "source/deploy/linux/web2-host-agent-cli.ts"),
    "web2_agent_cli_entry_missing",
  );
  const cliEntry = join(bootstrap.sourceRoot, "deploy/linux/web2-host-agent-cli.ts");
  const cleanConfig = absPath(configFile, "web2_agent_path_invalid");
  for (const token of [execution.node, execution.loader, cliEntry, cleanConfig]) {
    assert(!UNSAFE_ARGV_CHARS.test(token), "web2_agent_systemd_argv_unsafe");
  }
  return `${execution.node} --import ${execution.loader} ${cliEntry} --action serve --config ${cleanConfig}`;
}

async function fileIdentity(path: string, expectedBytes: number, requireMode0600: boolean): Promise<{ real: string; key: string }> {
  const fh = await privateFile(path, expectedBytes);
  try {
    const st = await fh.stat();
    if (requireMode0600) assert.equal(st.mode & 0o777, 0o600, "web2_agent_secret_mode_invalid");
    assert.equal(st.size, expectedBytes, "web2_agent_secret_size_invalid");
    return { real: await realpath(path), key: `${st.dev}:${st.ino}` };
  } finally {
    await fh.close();
  }
}

export function deriveHostAdmissions(input: {
  bootstrapFile: string;
  bindingPolicyFile: string;
  bootstrap: Web2BootstrapRelease;
  policy: Web2RuntimeBindingPolicy;
  registrationAuthority: RegisteredPlanPolicy["registrationAuthority"];
}): Web2SigningAdmission[] {
  const targetDigest = web2TargetDigest(
    input.policy.target,
    publicIngressFrom(input.policy.ingress),
    input.policy.nativeRuntimeDirectory,
  );
  const durableScope = input.policy.graph.durableScope;
  const hostFingerprint = input.policy.hostFingerprint;
  const { generation } = input.policy;
  const upgraded = generation > 1;
  const directory = absPath(input.policy.bindingDirectory);
  const boundRuntimeFile = join(directory, upgraded ? "web2-upgrade-bound-runtime.json" : "web2-bound-runtime.json");
  const installPlanFile = join(absPath(input.policy.bindingDirectory), "web2-original.json");
  const admissions: Web2SigningAdmission[] = [
    { purpose: "full-release", generation, bootstrapFile: input.bootstrapFile, durableScope },
    { purpose: "application-release", generation, bootstrapFile: input.bootstrapFile, durableScope },
    {
      purpose: "host-admission",
      generation,
      hostFingerprint,
      releaseArtifactDigest: input.bootstrap.artifactDigest,
      targetDigest,
    },
    {
      purpose: "install-plan",
      generation,
      durableScope,
      hostFingerprint,
      releaseArtifactDigest: input.bootstrap.artifactDigest,
      releaseSourceDigest: input.bootstrap.sourceDigest,
      targetDigest,
      registeredPlan: {
        currentAdmissionFile: upgraded
          ? join(directory, "web2-upgrade-admission.json")
          : absPath(input.policy.currentAdmissionFile),
        boundRuntimeFile,
        registrationAuthority: input.registrationAuthority,
        bindingPolicyFile: input.bindingPolicyFile,
      },
    },
  ];
  // Renewal and deferred activation still use the original installation.
  admissions.push({ purpose: "publishing-activation", generation: 1, installPlanFile });
  if (input.policy.privatePracticeTemplate) {
    admissions.push({
      purpose: "private-practice-activation",
      generation: 1,
      installPlanFile,
      bindingPolicyFile: input.bindingPolicyFile,
    });
  }
  return admissions;
}

/** Validate the independent agent configuration, trust, verified signed
 * bootstrap + binding policy, key custody (refusing aliases and overlaps),
 * and derive signing admissions for the selected generation. */
export async function resolveWeb2HostAgentConfig(
  configFileInput: string,
  options: { now?: () => number; verificationScope?: InstalledArtifactVerificationScope; signal?: AbortSignal } = {},
) {
  const now = options.now ?? Date.now;
  const configFile = absPath(configFileInput);
  await privateDirectory(dirname(configFile));
  const raw = await readPrivateJSON<unknown>(configFile, 2 * 1024 ** 2);
  const allowedKeys = [
    "schema",
    "installationId",
    "trust",
    "issuerDigest",
    "controlDirectory",
    "agentDirectory",
    "socket",
    "web2SigningDirectory",
    "keyAuthenticationFile",
    "signingKeyFile",
    "bootstrapFile",
    "bindingPolicyFile",
    ...(raw && typeof raw === "object" && Object.hasOwn(raw, "upgrade") ? ["upgrade"] : []),
    "registrationAuthority",
    "keys",
    ...(raw && typeof raw === "object" && Object.hasOwn(raw, "firstGrant") ? ["firstGrant"] : []),
    ...(raw && typeof raw === "object" && Object.hasOwn(raw, "capturedRoots") ? ["capturedRoots"] : []),
    ...(raw && typeof raw === "object" && Object.hasOwn(raw, "systemd") ? ["systemd"] : []),
  ];
  exactKeys(raw, allowedKeys, "web2_agent_config_invalid");
  const cfg = raw as Web2HostAgentConfig;
  if (cfg.upgrade !== undefined) {
    exactKeys(cfg.upgrade, [
      "originalPlanDigest", "priorPolicyDigest", "successorPolicyDigest",
      "successorBootstrapDigest", "controllerApprovalDigest",
    ], "web2_agent_config_invalid");
    assert(Object.values(cfg.upgrade).every(v => typeof v === "string" && HEX64.test(v)), "web2_agent_config_invalid");
  }
  assert(cfg.schema === "pirate.linux-web2-host-agent/1", "web2_agent_config_invalid");
  assert(installationReference(cfg.installationId), "web2_agent_installation_id_invalid");

  // 1. Trust & canonical Ed25519 SPKI + issuerDigest
  exactKeys(cfg.trust, ["keyId", "spki"], "web2_agent_trust_invalid");
  assert(typeof cfg.trust.keyId === "string" && cfg.trust.keyId.length > 0 && typeof cfg.trust.spki === "string", "web2_agent_trust_invalid");
  const pubKey = createPublicKey({ key: Buffer.from(cfg.trust.spki, "base64"), format: "der", type: "spki" });
  assert.equal(pubKey.asymmetricKeyType, "ed25519", "web2_agent_trust_invalid");
  const canonicalSpki = (pubKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
  assert.equal(cfg.trust.spki, canonicalSpki, "web2_agent_trust_invalid");
  const issuerDigest = canonicalPublicKeyIdentity(cfg.trust);
  assert(HEX64.test(cfg.issuerDigest) && cfg.issuerDigest === issuerDigest, "web2_agent_issuer_digest_mismatch");

  // 2. Private directories & isolation
  const controlDirectory = absPath(cfg.controlDirectory);
  const agentDirectory = absPath(cfg.agentDirectory);
  const socket = absPath(cfg.socket);
  const web2SigningDirectory = absPath(cfg.web2SigningDirectory);
  const keyAuthenticationFile = absPath(cfg.keyAuthenticationFile);
  const signingKeyFile = absPath(cfg.signingKeyFile);
  const bootstrapFile = absPath(cfg.bootstrapFile);
  const bindingPolicyFile = absPath(cfg.bindingPolicyFile);

  assert(socket.startsWith(agentDirectory + "/"), "web2_agent_socket_location_invalid");
  assert(!pathsOverlap(web2SigningDirectory, agentDirectory), "web2_agent_directory_overlap_refused");
  assert(!pathsOverlap(controlDirectory, agentDirectory), "web2_agent_directory_overlap_refused");
  assert(!pathsOverlap(controlDirectory, web2SigningDirectory), "web2_agent_directory_overlap_refused");
  for (const dir of [controlDirectory, agentDirectory, web2SigningDirectory]) {
    await privateDirectory(dir);
  }

  // 3. Verify signed bootstrap release & signed binding policy (exact 4-key envelopes, pinned generation, active ms window)
  const bootstrapRaw = await readPrivateJSON<unknown>(bootstrapFile, 16 * 1024 ** 2);
  exactKeys(bootstrapRaw, ["schema", "keyId", "body", "signature"], "web2_agent_signed_record_invalid");
  const bootstrap = await verifyWeb2BootstrapRelease(bootstrapRaw as SignedRecord<Web2BootstrapRelease>, cfg.trust, options.verificationScope, options.signal);
  const policyRaw = await readPrivateJSON<unknown>(bindingPolicyFile, 16 * 1024 ** 2);
  exactKeys(policyRaw, ["schema", "keyId", "body", "signature"], "web2_agent_signed_record_invalid");
  const policy = verifyRecord(policyRaw as SignedRecord<Web2RuntimeBindingPolicy>, cfg.trust);
  policyMaintenance(policy);
  policyDockerBinary(policy);
  await verifyLiveSigningPolicy(policy, cfg.trust);
  const ingress = publicIngressFrom(policy.ingress);
  const stateRoots = policy.graph.stateRoots as Record<string, string | undefined>;
  const targetObj = policy.target as { installationId?: unknown } | undefined;
  assert(
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
      policy.installationId === cfg.installationId &&
      policy.graph.installationId === cfg.installationId &&
      targetObj?.installationId === cfg.installationId &&
      (cfg.upgrade === undefined
        ? policy.generation === 1
        : Number.isSafeInteger(policy.generation) && policy.generation > 1 &&
          cfg.upgrade.successorPolicyDigest === canonicalDigest(policyRaw) &&
          cfg.upgrade.successorBootstrapDigest === canonicalDigest(bootstrapRaw)) &&
      policy.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      policy.bootstrapSourceDigest === bootstrap.sourceDigest &&
      absPath(policy.graph.releaseRoot) === absPath(bootstrap.root) &&
      typeof stateRoots?.configuration === "string" &&
      absPath(stateRoots.configuration) === absPath(policy.bindingDirectory) &&
      ingress.origin === policy.origin,
    "web2_agent_policy_binding_mismatch",
  );
  assert(
    Number.isSafeInteger(policy.issuedAt) &&
      policy.issuedAt >= MIN_EPOCH_MS &&
      Number.isSafeInteger(policy.expiresAt) &&
      policy.expiresAt > policy.issuedAt,
    "web2_agent_policy_window_invalid",
  );
  const nowMs = now();
  assert(policy.issuedAt <= nowMs && nowMs < policy.expiresAt, "web2_agent_policy_window_inactive");
  exactKeys(
    cfg.registrationAuthority,
    ["registrar", "registrarRevision", "maxSafeBlockAgeSeconds"],
    "web2_agent_registration_authority_invalid",
  );
  assert(
    typeof cfg.registrationAuthority.registrar === "string" &&
      ETH_ADDRESS.test(cfg.registrationAuthority.registrar) &&
      typeof cfg.registrationAuthority.registrarRevision === "string" &&
      POSITIVE_DECIMAL.test(cfg.registrationAuthority.registrarRevision) &&
      typeof cfg.registrationAuthority.maxSafeBlockAgeSeconds === "string" &&
      POSITIVE_DECIMAL.test(cfg.registrationAuthority.maxSafeBlockAgeSeconds),
    "web2_agent_registration_authority_invalid",
  );

  // 4. Collect captured roots & verify agent/control/signing/keys are strictly outside them
  const capturedRoots = new Set<string>([
    absPath(bootstrap.root),
    absPath(policy.bindingDirectory),
    absPath(policy.nativeRuntimeDirectory),
    absPath(policy.ingress.dataDirectory),
    ...(cfg.capturedRoots ?? []).map((r) => absPath(r)),
  ]);
  if (stateRoots && typeof stateRoots === "object") {
    for (const rootPath of Object.values(stateRoots)) {
      if (typeof rootPath === "string" && rootPath.length > 0) capturedRoots.add(absPath(rootPath));
    }
  }
  const capturedList = [...capturedRoots];
  const entrance = manualEntrance(ingress);
  if (entrance) {
    const { tlsCertFile, tlsKeyFile } = entrance;
    for (const dir of new Set([dirname(tlsCertFile), dirname(tlsKeyFile)])) {
      await assertDisjointFromRoots(dir, [
        ...capturedRoots, controlDirectory, agentDirectory, web2SigningDirectory,
        dirname(configFile), dirname(bootstrapFile), dirname(bindingPolicyFile),
        dirname(signingKeyFile), dirname(keyAuthenticationFile),
        ...cfg.keys.map(entry => dirname(absPath(entry.path))),
        ...(cfg.systemd ? [cfg.systemd.systemDirectory] : []),
      ]);
      capturedList.push(dir);
    }
    if (ingress.tls.kind === "hns-primary")
      assert(requireCanonicalTrust(ingress)?.hostFingerprint === policy.hostFingerprint, "hns_primary_binding_changed");
  }
  let firstGrantEvidenceFile: string | undefined;
  if (cfg.firstGrant !== undefined) {
    exactKeys(
      cfg.firstGrant,
      [
        "evidenceFile",
        ...(Object.hasOwn(cfg.firstGrant, "allowLiveHttps") ? ["allowLiveHttps"] : []),
        ...(Object.hasOwn(cfg.firstGrant, "timeoutMs") ? ["timeoutMs"] : []),
      ],
      "web2_agent_config_invalid",
    );
    firstGrantEvidenceFile = absPath(cfg.firstGrant.evidenceFile);
    if (cfg.firstGrant.allowLiveHttps !== undefined) {
      assert(typeof cfg.firstGrant.allowLiveHttps === "boolean", "web2_agent_config_invalid");
    }
    if (cfg.firstGrant.timeoutMs !== undefined) {
      assert(
        typeof cfg.firstGrant.timeoutMs === "number" &&
          Number.isSafeInteger(cfg.firstGrant.timeoutMs) &&
          cfg.firstGrant.timeoutMs >= 100 &&
          cfg.firstGrant.timeoutMs <= FIRST_GRANT_TRANSPORT_TIMEOUT_MS,
        "web2_agent_config_invalid",
      );
    }
  }
  for (const privatePath of [
    controlDirectory,
    agentDirectory,
    web2SigningDirectory,
    signingKeyFile,
    keyAuthenticationFile,
    ...(firstGrantEvidenceFile ? [firstGrantEvidenceFile] : []),
  ]) {
    await assertDisjointFromRoots(privatePath, capturedList);
  }

  // 5. Single open for signingKeyFile (0600, 48-byte Ed25519 PKCS8 matching trust.spki) & keyAuthenticationFile (0600, 32 bytes)
  const signFh = await privateFile(signingKeyFile, ED25519_PKCS8_BYTES);
  let signBytes: Buffer | undefined;
  let signingId: { real: string; key: string };
  try {
    const st = await signFh.stat();
    assert.equal(st.mode & 0o777, 0o600, "web2_agent_secret_mode_invalid");
    assert.equal(st.size, ED25519_PKCS8_BYTES, "web2_agent_secret_size_invalid");
    signBytes = await signFh.readFile();
    const priv = createPrivateKey({ key: signBytes, format: "der", type: "pkcs8" });
    assert.equal(priv.asymmetricKeyType, "ed25519", "web2_agent_signing_key_invalid");
    const derived = (createPublicKey(priv).export({ format: "der", type: "spki" }) as Buffer).toString("base64");
    assert.equal(derived, canonicalSpki, "web2_agent_signing_key_invalid");
    signingId = { real: await realpath(signingKeyFile), key: `${st.dev}:${st.ino}` };
  } finally {
    signBytes?.fill(0);
    await signFh.close();
  }
  const authId = await fileIdentity(keyAuthenticationFile, 32, true);

  // 6. Validate served keys and refuse aliases to signing/auth/config/policy or duplicate keys
  const forbiddenIds = new Set<string>([signingId.key, authId.key]);
  const forbiddenPaths = new Set<string>([
    signingId.real,
    authId.real,
    await realpath(configFile),
    await realpath(bootstrapFile),
    await realpath(bindingPolicyFile),
  ]);
  for (const p of [configFile, bootstrapFile, bindingPolicyFile]) {
    const st = await lstat(p);
    forbiddenIds.add(`${st.dev}:${st.ino}`);
  }

  assert(Array.isArray(cfg.keys), "web2_agent_keys_invalid");
  const seenRefs = new Set<string>();
  const validatedKeys: Web2HostAgentKeyEntry[] = [];
  for (const entry of cfg.keys) {
    exactKeys(entry, ["ref", "generation", "path", "bytes", ...(Object.hasOwn(entry, "attended") ? ["attended"] : [])], "web2_agent_keys_invalid");
    assert(
      typeof entry.ref === "string" &&
        entry.ref.length > 0 &&
        entry.ref.length <= 256 &&
        !/[\x00-\x1f\x7f]/.test(entry.ref) &&
        Number.isSafeInteger(entry.generation) &&
        entry.generation > 0 &&
        Number.isSafeInteger(entry.bytes) &&
        entry.bytes > 0 &&
        entry.bytes <= 8192,
      "web2_agent_keys_invalid",
    );
    const refKey = `${entry.ref}:${entry.generation}`;
    assert(!seenRefs.has(refKey), "web2_agent_key_duplicate");
    seenRefs.add(refKey);
    const keyPath = absPath(entry.path);
    await assertDisjointFromRoots(keyPath, capturedList);
    const id = await fileIdentity(keyPath, entry.bytes, true);
    assert(!forbiddenIds.has(id.key) && !forbiddenPaths.has(id.real), "web2_agent_key_alias_refused");
    forbiddenIds.add(id.key);
    forbiddenPaths.add(id.real);
    if (Object.hasOwn(entry, "attended")) {
      assert(entry.attended && policy.publisherCustody && entry.ref === "service-auth" &&
        entry.generation === 1 && entry.bytes === 43, "web2_agent_keys_invalid");
      await validateAttendedGate(entry.attended);
      // The signed public inputs belong in service state. Only the role
      // bytes above must live outside all captured service roots.
      await assertDisjointFromRoots(entry.attended.managedInputsFile, [
        controlDirectory, agentDirectory, web2SigningDirectory, ...forbiddenPaths,
        ...cfg.keys.map(other => absPath(other.path)),
      ]);
    }
    validatedKeys.push({ ref: entry.ref, generation: entry.generation, path: keyPath, bytes: entry.bytes,
      ...(entry.attended ? { attended: entry.attended } : {}) });
  }
  if (policy.publisherCustody) {
    assert(
      validatedKeys.some(
        (k) =>
          k.ref === policy.publisherCustody!.keyReference &&
          k.generation === policy.publisherCustody!.generation,
      ),
      "web2_agent_publisher_custody_key_missing",
    );
  }

  let admissions = deriveHostAdmissions({
    bootstrapFile,
    bindingPolicyFile,
    bootstrap,
    policy,
    registrationAuthority: cfg.registrationAuthority,
  });

  const bootstrapDigest = canonicalDigest(bootstrapRaw);
  const bindingPolicyDigest = canonicalDigest(policyRaw);
  const { pendingAtOpen, beforeSign } = await upgradeSigningGuard(cfg, policy, now, bootstrapDigest);
  if (!pendingAtOpen) admissions = admissions.filter(a => a.generation === 1);

  return {
    beforeSign,
    bootstrapDigest,
    bindingPolicyDigest,
    configFile,
    cfg,
    issuerDigest,
    bootstrap,
    policy,
    controlDirectory,
    agentDirectory,
    socket,
    web2SigningDirectory,
    keyAuthenticationFile,
    signingKeyFile,
    validatedKeys,
    capturedRoots: capturedList,
    admissions,
  };
}

export interface StartWeb2HostAgentOptions {
  notifyReady?: () => Promise<void>;
  /** The signal ends the start only while it still reads and checks files. */
  signal?: AbortSignal;
  /** Optional verified first-grant transport binding for generation-1 attended
   * installations before import completes. */
  firstGrant?: FirstGrantTransportConfig;
  /** Optional explicit HTTP transport for `cfg.firstGrant` when configured in
   * `agent.json` without `allowLiveHttps`. */
  firstGrantTransport?: FirstGrantHttpTransport;
  clock?: ManagedKeyChannelClock;
}

/** Start the persistent managed key agent on its dedicated private control
 * lease. Takes over the lock and socket of a killed agent, refuses any other
 * pre-existing socket without deleting it, signals optional Type=notify
 * readiness once listening, and handles partial failure cleanly. */
export async function startWeb2HostAgent(
  configFile: string,
  options: StartWeb2HostAgentOptions = {},
): Promise<{
  installationId: string;
  socket: string;
  lease: OperationLease;
  admissionsCount: number;
  close(): Promise<void>;
}> {
  const now = options.clock?.now ?? Date.now;
  const resolved = await resolveWeb2HostAgentConfig(configFile, {
    ...(options.clock?.now ? { now: options.clock.now } : {}),
    signal: options.signal,
  }).catch((error) => {
    options.signal?.throwIfAborted();
    throw error;
  });
  options.signal?.throwIfAborted();
  let firstGrant: FirstGrantTransportConfig | undefined;
  let configuredFirstGrant = options.firstGrant;
  const serviceAuthForFirstGrant = resolved.validatedKeys.find(
    (k) => k.ref === "service-auth" && k.generation === 1 && k.bytes === 43 && k.attended,
  );
  const firstGrantAlreadyImported = Boolean(
    serviceAuthForFirstGrant?.attended &&
      (await lstat(serviceAuthForFirstGrant.attended.managedInputsFile).then(
        () => true,
        () => false,
      )),
  );
  // Once attended import completes (or on upgrade / post-gen-1 renewal), first-grant
  // transport stays permanently closed and restarts must not depend on expired bootstrap evidence.
  const firstGrantInactiveOnStart =
    firstGrantAlreadyImported ||
    resolved.cfg.upgrade !== undefined ||
    resolved.policy.generation !== 1;
  if (
    configuredFirstGrant === undefined &&
    resolved.cfg.firstGrant !== undefined &&
    !firstGrantInactiveOnStart
  ) {
    const evidenceRecord = await readPrivateJSON<SignedRecord<FirstGrantBootstrapEvidence>>(
      resolved.cfg.firstGrant.evidenceFile,
      256 * 1024,
    );
    const body = verifyRecord(evidenceRecord, resolved.cfg.trust);
    const send =
      options.firstGrantTransport ??
      (resolved.cfg.firstGrant.allowLiveHttps === true
        ? createPinnedHttpsFirstGrantTransport(body.serviceOrigin)
        : undefined);
    if (!send) {
      throw new CommunityError("first_grant_transport_unavailable", 503);
    }
    configuredFirstGrant = {
      evidence: evidenceRecord,
      send,
      ...(resolved.cfg.firstGrant.timeoutMs !== undefined
        ? { timeoutMs: resolved.cfg.firstGrant.timeoutMs }
        : {}),
    };
  }
  if (configuredFirstGrant !== undefined) {
    const serviceAuth = serviceAuthForFirstGrant;
    if (
      resolved.cfg.upgrade !== undefined ||
      resolved.policy.generation !== 1 ||
      !resolved.policy.publisherCustody ||
      resolved.policy.publisherCustody.keyReference !== "publisher" ||
      resolved.policy.publisherCustody.generation !== 1 ||
      !serviceAuth?.attended
    ) {
      throw new CommunityError("first_grant_bootstrap_invalid", 409);
    }
    const expectedCommunityId =
      resolved.policy.preassignedCommunityKey !== undefined
        ? (directoryInstanceId(
            selectedWeb2Network("testnet").chainId,
            sharedBytes32(resolved.policy.preassignedCommunityKey),
          ).toLowerCase() as Hex)
        : undefined;
    const validated = await validateFirstGrantTransportConfig(
      configuredFirstGrant,
      resolved.cfg.trust,
      {
        installationId: resolved.cfg.installationId,
        attended: serviceAuth.attended,
        bindingPolicyDigest: resolved.bindingPolicyDigest,
        siteOrigin: resolved.policy.origin,
        publisher: address(resolved.policy.publisherCustody.publisher),
        ...(expectedCommunityId ? { communityId: expectedCommunityId } : {}),
        allowedOrigins: resolved.policy.graph.allowedOrigins,
        policyWindow: {
          issuedAt: resolved.policy.issuedAt,
          expiresAt: resolved.policy.expiresAt,
        },
        now,
      },
    );
    const callerBeforeRequest = configuredFirstGrant.beforeRequest;
    firstGrant = {
      ...configuredFirstGrant,
      evidence: validated.evidenceRecord,
      beforeRequest: async () => {
        const at = now();
        assert(
          resolved.policy.issuedAt <= at && at < resolved.policy.expiresAt,
          "web2_agent_policy_window_inactive",
        );
        const currentPolicy = await readPrivateJSON<unknown>(resolved.cfg.bindingPolicyFile, 16 * 1024 ** 2);
        assert(
          canonicalDigest(currentPolicy) === resolved.bindingPolicyDigest,
          "web2_agent_policy_binding_mismatch",
        );
        const currentBootstrap = await readPrivateJSON<unknown>(resolved.cfg.bootstrapFile, 16 * 1024 ** 2);
        assert(
          canonicalDigest(currentBootstrap) === resolved.bootstrapDigest,
          "web2_agent_bootstrap_changed",
        );
        await callerBeforeRequest?.();
      },
    };
  }
  const control = await acquireWeb2ServiceControl(resolved.controlDirectory, resolved.cfg.installationId, {
    ownerKind: "web2-host-agent",
    // An upgrade needs this agent to sign while its maintenance guard is held.
    reclaimDeadService: { maintenanceDirectory: null },
  });
  let authBytes: Buffer | undefined;
  let agent: Awaited<ReturnType<typeof startManagedKeyAgent>> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  const close = () => {
    if (closed) return Promise.resolve();
    closing ??= (async () => {
      // Preserve the dedicated control lease if agent.close() fails so custody
      // is never released while the Unix socket server may still be active.
      if (agent) {
        await agent.close();
        agent = undefined;
      }
      await control.closeControl();
      closed = true;
    })().finally(() => {
      closing = undefined;
    });
    return closing;
  };

  try {
    await reclaimDeadSocket(resolved.socket, () => control.lease.assertHeld()).catch((cause) => {
      if (!cause?.message?.startsWith("community_socket_not_reclaimable")) throw cause;
      throw new Error("web2_agent_socket_exists", { cause });
    });
    const authFh = await privateFile(resolved.keyAuthenticationFile, 32);
    try {
      authBytes = await authFh.readFile();
      assert.equal(authBytes.length, 32, "web2_agent_secret_size_invalid");
    } finally {
      await authFh.close();
    }
    agent = await startManagedKeyAgent({
      socket: resolved.socket,
      directory: resolved.agentDirectory,
      installationId: resolved.cfg.installationId,
      authenticationKey: authBytes,
      lease: control.lease,
      keys: resolved.validatedKeys,
      signingKeyFile: resolved.signingKeyFile,
      trust: resolved.cfg.trust,
      permittedProfileDigests: new Set(),
      web2Signing: { directory: resolved.web2SigningDirectory, admissions: resolved.admissions, beforeSign: resolved.beforeSign, bootstrapDigest: resolved.bootstrapDigest },
      ...(firstGrant ? { firstGrant } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
      capturedRoots: resolved.capturedRoots,
    });
    authBytes.fill(0);
    authBytes = undefined;
    if (options.notifyReady) await options.notifyReady();
    return {
      installationId: resolved.cfg.installationId,
      socket: resolved.socket,
      lease: control.lease,
      admissionsCount: resolved.admissions.length,
      close,
    };
  } catch (error) {
    authBytes?.fill(0);
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "web2_agent_startup_and_cleanup_failed");
    }
    throw error;
  }
}

/** Unprivileged step: render and write the exact Type=notify systemd system
 * unit privately (0600) under controlDirectory. Never writes to /etc/systemd/system. */
export async function emitWeb2HostAgentUnit(configFile: string, options: { verificationScope?: InstalledArtifactVerificationScope } = {}): Promise<{
  unitName: string;
  emittedUnitPath: string;
  execStart: string;
  unitSha256: string;
  notifyType: "notify";
  emittedStatus: "created" | "reused";
}> {
  const resolved = await resolveWeb2HostAgentConfig(configFile, options);
  assert(resolved.cfg.systemd, "web2_agent_systemd_config_required");
  assertSystemdSystemDirectory(resolved.cfg.systemd.systemDirectory);
  const execStart = resolveAgentExecStart(resolved.bootstrap, resolved.configFile);
  const rendered = renderWeb2HostAgentSystemdUnit({
    installationId: resolved.cfg.installationId,
    unitName: resolved.cfg.systemd.unitName,
    serviceUser: resolved.cfg.systemd.serviceUser,
    execStart,
  });
  const unitSha256 = validateWeb2HostAgentSystemdUnit(rendered, {
    installationId: resolved.cfg.installationId,
    unitName: resolved.cfg.systemd.unitName,
    serviceUser: resolved.cfg.systemd.serviceUser,
    execStart,
  });
  const emittedUnitPath = emittedAgentPath(resolved.controlDirectory, resolved.cfg.systemd.unitName, resolved.policy.generation);
  const bytes = Buffer.from(rendered, "utf8");
  const existing = await privateFile(emittedUnitPath, 65536).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  });
  const found = await existing?.readFile().finally(() => existing.close());
  const reused = found?.equals(bytes) ?? false;
  if (!reused) {
    if (found) {
      // An upgrade that went back, or was cut here, leaves its unit behind, and
      // the next attempt may be another release. Nothing reads this copy: the
      // upgrade command writes the installed unit itself.
      assert(resolved.policy.generation > 1, "web2_agent_existing_material_mismatch");
      await unlink(emittedUnitPath);
    }
    await writePrivateFileOnce(emittedUnitPath, bytes);
  }
  return {
    unitName: resolved.cfg.systemd.unitName,
    emittedUnitPath,
    execStart,
    unitSha256,
    notifyType: "notify",
    emittedStatus: reused ? "reused" : "created",
  };
}

/** Read-only check of the installed systemd system unit and canonical
 * multi-user.target.wants symlink without executing systemd. */
export async function verifyWeb2HostAgentUnitEnabled(configFile: string, options: { verificationScope?: InstalledArtifactVerificationScope } = {}): Promise<Web2HostAgentUnitProof> {
  const resolved = await resolveWeb2HostAgentConfig(configFile, options);
  assert(resolved.cfg.systemd, "web2_agent_systemd_config_required");
  const { path: systemDir, scope } = assertSystemdSystemDirectory(resolved.cfg.systemd.systemDirectory);
  const unitName = assertUnitName(resolved.cfg.systemd.unitName);
  const execStart = resolveAgentExecStart(resolved.bootstrap, resolved.configFile);
  const rendered = renderWeb2HostAgentSystemdUnit({
    installationId: resolved.cfg.installationId,
    unitName,
    serviceUser: resolved.cfg.systemd.serviceUser,
    execStart,
  });
  const unitSha256 = validateWeb2HostAgentSystemdUnit(rendered, {
    installationId: resolved.cfg.installationId,
    unitName,
    serviceUser: resolved.cfg.systemd.serviceUser,
    execStart,
  });
  const emittedUnitPath = emittedAgentPath(resolved.controlDirectory, unitName, resolved.policy.generation);
  const unitPath = join(systemDir, unitName);
  const wantsDir = join(systemDir, "multi-user.target.wants");
  const symlinkPath = join(wantsDir, unitName);

  try {
    const sysStat = await lstat(systemDir);
    assert(sysStat.isDirectory() && !sysStat.isSymbolicLink() && !(sysStat.mode & 0o022), "web2_agent_systemd_dir_writable");
    const wantsStat = await lstat(wantsDir);
    assert(wantsStat.isDirectory() && !wantsStat.isSymbolicLink() && !(wantsStat.mode & 0o022), "web2_agent_systemd_dir_writable");
    const unitStat = await lstat(unitPath);
    assert(unitStat.isFile() && !unitStat.isSymbolicLink() && !(unitStat.mode & 0o022), "web2_agent_systemd_unit_invalid");
    const canonicalUnit = await realpath(unitPath);
    assert.equal(canonicalUnit, unitPath, "web2_agent_systemd_unit_invalid");
    const content = await readFile(unitPath, "utf8");
    validateWeb2HostAgentSystemdUnit(content, {
      installationId: resolved.cfg.installationId,
      unitName,
      serviceUser: resolved.cfg.systemd.serviceUser,
      execStart,
    });
    const linkStat = await lstat(symlinkPath);
    assert(linkStat.isSymbolicLink(), "web2_agent_systemd_enablement_symlink_required");
    const symlinkTarget = await readlink(symlinkPath);
    const resolvedTarget = resolvePath(dirname(symlinkPath), symlinkTarget);
    const canonicalLink = await realpath(symlinkPath);
    assert(
      resolvedTarget === unitPath && canonicalLink === canonicalUnit,
      "web2_agent_systemd_enablement_target_mismatch",
    );
    return {
      enabled: true,
      enablementScope: scope,
      systemdExecuted: false,
      notifyType: "notify",
      unitName,
      emittedUnitPath,
      unitPath,
      symlinkPath,
      symlinkTarget,
      execStart,
      unitSha256,
      wantedBy: "multi-user.target",
      userLingerUsed: false,
      standardOutputSuppressed: true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        enabled: false,
        enablementScope: scope,
        systemdExecuted: false,
        notifyType: "notify",
        unitName,
        emittedUnitPath,
        unitPath,
        symlinkPath,
        execStart,
        unitSha256,
        wantedBy: "multi-user.target",
        userLingerUsed: false,
        standardOutputSuppressed: true,
      };
    }
    throw error;
  }
}
