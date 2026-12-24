// The payer of one livestream signs in with an ordinary wallet, beside a host
// who is signed in to the site in the same browser.
//
// How this could go wrong, written before the check:
// 1. The payer's cookie opens anything but reserving, reviewing and confirming.
// 2. It opens another invitation or payment than the one it was made for.
// 3. A text signed to pay signs somebody in as a member, or the other way round.
// 4. Signing in or out as payer ends the host's session, or the other way round.
// 5. A payer becomes a member, or gets a profile or a notification.
// 6. A write passes without the payer's own CSRF token or from another origin.
// 7. The payer passes for the host, or a wallet that did not sign passes for the payer.
// 8. A payer reserves or is asked to pay while the owner holds broadcasts after a return.
// 9. A payer's session comes back to life with a restored database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { liveOrders } from "../services/community-live-evidence.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { communityRuntime } from "./community-runtime.ts";
import { configuration, publisher } from "./fixtures/release-admission.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";

const host = privateKeyToAccount(`0x${"44".repeat(32)}`), wallet = privateKeyToAccount(`0x${"33".repeat(32)}`);
const stranger = privateKeyToAccount(`0x${"55".repeat(32)}`);
const owner = "0x" + "2".repeat(40), origin = configuration.app.origin;
type Auth = { cookie: string; csrf: string };

