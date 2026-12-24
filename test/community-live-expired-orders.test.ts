/** How the orders that nobody paid in time could stop Live after some months, or
 * make somebody pay twice, written before the change:
 * 1. All are asked about at once, and the providers refuse so many questions.
 * 2. One lost answer refuses Go live, although asking again would do.
 * 3. An answer that stays away counts as "not paid", and paying is offered again.
 * 4. One order without an answer hides the late payment of a later one.
 * 5. While the providers are away the page waits for every order in turn.
 * The routes, sessions, D1 and R2 are real. The two chain providers are a stand-in. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import type { Hex } from "viem";
import { CommunityError, hashText } from "../packages/community/common.ts";
import type { LiveOrderQuote } from "../services/community-live-evidence.ts";
import type { LiveStartAdmission } from "../services/community-live-start.ts";
import { communityLiveApi } from "../services/community-live.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { communityRuntime } from "./community-runtime.ts";

const word = (s: string) => ("0x" + createHash("sha256").update(s).digest("hex")) as Hex;
const wallet = (n: string) => "0x" + n.repeat(20);
const host = wallet("11"), owner = wallet("22"), sponsor = wallet("33");
const context = { communityId: word("community"), origin: "https://community.invalid" };
const EXPIRED = 11, ACCEPTED_AT_ONCE = 4;

async function community(t: TestContext) {
  const runtime = await communityRuntime({ profiles: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime, now = Date.now();
  await db.prepare(await readFile("apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", "utf8")).run();
  const login = async (subject: string) => {
    const account = crypto.randomUUID(), binding = crypto.randomUUID(), session = word("session" + subject).slice(2),
      csrf = word("csrf" + subject).slice(2);
    await db.batch([
      db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)").bind(account, word(subject), now),
      db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
        .bind(binding, account, subject, now),
      db.prepare(`INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at)
        VALUES(?,?,?,?,?,?,?)`).bind(hashText(session), context.communityId, context.origin, account, binding, csrf, now + 3_600_000),
    ]);
    return { account, headers: { origin: context.origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf } };
  };
  const musician = await login(host), payer = await login(sponsor);
  const env = { DB: db, MEDIA: media, LIVE_HOST_WALLET: host, LIVE_PAID_OWNER: owner, LIVE_SWARM_NODE_URL: "https://node.invalid",
    LIVE_SWARM_GATEWAY_URL: "https://node.invalid", LIVE_SWARM_FEED_PRIVATE_KEY: word("public test fixture only").slice(2) };
  const liveTransport = createSwarmLiveTransport(db, media, publicationConfiguration(env)!, { recoverOnStart: false });
  t.after(() => liveTransport.close());

  const expired = Array.from({ length: EXPIRED }, (_, i) => ({ setup: crypto.randomUUID(), order: word("order" + i) }));
  await db.batch(expired.map(({ setup, order }, i) => db.prepare(`INSERT INTO live_paid_orders
    (community_id,setup_id,account_id,host_wallet,owner,payer,nonce,price_per_block,per_chunk,first_block,last_block,expires_ms)
    VALUES(?,?,?,?,?,?,?,'1','138240',10,30,?)`)
    .bind(context.communityId, setup, musician.account, host, owner, sponsor, order, now - 1_000_000 + i)));

  // What the providers do with one question. Beyond their limit they refuse it.
  let asking = 0;
  const providers = { asked: [] as string[], paid: "", answer: (_order: string, _time: number): boolean => true };
  const admission: LiveStartAdmission = {
    owner,
    async confirm(_binding, order) {
      const time = providers.asked.push(order) && providers.asked.filter((one) => one === order).length;
      asking++;
      try {
        const refused = asking > ACCEPTED_AT_ONCE;
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (refused || !providers.answer(order, time)) throw new Error("live_order_unavailable");
        return order === providers.paid
          ? { phase: "confirming", tx: word("payment"), validUntilMs: Date.now() + 60_000 } : { phase: "expired" };
      } finally { asking--; }
    },
    async read() { return null; },
  };
  const quote: LiveOrderQuote = async () => ({ chainId: 100, order: word("next order"), pricePerBlock: "209528",
    perChunk: String(209528n * 138240n), first: 10, last: 30, observedAtMs: Date.now(), expiresAtMs: Date.now() + 30_000 });
  const call = async (path: string, who: typeof payer, method = "GET", body?: string) => {
    try {
      const response = await communityLiveApi(new Request(context.origin + path, { method, body,
        headers: { ...who.headers, ...(body ? { "content-type": "application/json" } : {}) } }), env, context,
        (value, status = 200) => Response.json(value, { status }),
        async () => ({ get config(): never { throw new Error("unexpected config access"); }, ports: { liveTransport } }),
        Date.now, admission, quote);
      return [response!.status, await response!.json()] as [number, Record<string, unknown>];
    } catch (error) {
      if (error instanceof CommunityError) return [error.status, { error: error.code }] as [number, Record<string, unknown>];
      throw error;
    }
  };
  const [status, created] = await call("/api/live/setup", musician, "POST",
    JSON.stringify({ requestId: "expired-orders-setup-1", title: "Evening broadcast" }));
  assert.equal(status, 201);
  const fresh = (change: Partial<typeof providers>) =>
    Object.assign(providers, { asked: [], paid: "", answer: () => true }, change);
  return {
    expired, providers, fresh,
    goLive: () => call("/api/live/reserved-setup", musician),
    pay: () => call(created.reservationPath as string, payer, "POST"),
    orders: async () => (await db.prepare("SELECT count(*) AS n FROM live_paid_orders").first<number>("n"))!,
  };
}
const unavailable = [503, { error: "live_payment_unavailable" }];

test("many expired orders and a lost answer do not stop Live", { timeout: 60_000 }, async (t) => {
  const { expired, providers, fresh, goLive, pay, orders } = await community(t);
  assert.deepEqual(await goLive(), [200, { setupId: null }]);
  assert.deepEqual([...providers.asked].sort(), expired.map(({ order }) => order).sort(), "each order is asked about once");
  fresh({ answer: (order, time) => order !== expired[4]!.order || time > 1 });
  assert.deepEqual(await goLive(), [200, { setupId: null }]);
  fresh({ answer: (order, time) => order !== expired[0]!.order || time > 1 });
  assert.deepEqual(await pay(), [200, { reserved: true }]);
  assert.equal(await orders(), EXPIRED + 1);
});

test("nobody is asked to pay again while an answer is missing", { timeout: 60_000 }, async (t) => {
  const { expired, providers, fresh, goLive, pay, orders } = await community(t);
  for (const silent of [expired[0]!, expired.at(-1)!]) {
    fresh({ answer: (order) => order !== silent.order });
    assert.deepEqual(await goLive(), unavailable);
    assert.equal(new Set(providers.asked).size, EXPIRED, "the others are still asked about");
    assert.deepEqual(await pay(), unavailable);
  }
  // The providers are away: a refusal after a few questions, not after all.
  fresh({ answer: () => false });
  assert.deepEqual(await goLive(), unavailable);
  assert.ok(new Set(providers.asked).size < EXPIRED);
  assert.deepEqual(await pay(), unavailable);
  // A payment that came late leads back to its own broadcast.
  const late = expired.at(-2)!;
  fresh({ paid: late.order });
  assert.deepEqual(await goLive(), [200, { setupId: late.setup }]);
  assert.deepEqual(await pay(), [409, { error: "live_reservation_unavailable" }]);
  assert.equal(await orders(), EXPIRED);
});
