// A missing service, a stale peer after restart, or a reply completed after
// retirement must never expose media, send to public Bee, or open an order.
// Unexpected 2xx feed replies must not bypass retirement. A viewer needs
// the selected gateway alone, and an upgrade must not revive generation one.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PrivateKey } from "@ethersphere/bee-js";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { gatewayOrigin, gatewayUrl, playbackDirectives } from "../apps/web/live-e2e/fixtures/private-playback.ts";
import { communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const nodeUrl = "https://writer.invalid";
const feed = hashText("public test fixture only").slice(2);
const feedOwner = new PrivateKey(feed).publicKey().address().toHex();
const reference = h("b").slice(2), object = "/bzz/" + reference + "/";
const service = "community-live-writer";
const header = "x-pirate-writer-lifetime";
const readerHeader = "x-pirate-reader-lifetime";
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
    socket: "/run/fixture/control.sock", applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope }, maintenanceConfiguration: { scope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(deployment), allowedOrigins: [nodeUrl, ...endpoints],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/secrets/tls", certificateFile: "/fixture/secrets/cert" },
    migrationPlanFile: "/fixture/plan.json", probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/secrets/readback",
  }, { schema: "pirate.web2-live-policy/1", enabled: true, paidOwner: a("2"), hostWallet: a("1"),
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gatewayUrl, feedKeyFile: "/fixture/feed", gnosisRpcUrls: endpoints });
  const selected = { generation: 1, originalDigest: nativeDigest(original), feedOwner };
  function render(boot: string, option: typeof selected | undefined, source: NativeGraph = graph, upgradeFile?: string) {
    return renderFullNativeConfig(source, "serve", boot, "/fixture/original", "/run/fixture/boot-test/serve.sock",
      true, false, false, false, upgradeFile, undefined, option);
  }
  return { graph, render, selected, config, origin, communityId, original };
}

