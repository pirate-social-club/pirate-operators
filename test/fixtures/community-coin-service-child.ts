// Standalone host coin-service child process for two-process concurrency and
// backup-return proofs in test/community-coin-proofs.test.ts.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Address, Hex, WalletClient } from "viem";
import { createCoinProgramAdapter } from "../../deploy/linux/community-coin-program-adapter.ts";
import { createCommunityCoinService } from "../../deploy/linux/community-coin-service.ts";
import { listenCommunityCoin } from "../../deploy/linux/community-coin-socket.ts";
import {
  ensureCoinStorage,
  openExistingCoinStorage,
} from "../../deploy/linux/community-coin-storage.ts";
import type { Chain, MayPay } from "../../packages/community-coin/chain.ts";
import { EPOCH } from "../../packages/community-coin/days.ts";
import type { Send } from "../../packages/community-coin/ledger.ts";
import {
  networks,
  TEST_CHAIN_ID,
} from "../../packages/community-coin/network.ts";

export interface CoinChildConfig {
  wizard: string;
  readbackKeyFile: string;
  communityId: Hex;
  owner: Address;
  coinAddress: Address;
  rewardsAddress: Address;
  chainRpcUrl: string;
  clockSeconds: number;
  launchCoins?: number;
}

export function encodeRpcJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    typeof v === "bigint" ? { __bigint: v.toString() } : v,
  );
}

export function decodeRpcJson<T = unknown>(text: string): T {
  return JSON.parse(text, (_k, v) =>
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    "__bigint" in v &&
    Object.keys(v).length === 1 &&
    typeof (v as { __bigint?: unknown }).__bigint === "string"
      ? BigInt((v as { __bigint: string }).__bigint)
      : v,
  ) as T;
}

function createHttpPretendChain(rpcUrl: string): Chain {
  const call = async <T>(method: string, args: unknown[] = []): Promise<T> => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeRpcJson({ method, args }),
    });
    const payload = decodeRpcJson<{ ok: boolean; result?: T; error?: string }>(
      await res.text(),
    );
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error ?? `rpc_http_${res.status}`);
    }
    return payload.result as T;
  };

  const chain = {
    net: networks.test,
    read: {
      getBalance: (arg: { address: Address }) =>
        call<bigint>("read.getBalance", [arg]),
      getGasPrice: () => call<bigint>("read.getGasPrice"),
      readContract: (arg: { address: Address; functionName: string }) =>
        call<unknown>("read.readContract", [arg]),
      getContractEvents: (arg: {
        address: Address;
        args?: { from?: Address; to?: Address };
        fromBlock?: bigint;
      }) => call<unknown[]>("read.getContractEvents", [arg]),
    },
    block: () => call<bigint>("block"),
    nextBlock: () => call<void>("nextBlock"),
    time: () => call<number>("time"),
    held: (token: Address, of: Address) => call<bigint>("held", [token, of]),
    worth: (coin: Address, coins: number) =>
      call<number>("worth", [coin, coins]),
    ethWorth: (amount: bigint) => call<number>("ethWorth", [amount]),
    funds: (payer: Address, dollars: number) =>
      call<unknown>("funds", [payer, dollars]),
    estimate: (dollars: number) => call<number>("estimate", [dollars]),
    launch: (s: unknown) => call<unknown>("launch", [s]),
    launched: (owner: Address, community: Hex) =>
      call<unknown>("launched", [owner, community]),
    addMore: (payer: Address, l: unknown, dollars: number) =>
      call<unknown>("addMore", [payer, l, dollars]),
    swap: (_member: Address, coin: Address, coins: number, leastDollars: number) => [
      { to: coin, data: "0xaaaa" as Hex, value: `${coins} ${leastDollars}` },
    ],
    dailyCeiling: () => call<bigint>("dailyCeiling"),
    leftToday: () => call<number>("leftToday"),
    look: (rewards: Address, of: Address, ids: readonly Hex[], blockNumber?: bigint) =>
      call<{ there: number; was: ({ to: Address; coins: number } | null)[] }>(
        "look",
        [rewards, of, ids, blockNumber],
      ),
    paid: (rewards: Address, id: Hex, blockNumber?: bigint) =>
      call<{ to: Address; coins: number } | null>("paid", [
        rewards,
        id,
        blockNumber,
      ]),
    deliver: async (
      server: WalletClient,
      rewards: Address,
      send: Send,
      mayPay: MayPay = () => {},
    ) => {
      if (await call("paid", [rewards, send.id])) return;
      await mayPay();
      await server.signTypedData({
        account: server.account!,
        domain: {
          name: "DailyRewards",
          version: "1",
          chainId: TEST_CHAIN_ID,
          verifyingContract: rewards,
        },
        types: {
          Send: [
            { name: "id", type: "bytes32" },
            { name: "to", type: "address" },
            { name: "amount", type: "uint256" },
          ],
        },
        primaryType: "Send",
        message: {
          id: send.id,
          to: send.to,
          amount: BigInt(send.coins) * 10n ** 18n,
        },
      });
      await mayPay();
      await call<void>("deliver", [rewards, send]);
    },
    collect: async (
      _server: WalletClient,
      launched: unknown,
      mayPay: MayPay = () => {},
    ) => {
      await mayPay();
      return call<boolean>("collect", [launched]);
    },
  };

  return chain as unknown as Chain;
}

async function main() {
  const raw = process.argv[2];
  if (!raw) throw new Error("missing_child_config");
  const config = JSON.parse(raw) as CoinChildConfig;
  const chain = createHttpPretendChain(config.chainRpcUrl);

  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: config.communityId,
    clock: () => config.clockSeconds,
    resolveOwner: () => config.owner,
    getExistingStorage: () =>
      openExistingCoinStorage({
        wizardDirectory: config.wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: config.communityId,
      }),
    ensureStorage: () =>
      ensureCoinStorage({
        wizardDirectory: config.wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: config.communityId,
      }),
    openProgram: (storage, hooks) =>
      createCoinProgramAdapter(storage, {
        chain,
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
      }),
  });

  await service.warmup();
  const listener = await listenCommunityCoin(
    config.readbackKeyFile,
    service.dispatch,
  );

  if (config.launchCoins !== undefined) {
    const wish = {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    };
    const kept = await service.owner.keep({ draft: wish });
    const prepared = await service.owner.prepareLaunch({
      wish: { ...wish, picture: kept.draft.picture },
    });
    const res = await fetch(config.chainRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeRpcJson({
        method: "__setLaunched",
        args: [
          {
            signer: kept.signerAddress,
            coins: config.launchCoins,
            launched: {
              starter: prepared.starter,
              attempt: prepared.attempt,
              coin: config.coinAddress,
              rewards: config.rewardsAddress,
              name: wish.name,
              symbol: wish.symbol,
              at: EPOCH,
            },
          },
        ],
      }),
    });
    if (!res.ok) throw new Error("set_launched_failed");
    const confirmed = await service.owner.confirmLaunch();
    if (!confirmed.live) throw new Error("launch_not_confirmed");
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    service.beginShutdown();
    try {
      await listener.close();
    } finally {
      await service.close();
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  process.stdout.write(
    JSON.stringify({
      ready: true,
      pid: process.pid,
      socketPath: listener.socketPath,
    }) + "\n",
  );
}

const isEntry =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;
if (isEntry) {
  main().catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  });
}
