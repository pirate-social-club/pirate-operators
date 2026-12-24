import { agreesWithReceipt, isBlockHash } from "../packages/community/canonical-transaction.ts";
import {
  batchCall,
  batchCreatedTopic as created,
  OtherPurchase,
  request,
  storedBatch,
  validate,
  type Observation,
  type Order,
} from "./community-live-receipt.ts";

// The injected server transport returns the decoded result or rejects on RPC error.
type Method =
  | "eth_chainId"
  | "eth_call"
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
  const chainId = "chainId" in value ? value.chainId : null;
  check(chainId === null || chainId === undefined || chainId === "0x64");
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
  check(isBlockHash(h));
  return h;
}

function checkLocation(log: Row, receipt: Row) {
  check(
    log.transactionHash === receipt.transactionHash &&
      log.blockHash === receipt.blockHash &&
      log.blockNumber === receipt.blockNumber &&
      log.transactionIndex === receipt.transactionIndex,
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
// Discovery returns null until the contract holds this order's batch, however
// late it was mined. The batch then names the only block to search. A mined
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

  let hit: Row | undefined;
  if (pinnedTx === null) {
    const stored = storedBatch(q, await rpc("eth_call", [batchCall(q), "latest"]));
    if (!stored) {
      check((await rpc("eth_chainId", [])) === buy.chainId);
      return null;
    }
    const at = "0x" + stored.created.toString(16);
    const hits = await rpc("eth_getLogs", [
      { address: buy.to, topics: [created, batch], fromBlock: at, toBlock: at },
    ]);
    // The batch exists, so a missing event is a bad reading, never an unpaid order.
    check(Array.isArray(hits) && hits.length === 1);
    hit = row(hits[0]);
    check(hit.blockNumber === at);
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
  check(tx.hash === txHash);
  // A malformed reply is a failed reading. Never mistake it for another purchase.
  bytes(tx.from, 20);
  bytes(tx.input);
  if (tx.to !== null) bytes(tx.to, 20);
  check(typeof tx.value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(tx.value));
  // Another amount, or a call through another contract, is not this purchase.
  if (tx.chainId !== buy.chainId || tx.from !== q.payer || tx.to !== buy.to || tx.input !== buy.data || tx.value !== "0x0")
    throw new OtherPurchase("transaction", [txHash, tx.chainId, tx.from, tx.to, tx.input, tx.value]);
  const receipt = row(await rpc("eth_getTransactionReceipt", [txHash]));
  const height = quantity(receipt.blockNumber),
    index = quantity(receipt.transactionIndex);
  check(q.first <= height);
  const blockHash = hash(receipt.blockHash);
  check(
    receipt.transactionHash === txHash &&
      agreesWithReceipt(tx, receipt) &&
      receipt.from === tx.from &&
      receipt.to === tx.to &&
      receipt.status === "0x1",
  );
  check(Array.isArray(receipt.logs));
  const logs = receipt.logs.map((value) => {
    const log = row(value);
    checkLocation(log, receipt);
    return readLog(log);
  });
  check(logs.every((log, i) => i === 0 || logs[i - 1].logIndex < log.logIndex));
  if (hit) {
    checkLocation(hit, receipt);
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
  const block = row(await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]));
  check(block.number === receipt.blockNumber && block.hash === blockHash);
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
