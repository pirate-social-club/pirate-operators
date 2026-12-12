import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerializedLegacy,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { canonical, hashJson, insist } from "../packages/community/common.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";

interface DanceCommand {
  db: D1Database;
  client: PublicClient;
  publisher: PrivateKeyAccount;
  verifier: Address;
  communityId: Hex;
  data: Hex;
}

async function nextNonce(client: PublicClient, address: Address) {
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address, blockTag: "latest" }),
    client.getTransactionCount({ address, blockTag: "pending" }),
  ]);
  insist(latest === pending, "publication_operator_not_quiescent", 409);
  return latest;
}

type Attempt = {
  raw_transaction: TransactionSerializedLegacy;
  transaction_hash: Hex;
  nonce: string;
  payload_json: string;
};

// Each of the four wire commands has its own identity, distinct from the
// decision intent. A crash may leave a command signed but never delivered.
export async function sendDanceCommand(
  input: DanceCommand,
): Promise<TransactionReceipt> {
  const { client, publisher, verifier, communityId, data } = input;
  const address = publisher.address;
  insist(
    (await client.getChainId()) === 6343,
    "dance_canonical_source_invalid",
    503,
  );
  const payload = {
    schema: "pirate.dance-wire/1",
    communityId,
    publisher: address.toLowerCase(),
    verifier: verifier.toLowerCase(),
    data,
  };
  const id = hashJson(payload);
  const db = input.db.withSession("first-primary");
  const prior = await db
    .prepare(
      `SELECT a.raw_transaction,a.transaction_hash,a.nonce,b.payload_json
    FROM dance_transaction_attempts a JOIN dance_outbox b ON a.command_id=b.command_id
    WHERE a.command_id=? AND b.community_id=? AND b.kind='canonical_v2'`,
    )
    .bind(id, communityId)
    .first<Attempt>();
  const call = { account: address, to: verifier, data, value: 0n };
  let raw: Hex;
  let nonce: number;
  if (prior) {
    raw = prior.raw_transaction;
    const tx = parseTransaction(raw);
    insist(
      prior.payload_json === canonical(payload) &&
        prior.transaction_hash === keccak256(raw) &&
        tx.type === "legacy" &&
        tx.chainId === 6343 &&
        tx.nonce !== undefined &&
        String(tx.nonce) === prior.nonce &&
        tx.data === data &&
        tx.to?.toLowerCase() === payload.verifier &&
        (tx.value ?? 0n) === 0n &&
        (
          await recoverTransactionAddress({
            serializedTransaction: prior.raw_transaction,
          })
        ).toLowerCase() === payload.publisher,
      "dance_signed_command_changed",
      503,
    );
    nonce = tx.nonce;
  } else {
    nonce = await nextNonce(client, address);
    const guard = publisherNonce(db, address, nonce);
    insist(!(await guard.owner()), "publication_nonce_conflict", 409);
    const [gasPrice, estimate, balance] = await Promise.all([
      client.getGasPrice(),
      client.estimateGas(call),
      client.getBalance({ address }),
    ]);
    const gas = (estimate * 120n + 99n) / 100n;
    insist(
      gas > 0n && gasPrice > 0n && balance >= gas * gasPrice,
      "dance_publisher_funding_required",
      503,
    );
    raw = await publisher.signTransaction({
      type: "legacy",
      chainId: 6343,
      nonce,
      to: verifier,
      data,
      gas,
      gasPrice,
      value: 0n,
    });
    const hash = keccak256(raw);
    try {
      await db.batch([
        guard.claim(hash, "exclusive"),
        db
          .prepare(
            `INSERT INTO dance_outbox
          (command_id,community_id,subject_id,kind,payload_json,local_integrity_hash,status)
          VALUES(?,?,?,'canonical_v2',?,?,'unknown')`,
          )
          .bind(id, communityId, id, canonical(payload), id),
        db
          .prepare(
            `INSERT INTO dance_transaction_attempts
          (attempt_id,command_id,nonce,raw_transaction,transaction_hash) VALUES(?,?,?,?,?)`,
          )
          .bind(id, id, String(nonce), raw, hash),
      ]);
    } catch (error) {
      // Even if only the acknowledgement was lost, defer to a fresh read.
      const winner = await guard.owner();
      insist(!winner || winner === hash, "publication_nonce_conflict", 409);
      throw error;
    }
  }
  const hash = keccak256(raw);
  insist(
    (await publisherNonce(db, address, nonce).owner()) === hash,
    "publication_nonce_conflict",
    409,
  );
  async function observe() {
    let receipt: TransactionReceipt;
    try {
      receipt = await client.getTransactionReceipt({ hash });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    }
    insist(
      receipt.transactionHash === hash &&
        receipt.from.toLowerCase() === payload.publisher &&
        receipt.to?.toLowerCase() === payload.verifier,
      "dance_canonical_receipt_invalid",
      503,
    );
    insist(receipt.status === "success", "dance_canonical_tx_reverted", 503);
    // Canonical and safe verdict verification still belongs to the caller.
    await db
      .prepare(
        "UPDATE dance_outbox SET status='latest' WHERE command_id=? AND status='unknown'",
      )
      .bind(id)
      .run();
    return receipt;
  }
  if (prior) {
    const mined = await observe();
    if (mined) return mined;
    try {
      await client.getTransaction({ hash });
      insist(false, "dance_canonical_tx_pending", 503);
    } catch (error) {
      if (!(error instanceof TransactionNotFoundError)) throw error;
    }
    await client.estimateGas(call);
  }
  insist(
    (await nextNonce(client, address)) === nonce,
    "dance_canonical_tx_pending",
    503,
  );
  const submitted = await client.sendRawTransaction({
    serializedTransaction: raw,
  });
  insist(submitted === hash, "dance_canonical_tx_hash_mismatch", 503);
  // Only the journaled hash is admissible. Do not follow fee replacements.
  for (let i = 0; i < 8; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 250));
    const receipt = await observe();
    if (receipt) return receipt;
  }
  insist(false, "dance_canonical_tx_pending", 503);
}
