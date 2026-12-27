/** Opt-in Linux Web2 Live broadcast release policy, graph wiring, and
 * private feed-key custody enforcement. Kept separate from Telegram and
 * private-practice release wiring so Live remains an explicit operator opt-in. */
import assert from "node:assert/strict";
import { privateFile } from "./backend-state.ts";
import { isIPv4 } from "node:net";
import { dirname, join, resolve } from "node:path";
import { readPrivateJSON, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2HostAdmission } from "./web2-profile-authority.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import { profileDigest } from "./profile-canonical.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import type { NativeGraph } from "./full-native-config.ts";

const SECP256K1_CURVE_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function isValidSecp256k1PrivateKeyHex(value: string): boolean {
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(value)) return false;
  const scalar = BigInt("0x" + value.replace(/^0x/, ""));
  return scalar > 0n && scalar < SECP256K1_CURVE_ORDER;
}

const MAX_NODE_AUTH_TOKEN_BYTES = 1024;

function isValidNodeAuthToken(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= MAX_NODE_AUTH_TOKEN_BYTES &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

export const WEB2_LIVE_REQUIRED_MIGRATIONS = [
  "0025_live_swarm_publication.sql",
  "0026_live_broadcast_admission.sql",
  "0027_live_ingest_identity.sql",
] as const;

export function validateLiveMigrations(files: Record<string, unknown>) {
  const has = (name: string) => Object.hasOwn(files, "sql/" + name);
  if (has("0029_live.sql")) {
    assert(has("0028_study_grader_v5.sql"), "web2_live_migration_requires_study");
    assert(!WEB2_LIVE_REQUIRED_MIGRATIONS.some(has), "web2_live_migration_mixed");
    return;
  }
  for (const name of WEB2_LIVE_REQUIRED_MIGRATIONS)
    assert(has(name), "web2_live_migration_missing:" + name);
}

/** Only a local playback peer has a loopback route to this writer. Neither
 * the service file nor a public ingress can supply the placement. */
export interface PrivateWriter {
  serviceIP: string;
  serviceHash: string;
  playbackHash: string;
  feedOwner: string;
  probeReference: string;
  probeSha256: string;
}

export function requirePrivateWriter(value: PrivateWriter | undefined, address: string) {
  const reason = "hns_primary_live_refused";
  assert(value && Object.keys(value).sort().join() ===
    "feedOwner,playbackHash,probeReference,probeSha256,serviceHash,serviceIP" &&
    isIPv4(address) && value.serviceIP === address &&
    typeof value.feedOwner === "string" && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(value.feedOwner) &&
    value.playbackHash !== value.serviceHash, reason);
  for (const digest of [value.playbackHash, value.serviceHash, value.probeReference, value.probeSha256])
    assert(typeof digest === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(digest), reason);
  return value;
}

export type Web2LivePolicySelection =
  | {
      schema: "pirate.web2-live-policy/1";
      enabled: false;
    }
  | ({
      schema: "pirate.web2-live-policy/1";
      enabled: true;
      hostWallet: string;
      swarmNodeUrl: string;
      swarmGatewayUrl: string;
      feedKeyFile: string;
      nodeAuthTokenFile?: string;
    } & (
      | { postageBatchId: string; paidOwner?: never; gnosisRpcUrls?: never }
      | { paidOwner: string; gnosisRpcUrls: readonly [string, string]; privateWriter?: PrivateWriter; postageBatchId?: never }
    ));

const SECRET_LITERAL_FIELDS = new Set([
  "feedPrivateKey",
  "feedKey",
  "privateKey",
  "secret",
  "token",
  "apiKey",
  "password",
  "nodeAuthToken",
  "nodeAuth",
  "authorization",
  "authHeader",
]);

const ENABLED_POLICY_KEYS = new Set([
  "schema",
  "enabled",
  "hostWallet",
  "swarmNodeUrl",
  "swarmGatewayUrl",
  "postageBatchId",
  "feedKeyFile",
  "nodeAuthTokenFile",
]);

const PAID_POLICY_KEYS = new Set([
  ...[...ENABLED_POLICY_KEYS].filter(key => key !== "postageBatchId"),
  "paidOwner", "gnosisRpcUrls", "privateWriter",
]);

const DISABLED_POLICY_KEYS = new Set(["schema", "enabled"]);

const LIVE_APPLICATION_BINDING_NAMES = [
  "LIVE_HOST_WALLET",
  "LIVE_SWARM_NODE_URL",
  "LIVE_SWARM_GATEWAY_URL",
  "LIVE_SWARM_POSTAGE_BATCH_ID",
] as const;

const LIVE_PAID_BINDING_NAMES = [
  "LIVE_HOST_WALLET", "LIVE_SWARM_NODE_URL", "LIVE_SWARM_GATEWAY_URL",
  "LIVE_PAID_OWNER", "LIVE_PAID_RPC_A", "LIVE_PAID_RPC_B",
] as const;

const LIVE_FEED_KEY_BINDING = "LIVE_SWARM_FEED_PRIVATE_KEY";
const LIVE_NODE_AUTH_TOKEN_BINDING = "LIVE_SWARM_NODE_AUTH_TOKEN";

function assertPlainObject(
  value: unknown,
  code: string,
): asserts value is Record<string, unknown> {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    code,
  );
}

