// The reports that docs/self-hosting/wizard-operator-launch.md tells the
// operator to look for, from the stock runner behind plan, arm-service, observe
// and disarm. The enrollment service, its database and the chain are simulated at
// the runner's own ports. This does not qualify the real service or the tree that
// arming is run from.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, type PublicClient } from "viem";
import { runOrigin, settledService, type OriginPorts, type WorkerState } from "../harness/enrollment-origin.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { enrollmentDocument, policyDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";
import { enrollmentOf, enrollmentPlan, registrar } from "./fixtures/wizard-operator-enrollment.ts";

const NONCE = 7;
const HOST = "test-host";

async function enrollmentService(t: TestContext) {
  const journal = realpathSync(await mkdtemp(join(tmpdir(), "operator-enrollment-")));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const planned = await enrollmentPlan({ controller: `0x${"4".repeat(40)}`, publisher: `0x${"5".repeat(40)}` });
  const { chain, config, policy, plan, id } = planned;
  const now = Number(chain.state.now);

  // The one registration this plan allows, signed as the service would sign it.
  const raw = await registrar.signTransaction({ type: "eip1559", chainId: 6343, to: plan.profile.directory, data: plan.data,
    value: 0n, nonce: NONCE, gas: 100_000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n });
  const transactionHash = keccak256(raw);
  chain.state.originalHash = transactionHash;
  chain.state.from = policy.registrar;

  const prepared = {
    version: 1, budget_namespace: policy.pilotId, conflicts: 0, competing: 0, previous: null, invite_id: null,
    ceiling: null, reserved: null, spent: null, policy: canonical(policyDocument(policy)),
    body: canonical(enrollmentDocument(enrollmentOf(planned, now + 1_800))),
    preparation_hash: hashJson({ plan: plan.commitment, policy: policyHash(policy), notice: policy.noticeSha256 }),
    community_id: null, id: null, amount: null,
  };
  const payload = canonical({ to: plan.profile.directory, data: plan.data, value: "0", gas: policy.registrationGas,
    maxFeePerGas: policy.maxFeePerGas, maxPriorityFeePerGas: policy.maxPriorityFeePerGas, extraFeeCeiling: policy.extraFeeCeiling });
  const request = hashJson({ enrollmentId: id, kind: "registration", sender: policy.registrar, payload, chainId: 6343 });
  const registered = {
    ...prepared, community_id: plan.profile.communityId, installation_id: plan.profile.installationId,
    allowance_id: null, redeemed_invite: null, id: `${id}:registration:${plan.profile.directory}`, kind: "registration",
    state: "consumed", sender: policy.registrar, chain_id: 6343, payload, nonce: NONCE, attempts: 1, request_hash: request,
    raw, tx_hash: transactionHash, receipt: JSON.stringify({ transactionHash, blockHash: chain.state.hash, blockNumber: "51" }),
    amount: "200000", reservation: "200000", status: "settled", reservation_hash: request,
  };

  const world = {
    registered: false,
    /** The database and the chain do not answer. */
    offline: false,
    /** A change is sent, has no effect and its reply is lost. */
    lost: false,
    /** The next change breaks off inside Alchemy, before or after it took effect. */
    breaks: "" as "" | "before" | "after",
    worker: { versionId: "version-0", armed: false } as WorkerState,
    changes: [] as boolean[],
  };
  const client = {
    ...chain.client,
    getBlock: async (args: { blockTag?: string }) => ({
      ...await chain.client.getBlock(args.blockTag === "latest" ? { blockTag: "safe" } : args as { blockTag: "safe" }),
      baseFeePerGas: 1n,
    }),
    getTransactionCount: async () => NONCE,
    getBalance: async () => 10n ** 18n,
    readContract: async () => ({ account: policy.registrar, revision: 1n, totalRegistered: 0n, totalLimit: 10n, validUntil: 10n ** 10n }),
    call: async () => ({ data: plan.profile.communityId }),
  } as unknown as PublicClient;
  const io: OriginPorts = {
    primary: null, policy, client, now: () => now,
    target: { prefix: "fixture", accountId: "account", databaseId: "database", workerId: "worker", packageDigest: `0x${"a".repeat(64)}` },
    async query() {
      if (world.offline) throw Error("database unavailable");
      return [world.registered ? registered : prepared];
    },
    inspect: async () => ({ ...world.worker }),
    async change(armed, _before, authorize) {
      await authorize();
      world.changes.push(armed);
      if (world.lost) throw Error("reply lost");
      if (world.breaks) {
        if (world.breaks === "after") world.worker = { versionId: "version-" + world.changes.length, armed };
        world.worker = { ...world.worker, interrupted: "broken" };
        throw Error("broke off");
      }
      // The first change after a break puts a worthless value in place of the key.
      if (_before.interrupted === "broken") {
        world.worker = { versionId: "version-" + world.changes.length, armed: true, interrupted: "emptied" };
        return;
      }
      world.worker = { versionId: "version-" + world.changes.length, armed };
    },
  };
  const host = signer("fixture-host");
  const input = {
    hostInstallationId: HOST, trust: host.trust,
    hostPolicy: host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId: HOST, graph: { installationId: HOST },
      ingress: registrationIngress(config.app.origin),
      target: { installationId: HOST }, origin: config.app.origin, issuedAt: 1, expiresAt: now * 1_000 + 1_000_000 }),
    preparation: { profile: web2ProfileDocument(plan.profile), config, uri: plan.uri, noticeSha256: policy.noticeSha256 },
  };
  // A service that an earlier setup left unfinished is seen before approval 1,
  // with or without the key, and nothing is saved from it.
  for (const armed of [false, true]) {
    world.worker = { versionId: "version-0", armed, interrupted: "broken" };
    await assert.rejects(settledService(io), { code: "enrollment_change_interrupted" });
    await assert.rejects(runOrigin(journal, input, io, "plan"), { code: "enrollment_change_interrupted" });
  }
  world.worker = { versionId: "version-0", armed: false };
  const { review } = await runOrigin(journal, input, io, "plan");
  return { id, review, world, transactionHash, run: (action: string) => runOrigin(journal, input, io, action, review) };
}

