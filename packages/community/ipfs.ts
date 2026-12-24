import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import { sha256, type Hex } from "viem";
import {
  canonical,
  hashText,
  insist,
  MAX_AUDIO_BYTES,
  object,
  text,
} from "./common.ts";
import { ipfsUri } from "./manifest-core.ts";
import { pinEntries, type ByteStream } from "./pin-list.ts";

export interface PinIntent {
  uri: string;
  sha256: Hex;
  byteLength: number;
  mediaType: "audio/mpeg" | "application/json" | "video/mp4";
}
export type IpfsTransport = (request: Request) => Promise<Response>;
/** Public bytes only. A hit never replaces current chain or schema authority. */
export interface PublicIpfsCache {
  read(
    uri: string,
    digest: Hex,
    maximum: number,
  ): Promise<Uint8Array<ArrayBuffer> | undefined>;
  write(uri: string, digest: Hex, bytes: Uint8Array): Promise<void>;
  /** Names where a hit came from in returned evidence. */
  readonly label?: string;
}
const transport: IpfsTransport = (request) => fetch(request);
/** Public bytes held for the life of one warm isolate or process, keyed by the
 * IPFS URI and expected digest, least recently used first out. Only bytes that
 * fetchPublicIpfs verified are written, and it re-verifies length, digest and
 * root CID on every hit. Nothing here stands in for a chain read. */
export function memoryIpfsCache(bound: { entries: number; bytes: number }): PublicIpfsCache {
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  let held = 0;
  const key = (uri: string, digest: Hex) => `${uri}\n${digest}`;
  const drop = (k: string) => { held -= entries.get(k)?.length ?? 0; entries.delete(k); };
  return {
    label: "memory:verified-public-content",
    async read(uri, digest, maximum) {
      const k = key(uri, digest), bytes = entries.get(k);
      if (!bytes || bytes.length > maximum) return undefined;
      entries.delete(k); entries.set(k, bytes);
      return bytes.slice();
    },
    async write(uri, digest, bytes) {
      const k = key(uri, digest);
      drop(k);
      if (bytes.length > bound.bytes) return;
      entries.set(k, Uint8Array.from(bytes)); held += bytes.length;
      while (entries.size > bound.entries || held > bound.bytes) drop(entries.keys().next().value!);
    },
  };
}
// Both paths returned the pinned configuration's exact public bytes. Gateway
// availability depends on the caller's network; CID and digest checks apply to
// every path. Final acceptance also checks retrieval through another provider.
// Installed communities map these by position to the gateways in their signed
// deployment, so this order never changes. fetchPublicIpfs sets the read order.
export const publicGateways = [
  "https://gateway.pinata.cloud",
  "https://ipfs.filebase.io",
] as const;
/** addPin stores every new file at Filebase, so it is read first. Each gateway
 * first gets a short look, so one that stalls or is rate limited is passed over
 * promptly. Filebase then gets the long one: another gateway may never have seen
 * a new file, and a large video can need more than the cap. */
export const PRIMARY_GATEWAY_TIMEOUT_MS = 2_000;
export const FINAL_GATEWAY_TIMEOUT_MS = 30_000;
const rpcOrigin = "https://rpc.filebase.io";

/** Fixed UnixFS importer settings are part of the captured operation request.
 * Calculating the root is read-only and does not send data or buy a pin. */
export async function preparePin(
  bytes: Uint8Array,
  mediaType: PinIntent["mediaType"],
): Promise<PinIntent> {
  insist(
    bytes.length > 0 && bytes.length <= (mediaType === "video/mp4" ? 32 * 1024 * 1024 : MAX_AUDIO_BYTES),
    "invalid_pin_size",
  );
  let uri: string | undefined;
  for await (const entry of importer(
    [{ content: bytes }],
    { put: async (cid) => cid },
    {
      cidVersion: 1,
      rawLeaves: true,
      reduceSingleLeafToSelf: true,
      wrapWithDirectory: false,
      chunker: fixedSize({ chunkSize: 262144 }),
      layout: balanced({ maxChildrenPerNode: 174 }),
      blockWriteConcurrency: 1,
    },
  ))
    uri = `ipfs://${entry.cid.toString()}`;
  return {
    uri: ipfsUri(uri),
    sha256: sha256(bytes),
    byteLength: bytes.length,
    mediaType,
  };
}
export async function readBounded(
  response: Response,
  maximum: number,
  requireOk = true,
) {
  insist((!requireOk || response.ok) && response.body, "ipfs_unavailable", 503);
  return readBoundedStream(response.body, maximum);
}

