import { bytes32, canonical, CommunityError, exact, hashJson, insist, integer, MAX_AUDIO_BYTES, object } from "../packages/community/common.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/record-verification.ts";
import { checkCollector, verifyCollectorProof, proofHeader, receiptHeader, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import type { CanonicalClientInputs } from "../packages/recognition/canonical-transport.ts";
import type { RecognitionProfile } from "../packages/recognition/intent.ts";
import type { Mailbox } from "./recognition-mailbox.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  authorizeCanonicalRequest, canonicalRequestBody, readCanonicalBytes, recovered, responseDomain,
  type CanonicalWireRequest,
} from "../packages/recognition/canonical-protocol.ts";
import { collectorRelay } from "../packages/recognition/collector-stream.ts";

export interface CollectorFrame {
  status: number;
  mime: string;
  receipt: string;
  bytes: Uint8Array<ArrayBuffer>;
  last: boolean;
}

type Box = DurableObjectStub<Mailbox>;
export type CollectorRecords = readonly SignedRecord<CollectorSelection>[];
export type CollectorTransports = (trust: TrustAnchor) => (
  scope: ManagedPublishingRegistration["scope"], signer: CanonicalClientInputs["signer"], profile: RecognitionProfile,
) => CanonicalClientInputs["transport"];

export function collectorSelections(records: CollectorRecords, trust: TrustAnchor) {
  const selections = new Map<string, CollectorSelection>();
  for (const record of records) {
    const selection = structuredClone(verifyRecord(record, trust));
    if (selection.schema !== "pirate.recognition-collector/1" || selections.has(selection.communityId))
      throw new Error("collector_selection_invalid");
    selections.set(selection.communityId, selection);
  }
  return selections;
}

const empty = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });

async function open(request: Request, config: CommunityConfig, box: Box) {
  const wire = await authorizeCanonicalRequest(await canonicalRequestBody(request), config);
  if (wire.payload.signer !== config.policies.recognition?.signer || hashJson(wire) !== request.headers.get("x-pirate-question-sha256")) return empty(403);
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

async function answer(request: Request, config: CommunityConfig, box: Box, id: string, generation: number, upload: boolean) {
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
      // Check the sealed digest before forwarding. The canonical client
      // still verifies the receipt against the complete delivered bytes.
      exact(object(signed), ["payload", "signature"]);
      const payload = object(signed.payload);
      exact(payload, ["schema", "requestSha256", "configurationSha256", "bodySha256", "expiresAt"]);
      insist(payload.schema === "pirate.canonical-community-response/1" &&
        payload.bodySha256 === bytes32(object(wire.body.source).audioSha256) &&
        wire.payload.expiresAt > Math.floor(Date.now() / 1000), "canonical_response_scope_changed", 403);
      insist(await recovered(responseDomain, payload, signed.signature) === config.publisher,
        "canonical_response_signer_changed", 403);
      return box.fetch(request);
    }
  } else if (upload) return empty(400);

  // As on direct transport the canonical client verifies the publisher
  // receipt against the complete JSON or audio before using any result.
  const bytes = await readCanonicalBytes(request, 1024 * 1024, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
  if (!bytes.length) return empty(400);
  return empty(await box.offer(id, generation, 0, { status, mime, receipt, bytes, last: true }));
}

// Untrusted lookup only. Keep the verifier responsible for all proof checks.
function challengeHint(headers: Headers) {
  const value = headers.get(proofHeader);
  if (!value || value.length > 512) return null;
  try {
    const hint = object(JSON.parse(value));
    return { nonce: bytes32(hint.nonce), expiresAt: integer(hint.expiresAt, 1, Number.MAX_SAFE_INTEGER) };
  } catch { return null; }
}

