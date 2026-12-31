import { siteStart, type SitePins } from "../../services/linux-collector-start.ts";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { basename, dirname, isAbsolute, normalize } from "node:path";

interface Boot {
  exchangeId?: string;
  socketPath: string;
  bootId: string;
  generation: number;
  signal: AbortSignal;
  // The installer owns verification. Only a known, unfinished transition
  // is pending. Missing trust, a hold or uncertain evidence must throw.
  admit(signal: AbortSignal): Promise<"pending" | {
    applied: true;
    pins?: SitePins;
    bootId: string;
    generation: number;
    expiresAt: number;
    lost: AbortSignal;
  }>;
}

type Result = "pending" | "cancelled" | "drained";
const mime = "application/x-ndjson";
const openingMs = 15_000;
const drainMs = 10_000;

/** One instance per verified, selected serve boot. Run explicitly after
 * readiness and again after committed receipts. No background reconnect.
 * Only a proven drain frees this slot. Never treat failure as child exit. */
export function web2CollectorLifetime({ socketPath, bootId, generation, signal, admit, exchangeId }: Boot) {
  if ((exchangeId !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(exchangeId)) ||
      !isAbsolute(socketPath) || normalize(socketPath) !== socketPath ||
      basename(socketPath) !== "serve.sock" || !/^boot-[a-zA-Z0-9]{6}$/.test(basename(dirname(socketPath))) ||
      Buffer.byteLength(socketPath) > 107 || !/^[a-f0-9]{64}$/.test(bootId) ||
      !Number.isSafeInteger(generation) || generation < 1) throw Error("web2_collector_boot_required");

  const closed = new AbortController();
  const shutdown = AbortSignal.any([signal, closed.signal]);
  let active: Promise<Result> | undefined;

  async function attempt(): Promise<Result> {
    if (shutdown.aborted) return "cancelled";
    const decision = await admit(shutdown);
    if (shutdown.aborted) return "cancelled";
    if (decision === "pending") return "pending";
    const { lost, expiresAt, pins } = decision;
    if (decision.applied !== true || decision.bootId !== bootId || decision.generation !== generation ||
        !(lost instanceof AbortSignal) || lost.aborted || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now() || ("pins" in decision && !pins)) throw Error("web2_collector_admission_required");
    const opening = pins ? siteStart(bootId, pins)
      : JSON.stringify({ action: "start", appBootId: bootId }) + "\n";
    return exchange(socketPath, bootId, AbortSignal.any([shutdown, lost]), expiresAt, opening, exchangeId);
  }

  return {
    run(): Promise<Result> {
      // Publish the slot before invoking the verifier. Keep a rejected
      // promise latched, including through shutdown and reentrant calls.
      return active ??= Promise.resolve().then(attempt).then(result => {
        active = undefined;
        return result;
      });
    },
    async close() {
      closed.abort();
      await active;
    },
  };
}

// One private POST. The peer returns headers after acquiring the boot slot
// and draining its predecessor. Confirmation may take arbitrarily longer.
// Only stop + request EOF, matching drain + response EOF is a clean end.
function exchange(socketPath: string, bootId: string, signal: AbortSignal, expiresAt: number, opening: string, exchangeId?: string) {
  return new Promise<Result>((resolve, reject) => {
    const call = request({
      method: "POST", path: exchangeId ? "/collector/" + exchangeId : "/collector", socketPath, agent: false,
      headers: { "content-type": mime },
    });
    let sent = false, done = false;
    let expected: Buffer | undefined, offset = 0;
    let timer: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>;
    let deadline = Date.now() + openingMs;

    function finish(result?: Result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      signal.removeEventListener("abort", stop);
      call.destroy();
      if (result) resolve(result);
      else reject(Error("web2_collector_drain_unconfirmed"));
    }
    function fail() { finish(); }
    function stop() {
      if (done || expected) return;
      if (!sent) return finish("cancelled");
      if (Date.now() >= deadline) return fail();
      const stopId = randomUUID();
      expected = Buffer.from(JSON.stringify({ status: "drained", stopId }) + "\n");
      clearTimeout(timer);
      clearTimeout(expiry);
      deadline = Date.now() + drainMs;
      timer = setTimeout(fail, drainMs);
      call.end(JSON.stringify({ action: "stop", stopId }) + "\n");
    }
    function checkExpiry() {
      if (done || expected) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) return stop();
      expiry = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    }

    call.on("error", fail);
    call.once("close", fail);
    call.once("upgrade", (_, socket) => { socket.destroy(); fail(); });
    call.once("response", response => {
      response.on("error", fail);
      response.once("aborted", fail);
      response.once("close", fail);
      if (done || !sent || Date.now() >= deadline || response.statusCode !== 200 ||
          response.headers["content-type"] !== mime || response.headers["x-pirate-boot"] !== bootId ||
          response.headers["content-encoding"] !== undefined) return fail();
      if (!expected) {
        clearTimeout(timer);
        deadline = Infinity;
      }
      response.on("data", (chunk: Buffer) => {
        if (!expected || !chunk.equals(expected.subarray(offset, offset + chunk.length))) return fail();
        offset += chunk.length;
      });
      response.once("end", () => {
        if (!expected || offset !== expected.length || !response.complete || !call.writableFinished ||
            Date.now() >= deadline) return fail();
        finish("drained");
      });
    });
    call.once("socket", socket => {
      socket.once("connect", () => {
        if (done) return;
        if (signal.aborted || Date.now() >= expiresAt) return stop();
        if (Date.now() >= deadline) return fail();
        sent = true;
        call.write(opening);
      });
    });
    timer = setTimeout(fail, openingMs);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    else checkExpiry();
  });
}
