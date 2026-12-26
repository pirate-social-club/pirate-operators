/** How the orders that nobody paid in time could stop Live after some months, or
 * make somebody pay twice, written before the change:
 * 1. All are asked about at once, and the providers refuse so many questions.
 * 2. One lost answer refuses Go live, although asking again would do.
 * 3. An answer that stays away counts as "not paid", and paying is offered again.
 * 4. One order without an answer hides the late payment of a later one.
 * 5. While the providers are away the page waits for every order in turn.
 * And with one question for all orders:
 * 6. With a thousand orders the page still gives up before the last answer.
 * 7. A payment is missed: seen by one provider only, or not yet at the safe block.
 * 8. The bundling contract is silent or answers for another chain or block, and
 *    its answer counts, or Live stops although single questions would do.
 * 9. One order that never gets an answer hides a payment that was found.
 * 10. An order leaves the ledger, so its later payment is lost.
 * 11. The application or the installed runtime does not hand that question on.
 * The application's handler, sessions, D1 and R2 are real. The two chain providers are a stand-in. */
import assert from "node:assert/strict";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, parseAbiParameters, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashText } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import type { LiveOrderQuote } from "../services/community-live-evidence.ts";
import { batchCall, batchCreatedTopic, request, type Order } from "../services/community-live-receipt.ts";
import type { LiveStartAdmission } from "../services/community-live-start.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { withInstalledPaidLive } from "../services/live-paid-runtime.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { configuration as baseline } from "./fixtures/release-admission.ts";
import { onPayerLink } from "./fixtures/live-paid-checkout.ts";
import { communityRuntime } from "./community-runtime.ts";

const word = (s: string) => ("0x" + createHash("sha256").update(s).digest("hex")) as Hex;
const wallet = (n: string) => "0x" + n.repeat(20);
const host = wallet("11"), owner = wallet("22"), payerWallet = privateKeyToAccount(`0x${"33".repeat(32)}`);
const sponsor = payerWallet.address.toLowerCase();
const settings = validateConfig(baseline);
const context = { communityId: settings.communityId, origin: settings.app.origin };
const EXPIRED = 11, ACCEPTED_AT_ONCE = 4;

