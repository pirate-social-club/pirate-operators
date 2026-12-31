import { collectorNotConnected, collectorReplyLimit, readCollectorEnded, siteStart, type SitePins } from "../../services/linux-collector-start.ts";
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

/** "ended" is a confirmed drain that the application itself began, and why. */
type Result = "pending" | "cancelled" | "drained" | `ended:${string}`;
/** The reason of a stop that nobody here decided on. The application dropped a
 * call to the service, so it is ending already and may still say why. */
export const collectorCallDropped = Error("collector_call_dropped");
const mime = "application/x-ndjson";
const openingMs = 15_000;
const drainMs = 10_000;

export function requireBoot(socketPath: string, bootId: string) {
  if (!isAbsolute(socketPath) || normalize(socketPath) !== socketPath ||
      basename(socketPath) !== "serve.sock" || !/^boot-[a-zA-Z0-9]{6}$/.test(basename(dirname(socketPath))) ||
      Buffer.byteLength(socketPath) > 107 || !/^[a-f0-9]{64}$/.test(bootId)) throw Error("web2_collector_boot_required");
}

/** One instance per verified, selected serve boot. Run explicitly after
 * readiness and again after committed receipts. No background reconnect.
 * Only a proven drain frees this slot. Never treat failure as child exit. */
export function web2CollectorLifetime({ socketPath, bootId, generation, signal, admit, exchangeId }: Boot) {
  if ((exchangeId !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(exchangeId)) ||
      !Number.isSafeInteger(generation) || generation < 1) throw Error("web2_collector_boot_required");
  requireBoot(socketPath, bootId);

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

/** Whether an earlier exchange of this boot has ended. The application's slot
 * admits this one only after the last one has drained and confirmed it, and a
 * stop sent with the start asks for nothing else. Every other outcome, a
 * missing socket or silence included, proves nothing. */
export async function priorExchangeDrained(socketPath: string, bootId: string, signal: AbortSignal) {
  requireBoot(socketPath, bootId);
  const opening = JSON.stringify({ action: "start", appBootId: bootId }) + "\n";
  return exchange(socketPath, bootId, signal, Date.now() + openingMs, opening, randomUUID(), true)
    .then(result => result === "drained" || result.startsWith("ended:"), () => false);
}

// One private POST. The peer returns headers after acquiring the boot slot
// and draining its predecessor. Confirmation may take arbitrarily longer.
// Only stop + request EOF, matching drain + response EOF is a clean end.
function exchange(socketPath: string, bootId: string, signal: AbortSignal, expiresAt: number, opening: string, exchangeId?: string,
  stopAtOnce = false) {
  return new Promise<Result>((resolve, reject) => {
    const call = request({
      method: "POST", path: exchangeId ? "/collector/" + exchangeId : "/collector", socketPath, agent: false,
      headers: { "content-type": mime },
    });
    let sent = false, done = false, asked = false, text = "", early: string | undefined;
    let expected: string | undefined;
    let timer: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>;
    let deadline = Date.now() + openingMs;

    function finish(result?: Result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      signal.removeEventListener("abort", stop);
      signal.removeEventListener("abort", fail);
      call.destroy();
      if (result) resolve(result);
      else reject(Error("web2_collector_drain_unconfirmed"));
    }
    function fail() { finish(); }
    function stop() {
      if (done || expected) return;
      if (!sent) return finish("cancelled");
      if (Date.now() >= deadline) return fail();
      asked = !early && signal.reason !== collectorCallDropped;
      const stopId = randomUUID();
      expected = JSON.stringify({ status: "drained", stopId }) + "\n";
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
      // An application that was started without this connection. It never holds
      // an exchange, so this proves the end of an earlier one of this boot too.
      if (sent && response.statusCode === 404) return finish(`ended:${collectorNotConnected}`);
      if (done || !sent || Date.now() >= deadline || response.statusCode !== 200 ||
          response.headers["content-type"] !== mime || response.headers["x-pirate-boot"] !== bootId ||
          response.headers["content-encoding"] !== undefined) return fail();
      if (!expected) {
        clearTimeout(timer);
        deadline = Infinity;
      }
      response.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
        const { reason, rest } = readCollectorEnded(text);
        // After a stop that the service decided on, an end is only its consequence.
        if (reason && !asked) {
          early = reason;
          stop();
        }
        // An incomplete first line can still become either record.
        if (text.length > collectorReplyLimit || (text.includes("\n") && !expected?.startsWith(rest))) fail();
      });
      response.once("end", () => {
        if (!expected || readCollectorEnded(text).rest !== expected || !response.complete || !call.writableFinished ||
            Date.now() >= deadline) return fail();
        finish(early ? `ended:${early}` : "drained");
      });
    });
    call.once("socket", socket => {
      socket.once("connect", () => {
        if (done) return;
        if (signal.aborted || Date.now() >= expiresAt) return stop();
        if (Date.now() >= deadline) return fail();
        sent = true;
        call.write(opening);
        if (stopAtOnce) stop();
      });
    });
    timer = setTimeout(fail, openingMs);
    // An abandoned proof is none, so nobody has to wait for it.
    const abort = stopAtOnce ? fail : stop;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else checkExpiry();
  });
}
