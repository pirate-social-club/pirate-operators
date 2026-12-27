// Public Live playback in workerd through the installed paid writer, which is
// rebuilt for every request. Viewers may share one verified playlist read for a
// moment, but each request still passes visibility, replay and expiry checks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as WorkerResponse, type Request as WorkerRequest } from "miniflare";
import { keccak256 } from "viem";
import { communityRuntime } from "./community-runtime.ts";

const word = (label: string) => createHash("sha256").update(label).digest("hex");
const NODE = "https://writer.invalid", GATEWAY = "https://playback.invalid";
const HOST = "0x" + "11".repeat(20), OWNER = "0x" + "22".repeat(20);
const FEED_KEY = word("public test fixture only");
const communityId = "0x" + word("community"), postId = "0x" + word("post");
const LOOKUP_MS = 600;
const PATH = `/api/public/live/${postId}`;
const now = Date.now();
const broadcast = {
  schema: "pirate.community-live-broadcast/1", id: "00000000-0000-4000-8000-000000000001",
  setupId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
  communityId, postId, slug: "harbor-set", postPath: "/posts/harbor-set/", title: "Harbor set",
  state: "live", startedAtMs: now, replayUntilMs: now + 72 * 3_600_000, playlistPath: "live.m3u8",
  mediaTransport: "swarm", createdAtMs: now, updatedAtMs: now,
};

const worker = build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { Bee, FeedIndex, PrivateKey, Topic } from "@ethersphere/bee-js";
      import { createSwarmLiveTransport } from "./services/community-live-swarm.ts";
      import { communityLiveApi } from "./services/community-live.ts";
      import { withInstalledPaidLive } from "./services/live-paid-runtime.ts";
      const broadcast = ${JSON.stringify(broadcast)};
      const settings = ${JSON.stringify({
        LIVE_HOST_WALLET: HOST, LIVE_PAID_OWNER: OWNER,
        LIVE_PAID_RPC_A: "https://rpc-a.invalid", LIVE_PAID_RPC_B: "https://rpc-b.invalid",
        LIVE_SWARM_NODE_URL: NODE, LIVE_SWARM_GATEWAY_URL: GATEWAY, LIVE_SWARM_FEED_PRIVATE_KEY: FEED_KEY,
      })};
      const reply = (value, status = 200) => Response.json(value, { status });
      let directoryReads = 0;
      export default { async fetch(request, bindings, ctx) {
        const path = new URL(request.url).pathname;
        if (path === "/publish") {
          const { files, end } = await request.json();
          const writer = createSwarmLiveTransport(bindings.DB, bindings.MEDIA, {
            nodeUrl: "${NODE}", gatewayUrl: "${GATEWAY}", feedPrivateKey: "${FEED_KEY}", postageBatchId: "${"22".repeat(32)}",
          }, { recoverOnStart: false });
          try {
            for (const [name, body] of files) await writer.accept({
              broadcast, path: name, bytes: new TextEncoder().encode(body), contentType: "application/octet-stream",
            });
            await writer.drain(broadcast);
            if (end) await writer.finalize(broadcast);
            return new Response(null, { status: 204 });
          } finally { writer.close(); }
        }
        if (path === "/write-slot") {
          const { slot, payload } = await request.json();
          const { topic } = await bindings.DB.prepare("SELECT feed_topic AS topic FROM live_swarm_publications").first();
          await new Bee("${NODE}").feed.makeWriter(new Topic(topic), new PrivateKey("${FEED_KEY}"))
            .uploadPayload("${"22".repeat(32)}", payload, { index: FeedIndex.fromBigInt(BigInt(slot)) });
          return new Response(null, { status: 204 });
        }
        if (path === "/directory-reads") return reply(directoryReads);
        const gateway = request.headers.get("x-test-gateway");
        const env = { ...bindings, ...settings, ...(gateway ? { LIVE_SWARM_GATEWAY_URL: gateway } : {}),
          LIVE_WAIT_UNTIL: promise => ctx.waitUntil(promise) };
        try {
          const ports = withInstalledPaidLive(path, env, {}, () => ({}));
          return await communityLiveApi(request, env, { communityId: "${communityId}", origin: "https://community.invalid" },
            reply, async () => {
              directoryReads++;
              await new Promise(resolve => setTimeout(resolve, 150));
              if (request.headers.has("x-test-directory-down"))
                throw Object.assign(new Error(), { code: "community_authority_unavailable", status: 503 });
              return { ports: ports.releaseRuntime({}) };
            });
        } catch (error) { return reply({ error: error.code ?? String(error) }, error.status ?? 500); }
      } };
    `,
  },
  bundle: true, write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"],
});

const playlist = (segments: number, end = false) =>
  '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#' + "x".repeat(3_900) + "\n" +
  Array.from({ length: segments }, (_, i) => `#EXTINF:2,\nsegment-${i + 1}.m4s\n`).join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");

