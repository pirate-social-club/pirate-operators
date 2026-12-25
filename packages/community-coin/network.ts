// Pinned network configuration and contract interfaces for the community coin.
// Does not mutate process-wide Node networking defaults and does not read
// local Foundry build outputs at runtime.
import type { Address } from "viem";
import { CommunityError } from "../community/common.ts";
export { rewardsAbi, starterAbi } from "./abi.ts";

export type CoinNetworkName = "main" | "test";

export const TEST_CHAIN_ID = 6343 as const;
export const MAIN_CHAIN_ID = 4326 as const;

/** Mainnet stays unconditionally refused in code until explicit part 6 approval. */
export const MAIN_NETWORK_ALLOWED = false as const;

export interface Network {
  chainId: number;
  rpc: string;
  factory: Address;
  router: Address;
  quoter: Address;
  weth: Address;
  usdm: Address;
  /** Our own launch contracts, newest first; none on the main network yet.
   * A coin stays with the one that launched it, so older ones stay listed. If
   * `start` of a new one takes other values, first give each its own ABI: a
   * community that prepared a launch stays with the older one. */
  starters: readonly Address[];
}

const weth = "0x4200000000000000000000000000000000000006" as const;

export const networks: Readonly<Record<CoinNetworkName, Network>> = Object.freeze({
  main: Object.freeze({
    chainId: MAIN_CHAIN_ID,
    rpc: "https://mainnet.megaeth.com/rpc",
    factory: "0x68b34591f662508076927803c567Cc8006988a09",
    router: "0xE5BbEF8De2DB447a7432A47EBa58924d94eE470e",
    quoter: "0x1F1a8dC7E138C34b503Ca080962aC10B75384a27",
    weth,
    usdm: "0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7",
    starters: Object.freeze([]),
  }),
  test: Object.freeze({
    chainId: TEST_CHAIN_ID,
    rpc: "https://carrot.megaeth.com/rpc",
    factory: "0x53447989580f541bc138d29A0FcCf72AfbBE1355",
    router: "0x8268DC930BA98759E916DEd4c9F367A844814023",
    quoter: "0xfb230b93803F90238cB03f254452bA3a3b0Ec38d",
    weth,
    usdm: "0x15e9f2B0A747aC05c7446559306687085D161e5C",
    starters: Object.freeze(["0x85a24c57519ff931c7e3704d625b80db26ef2383"] as const),
  }),
});

export function parseCoinNetworkName(value: unknown): CoinNetworkName {
  if (value === "test" || value === "main") return value;
  throw new CommunityError("coin_network_invalid", 503);
}

/** Refuses MegaETH mainnet (chain 4326) unconditionally in code until part 6. */
export function assertCoinNetworkAllowed(
  name: CoinNetworkName,
  net: Pick<Network, "chainId">,
): void {
  if (name === "main" || net.chainId === MAIN_CHAIN_ID || !Number.isSafeInteger(net.chainId) || net.chainId <= 0) {
    throw new CommunityError("coin_mainnet_refused", 503);
  }
}

export function resolveCoinNetwork(name: CoinNetworkName): Network {
  const parsed = parseCoinNetworkName(name);
  const net = networks[parsed];
  assertCoinNetworkAllowed(parsed, net);
  return net;
}
