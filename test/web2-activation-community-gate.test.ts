// Drives the real Wizard setup and its saved journal over a simulated RPC,
// registrar and installer.
// Ways the gate could fail: it misses a wrong contract, treats a failed read as
// a pass, reports a permanent fault as an outage or an outage as permanent,
// remembers a failure, lets an owner approval through, changes the journal when
// it refuses, adds a chain dependency to other profiles, or blocks recovery
// after installation approval.
import assert from "node:assert/strict";
import test from "node:test";
import { a } from "./fixtures/web2-directory.ts";
import {
  approval,
  DANCE,
  EXPECTED,
  host,
  LEARNING,
  learningOnly,
  OTHER,
  pair,
  rpc,
  SAFE,
  selection,
  SIGNATURE,
  type ChainState,
} from "./fixtures/web2-activation-community.ts";

test("the initial activation can check contracts while safe is stalled", async (t) => {
  const { open } = await host(t, async () => true);
  const chain = rpc({ stalledSafe: true });
  const wizard = await open(chain);
  await wizard.preflight();
  assert.equal((await wizard.send("prepare", selection)).selection?.communityId, EXPECTED);
  assert.deepEqual(chain.reads.sort(), [[LEARNING, SAFE], [DANCE, SAFE], [DANCE, SAFE]]);
});

for (const [purpose, firstActivation] of [
  ["unspecified", undefined],
  ["later", async () => false],
] as const) test("a stalled safe head holds activation with " + purpose + " scope before approval", async (t) => {
  const { open } = await host(t, firstActivation);
  const chain = rpc({ stalledSafe: true });
  const wizard = await open(chain);
  await assert.rejects(wizard.preflight(), { code: "web2_safe_block_stale" });
  assert.equal(chain.reads.length, 0);
});

const refusals: Array<[name: string, chain: Partial<ChainState>, code: string, status: number]> = [
  ["wrong Learning community", { learning: OTHER }, "web2_activation_learning_community_mismatch", 409],
  ["wrong Dance community", { dance: OTHER }, "web2_activation_dance_community_mismatch", 409],
  ["Dance linked to another Learning contract", { link: a("6") }, "web2_activation_dance_learning_mismatch", 409],
  ["missing contract", { fault: "no-contract" }, "web2_activation_contracts_not_deployed", 409],
  ["contract without the getter", { fault: "no-getter" }, "web2_activation_learning_community_mismatch", 409],
  ["reverting getter", { fault: "getter-reverts" }, "web2_activation_learning_community_mismatch", 409],
  ["internal RPC fault during a getter", { fault: "call-fails" }, "web2_activation_community_check_unavailable", 503],
  ["wrong chain", { fault: "chain" }, "wrong_application_chain", 400],
  ["changed Directory code", { fault: "directory" }, "hosted_directory_code_changed", 503],
  ["provider outage", { fault: "offline" }, "web2_activation_community_check_unavailable", 503],
  ["reorganized safe block", { fault: "reorg" }, "web2_activation_community_check_unavailable", 503],
  ["stale safe block", { fault: "stale" }, "web2_safe_block_stale", 503],
];
for (const [name, chain, code, status] of refusals)
  test(`${name}: the Wizard opens but refuses Connect wallet and enrollment`, async (t) => {
    const { open, service } = await host(t);
    const wizard = await open(rpc(chain));
    const before = wizard.view();
    await assert.rejects(wizard.preflight(), { code, status });
    // A reorganization is seen once by this fixture, so use a new chain view.
    const direct = await open(rpc(chain));
    await assert.rejects(direct.send("prepare", selection), { code, status });
    assert.deepEqual(direct.view(), before);
    assert.equal(service.probes, 0);
    assert.equal(service.hostedRequests, 0);
  });

