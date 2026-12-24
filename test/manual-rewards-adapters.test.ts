import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeEventTopics, encodeAbiParameters, erc20Abi } from "viem";
import { rewardChain } from "../packages/rewards/chain.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import { boundSubject, queryFor } from "../packages/rewards/very-proof.ts";
import { encrypt, decrypt } from "../packages/rewards/very-transport.ts";
import { proofFixture } from "./very-fixture.ts";
import {
  manualRewardsFixture,
  rewardHash,
  rewardTestProfile as profile,
} from "./manual-rewards-fixture.ts";

test("reward proof binds the program, fresh challenge and current credential expiry before hosted verification", async () => {
  const scope = "1000001",
    challenge = "17",
    expiresAt = 1794071100123;
  const proof = JSON.parse(proofFixture(scope, challenge));
  proof.publicSignals[5] = String(Math.ceil(expiresAt / 1000));
  assert.equal(
    queryFor(scope, challenge, expiresAt).options.expiredAtLowerBound,
    proof.publicSignals[5],
  );
  assert.equal(
    boundSubject(JSON.stringify(proof), scope, challenge, expiresAt),
    "12345",
  );
  for (const index of [2, 3, 4, 5]) {
    const changed = structuredClone(proof);
    changed.publicSignals[index] = "0";
    assert.throws(() =>
      boundSubject(JSON.stringify(changed), scope, challenge, expiresAt),
    );
  }
  const key = Buffer.alloc(32, 19);
  let verifies = 0,
    valid = false;
  const provider = rewardVeryProvider(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/sessions")) {
      const launch = JSON.parse(decrypt(JSON.parse(String(init?.body)), key));
      assert.equal(JSON.parse(launch.idpQuery).options.pseudonym, challenge);
      return Response.json({ sessionId: "fixture_session" });
    }
    if (url.includes("/session/"))
      return Response.json({
        status: "completed",
        response: encrypt(JSON.stringify(proof), key),
      });
    assert.equal(url, "https://verify.very.org/api/v1/verify");
    verifies++;
    return Response.json({ status: valid ? "valid" : "invalid" });
  });
  const intent = await provider.open(
    "fixture",
    scope,
    challenge,
    key,
    expiresAt,
  );
  await assert.rejects(
    provider.subject(intent.id, key, scope, challenge, expiresAt),
    /verifier_rejected/,
  );
  valid = true;
  assert.equal(
    await provider.subject(intent.id, key, scope, challenge, expiresAt),
    "12345",
  );
  await assert.rejects(
    provider.subject(intent.id, key, scope, "18", expiresAt),
    /proof_binding_mismatch/,
  );
  assert.equal(verifies, 2);
});

test("a cancelled or rejected scan frees a new code at once, but a silent provider keeps the open one", async () => {
  const f = await manualRewardsFixture();
  try {
    const [singer] = f.principals;
    await f.settle("offer_0001", "1");
    let sessions = 0,
      answer: () => Response = () => Response.json({ status: "pending" });
    const claims = new RewardClaims(
      f.store,
      rewardVeryProvider(async (input) =>
        String(input).endsWith("/sessions")
          ? Response.json({ sessionId: `session_${++sessions}` })
          : answer(),
      ),
      f.now,
    );
    let intent = await claims.intent(singer);
    assert.equal((await claims.readIntent(singer, intent.intent_id)).state, "pending");

    // Very is asked about one scan every two seconds at most.
    f.setNow(f.now() + 2_000);
    answer = () => new Response("down", { status: 502 });
    await assert.rejects(claims.readIntent(singer, intent.intent_id), {
      code: "reward_verification_unavailable",
      status: 503,
    });
    assert.equal((await claims.intent(singer)).intent_id, intent.intent_id);

    for (const ended of [
      { status: "cancelled" },
      { status: "failed" },
      // Finished, but not readable as a proof for this request.
      { status: "completed", response: encrypt("{}", Buffer.alloc(32, 1)) },
    ]) {
      // A minute apart, as an account that scans again and again has to wait.
      f.setNow(f.now() + 60_000);
      answer = () => Response.json(ended);
      const view = await claims.readIntent(singer, intent.intent_id);
      assert.equal(view.state, "expired");
      assert.equal(view.launch_url, null);
      const next = await claims.intent(singer);
      assert.notEqual(next.intent_id, intent.intent_id);
      assert.equal(next.state, "pending");
      intent = next;
    }
    assert.equal(sessions, 4);
    const [credit] = await f.store.credits(singer.accountId);
    assert.equal(credit.claim_state, "unclaimed");
  } finally {
    await f.dispose();
  }
});