/** A storage node with slow feed reads, whether of one slot or a search for the newest one.
 * Uploads and signatures are the writer's own. */
async function start(t: TestContext) {
  const files = new Map<string, Buffer>(), chunks = new Map<string, Buffer>(), gets: string[] = [];
  let feed: { payload: Buffer; index: number } | undefined, slow = false, failing = 0, searchMs = 0;
  async function node(request: WorkerRequest) {
    const url = new URL(request.url), [, kind, id = "", identifier = ""] = url.pathname.split("/");
    if (url.origin !== NODE) return new WorkerResponse(null, { status: 403 });
    if (request.method === "GET") gets.push(url.pathname);
    const found = (data?: Buffer) => new WorkerResponse(data, { status: data ? 200 : 404 });
    if (request.method === "POST") {
      const body = Buffer.from(await request.arrayBuffer()), reference = createHash("sha256").update(body).digest("hex");
      if (kind === "bzz") files.set(reference, body);
      else {
        feed = { payload: body.subarray(8), index: feed ? feed.index + 1 : 0 };
        const signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
        chunks.set(keccak256(`0x${identifier}${id}`).slice(2),
          Buffer.concat([Buffer.from(identifier, "hex"), Buffer.from(signature, "hex"), body]));
      }
      return WorkerResponse.json({ reference }, { status: 201 });
    }
    if (kind === "bzz") return found(files.get(id));
    const current = feed, chunk = chunks.get(id);
    if (kind === "feeds" && searchMs) await new Promise(resolve => setTimeout(resolve, searchMs));
    if (slow) await new Promise(resolve => setTimeout(resolve, LOOKUP_MS));
    if (failing > 0) { failing--; return new WorkerResponse(null, { status: 503 }); }
    if (kind === "chunks") return found(chunk);
    if (!current) return found();
    return new WorkerResponse(current.payload, { headers: {
      "swarm-feed-index": current.index.toString(16).padStart(16, "0"),
      "swarm-feed-index-next": (current.index + 1).toString(16).padStart(16, "0"),
    } });
  }
  const runtime = new Miniflare({
    modules: true, script: (await worker).outputFiles[0]!.text,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], outboundService: node,
  });
  const community = await communityRuntime({ runtime });
  t.after(() => community.dispose());
  await community.db.prepare(
    `INSERT INTO live_broadcasts
     (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
     VALUES (?,?,?,?,?,?,'live',?,?,?,?)`,
  ).bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId, postId, broadcast.slug,
    JSON.stringify(broadcast), now, now, now).run();
  async function publish(entries: [string, string][], end = false) {
    slow = false;
    const response = await runtime.dispatchFetch("https://community.invalid/publish",
      { method: "POST", body: JSON.stringify({ files: entries, end }) });
    assert.equal(response.status, 204, await response.text());
    gets.length = 0;
    slow = true;
  }
  const read = async (file = "live.m3u8", init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string> }) => {
    const response = await runtime.dispatchFetch(`https://community.invalid${PATH}/${file}`, init as {});
    return { status: response.status, headers: response.headers, body: await response.text() };
  };
  return {
    publish, read, gets,
    lookups: () => gets.filter(path => /^\/(feeds|chunks)\//.test(path)).length,
    searches: () => gets.filter(path => path.startsWith("/feeds/")).length,
    delaySearches(ms: number) { searchMs = ms; },
    dropSlots() { chunks.clear(); },
    latest: () => feed!.payload.toString(),
    /** Sign other bytes for one slot with the feed's own key. A search finds them only if asked to. */
    async writeSlot(slot: number, payload: string, newest = false) {
      const before = feed;
      const response = await runtime.dispatchFetch("https://community.invalid/write-slot",
        { method: "POST", body: JSON.stringify({ slot, payload }) });
      assert.equal(response.status, 204, await response.text());
      feed = newest ? { payload: Buffer.from(payload), index: slot } : before;
    },
    async unconfirmPlaylists() {
      await community.db.prepare("UPDATE live_swarm_publication_events SET status='uploading' WHERE kind='playlist'").run();
    },
    directoryReads: async () => await (await runtime.dispatchFetch("https://community.invalid/directory-reads")).json() as number,
    failFeed(count: number) { failing = count; },
    async authority(state: string, change: Record<string, unknown>) {
      await community.db.prepare("UPDATE live_broadcasts SET admission_state=?, broadcast_json=? WHERE broadcast_id=?")
        .bind(state, JSON.stringify({ ...broadcast, ...change }), broadcast.id).run();
    },
  };
}
const media: [string, string][] = [["init.m4s", "init"], ["segment-1.m4s", "first"]];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("viewers share one closed playlist read briefly, then look the feed up again", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  await live.authority("ended", { state: "ended", endedAtMs: now });

  const together = await Promise.all(Array.from({ length: 5 }, () => live.read()));
  for (const view of together) {
    assert.equal(view.status, 200, view.body);
    assert.equal(view.body, together[0]!.body);
    assert.equal(view.headers.get("cache-control"), "no-store");
  }
  assert.match(together[0]!.body, /#EXT-X-ENDLIST/);
  assert.equal(together[0]!.body.split(GATEWAY + "/bzz/").length - 1, 2);
  assert.equal(live.lookups(), 1, live.gets.join("\n"));
  assert.equal(live.gets.length, 2, "one feed read and one playlist object");

  const startedAt = performance.now();
  assert.equal((await live.read()).body, together[0]!.body);
  assert.ok(performance.now() - startedAt < LOOKUP_MS, "a shared read waited for the feed");
  assert.equal(live.lookups(), 1);
  await pause(2_000);
  assert.equal((await live.read()).status, 200);
  assert.equal(live.lookups(), 2, "a shared playlist outlived two seconds");
});

