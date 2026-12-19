import {
  batchCreatedTopic as created,
  request,
  validate,
  type Observation,
  type Order,
} from "./community-live-receipt.ts";

// The injected server transport returns the decoded result or rejects on RPC error.
type Method =
  | "eth_chainId"
  | "eth_blockNumber"
  | "eth_getLogs"
  | "eth_getTransactionByHash"
  | "eth_getTransactionReceipt"
  | "eth_getBlockByNumber";
export type ReadRpc = (
  method: Method,
  params: readonly unknown[],
) => Promise<unknown>;

type Row = Record<string, unknown>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid_chain_read");
}

function row(value: unknown): Row {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  // Receipts, logs and headers usually omit chainId. Never override a conflict.
  check(!("chainId" in value) || value.chainId === "0x64");
  return value as Row;
}

function quantity(value: unknown) {
  check(
    typeof value === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,13})$/.test(value),
  );
  const n = Number(value);
  check(Number.isSafeInteger(n));
  return n;
}

function bytes(value: unknown, size?: number) {
  check(
    typeof value === "string" &&
      (size === undefined || value.length === 2 + 2 * size) &&
      /^0x(?:[0-9a-f]{2})*$/.test(value),
  );
  return value;
}

function hash(value: unknown) {
  const h = bytes(value, 32);
  check(!/^0x0+$/.test(h));
  return h;
}

function checkLocation(item: Row, tx: Row) {
  check(
    item.transactionHash === tx.hash &&
      item.blockHash === tx.blockHash &&
      item.blockNumber === tx.blockNumber &&
      item.transactionIndex === tx.transactionIndex,
  );
}

function readLog(log: Row) {
  check(
    log.removed === false &&
      Array.isArray(log.topics) &&
      log.topics.length <= 4,
  );
  return {
    address: bytes(log.address, 20),
    topics: log.topics.map((t) => bytes(t, 32)),
    removed: false,
    logIndex: quantity(log.logIndex),
    data: bytes(log.data),
  };
}

// Only the private order store supplies these arguments. A finalized pin
// selects the transaction to reread and can never fall back to discovery.
// Discovery returns null until a matching transaction is mined. A mined
// observation may still be pending. Wallet submissions never act as pins.
export function readLiveChain(
  rpc: ReadRpc,
  order: Readonly<Order>,
  pinnedTx: string,
): Promise<Observation>;
export function readLiveChain(
  rpc: ReadRpc,
  order: Readonly<Order>,
  pinnedTx: string | null,
): Promise<Observation | null>;
export async function readLiveChain(
  rpc: ReadRpc,
  order: Readonly<Order>,
  pinnedTx: string | null,
): Promise<Observation | null> {
  const q = { ...order };
  const { batch, buy } = request(q);
  if (pinnedTx !== null) hash(pinnedTx);
  const chainId = quantity(await rpc("eth_chainId", []));
  check(chainId === 100);

  async function noPurchase() {
    check((await rpc("eth_chainId", [])) === buy.chainId);
    return null;
  }
  let hit: Row | undefined;
  if (pinnedTx === null) {
    const head = quantity(await rpc("eth_blockNumber", []));
    if (head < q.first) return noPurchase();
    const through = Math.min(q.last, head);
    const hits = await rpc("eth_getLogs", [
      {
        address: buy.to,
        topics: [created, batch],
        fromBlock: "0x" + q.first.toString(16),
        toBlock: "0x" + through.toString(16),
      },
    ]);
    check(Array.isArray(hits) && hits.length <= 1);
    if (!hits.length) return noPurchase();
    hit = row(hits[0]);
    check(quantity(hit.blockNumber) <= through);
    const log = readLog(hit);
    check(
      log.address === buy.to &&
        log.topics.length === 2 &&
        log.topics[0] === created &&
        log.topics[1] === batch,
    );
  }

  const txHash = pinnedTx ?? hash(hit?.transactionHash);
  const tx = row(await rpc("eth_getTransactionByHash", [txHash]));
  check(tx.hash === txHash && tx.chainId === buy.chainId && tx.value === "0x0");
  const height = quantity(tx.blockNumber),
    index = quantity(tx.transactionIndex);
  check(q.first <= height && height <= q.last);
  const blockHash = hash(tx.blockHash);
  const receipt = row(await rpc("eth_getTransactionReceipt", [txHash]));
  checkLocation(receipt, tx);
  check(
    receipt.from === tx.from &&
      receipt.to === tx.to &&
      receipt.status === "0x1",
  );
  check(Array.isArray(receipt.logs));
  const logs = receipt.logs.map((value) => {
    const log = row(value);
    checkLocation(log, tx);
    return readLog(log);
  });
  check(logs.every((log, i) => i === 0 || logs[i - 1].logIndex < log.logIndex));
  if (hit) {
    checkLocation(hit, tx);
    const logIndex = quantity(hit.logIndex);
    const match = logs.find((log) => log.logIndex === logIndex);
    check(
      match &&
        match.address === buy.to &&
        match.topics[0] === created &&
        match.topics[1] === batch &&
        match.data === hit.data,
    );
  }

  // Read canonical inclusion after the finality watermark, in case of a reorg.
  const final = row(await rpc("eth_getBlockByNumber", ["finalized", false]));
  const finalized = quantity(final.number),
    finalHash = hash(final.hash);
  const block = row(await rpc("eth_getBlockByNumber", [tx.blockNumber, false]));
  check(block.number === tx.blockNumber && block.hash === blockHash);
  function checkInclusion(hashes: unknown) {
    check(
      Array.isArray(hashes) &&
        hashes.indexOf(txHash) === index &&
        hashes.lastIndexOf(txHash) === index,
    );
  }
  checkInclusion(block.transactions);
  if (finalized === height) {
    check(finalHash === blockHash);
    checkInclusion(final.transactions);
  } else {
    check(
      finalHash !== blockHash &&
        Array.isArray(final.transactions) &&
        !final.transactions.includes(txHash),
    );
  }
  check((await rpc("eth_chainId", [])) === buy.chainId);
  const observation: Observation = {
    tx: {
      chainId: quantity(tx.chainId),
      hash: txHash,
      from: bytes(tx.from, 20),
      to: bytes(tx.to, 20),
      input: bytes(tx.input),
      value: "0",
    },
    receipt: {
      chainId,
      blockHash,
      blockNumber: height,
      transactionHash: txHash,
      status: receipt.status,
      logs,
    },
    chain: { chainId, finalized, txHash, height, canonicalHash: blockHash },
  };
  const result = validate(q, observation);
  if (pinnedTx !== null && result.state === "pending")
    throw new Error("finality_regressed");
  return observation;
}
