// Posts of an earlier configuration, at the edges of freeOutdatedNonce.
//
// Ways this can fail:
// - a lost Dance command keeps its nonce, or is sent to a contract that is not the pinned one;
// - many old posts crowd out the one that holds the open nonce, or keep its receipt from being read;
// - a fee held by somebody else is settled, or one held before a renewal is not;
// - after a change of publisher the old address's fee is settled without a receipt.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { keccak256, type Address, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { danceCommand } from "../packages/dance-chain/v2/wire.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { freeOutdatedNonce } from "../services/outdated-publisher-nonce.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

const verifier = "0x000000000000000000000000000000000000d202" as Address;

async function site(t: TestContext) {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { lines.push(String(line)); });
  const { env, deployment } = f.application;
  return {
    f,
    lines,
    posting: () =>
      firstSongRuntime(env, f.chain.current(), async () => f.chain.current(), deployment).posting,
    // Anvil accepts a transaction before its block, so this waits for the receipt first.
    confirm: () => f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] }),
  };
}
async function lostSong(f: Awaited<ReturnType<typeof site>>["f"]) {
  f.chain.dropNextBroadcast();
  const { jobId } = await f.publish(await f.login(), { stopWhenPostUnconfirmed: true });
  return () =>
    f.application.db
      .prepare(
        `SELECT r.status,r.period,j.phase FROM external_operations e
         JOIN publication_jobs j ON j.job_id=e.job_id
         JOIN spending_reservations r ON r.reservation_id=e.operation_id||':fee' AND r.asset='post_fee_wei'
         WHERE e.job_id=? AND e.step='publication'`,
      )
      .bind(jobId)
      .first<{ status: string; period: string; phase: string }>();
}

for (const [name, code, status] of [
  ["refused", "0x60006000fd", "canceled"],
  ["carried out", "0x00", "latest"],
] as const)
  test(`a lost Dance command that is ${name} ends by its receipt, behind many others`, { timeout: 180_000 }, async (t) => {
    const { f, lines, posting, confirm } = await site(t),
      { db } = f.application,
      { client } = f.chain,
      { communityId } = f.chain.current();
    const schema = await readFile(new URL("../packages/dance/schema.sql", import.meta.url), "utf8");
    await db.batch(
      schema.replace(/--[^\n]*/g, "").trim()
        .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
        .map((s) => s.trim()).filter(Boolean).map((s) => db.prepare(s)),
    );
    await f.chain.rpc("anvil_setCode", [verifier, code]);
    const address = web2Publisher.address.toLowerCase() as Address,
      next = await client.getTransactionCount({ address, blockTag: "latest" }),
      gasPrice = await client.getGasPrice();
    const record = async (index: number, nonce: number) => {
      const { data } = danceCommand(
        { chainId: 6343n, verifier, communityId },
        "bindIdentity",
        address,
        hashText(`command ${index}`),
        {
          expectedOwnerEpoch: 1n,
          expectedConfigurationRevision: 1n,
          accountCommitment: hashText("account"),
          wallet: web2Other.address,
          expectedIdentityEpoch: 0n,
          sourceGroupId: hashText("source"),
          sourceBindingGroupEpoch: 0n,
          sourceCurrentGroupEpoch: 0n,
          destinationGroupId: hashText("destination"),
          destinationGroupEpoch: 0n,
          createSingleton: true,
          active: true,
        },
      );
      const payload = { publisher: address, verifier, data },
        id = hashJson(payload),
        raw = await web2Publisher.signTransaction({
          type: "legacy", chainId: 6343, nonce, to: verifier, data, gas: 200_000n, gasPrice, value: 0n,
        }),
        hash = keccak256(raw);
      await db.batch([
        publisherNonce(db.withSession("first-primary"), address, nonce).claim(hash, "exclusive"),
        db.prepare(
          `INSERT INTO dance_outbox(command_id,community_id,subject_id,kind,payload_json,local_integrity_hash,status)
           VALUES(?,?,?,'canonical_v2',?,?,'unknown')`,
        ).bind(id, communityId, id, canonical(payload), id),
        db.prepare(
          `INSERT INTO dance_transaction_attempts(attempt_id,command_id,nonce,raw_transaction,transaction_hash)
           VALUES(?,?,?,?,?)`,
        ).bind(id, id, String(nonce), raw, hash),
      ]);
      return { id, hash };
    };
    for (let index = 0; index < 25; index++) await record(index, next + 10 + index);
    const lost = await record(25, next),
      state = () => db.prepare("SELECT status FROM dance_outbox WHERE command_id=?").bind(lost.id).first<string>("status");
    await f.chain.nextRevision();

    const sent = f.chain.effects.broadcasts;
    await assert.rejects(freeOutdatedNonce(posting(), { danceVerifier: web2Other.address }));
    await assert.rejects(freeOutdatedNonce(posting()));
    assert.equal(f.chain.effects.broadcasts, sent, "only the pinned contract");

    let now = Date.now();
    const run = () => freeOutdatedNonce(posting(), { danceVerifier: verifier, clock: () => now }),
      open = () => db.prepare("SELECT count(*) AS n FROM dance_outbox WHERE status='unknown'").first<number>("n");
    await run();
    assert.equal(f.chain.effects.broadcasts - sent, 1, "the holder of the open nonce comes first");
    await confirm();
    // On the chain it no longer holds the open nonce, so it takes its turn with
    // the others: 20 of 26 in a minute, and the rest in the next one.
    const runsToEnd = async () => {
      for (let runs = 1; runs <= 2; runs++) {
        await run();
        now += 60_000;
        if ((await state()) !== "unknown") return runs;
      }
      return "not ended after two runs";
    };
    assert.notEqual(await runsToEnd(), "not ended after two runs");
    assert.equal(await state(), status);
    const receipt = await client.getTransactionReceipt({ hash: lost.hash as Hex });
    const ended = lines.map((line) => JSON.parse(line)).filter(({ event }) => event === "dance_command_outdated");
    assert.deepEqual(ended.map(({ id, cost }) => [id, cost]), [
      [lost.id, (receipt.gasUsed * receipt.effectiveGasPrice).toString()],
    ]);
    await run();
    assert.equal(f.chain.effects.broadcasts - sent, 1);
    assert.equal(await open(), 25, "the others hold later nonces and stay as they are");

    // The same from every minute a turn can start in. They repeat after 13.
    const first = now,
      needed: (number | string)[] = [];
    for (let minute = 0; minute < 13; minute++) {
      await db.prepare("UPDATE dance_outbox SET status='unknown' WHERE command_id=?").bind(lost.id).run();
      now = first + minute * 60_000;
      needed.push(await runsToEnd());
      assert.equal(await state(), status);
      assert.equal(await open(), 25);
    }
    assert.deepEqual([...needed].sort(), [...Array(10).fill(1), ...Array(3).fill(2)], "three of them need the second run");
    assert.equal(f.chain.effects.broadcasts - sent, 1, "and nothing is sent again");
  });

