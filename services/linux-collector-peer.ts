import { collectorEnded } from "./linux-collector-start.ts";

interface Session {
  signal: AbortSignal;
  check(): void;
  // Enter before starting a call. Include its entire lifetime, even when
  // the supervisor can abandon its wait for a result.
  enter<T>(call: () => Promise<T>): Promise<T>;
}

/** Supplied locally for a verified serving boot only. Never deserialize
 * this from the opening request. Loss must also interrupt idle confirmation. */
export type CollectorAdmission = (bootId: string, signal: AbortSignal) => Promise<{
  bootId: string;
  expiresAt: number;
  lost: AbortSignal;
  // Only site peers compare a larger frame, against an independent local decision.
  expectedStart?: string;
  beforeEnter?(): Promise<void>;
  check(): void;
  run(session: Session): Promise<void>;
}>;

const mime = "application/x-ndjson";
// Only a code of our own. Any other text could hold an address or a key.
function endReason(error: unknown) {
  const { code, status, message } = error as { code?: unknown; status?: unknown; message?: unknown };
  const reason = typeof code === "string" ? code + (Number.isSafeInteger(status) ? "_" + status : "") : message;
  return typeof reason === "string" && /^[a-z0-9_]{1,80}$/.test(reason) ? reason : "unrecognized_error";
}
/** Work went on elsewhere and its end was not confirmed. No receipt may follow. */
export class CollectorUnproven extends Error {}
/** The work ended by itself, before anybody stopped it. A stop can cross this
 * end: a refusal drops the other calls, and the service answers a dropped call
 * with a stop. The reason is still the true one, so it is reported all the same. */
export class CollectorEndedItself extends Error {}
const stopLine = /^\{"action":"stop","stopId":"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"\}\n$/;

// Two short, exact ASCII records. Fence on the first byte after start,
// even if the rest of stop or its required EOF never arrives.
function channel(request: Request, stop: () => void, site: boolean) {
  const reader = request.body!.getReader();
  const disconnected = Promise.withResolvers<void>();
  let bytes = "", dropped = false, stopping = false;
  const drop = () => {
    if (dropped) return;
    dropped = true;
    disconnected.resolve();
    stop();
    void reader.cancel().catch(() => {});
  };
  request.signal.addEventListener("abort", drop, { once: true });
  if (request.signal.aborted) drop();

  async function line(last: boolean) {
    for (;;) {
      if (last && bytes.length) {
        stopping = true;
        stop();
      }
      const end = bytes.indexOf("\n");
      if (end >= 0) {
        const record = bytes.slice(0, end + 1);
        bytes = bytes.slice(end + 1);
        return record;
      }
      const part = await reader.read();
      if (part.done || bytes.length + part.value.length > (site && !last ? 4096 + 192 : 192)) throw Error("collector_frame_required");
      bytes += String.fromCharCode(...part.value);
    }
  }

  return {
    drop,
    disconnected: disconnected.promise,
    get dropped() { return dropped; },
    get stopping() { return stopping; },
    start: () => line(false),
    async finish() {
      try {
        const id = stopLine.exec(await line(true))?.[1];
        if (id && !bytes && (await reader.read()).done && !dropped) return id;
      } catch { /* Broken request. No drain receipt. */ }
      drop();
    },
    close() {
      request.signal.removeEventListener("abort", drop);
      drop();
    },
  };
}

async function supervise(admit: CollectorAdmission, bootId: string, lease: AbortController, stopping: () => boolean, opening?: string) {
  const { signal } = lease;
  const grant = await admit(bootId, signal);
  if (signal.aborted) return;
  const { expiresAt, lost } = grant;
  if (grant.expectedStart !== opening || grant.bootId !== bootId || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      !(lost instanceof AbortSignal) || lost.aborted) throw Error("collector_admission_required");

  const revoke = () => lease.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  let failure: unknown;
  let failureBeforeStop = false;
  const record = (error: unknown) => {
    if (!expired && Date.now() < expiresAt && failure === undefined) {
      failure = error;
      failureBeforeStop = !stopping();
    }
    revoke();
  };
  function expire() {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) { expired = true; revoke(); }
    else timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
  }
  function check() {
    if (lost.aborted || Date.now() >= expiresAt) revoke();
    signal.throwIfAborted();
    try { grant.check(); }
    catch (error) { record(error); throw error; }
    if (lost.aborted || Date.now() >= expiresAt) revoke();
    signal.throwIfAborted();
  }
  const pending = new Set<Promise<unknown>>();
  async function enter<T>(call: () => Promise<T>) {
    check();
    const work = grant.beforeEnter ? (async () => {
      try { await grant.beforeEnter!(); }
      catch (error) { record(error); throw error; }
      check();
      return call();
    })() : call();
    pending.add(work);
    try { return await work; }
    finally { pending.delete(work); }
  }

  lost.addEventListener("abort", revoke, { once: true });
  try {
    expire();
    check();
    await grant.run({ signal, check, enter });
    if (opening !== undefined && failure !== undefined) {
      throw failureBeforeStop ? new CollectorEndedItself(endReason(failure)) : failure;
    }
    if (!signal.aborted) throw Error("collector_ended");
  } catch (error) {
    if (error instanceof CollectorUnproven || error instanceof CollectorEndedItself) throw error;
    if (signal.aborted) {
      if (failure !== undefined) throw failureBeforeStop ? new CollectorEndedItself(endReason(failure)) : failure;
      throw error;
    }
    throw new CollectorEndedItself(endReason(error));
  } finally {
    revoke();
    clearTimeout(timer);
    lost.removeEventListener("abort", revoke);
    await Promise.allSettled(pending);
  }
}

