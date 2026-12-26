import { bytes32, canonical, CommunityError, hashJson, integer, MAX_AUDIO_BYTES, object } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  authorizeCanonicalRequest, canonicalRequestBody, readCanonicalBytes, verifyCanonicalReceipt,
  type CanonicalWireRequest,
} from "../packages/recognition/canonical-protocol.ts";
import { collectorRelay } from "../packages/recognition/collector-stream.ts";

// An in-process capability only. A deployment binding cannot supply this key.
export const collectorCapability = Symbol("recognition collector");

export interface CollectorFrame {
  status: number;
  mime: string;
  receipt: string;
  bytes: Uint8Array<ArrayBuffer>;
  last: boolean;
}

interface Mailbox {
  open(body: string, limit: number, audioBytes: number): Promise<number>;
  collect(): Promise<{ wire: string; generation: number } | null>;
  claimed(id: string, generation: number): Promise<string | null>;
  cancel(id: string): Promise<void>;
  take(id: string): Promise<CollectorFrame | null>;
  offer(id: string, generation: number, offset: number, frame: CollectorFrame): Promise<number>;
  // The mailbox must recheck the current lease atomically on each delivery.
  fetch(request: Request): Promise<Response>;
}

// No deployed peer verifier. Only an isolated caller can supply all three
// dependencies. Identity and the current admission must be independent.
export interface CollectorCapability {
  verifyPeer(request: Request): Promise<{
    role: "recognition" | "site"; communityId: string; installationId: string; configurationSha256: string;
  } | null>;
  current(communityId: string): Promise<{ config: CommunityConfig; installationId: string } | undefined>;
  mailbox(key: string): Mailbox;
}

const receiptHeader = "x-pirate-canonical-receipt";
const empty = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });

async function open(request: Request, config: CommunityConfig, box: Mailbox) {
  const wire = await authorizeCanonicalRequest(await canonicalRequestBody(request), config);
  if (wire.payload.signer !== config.policies.recognition?.signer) return empty(403);
  const limit = Number(request.headers.get("x-wait-ms") ?? 30_000);
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 30_000) return empty(400);
  const audioBytes = wire.payload.action === "audio"
    ? integer(object(wire.body.source).audioBytes, 1, MAX_AUDIO_BYTES) : 0;
  const status = await box.open(canonical(wire), limit, audioBytes);
  if (status !== 200) return empty(status);
  const id = hashJson(wire);
  const first = await box.take(id);
  if (!first) return empty(504);
  const headers = { "content-type": first.mime, [receiptHeader]: first.receipt, "cache-control": "no-store" };
  if (!audioBytes || first.status >= 300) return new Response(first.bytes, { status: first.status, headers });

  // The upload owns its HTTP reader. Pull only one bounded frame at a time
  // into this request. A partial transfer must never appear as clean EOF.
  let next: CollectorFrame | null = first;
  let done = false;
  const body = collectorRelay().stream({
    async read() {
      if (done) return null;
      const part = next ?? await box.take(id);
      next = null;
      if (!part) throw new Error("collector_interrupted");
      done = part.last;
      return part.bytes;
    },
    stop() { next = null; },
  }, true, request.signal, () => {
    if (!done) void box.cancel(id).catch(() => {});
  });
  const fixed = new FixedLengthStream(audioBytes);
  void body.pipeTo(fixed.writable).catch(() => {});
  return new Response(fixed.readable, { status: first.status, headers });
}

async function answer(request: Request, config: CommunityConfig, box: Mailbox, id: string, generation: number, upload: boolean) {
  const status = Number(request.headers.get("x-answer-status"));
  const mime = request.headers.get("content-type") ?? "";
  const receipt = request.headers.get(receiptHeader) ?? "";
  if (!Number.isInteger(status) || status < 200 || status > 599 || [204, 205, 304].includes(status)) return empty(400);
  const claimed = await box.claimed(id, generation);
  if (!claimed) return empty(409);
  const wire = JSON.parse(claimed) as CanonicalWireRequest;
  if (hashJson(wire) !== id || wire.payload.configurationSha256 !== hashJson(config)) return empty(409);
  if (status < 300) {
    const signed = JSON.parse(receipt || "null");
    if (signed?.payload?.requestSha256 !== id || signed.payload.configurationSha256 !== wire.payload.configurationSha256 ||
        signed.payload.expiresAt !== wire.payload.expiresAt) return empty(409);
    if (upload !== (wire.payload.action === "audio")) return empty(409);
    if (mime !== (upload ? "application/octet-stream" : "application/json")) return empty(415);
    if (upload) {
      if (status !== 200) return empty(400);
      await verifyCanonicalReceipt(signed, wire, config, bytes32(object(wire.body.source).audioSha256));
      return box.fetch(request);
    }
  } else if (upload) return empty(400);

  // As on direct transport the canonical client verifies the publisher
  // receipt against the complete JSON or audio before using any result.
  const bytes = await readCanonicalBytes(request, 1024 * 1024, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
  if (!bytes.length) return empty(400);
  return empty(await box.offer(id, generation, 0, { status, mime, receipt, bytes, last: true }));
}

export async function collectorFetch(request: Request, capability: CollectorCapability) {
  try {
    const url = new URL(request.url);
    const [, , , communityId, verb, id, version, ...extra] = url.pathname.split("/");
    if (request.method !== "POST" || url.search || extra.length || !communityId) return empty(404);
    const peer = await capability.verifyPeer(request);
    const role = verb === "open" || verb === "cancel" ? "recognition" : "site";
    if (!peer || peer.role !== role || peer.communityId !== communityId) return empty(403);
    const installed = await capability.current(communityId);
    if (!installed?.installationId || peer.installationId !== installed.installationId) return empty(403);
    const { config, installationId } = installed;
    const configurationSha256 = hashJson(config);
    if (config.communityId !== communityId || config.policies.recognition?.origin !== url.origin ||
        ("installationId" in config && config.installationId !== installationId) ||
        peer.configurationSha256 !== configurationSha256) return empty(403);
    const box = capability.mailbox(hashJson({ communityId, installationId, configurationSha256 }));
    if (verb === "open" && id === undefined) return await open(request, config, box);
    if (verb === "collect" && id === undefined) {
      const claim = await box.collect();
      if (!claim) return empty(204);
      const wire = await authorizeCanonicalRequest(JSON.parse(claim.wire), config);
      return Response.json({ wire, generation: claim.generation }, { headers: { "cache-control": "no-store" } });
    }
    if (!id || !/^0x[0-9a-f]{64}$/.test(id)) return empty(404);
    if (verb === "cancel" && version === undefined) {
      await box.cancel(id);
      return empty(204);
    }
    if ((verb !== "answer" && verb !== "upload") || !/^[1-9][0-9]*$/.test(version) ||
        !Number.isSafeInteger(Number(version))) return empty(404);
    return await answer(request, config, box, id, Number(version), verb === "upload");
  } catch (error) {
    if (error instanceof CommunityError) return empty(error.code === "canonical_response_too_large" ? 413 : error.status);
    if (error instanceof SyntaxError) return empty(400);
    return empty(503);
  }
}
