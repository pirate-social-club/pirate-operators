// Synthetic activation batch for the checks before and after the fourth approval.
// Calls are encoded with the product ABI and Dance command builder.
import { encodeFunctionData, zeroAddress, type Address, type Hex } from "viem";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { directoryV3Abi } from "../../packages/community/web2-directory.ts";
import { danceCommand } from "../../packages/dance-chain/v2/wire.ts";

export const address = (digit: string) => ("0x" + digit.repeat(40)) as Address;
export const base = { communityId: hashText("synthetic community"), directory: address("1"), learning: address("2"),
  dance: address("3"), controller: address("a"), publisher: address("b"), from: 1_796_000_000n };
export const uri = "ipfs://synthetic-configuration";

export function batchFor(change: Partial<typeof base> = {}) {
  const v = { ...base, ...change };
  const first = encodeFunctionData({ abi: directoryV3Abi, functionName: "configureHostedCommunity", args: [
    v.communityId, 1n, { controller: v.controller, publisher: v.publisher, operatorPayments: zeroAddress,
      learningRecords: v.learning, sha256Digest: hashText("configuration"), uri }, hashText("https://community.example"),
  ] }).toLowerCase() as Hex;
  const second = danceCommand({ chainId: 6343n, verifier: v.dance, communityId: v.communityId }, "configureOwner",
    v.controller, hashText("command"), { expectedOwnerEpoch: 0n, expectedConfigurationRevision: 2n,
      expectedController: v.controller, expectedPublisher: v.publisher, expectedLearningRecords: v.learning,
      ownerWallet: v.controller, validFromSeconds: v.from, expiresAtSeconds: v.from + 3600n });
  return { schema: "pirate.web2-community-activation-batch/1", chainId: 6343, communityId: v.communityId, calls: [
    { address: v.directory, data: first, value: "0" },
    { address: v.dance, data: second.data.toLowerCase(), value: "0" },
  ] };
}
export const copyOf = (batch: object, transactionHash: string | null = null) => ({
  schema: "pirate.web2-activation-sidecar/1", transactionHash, requestDigest: hashJson(batch), batch });
