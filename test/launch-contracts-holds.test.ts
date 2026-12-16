// Refusals and holds around one send: an altered review, a wrong simulated block,
// a lost dispatch receipt, malformed RPC replies and late changes of state. Uses the
// same simulated chain as launch-contracts.test.ts, with generated unfunded keys.
import assert from "node:assert/strict";
import { chmod, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { launchContractsMain, launchExitCode } from "../harness/launch-contracts.ts";
import { hashJson } from "../packages/community/common.ts";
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
  return { f, files: await f.files() };
}
/** Prepares and reviews one step. */
async function approved(f: LaunchFixture, files: StepFiles, step: Step) {
  const { operationDigest } = await run(f, "prepare", files[step]);
  const review = ["--operation", operationDigest as string, ...files[step]];
  const { reviewDigest, review: shown } = await run(f, "review", review);
  return { review, shown: shown as Output, send: ["--approve", reviewDigest as string, ...files[step]] };
}
async function deployLearning(f: LaunchFixture, files: StepFiles) {
  assert.equal((await run(f, "send", (await approved(f, files, "learning")).send)).state, "sent");
  f.mine("learning");
  f.settle();
  assert.equal((await run(f, "verify", files.learning)).state, "verified");
}
async function unclaimed(f: LaunchFixture, step: Step, signatures = 0) {
  assert.equal(f.signer.calls, signatures);
  assert.equal(f.chain.sent.length, signatures);
  assert.equal((await readdir(f.stateDirectory)).includes(`claim-${step}.json`), false);
}

test("an altered review with a matching new digest never opens the signer", async (t) => {
  const { f, files } = await setup(t), { shown, send } = await approved(f, files, "learning");
  const cases: [string, (review: Output) => void][] = [
    ["step contract", (r) => { r.contract = "DanceVerdictsV2"; }],
    ["source commit", (r) => { r.sourceCommit = "b".repeat(40); }],
    ["unsigned hash", (r) => { r.unsignedHash = f.hashes.posts; }],
    ["sender", (r) => { r.from = f.addresses.posts; }],
    ["nonce", (r) => { r.nonce++; }],
    ["expected address", (r) => { r.expectedAddress = f.addresses.dance; }],
    ["constructor value", (r) => { r.constructorArguments.communityId = f.hashes.posts; }],
    ["gas limit", (r) => { r.terms.gas = "1"; }],
    ["maximum cost", (r) => { r.maximumWei = "1"; }],
    ["expiry", (r) => { r.expiresAtMs += 1; }],
    ["added field", (r) => { r.note = "approved"; }],
    ["added observed field", (r) => { r.observed.note = "approved"; }],
    ["missing observation", (r) => { delete r.observed; }],
    ["observed nonce", (r) => { r.observed.nonce++; }],
    ["observed balance", (r) => { r.observed.balanceWei = "30000000000001"; }],
    ["observed base fee above the limit", (r) => { r.observed.baseFeePerGasWei = "2000001"; }],
    ["observed gas above the limit", (r) => { r.observed.estimatedGas = "5000001"; }],
    ["observed data fee above the limit", (r) => { r.observed.dataFeeQuoteWei = "1000000001"; }],
    ["another hash for the same block", (r) => { r.observed.anchor.hash = f.hashes.posts; }],
    ["safe block too old at review", (r) => { r.observed.anchor.timestampS = "1"; }],
    ["reviewed before it was prepared", (r) => { r.reviewedAtMs -= 1; }],
    ["reviewed in the future", (r) => { r.reviewedAtMs += 1; }],
    ["review time is not a number", (r) => { r.reviewedAtMs = String(r.reviewedAtMs); }],
  ];
  const tampered = async (change: (review: Output) => void) => {
    const review = structuredClone(shown);
    change(review);
    const digest = hashJson(review);
    await createJSON(f.stateDirectory, `review-learning-${digest.slice(2)}`, review);
    return ["--approve", digest, ...files.learning];
  };
  for (const [name, change] of cases)
    await t.test(name, async () => {
      await assert.rejects(run(f, "send", await tampered(change)), refused("launch_contract_review_changed"));
      assert.equal(f.signer.opens, 0);
      await unclaimed(f, "learning");
    });
  await t.test("reviewed at the moment of expiry", async () => {
    const late = await tampered((r) => { r.reviewedAtMs = r.expiresAtMs; });
    f.chain.now += 600_000;
    await assert.rejects(run(f, "send", late), refused("launch_contract_review_changed"));
    f.chain.now -= 600_000;
    assert.equal(f.signer.opens, 0);
  });
  // The unchanged review still works, so the cases above failed for their own reason.
  assert.equal((await run(f, "send", send)).state, "sent");
});