test("viewers who arrive together make one directory read before the first playlist", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  await live.authority("ended", { state: "ended", endedAtMs: now });
  let answered = 0;
  const ask = () => live.read().then(view => { answered++; return view; });
  const viewers = Array.from({ length: 8 }, ask);
  // Half way through the slow lookup more viewers arrive, still with no result.
  await pause(400);
  viewers.push(...Array.from({ length: 4 }, ask));
  await pause(100);
  assert.deepEqual([answered, await live.directoryReads(), live.lookups()], [0, 1, 1]);
  for (const view of await Promise.all(viewers)) assert.equal(view.status, 200, view.body);
  assert.deepEqual([await live.directoryReads(), live.lookups()], [1, 1]);
});

test("viewers waiting on a refused directory check each still need their own", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  await live.authority("ended", { state: "ended", endedAtMs: now });
  const down = { headers: { "x-test-directory-down": "1" } };
  const refused = await Promise.all(Array.from({ length: 3 }, () => live.read("live.m3u8", down)));
  assert.deepEqual(refused.map(view => view.status), [503, 503, 503]);
  assert.deepEqual([await live.directoryReads(), live.lookups()], [3, 0]);
});

test("a viewer waiting on a playlist is refused if the broadcast is taken down meanwhile", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  const ended = { state: "ended", endedAtMs: now };
  await live.authority("ended", ended);
  const waiting = [live.read(), live.read()];
  await pause(400);
  await live.authority("unpublished", ended);
  for (const view of await Promise.all(waiting))
    assert.deepEqual([view.status, JSON.parse(view.body).error], [404, "live_broadcast_not_found"]);
});

test("playback never asks this service for segments, and a direct request costs one directory read", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  const view = await live.read();
  const addresses = [...view.body.matchAll(/URI="([^"]+)"|^([^#\s].*)$/gm)].map(match => match[1] ?? match[2]!);
  assert.equal(addresses.length, 2);
  for (const address of addresses) assert.ok(address.startsWith(GATEWAY + "/bzz/"), address);
  for (const file of ["init.m4s", "segment-1.m4s"]) {
    const before = await live.directoryReads();
    const piece = await live.read(file);
    assert.equal(piece.status, 200);
    assert.equal(piece.headers.get("cache-control"), "no-store");
    assert.equal(await live.directoryReads(), before + 1);
    assert.equal((await live.read(file, { headers: { "x-test-directory-down": "1" } })).status, 503);
  }
});

