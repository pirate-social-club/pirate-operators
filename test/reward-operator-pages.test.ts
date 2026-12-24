import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { hashText } from "../packages/community/common.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import { manualRewardsFixture, rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";

const singer = (n: number) => `singer_${String(n).padStart(5, "0")}`;
const wallet = (n: number) => `0x${(n + 0x1000).toString(16).padStart(40, "0")}`;

/** The operator's page, read over its real route, in a settled program. */
async function operatorPage() {
  const f = await manualRewardsFixture();
  const context = {
    communityId: rewardHash(601) as `0x${string}`,
    origin: "https://community.example",
    chainId: 6343,
    controller: rewardTestProfile.operatorWallet,
  };
  const token = "d".repeat(64), operator = f.principals[2]!;
  await f.db.prepare(
    "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
  ).bind(hashText(token), context.communityId, context.origin, operator.accountId, "binding_2",
    "csrf_pages", Date.now() + 86_400_000).run();
  await f.settle("offer_pages_01", "41");
  // Without the shares of the drawing itself, only what `add` writes counts.
  await f.db.prepare("DELETE FROM reward_credits WHERE program_id=?").bind(f.store.program).run();
  const profiles = await readFile(new URL(
    "../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url), "utf8");
  await f.db.prepare(/CREATE TABLE community_profiles[^;]*/.exec(profiles)![0]).run();
  const get = async <T>(path: string, status = 200) => {
    const response = (await rewardsCommunityApi(
      new Request(`${context.origin}${path}`, { headers: { cookie: `__Host-community_session=${token}` } }),
      { db: f.db, profile: rewardTestProfile, chain: f.chain, verification: f.provider,
        sources: f.sources, now: f.now, songs: async () => [] },
      context, new Headers(),
    ))!;
    assert.equal(response.status, status);
    return await response.json() as T;
  };
  return {
    ...f, get, context, token,
    /** Prize money in the payout account, so that a payment can be prepared. */
    async fund() {
      const funding = rewardHash(400);
      f.transfers.set(funding, { ...f.receipt(funding, rewardTestProfile.payoutWallet, "2000000"),
        blockNumber: "90", sender: `0x${"77".repeat(20)}` });
      await f.payments.fund("funding_pages_01", funding, 2, { kind: "prefunding",
        sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" });
    },
    /** One credit each for the singers from..to, worth 100000 units. */
    async add(from: number, to: number, state: "accepted" | "unclaimed") {
      const range = "WITH RECURSIVE seq(n) AS (SELECT ?1 UNION ALL SELECT n+1 FROM seq WHERE n<?2)";
      await f.db.batch([
        f.db.prepare(`${range} INSERT OR IGNORE INTO community_accounts(account_id,author_id,created_at)
          SELECT printf('singer_%05d',n),printf('author_%05d',n),1 FROM seq`).bind(from, to),
        f.db.prepare(`${range} INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state)
          SELECT printf('credit_%05d',n),?3,'offer_pages_01',printf('singer_%05d',n),printf('0x%040x',n+4096),'100000','0',?4 FROM seq`)
          .bind(from, to, f.store.program, state),
      ]);
    },
  };
}
type Ready = { account_id: string; credit_id: string; wallet: string; amount_atomic: string }[];
type Overview = { ready: Ready; readyNext: string | null; liabilities: Record<string, string> };

test("the operator's page lists 500 ready credits at once, and the ones behind them page by page", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 500, "accepted");
    const full = await f.get<Overview>("/api/operator/rewards");
    assert.equal(full.ready.length, 500);
    assert.equal(full.readyNext, null);

    await f.add(501, 1001, "accepted");
    const first = await f.get<Overview>("/api/operator/rewards");
    assert.deepEqual(first.liabilities,
      { total: "100100000", unclaimed: "0", held: "0", accepted: "100100000" });
    const listed = [...first.ready];
    const pages = [first.ready.length];
    for (let after = first.readyNext; after; ) {
      const page = await f.get<{ ready: Ready; next: string | null }>(
        `/api/operator/rewards/ready?after=${after}`);
      listed.push(...page.ready);
      pages.push(page.ready.length);
      after = page.next;
    }
    assert.deepEqual(pages, [500, 500, 1]);
    assert.deepEqual(listed.map((row) => row.account_id),
      Array.from({ length: 1001 }, (_, i) => singer(i + 1)));

    // The last winner can be paid, and then leaves the list.
    await f.fund();
    const payment = await f.payments.prepare("payment_pages_01", singer(1001));
    assert.equal(payment.recipient, wallet(1001));
    assert.equal(payment.amountAtomic, "100000");
    const { next } = await f.get<{ next: string | null }>(
      `/api/operator/rewards/ready?after=${first.readyNext}`);
    assert.equal(next, null);
  } finally {
    await f.dispose();
  }
});

test("a winner whose credits meet the end of a page is not split over two", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 501, "accepted");
    // Singer 499 now also holds the credits of 500 and 501.
    for (const id of ["00500", "00501"]) {
      const offer = `offer_pages_${id}`;
      await f.settle(offer, String(Number(id)));
      await f.db.prepare("DELETE FROM reward_credits WHERE offer_id=?").bind(offer).run();
      await f.db.prepare("UPDATE reward_credits SET offer_id=?,account_id=?,wallet=? WHERE credit_id=?")
        .bind(offer, singer(499), wallet(499), `credit_${id}`).run();
    }
    const first = await f.get<Overview>("/api/operator/rewards");
    assert.equal(first.ready.at(-1)!.account_id, singer(498));
    const rest = await f.get<{ ready: Ready; next: string | null }>(
      `/api/operator/rewards/ready?after=${first.readyNext}`);
    assert.deepEqual(rest.ready.map((row) => [row.account_id, row.credit_id]),
      ["credit_00499", "credit_00500", "credit_00501"].map((id) => [singer(499), id]));
    assert.equal(rest.next, null);
  } finally {
    await f.dispose();
  }
});