/** One per BootAdmission object. This slot protects only this boot. */
export function linuxCollectorPeer(site = false) {
  let owner: { signal: AbortSignal; drained: Promise<void> } | undefined;
  return async (request: Request, bootId: string,
    initialized: () => Promise<{ initialized: boolean; bootId: string } | undefined>,
    admit: CollectorAdmission | undefined, waitUntil: (job: Promise<void>) => void) => {
    const url = new URL(request.url);
    if (!admit || request.method !== "POST" || url.pathname !== "/collector" || url.search)
      return new Response(null, { status: 404 });
    if (!/^[a-f0-9]{64}$/.test(bootId) || !request.body || request.headers.get("content-type") !== mime ||
        request.headers.has("content-encoding")) return new Response(null, { status: 400 });

    const lease = new AbortController();
    const wire = channel(request, () => lease.abort(), site);
    const ready = Promise.withResolvers<Response>();
    let timer = setTimeout(wire.drop, 15_000);
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    function interrupt() {
      // Fail both streams even if supervise is still draining. Only serve releases the slot.
      wire.drop();
      output?.error(Error("collector_interrupted"));
    }
    async function serve(admission: CollectorAdmission) {
      const opening = await wire.start();
      if (site ? opening.length > 4096 : opening !== JSON.stringify({ action: "start", appBootId: bootId }) + "\n")
        return ready.resolve(new Response(null, { status: 400 }));
      const stopped = wire.finish();
      while (owner) {
        if (!owner.signal.aborted) return ready.resolve(new Response(null, { status: 409 }));
        await Promise.race([owner.drained, wire.disconnected]);
        if (wire.dropped) return ready.resolve(new Response(null, { status: 503 }));
      }
      // Acquire before any local read. A waiter cannot reuse its predecessor's grant.
      const drained = Promise.withResolvers<void>();
      owner = { signal: lease.signal, drained: drained.promise };
      try {
        const current = await initialized();
        if (wire.dropped || current?.initialized !== true || current.bootId !== bootId)
          return ready.resolve(new Response(null, { status: 503 }));
        clearTimeout(timer);
        const deadline = () => { timer = setTimeout(interrupt, 10_000); };
        if (lease.signal.aborted) deadline();
        else lease.signal.addEventListener("abort", deadline, { once: true });

        const body = new ReadableStream<Uint8Array>({
          start(controller) { output = controller; },
          cancel: wire.drop,
        });
        ready.resolve(new Response(body, { headers: { "content-type": mime, "x-pirate-boot": bootId } }));
        if (!lease.signal.aborted) {
          const work = supervise(admission, bootId, lease, () => wire.stopping, site ? opening : undefined);
          if (site) {
            // An ordinary refusal ends the work. What counts is that supervise
            // returns only once every entered call has settled.
            let itself = false;
            const reason = await work.then(() => "collector_ended", error => {
              if (error instanceof CollectorUnproven) throw error;
              itself = error instanceof CollectorEndedItself;
              lease.abort();
              return endReason(error);
            });
            if ((itself || !wire.stopping) && !wire.dropped) output!.enqueue(new TextEncoder().encode(collectorEnded(reason)));
          } else await work;
        }
        const stopId = await stopped;
        if (!stopId || wire.dropped) throw Error("collector_stop_required");
        output!.enqueue(new TextEncoder().encode(JSON.stringify({ status: "drained", stopId }) + "\n"));
        output!.close();
      } finally {
        owner = undefined;
        drained.resolve();
      }
    }
    const job = serve(admit).catch(() => {
      ready.resolve(new Response(null, { status: 503 }));
      interrupt();
    }).finally(() => {
      wire.close();
      clearTimeout(timer);
    });
    waitUntil(job);
    return ready.promise;
  };
}