function assertPrivatePath(value: unknown, code: string): asserts value is string {
  assert(
    typeof value === "string" &&
      value.startsWith("/") &&
      value.length > 1 &&
      value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      !value.split("/").includes(".."),
    code,
  );
}

function assertClosedKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
) {
  for (const key of Object.keys(record)) {
    assert(
      !SECRET_LITERAL_FIELDS.has(key),
      "web2_live_policy_secret_literal_refused",
    );
    assert(allowed.has(key), `web2_live_policy_unknown_field:${key}`);
  }
}

function assertNonZeroAddress(value: unknown, code: string): string {
  assert(
    typeof value === "string" &&
      value === value.trim() &&
      /^0x[0-9a-fA-F]{40}$/.test(value) &&
      !/^0x0{40}$/.test(value),
    code,
  );
  return value.toLowerCase();
}

function assertNonZeroBatchId(value: unknown, code: string): string {
  assert(
    typeof value === "string" &&
      value === value.trim() &&
      /^(0x)?[0-9a-fA-F]{64}$/.test(value) &&
      !/^0+$/.test(value.replace(/^0x/, "")),
    code,
  );
  return value.replace(/^0x/, "").toLowerCase();
}

function assertStrictHttpsEndpoint(value: unknown, code: string): URL {
  assert(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= 2048 &&
      value === value.trim() &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      !value.includes("?") &&
      !value.includes("#"),
    code,
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(code);
  }
  assert(
    url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    code,
  );
  return url;
}

// Payment reads are public and carry no writer credentials. Keep the two
// signed origins distinct from each other and the authenticated Bee origin.
function paymentReaders(value: unknown, writer: string, allowed?: readonly string[]) {
  const invalid = "web2_live_paid_rpc_invalid";
  assert(Array.isArray(value) && value.length === 2, invalid);
  const hosts = new Set([new URL(writer).hostname]);
  for (const endpoint of value) {
    const url = assertStrictHttpsEndpoint(endpoint, invalid);
    assert(endpoint === url.origin && !url.hostname.endsWith(".") && !hosts.has(url.hostname), invalid);
    if (allowed) assert(allowed.includes(url.origin), "web2_live_paid_rpc_origin_not_allowed");
    hosts.add(url.hostname);
  }
}

export function validateWeb2LivePolicy(
  selection: Web2LivePolicySelection,
): void {
  assertPlainObject(selection, "web2_live_policy_invalid");
  const raw = selection as unknown as Record<string, unknown>;
  assert(
    raw.schema === "pirate.web2-live-policy/1" &&
      typeof raw.enabled === "boolean",
    "web2_live_policy_invalid",
  );
  if (!selection.enabled) {
    assertClosedKeys(raw, DISABLED_POLICY_KEYS);
    return;
  }
  const paid = Object.hasOwn(raw, "paidOwner");
  assertClosedKeys(raw, paid ? PAID_POLICY_KEYS : ENABLED_POLICY_KEYS);
  assertNonZeroAddress(selection.hostWallet, "web2_live_host_wallet_invalid");
  assertStrictHttpsEndpoint(
    selection.swarmNodeUrl,
    "web2_live_swarm_node_url_invalid",
  );
  assertStrictHttpsEndpoint(
    selection.swarmGatewayUrl,
    "web2_live_swarm_gateway_url_invalid",
  );
  if (paid) {
    const owner = assertNonZeroAddress(raw.paidOwner, "web2_live_paid_owner_invalid");
    assert(owner !== selection.hostWallet.toLowerCase(), "web2_live_paid_host_collision");
    paymentReaders(raw.gnosisRpcUrls, selection.swarmNodeUrl);
    if (Object.hasOwn(raw, "privateWriter")) {
      const writer = raw.privateWriter as PrivateWriter;
      requirePrivateWriter(writer, writer?.serviceIP);
      assert(!Object.hasOwn(selection, "nodeAuthTokenFile"), "private_live_direct_token");
      const urls = [selection.swarmNodeUrl, selection.swarmGatewayUrl];
      assert(urls.every(url => new URL(url).origin === url && !new URL(url).port) && urls[0] !== urls[1]);
    }
  } else {
    assertNonZeroBatchId(selection.postageBatchId, "web2_live_postage_batch_id_invalid");
  }
  assertPrivatePath(selection.feedKeyFile, "web2_live_feed_key_file_invalid");
  if (selection.nodeAuthTokenFile !== undefined) {
    assertPrivatePath(
      selection.nodeAuthTokenFile,
      "web2_live_node_auth_token_file_invalid",
    );
    assert(
      selection.nodeAuthTokenFile !== selection.feedKeyFile,
      "web2_live_secret_files_must_be_distinct",
    );
  }
}

