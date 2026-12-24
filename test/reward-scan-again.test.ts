import assert from "node:assert/strict";
import { test } from "node:test";
import type { RewardPrincipal } from "../packages/rewards/contracts.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import { manualRewardsFixture } from "./manual-rewards-fixture.ts";

type Fixture = Awaited<ReturnType<typeof manualRewardsFixture>>;

/** Two winners with one prize each; the first has linked palm "77". */
async function withWinners(run: (f: Fixture) => Promise<void>) {
  const f = await manualRewardsFixture();
  try {
    await f.settle("offer_0001", "1");
    assert.equal((await scan(f, f.principals[0]!, "77")).state, "verified");
    await run(f);
  } finally {
    await f.dispose();
  }
}

/** Opens a scan and lets the provider answer with this palm. */
async function open(f: Fixture, who: RewardPrincipal, palm: string) {
  const intent = await f.claims.intent(who);
  assert.equal(intent.state, "pending");
  f.subjects.set(`provider_${f.openings()}`, palm);
  return intent.intent_id;
}
async function scan(f: Fixture, who: RewardPrincipal, palm: string) {
  return f.claims.readIntent(who, await open(f, who, palm));
}
const links = async (f: Fixture) =>
  (await f.db.prepare("SELECT * FROM reward_subjects ORDER BY account_id").all()).results;
const inventory = (f: Fixture) => f.db.prepare("SELECT * FROM reward_inventory").first();
const prizes = async (f: Fixture, who: RewardPrincipal) =>
  (await f.store.credits(who.accountId)).map((row) => f.store.creditView(row, f.now()));

test("a palm linked to another account is refused every time and changes no prize, link or reserve", () =>
  withWinners(async (f) => {
    const b = f.principals[1]!;
    const before = [await prizes(f, b), await links(f), await inventory(f)];
    const [prize] = await prizes(f, b);
    assert.equal(prize!.claim.status, "unclaimed");
    for (let i = 0; i < 3; i++) {
      f.setNow(f.now() + 60_000);
      assert.equal((await scan(f, b, "77")).state, "subject_conflict");
      assert.equal((await f.claims.claim(b, prize!.credit_id)).outcome, "verification_missing");
      assert.deepEqual([await prizes(f, b), await links(f), await inventory(f)], before);
    }
    assert.equal(f.openings(), 4);
  }));

test("after a refused scan a palm that is not linked yet claims the prize", () =>
  withWinners(async (f) => {
    const b = f.principals[1]!;
    const [prize] = await prizes(f, b);
    assert.equal((await scan(f, b, "77")).state, "subject_conflict");
    assert.equal((await scan(f, b, "88")).state, "verified");
    assert.equal((await f.claims.claim(b, prize!.credit_id)).outcome, "accepted");
    assert.equal((await links(f)).length, 2);
  }));

test("a refused scan does not move the last day, and nothing is claimed after it", () =>
  withWinners(async (f) => {
    const b = f.principals[1]!;
    const lastDay = (await f.store.offer("offer_0001")).settled_at! + REWARD_CLAIM_EXPIRY_MS;
    const [prize] = await prizes(f, b);
    assert.equal(prize!.claim.claim_by, lastDay);
    f.setNow(lastDay - 1000);
    assert.equal((await scan(f, b, "77")).state, "subject_conflict");
    assert.equal((await prizes(f, b))[0]!.claim.claim_by, lastDay);
    const late = await open(f, b, "88");
    f.setNow(lastDay);
    await assert.rejects(f.claims.readIntent(b, late), /reward_credit_expired/);
    await assert.rejects(f.claims.intent(b), /reward_credit_expired/);
    await assert.rejects(f.claims.claim(b, prize!.credit_id), /reward_credit_expired/);
    assert.equal((await links(f)).length, 1);
  }));

