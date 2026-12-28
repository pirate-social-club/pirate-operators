// The release and admission are simulated. Keep the paid graph, primary
// selection, reader supervisor, Unix peer and rendered workerd services real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createRequire } from "node:module";
import { createServer, connect, type Socket } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startPrivateLivePeer } from "../../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { renderFullNativeConfig, type NativeGraph } from "../../deploy/linux/full-native-config.ts";
import { startPrivatePlayback } from "../../deploy/linux/private-live-launcher.ts";
import { preparePrivateLiveService } from "../../deploy/linux/private-live-service.ts";
import { applyWeb2LiveToGraph } from "../../deploy/linux/web2-live-release.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";

const require = createRequire(import.meta.url);
const probeReference = "c".repeat(64);
export const piece = "disposable playback piece";

// Observe handles in the worker that actually receives them. No service
// bindings are added by the fixture. Never return the credential values.
const observer = `
  import { DurableObject } from "cloudflare:workers";
  export class PersistentQueue extends DurableObject {}
  export class PersistentMaintenance extends DurableObject {}
  export class D1DatabaseObject extends DurableObject {}
  export class R2BucketObject extends DurableObject {}
  export class HandlerReadbackAudit extends DurableObject {}
  export class BootAdmission extends DurableObject {}
  export default { async fetch(request, env) {
    const reader = env.COMMUNITY_LIVE_WRITER_SERVICE, author = env.COMMUNITY_LIVE_AUTHOR_SERVICE;
    const path = new URL(request.url).pathname;
    if (path === "/") return Response.json({
      reader: typeof reader?.fetch === "function", author: typeof author?.fetch === "function",
      identity: "NATIVE_LIVE_WRITER_JSON" in env, node: "LIVE_SWARM_NODE_URL" in env,
      token: "LIVE_SWARM_NODE_AUTH_TOKEN" in env
    });
    const { nodeUrl } = JSON.parse(env.NATIVE_LIVE_WRITER_JSON);
    const service = path.startsWith("/author") ? author : reader;
    const headers = path === "/author-header" ? { "x-pirate-writer-lifetime": "forged" } : {};
    const method = path === "/piece" ? "GET" : ["/write", "/author-write", "/author-lost", "/author-refusal"].includes(path) ? "POST" : "HEAD";
    if (path === "/author-refusal" || path === "/author-lost") {
      const target = "/soc/" + "5".repeat(40) + "/" + "b".repeat(64) + "?sig=" + "c".repeat(130);
      const reply = await service.fetch(nodeUrl + target, { method, redirect: "manual", body: new Uint8Array(16),
        headers: { "content-type": "application/octet-stream", "swarm-postage-batch-id": "b".repeat(64) } });
      return Response.json({ status: reply.status, lifetime: reply.headers.get("x-pirate-writer-lifetime") });
    }
    const resource = path === "/author-bad" ? "/health?extra" : method === "GET" ? "/bzz/${probeReference}/" :
      method === "POST" ? "/pirate-writer/bindings-check" : "/pirate-writer/identity";
    const reply = await service.fetch(nodeUrl + resource, { method, headers, redirect: "manual" });
    return Response.json({ status: reply.status, body: await reply.text(),
      lifetime: reply.headers.get("x-pirate-writer-lifetime"), reader: reply.headers.get("x-pirate-reader-lifetime") });
  } };
`;

