import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { HttpRequestError, type PublicClient } from "viem";
import { readBoundedRpcText } from "../packages/community/chain-batch-limits.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";

// Only the site can bind a fresh configuration read to a collector claim.
export type CollectorCheck = (() => void) & { readonly signal?: AbortSignal };
export interface CollectorPorts extends CatalogPublicationPorts {
  enter?<T>(work: () => Promise<T>): Promise<T>;
  currentConfiguration(check?: CollectorCheck): Promise<CommunityConfig>;
  /** Signed requests already dispatched, each until it expires. Kept by the
   * application, so that a later session never dispatches one again. */
  dispatched?: Map<string, number>;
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
  return guardedResponse(response, check);
}

function guardedResponse(response: Response, check: CollectorCheck,
  finish?: (cleanup?: Promise<void>) => void, signal?: AbortSignal | null) {
  function active() {
    check();
    signal?.throwIfAborted();
  }
  const body = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    active();
    if (!body) {
      finish?.();
      return response;
    }
    reader = body.getReader();
  } catch (error) {
    const cleanup = body?.cancel().catch(() => {});
    finish?.(cleanup);
    throw error;
  }
  let ended = false;
  function cancel() {
    if (ended) return;
    ended = true;
    signal?.removeEventListener("abort", cancel);
    const cleanup = reader.cancel().catch(() => {});
    finish?.(cleanup);
  }
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          active();
          const part = await reader.read();
          active();
          if (ended) return;
          if (!part.done) return controller.enqueue(part.value);
          controller.close();
          ended = true;
          signal?.removeEventListener("abort", cancel);
          finish?.();
        } catch (error) {
          cancel();
          throw error;
        }
      },
      cancel,
    }, { highWaterMark: 0 }), response);
  } catch (error) {
    cancel();
    throw error;
  }
}

export function collectorFetch(check: CollectorCheck, send: typeof fetch = (input, init) => fetch(input, init),
  enter?: CollectorPorts["enter"]): typeof fetch {
  return async (input, init) => {
    check();
    const signal = input instanceof Request ? input.signal : init?.signal;
    const options = check.signal ? { ...init, signal: signal
      ? AbortSignal.any([check.signal, signal]) : check.signal } : init;
    if (!enter) return collectorResponse(await send(input, options), check);
    // One entry per actual attempt. Deliver headers independently, retaining
    // the first upstream cancel even when the claim has already been lost.
    const headers = Promise.withResolvers<Response>();
    void enter(async () => {
      check();
      const response = await send(input, options);
      const done = Promise.withResolvers<void>();
      try { headers.resolve(guardedResponse(response, check, done.resolve, options?.signal ?? signal)); }
      catch (error) { headers.reject(error); }
      await done.promise;
    }).catch(headers.reject);
    return headers.promise;
  };
}

// Read error details under the same guard and byte limit as the batch
// reader. The Directory needs the provider's range and result limits.
export function collectorRpcFetch(check: CollectorCheck, send?: typeof fetch,
  enter?: CollectorPorts["enter"], purpose: "directory" | "proof" = "directory"): typeof fetch {
  const guarded = collectorFetch(check, send, enter);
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
    // Leave all other proof responses to the existing batch transport.
    if (purpose === "proof") return response;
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
        const object = await target.get(...args);
        if (!object) return object;
        const wrapped = guarded(object, check);
        let cleanup: Promise<void> | undefined;
        return new Proxy(wrapped, { get(handle, key) {
          if (key !== "arrayBuffer" || typeof object.arrayBuffer !== "function") return Reflect.get(handle, key);
          // The claim can end during get or before the caller starts its read.
          // Keep disposal inside the original dispatch, even on cancel failure.
          return async () => {
            try { check(); }
            catch (error) {
              cleanup ??= object.body.cancel().catch(() => {});
              await cleanup;
              throw error;
            }
            return object.arrayBuffer();
          };
        } });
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
