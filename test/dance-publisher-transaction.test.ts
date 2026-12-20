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

// Delay delivery of the two counts until another caller has claimed the
// observed nonce. Only the responses are delayed, the chain and journal are real.
for (const outcome of [
  "before delivery",
  "after mining",
  "different command",
  "missing attempt",
  "changed payload",
  "different owner",
] as const) {
  test(`overlapping Dance requests with a winner ${outcome}`, async (t) => {
    const f = await fixture(t);
    let reads = 0;
    let signs = 0;
    let sends = 0;
    const same = outcome === "before delivery" || outcome === "after mining";
    async function claim() {
      if (outcome === "before delivery") {
        await assert.rejects(f.submit("before"), {
          code: "dance_canonical_tx_pending",
        });
      } else {
        assert.equal((await f.submit()).status, "success");
      }
      if (outcome === "missing attempt") {
        await f.db.prepare("DROP TRIGGER dance_attempt_no_delete").run();
        await f.db.prepare("DELETE FROM dance_transaction_attempts").run();
      }
      if (outcome === "changed payload") {
        await f.db.prepare("DROP TRIGGER dance_outbox_payload_no_update").run();
        await f.db.prepare("UPDATE dance_outbox SET payload_json='{}'").run();
      }
      if (outcome === "different owner") {
        const { publisherNonce } = await import(
          "../packages/community/publisher-nonce.ts"
        );
        const db = f.db.withSession("first-primary");
        await db.prepare("DELETE FROM transaction_guards").run();
        await publisherNonce(db, f.publisher.address, 0)
          .claim(keccak256(toHex("another transaction")), "exclusive")
          .run();
      }
    }
    const rpc = f.client;
    const result = sendDanceCommand({
      db: f.db,
      publisher: {
        ...f.publisher,
        signTransaction: async () => {
          signs++;
          throw Error("unexpected new signature");
        },
      },
      verifier: f.verifier,
      communityId: keccak256(toHex("community")),
      data: toHex(outcome === "different command" ? "other" : "register"),
      client: {
        ...rpc,
        getTransactionCount: async (arg) => {
          const observed = await rpc.getTransactionCount(arg);
          if (++reads === 2) await claim();
          return observed;
        },
        sendRawTransaction: async () => {
          sends++;
          throw Error("unexpected send");
        },
      },
    });
    if (same) {
      await assert.rejects(result, {
        code: "dance_canonical_tx_pending",
        status: 503,
      });
    } else {
      await assert.rejects(result, {
        code: "publication_nonce_conflict",
        status: 409,
      });
    }
    assert.equal(signs, 0);
    assert.equal(sends, 0);
    assert.equal(f.sent.length, 1);
    assert.equal(await f.count("transaction_guards"), 1);
    if (same) {
      const winner = await f.submit();
      assert.equal(winner.transactionHash, keccak256(f.sent[0]!));
      assert.equal(await f.count("dance_transaction_attempts"), 1);
      assert.equal(f.sent.length, outcome === "before delivery" ? 2 : 1);
      assert.ok(f.sent.every((raw) => raw === f.sent[0]));
    }
  });
}

for (const outcome of [
  "matching",
  "new quote",
  "different command",
  "lost journal",
] as const) {
  test(`a Dance claim while signing with ${outcome}`, async (t) => {
    const f = await fixture(t);
    const quote = 2_000_000n;
    let sends = 0;
    const attempt = sendDanceCommand({
      db: f.db,
      publisher: f.publisher,
      verifier: f.verifier,
      communityId: keccak256(toHex("community")),
      data: toHex(outcome === "different command" ? "other" : "register"),
      client: {
        ...f.client,
        getGasPrice: async () => {
          await assert.rejects(f.submit("before", quote), {
            code: "dance_canonical_tx_pending",
          });
          if (outcome === "lost journal") {
            await f.db.prepare("DROP TRIGGER dance_attempt_no_delete").run();
            await f.db.prepare("DELETE FROM dance_transaction_attempts").run();
          }
          return outcome === "new quote" ? quote + 1n : quote;
        },
        sendRawTransaction: async () => {
          sends++;
          throw Error("unexpected send");
        },
      },
    });
    await assert.rejects(
      attempt,
      outcome === "matching" || outcome === "new quote"
        ? { code: "dance_canonical_tx_pending", status: 503 }
        : { code: "publication_nonce_conflict", status: 409 },
    );
    assert.equal(sends, 0);
    assert.equal(await f.count("transaction_guards"), 1);
    assert.equal(
      await f.count("dance_transaction_attempts"),
      outcome === "lost journal" ? 0 : 1,
    );
    if (outcome !== "lost journal") {
      assert.equal((await f.submit()).transactionHash, keccak256(f.sent[0]!));
      assert.deepEqual(f.sent, [f.sent[0], f.sent[0]]);
    }
  });
}

