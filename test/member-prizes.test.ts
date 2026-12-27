import test from "node:test";
import assert from "node:assert/strict";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { namedAction } from "../services/named-member.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { manualRewardsFixture, rewardTestProfile } from "./manual-rewards-fixture.ts";
import { a, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

test("a named winner reads only their own drawing and claims once after simulated verification", async t => {
  const accountId = crypto.randomUUID();
  const f = await manualRewardsFixture({}, accountId);
  t.after(f.dispose);
  const { config } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const page = "https://community.eth.gateway.invalid", plan = "2".repeat(64);
  const grant = { ...config, configurationRevision: 2, app: { ...config.app, memberOrigins: [page] } };
  const context = { communityId: config.communityId, origin: config.app.origin };
  const token = "1".repeat(64), end = Date.now() + 3600000;
  await f.db.prepare("INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)")
    .bind(hashText(token), context.communityId, "named-member:" + hashJson([plan, grant, page]), accountId,
      "binding_0", "until:" + end + ":" + f.principals[0].wallet, end).run();
  const call = async (path: string, write = false, owner?: string) => {
    const request = new Request(context.origin + "/api/named/actions/rewards/" + path, {
      headers: { origin: page, authorization: "Bearer " + token,
        ...(owner && { "x-pirate-reward-owner": owner }), ...(write && { "content-type": "application/json" }) },
      ...(write && { method: "POST", body: "{}" }),
    });
    try {
      return await namedAction(request, f.db, plan, new Headers(), async () => grant, Date.now,
        async inner => (await rewardsCommunityApi(inner, { db: f.db, profile: rewardTestProfile, chain: f.chain,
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
  assert.equal((await read(claim, true)).outcome, "verification_missing");
  const intent = await read("claim-verification-intents", true);
  f.subjects.set("provider_1", "99");
  assert.equal((await read("verification-intents/" + intent.intent_id + "/complete", true)).state, "verified");
  assert.equal((await read(claim, true)).outcome, "accepted");
  assert.deepEqual((await items()).map(row => [row.claim.status, row.paid_atomic]), [["accepted", "0"]]);
  assert.equal(f.openings(), 1);
});
