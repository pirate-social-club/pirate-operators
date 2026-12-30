// Offline only. The paired loopback sockets let this one test hand the peer
// a local capability. No request field or TLS server identity grants it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { publicIngressFrom } from "../../deploy/linux/public-ingress.ts";
import { readWeb2CollectorLoaded } from "../../deploy/linux/web2-collector-read.ts";
import { web2TargetDigest } from "../../deploy/linux/web2-runtime-binding.ts";
import { linuxCollectorPeer, type CollectorAdmission } from "../../services/linux-collector-peer.ts";
import { collectorLoaded, type LinuxCommunityEnv } from "../../services/linux-community.ts";
import { registrationIngress } from "./origin-signer.ts";
import { sharedLeaf } from "./shared-ingress.ts";

const gateway = (await import(new URL("../../deploy/linux/full-gateway.worker.mjs", import.meta.url).href)).default;
const path = "/_operator/collector", mime = "application/x-ndjson";
const installationId = "web2-first-song-fixture-installation", origin = "https://web2.community.example";
const readbackKey = "a".repeat(64), nativeRuntimeDirectory = "/fixture/runtime";
const gate = () => Promise.withResolvers<void>();

export async function servicePort(t: TestContext, root: string, bootId: string) {
  const leaf = await sharedLeaf(root, "DNS:upstream.invalid", "upstream.invalid");
  const ca = await readFile(leaf.tlsCertFile);
  const peer = linuxCollectorPeer(), waiting = gate(), events: string[] = [];
  let app: (LinuxCommunityEnv & { NATIVE_COLLECTOR_JSON: string }) | undefined;
  let expectedLoaded = "", starts = 0, attempts = 0, admissions = 0;
  const ready = async () => app && { initialized: true, bootId };
  const decisions = new Map<number, { admit: CollectorAdmission; drained: ReturnType<typeof gate> }>();
  const server = createServer({ cert: ca, key: await readFile(leaf.tlsKeyFile) }, (req, res) => {
    const lost = new AbortController();
    res.once("close", () => lost.abort());
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    async function route(): Promise<Response> {
      if (req.method === "GET") {
        return gateway.fetch(new Request(origin + req.url, { headers }), {
          READBACK_KEY: readbackKey,
          STARTUP: { async fetch(url: string) {
            if (url === "http://private/ready") return Response.json(await ready());
            assert.equal(url, "http://private/loaded");
            return collectorLoaded.fetch(new Request(url), app!);
          } },
        });
      }
      const id = req.socket.remotePort!, decision = decisions.get(id);
      decisions.delete(id);
      if (!decision || req.method !== "POST" || req.url !== path || headers.get("content-type") !== mime ||
          [...headers.keys()].some(k => !["host", "connection", "content-type", "transfer-encoding"].includes(k)))
        return new Response(null, { status: 404 });
      const input = (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
      // No prefetch. Only the peer reading for stop after accepting a full
      // replacement start frame can trigger this observation.
      let watch = admissions === 1, startSent = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (watch && startSent) {
            watch = false;
            events.push("waiting");
            waiting.resolve();
          }
          const part = await input.read();
          if (part.done) return controller.close();
          if (part.value.includes(10)) startSent = true;
          controller.enqueue(part.value);
        },
        cancel: reason => input.cancel(reason),
      }, { highWaterMark: 0 });
      const init = { method: "POST", body, headers: { "content-type": mime }, duplex: "half", signal: lost.signal };
      const initialized = () => { starts++; return ready(); };
      return peer(new Request("http://private/collector", init), bootId, initialized, decision.admit, job => {
        void job.then(() => { events.push("drain"); decision.drained.resolve(); }, decision.drained.reject);
      });
    }
    void route().then(async reply => {
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.flushHeaders();
      const reader = reply.body?.getReader();
      while (reader) {
        const part = await reader.read();
        if (part.done) break;
        res.write(part.value);
      }
      res.end();
    }).catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const { port } = address;
  const ingress = publicIngressFrom({ ...registrationIngress(origin), upstream: "https://127.0.0.1:" + port,
    upstreamServerName: leaf.hnsHostname, upstreamCaFile: leaf.tlsCertFile, upstreamCaSha256: leaf.tlsCertSha256 });
  const target = {
    installationId, daemonId: "fixture", docker: "/fixture/docker", dockerSha256: "b".repeat(64),
    socket: "/fixture/socket", dockerConfig: "/fixture/client", stateRoot: "/fixture/state",
    maintenanceDirectory: "/fixture/maintenance", resourceDirectory: "/fixture/resources",
    outputDirectory: "/fixture/output", cwd: "/fixture", environment: {}, hostWriters: [],
    allowedReadOnlyRoots: [], allowedWritableRoots: [],
    containers: [{ key: "app", name: "fixture", imageId: "fixture", configurationDigest: "c".repeat(64),
      ingress: true, user: "1000", argv: [], roles: [], network: "fixture", mounts: [],
      ports: [{ ip: "127.0.0.1", host: port, container: 8443 }] }],
  };
  const policy = { installationId, generation: 1, origin, target, ingress, nativeRuntimeDirectory };
  const plan = { installationId, generation: 1, targetDigest: web2TargetDigest(target, ingress, nativeRuntimeDirectory) };
  const observe = (expected = expectedLoaded) => readWeb2CollectorLoaded({
    policy, plan, bootId, expectedLoaded: expected, ca, readbackKey,
  }, t.signal);

  function connect(admit?: CollectorAdmission, extra = {}) {
    const drained = gate(), stopId = randomUUID();
    const call = request({ hostname: "127.0.0.1", port, ca, servername: leaf.hnsHostname, agent: false,
      method: "POST", path, headers: { Host: new URL(origin).host, "content-type": mime, ...extra }, signal: t.signal });
    const opened = Promise.withResolvers<number>();
    const done = Promise.withResolvers<string>();
    void done.promise.catch(() => {});
    function fail() { opened.reject(Error("opening failed")); done.reject(Error("unconfirmed drain")); }
    call.setTimeout(15_000, () => call.destroy(Error("opening timeout")));
    call.once("error", fail);
    call.once("socket", socket => socket.once("secureConnect", () => {
      const id = socket.localPort!;
      if (admit) {
        const slot = { admit, drained };
        decisions.set(id, slot);
        socket.once("close", () => { if (decisions.get(id) === slot) decisions.delete(id); });
      }
      call.write(JSON.stringify({ action: "start", appBootId: bootId }) + "\n");
      if (!admit) call.end();
    }));
    call.once("response", response => {
      if (response.statusCode === 200 && (response.headers["x-pirate-boot"] !== bootId ||
          response.headers["content-type"] !== mime)) { fail(); call.destroy(); return; }
      call.setTimeout(0);
      opened.resolve(response.statusCode!);
      let bytes = "";
      response.on("error", fail);
      response.on("data", chunk => { bytes += chunk; if (bytes.length > 128) call.destroy(); });
      response.once("end", () => response.complete && call.writableFinished ? done.resolve(bytes) : fail());
    });
    return { opened: opened.promise, drained: drained.promise, cut: () => call.destroy(),
      async stop() {
        call.setTimeout(10_000, () => call.destroy(Error("drain timeout")));
        call.end(JSON.stringify({ action: "stop", stopId }) + "\n");
        assert.equal(await done.promise, JSON.stringify({ status: "drained", stopId }) + "\n");
        await drained.promise;
      } };
  }

  return {
    plan, observe, events, waiting: waiting.promise,
    get starts() { return starts; }, get attempts() { return attempts; }, get admissions() { return admissions; },
    boot(env: NonNullable<typeof app>, expected: string) { assert(!app); app = env; expectedLoaded = expected; },
    async refused() {
      for (const headers of [{}, { "X-Pirate-Readback-Key": readbackKey, "X-Pirate-Boot": bootId }])
        assert.equal(await connect(undefined, headers).opened, 404);
    },
    async open(verify: CollectorAdmission) {
      const runEnded = gate();
      let used = false;
      const admit: CollectorAdmission = async (id, signal) => {
        assert(!used, "decision already consumed");
        used = true;
        attempts++;
        assert.equal(id, bootId);
        const grant = await verify(id, signal);
        signal.throwIfAborted();
        grant.check();
        admissions++;
        events.push("admit");
        return { ...grant, run: session => grant.run(session).finally(() => runEnded.resolve()) };
      };
      const wire = connect(admit);
      assert.equal(await wire.opened, 200);
      return { ...wire, runEnded: runEnded.promise, replay: () => admit(bootId, t.signal) };
    },
  };
}