for (const stage of [
  "pending",
  "unrelated pending",
  "next signed",
  "next mined",
  "estimate failure",
  "unrelated estimate failure",
] as const) {
  test(`Dance overlap during nonce and fee reads with ${stage}`, async (t) => {
    const f = await fixture(t);
    const input = {
      db: f.db,
      publisher: f.publisher,
      verifier: f.verifier,
      communityId: keccak256(toHex("community")),
      data: toHex("register"),
    };
    const rpc = f.client;
    const pending = stage.endsWith("pending");
    const estimate = stage.endsWith("estimate failure");
    const unrelated = stage.startsWith("unrelated");
    let sends = 0;
    async function advance() {
      if (pending) {
        await f.node.rpc("evm_setAutomine", [false]);
        if (unrelated) {
          const account = f.publisher;
          const raw = await account.signTransaction({
            chainId: 6343,
            gas: 21000n,
            gasPrice: 2000000n,
            type: "legacy",
            nonce: 0,
            to: account.address,
            value: 0n,
          });
          await rpc.sendRawTransaction({ serializedTransaction: raw });
        } else {
          await assert.rejects(f.submit("after"), {
            code: "dance_canonical_tx_pending",
          });
        }
        assert.equal(
          await rpc.getTransactionCount({
            address: f.publisher.address,
            blockTag: "pending",
          }),
          1,
        );
        return;
      }
      if (unrelated) return;
      assert.equal((await f.submit()).status, "success");
      if (!estimate) {
        const next = sendDanceCommand({
          ...input,
          data: toHex("verdict"),
          client:
            stage === "next signed"
              ? {
                  ...rpc,
                  sendRawTransaction: async () => {
                    throw Error("offline");
                  },
                }
              : rpc,
        });
        if (stage === "next signed")
          await assert.rejects(next, { code: "dance_canonical_tx_pending" });
        else assert.equal((await next).status, "success");
      }
    }
    let progress: Promise<void> | undefined;
    const attempt = sendDanceCommand({
      ...input,
      client: {
        ...rpc,
        getTransactionCount: async (arg) => {
          if (!estimate) await (progress ??= advance());
          return rpc.getTransactionCount(arg);
        },
        estimateGas: async () => {
          if (estimate) await (progress ??= advance());
          throw Error("estimate unavailable");
        },
        sendRawTransaction: async () => {
          sends++;
          throw Error("unexpected send");
        },
      },
    });
    if (unrelated) {
      await assert.rejects(
        attempt,
        pending
          ? { code: "publication_operator_not_quiescent", status: 409 }
          : { message: "estimate unavailable" },
      );
    } else {
      await assert.rejects(attempt, {
        code: "dance_canonical_tx_pending",
        status: 503,
      });
      if (pending) await f.node.rpc("evm_mine");
      assert.equal((await f.submit()).transactionHash, keccak256(f.sent[0]!));
      assert.equal(f.sent.length, 1);
    }
    assert.equal(sends, 0);
    const expected = unrelated ? 0 : stage.startsWith("next") ? 2 : 1;
    assert.equal(await f.count("transaction_guards"), expected);
    assert.equal(await f.count("dance_transaction_attempts"), expected);
  });
}
