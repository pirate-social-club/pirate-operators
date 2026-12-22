// Drives the real command, files, reviews, claims, key checks, calldata checks and
// signature checks against a simulated chain and secret store. The cases are listed
// in docs/self-hosting/launch-contracts.md. No socket, wallet, funded key or public
// chain is used.
import assert from "node:assert/strict";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex, type TransactionSerialized } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { launchContractsMain } from "../harness/launch-contracts.ts";
import { launchFixture, type LaunchFixture, type Step, type StepFiles } from "./fixtures/launch-contracts-chain.ts";

type Output = Record<string, any>;
const run = (f: LaunchFixture, action: string, args: string[], ports: object = f.ports) =>
  launchContractsMain(["--action", action, ...args], ports) as Promise<Output>;
const refused = (code: string) => (error: Error) => {
  assert.equal(error.message, code);
  return true;
};
async function setup(t: TestContext) {
  const f = await launchFixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  return f;
}
const records = async (f: LaunchFixture) => (await readdir(f.stateDirectory)).sort();
const savedText = async (f: LaunchFixture) =>
  Promise.all((await records(f)).map((name) => readFile(join(f.stateDirectory, name), "utf8")));
/** The arguments of a review for a newly prepared operation. */
async function prepared(f: LaunchFixture, files: StepFiles, step: Step) {
  const { operationDigest } = await run(f, "prepare", files[step]);
  return ["--operation", operationDigest as string, ...files[step]];
}
/** The arguments of a send for a newly made review. */
async function reviewed(f: LaunchFixture, review: string[]) {
  const { reviewDigest } = await run(f, "review", review);
  return ["--approve", reviewDigest as string, ...review.slice(2)];
}
const approve = async (f: LaunchFixture, files: StepFiles, step: Step) => reviewed(f, await prepared(f, files, step));
async function deployLearning(f: LaunchFixture, files: StepFiles) {
  assert.equal((await run(f, "send", await approve(f, files, "learning"))).state, "sent");
  f.mine("learning");
  f.settle();
  assert.equal((await run(f, "verify", files.learning)).state, "verified");
}
async function nothingClaimed(f: LaunchFixture) {
  assert.equal(f.signer.calls, 0);
  assert.equal(f.chain.methods.includes("eth_sendRawTransaction"), false);
  assert.equal((await records(f)).some((name) => name.startsWith("claim-")), false);
}

