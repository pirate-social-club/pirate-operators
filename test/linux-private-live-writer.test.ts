// A missing service, a stale peer after restart, or a reply completed after
// retirement must never expose media, send to public Bee, or open an order.
// Unexpected 2xx feed replies must not bypass retirement. A viewer needs
// the selected gateway alone, and an upgrade must not revive generation one.
import { createHash } from "node:crypto";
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
import { gatewayOrigin, gatewayUrl, playbackDirectives } from "../apps/web/live-e2e/fixtures/private-playback.ts";
import { communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const nodeUrl = "https://writer.invalid";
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
test("private Live installed media read, restart, replacement and retirement through body completion",
  { timeout: 90_000 }, async t => {
  const { render, selected, config, origin, communityId, original } = await installation();
  const upgrade = { originalDigest: selected.originalDigest, record: { body: { generation: 2 } },
    releaseSha256: "e".repeat(64) };
  const upgraded = { ...selected, generation: 2 };
  const replacement = { ...upgrade, record: { body: { generation: 3 } }, releaseSha256: "f".repeat(64) };
  const app = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import linux from "./services/linux-community.ts";
      export default { fetch(request, env) {
        if (request.headers.get("x-fixture-overlap") === "replacement") {
          env = { ...env, replaceUpgrade() { env.NATIVE_APPLICATION_UPGRADE_JSON = ${JSON.stringify(canonical(replacement))}; } };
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
          if (overlap === "changed" || overlap === "replacement") {
            // Observe the first stream's failure before releasing the verified retry.
            // Neither release failure reaches the fourth peer probe.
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
  let finalProbe: (() => void) | undefined;
  async function peer(request: LocalRequest) {
    const path = new URL(request.url).pathname;
    if (["authorization", "cookie", "origin", header].some(key => request.headers.has(key)) ||
        !(request.method === "HEAD" && path === probe || request.method === "GET" && (path === object || path === feedPath))) {
      denied.push(request.method + " " + path);
      return new LocalResponse(null, { status: 403 });
    }
    const headers: Record<string, string> = { [header]: active };
    if (path === probe) { probes++; finalProbe?.(); return new LocalResponse(null, { status: 204, headers }); }
    const body = path === feedPath ? rewritten : "piece";
    if (path === feedPath) {
      feedReads++;
      headers["swarm-feed-index"] = "0000000000000000";
      headers["swarm-feed-index-next"] = "0000000000000001";
    } else reads.push(path);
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
  async function boot(id: string, mode: "private" | "missing" | "public" = "private", override = {}, option = selected, upgradeFile?: string) {
    await worker?.dispose();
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
    worker = new Miniflare({
      cf: false, modules: true, script: app.outputFiles[0]!.text, compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "site" }, d1Persist: root, r2Buckets: ["MEDIA"],
      bindings: { ...bindings, ...override },
      serviceBindings: {
        ...(serviceBound && mode !== "missing" ? { COMMUNITY_LIVE_WRITER_SERVICE: peer } : {}),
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
    const response = await worker!.dispatchFetch(origin + route, { method, headers: { [header]: current, cookie: "test=1" } });
    const text = await response.text();
    assert.equal(response.status, expected, text);
    if (expected === 200) assert.equal(text, body);
    else assert(!text.includes("piece") && !text.includes("#EXTM3U"));
    assert(!response.headers.has(header));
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
  await t.test("only playback directives admit the exact configured gateway origin", () => {
    assert.deepEqual(document.policy.split(";").map(d => d.trim().split(/\s+/))
      .filter(d => d.includes(gatewayOrigin)).map(d => d[0]).sort(), ["connect-src", "media-src"]);
  });
  await t.test("the application page receives no private writer", () => assert.equal(document.exposed, false));

  const dance = "/dance/" + communityId;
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
  await read(200, rewritten, manifest);
  assert.equal(feedReads, 1);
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
  // Keep the first body open until the slow-feed retry passes its own EOF
  // checks. Hold the retry's R2 read across the first body's final checks.
  async function overlap(method: string, lifetime: "current" | "retired" | "unchanged" | "changed" | "replacement") {
    const releaseChange = lifetime === "changed" || lifetime === "replacement";
    const refused = lifetime === "retired" || releaseChange;
    const subject = lifetime === "current" || lifetime === "retired" ? "writer " : "release ";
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
        if (lifetime === "changed") await installed.prepare("UPDATE _pirate_web2_active_release SET generation=3").run();
        if (lifetime === "replacement") await install(replacement);
        if (releaseChange) releaseVersion.resolve();
        else finalProbe = releaseVersion.resolve;
        hold.resolve();
        const response = await pending;
        const body = await response.text();
        assert.equal(probes - initialProbes, releaseChange ? 3 : 4);
        if (releaseChange) assert.equal(response.headers.get("x-fixture-failure"),
          lifetime === "changed" ? "web2_native_upgrade_changed" : "live_paid_writer_invalid");
        assert.equal(response.status, refused ? 503 : 200, body);
        assert.equal(response.headers.get("x-fixture-at-version"), refused ? "retired" : "current");
        if (method === "HEAD") assert.equal(body, "");
        else if (!refused) assert.equal(body, rewritten);
        else assert(!body.includes("#EXTM3U") && !body.includes(reference));
      } finally {
        hold.resolve(); releaseVersion.resolve();
        finalProbe = undefined; delay = undefined;
        active = current;
        if (releaseChange) await install(upgrade);
      }
    });
  }
  for (const method of ["GET", "HEAD"]) {
    await overlap(method, "current");
    await overlap(method, "retired");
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

  const upgradeFile = "/fixture/upgrade";
  await boot("b", "private", {}, upgraded, upgradeFile);
  active = current;
  await read(503);
  const installed = await worker!.getD1Database("DB");
  await installed.prepare(`CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,
    original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)`).run();
  async function install(value: typeof upgrade) {
    await installed.prepare("INSERT OR REPLACE INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
      .bind(selected.originalDigest, value.record.body.generation, nativeDigest(value), value.releaseSha256, canonical(value)).run();
  }
  await install(upgrade);
  await (await worker!.getR2Bucket("MEDIA")).put(versionKey, playlist);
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
  assert.equal(reads.length, 6);
  assert.deepEqual(denied, []);
  assert.deepEqual(outside, ["GET " + nodeUrl + object]);
});