async function site(runtime?: Miniflare) {
  const hold = { on: false };
  const community = await communityRuntime({ profiles: true, runtime });
  const { db } = community;
  const ddl = await readFile(new URL("../apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", import.meta.url), "utf8");
  for (const part of ddl.replace(/--.*$/gm, "").split(";")) if (part.trim()) await db.prepare(part).run();
  const env = {
    DB: db, MEDIA: community.media, JOBS: { send: async () => undefined },
    ASSETS: { fetch: async () => new Response("<main></main>", { headers: { "content-type": "text/html" } }) },
    COMMUNITY_NAME: "Payer", PLAN_ID: "plan-payer", APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
    COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`, MANAGED_PROFILE_HASH: "payer-fixture",
    COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
    UPGRADE_HOLD: { fetch: async () => hold.on ? Response.json({ schema: "pirate.community-return-hold/1",
      copySha256: "a".repeat(64), returnId: "b".repeat(64) }) : new Response(null, { status: 404 }) },
    LIVE_HOST_WALLET: host.address, LIVE_PAID_OWNER: owner,
    LIVE_SWARM_NODE_URL: "https://writer.invalid", LIVE_SWARM_GATEWAY_URL: "https://gateway.invalid",
    LIVE_SWARM_FEED_PRIVATE_KEY: "99".repeat(32),
  } as unknown as CommunityEnv;
  const posts = releasePostsFixture(publisher, configuration);
  const live = publicationConfiguration(env);
  assert.ok(live);
  const writer = createSwarmLiveTransport(db, community.media, live, { recoverOnStart: false });
  const clock = { now: Date.now() };
  let quotes = 0;
  const ports: CommunityDependencies = {
    now: () => clock.now,
    deployment: { ...firstSong, origin, posts: { ...firstSong.posts, address: configuration.postsContract },
      directoryProfile: { ...firstSong.directoryProfile, communityId: configuration.communityId,
        directory: configuration.directory, registry: configuration.registry } },
    configuration: async () => configuration, freshConfiguration: async () => configuration,
    verifyLogin: verifyLoginOffline, creatorHealth: async () => false,
    publicReads: { client: posts.client, profile: posts.profile },
    liveStartAdmission: { ...liveOrders(db, owner, { observe: async () => null, checkLocal: async () => true }, () => clock.now).admission,
      unpaid: async orders => new Set(orders.map(order => order.order)) },
    liveOrderQuote: async () => ({ chainId: 100, order: "0x" + String(++quotes).padStart(64, "5"), pricePerBlock: "209528",
      perChunk: String(209528n * 138240n), first: 10, last: 30, observedAtMs: clock.now, expiresAtMs: clock.now + 600_000 }),
    releaseRuntime: () => ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>,
  };
  const call = (path: string, options: { method?: string; body?: unknown; cookie?: string; csrf?: string; payer?: boolean; from?: string } = {}) => {
    const headers = new Headers({ origin: options.from ?? origin });
    if (options.cookie) headers.set("cookie", options.cookie);
    if (options.csrf) headers.set("x-csrf-token", options.csrf);
    if (options.payer) headers.set("x-live-payer", "1");
    if (options.body) headers.set("content-type", "application/json");
    return communityFetch(new Request(origin + path, { method: options.method ?? "GET", headers,
      body: options.body ? JSON.stringify(options.body) : undefined }), env, ports);
  };
  const post = (path: string, options: Parameters<typeof call>[1] = {}) => call(path, { method: "POST", ...options });
  const read = async (response: Response, status = 200) => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text) as Record<string, string>;
  };
  const held = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
  async function member(account = host): Promise<Auth> {
    const { id, message } = await read(await post("/api/auth/challenge", { body: { address: account.address } }));
    const verified = await post("/api/auth/verify", { body: { id, signature: await account.signMessage({ message: message! }) } });
    return { cookie: held(verified), csrf: (await read(verified)).csrf! };
  }
  async function payer(link: string, account = wallet): Promise<Auth> {
    const base = "/api/live/payer/" + link;
    const { id, message } = await read(await post(base + "/challenge", { body: { address: account.address } }));
    const verified = await post(base + "/verify", { body: { id, signature: await account.signMessage({ message: message! }) } });
    return { cookie: held(verified), csrf: (await read(verified)).csrf! };
  }
  async function invitation(auth: Auth, requestId: string) {
    const created = await read(await post("/api/live/setup", { ...auth, body: { requestId, title: "Evening" } }), 201) as unknown as
      { setup: { id: string }; reservationPath: string };
    return { id: created.setup.id, link: "live-invite/" + created.reservationPath.split("/").at(-1)!, path: created.reservationPath };
  }
  const tally = async () => (await db.prepare(`SELECT (SELECT COUNT(*) FROM community_accounts) AS accounts,
    (SELECT COUNT(*) FROM credential_bindings) AS wallets, (SELECT COUNT(*) FROM community_sessions) AS sessions`).first())!;
  return { community, db, clock, hold, call, post, read, member, payer, invitation, tally };
}

/** Every address the server names, as a request can spell it. */
async function routes() {
  const names = new Set<string>();
  for (const root of ["services", "packages"]) {
    const base = new URL(`../${root}/`, import.meta.url);
    for (const file of await readdir(base, { recursive: true })) {
      if (!file.endsWith(".ts")) continue;
      const source = await readFile(new URL(file, base), "utf8");
      for (const [, path] of source.matchAll(/["'`](\/api\/[\w./-]+)["'`]/g)) names.add(path!);
      // A pattern stands for each of its last words, with an id wherever it asks for one.
      for (const [, pattern] of source.matchAll(/\/\^((?:\\\/|[^/\n])*api(?:\\\/|[^/\n])+)\$\//g)) {
        const plain = pattern!.replaceAll("\\/", "/").replaceAll("\\.", ".");
        const filled = plain.replace(/\(?0x\[[^\]]+\]\{64\}\)?/g, "0x" + "3".repeat(64))
          .replace(/\(?\[[^\]]+\]\{36\}\)?/g, "11111111-1111-4111-8111-111111111111")
          .replace(/\(?\[[^\]]+\]\{64\}\)?/g, "3".repeat(64)).replace(/\(?\[\^\/\]\+\)?/g, "item");
        let open = [filled];
        for (let i = 0; i < 4; i++) open = open.flatMap(path => {
          const group = /\((?:\?:)?([^()]*)\)(\?)?/.exec(path);
          return group ? [...group[1]!.split("|"), ...(group[2] ? [""] : [])].map(word => path.replace(group[0], word)) : [path];
        });
        for (const path of open) if (/^\/api\/[\w./-]+$/.test(path)) names.add(path);
      }
    }
  }
  return [...names].sort();
}

