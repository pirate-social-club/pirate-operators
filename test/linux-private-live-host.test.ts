// The installed reader might block a separately authorized host, be used to
// pay or publish, or lose playback when authoring is absent. Exercise the
// Linux entry, including the installed paid runtime, without injecting ports.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare, Response as LocalResponse, type Request as LocalRequest } from "miniflare";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { LIVE_ROOM, LIVE_VERSION } from "../packages/community/live.ts";
import { reservedPaymentLink } from "../services/community-live-evidence.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { header, hosting, hostWallet, installation, nodeUrl, object, owner, payer, probe, providers, reference } from "./fixtures/private-live-host.ts";
import { applyCatalogObligations, communityRuntime } from "./community-runtime.ts";
import { a, h } from "./fixtures/web2-directory.ts";

test("installed private Live hosting with a separate writer and with playback alone", { timeout: 90_000 }, async t => {
  const { script, bindings, origin, communityId, original, identity, endpoints, rpcUrl, readPosts } = await installation();
  for (const author of [true, false]) await t.test(author ? "reader and writer" : "reader only", async t => {
    const setupId = crypto.randomUUID(), accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
    const provider = providers(communityId, setupId);
    const writes: string[] = [], reads: string[] = [], unexpected: string[] = [], rpc = new Set<string>();
    function peer(write: boolean) {
      const headers = { [header]: hashJson(write ? { ...identity, role: "author" } : identity) };
      return async (req: LocalRequest) => {
        const url = new URL(req.url), path = url.pathname;
        if (url.origin === nodeUrl && !["authorization", "origin", "cookie", "x-csrf-token", "x-live-capture", header]
          .some(key => req.headers.has(key))) {
          if (req.method === "HEAD" && path === probe) return new LocalResponse(null, { status: 204, headers });
          if (!write && req.method === "GET" && path === object) {
            reads.push(path);
            return new LocalResponse("piece", { headers });
          }
          if (write && Object.hasOwn(provider.replies, path) &&
              req.method === (path === "/pirate-writer/bindings-check" ? "POST" : "GET")) {
            writes.push(path);
            return new LocalResponse(JSON.stringify(provider.replies[path]), { headers });
          }
        }
        unexpected.push((write ? "writer " : "reader ") + req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      };
    }
    const worker = new Miniflare({
      cf: false, modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
      serviceBindings: {
        COMMUNITY_LIVE_WRITER_SERVICE: peer(false),
        ...(author ? { COMMUNITY_LIVE_AUTHOR_SERVICE: peer(true) } : {}),
        ASSETS: async () => new LocalResponse("<main>site</main>", { headers: { "content-type": "text/html" } }),
        COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM })),
      },
      outboundService: async (req: LocalRequest) => {
        const target = new URL(req.url).origin;
        if (endpoints.some(url => url === target) && req.method === "POST" && !req.headers.has("authorization")) {
          rpc.add(target);
          const { id, method, params } = JSON.parse(await req.text());
          return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: provider.chain(method, params) }));
        }
        if (req.method === "POST" && req.url === rpcUrl && !req.headers.has("authorization")) {
          const calls = JSON.parse(await req.text());
          const reply = Array.isArray(calls) ? calls.map(readPosts) : readPosts(calls);
          return new LocalResponse(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
        }
        unexpected.push("outside " + target);
        return new LocalResponse(null, { status: 403 });
      },
    });
    t.after(() => worker.dispose());
    const { db, media } = await communityRuntime({ runtime: worker, profiles: true });
    await applyCatalogObligations(db);
    const now = Date.now(), postId = h("a"), broadcast = {
      schema: "pirate.community-live-broadcast/1", id: "00000000-0000-4000-8000-000000000001",
      setupId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
      communityId, postId, slug: "harbor-set", postPath: "/posts/harbor-set/", title: "Harbor set", state: "ended", endedAtMs: now,
      startedAtMs: now, replayUntilMs: now + 72 * 3_600_000, playlistPath: "live.m3u8",
      mediaTransport: "swarm", createdAtMs: now, updatedAtMs: now,
    };
    await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
    await db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT, original_json TEXT)").run();
    await db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(nativeDigest(original), canonical(original)).run();
    await db.prepare(`INSERT INTO live_broadcasts
      (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,admitted_at_ms,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,'ended',?,?,?,?)`).bind(communityId, broadcast.id, broadcast.setupId, broadcast.accountId,
        postId, broadcast.slug, JSON.stringify(broadcast), now, now, now).run();
    await db.prepare(`INSERT INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,reference)
      VALUES (?,?,1,'segment-1.m4s','media','confirmed',5,?,?)`).bind(communityId, broadcast.id, now, reference).run();
    const path = "/api/public/live/" + postId + "/segment-1.m4s";

    // Seed one existing reservation so an early setup refusal cannot hide
    // independent checkout and start failures. Use separate host and payer sessions.
    const session = hashText("host session").slice(2), csrf = hashText("csrf").slice(2);
    const sponsor = hashText("payer session").slice(2), q = provider.order;
    await db.batch([
      db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
        .bind(accountId, h("c"), now),
      db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
        .bind(bindingId, accountId, hostWallet, now),
      db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)")
        .bind(hashText(session), communityId, origin, accountId, bindingId, csrf, now + 30 * 86_400_000),
      db.prepare(`INSERT INTO live_paid_orders
        (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(communityId, setupId, accountId, hostWallet, owner, payer,
          provider.order.order, q.pricePerBlock, q.perChunk, q.first, q.last, now + 300_000),
    ]);
    const issued = await reservedPaymentLink(db, owner, { communityId, setupId, accountId, hostWallet });
    assert(issued);
    const { handle } = issued;
    await media.put(liveSetupKey(communityId, setupId), JSON.stringify({
      schema: LIVE_VERSION, id: setupId, communityId, accountId, paidOwner: owner,
      title: "Evening set", createdAtMs: now, updatedAtMs: now, replayHours: 72,
    }));
    await media.put(`live/${communityId}/payment-link/${hashJson(handle).slice(2)}.json`, JSON.stringify({ setupId }));
    await db.prepare(`INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
      VALUES(?,?,?,?,?,?)`).bind(hashText(sponsor), communityId, "payer-session:" + origin + "/#/live-payment/" + handle,
        payer, csrf, now + 300_000).run();

    const host = { origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf };
    const setup = await worker.dispatchFetch(origin + "/api/live/setup", { method: "POST",
      headers: { ...host, "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), title: "Morning set" }) });
    const payment = await worker.dispatchFetch(origin + "/api/public/live-payment/" + handle);
    const review = await worker.dispatchFetch(origin + "/api/live/payment-review/" + handle,
      { headers: { cookie: "__Host-live_payer=" + sponsor } });
    provider.mine();
    const start = await worker.dispatchFetch(origin + "/api/live/setup/" + setupId + "/go-live",
      { method: "POST", headers: { ...host, "x-live-capture": crypto.randomUUID() } });
    const results = await Promise.all([setup, payment, review, start].map(async response => {
      const body = await response.json() as { error?: string };
      return body.error ? response.status + " " + body.error : response.status;
    }));
    t.diagnostic(JSON.stringify({ setup: results[0], payment: results[1], review: results[2], start: results[3],
      writerRequests: writes.length, providers: rpc.size }));
    assert.deepEqual(reads, []);
    for (const route of ["/", broadcast.postPath]) {
      const page = await worker.dispatchFetch(origin + route, { headers: { accept: "text/html" } });
      assert.equal(page.status, 200);
      assert.equal(await page.text(), "<main>site</main>");
    }
    const listing = await worker.dispatchFetch(origin + "/api/feed");
    const listingText = await listing.text();
    assert.equal(listing.status, 200, listingText);
    const feedBody = JSON.parse(listingText) as { posts: unknown[]; livePosts: unknown[] };
    assert.deepEqual(feedBody.posts, []);
    assert.equal(feedBody.livePosts.length, 1);
    assert.partialDeepStrictEqual(feedBody, {
      schema: "pirate.community-feed/1", communityId, livePosts: [{ postId, slug: broadcast.slug, state: "ended" }],
    });
    const playback = await worker.dispatchFetch(origin + path);
    assert.equal(playback.status, 200);
    assert.equal(await playback.text(), "piece");
    assert.deepEqual(reads, [object]);
    assert.deepEqual(unexpected, []);
    const admitted = await db.prepare("SELECT admission_state FROM live_broadcasts WHERE setup_id=?")
      .bind(setupId).first("admission_state");
    const pinned = await db.prepare("SELECT tx FROM live_paid_orders WHERE setup_id=?").bind(setupId).first("tx");
    if (author) {
      assert.deepEqual(results, [201, 200, 200, 201], "setup, public checkout, payer review, start");
      assert(writes.includes("/pirate-writer/bindings-check") && writes.includes(provider.stamp));
      assert.deepEqual(rpc, new Set(endpoints));
      assert.equal(pinned, h("6"));
      assert.equal(admitted, "preparing");
    } else {
      assert.deepEqual(results, Array(4).fill("503 live_paid_writer_invalid"));
      assert.deepEqual(writes, []);
      assert.equal(rpc.size, 0);
      assert.equal(pinned, null);
      assert.equal(admitted, null);
    }
  });
});

// Faults are in the installed inputs and peer, never the Live handlers.
// Refusing a writer must leave authenticated discovery and the old order intact.
test("installed author lifetime, session discovery and interrupted start", { timeout: 90_000 }, async t => {
  const page = "https://site.example";
  const site = await installation(page), { script, bindings, origin, communityId, identity, endpoints } = site;
  const setupId = crypto.randomUUID();
  const provider = providers(communityId, setupId);
  const lifetime = hashJson({ ...identity, role: "author" });
  let proof: string = lifetime, probes = 0, loss = "", operations = 0;
  const unexpected: string[] = [];
  const worker = new Miniflare({
    cf: false, modules: true, script, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    bindings, d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    serviceBindings: {
      COMMUNITY_LIVE_WRITER_SERVICE: async () => {
        unexpected.push("reader");
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_LIVE_AUTHOR_SERVICE: async (req: LocalRequest) => {
        const path = new URL(req.url).pathname;
        const headers = { [header]: proof };
        if (["authorization", "cookie", "origin", "x-live-capture", header].some(h => req.headers.has(h)))
          unexpected.push("browser inputs");
        if (req.method === "HEAD" && path === probe) {
          probes++;
          if (loss === "slow") await new Promise(resolve => setTimeout(resolve, 1500));
          if (loss === "after probe") proof = "replaced";
          return new LocalResponse(null, { status: 204, headers });
        }
        operations++;
        if (req.method === "GET" && Object.hasOwn(provider.replies, path)) {
          const data = JSON.stringify(provider.replies[path]);
          if (loss === "body" && path === provider.stamp) {
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(data));
                proof = "retired";
                controller.close();
              },
            });
            return new LocalResponse(body as unknown as ConstructorParameters<typeof LocalResponse>[0], { headers });
          }
          return new LocalResponse(data, { headers });
        }
        unexpected.push(req.method + " " + path);
        return new LocalResponse(null, { status: 403 });
      },
      COMMUNITY_PIN_SERVICE: async () => new LocalResponse(JSON.stringify({ bytes: LIVE_ROOM })),
    },
    outboundService: async (req: LocalRequest) => {
      if (endpoints.some(endpoint => new URL(req.url).origin === endpoint) && req.method === "POST") {
        const { id, method, params } = JSON.parse(await req.text());
        return new LocalResponse(JSON.stringify({ jsonrpc: "2.0", id, result: provider.chain(method, params) }));
      }
      unexpected.push("outside");
      return new LocalResponse(null, { status: 403 });
    },
  });
  t.after(() => worker.dispose());
  const { db, bindingId, named, host, reserve } = await hosting(worker, site, provider, setupId, page);
  const member = { origin: page, authorization: "Bearer " + named, "content-type": "application/json" };
  const input = JSON.stringify({ requestId: crypto.randomUUID(), title: "Set" });
  const setup = (fault: string) => worker.dispatchFetch(origin + "/api/live/setup", { method: "POST", body: input,
    headers: { ...host, "content-type": "application/json", "x-fixture-mode": fault } });
  async function discover(available: boolean, fault = "") {
    const mode = { "x-fixture-mode": fault };
    const replies = await Promise.all([
      worker.dispatchFetch(origin + "/api/session", { headers: { ...host, ...mode } }),
      worker.dispatchFetch(origin + "/api/named/session", { method: "POST", headers: { ...member, ...mode },
        body: JSON.stringify({ communityId, generation: 2 }) }),
    ]);
    const sessions = await Promise.all(replies.map(async (response, index) => {
      const body = await response.json() as { authenticated: boolean; liveHost?: boolean; livePaid?: boolean; error?: string };
      const { authenticated, liveHost, livePaid } = body;
      if (available) t.diagnostic(JSON.stringify({ session: index ? "named" : "ordinary", probes,
        status: response.status, authenticated, liveHost, livePaid }));
      return { response, body };
    }));
    for (const { response, body } of sessions) {
      assert.equal(response.status, 200, body.error);
      assert.equal(body.authenticated, true);
      assert.equal(!!body.liveHost, available);
      assert.equal(!!body.livePaid, available);
    }
  }
  await t.test("both sessions require independent author approval", async () => {
    // Exercise the cold Miniflare author bridge on the rejected action first.
    // Neither session should spend its discovery deadline starting that bridge.
    const denied = await worker.dispatchFetch(origin + "/api/named/actions/live/setup", {
      method: "POST", headers: { ...member, origin: "https://unapproved.invalid" }, body: input });
    assert.equal(denied.status, 403, await denied.text());
    assert(probes > 0, "the rejected action reached the author");
    const ready = probes;
    await discover(true);
    assert.equal(probes - ready, 4, "each session checks its author before and after discovery");
    const before = probes;
    for (const fault of ["reader-only", "author-only", "shared", "injected", "url", "generation", "owner"]) {
      await discover(false, fault);
      assert.equal((await setup(fault)).status, 503, fault);
    }
    assert.equal(probes, before);
    await discover(false, "replace");
    assert.equal((await setup("replace")).status, 503);
    for (proof of [hashJson(identity), hashJson({ ...identity, role: "author", bootId: "9".repeat(64) })]) {
      await discover(false);
      assert.equal((await setup("")).status, 503);
    }
    proof = lifetime;
    loss = "slow";
    await discover(false);
    loss = "after probe";
    await discover(false);
    loss = "";
    proof = lifetime;
    assert.equal(operations, 0);
    const created = await worker.dispatchFetch(origin + "/api/named/actions/live/setup", {
      method: "POST", headers: member, body: input });
    assert.equal(created.status, 201, await created.text());
  });

  await reserve();
  provider.mine();
  const capture = { ...host, "x-live-capture": crypto.randomUUID() };
  const go = () => worker.dispatchFetch(origin + "/api/live/setup/" + setupId + "/go-live",
    { method: "POST", headers: capture });
  await t.test("loss during issuer read refuses admission and preserves the order", async () => {
    loss = "body";
    const refused = await go();
    assert.equal(proof, "retired");
    assert(!refused.ok);
    assert.equal(await db.prepare("SELECT count(*) FROM live_broadcasts").first("count(*)"), 0);
    const before = operations;
    assert.equal((await go()).status, 503);
    assert.equal(operations, before);
    assert.equal(await db.prepare("SELECT nonce FROM live_paid_orders").first("nonce"), provider.order.order);
  });
  loss = "";
  proof = lifetime;
  await t.test("lost start reply recovers the same capture, interrupted preparation can End", async () => {
    const first = await go();
    assert.equal(first.status, 201, await first.clone().text());
    await first.body?.cancel();
    const again = await go();
    assert.equal(again.status, 200, await again.clone().text());
    const { broadcast } = await again.json() as { broadcast: { id: string } };
    assert.equal(await db.prepare("SELECT broadcast_id FROM live_broadcasts").first("broadcast_id"), broadcast.id);
    const post = (action: string, body: object) => worker.dispatchFetch(
      origin + "/api/live/broadcast/" + broadcast.id + "/" + action,
      { method: "POST", headers: { ...capture, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("heartbeat", { failed: true })).status, 200);
    proof = "lost";
    assert.equal((await post("end", {})).status, 503);
    proof = lifetime;
    await db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id=?").bind(a("8"), bindingId).run();
    assert(!(await post("end", {})).ok);
    await db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id=?").bind(hostWallet, bindingId).run();
    const ended = await post("end", {});
    assert.equal(ended.status, 200, await ended.text());
    assert.equal(await db.prepare("SELECT admission_state FROM live_broadcasts").first("admission_state"), "unpublished");
    assert.equal(await db.prepare("SELECT count(*) FROM live_broadcasts").first("count(*)"), 1);
    assert.deepEqual((await db.prepare("SELECT nonce,tx FROM live_paid_orders").all()).results, [{ nonce: provider.order.order, tx: h("6") }]);
  });
  assert.deepEqual(unexpected, []);
});