export function assertNoDirectLiveGraphBindings(
  graph: Pick<
    NativeGraph,
    "applicationBindings" | "secretBindings" | "actors"
  >,
): void {
  assert(
    !graph.applicationBindings.some((b) => b.name.startsWith("LIVE_")) &&
      !graph.secretBindings.some((b) => b.name.startsWith("LIVE_")) &&
      !graph.actors.some((actor) =>
        actor.bindings.some((b) => b.name.startsWith("LIVE_")),
      ),
    "web2_live_direct_graph_binding_refused",
  );
}

export function applyWeb2LiveToGraph(
  baseGraph: NativeGraph,
  selection?: Web2LivePolicySelection,
): { graph: NativeGraph; liveEnabled: boolean } {
  assertNoDirectLiveGraphBindings(baseGraph);
  const graph = structuredClone(baseGraph);
  if (!selection) {
    return { graph, liveEnabled: false };
  }
  validateWeb2LivePolicy(selection);
  if (!selection.enabled) {
    return { graph, liveEnabled: false };
  }

  const hostWallet = assertNonZeroAddress(
    selection.hostWallet,
    "web2_live_host_wallet_invalid",
  );
  const nodeUrl = assertStrictHttpsEndpoint(
    selection.swarmNodeUrl,
    "web2_live_swarm_node_url_invalid",
  );
  assertStrictHttpsEndpoint(
    selection.swarmGatewayUrl,
    "web2_live_swarm_gateway_url_invalid",
  );
  if (selection.paidOwner !== undefined)
    paymentReaders(selection.gnosisRpcUrls, selection.swarmNodeUrl, graph.allowedOrigins);
  assert(
    graph.allowedOrigins.includes(nodeUrl.origin),
    "web2_live_swarm_node_origin_not_allowed",
  );
  assert(
    !graph.secretBindings.some((entry) => entry.path === selection.feedKeyFile),
    "web2_live_secret_files_must_be_distinct",
  );
  if (selection.nodeAuthTokenFile !== undefined) {
    assert(
      selection.nodeAuthTokenFile !== selection.feedKeyFile &&
        !graph.secretBindings.some(
          (entry) => entry.path === selection.nodeAuthTokenFile,
        ),
      "web2_live_secret_files_must_be_distinct",
    );
  }

  if (selectsPaidLive(selection) && selection.privateWriter) {
    graph.privatePlayback = structuredClone(selection.privateWriter);
    requirePrivateBindings(graph, selection.feedKeyFile);
  }
  graph.applicationBindings = [
    ...graph.applicationBindings,
    { name: "LIVE_HOST_WALLET", text: hostWallet },
    { name: "LIVE_SWARM_NODE_URL", text: selection.swarmNodeUrl },
    { name: "LIVE_SWARM_GATEWAY_URL", text: selection.swarmGatewayUrl },
    ...(selection.paidOwner !== undefined ? [
      { name: "LIVE_PAID_OWNER", text: selection.paidOwner.toLowerCase() },
      { name: "LIVE_PAID_RPC_A", text: selection.gnosisRpcUrls[0] },
      { name: "LIVE_PAID_RPC_B", text: selection.gnosisRpcUrls[1] },
    ] : [{
      name: "LIVE_SWARM_POSTAGE_BATCH_ID",
      text: assertNonZeroBatchId(selection.postageBatchId, "web2_live_postage_batch_id_invalid"),
    }]),
  ];
  graph.secretBindings = [
    ...graph.secretBindings,
    { name: LIVE_FEED_KEY_BINDING, path: selection.feedKeyFile },
    ...(selection.nodeAuthTokenFile !== undefined
      ? [
          {
            name: LIVE_NODE_AUTH_TOKEN_BINDING,
            path: selection.nodeAuthTokenFile,
          },
        ]
      : []),
  ];

  return { graph, liveEnabled: true };
}

