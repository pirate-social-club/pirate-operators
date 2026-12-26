// A missing service, a stale peer after restart, or a reply completed after
// retirement must never expose media, send to public Bee, or open an order.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PrivateKey } from "@ethersphere/bee-js";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const nodeUrl = "https://writer.invalid", gatewayUrl = "https://playback.invalid";
const feed = hashText("public test fixture only").slice(2);
const feedOwner = new PrivateKey(feed).publicKey().address().toHex();
const reference = h("b").slice(2), object = "/bzz/" + reference + "/";
const service = "community-live-writer";
const header = "x-pirate-writer-lifetime";
const probe = "/pirate-writer/identity";

async function installation() {
  const { profile, config } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { communityId, installationId } = config, origin = config.app.origin;
  const deployment = { schema: "pirate.community-deployment/2", origin, name: config.app.label,
    planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
    ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
    directoryProfile: web2ProfileDocument(profile), freshness: { maxSafeBlockAgeSeconds: "300" },
    posts: { address: config.postsContract, runtimeCodeHash: hashText("synthetic posts code"), deploymentBlock: "50" } };
  const scope = "a".repeat(64), host = "synthetic-host";
  const original = { record: { body: { generation: 1, installationId: host, durableScope: scope,
    draft: { deployment, origin, enrollment: { communityId, installationId } } } } };
  const endpoints = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const { graph } = applyWeb2LiveToGraph({
    installationId: host, durableScope: scope, releaseRoot: "/fixture/release", schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: { database: "/fixture/db", objects: "/fixture/objects", jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler", readiness: "/fixture/readback" },
    socket: "/fixture/control.sock", applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope }, maintenanceConfiguration: { scope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(deployment), allowedOrigins: [nodeUrl, ...endpoints],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/secrets/tls", certificateFile: "/fixture/secrets/cert" },
    migrationPlanFile: "/fixture/plan.json", probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/secrets/readback",
  }, { schema: "pirate.web2-live-policy/1", enabled: true, paidOwner: a("2"), hostWallet: a("1"),
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, feedKeyFile: "/fixture/feed", gnosisRpcUrls: endpoints });
  const selected = { generation: 1, originalDigest: nativeDigest(original), feedOwner };
  function render(boot: string, option: typeof selected | undefined, source: NativeGraph = graph) {
    return renderFullNativeConfig(source, "serve", boot, "/fixture/original", source.socket,
      true, false, false, false, undefined, undefined, option);
  }
  return { graph, render, selected, config, origin, communityId, original };
}

test("private Live native configuration reserves the socket for the application alone", async () => {
  const { graph, render, selected } = await installation(), boot = "1".repeat(64);
  const plain = render(boot, undefined), local = render(boot, selected);
  assert(!plain.includes(service));
  assert(local.includes('(name="community-live-writer",external=(address="unix:/fixture/secrets/community-live-writer.sock",http=()))'));
  assert.equal(local.split('service="community-live-writer"').length, 2);
  assert.equal(local.slice(local.indexOf("sockets=[")), plain.slice(plain.indexOf("sockets=[")));
  assert(!local.includes('(name="LIVE_SWARM_NODE_URL",'));
  const egress = (text: string) => text.slice(text.indexOf('(name="egress",worker='), text.indexOf('(name="deny",worker='));
  assert.equal(egress(local), egress(plain));
  for (const name of ["NATIVE_LIVE_WRITER_JSON", "COMMUNITY_LIVE_WRITER_SERVICE", "LIVE_PRIVATE_WRITER"]) {
    assert.throws(() => render(boot, selected, { ...graph, secretBindings: [...graph.secretBindings, { name, path: "/fixture/shadow" }] }));
    assert.throws(() => render(boot, selected, { ...graph, applicationBindings: [...graph.applicationBindings, { name, text: "shadow" }] }));
  }
  assert.throws(() => render(boot, selected, { ...graph, actors: [{ service: "other", module: "other.mjs",
    role: "jobs", namespaces: [], bindings: [{ name: "OTHER", service }] }] }));
  assert.throws(() => render(boot, selected, { ...graph, applicationBindings: [{ name: "OTHER", service }] }));
});

// Simulate the already verified original, Directory answer and unrelated
// publisher ports. Keep the D1 original check, Linux entry, installed Live
// composition, HTTP handlers, publication journal and service fetch real.
test("private Live installed media read, restart, replacement and retirement through body completion",
  { timeout: 90_000 }, async t => {
  const { render, selected, config, origin, communityId, original } = await installation();
  const app = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import linux from "./services/linux-community.ts";
      export default { fetch(request, env) { return linux.fetch(request, env); } };
    ` },
    bundle: true, platform: "browser", format: "esm", target: "es2024", external: ["node:*"], write: false,
    plugins: [{ name: "synthetic-installation", setup(builder) {
      builder.onLoad({ filter: /web2-native-business-binding\.ts$/ }, () => ({ contents: `
        export const web2NativeOriginal = async raw => JSON.parse(raw);
        export const web2NativeUpgrade = async () => { throw Error("unexpected upgrade"); };
      ` }));
      builder.onLoad({ filter: /community-web2-configuration-cache\.ts$/ }, () => ({ contents: `
        export const readAndCacheWeb2Configuration = async () => ({ eligibility: {status:"available"},
          history: [${JSON.stringify(config)}] });
      ` }));
      builder.onResolve({ filter: /first-song-runtime\.ts$/ }, args =>
        args.importer.endsWith("/community-application.ts") ? { path: "publisher", namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
        export * from "./services/first-song-runtime.ts";
        export const firstSongRuntime = () => ({});
      ` }));
    } }],
  });
  const root = await mkdtemp(join(tmpdir(), "private-live-"));
  let worker: Miniflare | undefined, current = "", active = "", publicRead = false;
  t.after(async () => { await worker?.dispose(); await rm(root, { recursive: true, force: true }); });
  const outside: string[] = [], denied: string[] = [], reads: string[] = [];
  let delay: "headers" | "body" | undefined;
  let arrived = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>();
  async function peer(request: LocalRequest) {
    const path = new URL(request.url).pathname;
    if (["authorization", "cookie", "origin", header].some(key => request.headers.has(key)) ||
        !(request.method === "HEAD" && path === probe || request.method === "GET" && path === object)) {
      denied.push(request.method + " " + path);
      return new LocalResponse(null, { status: 403 });
    }
    const headers = { [header]: active };
    if (path === probe) return new LocalResponse(null, { status: 204, headers });
    reads.push(path);
    if (delay === "headers") { arrived.resolve(); await hold.promise; }
    if (delay === "body") {
      const stream = new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(new TextEncoder().encode("piece"));
        arrived.resolve();
        await hold.promise;
        controller.close();
      } });
      return new LocalResponse(stream as unknown as ConstructorParameters<typeof LocalResponse>[0], { headers });
    }
    return new LocalResponse("piece", { headers });
  }
  async function boot(id: string, mode: "private" | "missing" | "public" = "private", override = {}, option = selected) {
    await worker?.dispose();
    const rendered = render(id.repeat(64), mode === "public" ? undefined : option);
    const application = rendered.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
    const bindings: Record<string, string> = { LIVE_SWARM_FEED_PRIVATE_KEY: feed,
      NATIVE_APPLICATION_ORIGINAL_JSON: canonical(original) };
    for (const match of application.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
      bindings[match[1]!] = JSON.parse(match[2]!);
    const serviceBound = application.includes('(name="COMMUNITY_LIVE_WRITER_SERVICE",service="community-live-writer")');
    publicRead = mode === "public";
    current = bindings.NATIVE_LIVE_WRITER_JSON ? hashJson(JSON.parse(bindings.NATIVE_LIVE_WRITER_JSON)) : "";
    worker = new Miniflare({
      cf: false, modules: true, script: app.outputFiles[0]!.text, compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "site" }, d1Persist: root, r2Buckets: ["MEDIA"],
      bindings: { ...bindings, ...override },
      serviceBindings: serviceBound && mode !== "missing" ? { COMMUNITY_LIVE_WRITER_SERVICE: peer } : {},
      outboundService: async (request: LocalRequest) => {
        outside.push(request.method + " " + request.url);
        return new LocalResponse("public", { status: publicRead ? 200 : 503 });
      },
    });
    return worker;
  }
  const runtime = await communityRuntime({ runtime: await boot("1") }), db = runtime.db;
  const now = Date.now(), postId = h("a"), broadcast = {
    schema: "pirate.community-live-broadcast/1", id: "00000000-0000-4000-8000-000000000001",
    setupId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
    communityId, postId, slug: "harbor-set", postPath: "/posts/harbor-set/", title: "Harbor set", state: "live",
    startedAtMs: now, replayUntilMs: now + 72 * 3_600_000, playlistPath: "live.m3u8",
    mediaTransport: "swarm", createdAtMs: now, updatedAtMs: now,
  };
  await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
  await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
  await db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)).run();
  await db.prepare(`INSERT INTO live_broadcasts
    (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,'live',?,?,?,?)`).bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId,
      postId, broadcast.slug, JSON.stringify(broadcast), now, now, now).run();
  await db.prepare(`INSERT INTO live_swarm_publication_events
    (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,reference)
    VALUES (?,?,1,'segment-1.m4s','media','confirmed',5,?,?)`).bind(communityId, broadcast.id, now, reference).run();
  const path = "/api/public/live/" + postId + "/segment-1.m4s";
  async function read(expected: number, body = "piece", route = path, method = "GET") {
    const response = await worker!.dispatchFetch(origin + route, { method, headers: { [header]: current, cookie: "test=1" } });
    const text = await response.text();
    assert.equal(response.status, expected, text);
    if (expected === 200) assert.equal(text, body);
    else assert(!text.includes("piece"));
    assert(!response.headers.has(header));
  }
  active = current;
  await read(200);
  assert.deepEqual(reads, [object]);
  await boot("2");
  assert.notEqual(current, active);
  await read(503);
  assert.equal(reads.length, 1);
  active = current;
  await read(200);
  for (delay of ["headers", "body"] as const) {
    arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
    const pending = read(503);
    await Promise.race([arrived.promise, pending.then(() => assert.fail("peer not reached"))]);
    active = "retired";
    hold.resolve();
    await pending;
    active = current;
  }
  delay = undefined;
  await read(503, "", "/api/live/setup");
  await read(503, "", "/api/live/setup", "POST");
  await read(503, "", "/api/public/live-payment/" + reference);
  await boot("3", "missing");
  await read(503);
  await read(503, "", "/api/live/setup", "POST");
  await boot("4", "private", { LIVE_PAID_OWNER: a("3") });
  active = current;
  await read(503);
  await read(503, "", "/api/live/setup", "POST");
  await boot("5", "private", { NATIVE_LIVE_WRITER_JSON: "" });
  await read(503);
  await boot("8", "private", {}, { ...selected, generation: 2 });
  active = current;
  await read(503);
  await boot("9", "private", {}, { ...selected, feedOwner: a("9").slice(2) });
  active = current;
  await read(503);
  await boot("6");
  active = current;
  const restarted = await worker!.getD1Database("DB");
  await restarted.prepare("UPDATE native_application_original SET original_digest='changed'").run();
  await read(503);
  await restarted.prepare("UPDATE native_application_original SET original_digest=?").bind(nativeDigest(original)).run();
  assert.equal(await restarted.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)"), 0);
  assert.equal(reads.length, 4);
  assert.deepEqual(denied, []);
  assert.deepEqual(outside, []);
  await boot("7", "public");
  await read(200, "public");
  assert.deepEqual(outside, ["GET " + nodeUrl + object]);
});