test("each contract is reviewed, sent once and proven at a safe block before the next", async (t) => {
  const f = await setup(t), files = await f.files(), printed: Output[] = [];
  const keep = async (output: Promise<Output>) => {
    printed.push(await output);
    return printed.at(-1)!;
  };
  const stock = await keep(run(f, "stock-command", files.learning.slice(2, 10)));
  assert.match(stock.invocation, /deploy-community-activation\.ts --dry-run --rpc https:\/\/rpc\.example\/rpc /);
  assert.doesNotMatch(stock.invocation, /--execute|--key-file|--community-key/);

  const { learning, dance } = files;
  const first = await keep(run(f, "prepare", learning));
  assert.equal(first.operation.transaction.to, "0x4e59b44847b379578588920ca78fbf26c0b4956c");
  assert.equal(first.operation.transaction.data, f.plan.transactions[1]!.data);
  assert.equal(first.operation.transaction.nonce, 4);
  assert.equal(first.operation.transaction.value, "0");
  assert.ok(first.invocation.includes(`--action review --step learning --operation ${first.operationDigest}`));

  const read = await keep(run(f, "review", ["--operation", first.operationDigest, ...learning]));
  assert.equal(read.state, "reviewed");
  assert.equal(read.review.operationDigest, first.operationDigest);
  assert.equal(read.review.expectedAddress, f.addresses.learning);
  // 5000000 gas at 2000000 wei, and the data fee reserve of 1000000000 wei.
  assert.equal(read.review.maximumWei, "10001000000000");
  assert.equal(read.review.sourceCommit, "a".repeat(40));
  assert.deepEqual(read.review.constructorArguments, {
    directory: f.addresses.directory, directoryRuntimeHash: f.hashes.directory, communityId: f.inputs.communityId,
  });
  assert.ok(read.invocation.includes(`--action send --step learning --approve ${read.reviewDigest}`));
  await nothingClaimed(f);

  await assert.rejects(run(f, "prepare", dance), refused("launch_contract_learning_not_verified"));
  assert.equal((await keep(run(f, "send", ["--approve", read.reviewDigest, ...learning]))).state, "sent");
  const claim = JSON.parse(await readFile(join(f.stateDirectory, "claim-learning.json"), "utf8"));
  assert.deepEqual([claim.operationDigest, claim.reviewDigest], [first.operationDigest, read.reviewDigest]);
  const pending = await keep(run(f, "verify", learning));
  assert.equal(pending.state, "unknown");
  assert.deepEqual([pending.held, pending.dispatch, pending.attempted], [false, "sent", true]);
  assert.deepEqual(pending.original, { knownToNode: true, nonceUsedAtSafe: false, targetHasCode: false });
  f.mine("learning");
  assert.equal((await keep(run(f, "verify", learning))).state, "waiting");
  await assert.rejects(run(f, "prepare", dance), refused("launch_contract_learning_not_verified"));
  f.settle();
  const proven = await keep(run(f, "verify", learning));
  assert.equal(proven.state, "verified");
  assert.equal(proven.contract.runtimeCodeHash, f.hashes.learning);

  const second = await keep(run(f, "prepare", dance));
  assert.equal(second.operation.transaction.nonce, 5);
  assert.equal(second.operation.learning.transactionHash, proven.transactionHash);
  const again = await keep(run(f, "review", ["--operation", second.operationDigest, ...dance]));
  assert.deepEqual(again.review.constructorArguments, {
    configuration: {
      communityId: f.inputs.communityId, directory: f.addresses.directory, directoryRuntimeHash: f.hashes.directory,
      learningRecords: f.addresses.learning, learningRecordsRuntimeHash: f.hashes.learning,
      posts: f.addresses.posts, postsRuntimeHash: f.hashes.posts,
    },
    capturePolicy: f.addresses.capture, capturePolicyRuntimeHash: f.hashes.capture,
  });
  assert.equal((await keep(run(f, "send", ["--approve", again.reviewDigest, ...dance]))).state, "sent");
  f.mine("dance");
  const deploymentBlock = f.chain.head;
  f.settle();
  const finished = await keep(run(f, "verify", dance));
  assert.equal(finished.state, "verified");
  // A later read must agree with the saved proof instead of replacing it.
  const repeated = await keep(run(f, "verify", dance));
  assert.equal(repeated.state, "verified");

  const resultText = await readFile(join(f.stateDirectory, "launch-contracts-result.json"));
  const { createHash } = await import("node:crypto");
  for (const output of [finished, repeated]) {
    assert.equal(output.resultFile, join(f.stateDirectory, "launch-contracts-result.json"));
    assert.equal(output.resultSha256, createHash("sha256").update(resultText).digest("hex"));
  }
  const result = JSON.parse(resultText.toString("utf8"));
  assert.equal(result.schema, "pirate.community-activation-deployment/1");
  assert.equal(result.dryRun, false);
  assert.equal(result.learningRecords.runtimeCodeHash, f.hashes.learning);
  assert.equal(result.source.pin.learningRecordsRuntimeHash, f.hashes.learning);
  assert.equal(result.danceVerdicts.deploymentBlock, String(deploymentBlock));
  assert.deepEqual([result.learningRecords.admitted, result.danceVerdicts.admitted], [false, false]);
  assert.equal(
    result.source.sourceHash,
    danceSourceHash(
      { chainId: 6343n, verifier: f.addresses.dance, communityId: f.inputs.communityId },
      {
        directory: f.addresses.directory,
        directoryRuntimeHash: f.hashes.directory,
        learningRecords: f.addresses.learning,
        learningRecordsRuntimeHash: f.hashes.learning,
        posts: f.addresses.posts,
        postsRuntimeHash: f.hashes.posts,
        executionRule: f.chain.getters.dance.EXECUTION_RULE as `0x${string}`,
        deploymentBlock,
        runtimeCodeHash: f.hashes.dance,
      },
    ),
  );

  assert.equal(f.signer.calls, 2);
  // Each send read the one pinned location, and nothing else did.
  const location = { site: "https://app.infisical.com", ...f.inputs.signerKey };
  assert.deepEqual(f.signer.requests, [location, location]);
  assert.equal(f.chain.sent.length, 2);
  for (const [index, raw] of f.chain.sent.entries()) {
    const tx = parseTransaction(raw);
    assert.deepEqual([tx.chainId, tx.nonce, tx.value ?? 0n], [6343, 4 + index, 0n]);
    assert.equal(tx.data, f.plan.transactions[index + 1]!.data);
    assert.equal(
      (await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })).toLowerCase(),
      f.sender,
    );
  }
  for (const text of [...await savedText(f), JSON.stringify(printed)]) {
    assert.equal(text.includes(f.privateKey.slice(2)), false);
    for (const raw of f.chain.sent) assert.equal(text.includes(raw), false);
  }
  t.diagnostic(JSON.stringify({ records: await records(f), states: printed.map((row) => row.state) }));
});