test("private Live native configuration reserves the socket for the application alone", async () => {
  const { graph, render, selected } = await installation(), boot = "1".repeat(64);
  const plain = render(boot, undefined), local = render(boot, selected);
  assert(!plain.includes(service));
  assert(!local.includes("community-live-author"));
  assert(!local.includes("COMMUNITY_LIVE_AUTHOR_SERVICE"));
  const author = "community-live-author";
  for (const alias of [{ name: "OTHER", service: author },
    { name: "OTHER", durable: { service: author, className: "Alias" } }]) {
    assert.throws(() => render(boot, selected, { ...graph, applicationBindings: [alias] }));
    assert.throws(() => render(boot, selected, { ...graph, actors: [{ service: "other", module: "other.mjs",
      role: "jobs", namespaces: [], bindings: [alias] }] }));
  }
  assert.throws(() => render(boot, selected, { ...graph, actors: [{ service: author, module: "other.mjs",
    role: "jobs", namespaces: [], bindings: [] }] }));
  assert(local.includes('(name="community-live-writer",external=(address="unix:/run/fixture/private-live/community-live-writer.sock",http=()))'));
  assert.equal(local.split('service="community-live-writer"').length, 2);
  assert.equal(local.slice(local.indexOf("sockets=[")), plain.slice(plain.indexOf("sockets=[")));
  assert(!local.includes('(name="LIVE_SWARM_NODE_URL",'));
  const egress = (text: string) => text.slice(text.indexOf('(name="egress",worker='), text.indexOf('(name="deny",worker='));
  assert.equal(egress(local), egress(plain));
  for (const name of ["NATIVE_LIVE_WRITER_JSON", "COMMUNITY_LIVE_WRITER_SERVICE", "COMMUNITY_LIVE_AUTHOR_SERVICE", "LIVE_PRIVATE_WRITER"]) {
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
async function bundle() {
  const site = await installation(), { selected, config, original } = site;
  const upgrade = { originalDigest: selected.originalDigest, record: { body: { generation: 2 } },
    releaseSha256: "e".repeat(64) };
  const upgraded = { ...selected, generation: 2 };
  const replacement = { ...upgrade, record: { body: { generation: 3 } }, releaseSha256: "f".repeat(64) };
  const app = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import linux from "./services/linux-community.ts";
      export default { fetch(request, env) {
        if (request.headers.get("x-fixture-visibility") === "last") {
          // A clone draining to EOF can stall the ready byte on the other
          // branch. Forward one read per pull and signal only after closing
          // the stream that the application is actually reading.
          const service = env.COMMUNITY_LIVE_WRITER_SERVICE, observation = {};
          env = { ...env, observation, COMMUNITY_LIVE_WRITER_SERVICE: { async fetch(read) {
            const reply = await service.fetch(read);
            if (new URL(read.url).pathname !== "/pirate-writer/lifetime" || !reply.body) return reply;
            const source = reply.body.getReader(), closed = Promise.withResolvers();
            observation.closed = closed.promise;
            observation.signal = read.signal;
            return new Response(new ReadableStream({
              async pull(controller) {
                const chunk = await source.read();
                if (!chunk.done) return controller.enqueue(chunk.value);
                controller.close();
                closed.resolve();
              },
              cancel(reason) { return source.cancel(reason); },
            }, { highWaterMark: 0 }), reply);
          } } };
          return linux.fetch(request, env).then(answer => {
            if (observation.refreshed) answer.headers.set("x-fixture-lookup", "after-eof");
            return answer;
          });
        }
        const overlap = request.headers.get("x-fixture-overlap");
        if (overlap === "late" || overlap === "cancel") {
          let heads = 0;
          const service = env.COMMUNITY_LIVE_WRITER_SERVICE;
          env = { ...env, COMMUNITY_LIVE_WRITER_SERVICE: { async fetch(read) {
            if (read.method !== "HEAD" || ++heads !== 4) return service.fetch(read);
            // The first EOF check either observes cancellation or delivers
            // a real refusal after cancellation, with the same boot proof.
            const reply = await service.fetch(read.url, { method: "HEAD" });
            if (overlap === "late") return new Response(null, { status: 503, headers: reply.headers });
            if (!read.signal.aborted)
              await new Promise(resolve => read.signal.addEventListener("abort", resolve, { once: true }));
            throw read.signal.reason;
          } } };
        }
        if (request.headers.get("x-fixture-overlap") === "replacement") {
          env = { ...env, replaceUpgrade() { env.NATIVE_APPLICATION_UPGRADE_JSON = ${JSON.stringify(canonical(replacement))}; } };
        }
        if (request.headers.get("x-fixture-change") === "raw") {
          const service = env.COMMUNITY_LIVE_WRITER_SERVICE;
          env = { ...env, COMMUNITY_LIVE_WRITER_SERVICE: { async fetch(read) {
            const reply = await service.fetch(read);
            if (read.method === "GET") env.NATIVE_LIVE_WRITER_JSON += " ";
            return reply;
          } } };
        }
        return linux.fetch(request, env);
      } };
    ` },
    bundle: true, platform: "browser", format: "esm", target: "es2024", external: ["node:*"], write: false,
    plugins: [{ name: "synthetic-installation", setup(builder) {
      builder.onLoad({ filter: /web2-native-business-binding\.ts$/ }, () => ({ contents: `
        export const web2NativeOriginal = async raw => JSON.parse(raw);
        export const web2NativeUpgrade = async (raw, base) => {
          if (base === ${JSON.stringify(canonical(original))} && raw === ${JSON.stringify(canonical(replacement))})
            return { upgrade: JSON.parse(raw), originalDigest: "${selected.originalDigest}",
              upgradeDigest: "${nativeDigest(replacement)}" };
          if (raw !== ${JSON.stringify(canonical(upgrade))} || base !== ${JSON.stringify(canonical(original))})
            throw Error("unexpected upgrade");
          return { upgrade: JSON.parse(raw), originalDigest: "${selected.originalDigest}",
            upgradeDigest: "${nativeDigest(upgrade)}" };
        };
        export const web2ApplicationReleaseBody = () => { throw Error("unexpected discussion recovery"); };
      ` }));
      builder.onLoad({ filter: /community-web2-configuration-cache\.ts$/ }, () => ({ contents: `
        export const readAndCacheWeb2Configuration = async () => ({ eligibility: {status:"available"},
          history: [${JSON.stringify(config)}] });
      ` }));
      builder.onResolve({ filter: /community-application\.ts$/ }, args =>
        args.importer.endsWith("/linux-community.ts") ? { path: "entry", namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /^entry$/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
        export * from "./services/community-application.ts";
        import { communityFetch as serve } from "./services/community-application.ts";
        export async function communityFetch(request, env, ...rest) {
          let atVersion, firstBody, failure;
          const overlap = request.headers.get("x-fixture-overlap");
          if (overlap && overlap !== "late" && overlap !== "cancel") {
            // Observe the first stream's failure before releasing the verified retry.
            // Make the old at-version observation deterministic. The late
            // and cancellation cases below use independent barriers instead.
            const writer = env.LIVE_PRIVATE_WRITER.current(), fetch = writer.fetch;
            writer.fetch = async read => {
              const response = await fetch.call(writer, read);
              firstBody ??= response.clone().arrayBuffer().catch(error => { failure = error.message; });
              return response;
            };
          }
          if (overlap) {
            const bucket = env.MEDIA;
            env = { ...env, MEDIA: { async get(key) {
              if (key.endsWith("/swarm-version/00000002/live.m3u8")) {
                env.replaceUpgrade?.();
                await env.VERSION_GATE.fetch("https://fixture.invalid/version");
                await firstBody;
                const version = await bucket.get(key);
                atVersion = env.LIVE_PRIVATE_WRITER.current() ? "current" : "retired";
                return version;
              }
              return bucket.get(key);
            } } };
          }
          if (request.headers.has("x-fixture-visibility")) {
            // Hold the real query on either side of the completion proof.
            let queries = 0;
            const db = env.DB;
            env = { ...env, DB: new Proxy(db, { get(target, key) {
              if (key !== "prepare") {
                const value = target[key];
                return typeof value === "function" ? value.bind(target) : value;
              }
              return sql => {
                const statement = db.prepare(sql);
                if (!sql.includes("FROM live_broadcasts") || !sql.includes("admission_state IN") ||
                    ++queries !== (request.headers.get("x-fixture-visibility") === "last" ? 3 : 2)) return statement;
                return { bind(...args) {
                  const bound = statement.bind(...args);
                  return { async first() {
                    await env.VERSION_GATE.fetch("https://fixture.invalid/visibility");
                    if (!env.observation) return bound.first();
                    await env.observation.closed;
                    const row = await bound.first();
                    env.observation.refreshed = !env.observation.signal.aborted;
                    return row;
                  } };
                } };
              };
            } }) };
          }
          const answer = await serve(request, env, ...rest);
          if (atVersion) answer.headers.set("x-fixture-at-version", atVersion);
          if (failure) answer.headers.set("x-fixture-failure", failure);
          if (request.headers.get("accept") === "text/html" &&
              ["COMMUNITY_LIVE_WRITER_SERVICE", "NATIVE_LIVE_WRITER_JSON", "LIVE_PRIVATE_WRITER"]
                .some(name => name in env)) answer.headers.set("x-fixture-writer", "present");
          return answer;
        }
      ` }));
      builder.onResolve({ filter: /first-song-runtime\.ts$/ }, args =>
        args.importer.endsWith("/community-application.ts") ? { path: "publisher", namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(), contents: `
        export * from "./services/first-song-runtime.ts";
        export const firstSongRuntime = () => ({});
      ` }));
    } }],
  });
  return { ...site, upgrade, upgraded, replacement, script: app.outputFiles[0]!.text };
}
let bundled: ReturnType<typeof bundle> | undefined;

