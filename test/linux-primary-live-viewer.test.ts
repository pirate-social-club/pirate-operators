// Simulate the verified installation, Directory, publisher and stored media.
// Keep the Linux application, private socket, D1/R2 and playback checks real.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Bee, Bytes, FeedIndex, Identifier, PrivateKey, Topic } from "@ethersphere/bee-js";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { encodeFunctionData, encodeFunctionResult, keccak256, toHex } from "viem";
import { startPrivateLivePeer } from "../deploy/bee-writer/private-live-peer.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { canonical } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const origin = "https://site.hns-test", nodeUrl = "https://writer.invalid", gateway = "https://playback.invalid";
const feedKey = digest("public test fixture only"), key = new PrivateKey(feedKey), feedOwner = key.publicKey().address().toHex();
const rpc = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;

async function installation() {
  const { config, profile } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { communityId, installationId } = config;
  const directory = { ...config, app: { ...config.app, origin }, feed: { ...config.feed, endpoint: origin + "/api/feed" } };
  // The simulated Directory registered at block 51. Posts has no songs at that block.
  const postsCode = "0x6000", block = { number: toHex(51), hash: h("b"), transactions: [] };
  const deployment = { schema: "pirate.community-deployment/2", origin, name: config.app.label,
    planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.invalid",
    ipfsGateways: ["https://ipfs.invalid"], managedOrigin: "https://publish.invalid",
    directoryProfile: web2ProfileDocument(profile), freshness: { maxSafeBlockAgeSeconds: "300" },
    posts: { address: config.postsContract, runtimeCodeHash: keccak256(postsCode), deploymentBlock: "50" } };
  const scope = "a".repeat(64), host = "fixture-host";
  const original = { record: { body: { generation: 1, installationId: host, durableScope: scope,
    draft: { deployment, origin, enrollment: { communityId, installationId } } } } };
  const base = {
    installationId: host, durableScope: scope, releaseRoot: "/fixture/release", schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: { database: "/fixture/db", objects: "/fixture/objects", jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler", readiness: "/fixture/readback" },
    socket: "/run/fixture/control.sock", applicationBindings: [], secretBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope }, maintenanceConfiguration: { scope, intervalSeconds: 60 },
    directoryRuntimeBinding: JSON.stringify(deployment), allowedOrigins: [nodeUrl, ...rpc],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/tls", certificateFile: "/fixture/cert" },
    migrationPlanFile: "/fixture/plan.json", probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/readback",
  };
  const policy = { schema: "pirate.web2-live-policy/1", enabled: true, paidOwner: a("2"), hostWallet: a("1"),
    swarmNodeUrl: nodeUrl, swarmGatewayUrl: gateway, feedKeyFile: "/fixture/feed", gnosisRpcUrls: rpc,
    privateWriter: {
      // Reserved TEST-NET-1 placement, never contacted.
      serviceIP: "192.0.2.1", feedOwner: "0x" + feedOwner, serviceHash: digest("service"), playbackHash: digest("reader"),
      probeReference: digest("probe"), probeSha256: digest("content"),
    } } as const;
  const token = { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: "/fixture/auth" };
  assert.throws(() => applyWeb2LiveToGraph(base, { ...policy, nodeAuthTokenFile: token.path }),
    { message: "private_live_direct_token" });
  const { graph } = applyWeb2LiveToGraph(base, policy);
  assert.ok(graph.privatePlayback);
  const serve = ["serve", digest("boot"), "/fixture/original",
    "/run/fixture/boot/serve.sock", true, false, false, false, undefined, undefined,
    { generation: 1, originalDigest: nativeDigest(original), feedOwner: graph.privatePlayback.feedOwner.slice(2) }] as const;
  assert.throws(() => renderFullNativeConfig({ ...graph, secretBindings: [...graph.secretBindings, token] }, ...serve),
    { message: "private_live_direct_token" });
  const rendered = renderFullNativeConfig(graph, ...serve);
  const app = rendered.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
  const bindings: Record<string, string> = { NATIVE_APPLICATION_ORIGINAL_JSON: canonical(original),
    LIVE_SWARM_FEED_PRIVATE_KEY: feedKey };
  for (const match of app.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
    bindings[match[1]!] = JSON.parse(match[2]!);
  assert.ok(app.includes('(name="COMMUNITY_LIVE_WRITER_SERVICE",service="community-live-writer")'));
  const bundle = await build({
    // Only the primary has an ingress. Dispatch the complete URL even if
    // the playlist sends a viewer to a host this installation never served.
    stdin: { resolveDir: process.cwd(), contents: `
      import linux from "./services/linux-community.ts";
      export default { fetch(request, env, ctx) {
        const site = new URL(request.url).origin;
        if (site !== "${origin}") return new Response("no site for " + site, { status: 421 });
        return linux.fetch(request, env, ctx);
      } };
    ` },
    bundle: true, platform: "browser", format: "esm",
    target: "es2024", external: ["node:*"], write: false,
    plugins: [{ name: "fixture", setup(builder) {
      builder.onLoad({ filter: /web2-native-business-binding\.ts$/ }, () => ({ contents:
        `export const web2NativeOriginal = async raw => JSON.parse(raw);
         export const web2NativeUpgrade = () => { throw Error() };
         export const web2ApplicationReleaseBody = () => { throw Error("unexpected discussion recovery") };` }));
      builder.onLoad({ filter: /community-web2-configuration-cache\.ts$/ }, () => ({ contents:
        `export const readAndCacheWeb2Configuration = async () => ({
          eligibility: {status:"available"}, history: [${JSON.stringify(directory)}],
          blockNumber: 51n, blockHash: "${block.hash}",
          configurationEvidence: {log: {blockNumber: 51n, args: {communityId: "${communityId}", revision: 1n}}}
        });` }));
      builder.onResolve({ filter: /first-song-runtime\.ts$/ }, args =>
        args.importer.endsWith("/community-application.ts") ? { path: "publisher", namespace: "fixture" } : undefined);
      builder.onLoad({ filter: /^publisher$/, namespace: "fixture" }, () => ({ resolveDir: process.cwd(),
        contents: 'export * from "./services/first-song-runtime.ts"; export const firstSongRuntime = () => ({});' }));
    } }],
  });
  // Supply only the local chain reads. The Linux handler proves and builds the feed.
  function readPosts({ id, method, params = [] }: { id: number; method: string; params?: unknown[] }) {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return ok(toHex(config.chainId));
    if (method === "eth_blockNumber") return ok(toHex(52));
    if (method === "eth_getBlockByNumber" && params[0] === block.number) return ok(block);
    if (method === "eth_getCode" && params[0] === config.postsContract) return ok(postsCode);
    const input = params[0] as { to?: string; data?: string; address?: string } | undefined;
    if (method === "eth_getLogs" && input?.address === config.postsContract) return ok([]);
    if (method === "eth_call" && input?.to === config.postsContract &&
        input.data === encodeFunctionData({ abi: postsAbi, functionName: "directory" }))
      return ok(encodeFunctionResult({ abi: postsAbi, functionName: "directory", result: config.directory }));
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unexpected fixture read" } };
  }
  return { communityId, original, bindings, script: bundle.outputFiles[0]!.text, rpcUrl: new URL(deployment.rpcUrl).href, readPosts };
}

test("ordinary playback on a private primary site", { timeout: 60_000 }, async t => {
  const { communityId, original, bindings, script, rpcUrl, readPosts } = await installation();
  const now = Date.now(), postId = h("a"), broadcast = {
    schema: "pirate.community-live-broadcast/1", id: randomUUID(), setupId: randomUUID(), accountId: randomUUID(),
    communityId, postId, slug: "harbor-set", postPath: "/posts/harbor-set/", title: "Harbor set", state: "live",
    startedAtMs: now, replayUntilMs: now + 72 * 3_600_000, playlistPath: "live.m3u8",
    mediaTransport: "swarm", createdAtMs: now, updatedAtMs: now,
  };
  const topic = digest("pirate-live/" + communityId + "/" + broadcast.id), feed = "/feeds/" + feedOwner + "/" + topic;
  const files = new Map<string, string>(), reads: string[] = [], outside: string[] = [];
  let payload = "", slot = "", chunk: Uint8Array = new Uint8Array(), index = 0;
  const directory = await mkdtemp(join(tmpdir(), "viewer-"));
  const socketPath = join(directory, "community-live-writer.sock");
  const identity = bindings.NATIVE_LIVE_WRITER_JSON!;
  let hold: ((signal: AbortSignal) => Promise<void>) | undefined;
  async function source(path: string, signal: AbortSignal) {
    reads.push(path);
    if (path === feed) return new Response(payload, { headers: {
      "swarm-feed-index": index.toString(16).padStart(16, "0"),
      "swarm-feed-index-next": (index + 1).toString(16).padStart(16, "0"),
    } });
    if (path === slot) return new Response(new Uint8Array(chunk));
    const body = files.get(path);
    if (!body) return new Response(null, { status: 404 });
    await hold?.(signal);
    return new Response(body);
  }
  let peer = await startPrivateLivePeer(directory, identity, source);
  t.after(async () => { await peer.close(); await rm(directory, { recursive: true, force: true }); });

  // Stand in for workerd's external HTTP binding. Preserve the peer's own
  // status and lifetime, including on the last probe after a body arrives.
  function wire(path: string, method = "GET", signal?: AbortSignal) {
    return new Promise<LocalResponse>((resolve, reject) => {
      const call = request({ socketPath, path, method, signal, agent: false, headers: { host: new URL(nodeUrl).host } },
        reply => {
          const data: Buffer[] = [];
          reply.on("data", part => data.push(part)).on("error", reject).on("end", () => {
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(reply.headers))
              if (typeof value === "string" && /^x-pirate-|^swarm-/.test(name)) headers[name] = value;
            resolve(new LocalResponse(method === "HEAD" ? null : Buffer.concat(data), { status: reply.statusCode, headers }));
          });
        });
      call.on("error", reject).end();
    });
  }
  let afterMedia: (() => Promise<void>) | undefined;
  const runtime = new Miniflare({
    cf: false, modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], bindings,
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async (request: LocalRequest) => {
        const path = new URL(request.url).pathname;
        const reply = await wire(path, request.method);
        if (path.startsWith("/bzz/")) await afterMedia?.();
        return reply;
      },
      ASSETS: async (request: LocalRequest) => new LocalResponse("<main>viewer</main>", {
        status: new URL(request.url).pathname === "/" ? 200 : 404, headers: { "content-type": "text/html" },
      }),
    },
    outboundService: async (request: LocalRequest) => {
      outside.push(new URL(request.url).origin);
      if (request.method === "POST" && request.url === rpcUrl) {
        const calls = JSON.parse(await request.text());
        const reply = Array.isArray(calls) ? calls.map(readPosts) : readPosts(calls);
        return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
      }
      return new LocalResponse(null, { status: 503 });
    },
  });
  t.after(() => runtime.dispose());
  const { db, media } = await communityRuntime({ runtime });
  await applyCatalogObligations(db);
  await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
  await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
  await db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)).run();
  await db.prepare(`INSERT INTO live_broadcasts
    (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,'live',?,?,?,?)`).bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId,
      postId, broadcast.slug, JSON.stringify(broadcast), now, now, now).run();
  await db.prepare(`INSERT INTO live_swarm_publications
    (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,1,?,?)`).bind(communityId, broadcast.id, feedOwner, topic, gateway, now, now).run();

  async function visibility(state: string, change = {}) {
    await db.prepare("UPDATE live_broadcasts SET admission_state=?,broadcast_json=? WHERE broadcast_id=?")
      .bind(state, JSON.stringify({ ...broadcast, ...change }), broadcast.id).run();
  }
  // The last four are stored, but no playlist names them. Each case that
  // needs a first read takes one that nobody has asked for yet.
  const pieces = ["initialization", "first piece", "second piece", "popular piece", "crowded piece", "hidden piece", "late piece"];
  const names = ["init.m4s", ...pieces.slice(1).map((_, i) => "segment-" + (i + 1) + ".m4s")];
  const object = (i: number) => "/bzz/" + digest(pieces[i]!) + "/";
  let sequence = 0;
  async function store(i: number) {
    if (files.has(object(i))) return;
    files.set(object(i), pieces[i]!);
    await db.prepare(`INSERT INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,reference)
      VALUES (?,?,?,?,'media','confirmed',?,?,?)`).bind(communityId, broadcast.id, ++sequence,
        names[i], pieces[i]!.length, now, digest(pieces[i]!)).run();
  }
  async function publish(count: number, end = false) {
    for (let i = 0; i <= count; i++) await store(i);
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n' +
      names.slice(1, count + 1).map(name => "#EXTINF:2,\n" + name + "\n").join("") + (end ? "#EXT-X-ENDLIST\n" : "");
    payload = names.reduce((text, name, i) => text.replace(name, gateway + object(i)), playlist);
    const hash = digest(payload), hex = index.toString(16).padStart(16, "0");
    // An in-flight feed update needs the journal and R2 reconstruction.
    // A sealed replay must come from its own signed slot, without a search.
    await db.prepare(`INSERT INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,feed_index,payload_sha256)
      VALUES (?,?,?,'live.m3u8','playlist',?,?,?,?,?)`).bind(communityId, broadcast.id, ++sequence,
        end ? "confirmed" : "uploading", playlist.length, now, hex, hash).run();
    await media.put("live/" + communityId + "/broadcast/" + broadcast.id + "/swarm-version/" +
      String(sequence).padStart(8, "0") + "/live.m3u8", playlist);
    await db.prepare("UPDATE live_swarm_publications SET next_sequence=?").bind(sequence + 1).run();
    if (end) {
      const bee = new Bee(nodeUrl);
      const id = new Identifier(Bytes.keccak256(Bytes.concat(new Topic(topic), new FeedIndex(hex))));
      const content = bee.makeContentAddressedChunk(Bytes.fromUtf8(payload));
      const signed = content.toSingleOwnerChunk(id, key);
      chunk = Buffer.concat([Buffer.from(String(id), "hex"), Buffer.from(String(signed.signature), "hex"), content.data]);
      slot = "/chunks/" + bee.calculateSingleOwnerChunkAddress(id, key.publicKey().address());
      await db.prepare(`UPDATE live_swarm_publications SET final_sequence=?,final_feed_index=?,
        final_payload_sha256=?,final_confirmed_at_ms=?`).bind(sequence, hex, hash, Date.now()).run();
      await visibility("ended", { state: "ended", endedAtMs: Date.now() });
    }
    return playlist;
  }

  const page = await runtime.dispatchFetch(origin + broadcast.postPath, { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<main>viewer</main>");
  const listing = await runtime.dispatchFetch(origin + "/api/feed");
  const listingText = await listing.text();
  assert.equal(listing.status, 200, listingText);
  assert.partialDeepStrictEqual(JSON.parse(listingText), {
    schema: "pirate.community-feed/1", communityId, livePosts: [{ postId, slug: broadcast.slug, state: "live" }],
  });
  async function watch(state: string) {
    const response = await runtime.dispatchFetch(origin + "/api/public/live-post/" + broadcast.slug);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const current = JSON.parse(text).broadcast;
    assert.equal(current.state, state);
    assert.equal(current.postId, postId);
    return origin + "/api/public/live/" + current.postId + "/" + current.playlistPath;
  }
  const manifest = await watch("live");
  async function get(url: string, phone = false) {
    const response = await runtime.dispatchFetch(url, phone ? { headers: { "x-pirate-live-playlist": "relative" } } : {});
    const body = await response.text();
    assert.ok(!response.headers.has("x-pirate-writer-lifetime"));
    if (response.status === 200) assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body };
  }
  const uris = (body: string) => [...body.matchAll(/URI="([^"]+)"|^([^#\s].*)$/gm)].map(m => m[1] ?? m[2]!);
  async function viewers(stage: string, expected: string, count: number) {
    const before = reads.length;
    const [ordinary, phone] = await Promise.all([get(manifest), get(manifest, true)]);
    await t.test(stage + " uses independent private reads", () => {
      assert.deepEqual(reads.slice(before), [slot || feed, slot || feed]);
    });
    for (const [kind, response] of [["phone", phone], ["ordinary", ordinary]] as const) {
      await t.test(stage + " " + kind + " follows the emitted segment and initialization URIs", async () => {
        assert.equal(response.status, 200, response.body);
        const references = uris(response.body);
        assert.equal(references.length, count + 1);
        // Start with the latest piece so a missing gateway identifies the
        // failing segment itself, even when initialization uses that host too.
        for (let i = count; i >= 0; i--) {
          const url = new URL(references[i]!, manifest);
          const start = reads.length, piece = await get(url.href);
          assert.equal(piece.status, 200, url.href + " returned " + piece.status + " " + piece.body);
          assert.equal(piece.body, pieces[i]);
          // Another viewer's read of the same piece can serve this one.
          assert.ok(reads.slice(start).every(path => path === object(i)) && reads.length <= start + 1);
        }
        assert.equal(response.body, expected);
      });
    }
  }
  for (const i of [3, 4, 5, 6]) await store(i);
  const stored = (i: number) => new URL(names[i]!, manifest).href;
  await viewers("first Live", await publish(1), 1);
  index++;
  await viewers("advanced Live", await publish(2), 2);

  await t.test("many viewers cause one read of a piece, and each is still checked", async () => {
    const start = reads.length, body = files.get(object(3))!;
    files.delete(object(3));
    assert.equal((await get(stored(3))).status, 503);
    files.set(object(3), body);
    assert.deepEqual(reads.slice(start), [object(3)], "a failure must not be shared");
    hold = () => new Promise(resolve => setTimeout(resolve, 200));
    try {
      const replies = await Promise.all(Array.from({ length: 30 }, () => get(stored(3))));
      assert.deepEqual(replies, Array(30).fill({ status: 200, body }));
    } finally { hold = undefined; }
    assert.deepEqual(reads.slice(start), [object(3), object(3)]);
    await visibility("unpublished");
    try { assert.equal((await get(stored(3))).status, 404); } finally { await visibility("live"); }
    assert.equal(reads.length, start + 2);
  });

  await t.test("a different payload at the same index fails both attempts for each viewer", async () => {
    const saved = payload, before = reads.length;
    payload += "#changed\n";
    try {
      const replies = await Promise.all([get(manifest), get(manifest, true)]);
      assert.deepEqual(replies.map(r => r.status), [503, 503]);
      assert.ok(replies.every(r => !r.body.includes("#EXTM3U")));
      assert.deepEqual(reads.slice(before), Array(4).fill(feed));
    } finally { payload = saved; }
  });

  await t.test("the service refuses a seventeenth read and cancellation restores capacity", async () => {
    const full = Promise.withResolvers<void>(), empty = Promise.withResolvers<void>();
    const stop = new AbortController();
    let active = 0;
    hold = signal => new Promise<void>(resolve => {
      if (++active === 16) full.resolve();
      signal.addEventListener("abort", () => { if (--active === 0) empty.resolve(); resolve(); }, { once: true });
    });
    const held = Promise.allSettled(Array.from({ length: 16 }, () => wire(object(1), "GET", stop.signal)));
    try {
      await Promise.race([full.promise, held.then(() => assert.fail("reader slots did not fill"))]);
      assert.equal((await get(stored(4))).status, 503);
      assert.equal(active, 16);
    } finally {
      stop.abort();
      await held;
      hold = undefined;
    }
    await empty.promise;
    assert.deepEqual(await get(stored(4)), { status: 200, body: pieces[4] });
  });

  await t.test("withdrawal before release hides bytes already read", async () => {
    afterMedia = () => visibility("unpublished");
    try {
      const reply = await get(stored(5));
      assert.equal(reply.status, 404);
      assert.ok(!reply.body.includes(pieces[5]!));
    } finally { afterMedia = undefined; await visibility("live"); }
  });

  index++;
  const final = await publish(2, true);
  assert.equal(await watch("ended"), manifest);
  await viewers("sealed replay", final, 2);
  await t.test("a replacement cannot complete the old peer's read or serve the old selection", async () => {
    const before = reads.length;
    afterMedia = async () => {
      await peer.close();
      peer = await startPrivateLivePeer(directory, JSON.stringify({ ...JSON.parse(identity), bootId: digest("next") }), source);
    };
    try {
      const stale = await get(stored(6));
      assert.equal(stale.status, 503, stale.body);
      assert.ok(!stale.body.includes(pieces[6]!));
    } finally { afterMedia = undefined; }
    // Bytes kept from an earlier read need this viewer's own reader proof too.
    assert.equal((await get(stored(5))).status, 503);
    for (const phone of [false, true]) assert.equal((await get(manifest, phone)).status, 503);
    assert.deepEqual(reads.slice(before), [object(6)]);
  });
  assert.ok(!outside.includes(nodeUrl) && !outside.includes(gateway));
});