test("a repeated answer for a refused scan stays refused and is not asked for again", () =>
  withWinners(async (f) => {
    const b = f.principals[1]!;
    let asked = 0;
    const { subject } = f.provider;
    f.provider.subject = (...args) => {
      asked++;
      return subject(...args);
    };
    const refused = await open(f, b, "77");
    // Two deliveries of the same answer at once, then another after it.
    const both = (
      await Promise.all([f.claims.readIntent(b, refused), f.claims.readIntent(b, refused)])
    ).map((view) => view.state);
    assert.ok(both.includes("subject_conflict") && !both.includes("verified"));
    assert.equal(asked, 1);
    const before = asked;
    // The provider now naming a free palm for the closed scan must not link it.
    f.subjects.set(`provider_${f.openings()}`, "88");
    assert.equal((await f.claims.readIntent(b, refused)).state, "subject_conflict");
    assert.equal(asked, before);
    assert.equal((await links(f)).length, 1);

    // Nor does a late repeat disturb the scan that follows it.
    const next = await open(f, b, "99");
    assert.equal((await f.claims.readIntent(b, refused)).state, "subject_conflict");
    assert.equal((await f.claims.readIntent(b, next)).state, "verified");
  }));

test("two accounts that scan one free palm at once: one is accepted, the other can scan again", async () => {
  const f = await manualRewardsFixture();
  try {
    await f.settle("offer_0001", "1");
    const [a, b] = f.principals as [RewardPrincipal, RewardPrincipal];
    const ids = [await open(f, a, "77"), await open(f, b, "77")];
    const states = (
      await Promise.all([f.claims.readIntent(a, ids[0]!), f.claims.readIntent(b, ids[1]!)])
    ).map((view) => view.state);
    assert.deepEqual([...states].sort(), ["subject_conflict", "verified"]);
    assert.equal((await links(f)).length, 1);
    const [won, lost] = states[0] === "verified" ? [a, b] : [b, a];
    const [wonPrize] = await prizes(f, won), [lostPrize] = await prizes(f, lost);
    assert.equal((await f.claims.claim(won, wonPrize!.credit_id)).outcome, "accepted");
    assert.equal(lostPrize!.claim.status, "unclaimed");
    assert.equal((await scan(f, lost, "88")).state, "verified");
    assert.equal((await f.claims.claim(lost, lostPrize!.credit_id)).outcome, "accepted");
  } finally {
    await f.dispose();
  }
});

test("a refused scan and a claim in the same moment: the claim is accepted once and stays accepted", () =>
  withWinners(async (f) => {
    const a = f.principals[0]!;
    const [prize] = await prizes(f, a);
    // The account is linked to "77"; a scan of any other palm is refused.
    const wrong = await open(f, a, "88");
    const linked = await links(f);
    const [view, claimed] = await Promise.all([
      f.claims.readIntent(a, wrong).then(
        (next) => next.state,
        (error: Error) => error.message,
      ),
      f.claims.claim(a, prize!.credit_id),
    ]);
    // Whichever came first: refused, or closed because no prize was left to claim.
    assert.match(view, /^(subject_conflict|reward_claim_not_available)$/);
    assert.equal(claimed.outcome, "accepted");
    assert.equal((await prizes(f, a))[0]!.claim.status, "accepted");
    assert.deepEqual(await links(f), linked);
  }));

test("a palm linked to this account with another wallet is refused there and keeps its first wallet", () =>
  withWinners(async (f) => {
    const a = f.principals[0]!;
    const other: RewardPrincipal = { ...a, wallet: `0x${"77".repeat(20)}` };
    await f.settle("offer_0002", "2");
    await f.store
      .statement(
        "UPDATE reward_credits SET wallet=? WHERE offer_id='offer_0002' AND account_id=?",
        other.wallet,
        a.accountId,
      )
      .run();
    const linked = await links(f);
    const credits = await f.store.credits(a.accountId);
    const first = credits.find((row) => row.offer_id === "offer_0001")!;
    const second = credits.find((row) => row.offer_id === "offer_0002")!;
    // The account's own palm and a free one alike: one account keeps one wallet.
    for (const palm of ["77", "88"]) {
      f.setNow(f.now() + 60_000);
      assert.equal((await scan(f, other, palm)).state, "subject_conflict");
    }
    assert.deepEqual(await links(f), linked);
    await assert.rejects(f.claims.claim(other, second.credit_id), /reward_claim_wallet_changed/);
    assert.deepEqual((await prizes(f, a)).map((c) => c.claim.status), ["unclaimed", "unclaimed"]);
    assert.equal((await f.claims.claim(a, first.credit_id)).outcome, "accepted");
  }));
