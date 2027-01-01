import { recoverTypedDataAddress, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { bytes32, canonical, CommunityError, hashJson, insist, integer, object } from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import { httpsOrigin } from "../community/manifest-core.ts";
import { canonicalAuthority, canonicalPath, canonicalRequestBody, readCanonicalBytes } from "./canonical-protocol.ts";

export interface CollectorSelection {
  schema: "pirate.recognition-collector/1";
  communityId: string;
  installationId: string;
  configurationSha256: string;
  publisher: string;
  siteOrigin: string;
  serviceOrigin: string;
  signer: string;
}

export function checkCollector(selection: CollectorSelection, config: CommunityConfig) {
  const profile = canonicalAuthority(config);
  insist(selection.schema === "pirate.recognition-collector/1" &&
    selection.communityId === config.communityId && selection.configurationSha256 === hashJson(config) &&
    selection.publisher === config.publisher && selection.siteOrigin === config.app.origin &&
    selection.serviceOrigin === profile.origin && selection.signer === profile.signer &&
    selection.signer !== config.publisher && bytes32(selection.installationId) &&
    "installationId" in config && config.installationId === selection.installationId,
    "collector_installation_changed", 403);
}

type Signer = Pick<PrivateKeyAccount, "address" | "signTypedData">;
export type CollectorSend = (request: Request) => Promise<Response>;
const domain = { name: "Pirate Recognition Collector", version: "1" } as const;
const types = { Collector: [{ name: "payloadSha256", type: "bytes32" }] } as const;
export const proofHeader = "x-pirate-collector-proof";
export const receiptHeader = "x-pirate-canonical-receipt";
const questionHeader = "x-pirate-question-sha256";

export function collectorUrl(selection: CollectorSelection, path: string) {
  return httpsOrigin(selection.serviceOrigin) + "/v1/collector/" + bytes32(selection.communityId) + path;
}

// Neither the challenge response nor a question supplies a destination,
// authority, role or message to sign. Both peers reconstruct the commitment.
function commitment(selection: CollectorSelection, path: string, headers: Headers, nonce: string, expiresAt: number) {
  const role = path === "/open" || path.startsWith("/cancel/") ? "recognition" : "site";
  const payload = { selection, role, path, nonce, expiresAt,
    question: headers.get(questionHeader), wait: headers.get("x-wait-ms"),
    status: headers.get("x-answer-status"), mime: headers.get("content-type"), receipt: headers.get(receiptHeader) };
  return { domain, types, primaryType: "Collector" as const, message: { payloadSha256: hashJson(payload) } };
}

export async function collectorProof(selection: CollectorSelection, signer: Signer, path: string,
  headers: Headers, challenge: unknown) {
  const c = object(challenge);
  const nonce = bytes32(c.nonce), expiresAt = integer(c.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  const signature = await signer.signTypedData(commitment(selection, path, headers, nonce, expiresAt));
  return canonical({ nonce, expiresAt, signature });
}

// The Mailbox still enforces its own ten-second expiry when consuming the nonce.
const maxMailboxClockLeadMs = 5_000;

export async function verifyCollectorProof(selection: CollectorSelection, path: string, headers: Headers) {
  try {
    const value = headers.get(proofHeader);
    if (!value || value.length > 512) return null;
    const proof = object(JSON.parse(value));
    const nonce = bytes32(proof.nonce), expiresAt = integer(proof.expiresAt, 1, Number.MAX_SAFE_INTEGER);
    const signature = proof.signature;
    const now = Date.now();
    if (expiresAt <= now || expiresAt > now + 10_000 + maxMailboxClockLeadMs ||
        typeof signature !== "string" || !/^0x[0-9a-f]{130}$/.test(signature)) return null;
    const signed = await recoverTypedDataAddress({ ...commitment(selection, path, headers, nonce, expiresAt),
      signature: signature as Hex });
    const expected = path === "/open" || path.startsWith("/cancel/") ? selection.signer : selection.publisher;
    return signed.toLowerCase() === expected ? { nonce, expiresAt } : null;
  } catch { return null; }
}

export async function collectorPost(selection: CollectorSelection, signer: Signer, send: CollectorSend,
  path: string, init: RequestInit) {
  // workerd supports manual mode. Refuse redirects before using the challenge
  // or returning the signed request's response to the caller.
  async function post(request: Request) {
    const response = await send(request);
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      throw new CommunityError("collector_redirect_refused", 502);
    }
    return response;
  }
  const request = new Request(collectorUrl(selection, path), { ...init, method: "POST", redirect: "manual" });
  const response = await post(new Request(collectorUrl(selection, "/challenge" + path), {
    method: "POST", signal: request.signal, redirect: "manual",
  }));
  if (!response.ok) return response;
  const bytes = await readCanonicalBytes(response, 512, request.signal);
  request.headers.set(proofHeader, await collectorProof(selection, signer, path, request.headers,
    JSON.parse(new TextDecoder().decode(bytes))));
  request.signal.throwIfAborted();
  return post(request);
}

/** Install only on the canonical client for this one selected registration. */
export function recognitionMailboxTransport(selection: CollectorSelection, signer: Signer, send: CollectorSend) {
  return async (request: Request) => {
    insist(request.method === "POST" && request.url === httpsOrigin(selection.siteOrigin) + canonicalPath &&
      signer.address.toLowerCase() === selection.signer, "collector_destination_changed", 403);
    const wire = await canonicalRequestBody(request), id = hashJson(wire);
    const stop = () => {
      void collectorPost(selection, signer, send, "/cancel/" + id, { signal: AbortSignal.timeout(5_000) })
        .then(r => r.body?.cancel()).catch(() => {});
    };
    request.signal.throwIfAborted();
    request.signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await collectorPost(selection, signer, send, "/open", {
        body: canonical(wire), headers: { "content-type": "application/json", [questionHeader]: id },
        signal: request.signal,
      });
      request.signal.throwIfAborted();
      return result;
    } finally {
      // After headers, cancellation of the response stream reaches the relay.
      request.signal.removeEventListener("abort", stop);
    }
  };
}
