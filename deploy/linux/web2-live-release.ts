/** Opt-in Linux Web2 Live broadcast release policy, graph wiring, and
 * private feed-key custody enforcement. Kept separate from Telegram and
 * private-practice release wiring so Live remains an explicit operator opt-in. */
import assert from "node:assert/strict";
import { privateFile } from "./backend-state.ts";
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

export type Web2LivePolicySelection =
  | {
      schema: "pirate.web2-live-policy/1";
      enabled: false;
    }
  | {
      schema: "pirate.web2-live-policy/1";
      enabled: true;
      hostWallet: string;
      swarmNodeUrl: string;
      swarmGatewayUrl: string;
      postageBatchId: string;
      feedKeyFile: string;
      nodeAuthTokenFile?: string;
    };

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

const DISABLED_POLICY_KEYS = new Set(["schema", "enabled"]);

const LIVE_APPLICATION_BINDING_NAMES = [
  "LIVE_HOST_WALLET",
  "LIVE_SWARM_NODE_URL",
  "LIVE_SWARM_GATEWAY_URL",
  "LIVE_SWARM_POSTAGE_BATCH_ID",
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
  assertClosedKeys(raw, ENABLED_POLICY_KEYS);
  assertNonZeroAddress(selection.hostWallet, "web2_live_host_wallet_invalid");
  assertStrictHttpsEndpoint(
    selection.swarmNodeUrl,
    "web2_live_swarm_node_url_invalid",
  );
  assertStrictHttpsEndpoint(
    selection.swarmGatewayUrl,
    "web2_live_swarm_gateway_url_invalid",
  );
  assertNonZeroBatchId(
    selection.postageBatchId,
    "web2_live_postage_batch_id_invalid",
  );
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
  const postageBatchId = assertNonZeroBatchId(
    selection.postageBatchId,
    "web2_live_postage_batch_id_invalid",
  );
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

  graph.applicationBindings = [
    ...graph.applicationBindings,
    { name: "LIVE_HOST_WALLET", text: hostWallet },
    { name: "LIVE_SWARM_NODE_URL", text: selection.swarmNodeUrl },
    { name: "LIVE_SWARM_GATEWAY_URL", text: selection.swarmGatewayUrl },
    { name: "LIVE_SWARM_POSTAGE_BATCH_ID", text: postageBatchId },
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

function sanitizePrivateFileError(error: unknown): Error {
  if (error instanceof Error) {
    const firstLine = error.message.split(/\r?\n/, 1)[0] ?? "";
    if (/^backend_[a-z0-9_]+$/.test(firstLine)) {
      return new Error(firstLine);
    }
  }
  return new Error("web2_live_secret_file_unreadable");
}

async function readPrivateSecretText(path: string, maxBytes: number): Promise<string> {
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
  const allowedAppNames = new Set<string>(LIVE_APPLICATION_BINDING_NAMES);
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
  for (const name of LIVE_APPLICATION_BINDING_NAMES) {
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
  const postageBatchId = appLiveBindings.find(
    (entry) => entry.name === "LIVE_SWARM_POSTAGE_BATCH_ID",
  )!.text!;

  assertNonZeroAddress(hostWallet, "web2_live_host_wallet_invalid");
  const nodeUrl = assertStrictHttpsEndpoint(
    nodeUrlText,
    "web2_live_swarm_node_url_invalid",
  );
  assertStrictHttpsEndpoint(
    gatewayUrlText,
    "web2_live_swarm_gateway_url_invalid",
  );
  assertNonZeroBatchId(postageBatchId, "web2_live_postage_batch_id_invalid");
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