test("Dance takes fresh reviewed terms after Learning, while Learning's pins stay fixed", async (t) => {
  const f = await setup(t), files = await f.files();
  await deployLearning(f, files);
  // Dance needs more gas than first planned, at a higher fee and through another RPC.
  f.chain.estimate = 5_500_000n;
  f.chain.baseFee = 2_500_000n;
  await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_base_fee_ceiling"));
  Object.assign(f.terms.dance, { gas: "6000000", maxFeePerGasWei: "3000000", rpcUrl: "https://second.example/" });
  const fresh = await f.files("fresh");
  f.chain.baseFee = 1_000_000n;
  const review = await prepared(f, fresh, "dance"), { operation } = await run(f, "review", review);
  assert.deepEqual([operation.transaction.gas, operation.transaction.maxFeePerGas], ["6000000", "3000000"]);
  // A review made with the old terms does not cover the new ones.
  await assert.rejects(run(f, "review", [...review.slice(0, 2), ...files.dance]), refused("launch_contract_gas_ceiling"));
  assert.equal((await run(f, "send", await reviewed(f, review))).state, "sent");
  f.mine("dance");
  f.settle();
  assert.equal((await run(f, "verify", fresh.dance)).state, "verified");

  // Verifying Learning also works through the new address.
  f.terms.learning.rpcUrl = "https://second.example/";
  assert.equal((await run(f, "verify", (await f.files("moved")).learning)).state, "verified");
  const parsed = parseTransaction(f.chain.sent[1]!);
  assert.deepEqual([parsed.gas, parsed.maxFeePerGas], [6_000_000n, 3_000_000n]);
});

test("a fixed value changed after Learning stops Dance and the Learning proof", async (t) => {
  const f = await setup(t);
  await deployLearning(f, await f.files());
  f.inputs.sourceCommit = "b".repeat(40);
  const changed = await f.files("changed");
  await assert.rejects(run(f, "prepare", changed.dance), refused("launch_contract_operation_changed"));
  await assert.rejects(run(f, "verify", changed.learning), refused("launch_contract_operation_changed"));
  assert.equal(f.chain.sent.length, 1);
});

test("changed or unsuitable reviewed files stop before any chain read", async (t) => {
  const cases: [string, (f: LaunchFixture) => void][] = [
    ["launch_contract_chain_refused", (f) => { f.inputs.chainId = 1; }],
    ["launch_contract_fixture_sender", (f) => { f.inputs.sender = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; }],
    ["launch_contract_template_pin", (f) => { f.inputs.runtimeTemplates.dance = f.hashes.posts; }],
    ["launch_contract_signer_key_reference", (f) => { f.inputs.signerKey.environment = "bad-"; }],
    ["launch_contract_signer_key_reference", (f) => { f.inputs.signerKey.secretPath = "/synthetic/../other"; }],
    ["launch_contract_file_invalid", (f) => { Object.assign(f.inputs.signerKey, { secretValue: "synthetic" }); }],
    ["launch_contract_rpc_refused", (f) => { f.terms.learning.rpcUrl = "https://rpc.example/rpc?token=abc"; }],
    ["launch_contract_rpc_refused", (f) => { f.terms.learning.rpcUrl = "http://rpc.example/rpc"; }],
    ["launch_contract_budget_exceeds_cap", (f) => { f.terms.learning.walletBalanceCapWei = "1000"; }],
    ["launch_contract_budget_exceeds_cap", (f) => { f.terms.learning.walletBalanceCapWei = "20001000000000"; }],
    ["launch_contract_terms_reserve", (f) => { f.terms.learning.danceReserveWei = "0"; }],
    ["launch_contract_terms_step", (f) => { f.terms.learning.step = "dance"; }],
    ["launch_contract_plan_not_dry_run", (f) => { f.plan.dryRun = false; }],
    ["launch_contract_plan_fields", (f) => {
      const { learningRecords, danceVerdicts } = f.plan;
      Object.assign(f.plan, { contracts: { learningRecords, danceVerdicts }, learningRecords: undefined, danceVerdicts: undefined });
    }],
    ["launch_contract_plan_has_community_key", (f) => { f.plan.communityKey = f.inputs.genesisHash; }],
    ["launch_contract_plan_identity", (f) => { f.plan.communityId = f.inputs.genesisHash; }],
    ["launch_contract_capture_policy_missing", (f) => { f.plan.capturePolicy.status = "dry-run"; }],
    ["launch_contract_already_deployed", (f) => { f.plan.learningRecords.status = "already-deployed"; }],
    ["launch_contract_calldata", (f) => { f.plan.transactions[1]!.to = f.inputs.directory.address as never; }],
    ["launch_contract_calldata", (f) => { f.plan.transactions[1]!.value = "1"; }],
    ["launch_contract_calldata", (f) => { f.plan.transactions[2]!.data = `${f.plan.transactions[2]!.data}00`; }],
  ];
  for (const [code, change] of cases)
    await t.test(`${code}: ${change.toString().slice(5, 90)}`, async (t) => {
      const f = await setup(t);
      change(f);
      const files = await f.files();
      const rpc = () => assert.fail("no chain read is allowed");
      await assert.rejects(run(f, "prepare", files.learning, { ...f.ports, rpc }), refused(code));
      await nothingClaimed(f);
    });
  const f = await setup(t), { learning } = await f.files();
  for (const at of [5, 9, 13])
    await assert.rejects(run(f, "prepare", learning.with(at, "0".repeat(64))), refused("launch_contract_file_digest"));
  await assert.rejects(
    run(f, "prepare", learning.with(3, join(f.root, "absent.json"))), refused("launch_contract_file_unreadable"),
  );
});

