import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";

type Handle = Record<string, (...args: unknown[]) => unknown>;

// Miniflare's Node stub stops the whole process with Atomics.wait for every new
// session, statement and binding, and for every look at a stub through a Proxy.
// workerd makes these handles without leaving the isolate. Offer plain objects
// and reuse a handle made with the same arguments, so that only the query waits.
// Each query still runs again on the same database.
export function keptD1Handles(db: D1Database): D1Database {
  const native = new WeakMap<object, D1PreparedStatement>();
  function keep(stub: Handle, calls: string[], makes: Record<string, (stub: Handle) => Handle>): Handle {
    const made = new Map<string, Handle>();
    const kept: Handle = { batch: statements => stub.batch!((statements as object[]).map(s => native.get(s) ?? s)) };
    for (const name of calls) kept[name] = (...args) => stub[name]!(...args);
    for (const [name, wrap] of Object.entries(makes)) kept[name] = (...args) => {
      const plain = args.every(value => value === null || Number.isFinite(value) || ["string", "boolean"].includes(typeof value));
      const id = JSON.stringify([name, ...plain ? args : []]), known = plain && made.get(id);
      if (known) return known;
      const handle = wrap(stub[name]!(...args) as Handle);
      if (plain) made.set(id, handle);
      return handle;
    };
    return kept;
  }
  function statement(stub: Handle): Handle {
    const kept = keep(stub, ["first", "run", "all", "raw"], { bind: statement });
    native.set(kept, stub as unknown as D1PreparedStatement);
    return kept;
  }
  const session = (stub: Handle) => keep(stub, ["getBookmark"], { prepare: statement });
  return keep(db as unknown as Handle, ["exec"], { prepare: statement, withSession: session }) as unknown as D1Database;
}
