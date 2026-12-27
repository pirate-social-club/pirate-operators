// Synthetic verified launcher inputs. Run the actual executable, Unix listener,
// local writer proxy and native renderer. Only the Bee behind the proxy is fake.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { hashJson } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { preparePrivateLiveService } from "../deploy/linux/private-live-service.ts";

const token = "a".repeat(64), owner = "b".repeat(40), reference = "c".repeat(64);
const media = "/bzz/" + reference + "/", chunk = "/chunks/" + reference, feed = "/feeds/" + owner + "/" + reference;
const writerHost = "writer.invalid", gatewayHost = "viewer.invalid", site = "site.invalid";
const origin = "https://" + site, serviceIP = "192.0.2.9";
const program = "deploy/bee-writer/private-live-service.ts";
const indices = { "swarm-feed-index": "0000000000000001", "swarm-feed-index-next": "0000000000000002" };

function installation(runtime: string, uid: number) {
  const installationId = "fixture-host", durableScope = "1".repeat(64), communityId = "0x" + "2".repeat(64);
  const directoryProfile = { communityId, installationId: "site" };
  const draft = { origin, enrollment: directoryProfile, deployment: { origin, directoryProfile } };
  const activePlan = { installationId, durableScope, draft, generation: 1 };
  const original = { record: { body: activePlan }, durableScope };
  const rpc = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const live = { schema: "pirate.web2-live-policy/1" as const, enabled: true as const, gnosisRpcUrls: rpc,
    hostWallet: "0x" + "3".repeat(40), paidOwner: "0x" + "4".repeat(40), swarmNodeUrl: "https://" + writerHost,
    swarmGatewayUrl: "https://" + gatewayHost, feedKeyFile: "/fixture/feed", nodeAuthTokenFile: join(runtime, "auth") };
  const base = {
    installationId, durableScope, releaseRoot: "/fixture/release", schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: { database: "/fixture/db", objects: "/fixture/objects", jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler", readiness: "/fixture/readback" },
    socket: join(runtime, "control.sock"), applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope: durableScope }, maintenanceConfiguration: { scope: durableScope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(draft.deployment), allowedOrigins: [live.swarmNodeUrl, ...rpc],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/key", certificateFile: "/fixture/cert" },
    migrationPlanFile: "/fixture/plan", probePlanFile: "/fixture/probes", readbackKeyFile: "/fixture/readback",
  };
  const writer = { writerHost, gatewayHost, siteIpv4: serviceIP, siteNetwork: "172.18.0.0/16" };
  const policy = { installationId, generation: 1, origin, live, graph: base, nativeRuntimeDirectory: runtime,
    target: { containers: [{ key: "application", user: uid + ":" + uid }] },
    ingress: { origin, writer, upstream: "https://localhost:8443", upstreamServerName: "upstream.invalid" } };
  const identities = { hostname: site, durableScope, communityId, swarmTokenSha256: hash(token),
    addresses: { "live-feed": "0x" + owner } };
  return { graph: applyWeb2LiveToGraph(base, live).graph, policy, original, activePlan: structuredClone(activePlan),
    originalDigest: nativeDigest(original), identities,
    admission: { site, origin, serviceIP, feedOwner: "0x" + owner, serviceHash: hash(token) } };
}
function prepare(input: ReturnType<typeof installation>) {
  return preparePrivateLiveService(input as unknown as Parameters<typeof preparePrivateLiveService>[0]);
}

test("only matching installed authority yields an uninstalled peer unit for the private child", () => {
  const fixture = () => installation("/run/fixture", 1000);
  const plan = prepare(fixture());
  const args = { node: "/fixture/node", program: "/fixture/" + program, configPath: "/fixture/service.json" };
  const unit = plan.unit(args).split("\n");
  for (const line of ["User=1000", "RuntimeDirectory=fixture/private-live", "RuntimeDirectoryMode=0700",
    "RuntimeDirectoryPreserve=no", "Restart=on-failure", "RestartSec=5",
    "ExecStart=" + [args.node, args.program, args.configPath, plan.digest].join(" ")]) assert(unit.includes(line), line);
  assert(!unit.includes("[Install]") && !unit.join("").includes(token) && !plan.config.includes(token));
  assert.throws(() => plan.unit({ ...args, configPath: "/fixture/a\nUser=root" }));
  assert.throws(() => prepare(installation("/run/" + "x".repeat(80), 1000)));
  const changes: Array<(input: ReturnType<typeof fixture>) => void> = [
    x => { x.policy.installationId = "other"; }, x => { x.graph.socket = "/run/else/control.sock"; },
    x => { x.activePlan.generation++; }, x => { x.originalDigest = "0".repeat(64); },
    x => { x.identities.durableScope = "0".repeat(64); }, x => { x.admission.feedOwner = "0x" + "5".repeat(40); },
    x => { x.admission.serviceIP = "192.0.2.10"; }, x => { x.admission.serviceHash = "f".repeat(64); },
    x => { x.policy.ingress.writer.writerHost = "else.invalid"; }, x => { x.admission.origin = "https://else.invalid"; },
    x => { x.graph.applicationBindings.find(b => b.name === "LIVE_HOST_WALLET")!.text = "0x" + "5".repeat(40); },
    x => { x.graph.secretBindings.pop(); }, x => { x.identities.addresses["live-feed"] = ""; },
  ];
  for (const change of changes) {
    const input = fixture();
    change(input);
    assert.throws(() => prepare(input));
  }
});

test("the program binds one fresh reader to the local writer and frees all stalled reads on cancel and expiry",
  { timeout: 45_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "live-")), directory = join(root, "private-live");
  const config = join(root, "service.json"), ready = join(directory, "reader.json");
  const input = installation(root, process.geteuid!()), plan = prepare(input);
  const auth = input.policy.live.nodeAuthTokenFile;
  const calls: string[] = [];
  let waiting = 0;
  const bee = createServer((req, res) => {
    assert(!req.headers.authorization && !req.headers["x-real-ip"]);
    calls.push(req.method + " " + req.url);
    if (req.url === media) {
      waiting++;
      res.once("close", () => { waiting--; });
      return;
    }
    if (req.url === feed) res.writeHead(200, indices);
    res.end("piece");
  });
  const servers = [bee];
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    for (const child of children) { child.kill("SIGKILL"); await once(child, "close"); }
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    rmSync(root, { force: true, recursive: true });
  });
  await once(bee.listen(0, "127.0.0.1"), "listening");
  const address = bee.address();
  assert(address && typeof address !== "string");
  const proxyModule = "../deploy/bee-writer/bee-proxy.mjs";
  const { startProxy } = await import(proxyModule);
  const proxy: Server = startProxy({ writerHost, gatewayHost, deniedBatches: [], batchBindingsFile: join(root, "bindings"),
    sites: [{ id: "fixture", serviceIP, serviceHash: hash(token), feedOwner: owner, allowedOrigins: [origin] }] },
    { beePort: address.port });
  servers.push(proxy);
  await once(proxy, "listening");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(config, plan.config, { mode: 0o600 });
  writeFileSync(auth, token, { mode: 0o600 });
  async function until(condition: () => boolean) {
    for (let i = 0; i < 500 && !condition(); i++) await delay(10);
    assert(condition());
  }
  function start() {
    const child = spawn(process.execPath, [program, config, plan.digest], { env: { ...process.env, RUNTIME_DIRECTORY: directory } });
    children.add(child);
    let log = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", bytes => { log += bytes; });
    const done = once(child, "close").then(([code]) => {
      children.delete(child);
      assert(!log.includes(token));
      return code;
    });
    return { child, done };
  }
  writeFileSync(config, plan.config.replace(owner, "e".repeat(40)));
  assert.equal(await start().done, 1);
  writeFileSync(config, plan.config);
  writeFileSync(auth, "e".repeat(64));
  assert.equal(await start().done, 1);
  writeFileSync(auth, token);
  writeFileSync(join(directory, "unknown"), "keep");
  assert.equal(await start().done, 1);
  assert.equal(readFileSync(join(directory, "unknown"), "utf8"), "keep");
  assert(!existsSync(ready));
  rmSync(join(directory, "unknown"));
  function get(path: string, method = "GET", signal?: AbortSignal) {
    return new Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
      request({ socketPath: join(directory, "community-live-writer.sock"), path, method, signal, agent: false,
        headers: { host: writerHost } }, res => {
        let body = "";
        res.on("data", bytes => { body += bytes; }).on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      }).on("error", reject).end();
    });
  }
  async function boot() {
    const running = start();
    await until(() => existsSync(ready) || running.child.exitCode !== null);
    const raw = readFileSync(ready, "utf8");
    const { graph, bootId, privateLive } = plan.reader(raw);
    const native = renderFullNativeConfig(graph, "serve", bootId, "/fixture/original", graph.socket,
      false, false, false, false, undefined, undefined, privateLive);
    assert(!native.includes("LIVE_SWARM_NODE_AUTH_TOKEN") && !native.includes(auth));
    const value = /name="NATIVE_LIVE_WRITER_JSON",text=("(?:\\.|[^"\\])*")/.exec(native);
    assert(value);
    const identity = JSON.parse(JSON.parse(value[1]!));
    assert.equal(identity.bootId, bootId);
    const proof = await get("/pirate-writer/identity", "HEAD");
    assert.equal(proof.status, 204);
    assert.equal(proof.headers["x-pirate-writer-lifetime"], hashJson(identity));
    assert.throws(() => plan.reader(raw.replace(owner, "f".repeat(40))));
    assert.throws(() => plan.reader(JSON.stringify({ ...JSON.parse(raw), bootId: "" })));
    return { ...running, bootId };
  }
  const first = await boot();
  assert.equal((await get(chunk)).body, "piece");
  assert.equal((await get(feed)).headers["swarm-feed-index"], indices["swarm-feed-index"]);
  assert.equal((await get(media, "POST")).status, 405);
  for (const path of ["/stamps/" + reference, "/wallet", feed.replace(owner, "e".repeat(40))])
    assert.equal((await get(path)).status, 403);
  assert.deepEqual(calls, ["GET " + chunk, "GET " + feed]);
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const pending = Promise.allSettled(Array.from({ length: 16 }, () => get(media, "GET", controller.signal)));
    await until(() => waiting === 16);
    assert.equal((await get(chunk)).status, 429);
    if (cancel) controller.abort();
    for (const result of await pending) {
      if (cancel) assert.equal(result.status, "rejected");
      else { assert(result.status === "fulfilled"); assert.equal(result.value.status, 504); }
    }
    await until(() => waiting === 0);
    assert.equal((await get(chunk)).body, "piece");
  }
  first.child.kill("SIGTERM");
  assert.equal(await first.done, 0);
  rmSync(directory, { recursive: true });
  mkdirSync(directory, { mode: 0o700 });
  const next = await boot();
  assert.notEqual(next.bootId, first.bootId);
  next.child.kill("SIGTERM");
  assert.equal(await next.done, 0);
});