test("the operator's page adds up every unpaid credit, at 5,000 and past it", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 5000, "unclaimed");
    const at = await f.get<Overview>("/api/operator/rewards");
    assert.deepEqual(at.liabilities, { total: "500000000", unclaimed: "500000000", held: "0", accepted: "0" });
    await f.add(5001, 5001, "accepted");
    const past = await f.get<Overview>("/api/operator/rewards");
    assert.deepEqual(past.liabilities,
      { total: "500100000", unclaimed: "500000000", held: "0", accepted: "100000" });
    assert.equal(past.ready.length, 1);
    // With 18 decimals a few prizes together are more than an SQL integer holds.
    await f.db.prepare("UPDATE reward_credits SET amount_atomic='9000000000000000000' WHERE credit_id<=?")
      .bind("credit_00003").run();
    assert.deepEqual((await f.get<Overview>("/api/operator/rewards")).liabilities,
      { total: "27000000000499800000", unclaimed: "27000000000499700000", held: "0", accepted: "100000" });
  } finally {
    await f.dispose();
  }
});

// Ways the list of winners could fail, each covered below:
//  1. A state is wrong: a prize is called ready while its payment is out, or
//     expired after it was claimed.
//  2. A winner is lost or listed twice where a page ends, inside a drawing or
//     between two.
//  3. The answer carries an account id, a whole wallet or another community's name.
//  4. Somebody other than the program wallet reads it.
type Winner = { id: string; name: string | null; wallet: string; amountAtomic: string; state: string; claimBy: number | null };
type Winners = {
  token: string; decimals: number; next: string | null;
  drawings: { offerId: string; songTitle: string | null; drawnAt: number; winners: Winner[] }[];
};
const winnersPath = "/api/operator/rewards/winners";

test("each winner has one state, from the win to the payment or the end of the claim time", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 4, "unclaimed");
    const name = (community: string, n: number, text: string) => f.db.prepare(
      "INSERT INTO community_profiles(community_id,account_id,revision,display_name) VALUES(?,?,1,?)",
    ).bind(community, singer(n), text).run();
    await name(f.context.communityId, 1, "nightowl.pirate");
    await name(rewardHash(602), 2, "Name on another site");
    const settledAt = (await f.store.offer("offer_pages_01")).settled_at!;
    const states = async () => {
      const page = await f.get<Winners>(winnersPath);
      assert.equal(page.drawings.length, 1);
      return page.drawings[0]!.winners.map((winner) => winner.state);
    };
    const first = await f.get<Winners>(winnersPath);
    const drawing = await f.store.offer("offer_pages_01");
    assert.deepEqual(first, {
      token: rewardTestProfile.token, decimals: 6, next: null,
      drawings: [{
        offerId: "offer_pages_01", songTitle: null, drawnAt: drawing.cutoff_at,
        winners: [1, 2, 3, 4].map((n) => ({
          id: `credit_${String(n).padStart(5, "0")}`,
          name: n === 1 ? "nightowl.pirate" : null,
          wallet: `0x0000…${wallet(n).slice(-4)}`,
          amountAtomic: "100000", state: "unclaimed", claimBy: settledAt + REWARD_CLAIM_EXPIRY_MS,
        })),
      }],
    });

    await f.db.prepare("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id IN ('credit_00001','credit_00002')").run();
    // An older version kept a prize back when the palm was in use elsewhere.
    await f.db.prepare("UPDATE reward_credits SET claim_state='subject_conflict' WHERE credit_id='credit_00004'").run();
    assert.deepEqual(await states(), ["ready", "ready", "unclaimed", "unclaimed"]);

    await f.fund();
    const cancelled = await f.payments.prepare("payment_pages_01", singer(1));
    await f.payments.cancelPrepared(cancelled.paymentId);
    assert.deepEqual(await states(), ["ready", "ready", "unclaimed", "unclaimed"]);

    const payment = await f.payments.prepare("payment_pages_02", singer(1)), sent = rewardHash(401);
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_pages_02");
    await f.payments.outcome(payment.paymentId, "attempt_pages_02", "approved", sent);
    assert.deepEqual(await states(), ["paying", "ready", "unclaimed", "unclaimed"]);
    f.guard(payment, sent, [f.receipt(sent, payment.recipient, payment.amountAtomic)]);
    await f.payments.reconcile(payment.paymentId);
    assert.deepEqual(await states(), ["paid", "ready", "unclaimed", "unclaimed"]);

    // A claimed prize never lapses. The others do, at their last moment.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 1);
    assert.deepEqual(await states(), ["paid", "ready", "unclaimed", "unclaimed"]);
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);
    assert.deepEqual(await states(), ["paid", "ready", "expired", "expired"]);
  } finally {
    await f.dispose();
  }
});

