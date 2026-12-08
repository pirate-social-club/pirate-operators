/** Opt-in Linux Web2 `.pirate` names proxy release policy, graph wiring, and
 * host-custody Ed25519 signing key enforcement. Kept separate from Live,
 * Telegram, and private-practice release wiring so names remain an explicit
 * operator opt-in and unconfigured installs stay unchanged (404). */
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, statfs } from "node:fs/promises";
import { basename, dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { parseEd25519PrivateKeyDer, parseEd25519PublicKeyDer } from "../../services/pirate-name-claim-auth.ts";
import { privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import type { NativeGraph } from "./full-native-config.ts";

export const WEB2_PIRATE_NAMES_POLICY_SCHEMA = "pirate.web2-pirate-names-policy/1" as const;
export const DEFAULT_PIRATE_NAMES_AUDIENCE = "pirate-name-claim-service:pirate";
export const DEFAULT_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS = 60;
export const MIN_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS = 1;
export const MAX_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS = 300;
export const MIN_PIRATE_NAMES_TIMEOUT_MS = 500;
export const MAX_PIRATE_NAMES_TIMEOUT_MS = 30_000;
export const PIRATE_NAMES_PROXY_CONFIG_BINDING = "PIRATE_NAMES_PROXY_CONFIG_JSON";
export const PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING = "PIRATE_NAMES_PROXY_SIGNING_KEY_PEM";
export const LINUX_TMPFS_MAGIC = 0x01021994;
export const LINUX_RAMFS_MAGIC = 0x858458f6;

const VOLATILE_SIGNING_KEY_ROOTS = ["/run", "/var/run", "/dev/shm", "/tmp", "/var/tmp"] as const;

export type Web2PirateNamesPolicySelection =
  | { schema: "pirate.web2-pirate-names-policy/1"; enabled: false }
  | {
      schema: "pirate.web2-pirate-names-policy/1";
      enabled: true;
      claimServiceBaseUrl: string;
      audience: string;
      issuer: string;
      keyId: string;
      communityId?: Hex;
      signingKeyFile: string;
      publicKeyFile: string;
      tokenLifetimeSeconds?: number;
      timeoutMs?: number;
    };

export interface Web2PirateNamesProxyConfigBinding {
  claimServiceBaseUrl: string;
  audience: string;
  issuer: string;
  communityId: Hex;
  keyId: string;
  tokenLifetimeSeconds: number;
  timeoutMs?: number;
}

export interface Web2PirateNamesKeyMaterializationResult {
  created: boolean;
  signingKeyFile: string;
  publicKeyFile: string;
  publicKeyPem: string;
  publicKeySha256: string;
}

export interface Web2PirateNamesIssuerExport {
  issuer: string;
  communityId: Hex;
  keyId: string;
  publicKeyPem: string;
}

const SECRET_LITERAL_FIELDS = new Set([
  "signingKeyPem", "signingKey", "privateKey", "privateKeyPem",
  "secret", "secretKey", "token", "apiKey", "password",
]);
const DISABLED_POLICY_KEYS = new Set(["schema", "enabled"]);
const ENABLED_POLICY_KEYS = new Set([
  "schema", "enabled", "claimServiceBaseUrl", "audience", "issuer", "keyId",
  "communityId", "signingKeyFile", "publicKeyFile", "tokenLifetimeSeconds", "timeoutMs",
]);
const CONFIG_BINDING_KEYS = new Set([
  "claimServiceBaseUrl", "audience", "issuer", "communityId", "keyId", "tokenLifetimeSeconds", "timeoutMs",
]);

function assertPlainObject(value: unknown, code: string): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), code);
}

function assertPrivatePath(value: unknown, code: string): asserts value is string {
  assert(
    typeof value === "string" && value.startsWith("/") && value.length > 1 && value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) && !value.split("/").includes(".."),
    code,
  );
}

/** Refuse signing-key paths under volatile locations (`/run`, `/var/run`,
 * `/dev/shm`, `/tmp`, `/var/tmp`) that do not survive host reboot. */
