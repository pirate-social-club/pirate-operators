import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as WorkerRequest, Response as WorkerResponse } from "miniflare";
import type { createRegistrarHnsReader } from "../../deploy/linux/hns-installation-reader.ts";
import { sharedLeaf } from "./shared-ingress.ts";

export async function privateVerifier(t: TestContext, dir: string,
  options: Parameters<typeof createRegistrarHnsReader>[0], challenge: string) {
  const { startHnsVerifierService } = await import("../../deploy/linux/hns-verifier-service.ts");
  const { registrarInstallationTransport } = await import("../../services/hns-verifier-client.ts");
  const { connectTls, ...site } = options;
  const server = await sharedLeaf(dir, "DNS:verifier.invalid", "verifier.invalid");
  const cert = await readFile(server.tlsCertFile, "utf8");
  const key = await readFile(server.tlsKeyFile, "utf8");
  const random = () => randomBytes(32).toString("hex");
  async function record(hostname: string) {
    const leaf = await sharedLeaf(dir, "DNS:connector.invalid", "connector.invalid", undefined, "clientAuth");
    const client = { cert: await readFile(leaf.tlsCertFile, "utf8"), key: await readFile(leaf.tlsKeyFile, "utf8") };
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const addr = probe.address();
    assert.ok(addr && typeof addr === "object");
    const keys = { requestKey: random(), answerKey: random() };
    const route = { ...keys, kind: "hns-primary" as const, origin: "https://" + hostname,
      endpoint: "https://verifier.invalid/check" };
    const config = { ...keys, port: addr.port, clientCa: client.cert, site: { ...site, hostname } };
    return { config, client, route, probe };
  }
  const first = await record(site.hostname), other = await record("absent.example");
  for (const { probe } of [first, other]) {
    probe.close();
    await once(probe, "close");
  }
  const file = join(dir, "service.json");
  const save = (sites: unknown[]) => writeFile(file, JSON.stringify({
    schema: "pirate.hns-verifier/1", cert, key, sites,
  }), { mode: 0o600 });
  for (const change of [{ port: first.config.port }, { site: first.config.site },
    { requestKey: first.config.requestKey }, { clientCa: "" }, { unexpected: true }]) {
    await save([first.config, { ...other.config, ...change }]);
    await assert.rejects(startHnsVerifierService(file, connectTls), /^Error: hns_service_config_invalid$/);
  }
  await save([first.config, other.config]);
  await chmod(file, 0o644);
  await assert.rejects(startHnsVerifierService(file, connectTls), /^Error: hns_service_config_invalid$/);
  await chmod(file, 0o600);
  const service = await startHnsVerifierService(file, connectTls);
  t.after(() => service.close());

  // Simulate the public interface on a different loopback address at the
  // exact same port. Neither it nor ordinary Worker fetch has a tunnel.
  const peers = new Set<Socket>();
  const full = Promise.withResolvers<void>();
  const outside = createServer(socket => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    if (peers.size === outside.maxConnections) full.resolve();
  });
  outside.maxConnections = 16;
  outside.listen(first.config.port, "127.0.0.2");
  await once(outside, "listening");
  const strangers = Array.from({ length: 16 }, () => connect(first.config.port, "127.0.0.2"));
  t.after(() => {
    for (const socket of [...strangers, ...peers]) socket.destroy();
    outside.close();
  });
  await full.promise;
  const dropped = once(outside, "drop");
  const extra = connect(first.config.port, "127.0.0.2");
  await dropped;
  extra.destroy();

  function send(port: number, identity: Partial<typeof first.client>, tag: string, body: Uint8Array) {
    return new Promise<Response>((resolve, reject) => {
      const wire = request({ ...identity, ca: cert, servername: "verifier.invalid", agent: false,
        host: "127.0.0.1", port, method: "POST", path: "/check",
        headers: { "content-type": "application/json", "x-pirate-request": tag } }, res => {
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve(new Response(new Uint8Array(Buffer.concat(chunks)), {
          status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers)
            .filter(([, v]) => typeof v === "string")) as Record<string, string>,
        })));
      });
      wire.on("error", reject);
      wire.end(body);
    });
  }
  const bound = (r: typeof first) => ({ ...r.route, binding: {
    async fetch(url: string, init: RequestInit) {
      assert.equal(url, r.route.endpoint);
      return send(r.config.port, r.client, new Headers(init.headers).get("x-pirate-request")!, init.body as Uint8Array);
    },
  } });
  const chosen = bound(first);
  const read = registrarInstallationTransport([chosen]);
  let direct = 0;
  const fallback: typeof fetch = async () => { direct++; throw Error("unexpected ordinary fetch"); };
  const missing = [
    registrarInstallationTransport([first.route], fallback),
    registrarInstallationTransport([{ ...chosen, requestKey: "" }], fallback),
    registrarInstallationTransport([{ ...chosen, endpoint: "" }], fallback),
    registrarInstallationTransport([{ ...chosen, origin: chosen.origin + "/" }], fallback),
    registrarInstallationTransport([chosen, chosen], fallback),
  ];
  const unlisted = (direct: typeof fetch) => registrarInstallationTransport([bound(other)], direct);
  const empty = (direct: typeof fetch) => registrarInstallationTransport([], direct);
  const init = { method: "GET", cache: "no-store", redirect: "manual",
    headers: { accept: "application/json" }, signal: new AbortController().signal } as const;
  async function check(transport: typeof fetch, url: string) {
    try { return (await transport(url, init)).ok ? "ok" : "unexpected response"; }
    catch (error) { return (error as Error).message; }
  }

  // Exercise the actual Worker adapter with a synthetic VPC binding.
  const { outputFiles } = await build({
    bundle: true, write: false, platform: "browser", format: "esm", target: "es2024",
    stdin: { resolveDir: process.cwd(), contents: `
      import { registrarInstallationTransport } from "./services/hns-verifier-client.ts";
      export default { async fetch(req, env) {
        const read = registrarInstallationTransport([{ ...JSON.parse(env.ROUTE), binding: env.PRIVATE }]);
        return read(await req.text(), { method: "GET", cache: "no-store", redirect: "manual",
          headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000) });
      } };
    ` },
  });
  const mf = new Miniflare({
    modules: true, script: outputFiles[0]!.text, compatibilityDate: "2026-08-06",
    bindings: { ROUTE: JSON.stringify(first.route) },
    outboundService: async () => new WorkerResponse(null, { status: 403 }),
    serviceBindings: { PRIVATE: async (req: WorkerRequest) => {
      assert.equal(req.url, first.route.endpoint);
      const res = await send(first.config.port, first.client, req.headers.get("x-pirate-request")!,
        new Uint8Array(await req.arrayBuffer()));
      return new WorkerResponse(await res.arrayBuffer(), { status: res.status, headers: Object.fromEntries(res.headers) });
    } },
  });
  t.after(() => mf.dispose());
  const worker: typeof fetch = async url => {
    const res = await mf.dispatchFetch("https://registrar.invalid", { method: "POST", body: String(url) });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: Object.fromEntries(res.headers) });
  };
  return {
    read, worker, missing, unlisted, empty, directCalls: () => direct,
    check: () => check(read, challenge),
    checkOther: () => check(registrarInstallationTransport([bound(other)]),
      challenge.replace(site.hostname, other.config.site.hostname)),
    checkPublicLoad() { assert.equal(peers.size, 16); },
    async refuseStrangers() {
      for (const client of [{}, other.client]) {
        await assert.rejects(send(first.config.port, client, random(), new Uint8Array()), /alert|reset|hang up/i);
      }
    },
  };
}