test("a payer neither reserves nor pays while broadcasts are held after a return", { timeout: 180_000 }, async t => {
  const s = await site();
  t.after(() => s.community.dispose());
  const refused = { error: "community_return_broadcasts_held" };
  const orders = () => s.db.prepare("SELECT COUNT(*) AS n FROM live_paid_orders").first<number>("n");
  const hostAuth = await s.member(), invited = await s.invitation(hostAuth, "payer-setup-000001");

  s.hold.on = true;
  const reserving = { payer: true, ...await s.payer(invited.link) };
  assert.deepEqual(await s.read(await s.post(invited.path, reserving), 409), refused);
  assert.equal(await orders(), 0);
  s.hold.on = false;
  assert.deepEqual(await s.read(await s.post(invited.path, reserving)), { reserved: true });
  assert.equal(await orders(), 1);

  // The order was reserved before the copy was made.
  const issued = await s.read(await s.post(`/api/live/setup/${invited.id}/payment-link`, hostAuth));
  const handle = issued.sponsorUrl!.split("/").at(-1)!, review = "/api/live/payment-review/" + handle;
  s.hold.on = true;
  const paying = { payer: true, ...await s.payer("live-payment/" + handle) };
  assert.deepEqual(await s.read(await s.call(review, paying), 409), refused);
  // Asking whether an earlier payment arrived is still answered.
  assert.equal((await s.read(await s.post("/api/live/payment-confirmation/" + handle, paying))).phase, "waiting");
  s.hold.on = false;
  const offered = await s.read(await s.call(review, paying)) as unknown as { funding: { review: { payer: string } } };
  assert.equal(offered.funding.review.payer, wallet.address.toLowerCase());
});