test("phone viewers can read the same verified live and sealed pieces through the service", { timeout: 40_000 }, async t => {
  const live = await start(t);
  const phone = () => live.read("live.m3u8", { headers: { "x-pirate-live-playlist": "relative" } });
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  const ordinary = await live.read();
  assert.ok(ordinary.body.includes(GATEWAY + "/bzz/"));
  assert.equal((await phone()).body, playlist(1));
  assert.equal((await live.read("init.m4s")).body, "init");
  assert.equal((await live.read("segment-1.m4s")).body, "first");
  await live.publish([["segment-2.m4s", "second"], ["live.m3u8", playlist(2, true)]], true);
  const ended = { state: "ended", endedAtMs: now };
  await live.authority("ended", ended);
  assert.equal((await phone()).body, playlist(2, true));
  assert.equal((await live.read("segment-2.m4s")).body, "second");
  assert.ok((await live.read()).body.includes(GATEWAY + "/bzz/"));
  await live.authority("ended", { ...ended, replayUntilMs: now - 1 });
  assert.equal((await phone()).status, 410);
  await live.authority("unpublished", ended);
  assert.equal((await phone()).status, 404);
});

test("a shared playlist needs no directory read, and nothing else goes without one", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  await live.authority("ended", { state: "ended", endedAtMs: now });
  const down = { headers: { "x-test-directory-down": "1" } };
  assert.equal((await live.read("live.m3u8", down)).status, 503, "a first read must pass the directory check");
  assert.equal(live.lookups(), 0);

  const first = await live.read();
  assert.equal(first.status, 200, first.body);
  const reads = await live.directoryReads();
  const shared = await live.read("live.m3u8", down);
  assert.deepEqual([shared.status, shared.body], [200, first.body]);
  assert.equal(shared.headers.get("cache-control"), "no-store");
  assert.equal(shared.headers.get("x-content-type-options"), "nosniff");
  const head = await live.read("live.m3u8", { ...down, method: "HEAD" });
  assert.deepEqual([head.status, head.body], [200, ""]);
  assert.equal(await live.directoryReads(), reads);

  // Media, and a service now set to read elsewhere, take the usual path.
  assert.equal((await live.read("segment-1.m4s", down)).status, 503);
  assert.equal((await live.read("live.m3u8", { headers: { "x-test-gateway": "https://other.invalid" } })).status, 503);
  await pause(1_600);
  assert.equal((await live.read("live.m3u8", down)).status, 503, "a shared playlist outlived its moment");
});

test("a shared playlist never outlives its broadcast's visibility, replay or expiry", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1, true)]], true);
  const ended = { state: "ended", endedAtMs: now };
  await live.authority("ended", ended);
  const refusals = [
    ["ended", { ...ended, replayUntilMs: now - 1 }, 410, "live_replay_expired"],
    ["ended", { ...ended, replayPending: true }, 503, "live_replay_pending"],
    ["unpublished", ended, 404, "live_broadcast_not_found"],
    ["preparing", {}, 404, "live_broadcast_not_found"],
  ] as const;
  for (const [state, change, status, code] of refusals) {
    await live.authority("ended", ended);
    assert.equal((await live.read()).status, 200);
    const lookups = live.lookups();
    await live.authority(state, change);
    const refused = await live.read();
    assert.deepEqual([refused.status, JSON.parse(refused.body).error], [status, code]);
    assert.equal(live.lookups(), lookups, "a refused request must not read the feed");
  }
});