test("RPC reconciliation uses the exact token event despite a relayer sender, and rejects ambiguity, failure and reorg", async () => {
  const original = globalThis.fetch,
    hash = rewardHash(800),
    blockHash = rewardHash(801),
    recipient = `0x${"55".repeat(20)}` as `0x${string}`;
  let duplicate = false,
    failed = false,
    reorg = false,
    safe = 102n;
  const event = {
    address: profile.token,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: profile.payoutWallet as `0x${string}`, to: recipient },
    }),
    data: encodeAbiParameters([{ type: "uint256" }], [180000n]),
    blockHash,
    blockNumber: "0x65",
    transactionHash: hash,
    transactionIndex: "0x0",
    logIndex: "0x2",
    removed: false,
  };
  globalThis.fetch = async (_input, init) => {
    const rpc = JSON.parse(String(init?.body));
    let result: unknown;
    switch (rpc.method) {
      case "eth_chainId":
        result = "0x18c7";
        break;
      case "eth_call":
        result = encodeAbiParameters([{ type: "uint8" }], [6]);
        break;
      case "eth_getTransactionReceipt":
        result = {
          transactionHash: hash,
          transactionIndex: "0x0",
          blockNumber: "0x65",
          blockHash,
          from: `0x${"99".repeat(20)}`,
          to: `0x${"aa".repeat(20)}`,
          cumulativeGasUsed: "0x5208",
          gasUsed: "0x5208",
          effectiveGasPrice: "0x1",
          contractAddress: null,
          logs: duplicate ? [event, { ...event, logIndex: "0x3" }] : [event],
          logsBloom: `0x${"00".repeat(256)}`,
          status: failed ? "0x0" : "0x1",
          type: "0x2",
        };
        break;
      case "eth_getBlockByNumber": {
        const n = rpc.params[0] === "safe" ? safe : BigInt(rpc.params[0]);
        result = {
          number: `0x${n.toString(16)}`,
          hash: reorg ? rewardHash(802) : blockHash,
          timestamp: "0x1",
          transactions: [],
          gasLimit: "0x1",
          gasUsed: "0x1",
          size: "0x1",
          difficulty: "0x0",
          totalDifficulty: "0x0",
          baseFeePerGas: "0x1",
        };
        break;
      }
      default:
        throw Error(`unexpected RPC ${rpc.method}`);
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  try {
    const chain = rewardChain(),
      expected = {
        sender: profile.payoutWallet,
        recipient,
        amountAtomic: "180000",
      };
    const transfer = await chain.transfer(profile, hash, expected);
    assert.equal(transfer?.sender, profile.payoutWallet);
    assert.equal(transfer?.logIndex, 2);
    await assert.rejects(
      chain.transfer(profile, hash, { ...expected, amountAtomic: "180001" }),
      /reward_payment_transfer_not_unique/,
    );
    duplicate = true;
    await assert.rejects(
      chain.transfer(profile, hash, expected),
      /reward_payment_transfer_not_unique/,
    );
    duplicate = false;
    safe = 100n;
    assert.equal(await chain.transfer(profile, hash, expected), null);
    safe = 102n;
    failed = true;
    await assert.rejects(
      chain.transfer(profile, hash, expected),
      /reward_transaction_failed_or_changed/,
    );
    failed = false;
    reorg = true;
    await assert.rejects(
      chain.transfer(profile, hash, expected),
      /reward_transaction_reorged/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

// A real payment on chain 6343. The token emits Approval at log 76, then
// Transfer at log 78 for the same 500 units.
test("an audit across a payment that also approves lists only its transfer, and a cost entry clears it", async () => {
  const { receipt } = JSON.parse(
    await readFile(
      new URL("./fixtures/reward-approval-transfer-6343-38220906.json", import.meta.url),
      "utf8",
    ),
  );
  const hash = "0x13f470f79eb3d96c286ddcae598b5e450ad1bb865e927e4fa86639c8f9f2855a",
    token = "0xc5321666f425812d1c12f44da7bfe08ceb00044b",
    payer = "0xb86fa6b828d93ef17f20dafc2e42d7158ed22271",
    recipient = "0x6102d52af20a0b7015ff8566bfcf7d1570dfcb49",
    block = 38_220_906n,
    safe = block + 4n;
  type Log = { address: string; topics: string[]; logIndex: string };
  let logs: Log[] = receipt.logs;
  const f = await manualRewardsFixture({ token, payoutWallet: payer });
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== profile.rpcUrl)
      return original(input, init);
    const rpc = JSON.parse(String(init?.body));
    let result: unknown;
    switch (rpc.method) {
      case "eth_chainId":
        result = "0x18c7";
        break;
      case "eth_call":
        result = encodeAbiParameters([{ type: "uint8" }], [profile.decimals]);
        break;
      case "eth_getTransactionReceipt":
        assert.equal(rpc.params[0], hash);
        result = { ...receipt, logs };
        break;
      case "eth_getLogs": {
        const query = rpc.params[0];
        const wanted = (query.topics as (string | string[] | null)[]).map(
          (topic) => topic === null ? null : [topic].flat(),
        );
        result = block < BigInt(query.fromBlock) || block > BigInt(query.toBlock)
          ? []
          : logs.filter(
              (log) =>
                log.address === query.address.toLowerCase() &&
                wanted.every((topic, i) => topic === null || topic.includes(log.topics[i]!)),
            );
        break;
      }
      case "eth_getBlockByNumber": {
        const n = rpc.params[0] === "safe" ? safe : BigInt(rpc.params[0]);
        result = {
          number: `0x${n.toString(16)}`,
          hash: n === block ? receipt.blockHash : rewardHash(Number(n)),
          timestamp: "0x1",
          transactions: [],
          gasLimit: "0x1",
          gasUsed: "0x1",
          size: "0x1",
          difficulty: "0x0",
          totalDifficulty: "0x0",
          baseFeePerGas: "0x1",
        };
        break;
      }
      default:
        throw Error(`unexpected RPC ${rpc.method}`);
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  try {
    const funding = rewardHash(810);
    f.transfers.set(funding, {
      ...f.receipt(funding, payer, "2000000"),
      blockNumber: (block - 6n).toString(),
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("funding_001", funding, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });
    const chain = rewardChain(),
      treasury = new RewardTreasury(f.store, chain);
    const audited = await treasury.audit();
    assert.equal(audited.complete, true);
    assert.equal(audited.range?.through, safe.toString());
    assert.deepEqual(
      audited.unmatched.map((row) => {
        const { sender, recipient, amountAtomic } = JSON.parse(row.receipt_json);
        return [row.transaction_hash, row.log_index, sender, recipient, amountAtomic];
      }),
      [[hash, 78, payer, recipient, "500"]],
    );
    await treasury.cost("cost_0001", hash, 78);
    const cleared = await treasury.audit();
    assert.equal(cleared.complete, true);
    assert.deepEqual(cleared.unmatched, []);

    // A stranger's empty transfers, more than one audit may hold, and one to the
    // wallet itself are no outflow. Two equal transfers are two separate costs.
    const transfer = receipt.logs.find((log: Log) => log.logIndex === "0x4e");
    const extra = (index: number, change: object) => ({
      ...transfer, logIndex: `0x${index.toString(16)}`, ...change,
    });
    const zero = `0x${"00".repeat(32)}`;
    const noise = Array.from({ length: 51 }, (_, i) =>
      extra(200 + i, { data: zero, transactionHash: rewardHash(5000 + i) }));
    logs = [
      ...receipt.logs,
      extra(100, {}),
      extra(101, { data: zero }),
      extra(102, { topics: [transfer.topics[0], transfer.topics[1], transfer.topics[1]] }),
      ...noise,
    ];
    const outgoing = await chain.outgoing(f.store.profile, String(block), String(block));
    assert.deepEqual(outgoing.map((e) => e.logIndex), [78, 100]);
    for (const event of outgoing)
      await f.store.statement(
        "INSERT INTO reward_outgoing(program_id,transaction_hash,log_index,receipt_json) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        f.store.program, event.transactionHash, event.logIndex, JSON.stringify(event),
      ).run();
    assert.deepEqual((await treasury.unmatched()).map((row) => row.log_index), [100]);
    await treasury.cost("cost_0002", hash, 100);
    assert.deepEqual(await treasury.unmatched(), []);
    assert.equal(
      (
        await f.store
          .statement("SELECT cost_atomic FROM reward_inventory")
          .first<{ cost_atomic: string }>()
      )?.cost_atomic,
      "1000",
    );

    // This real transfer was made by PayOnce. A database that came back from a copy
    // can have lost the payment and still owe its recipient the prize. Booked as an
    // expense, the prize would be paid again. The copy may be from before the
    // drawing ended, so nothing is owed yet. Once nothing is owed, it is booked.
    logs = [...receipt.logs, extra(103, {})];
    const prize = (await chain.outgoing(f.store.profile, String(block), String(block))).find((e) => e.logIndex === 103)!;
    assert.equal(prize.payOnce, true);
    await f.store.statement(
      "INSERT INTO reward_outgoing(program_id,transaction_hash,log_index,receipt_json) VALUES(?,?,?,?)",
      f.store.program, prize.transactionHash, prize.logIndex, JSON.stringify(prize),
    ).run();
    await f.store.statement(
      `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
       VALUES(?,'offer_001','1',?,2,1,?,'[]',?,'{}','closed')`,
      f.store.program, rewardHash(500), rewardHash(300), rewardHash(301),
    ).run();
    await assert.rejects(treasury.cost("cost_0003", hash, 103), { code: "reward_cost_drawing_unfinished", status: 409 });
    await f.store.statement("UPDATE reward_offers SET state='settled' WHERE offer_id='offer_001'").run();
    await f.store.statement(
      "INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic) VALUES('credit_001',?,'offer_001','learner_01',?,'500')",
      f.store.program, recipient,
    ).run();
    await assert.rejects(treasury.cost("cost_0003", hash, 103), { code: "reward_cost_is_payment", status: 409 });
    assert.deepEqual((await treasury.unmatched()).map((row) => row.log_index), [103]);
    await f.store.statement("UPDATE reward_credits SET paid_atomic=amount_atomic WHERE credit_id='credit_001'").run();
    await treasury.cost("cost_0003", hash, 103);
    assert.deepEqual(await treasury.unmatched(), []);

    // The same transfer again, while a drawing is open that then ends without a prize.
    logs = [...receipt.logs, extra(104, {})];
    const [other] = (await chain.outgoing(f.store.profile, String(block), String(block))).filter((e) => e.logIndex === 104);
    assert.equal(other!.payOnce, true);
    await f.store.statement(
      "INSERT INTO reward_outgoing(program_id,transaction_hash,log_index,receipt_json) VALUES(?,?,?,?)",
      f.store.program, other!.transactionHash, other!.logIndex, JSON.stringify(other),
    ).run();
    await f.store.statement(
      `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
       VALUES(?,'offer_002','2',?,2,1,?,'[]',?,'{}','open')`,
      f.store.program, rewardHash(500), rewardHash(302), rewardHash(303),
    ).run();
    await assert.rejects(treasury.cost("cost_0004", hash, 104), { code: "reward_cost_drawing_unfinished", status: 409 });
    await f.store.statement("UPDATE reward_offers SET state='no_prize' WHERE offer_id='offer_002'").run();
    await treasury.cost("cost_0004", hash, 104);
    assert.deepEqual(await treasury.unmatched(), []);

    // An approval alone moves nothing, so it is neither a payment nor a deposit.
    logs = receipt.logs.filter((log: Log) => log.logIndex === "0x4c");
    assert.equal(logs.length, 1);
    await assert.rejects(
      chain.transfer(f.store.profile, hash, { sender: payer, recipient, amountAtomic: "500" }),
      { code: "reward_payment_transfer_not_unique", status: 409 },
    );
    await assert.rejects(chain.incoming(f.store.profile, hash, 76), {
      code: "reward_funding_transfer_missing",
      status: 409,
    });
  } finally {
    globalThis.fetch = original;
    await f.dispose();
  }
});