export type Web2LiveOptIn = Extract<Web2LivePolicySelection, { enabled: true }>;
export type Web2PaidLive = Extract<Web2LiveOptIn, { paidOwner: string }>;

export function selectsPaidLive(live: Web2LivePolicySelection | undefined): live is Web2PaidLive {
  return Boolean(live?.enabled) && Object.hasOwn(live!, "paidOwner");
}

export function liveUpgradeOrigins(prior: Web2RuntimeBindingPolicy, live: Web2LiveOptIn) {
  validateWeb2LivePolicy(live);
  assert(live.enabled && !prior.live?.enabled && !prior.liveClient, "web2_live_selection_invalid");
  assert(live.paidOwner === undefined, "web2_live_paid_fresh_only");
  const origin = new URL(live.swarmNodeUrl).origin;
  const origins = prior.graph.allowedOrigins;
  assert(Array.isArray(origins), "web2_live_selection_origin");
  return origins.includes(origin) ? [...origins] : [...origins, origin];
}

/** Earlier signed policies have no opt-in digest. Never add one retroactively. */
export function validateLiveTarget(
  policy: Pick<Web2RuntimeBindingPolicy, "generation" | "live" | "liveClient" | "graph" | "target">,
) {
  if (selectsPaidLive(policy.live)) {
    // A successor carries the selection forward only under a signed commitment.
    assert((policy.generation === 1 || Object.hasOwn(policy.target, "livePolicyDigest")) && !policy.liveClient,
      "web2_live_paid_fresh_only");
    const clock = policy.graph.maintenanceConfiguration as { intervalSeconds?: unknown } | undefined;
    assert(clock?.intervalSeconds === 60, "web2_live_paid_requires_60s");
    validateWeb2LivePolicy(policy.live);
    const nodeOrigin = new URL(policy.live.swarmNodeUrl).origin;
    assert(Array.isArray(policy.graph.allowedOrigins) && policy.graph.allowedOrigins.includes(nodeOrigin),
      "web2_live_selection_origin");
    paymentReaders(policy.live.gnosisRpcUrls, policy.live.swarmNodeUrl, policy.graph.allowedOrigins);
  }
  if (!Object.hasOwn(policy.target, "livePolicyDigest")) return;
  const { live, graph } = policy;
  assert(policy.generation > 1 && live?.enabled && !policy.liveClient, "web2_live_selection_invalid");
  validateWeb2LivePolicy(live);
  assert(profileDigest(live) === policy.target.livePolicyDigest, "web2_live_selection_mismatch");
  const clock = graph.maintenanceConfiguration as { intervalSeconds?: unknown } | undefined;
  assert(clock?.intervalSeconds === 60, "web2_live_selection_requires_60s");
  assert(Array.isArray(graph.allowedOrigins) && graph.allowedOrigins.includes(new URL(live.swarmNodeUrl).origin), "web2_live_selection_origin");
}

/** An older Live installation may predate target commitments. Require its
 * signed, admitted release to prove the same selection before signing again.
 * A paid commitment never stands alone: the installed release must match it. */
