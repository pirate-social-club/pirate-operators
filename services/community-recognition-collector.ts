import { canonical, hashJson, insist, integer, object } from "../packages/community/common.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import { authorizeCanonicalRequest, canonicalPath, readCanonicalBytes } from "../packages/recognition/canonical-protocol.ts";
import { checkCollector, collectorPost, receiptHeader, type CollectorSelection, type CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorFrames, collectorRelay } from "../packages/recognition/collector-stream.ts";
import { communityCanonicalFetch } from "./community-canonical.ts";

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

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
  // Retry only the poll. A partial claim is left to lease recovery. Never
  // repeat an answer or a local effect on the strength of a transport error.
  async function poll() {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    try {
      const response = await collectorPost(selection, ports.publisher, send, "/collect", {
        signal: deadline, headers: { prefer: "wait=5" },
      });
      if (response.status === 204) return null;
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        return undefined;
      }
      insist(response.status === 200, "collector_unavailable", response.status);
      const bytes = await readCanonicalBytes(response, 64 * 1024 + 128, deadline);
      return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch (error) {
      if (signal.aborted || deadline.aborted || error instanceof TypeError) return undefined;
      throw error;
    }
  }
  async function loop() {
    let backoff = 200;
    while (!signal.aborted) {
      const claim = await poll();
      if (signal.aborted) return;
      if (claim === undefined) {
        await delay(backoff, signal);
        backoff = Math.min(3_200, backoff * 2);
        if (!signal.aborted) await current();
        continue;
      }
      backoff = 200;
      if (!claim) {
        await delay(200, signal);
        continue;
      }
      const config = await current();
      const generation = integer(claim.generation, 1, Number.MAX_SAFE_INTEGER);
      const wire = await authorizeCanonicalRequest(claim.wire, config);
      signal.throwIfAborted();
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
  if (signal.aborted) return;
  await current();
  const loops = [loop(), loop(), loop()];
  try { await Promise.all(loops); }
  catch (error) { if (!stop.aborted) throw error; }
  finally { group.abort(); await Promise.allSettled(loops); }
}
