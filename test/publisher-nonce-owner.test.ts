import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { communityRuntime } from "./community-runtime.ts";

const publisher = `0x${"aB".repeat(20)}` as Address,
  hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

test("every publisher nonce has one owner, however many are already recorded", async (t) => {
  const { db, dispose } = await communityRuntime();
  t.after(dispose);
  const nonce = (n: number, address = publisher) =>
      publisherNonce(db.withSession("first-primary"), address, n),
    claim = async (n: number, owner: Hex, mode: "observe" | "exclusive") =>
      (await nonce(n).claim(owner, mode).run()).meta.changes,
    guards = async () =>
      (await db.prepare("SELECT count(*) AS n FROM transaction_guards").first<{ n: number }>())!.n;

  assert.equal(await nonce(1).owner(), undefined);
  assert.equal(await claim(1, hash(1), "observe"), 1);
  assert.equal(await claim(2, hash(2), "exclusive"), 1);
  assert.equal(await claim(3, hash(3), "observe"), 1);
  // Another publisher, and a nonce that begins with the same digit.
  assert.equal(await claim(10, hash(10), "observe"), 1);
  const other = `0x${"cd".repeat(20)}` as Address;
  await nonce(1, other).claim(hash(11), "observe").run();

  // An earlier grant recorded its claim with the budget.
  await db.batch([
    db.prepare("INSERT INTO spending_budgets(scope,period,asset,ceiling) VALUES('grant','1','publication_nonce','1')"),
    db.prepare(
      `INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,status)
       VALUES(?,'grant','1','publication_nonce',?,'1','reserved')`,
    ).bind(`publisher:6343:${publisher.toLowerCase()}:nonce:4`, hash(4)),
  ]);

  // This database limits a pattern as a deployed one does.
  await assert.rejects(
    db.prepare("SELECT count(*) FROM transaction_guards WHERE guard_id LIKE ?").bind("%" + hash(1)).first(),
    /pattern too complex/,
  );
  for (const n of [1, 2, 3, 4, 10]) assert.equal(await nonce(n).owner(), hash(n), `nonce ${n}`);
  assert.equal(await nonce(1, other).owner(), hash(11));
  assert.equal(await nonce(5).owner(), undefined);

  // A taken nonce stays with its owner, whichever way it was recorded.
  const before = await guards();
  for (const n of [2, 4]) {
    assert.equal(await claim(n, hash(99), "observe"), 0);
    await assert.rejects(claim(n, hash(99), "exclusive"), /CHECK constraint failed/);
    assert.equal(await nonce(n).owner(), hash(n));
  }
  assert.equal(await guards(), before);
});