/** Each test has its own database, peers and workers. Only the bundle is shared. */
async function playback(t: TestContext) {
  const { render, selected, origin, communityId, original, upgrade, upgraded, replacement, script } = await (bundled ??= bundle());
  const root = await mkdtemp(join(tmpdir(), "private-live-"));
  let worker: Miniflare | undefined, current = "", active = "", publicRead = false;
  t.after(async () => { await worker?.dispose(); await rm(root, { recursive: true, force: true }); });
  const outside: string[] = [], denied: string[] = [], reads: string[] = [];
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const playlist = "#EXTM3U\n#EXTINF:2,\nsegment-1.m4s\n";
  const rewritten = playlist.replace("segment-1.m4s", gatewayUrl + object);
  let feedPath = "", status = 200, feedReads = 0, probes = 0;
  let delay: "headers" | "body" | undefined;
  let arrived = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>();
  let versionRead = Promise.withResolvers<void>(), releaseVersion = Promise.withResolvers<void>();
  let finalProbe: (() => void | Promise<void>) | undefined;
  let applicationIdentity: Record<string, unknown> = {}, readerProof: string | undefined;
  let evidence: (() => string | undefined) | undefined;
  const playlistReference = h("c").slice(2), playlistObject = "/bzz/" + playlistReference + "/";
  let pointer = "", pointerReads = 0, authorProbes = 0;
  let watches = 0, endWatch: (() => void) | undefined, watchProof: string | undefined;
  let watchFault: "empty" | "wrong" | "extra" | "timeout" | undefined;
  async function authorPeer(request: LocalRequest) {
    if (request.method === "HEAD" && new URL(request.url).pathname === probe) {
      authorProbes++;
      return new LocalResponse(null, { status: 204,
        headers: { [header]: hashJson({ ...applicationIdentity, role: "author" }) } });
    }
    denied.push("unexpected author operation");
    return new LocalResponse(null, { status: 403 });
  }
  async function peer(request: LocalRequest) {
    const path = new URL(request.url).pathname;
    const watch = path === "/pirate-writer/lifetime" && request.method === "GET" && readerProof !== undefined;
    if (["authorization", "cookie", "origin", header, readerHeader].some(key => request.headers.has(key)) ||
        !(watch || request.method === "HEAD" && path === probe || request.method === "GET" && (path === object || path === feedPath || path === playlistObject))) {
      denied.push(request.method + " " + path);
      return new LocalResponse(null, { status: 403 });
    }
    const headers: Record<string, string> = { [header]: active };
    const proof = evidence ? evidence() : readerProof;
    if (proof !== undefined) headers[readerHeader] = proof;
    if (watch) {
      watches++;
      if (watchProof !== undefined) headers[readerHeader] = watchProof;
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        if (watchFault === "empty") return controller.close();
        if (watchFault !== "timeout") controller.enqueue(watchFault === "extra"
          ? Uint8Array.of(1, 1) : Uint8Array.of(watchFault === "wrong" ? 0 : 1));
        endWatch = () => controller.close();
      } });
      return new LocalResponse(stream as unknown as ConstructorParameters<typeof LocalResponse>[0], { headers });
    }
    if (path === probe) {
      probes++;
      // The overlap callback releases the version read synchronously. Only
      // the deliberate last-HEAD hold should yield before returning proof.
      const wait = finalProbe?.();
      if (wait) await wait;
      return new LocalResponse(null, { status: 204, headers });
    }
    const body = path === feedPath ? pointer || rewritten : path === playlistObject ? rewritten : "piece";
    if (path === feedPath) {
      feedReads++;
      headers["swarm-feed-index"] = "0000000000000000";
      headers["swarm-feed-index-next"] = "0000000000000001";
    } else if (path === playlistObject) pointerReads++;
    else reads.push(path);
    if (delay === "headers") { arrived.resolve(); await hold.promise; }
    if (delay === "body") {
      const stream = new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        arrived.resolve();
        await hold.promise;
        controller.close();
      } });
      return new LocalResponse(stream as unknown as ConstructorParameters<typeof LocalResponse>[0], { headers, status });
    }
    return new LocalResponse(body, { headers, status });
  }
  async function boot(id: string, mode: "private" | "missing" | "public" = "private", override = {}, option = selected,
      upgradeFile?: string, bootLocal?: unknown) {
    await worker?.dispose();
    // A test that ran out of time has already cleaned up. Another worker
    // would never be closed, and would keep the whole process alive.
    t.signal.throwIfAborted();
    const rendered = render(id.repeat(64), mode === "public" ? undefined : option, undefined, upgradeFile);
    const application = rendered.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
    const bindings: Record<string, string> = { LIVE_SWARM_FEED_PRIVATE_KEY: feed,
      NATIVE_APPLICATION_ORIGINAL_JSON: canonical(original) };
    for (const match of application.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
      bindings[match[1]!] = JSON.parse(match[2]!);
    if (application.includes('(name="NATIVE_APPLICATION_UPGRADE_JSON",text=embed "/fixture/upgrade")'))
      bindings.NATIVE_APPLICATION_UPGRADE_JSON = canonical(upgrade);
    const serviceBound = application.includes('(name="COMMUNITY_LIVE_WRITER_SERVICE",service="community-live-writer")');
    publicRead = mode === "public";
    current = bindings.NATIVE_LIVE_WRITER_JSON ? hashJson(JSON.parse(bindings.NATIVE_LIVE_WRITER_JSON)) : "";
    // Model the launcher-owned selector on the frozen renderer. Both peer
    // proofs are computed from the original identity without the selector.
    if (bootLocal !== undefined) {
      applicationIdentity = JSON.parse(bindings.NATIVE_LIVE_WRITER_JSON!);
      bindings.NATIVE_LIVE_WRITER_JSON = JSON.stringify({ ...applicationIdentity, bootLocal });
    }
    worker = new Miniflare({
      cf: false, modules: true, script, compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "site" }, d1Persist: root, r2Buckets: ["MEDIA"],
      bindings: { ...bindings, ...override },
      serviceBindings: {
        ...(serviceBound && mode !== "missing" ? { COMMUNITY_LIVE_WRITER_SERVICE: peer } : {}),
        ...(bootLocal !== undefined ? { COMMUNITY_LIVE_AUTHOR_SERVICE: authorPeer } : {}),
        VERSION_GATE: async () => {
          versionRead.resolve();
          await releaseVersion.promise;
          return new LocalResponse(null, { status: 204 });
        },
        ASSETS: async (request: LocalRequest) => {
          const path = new URL(request.url).pathname;
          // The installed handler must still map a known broadcast slug to root.
          const shell = path === "/" || (path !== broadcast.postPath && request.headers.get("accept") === "text/html");
          return new LocalResponse("<main>viewer</main>", {
            status: shell ? 200 : 404, headers: { "content-type": "text/html" },
          });
        },
      },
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
    t.signal.throwIfAborted();
    const response = await worker!.dispatchFetch(origin + route, { method, headers: { [header]: current, [readerHeader]: h("7"), cookie: "test=1" } });
    const text = await response.text();
    assert.equal(response.status, expected, text);
    if (expected === 200) assert.equal(text, body);
    else assert(!text.includes("piece") && !text.includes("#EXTM3U"));
    assert(!response.headers.has(header));
    assert(!response.headers.has(readerHeader));
  }
  active = current;
  await read(200);
  assert.deepEqual(reads, [object]);
  async function viewer(route = broadcast.postPath) {
    const before = probes;
    const page = await worker!.dispatchFetch(origin + route, { headers: { accept: "text/html" } });
    const html = await page.text();
    assert.equal(page.status, 200, html);
    assert.equal(html, "<main>viewer</main>");
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(probes, before);
    const policy = page.headers.get("content-security-policy");
    assert.ok(policy && !policy.includes(nodeUrl) && !policy.includes(feed));
    return { policy, exposed: page.headers.has("x-fixture-writer") };
  }
  const document = await viewer();
  const dance = "/dance/" + communityId;

  // An acknowledged feed update can be visible before its journal status
  // advances. Serve its real inline bytes and reconstruct them from R2 and D1.
  const topic = digest("pirate-live/" + communityId + "/" + broadcast.id);
  feedPath = "/feeds/" + feedOwner + "/" + topic;
  await db.prepare(`INSERT INTO live_swarm_publications
    (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,3,?,?)`).bind(communityId, broadcast.id, feedOwner, topic, gatewayUrl, now, now).run();
  await db.prepare(`INSERT INTO live_swarm_publication_events
    (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,feed_index,payload_sha256)
    VALUES (?,?,2,'live.m3u8','playlist','uploading',?,?,'0000000000000000',?)`)
    .bind(communityId, broadcast.id, playlist.length, now, digest(rewritten)).run();
  const versionKey = `live/${communityId}/broadcast/${broadcast.id}/swarm-version/00000002/live.m3u8`;
  await runtime.media.put(versionKey, playlist);
  const manifest = "/api/public/live/" + postId + "/live.m3u8";

  const upgradeFile = "/fixture/upgrade";
  let installed: Awaited<ReturnType<Miniflare["getD1Database"]>>, firstReader = "", nextReader = "";
  async function install(value: typeof upgrade) {
    await installed.prepare("INSERT OR REPLACE INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
      .bind(selected.originalDigest, value.record.body.generation, nativeDigest(value), value.releaseSha256, canonical(value)).run();
  }
  async function activate() {
    installed = await worker!.getD1Database("DB");
    await installed.prepare(`CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,
      original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)`).run();
    await install(upgrade);
    await (await worker!.getR2Bucket("MEDIA")).put(versionKey, playlist);
  }
  // Keep the first body open until the slow-feed retry passes its own EOF
  // checks. Hold the retry's R2 read across the first body's final checks.
  async function overlap(method: string, lifetime: "current" | "retired" | "unchanged" | "changed" | "replacement" | "reader") {
    const releaseChange = lifetime === "changed" || lifetime === "replacement";
    const refused = lifetime === "retired" || lifetime === "reader" || releaseChange;
    const subject = lifetime === "reader" ? "replacement " : lifetime === "current" || lifetime === "retired" ? "writer " : "release ";
    await t.test(method + " overlapping playlist reads with " + subject + lifetime, async () => {
      const before = feedReads, initialProbes = probes;
      arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
      versionRead = Promise.withResolvers<void>(); releaseVersion = Promise.withResolvers<void>();
      delay = "body";
      const pending = worker!.dispatchFetch(origin + manifest, { method, headers: { "x-fixture-overlap": lifetime } });
      const early = pending.then(() => assert.fail("playlist finished before overlap"));
      try {
        await Promise.race([arrived.promise, early]);
        delay = undefined;
        await Promise.race([versionRead.promise, early]);
        assert.equal(feedReads - before, 2);
        assert.equal(probes - initialProbes, 3);
        if (lifetime === "retired") active = "retired";
        if (lifetime === "reader") readerProof = nextReader;
        if (lifetime === "changed") await installed.prepare("UPDATE _pirate_web2_active_release SET generation=3").run();
        if (lifetime === "replacement") await install(replacement);
        if (releaseChange) releaseVersion.resolve();
        else finalProbe = releaseVersion.resolve;
        hold.resolve();
        const response = await pending;
        const body = await response.text();
        // A healthy direct winner also proves its own binding at release.
        assert.equal(probes - initialProbes, releaseChange ? 3 : refused ? 4 : 5);
        if (releaseChange) assert.equal(response.headers.get("x-fixture-failure"),
          lifetime === "changed" ? "web2_native_upgrade_changed" : "live_paid_writer_invalid");
        assert.equal(response.status, refused ? 503 : 200, body);
        assert.equal(response.headers.get("x-fixture-at-version"), refused ? "retired" : "current");
        if (method === "HEAD") assert.equal(body, "");
        else if (!refused) assert.equal(body, playlist);
        else assert(!body.includes("#EXTM3U") && !body.includes(reference));
      } finally {
        hold.resolve(); releaseVersion.resolve();
        finalProbe = undefined; delay = undefined;
        active = current;
        if (lifetime === "reader") readerProof = firstReader;
        if (releaseChange) await install(upgrade);
      }
    });
  }

  async function direct() {
    await t.test("only playback directives admit the exact configured gateway origin", () => {
      assert.deepEqual(document.policy.split(";").map(d => d.trim().split(/\s+/))
        .filter(d => d.includes(gatewayOrigin)).map(d => d[0]).sort(), ["connect-src", "media-src"]);
    });
    await t.test("the application page receives no private writer", () => assert.equal(document.exposed, false));

    await t.test("Dance and viewer documents have the same installed playback policy", async () => {
      for (const route of ["/", "/index.html", broadcast.postPath.slice(0, -1), "/dance", "/dance/",
        dance + "/posts/" + postId, dance + "/songs/" + postId, dance + "/queue",
        dance + "/reviews/fixture", dance + "/reviews/fixture/recording"]) {
        const shell = await viewer(route);
        assert.deepEqual(shell, document, route);
        assert.deepEqual(shell.policy.split(";").map(d => d.trim()).filter(d => d.includes(gatewayOrigin)),
          playbackDirectives, route);
      }
      for (const route of ["/dance-other", "/wallet", "/verify/very", "/operator/rewards", "/unrelated"]) {
        const other = await viewer(route);
        assert(!other.policy.includes(gatewayOrigin) && !other.exposed, route);
      }
    });

    await t.test("ordinary private playback uses the original relative playlist", async () => {
      await read(200, playlist, manifest);
      assert.equal(feedReads, 1);
    });
    await t.test("the phone playlist names the installed reader's own file", async () => {
      const phone = await worker!.dispatchFetch(origin + manifest, { headers: { "x-pirate-live-playlist": "relative" } });
      assert.equal(phone.status, 200);
      assert.equal(await phone.text(), playlist);
    });
    for (status of [201, 202, 203, 206]) {
      await t.test("refuse inline playlist with status " + status, async () => {
        const before = feedReads;
        await read(503, "", manifest);
        assert.ok(feedReads > before);
      });
    }
    for (status of [203, 200]) {
      await t.test("retirement during playlist body with status " + status, async () => {
        delay = "body";
        arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
        const pending = read(503, "", manifest);
        await Promise.race([arrived.promise, pending.then(() => assert.fail("feed not reached"))]);
        active = "retired";
        hold.resolve();
        try { await pending; } finally { active = current; delay = undefined; }
      });
    }
    for (const method of ["GET", "HEAD"]) {
      await overlap(method, "current");
      await overlap(method, "retired");
    }
    for (const method of ["GET", "HEAD"]) for (const outcome of ["late", "cancel"]) {
      await t.test(method + " direct losing HEAD after version release, " + outcome, async () => {
        const initial = probes, attempts = feedReads;
        const losing = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
        const completion = Promise.withResolvers<void>();
        arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
        versionRead = Promise.withResolvers<void>(); releaseVersion = Promise.withResolvers<void>();
        delay = "body";
        const pending = worker!.dispatchFetch(origin + manifest, { method, headers: { "x-fixture-overlap": outcome } });
        const early = pending.then(() => assert.fail("winner released before completion proof"));
        try {
          await Promise.race([arrived.promise, early]);
          delay = undefined;
          await Promise.race([versionRead.promise, early]);
          assert.equal(probes - initial, 3);
          finalProbe = () => {
            if (probes - initial === 4) {
              losing.resolve();
              return reply.promise;
            }
            completion.resolve();
          };
          hold.resolve();
          await Promise.race([losing.promise, early]);
          releaseVersion.resolve();
          await Promise.race([completion.promise, early]);
          reply.resolve();
          const response = await pending, body = await response.text();
          assert.equal(response.status, outcome === "late" ? 503 : 200, body);
          assert.equal(probes - initial, 5);
          assert.equal(feedReads - attempts, 2);
          if (method === "HEAD") assert.equal(body, "");
          else if (outcome === "cancel") assert.equal(body, playlist);
          else assert(!body.includes("#EXTM3U") && !body.includes(reference));
        } finally {
          hold.resolve(); releaseVersion.resolve(); reply.resolve();
          finalProbe = undefined; delay = undefined;
        }
      });
    }
    const admission = db.prepare("UPDATE live_broadcasts SET admission_state=?,broadcast_json=? WHERE broadcast_id=?");
    for (const [state, expected, method] of [["unpublished", 404, "GET"], ["ended", 410, "HEAD"]] as const) {
      await t.test(method + " rechecks " + state + " broadcast after playlist read", async () => {
        delay = "body";
        arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
        const pending = read(expected, "", manifest, method);
        try {
          await Promise.race([arrived.promise, pending.then(() => assert.fail("feed not reached"))]);
          const changed = state === "ended" ? { ...broadcast, state, endedAtMs: now, replayUntilMs: now } : broadcast;
          await admission.bind(state, JSON.stringify(changed), broadcast.id).run();
          hold.resolve();
          await pending;
        } finally {
          hold.resolve(); delay = undefined;
          await admission.bind("live", JSON.stringify(broadcast), broadcast.id).run();
        }
      });
    }
    assert.deepEqual(denied, []);
    assert.deepEqual(outside, []);
  }

  async function selection() {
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
    const off = await viewer();
    assert(!off.policy.includes(gatewayOrigin));
    await boot("a", "private", { LIVE_SWARM_GATEWAY_URL: "https://other.invalid" });
    assert.equal((await viewer()).policy, off.policy);
    assert.deepEqual(await viewer(dance + "/posts/" + postId), off);
    await read(503);
    await boot("5", "private", { NATIVE_LIVE_WRITER_JSON: "" });
    await read(503);
    await boot("8", "private", {}, { ...selected, generation: 2 });
    active = current;
    await read(503);
    await boot("9", "private", {}, { ...selected, feedOwner: a("9").slice(2) });
    active = current;
    await read(503);
    assert.deepEqual(await viewer(), off);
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
    const ordinary = await viewer();
    await t.test("private and ordinary playback allow identical origins", () => assert.equal(document.policy, ordinary.policy));
    assert.equal(ordinary.policy.replaceAll(" " + gatewayOrigin, ""), off.policy);
    assert.deepEqual(outside, ["GET " + nodeUrl + object]);
  }

  async function upgrades() {
    await boot("b", "private", {}, upgraded, upgradeFile);
    active = current;
    await read(503);
    await activate();
    for (const method of ["GET", "HEAD"]) {
      await overlap(method, "changed");
      await overlap(method, "replacement");
      await overlap(method, "unchanged");
    }
    await read(200);
    await read(503, "", "/api/live/setup", "POST");
    await read(503, "", "/api/live/broadcasts", "POST");
    await read(503, "", "/api/live/setup/" + broadcast.setupId + "/go-live", "POST");
    await read(503, "", "/api/live/broadcast/" + broadcast.id + "/file/segment-2.m4s", "PUT");
    await read(503, "", "/api/public/live-payment/" + reference);
    assert.deepEqual(await viewer(), document);
    delay = "body";
    arrived = Promise.withResolvers<void>(); hold = Promise.withResolvers<void>();
    const pending = read(503);
    await Promise.race([arrived.promise, pending.then(() => assert.fail("upgraded peer not reached"))]);
    await installed.prepare("UPDATE _pirate_web2_active_release SET generation=3").run();
    hold.resolve();
    await pending;
    delay = undefined;
    await read(503);
    await installed.prepare("UPDATE _pirate_web2_active_release SET generation=2").run();
    assert.equal(await installed.prepare("SELECT original_digest FROM native_application_original").first("original_digest"),
      selected.originalDigest);
    assert.equal(await installed.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)"), 0);
    for (const option of [selected, { ...upgraded, originalDigest: nativeDigest(upgrade) }]) {
      await boot("c", "private", {}, option, upgradeFile);
      active = current;
      await read(503);
    }
    await boot("d");
    active = current;
    await read(503);
    assert.equal(reads.length, 3);
    assert.deepEqual(denied, []);
    assert.deepEqual(outside, []);
  }

  // The supervised socket keeps its application boot across reader restarts.
  // Its independent reader proof must not change within a single selection.
  async function supervise() {
    await boot("e", "private", {}, upgraded, upgradeFile, true);
    active = current;
    await activate();
    firstReader = hashJson({ ...applicationIdentity, bootId: "4".repeat(64) });
    nextReader = hashJson({ ...applicationIdentity, bootId: "5".repeat(64) });
    readerProof = firstReader;
    return installed.prepare("UPDATE live_broadcasts SET admission_state=?,broadcast_json=? WHERE broadcast_id=?");
  }

  async function readers() {
    const visibility = await supervise();
    await t.test("supervised reader and author use unchanged application identity", async () => {
      await read(200);
      assert.deepEqual(await viewer(), document);
      const payment = await worker!.dispatchFetch(origin + "/api/public/live-payment/" + reference);
      assert.equal(payment.status, 404);
      assert.deepEqual(await payment.json(), { error: "live_payment_not_found" });
      assert(authorProbes > 0);
    });
    await t.test("a selector hashed into the application proof cannot replace reader evidence", async () => {
      active = hashJson({ ...applicationIdentity, bootLocal: true });
      readerProof = undefined;
      try { await read(503); } finally { active = current; readerProof = firstReader; }
    });
    for (const [step, label] of ["opening HEAD", "media GET", "final HEAD"].entries()) {
      await t.test("supervised reader proof on " + label, async () => {
        for (const fault of [undefined, "bad", "0x" + "A".repeat(64), firstReader + ", " + firstReader,
            ...(step ? [nextReader] : [])]) {
          let turn = 0;
          evidence = () => turn++ === step ? fault : firstReader;
          try {
            await read(503);
            assert.equal(turn, step + 1);
          } finally { evidence = undefined; }
        }
      });
    }
    await t.test("reader evidence does not override a conflicting application lifetime", async () => {
      active = firstReader;
      try { await read(503); } finally { active = current; }
    });
    await t.test("a new request may bind the replacement reader", async () => {
      readerProof = nextReader;
      await read(200);
      readerProof = firstReader;
      await read(200);
    });
    await t.test("raw selection change during a media reply retires the reader", async () => {
      const before = reads.length;
      const changed = await worker!.dispatchFetch(origin + path, { headers: { "x-fixture-change": "raw" } });
      assert.equal(changed.status, 503, await changed.text());
      assert.equal(reads.length, before + 1);
    });
    await t.test("a refused feed GET without reader evidence cannot retry as another reader", async () => {
      const before = feedReads;
      let step = 0;
      evidence = () => {
        if (++step === 2) { status = 503; return undefined; }
        status = 200;
        return step > 2 ? nextReader : firstReader;
      };
      try {
        await read(503, "", manifest);
        assert.equal(feedReads, before + 1);
      } finally { status = 200; evidence = undefined; }
    });
    // Final HEAD runs after the asynchronous release check. A second
    // response may have already passed its own checks and be waiting on R2.
    await overlap("GET", "reader");
    await overlap("HEAD", "reader");
    async function afterEOF(method: string, route: string, change: "loss" | "swap" | "release" | "unpublished" | "ended") {
      const media = route === manifest ? "playlist" : "file";
      await t.test(method + " supervised " + media + " during final visibility check with " + change, async () => {
        const before = probes, attempts = feedReads + reads.length;
        versionRead = Promise.withResolvers<void>(); releaseVersion = Promise.withResolvers<void>();
        const pending = worker!.dispatchFetch(origin + route, { method, headers: { "x-fixture-visibility": "1" } });
        try {
          await Promise.race([versionRead.promise, pending.then(() => assert.fail("visibility check not reached"))]);
          assert.equal(probes - before, 2);
          assert.equal(feedReads + reads.length - attempts, 1);
          if (change === "release") await installed.prepare("UPDATE _pirate_web2_active_release SET generation=3").run();
          else readerProof = change === "swap" ? nextReader : undefined;
          if (change === "unpublished" || change === "ended") {
            const changed = change === "ended" ? { ...broadcast, state: change, endedAtMs: now, replayUntilMs: now } : broadcast;
            await visibility.bind(change, JSON.stringify(changed), broadcast.id).run();
          }
          releaseVersion.resolve();
          const response = await pending, body = await response.text();
          assert.equal(response.status, change === "unpublished" ? 404 : change === "ended" ? 410 : 503, body);
          assert(!body.includes("piece") && !body.includes("#EXTM3U") && !body.includes(reference));
          if (method === "HEAD") assert.equal(body, "");
          assert.equal(feedReads + reads.length - attempts, 1);
          if (change === "swap") await read(200, route === manifest ? playlist : "piece", route);
          if (change === "loss") assert.deepEqual(await viewer(), document);
        } finally {
          releaseVersion.resolve();
          readerProof = firstReader;
          if (change === "release") await installed.prepare("UPDATE _pirate_web2_active_release SET generation=2").run();
          if (change === "unpublished" || change === "ended")
            await visibility.bind("live", JSON.stringify(broadcast), broadcast.id).run();
        }
      });
    }
    for (const method of ["GET", "HEAD"]) {
      for (const route of [manifest, path]) {
        await afterEOF(method, route, "loss");
        await afterEOF(method, route, "swap");
      }
    }
    await afterEOF("GET", path, "release");
    await afterEOF("GET", manifest, "unpublished");
    await afterEOF("HEAD", path, "ended");
    assert.deepEqual(denied, []);
    assert.deepEqual(outside, []);
  }

  async function release() {
    const visibility = await supervise();
    for (const method of ["GET", "HEAD"]) for (const route of [manifest, path]) {
      for (const change of ["withdrawal", "expiry"]) {
        const media = route === manifest ? "playlist" : "file";
        await t.test(method + " supervised " + media + " " + change + " during last identity HEAD", async () => {
          const before = probes, attempts = feedReads + reads.length;
          const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
          const replayUntilMs = Date.now() + 600;
          if (change === "expiry") {
            const replay = { ...broadcast, state: "ended", endedAtMs: now, replayUntilMs };
            await visibility.bind("ended", JSON.stringify(replay), broadcast.id).run();
          }
          finalProbe = async () => {
            if (probes - before !== 3) return;
            reached.resolve();
            await resume.promise;
          };
          try {
            const pending = worker!.dispatchFetch(origin + route, { method });
            await Promise.race([reached.promise, pending.then(() => assert.fail("last HEAD not reached"))]);
            assert.equal(feedReads + reads.length - attempts, 1);
            if (change === "withdrawal") {
              await visibility.bind("unpublished", JSON.stringify(broadcast), broadcast.id).run();
            } else {
              assert.ok(Date.now() < replayUntilMs);
              while (Date.now() < replayUntilMs)
                await new Promise(resolve => setTimeout(resolve, replayUntilMs - Date.now()));
            }
            resume.resolve();
            const response = await pending, body = await response.text();
            assert.equal(probes - before, 3);
            assert.equal(feedReads + reads.length - attempts, 1);
            assert.equal(response.status, change === "withdrawal" ? 404 : 410, body);
            assert(!body.includes("piece") && !body.includes("#EXTM3U") && !body.includes(reference));
            if (method === "HEAD") assert.equal(body, "");
            else assert.equal(JSON.parse(body).error, change === "withdrawal" ? "live_broadcast_not_found" : "live_replay_expired");
          } finally {
            resume.resolve();
            finalProbe = undefined;
            await visibility.bind("live", JSON.stringify(broadcast), broadcast.id).run();
          }
        });
      }
    }
    for (const method of ["GET", "HEAD"]) for (const route of [manifest, path]) {
      await t.test(method + " loses the pinned reader during the last broadcast lookup " + route, async () => {
        const before = watches, attempts = feedReads + reads.length, authors = authorProbes;
        versionRead = Promise.withResolvers<void>(); releaseVersion = Promise.withResolvers<void>();
        const pending = worker!.dispatchFetch(origin + route, { method, headers: { "x-fixture-visibility": "last" } });
        try {
          await Promise.race([versionRead.promise, pending.then(() => assert.fail("last lookup not reached"))]);
          assert.equal(watches - before, 1);
          readerProof = nextReader;
          endWatch!();
          releaseVersion.resolve();
          const response = await pending, body = await response.text();
          assert.equal(response.status, 503, body);
          assert.equal(response.headers.get("x-fixture-lookup"), "after-eof");
          assert(!body.includes("piece") && !body.includes("#EXTM3U") && !body.includes(reference));
          if (method === "HEAD") assert.equal(body, "");
          assert.equal(feedReads + reads.length - attempts, 1);
          assert.equal(authorProbes, authors);
          await read(200, route === manifest ? playlist : "piece", route);
        } finally {
          releaseVersion.resolve();
          readerProof = firstReader;
        }
      });
    }
    for (const fault of ["empty", "wrong", "extra", "timeout"] as const) {
      await t.test("refuse " + fault + " lifetime evidence without another media read", async () => {
        const before = reads.length;
        watchFault = fault;
        try { await read(503); } finally { watchFault = undefined; }
        assert.equal(reads.length, before + 1);
      });
    }
    await t.test("a replacement cannot supply the original reader's lifetime stream", async () => {
      const before = reads.length;
      watchProof = nextReader;
      try { await read(503); } finally { watchProof = undefined; }
      assert.equal(reads.length, before + 1);
      assert.equal(await installed.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)"), 0);
    });
    await t.test("a playlist pointer and its referenced bytes require one reader", async () => {
      pointer = JSON.stringify({ schema: "pirate.live-playlist-reference/1", reference: playlistReference });
      await installed.prepare("UPDATE live_swarm_publication_events SET payload_sha256=? WHERE sequence=2")
        .bind(digest(pointer)).run();
      await read(200, playlist, manifest);
      const before = pointerReads;
      let step = 0;
      evidence = () => ++step <= 3 ? firstReader : nextReader;
      try {
        await read(503, "", manifest);
        assert.equal(step, 4);
        assert.equal(pointerReads, before);
      } finally { evidence = undefined; }
      readerProof = nextReader;
      await read(200, playlist, manifest);
      assert.equal(pointerReads, before + 1);
    });
    for (const selector of [false, null, "true", 1]) {
      await t.test("refuse explicit bootLocal " + JSON.stringify(selector), async () => {
        await boot("f", "private", {}, upgraded, upgradeFile, selector);
        active = current;
        const before = [probes, authorProbes];
        await read(503);
        await read(503, "", "/api/live/setup", "POST");
        assert.deepEqual([probes, authorProbes], before);
        assert.equal((await viewer("/")).exposed, false);
      });
    }
    assert.deepEqual(denied, []);
    assert.deepEqual(outside, []);
  }
  return { direct, selection, upgrades, readers, release };
}

const limits = { timeout: 120_000 };
test("private Live serves its page and playlist, and refuses a retired reader or a withdrawn broadcast", limits,
  async t => (await playback(t)).direct());
test("private Live media needs this boot's own reader and an unchanged selection", limits,
  async t => (await playback(t)).selection());
test("private Live follows an installed upgrade through body completion", limits,
  async t => (await playback(t)).upgrades());
test("private Live pins one supervised reader, also when it changes after the last byte", limits,
  async t => (await playback(t)).readers());
test("private Live decides at the last moment, with the pinned reader's own lifetime", limits,
  async t => (await playback(t)).release());
