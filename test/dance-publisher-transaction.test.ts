import assert from "node:assert/strict";
import { installDanceJournal } from "./fixtures/dance-publisher-db.ts";
import test, { type TestContext } from "node:test";
import {
  createPublicClient,
  http,
  keccak256,
  toHex,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { communityRuntime } from "./community-runtime.ts";
import { startHostedAnvil } from "./fixtures/hosted-community-enrollment.ts";
import { sendDanceCommand } from "../services/dance-publisher-transaction.ts";

async function fixture(t: TestContext) {
  const { db, dispose } = await communityRuntime();
  t.after(dispose);
  await installDanceJournal(db);
  const node = await startHostedAnvil({
    chainId: 6343,
    initialTimestamp: Math.floor(Date.now() / 1000) - 60,
    lowFeeQuote: true,
  });
  t.after(() => node.stop());
  const publisher = privateKeyToAccount(generatePrivateKey());
  const verifier = privateKeyToAccount(generatePrivateKey()).address;
  await node.rpc("anvil_setBalance", [publisher.address, toHex(10n ** 18n)]);
  await node.rpc("anvil_setCode", [verifier, "0x00"]);
  const input = {
    db,
    publisher,
    verifier,
    communityId: keccak256(toHex("community")),
    data: toHex("register"),
  };
  const sent: Hex[] = [];
  const client = () =>
    createPublicClient({
      cacheTime: 0,
      transport: http(node.url, { retryCount: 0 }),
    });
  function submit(
    fault?: "before" | "after" | "afterMining" | "oracleOffline",
    quote?: bigint,
  ) {
    const rpc = client();
    const send: PublicClient["sendRawTransaction"] = async (p) => {
      sent.push(p.serializedTransaction);
      if (fault === "before") throw Error("disconnected before delivery");
      const hash = await rpc.sendRawTransaction(p);
      if (fault === "afterMining") {
        // A send acknowledgement can precede mining. This case loses the
        // reply only after the node has included the journaled transaction.
        await node.rpc("evm_mine");
        throw Error("disconnected after mining");
      }
      if (fault === "after") throw Error("disconnected after delivery");
      return hash;
    };
    return sendDanceCommand({
      ...input,
      client: {
        ...rpc,
        sendRawTransaction: send,
        ...(fault === "oracleOffline"
          ? {
              estimateGas: async () => {
                throw Error("estimation unavailable");
              },
            }
          : {}),
        ...(quote ? { getGasPrice: async () => quote } : {}),
      },
    });
  }
  const count = (table: string) =>
    db.prepare("SELECT count(*) AS n FROM " + table).first<number>("n");
  return {
    db,
    node,
    publisher,
    verifier,
    client: client(),
    sent,
    submit,
    count,
  };
}

test("failed Dance journal write leaves no claim or send and a retry can mine", async (t) => {
  const f = await fixture(t);
  await f.db
    .prepare(
      "CREATE TRIGGER unavailable BEFORE INSERT ON dance_transaction_attempts BEGIN SELECT RAISE(ABORT,'offline'); END",
    )
    .run();
  await assert.rejects(() => f.submit());
  assert.equal(f.sent.length, 0);
  for (const table of [
    "transaction_guards",
    "dance_outbox",
    "dance_transaction_attempts",
  ])
    assert.equal(await f.count(table), 0);
  await f.db.prepare("DROP TRIGGER unavailable").run();
  const receipt = await f.submit();
  assert.equal(receipt.status, "success");
  assert.equal(f.sent.length, 1);
  assert.equal(await f.count("transaction_guards"), 1);
});

test("retry of a missing Dance transaction sends exactly the journaled bytes despite a new gas quote", async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.submit("before"));
  assert.equal(f.sent.length, 1);
  const receipt = await f.submit(undefined, 2000000n);
  assert.equal(f.sent.length, 2);
  assert.equal(receipt.transactionHash, keccak256(f.sent[0]!));
  assert.ok(f.sent[0] === f.sent[1]);
  assert.equal(await f.count("dance_transaction_attempts"), 1);
  assert.equal((await f.submit()).transactionHash, receipt.transactionHash);
  assert.equal(f.sent.length, 2);
});

test("a dropped acknowledgement with a pending then mined Dance command never prompts another send", async (t) => {
  const f = await fixture(t);
  await f.node.rpc("evm_setAutomine", [false]);
  await assert.rejects(() => f.submit("after"));
  assert.equal(f.sent.length, 1);
  assert.ok(await f.client.getTransaction({ hash: keccak256(f.sent[0]!) }));
  await assert.rejects(() => f.submit());
  assert.equal(f.sent.length, 1);
  await f.node.rpc("evm_mine");
  assert.equal((await f.submit()).transactionHash, keccak256(f.sent[0]!));
  assert.equal(f.sent.length, 1);
});

test("unproven consumption or a corrupt attempt cannot cause a fresh Dance send", async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.submit("before"));
  assert.equal(f.sent.length, 1);
  await f.node.rpc("anvil_setNonce", [f.publisher.address, "0x1"]);
  await assert.rejects(() => f.submit());
  assert.equal(f.sent.length, 1);
  await f.db.prepare("DROP TRIGGER dance_attempt_no_update").run();
  await f.db
    .prepare("UPDATE dance_transaction_attempts SET raw_transaction='0x01'")
    .run();
  await assert.rejects(() => f.submit());
  assert.equal(f.sent.length, 1);
  assert.equal(await f.count("dance_transaction_attempts"), 1);
});

test("mined reverted Dance command is held after a lost acknowledgement", async (t) => {
  const f = await fixture(t);
  await f.node.rpc("evm_setAutomine", [false]);
  await assert.rejects(() => f.submit("after"));
  assert.equal(f.sent.length, 1);
  await f.node.rpc("anvil_setCode", [f.verifier, "0x60006000fd"]);
  await f.node.rpc("evm_mine");
  assert.equal(
    (await f.client.getTransactionReceipt({ hash: keccak256(f.sent[0]!) }))
      .status,
    "reverted",
  );
  await assert.rejects(() => f.submit(), /dance_canonical_tx_reverted/);
  assert.equal(f.sent.length, 1);
});

test("a mined Dance command with a dropped send reply returns its receipt in the same call", async (t) => {
  const f = await fixture(t);
  await f.node.rpc("evm_setAutomine", [false]);
  const receipt = await f.submit("afterMining");
  assert.equal(receipt.transactionHash, keccak256(f.sent[0]!));
  assert.equal(f.sent.length, 1);
  assert.equal(await f.count("dance_transaction_attempts"), 1);
});

test("a Dance quote above the publisher ceiling cannot consume a nonce", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    () => f.submit(undefined, 10_000_000_000n),
    /dance_publisher_fee_exceeds_cap/,
  );
  assert.equal(await f.count("transaction_guards"), 0);
  assert.equal(f.sent.length, 0);
  assert.equal((await f.submit()).status, "success");
});

test("recovering a pre-signed Dance command does not need a second gas estimate", async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.submit("before"));
  assert.equal(f.sent.length, 1);
  assert.equal(
    (await f.submit("oracleOffline")).transactionHash,
    keccak256(f.sent[0]!),
  );
  assert.equal(f.sent.length, 2);
});
