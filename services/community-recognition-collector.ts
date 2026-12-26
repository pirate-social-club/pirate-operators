import { canonical, hashJson, insist, integer, object } from "../packages/community/common.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import { authorizeCanonicalRequest, canonicalPath, readCanonicalBytes } from "../packages/recognition/canonical-protocol.ts";
import { checkCollector, collectorPost, receiptHeader, type CollectorSelection, type CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorFrames, collectorRelay } from "../packages/recognition/collector-stream.ts";
import { communityCanonicalFetch } from "./community-canonical.ts";

// Supervised separately from publication leases. No startup registration.
// Three collectors leave a reader available even with both audio slots busy.
export async function runRecognitionCollector(ports: CatalogPublicationPorts, selection: CollectorSelection,
  send: CollectorSend, stop: AbortSignal) {
  const group = new AbortController();
  const signal = AbortSignal.any([stop, group.signal]);
  const current = async () => {
    const config = await ports.currentConfiguration();
    checkCollector(selection, config);
    insist(ports.publisher.address.toLowerCase() === config.publisher, "collector_publisher_changed", 403);
    return config;
  };
  async function loop() {
    while (!signal.aborted) {
      const config = await current();
      const poll = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const response = await collectorPost(selection, ports.publisher, send, "/collect", { signal: poll });
      if (response.status === 204) {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      insist(response.status === 200, "collector_unavailable", 503);
      const bytes = await readCanonicalBytes(response, 64 * 1024 + 128, poll);
      const claim = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      const generation = integer(claim.generation, 1, Number.MAX_SAFE_INTEGER);
      const wire = await authorizeCanonicalRequest(claim.wire, config);
      insist(wire.payload.signer === selection.signer, "collector_wrong_role", 403);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0,
        Math.min(30_000, wire.payload.expiresAt * 1000 - Date.now())))]);
      deadline.throwIfAborted();
      // Dispatch locally to the same handler as the mounted catalog route.
      // No caller-provided URL, headers, cookies or redirects cross this hop.
      const reply = await communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire), signal: deadline,
      }), ports);
      await current();
      deadline.throwIfAborted();
      const audio = wire.payload.action === "audio" && reply.ok;
      const path = "/" + (audio ? "upload" : "answer") + "/" + hashJson(wire) + "/" + generation;
      const upload = {
        signal: deadline, duplex: "half",
        headers: { [receiptHeader]: reply.headers.get(receiptHeader)!, "content-type": reply.headers.get("content-type")!,
          "x-answer-status": String(reply.status) },
        body: collectorRelay().stream(collectorFrames(reply.body!), audio, deadline, () => {}),
      };
      const result = await collectorPost(selection, ports.publisher, send, path, upload);
      await result.body?.cancel();
      // A waiter can leave or another generation can win while we answer.
      insist(result.status === 409 || result.status === (audio ? 200 : 204), "collector_answer_failed", 503);
    }
  }
  const loops = [loop(), loop(), loop()];
  try { await Promise.all(loops); }
  catch (error) { if (!stop.aborted) throw error; }
  finally { group.abort(); await Promise.allSettled(loops); }
}