test("an unexpected chain state stops prepare, review and an approved send", async (t) => {
  const cases: [string, (f: LaunchFixture) => void][] = [
    ["launch_contract_rpc_unavailable", (f) => { f.chain.down = true; }],
    ["launch_contract_wrong_chain", (f) => { f.chain.chainId = 1; }],
    ["launch_contract_wrong_genesis", (f) => { f.chain.genesisHash = f.hashes.posts; }],
    ["launch_contract_safe_stale", (f) => { f.chain.safeAge = 401; }],
    ["launch_contract_safe_changed", (f) => { f.chain.reorg = true; }],
    ["launch_contract_factory_changed", (f) => { f.chain.code.delete("0x4e59b44847b379578588920ca78fbf26c0b4956c"); }],
    ["launch_contract_shared_changed", (f) => { f.chain.code.set(f.addresses.directory, "0x6009"); }],
    ["launch_contract_shared_changed", (f) => { f.chain.code.set(f.addresses.capture, "0x6009"); }],
    ["launch_contract_shared_changed", (f) => { f.chain.postsDirectory = f.addresses.capture; }],
    ["launch_contract_fee_oracle_changed", (f) => { f.chain.code.set(f.addresses.implementation, "0x6009"); }],
    ["launch_contract_fee_oracle_changed", (f) => { f.chain.oracleImplementation = f.addresses.posts; }],
    ["launch_contract_sender_has_code", (f) => { f.chain.code.set(f.sender, "0xef0100"); }],
    ["launch_contract_sender_has_code", (f) => { f.chain.newer.set(f.sender, "0xef0100"); }],
    ["launch_contract_nonce_not_settled", (f) => { f.chain.nonce.pending = 5; }],
    ["launch_contract_nonce_not_settled", (f) => { f.chain.nonce.safe = 3; }],
    ["launch_contract_base_fee_ceiling", (f) => { f.chain.baseFee = 2_000_001n; }],
    ["launch_contract_gas_ceiling", (f) => { f.chain.estimate = 5_000_001n; }],
    ["launch_contract_data_fee_ceiling", (f) => { f.chain.quote = 1_000_000_001n; }],
    ["launch_contract_balance_above_cap", (f) => { f.chain.balance = 40_000_000_000_001n; }],
    ["launch_contract_balance_low", (f) => { f.chain.balance = 10_000_000_000_000n; }],
    // Enough for Learning alone, then one wei short of both steps.
    ["launch_contract_balance_low", (f) => { f.chain.balance = 15_000_000_000_000n; }],
    ["launch_contract_balance_low", (f) => { f.chain.balance = 20_001_999_999_999n; }],
    ["launch_contract_target_occupied", (f) => { f.chain.code.set(f.addresses.learning, "0x6009"); }],
    ["launch_contract_target_occupied", (f) => { f.chain.newer.set(f.addresses.learning, "0x6009"); }],
    ["launch_contract_simulated_runtime", (f) => { f.chain.simulated.learning = "0x6009"; }],
  ];
  for (const [code, change] of cases)
    await t.test(`${code}: ${change.toString().slice(5, 90)}`, async (t) => {
      const f = await setup(t), files = await f.files();
      const review = await prepared(f, files, "learning"), send = await reviewed(f, review);
      change(f);
      await assert.rejects(run(f, "prepare", files.learning), refused(code));
      await assert.rejects(run(f, "review", review), refused(code));
      await assert.rejects(run(f, "send", send), refused(code));
      assert.equal(f.signer.opens, 0);
      await nothingClaimed(f);
    });
});