export function assertDurablePirateNamesSigningKeyPath(signingKeyFile: string): void {
  assertPrivatePath(signingKeyFile, "web2_pirate_names_signing_key_file_invalid");
  const normalized = posix.normalize(signingKeyFile);
  for (const root of VOLATILE_SIGNING_KEY_ROOTS) {
    assert(
      normalized !== root && !normalized.startsWith(`${root}/`),
      "web2_pirate_names_signing_key_volatile_path_refused",
    );
  }
}

/** Verify the signing key directory survives reboot: refuses volatile path
 * prefixes (before and after symlink resolution) and refuses Linux `tmpfs`
 * (`0x01021994`) / `ramfs` (`0x858458f6`) filesystems via `fs.statfs`. */
export async function assertDurablePirateNamesSigningKeyStorage(
  signingKeyFile: string,
  options?: { statfsFn?: (path: string) => Promise<{ type: number }> },
): Promise<void> {
  assertDurablePirateNamesSigningKeyPath(signingKeyFile);
  let probeDir = dirname(posix.normalize(signingKeyFile));
  while (!(await pathExists(probeDir))) {
    const parent = dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  const resolvedDir = await realpath(probeDir);
  assertDurablePirateNamesSigningKeyPath(resolvedDir);
  const fsInfo = await (options?.statfsFn ?? statfs)(resolvedDir);
  assert(
    fsInfo.type !== LINUX_TMPFS_MAGIC && fsInfo.type !== LINUX_RAMFS_MAGIC,
    "web2_pirate_names_signing_key_tmpfs_refused",
  );
}

function assertClosedKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  secretCode = "web2_pirate_names_policy_secret_literal_refused",
  unknownPrefix = "web2_pirate_names_policy_unknown_field",
) {
  for (const key of Object.keys(record)) {
    assert(!SECRET_LITERAL_FIELDS.has(key), secretCode);
    assert(allowed.has(key), `${unknownPrefix}:${key}`);
  }
}

function assertStrictHttpsEndpoint(value: unknown, code: string): { url: URL; normalizedBaseUrl: string } {
  assert(
    typeof value === "string" && value.length > 0 && value.length <= 2048 && value === value.trim() &&
      !/[\x00-\x1f\x7f]/.test(value) && !value.includes("?") && !value.includes("#"),
    code,
  );
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(code); }
  assert(url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password && !url.search && !url.hash, code);
  return { url, normalizedBaseUrl: value.replace(/\/+$/, "") };
}

function assertNonZeroBytes32(value: unknown, code: string): Hex {
  assert(typeof value === "string" && value === value.trim() && /^0x[0-9a-fA-F]{64}$/.test(value) && !/^0x0{64}$/.test(value), code);
  return value.toLowerCase() as Hex;
}

function assertIssuer(value: unknown, expectedOrigin?: string): string {
  assert(
    typeof value === "string" && value.length > 0 && value.length <= 253 &&
      value === value.trim() && !/[\x00-\x1f\x7f\s:/]/.test(value),
    "web2_pirate_names_issuer_invalid",
  );
  if (expectedOrigin !== undefined) {
    const { url } = assertStrictHttpsEndpoint(expectedOrigin, "web2_pirate_names_community_origin_invalid");
    assert(value === url.hostname, "web2_pirate_names_issuer_must_match_community_host");
  }
  return value;
}

function assertAudience(value: unknown): string {
  assert(
    typeof value === "string" && value.length > 0 && value.length <= 256 &&
      value === value.trim() && !/[\x00-\x1f\x7f]/.test(value),
    "web2_pirate_names_audience_invalid",
  );
  return value;
}

function assertKeyId(value: unknown): string {
  assert(
    typeof value === "string" && value.length > 0 && value.length <= 128 &&
      value === value.trim() && !/[\x00-\x1f\x7f\s]/.test(value),
    "web2_pirate_names_key_id_invalid",
  );
  return value;
}

function assertTokenLifetimeSeconds(value: unknown): number {
  if (value === undefined) return DEFAULT_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS;
  assert(
    typeof value === "number" && Number.isSafeInteger(value) &&
      value >= MIN_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS && value <= MAX_PIRATE_NAMES_TOKEN_LIFETIME_SECONDS,
    "web2_pirate_names_token_lifetime_invalid",
  );
  return value;
}

function assertTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  assert(
    typeof value === "number" && Number.isSafeInteger(value) &&
      value >= MIN_PIRATE_NAMES_TIMEOUT_MS && value <= MAX_PIRATE_NAMES_TIMEOUT_MS,
    "web2_pirate_names_timeout_ms_invalid",
  );
  return value;
}

export function validateWeb2PirateNamesPolicy(selection: Web2PirateNamesPolicySelection, expectedOrigin?: string): void {
  assertPlainObject(selection, "web2_pirate_names_policy_invalid");
  const raw = selection as unknown as Record<string, unknown>;
  assert(raw.schema === WEB2_PIRATE_NAMES_POLICY_SCHEMA && typeof raw.enabled === "boolean", "web2_pirate_names_policy_invalid");
  if (!selection.enabled) {
    assertClosedKeys(raw, DISABLED_POLICY_KEYS);
    return;
  }
  assertClosedKeys(raw, ENABLED_POLICY_KEYS);
  assertStrictHttpsEndpoint(selection.claimServiceBaseUrl, "web2_pirate_names_claim_url_invalid");
  assertAudience(selection.audience);
  assertIssuer(selection.issuer, expectedOrigin);
  assertKeyId(selection.keyId);
  if (selection.communityId !== undefined) assertNonZeroBytes32(selection.communityId, "web2_pirate_names_community_id_invalid");
  assertPrivatePath(selection.signingKeyFile, "web2_pirate_names_signing_key_file_invalid");
  assertPrivatePath(selection.publicKeyFile, "web2_pirate_names_public_key_file_invalid");
  assert(selection.signingKeyFile !== selection.publicKeyFile, "web2_pirate_names_key_paths_must_be_distinct");
  assertTokenLifetimeSeconds(selection.tokenLifetimeSeconds);
  assertTimeoutMs(selection.timeoutMs);
}

export function assertNoDirectPirateNamesGraphBindings(
  graph: Pick<NativeGraph, "applicationBindings" | "secretBindings" | "actors">,
): void {
  assert(
    !graph.applicationBindings.some((b) => b.name.startsWith("PIRATE_NAMES_")) &&
      !graph.secretBindings.some((b) => b.name.startsWith("PIRATE_NAMES_")) &&
      !graph.actors.some((actor) => actor.bindings.some((b) => b.name.startsWith("PIRATE_NAMES_"))),
    "web2_pirate_names_direct_graph_binding_refused",
  );
}

export function applyWeb2PirateNamesToGraph(
  baseGraph: NativeGraph,
  selection?: Web2PirateNamesPolicySelection,
  communityId?: Hex,
  expectedOrigin?: string,
): { graph: NativeGraph; pirateNamesEnabled: boolean } {
  assertNoDirectPirateNamesGraphBindings(baseGraph);
  const graph = structuredClone(baseGraph);
  if (!selection) return { graph, pirateNamesEnabled: false };
  validateWeb2PirateNamesPolicy(selection, expectedOrigin);
  if (!selection.enabled) return { graph, pirateNamesEnabled: false };

  const { url: claimUrl, normalizedBaseUrl } = assertStrictHttpsEndpoint(selection.claimServiceBaseUrl, "web2_pirate_names_claim_url_invalid");
  const audience = assertAudience(selection.audience);
  const issuer = assertIssuer(selection.issuer, expectedOrigin);
  const keyId = assertKeyId(selection.keyId);
  const tokenLifetimeSeconds = assertTokenLifetimeSeconds(selection.tokenLifetimeSeconds);
  const timeoutMs = assertTimeoutMs(selection.timeoutMs);

  let resolvedCommunityId: Hex;
  if (selection.communityId !== undefined && communityId !== undefined) {
    const policyCid = assertNonZeroBytes32(selection.communityId, "web2_pirate_names_community_id_invalid");
    const runtimeCid = assertNonZeroBytes32(communityId, "web2_pirate_names_community_id_invalid");
    assert(policyCid === runtimeCid, "web2_pirate_names_community_id_mismatch");
    resolvedCommunityId = runtimeCid;
  } else {
    resolvedCommunityId = assertNonZeroBytes32(selection.communityId ?? communityId, "web2_pirate_names_community_id_required");
  }

  assert(graph.allowedOrigins.includes(claimUrl.origin), "web2_pirate_names_claim_origin_not_allowed");
  assert(!graph.secretBindings.some((entry) => entry.path === selection.signingKeyFile), "web2_pirate_names_secret_files_must_be_distinct");

  const configBinding: Web2PirateNamesProxyConfigBinding = {
    claimServiceBaseUrl: normalizedBaseUrl,
    audience,
    issuer,
    communityId: resolvedCommunityId,
    keyId,
    tokenLifetimeSeconds,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };

  graph.applicationBindings = [
    ...graph.applicationBindings,
    { name: PIRATE_NAMES_PROXY_CONFIG_BINDING, text: JSON.stringify(configBinding) },
  ];
  graph.secretBindings = [
    ...graph.secretBindings,
    { name: PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING, path: selection.signingKeyFile },
  ];
  return { graph, pirateNamesEnabled: true };
}

