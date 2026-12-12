import test from "node:test";
import assert from "node:assert/strict";
import {
  allOperations,
  loadEnrollment,
  renewPreparation,
  revokeHostedInvite,
} from "../packages/community/hosted-enrollment-store.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

// Real HTTP handlers, D1, local chain, signatures and contracts. "Expire" moves
// the chain and the registrar's clock past the approval's deadline together.
type Fixture = Awaited<ReturnType<typeof hostedFixture>>;
async function expire(f: Fixture) {
  await f.rpc("evm_increaseTime", [f.policy.challengeSeconds + 60]);
  await f.mine();
}
const states = (body: Record<string, unknown>) =>
  (body.operations as { state: string }[]).map((op) => op.state);

test("an expired approval is renewed under the same enrollment and registers once", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.permissionless(),
      p = await f.prepare(i);
    // Before the deadline, preparing again changes nothing.
    assert.equal((await f.post("/prepare", i.body)).body.expiresAt, p.e.expiresAt);
    await assert.rejects(
      renewPreparation(f.db, p.e, p.e.expiresAt + 60, f.state.clock),
      /enrollment_still_active/,
    );
    // A site that was not ready leaves the enrollment recorded with nothing sent.
    f.state.installationStatus = 503;
    assert.equal((await f.post("/redeem", p.registrationAuth)).status, 503);
    f.state.installationStatus = 200;
    const recorded = await f.db
      .prepare("SELECT COUNT(*) AS n FROM hosted_enrollments")
      .first<{ n: number }>();
    assert.equal(recorded?.n, 1);

    await expire(f);
    assert.deepEqual(await f.post("/redeem", p.registrationAuth), {
      status: 409,
      body: { error: "enrollment_inactive" },
    });
    // Two renewals at once agree on one deadline.
    const first = f.post("/prepare", i.body);
    f.state.clock += 1;
    const renewals = await Promise.all([first, f.post("/prepare", i.body)]);
    for (const r of renewals) assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(renewals[0].body.expiresAt, renewals[1].body.expiresAt);

    const renewed = await f.prepare(i);
    assert.equal(renewed.e.id, p.e.id);
    assert.equal(renewed.e.expiresAt, renewals[0].body.expiresAt);
    assert(renewed.e.expiresAt > p.e.expiresAt);
    for (const path of ["/status", "/redeem"])
      assert.deepEqual(
        await f.post(path, path === "/status" ? p.auth : p.registrationAuth),
        { status: 403, body: { error: "enrollment_authentication_failed" } },
      );
    assert.equal((await f.post("/redeem", renewed.registrationAuth)).status, 200);
    assert.equal(f.state.sendCount, 1);
    await f.mine();
    assert.deepEqual(states((await f.post("/status", renewed.auth)).body), ["consumed"]);
  } finally {
    await f.close();
  }
});

for (const stranded of ["planned", "signed", "dispatched"] as const)
  test(`a ${stranded} registration resumes with its own transaction after renewal`, async () => {
    const f = await hostedFixture();
    try {
      const i = await f.permissionless(),
        p = await f.prepare(i);
      // The registrar stops before the transaction reaches the chain.
      f.state.dropBeforeSend = 1;
      assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
      assert.equal(f.state.sendCount, 0);
      if (stranded !== "dispatched")
        await f.db
          .prepare(
            `UPDATE hosted_operations SET state=?,attempts=0,last_dispatch=NULL${stranded === "planned" ? ",raw=NULL,tx_hash=NULL" : ""}`,
          )
          .bind(stranded)
          .run();
      const [before] = await allOperations(f.db, p.e.id);
      assert.equal(before?.state, stranded);

      await expire(f);
      assert.equal((await f.post("/redeem", p.registrationAuth)).body.error, "enrollment_inactive");
      const other = await f.permissionless(),
        q = await f.prepare(other);
      if (stranded !== "dispatched")
        assert.equal(
          (await f.post("/redeem", q.registrationAuth)).body.error,
          "hosted_sender_unresolved_original",
          "a stranded registration blocks every other community",
        );

      const renewed = await f.prepare(i);
      const resumed = await f.post("/redeem", renewed.registrationAuth);
      assert.equal(resumed.status, 200, JSON.stringify(resumed));
      const operations = await allOperations(f.db, p.e.id);
      assert.equal(operations.length, 1);
      assert.equal(operations[0]!.nonce, before!.nonce);
      if (stranded !== "planned") assert.equal(operations[0]!.tx_hash, before!.tx_hash);
      assert.equal(f.state.sendCount, 1);
      await f.mine();
      assert.deepEqual(states((await f.post("/status", renewed.auth)).body), ["consumed"]);

      assert.equal((await f.post("/redeem", q.registrationAuth)).status, 200);
      assert.equal(f.state.sendCount, 2);
    } finally {
      await f.close();
    }
  });

test("a registration that reached the chain settles instead of renewing", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.permissionless(),
      p = await f.prepare(i);
    f.state.dropSend = 1;
    await f.post("/redeem", p.registrationAuth);
    assert.equal(f.state.sendCount, 1);
    await expire(f);
    assert.deepEqual(await f.post("/prepare", i.body), {
      status: 409,
      body: { error: "enrollment_inactive" },
    });
    assert.deepEqual(states((await f.post("/status", p.auth)).body), ["consumed"]);
    assert.equal((await loadEnrollment(f.db, p.e.id)).expiresAt, p.e.expiresAt);
    assert.equal(f.state.sendCount, 1);
  } finally {
    await f.close();
  }
});

test("an invited enrollment renews only while its invitation is valid", async () => {
  const f = await hostedFixture();
  try {
    const i = await f.invite(),
      p = await f.prepare(i);
    await expire(f);
    const renewed = await f.prepare(i);
    assert.equal(renewed.e.id, p.e.id);
    assert(renewed.e.expiresAt > p.e.expiresAt);
    await revokeHostedInvite(f.db, i.id);
    await expire(f);
    // Refused by the invitation lookup, and by the renewal itself.
    assert.equal((await f.post("/prepare", i.body)).status, 403);
    const kept = await renewPreparation(f.db, renewed.e, f.state.clock + 60, f.state.clock);
    assert.equal(kept.expiresAt, renewed.e.expiresAt);
  } finally {
    await f.close();
  }
});
