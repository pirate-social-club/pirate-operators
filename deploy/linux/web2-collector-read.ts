import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import { hash, rawDigest } from "./backend-state.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

// Host-only inputs. The caller verifies the current policy, active plan and
// running application under its guard, and supplies the retained CA and key.
// Keep the launcher's pre-spawn expectation independent of all child replies.
interface CollectorRead {
  policy: Pick<Web2RuntimeBindingPolicy,
    "installationId" | "generation" | "origin" | "target" | "ingress" | "nativeRuntimeDirectory">;
  plan: { installationId: string; generation: number; targetDigest: string };
  bootId: string;
  expectedLoaded: string;
  ca: Buffer;
  readbackKey: string;
}

const hex = (value: unknown): value is string => typeof value === "string" && rawDigest(value);
const timeoutMs = 5000;

/** One observation only. It confers no admission or continuing liveness. */
export async function readWeb2CollectorLoaded(input: CollectorRead, signal: AbortSignal) {
  const deadline = performance.now() + timeoutMs;
  try {
    if (!(signal instanceof AbortSignal) || signal.aborted) throw Error();
    const { policy, plan, bootId, expectedLoaded, readbackKey } = input;
    const ingress = publicIngressFrom(policy.ingress);
    const port = Number(new URL(ingress.upstream).port);
    if (!Number.isSafeInteger(plan.generation) || plan.generation < 1 || policy.generation !== plan.generation ||
        typeof plan.installationId !== "string" || !plan.installationId || policy.installationId !== plan.installationId ||
        policy.target.installationId !== plan.installationId || ingress.origin !== policy.origin ||
        web2TargetDigest(policy.target, ingress, policy.nativeRuntimeDirectory) !== plan.targetDigest ||
        !port || !policy.target.containers.some(c => c.ingress &&
          c.ports.some(p => p.ip === "127.0.0.1" && p.host === port))) throw Error();

    if (!Buffer.isBuffer(input.ca) || !input.ca.length || !hex(readbackKey) || !hex(bootId) ||
        typeof expectedLoaded !== "string" || expectedLoaded.length !== 153) throw Error();
    const ca = Buffer.from(input.ca);
    const { digest } = JSON.parse(expectedLoaded);
    if (hash(ca) !== ingress.upstreamCaSha256 || !hex(digest) ||
        expectedLoaded !== JSON.stringify({ bootId, digest })) throw Error();

    const challenge = randomBytes(32).toString("hex");
    const expected = Buffer.from(JSON.stringify({ challenge, bootId, digest }));
    const observed = Buffer.alloc(expected.length);
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal.aborted) throw Error();
    await new Promise<void>((resolve, reject) => {
      const request = https.request({
        hostname: "127.0.0.1", port, servername: ingress.upstreamServerName,
        ca, rejectUnauthorized: true, agent: false, maxHeaderSize: 4096,
        method: "GET", path: "/_operator/readback/startup/loaded",
        headers: {
          Host: new URL(ingress.origin).host,
          "X-Pirate-Readback-Key": readbackKey,
          "X-Pirate-Loaded-Challenge": challenge,
        },
      });
      let done = false, offset = 0;
      let response: IncomingMessage | undefined;
      const timer = setTimeout(fail, remaining);
      const cancellation = addAbortListener(signal, fail);
      function finish(ok: boolean) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cancellation[Symbol.dispose]();
        response?.destroy();
        request.destroy();
        if (ok) resolve();
        else reject();
      }
      function fail() { finish(false); }
      request.on("error", fail);
      request.once("close", fail);
      request.once("information", fail);
      request.once("upgrade", (_, socket) => { socket.destroy(); fail(); });
      request.once("response", res => {
        response = res;
        res.on("error", fail);
        res.once("close", fail);
        const h = res.headersDistinct, length = h["content-length"], transfer = h["transfer-encoding"];
        if (done || !(res.socket as TLSSocket).authorized || res.statusCode !== 200 ||
            h["content-type"]?.length !== 1 || h["content-type"][0] !== "application/json" ||
            h["cache-control"]?.length !== 1 || h["cache-control"][0] !== "no-store" ||
            h.location || h.age || h["content-encoding"] || h["content-range"] || h.trailer ||
            (transfer && (length || transfer.length !== 1 || transfer[0] !== "chunked")) ||
            (length && (length.length !== 1 || length[0] !== String(expected.length)))) {
          res.destroy();
          return fail();
        }
        res.on("data", (chunk: Buffer) => {
          if (done || offset + chunk.length > observed.length) return fail();
          offset += chunk.copy(observed, offset);
        });
        res.once("end", () => finish(res.complete && !res.rawTrailers.length &&
          offset === observed.length && observed.equals(expected)));
      });
      request.end();
    });
    if (signal.aborted || performance.now() >= deadline) throw Error();
    const snapshot = JSON.parse(observed.toString("utf8")) as { bootId: string; digest: string };
    return { bootId: snapshot.bootId, digest: snapshot.digest };
  } catch {
    throw Error("collector_snapshot_unavailable");
  }
}
