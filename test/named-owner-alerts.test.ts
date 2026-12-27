import assert from "node:assert/strict";
import test from "node:test";
import { namedOwnerAlerts } from "./fixtures/named-owner-alerts.ts";

test("one named installation separates controller, rewards operator and member alerts",
  { timeout: 180_000 }, async t => {
    const f = await namedOwnerAlerts(t);
    const { controller, controllerPage, member, memberPage, communityId, since, full, settled } = f;
    const site = [
      { kind: "site_job_failing", job: "backup_copy", id: "backup_copy:" + since, at: since },
      { kind: "storage_plan_full", id: String(full), at: full },
    ];
    const prize = { at: settled, amountAtomic: "500", tokenDecimals: 6 };
    const unpaid = { ...prize, kind: "prize_claimed", id: "accepted" };
    const ready = { ...prize, kind: "claim_ready", id: "unclaimed" };

    async function expectNotices(response: Response, ...items: object[]) {
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { schema: "pirate.community-notifications/1", communityId, items });
    }
    async function signedOut(response: Response) {
      assert.deepEqual([response.status, await response.json()], [401, { error: "session_required" }]);
    }

    await t.test("the direct controller also pays prizes, the same wallet on the named page does neither", async () => {
      assert.ok(controller.session.operator && controller.session.rewardsOperator);
      assert.notEqual(member.session.mossAddress, controller.session.mossAddress);
      assert.ok(!member.session.operator && !member.session.rewardsOperator);
      for (const [direct, page] of [[controller, controllerPage], [member, memberPage]]) {
        assert.equal(page.session.authenticated, true);
        assert.equal(page.session.communityId, communityId);
        assert.equal(page.session.authorId, direct.session.authorId);
        assert.equal(page.session.mossAddress, direct.session.mossAddress);
        assert.ok(!page.session.operator && !page.session.rewardsOperator);
      }
      await expectNotices(await controller.notices(), ...site, unpaid);
      await expectNotices(await controllerPage.notices());
      await signedOut(await controllerPage.directWithToken());
      await expectNotices(await (await f.direct("owner")).notices()); // Publishing alone grants no alerts.
    });

    await t.test("a member sees only their own prize, even after a block", async () => {
      await expectNotices(await member.notices(), ready);
      await expectNotices(await memberPage.notices(), ready);
      await f.block();
      try {
        assert.equal((await memberPage.view()).blocked, true);
        await expectNotices(await member.notices(), ready);
        await expectNotices(await memberPage.notices(), ready);
      } finally {
        await f.unblock();
      }
    });

    await t.test("direct logout during delivery withholds controller and payment notices", async () => {
      const second = await f.direct("controller");
      await expectNotices(await second.notices(), ...site, unpaid);
      const late = await f.during(second.notices, async () => {
        assert.equal((await second.logout()).status, 200);
      });
      await signedOut(await second.notices());
      await expectNotices(await controller.notices(), ...site, unpaid);
      await signedOut(late);
    });

    await t.test("named logout during delivery withholds the winner's notice", async () => {
      const late = await f.during(memberPage.notices, async () => {
        assert.equal((await memberPage.logout()).status, 200);
      });
      await signedOut(await memberPage.notices());
      await expectNotices(await member.notices(), ready);
      await signedOut(late);
    });

    await t.test("a controller transfer during delivery leaves the unpaid claim with the original payer", async () => {
      const late = await f.during(controller.notices, f.transfer);
      await expectNotices(await member.notices(), ...site, ready);
      await expectNotices(await controller.notices(), unpaid);
      await expectNotices(late, unpaid);
    });
  });

test("a conflicting chain tip ends the last controller's outage alerts", { timeout: 180_000 }, async t => {
  const { controller, chain, transfer } = await namedOwnerAlerts(t);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  const kinds = async () => {
    const response = await controller.notices();
    assert.equal(response.status, 200, await response.clone().text());
    const { items } = await response.json() as { items: { kind: string }[] };
    return items.map(item => item.kind);
  };
  const all = ["site_job_failing", "storage_plan_full", "prize_claimed"];
  assert.deepEqual(await kinds(), all);
  await chain.holdSafe();
  Date.now = () => realNow() + 700_000;
  assert.deepEqual(await kinds(), all, "an outage alone does not revoke the controller");
  await transfer();
  await chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
  await chain.rpc("anvil_mine", ["0x2", "0x0"]);
  const refused = await kinds();
  Date.now = () => realNow() + 1_400_000;
  assert.deepEqual([refused, await kinds()], [["prize_claimed"], ["prize_claimed"]]);
});

test("a transfer revokes the named page while its winner waits for storage", { timeout: 180_000 }, async t => {
  const { member, memberPage, during, transfer } = await namedOwnerAlerts(t);
  const late = await during(memberPage.notices, transfer);
  const direct = await member.notices();
  assert.equal(direct.status, 200);
  const { items } = await direct.json() as { items: { kind: string }[] };
  assert.deepEqual(items.map(item => item.kind), ["site_job_failing", "storage_plan_full", "claim_ready"]);
  for (const response of [await memberPage.notices(), late]) {
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual([response.status, await response.json()], [403, { error: "wrong_origin" }]);
  }
});