export async function collectorFetch(request: Request, namespace: DurableObjectNamespace<Mailbox>,
  selected: ReadonlyMap<string, CollectorSelection>, current: (id: string) => Promise<CommunityConfig>) {
  try {
    const url = new URL(request.url);
    const match = /^\/v1\/collector\/(0x[0-9a-f]{64})(\/challenge)?(\/(?:collect|open|cancel\/0x[0-9a-f]{64}|(?:answer|upload)\/0x[0-9a-f]{64}\/[1-9][0-9]{0,15}))$/.exec(url.pathname);
    if (request.method !== "POST" || url.search || !match) return empty(404);
    const [, communityId, challenge, path] = match;
    const selection = selected.get(communityId);
    if (!selection || url.origin !== selection.serviceOrigin) return empty(403);
    const key = hashJson(selection), target = hashJson({ key, path });
    const [, verb, id, version] = path.split("/");
    const box = namespace.getByName(key);
    if (challenge) {
      const issued = await box.challenge(target, verb);
      return issued ? Response.json(issued, { headers: { "cache-control": "no-store" } }) : empty(429);
    }
    const hint = challengeHint(request.headers);
    const refuseProof = (step: "beginProof" | "verify" | "consume", status = 403) => {
      if (verb === "open") {
        try {
          console.error(JSON.stringify({ verb, step, leadMs: hint ? hint.expiresAt - Date.now() - 10_000 : null }));
        } catch { /* Diagnostics must not change the refusal. */ }
      }
      return empty(status);
    };
    if (!hint || !await box.beginProof(target, hint.nonce, hint.expiresAt)) return refuseProof("beginProof");
    const proof = await verifyCollectorProof(selection, path, request.headers);
    if (!proof || proof.nonce !== hint.nonce || proof.expiresAt !== hint.expiresAt) return refuseProof("verify");
    const admitted = await box.consume(target, proof.nonce, proof.expiresAt);
    if (!admitted) return refuseProof("consume", admitted === null ? 429 : 403);
    let config: CommunityConfig;
    try {
      if (path === "/collect" && request.headers.get("prefer") === "wait=5") {
        // Leave time for transit and a fresh pinned read, including its
        // admission checks, within both ten-second deadlines.
        const until = Math.min(Date.now() + 5_000, proof.expiresAt - 3_000);
        const stop = () => { void box.stopWaiting(proof.nonce).catch(() => {}); };
        request.signal.throwIfAborted();
        request.signal.addEventListener("abort", stop, { once: true });
        try {
          const ready = await box.waitForWork(proof.nonce, until);
          if (ready === null) return empty(429);
          if (!ready) return empty(proof.expiresAt <= Date.now() ? 408 : 204);
        } finally {
          request.signal.removeEventListener("abort", stop);
        }
      }
      request.signal.throwIfAborted();
      config = await current(communityId);
      checkCollector(selection, config);
    } finally {
      await box.releaseAdmission(proof.nonce);
    }
    // Only a consumed, authenticated poll can time out here. Invalid
    // proofs, configuration changes and unrelated conflicts remain fatal.
    if (proof.expiresAt <= Date.now()) return empty(path === "/collect" ? 408 : 403);
    if (verb === "open" && id === undefined) return await open(request, config, box);
    if (verb === "collect" && id === undefined) {
      request.signal.throwIfAborted();
      const claim = await box.collect(proof.expiresAt);
      if (!claim) return empty(proof.expiresAt <= Date.now() ? 408 : 204);
      const wire = await authorizeCanonicalRequest(JSON.parse(claim.wire), config);
      // A different generation may have won during verification. Return
      // no work and require a fresh poll with a new proof and registry read.
      const live = await box.claimed(hashJson(wire), claim.generation);
      request.signal.throwIfAborted();
      if (!live || Date.now() >= Math.min(proof.expiresAt, claim.leaseUntil)) return empty(408);
      return Response.json({ wire, generation: claim.generation, leaseUntil: claim.leaseUntil }, { headers: { "cache-control": "no-store" } });
    }
    if (verb === "cancel" && version === undefined) {
      await box.cancel(id);
      return empty(204);
    }
    if (!Number.isSafeInteger(Number(version))) return empty(404);
    return await answer(request, config, box, id, Number(version), verb === "upload");
  } catch (error) {
    if (error instanceof CommunityError) return empty(error.code === "canonical_response_too_large" ? 413 : error.status);
    if (error instanceof SyntaxError) return empty(400);
    return empty(503);
  }
}
