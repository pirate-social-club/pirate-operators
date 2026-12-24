import { getAbiItem, type Address, type Hex, type PublicClient } from "viem";
import { scanChunkedLogs } from "../packages/community/directory-log-pages.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";

const BLOCKS_PER_READ = 10_000n;

/** The event of a verdict the contract already holds. The contract keeps the
 * second it was given, so the search starts at the last block before it and not
 * at the contract's first one: endpoints may refuse long ranges, and the history
 * grows every day. Nothing is remembered between tries. */
export async function findDanceVerdictLog(input: {
  client: PublicClient;
  verifier: Address;
  deploymentBlock: bigint;
  submissionId: Hex;
  commandId: Hex;
  committedAtSeconds: bigint;
}) {
  const { client, verifier, deploymentBlock, committedAtSeconds } = input;
  const head = await client.getBlock({ blockTag: "latest" });
  let from = head.number,
    time = head.timestamp;
  // At one block a second the first step lands. Doubling the least step keeps
  // the number of steps small when many blocks share a second.
  for (let least = 1n; from > deploymentBlock && time >= committedAtSeconds; least *= 2n) {
    const elapsed = time - committedAtSeconds,
      step = elapsed > least ? elapsed : least;
    from = from - step > deploymentBlock ? from - step : deploymentBlock;
    if (from > deploymentBlock)
      time = (await client.getBlock({ blockNumber: from })).timestamp;
  }
  return scanChunkedLogs(
    from,
    head.number,
    (fromBlock, toBlock) =>
      client.getLogs({
        address: verifier,
        event: getAbiItem({ abi: danceVerdictsAbi, name: "VerdictCommittedV2" }),
        args: { submissionId: input.submissionId, commandId: input.commandId },
        fromBlock,
        toBlock,
      }),
    // One verdict for each submission: the first hit ends the search.
    { chunkBlocks: BLOCKS_PER_READ, stopAfter: 0 },
  );
}