test("a payer signs in beside the host and can only reserve, review and confirm one Live", { timeout: 180_000 }, async t => {
  const s = await site();
  t.after(() => s.community.dispose());
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const hostAuth = await s.member();
  const first = await s.invitation(hostAuth, "payer-setup-000001"), second = await s.invitation(hostAuth, "payer-setup-000002");
  let before = await s.tally();

  // Unknown links write nothing, and only the signing wallet gets in.
  await s.read(await s.post("/api/live/payer/live-invite/" + "0".repeat(64) + "/challenge", { body: { address: wallet.address } }), 404);
  const asked = await s.read(await s.post(`/api/live/payer/${first.link}/challenge`, { body: { address: wallet.address } }));
  assert.match(asked.message!, new RegExp("URI: " + origin + "/#/" + first.link));
  assert.match(asked.message!, /Chain ID: 100/);
  const verify = (link: string, id: string, signature: string) =>
    s.post(`/api/live/payer/${link}/verify`, { body: { id, signature } });
  const signature = await wallet.signMessage({ message: asked.message! });
  await s.read(await verify(first.link, asked.id!, await stranger.signMessage({ message: asked.message! })), 401);
  // Neither another link nor the member's sign-in takes this text.
  await s.read(await verify(second.link, asked.id!, signature), 401);
  await s.read(await s.post("/api/auth/verify", { body: { id: asked.id, signature } }), 401);
  const memberAsked = await s.read(await s.post("/api/auth/challenge", { body: { address: wallet.address } }));
  await s.read(await verify(first.link, memberAsked.id!, await wallet.signMessage({ message: memberAsked.message! })), 401);
  const opened = await verify(first.link, asked.id!, signature);
  const cookie = opened.headers.get("set-cookie")!;
  const payer: Auth = { cookie: cookie.split(";")[0]!, csrf: (await s.read(opened)).csrf! };
  assert.match(cookie, /^__Host-live_payer=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400$/);
  await s.read(await verify(first.link, asked.id!, signature), 401);

  // One browser holds both cookies, and each page reads its own.
  const both = hostAuth.cookie + "; " + payer.cookie;
  assert.equal((await s.read(await s.call("/api/session", { cookie: both }))).mossAddress, host.address.toLowerCase());
  assert.deepEqual(await s.read(await s.call("/api/live/payer/" + first.link, { cookie: both })),
    { payer: wallet.address.toLowerCase(), csrf: payer.csrf, title: "Evening" });
  await s.read(await s.call("/api/live/payer/" + second.link, { cookie: both }), 401);

  // Reserving: the own token, origin and invitation, never the host's in their place.
  const asPayer = { payer: true, cookie: both, csrf: payer.csrf };
  await s.read(await s.post(first.path, { ...asPayer, csrf: hostAuth.csrf }), 403);
  await s.read(await s.post(first.path, { ...asPayer, csrf: undefined }), 403);
  await s.read(await s.post(first.path, { ...asPayer, from: "https://elsewhere.invalid" }), 403);
  await s.read(await s.post(first.path, { ...asPayer, cookie: hostAuth.cookie, csrf: hostAuth.csrf }), 401);
  // A member's session reserves nothing, as from a tab opened before the upgrade.
  await s.read(await s.post(first.path, hostAuth), 401);
  await s.read(await s.post(first.path, { cookie: both, csrf: hostAuth.csrf }), 403);
  assert.equal(await s.db.prepare("SELECT COUNT(*) AS n FROM live_paid_orders").first("n"), 0);
  await s.read(await s.post(second.path, asPayer), 401);
  assert.deepEqual(await s.read(await s.post(first.path, asPayer)), { reserved: true });
  const order = await s.db.prepare("SELECT payer FROM live_paid_orders").first<{ payer: string }>();
  assert.equal(order!.payer, wallet.address.toLowerCase());

  // The payment link needs its own sign-in.
  const issued = await s.read(await s.post(`/api/live/setup/${first.id}/payment-link`, hostAuth), 200);
  const handle = issued.sponsorUrl!.split("/").at(-1)!;
  const review = "/api/live/payment-review/" + handle, confirm = "/api/live/payment-confirmation/" + handle;
  await s.read(await s.call(review, asPayer), 401);
  await s.read(await s.post(confirm, asPayer), 401);
  const paying = await s.payer("live-payment/" + handle);
  // The payer's own wallet as a member sees no terms either, with or without the header.
  assert.deepEqual(await s.tally(), before);
  const memberPayer = await s.member(wallet);
  before = await s.tally();
  for (const payer of [false, true]) await s.read(await s.call(review, { ...memberPayer, payer }), 401);
  assert.deepEqual(await s.read(await s.call("/api/live/payer/live-payment/" + handle, paying)),
    { payer: wallet.address.toLowerCase(), csrf: paying.csrf, title: "Evening" });
  assert.equal("title" in (await s.read(await s.call("/api/public/live-payment/" + handle)) as unknown as { funding: object }).funding, false);
  const pay = { payer: true, cookie: hostAuth.cookie + "; " + paying.cookie, csrf: paying.csrf };
  const offered = await s.read(await s.call(review, pay)) as unknown as { funding: { review: { payer: string } } };
  assert.equal(offered.funding.review.payer, wallet.address.toLowerCase());
  assert.equal((await s.read(await s.post(confirm, pay))).phase, "waiting");
  await s.read(await s.post(confirm, { ...pay, csrf: hostAuth.csrf }), 403);
  // The host's own page still sees the order, and another wallet does not.
  assert.equal((await s.read(await s.post(confirm, hostAuth))).phase, "waiting");
  const other = await s.payer("live-payment/" + handle, stranger);
  await s.read(await s.call(review, { payer: true, ...other }), 404);
  await s.read(await s.post(confirm, { payer: true, ...other }), 404);
  // The host's wallet as payer has no account, so it is not the host there.
  const hostAsPayer = await s.payer("live-payment/" + handle, host);
  await s.read(await s.post(confirm, { payer: true, ...hostAsPayer }), 404);

  await t.test("every other route refuses the payer exactly as it refuses a visitor", async () => {
    const own = /^\/api\/live\/(?:payer\/|setup\/reserve\/|payment-review\/|payment-confirmation\/)/;
    const all = (await routes()).filter(path => !own.test(path));
    assert.ok(all.length > 100, String(all.length));
    const mustRefuse = new Set(["/api/session", "/api/live/active", "/api/live/reserved-setup", "/api/profile/owner"]);
    const smuggled = paying.cookie.replace("__Host-live_payer=", "__Host-community_session=");
    const answers: unknown[] = [], asks = all.flatMap(path => ["GET", "POST"].map(method => ({ path, method })));
    // A few at a time. All at once overloads the local database, and a failed read is a 503.
    await Promise.all(Array.from({ length: 4 }, async () => { for (let ask; (ask = asks.pop());) {
      const { path, method } = ask;
      const body = method === "POST" ? { requestId: "payer-setup-000009", title: "Mine" } : undefined;
      const answer = async (who: object) => {
        const response = await s.call(path, { method, body, ...who });
        return [response.status, response.status < 400 ? "" : await response.text()];
      };
      const [visitor, asPayer, asMember] = await Promise.all([answer({}), answer({ payer: true, ...paying }),
        answer({ cookie: smuggled, csrf: paying.csrf })]);
      assert.deepEqual(asPayer, visitor, method + " " + path);
      assert.deepEqual(asMember, visitor, "as member " + method + " " + path);
      if (method === "GET" && mustRefuse.delete(path)) assert.equal(visitor[0], 401, path);
      answers.push(visitor[0]);
    } }));
    assert.deepEqual([...mustRefuse], []);
    // Many of these ask for a session. Otherwise the comparison proves little.
    assert.ok(answers.filter(status => status === 401).length > 30, String(answers.filter(status => status === 401).length));
  });

  // Signing out ends one of the two sessions and leaves the other.
  const out = await s.post(`/api/live/payer/live-payment/${handle}/sign-out`, { cookie: pay.cookie, csrf: paying.csrf });
  assert.match(out.headers.get("set-cookie")!, /^__Host-live_payer=; .*Max-Age=0$/);
  await s.read(await s.call(review, pay), 401);
  await s.read(await s.call("/api/session", { cookie: hostAuth.cookie }));
  const again = await s.payer("live-payment/" + handle);
  await s.read(await s.post("/api/logout", { cookie: hostAuth.cookie + "; " + again.cookie, csrf: hostAuth.csrf, body: {} }));
  await s.read(await s.call("/api/session", { cookie: hostAuth.cookie }), 401);
  await s.read(await s.call(review, { payer: true, ...again }));

  // No member came of it, and the session ends after a day.
  assert.deepEqual(await s.tally(), { ...before, sessions: Number(before.sessions) - 1 });
  s.clock.now += 86_400_001;
  await s.read(await s.call("/api/live/payer/live-payment/" + handle, again), 401);
});