test("Dance is refused when its simulated block is not the safe block", async (t) => {
  const { f, files } = await setup(t);
  await deployLearning(f, files);
  const { review, send } = await approved(f, files, "dance"), opened = f.signer.opens;
  for (const block of [f.chain.safe - 1n, f.chain.safe + 1n]) {
    f.chain.simulated.dance = f.danceRuntime(block);
    await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_simulated_block"));
    await assert.rejects(run(f, "review", review), refused("launch_contract_simulated_block"));
    await assert.rejects(run(f, "send", send), refused("launch_contract_simulated_block"));
  }
  assert.equal(f.signer.opens, opened);
  await unclaimed(f, "dance", 1);
});

test("a dispatch receipt that was not saved is held and exits with an error", async (t) => {
  const broken: [string, (f: LaunchFixture) => Promise<unknown>, string][] = [
    ["nothing could be written", (f) => chmod(f.stateDirectory, 0o755), "not-recorded"],
    // The file may exist although saving it failed. It must not count as a receipt.
    ["the save failed but left a file", (f) => createJSON(f.stateDirectory, "dispatch-learning", { state: "sent" }), "sent"],
  ];
  for (const [name, fail, dispatch] of broken)
    await t.test(name, async (t) => {
      const { f, files } = await setup(t), { send } = await approved(f, files, "learning");
      const rpc = () => ({
        async request(method: string, params: unknown[]) {
          const reply = await f.rpc.request(method, params);
          if (method === "eth_sendRawTransaction") await fail(f);
          return reply;
        },
      });
      const result = await run(f, "send", send, { ...f.ports, rpc });
      assert.deepEqual(
        [result.state, result.reason, result.recorded, result.held], ["unknown", "receipt_not_saved", false, true],
      );
      assert.equal(launchExitCode(result as never), 1);
      await chmod(f.stateDirectory, 0o700);

      f.mine("learning");
      f.settle();
      const status = await run(f, "verify", files.learning);
      assert.deepEqual([status.state, status.held, status.dispatch], ["verified", true, dispatch]);
      assert.equal(launchExitCode(status as never), 1);
      await assert.rejects(run(f, "prepare", files.dance), refused("launch_contract_learning_not_verified"));
      await assert.rejects(run(f, "send", send), refused("launch_contract_already_claimed"));
      assert.equal(f.chain.sent.length, 1);
    });
});

/** Replaces the reply of one method. */
const replying = (f: LaunchFixture, method: string, reply: unknown) => ({
  ...f.ports,
  rpc: () => ({
    request: async (name: string, params: unknown[]) => (name === method ? reply : f.rpc.request(name, params)),
  }),
});

