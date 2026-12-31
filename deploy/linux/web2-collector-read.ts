import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import { exact, object } from "../../packages/community/common.ts";
import { loadedProof, loadedTexts } from "../../services/linux-collector-loaded.ts";
import { hash, rawDigest } from "./backend-state.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

// Host-only inputs. The caller verifies the current policy, active plan and
// running application under its guard, and supplies the retained CA and key.
// In host mode the caller has verified the effective launch texts and their
// original generation. Only the per-start nonce may come from the reply.
type HostLaunch = Required<Parameters<typeof loadedTexts>[0]> & { originalGeneration: number };
type CollectorRead = {
  policy: Pick<Web2RuntimeBindingPolicy,
    "installationId" | "generation" | "origin" | "target" | "ingress" | "nativeRuntimeDirectory">;
  plan: { installationId: string; generation: number; targetDigest: string };
  ca: Buffer;
  readbackKey: string;
} & (
  | { bootId: string; expectedLoaded: string; host?: never }
  | { host: HostLaunch; bootId?: never; expectedLoaded?: never }
);
type Observation = { bootId: string; digest: string };

const hex = (value: unknown): value is string => typeof value === "string" && rawDigest(value);
const timeoutMs = 5000;

function expectation(input: CollectorRead, generation: number) {
  if ("host" in input) {
    if ("bootId" in input || "expectedLoaded" in input || !input.host) throw Error();
    const host = input.host;
    exact(object(host), ["originalGeneration", "original", "upgrade", "deployment", "activation", "recognition",
      "practiceProfile", "danceExpiry", "practiceActivationDigest"]);
    const { originalGeneration } = host, texts = loadedTexts(host);
    if (!Number.isSafeInteger(originalGeneration) || originalGeneration < 1 ||
        (texts[1] === null ? generation !== originalGeneration : generation <= originalGeneration)) throw Error();
    return { originalGeneration, generation, texts };
  }
  const { bootId, expectedLoaded } = input;
  if (!hex(bootId) || typeof expectedLoaded !== "string" || expectedLoaded.length !== 153) throw Error();
  const { digest } = JSON.parse(expectedLoaded);
  if (!hex(digest) || expectedLoaded !== JSON.stringify({ bootId, digest })) throw Error();
  return expectedLoaded;
}

/** One observation only. It confers no admission or continuing liveness. */
export async function readWeb2CollectorLoaded(input: CollectorRead, signal: AbortSignal) {
  const deadline = performance.now() + timeoutMs;
  try {
    if (!(signal instanceof AbortSignal) || signal.aborted) throw Error();
    const { policy, plan, readbackKey } = input;
    const { generation } = plan;
    const ingress = publicIngressFrom(policy.ingress);
    const port = Number(new URL(ingress.upstream).port);
    if (!Number.isSafeInteger(generation) || generation < 1 || policy.generation !== generation ||
        typeof plan.installationId !== "string" || !plan.installationId || policy.installationId !== plan.installationId ||
        policy.target.installationId !== plan.installationId || ingress.origin !== policy.origin ||
        web2TargetDigest(policy.target, ingress, policy.nativeRuntimeDirectory) !== plan.targetDigest ||
        !port || !policy.target.containers.some(c => c.ingress &&
          c.ports.some(p => p.ip === "127.0.0.1" && p.host === port))) throw Error();

    if (!Buffer.isBuffer(input.ca) || !input.ca.length || !hex(readbackKey)) throw Error();
    const ca = Buffer.from(input.ca);
    if (hash(ca) !== ingress.upstreamCaSha256) throw Error();
    const expected = expectation(input, generation);
    const challenge = randomBytes(32).toString("hex");
    // All three fields are exactly 64 lowercase hex bytes.
    const observed = Buffer.alloc(Buffer.byteLength(JSON.stringify({ challenge, bootId: challenge, digest: challenge })));
    async function compare(): Promise<Observation> {
      const { bootId, digest } = JSON.parse(observed.toString("utf8"));
      if (!hex(bootId) || !hex(digest) ||
          !observed.equals(Buffer.from(JSON.stringify({ challenge, bootId, digest })))) throw Error();
      const proof = typeof expected === "string" ? expected :
        await loadedProof(bootId, expected.originalGeneration, expected.generation, expected.texts);
      if (proof !== JSON.stringify({ bootId, digest })) throw Error();
      return { bootId, digest };
    }
    if (signal.aborted || performance.now() >= deadline) throw Error();
    const snapshot = await new Promise<Observation>((resolve, reject) => {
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
      const timer = setTimeout(fail, deadline - performance.now());
      const cancellation = addAbortListener(signal, fail);
      function finish(pair?: Observation) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cancellation[Symbol.dispose]();
        response?.destroy();
        request.destroy();
        if (pair) resolve(pair);
        else reject();
      }
      function fail() { finish(); }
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
            (length && (length.length !== 1 || length[0] !== String(observed.length)))) {
          res.destroy();
          return fail();
        }
        res.on("data", (chunk: Buffer) => {
          if (done || offset + chunk.length > observed.length) return fail();
          offset += chunk.copy(observed, offset);
        });
        res.once("end", () => {
          if (done || !res.complete || res.rawTrailers.length || offset !== observed.length ||
              signal.aborted || performance.now() >= deadline) return fail();
          // Normal closes can follow a complete response while hashing. Keep
          // the original timer and cancellation live until comparison ends.
          request.off("close", fail);
          res.off("close", fail);
          void compare().then(finish, fail);
        });
      });
      if (signal.aborted || performance.now() >= deadline) return fail();
      request.end();
    });
    if (signal.aborted || performance.now() >= deadline) throw Error();
    return snapshot;
  } catch {
    throw Error("collector_snapshot_unavailable");
  }
}
