import { CallExecutionError, ContractFunctionExecutionError, HttpRequestError, RpcError, RpcRequestError, TimeoutError } from "viem";
import { canonical, CommunityError, hashJson, insist, integer, object } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { authorizeCanonicalRequest, canonicalPath, readCanonicalBytes } from "../packages/recognition/canonical-protocol.ts";
import { checkCollector, collectorPost, receiptHeader, type CollectorSelection, type CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorFrames, collectorRelay } from "../packages/recognition/collector-stream.ts";
import { collectorOperations, collectorResponse, openingCheck, type CollectorPorts } from "./collector-operations.ts";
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

// Only the loop's wait is interruptible. Keep the original entry through
// disposal even if the response arrives after the loop has already left.
function enteredDispatch(ports: CollectorPorts, signal: AbortSignal, start: () => Promise<Response>) {
  const headers = Promise.withResolvers<{ response: Response }>();
  const finished = Promise.withResolvers<ReadableStream<Uint8Array> | undefined>();
  const stopped = Promise.withResolvers<void>();
  const reply = interruptible(signal, () => {
    void ports.enter!(async () => {
      signal.throwIfAborted();
      const response = await start();
      // Keep the raw response out of interruptible's fire-and-forget discard.
      headers.resolve({ response });
      const relay = await finished.promise;
      if (!relay) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      // A sender may still hold the relay lock. Its abort listener or the
      // consumer will stop the original reader even if this cancel rejects.
      await relay.cancel().catch(() => {});
      await stopped.promise;
    }).catch(headers.reject);
    return headers.promise;
  });
  return { reply, finish: finished.resolve, settled: stopped.resolve };
}

// workerd reports a dropped fetch as a plain Error. A response, nested
// failure or similarly worded exception is not evidence of a disconnect.
export function workerdConnectionLost(error: unknown) {
  return error instanceof Error && Object.getPrototypeOf(error) === Error.prototype &&
    error.name === "Error" && error.message === "Network connection lost." &&
    error.cause === undefined && !("status" in error) && !("headers" in error);
}

function transportLost(error: unknown) {
  if (workerdConnectionLost(error)) return true;
  if (error instanceof DOMException) return error.name === "TimeoutError" &&
    !("status" in error) && !("headers" in error) && error.cause === undefined;
  if (!(error instanceof TypeError) || "status" in error || "headers" in error) return false;
  const socket = error.cause;
  if (socket === undefined) return error.message === "fetch failed";
  return socket instanceof Error && "code" in socket &&
    (socket.code === "ECONNRESET" || socket.code === "UND_ERR_SOCKET");
}

function transportFailure(error: unknown) {
  if (error instanceof ContractFunctionExecutionError) error = error.cause;
  if (error instanceof CallExecutionError) error = error.cause;
  if (error instanceof RpcError && error.cause instanceof RpcRequestError) return error.cause;
  return error;
}

function temporaryConfigurationRead(error: unknown, opening = false) {
  if (error instanceof CommunityError) return [408, 429, 502, 504].includes(error.status) ||
    error.status === 503 && error.code === "community_authority_unavailable";
  // Only the standalone startup adapter admits bare transport TypeErrors.
  if (opening && error instanceof TypeError && error.cause === undefined &&
      !("status" in error) && !("headers" in error)) return true;
  if (transportLost(error)) return true;

  // Stop at the HTTP result. A deeper cause cannot override a refusal.
  error = transportFailure(error);
  if (error instanceof TimeoutError) return true;
  if (error instanceof HttpRequestError || error instanceof RpcRequestError) {
    if (error.status !== undefined) return [408, 429, 500, 502, 503, 504].includes(error.status);
  }
  return error instanceof HttpRequestError && error.headers === undefined && transportLost(error.cause);
}

// A sibling RPC's refusal takes priority over a disconnect on every fresh
// read, including recovery and the reads under a claim's absolute deadline.
async function readConfiguration(ports: CollectorPorts, signal: AbortSignal, guard?: () => void) {
  let refusal: unknown;
  const observed = openingCheck(signal, error => {
    const failure = transportFailure(error);
    if ((failure instanceof HttpRequestError || failure instanceof RpcRequestError) &&
        failure.status !== undefined && [401, 402, 403].includes(failure.status)) refusal ??= error;
  });
  const check = guard ? Object.assign(() => { guard(); observed(); }, { signal: observed.signal }) : observed;
  try {
    return await interruptible(signal, () => ports.currentConfiguration(check));
  } finally {
    if (!signal.aborted && refusal) throw refusal;
  }
}

export async function readCollectorOpening(ports: CollectorPorts, signal: AbortSignal, pollBackoff?: number) {
  let backoff = pollBackoff ?? 200;
  for (;;) {
    try {
      return await readConfiguration(ports, signal);
    } catch (error) {
      if (signal.aborted || !temporaryConfigurationRead(error, pollBackoff === undefined)) throw error;
    }
    await delay(backoff, signal);
    backoff = Math.min(3_200, backoff * 2);
  }
}