export async function verifyLiveSigningPolicy(policy: Web2RuntimeBindingPolicy, trust: TrustAnchor) {
  validateLiveTarget(policy);
  const paid = selectsPaidLive(policy.live);
  if (!policy.live?.enabled || policy.generation === 1 || (policy.target.livePolicyDigest && !paid)) return;
  try {
    const admission = verifyRecord(
      await readPrivateJSON<SignedRecord<Web2HostAdmission>>(policy.currentAdmissionFile), trust,
    );
    const launch = await readPrivateJSON<Web2LaunchConfiguration>(
      join(policy.bindingDirectory, "web2-launch.json"), 16 * 1024 ** 2,
    );
    const release = verifyRecord(launch.release, trust);
    // The runner replaces the admission just before the launch record. After a
    // crash between them the launch still holds the predecessor's release.
    const promoting = paid && admission.generation === policy.generation &&
      launch.minimumGeneration === policy.generation - 1;
    assert(admission.schema === "pirate.linux-web2-host-admission/1" &&
      admission.installationId === policy.installationId && admission.hostFingerprint === policy.hostFingerprint &&
      (admission.generation === policy.generation - 1 || admission.generation === policy.generation) &&
      launch.schema === "pirate.linux-web2-launch/1" && (promoting || launch.minimumGeneration === admission.generation) &&
      launch.currentAdmissionFile === policy.currentAdmissionFile &&
      release.schema === "pirate.complete-linux-web2-release/1" &&
      (promoting || release.artifactDigest === admission.releaseArtifactDigest) &&
      release.graph.installationId === policy.installationId &&
      release.graph.durableScope === policy.graph.durableScope);
    requireLiveGraph(policy, release.graph);
  } catch {
    throw new Error("web2_live_selection_uncommitted");
  }
}

export function requireLiveContinuity(prior: Web2RuntimeBindingPolicy, next: Web2RuntimeBindingPolicy) {
  validateLiveTarget(prior);
  validateLiveTarget(next);
  // Stored purchases are keyed to one owner, host, writer and feed. Nothing can
  // enter, leave or change paid Live; a successor only carries it forward.
  if (selectsPaidLive(prior.live) || selectsPaidLive(next.live)) {
    assert(selectsPaidLive(prior.live) && selectsPaidLive(next.live), "web2_live_paid_fresh_only");
    assert(next.generation > prior.generation &&
      profileDigest(next.live) === profileDigest(prior.live) &&
      profileDigest(next.graph.allowedOrigins) === profileDigest(prior.graph.allowedOrigins),
      "web2_live_selection_changed");
    return;
  }
  if (!prior.live?.enabled && next.live?.enabled) {
    assert(next.target.livePolicyDigest &&
      profileDigest(next.graph.allowedOrigins) === profileDigest(liveUpgradeOrigins(prior, next.live)),
      "web2_live_selection_mismatch");
  } else {
    assert(prior.target.livePolicyDigest === next.target.livePolicyDigest, "web2_live_selection_changed");
  }
}

export async function refuseLegacyRight(inputs: string) {
  const { lstat } = await import("node:fs/promises");
  await lstat(join(inputs, "swarm-auth.txt")).then(() => assert.fail("private_live_direct_token"),
    (error: NodeJS.ErrnoException) => assert(error.code === "ENOENT", "private_live_direct_token"));
}

export const authorStore = "/var/lib/pirate-live-author";
export function authorPaths(id: string) {
  assert(/^[a-z0-9][a-z0-9-]*$/.test(id));
  const control = join("/run/pirate-live-author", id);
  const socket = join(control, "author.sock");
  assert(Buffer.byteLength(socket) <= 107, "private_live_runtime_path");
  return { control, socket, root: join("/opt/pirate-live-author", id),
    config: join("/etc/pirate-live-author", id, "private-author.json"), token: join(authorStore, id, "token") };
}

// Both installed peers and the launcher verify the same signed records.
export async function liveRecords(configPath: string, bindingDirectory: string, admission: string) {
  const launch = await readPrivateJSON<Web2LaunchConfiguration>(configPath, 16 * 1024 ** 2);
  const record = await readPrivateJSON(join(bindingDirectory, "web2-original.json"));
  return { launch, record, admission: await readPrivateJSON<SignedRecord<Web2HostAdmission>>(admission),
    ...(launch.upgradeDigest === undefined ? {} : {
      upgrade: await readPrivateText(join(bindingDirectory, "web2-upgrade.json")),
      original: await readPrivateText(join(bindingDirectory, "web2-original-native.json")),
    }) };
}
export type LiveRecords = Awaited<ReturnType<typeof liveRecords>>;

function requirePrivateBindings(graph: NativeGraph, feed: string) {
  const legacy = join(dirname(feed), "swarm-auth.txt");
  const safe = (path: string) => resolve(path) === path && path !== legacy &&
    path !== authorStore && !path.startsWith(authorStore + "/");
  const declared = [...graph.applicationBindings, ...graph.actors.flatMap(a => a.bindings)];
  assert(safe(feed) && declared.every(b => b.name !== LIVE_NODE_AUTH_TOKEN_BINDING && (!b.file || safe(b.file))) &&
    graph.secretBindings.every(b => b.name !== LIVE_NODE_AUTH_TOKEN_BINDING && safe(b.path)), "private_live_direct_token");
}