export async function readBoundedStream(stream: ByteStream, maximum: number) {
  const { bytes, whole } = await readStart(stream, maximum);
  insist(whole, "ipfs_content_too_large", 503);
  return bytes;
}
/** Everything, or a little more than `maximum` of something larger. */
async function readStart(stream: ByteStream, maximum: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, whole = true;
  try {
    while (whole) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      chunks.push(part.value);
      if (size > maximum) {
        whole = false;
        await reader.cancel();
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, whole };
}
export async function fetchPublicIpfs(
  uri: string,
  expectedSha256: Hex,
  maximum: number,
  send: IpfsTransport = transport,
  cache?: PublicIpfsCache,
) {
  const cid = ipfsUri(uri).slice(7);
  const verify = async (bytes: Uint8Array) => {
    insist(bytes.length <= maximum, "ipfs_content_too_large", 503);
    insist(sha256(bytes) === expectedSha256, "ipfs_digest_mismatch", 503);
    // A correct file hash is not the root CID for a multi-block file.
    const root = await preparePin(bytes, bytes.length > MAX_AUDIO_BYTES ? "video/mp4" : "application/json");
    insist(root.uri === uri, "ipfs_root_mismatch", 503);
  };
  if (cache) {
    try {
      const bytes = await cache.read(uri, expectedSha256, maximum);
      if (bytes) {
        await verify(bytes);
        return { bytes, gateway: cache.label ?? "r2:verified-public-content" };
      }
    } catch {
      // Corrupt, missing or unavailable cached content is never readiness proof.
    }
  }
  const looks = [
    [publicGateways[1], PRIMARY_GATEWAY_TIMEOUT_MS],
    [publicGateways[0], PRIMARY_GATEWAY_TIMEOUT_MS],
    [publicGateways[1], FINAL_GATEWAY_TIMEOUT_MS],
  ] as const;
  for (const [gateway, timeoutMs] of looks) {
    try {
      const response = await send(
        new Request(`${gateway}/ipfs/${cid}`, {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
          headers: { "cache-control": "no-cache" },
        }),
      );
      const bytes = await readBounded(response, maximum);
      await verify(bytes);
      if (cache) {
        try {
          await cache.write(uri, expectedSha256, bytes);
        } catch {
          // Storage is an optimization; the gateway bytes are already verified.
        }
      }
      return { bytes, gateway };
    } catch {
      /* An unavailable or mismatching response never becomes valid content. */
    }
  }
  insist(false, "public_ipfs_unavailable", 503);
}
function rpc(token: string, path: string, body?: BodyInit) {
  insist(token.length > 0 && !/\s/.test(token), "pin_credentials_missing", 503);
  return new Request(rpcOrigin + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(60000),
  });
}
/** A non-idempotent add is sent once by the outer publication journal. A lost
 * response is reconciled by the expected root; an absent lookup never permits
 * another add. Public availability and retained pin status are both required. */