type Page = Awaited<ReturnType<typeof operatorPage>>;
const send = async (f: Page, id: string) => {
  await f.payments.dispatch(id, "pay", "attempt_wait_01");
  await f.payments.outcome(id, "attempt_wait_01", "approved", rewardHash(401));
};
for (const [what, act] of [
  ["prepared and never sent", async () => {}],
  ["refused by the wallet", async (f, id) => {
    await f.payments.dispatch(id, "pay", "attempt_wait_01");
    await f.payments.outcome(id, "attempt_wait_01", "error");
    assert.equal((await f.store.payment(id)).state, "review_required");
  }],
  ["being cancelled", async (f, id) => {
    await send(f, id);
    await f.payments.dispatch(id, "cancel", "attempt_wait_02");
    await f.payments.outcome(id, "attempt_wait_02", "approved", rewardHash(402));
    assert.equal((await f.store.payment(id)).state, "submitted");
  }],
  ["blocked since the wallet changed", async (f, id) => {
    await send(f, id);
    await f.db.prepare("UPDATE reward_payments SET guard_nonce=? WHERE payment_id=?")
      .bind(String((0x5052n << 240n) | 1n), id).run();
  }],
] as [string, (f: Page, id: string) => Promise<void>][])
  test(`a prize whose payment is ${what} is there to finish`, async () => {
    const f = await operatorPage();
    try {
      await f.add(1, 1, "accepted");
      await f.fund();
      const { paymentId } = await f.payments.prepare("payment_wait_01", singer(1));
      await act(f, paymentId);
      const [drawing] = (await f.get<Winners>(winnersPath)).drawings;
      assert.deepEqual(drawing!.winners.map((winner) => winner.state), ["finish"]);
    } finally {
      await f.dispose();
    }
  });

test("the winners go on page by page, inside a drawing and into older ones", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 230, "unclaimed");
    // The second drawing is newer and ends exactly with the first page.
    await f.settle("offer_pages_02", "42");
    await f.db.prepare("DELETE FROM reward_credits WHERE offer_id='offer_pages_02'").run();
    await f.db.prepare("UPDATE reward_credits SET offer_id='offer_pages_02' WHERE credit_id<='credit_00100'").run();
    // A drawing that nobody won is not listed.
    await f.settle("offer_pages_03", "43");
    await f.db.prepare("DELETE FROM reward_credits WHERE offer_id='offer_pages_03'").run();
    const pages: [string, number][][] = [], ids: string[] = [];
    for (let after: string | null = ""; after !== null; ) {
      const page: Winners = await f.get<Winners>(`${winnersPath}${after && `?after=${after}`}`);
      pages.push(page.drawings.map((drawing) => [drawing.offerId, drawing.winners.length]));
      ids.push(...page.drawings.flatMap((drawing) => drawing.winners.map((winner) => winner.id)));
      after = page.next;
    }
    assert.deepEqual(pages, [[["offer_pages_02", 100]], [["offer_pages_01", 100]], [["offer_pages_01", 30]]]);
    assert.deepEqual(ids, Array.from({ length: 230 }, (_, i) => `credit_${String(i + 1).padStart(5, "0")}`));
    await assert.rejects(f.get(`${winnersPath}?after=nonsense`), { code: "invalid_reward_page" });
  } finally {
    await f.dispose();
  }
});

test("only the program wallet reads the winners", async () => {
  const f = await operatorPage();
  try {
    await f.add(1, 1, "unclaimed");
    await f.db.prepare("UPDATE community_sessions SET account_id=?,binding_id='binding_0'")
      .bind(f.principals[0]!.accountId).run();
    await assert.rejects(f.get(winnersPath), { code: "reward_operator_required", status: 403 });
  } finally {
    await f.dispose();
  }
});