test("a restored database keeps no session or challenge of a payer", { timeout: 120_000 }, async t => {
  const bundle = await build({
    entryPoints: [new URL("../deploy/linux/cold-reconcile.worker.ts", import.meta.url).pathname],
    bundle: true, format: "esm", write: false, external: ["cloudflare:workers"],
  });
  const sql = "SELECT challenge_id FROM login_challenges WHERE community_id=? AND community_origin=?";
  const source = "a".repeat(64);
  const runtime = new Miniflare({
    modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: "2026-08-06",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"],
    durableObjects: { AUDIT: { className: "RestoreAudit", useSQLite: true } },
    bindings: { COLD_PLAN_JSON: JSON.stringify({
      installationId: "restored", requestId: "restore-1", generation: 1, profileDigest: source, resourceId: "restored",
      communityId: configuration.communityId, origin, owningSourceSHA256: source,
      queries: [{ id: "challenges", sql, sha256: createHash("sha256").update(sql).digest("hex"), owningSourceSHA256: source }],
    }) },
  });
  const s = await site(runtime);
  t.after(() => s.community.dispose());
  const hostAuth = await s.member(), invited = await s.invitation(hostAuth, "payer-setup-000001");
  const reserving = await s.payer(invited.link);
  await s.read(await s.post(invited.path, reserving));
  const issued = await s.read(await s.post(`/api/live/setup/${invited.id}/payment-link`, hostAuth));
  const paying = "live-payment/" + issued.sponsorUrl!.split("/").at(-1)!, session = await s.payer(paying);
  // One text that nobody signed yet, and a row of another site that only begins alike.
  await s.read(await s.post(`/api/live/payer/${paying}/challenge`, { body: { address: wallet.address } }));
  await s.db.prepare(`INSERT INTO login_challenges(challenge_id,community_id,community_origin,subject,message,expires_at)
    VALUES('other',?,?,'subject','message',1)`).bind(configuration.communityId, origin + ".other/#/" + paying).run();
  await s.read(await s.call("/api/live/payer/" + paying, session));

  const reply = await runtime.dispatchFetch(origin + "/reconcile", { method: "POST" });
  const outcome = await reply.json() as { outcome: string; sessionCount: number; challengeCount: number };
  assert.deepEqual([outcome.outcome, outcome.sessionCount, outcome.challengeCount], ["offline-reconciled", 0, 0]);
  const { results } = await s.db.prepare("SELECT challenge_id FROM login_challenges").all();
  assert.deepEqual(results, [{ challenge_id: "other" }]);
  await s.read(await s.call("/api/live/payer/" + paying, session), 401);
});