export function requirePrivateMounts(policy: Web2RuntimeBindingPolicy) {
  for (const root of [policy.nativeRuntimeDirectory, policy.graph.releaseRoot,
    ...(policy.target.stateRoot === undefined ? [] : [policy.target.stateRoot]),
    ...policy.target.containers.flatMap(c => (c.mounts ?? []).flatMap(m => [m.source, m.target]))]) {
    assert(root && resolve(root) === root && root !== "/" && root !== authorStore &&
      !root.startsWith(authorStore + "/") && !authorStore.startsWith(root + "/"), "private_live_credential_mounted");
  }
}

/** Sign only the Live bindings selected by the policy. No secret file is opened here. */
export function requireLiveGraph(policy: Web2RuntimeBindingPolicy, graph: NativeGraph) {
  validateLiveTarget(policy);
  if (!policy.live?.enabled) {
    assertNoDirectLiveGraphBindings(graph);
    return;
  }
  if (selectsPaidLive(policy.live) && policy.live.privateWriter) {
    requirePrivateBindings(graph, policy.live.feedKeyFile);
    requirePrivateMounts(policy);
  }
  const expected = applyWeb2LiveToGraph({
    ...policy.graph, directoryRuntimeBinding: graph.directoryRuntimeBinding,
  }, policy.live).graph;
  const selected = (binding: { name: string }) => binding.name.startsWith("LIVE_");
  const projection = (g: NativeGraph) => profileDigest({
    ...(g.privatePlayback && { privatePlayback: g.privatePlayback }),
    application: g.applicationBindings.filter(selected),
    secrets: g.secretBindings.filter(selected),
    origins: g.allowedOrigins,
  });
  assert(!graph.actors.some(actor => actor.bindings.some(selected)) &&
    projection(graph) === projection(expected), "web2_live_release_mismatch");
}

function sanitizePrivateFileError(error: unknown): Error {
  if (error instanceof Error) {
    const firstLine = error.message.split(/\r?\n/, 1)[0] ?? "";
    if (/^backend_[a-z0-9_]+$/.test(firstLine)) {
      return new Error(firstLine);
    }
  }
  return new Error("web2_live_secret_file_unreadable");
}

export async function readPrivateSecretText(path: string, maxBytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof privateFile>>;
  try {
    handle = await privateFile(path, maxBytes);
  } catch (error) {
    throw sanitizePrivateFileError(error);
  }
  try {
    const raw = (await handle.readFile()).toString("utf8");
    return raw.replace(/\r?\n$/, "");
  } catch (error) {
    throw sanitizePrivateFileError(error);
  } finally {
    await handle.close();
  }
}

/** Verify private file custody (canonical non-symlink 0600 file owned by the
 * current UID), strict HTTPS Swarm endpoints, complete five-setting Live
 * bindings, and optional node bearer auth token custody at launcher startup.
 * Never includes paths or secret bytes in error messages. */
