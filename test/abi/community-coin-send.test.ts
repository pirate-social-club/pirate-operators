import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";
import { zeroHash, type Address } from "viem";
import { object } from "../../packages/community/common.ts";
import {
  MAIN_CHAIN_ID,
  TEST_CHAIN_ID,
} from "../../packages/community-coin/network.ts";
import {
  ONE_AT_A_TIME_TAG_BYTES32,
  coinSendLine,
  coinSendWhat,
  createViemCoinSendChain,
} from "../../packages/community-coin/send.ts";
import {
  ONE_AT_A_TIME_ADDRESSES,
  ONE_AT_A_TIME_TESTNET_ADDRESS,
  oneAtATimeAbi,
  resolveOneAtATimeAddress,
} from "../../packages/community-coin/send-abi.ts";

const execFileAsync = promisify(execFile);

test("pinned OneAtATime ABI matches compiled OneAtATime artifact", async () => {
  const artifact = object(
    JSON.parse(
      await readFile(
        new URL("../../out/OneAtATime.sol/OneAtATime.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  assert.deepEqual(oneAtATimeAbi, artifact.abi);
  assert.equal(
    ONE_AT_A_TIME_TAG_BYTES32,
    "0x4f6e6541744154696d652e763100000000000000000000000000000000000000",
  );
});

test("OneAtATime contract resolution and send helpers refuse mainnet unconditionally", () => {
  assert.equal(ONE_AT_A_TIME_ADDRESSES.main, null);
  assert.equal(
    resolveOneAtATimeAddress("test", TEST_CHAIN_ID),
    ONE_AT_A_TIME_TESTNET_ADDRESS,
  );
  assert.throws(
    () => resolveOneAtATimeAddress("main", MAIN_CHAIN_ID),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () => resolveOneAtATimeAddress("test", MAIN_CHAIN_ID),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () => resolveOneAtATimeAddress("test", 1),
    /coin_mainnet_refused/,
  );
  const addr = "0x00000000000000000000000000000000000000aa" as Address;
  assert.throws(
    () =>
      coinSendWhat({
        chainId: MAIN_CHAIN_ID,
        contract: ONE_AT_A_TIME_TESTNET_ADDRESS,
        account: addr,
        line: coinSendLine("harbor"),
        before: zeroHash,
        until: 1_800_000_120,
        nonce: "0x112233445566",
        calls: [],
      }),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () => createViemCoinSendChain({} as never, MAIN_CHAIN_ID),
    /coin_mainnet_refused/,
  );
});

test("OneAtATime Solidity suite passes offline", { timeout: 30_000 }, async () => {
  const { stdout } = await execFileAsync(
    "forge",
    [
      "test",
      "--offline",
      "--match-path",
      "test/solidity/coin/OneAtATime.t.sol",
    ],
    {
      cwd: new URL("../..", import.meta.url),
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  assert.match(stdout, /Suite result: ok\./);
});
