import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runOrigin, type OriginPorts } from "../harness/enrollment-origin.ts";
import { publicId } from "../packages/community/common.ts";
import { allOperations, claimDispatch, requireActive } from "../packages/community/hosted-enrollment-store.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";

// Restart the stock handler on the same disposable D1 and chain. No second
// delivery of the original, even when the fixture knows it never left.
for (const outcome of ["before transport", "late receipt", "replaced inclusion", "second hold", "safe revert"] as const)
  test("one registration attempt shared by two communities: " + outcome, async t => {
    const f = await hostedFixture({ serviceOrigin: "https://pirate-bootstrap-fixture.fixture.workers.dev",
      maxBroadcastAttempts: 1, controllerInitialWei: "0", publisherInitialWei: "0" }, { chainId: 6343 });
    t.after(() => f.close());
    const root = await mkdtemp(join(tmpdir(), "attempt-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const journal = () => mkdtemp(join(root, "review-"));
    const first = await f.permissionless(), second = await f.permissionless({ origin: "https://ordinary.example" });
    assert.notEqual(first.profile.communityId, second.profile.communityId);
    const p = await f.prepare(first), q = await f.prepare(second);
    const selection = (site: typeof first, installationId: string) => {
      const host = signer(installationId), origin = site.config.app.origin;
      return { hostInstallationId: installationId, preparation: site.body, trust: host.trust,
        hostPolicy: host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId, origin,
          ingress: registrationIngress(origin), graph: { installationId }, target: { installationId },
          issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER }) };
    };
    const a = selection(first, "first-host"), b = selection(second, "second-host");
    const changes: boolean[] = [];
    let worker = { versionId: "initial", armed: false };
    const { policy, db, state, runtime } = f;
    const io: OriginPorts = {
      policy, primary: null, now: runtime.now, client: runtime.client,
      target: { prefix: "pirate-bootstrap-fixture", accountId: "fixture", databaseId: "db",
        workerId: "worker", packageDigest: publicId() },
      inspect: async () => worker,
      query: async (sql, params) => (await db.prepare(sql).bind(...params).all()).results,
      async change(armed, before, authorize) {
        await authorize();
        assert.deepEqual(before, worker);
        changes.push(armed);
        worker = { versionId: String(changes.length), armed };
      },
    };
    // In the last case the review follows the refused caller. The shared
    // service can still accept the other community first.
    const other = outcome === "second hold", selected = other ? b : a;
    const dir = await journal(), { review } = await runOrigin(dir, selected, io, "plan");
    const run = (action: string) => runOrigin(dir, selected, io, action, review);
    const next = async () => runOrigin(await journal(), b, io, "plan");
    const original = async () => {
      const rows = await allOperations(db, p.e.id);
      assert.equal(rows.length, 1);
      return rows[0]!;
    };
    const nonce = async (tag: string) => Number(await f.rpc("eth_getTransactionCount", [policy.registrar, tag]));
    const start = await nonce("latest");
    const bound = BigInt(policy.registrationGas) * BigInt(policy.maxFeePerGas) + BigInt(policy.extraFeeCeiling);
    async function budget(held: number, settled = false) {
      const row = await db.prepare("SELECT reserved,spent FROM spending_budgets WHERE scope=? AND asset=?")
        .bind("hosted:" + policy.pilotId + ":global", "native:6343").first();
      assert.deepEqual(row, { reserved: String(BigInt(held) * bound), spent: settled ? String(bound) : "0" });
      const reservations = await db.prepare("SELECT reservation_id,amount,status,actual FROM spending_reservations")
        .all<{ reservation_id: string; amount: string; status: string; actual: string | null }>();
      assert.equal(reservations.results.length, held + Number(settled));
      for (const enrollment of held === 2 ? [p, q] : [p]) {
        const id = enrollment.e.id + ":registration:" + f.directory;
        assert.deepEqual(reservations.results.find(r => r.reservation_id === id),
          { reservation_id: id, amount: String(bound), status: settled ? "settled" : "reserved",
            actual: settled ? String(bound) : null });
      }
    }
    assert.equal((await run("arm-service")).phase, "armed");
    const accepted = !other && outcome !== "before transport";
    const snapshot = await f.rpc("evm_snapshot");
    state.heldSafe = `0x${(await f.local.getBlock()).number.toString(16)}`;
    await f.rpc("evm_setAutomine", [false]);
    if (accepted) state.dropSend = 1;
    let boundary = 0;
    const dispatch = createHostedEnrollmentService({ ...runtime, client: { ...runtime.client,
      async sendRawTransaction(args) {
        boundary++;
        if (!accepted || boundary !== 1) throw Error("interrupted before transport");
        return runtime.client.sendRawTransaction(args);
      },
    } });
    const response = await f.post("/redeem", p.registrationAuth, dispatch);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const saved = await original();
    assert(saved.raw && saved.tx_hash && saved.last_dispatch);
    const hash = saved.tx_hash;
    assert.deepEqual([saved.sender, saved.chain_id, saved.nonce, saved.state, saved.attempts, saved.receipt],
      [policy.registrar, 6343, start, "dispatched", 1, null]);
    assert.deepEqual([boundary, state.sendCount, state.dropSend], [1, Number(accepted), 0]);
    assert.equal(await f.rpc("eth_getTransactionReceipt", [hash]), null);
    const pending = await nonce("pending");
    assert.equal(await nonce("latest"), start);
    assert.equal(pending, start + Number(accepted));
    assert.equal(!!await f.rpc("eth_getTransactionByHash", [hash]), accepted);
    await budget(1);
    const status = async () => {
      const result = await f.post("/status", p.auth, createHostedEnrollmentService(runtime));
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const ops = result.body.operations as { transactionHash: string; state: string; receipt: unknown }[];
      assert.equal(ops.length, 1);
      assert.equal(ops[0]!.transactionHash, hash);
      return ops[0]!;
    };
    assert.equal((await status()).state, "dispatched");
    assert.equal((await run("observe")).phase, other ? "prepared" : "dispatched");
    if (!other) {
      await assert.rejects(run("observe-inclusion"), /registration_inclusion_unconfirmed/);
    }
    // Exercise the durable attempt guard alone, with active authority and the
    // retry interval elapsed. There is no transport or signer at this boundary.
    state.clock = saved.last_dispatch + policy.broadcastRetrySeconds + 1;
    await requireActive(db, p.e, state.clock);
    assert.equal(await claimDispatch(db, p.e, saved, state.clock, policy), false);
    assert.deepEqual(await original(), saved);
    if (!accepted) {
      // The open service can see another caller before the operator closes.
      // Refuse any second signature even if nonce allocation regresses.
      const refused = await f.post("/redeem", q.registrationAuth, createHostedEnrollmentService({ ...runtime,
        registrar: { ...runtime.registrar, async signTransaction() { throw Error("unexpected second signer"); } },
      }));
      assert.deepEqual(refused, { status: 409, body: { error: "hosted_sender_nonce_unobserved" } });
      assert.deepEqual(await allOperations(db, q.e.id), []);
      await budget(2);
    }
    await assert.rejects(run("diagnose"), /verified_disarm_required/);
    assert.equal((await run("disarm")).phase, "contained");
    assert.equal(worker.armed, false);
    await assert.rejects(next(), /other_registration_pending/);
    const recovery = await runOrigin(await journal(), a, io, "plan");
    assert.equal(recovery.phase, "observe-only");
    assert.equal(recovery.originalHash, hash);
    const fresh = state.clock;
    async function diagnose(observation: "unconfirmed" | "safe" | "unavailable" | "reverted" | "awaiting-reconciliation",
      receiptRecorded: boolean, witnessed = false, projection?: "mixed" | "truncated") {
      const files = await readdir(dir), before = await original();
      const sender = () => [state.sendCount, state.registrarSignatures, boundary, ...changes];
      const counts = sender();
      let reads = 0, inspections = 0;
      const report = await runOrigin(dir, selected, { ...io,
        // Also replay the provisional view with its original, fresh clock.
        now: witnessed && receiptRecorded && observation === "unconfirmed" ? () => fresh : io.now,
        async inspect() { assert.equal(++inspections, 1); return io.inspect(); },
        async change() { assert.fail("diagnostic changed service"); },
        async query(sql, params) {
          assert.equal(++reads, 1);
          const rows = await io.query(sql, params);
          // Vary only the readback. A different use of the same budget adds
          // one wei. A full projection includes a 65th overflow row.
          if (projection) {
            const row = rows[0] as { reserved: string; holds: string };
            const extra = projection === "mixed" ? 1n : 63n;
            row.reserved = String(BigInt(row.reserved) + extra);
            if (projection === "truncated") row.holds = JSON.stringify([
              ...JSON.parse(row.holds), ...Array(63).fill({ amount: "1", unmatched: 1 }),
            ]);
          }
          return rows;
        },
      }, "diagnose", review);
      assert.deepEqual(await readdir(dir), files);
      assert.deepEqual([reads, inspections], [1, 1]);
      assert.deepEqual(sender(), counts);
      assert.deepEqual(await original(), before);
      assert.equal(report.binding.enrollmentId, other ? q.e.id : p.e.id);
      assert.deepEqual(report.pending, other ? null : { nonce: start, requestHash: saved.request_hash });
      const safe = observation === "safe", settled = safe || before.state === "reverted";
      const count = settled ? 0 : accepted ? 1 : 2;
      const extra = projection === "truncated" ? 62 : 0;
      const handoff = safe ? [] : other ? ["other-pending", "unmatched-hold"] : accepted ? ["original"] : ["original", "unmatched-hold"];
      if (projection) handoff.push("incomplete-coverage");
      assert.equal(report.phase, safe ? "confirmed" : "unresolved");
      assert.equal(report.originalHash, other ? null : hash);
      assert.equal(report.registration?.transactionHash, safe ? hash : undefined);
      assert.deepEqual(report.diagnostic, {
        state: safe ? "consumed" : other ? "prepared" : settled ? "reverted" : "dispatched",
        remainingAttempts: other ? 1 : 0, authorizationExpiresAt: (other ? q : p).e.expiresAt,
        observation, receiptRecorded, priorEvidence: witnessed ? "inclusion.json" : null, otherPending: other ? 1 : 0,
        holds: { count: count + extra, reservedWei: String(bound * BigInt(count) + BigInt(extra)), selected: !settled,
          unmatched: accepted ? 0 : 1 + extra, unmatchedWei: accepted ? "0" : String(bound + BigInt(extra)),
          coverage: projection ? "incomplete" : "global-registration-only" },
        handoff,
      });
      const output = JSON.stringify(report);
      for (const privateValue of [saved.raw!, ...(other ? [hash, p.e.id, first.config.app.origin, first.profile.communityId]
        : [q.e.id, second.config.app.origin, second.profile.communityId])]) assert(!output.includes(privateValue));
    }
    await assert.rejects(runOrigin(dir, selected, io, "diagnose", publicId()), /origin_review_required/);
    await diagnose("unconfirmed", false);
    if (outcome === "before transport") {
      await diagnose("unconfirmed", false, false, "mixed");
      await diagnose("unconfirmed", false, false, "truncated");
    }
    if (accepted) {
      state.failRpc = true;
      try { await diagnose("unavailable", false); }
      finally { state.failRpc = false; }
    }
    await budget(accepted ? 1 : 2);
    assert.deepEqual(await original(), saved);
    const expires = p.e.expiresAt;
    assert.equal(expires - saved.last_dispatch, policy.challengeSeconds);
    await assert.rejects(requireActive(db, p.e, expires), /enrollment_inactive/);
    // The operator has removed the key. Advance past approval expiry before
    // mining the pending original, without submitting it again.
    // Let the simulated registrar permission expire for a canonical revert.
    const revert = outcome === "safe revert";
    await f.rpc("evm_increaseTime", [revert ? 31 * 86400 : policy.challengeSeconds + 60]);
    await f.rpc("anvil_mine", ["0x1"]);
    await f.mine(accepted && !revert ? [hash] : []);
    assert(state.clock > expires);
    await assert.rejects(requireActive(db, p.e, state.clock), /enrollment_inactive/);
    if (revert) {
      state.heldSafe = undefined;
      await assert.rejects(run("observe"), /registration_reverted/);
      await diagnose("reverted", false);
      await budget(1);
      assert.equal((await status()).state, "reverted");
      assert.equal((await original()).state, "reverted");
      await diagnose("reverted", true);
      await assert.rejects(run("observe"), /registration_reverted/);
      await budget(0, true);
      assert.equal(await nonce("latest"), start + 1);
      assert.deepEqual(await allOperations(db, q.e.id), []);
      assert.deepEqual(changes, [true, false]);
      assert.deepEqual([state.registrarSignatures, state.sendCount, boundary], [1, 1, 1]);
      return;
    }
    if (outcome === "late receipt") {
      const held = state.heldSafe;
      state.heldSafe = undefined;
      await diagnose("awaiting-reconciliation", false);
      state.heldSafe = held;
    }
    if (accepted) {
      const included = await status();
      assert.equal(included.state, "consumed");
      assert.equal((await original()).state, "dispatched");
      assert.equal((await run("observe-inclusion")).phase, "included");
      assert.equal((await run("observe")).phase, "dispatched");
      await budget(1);
      await diagnose("unconfirmed", true, true);
      // The pinned safe head predates the wait past authorization expiry.
      if (outcome === "replaced inclusion") await diagnose("unavailable", true, true);
      await assert.rejects(next(), /other_registration_pending/);
      if (outcome === "replaced inclusion") {
        // Replace the provisional block with an empty chain at the same heights.
        await f.fork(snapshot, 8);
        await f.rpc("evm_increaseTime", [policy.challengeSeconds + 60]);
        await f.mine();
      }
    }
    state.heldSafe = undefined;
    if (outcome === "late receipt") {
      state.changeBlockHash = true;
      try { await assert.rejects(run("diagnose"), /directory_receipt_authentication_failed/); }
      finally { state.changeBlockHash = false; }
      await diagnose("awaiting-reconciliation", true, true);
      const changed = (fields: Record<string, string>) => runOrigin(dir, selected, { ...io,
        async query(sql, params) {
          return (await io.query(sql, params)).map(row => ({ ...row as object, ...fields }));
        },
      }, "diagnose", review);
      await assert.rejects(changed({ community_id: second.profile.communityId }), /enrollment_changed/);
      await assert.rejects(changed({ payload: "{}" }), /registration_changed/);
      await assert.rejects(changed({ receipt: "{}" }), /registration_receipt_changed/);
      assert.equal((await run("observe")).phase, "dispatched");
      await budget(1);
    }
    const result = await status();
    await diagnose(outcome === "late receipt" ? "safe" : "unconfirmed", outcome === "late receipt", accepted);
    const final = await run("observe");
    if (outcome === "late receipt") {
      assert.equal(result.state, "consumed");
      assert.equal(final.phase, "closed");
      assert.equal(final.registration?.transactionHash, hash);
      const settled = await original();
      assert(settled.receipt);
      assert.deepEqual(settled, { ...saved, state: "consumed", receipt: settled.receipt });
      assert.equal(JSON.parse(settled.receipt).blockHash, final.registration?.blockHash);
      assert.equal(await nonce("latest"), start + 1);
      await budget(0, true);
      await f.prepare(second);
      assert.equal((await next()).phase, "disarmed");
    } else {
      assert.equal(result.state, "dispatched");
      assert.equal(result.receipt, null);
      assert.equal(final.phase, other ? "prepared" : "dispatched");
      assert.deepEqual(await original(), saved);
      assert.equal(await nonce("latest"), start);
      await assert.rejects(next(), /other_registration_pending/);
      await budget(accepted ? 1 : 2);
    }
    assert.deepEqual(await allOperations(db, q.e.id), []);
    assert.deepEqual(changes, [true, false]);
    assert.equal(state.registrarSignatures, 1);
    assert.equal(state.sendCount, Number(accepted));
    t.diagnostic(JSON.stringify({ outcome, nonce: start, pending, attempts: saved.attempts, bound: String(bound),
      deadlineSeconds: policy.challengeSeconds, sends: state.sendCount, final: final.phase, changes }));
  });
