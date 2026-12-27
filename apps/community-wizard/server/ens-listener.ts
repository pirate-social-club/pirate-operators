import {
  decodeFunctionResult,
  encodeErrorResult,
  encodeFunctionData,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  canonicalizeProviderIpns,
  decodeIpnsContenthash,
  encodeIpnsContenthash,
  normalizeEthName,
  parseCanonicalIpns,
  parseCanonicalRootCid,
  validateFilebaseToken,
  validateKeyLabel,
  validateRpcUrl,
  verifyCarSha256,
} from "./ens-contenthash.ts";
import { CommunityError } from "../../../packages/community/common.ts";
import { pinEntries } from "../../../packages/community/pin-list.ts";
import { pinMissing } from "../../../packages/community/pin-missing.ts";

interface PointerWrite {
  /** When supplied, even an expired or missing pointer cannot authorize a write. */
  expectedCurrentRootCid?: string;
  /** Only an explicit retry of a recorded switch may already point to its destination. */
  allowCurrentDestination?: boolean;
  beforePublish?: (ipns: string) => Promise<void>;
}

export interface PublishEnsListenerInput extends PointerWrite {
  token: string;
  car: Uint8Array;
  carSha256: string;
  rootCid: string;
  keyLabel: string;
  expectedIpns?: string;
  allowCreate: boolean;
  allowLostPublishRecovery?: boolean;
  beforeKeyCreate?: () => Promise<void>;
  onKeyCreated?: (ipns: string) => Promise<void> | void;
  fetcher?: typeof fetch;
}

export interface RepublishEnsListenerInput extends PointerWrite {
  token: string;
  rootCid: string;
  keyLabel: string;
  expectedIpns: string;
  fetcher?: typeof fetch;
}

export interface PublishEnsListenerResult {
  ipns: string;
  rootCid: string;
}

export const FILEBASE_IPNS_VALIDITY = "168h";

export interface CheckEnsContentInput {
  ens: string;
  ipns: string;
  rpcUrl: string;
  fetcher?: typeof fetch;
}

export type EnsContentStatus = "found" | "missing" | "elsewhere";

const FILEBASE_RPC_ORIGIN = "https://rpc.filebase.io";
const FILEBASE_TIMEOUT_MS = 60_000;
const ENS_RPC_TIMEOUT_MS = 30_000;
const MAX_SMALL_JSON_BYTES = 65_536;
const MAX_LIST_JSON_BYTES = 1024 * 1024;
/** The entry point of ENS for every name, in ENSv1 and ENSv2. The ENS DAO keeps
 * this address when it changes the code behind it. */
const ENS_UNIVERSAL_RESOLVER: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const OFFCHAIN_LOOKUP_SELECTOR = "0x556f1830";
const HEX_QUANTITY_RE = /^0x[0-9a-fA-F]+$/;
const HEX_HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

const RESOLVER_ABI = parseAbi([
  "function contenthash(bytes32 node) view returns (bytes)",
]);
const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "error ResolverNotFound(bytes name)",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  errorCode: string,
): Promise<string> {
  let bytes: Uint8Array;
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error(errorCode);
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        throw new Error(errorCode);
      }
      bytes = buffer;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(errorCode);
  }
}

interface FilebaseRpcResponse {
  status: number;
  ok: boolean;
  text: string;
}