test("a safe block that becomes too old during the reads is refused", async (t) => {
  const f = await setup(t), files = await f.files(), start = f.chain.now;
  // The first time check is fresh. Every later one is past the limit.
  let checks = 0;
  const clock = () => (checks++ ? start + 400_000 : start);
  await assert.rejects(run(f, "prepare", files.learning, { ...f.ports, clock }), refused("launch_contract_safe_stale"));
});

test("nothing can be sent without a review of that exact operation", async (t) => {
  const f = await setup(t), files = await f.files(), review = await prepared(f, files, "learning");
  // The operation digest alone is not an approval.
  await assert.rejects(
    run(f, "send", ["--approve", review[1]!, ...files.learning]), refused("launch_contract_review_not_found"),
  );
  await assert.rejects(run(f, "send", files.learning), refused("launch_contract_usage"));
  await assert.rejects(run(f, "send", review), refused("launch_contract_usage"));
  await assert.rejects(run(f, "review", files.learning), refused("launch_contract_usage"));
  await assert.rejects(run(f, "review", review.with(1, `0x${"1".repeat(64)}`)), refused("launch_contract_operation_not_found"));
  await assert.rejects(
    run(f, "review", ["--operation", review[1]!, ...files.dance]), refused("launch_contract_operation_not_found"),
  );

  const send = await reviewed(f, review);
  await assert.rejects(
    run(f, "send", ["--approve", send[1]!, ...files.dance]), refused("launch_contract_review_not_found"),
  );
  const path = join(f.stateDirectory, `review-learning-${send[1]!.slice(2)}.json`);
  const saved = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...saved, maximumWei: "1" }));
  await assert.rejects(run(f, "send", send), refused("launch_contract_review_changed"));
  await nothingClaimed(f);
});

test("prepare, review and verify only read, and never open the signer", async (t) => {
  const f = await setup(t), files = await f.files();
  const closed = { ...f.ports, openSigner: () => assert.fail("a read-only action opened the signer") };
  await run(f, "stock-command", files.learning.slice(2, 10), closed);
  const { operationDigest } = await run(f, "prepare", files.learning, closed);
  f.chain.methods.length = 0;
  await run(f, "review", ["--operation", operationDigest, ...files.learning], closed);
  for (const method of ["eth_getTransactionCount", "eth_getBalance", "eth_estimateGas", "eth_getCode"])
    assert.ok(f.chain.methods.includes(method), `the review must read the chain again: ${method}`);
  await nothingClaimed(f);

  await deployLearning(f, files);
  f.chain.methods.length = 0;
  await run(f, "verify", files.learning, closed);
  assert.equal(f.chain.methods.includes("eth_sendRawTransaction"), false);
  assert.equal(f.signer.calls, 1);
});

test("a review is refused once its operation has expired, changed or been overtaken by a claim", async (t) => {
  const f = await setup(t), files = await f.files(), first = await prepared(f, files, "learning");
  f.chain.now += 1_000;
  const second = await prepared(f, files, "learning");
  assert.notEqual(first[1], second[1]);
  f.chain.balance += 1n;
  await assert.rejects(run(f, "review", first), refused("launch_contract_changed_since_approval"));
  f.chain.balance -= 1n;
  // The first operation expires one second before the second.
  f.chain.now += 599_000;
  await assert.rejects(run(f, "review", first), refused("launch_contract_approval_expired"));
  assert.equal((await run(f, "send", await reviewed(f, second))).operationDigest, second[1]);
  await assert.rejects(run(f, "review", second), refused("launch_contract_already_claimed"));
  assert.equal(f.chain.sent.length, 1);
});

