import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, type Hex } from "viem";
import { roundReader } from "../packages/rewards/quicknet.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

// RPC transcript fixture. No transport leaves the process.
const round = "34932144";
const height = "0x2422540";
const hash = "0x" + "12".repeat(32);
const code = "0x60006000";
const pin = keccak256(code);
const other = "0x" + "34".repeat(32);
const address = "0x4e1673dcaa38136b5032f27ef93423162af977cc";
const network = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
// Synthetic transport boundary only. No assertion about the deployed ABI.
const signature = ("0x" + "a1".repeat(48)) as Hex;
const chainOutput = ("0x" + "42".repeat(32)) as Hex;
const calldata = "0xfeedface";
const success = "0xfedc";
const denied = "0xdead";
const codec = {
  encode(n: bigint, proof: Hex): Hex {
    assert.equal(n, 34932144n);
    assert.equal(proof, signature);
    return calldata;
  },
  decode(data: Hex) {
    if (data !== success && data !== denied) throw Error("reward_fixture_bad_data");
    return { verified: data === success, chainOutput };
  },
};
const profile = {
  ...rewardTestProfile,
  mode: "quicknet-6343" as const,
  ticketWallet: "",
  quicknet: {
    numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 50000,
    verifierCodeHash: pin,
  },
};

function transcript(fault = "") {
  let calls = 0, numbered = 0, relay = 0;
  let advanced = false;
  const rpc: typeof fetch = async (url, init) => {
    assert.equal(new URL(url instanceof Request ? url.url : String(url)).origin, profile.rpcUrl);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "manual");
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    switch (method) {
      case "eth_chainId":
        result = fault === "chain" ? "0x2105" : "0x18c7";
        break;
      case "eth_getBlockByNumber": {
        const safe = params[0] === "safe";
        if (!safe) {
          assert.equal(params[0], height);
          numbered++;
        }
        const newer = safe && advanced;
        result = {
          number: newer || (!safe && fault === "number") ? "0x2422541" : height,
          hash: newer || (!safe && (fault === "fork" ||
            (fault === "after" && numbered === 2))) ? other : hash,
          timestamp: fault === "early" ? "0x6b253233" : "0x6b253234",
          transactions: [],
        };
        break;
      }
      case "eth_getCode":
        assert.deepEqual(params, [address, height]);
        result = fault === "code" ? "0x1234" : code;
        break;
      case "eth_call":
        calls++;
        assert.deepEqual(params, [{ to: address, data: calldata }, height]);
        result = fault === "malformed" ? "0x01" : fault === "false" ? denied : success;
        break;
      default:
        assert.fail("unexpected RPC method " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const read = roundReader(profile, async (chain, requested) => {
    relay++;
    assert.equal(chain, network);
    assert.equal(requested, round);
    return fault === "short" ? "0x11" as const : signature;
  }, codec, rpc);
  return {
    read,
    advance: () => { advanced = true; },
    stats: () => ({ calls, numbered, relay }),
  };
}

test("6343 verifies the exact round at safe and replays the original numbered call", async () => {
  const f = transcript();
  const receipt = await f.read(round);
  assert.deepEqual(receipt, {
    chainId: 6343, round, signature, blockNumber: "37889344", blockHash: hash,
    timestampMs: 1797599796000, verifierCodeHash: pin, verified: true, chainOutput,
    witness: { verifier: address, quicknetHash: network, calldata, returnData: success },
  });
  f.advance();
  assert.deepEqual(await f.read(round, receipt), receipt);
  assert.deepEqual(f.stats(), { calls: 2, numbered: 4, relay: 1 });
  for (const bad of [
    { witness: { verifier: address, quicknetHash: network, calldata, returnData: denied } },
    { chainId: 84532 }, { round: "34932145" }, { blockNumber: "37889346" },
    { blockHash: other }, { chainOutput: other }, { verified: false },
    { verifierCodeHash: other }, { timestampMs: receipt.timestampMs + 1000 },
  ]) await assert.rejects(f.read(round, { ...receipt, ...bad }));
  assert.equal(f.stats().relay, 1);
});

test("invalid or unconfirmed evidence cannot become a draw", async () => {
  for (const fault of [
    "chain", "number", "fork", "after", "early", "code", "short", "malformed", "false",
  ]) {
    const f = transcript(fault);
    await assert.rejects(f.read(round), /reward_/, fault);
    assert.equal(f.stats().calls, ["after", "malformed", "false"].includes(fault) ? 1 : 0);
  }
  for (const bad of ["0", "034932144", "-1", "1e6", "18446744073709551616"]) {
    const f = transcript();
    await assert.rejects(f.read(bad));
    assert.equal(f.stats().relay, 0);
  }
});

test("reader rejects non-HTTPS and credential-bearing RPC URLs before transport", () => {
  for (const rpcUrl of ["http://invalid.example", "https://role@invalid.example"]) {
    assert.throws(() => roundReader({ ...profile, rpcUrl }, async () => signature, codec));
  }
});