function temporaryStatus(status: number) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

// Supervised separately from publication leases. No startup registration.
// Three collectors leave a reader available even with both audio slots busy.
export async function runRecognitionCollector(ports: CollectorPorts, selection: CollectorSelection,
  send: CollectorSend, stop: AbortSignal) {
  const group = new AbortController();
  const signal = AbortSignal.any([stop, group.signal]);
  function verified(config: CommunityConfig) {
    checkCollector(selection, config);
    insist(ports.publisher.address.toLowerCase() === config.publisher, "collector_publisher_changed", 403);
    return config;
  }
  const current = async (beforeDispatch: boolean, check: (() => void) & { signal: AbortSignal }) => {
    let config;
    try {
      check();
      config = await readConfiguration(ports, check.signal, check);
      check();
    } catch (error) {
      if (beforeDispatch && !signal.aborted && temporaryConfigurationRead(error)) return;
      throw error;
    }
    return verified(config);
  };
  async function refresh(backoff?: number) {
    const config = await readCollectorOpening(ports, signal, backoff);
    signal.throwIfAborted();
    verified(config);
  }
  // Retry only the poll. A partial claim is left to lease recovery. Never
  // repeat an answer or a local effect on the strength of a transport error.
  async function poll() {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    let bytes: Uint8Array<ArrayBuffer>;
    let failedSend: unknown;
    try {
      const response = await interruptible(deadline, () => collectorPost(selection, ports.publisher, async request => {
        try { return await send(request); }
        catch (error) { failedSend = error; throw error; }
      }, "/collect", { signal: deadline, headers: { prefer: "wait=5" } }));
      if (response.status === 204) return null;
      if (response.status !== 200) discard(response);
      if (temporaryStatus(response.status)) return;
      insist(response.status === 200, "collector_unavailable", response.status);
      bytes = await interruptible(deadline, () => readCanonicalBytes(response, 64 * 1024 + 128, deadline));
    } catch (error) {
      if (signal.aborted || (deadline.aborted && error === deadline.reason) || transportLost(error)) return;
      // Only the injected sender may report a bare transport TypeError.
      if (error === failedSend && error instanceof TypeError && error.cause === undefined &&
          !("status" in error) && !("headers" in error)) return;
      throw error;
    }
    return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  }
  // One question can return to another loop while the first is answering.
  // Remember dispatches through signed expiry, including ambiguous replies.
  const dispatched = ports.dispatched ?? new Map<string, number>();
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
      let dispatch: ReturnType<typeof enteredDispatch> | undefined;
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
        const start = () => communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
          method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire), signal: deadline,
        }), local, "managed", opening);
        if (ports.enter) {
          dispatch = enteredDispatch(ports, deadline, start);
          reply = (await dispatch.reply).response;
        } else reply = await interruptible(deadline, start);
        check();
        await current(false, check);
        check();
        const audio = wire.payload.action === "audio" && reply.ok;
        const path = "/" + (audio ? "upload" : "answer") + "/" + id + "/" + generation;
        body = collectorRelay().stream(collectorFrames(reply.body!, dispatch?.settled), audio, deadline, () => {});
        const upload = {
          signal: deadline, duplex: "half", body,
          headers: { [receiptHeader]: reply.headers.get(receiptHeader)!, "content-type": reply.headers.get("content-type")!,
            "x-answer-status": String(reply.status) },
        };
        // Only the delivery can be ambiguous here. The operation has already
        // run. Keep its ID through expiry and never retry the answer or body.
        let sent = false;
        const result = await interruptible(deadline, () => collectorPost(selection, local.publisher, async request => {
          check();
          if (!request.body) return collectorResponse(await send(request), check);
          // The mailbox now renews on progress. Keep shutdown and signed expiry.
          clearTimeout(timer);
          sent = true;
          return send(request);
        }, path, upload)).catch(error => {
          if (!claimed.aborted && (transportLost(error) || (deadline.aborted && error === deadline.reason))) return;
          throw error;
        });
        if (result) discard(result);
        if (!result || temporaryStatus(result.status)) {
          // Stop the relay even if the sender still holds its reader.
          lease.abort(lost);
          backoff = 200;
          continue;
        }
        // A 409 on the signed delivery can mean another generation won.
        insist(sent && (result.status === 409 || result.status === (audio ? 200 : 204)),
          "collector_answer_failed", result.status >= 400 ? result.status : 503);
      } catch (error) {
        if (error !== lost) throw error;
        backoff ||= 200;
      } finally {
        clearTimeout(timer);
        if (dispatch) dispatch.finish(body);
        else if (body) void body.cancel().catch(() => {});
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
