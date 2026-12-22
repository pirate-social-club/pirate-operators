import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import {
  createPublicClient,
  decodeEventLog,
  http,
  encodeFunctionData,
  encodeAbiParameters,
  parseAbiParameters,
  parseAbi,
  keccak256,
  type Hex,
} from "viem";
import { compile } from "../harness/compile.ts";
import { guardedRewardCall } from "../packages/rewards/guard-call.ts";
import {
  payOnceAbi,
  payOnceId,
  paymentGuardNonce,
} from "../packages/rewards/guard-chain.ts";
import { PAY_ONCE } from "../packages/rewards/pay-once.ts";

// ERC-7821 mode for a list of calls in one transaction.
const EXECUTE_MODE =
  "0x0100000000000000000000000000000000000000000000000000000000000000";

const abi = parseAbi([
  "function execute(bytes32,bytes)",
  "function supportsExecutionMode(bytes32) view returns(bool)",
  "function mint(address,uint256)",
  "function approve(address,uint256) returns(bool)",
  "function allowance(address,address) view returns(uint256)",
  "function balanceOf(address) view returns(uint256)",
  "function blockRecipient(address,bool)",
]);
const sender = "0x1000000000000000000000000000000000000001",
  deployer = "0x1000000000000000000000000000000000000002",
  recipient = "0x1000000000000000000000000000000000000003",
  program = `0x${"ab".repeat(32)}`;
const nonce = (id: string) => paymentGuardNonce(program, sender, id);

const pin = {
  address: "0x1000000000000000000000000000000000000005",
  runtimeHash: `0x${"11".repeat(32)}`,
} as const;

test("payment calls agree with independent ABI encoding, never target the sender, and refuse old or impossible payments", () => {
  const token = "0x1000000000000000000000000000000000000004",
    guardNonce = nonce("payment_001");
  const payment = {
    sender,
    recipient,
    token,
    amountAtomic: "180000",
    guardNonce,
  };
  const id = `0x${BigInt(guardNonce).toString(16).padStart(64, "0")}` as Hex;
  const pay = guardedRewardCall(payment, "pay", pin),
    cancel = guardedRewardCall(payment, "cancel", pin);
  assert.deepEqual(pay, [
    {
      address: token,
      data: encodeFunctionData({
        abi,
        functionName: "approve",
        args: [pin.address, 180000n],
      }),
    },
    {
      address: pin.address,
      data: encodeFunctionData({
        abi: payOnceAbi,
        functionName: "pay",
        args: [id, token, recipient, 180000n],
      }),
    },
  ]);
  assert.deepEqual(cancel, [
    {
      address: pin.address,
      data: encodeFunctionData({
        abi: payOnceAbi,
        functionName: "cancel",
        args: [id],
      }),
    },
  ]);
  // The wallet probe used these selectors.
  assert.equal(pay[1].data.slice(0, 10), "0x76bbf425");
  assert.equal(cancel[0].data.slice(0, 10), "0xc4d252f5");
  assert.ok([...pay, ...cancel].every((call) => call.address !== sender));

  assert.equal(BigInt(guardNonce) >> 240n, 0x5053n);
  assert.equal(nonce("payment_001"), guardNonce);
  assert.notEqual(nonce("payment_002"), guardNonce);
  assert.notEqual(
    paymentGuardNonce(`0x${"cd".repeat(32)}`, sender, "payment_001"),
    guardNonce,
  );
  assert.notEqual(
    paymentGuardNonce(program, sender, "payment_001", pin.address),
    paymentGuardNonce(program, sender, "payment_001", token),
  );
  const old = (((0x5052n << 176n) | 17n) << 64n).toString();
  for (const action of ["pay", "cancel"] as const) {
    assert.throws(
      () => guardedRewardCall({ ...payment, guardNonce: old }, action, pin),
      /prepared before the wallet changed/,
    );
    for (const bad of ["0", "1", "", "0x5053", (1n << 256n).toString()])
      assert.throws(
        () => guardedRewardCall({ ...payment, guardNonce: bad }, action, pin),
        /invalid_reward_guard_namespace/,
      );
    for (const missing of [
      { ...pin, address: `0x${"00".repeat(20)}` },
      { ...pin, runtimeHash: `0x${"00".repeat(32)}` },
    ])
      assert.throws(
        () => guardedRewardCall(payment, action, missing),
        /not available in this release/,
      );
  }
  for (const changed of [
    { amountAtomic: "0" },
    { amountAtomic: (2n ** 256n - 1n).toString() },
    { recipient: sender },
    { recipient: token },
    { recipient: pin.address },
    { token: sender },
    { token: pin.address },
  ])
    assert.throws(
      () => guardedRewardCall({ ...payment, ...changed }, "pay", pin),
      /invalid_reward_guard_payment/,
    );
});

