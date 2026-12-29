// Synthetic verified launcher inputs. Run the actual executable, Unix listener,
// local writer proxy and native renderer. Only the Bee behind the proxy is fake.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as listen, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { WRITER_PORT } from "../deploy/linux/writer-ingress.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { hashJson } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { authorUnits, playbackUnits, preparePrivateLiveService } from "../deploy/linux/private-live-service.ts";

const writerToken = "d".repeat(64), token = "a".repeat(64), owner = "b".repeat(40), reference = "c".repeat(64);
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
    swarmGatewayUrl: "https://" + gatewayHost, feedKeyFile: join(runtime, "inputs/feed"),
    nodeAuthTokenFile: join(runtime, "inputs/auth") };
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
  const identities = { hostname: site, durableScope, communityId, swarmTokenSha256: hash(writerToken),
    addresses: { "live-feed": "0x" + owner } };
  return { graph: applyWeb2LiveToGraph(base, live).graph, policy, original, activePlan: structuredClone(activePlan),
    originalDigest: nativeDigest(original), identities,
    playbackTokenFile: join(runtime, "../playback"),
    admission: { site, origin, serviceIP, feedOwner: "0x" + owner, serviceHash: hash(writerToken), playbackHash: hash(token) } };
}
function prepare(input: ReturnType<typeof installation>) {
  return preparePrivateLiveService(input as unknown as Parameters<typeof preparePrivateLiveService>[0]);
}

test("the supervised reader selector and private boot address change together", () => {
  const plan = prepare(installation("/run/fixture", 1000));
  const identity = { ...JSON.parse(plan.config).identity, bootId: "9".repeat(64) };
  const { graph, bootId, privateLive } = plan.reader(JSON.stringify(identity));
  function render(extra: object) {
    const config = renderFullNativeConfig(graph, "serve", bootId, "/fixture/original",
      "/run/fixture/boot-123456/serve.sock", false, false, false, false, undefined, undefined,
      { ...privateLive, ...extra });
    const value = /name="NATIVE_LIVE_WRITER_JSON",text=("(?:\\.|[^"\\])*")/.exec(config);
    const address = /name="community-live-writer",external=\(address="unix:([^"]+)"/.exec(config);
    assert(value && address);
    return { address: address[1], binding: JSON.parse(JSON.parse(value[1]!)) };
  }
  for (const name of ["community-live-writer", "community-live-author"]) {
    const service = name === "community-live-author" ? "COMMUNITY_LIVE_AUTHOR_SERVICE" : "COMMUNITY_LIVE_WRITER_SERVICE";
    for (const binding of [{ name: service, text: "alias" }, { name: "ALIAS", service: name },
      { name: "ALIAS", durable: { service: name, className: "Alias" } }]) {
      const changed = structuredClone(graph);
      changed.applicationBindings.push(binding);
      assert.throws(() => renderFullNativeConfig(changed, "initialize"), /reserved_private_live_binding/);
    }
    const changed = structuredClone(graph);
    changed.secretBindings.push({ name: service, path: "/fixture/secret" });
    assert.throws(() => renderFullNativeConfig(changed, "initialize"), /reserved_private_live_binding/);
  }
  assert.deepEqual(render({}), { address: "/run/fixture/private-live/community-live-writer.sock", binding: identity });
  assert.deepEqual(render({ bootLocal: true }), { address: "/run/fixture/boot-123456/live.sock",
    binding: { ...identity, bootLocal: true } });
  for (const bootLocal of [false, null, undefined, 1, "true", {}]) assert.throws(() => render({ bootLocal }));
});

