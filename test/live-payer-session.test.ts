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
// 10. A site that comes back with a new writer can never be upgraded again.
// 11. An upgrade changes the writer under an order that somebody can still use.
// 12. An old link asks a payer to pay again, or the owner never learns who paid.
// 13. The site takes no new paid Live after such a return.
// A later copy can hide the first order, merge two from one payer, duplicate
// them on retry, report an uncertain payment as paid or include another community.
// And while a payment for an earlier price may still be on its way:
// 14. Somebody else is asked to pay for another order of the same host.
// 15. A host waits for good, waits although no wallet was opened, or longer with each report.
// 16. Anyone but the payer of an order makes the host wait.
// 17. The wallet is opened so late that the price ends in it.
// 18. An order whose price ends during the next reservation is never looked at.
// 19. Going on from the invitation gives the payment to a wallet that did not
//     reserve it, to a member, before a reservation, or for longer than a day.
// 21. Whoever has paid is asked to reserve again when they open the link later.
// 22. A payer hears for good that the host can go live, or that the storage cannot be checked.
// 23. Another browser of the payer asks for the same payment again and says nothing.
// 25. A link still sells after the host made a new one, also in another window or
//     while the price is read. Or whoever reserved with the old one cannot finish.
// 20. A page names a time from which paying works again, and it does not yet.
// 24. A site with every activity counts more rows than one for a sign-in, and
//     refuses it. Two answers to one challenge at the same moment both count.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { privateKeyToAccount } from "viem/accounts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { requireSettledPaidLive } from "../deploy/linux/web2-live-paid-state.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { hashText } from "../packages/community/common.ts";
import { snapshot } from "./fixtures/live-paid-checkout.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { liveOrders } from "../services/community-live-evidence.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { LOST_LIVE, REVIEW_LIVE } from "../services/return-hold-file.ts";
import { returnReleaseApi } from "../services/return-hold.ts";
import { plansFolder, returnFiles } from "./fixtures/return-files.ts";
import { communityRuntime } from "./community-runtime.ts";
import { configuration, publisher } from "./fixtures/release-admission.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";

const host = privateKeyToAccount(`0x${"44".repeat(32)}`), wallet = privateKeyToAccount(`0x${"33".repeat(32)}`);
const stranger = privateKeyToAccount(`0x${"55".repeat(32)}`);
const firstOwner = "0x" + "2".repeat(40), origin = configuration.app.origin;
type Auth = { cookie: string; csrf: string };