// This fails until both constants in pay-once.ts are filled. Do not release before it passes.
test("the pinned PayOnce code is the code that this source compiles to", () => {
  const { runtime } = compile().PayOnce;
  assert.ok(runtime);
  assert.equal(PAY_ONCE.runtimeHash, keccak256(runtime));
  assert.notEqual(BigInt(PAY_ONCE.address), 0n);
});

test(
  "captured deployed MOSS account bytecode runs both calls or neither: retries pay once, cancellation wins safely, and a failed payment keeps no record or allowance",
  { timeout: 60000 },
  async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL("./fixtures/moss-6343-guard/runtime.json", import.meta.url),
        "utf8",
      ),
    );
    assert.equal(
      keccak256(fixture.proxyCode),
      "0xa9e8dc499fc1935a3e282246159972f7a6913d6dfbb7f47ea03dfd7e1ea227f5",
    );
    assert.equal(
      keccak256(fixture.implementationCode),
      "0x4719607f0c71dddc599099914a4cc35be615f364926438caf3b634a3e7e17895",
    );
    // Entirely offline. No fork URL, credential, funded key, or external transport is accepted.
    const url = "http://127.0.0.1:19867";
    const child = spawn(
      "anvil",
      [
        "--host",
        "127.0.0.1",
        "--port",
        "19867",
        "--chain-id",
        "31337",
        "--hardfork",
        "osaka",
        "--silent",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (v) => (stderr += String(v)));
    const client = createPublicClient({
      transport: http(url, { retryCount: 0, timeout: 1000 }),
    });
    async function rpc(method: string, params: unknown[]) {
      const result = (await (
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json()) as { result?: unknown; error?: unknown };
      if (result.error) throw Error(JSON.stringify(result.error));
      return result.result;
    }
    async function send(from: Hex, to: Hex | undefined, data: Hex) {
      const hash = (await rpc("eth_sendTransaction", [
        { from, to, data, gas: "0x989680" },
      ])) as Hex;
      return client.waitForTransactionReceipt({ hash });
    }
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) throw Error(stderr);
        try {
          assert.equal(await client.getChainId(), 31337);
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      assert.ok(ready, "local anvil unavailable");
      for (const [address, code] of [
        [fixture.proxy, fixture.proxyCode],
        [fixture.implementation, fixture.implementationCode],
        [sender, `0xef0100${fixture.proxy.slice(2)}`],
      ])
        await rpc("anvil_setCode", [address, code]);
      for (const address of [sender, deployer]) {
        await rpc("anvil_impersonateAccount", [address]);
        await rpc("anvil_setBalance", [address, "0x56bc75e2d63100000"]);
      }
      const artifacts = compile();
      const deployed = await send(
          deployer,
          undefined,
          artifacts.TestPaymentToken.bytecode,
        ),
        token = deployed.contractAddress!.toLowerCase() as Hex;
      assert.equal(deployed.status, "success");
      const contract = await send(
          deployer,
          undefined,
          artifacts.PayOnce.bytecode,
        ),
        payOnce = contract.contractAddress!.toLowerCase() as Hex;
      assert.equal(contract.status, "success");
      const code = await client.getCode({ address: payOnce });
      assert.equal(code, artifacts.PayOnce.runtime);
      const local = { address: payOnce, runtimeHash: keccak256(code!) };
      const data = (
        functionName: "mint" | "blockRecipient",
        args: readonly [Hex, bigint] | readonly [Hex, boolean],
      ) => encodeFunctionData({ abi, functionName, args: args as never });
      assert.equal(
        (await send(deployer, token, data("mint", [sender, 10000000n]))).status,
        "success",
      );
      assert.equal(
        await client.readContract({
          address: sender,
          abi,
          functionName: "supportsExecutionMode",
          args: [EXECUTE_MODE],
        }),
        true,
      );
      const make = (id: string) => ({
        sender,
        recipient,
        token,
        amountAtomic: "180000",
        guardNonce: nonce(id),
      });
      const run = (id: string, action: "pay" | "cancel") => {
        // How the wallet turns its list into one transaction is only simulated here.
        const calls = guardedRewardCall(make(id), action, local).map(
          (call) => [call.address, 0n, call.data] as const,
        );
        return send(
          sender,
          sender,
          encodeFunctionData({
            abi,
            functionName: "execute",
            args: [
              EXECUTE_MODE,
              encodeAbiParameters(
                parseAbiParameters("(address,uint256,bytes)[]"),
                [calls],
              ),
            ],
          }),
        );
      };
      const allowance = () =>
        client.readContract({
          address: token,
          abi,
          functionName: "allowance",
          args: [sender, payOnce],
        });
      const balance = () =>
        client.readContract({
          address: token,
          abi,
          functionName: "balanceOf",
          args: [recipient],
        });
      const record = (id: string) =>
        client.readContract({
          address: payOnce,
          abi: payOnceAbi,
          functionName: "records",
          args: [sender, payOnceId(nonce(id))],
        });
      const paidReceipt = await run("payment_001", "pay");
      assert.equal(paidReceipt.status, "success");
      const paidLog = paidReceipt.logs.find(
        (log) => log.address.toLowerCase() === payOnce,
      )!;
      const paid = decodeEventLog({
        abi: payOnceAbi,
        eventName: "Paid",
        data: paidLog.data,
        topics: paidLog.topics,
      }).args;
      // The payer is the account itself, not a relay or the account's proxy.
      assert.equal(paid.payer.toLowerCase(), sender);
      assert.equal(paid.id, payOnceId(nonce("payment_001")));
      assert.equal(paid.recipient.toLowerCase(), recipient);
      assert.equal(paid.token.toLowerCase(), token);
      assert.equal(paid.amount, 180000n);
      const tokenLogs = paidReceipt.logs.filter(
        (log) => log.address.toLowerCase() === token,
      );
      assert.ok(paidLog.logIndex! < tokenLogs.at(-1)!.logIndex!);
      const firstRecord = (paidReceipt.blockNumber << 8n) | 1n;
      assert.equal(await record("payment_001"), firstRecord);
      assert.equal(await allowance(), 0n);
      assert.equal((await run("payment_001", "pay")).status, "reverted");
      assert.equal((await run("payment_001", "cancel")).status, "reverted");
      assert.equal(await balance(), 180000n);
      assert.equal(await record("payment_001"), firstRecord);
      // The refused retry approved again. That approval was undone with it.
      assert.equal(await allowance(), 0n);

      const cancelled = await run("payment_002", "cancel");
      assert.equal(cancelled.status, "success");
      assert.equal(
        await record("payment_002"),
        (cancelled.blockNumber << 8n) | 2n,
      );
      assert.equal((await run("payment_002", "pay")).status, "reverted");
      assert.equal(await balance(), 180000n);

      await send(deployer, token, data("blockRecipient", [recipient, true]));
      assert.equal((await run("payment_003", "pay")).status, "reverted");
      assert.equal(await record("payment_003"), 0n);
      assert.equal(await allowance(), 0n);
      await send(deployer, token, data("blockRecipient", [recipient, false]));
      assert.equal((await run("payment_003", "pay")).status, "success");
      assert.equal(await balance(), 360000n);

      // Another account using the same ID leaves this account's record alone.
      const elsewhere = await send(
        deployer,
        payOnce,
        encodeFunctionData({
          abi: payOnceAbi,
          functionName: "cancel",
          args: [payOnceId(nonce("payment_004"))],
        }),
      );
      assert.equal(elsewhere.status, "success");
      assert.equal(await record("payment_004"), 0n);
      assert.equal((await run("payment_004", "pay")).status, "success");
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
    }
  },
);
