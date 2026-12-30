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
import {
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { freshSignedGasPrice } from "../packages/community/post-limits.ts";

// Per wire command on chain 6343. These bounds also admit the local
// chain's default fee schedule. Dance does not debit a Song grant.
const maximumGas = 2_000_000n;
const maximumGasPrice = 2_000_000_000n;
const maximumFee = 2_000_000_000_000_000n;

interface DanceCommand {
  db: D1Database;
  client: PublicClient;
  publisher: PrivateKeyAccount;
  verifier: Address;
  communityId: Hex;
  data: Hex;
}

async function counts(client: PublicClient, address: Address) {
  return Promise.all([
    client.getTransactionCount({ address, blockTag: "latest" }),
    client.getTransactionCount({ address, blockTag: "pending" }),
  ]);
}

type Attempt = {
  attempt_id: string;
  subject_id: string;
  local_integrity_hash: string;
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
  async function readAttempt(racing = false) {
    const { results } = await db
      .prepare(
        `SELECT a.attempt_id,a.raw_transaction,a.transaction_hash,a.nonce,
          b.payload_json,b.subject_id,b.local_integrity_hash
        FROM dance_transaction_attempts a JOIN dance_outbox b ON a.command_id=b.command_id
        WHERE a.command_id=? AND b.community_id=? AND b.kind='canonical_v2' LIMIT 2`,
      )
      .bind(id, communityId)
      .all<Attempt>();
    const prior = results[0];
    if (!prior) return null;
    const tx = parseTransaction(prior.raw_transaction);
    insist(
      results.length === 1 &&
        prior.attempt_id === id &&
        prior.subject_id === id &&
        prior.local_integrity_hash === id &&
        prior.payload_json === canonical(payload) &&
        prior.transaction_hash === keccak256(prior.raw_transaction) &&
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
      racing ? "publication_nonce_conflict" : "dance_signed_command_changed",
      racing ? 409 : 503,
    );
    return {
      raw: prior.raw_transaction,
      hash: prior.transaction_hash,
      nonce: tx.nonce,
    };
  }

  // HTTP and maintenance can publish the same decision. Its next step
  // may already own the current nonce. Check this command's own claim.
  async function deferToRecordedCommand() {
    const winner = await readAttempt(true);
    if (!winner) return;
    insist(
      (await publisherNonce(db, address, winner.nonce).owner()) === winner.hash,
      "publication_nonce_conflict",
      409,
    );
    throw new CommunityError("dance_canonical_tx_pending", 503);
  }

  const prior = await readAttempt();
  const call = { account: address, to: verifier, data, value: 0n };
  let raw: Hex;
  let nonce: number;
  if (prior) {
    raw = prior.raw;
    nonce = prior.nonce;
  } else {
    const [latest, pending] = await counts(client, address);
    nonce = latest;
    const guard = publisherNonce(db, address, nonce);
    const owner = latest === pending ? await guard.owner() : undefined;
    await deferToRecordedCommand();
    insist(latest === pending, "publication_operator_not_quiescent", 409);
    insist(!owner, "publication_nonce_conflict", 409);
    const [gasPrice, estimate, balance] = await Promise.all([
      client.getGasPrice(),
      client.estimateGas(call),
      client.getBalance({ address }),
    ]).catch(async (error) => {
      // A concurrent transaction may have made this estimate revert.
      await deferToRecordedCommand();
      throw error;
    });
    const gas = (estimate * 120n + 99n) / 100n;
    insist(
      gas > 0n &&
        gas <= maximumGas &&
        gasPrice > 0n &&
        gasPrice <= maximumGasPrice &&
        gas * gasPrice <= maximumFee,
      "dance_publisher_fee_exceeds_cap",
      409,
    );
    const effectiveCap =
      maximumFee / gas < maximumGasPrice ? maximumFee / gas : maximumGasPrice;
    const signedGasPrice = freshSignedGasPrice(gasPrice, effectiveCap);
    insist(
      balance >= gas * signedGasPrice,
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
      gasPrice: signedGasPrice,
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
      // Concurrent fee quotes can produce different signatures. Only
      // the bytes already journaled for this command may ever be sent.
      const claimed = await guard.owner();
      await deferToRecordedCommand();
      insist(!claimed, "publication_nonce_conflict", 409);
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
      receipt.transactionHash.toLowerCase() === hash &&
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
  }
  const [latest, pending] = await counts(client, address);
  if (latest !== nonce || pending !== nonce) {
    const receipt = await observe();
    if (receipt) return receipt;
    throw new CommunityError("dance_canonical_tx_pending", 503);
  }
  let submitted: Hex;
  try {
    submitted = await client.sendRawTransaction({ serializedTransaction: raw });
  } catch {
    // The node may have mined the journaled bytes before losing its reply.
    const receipt = await observe();
    if (receipt) return receipt;
    throw new CommunityError("dance_canonical_tx_pending", 503);
  }
  insist(
    submitted.toLowerCase() === hash,
    "dance_canonical_tx_hash_mismatch",
    503,
  );
  // Only the journaled hash is admissible. Do not follow fee replacements.
  for (const delay of [0, 100, 200, 400, 800, 1000, 1000, 1000, 1000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const receipt = await observe();
    if (receipt) return receipt;
  }
  throw new CommunityError("dance_canonical_tx_pending", 503);
}
