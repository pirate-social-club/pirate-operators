import assert from "node:assert/strict";
import { test } from "node:test";
import { hashText } from "../packages/community/common.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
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
  const get = async <T>(path: string) => {
    const response = (await rewardsCommunityApi(
      new Request(`${context.origin}${path}`, { headers: { cookie: `__Host-community_session=${token}` } }),
      { db: f.db, profile: rewardTestProfile, chain: f.chain, verification: f.provider,
        sources: f.sources, now: f.now, songs: async () => [] },
      context, new Headers(),
    ))!;
    assert.equal(response.status, 200);
    return await response.json() as T;
  };
  return {
    ...f, get,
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
    const funding = rewardHash(400);
    f.transfers.set(funding, { ...f.receipt(funding, rewardTestProfile.payoutWallet, "2000000"),
      blockNumber: "90", sender: `0x${"77".repeat(20)}` });
    await f.payments.fund("funding_pages_01", funding, 2, { kind: "prefunding",
      sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" });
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
