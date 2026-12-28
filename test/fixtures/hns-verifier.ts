import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as WorkerRequest, Response as WorkerResponse } from "miniflare";
import type { createRegistrarHnsReader } from "../../deploy/linux/hns-installation-reader.ts";
import { sharedLeaf } from "./shared-ingress.ts";

// Only the route from workerd to the synthetic verifier is remapped. The
// verifier still receives HTTPS, then makes real RPC, DNS and TLS requests.
export async function verifierFixture(t: TestContext, dir: string,
  site: Parameters<typeof createRegistrarHnsReader>[0]) {
  const { createHnsVerifier } = await import("../../deploy/linux/hns-verifier.ts");
  const { installationTransport } = await import("../../services/hns-verifier-client.ts");
  const endpoint = "https://verifier.invalid/check";
  const origin = "https://" + site.hostname;
  const requestKey = randomBytes(32).toString("hex"), answerKey = randomBytes(32).toString("hex");
  const selection = { kind: "hns-primary", endpoint, origin, requestKey, answerKey } as const;
  assert.throws(() => installationTransport({ ...selection, endpoint: "http://verifier.invalid/check" }));
  assert.throws(() => installationTransport({ ...selection, answerKey: requestKey }));

  const leaf = await sharedLeaf(dir, "DNS:verifier.invalid", "verifier.invalid");
  const cert = await readFile(leaf.tlsCertFile), key = await readFile(leaf.tlsKeyFile);
  const server = createHnsVerifier({ site, requestKey, answerKey, cert, key });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const state = { mode: "ok", requests: 0, unexpected: 0, status: 0 };
  type Reply = { status: number; headers: Record<string, string>; body: string };
  let saved: Reply | undefined;
  async function forward(req: WorkerRequest) {
    state.requests++;
    if (req.method !== "POST" || req.url !== endpoint) {
      state.unexpected++;
      return new WorkerResponse(null, { status: 403 });
    }
    if (state.mode === "away") return new WorkerResponse(null, { status: 503 });
    if (state.mode === "repeat") return new WorkerResponse(saved!.body, saved!);
    const body = await req.text();
    const reply = await new Promise<Reply>((resolve, reject) => {
      const wire = request({
        method: "POST", path: "/check", host: "127.0.0.1", port, agent: false,
        servername: "verifier.invalid", ca: cert,
        headers: { "content-type": "application/json", "x-pirate-request": req.headers.get("x-pirate-request") ?? "" },
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => resolve({
          status: res.statusCode!, body: data, headers: {
            "content-type": res.headers["content-type"] ?? "",
            "cache-control": res.headers["cache-control"] ?? "",
            "x-pirate-answer": String(res.headers["x-pirate-answer"] ?? ""),
          },
        }));
        res.on("error", reject);
      });
      wire.on("error", reject);
      wire.end(state.mode === "alter request" ? body + " " : body);
    });
    state.status = reply.status;
    if (state.mode === "save") saved = reply;
    if (state.mode === "late") await new Promise(resolve => setTimeout(resolve, 10_100));
    return new WorkerResponse(reply.body + (state.mode === "alter answer" ? " " : ""), reply);
  }

  const { outputFiles } = await build({
    bundle: true, write: false, platform: "browser", format: "esm", target: "es2024",
    stdin: { resolveDir: process.cwd(), contents: `
      import { installationTransport } from "./services/hns-verifier-client.ts";
      export default { async fetch(request, env) {
        const selection = JSON.parse(env.SELECTION);
        if (request.headers.has("foreign")) selection.answerKey = env.OTHER;
        const read = installationTransport(selection);
        try {
          return await read(await request.text(), { method: "GET", cache: "no-store", redirect: "manual",
            headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
        } catch { return new Response(null, { status: 503 }); }
      } };
    ` },
  });
  const mf = new Miniflare({
    modules: true, script: outputFiles[0]!.text, compatibilityDate: "2026-08-06",
    bindings: { SELECTION: JSON.stringify(selection), OTHER: randomBytes(32).toString("hex") },
    outboundService: forward,
  });
  t.after(() => mf.dispose());
  const read: typeof fetch = async url => {
    const response = await mf.dispatchFetch("https://registrar.invalid", {
      method: "POST", body: String(url), headers: state.mode === "foreign" ? { foreign: "1" } : {},
    });
    return new Response(new Uint8Array(await response.arrayBuffer()), {
      status: response.status, headers: Object.fromEntries(response.headers),
    });
  };
  return { state, read, installationTransport };
}

// Drive the same HTTPS boundary with controlled issue times and duplicate IDs.
// The clock, when frozen, affects Date only. Network deadlines remain real.
export async function verifierWire(t: TestContext, dir: string,
  site: Parameters<typeof createRegistrarHnsReader>[0], url: string) {
  const { createHnsVerifier } = await import("../../deploy/linux/hns-verifier.ts");
  const { authenticate, newExchangeId } = await import("../../packages/community/hns-verifier-exchange.ts");
  const leaf = await sharedLeaf(dir, "DNS:verifier.invalid", "verifier.invalid");
  const cert = await readFile(leaf.tlsCertFile), key = await readFile(leaf.tlsKeyFile);
  const secret = randomBytes(32);
  const options = { site, cert, key, requestKey: secret.toString("hex"), answerKey: newExchangeId() };
  async function listen() {
    const server = createHnsVerifier(options);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server;
  }
  let server = await listen();
  t.after(() => { server.closeAllConnections(); server.close(); });
  function post(tag: string) {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return request({
      method: "POST", path: "/check", host: "127.0.0.1", port: address.port, agent: false,
      servername: "verifier.invalid", ca: cert,
      headers: { "content-type": "application/json", "x-pirate-request": tag },
    });
  }
  return {
    async restart() {
      server.close();
      await once(server, "close");
      server = await listen();
    },
    async partial() {
      const wire = post(newExchangeId());
      wire.on("error", () => {}); // The deadline destroys the connection.
      const arrived = once(server, "request");
      wire.write("{");
      await arrived;
      return wire;
    },
    async send(issuedAt = Date.now(), id = newExchangeId()) {
      const body = Buffer.from(JSON.stringify({ url, issuedAt, id }));
      const wire = post(await authenticate(secret, body));
      const reply = once(wire, "response");
      wire.end(body);
      const [res] = await reply;
      res.resume();
      await once(res, "end");
      return res.statusCode as number;
    },
  };
}
