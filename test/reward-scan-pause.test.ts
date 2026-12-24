import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import type { RewardPrincipal, RewardSources } from "../packages/rewards/contracts.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

type Fixture = Awaited<ReturnType<typeof manualRewardsFixture>>;
const TOO_SOON = { code: "reward_scan_too_soon", status: 429 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Very ends each scan at once, without a person. A new instance has no memory. */
const member = (f: Fixture) =>
  new RewardClaims(
    f.store,
    { ...f.provider, subject: async () => { throw new Error("bridge_failed"); } },
    f.now,
    new Map(),
  );
async function openAndEnd(f: Fixture, who: RewardPrincipal) {
  const claims = member(f);
  const { intent_id } = await claims.intent(who);
  assert.equal((await claims.readIntent(who, intent_id)).state, "expired");
}

test("a second scan is free; from the third the account waits longer each time, whatever its wallet, and others do not", async () => {
  const f = await manualRewardsFixture();
  try {
    await f.settle("offer_0001", "1");
    await f.settle("offer_0002", "2");
    const [a, b] = f.principals as [RewardPrincipal, RewardPrincipal];
    const otherWallet = { ...a, wallet: `0x${"77".repeat(20)}` };
    await f.store
      .statement(
        "UPDATE reward_credits SET wallet=? WHERE offer_id='offer_0002' AND account_id=?",
        otherWallet.wallet, a.accountId,
      )
      .run();
    await openAndEnd(f, a);
    await openAndEnd(f, a);
    for (const seconds of [10, 20, 40, 60, 60]) {
      const last = f.now();
      await assert.rejects(member(f).intent(a), { ...TOO_SOON, details: { retryAfterSeconds: seconds } });
      f.setNow(last + seconds * 1000 - 1);
      for (const who of [a, otherWallet])
        await assert.rejects(member(f).intent(who), { ...TOO_SOON, details: { retryAfterSeconds: 1 } });
      f.setNow(last + seconds * 1000);
      await openAndEnd(f, a);
    }
    // Another winner is not held up, and an open scan is still given back.
    const open = await f.claims.intent(b);
    assert.equal((await f.claims.intent(b)).intent_id, open.intent_id);
    // Later it starts afresh.
    f.setNow(f.now() + 600_000);
    await openAndEnd(f, a);
    await openAndEnd(f, a);
    await assert.rejects(member(f).intent(a), TOO_SOON);
    // The pause never touches the prize.
    assert.ok((await f.store.credits(a.accountId)).every((c) => c.claim_state === "unclaimed"));
  } finally {
    await f.dispose();
  }
});

test("no pause in the last ten minutes of a prize, and the pause is back when that prize is over", async () => {
  const f = await manualRewardsFixture();
  try {
    const first = f.now();
    await f.settle("offer_0001", "1");
    // A later prize keeps the account able to scan after the first is over.
    f.setNow(first + 3_600_000);
    await f.settle("offer_0002", "2");
    const a = f.principals[0]!;
    const { claim_expires_at: ends } = (await f.store
      .statement(
        `SELECT MIN(${f.store.claimStartColumn}) + ? AS claim_expires_at FROM reward_offers`,
        REWARD_CLAIM_EXPIRY_MS,
      )
      .first<{ claim_expires_at: number }>())!;
    f.setNow(ends - 600_001);
    await openAndEnd(f, a);
    await openAndEnd(f, a);
    await assert.rejects(member(f).intent(a), TOO_SOON);
    f.setNow(ends - 600_000);
    for (let i = 0; i < 4; i++) await openAndEnd(f, a);
    f.setNow(ends - 1);
    for (let i = 0; i < 2; i++) await openAndEnd(f, a);
    f.setNow(ends);
    await assert.rejects(member(f).intent(a), TOO_SOON);
  } finally {
    await f.dispose();
  }
});

test("a drawing closes beside a winner who opens and ends scans without a pause", async () => {
  const f = await manualRewardsFixture();
  try {
    await f.db
      .prepare(
        await readFile(
          new URL("../apps/community-wizard/infra/migrations/0014_reward_closure_snapshots.sql", import.meta.url),
          "utf8",
        ),
      )
      .run();
    await f.settle("offer_0001", "1");
    const winner = f.principals[0]!;
    const sourceHash = rewardHash(2001);
    const input = {
      offerId: "offer_closing",
      drawingId: "29",
      songKey: rewardHash(500),
      opensAt: f.now() + 1000,
      cutoffAt: f.now() + 10000,
      purchaseHash: rewardHash(2004),
      ticketIds: ["29"],
    };
    const entry = { ...winner, evidenceHash: rewardHash(2005), completedAt: input.opensAt };
    let tries = 0;
    const sources: RewardSources = {
      ...f.sources,
      resultSources: { accepted: [sourceHash], current: sourceHash },
      closure: {
        requires: () => true,
        scan: async () => ({
          evidence: {
            chainId: 6343,
            cutoffNumber: "95",
            cutoffTimestampSeconds: String(Math.floor(f.now() / 1000) - 1),
            cutoffHash: rewardHash(2002),
            sources: [{ sourceHash, policyEvidenceHash: rewardHash(2003) }],
          },
          entries: [entry],
          captured: new Set([hashJson(entry)]),
        }),
        // The closing asks the chain inside each try, so quick writers overtake it.
        verify: async () => {
          tries++;
          await pause(400);
        },
      },
    };
    const offers = new RewardOffers(f.store, sources, f.now);
    await offers.attach(input);
    f.setNow(input.cutoffAt);
    let closing = true, scans = 0, refused = 0;
    const [closed] = await Promise.all([
      offers.close(input.offerId).finally(() => { closing = false; }),
      (async () => {
        while (closing) {
          try {
            await openAndEnd(f, winner);
            scans++;
          } catch (error) {
            assert.equal((error as { code?: string }).code, TOO_SOON.code);
            refused++;
            await pause(5);
          }
        }
      })(),
    ]);
    assert.equal(closed.state, "closed");
    assert.equal((await f.store.offer(input.offerId)).state, "closed");
    // Two scans were free, and the member kept asking until the closing was through.
    assert.equal(scans, 2);
    assert.ok(refused > 0 && tries <= 12, `${refused} refused, ${tries} tries`);
  } finally {
    await f.dispose();
  }
});
