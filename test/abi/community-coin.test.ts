import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { object } from "../../packages/community/common.ts";
import { Chain, serverWallet } from "../../packages/community-coin/chain.ts";
import {
  MAIN_CHAIN_ID,
  MAIN_NETWORK_ALLOWED,
  TEST_CHAIN_ID,
  assertCoinNetworkAllowed,
  networks,
  resolveCoinNetwork,
  rewardsAbi,
  starterAbi,
} from "../../packages/community-coin/network.ts";

test("pinned community coin ABIs match compiled CoinStarter and DailyRewards artifacts", async () => {
  const starterArtifact = object(
    JSON.parse(
      await readFile(
        new URL("../../out/CoinStarter.sol/CoinStarter.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const rewardsArtifact = object(
    JSON.parse(
      await readFile(
        new URL("../../out/DailyRewards.sol/DailyRewards.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  assert.deepEqual(starterAbi, starterArtifact.abi);
  assert.deepEqual(rewardsAbi, rewardsArtifact.abi);
});

test("mainnet stays refused in code while testnet resolves pinned addresses", () => {
  assert.equal(MAIN_NETWORK_ALLOWED, false);
  assert.throws(() => resolveCoinNetwork("main"), /coin_mainnet_refused/);
  assert.throws(
    () => assertCoinNetworkAllowed("test", { chainId: MAIN_CHAIN_ID }),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () => assertCoinNetworkAllowed("test", { chainId: 1 }),
    /coin_mainnet_refused/,
  );
  const testAccount = privateKeyToAccount(`0x${"11".repeat(32)}`);
  assert.throws(() => new Chain(networks.main), /coin_mainnet_refused/);
  assert.throws(
    () => serverWallet(networks.main, testAccount),
    /coin_mainnet_refused/,
  );
  const testNet = resolveCoinNetwork("test");
  assert.equal(testNet.chainId, TEST_CHAIN_ID);
  assert.deepEqual(testNet.starters, [
    "0x85a24c57519ff931c7e3704d625b80db26ef2383",
  ]);
  assert.deepEqual(networks.main.starters, []);
});
