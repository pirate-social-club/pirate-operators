import assert from "node:assert/strict";
import { test } from "node:test";
import { CommunityError, hashText } from "../packages/community/common.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import type { VerificationIntent } from "../packages/rewards/contracts.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { manualRewardsFixture, rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";

type Answer = { status: number; body: Record<string, unknown> };
const OPEN = "/api/rewards/claim-verification-intents";
const many = <T>(count: number, make: (n: number) => Promise<T>) =>
  Promise.all(Array.from({ length: count }, (_, n) => make(n)));

/** Accounts 0 and 1 won a prize each. Account 2 is signed in and won nothing. */
async function withMembers(
  run: (m: {
    f: Awaited<ReturnType<typeof manualRewardsFixture>>;
    call: (who: number, path: string) => Promise<Answer>;
    revision: () => Promise<number>;
    asked: () => number;
  }) => Promise<void>,
) {
  const f = await manualRewardsFixture();
  try {
    const context = {
      communityId: rewardHash(700) as `0x${string}`,
      origin: "https://community.example",
    };
    const tokens = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
    for (const [i, p] of f.principals.entries())
      await f.db
        .prepare(
          "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(hashText(tokens[i]!), context.communityId, context.origin, p.accountId,
          `binding_${i}`, `csrf_${i}`, Date.now() + 1_000_000)
        .run();
    await f.settle("offer_0001", "1");
    let asked = 0;
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: {
        ...f.provider,
        subject: (...args: Parameters<typeof f.provider.subject>) => {
          asked++;
          return f.provider.subject(...args);
        },
      },
      sources: f.sources,
      now: f.now,
      songs: async () => [],
    };
    async function call(who: number, path: string): Promise<Answer> {
      try {
        const response = (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method: "POST",
            headers: {
              cookie: `__Host-community_session=${tokens[who]}`,
              origin: context.origin,
              "content-type": "application/json",
              "x-csrf-token": `csrf_${who}`,
            },
            body: "{}",
          }),
          ports, context, new Headers(),
        ))!;
        return { status: response.status, body: (await response.json()) as Answer["body"] };
      } catch (error) {
        // Anything unnamed is what a member sees as a 503 without a reason.
        if (!(error instanceof CommunityError)) throw error;
        return { status: error.status, body: { error: error.code } };
      }
    }
    const revision = async () =>
      (await f.db.prepare("SELECT revision FROM reward_programs").first<number>("revision"))!;
    await run({ f, call, revision, asked: () => asked });
  } finally {
    await f.dispose();
  }
}

test("many scan requests from an account without a prize write nothing beside a winner's claim", () =>
  withMembers(async ({ f, call, revision }) => {
    const winner = f.principals[0]!;
    const intent = await f.claims.intent(winner);
    f.subjects.set("provider_1", "77");
    await f.claims.readIntent(winner, intent.intent_id);
    // A lapsed scan of somebody else is no reason to write for this account.
    await f.claims.intent(f.principals[1]!);
    f.setNow(f.now() + 301_000);
    const [credit] = await f.store.credits(winner.accountId);
    const before = await revision();
    const claim = `/api/rewards/credits/${credit!.credit_id}/claim`;
    const [claimed, ...refused] = await Promise.all([
      call(0, claim),
      ...Array.from({ length: 60 }, (_, n) => call(2, n % 3 ? OPEN : claim)),
    ]);
    assert.deepEqual([claimed!.status, claimed!.body.outcome], [200, "accepted"]);
    for (const [n, answer] of refused.entries())
      assert.deepEqual(
        answer,
        n % 3
          ? { status: 409, body: { error: "reward_claim_not_available" } }
          : { status: 404, body: { error: "reward_credit_not_found" } },
      );
    assert.equal(await revision(), before + 1);
    assert.equal(f.openings(), 2);
  }));

test("many scan requests from one winner open one session, and an open scan is given back without a write", () =>
  withMembers(async ({ f, call, revision }) => {
    const first = await many(30, () => call(0, OPEN));
    const ids = new Set(first.map((a) => (a.body as unknown as VerificationIntent).intent_id));
    assert.ok(first.every((a) => a.status === 200));
    assert.deepEqual([ids.size, f.openings()], [1, 1]);
    const before = await revision();
    const again = await many(30, () => call(0, OPEN));
    for (const { status, body } of again)
      assert.deepEqual([status, body.state, ids.has(body.intent_id as string)], [200, "pending", true]);
    assert.deepEqual([await revision(), f.openings()], [before, 1]);
  }));

test("asking for the state of an open scan again and again asks Very once every two seconds", () =>
  withMembers(async ({ f, call, revision, asked }) => {
    const { body } = await call(0, OPEN);
    const path = `/api/rewards/verification-intents/${body.intent_id}/complete`;
    const before = await revision();
    for (let round = 1; round <= 3; round++) {
      const states = (await many(20, () => call(0, path))).map((a) => a.body.state);
      assert.deepEqual(new Set(states), new Set(["pending"]));
      assert.equal(asked(), round);
      f.setNow(f.now() + 2_000);
    }
    assert.equal(await revision(), before);
    f.subjects.set("provider_1", "77");
    assert.equal((await call(0, path)).body.state, "verified");
    assert.equal(asked(), 4);
  }));

test("two processes that both get Very's answer link the palm once", () =>
  withMembers(async ({ f }) => {
    const winner = f.principals[0]!;
    const intent = await f.claims.intent(winner);
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const provider = {
      ...f.provider,
      subject: async () => {
        if (++waiting === 2) release();
        await both;
        return "77";
      },
    };
    const views = await many(2, () =>
      new RewardClaims(f.store, provider, f.now, new Map()).readIntent(winner, intent.intent_id),
    );
    assert.deepEqual(views.map((v) => v.state), ["verified", "verified"]);
    assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_subjects").first("n"), 1);
  }));

test("a claim among eleven other writers gets through; one that never gets its turn is told to try again", () =>
  withMembers(async ({ f }) => {
    const winner = f.principals[0]!;
    const intent = await f.claims.intent(winner);
    f.subjects.set("provider_1", "77");
    await f.claims.readIntent(winner, intent.intent_id);
    const [credit] = await f.store.credits(winner.accountId);
    const write = async () => ({
      value: null,
      statements: [f.store.statement("UPDATE reward_inventory SET cost_atomic=cost_atomic")],
    });
    const [claimed] = await Promise.all([
      f.claims.claim(winner, credit!.credit_id),
      ...Array.from({ length: 11 }, () => f.store.atomic(write)),
    ]);
    assert.equal(claimed.outcome, "accepted");
    await assert.rejects(
      f.store.atomic(async () => {
        await f.store.atomic(write);
        return write();
      }),
      { code: "reward_program_busy", status: 503 },
    );
  }));

test("the schedule closes lapsed scans once, and writes nothing when none lapsed", () =>
  withMembers(async ({ f, revision }) => {
    const intent = await f.claims.intent(f.principals[0]!);
    const before = await revision();
    await f.claims.expire();
    assert.equal(await revision(), before);
    f.setNow(intent.expires_at);
    await f.claims.expire();
    await f.claims.expire();
    assert.equal(await revision(), before + 1);
    assert.deepEqual(
      await f.db.prepare("SELECT state,key_hex,launch_url FROM reward_verification_intents").first(),
      { state: "expired", key_hex: "", launch_url: "" },
    );
  }));