test("a review with a 30-day window sends 25 hours later, and still refuses a changed nonce", async (t) => {
  const f = await setup(t);
  f.terms.learning.approvalWindowSeconds = 2_592_000;
  const files = await f.files(), send = await approve(f, files, "learning");
  // The chain keeps producing blocks. Only the review is old.
  f.chain.now += 25 * 3_600_000;
  for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]++;
  await assert.rejects(run(f, "send", send), refused("launch_contract_changed_since_approval"));
  for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]--;
  assert.equal(f.chain.sent.length, 0);
  await run(f, "send", send);
  assert.equal(f.chain.sent.length, 1);

  const over = await setup(t);
  over.terms.learning.approvalWindowSeconds = 2_592_001;
  await assert.rejects(over.files().then((given) => run(over, "prepare", given.learning)));
});

test("only a current review and the pinned deployer key reach a signature", async (t) => {
  const f = await setup(t), files = await f.files(), send = await approve(f, files, "learning");
  f.chain.balance += 1n;
  await assert.rejects(run(f, "send", send), refused("launch_contract_changed_since_approval"));
  f.chain.balance -= 1n;
  for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]++;
  await assert.rejects(run(f, "send", send), refused("launch_contract_changed_since_approval"));
  for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]--;
  assert.equal(f.signer.opens, 0);

  const other = generatePrivateKey();
  const secrets: [string, () => Promise<string>][] = [
    ["launch_contract_signer_unavailable", async () => { throw new Error(`store refused ${f.privateKey}`); }],
    ["launch_contract_signer_key", async () => f.privateKey.slice(2)],
    ["launch_contract_signer_key", async () => `${f.privateKey}\n`],
    ["launch_contract_signer_key", async () => `0x${"1".padStart(64, "0")}`],
    ["launch_contract_signer_address", async () => other],
  ];
  for (const [code, secret] of secrets) {
    f.signer.secret = secret;
    await assert.rejects(run(f, "send", send), refused(code));
  }
  f.signer.secret = async () => f.privateKey;
  // State that changes while the key is read must not spend the claim.
  f.signer.secret = async () => { f.chain.balance += 1n; return f.privateKey; };
  await assert.rejects(run(f, "send", send), refused("launch_contract_changed_since_approval"));
  f.chain.balance -= 1n;
  f.chain.now += 600_000;
  await assert.rejects(run(f, "send", send), refused("launch_contract_approval_expired"));
  for (const text of await savedText(f))
    for (const key of [f.privateKey, other]) assert.equal(text.includes(key.slice(2)), false);
  await nothingClaimed(f);
});

test("the signer signs only the reviewed unsigned hash, once", async (t) => {
  const f = await setup(t), files = await f.files();
  const { operation } = await run(f, "prepare", files.learning), { transaction } = operation;
  const tx = {
    type: "eip1559" as const, chainId: 6343, nonce: transaction.nonce as number, to: transaction.to as Hex,
    data: transaction.data as Hex, value: 0n, gas: BigInt(transaction.gas), maxFeePerGas: BigInt(transaction.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(transaction.maxPriorityFeePerGas), accessList: [],
  };
  const signer = await f.openStore({
    key: f.inputs.signerKey, rpcUrl: f.terms.learning.rpcUrl, unsignedHash: operation.unsignedHash,
  });
  await assert.rejects(signer.signTransaction({ ...tx, nonce: tx.nonce + 1 }), refused("launch_contract_signer_request"));
  const raw = await signer.signTransaction(tx);
  assert.equal((await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })).toLowerCase(), f.sender);
  await assert.rejects(signer.signTransaction(tx), refused("launch_contract_signer_request"));
});

test("the signer opens the reviewed Infisical site and refuses any other form before a login", async (t) => {
  const f = await setup(t), infisicalUrl = "https://eu.infisical.com";
  Object.assign(f.inputs, { infisicalUrl });
  assert.equal((await run(f, "send", await approve(f, await f.files(), "learning"))).state, "sent");
  assert.deepEqual(f.signer.requests, [{ site: infisicalUrl, ...f.inputs.signerKey }]);

  const bad = ["http://eu.infisical.com", "https://user:pass@eu.infisical.com", "https://eu.infisical.com/",
    "https://eu.infisical.com/api", "https://eu.infisical.com?x=1", "https://eu.infisical.com#x", "HTTPS://eu.infisical.com",
    "eu.infisical.com", "", null, 1];
  const opens = f.signer.opens, rpc = () => assert.fail("no chain read is allowed");
  for (const [index, value] of bad.entries()) {
    await assert.rejects(f.openStore({
      key: f.inputs.signerKey, infisicalUrl: value as string, rpcUrl: f.terms.learning.rpcUrl, unsignedHash: f.inputs.genesisHash,
    }), refused("launch_contract_signer_site"));
    Object.assign(f.inputs, { infisicalUrl: value });
    const { learning } = await f.files(`bad-${index}`);
    await assert.rejects(run(f, "prepare", learning, { ...f.ports, rpc }), refused("launch_contract_signer_site"));
  }
  assert.equal(f.signer.opens, opens);
});

