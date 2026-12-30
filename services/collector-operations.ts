import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { HttpRequestError, type PublicClient } from "viem";
import { readBoundedRpcText } from "../packages/community/chain-batch-limits.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";

// Only the site can bind a fresh configuration read to a collector claim.
export type CollectorCheck = (() => void) & { readonly signal?: AbortSignal };
export interface CollectorPorts extends CatalogPublicationPorts {
  currentConfiguration(check?: CollectorCheck): Promise<CommunityConfig>;
}

// Guard calls, not just property access. A caller may have saved a method,
// a bound statement or an object body before its last await.
export function guarded<T extends object>(target: T, check: () => void): T {
  return new Proxy(target, { get(object, key) {
    const method = Reflect.get(object, key, object);
    if (typeof method !== "function") return method;
    return (...args: unknown[]) => {
      check();
      return Reflect.apply(method, object, args);
    };
  } });
}

// Do not pull another chunk (even EOF) across a deadline. A slow upstream
// cancel must not occupy a collector loop or hide the original failure.
export function collectorResponse(response: Response, check: CollectorCheck) {
  try { check(); } catch (error) {
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  if (!response.body) return response;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        check();
        const part = await reader.read();
        check();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch (error) {
        cancel();
        throw error;
      }
    },
    cancel,
  }, { highWaterMark: 0 }), response);
}

export function collectorFetch(check: CollectorCheck, send: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  return async (input, init) => {
    check();
    const signal = input instanceof Request ? input.signal : init?.signal;
    const options = check.signal ? { ...init, signal: signal
      ? AbortSignal.any([check.signal, signal]) : check.signal } : init;
    return collectorResponse(await send(input, options), check);
  };
}

// Read error details under the same guard and byte limit as the batch
// reader. The Directory needs the provider's range and result limits.
export function collectorRpcFetch(check: CollectorCheck, send: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  const guarded = collectorFetch(check, send);
  let unreadableBatch: HttpRequestError | undefined;
  return async (input, init) => {
    if (unreadableBatch) { check(); throw unreadableBatch; }
    const response = await guarded(input, init);
    const { status, statusText } = response;
    if (response.ok || status === 0 || status === 304) return response;
    // Access refusals are decisive at headers. The read transport also
    // needs to be able to retry throttles and outages without a body wait.
    if ([401, 402, 403, 429].includes(status) || status >= 500) {
      void response.body?.cancel().catch(() => {});
      return collectorResponse(new Response("{}", { status, statusText }), check);
    }
    let text: string;
    try {
      text = await readBoundedRpcText(response);
    } catch (cause) {
      check();
      if ([400, 413, 415, 422].includes(status) && String(init?.body).startsWith("[")) {
        // An unreadable form error could be a throttle. An empty replacement
        // would trigger singles. Fail this guard's queue even on inner retries.
        unreadableBatch = new HttpRequestError({ status, headers: response.headers,
          url: input instanceof Request ? input.url : String(input),
          cause: cause instanceof Error ? cause : undefined });
        throw unreadableBatch;
      }
      text = "{}";
    }
    // Let viem parse JSON or plain text. A stale length or JSON content
    // type on a truncated body must not hide the received status.
    return collectorResponse(new Response(text, { status, statusText }), check);
  };
}

// The Directory settles concurrent calls but can surface just one failure.
// The application wraps the check, retaining its signal. Scope observations
// to one opening read, never to the client, lease or subsequent claims.
const openingFailures = new WeakMap<AbortSignal, (error: unknown) => void>();
export function openingCheck(signal: AbortSignal, failed: (error: unknown) => void): CollectorCheck {
  const attempt = AbortSignal.any([signal]);
  openingFailures.set(attempt, failed);
  return Object.assign(() => attempt.throwIfAborted(), { signal: attempt });
}

export function collectorClient(client: PublicClient, check: CollectorCheck): PublicClient {
  // A transport failure can wrap the claim error. Recover the claim's
  // original reason before the owner verifier translates provider errors.
  return new Proxy(client, { get(object, key) {
    const method = Reflect.get(object, key, object);
    if (typeof method !== "function") return method;
    return async (...args: unknown[]) => {
      check();
      try { return await Reflect.apply(method, object, args); }
      catch (error) {
        check();
        if (check.signal) openingFailures.get(check.signal)?.(error);
        throw error;
      }
    };
  } });
}

export function collectorDatabase(db: D1Database, check: () => void) {
  // Native D1 batches require the original statements and receiver.
  const native = new WeakMap<object, D1PreparedStatement>();
  function wrap<T extends D1Database | D1DatabaseSession | D1PreparedStatement>(handle: T): T {
    return new Proxy(handle, { get(target, key) {
      const method = Reflect.get(target, key, target);
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        check();
        if (key === "batch") args[0] = (args[0] as D1PreparedStatement[]).map(s => native.get(s) ?? s);
        const result = method.apply(target, args);
        if (key === "withSession") return wrap(result);
        if (key !== "prepare" && key !== "bind") return result;
        const statement = wrap(result);
        native.set(statement, result);
        return statement;
      };
    } });
  }
  return wrap(db);
}

export function collectorOperations(ports: CollectorPorts, check: CollectorCheck): CatalogPublicationPorts {
  const client = (original: PublicClient) => ports.collectorClient?.(original, check) ?? collectorClient(original, check);
  const posting = ports.posting, verification = ports.ownerVerification;
  const media = guarded(ports.media, check);
  return {
    ...ports,
    db: collectorDatabase(ports.db, check),
    media: new Proxy(media, { get(target, key) {
      if (key !== "get") return Reflect.get(target, key);
      return async (...args: Parameters<R2Bucket["get"]>) => {
        const body = await target.get(...args);
        return body && guarded(body, check);
      };
    } }),
    publisher: guarded(ports.publisher, check),
    posting: { ...posting, client: client(posting.client), db: collectorDatabase(posting.db, check) },
    ownerVerification: verification && { ...verification, client: client(verification.client) },
    currentConfiguration() { check(); return ports.currentConfiguration(check); },
    currentAccount(...args) {
      check();
      return ports.currentAccount(...args);
    },
    ownerAuthorization() { check(); return ports.ownerAuthorization(); },
    transport(request) { check(); return (ports.transport ?? fetch)(request); },
    authorizeRecognition(operation, hash) {
      check();
      // The runtime checks again before reserving. An entered reservation
      // finishes on the original database, including its internal retries.
      return ports.authorizeRecognition(operation, hash, check);
    },
  };
}
