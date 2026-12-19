import { validate, type Observation, type Order } from "./community-live-receipt.ts";
import { readLiveChain, type ReadRpc } from "./live-chain-read.ts";

function agree(ok: unknown): asserts ok {
  if (!ok) throw new Error("receipt_disagreement");
}

// Retain two fields checked by readLiveChain but omitted from Observation.
// Capture them from the same responses without sampling a second head.
async function read(rpc: ReadRpc, order: Readonly<Order>, pin: string | null) {
  let index: unknown, finalHash: unknown;
  const observe: ReadRpc = async (method, params) => {
    const result = await rpc(method, params);
    if (result && typeof result === "object") {
      if (method === "eth_getTransactionByHash" && "transactionIndex" in result)
        index = result.transactionIndex;
      if (method === "eth_getBlockByNumber" && params[0] === "finalized" && "hash" in result)
        finalHash = result.hash;
    }
    return result;
  };
  const evidence = await readLiveChain(observe, order, pin);
  if (evidence === null) return null;
  agree(typeof index === "string" && typeof finalHash === "string");
  return { evidence, index, finalHash };
}

// The server supplies independent transports and the private ledger's pin.
export function readLiveReceiptPair(
  rpcs: readonly [ReadRpc, ReadRpc],
  order: Readonly<Order>,
  pinnedTx: string,
): Promise<Observation>;
export function readLiveReceiptPair(
  rpcs: readonly [ReadRpc, ReadRpc],
  order: Readonly<Order>,
  pinnedTx: string | null,
): Promise<Observation | null>;
export async function readLiveReceiptPair(
  [left, right]: readonly [ReadRpc, ReadRpc],
  order: Readonly<Order>,
  pinnedTx: string | null,
): Promise<Observation | null> {
  agree(left !== right);
  const q = { ...order };
  const [a, b] = await Promise.all([read(left, q, pinnedTx), read(right, q, pinnedTx)]);
  if (a === null || b === null) {
    agree(pinnedTx === null && a === null && b === null);
    return null;
  }

  const x = a.evidence,
    y = b.evidence;
  const sameHeight = x.chain.finalized === y.chain.finalized;
  agree(a.index === b.index && (a.finalHash === b.finalHash) === sameHeight);
  // Only compare fixed-shape, normalized fields constructed by readLiveChain.
  // Include every receipt log, even when both events yield the same claim.
  agree(JSON.stringify(x.tx) === JSON.stringify(y.tx));
  agree(JSON.stringify(x.receipt) === JSON.stringify(y.receipt));
  agree(
    x.chain.chainId === y.chain.chainId &&
      x.chain.txHash === y.chain.txHash &&
      x.chain.height === y.chain.height &&
      x.chain.canonicalHash === y.chain.canonicalHash,
  );

  const result = x.chain.finalized <= y.chain.finalized ? x : y;
  const state = validate(q, result).state;
  if (pinnedTx !== null) agree(result.tx.hash === pinnedTx && state !== "pending");
  return result;
}
