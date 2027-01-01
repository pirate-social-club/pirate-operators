import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex, PublicClient } from "viem";
import {
  DirectBalanceShortfallError,
  readVerifiedFundingBalances,
  verifyDirectPaidStepBalance,
} from "../deploy/linux/web2-direct-balance.ts";
import {
  selectedWeb2Network,
  WEB2_NETWORKS,
  web2NetworkByChainId,
} from "../deploy/linux/web2-network-profile.ts";
import { stoppedStatusPresentation } from "../apps/community-wizard/src/setup/setup-failure.ts";

const DIRECTORY = ("0x" + "1".repeat(40)) as Address;
const CONTROLLER = ("0x" + "2".repeat(40)) as Address;
const PUBLISHER = ("0x" + "3".repeat(40)) as Address;
const OTHER = ("0x" + "4".repeat(40)) as Address;
const COMMUNITY_ID = ("0x" + "a".repeat(64)) as Hex;
const SAFE_HASH = ("0x" + "b".repeat(64)) as Hex;
const REORG_HASH = ("0x" + "c".repeat(64)) as Hex;

interface RpcFixture {
  chainId?: number;
  safeNumber?: bigint;
  safeHash?: Hex;
  recheckHash?: Hex;
  safeTimestamp?: bigint;
  revision?: bigint;
  onchainController?: Address;
  onchainPublisher?: Address;
  safeWei?: bigint;
  latestWei?: bigint;
}

function fakeClient(cfg: RpcFixture = {}): PublicClient {
  const safeNumber = cfg.safeNumber ?? 100n;
  const safeHash = cfg.safeHash ?? SAFE_HASH;
  const recheckHash = cfg.recheckHash ?? safeHash;
  const safeTimestamp = cfg.safeTimestamp ?? 1_750_000_000n;
  return {
    getChainId: async () => cfg.chainId ?? WEB2_NETWORKS.testnet.chainId,
    getBlock: async (args?: { blockTag?: string; blockNumber?: bigint }) => {
      if (args?.blockTag === "safe") {
        return { number: safeNumber, hash: safeHash, timestamp: safeTimestamp };
      }
      if (args?.blockNumber === safeNumber) {
        return { number: safeNumber, hash: recheckHash, timestamp: safeTimestamp };
      }
      throw new Error("unexpected_block_query");
    },
    readContract: async () => ({
      registry: DIRECTORY,
      tldHash: COMMUNITY_ID,
      configurationRevision: cfg.revision ?? 1n,
      configuration: {
        controller: cfg.onchainController ?? CONTROLLER,
        publisher: cfg.onchainPublisher ?? PUBLISHER,
      },
    }),
    getBalance: async (args: { address: Address; blockNumber?: bigint; blockTag?: string }) => {
      if (args.blockNumber === safeNumber) return cfg.safeWei ?? 200_000_000_000_000n;
      if (args.blockTag === "latest") return cfg.latestWei ?? 200_000_000_000_000n;
      throw new Error("unexpected_balance_query");
    },
  } as unknown as PublicClient;
}

const baseInput = (client: PublicClient) => ({
  client,
  expectedChainId: WEB2_NETWORKS.testnet.chainId,
  directory: DIRECTORY,
  communityId: COMMUNITY_ID,
  controller: CONTROLLER,
  publisher: PUBLISHER,
  payer: PUBLISHER,
  role: "publisher" as const,
  minimumWei: 100_000_000_000_000n,
  maxSafeBlockAgeSeconds: 120,
  nowSeconds: () => 1_750_000_030,
});

test("network profile enables MegaETH testnet 6343 and refuses mainnet or unknown stages", () => {
  const net = selectedWeb2Network("testnet");
  assert.equal(net.chainId, 6343);
  assert.equal(net.faucetUrl, "https://testnet.megaeth.com");
  assert.equal(web2NetworkByChainId(6343).stage, "testnet");
  assert.throws(() => selectedWeb2Network("mainnet"), /central_network_disabled/);
  assert.throws(() => selectedWeb2Network("staging"), /central_network_disabled/);
  assert.throws(() => web2NetworkByChainId(1), /central_network_disabled/);
});

test("direct paid-step balance check passes on reconciled safe registration with sufficient min(safe, latest)", async () => {
  const res = await verifyDirectPaidStepBalance(
    baseInput(fakeClient({ safeWei: 150_000_000_000_000n, latestWei: 120_000_000_000_000n })),
  );
  assert.equal(res.chainId, 6343);
  assert.equal(res.payer, PUBLISHER);
  assert.equal(res.effectiveWei, 120_000_000_000_000n);
  assert.equal(res.safeBlockHash, SAFE_HASH);
});

test("direct paid-step balance check refuses shortfall using min(safe, latest) and surfaces verified payer details", async () => {
  await assert.rejects(
    verifyDirectPaidStepBalance(
      baseInput(fakeClient({ safeWei: 50_000_000_000_000n, latestWei: 500_000_000_000_000n })),
    ),
    (err: unknown) => {
      assert(err instanceof DirectBalanceShortfallError);
      assert.equal(err.code, "insufficient_publisher_balance");
      assert.deepEqual(err.shortfall, {
        payer: PUBLISHER,
        chainId: 6343,
        minimumWei: "100000000000000",
        balanceWei: "50000000000000",
      });
      return true;
    },
  );
  const shown = stoppedStatusPresentation({ code: "insufficient_publisher_balance" });
  assert.match(shown.detail ?? "", /posting wallet needs test ETH/);
});

test("direct paid-step balance check refuses unreconciled registration, wrong chain, stale safe block, reorg, and wrong payer", async () => {
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ revision: 0n }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ onchainPublisher: OTHER }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ onchainController: OTHER }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ chainId: 1 }))),
    /web2_balance_chain_mismatch/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ safeTimestamp: 1_749_999_000n }))),
    /web2_balance_safe_block_stale/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ recheckHash: REORG_HASH }))),
    /web2_balance_reorg_detected/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance({ ...baseInput(fakeClient()), payer: OTHER }),
    /web2_balance_payer_mismatch/,
  );
});

test("permanent-start verified funding balance reader takes min(safe, latest) and rejects reorg", async () => {
  const rows = await readVerifiedFundingBalances({
    rpcUrl: "https://rpc.example",
    accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100000000000000" }],
    client: fakeClient({ safeWei: 80_000_000_000_000n, latestWei: 200_000_000_000_000n }),
  });
  assert.equal(rows[0]!.balanceWei, "80000000000000");
  assert.equal(rows[0]!.funded, false);

  await assert.rejects(
    readVerifiedFundingBalances({
      rpcUrl: "https://rpc.example",
      accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100000000000000" }],
      client: fakeClient({ recheckHash: REORG_HASH }),
    }),
    /host_setup_funding_unreadable/,
  );
});