export async function addPin(
  intent: PinIntent,
  bytes: Uint8Array,
  token: string,
  received: (receipt: {
    status: number;
    body: string;
    bodySha256: Hex;
    requestId: string | null;
  }) => Promise<void>,
  send: IpfsTransport = transport,
) {
  insist(
    canonical(await preparePin(bytes, intent.mediaType)) === canonical(intent),
    "pin_input_changed",
    409,
  );
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(bytes)], { type: intent.mediaType }),
    "content",
  );
  const response = await send(
    rpc(token, "/api/v0/add?cid-version=1&wrap-with-directory=false", form),
  );
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    await readBounded(response, 65536, false),
  );
  await received({
    status: response.status,
    body: raw,
    bodySha256: hashText(raw),
    requestId: response.headers.get("x-request-id")?.slice(0, 256) ?? null,
  });
  insist(response.ok, "pin_provider_unavailable", 503);
  const output = raw.trim();
  const lines = output.split("\n").map((line) => object(JSON.parse(line)));
  insist(
    lines.length === 1 && `ipfs://${text(lines[0]!.Hash, 128)}` === intent.uri,
    "pin_root_mismatch",
    503,
  );
  return reconcilePin(intent, token, send);
}
/** Enough to count about 12,000 files. */
const COUNTED_LIST_BYTES = 1024 * 1024;
/** Read-only credential access check. One pin-list call proves the token is
 * accepted for its bucket without creating any object. The list grows with every
 * stored file, so of a long one only the beginning is read: that proves the same
 * and only leaves out the count and the digest. The outcome
 * distinguishes a provider refusal from an unavailable check so the operator
 * sees the honest cause. The token never appears in any returned value. */
export async function checkPinListAccess(
  token: string,
  send: IpfsTransport = transport,
): Promise<
  | { state: "ok"; pinCount?: number; responseSha256?: Hex }
  | { state: "declined"; status: number }
  | { state: "unavailable"; status: number | null }
> {
  let response: Response;
  try {
    response = await send(rpc(token, "/api/v0/pin/ls"));
  } catch {
    return { state: "unavailable", status: null };
  }
  if (response.status === 401 || response.status === 403)
    return { state: "declined", status: response.status };
  if (!response.ok) return { state: "unavailable", status: response.status };
  try {
    insist(response.body, "ipfs_unavailable", 503);
    const { bytes, whole } = await readStart(response.body, COUNTED_LIST_BYTES);
    if (!whole) {
      for await (const _ of pinEntries(new Blob([bytes]).stream())) return { state: "ok" };
      return { state: "unavailable", status: response.status };
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      state: "ok",
      pinCount: Object.keys(object(object(JSON.parse(raw)).Keys)).length,
      responseSha256: hashText(raw),
    };
  } catch {
    return { state: "unavailable", status: response.status };
  }
}
/** Whether the bucket of this token holds a file. An answer about the file
 * itself, also an error, is an answer; anything else is not. */
export async function holdsPin(
  root: string,
  token: string,
  send: IpfsTransport = transport,
): Promise<"held" | "missing" | "unavailable"> {
  try {
    const response = await send(rpc(token, `/api/v0/pin/ls?arg=${root}`));
    if (!response.ok) {
      const raw = await readBounded(response, 65536, false);
      const body = object(JSON.parse(new TextDecoder().decode(raw)));
      return body.Type === "error" ? "missing" : "unavailable";
    }
    insist(response.body, "ipfs_unavailable", 503);
    for await (const [found] of pinEntries(response.body))
      if (found === root) return "held";
    return "missing";
  } catch {
    return "unavailable";
  }
}
export async function reconcilePin(
  intent: PinIntent,
  token: string,
  send: IpfsTransport = transport,
) {
  const cid = ipfsUri(intent.uri).slice(7),
    response = await send(rpc(token, `/api/v0/pin/ls?arg=${cid}`));
  insist(response.ok && response.body, "ipfs_unavailable", 503);
  let pin: unknown;
  for await (const [root, found] of pinEntries(response.body))
    if (root === cid) {
      pin = found;
      break;
    }
  insist(
    pin &&
      typeof pin === "object" &&
      !Array.isArray(pin) &&
      (pin as Record<string, unknown>).Type === "recursive",
    "pin_not_retained",
    503,
  );
  const { bytes, gateway } = await fetchPublicIpfs(
    intent.uri,
    intent.sha256,
    intent.byteLength,
    send,
  );
  insist(bytes.length === intent.byteLength, "pin_length_mismatch", 503);
  return {
    ...intent,
    retained: true,
    gateway,
    verifiedAt: Math.floor(Date.now() / 1000),
  };
}