async function community(t: TestContext, count = EXPIRED, providersOnline?: { urls: readonly [string, string]; wire: (url: string, init: RequestInit) => Promise<Response> }) {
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
        VALUES(?,?,?,?,?,?,?)`).bind(hashText(session), context.communityId, context.origin, account, binding, csrf, now + 30 * 86_400_000),
    ]);
    return { account, headers: { origin: context.origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf } };
  };
  const musician = await login(host), payer = await login(sponsor);
  const env = { DB: db, MEDIA: media, LIVE_HOST_WALLET: host, LIVE_PAID_OWNER: owner, LIVE_SWARM_NODE_URL: "https://node.invalid",
    LIVE_SWARM_GATEWAY_URL: "https://node.invalid", LIVE_SWARM_FEED_PRIVATE_KEY: word("public test fixture only").slice(2) };
  const liveTransport = createSwarmLiveTransport(db, media, publicationConfiguration(env)!, { recoverOnStart: false });
  t.after(() => liveTransport.close());

  const expired = Array.from({ length: count }, (_, i) => ({ setup: crypto.randomUUID(), order: word("order" + i) }));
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
  // The application's own handler. With providers, the runtime of an installed
  // site builds the reader from their addresses.
  const configuration = async () => settings;
  const ports = {
    deployment: { ...firstSong, origin: context.origin, posts: { ...firstSong.posts, address: settings.postsContract },
      directoryProfile: { ...firstSong.directoryProfile, communityId: context.communityId,
        directory: settings.directory, registry: settings.registry } },
    configuration, freshConfiguration: configuration,
  } as unknown as CommunityDependencies;
  const application = { ...env, COMMUNITY_NAME: "Expired orders",
    COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM }) },
    ...(providersOnline ? { LIVE_PAID_RPC_A: providersOnline.urls[0], LIVE_PAID_RPC_B: providersOnline.urls[1] } : {}),
  } as unknown as CommunityEnv;
  const releaseRuntime = () => ({ liveTransport }) as unknown as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>;
  const send = (path: string, who: { headers: Record<string, string> }, method = "GET", body?: string) =>
    communityFetch(new Request(context.origin + path, { method, body,
      headers: { ...who.headers, ...(body ? { "content-type": "application/json" } : {}) } }), application,
      // The stand-in for the providers has no prices, so the quote is given.
      providersOnline ? { ...withInstalledPaidLive(path, application, ports, releaseRuntime, providersOnline.wire), liveOrderQuote: quote }
        : { ...ports, releaseRuntime, liveStartAdmission: admission, liveOrderQuote: quote });
  const call = async (...request: Parameters<typeof send>) => {
    const response = await send(...request);
    return [response.status, await response.json()] as [number, Record<string, unknown>];
  };
  const [status, created] = await call("/api/live/setup", musician, "POST",
    JSON.stringify({ requestId: "expired-orders-setup-1", title: "Evening broadcast" }));
  assert.equal(status, 201, JSON.stringify(created));
  const fresh = (change: Partial<typeof providers>) =>
    Object.assign(providers, { asked: [], paid: "", answer: () => true }, change);
  return {
    expired, providers, fresh,
    invitation: { title: "Evening broadcast", reservationPath: created.reservationPath },
    comeBack: () => call("/api/live/reserved-setup", musician),
    /** Only the order that waits for the host, if there is one. */
    goLive: async () => {
      const [found, { invitation: _, ...order }] = await call("/api/live/reserved-setup", musician);
      return [found, order] as [number, Record<string, unknown>];
    },
    // The payer signs in on the invitation with the wallet, and that session reserves.
    pay: async () => {
      const path = created.reservationPath as string, { origin, cookie, "x-csrf-token": csrf } = payer.headers;
      const session = await onPayerLink(path, { origin, cookie, "x-csrf-token": csrf, accountId: payer.account, account: payerWallet },
        (link, body) => send(link, { headers: { origin } }, "POST", body));
      return call(path, { headers: { origin, cookie: session.cookie, "x-csrf-token": session["x-csrf-token"] } }, "POST");
    },
    orders: async () => (await db.prepare("SELECT count(*) AS n FROM live_paid_orders").first<number>("n"))!,
  };
}
const unavailable = [503, { error: "live_payment_unavailable" }];

test("many expired orders and a lost answer do not stop Live", { timeout: 60_000 }, async (t) => {
  const { expired, providers, fresh, goLive, comeBack, pay, orders, invitation } = await community(t);
  // The host comes back, on any device, to the invitation nobody has used yet.
  assert.deepEqual(await comeBack(), [200, { setupId: null, invitation }]);
  assert.deepEqual([...providers.asked].sort(), expired.map(({ order }) => order).sort(), "each order is asked about once");
  fresh({ answer: (order, time) => order !== expired[4]!.order || time > 1 });
  assert.deepEqual(await goLive(), [200, { setupId: null }]);
  fresh({ answer: (order, time) => order !== expired[0]!.order || time > 1 });
  assert.deepEqual(await pay(), [200, { reserved: true }]);
  assert.equal(await orders(), EXPIRED + 1);
  const [found, order] = await comeBack();
  assert.equal(found, 200);
  assert.deepEqual(Object.keys(order), ["setupId"], "a reserved invitation is not offered again");
  assert.ok(order.setupId);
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

/** Two chain providers with the postage contract and Multicall3 behind them. */
function chain() {
  const urls = ["https://rpc-a.invalid", "https://rpc-b.invalid"] as const;
  const abi = parseAbi([
    "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])",
    "function getChainId() view returns (uint256)", "function getBlockNumber() view returns (uint256)"]);
  const number = (n: number) => "0x" + n.toString(16), full = (n: number | bigint) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
  const LATEST = 140, SAFE = { [urls[0]]: 130, [urls[1]]: 128 } as Record<string, number>, FINAL = 120;
  type Paid = { order: Order; at: number; tx: Hex; only?: string; silent?: boolean };
  const state = { paid: [] as Paid[], bundle: "answers" as "answers" | "silent" | "other chain" | "other block" | "short", requests: 0 };
  const terms = (setup: string, order: string): Order => ({ community: context.communityId, setup: word(setup), order, owner, payer: sponsor,
    first: 10, last: 30, depth: 21, bucketDepth: 16, pricePerBlock: "1", perChunk: "138240", total: String(138240n * 2n ** 21n) });
  function result(url: string, method: string, params: any[]): unknown {
    const seen = state.paid.filter((one) => !one.only || one.only === url);
    const event = ({ order, at, tx }: Paid) => ({ address: request(order).buy.to, topics: [batchCreatedTopic, request(order).batch],
      removed: false, logIndex: "0x2", blockNumber: number(at), blockHash: word("block" + at), transactionHash: tx, transactionIndex: "0x0",
      data: encodeAbiParameters(parseAbiParameters("uint256,uint256,address,uint8,uint8,bool"),
        [BigInt(order.total), BigInt(order.perChunk) + 1n, owner as Hex, 21, 16, true]) });
    const byTx = seen.find(({ tx }) => tx === params[0]);
    const call = (data: string, height: number): Hex => {
      const hit = seen.find(({ order, at }) => at <= height && batchCall(order).data === data);
      return hit ? encodeAbiParameters(parseAbiParameters("address,uint8,uint8,bool,uint256,uint256"),
        [owner as Hex, 21, 16, true, 138241n, BigInt(hit.at)]) : `0x${"0".repeat(384)}`;
    };
    if (method === "eth_chainId") return "0x64";
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "safe" ? SAFE[url]! : params[0] === "finalized" ? FINAL : Number(params[0]);
      return { number: number(n), hash: word("block" + n), transactions: seen.filter(({ at }) => at === n).map(({ tx }) => tx) };
    }
    if (method === "eth_getLogs") {
      const hit = seen.find(({ order }) => request(order).batch === params[0].topics[1]);
      if (hit?.silent) throw new Error("no answer");
      return hit ? [event(hit)] : [];
    }
    if (method === "eth_getTransactionByHash" && byTx) {
      const { buy } = request(byTx.order);
      return { ...event(byTx), hash: byTx.tx, chainId: "0x64", from: sponsor, to: buy.to, input: buy.data, value: "0x0" };
    }
    if (method === "eth_getTransactionReceipt" && byTx)
      return { ...event(byTx), from: sponsor, to: request(byTx.order).buy.to, status: "0x1", logs: [event(byTx)] };
    assert.equal(method, "eth_call");
    const [{ to, data }, tag] = params, height = tag === "latest" ? LATEST : Number(tag);
    if (to !== "0xca11bde05977b3631167028862be2a173976ca11") return call(data, height);
    // One provider is enough to spoil the bundle.
    const fault = url === urls[1] ? state.bundle : "answers";
    if (fault === "silent") throw new Error("no answer");
    const answers = (decodeFunctionData({ abi, data }).args![0] as readonly { target: Hex; callData: Hex }[]).map(({ target, callData }) => {
      if (target.toLowerCase() !== to) return call(callData, height);
      return decodeFunctionData({ abi, data: callData }).functionName === "getChainId"
        ? full(fault === "other chain" ? 1 : 100) : full(fault === "other block" ? height - 60 : height);
    });
    return encodeFunctionResult({ abi, functionName: "aggregate3",
      result: answers.slice(0, fault === "short" ? -1 : undefined).map((returnData) => ({ success: true, returnData })) });
  }
  return {
    urls, LATEST, FINAL, state,
    async wire(url: string, init: RequestInit) {
      // The node of the site knows no batch.
      if (!urls.includes(new URL(url).origin as typeof urls[0])) return new Response(null, { status: 404 });
      state.requests++;
      const { id, method, params } = JSON.parse(String(init.body));
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json({ jsonrpc: "2.0", id, result: result(new URL(url).origin, method, params) });
    },
    pay: ({ setup, order }: { setup: string; order: string }, at: number, more: Partial<Paid> = {}) => {
      state.paid.push({ order: terms(setup, order), at, tx: word("tx" + order), ...more });
    },
  };
}
const nothing = [200, { setupId: null }];

test("a thousand expired orders cost a few questions, and a late payment is still found", { timeout: 60_000 }, async (t) => {
  const c = chain(), { expired, goLive, pay, orders } = await community(t, 1_000, c);
  assert.deepEqual(await goLive(), nothing);
  assert.ok(c.state.requests <= 30, `${c.state.requests} requests`);
  // Mined a moment ago: the newest block has it, the safe one does not.
  c.pay(expired[700]!, c.LATEST);
  assert.deepEqual(await goLive(), [200, { setupId: expired[700]!.setup }]);
  assert.deepEqual(await pay(), [409, { error: "live_reservation_unavailable" }]);
  assert.equal(await orders(), 1_000, "every order stays");
});

test("what only one provider says is unknown, never unpaid", { timeout: 60_000 }, async (t) => {
  const c = chain(), { expired, goLive, pay, orders } = await community(t, 20, c);
  c.pay(expired[3]!, 100, { only: c.urls[1] });
  assert.deepEqual(await goLive(), unavailable);
  assert.deepEqual(await pay(), unavailable);
  delete c.state.paid[0]!.only;
  assert.deepEqual(await goLive(), [200, { setupId: expired[3]!.setup }]);
  assert.equal(await orders(), 20);
});

test("without a good bundle every order is asked about on its own", { timeout: 60_000 }, async (t) => {
  const c = chain(), { expired, goLive, pay } = await community(t, 7, c);
  for (const fault of ["silent", "other chain", "other block", "short"] as const) {
    c.state.bundle = fault;
    c.state.requests = 0;
    assert.deepEqual(await goLive(), nothing, fault);
    assert.ok(c.state.requests >= 7 * 6, `${fault}: ${c.state.requests} requests`);
  }
  c.pay(expired[5]!, 100);
  assert.deepEqual(await goLive(), [200, { setupId: expired[5]!.setup }]);
  assert.deepEqual(await pay(), [409, { error: "live_reservation_unavailable" }]);
});

test("an order without an answer holds back a new payment and nothing else", { timeout: 60_000 }, async (t) => {
  const c = chain(), { expired, goLive, pay } = await community(t, 20, c);
  c.pay(expired[0]!, 100, { silent: true });
  assert.deepEqual(await goLive(), unavailable);
  assert.deepEqual(await pay(), unavailable);
  // Mined and not final yet, so only this reading knows of it.
  c.pay(expired[9]!, c.FINAL + 2);
  assert.deepEqual(await goLive(), [200, { setupId: expired[9]!.setup }]);
  assert.deepEqual(await pay(), [409, { error: "live_reservation_unavailable" }]);
});