test("two sends started together broadcast once, also from two reviews", async (t) => {
  const f = await setup(t), review = await prepared(f, await f.files(), "learning");
  const one = await reviewed(f, review);
  f.chain.now += 1_000;
  const two = await reviewed(f, review);
  assert.notEqual(one[1], two[1]);
  const both = await Promise.allSettled([run(f, "send", one), run(f, "send", two)]);
  assert.deepEqual(both.map((row) => row.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(f.signer.calls, 1);
  assert.equal(f.chain.sent.length, 1);
});

test("a failed, changed or overtaken signature is held and never broadcast", async (t) => {
  const cases: [string, string, string | null, (f: LaunchFixture) => void][] = [
    ["signer failure", "signing_failed", null,
      (f) => { f.signer.before = () => { throw new Error(f.privateKey.slice(2)); }; }],
    ["changed field", "signed_transaction_refused", null,
      (f) => { f.signer.replace = (tx) => f.key.signTransaction({ ...tx, gas: tx.gas + 1n }); }],
    ["nonce used while signing", "state_changed_after_signing", "launch_contract_nonce_not_settled",
      (f) => { f.signer.before = () => { f.chain.nonce.pending++; }; }],
    ["approval expired while signing", "state_changed_after_signing", "launch_contract_approval_expired",
      (f) => { f.signer.before = () => { f.chain.now += 600_000; }; }],
    ["RPC outage after signing", "read_failed_after_signing", "launch_contract_rpc_unavailable",
      (f) => { f.signer.before = () => { f.chain.down = true; }; }],
    ["safe block too old after signing", "read_failed_after_signing", "launch_contract_safe_stale",
      (f) => { f.signer.before = () => { f.chain.safeAge = 401; }; }],
  ];
  for (const [name, reason, detail, change] of cases)
    await t.test(name, async (t) => {
      const f = await setup(t), files = await f.files(), send = await approve(f, files, "learning");
      change(f);
      const result = await run(f, "send", send);
      assert.deepEqual([result.state, result.reason, result.detail], ["not-sent", reason, detail]);
      assert.equal(f.chain.sent.length, 0);
      const saved = await savedText(f);
      assert.equal([JSON.stringify(result), ...saved].some((text) => text.includes(f.privateKey.slice(2))), false);
      assert.equal((await records(f)).includes("attempt-learning.json"), false);
      Object.assign(f.chain, { down: false, safeAge: 30 });
      await assert.rejects(run(f, "send", send), refused("launch_contract_already_claimed"));
      await assert.rejects(run(f, "prepare", files.learning), refused("launch_contract_already_claimed"));
      if (!result.transactionHash)
        return assert.rejects(run(f, "verify", files.learning), refused("launch_contract_hash_not_recorded"));
      const status = await run(f, "verify", files.learning);
      assert.deepEqual([status.state, status.held, status.dispatch, status.attempted], ["unknown", true, "not-sent", false]);
      assert.deepEqual(status.original, { knownToNode: false, nonceUsedAtSafe: false, targetHasCode: false });
    });
});

test("a lost broadcast reply is a final hold that follows the original hash and is never resent", async (t) => {
  const f = await setup(t), files = await f.files(), send = await approve(f, files, "learning");
  f.chain.loseReply = true;
  const result = await run(f, "send", send);
  assert.equal(result.state, "unknown");
  assert.equal(result.transactionHash, keccak256(f.chain.sent[0]!));
  assert.equal(JSON.stringify(result).includes("rpc.example"), false);
  f.chain.loseReply = false;
  await assert.rejects(run(f, "send", send), refused("launch_contract_already_claimed"));
  assert.equal(f.chain.sent.length, 1);
  const waiting = await run(f, "verify", files.learning);
  assert.deepEqual([waiting.state, waiting.held, waiting.attempted], ["unknown", true, true]);
  assert.equal(waiting.original.knownToNode, true);

  f.mine("learning");
  f.settle();
  const proven = await run(f, "verify", files.learning);
  assert.deepEqual([proven.state, proven.transactionHash], ["verified", result.transactionHash]);
  // The proof is shown, but it does not lift the hold.
  assert.equal(proven.held, true);
  assert.equal((await records(f)).includes("verified-learning.json"), false);
  await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_learning_not_verified"));
  assert.equal(f.chain.sent.length, 1);
});

test("a crash before the outcome was saved is also held", async (t) => {
  const f = await setup(t), files = await f.files();
  await run(f, "send", await approve(f, files, "learning"));
  await rm(join(f.stateDirectory, "dispatch-learning.json"));
  f.mine("learning");
  f.settle();
  const status = await run(f, "verify", files.learning);
  assert.deepEqual([status.state, status.held, status.dispatch, status.attempted], ["verified", true, "not-recorded", true]);
  await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_learning_not_verified"));
});

test("a wrong or reverted Learning contract keeps Dance blocked", async (t) => {
  await t.test("reverted", async (t) => {
    const f = await setup(t), files = await f.files();
    await run(f, "send", await approve(f, files, "learning"));
    f.mine("learning", 0);
    f.settle();
    assert.equal((await run(f, "verify", files.learning)).state, "reverted");
    await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_learning_not_verified"));
  });
  const cases: [string, (f: LaunchFixture) => void][] = [
    ["launch_contract_runtime", (f) => { f.chain.code.set(f.addresses.learning, "0x6009"); }],
    ["launch_contract_getter_communityId", (f) => { f.chain.getters.learning.communityId = f.hashes.posts; }],
    ["launch_contract_getter_isAdmitted", (f) => { f.chain.getters.learning.isAdmitted = true; }],
  ];
  for (const [code, change] of cases)
    await t.test(code, async (t) => {
      const f = await setup(t), files = await f.files();
      await deployLearning(f, files);
      const review = await prepared(f, files, "dance");
      change(f);
      // The saved proof is not enough. Dance repeats the Learning read, also in its review.
      await assert.rejects(run(f, "prepare", files.dance), refused(code));
      await assert.rejects(run(f, "review", review), refused(code));
      assert.equal(f.chain.sent.length, 1);
    });
  await t.test("another transaction or top-up after Learning", async (t) => {
    const f = await setup(t), files = await f.files();
    await deployLearning(f, files);
    for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]++;
    await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_nonce_not_next"));
    for (const tag of ["latest", "pending", "safe"] as const) f.chain.nonce[tag]--;
    // Learning cost 4000000000000 wei, so even one wei more than the rest is a top-up.
    for (const balance of [31_000_000_000_000n, 26_000_000_000_001n]) {
      f.chain.balance = balance;
      await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_unreviewed_funds"));
    }
    f.terms.dance.reviewedTopUpWei = "1";
    assert.equal((await run(f, "prepare", (await f.files("topped")).dance)).state, "prepared");
  });
});

test("Dance's fixed values are checked in the simulation, before it is sent", async (t) => {
  const f = await setup(t), files = await f.files();
  await deployLearning(f, files);
  f.chain.simulated.dance = f.danceRuntime(f.chain.safe, f.addresses.posts);
  await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_immutables"));
});

test("Dance read-back must match Learning, its own block and the closed admission", async (t) => {
  const cases: [string, (f: LaunchFixture) => void][] = [
    ["launch_contract_runtime", (f) => { f.chain.code.set(f.addresses.dance, "0x6009"); }],
    ["launch_contract_immutables", (f) => { f.chain.code.set(f.addresses.dance, f.danceRuntime(1n)); }],
    ["launch_contract_getter_learningRecords", (f) => { f.chain.getters.dance.learningRecords = f.addresses.posts; }],
    ["launch_contract_getter_deploymentBlock", (f) => { f.chain.getters.dance.deploymentBlock = 1n; }],
    ["launch_contract_getter_isAdmitted", (f) => { f.chain.getters.dance.isAdmitted = true; }],
    ["launch_contract_getter_isAdmitted", (f) => { f.chain.getters.learning.isAdmitted = true; }],
  ];
  for (const [code, change] of cases)
    await t.test(`${code}: ${change.toString().slice(5, 90)}`, async (t) => {
      const f = await setup(t), files = await f.files();
      await deployLearning(f, files);
      await run(f, "send", await approve(f, files, "dance"));
      f.mine("dance");
      f.settle();
      change(f);
      await assert.rejects(run(f, "verify", files.dance), refused(code));
      assert.equal((await records(f)).includes("launch-contracts-result.json"), false);
    });
});
