// Pinned OneAtATime contract interface and testnet address for community coin
// sending (contracts/coin/OneAtATime.sol). Verified against `out/` by
// test/abi/community-coin-send.test.ts. Mainnet stays refused until part 6.
import type { Address } from "viem";
import { CommunityError } from "../community/common.ts";
import {
  assertCoinNetworkAllowed,
  type CoinNetworkName,
} from "./network.ts";

export const ONE_AT_A_TIME_TESTNET_ADDRESS =
  "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830" as const;

export const ONE_AT_A_TIME_ADDRESSES: Readonly<
  Record<CoinNetworkName, Address | null>
> = Object.freeze({
  test: ONE_AT_A_TIME_TESTNET_ADDRESS,
  main: null,
});

export const oneAtATimeAbi = [
  {
    type: "function",
    name: "look",
    inputs: [
      { name: "account", type: "address", internalType: "address" },
      { name: "line", type: "bytes32", internalType: "bytes32" },
      { name: "what", type: "bytes32", internalType: "bytes32" },
    ],
    outputs: [
      { name: "last", type: "bytes32", internalType: "bytes32" },
      { name: "lastAt", type: "uint256", internalType: "uint256" },
      { name: "at", type: "uint256", internalType: "uint256" },
      { name: "number", type: "uint256", internalType: "uint256" },
      { name: "time", type: "uint256", internalType: "uint256" },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "take",
    inputs: [
      { name: "account", type: "address", internalType: "address" },
      { name: "line", type: "bytes32", internalType: "bytes32" },
      { name: "before", type: "bytes32", internalType: "bytes32" },
      { name: "what", type: "bytes32", internalType: "bytes32" },
      { name: "until", type: "uint256", internalType: "uint256" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "event",
    name: "Went",
    inputs: [
      {
        name: "account",
        type: "address",
        indexed: true,
        internalType: "address",
      },
      {
        name: "line",
        type: "bytes32",
        indexed: true,
        internalType: "bytes32",
      },
      {
        name: "what",
        type: "bytes32",
        indexed: true,
        internalType: "bytes32",
      },
      {
        name: "before",
        type: "bytes32",
        indexed: false,
        internalType: "bytes32",
      },
      {
        name: "until",
        type: "uint256",
        indexed: false,
        internalType: "uint256",
      },
    ],
    anonymous: false,
  },
  {
    type: "error",
    name: "NotNow",
    inputs: [],
  },
] as const;

export function resolveOneAtATimeAddress(
  network: CoinNetworkName,
  chainId: number,
  override?: Address,
): Address {
  assertCoinNetworkAllowed(network, { chainId });
  const address = override ?? ONE_AT_A_TIME_ADDRESSES[network];
  if (!address) throw new CommunityError("coin_mainnet_refused", 503);
  return address.toLowerCase() as Address;
}
