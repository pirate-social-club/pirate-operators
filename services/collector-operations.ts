import type { PublicClient } from "viem";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";

// Guard calls, not just property access. A caller may have saved a method,
// a bound statement or an object body before its last await.
function guarded<T extends object>(target: T, check: () => void): T {
  return new Proxy(target, { get(object, key) {
    const method = Reflect.get(object, key, object);
    if (typeof method !== "function") return method;
    return (...args: unknown[]) => {
      check();
      return Reflect.apply(method, object, args);
    };
  } });
}

export function collectorClient(client: PublicClient, check: () => void): PublicClient {
  // A transport failure can wrap the claim error. Recover the claim's
  // original reason before the owner verifier translates provider errors.
  return new Proxy(client, { get(object, key) {
    const method = Reflect.get(object, key, object);
    if (typeof method !== "function") return method;
    return async (...args: unknown[]) => {
      check();
      try { return await Reflect.apply(method, object, args); }
      catch (error) { check(); throw error; }
    };
  } });
}

function collectorDatabase(db: D1Database, check: () => void) {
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

export function collectorOperations(ports: CatalogPublicationPorts, check: () => void): CatalogPublicationPorts {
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
    currentConfiguration() { check(); return ports.currentConfiguration(); },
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