export async function nativeServe(t: TestContext, primary: boolean) {
  const parent = process.env.PIRATE_TEST_RUN_PARENT;
  assert(typeof parent === "string" && parent.startsWith("/run/"));
  const root = await mkdtemp(join(parent, "live-"));
  const at = (name: string) => join(root, name);
  const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });
  const boot = await mkdtemp(at("boot-")), bootId = "1".repeat(64), peerId = "2".repeat(64);
  const stateRoots = Object.fromEntries(["database", "objects", "jobs", "scheduler", "readiness", "configuration"]
    .map(role => [role, at(role)]));
  for (const dir of [...Object.values(stateRoots), at("assets")]) await mkdir(dir);
  await copyFile(require.resolve("workerd/workerd.capnp"), at("workerd.capnp"));
  for (const file of ["application.mjs", "queue.mjs", "maintenance.mjs", "object-entry.worker.js",
    "database.worker.js", "bucket.worker.js", "assets.worker.mjs", "egress-policy.worker.mjs",
    "deny.worker.mjs", "selected-handler-observer.worker.mjs", "full-startup.worker.mjs", "full-gateway.worker.mjs"])
    await writeFile(at(file), observer);
  for (const file of ["shared.worker.js", "zod.worker.js"]) await writeFile(at(file), "export default {};");
  for (const file of ["asset-index.json", "probes", "readback", "feed", "auth"]) await writeFile(at(file), "{}");

  const installationId = "fixture-host", durableScope = "3".repeat(64), communityId = "0x" + "4".repeat(64);
  const site = "site.invalid", origin = "https://" + site, serviceIP = "192.0.2.9";
  const directoryProfile = { communityId, installationId: "fixture-site" };
  const draft = { origin, enrollment: directoryProfile, deployment: { origin, directoryProfile } };
  const activePlan = { installationId, durableScope, draft, generation: 1 };
  const original = { record: { body: activePlan }, durableScope };
  await writeFile(at("original"), JSON.stringify(original));
  const rights = { serviceIP, serviceHash: hash(simulatedRight), playbackHash: hash("simulated reader"),
    feedOwner: "0x" + "5".repeat(40), probeReference, probeSha256: hash(piece) };
  const live = { schema: "pirate.web2-live-policy/1" as const, enabled: true as const,
    hostWallet: "0x" + "6".repeat(40), paidOwner: "0x" + "7".repeat(40),
    swarmNodeUrl: "https://writer.invalid", swarmGatewayUrl: "https://gateway.invalid",
    gnosisRpcUrls: ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const,
    feedKeyFile: at("feed"), ...(primary ? { privateWriter: rights } : { nodeAuthTokenFile: at("auth") }) };
  const base: NativeGraph = {
    installationId, durableScope, releaseRoot: root, schemaPath: at("workerd.capnp"), stateRoots,
    socket: at("control.sock"), applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope: durableScope }, maintenanceConfiguration: { scope: durableScope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(draft.deployment), allowedOrigins: [live.swarmNodeUrl, ...live.gnosisRpcUrls],
    listenAddress: "localhost:8443", tls: { keyFile: at("unused-key"), certificateFile: at("unused-cert") },
    migrationPlanFile: at("plan"), probePlanFile: at("probes"), readbackKeyFile: at("readback"),
  };
  const { graph } = applyWeb2LiveToGraph(base, live);
  const identity = { generation: 1, originalDigest: nativeDigest(original), feedOwner: rights.feedOwner.slice(2),
    hostInstallationId: installationId, durableScope, nodeUrl: live.swarmNodeUrl, gatewayUrl: live.swarmGatewayUrl,
    paidOwner: live.paidOwner, hostWallet: live.hostWallet };
  const reads: string[] = [];
  let selected;
  const writes: string[] = [];
  let lost = false;
  let authorReady = false;
  if (graph.privatePlayback) {
    const input = { graph, original, originalDigest: identity.originalDigest, activePlan,
      policy: { installationId, generation: 1, origin, live, graph: base, nativeRuntimeDirectory: root,
        target: { containers: [{ key: "application", user: "1000:1000" }] },
        ingress: { origin, tls: { kind: "hns-primary", placement: { ipv4: serviceIP } } } },
      identities: { hostname: site, durableScope, communityId, swarmTokenSha256: rights.serviceHash,
        addresses: { "live-feed": rights.feedOwner } },
      admission: { site, origin, ...rights }, playbackTokenFile: join(parent, "unused-playback") };
    const plan = preparePrivateLiveService(input as unknown as Parameters<typeof preparePrivateLiveService>[0]);
    const { directory, identity: verified } = JSON.parse(plan.config);
    const raw = JSON.stringify({ ...verified, bootId: peerId });
    selected = plan.reader(raw);
    await mkdir(directory, { mode: 0o700 });
    const peer = await startPrivateLivePeer(directory, raw, async path => {
      reads.push(path);
      return new Response(piece);
    });
    cleanup.push(() => peer.close());
    await writeFile(join(directory, "reader.json"), raw, { mode: 0o600 });
    const control = createServer(socket => {
      socket.on("error", () => socket.destroy());
      socket.write(peerId);
    });
    await once(control.listen(at("private-live.sock")), "listening");
    cleanup.push(async () => { control.close(); });
    const playback = await startPrivatePlayback(boot, root, bootId, identity, rights, async () => {});
    cleanup.push(() => playback.close());
    const file = at("simulated-right");
    await writeFile(file, simulatedRight, { mode: 0o600 });
    const endpoint = at("activation.sock");
    const activated = await simulatedAuthor(endpoint, file, identity, async path => {
      writes.push(path.startsWith("/soc/") ? "soc" : path);
      if (lost) throw Error("reply_lost");
      if (path.startsWith("/soc/")) return new Response(null, { status: 503 });
      return Response.json({ schema: "pirate.bee-proxy-bindings-check/1", writable: true });
    });
    cleanup.push(activated.close);
    const modulePath = "../../deploy/linux/private-live-author-launcher.ts";
    const { openAuthor } = await import(modulePath);
    const author = openAuthor(async () => ({ socket: connect(endpoint), check: async () => {} }),
      { ...identity, bootId }, { simulated: true }, async () => {});
    cleanup.push(() => author.close());
    await author.listen(boot, playback);
    authorReady = true;
    playback.start(t.signal);
  }
  const rendered = renderFullNativeConfig(selected?.graph ?? graph, "serve", bootId, at("original"),
    join(boot, "serve.sock"), true, false, false, false, undefined, stateRoots.configuration,
    selected && { ...selected.privateLive, bootLocal: true, ...(authorReady && { author: true as const }) });
  // Replace only the public ingress and startup listeners with local observation
  // sockets. Leave the entire rendered service graph and its Unix targets intact.
  const sockets = ["application", "queue", "scheduler"].map(name =>
    '(name="' + name + '",address="unix:' + at(name + ".sock") + '",http=(),service="' + name + '")');
  const config = rendered.slice(0, rendered.lastIndexOf("],sockets=[")) + "],sockets=[" + sockets.join(",") + "]);";
  await writeFile(at("native.capnp"), config);
  const child = spawn(require.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    ["serve", "--experimental", "--import-path", "/", at("native.capnp")]);
  let log = "";
  child.stderr.on("data", bytes => { log += bytes; });
  const done = once(child, "close");
  cleanup.push(async () => { child.kill(); await done; });
  function ask(service: "application" | "queue" | "scheduler", path = "/") {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      get({ socketPath: at(service + ".sock"), path, agent: false, signal: AbortSignal.timeout(3000) }, async res => {
        try {
          let body = "";
          for await (const chunk of res) body += chunk;
          assert.equal(res.statusCode, 200, body);
          resolve(JSON.parse(body));
        } catch (error) { reject(error); }
      }).once("error", reject);
    });
  }
  for (const end = Date.now() + 10_000; ; ) {
    try { await ask("application"); break; } catch (error) {
      assert(child.exitCode === null && Date.now() < end, String(error) + "\n" + log);
      await delay(50);
    }
  }
  assert(!config.includes(simulatedRight) && !log.includes(simulatedRight));
  return { ask, reads, writes, lose: () => { lost = true; }, identity: { ...identity, bootId }, reader: { ...identity, bootId: peerId } };
}

export const simulatedRight = "simulated-only-".repeat(4);
export async function simulatedAuthor(endpoint: string, file: string, identity: object,
  proxy: (path: string, signal: AbortSignal) => Promise<Response>, health: (signal: AbortSignal) => Promise<Response> = async () => Response.json({ status: "ok" })) {
  const source = "../../deploy/bee-writer/private-live-author.ts";
  const { serveAuthor, writerRight } = await import(source);
  const peers = new Set<Socket>();
  const control = createServer(socket => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    serveAuthor(socket, async () => {
      const right = writerRight(file, process.getuid!(), hash(simulatedRight));
      return {
        identity, custody: async () => { await right(); },
        forward: async ({ path }: { path: string }, signal: AbortSignal) => {
          await right();
          return path === "/health" ? health(signal) : proxy(path, signal);
        },
      };
    }, async () => {});
  });
  await once(control.listen(endpoint), "listening");
  return { close: async () => {
    for (const peer of peers) peer.destroy();
    control.close();
  } };
}