function deriveAndValidateEd25519SpkiFromPkcs8(pem: string): { publicKeyPem: string; publicKeySha256: string } {
  try {
    parseEd25519PrivateKeyDer(pem, "signingKeyFile");
    const priv = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
    if (priv.asymmetricKeyType !== "ed25519") throw new Error("not_ed25519");
    const publicKeyPem = createPublicKey(priv).export({ format: "pem", type: "spki" }).toString();
    const spkiDer = parseEd25519PublicKeyDer(publicKeyPem, "publicKeyPem");
    return { publicKeyPem, publicKeySha256: createHash("sha256").update(spkiDer).digest("hex") };
  } catch {
    throw new Error("web2_pirate_names_signing_key_invalid");
  }
}

async function readValidatedPrivateEd25519(signingKeyFile: string) {
  const handle = await privateFile(signingKeyFile, 4096);
  try {
    return deriveAndValidateEd25519SpkiFromPkcs8((await handle.readFile()).toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function assertCanonicalNonSymlinkDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  assert(info.isDirectory() && !info.isSymbolicLink() && (await realpath(dir)) === dir, "web2_pirate_names_public_key_dir_invalid");
}

async function readCanonicalPublicKeyFile(publicKeyFile: string): Promise<string> {
  const handle = await open(publicKeyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    assert(info.isFile() && info.size > 0 && info.size <= 4096 && (await realpath(publicKeyFile)) === publicKeyFile,
      "web2_pirate_names_public_key_file_custody_invalid");
    return (await handle.readFile()).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function writeExclusiveFile(path: string, content: string, mode: number): Promise<void> {
  const fd = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
  try {
    await fd.writeFile(content, "utf8");
    await fd.sync();
  } finally {
    await fd.close();
  }
  await syncDirectory(dirname(path));
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Generate or verify the host-custody Ed25519 signing key (`0600` PKCS#8 PEM)
 * and expose its matching SPKI public PEM (`0644`) on the community host.
 * Refuses to silently mint a new identity if `signingKeyFile` is missing while
 * `publicKeyFile` already exists. Never returns or prints private key bytes. */
export async function ensureWeb2PirateNamesSigningKey(input: {
  signingKeyFile: string;
  publicKeyFile: string;
  /** Disposable test seam only; production bootstrap, binder, and CLI always enforce durable non-tmpfs storage. */
  allowVolatileForTest?: boolean;
}): Promise<Web2PirateNamesKeyMaterializationResult> {
  assertPrivatePath(input.signingKeyFile, "web2_pirate_names_signing_key_file_invalid");
  assertPrivatePath(input.publicKeyFile, "web2_pirate_names_public_key_file_invalid");
  assert(input.signingKeyFile !== input.publicKeyFile, "web2_pirate_names_key_paths_must_be_distinct");
  if (!input.allowVolatileForTest) {
    await assertDurablePirateNamesSigningKeyStorage(input.signingKeyFile);
  }
  await privateDirectory(dirname(input.signingKeyFile));
  await assertCanonicalNonSymlinkDirectory(dirname(input.publicKeyFile));

  if (await pathExists(input.signingKeyFile)) {
    const { publicKeyPem, publicKeySha256 } = await readValidatedPrivateEd25519(input.signingKeyFile);
    try {
      await writeExclusiveFile(input.publicKeyFile, publicKeyPem, 0o644);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existingPub = await readCanonicalPublicKeyFile(input.publicKeyFile);
      assert(existingPub.trim() === publicKeyPem.trim(), "web2_pirate_names_public_key_mismatch");
    }
    return { created: false, signingKeyFile: input.signingKeyFile, publicKeyFile: input.publicKeyFile, publicKeyPem, publicKeySha256 };
  }

  assert(!(await pathExists(input.publicKeyFile)), "web2_pirate_names_signing_key_lost_public_key_exists");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const { publicKeySha256 } = deriveAndValidateEd25519SpkiFromPkcs8(privatePem);
  await writeExclusiveFile(input.signingKeyFile, privatePem, 0o600);
  await writeExclusiveFile(input.publicKeyFile, publicKeyPem, 0o644);
  return { created: true, signingKeyFile: input.signingKeyFile, publicKeyFile: input.publicKeyFile, publicKeyPem, publicKeySha256 };
}

/** Read an already-provisioned host signing key (verifying `0600` custody and
 * exact SPKI public PEM match) and return the public issuer registration entry
 * for the claim server's `auth.issuers[]`. Never prints or returns private key bytes. */
export async function exportWeb2PirateNamesIssuerEntry(input: {
  signingKeyFile: string;
  publicKeyFile: string;
  issuer: string;
  communityId: Hex;
  keyId: string;
  expectedOrigin?: string;
}): Promise<Web2PirateNamesIssuerExport> {
  assertPrivatePath(input.signingKeyFile, "web2_pirate_names_signing_key_file_invalid");
  assertPrivatePath(input.publicKeyFile, "web2_pirate_names_public_key_file_invalid");
  assert(input.signingKeyFile !== input.publicKeyFile, "web2_pirate_names_key_paths_must_be_distinct");
  const issuer = assertIssuer(input.issuer, input.expectedOrigin);
  const communityId = assertNonZeroBytes32(input.communityId, "web2_pirate_names_community_id_invalid");
  const keyId = assertKeyId(input.keyId);
  const { publicKeyPem } = await readValidatedPrivateEd25519(input.signingKeyFile);
  const onDiskPublicPem = await readCanonicalPublicKeyFile(input.publicKeyFile);
  assert(onDiskPublicPem.trim() === publicKeyPem.trim(), "web2_pirate_names_public_key_mismatch");
  return { issuer, communityId, keyId, publicKeyPem };
}

/** Verify private file custody (canonical non-symlink `0600` Ed25519 PKCS#8
 * PEM owned by current UID), strict HTTPS claim origin in `allowedOrigins`,
 * and complete proxy config binding at launcher startup. Never generates keys
 * and never includes key bytes in errors or logs. */
export async function verifyWeb2PirateNamesSecretCustody(
  graph: NativeGraph,
  expectedCommunityId?: Hex,
  expectedOrigin?: string,
  options?: { allowVolatileForTest?: boolean },
): Promise<void> {
  const appBindings = graph.applicationBindings.filter((e) => e.name.startsWith("PIRATE_NAMES_"));
  const secretBindings = graph.secretBindings.filter((e) => e.name.startsWith("PIRATE_NAMES_"));
  const actorBindings = graph.actors.flatMap((a) => a.bindings.filter((e) => e.name.startsWith("PIRATE_NAMES_")));
  if (appBindings.length === 0 && secretBindings.length === 0 && actorBindings.length === 0) return;

  assert(actorBindings.length === 0, "web2_pirate_names_actor_binding_refused");
  assert(!appBindings.some((e) => e.name === PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING), "web2_pirate_names_signing_key_must_be_secret_binding");
  assert(appBindings.every((e) => e.name === PIRATE_NAMES_PROXY_CONFIG_BINDING), "web2_pirate_names_unknown_application_binding");
  assert(secretBindings.every((e) => e.name === PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING), "web2_pirate_names_unknown_secret_binding");
  assert(appBindings.length <= 1 && secretBindings.length <= 1, "web2_pirate_names_duplicate_binding");

  const missing: string[] = [];
  const configEntry = appBindings[0];
  if (!configEntry || typeof configEntry.text !== "string" || configEntry.text.length === 0) missing.push(PIRATE_NAMES_PROXY_CONFIG_BINDING);
  const keyEntry = secretBindings[0];
  if (!keyEntry) missing.push(PIRATE_NAMES_PROXY_SIGNING_KEY_BINDING);
  assert(missing.length === 0, `web2_pirate_names_configuration_incomplete:${missing.join(",")}`);

  let parsed: unknown;
  try { parsed = JSON.parse(configEntry!.text!); } catch { throw new Error("web2_pirate_names_config_json_invalid"); }
  assertPlainObject(parsed, "web2_pirate_names_config_json_invalid");
  assertClosedKeys(parsed, CONFIG_BINDING_KEYS, "web2_pirate_names_config_secret_literal_refused", "web2_pirate_names_config_unknown_field");

  const { url: claimUrl } = assertStrictHttpsEndpoint(parsed.claimServiceBaseUrl, "web2_pirate_names_claim_url_invalid");
  assertAudience(parsed.audience);
  assertIssuer(parsed.issuer, expectedOrigin);
  assertKeyId(parsed.keyId);
  const configCommunityId = assertNonZeroBytes32(parsed.communityId, "web2_pirate_names_community_id_invalid");
  if (expectedCommunityId !== undefined) {
    assert(configCommunityId === assertNonZeroBytes32(expectedCommunityId, "web2_pirate_names_community_id_invalid"),
      "web2_pirate_names_community_id_mismatch");
  }
  assertTokenLifetimeSeconds(parsed.tokenLifetimeSeconds);
  assertTimeoutMs(parsed.timeoutMs);
  assert(graph.allowedOrigins.includes(claimUrl.origin), "web2_pirate_names_claim_origin_not_allowed");
  assert(graph.secretBindings.filter((e) => e.path === keyEntry!.path).length === 1, "web2_pirate_names_secret_files_must_be_distinct");
  if (!graph.fixtureTransport && !options?.allowVolatileForTest) {
    await assertDurablePirateNamesSigningKeyStorage(keyEntry!.path);
  }
  await readValidatedPrivateEd25519(keyEntry!.path);
}

if (
  process.argv[1] &&
  basename(fileURLToPath(import.meta.url)) === "web2-pirate-names-release.ts" &&
  (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)))
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "ensure-key") {
    const { values } = parseArgs({
      args: rest, strict: true, allowPositionals: false,
      options: { "signing-key-file": { type: "string" }, "public-key-file": { type: "string" } },
    });
    assert(typeof values["signing-key-file"] === "string" && typeof values["public-key-file"] === "string", "web2_pirate_names_cli_args_required");
    const result = await ensureWeb2PirateNamesSigningKey({ signingKeyFile: values["signing-key-file"], publicKeyFile: values["public-key-file"] });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else if (command === "export-issuer") {
    const { values } = parseArgs({
      args: rest, strict: true, allowPositionals: false,
      options: {
        "signing-key-file": { type: "string" }, "public-key-file": { type: "string" },
        issuer: { type: "string" }, "community-id": { type: "string" }, "key-id": { type: "string" }, origin: { type: "string" },
      },
    });
    assert(
      typeof values["signing-key-file"] === "string" && typeof values["public-key-file"] === "string" &&
        typeof values.issuer === "string" && typeof values["community-id"] === "string" && typeof values["key-id"] === "string",
      "web2_pirate_names_cli_args_required",
    );
    const entry = await exportWeb2PirateNamesIssuerEntry({
      signingKeyFile: values["signing-key-file"], publicKeyFile: values["public-key-file"],
      issuer: values.issuer, communityId: values["community-id"] as Hex, keyId: values["key-id"],
      ...(typeof values.origin === "string" ? { expectedOrigin: values.origin } : {}),
    });
    process.stdout.write(JSON.stringify(entry, null, 2) + "\n");
  } else {
    throw new Error("web2_pirate_names_cli_unknown_command");
  }
}