test("only matching installed authority yields an uninstalled peer unit for the private child", () => {
  const fixture = () => installation("/run/fixture", 1000);
  const plan = prepare(fixture());
  const args = { node: "/fixture/node", program: "/fixture/" + program, configPath: "/fixture/service.json" };
  const unit = plan.unit(args).split("\n");
  for (const line of ["User=1000", "RuntimeDirectory=fixture/private-live", "RuntimeDirectoryMode=0700",
    "RuntimeDirectoryPreserve=no", "OOMScoreAdjust=900", "Restart=no", "InaccessiblePaths=/run/fixture/inputs",
    "ExecStart=!/usr/bin/unshare --pid --fork --mount-proc /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups --bounding-set=-all " +
      [args.node, args.program, args.configPath, plan.digest].join(" ")]) assert(unit.includes(line), line);
  const privatePolicy = {
    installationId: "fixture-host", nativeRuntimeDirectory: "/run/fixture",
    target: { stateRoot: "/var/lib/fixture", containers: [{ key: "application", user: "1000:1000",
      mounts: [{ source: "/run/pirate-live-author/fixture-host", target: "/run/pirate-live-author/fixture-host", readOnly: true }] }] },
    graph: { releaseRoot: "/fixture/release" },
    live: { enabled: true, paidOwner: "0x" + "4".repeat(40), privateWriter: {}, feedKeyFile: "/var/lib/fixture/inputs/feed" },
  } as unknown as Parameters<typeof playbackUnits>[0];
  assert(playbackUnits(privatePolicy, "1".repeat(64)).service.split("\n").includes("OOMScoreAdjust=900"));
  assert(authorUnits(privatePolicy, "2".repeat(64)).service.split("\n").includes("OOMScoreAdjust=900"));
  assert(!unit.includes("[Install]") && !unit.join("").includes(token) && !plan.config.includes(token));
  assert(!unit.join("").includes(writerToken) && !plan.config.includes(writerToken));
  assert.throws(() => plan.unit({ ...args, configPath: "/fixture/a\nUser=root" }));
  assert.throws(() => prepare(installation("/run/" + "x".repeat(80), 1000)));
  const changes: Array<(input: ReturnType<typeof fixture>) => void> = [
    x => { x.admission.playbackHash = x.admission.serviceHash; }, x => { x.admission.playbackHash = ""; },
    x => { x.playbackTokenFile = "/run/fixture/playback"; },
    x => { x.playbackTokenFile = x.policy.live.nodeAuthTokenFile; },
    x => { x.playbackTokenFile = x.policy.live.feedKeyFile; },
    x => { x.playbackTokenFile = "/run/fixture/../inputs/auth"; },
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
  const parent = mkdtempSync(join(tmpdir(), "live-")), root = join(parent, "runtime"), directory = join(root, "private-live");
  mkdirSync(root, { mode: 0o700 });
  const config = join(parent, "service.json"), ready = join(directory, "reader.json");
  const input = installation(root, process.geteuid!()), plan = prepare(input);
  const auth = input.playbackTokenFile, writerAuth = input.policy.live.nodeAuthTokenFile;
  const playlist = "/bzz/" + "1".repeat(64) + "/", segment = "/bzz/" + "2".repeat(64) + "/";
  const manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n" + segment + "\n#EXT-X-ENDLIST\n";
  const bytes = Buffer.from([0, 0, 0, 10, 109, 100, 97, 116, 255, 128]);
  const calls: string[] = [];
  let waiting = 0;
  const bee = createServer((req, res) => {
    assert(!req.headers.authorization && !req.headers["x-real-ip"]);
    calls.push(req.method + " " + req.url);
    if (req.url === playlist) {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "content-length": manifest.length });
      res.write(manifest.slice(0, 8));
      res.end(manifest.slice(8));
      return;
    }
    if (req.url === segment) {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.write(bytes.subarray(0, 8));
      res.end(bytes.subarray(8));
      return;
    }
    if (req.url === media) {
      waiting++;
      res.once("close", () => { waiting--; });
      return;
    }
    if (req.url?.startsWith("/stamps/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ batchID: req.url.slice(8), exists: true, usable: true }));
      return;
    }
    if (req.url?.startsWith("/feeds/")) res.writeHead(200, indices);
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
    if (existsSync(join(root, "inputs"))) chmodSync(join(root, "inputs"), 0o700);
    rmSync(parent, { force: true, recursive: true });
  });
  await once(bee.listen(0, "127.0.0.1"), "listening");
  const address = bee.address();
  assert(address && typeof address !== "string");
  const proxyModule = "../deploy/bee-writer/bee-proxy.mjs";
  const { startProxy } = await import(proxyModule);
  const pins = { writerHost, gatewayHost, deniedBatches: [], batchBindingsFile: join(root, "bindings") };
  writeFileSync(pins.batchBindingsFile, '{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}', { mode: 0o600 });
  const current = { id: "fixture", serviceIP, serviceHash: hash(writerToken), playbackHash: hash(token),
    feedOwner: owner, allowedOrigins: [origin] };
  const older = { id: "older", serviceIP, serviceHash: hash("x".repeat(64)), feedOwner: "9".repeat(40),
    allowedOrigins: ["https://older.invalid"] };
  for (const playbackHash of [current.serviceHash, older.serviceHash, "0".repeat(64), "bad"])
    assert.throws(() => startProxy({ ...pins, sites: [{ ...current, playbackHash }, older] }), /invalid_public_pins/);
  assert.throws(() => startProxy({ ...pins, sites: [current, { ...older, playbackHash: current.playbackHash }] }),
    /invalid_public_pins/);
  const second = { ...current, id: "second", feedOwner: "8".repeat(40), serviceHash: hash("y".repeat(64)),
    playbackHash: hash("z".repeat(64)), allowedOrigins: ["https://second.invalid"] };
  const proxy: Server = startProxy({ ...pins, sites: [current, older, second] }, { beePort: address.port });
  servers.push(proxy);
  await once(proxy, "listening");
  function direct(path: string, bearer = token, method = "GET", headers: import("node:http").OutgoingHttpHeaders = {}) {
    return new Promise<number>((resolve, reject) => {
      request({ host: "127.0.0.1", port: WRITER_PORT, path, method, agent: false,
        headers: { host: writerHost, "x-real-ip": serviceIP, authorization: "Bearer " + bearer, ...headers } }, res => {
        res.resume().on("end", () => resolve(res.statusCode!));
      }).on("error", reject).end(method === "POST" && !path.includes("bindings-check") ? "sample" : undefined);
    });
  }
  for (const path of ["/health", "/addresses", "/stamps/" + reference, feed.replace(owner, older.feedOwner), chunk + "?x"])
    assert.equal(await direct(path), 403);
  assert.equal(await direct(chunk, token, "HEAD"), 403);
  assert.equal(await direct(chunk, token, "GET", { "x-real-ip": "192.0.2.10" }), 403);
  assert.equal(await direct(segment, token, "GET", { host: gatewayHost }), 403);
  assert.equal(await direct("/pirate-writer/bindings-check", token, "POST"), 403);
  const upload = (bearer: string) => direct("/bzz?name=segment-1.m4s", bearer, "POST",
    { "swarm-postage-batch-id": reference, "content-type": "video/mp4" });
  assert.equal(await upload(token), 403);
  const statuses = ["/health", "/readiness", "/addresses", "/chainstate", "/peers"];
  const uploads = (feedOwner: string) => [
    ...["segment-1", "init", "init-r2"].map(name => ["/bzz?name=" + name + ".m4s", "video/mp4"] as const),
    ["/bzz?name=playlist-7.m3u8", "application/vnd.apple.mpegurl"],
    ["/soc/" + feedOwner + "/" + reference + "?sig=" + "1".repeat(130), "application/octet-stream"],
  ] as const;
  const post = (bearer: string, path: string, type: string, batch = reference) =>
    direct(path, bearer, "POST", { "swarm-postage-batch-id": batch, "content-type": type });
  const untouched = readFileSync(pins.batchBindingsFile);
  for (const path of [...statuses, "/wallet"]) assert.equal(await direct(path), 403);
  for (const [path, type] of uploads(owner)) assert.equal(await post(token, path, type), 403);
  for (const bearer of [writerToken, token]) {
    assert.equal(await direct(chunk, bearer, "HEAD"), 403);
    assert.equal(await direct(chunk.replace("c", "%63"), bearer), 400);
    assert.equal(await direct(chunk, bearer, "GET", { "x-real-ip": [serviceIP, serviceIP] }), 400);
    for (const headers of [{ range: "bytes=0-1" }, { origin }, { "swarm-pin": "true" }])
      assert.equal(await direct(chunk, bearer, "GET", headers), 403);
  }
  assert.deepEqual(readFileSync(pins.batchBindingsFile), untouched);
  assert.deepEqual(calls, []);
  assert.equal(await direct("/health", "x".repeat(64)), 200);
  assert.equal(await direct("/pirate-writer/bindings-check", writerToken, "POST"), 200);
  assert.equal(await upload(writerToken), 200);
  assert.deepEqual(calls.splice(0), ["GET /health", "GET /stamps/" + reference, "POST /bzz?name=segment-1.m4s"]);
  assert.equal(JSON.parse(readFileSync(pins.batchBindingsFile, "utf8")).bindings[reference].site, current.id);
  for (const [bearer, entry, batch] of [[writerToken, current, reference], ["x".repeat(64), older, "7".repeat(64)]] as const) {
    for (const path of [segment, chunk, feed.replace(owner, entry.feedOwner), ...statuses])
      assert.equal(await direct(path, bearer), 200, path);
    for (const [path, type] of uploads(entry.feedOwner)) {
      assert.equal(await post(bearer, path, type, batch), 200);
      assert.deepEqual(calls.slice(-2), ["GET /stamps/" + batch, "POST " + path]);
    }
    assert.equal(JSON.parse(readFileSync(pins.batchBindingsFile, "utf8")).bindings[batch].site, entry.id);
  }
  calls.length = 0;
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(config, plan.config, { mode: 0o600 });
  writeFileSync(auth, token, { mode: 0o600 });
  async function until(condition: () => boolean) {
    for (let i = 0; i < 500 && !condition(); i++) await delay(10);
    assert(condition());
  }
  const inputs = join(root, "inputs");
  // A capability-free process cannot traverse a private runner home.
  // Give it a read-only view of the checkout inside its mount namespace.
  const source = join(parent, "source");
  mkdirSync(source, { mode: 0o700 });
  function start(isolate = true, privatePids = true, control?: Socket) {
    const actual = existsSync(auth) ? readFileSync(auth, "utf8") : undefined;
    const env = { ...process.env, RUNTIME_DIRECTORY: directory };
    const args = [program, config, plan.digest, ...(control ? ["--paired"] : [])];
    const stdio: (Socket | "pipe")[] = [control ?? "pipe", "pipe", "pipe"];
    // Model the unit's inaccessible inputs directory. The hosted root runner needs a private mount.
    const map = process.geteuid!() === 0 ? [] : ["--user", "--map-current-user", "--keep-caps"];
    const child = isolate
      ? spawn("unshare", [...map, "--mount", ...(privatePids ? ["--pid", "--fork", "--kill-child", "--mount-proc"] : []), "sh", "-ec",
        'mount -t tmpfs -o mode=000 none "$1" || { rc=$?; echo live-input-mask >&2 || :; exit "$rc"; }; ' +
        'mount --bind "$PWD" "$2" || { rc=$?; echo live-checkout-bind >&2 || :; exit "$rc"; }; ' +
        'mount -o remount,bind,ro "$2" || { rc=$?; echo live-read-only-remount >&2 || :; exit "$rc"; }; ' +
        'cd "$2"; shift 2; exec setpriv --no-new-privs --bounding-set=-all "$@"',
        "sh", inputs, source, process.execPath, ...args], { env, stdio })
      : spawn(process.execPath, args, { env });
    children.add(child);
    let log = "";
    for (const pipe of [child.stdout, child.stderr]) pipe!.on("data", bytes => { log += bytes; });
    const done = once(child, "close").then(([code]) => {
      children.delete(child);
      assert(!log.includes(token) && (!actual || !log.includes(actual)) && !log.includes(writerToken));
      return code;
    });
    function signal(name: NodeJS.Signals) {
      const pid = Number(readFileSync("/proc/" + child.pid + "/task/" + child.pid + "/children", "utf8").trim());
      assert(pid > 1);
      return process.kill(pid, name);
    }
    function failure() {
      const reason = /permission denied|\bEACCES\b/i.test(log) ? " (permission denied)" :
        /operation not permitted|\bEPERM\b/i.test(log) ? " (operation not permitted)" : "";
      // The mount utility can write its own diagnostic before the shell marks the failed step.
      for (const tag of ["live-input-mask", "live-checkout-bind", "live-read-only-remount"])
        if (log.includes(tag + "\n")) return tag + reason;
      const first = log.match(/private_live_service_failed [a-z]+|EACCES|EPERM|ERR_MODULE_NOT_FOUND|mount:|setpriv:|unshare:/)?.[0];
      for (const stage of ["configuration", "mount", "pid", "mountinfo", "privileges", "access", "credential", "listen"]) {
        const category = "private_live_service_failed " + stage;
        if (first === category) return category;
      }
      for (const command of ["mount", "setpriv", "unshare"])
        if (first === command + ":") return command + reason;
      for (const code of ["EACCES", "EPERM", "ERR_MODULE_NOT_FOUND"])
        if (first === code) return code;
      return "unknown";
    }
    return { child, done, signal, failure };
  }
  // Refuse a missing isolation boundary even with the correct playback credential.
  mkdirSync(inputs, { mode: 0o700 });
  writeFileSync(writerAuth, writerToken, { mode: 0o600 });
  const exposed = start(false);
  assert.equal(await exposed.done, 1);
  assert.equal(exposed.failure(), "private_live_service_failed mount");
  assert(!existsSync(ready));
  if (process.geteuid!() !== 0) chmodSync(inputs, 0);
  if (process.geteuid!() === 0) {
    const bare = start(true, false);
    await until(() => existsSync(ready) || bare.child.exitCode !== null);
    assert(!existsSync(ready), "a masked directory alone cannot authorize a peer");
    assert.equal(await bare.done, 1);
    assert.equal(bare.failure(), "private_live_service_failed pid");
  }
  writeFileSync(config, plan.config.replace(owner, "e".repeat(40)));
  const changedConfig = start();
  const changedExit = await changedConfig.done;
  assert.equal(changedExit, 1, changedExit === 1 ? undefined : changedConfig.failure());
  writeFileSync(config, plan.config);
  writeFileSync(auth, "e".repeat(64));
  const denied = start();
  assert.equal(await denied.done, 1);
  assert.equal(denied.failure(), "private_live_service_failed credential");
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
        res.setEncoding("latin1");
        let body = "";
        res.on("data", bytes => { body += bytes; }).on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      }).on("error", reject).end();
    });
  }
  async function boot() {
    const running = start();
    await until(() => existsSync(ready) || running.child.exitCode !== null);
    if (!existsSync(ready)) {
      const code = await running.done;
      assert.fail("reader missing after peer exit " + code + " at " + running.failure());
    }
    const raw = readFileSync(ready, "utf8");
    const { graph, bootId, privateLive } = plan.reader(raw);
    const native = renderFullNativeConfig(graph, "serve", bootId, "/fixture/original", graph.socket,
      false, false, false, false, undefined, undefined, privateLive);
    assert(!native.includes("LIVE_SWARM_NODE_AUTH_TOKEN") && !native.includes(auth) && !native.includes(writerAuth) && !raw.includes(token));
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
  const list = await get(playlist);
  assert.equal(list.status, 200);
  assert.equal(list.body, manifest);
  const part = await get(list.body.split("\n")[3]!);
  assert.equal(part.status, 200);
  assert.deepEqual(Buffer.from(part.body, "latin1"), bytes);
  assert.deepEqual(calls.slice(2), ["GET " + playlist, "GET " + segment]);
  // Refill the entire pool after both cancellation and expiry.
  for (const cancel of [true, false, true]) {
    const controller = new AbortController();
    const pending = Promise.allSettled(Array.from({ length: 16 }, () => get(media, "GET", controller.signal)));
    await until(() => waiting === 16);
    assert.equal((await get(chunk)).status, 429);
    assert.equal(await direct(chunk), 429);
    assert.equal(await direct("/stamps/" + reference, writerToken), 200);
    if (cancel) {
      assert.equal(await direct(feed.replace(owner, second.feedOwner), "z".repeat(64)), 200);
      assert.equal(await direct(feed, "z".repeat(64)), 403);
      assert.equal(await direct("/pirate-writer/bindings-check", writerToken, "POST"), 200);
      assert.equal(await upload(writerToken), 200);
      for (const [method, range, status] of [["GET", false, 200], ["HEAD", false, 200], ["GET", true, 206]] as const) {
        const seen = await new Promise<number>((resolve, reject) => {
          request({ host: "127.0.0.1", port: WRITER_PORT, path: segment, method, agent: false,
            headers: { host: gatewayHost, "x-real-ip": serviceIP, origin, ...(range && { range: "bytes=0-1" }) } },
          res => res.resume().on("end", () => resolve(res.statusCode!))).on("error", reject).end();
        });
        assert.equal(seen, status);
      }
      assert.equal(await direct(chunk), 429);
      controller.abort();
    }
    for (const result of await pending) {
      if (cancel) assert.equal(result.status, "rejected");
      else { assert(result.status === "fulfilled"); assert.equal(result.value.status, 504); }
    }
    await until(() => waiting === 0);
    assert.equal((await get(chunk)).body, "piece");
  }
  first.signal("SIGTERM");
  assert.equal(await first.done, 0);
  rmSync(directory, { recursive: true });
  mkdirSync(directory, { mode: 0o700 });
  const next = await boot();
  assert.notEqual(next.bootId, first.bootId);
  assert.equal((await get(playlist)).body, manifest);
  next.signal("SIGTERM");
  assert.equal(await next.done, 0);

  // Model only systemd Accept=yes and cleanup after exit. The launcher,
  // isolated peer, lifetime, known whole read and cancellation are real.
  const modulePath = "../deploy/linux/private-live-launcher.ts";
  const { openPrivatePlayback } = await import(modulePath);
  let active: ReturnType<typeof start> | undefined;
  const supervisor = listen(socket => {
    assert(!active);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { mode: 0o700 });
    const peer = active = start(true, true, socket);
    socket.destroy();
    void peer.done.then(() => { active = undefined; });
  });
  await once(supervisor.listen(join(root, "private-live.sock")), "listening");
  t.after(() => { supervisor.close(); });
  const expected = JSON.parse(plan.config).identity;
  const open = (digest = hash(bytes), identity = expected) =>
    openPrivatePlayback(root, identity, { probeReference: "2".repeat(64), probeSha256: digest });
  await assert.rejects(open(hash("wrong")));
  await until(() => !active);
  await assert.rejects(open(hash(bytes), { ...expected, generation: 2 }));
  await until(() => !active);
  // An interrupted handoff leaves only the original private file. Never
  // fall back to writer auth or reuse the preceding reader's evidence.
  const held = join(parent, "held");
  const inode = statSync(auth).ino;
  renameSync(auth, held);
  await assert.rejects(open());
  await until(() => !active);
  assert(!existsSync(auth) && !existsSync(ready));
  writeFileSync(auth, writerToken, { mode: 0o600, flag: "wx" });
  await assert.rejects(open());
  await until(() => !active);
  assert(!existsSync(ready) && hash(readFileSync(auth)) === hash(writerToken));
  rmSync(auth);
  renameSync(held, auth);
  const session = await open();
  assert.equal(session.bootId, plan.reader(readFileSync(ready, "utf8")).bootId);
  await session.check();
  active!.signal("SIGKILL");
  await session.lost;
  await assert.rejects(session.check());
  await until(() => !active);
  renameSync(auth, held);
  await assert.rejects(open());
  await until(() => !active);
  assert(!existsSync(ready) && !existsSync(auth));
  renameSync(held, auth);
  const recovered = await open();
  assert.equal(statSync(auth).ino, inode);
  assert.equal(hash(readFileSync(auth)), input.admission.playbackHash);
  assert.notEqual(recovered.bootId, session.bootId);
  await recovered.close();
  await until(() => !active);
  assert(!existsSync(join(directory, "community-live-writer.sock")));
});

test("the writer right must stay the same private regular file even with identical bytes", async t => {
  const folder = mkdtempSync(join(tmpdir(), "author-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = "../deploy/bee-writer/private-live-author.ts";
  const { writerRight } = await import(source);
  const { linkSync, symlinkSync } = await import("node:fs");
  const file = join(folder, "right"), other = join(folder, "other");
  const right = (uid = process.getuid!()) => writerRight(file, uid, hash(writerToken));
  await assert.rejects(right()());
  writeFileSync(file, token, { mode: 0o600 });
  await assert.rejects(right()());
  writeFileSync(file, writerToken);
  await assert.rejects(right(process.getuid!() + 1)());
  linkSync(file, other);
  await assert.rejects(right()());
  rmSync(other);
  const check = right();
  await check();
  renameSync(file, other);
  symlinkSync(other, file);
  await assert.rejects(right()());
  rmSync(file);
  writeFileSync(file, writerToken, { mode: 0o600 });
  await assert.rejects(check());
  chmodSync(file, 0o644);
  await assert.rejects(right()());
});