test("a malformed RPC reply has the same fixed code in every action", async (t) => {
  const { f, files } = await setup(t), { review, send } = await approved(f, files, "learning");
  const before: [string, unknown][] = [
    ["eth_chainId", 6343], ["eth_getBlockByNumber", null], ["eth_getBlockByNumber", []], ["eth_getCode", null],
    ["eth_getStorageAt", null], ["eth_getTransactionCount", "4"], ["eth_getBalance", "0x"], ["eth_estimateGas", {}],
    ["eth_call", "0x01"], ["eth_call", undefined],
  ];
  for (const [method, reply] of before)
    for (const [action, args] of [["prepare", files.learning], ["review", review], ["send", send]] as const)
      await t.test(`${action}: ${method} ${JSON.stringify(reply)}`, async () => {
        await assert.rejects(run(f, action, args, replying(f, method, reply)), refused("launch_contract_rpc_reply"));
        assert.equal(f.signer.opens, 0);
        await unclaimed(f, "learning");
      });

  assert.equal((await run(f, "send", send)).state, "sent");
  // Without a receipt, a malformed lookup must not count as a transaction known to the node.
  for (const reply of [undefined, {}, "0x"])
    await t.test(`verify, pending: ${JSON.stringify(reply)}`, () => assert.rejects(
      run(f, "verify", files.learning, replying(f, "eth_getTransactionByHash", reply)), refused("launch_contract_rpc_reply"),
    ));
  f.mine("learning");
  f.settle();
  const after: [string, unknown][] = [
    ["eth_chainId", null], ["eth_getBlockByNumber", {}], ["eth_getTransactionReceipt", undefined],
    ["eth_getTransactionReceipt", {}], ["eth_getTransactionByHash", null], ["eth_getCode", "0x0"], ["eth_call", "0x01"],
  ];
  for (const [method, reply] of after)
    await t.test(`verify: ${method} ${JSON.stringify(reply)}`, () => assert.rejects(
      run(f, "verify", files.learning, replying(f, method, reply)), refused("launch_contract_rpc_reply"),
    ));
  assert.equal((await run(f, "verify", files.learning)).state, "verified");
});

const changeOracle = (f: LaunchFixture) => { f.chain.code.set(f.addresses.implementation, "0x6009"); };

test("a change while the key is opened stops before the claim is spent", async (t) => {
  const cases: [string, (f: LaunchFixture) => void][] = [
    ["launch_contract_fee_oracle_changed", changeOracle],
    ["launch_contract_approval_expired", (f) => { f.chain.now += 600_000; }],
  ];
  for (const [code, change] of cases)
    await t.test(code, async (t) => {
      const { f, files } = await setup(t), { send } = await approved(f, files, "learning");
      f.signer.secret = async () => {
        change(f);
        return f.privateKey;
      };
      await assert.rejects(run(f, "send", send), refused(code));
      assert.equal(f.signer.opens, 1);
      await unclaimed(f, "learning");
    });
});

test("any change or malformed read after signing is a final hold, even one extra wei", async (t) => {
  const cases: [string, string, (f: LaunchFixture) => void][] = [
    ["state_changed_after_signing", "launch_contract_changed_since_approval", (f) => { f.chain.balance += 1n; }],
    ["state_changed_after_signing", "launch_contract_fee_oracle_changed", changeOracle],
    ["read_failed_after_signing", "launch_contract_rpc_reply", (f) => { f.chain.genesisHash = "0x" as never; }],
  ];
  for (const [reason, detail, change] of cases)
    await t.test(detail, async (t) => {
      const { f, files } = await setup(t), { send } = await approved(f, files, "learning");
      f.signer.before = () => change(f);
      const result = await run(f, "send", send);
      assert.deepEqual([result.state, result.reason, result.detail, result.held], ["not-sent", reason, detail, true]);
      assert.equal(launchExitCode(result as never), 1);
      assert.equal(f.chain.sent.length, 0);
      const receipt = JSON.parse(await readFile(join(f.stateDirectory, "dispatch-learning.json"), "utf8"));
      assert.deepEqual([receipt.state, receipt.reason, receipt.detail], ["not-sent", reason, detail]);
      await assert.rejects(run(f, "send", send), refused("launch_contract_already_claimed"));
    });
});