test("only arm-service says armed, and a fresh observe says prepared while the service is armed", async (t) => {
  const { id, review, world, run } = await enrollmentService(t);
  const armed = await run("arm-service");
  assert.equal(world.worker.armed, true);
  const fresh = await run("observe");
  for (const [report, phase] of [[armed, "armed"], [fresh, "prepared"]] as const) {
    assert.equal(report.phase, phase);
    assert.equal(report.review, review);
    assert.equal(report.binding.enrollmentId, id);
    assert.equal(report.pending, null);
    assert.equal(report.originalHash, null);
  }
  assert.equal(world.worker.armed, true, "observing must not change the service");

  // The same report is not given for a service that someone else has changed.
  world.worker = { versionId: "version-other", armed: true };
  await assert.rejects(run("observe"), { code: "enrollment_worker_changed" });
});

test("a stop without a registration ends as contained and cannot be armed again", async (t) => {
  const { world, run } = await enrollmentService(t);
  await run("arm-service");
  // Disarming must also work when the database and the chain do not.
  world.offline = true;
  assert.equal((await run("disarm")).phase, "contained");
  assert.equal(world.worker.armed, false);
  world.offline = false;
  assert.equal((await run("observe")).phase, "prepared", "no registration happened");
  await assert.rejects(run("arm-service"), { code: "registration_window_closed" });
  assert.deepEqual(world.changes, [true, false]);
});

test("a confirmed registration ends as closed, and contained does not rule one out", async (t) => {
  const normal = await enrollmentService(t);
  await normal.run("arm-service");
  normal.world.registered = true;
  assert.equal((await normal.run("observe")).phase, "safe");
  const closed = await normal.run("disarm");
  assert.equal(closed.phase, "closed");
  assert.equal(closed.registration?.transactionHash, normal.transactionHash);
  assert.equal(normal.world.worker.armed, false);

  const hidden = await enrollmentService(t);
  await hidden.run("arm-service");
  Object.assign(hidden.world, { registered: true, offline: true });
  assert.equal((await hidden.run("disarm")).phase, "contained");
  hidden.world.offline = false;
  assert.equal((await hidden.run("observe")).phase, "closed", "observe finds the registration afterwards");
});

// A lost opening is never sent twice. A lost removal is: while the same version
// still serves with the key, repeating it is harmless, and nothing else removes it.
test("an unknown outcome never reports disarmed, and only a removal is sent again", async (t) => {
  const disarming = await enrollmentService(t);
  await disarming.run("arm-service");
  disarming.world.lost = true;
  for (let n = 0; n < 2; n++) await assert.rejects(disarming.run("disarm"), { code: "disarm_outcome_unknown" });
  assert.equal(disarming.world.worker.armed, true, "the service is still open in this case");
  assert.deepEqual(disarming.world.changes, [true, false, false]);
  // Another armed version is not ours to remove.
  const ours = disarming.world.worker;
  disarming.world.worker = { versionId: "version-other", armed: true };
  await assert.rejects(disarming.run("disarm"), { code: "disarm_outcome_unknown_do_not_retry" });
  assert.equal(disarming.world.changes.length, 3);
  disarming.world.worker = ours;
  disarming.world.lost = false;
  assert.equal((await disarming.run("disarm")).phase, "contained");
  assert.equal(disarming.world.worker.armed, false);

  const arming = await enrollmentService(t);
  arming.world.lost = true;
  await assert.rejects(arming.run("arm-service"));
  for (const action of ["arm-service", "disarm"])
    await assert.rejects(arming.run(action), { code: "arm_outcome_unknown_do_not_retry" });
  assert.deepEqual(arming.world.changes, [true]);
});

test("closing goes on after a change that broke off, and opening never does", async (t) => {
  for (const breaks of ["before", "after"] as const) {
    const opening = await enrollmentService(t);
    opening.world.breaks = breaks;
    await assert.rejects(opening.run("arm-service"));
    await assert.rejects(opening.run("arm-service"), { code: "arm_outcome_unknown_do_not_retry" });
    // The first repair breaks off as well.
    await assert.rejects(opening.run("disarm"), { code: "disarm_outcome_unknown" });
    opening.world.breaks = "";
    assert.equal((await opening.run("disarm")).phase, "contained");
    assert.equal(opening.world.worker.armed, false);
    assert.equal(opening.world.worker.interrupted, undefined);
    assert.equal((await opening.run("observe")).phase, "prepared", "the ledger still says what was sent");
    await assert.rejects(opening.run("arm-service"), { code: "registration_window_closed" });

    const closing = await enrollmentService(t);
    await closing.run("arm-service");
    closing.world.breaks = breaks;
    await assert.rejects(closing.run("disarm"), { code: "disarm_outcome_unknown" });
    closing.world.breaks = "";
    closing.world.registered = true;
    assert.equal((await closing.run("disarm")).phase, "closed");
    assert.equal(closing.world.worker.armed, false);
  }
});