type Community = Pick<Awaited<ReturnType<typeof communityRuntime>>, "db" | "media" | "dispose">;
async function site(runtime?: Miniflare, returned?: { community: Community; owner: string; now: number }) {
  const hold = { on: false, returnId: "b".repeat(64), quoting: (): void | Promise<void> => {} }, owner = returned?.owner ?? firstOwner;
  const community: Community = returned?.community ?? await communityRuntime({ installed: true, runtime });
  const { db } = community;
  const env = {
    DB: db, MEDIA: community.media, JOBS: { send: async () => undefined },
    ASSETS: { fetch: async () => new Response("<main></main>", { headers: { "content-type": "text/html" } }) },
    COMMUNITY_NAME: "Payer", PLAN_ID: "plan-payer", APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
    COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`, MANAGED_PROFILE_HASH: "payer-fixture",
    COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
    UPGRADE_HOLD: plansFolder((name) => hold.on ? returnFiles({ schema: "pirate.community-return-hold/1",
      copySha256: "a".repeat(64), returnId: hold.returnId })(name) : undefined),
    LIVE_HOST_WALLET: host.address, LIVE_PAID_OWNER: owner,
    LIVE_SWARM_NODE_URL: "https://writer.invalid", LIVE_SWARM_GATEWAY_URL: "https://gateway.invalid",
    LIVE_SWARM_FEED_PRIVATE_KEY: "99".repeat(32),
  } as unknown as CommunityEnv;
  const posts = releasePostsFixture(publisher, configuration);
  const live = publicationConfiguration(env);
  assert.ok(live);
  const writer = createSwarmLiveTransport(db, community.media, live, { recoverOnStart: false });
  const clock = { now: returned?.now ?? Date.now() };
  let quotes = returned ? 100 : 0;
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
    liveOrderQuote: async () => { await hold.quoting(); return { chainId: 100, order: "0x" + String(++quotes).padStart(64, "5"), pricePerBlock: "209528",
      perChunk: String(209528n * 138240n), first: 10, last: 30, observedAtMs: clock.now, expiresAtMs: clock.now + 600_000 }; },
    releaseRuntime: () => ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>,
  };
  const call = (path: string, options: { method?: string; body?: unknown; cookie?: string; csrf?: string; payer?: boolean; from?: string; extraHeaders?: Record<string, string> } = {}) => {
    const headers = new Headers({ origin: options.from ?? origin });
    if (options.cookie) headers.set("cookie", options.cookie);
    if (options.csrf) headers.set("x-csrf-token", options.csrf);
    if (options.payer) headers.set("x-live-payer", "1");
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) headers.set(k, v);
    }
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
  async function invitation(auth: Auth, requestId: string, title = "Evening") {
    const created = await read(await post("/api/live/setup", { ...auth, body: { requestId, title } }), 201) as unknown as
      { setup: { id: string }; reservationPath: string };
    return { id: created.setup.id, link: "live-invite/" + created.reservationPath.split("/").at(-1)!, path: created.reservationPath };
  }
  const tally = async () => (await db.prepare(`SELECT (SELECT COUNT(*) FROM community_accounts) AS accounts,
    (SELECT COUNT(*) FROM credential_bindings) AS wallets, (SELECT COUNT(*) FROM community_sessions) AS sessions`).first())!;
  return { community, db, env, ports, clock, hold, call, post, read, member, payer, invitation, tally };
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

test("nobody is asked to pay for another order while an earlier payment may still arrive", { timeout: 180_000 }, async t => {
  const s = await site(), hostAuth = await s.member(), minute = 60_000;
  t.after(() => s.community.dispose());
  let made = 0;
  async function order() {
    const invited = await s.invitation(hostAuth, "payer-setup-00000" + ++made);
    return { ...invited, reserve: async (account = wallet) => s.post(invited.path, { payer: true, ...await s.payer(invited.link, account) }) };
  }
  const link = async (id: string) =>
    (await s.read(await s.post(`/api/live/setup/${id}/payment-link`, hostAuth))).sponsorUrl!.split("/").at(-1)!;
  const tell = (handle: string, step: string, who: Auth) => s.post(`/api/live/payment-progress/${handle}/${step}`, { payer: true, ...who });
  const waiting = async () => s.read(await s.call("/api/live/reserved-setup", hostAuth));
  const held = (untilMs: number) => ({ error: "live_payment_on_its_way", untilMs });

  const first = await order();
  assert.deepEqual(await s.read(await first.reserve()), { reserved: true });
  // Only the latest invitation takes an order, so each is made when the one before is used.
  const second = await order();
  const handle = await link(first.id), paying = await s.payer("live-payment/" + handle), ends = s.clock.now + 10 * minute;
  // Neither the host nor another wallet can say so for the payer.
  await s.read(await tell(handle, "opened", hostAuth), 401);
  await s.read(await tell(handle, "opened", await s.payer("live-payment/" + handle, stranger)), 404);
  await s.read(await tell(handle, "opened", { ...paying, csrf: hostAuth.csrf }), 403);
  assert.deepEqual(await s.read(await tell(handle, "opened", paying)), { recorded: true });

  // The payer declines it. The same order is offered again at once, and its wallet can open again.
  await s.read(await s.call("/api/live/payment-review/" + handle, { payer: true, ...paying }));
  assert.deepEqual(await s.read(await tell(handle, "opened", paying)), { recorded: true });
  // A new price would already have to wait until ten minutes after this one.
  assert.deepEqual(await s.read(await s.post("/api/live/payment-confirmation/" + handle, { payer: true, ...paying })),
    { handle, chainId: 100, phase: "waiting", heldUntilMs: ends + 10 * minute, reported: "opened" });

  // The price ends with the request still open in the wallet.
  s.clock.now = ends;
  assert.deepEqual(await s.read(await second.reserve(stranger), 409), held(ends + 10 * minute));
  // The host also keeps the invitation that nobody has used yet.
  const unused = { title: "Evening", reservationPath: second.path };
  assert.deepEqual(await waiting(), {
    setupId: null,
    invitation: unused,
    heldUntilMs: ends + 10 * minute,
    heldForMs: 10 * minute,
  });
  // It is confirmed there after all. The wait counts from the first report.
  s.clock.now = ends + minute;
  for (let again = 0; again < 2; again++) {
    assert.deepEqual(await s.read(await tell(handle, "sent", paying)), { recorded: true });
    assert.deepEqual(await s.read(await second.reserve(stranger), 409), held(ends + 31 * minute));
    s.clock.now += 5 * minute;
  }
  // Whoever still has the old order open reads the same time there, payer and host.
  const over = { handle, chainId: 100, phase: "expired", heldUntilMs: ends + 31 * minute };
  assert.deepEqual(await s.read(await s.post("/api/live/payment-confirmation/" + handle, { payer: true, ...paying })), over);
  assert.deepEqual(await s.read(await s.post("/api/live/payment-confirmation/" + handle, hostAuth)), over);
  // It never arrived, so the host goes on.
  s.clock.now = ends + 31 * minute;
  assert.deepEqual(await waiting(), { setupId: null, invitation: unused });
  assert.deepEqual(await s.read(await second.reserve(stranger)), { reserved: true });

  // Nobody opened a wallet for this one, and in its last seconds nobody can.
  const quiet = await link(second.id), other = await s.payer("live-payment/" + quiet, stranger);
  s.clock.now += 10 * minute - 30_000;
  assert.deepEqual(await s.read(await tell(quiet, "opened", other), 409), { error: "live_price_ending" });
  s.clock.now += 30_000;
  const third = await order();
  assert.deepEqual(await s.read(await third.reserve()), { reserved: true });
  // Another browser of a payer who sent it learns so, while the price still holds.
  const late = await link(third.id), sender = await s.payer("live-payment/" + late);
  await s.read(await tell(late, "opened", sender));
  const sentAt = s.clock.now;
  await s.read(await tell(late, "sent", sender));
  const elsewhere = { payer: true, ...await s.payer("live-payment/" + late) };
  assert.deepEqual(await s.read(await s.post("/api/live/payment-confirmation/" + late, elsewhere)),
    { handle: late, chainId: 100, phase: "waiting", heldUntilMs: sentAt + 30 * minute, reported: "sent" });
  // Its payer had the wallet open all the same. The new price waits for that payment.
  const next = await link(third.id), review = "/api/live/payment-review/" + next;
  const nextPayer = { payer: true, ...await s.payer("live-payment/" + next) };
  await s.read(await s.call(review, nextPayer));
  assert.deepEqual(await s.read(await tell(quiet, "sent", other)), { recorded: true });
  assert.deepEqual(await s.read(await s.call(review, nextPayer), 409), held(s.clock.now + 30 * minute));

  // This price ends while the next one is being read, so nobody has looked for its payment.
  const fourth = await order();
  s.clock.now += 10 * minute - 1;
  s.hold.quoting = () => { s.clock.now += 1; };
  assert.deepEqual(await s.read(await fourth.reserve(stranger), 409), { error: "live_reservation_unavailable" });
});

test("a link that the host replaced sells nothing, and whoever reserved with it goes on", { timeout: 180_000 }, async t => {
  const s = await site();
  t.after(() => s.community.dispose());
  // Two windows of one host, each signed in for itself.
  const left = await s.member(), right = await s.member();
  let priced = 0;
  const count = () => { priced++; };
  s.hold.quoting = count;
  const orders = async () => (await s.db.prepare("SELECT setup_id AS id FROM live_paid_orders").all<{ id: string }>()).results.map(({ id }) => id);
  const reserve = async (invited: { link: string; path: string }, account = wallet) =>
    s.post(invited.path, { payer: true, ...await s.payer(invited.link, account) });
  const replaced = { error: "live_invitation_replaced" };

  const evening = await s.invitation(left, "payer-setup-000001"), night = await s.invitation(right, "payer-setup-000002", "Night");
  assert.deepEqual(await s.read(await reserve(evening), 409), replaced);
  assert.deepEqual([priced, await orders()], [0, []]);

  // The left window makes a new one while the price for the right one is being read.
  let morning: typeof evening | undefined;
  s.hold.quoting = async () => { count(); morning = await s.invitation(left, "payer-setup-000003", "Morning"); };
  assert.deepEqual(await s.read(await reserve(night), 409), replaced);
  s.hold.quoting = count;
  assert.deepEqual([priced, await orders()], [1, []]);
  assert.ok(morning);
  assert.deepEqual(await s.read(await reserve(morning)), { reserved: true });

  // The right window makes another. The order stands, its payer goes on with the
  // old link up to the payment, and the new link sells no second one.
  const noon = await s.invitation(right, "payer-setup-000004", "Noon");
  assert.deepEqual(await s.read(await reserve(morning)), { reserved: true });
  const { sponsorUrl } = await s.read(await s.post(`/api/live/payer/${morning.link}/continue`, await s.payer(morning.link)));
  const handle = sponsorUrl!.split("/").at(-1)!, paying = { payer: true, ...await s.payer("live-payment/" + handle) };
  const offered = await s.read(await s.call("/api/live/payment-review/" + handle, paying)) as unknown as { funding: { review: { payer: string } } };
  assert.equal(offered.funding.review.payer, wallet.address.toLowerCase());
  assert.deepEqual(await s.read(await reserve(noon, stranger), 409), { error: "live_reservation_unavailable" });
  assert.deepEqual(await orders(), [morning.id]);
  // Paid, it is still the Live that the host finds, in either window.
  await s.db.prepare("UPDATE live_paid_orders SET tx=?,height=11,block_hash=?,log_index=0 WHERE setup_id=?")
    .bind("0x" + "1".repeat(64), "0x" + "b".repeat(64), morning.id).run();
  for (const window of [left, right])
    assert.equal((await s.read(await s.call("/api/live/reserved-setup", window))).setupId, morning.id);
});

test("a site that returns with a new writer can be upgraded and takes a new paid Live", { timeout: 180_000 }, async t => {
  const s = await site(), hostAuth = await s.member();
  t.after(() => s.community.dispose());
  const base = await realpath(await mkdtemp(join(tmpdir(), "live-return-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  type Site = typeof s;
  const reserve = async (at: Site, invited: { link: string; path: string }) =>
    assert.deepEqual(await at.read(await at.post(invited.path, { payer: true, ...await at.payer(invited.link) })), { reserved: true });
  const paid = (at: Site, setup: string, digit: string) => at.db.prepare(
    "UPDATE live_paid_orders SET tx=?,height=5,block_hash=?,log_index=0 WHERE setup_id=?")
    .bind("0x" + digit.repeat(64), "0x" + "b".repeat(64), setup).run();
  // One Live is over, one was never paid in time, one is paid and has not begun.
  const over = await s.invitation(hostAuth, "payer-setup-000001");
  await reserve(s, over);
  await paid(s, over.id, "1");
  await s.db.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
    SELECT community_id,'over',setup_id,account_id,'over','over','ended','{"id":"over","state":"ended"}',1,1 FROM live_paid_orders WHERE setup_id=?`).bind(over.id).run();
  const late = await s.invitation(hostAuth, "payer-setup-000002");
  await reserve(s, late);
  s.clock.now += 700_000;
  const open = await s.invitation(hostAuth, "payer-setup-000003");
  await reserve(s, open);
  const link = (await s.read(await s.post(`/api/live/setup/${open.id}/payment-link`, hostAuth))).sponsorUrl!.split("/").at(-1)!;
  await paid(s, open.id, "2");

  // The copy, as a file of the new server. Its writer has a key of its own.
  const maintenance = join(base, "maintenance"), feedKeyFile = join(base, "feed"), file = join(base, "community.sqlite");
  await mkdir(maintenance, { mode: 0o700 });
  await writeFile(feedKeyFile, "99".repeat(32), { mode: 0o600 });
  const copy = new DatabaseSync(file);
  copy.exec("PRAGMA foreign_keys=OFF");
  const { results: parts } = await s.db.prepare(`SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    AND name NOT LIKE '_cf_%' ORDER BY type<>'table'`).all<{ type: string; name: string; sql: string }>();
  for (const { type, name, sql } of parts) {
    copy.exec(sql);
    if (type !== "table") continue;
    for (const row of (await s.db.prepare(`SELECT * FROM "${name}"`).all<Record<string, string | number | null>>()).results)
      copy.prepare(`INSERT INTO "${name}"(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  }
  // Paid, and closed by the old server because its storage was too short for a replay.
  const closed = ["0x" + "c".repeat(64)];
  copy.prepare(`INSERT INTO live_paid_orders SELECT community_id,'short',account_id,host_wallet,owner,payer,?,price_per_block,per_chunk,
    first_block,last_block,expires_ms,?,height,block_hash,log_index FROM live_paid_orders WHERE setup_id=?`).run(closed[0]!, "0x" + "4".repeat(64), open.id);
  copy.close();
  const newOwner = "0x" + "7".repeat(40), now = s.clock.now;
  let checks = 0;
  const upgrade = async (paidOwner = newOwner, at = now) => {
    // An installed site has these tables too, and the check finds its database by them.
    const database = join(base, `database-${++checks}`), snapshot = join(database, "community.sqlite");
    await mkdir(database, { mode: 0o700 });
    const source = new DatabaseSync(file);
    source.prepare("VACUUM INTO ?").run(snapshot);
    source.close();
    const installed = new DatabaseSync(snapshot);
    for (const table of ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"])
      installed.exec(`CREATE TABLE IF NOT EXISTS ${table}(id INTEGER)`);
    installed.close();
    await requireSettledPaidLive({
      live: { schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: host.address, paidOwner, feedKeyFile,
        swarmNodeUrl: "https://writer.invalid", swarmGatewayUrl: "https://gateway.invalid", gnosisRpcUrls: ["https://a.invalid", "https://b.invalid"] },
      target: { maintenanceDirectory: maintenance }, graph: { stateRoots: { database }, durableScope: "scope" },
    } as unknown as Parameters<typeof requireSettledPaidLive>[0], at);
  };
  await assert.rejects(upgrade(), /web2_live_paid_state_mismatch/);
  // The writer that came back too still owes this Live.
  settleCommunity(file, now, { paidOwner: firstOwner, hostWallet: host.address, copySha256: "a".repeat(64) });
  await assert.rejects(upgrade(firstOwner), /web2_live_paid_purchase_outstanding/);
  await assert.rejects(upgrade(), /web2_live_paid_state_mismatch/);
  for (let run = 0; run < 2; run++)
    assert.deepEqual(settleCommunity(file, now + run, { paidOwner: newOwner, hostWallet: host.address, copySha256: "a".repeat(64), closed }).paidWithoutBroadcast,
      [open.id, "short"].sort());
  await upgrade();

  const db = openSqliteD1(file);
  t.after(() => db.close());
  const back = await site(undefined, { owner: newOwner, now,
    community: { db: db as unknown as D1Database, media: s.community.media, dispose: async () => undefined } });
  const hostBack = await back.member();
  // Old links offer nothing to pay, to the payer or to the host.
  for (const path of [open.link, late.link, "live-payment/" + link])
    await back.read(await back.post(`/api/live/payer/${path}/challenge`, { body: { address: wallet.address } }), 404);
  await back.read(await back.call("/api/public/live-payment/" + link), 404);
  await back.read(await back.post(`/api/live/setup/${open.id}/payment-link`, hostBack), 404);
  // The owner reads who paid for a Live that cannot come any more, and nothing of the one closed before.
  const view = async (at: Site, auth: Auth, communityId = configuration.communityId, work?: string) =>
    await returnReleaseApi(new Request(origin + "/api/operator/return" + (work ? "/release" : ""), {
      headers: { cookie: auth.cookie, origin, "x-csrf-token": auth.csrf, "content-type": "application/json" },
      ...(work && { method: "POST", body: JSON.stringify(work === "drawings" ? { work, offerIds: [] } : { work }) }),
    }), at.env, {
      context: { communityId, origin }, freshController: async () => host.address, rewards: () => null,
    }) as { held: string[]; lostLives?: { payer: string; paid: boolean; orderRef: string }[] };
  back.hold.on = true;
  const payer = wallet.address.toLowerCase();
  const firstPaid = { payer, paid: true, orderRef: "0x" + "2".repeat(64) };
  await assert.rejects(view(back, await back.member(stranger)), { status: 403, code: "community_owner_required" });
  await assert.rejects(view(back, hostBack, `0x${"9".repeat(64)}`), { status: 401, code: "session_required" });
  assert.deepEqual((await view(back, hostBack)).lostLives, [firstPaid]);
  await view(back, hostBack, configuration.communityId, "comments");
  await view(back, hostBack, configuration.communityId, "payouts");
  await view(back, hostBack, configuration.communityId, "drawings");
  const released = await view(back, hostBack, configuration.communityId, "broadcasts");
  assert.deepEqual(released, { held: [], drawings: [], lostLives: [firstPaid] });
  assert.deepEqual(await view(back, hostBack), released);
  back.hold.on = false;
  assert.deepEqual(await view(back, hostBack), { held: [], drawings: [] });

  const next = await back.invitation(hostBack, "payer-setup-000009");
  await reserve(back, next);
  assert.match((await back.read(await back.post(`/api/live/setup/${next.id}/payment-link`, hostBack))).sponsorUrl!, /[a-f0-9]{64}$/);
  // From here on the guard holds for the new writer as it did for the old one.
  await assert.rejects(upgrade(), /web2_live_paid_quote_open/);
  await assert.rejects(upgrade("0x" + "8".repeat(40)), /web2_live_paid_state_mismatch/);
  await upgrade(newOwner, now + 700_000);
  await paid(back, next.id, "3");
  await assert.rejects(upgrade(newOwner, now + 700_000), /web2_live_paid_purchase_outstanding/);
  assert.deepEqual((await back.db.prepare("SELECT setup_id AS id,owner FROM live_paid_orders ORDER BY nonce").all<{ id: string; owner: string }>()).results
    .map(row => [row.id, row.owner]).sort(), [[over.id, firstOwner], [late.id, firstOwner], [open.id, firstOwner], ["short", firstOwner], [next.id, newOwner]].sort());

  // The same payer has now paid for two different Lives. The next copy also
  // contains an unconfirmed reservation and an order from another community.
  const second = join(base, "second.sqlite");
  await db.prepare("VACUUM INTO ?").bind(second).run();
  const ledger = new DatabaseSync(second);
  const reserveRow = ledger.prepare(`INSERT INTO live_paid_orders SELECT ?,?,account_id,host_wallet,owner,?,?,
    price_per_block,per_chunk,first_block,last_block,expires_ms,NULL,NULL,NULL,NULL FROM live_paid_orders WHERE setup_id=?`);
  reserveRow.run(configuration.communityId, "uncertain", stranger.address, "0x" + "f".repeat(64), next.id);
  reserveRow.run("other-community", "other", host.address, "0x" + "e".repeat(64), next.id);
  ledger.close();
  const live = { paidOwner: "0x" + "8".repeat(40), hostWallet: host.address, copySha256: "c".repeat(64) };
  settleCommunity(second, now + 2, live);
  settleCommunity(second, now + 3, live);
  const readCopy = async (path: string, copySha256: string, at: number) => {
    const restored = openSqliteD1(path);
    t.after(() => restored.close());
    const again = await site(undefined, { owner: live.paidOwner, now: at,
      community: { db: restored as unknown as D1Database, media: s.community.media, dispose: async () => undefined } });
    const signedIn = await again.member();
    again.env.UPGRADE_HOLD = plansFolder(returnFiles({ schema: "pirate.community-return-hold/1",
      copySha256, returnId: "d".repeat(64) }));
    return { restored, orders: (await view(again, signedIn)).lostLives };
  };
  const { restored, orders } = await readCopy(second, live.copySha256, now + 3);
  const secondPaid = { payer, paid: true, orderRef: "0x" + "3".repeat(64) };
  const reservation = orders?.find(order => !order.paid);
  assert.ok(reservation);
  assert.match(reservation.orderRef, /^[0-9a-f]{64}$/);
  assert.notEqual(reservation.orderRef, "f".repeat(64));
  assert.deepEqual(orders, [
    secondPaid, firstPaid, { payer: stranger.address, paid: false, orderRef: reservation.orderRef },
  ]);

  // The first return could not establish closure. A later copy proves it for
  // just one of the payer's orders. A retry without that proof cannot undo it.
  const nonce = await restored.prepare("SELECT nonce FROM live_paid_orders WHERE setup_id=?").bind(open.id).first<string>("nonce");
  assert.ok(nonce);
  const notices = async (db: typeof restored) => (await db.prepare("SELECT key,value FROM karaoke_state WHERE key GLOB ? ORDER BY key")
    .bind(LOST_LIVE + "*").all<{ key: string; value: string }>()).results.map(({ key, value }) => ({ key, notice: JSON.parse(value) }));
  const expected = (await notices(restored)).map(({ key, notice }) =>
    ({ key, notice: key === LOST_LIVE + nonce ? { ...notice, closed: true } : notice }));
  let source = restored;
  for (const [index, proof] of [[nonce], []].entries()) {
    const path = join(base, `later-${index}.sqlite`), copySha256 = (index ? "f" : "e").repeat(64);
    await source.prepare("VACUUM INTO ?").bind(path).run();
    settleCommunity(path, now + 4 + index, { ...live, copySha256, closed: proof });
    const after = await readCopy(path, copySha256, now + 4 + index);
    source = after.restored;
    assert.deepEqual(after.orders, [secondPaid, reservation]);
    assert.deepEqual(await notices(after.restored), expected);
  }
});

test("a payer signs in beside the host and can only reserve, review and confirm one Live", { timeout: 180_000 }, async t => {
  const s = await site();
  t.after(() => s.community.dispose());
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const hostAuth = await s.member();
  const second = await s.invitation(hostAuth, "payer-setup-000002"), first = await s.invitation(hostAuth, "payer-setup-000001");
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
  // The same answer twice at the same moment opens one session.
  const answers = await Promise.all([verify(first.link, asked.id!, signature), verify(first.link, asked.id!, signature)]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 401]);
  assert.equal(await s.db.prepare("SELECT COUNT(*) AS n FROM login_challenges WHERE community_origin LIKE 'payer-session:%'").first("n"), 1);
  const opened = answers.find(({ status }) => status === 200)!;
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
    const own = /^\/api\/live\/(?:payer\/|setup\/reserve\/|payment-review\/|payment-confirmation\/|payment-progress\/)/;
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

test("the wallet that reserved goes on to its own payment, and nobody else does", { timeout: 120_000 }, async t => {
  const s = await site();
  t.after(() => s.community.dispose());
  const hostAuth = await s.member();
  const second = await s.invitation(hostAuth, "payer-setup-000002"), first = await s.invitation(hostAuth, "payer-setup-000001");
  const carry = (link: string, who: object) => s.post(`/api/live/payer/${link}/continue`, who);
  const links = async () => (await s.community.media.list({ prefix: `live/${configuration.communityId}/payment-link/` })).objects.length;
  const payer = await s.payer(first.link), beside = { cookie: hostAuth.cookie + "; " + payer.cookie, csrf: payer.csrf };

  // Nothing is reserved, so there is nothing to go on to and nothing is made.
  await s.read(await carry(first.link, beside), 404);
  assert.equal(await links(), 0);
  await s.read(await s.post(first.path, { payer: true, ...beside }));

  // The invitation can be in anyone's hands. Only the session of the wallet that reserved counts.
  await s.read(await carry(first.link, await s.payer(first.link, stranger)), 404);
  await s.read(await carry(first.link, await s.payer(first.link, host)), 404);
  await s.read(await carry(second.link, await s.payer(second.link)), 404);
  await s.read(await carry(second.link, beside), 401);
  await s.read(await carry(first.link, hostAuth), 401);
  await s.read(await carry(first.link, await s.member(wallet)), 401);
  await s.read(await carry(first.link, { ...beside, csrf: hostAuth.csrf }), 403);
  await s.read(await carry(first.link, { ...beside, from: "https://elsewhere.invalid" }), 403);
  await s.read(await s.call(`/api/live/payer/${first.link}/continue`, beside), 405);
  assert.equal(await links(), 0);

  // Five minutes later the new session still ends with the one it came from.
  const before = await s.tally();
  s.clock.now += 300_000;
  const moved = await carry(first.link, beside), cookie = moved.headers.get("set-cookie")!;
  assert.match(cookie, /^__Host-live_payer=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=86100$/);
  const { sponsorUrl, ...rest } = await s.read(moved);
  assert.deepEqual(rest, {});
  const link = "live-payment/" + sponsorUrl!.split("/").at(-1)!;
  assert.notEqual(cookie.split(";")[0], payer.cookie);
  const opened = { cookie: hostAuth.cookie + "; " + cookie.split(";")[0]! };
  const session = await s.read(await s.call("/api/live/payer/" + link, opened));
  assert.equal(session.payer, wallet.address.toLowerCase());
  const review = "/api/live/payment-review/" + sponsorUrl!.split("/").at(-1)!;
  const offered = await s.read(await s.call(review, { payer: true, ...opened })) as unknown as { funding: { review: { payer: string } } };
  assert.equal(offered.funding.review.payer, wallet.address.toLowerCase());
  // It opens the payment alone, and the invitation's session still opens the invitation alone.
  await s.read(await s.call("/api/live/payer/" + first.link, opened), 401);
  await s.read(await s.call(review, { payer: true, ...beside }), 401);
  await s.read(await carry(link, { ...opened, csrf: session.csrf }), 404);

  // The host's page issues the same link, and a lost reply is asked for again. One order, one link.
  assert.equal((await s.read(await s.post(`/api/live/setup/${first.id}/payment-link`, hostAuth))).sponsorUrl, sponsorUrl);
  assert.equal((await s.read(await carry(first.link, beside))).sponsorUrl, sponsorUrl);
  assert.equal(await links(), 1);
  assert.equal(await s.db.prepare("SELECT COUNT(*) AS n FROM live_paid_orders").first("n"), 1);
  assert.deepEqual(await s.tally(), before);

  // The payer paid and left, and the price ended before any page had recorded it.
  // The one link leads to that payment, and no way leads to a second reservation.
  s.clock.now += 600_001;
  const status = async () => {
    const again = await carry(first.link, await s.payer(first.link)), who = again.headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await s.read(again)).sponsorUrl, sponsorUrl);
    await s.read(await s.call("/api/live/payer/" + link, { cookie: who }));
    return (await s.read(await s.call(sponsorUrl!)) as unknown as { funding: { phase: string } }).funding.phase;
  };
  assert.equal(await status(), "expired");
  await s.db.prepare("UPDATE live_paid_orders SET tx=?,height=11,block_hash=?,log_index=0 WHERE setup_id=?")
    .bind("0x" + "1".repeat(64), "0x" + "b".repeat(64), first.id).run();
  assert.equal(await status(), "preparing");
  // Used by a live that is over.
  await s.db.prepare(`INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
    SELECT community_id,'over',setup_id,account_id,'over','over','ended','{"id":"over","state":"ended"}',1,1 FROM live_paid_orders WHERE setup_id=?`).bind(first.id).run();
  assert.equal(await status(), "preparing");
  // The payer hears so from the site's own records, and the host's check still asks the chain.
  const asked = async (who: object, code = 200) =>
    s.read(await s.post("/api/live/payment-confirmation/" + link.split("/")[1]!, who), code);
  const paying = { payer: true, ...await s.payer(link) }, used = { handle: link.split("/")[1]!, chainId: 100, tx: "0x" + "1".repeat(64) };
  assert.deepEqual(await asked(paying), { ...used, phase: "ended" });
  await s.db.prepare("UPDATE live_broadcasts SET admission_state='live' WHERE broadcast_id='over'").run();
  assert.deepEqual(await asked(paying), { ...used, phase: "live" });
  await asked({ payer: true, ...await s.payer(link, stranger) }, 404);
  await asked(hostAuth, 503);
  // Another wallet still learns nothing.
  await s.read(await carry(first.link, await s.payer(first.link, stranger)), 404);
  s.clock.now += 86_400_000;
  await s.read(await s.call("/api/live/payer/" + link, opened), 401);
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

test("a sent report always holds its 30 minutes, whatever else the page sends", { timeout: 120_000 }, async t => {
  const s = await site(), hostAuth = await s.member(), minute = 60_000;
  t.after(() => s.community.dispose());
  let made = 0;
  async function makeOrder() {
    const invited = await s.invitation(hostAuth, "sent-hold-setup-00000" + ++made);
    return {
      ...invited,
      reserve: async (account = wallet) => s.post(invited.path, { payer: true, ...await s.payer(invited.link, account) }),
    };
  }
  const link = async (id: string) =>
    (await s.read(await s.post(`/api/live/setup/${id}/payment-link`, hostAuth))).sponsorUrl!.split("/").at(-1)!;
  const tell = (handle: string, step: string, who: Auth, extraHeaders?: Record<string, string>) =>
    s.post(`/api/live/payment-progress/${handle}/${step}`, {
      payer: true, ...who, ...(extraHeaders ? { extraHeaders } : {}),
    });

  const first = await makeOrder();
  assert.deepEqual(await s.read(await first.reserve()), { reserved: true });
  const second = await makeOrder();
  const handle = await link(first.id), paying = await s.payer("live-payment/" + handle);
  const ends = s.clock.now + 10 * minute;
  assert.deepEqual(await s.read(await tell(handle, "opened", paying)), { recorded: true });
  const sentAt = s.clock.now;
  // Any extra client headers (including a stale payment nonce) cannot shorten the 30-minute hold.
  assert.deepEqual(await s.read(await tell(handle, "sent", paying, { "x-live-payment-nonce": "0" })), { recorded: true });
  assert.deepEqual(await s.read(await tell(handle, "sent", paying, { "x-live-payment-nonce": "999", "x-custom-hint": "cancelled" })), { recorded: true });

  s.clock.now = ends + minute;
  assert.deepEqual(await s.read(await second.reserve(stranger), 409),
    { error: "live_payment_on_its_way", untilMs: sentAt + 30 * minute });
  assert.equal((await s.read(await s.call("/api/live/reserved-setup", hostAuth))).heldUntilMs, sentAt + 30 * minute);
  assert.deepEqual(
    await s.read(await s.post("/api/live/payment-confirmation/" + handle, { payer: true, ...paying })),
    { handle, chainId: 100, phase: "expired", heldUntilMs: sentAt + 30 * minute },
  );

  // Still held 1 ms before the full 30 minutes elapse.
  s.clock.now = sentAt + 30 * minute - 1;
  assert.deepEqual(await s.read(await second.reserve(stranger), 409),
    { error: "live_payment_on_its_way", untilMs: sentAt + 30 * minute });

  // Released once the full 30 minutes pass.
  s.clock.now = sentAt + 30 * minute;
  assert.equal((await s.read(await s.call("/api/live/reserved-setup", hostAuth))).heldUntilMs, undefined);
  assert.deepEqual(await s.read(await second.reserve(stranger)), { reserved: true });
});

// A copied invitation can look unused after losing the reservation. Even a
// surviving reservation might have been spent after the snapshot. Exercise
// mounted handlers with seeded sessions, offline observations and no wallet.
for (const history of ["before reservation", "before reservation, late finality", "unpaid", "late receipt",
  "preparing", "outstanding", "confirmed", "admitted", "legacy live", "missing setup", "expired storage", "fresh invitation",
  "expired quote, host", "expired quote, payer", "expired quote, interrupted",
  "expired quote, release read error", "expired quote, release invalid JSON", "expired quote, release missing setup"] as const)
test("return review and reopening after release: " + history, async t => {
  const dir = await mkdtemp(join(tmpdir(), "live-return-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "copy.sqlite"), source = openSqliteD1(":memory:");
  t.after(() => source.close());
  for (const name of ["0001_setup", "0002_first_song", "0008_karaoke", "0011_manual_rewards", "0029_live", "0031_live_paid_orders"])
    await source.exec(await readFile("apps/community-wizard/infra/migrations/" + name + ".sql", "utf8"));
  const { communityId, controller } = configuration, payer = wallet.address.toLowerCase();
  const hostWallet = host.address.toLowerCase(), now = Date.now(), until = now + 172_800_000;
  for (const [id, address, digit] of [["host", hostWallet, "a"], ["owner", controller, "b"]]) {
    await source.prepare("INSERT INTO community_accounts VALUES(?,?,1)").bind(id, "0x" + digit.repeat(64)).run();
    await source.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,1)").bind(id, id, address).run();
  }
  const expired = history.startsWith("expired quote");
  let objects = new Map<string, string>(), finalized = false, quotes = 0, sends = 0;
  let unreadableKey: string | undefined;
  const media = {
    async put(key: string, value: string, options?: R2PutOptions) {
      if (options?.onlyIf && objects.has(key)) return null;
      objects.set(key, value);
      return {};
    },
    async get(key: string) {
      if (key === unreadableKey) throw Error("setup unavailable");
      return objects.has(key) ? new Response(objects.get(key)) : null;
    },
    async list({ prefix }: { prefix: string }) {
      const delimitedPrefixes = [...objects.keys()].filter(key => key.startsWith(prefix) && key.endsWith("/broadcast.json"))
        .map(key => key.slice(0, -"broadcast.json".length));
      return { delimitedPrefixes, truncated: false };
    },
  } as unknown as R2Bucket;
  let observations = 0;
  const mount = async (sql: typeof source, returned: boolean, at = now) => {
    const db = sql as unknown as D1Database;
    const app = await site(undefined, { community: { db, media, dispose: async () => {} }, owner: firstOwner, now: at });
    app.hold.on = returned;
    app.ports.liveStartAdmission = liveOrders(db, firstOwner, {
      async observe(order) {
        observations++;
        if (history === "unpaid") return null;
        return snapshot(order, at, finalized ? 21 : 19, 30, undefined,
          returned && history === "expired storage" ? 0 : 600_000);
      },
      // The receipt is durable before the final local storage check.
      async checkLocal() { return history !== "expired quote, interrupted"; },
    }, () => at).admission;
    const quote = app.ports.liveOrderQuote!;
    app.ports.liveOrderQuote = async scope => ({
      ...await quote(scope), order: "0x" + String(++quotes).padStart(64, "5"),
    });
    async function member(id: string, value: string) {
      await sql.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,'csrf',?)")
        .bind(hashText(value), communityId, origin, id, id, until).run();
      return { cookie: "__Host-community_session=" + value, csrf: "csrf" };
    }
    async function session(link: string) {
      const value = crypto.randomUUID().replaceAll("-", "").repeat(2);
      await sql.prepare("INSERT INTO login_challenges VALUES(?,?,?,?,?,?,0)")
        .bind(hashText(value), communityId, "payer-session:" + origin + "/#/" + link, payer, "csrf", until).run();
      return { cookie: "__Host-live_payer=" + value, csrf: "csrf", payer: true };
    }
    const broadcaster = await member("host", crypto.randomUUID().replaceAll("-", "").repeat(2));
    const owner = await member("owner", crypto.randomUUID().replaceAll("-", "").repeat(2));
    const start = (id: string) => app.post("/api/live/setup/" + id + "/go-live",
      { ...broadcaster, extraHeaders: { "x-live-capture": crypto.randomUUID() } });
    return { ...app, broadcaster, owner, session, start };
  };
  const old = await mount(source, false);
  const invited = await old.invitation(old.broadcaster, "return-invite-001");
  const missing = history.startsWith("before reservation") || history === "fresh invitation";
  let saved = new Map(objects);
  if (missing) await source.prepare("VACUUM INTO ?").bind(file).run();
  await old.read(await old.post(invited.path, await old.session(invited.link)));
  const link = await old.read(await old.post("/api/live/setup/" + invited.id + "/payment-link", old.broadcaster));
  const handle = link.sponsorUrl!.split("/").at(-1)!, payment = "live-payment/" + handle;
  const who = await old.session(payment), review = "/api/live/payment-review/" + handle;
  const confirm = "/api/live/payment-confirmation/" + handle;
  assert.ok((await old.read(await old.call(review, who))).funding);
  if (history !== "unpaid" && !expired) {
    await old.read(await old.post("/api/live/payment-progress/" + handle + "/opened", who));
    await old.read(await old.post("/api/live/payment-progress/" + handle + "/sent", who));
    sends++;
    finalized = history !== "late receipt" && history !== "before reservation, late finality";
    assert.equal((await old.read(await old.post(confirm, who))).phase, finalized ? "ready" : "confirming");
  }
  // A copied start already has a title and a post URL. Closing it can publish
  // both and tell the payer it finished. A lost replay alone proves neither.
  const admitted = history === "admitted" || history === "legacy live";
  const claimed = admitted || ["preparing", "outstanding", "confirmed", "missing setup", "expired storage"].includes(history);
  const started = claimed ? await old.read(await old.start(invited.id), 201) as unknown as {
    broadcast: { id: string; postId: string; slug: string; title: string };
  } : null;
  if (admitted) await source.prepare("UPDATE live_broadcasts SET admission_state='live',admitted_at_ms=? WHERE setup_id=?")
    .bind(history === "admitted" ? now : null, invited.id).run();
  const marker = "swarm_paid_soc_outstanding@" + now;
  if (history === "outstanding" || history === "confirmed" || history === "admitted")
    await source.prepare(`INSERT INTO live_swarm_publication_events(community_id,broadcast_id,sequence,path,kind,
      status,byte_length,received_at_ms,attempts,feed_index,payload_sha256,confirmed_at_ms,error)
      SELECT community_id,broadcast_id,3,'live.m3u8','playlist',?,100,?,1,'0000000000000000',?,?,? FROM live_broadcasts`)
      .bind(history === "outstanding" ? "uploading" : "confirmed", now, "b".repeat(64),
        history === "outstanding" ? null : now, history === "outstanding" ? marker : null).run();
  if (!missing) {
    await source.prepare("VACUUM INTO ?").bind(file).run();
    saved = new Map(objects);
  }
  objects = saved;
  if (history === "missing setup") objects.delete(liveSetupKey(communityId, invited.id));
  const live = { paidOwner: firstOwner, hostWallet, copySha256: "a".repeat(64) };
  const settled = expired ? now + 700_000 : now;
  settleCommunity(file, settled, live);
  assert.deepEqual(settleCommunity(file, settled + 1, live).broadcasts, []);
  const db = openSqliteD1(file);
  t.after(() => db.close());
  const back = await mount(db, true, settled), path = "/api/operator/return";
  const view = () => back.call(path, back.owner).then(r => back.read(r));
  await back.read(await back.call(path, back.broadcaster), 403);
  const before = await view();
  assert.ok(before.held!.includes("broadcasts"));
  if (started && !admitted)
    assert.deepEqual((await back.read(await back.call("/api/live/posts"))).livePosts, []);
  if (expired) {
    assert.equal(before.lostLives, undefined);
    assert.equal(await db.prepare("SELECT tx FROM live_paid_orders").first("tx"), null);
    const release = (app: typeof back) => app.post(path + "/release", { ...app.owner, body: { work: "broadcasts" } })
      .then(r => app.read(r));
    const hostRead = (app: typeof back) => app.call("/api/live/reserved-setup", app.broadcaster).then(r => app.read(r));
    const tx = "0x" + "6".repeat(64), expected = [{ payer, paid: true, orderRef: tx }];
    finalized = true;
    if (history === "expired quote, host") {
      assert.equal((await release(back)).lostLives, undefined);
      assert.equal((await hostRead(back)).setupId, null);
    } else {
      const result = await back.post(confirm, await back.session(payment));
      if (history === "expired quote, interrupted") await back.read(result, 503);
      else {
        const pinned = await back.read(result);
        assert.equal(pinned.tx, tx);
        assert.notEqual(pinned.phase, "ready");
      }
    }
    assert.equal(await db.prepare("SELECT tx FROM live_paid_orders").first("tx"), tx);

    // Restart before any further payment check, including after a lost response.
    const reopened = openSqliteD1(file);
    t.after(() => reopened.close());
    const again = await mount(reopened, true, settled + 2);
    const ownerView = (app: typeof back) => app.call(path, app.owner).then(r => app.read(r));
    await again.read(await again.call(path, again.broadcaster), 403);
    const seen = await ownerView(again);
    assert.equal(seen.held!.includes("broadcasts"), history !== "expired quote, host");
    assert.deepEqual(seen.lostLives, expected);
    if (history.startsWith("expired quote, release")) {
      // Only the release encounters the fault. A failed response leaves the
      // controls the owner already saw in force, including for unrelated work.
      const key = liveSetupKey(communityId, invited.id), setup = objects.get(key);
      assert.ok(setup);
      const absent = history === "expired quote, release missing setup";
      const body = history === "expired quote, release invalid JSON" ? { work: "broadcasts" } : { work: "drawings", offerIds: [] };
      const submit = (app: typeof back) => app.post(path + "/release", { ...app.owner, body });
      const fresh = async (at: number) => {
        const connection = openSqliteD1(file);
        t.after(() => connection.close());
        return mount(connection, true, at);
      };
      if (absent) objects.delete(key);
      else {
        if (history === "expired quote, release read error") unreadableKey = key;
        else objects.set(key, "{");
        await again.read(await submit(again), 503);
        unreadableKey = undefined;
        objects.set(key, setup);
        assert.deepEqual(await ownerView(await fresh(settled + 3)), seen);
      }
      const success = await again.read(await submit(again));
      assert.deepEqual(success, { held: body.work === "drawings" ? ["broadcasts", "comments", "payouts"] : ["comments", "payouts", "drawings"],
        drawings: [], lostLives: expected });
      const retry = await fresh(settled + 4);
      assert.deepEqual(await ownerView(retry), success);
      const savedRelease = () => retry.db.prepare("SELECT value FROM karaoke_state WHERE key=?")
        .bind("communityReturn:" + retry.hold.returnId + ":" + body.work).first<string>("value");
      const first = await savedRelease();
      assert.ok(first);
      assert.deepEqual(await retry.read(await submit(retry)), success);
      assert.equal(await savedRelease(), first);
      return;
    }
    assert.deepEqual((await release(again)).lostLives, expected);
    assert.equal((await hostRead(again)).setupId, null);
    const paying = await again.session(payment);
    assert.equal((await again.call(review, paying)).ok, false);
    assert.equal((await again.post("/api/live/payment-progress/" + handle + "/sent", paying)).status, 409);
    assert.equal((await again.start(invited.id)).status, 409);
    const next = await again.invitation(again.broadcaster, "return-invite-004");
    assert.deepEqual(await again.read(await again.post(next.path, await again.session(next.link)), 409),
      { error: "live_reservation_unavailable" });
    assert.deepEqual({ quotes, sends }, { quotes: 1, sends: 0 });
    assert.deepEqual((await ownerView(again)).lostLives, expected);
    assert.equal(await reopened.prepare("SELECT count(*) AS n FROM karaoke_state WHERE key GLOB ?")
      .bind(LOST_LIVE + "*").first("n"), 0);

    const copy = join(dir, "next.sqlite");
    await reopened.prepare("VACUUM INTO ?").bind(copy).run();
    settleCommunity(copy, settled + 3, live);
    const later = openSqliteD1(copy);
    t.after(() => later.close());
    const returned = await mount(later, true, settled + 4);
    returned.hold.returnId = "c".repeat(64);
    const second = await ownerView(returned);
    assert.ok(second.held!.includes("broadcasts"));
    assert.deepEqual(second.lostLives, expected);
    return;
  }
  const released = await back.read(await back.post(path + "/release", { ...back.owner, body: { work: "broadcasts" } }));
  assert.ok(!released.held!.includes("broadcasts"));
  assert.deepEqual(released, await view());
  if (started) {
    const { id, postId, slug, title } = started.broadcast;
    assert.equal(title, "Evening");
    const posts = await back.read(await back.call("/api/live/posts")) as unknown as {
      livePosts: { postId: string; title: string; state: string }[];
    };
    assert.deepEqual(posts.livePosts.map(p => [p.postId, p.title, p.state]), admitted ? [[postId, title, "ended"]] : []);
    const direct = ["/api/public/live/" + postId, "/api/public/live-post/" + slug];
    for (const url of direct) {
      const result = await back.read(await back.call(url), admitted ? 200 : 404);
      if (admitted) assert.equal((result.broadcast as unknown as { title: string }).title, title);
      else assert.deepEqual(result, { error: "live_broadcast_not_found" });
    }
    if (history !== "missing setup") {
      const receipt = await back.read(await back.call(link.sponsorUrl!)) as unknown as {
        funding: { phase: string; transactions: { href: string }[] };
      };
      assert.equal(receipt.funding.phase, "preparing");
      assert.ok(receipt.funding.transactions[0]?.href.endsWith("0x" + "6".repeat(64)));
      const seen = observations;
      const result = await back.read(await back.post(confirm, await back.session(payment)), admitted ? 200 : 503);
      assert.deepEqual(result, admitted ? { handle, chainId: 100, phase: "ended", tx: "0x" + "6".repeat(64) }
        : { error: "live_payment_unavailable" });
      assert.equal(observations, seen);
      assert.deepEqual(await view(), released);
    }
    if (admitted) {
      assert.equal(before.lostLives, undefined);
      assert.equal(released.lostLives, undefined);
      return;
    }
    // A stale object pointer must not bypass the database on a direct read.
    if (history === "outstanding") {
      objects.set(`live/${communityId}/post/${postId}/broadcast.json`, JSON.stringify({ id }));
      objects.set(`live/${communityId}/broadcast/${id}/broadcast.json`, JSON.stringify(started.broadcast));
      for (const url of direct) await back.read(await back.call(url), 404);
      const other = crypto.randomUUID();
      objects.set(`live/${communityId}/broadcast/${other}/broadcast.json`, JSON.stringify({ ...started.broadcast, id: other }));
      assert.deepEqual((await back.read(await back.call("/api/live/posts"))).livePosts, []);
    }
  }
  const retry = (site: typeof back, requestId: string) => site.post("/api/live/setup",
    { ...site.broadcaster, body: { requestId, title: "Evening" } });
  assert.equal((await retry(back, "return-invite-001")).status, 409);
  if (history === "missing setup") assert.equal(objects.has(liveSetupKey(communityId, invited.id)), false);
  const initial = { quotes, sends };
  assert.equal(quotes, 1);
  finalized = true;
  if (history === "fresh invitation") {
    // Same writer, host, title and clock, but issued on this side of release.
    const fresh = await back.invitation(back.broadcaster, "return-invite-002");
    // Reopen the same database and objects with a new application instance.
    const restarted = openSqliteD1(file);
    t.after(() => restarted.close());
    const again = await mount(restarted, true);
    const replay = await again.read(await retry(again, "return-invite-002"));
    assert.equal(replay.reservationPath, fresh.path);
    const privateId = again.hold.returnId;
    const publicOnly = (body: unknown) => assert.doesNotMatch(JSON.stringify(body), new RegExp("returnId|" + privateId));
    publicOnly(replay);
    const visible = await again.read(await again.call("/api/live/reserved-setup", again.broadcaster));
    assert.ok(visible.invitation);
    publicOnly(visible);
    const sponsor = await again.session(fresh.link);
    publicOnly(await again.read(await again.call("/api/live/payer/" + fresh.link, sponsor)));
    await again.read(await again.post(fresh.path, sponsor));
    const shared = await again.read(await again.post("/api/live/setup/" + fresh.id + "/payment-link", again.broadcaster));
    publicOnly(await again.read(await again.call(shared.sponsorUrl!)));
    const pay = shared.sponsorUrl!.split("/").at(-1)!;
    const authorized = await again.session("live-payment/" + pay);
    const offer = await again.read(await again.call("/api/live/payment-review/" + pay, authorized));
    assert.ok(offer.funding);
    publicOnly(offer);
    assert.deepEqual({ quotes, sends }, { quotes: 2, sends: 1 });

    // The copy digest and clock can coincide. Only the return changes.
    const next = join(dir, "next.sqlite");
    await restarted.prepare("VACUUM INTO ?").bind(next).run();
    settleCommunity(next, now, live);
    const later = openSqliteD1(next);
    t.after(() => later.close());
    const returned = await mount(later, true);
    returned.hold.returnId = "c".repeat(64);
    const review = await returned.read(await returned.call(path, returned.owner));
    assert.ok(review.held!.includes("broadcasts"));
    const release = await returned.read(await returned.post(path + "/release", { ...returned.owner, body: { work: "broadcasts" } }));
    assert.ok(!release.held!.includes("broadcasts"));
    assert.equal((await retry(returned, "return-invite-002")).status, 409);
    assert.equal((await returned.post(fresh.path, await returned.session(fresh.link))).status, 409);
    assert.equal((await returned.call("/api/live/payment-review/" + pay, await returned.session("live-payment/" + pay))).ok, false);
    assert.deepEqual({ quotes, sends }, { quotes: 2, sends: 1 });
    return;
  }
  const reopen = await back.session(invited.link);
  const attempts = [];
  for (let i = 0; i < 2; i++) attempts.push((await back.post(invited.path, reopen)).status);
  const selected = await back.read(await back.call("/api/live/reserved-setup", back.broadcaster));
  assert.equal(selected.invitation, undefined);
  assert.equal((await back.read(await back.call("/api/live/payer/" + invited.link, reopen))).title, undefined);
  const continued = await back.post("/api/live/payer/" + invited.link + "/continue", reopen);
  const current = continued.ok ? (await back.read(continued)).sponsorUrl!.split("/").at(-1)! : handle;
  const paying = await back.session("live-payment/" + current);
  const offered = await back.call("/api/live/payment-review/" + current, paying);
  if (offered.ok) {
    assert.ok((await back.read(offered)).funding);
    if ((await back.post("/api/live/payment-progress/" + current + "/sent", paying)).ok) sends++;
  }
  if (missing) {
    assert.deepEqual({ quotes, sends, attempts, selected, offered: offered.ok, orders: await db.prepare("SELECT count(*) FROM live_paid_orders").first("count(*)") },
      { ...initial, attempts: [409, 409], selected: { setupId: null }, offered: false, orders: 0 });
    return;
  }
  if (history === "unpaid" || history === "late receipt") {
    const status = await back.read(await back.call(link.sponsorUrl!)) as unknown as { funding: { phase: string } };
    assert.equal(status.funding.phase, "expired");
    for (const step of ["opened", "sent"])
      assert.equal((await back.post("/api/live/payment-progress/" + handle + "/" + step, paying)).status, 409);
  }
  const savedNotice = (connection: typeof db) => connection.prepare("SELECT value FROM karaoke_state WHERE key GLOB ?")
    .bind(REVIEW_LIVE + "*").first<string>("value");
  const originalNotice = history === "late receipt" ? await savedNotice(db) : null;
  if (history === "late receipt") {
    assert.ok(originalNotice);
    assert.equal(JSON.parse(originalNotice).paid, false);
    const pinned = await back.read(await back.post(confirm, paying));
    assert.equal(pinned.tx, "0x" + "6".repeat(64));
    assert.notEqual(pinned.phase, "ready");
    assert.equal(await db.prepare("SELECT tx FROM live_paid_orders").first("tx"), "0x" + "6".repeat(64));
    assert.equal((await back.start(invited.id)).status, 409);
  }
  if (history === "outstanding")
    assert.equal(await db.prepare("SELECT error FROM live_swarm_publication_events").first("error"), marker);
  assert.deepEqual({ quotes, sends }, initial);
  assert.equal(offered.ok, false);
  assert.equal(selected.setupId, null);
  const orderRef = claimed ? "0x" + "6".repeat(64) : hashText("live-return:0x" + "1".padStart(64, "5")).slice(2);
  const expected = [{ payer, paid: claimed, orderRef, ...(history === "confirmed" && { spent: true }) }];
  assert.deepEqual(before.lostLives, expected);
  assert.deepEqual(released.lostLives, expected);
  const lateTx = "0x" + "6".repeat(64);
  const withReceipt = [{ payer, paid: false, orderRef, lateTx }];
  assert.deepEqual((await view()).lostLives, history === "late receipt" ? withReceipt : expected);

  if (history === "late receipt") {
    // The receipt arrived after release. Reopening must neither promote the
    // reservation to a confirmed start nor make another order available.
    const reopened = openSqliteD1(file);
    t.after(() => reopened.close());
    const again = await mount(reopened, true, now + 1);
    const seen = await again.read(await again.call(path, again.owner));
    assert.deepEqual(seen, { ...released, lostLives: withReceipt });
    for (const auth of [again.broadcaster, await again.session(payment), {}]) {
      const denied = await again.call(path, auth);
      assert.ok([401, 403].includes(denied.status));
      assert.doesNotMatch(await denied.text(), new RegExp(orderRef + "|" + lateTx));
    }
    await again.read(await again.post(path + "/release", { ...again.broadcaster, body: { work: "payouts" } }), 403);
    const fresh = await again.invitation(again.broadcaster, "return-invite-005");
    assert.deepEqual(await again.read(await again.post(fresh.path, await again.session(fresh.link)), 409),
      { error: "live_reservation_unavailable" });
    assert.deepEqual({ quotes, sends }, { quotes: 1, sends: 1 });

    const copy = join(dir, "next.sqlite");
    await reopened.prepare("VACUUM INTO ?").bind(copy).run();
    settleCommunity(copy, now + 2, live);
    const second = openSqliteD1(copy);
    t.after(() => second.close());
    const returned = await mount(second, true, now + 3);
    returned.hold.returnId = "c".repeat(64);
    assert.deepEqual(await returned.read(await returned.call(path, returned.owner)), { ...before, lostLives: withReceipt });
    const result = await returned.read(await returned.post(path + "/release", { ...returned.owner, body: { work: "broadcasts" } }));
    assert.deepEqual(result, seen);
    assert.equal(await savedNotice(second), originalNotice);
    assert.equal((await returned.start(invited.id)).status, 409);
    assert.deepEqual({ quotes, sends }, { quotes: 1, sends: 1 });

    // A damaged copy must never present arbitrary text or the order nonce as a receipt.
    for (const invalid of ["bad", "0x" + "0".repeat(64), "0x" + "1".padStart(64, "5")]) {
      await second.prepare("UPDATE live_paid_orders SET tx=?").bind(invalid).run();
      assert.deepEqual((await returned.read(await returned.call(path, returned.owner))).lostLives, expected);
    }
  }

  if (history === "unpaid") {
    // The old quote expires with no receipt. Its payment is observed only
    // after an unrelated new order has been reserved and paid.
    const at = now + 700_000, later = await mount(db, true, at);
    const fresh = await later.invitation(later.broadcaster, "return-invite-003");
    await later.read(await later.post(fresh.path, await later.session(fresh.link)));
    const sharing = await later.read(await later.post("/api/live/setup/" + fresh.id + "/payment-link", later.broadcaster));
    const pay = sharing.sponsorUrl!.split("/").at(-1)!;
    const authorized = await later.session("live-payment/" + pay);
    assert.ok((await later.read(await later.call("/api/live/payment-review/" + pay, authorized))).funding);
    let oldArrived = false;
    later.ports.liveStartAdmission = liveOrders(later.db, firstOwner, {
      async observe(order) {
        const copied = order.order.endsWith("1");
        if (copied && !oldArrived) return null;
        return snapshot(order, at, 21, 30, copied ? undefined : `0x${"8".repeat(64)}`, 600_000);
      },
      async checkLocal() { return true; },
    }, () => at).admission;
    const paid = () => later.post("/api/live/payment-confirmation/" + pay, authorized).then(r => later.read(r));
    assert.equal((await paid()).phase, "ready");
    oldArrived = true;
    const original = await later.read(await later.post(confirm, await later.session(payment)));
    assert.equal(original.tx, "0x" + "6".repeat(64));
    assert.notEqual(original.phase, "ready");
    assert.equal((await paid()).second, undefined);
    assert.equal((await later.read(await later.call("/api/live/reserved-setup", later.broadcaster))).setupId, fresh.id);
    assert.deepEqual((await view()).lostLives, withReceipt);
    await later.read(await later.start(fresh.id), 201);
  }
});