test("a failed read is not remembered, and a pass needs one read of each value", async (t) => {
  const { open } = await host(t);
  const chain = rpc({ fault: "offline" });
  const wizard = await open(chain);
  await assert.rejects(wizard.preflight(), { status: 503 });
  chain.state.fault = "stale";
  await assert.rejects(wizard.preflight(), { code: "web2_safe_block_stale" });
  chain.state.fault = undefined;
  await wizard.preflight();
  assert.equal((await wizard.send("prepare", selection)).selection?.communityId, EXPECTED);
  await wizard.send("authorize", { signature: SIGNATURE });
  assert.ok((await wizard.send("installation-prepare")).installationChallenge);
  assert.deepEqual(chain.reads.sort(), [
    [LEARNING, SAFE],
    [DANCE, SAFE],
    [DANCE, SAFE],
  ]);
});

test("a restart checks again before it accepts either owner approval", async (t) => {
  const { open } = await host(t);
  const code = "web2_activation_dance_community_mismatch";
  await (await open(rpc())).send("prepare", selection);
  const unsigned = await open(rpc({ dance: OTHER }));
  await assert.rejects(unsigned.send("authorize", { signature: SIGNATURE }), { code });
  assert.equal(unsigned.view().controllerAuthorized, false);

  const good = await open(rpc());
  await good.send("authorize", { signature: SIGNATURE });
  await good.send("installation-prepare");
  const planned = await open(rpc({ dance: OTHER }));
  await assert.rejects(planned.send("installation-prepare"), { code });
  await assert.rejects(
    planned.send("install", { ...approval, installationSignature: SIGNATURE }),
    { code },
  );
  assert.equal(planned.view().installationApproved, false);
});

for (const [name, broken] of [
  ["an offline provider", { fault: "offline" }],
  ["a wrong pair", { learning: OTHER, dance: OTHER }],
] as const)
  test(`approved installation and registration recover across restarts with ${name}`, async (t) => {
    const { open, service } = await host(t);
    const first = await open(rpc());
    await first.send("prepare", selection);
    await first.send("authorize", { signature: SIGNATURE });
    await first.send("installation-prepare");
    service.applyFails = true;
    await assert.rejects(
      first.send("install", { ...approval, installationSignature: SIGNATURE }),
      /simulated interruption/,
    );

    const chain = rpc(broken);
    service.applyFails = false;
    const installing = await open(chain);
    assert.equal(installing.view().installationUnconfirmed, true);
    await installing.preflight();
    // The install finishes, and the reply to its registration is lost.
    assert.equal((await installing.send("install", approval)).registrationRetryRequired, true);

    const ambiguous = await open(chain);
    assert.equal(ambiguous.view().registrationRetryRequired, true);
    await ambiguous.send("installation-observe");
    service.registration = "dispatched";
    assert.equal((await ambiguous.send("registration-status")).enrollmentStep, "settle");

    const dispatched = await open(chain);
    service.registration = "consumed";
    assert.equal((await dispatched.send("reconcile")).enrollmentStep, "registered");
    assert.equal(chain.requests(), 0);
  });

test("an unconfirmed registration can be redeemed again with the provider offline", async (t) => {
  const { open, service } = await host(t);
  const first = await open(rpc());
  await first.send("prepare", selection);
  await first.send("authorize", { signature: SIGNATURE });
  await first.send("installation-prepare");
  await first.send("install", { ...approval, installationSignature: SIGNATURE });
  const restarted = await open(rpc({ fault: "offline" }));
  assert.equal(restarted.view().registrationRetryRequired, true);
  service.registration = "consumed";
  assert.equal((await restarted.send("redeem")).enrollmentStep, "registered");
});

test("a pair without a community key is refused", async (t) => {
  const { open } = await host(t);
  const wizard = await open(rpc(), pair, { preassignedCommunityKey: undefined });
  await assert.rejects(wizard.preflight(), {
    code: "web2_activation_community_unknown",
    status: 409,
  });
});

for (const [name, overrides] of [
  ["no activation", { activation: undefined }],
  ["Learning without Dance", {}],
] as const)
  test(`${name}: enrollment adds no chain read`, async (t) => {
    const { open } = await host(t);
    const chain = rpc({ fault: "offline" });
    const wizard = await open(chain, learningOnly, overrides);
    await wizard.preflight();
    await wizard.send("prepare", selection);
    await wizard.send("authorize", { signature: SIGNATURE });
    assert.equal(chain.requests(), 0);
  });