test("a fee is settled only for its own owner, also after a renewal", { timeout: 180_000 }, async (t) => {
  const { f, posting, confirm } = await site(t),
    read = await lostSong(f);
  await f.chain.nextRevision();
  const ports = posting(),
    grant = ports.ownerGrant!,
    held = await read(),
    sent = f.chain.effects.broadcasts;
  assert.equal(held?.status, "reserved");
  await assert.rejects(
    freeOutdatedNonce({ ...ports, ownerGrant: { ...grant, ownerWallet: web2Other.address.toLowerCase() as Address } }),
  );
  assert.equal(f.chain.effects.broadcasts, sent, "somebody else's fee");
  assert.deepEqual(await read(), held);

  const renewed = { ...ports, ownerGrant: { ...grant, validFrom: grant.validFrom + 1, expiresAt: grant.expiresAt + 1 } };
  const later = { clock: () => Date.now() + 300_000 };
  await freeOutdatedNonce(renewed, later);
  assert.equal(f.chain.effects.broadcasts - sent, 1);
  await confirm();
  await freeOutdatedNonce(renewed, later);
  assert.deepEqual(await read(), { status: "settled", period: held.period, phase: "failed" });
});

test("after a change of publisher the old address keeps its fee held", { timeout: 180_000 }, async (t) => {
  const { f, posting, confirm } = await site(t),
    read = await lostSong(f),
    ports = posting(),
    held = await read();
  await f.chain.nextRevision({ publisher: web2Other.address.toLowerCase() as Address });
  const sent = f.chain.effects.broadcasts;
  for (let run = 0; run < 2; run++) {
    await freeOutdatedNonce({ ...ports, config: f.chain.current(), beforeBroadcast: async () => {} });
    await confirm();
  }
  assert.equal(f.chain.effects.broadcasts, sent, "the new publisher cannot use up that nonce");
  assert.equal(held?.status, "reserved");
  assert.deepEqual(await read(), held, "nothing is settled without a receipt");
});