test("a live playlist shared before End is not served as the replay", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  const before = await live.read();
  assert.equal(before.status, 200, before.body);
  assert.doesNotMatch(before.body, /#EXT-X-ENDLIST/);
  await live.publish([["segment-2.m4s", "second"], ["live.m3u8", playlist(2, true)]], true);
  await live.authority("ended", { state: "ended", endedAtMs: now });
  const replay = await live.read();
  assert.equal(replay.status, 200, replay.body);
  assert.match(replay.body, /#EXT-X-ENDLIST/);
  assert.equal((replay.body.match(/#EXTINF:/g) ?? []).length, 2);
});

test("a failed or abandoned playlist read does not hold up the next viewer", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  live.failFeed(20);
  assert.equal((await live.read()).status, 503);
  live.failFeed(0);
  assert.equal((await live.read()).status, 200, "a failure was shared with a later viewer");
  await pause(1_600);

  const lookups = live.lookups(), leaving = new AbortController();
  const left = live.read("live.m3u8", { signal: leaving.signal }).catch(() => undefined);
  await pause(150);
  const staying = [live.read(), live.read()];
  await pause(100);
  leaving.abort();
  for (const view of await Promise.all(staying)) assert.equal(view.status, 200, view.body);
  await left;
  assert.ok(live.lookups() - lookups <= 2, "waiting viewers each started a read");
});

for (const state of ["live", "sealed"] as const) {
  test(`a ${state} playlist does not wait for a feed search that takes 9 s`, { timeout: 40_000 }, async t => {
    const live = await start(t), sealed = state === "sealed";
    await live.publish([...media, ["live.m3u8", playlist(1, sealed)]], sealed);
    if (sealed) await live.authority("ended", { state: "ended", endedAtMs: now });
    live.delaySearches(9_000);
    const startedAt = performance.now(), view = await live.read();
    const elapsed = performance.now() - startedAt;
    assert.equal(view.status, 200, view.body);
    assert.equal((view.body.match(/#EXTINF:/g) ?? []).length, 1);
    assert.ok(elapsed < 2_000, `the playlist took ${elapsed} ms`);
    assert.equal(live.searches(), 0);
  });
}

for (const fault of ["different bytes", "an earlier playlist", "nothing"] as const) {
  test(`a sealed replay whose slot holds ${fault} is unavailable, whatever a search would find`, { timeout: 40_000 }, async t => {
    const live = await start(t);
    await live.publish([...media, ["live.m3u8", playlist(1)]]);
    const earlier = live.latest();
    await live.publish([["segment-2.m4s", "second"], ["live.m3u8", playlist(2, true)]], true);
    await live.authority("ended", { state: "ended", endedAtMs: now });
    if (fault === "nothing") live.dropSlots();
    else await live.writeSlot(1, fault === "different bytes" ? "#EXTM3U\n#EXT-X-ENDLIST\n" : earlier);
    const view = await live.read();
    assert.deepEqual([view.status, JSON.parse(view.body).error], [503, "live_playlist_unavailable"]);
    const phone = await live.read("live.m3u8", { headers: { "x-pirate-live-playlist": "relative" } });
    assert.deepEqual([phone.status, JSON.parse(phone.body).error], [503, "live_playlist_unavailable"]);
    assert.equal(live.searches(), 0);
  });
}

for (const fault of ["different bytes", "nothing"] as const) {
  test(`a live playlist whose slot holds ${fault} is found by one search`, { timeout: 40_000 }, async t => {
    const live = await start(t);
    await live.publish([...media, ["live.m3u8", playlist(1)]]);
    if (fault === "nothing") live.dropSlots();
    else await live.writeSlot(0, "#EXTM3U\n#EXTINF:2,\nother.m4s\n");
    const view = await live.read();
    assert.equal(view.status, 200, view.body);
    assert.equal(view.body.split(GATEWAY + "/bzz/").length - 1, 2);
    assert.equal(live.searches(), 1);
  });
}

test("a live playlist found by a search must be one that the journal holds", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  live.dropSlots();
  await live.writeSlot(1, "#EXTM3U\n#EXTINF:2,\nother.m4s\n", true);
  const view = await live.read();
  assert.deepEqual([view.status, JSON.parse(view.body).error], [503, "live_playlist_unavailable"]);
  assert.equal(live.searches(), 1);
});

test("a live broadcast without a confirmed playlist is searched for", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)]]);
  await live.unconfirmPlaylists();
  const view = await live.read();
  assert.equal(view.status, 200, view.body);
  assert.deepEqual([live.searches(), live.lookups()], [1, 1]);
});

test("public Live files are typed, not sniffed, and limited to the names a broadcast has", { timeout: 40_000 }, async t => {
  const live = await start(t);
  await live.publish([...media, ["live.m3u8", playlist(1)], ["page.html", "<script>1</script>"]]);
  for (const [file, type] of [
    ["live.m3u8", "application/vnd.apple.mpegurl"], ["init.m4s", "video/mp4"], ["segment-1.m4s", "video/mp4"],
  ] as const) {
    const view = await live.read(file);
    assert.equal(view.status, 200, view.body);
    assert.equal(view.headers.get("content-type"), type);
    assert.equal(view.headers.get("x-content-type-options"), "nosniff");
  }
  live.gets.length = 0;
  for (const file of ["page.html", "other.m3u8", "live.m3u8.html", "segment-1.mp4", "segment-x.m4s", "init-r.m4s", "SEGMENT-1.M4S"]) {
    const view = await live.read(file);
    assert.deepEqual([file, view.status, JSON.parse(view.body).error], [file, 400, "invalid_request"]);
  }
  assert.deepEqual(live.gets, [], "a refused name must not reach storage");
});
