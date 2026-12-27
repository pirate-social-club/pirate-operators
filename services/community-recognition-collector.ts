import { CallExecutionError, ContractFunctionExecutionError, HttpRequestError, TimeoutError } from "viem";
import { canonical, CommunityError, hashJson, insist, integer, object } from "../packages/community/common.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import { authorizeCanonicalRequest, canonicalPath, readCanonicalBytes } from "../packages/recognition/canonical-protocol.ts";
import { checkCollector, collectorPost, receiptHeader, type CollectorSelection, type CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorFrames, collectorRelay } from "../packages/recognition/collector-stream.ts";
import { collectorOperations, collectorResponse } from "./collector-operations.ts";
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

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

// Configuration reads and injected transports may outlive their caller.
// Observe late failures and release any body that arrives after cancellation.
async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([stopped.promise, start().then(value => {
      if (signal.aborted && value instanceof Response) discard(value);
      signal.throwIfAborted();
      return value;
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function temporaryConfigurationRead(error: unknown) {
  if (error instanceof CommunityError) return [408, 429, 502, 504].includes(error.status) ||
    error.status === 503 && error.code === "community_authority_unavailable";
  if (error instanceof TypeError || error instanceof DOMException && error.name === "TimeoutError") return true;

  // readContract wraps the call, which can itself wrap the transport.
  // Stop at the HTTP result. A deeper cause cannot override a refusal.
  if (error instanceof ContractFunctionExecutionError) error = error.cause;
  if (error instanceof CallExecutionError) error = error.cause;
  if (error instanceof TimeoutError) return true;
  if (!(error instanceof HttpRequestError)) return false;
  if (error.status !== undefined) return [408, 429, 500, 502, 503, 504].includes(error.status);
  if (error.headers !== undefined || !(error.cause instanceof TypeError)) return false;
  // Fetch can report a bare disconnect or preserve the socket failure.
  const socket = error.cause.cause;
  return socket === undefined || (socket instanceof Error && "code" in socket &&
    (socket.code === "ECONNRESET" || socket.code === "UND_ERR_SOCKET"));
}

// Supervised separately from publication leases. No startup registration.
// Three collectors leave a reader available even with both audio slots busy.
export async function runRecognitionCollector(ports: CatalogPublicationPorts, selection: CollectorSelection,
  send: CollectorSend, stop: AbortSignal) {
  const group = new AbortController();
  const signal = AbortSignal.any([stop, group.signal]);
  const shutdown = Object.assign(() => signal.throwIfAborted(), { signal });
  const current = async (beforeDispatch = false, check = shutdown) => {
    let config;
    try {
      check();
      config = await interruptible(check.signal, () => ports.currentConfiguration(check));
      check();
    } catch (error) {
      if (beforeDispatch && !signal.aborted && temporaryConfigurationRead(error)) return;
      throw error;
    }
    checkCollector(selection, config);
    insist(ports.publisher.address.toLowerCase() === config.publisher, "collector_publisher_changed", 403);
    return config;
  };
  async function refresh(backoff = 200) {
    while (!(await current(true))) {
      await delay(backoff, signal);
      backoff = Math.min(3_200, backoff * 2);
    }
  }
  // Retry only the poll. A partial claim is left to lease recovery. Never
  // repeat an answer or a local effect on the strength of a transport error.
  async function poll() {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    try {
      const response = await interruptible(deadline, () => collectorPost(selection, ports.publisher, send, "/collect", {
        signal: deadline, headers: { prefer: "wait=5" },
      }));
      if (response.status === 204) return null;
      if (response.status !== 200) discard(response);
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) return undefined;
      insist(response.status === 200, "collector_unavailable", response.status);
      // A rejected body can still be waiting for its stream to cancel.
      const bytes = await interruptible(deadline, () => readCanonicalBytes(response, 64 * 1024 + 128, deadline));
      return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch (error) {
      if (signal.aborted || deadline.aborted || error instanceof TypeError) return undefined;
      throw error;
    }
  }
  // One question can return to another loop while the first is answering.
  // Remember dispatches through signed expiry, including ambiguous replies.
  const dispatched = new Map<string, number>();
  async function loop() {
    let backoff = 0;
    while (!signal.aborted) {
      if (backoff) {
        await delay(backoff, signal);
        await refresh(Math.min(3_200, backoff * 2));
      }
      const claim = await poll();
      if (signal.aborted) return;
      if (claim === null) {
        backoff = 0;
        await delay(200, signal);
        continue;
      }
      // Every abandoned attempt returns through backoff and a fresh read.
      backoff = backoff ? Math.min(3_200, backoff * 2) : 200;
      if (!claim) continue;
      const generation = integer(claim.generation, 1, Number.MAX_SAFE_INTEGER);
      const leaseUntil = integer(claim.leaseUntil, 1, Number.MAX_SAFE_INTEGER);
      if (leaseUntil <= Date.now()) continue;
      // Start the short clock before the first claimed Directory read. The
      // timer interrupts stalled work. The absolute check covers a continuation
      // that runs before the timer can fire, including a nonfinal body chunk.
      const lost = new CommunityError("collector_lease_elapsed", 409);
      const lease = new AbortController();
      const claimed = AbortSignal.any([signal, lease.signal]);
      let until = leaseUntil;
      const expire = () => lease.abort(lost);
      let timer = setTimeout(expire, Math.min(2_147_483_647, until - Date.now()));
      const check = Object.assign((): void => {
        if (Date.now() >= until) expire();
        check.signal.throwIfAborted();
      }, { signal: claimed });
      let reply: Response | undefined;
      let body: ReadableStream<Uint8Array> | undefined;
      try {
        const config = await current(true, check);
        if (!config) continue;
        check();
        const wire = await authorizeCanonicalRequest(claim.wire, config);
        check();
        insist(wire.payload.signer === selection.signer, "collector_wrong_role", 403);
        const expiry = wire.payload.expiresAt * 1000;
        if (expiry < until) {
          until = expiry;
          clearTimeout(timer);
          timer = setTimeout(expire, until - Date.now());
        }
        // Only a temporary failure before dispatch may abandon the claim.
        const opening = await current(true, check);
        if (!opening) continue;
        check();
        const id = hashJson(wire), now = Date.now();
        for (const [key, signedUntil] of dispatched) if (signedUntil <= now) dispatched.delete(key);
        if (dispatched.has(id) || now >= until) continue;
        backoff = 0;
        dispatched.set(id, expiry);
        const deadline = AbortSignal.any([claimed, AbortSignal.timeout(Math.min(30_000, expiry - now))]);
        check.signal = deadline;
        const local = collectorOperations(ports, check);
        check();
        reply = await interruptible(deadline, () => communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
          method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire), signal: deadline,
        }), local, "managed", opening));
        check();
        await current(false, check);
        check();
        const audio = wire.payload.action === "audio" && reply.ok;
        const path = "/" + (audio ? "upload" : "answer") + "/" + id + "/" + generation;
        body = collectorRelay().stream(collectorFrames(reply.body!), audio, deadline, () => {});
        const upload = {
          signal: deadline, duplex: "half", body,
          headers: { [receiptHeader]: reply.headers.get(receiptHeader)!, "content-type": reply.headers.get("content-type")!,
            "x-answer-status": String(reply.status) },
        };
        const result = await interruptible(deadline, () => collectorPost(selection, local.publisher, async request => {
          check();
          if (!request.body) return collectorResponse(await send(request), check);
          // The challenge and its proof are complete. The mailbox now checks
          // admission and renews on progress. Keep shutdown and signed expiry.
          clearTimeout(timer);
          return send(request);
        }, path, upload));
        discard(result);
        // A waiter can leave or another generation can win while we answer.
        insist(result.status === 409 || result.status === (audio ? 200 : 204), "collector_answer_failed", 503);
      } catch (error) {
        if (error !== lost) throw error;
        backoff ||= 200;
      } finally {
        clearTimeout(timer);
        if (body) void body.cancel().catch(() => {});
        else if (reply) discard(reply);
      }
    }
  }
  const loops: Promise<void>[] = [];
  try {
    await refresh();
    loops.push(loop(), loop(), loop());
    await Promise.all(loops);
  } catch (error) { if (!stop.aborted) throw error; }
  finally { group.abort(); await Promise.allSettled(loops); }
}