export async function verifyWeb2LiveSecretCustody(
  graph: NativeGraph,
): Promise<void> {
  const appLiveBindings = graph.applicationBindings.filter((entry) =>
    entry.name.startsWith("LIVE_"),
  );
  const secretLiveBindings = graph.secretBindings.filter((entry) =>
    entry.name.startsWith("LIVE_"),
  );
  if (graph.privatePlayback) {
    const feed = secretLiveBindings.find(b => b.name === LIVE_FEED_KEY_BINDING);
    assert(feed && appLiveBindings.some(b => b.name === "LIVE_PAID_OWNER"), "private_live_paid_only");
    requirePrivateBindings(graph, feed.path);
    await refuseLegacyRight(dirname(feed.path));
  }
  if (appLiveBindings.length === 0 && secretLiveBindings.length === 0) return;

  assert(
    !appLiveBindings.some((entry) => entry.name === LIVE_FEED_KEY_BINDING),
    "web2_live_feed_key_must_be_secret_binding",
  );
  assert(
    !appLiveBindings.some(
      (entry) => entry.name === LIVE_NODE_AUTH_TOKEN_BINDING,
    ),
    "web2_live_node_auth_must_be_secret_binding",
  );
  const paid = appLiveBindings.some(entry => entry.name === "LIVE_PAID_OWNER");
  const required = paid ? LIVE_PAID_BINDING_NAMES : LIVE_APPLICATION_BINDING_NAMES;
  const allowedAppNames = new Set<string>(required);
  const allowedSecretNames = new Set<string>([
    LIVE_FEED_KEY_BINDING,
    LIVE_NODE_AUTH_TOKEN_BINDING,
  ]);
  assert(
    appLiveBindings.every((entry) => allowedAppNames.has(entry.name)),
    "web2_live_unknown_application_binding",
  );
  assert(
    secretLiveBindings.every((entry) => allowedSecretNames.has(entry.name)),
    "web2_live_unknown_secret_binding",
  );
  assert(
    new Set(appLiveBindings.map((entry) => entry.name)).size ===
      appLiveBindings.length &&
      new Set(secretLiveBindings.map((entry) => entry.name)).size ===
        secretLiveBindings.length,
    "web2_live_duplicate_binding",
  );

  const missing: string[] = [];
  for (const name of required) {
    const entry = appLiveBindings.find((item) => item.name === name);
    if (!entry || typeof entry.text !== "string" || entry.text.length === 0) {
      missing.push(name);
    }
  }
  const feedKeyBinding = secretLiveBindings.find(
    (entry) => entry.name === LIVE_FEED_KEY_BINDING,
  );
  if (!feedKeyBinding) missing.push(LIVE_FEED_KEY_BINDING);
  assert(
    missing.length === 0,
    `web2_live_configuration_incomplete:${missing.join(",")}`,
  );
  const nodeAuthTokenBinding = secretLiveBindings.find(
    (entry) => entry.name === LIVE_NODE_AUTH_TOKEN_BINDING,
  );

  const hostWallet = appLiveBindings.find(
    (entry) => entry.name === "LIVE_HOST_WALLET",
  )!.text!;
  const nodeUrlText = appLiveBindings.find(
    (entry) => entry.name === "LIVE_SWARM_NODE_URL",
  )!.text!;
  const gatewayUrlText = appLiveBindings.find(
    (entry) => entry.name === "LIVE_SWARM_GATEWAY_URL",
  )!.text!;
  const text = (name: string) => appLiveBindings.find(entry => entry.name === name)!.text!;

  assertNonZeroAddress(hostWallet, "web2_live_host_wallet_invalid");
  const nodeUrl = assertStrictHttpsEndpoint(
    nodeUrlText,
    "web2_live_swarm_node_url_invalid",
  );
  assertStrictHttpsEndpoint(
    gatewayUrlText,
    "web2_live_swarm_gateway_url_invalid",
  );
  if (paid) {
    const owner = assertNonZeroAddress(text("LIVE_PAID_OWNER"), "web2_live_paid_owner_invalid");
    assert(owner === text("LIVE_PAID_OWNER") && owner !== hostWallet.toLowerCase(), "web2_live_paid_owner_invalid");
    paymentReaders([text("LIVE_PAID_RPC_A"), text("LIVE_PAID_RPC_B")], nodeUrlText, graph.allowedOrigins);
  } else {
    assertNonZeroBatchId(text("LIVE_SWARM_POSTAGE_BATCH_ID"), "web2_live_postage_batch_id_invalid");
  }
  assert(
    graph.allowedOrigins.includes(nodeUrl.origin),
    "web2_live_swarm_node_origin_not_allowed",
  );
  assert(
    graph.secretBindings.filter((entry) => entry.path === feedKeyBinding!.path)
      .length === 1,
    "web2_live_secret_files_must_be_distinct",
  );

  const feedKey = await readPrivateSecretText(feedKeyBinding!.path, 4096);
  assert(
    feedKey === feedKey.trim() && isValidSecp256k1PrivateKeyHex(feedKey),
    "web2_live_feed_key_invalid",
  );

  if (nodeAuthTokenBinding) {
    assertPrivatePath(
      nodeAuthTokenBinding.path,
      "web2_live_node_auth_token_file_invalid",
    );
    assert(
      graph.secretBindings.filter(
        (entry) => entry.path === nodeAuthTokenBinding.path,
      ).length === 1,
      "web2_live_secret_files_must_be_distinct",
    );
    const nodeAuthToken = await readPrivateSecretText(
      nodeAuthTokenBinding.path,
      4096,
    );
    assert(
      isValidNodeAuthToken(nodeAuthToken),
      "web2_live_node_auth_token_invalid",
    );
  }
}
