import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import { namedAction, namedMember } from "../services/named-member.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { manualRewardsFixture, rewardTestProfile } from "./manual-rewards-fixture.ts";
import { a, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const gateway = "https://community.eth.gateway.invalid";
test("a named winner reads only their own drawing and claims once after simulated verification",
  t => winner(t, gateway, "active"));

for (const page of ["https://community.hns1", "https://community.eth", gateway]) {
  test("a restricted winner can return and claim once on " + page, t => winner(t, page, "restricted"));
  test("a restriction does not pause the 30-day prize deadline on " + page, t => winner(t, page, "expiry"));
}

async function winner(t: TestContext, page: string, scenario: "active" | "restricted" | "expiry") {
  const accountId = crypto.randomUUID();
  const f = await manualRewardsFixture({}, accountId);
  t.after(f.dispose);
  const { config } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const plan = "2".repeat(64);
  const grant = { ...config, configurationRevision: 2, app: { ...config.app, memberOrigins: [page] } };
  const context = { communityId: config.communityId, origin: config.app.origin };
  const token = "1".repeat(64), end = Date.now() + 3600000;
  await f.db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)")
    .bind(hashText(token), context.communityId, "named-member:" + hashJson([plan, grant, page]), accountId,
      "binding_0", "until:" + end + ":" + f.principals[0].wallet, end).run();
  const reload = async () => {
    const request = new Request(context.origin + "/api/named/session", {
      method: "POST", headers: { origin: page, authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ communityId: context.communityId, generation: 2 }),
    });
    const response = await namedMember(request, "session", f.db, plan, new Headers(), body => Response.json(body),
      async () => grant, async () => assert.fail("unexpected login"), Date.now, async () => false, () => ({}));
    const view = await response.json() as { blocked?: boolean; communityId: string; mossAddress: string };
    assert.deepEqual([view.blocked, view.communityId, view.mossAddress], [true, context.communityId, f.principals[0].wallet]);
  };
  const call = async (path: string, write = false, owner?: string) => {
    const action = path === "notifications" ? path : "rewards/" + path;
    const request = new Request(context.origin + "/api/named/actions/" + action, {
      headers: { origin: page, authorization: "Bearer " + token,
        ...(owner && { "x-pirate-reward-owner": owner }), ...(write && { "content-type": "application/json" }) },
      ...(write && { method: "POST", body: "{}" }),
    });
    try {
      return await namedAction(request, f.db, plan, new Headers(), async () => grant, Date.now,
        async inner => new URL(inner.url).pathname === "/api/notifications"
          ? communityNotificationsApi(inner, { db: f.db, context, rewards: rewardTestProfile, dance: false, now: f.now })
          : (await rewardsCommunityApi(inner, { db: f.db, profile: rewardTestProfile, chain: f.chain,
            sources: f.sources, verification: f.provider, now: f.now }, context, new Headers()))!);
    } catch (error) {
      if (error instanceof CommunityError) return Response.json({ error: error.code }, { status: error.status });
      throw error;
    }
  };
  const read = async (path: string, write = false, owner?: string) => {
    const result = await call(path, write, owner);
    assert.equal(result.status, 200, await result.clone().text());
    return result.json() as Promise<Record<string, unknown>>;
  };
  await f.settle("offer_0001", "1");
  const notices = async () => {
    const result = await read("notifications");
    assert.equal(result.communityId, context.communityId);
    return result.items;
  };
  const settled = f.now(), deadline = settled + 30 * 86_400_000;
  if (scenario !== "active") {
    await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind("blocked:" + accountId).run();
    for (const [path, method] of [["rewards/offers", "GET"], ["profile/owner", "PUT"], ["uploads", "POST"]]) {
      const request = new Request(context.origin + "/api/named/actions/" + path, {
        method, headers: { origin: page, authorization: "Bearer " + token,
          ...(method !== "GET" && { "content-type": "application/json" }),
          ...(path === "uploads" && { "idempotency-key": crypto.randomUUID() }) },
        ...(method !== "GET" && { body: "{}" }),
      });
      await assert.rejects(namedAction(request, f.db, plan, new Headers(), async () => grant, Date.now,
        async () => assert.fail("unexpected dispatch of " + path)), { status: 403, code: "account_blocked" });
    }
    await reload();
    if (scenario === "expiry") f.setNow(deadline - 1);
  }
  const wallet = await read("wallet");
  assert.equal(wallet.accountId, accountId);
  assert.equal(wallet.address, f.principals[0].wallet);
  assert.deepEqual((wallet.drawings as { qualified: boolean }[]).map(d => d.qualified), [true]);
  const credits = "credits?limit=100";
  assert.equal((await call(credits, false, crypto.randomUUID())).status, 403);
  for (const path of ["credits?limit=100&other=1", "sends/current", "wallet?operator=1"])
    assert.equal((await call(path, false, accountId)).status, 404);
  const items = async () => (await read(credits, false, accountId)).items as
    { credit_id: string; account_id: string; claim: { status: string }; paid_atomic: string }[];
  const winners = await items();
  assert.deepEqual(winners.map(row => row.account_id), [accountId]);
  const claim = "credits/" + winners[0].credit_id + "/claim";
  assert.deepEqual(await notices(), [{ kind: "claim_ready", id: winners[0].credit_id,
    at: settled, amountAtomic: "555000", tokenDecimals: 6 }]);
  assert.equal((await read(claim, true)).outcome, "verification_missing");
  if (scenario === "expiry") {
    f.setNow(deadline);
    assert.deepEqual(await notices(), []);
    assert.deepEqual((await items()).map(row => row.claim.status), ["expired"]);
    const expired = await call(claim, true);
    assert.deepEqual([expired.status, await expired.json()], [410, { error: "reward_credit_expired" }]);
    assert.equal(f.openings(), 0);
    return;
  }
  const intent = await read("claim-verification-intents", true);
  if (scenario === "restricted") await reload();
  f.subjects.set("provider_1", "99");
  assert.equal((await read("verification-intents/" + intent.intent_id + "/complete", true)).state, "verified");
  assert.equal((await read(claim, true)).outcome, "accepted");
  assert.deepEqual((await items()).map(row => [row.claim.status, row.paid_atomic]), [["accepted", "0"]]);
  assert.deepEqual(await notices(), []);
  assert.equal(f.openings(), 1);
  if (scenario === "restricted") {
    await f.db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id='binding_0'")
      .bind("0x" + "7".repeat(40)).run();
    await assert.rejects(reload(), { status: 401, code: "session_required" });
    assert.equal((await call("notifications")).status, 401);
    assert.equal((await call("wallet")).status, 401);
  }
}