async function filebaseSend(
  token: string,
  path: string,
  fetcher: typeof fetch,
  body?: BodyInit,
): Promise<Response> {
  const request = new Request(`${FILEBASE_RPC_ORIGIN}/api/v0/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(FILEBASE_TIMEOUT_MS),
  });
  let response: Response;
  try {
    response = await fetcher(request);
  } catch {
    throw new Error("ens_filebase_unavailable");
  }
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new Error("ens_filebase_redirect_blocked");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error("ens_filebase_auth_failed");
  }
  return response;
}

async function filebaseText(
  response: Response,
  maxBytes = MAX_SMALL_JSON_BYTES,
): Promise<FilebaseRpcResponse> {
  const text = await readBoundedText(response, maxBytes, "ens_filebase_unavailable");
  return { status: response.status, ok: response.ok, text };
}

async function filebaseRpc(
  token: string,
  path: string,
  fetcher: typeof fetch,
  options?: { body?: BodyInit; maxBytes?: number },
): Promise<FilebaseRpcResponse> {
  return filebaseText(
    await filebaseSend(token, path, fetcher, options?.body),
    options?.maxBytes,
  );
}

/** The entry of one root in a pin/ls answer, which may be the list of the whole
 * bucket. A list without this root is no proof that it is not pinned. */
async function pinEntry(response: Response, rootCid: string): Promise<unknown> {
  try {
    if (response.body)
      for await (const [root, pin] of pinEntries(response.body))
        if (root === rootCid) return pin;
  } catch (error) {
    // Anything else is a broken connection or the end of the time limit.
    if (!(error instanceof CommunityError || error instanceof SyntaxError))
      throw new Error("ens_filebase_unavailable");
  }
  throw new Error("ens_filebase_invalid_response");
}

function isFatalAuthOrRedirect(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "ens_filebase_auth_failed" ||
      error.message === "ens_filebase_redirect_blocked")
  );
}

function parseJsonObject(text: string, errorCode: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(errorCode);
  }
  if (!isRecord(parsed)) {
    throw new Error(errorCode);
  }
  return parsed;
}

async function listKeys(
  token: string,
  fetcher: typeof fetch,
): Promise<Array<{ name: string; id: string }>> {
  const res = await filebaseRpc(token, "key/list", fetcher, {
    maxBytes: MAX_LIST_JSON_BYTES,
  });
  if (!res.ok) {
    throw new Error("ens_filebase_unavailable");
  }
  const parsed = parseJsonObject(res.text, "ens_filebase_invalid_response");
  if (parsed.Keys === null) {
    return [];
  }
  if (!Array.isArray(parsed.Keys)) {
    throw new Error("ens_filebase_invalid_response");
  }
  const keys: Array<{ name: string; id: string }> = [];
  for (const entry of parsed.Keys) {
    if (!isRecord(entry) || typeof entry.Name !== "string" || typeof entry.Id !== "string") {
      throw new Error("ens_filebase_invalid_response");
    }
    keys.push({ name: entry.Name, id: entry.Id });
  }
  return keys;
}

function findKeyByLabel(
  keys: Array<{ name: string; id: string }>,
  keyLabel: string,
): string | undefined {
  const matches = keys.filter((entry) => entry.name === keyLabel);
  if (matches.length > 1) {
    throw new Error("ens_key_ambiguous");
  }
  if (matches.length === 0) {
    return undefined;
  }
  return canonicalizeProviderIpns(matches[0]!.id);
}

async function resolveKeyCustody(
  token: string,
  keyLabel: string,
  expectedIpns: string | undefined,
  allowCreate: boolean,
  fetcher: typeof fetch,
  beforeKeyCreate?: () => Promise<void>,
): Promise<{ ipns: string; created: boolean }> {
  const existingKeys = await listKeys(token, fetcher);
  const existingIpns = findKeyByLabel(existingKeys, keyLabel);

  if (expectedIpns !== undefined) {
    if (existingIpns === undefined) {
      throw new Error("ens_key_missing");
    }
    if (existingIpns !== expectedIpns) {
      throw new Error("ens_key_mismatch");
    }
    return { ipns: existingIpns, created: false };
  }

  if (existingIpns !== undefined) {
    throw new Error("ens_key_label_occupied");
  }

  if (!allowCreate) {
    throw new Error("ens_key_create_not_allowed");
  }

  await beforeKeyCreate?.();
  const genPath = `key/gen?arg=${encodeURIComponent(keyLabel)}`;
  try {
    const res = await filebaseRpc(token, genPath, fetcher);
    if (!res.ok) {
      if (isExplicitIpnsQuotaResponse(res)) {
        throw new Error("ens_ipns_quota_exceeded");
      }
      throw new Error("ens_filebase_unavailable");
    }
    const parsed = parseJsonObject(res.text, "ens_filebase_invalid_response");
    if (parsed.Name !== keyLabel || typeof parsed.Id !== "string") {
      throw new Error("ens_key_create_mismatch");
    }
    return { ipns: canonicalizeProviderIpns(parsed.Id), created: true };
  } catch (error) {
    if (isFatalAuthOrRedirect(error)) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.message === "ens_key_create_mismatch" ||
        error.message === "ens_ipns_invalid" ||
        error.message === "ens_ipns_quota_exceeded")
    ) {
      throw error;
    }
    // On an installed site the reservation survives a crash. A label
    // observed after a timeout cannot identify the key we created.
    if (beforeKeyCreate) throw new Error("ens_key_create_failed");
    // Recover lost key/gen reply via read before failing; never retry key/gen blindly.
    const refreshedKeys = await listKeys(token, fetcher);
    const recoveredIpns = findKeyByLabel(refreshedKeys, keyLabel);
    if (recoveredIpns !== undefined) {
      return { ipns: recoveredIpns, created: true };
    }
    throw new Error("ens_key_create_failed");
  }
}

function isExplicitIpnsQuotaResponse(res: FilebaseRpcResponse): boolean {
  if (res.status !== 400) {
    return false;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(res.text, "ens_filebase_unavailable");
  } catch {
    return false;
  }
  return (
    parsed.Type === "error" &&
    parsed.Code === 1 &&
    Object.keys(parsed).length === 3 &&
    typeof parsed.Message === "string" &&
    parsed.Message.trim().toLowerCase() ===
      "you've reached the maximum number of names for your plan."
  );
}

function saysNotPinned(res: FilebaseRpcResponse, rootCid: string): boolean {
  try {
    return pinMissing(res.status, JSON.parse(res.text), rootCid);
  } catch {
    return false;
  }
}

async function isRootPinned(
  token: string,
  rootCid: string,
  fetcher: typeof fetch,
): Promise<boolean> {
  const response = await filebaseSend(
    token,
    `pin/ls?arg=${encodeURIComponent(rootCid)}`,
    fetcher,
  );
  if (response.ok) {
    const entry = await pinEntry(response, rootCid);
    if (!isRecord(entry) || typeof entry.Type !== "string" || entry.Type.length === 0) {
      throw new Error("ens_filebase_invalid_response");
    }
    if (entry.Type === "recursive") {
      return true;
    }
    if (
      entry.Type === "direct" ||
      entry.Type === "indirect" ||
      entry.Type.startsWith("indirect through ")
    ) {
      return false;
    }
    throw new Error("ens_filebase_invalid_response");
  }
  if (saysNotPinned(await filebaseText(response), rootCid)) {
    return false;
  }
  throw new Error("ens_filebase_unavailable");
}

function parseDagImportRoots(raw: string): string[] {
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error("ens_filebase_invalid_response");
  }
  const roots: string[] = [];
  for (const line of lines) {
    const entry = parseJsonObject(line, "ens_filebase_invalid_response");
    if (
      entry.Type === "error" ||
      (typeof entry.Message === "string" && entry.Message.length > 0) ||
      (typeof entry.Error === "string" && entry.Error.length > 0)
    ) {
      throw new Error("ens_dag_import_failed");
    }
    if (!("Root" in entry) || entry.Root === undefined) {
      continue;
    }
    if (!isRecord(entry.Root)) {
      throw new Error("ens_filebase_invalid_response");
    }
    const pinError = entry.Root.PinErrorMsg;
    if (typeof pinError === "string" && pinError.length > 0) {
      throw new Error("ens_pin_not_retained");
    }
    const cidField = entry.Root.Cid;
    if (!isRecord(cidField) || typeof cidField["/"] !== "string") {
      throw new Error("ens_filebase_invalid_response");
    }
    roots.push(cidField["/"]);
  }
  return roots;
}

async function ensureCarPinned(
  token: string,
  car: Uint8Array,
  rootCid: string,
  fetcher: typeof fetch,
  guardedIpns?: string,
): Promise<void> {
  if (await isRootPinned(token, rootCid, fetcher)) {
    return;
  }
  // A same-page retry must also check before a missing pin triggers an import.
  if (guardedIpns && await resolveIpnsPath(token, guardedIpns, fetcher) !== "/ipfs/" + rootCid) {
    throw new Error("ens_ipns_target_changed");
  }

  const form = new FormData();
  form.append(
    "file",
    new Blob([Uint8Array.from(car)], { type: "application/vnd.ipld.car" }),
    "listener.car",
  );

  let importVerified = false;
  try {
    const res = await filebaseRpc(token, "dag/import?pin-roots=true", fetcher, {
      body: form,
    });
    if (!res.ok) {
      throw new Error("ens_filebase_unavailable");
    }
    const roots = parseDagImportRoots(res.text);
    if (roots.length !== 1 || roots[0] !== rootCid) {
      throw new Error("ens_dag_import_root_mismatch");
    }
    importVerified = true;
  } catch (error) {
    if (isFatalAuthOrRedirect(error)) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.message === "ens_dag_import_root_mismatch" ||
        error.message === "ens_pin_not_retained" ||
        error.message === "ens_dag_import_failed")
    ) {
      throw error;
    }
    // Recover lost dag/import reply via pin/ls read; never retry irreversible upload.
    if (await isRootPinned(token, rootCid, fetcher)) {
      return;
    }
    throw new Error("ens_dag_import_failed");
  }

  if (importVerified) {
    if (!(await isRootPinned(token, rootCid, fetcher))) {
      throw new Error("ens_pin_not_retained");
    }
  }
}

function isExplicitIpnsUnresolvedResponse(res: FilebaseRpcResponse): boolean {
  if (res.status !== 404 && res.status !== 500) {
    return false;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(res.text, "ens_filebase_unavailable");
  } catch {
    return false;
  }
  if (parsed.Type !== undefined && parsed.Type !== "error") {
    return false;
  }
  if (typeof parsed.Message !== "string") {
    return false;
  }
  const message = parsed.Message.trim().toLowerCase();
  return (
    message === "could not resolve name" ||
    message.startsWith("could not resolve name:") ||
    message === "ipns record expired" ||
    message === "ipns record not found" ||
    message === "record expired"
  );
}

async function resolveCurrentIpnsTargetForRepublish(
  token: string,
  ipns: string,
  fetcher: typeof fetch,
): Promise<string | null> {
  const res = await filebaseRpc(
    token,
    `name/resolve?arg=${encodeURIComponent(`/ipns/${ipns}`)}&nocache=true`,
    fetcher,
  );
  if (res.ok) {
    const parsed = parseJsonObject(res.text, "ens_filebase_invalid_response");
    if (typeof parsed.Path !== "string" || parsed.Path.length === 0) {
      throw new Error("ens_filebase_invalid_response");
    }
    return parsed.Path;
  }
  if (isExplicitIpnsUnresolvedResponse(res)) {
    return null;
  }
  throw new Error("ens_filebase_unavailable");
}

async function resolveIpnsPath(
  token: string,
  ipns: string,
  fetcher: typeof fetch,
): Promise<string> {
  const res = await filebaseRpc(
    token,
    `name/resolve?arg=${encodeURIComponent(`/ipns/${ipns}`)}&nocache=true`,
    fetcher,
  );
  if (!res.ok) {
    throw new Error("ens_filebase_unavailable");
  }
  const parsed = parseJsonObject(res.text, "ens_filebase_invalid_response");
  if (typeof parsed.Path !== "string" || parsed.Path.length === 0) {
    throw new Error("ens_filebase_invalid_response");
  }
  return parsed.Path;
}

async function verifyKeyIdentityByLabel(
  token: string,
  keyLabel: string,
  expectedIpns: string,
  fetcher: typeof fetch,
): Promise<void> {
  const keys = await listKeys(token, fetcher);
  const currentIpns = findKeyByLabel(keys, keyLabel);
  if (currentIpns === undefined) {
    throw new Error("ens_key_missing");
  }
  if (currentIpns !== expectedIpns) {
    throw new Error("ens_key_mismatch");
  }
}

/** A target read proves neither publication time nor the identity of the writer. */
export async function readEnsListenerTarget(input: Pick<RepublishEnsListenerInput,
  "token" | "expectedIpns" | "keyLabel" | "fetcher">) {
  const token = validateFilebaseToken(input.token);
  const ipns = parseCanonicalIpns(input.expectedIpns).ipns;
  const fetcher = input.fetcher ?? fetch;
  await verifyKeyIdentityByLabel(token, validateKeyLabel(input.keyLabel), ipns, fetcher);
  return resolveIpnsPath(token, ipns, fetcher);
}

// Only a reply for the requested key with a canonical path identifies a
// competing target. Keep the ordinary mismatch error for all other replies.
export class EnsPublishTargetMismatch extends Error {
  readonly rootCid: string;
  constructor(rootCid: string) {
    super("ens_ipns_publish_mismatch");
    this.rootCid = rootCid;
  }
}

async function publishAndVerifyIpns(
  token: string,
  keyLabel: string,
  ipns: string,
  rootCid: string,
  fetcher: typeof fetch,
  options: PointerWrite & { allowLostPublishRecovery?: boolean },
): Promise<void> {
  const allowLostPublishRecovery = options.allowLostPublishRecovery ?? true;
  await verifyKeyIdentityByLabel(token, keyLabel, ipns, fetcher);
  if (options.expectedCurrentRootCid !== undefined) {
    const expected = parseCanonicalRootCid(options.expectedCurrentRootCid);
    const target = await resolveIpnsPath(token, ipns, fetcher);
    if (target !== "/ipfs/" + expected && !(options.allowCurrentDestination && target === "/ipfs/" + rootCid)) {
      throw new Error("ens_ipns_target_changed");
    }
  }

  const expectedPath = `/ipfs/${rootCid}`;
  const publishPath =
    `name/publish?arg=${encodeURIComponent(expectedPath)}` +
    `&key=${encodeURIComponent(keyLabel)}` +
    `&validity=${encodeURIComponent(FILEBASE_IPNS_VALIDITY)}`;

  // A failed reservation must never enter lost-reply recovery.
  await options.beforePublish?.(ipns);
  try {
    const res = await filebaseRpc(token, publishPath, fetcher);
    if (!res.ok) {
      throw new Error("ens_filebase_unavailable");
    }
    const parsed = parseJsonObject(res.text, "ens_filebase_invalid_response");
    if (typeof parsed.Name !== "string" || typeof parsed.Value !== "string" || !parsed.Value.startsWith("/ipfs/")) {
      throw new Error("ens_ipns_publish_mismatch");
    }
    let publishedIpns: string;
    try {
      publishedIpns = canonicalizeProviderIpns(parsed.Name);
    } catch {
      throw new Error("ens_ipns_publish_mismatch");
    }
    if (publishedIpns !== ipns) {
      throw new Error("ens_ipns_publish_mismatch");
    }
    if (parsed.Value !== expectedPath) {
      let reported: string;
      try {
        reported = parseCanonicalRootCid(parsed.Value.slice(6));
      } catch {
        throw new Error("ens_ipns_publish_mismatch");
      }
      throw new EnsPublishTargetMismatch(reported);
    }
  } catch (error) {
    if (isFatalAuthOrRedirect(error)) {
      throw error;
    }
    if (error instanceof Error && error.message === "ens_ipns_publish_mismatch") {
      throw error;
    }
    if (!allowLostPublishRecovery) {
      throw new Error("ens_ipns_publish_failed");
    }
    // Recover lost name/publish reply via uncached name/resolve read only when
    // publishing a new pointer (never for same-pointer renewal).
    const resolved = await resolveIpnsPath(token, ipns, fetcher);
    if (resolved === expectedPath) {
      return;
    }
    throw new Error("ens_ipns_publish_failed");
  }

  const resolved = await resolveIpnsPath(token, ipns, fetcher);
  if (resolved !== expectedPath) {
    throw new Error("ens_ipns_resolve_mismatch");
  }
}

export async function publishEnsListener(
  input: PublishEnsListenerInput,
): Promise<PublishEnsListenerResult> {
  const token = validateFilebaseToken(input.token);
  if (!(input.car instanceof Uint8Array)) {
    throw new Error("ens_car_empty");
  }
  // Snapshot CAR bytes before hashing so concurrent caller mutation cannot alter uploaded bytes.
  const carSnapshot = Uint8Array.from(input.car);
  verifyCarSha256(carSnapshot, input.carSha256);
  const rootCid = parseCanonicalRootCid(input.rootCid);
  const keyLabel = validateKeyLabel(input.keyLabel);
  const expectedIpns =
    input.expectedIpns === undefined
      ? undefined
      : parseCanonicalIpns(input.expectedIpns).ipns;
  if (typeof input.allowCreate !== "boolean") {
    throw new Error("ens_allow_create_invalid");
  }
  const fetcher = input.fetcher ?? fetch;

  const { ipns, created } = await resolveKeyCustody(
    token,
    keyLabel,
    expectedIpns,
    input.allowCreate,
    fetcher,
    input.beforeKeyCreate,
  );
  if (created && input.onKeyCreated) {
    await input.onKeyCreated(ipns);
  }
  if (input.expectedCurrentRootCid && input.expectedCurrentRootCid !== rootCid) {
    const source = parseCanonicalRootCid(input.expectedCurrentRootCid);
    if (!(await isRootPinned(token, source, fetcher))) throw new Error("ens_pin_not_retained");
    // Refuse a changed target before an initial import as well as at publication.
    if (!input.allowCurrentDestination && await resolveIpnsPath(token, ipns, fetcher) !== "/ipfs/" + source) {
      throw new Error("ens_ipns_target_changed");
    }
  }
  if (input.allowCurrentDestination) {
    if (!(await isRootPinned(token, rootCid, fetcher))) throw new Error("ens_pin_not_retained");
  } else {
    await ensureCarPinned(token, carSnapshot, rootCid, fetcher,
      input.expectedCurrentRootCid === rootCid ? ipns : undefined);
  }
  await publishAndVerifyIpns(token, keyLabel, ipns, rootCid, fetcher, {
    allowLostPublishRecovery: input.allowLostPublishRecovery ?? true,
    allowCurrentDestination: input.allowCurrentDestination,
    expectedCurrentRootCid: input.expectedCurrentRootCid,
    beforePublish: input.beforePublish,
  });

  return { ipns, rootCid };
}

/** Unattended republication of an already-published IPNS pointer and pinned root.
 * Never creates a key, never imports a CAR, rejects changed targets, and never
 * treats a lost name/publish reply plus unchanged resolution as proof of new validity. */
export async function republishEnsListener(
  input: RepublishEnsListenerInput,
): Promise<PublishEnsListenerResult> {
  const token = validateFilebaseToken(input.token);
  const rootCid = parseCanonicalRootCid(input.rootCid);
  const keyLabel = validateKeyLabel(input.keyLabel);
  const expectedIpns = parseCanonicalIpns(input.expectedIpns).ipns;
  const fetcher = input.fetcher ?? fetch;

  await verifyKeyIdentityByLabel(token, keyLabel, expectedIpns, fetcher);
  if (!(await isRootPinned(token, rootCid, fetcher))) {
    throw new Error("ens_pin_not_retained");
  }
  if (input.expectedCurrentRootCid === undefined) {
    const currentTarget = await resolveCurrentIpnsTargetForRepublish(token, expectedIpns, fetcher);
    if (currentTarget !== null && currentTarget !== `/ipfs/${rootCid}`) {
      throw new Error("ens_ipns_target_changed");
    }
  } else if (input.expectedCurrentRootCid !== rootCid) {
    throw new Error("ens_ipns_target_changed");
  }

  await publishAndVerifyIpns(token, keyLabel, expectedIpns, rootCid, fetcher, {
    allowLostPublishRecovery: false,
    expectedCurrentRootCid: input.expectedCurrentRootCid,
    beforePublish: input.beforePublish,
  });

  return { ipns: expectedIpns, rootCid };
}

interface JsonRpcResult {
  result?: unknown;
  error?: Record<string, unknown>;
}

async function ethJsonRpc(
  rpcUrl: string,
  id: number,
  method: string,
  params: unknown[],
  fetcher: typeof fetch,
): Promise<JsonRpcResult> {
  const request = new Request(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    redirect: "manual",
    signal: AbortSignal.timeout(ENS_RPC_TIMEOUT_MS),
  });
  let response: Response;
  try {
    response = await fetcher(request);
  } catch {
    throw new Error("ens_rpc_unavailable");
  }
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new Error("ens_rpc_redirect_blocked");
  }
  if (!response.ok) {
    throw new Error("ens_rpc_unavailable");
  }
  const text = await readBoundedText(
    response,
    MAX_LIST_JSON_BYTES,
    "ens_rpc_unavailable",
  );
  const parsed = parseJsonObject(text, "ens_rpc_invalid_response");
  if (parsed.jsonrpc !== "2.0" || parsed.id !== id) {
    throw new Error("ens_rpc_invalid_response");
  }
  if (isRecord(parsed.error)) {
    return { error: parsed.error };
  }
  if (!("result" in parsed)) {
    throw new Error("ens_rpc_invalid_response");
  }
  return { result: parsed.result };
}

function extractRevertData(error: Record<string, unknown>): string | undefined {
  if (typeof error.data === "string") {
    return error.data;
  }
  if (isRecord(error.data) && typeof error.data.data === "string") {
    return error.data.data;
  }
  return undefined;
}

function isOffchainLookupError(error: Record<string, unknown>): boolean {
  const data = extractRevertData(error);
  return (
    typeof data === "string" &&
    data.toLowerCase().startsWith(OFFCHAIN_LOOKUP_SELECTOR)
  );
}

function dnsEncodeEnsName(normalized: string): Hex {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let total = 1;
  for (const label of normalized.split(".")) {
    const encoded = encoder.encode(label);
    if (encoded.byteLength < 1 || encoded.byteLength > 255) {
      throw new Error("ens_invalid_name");
    }
    parts.push(encoded);
    total += 1 + encoded.byteLength;
  }
  const wire = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    wire[offset] = part.byteLength;
    wire.set(part, offset + 1);
    offset += 1 + part.byteLength;
  }
  wire[offset] = 0;
  return toHex(wire);
}

/** The Content record at a safe Ethereum block, as ENS itself resolves it.
 * Null means that ENS says the name has no resolver or an empty record. Any
 * other answer throws, because the name could have a record that is not seen. */
async function readContenthash(
  input: Omit<CheckEnsContentInput, "ipns">,
): Promise<Hex | null> {
  const { normalized, node } = normalizeEthName(input.ens);
  const rpcUrl = validateRpcUrl(input.rpcUrl);
  const fetcher = input.fetcher ?? fetch;

  const chainRes = await ethJsonRpc(rpcUrl, 1, "eth_chainId", [], fetcher);
  if (chainRes.error || typeof chainRes.result !== "string" || !HEX_QUANTITY_RE.test(chainRes.result)) {
    throw new Error("ens_rpc_unavailable");
  }
  if (BigInt(chainRes.result) !== 1n) {
    throw new Error("ens_rpc_wrong_chain");
  }

  const blockRes = await ethJsonRpc(
    rpcUrl,
    2,
    "eth_getBlockByNumber",
    ["safe", false],
    fetcher,
  );
  if (blockRes.error || !isRecord(blockRes.result)) {
    throw new Error("ens_rpc_safe_block_unavailable");
  }
  const safeBlockNumber = blockRes.result.number;
  const safeBlockHash = blockRes.result.hash;
  if (
    typeof safeBlockNumber !== "string" ||
    !HEX_QUANTITY_RE.test(safeBlockNumber) ||
    BigInt(safeBlockNumber) === 0n ||
    typeof safeBlockHash !== "string" ||
    !HEX_HASH32_RE.test(safeBlockHash)
  ) {
    throw new Error("ens_rpc_safe_block_unavailable");
  }

  const pinnedBlock = {
    blockHash: safeBlockHash,
    requireCanonical: true,
  };
  const wireName = dnsEncodeEnsName(normalized);
  const answer = await ethJsonRpc(
    rpcUrl,
    3,
    "eth_call",
    [
      {
        to: ENS_UNIVERSAL_RESOLVER,
        data: encodeFunctionData({
          abi: UNIVERSAL_RESOLVER_ABI,
          functionName: "resolve",
          args: [
            wireName,
            encodeFunctionData({
              abi: RESOLVER_ABI,
              functionName: "contenthash",
              args: [node],
            }),
          ],
        }),
      },
      pinnedBlock,
    ],
    fetcher,
  );
  if (answer.error) {
    if (isOffchainLookupError(answer.error)) {
      throw new Error("ens_ccip_not_supported");
    }
    // Only this exact refusal, for this name, says that there is no resolver.
    const notFound = encodeErrorResult({
      abi: UNIVERSAL_RESOLVER_ABI,
      errorName: "ResolverNotFound",
      args: [wireName],
    });
    if (extractRevertData(answer.error)?.toLowerCase() === notFound) return null;
    throw new Error("ens_rpc_call_failed");
  }
  if (typeof answer.result !== "string" || !answer.result.startsWith("0x")) {
    throw new Error("ens_resolver_invalid_response");
  }

  let contenthashBytes: Hex;
  try {
    const [reply, resolver] = decodeFunctionResult({
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "resolve",
      data: answer.result as Hex,
    });
    if (resolver === zeroAddress) throw new Error("ens_resolver_invalid_response");
    contenthashBytes = decodeFunctionResult({
      abi: RESOLVER_ABI,
      functionName: "contenthash",
      data: reply,
    });
  } catch {
    throw new Error("ens_resolver_invalid_response");
  }

  return contenthashBytes === "0x"
    ? null
    : (contenthashBytes.toLowerCase() as Hex);
}

export async function checkEnsContent(
  input: CheckEnsContentInput,
): Promise<EnsContentStatus> {
  const expectedContenthash = encodeIpnsContenthash(input.ipns);
  const actual = await readContenthash(input);
  if (actual === null) return "missing";
  return actual === expectedContenthash ? "found" : "elsewhere";
}

export type EnsContent =
  | { kind: "none" }
  | { kind: "ipns"; ipns: string }
  | { kind: "other" };

/** Where a name points now. Setup asks this before it allows a new key. */
export async function readEnsContent(
  input: Omit<CheckEnsContentInput, "ipns">,
): Promise<EnsContent> {
  const actual = await readContenthash(input);
  if (actual === null) return { kind: "none" };
  const ipns = decodeIpnsContenthash(actual);
  return ipns === null ? { kind: "other" } : { kind: "ipns", ipns };
}
