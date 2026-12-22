/** Failure modes this file covers, written before the code:
 * - an upgrade strands a payment that was opened for the earlier wallet call;
 * - a payment that was never opened, is final or belongs to PayOnce blocks it;
 * - a site without prizes, or without the table, is blocked;
 * - missing, doubled or unreadable state counts as settled;
 * - only one of the two checks around the stop is there. */
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { requireNoOldRewardPayment } from "../deploy/linux/web2-reward-payment-state.ts";

type Policy = Parameters<typeof requireNoOldRewardPayment>[0];
const IN_FLIGHT = /^Error: web2_upgrade_old_reward_payment_in_flight$/;
const UNAVAILABLE = /^Error: web2_upgrade_reward_payment_state_unavailable$/;
const oldId = (((0x5052n << 176n) | 17n) << 64n).toString();
const payOnceId = ((0x5053n << 240n) | 17n).toString();

async function application(t: TestContext, rewardsTable = true) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reward-upgrade-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "database"), file = join(root, "d1", "application.sqlite");
  await mkdir(join(root, "d1"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF");
  for (const table of ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"])
    db.exec(`CREATE TABLE ${table} (id INTEGER)`);
  // The real table, with its own state check, from the shipped migration.
  const sql = await readFile("apps/community-wizard/infra/migrations/0011_manual_rewards.sql", "utf8");
  const table = /CREATE TABLE reward_payments \([\s\S]*?\n\);/.exec(sql);
  assert(table);
  if (rewardsTable) db.exec(table[0]);
  const policy = (change: object = { privatePractice: { rewards: {} } }, database: string | undefined = root) =>
    ({ graph: { stateRoots: { database } }, ...change }) as unknown as Policy;
  return {
    db, root, file, policy,
    check: (selected = policy()) => requireNoOldRewardPayment(selected),
    only(state: string, id: string, dispatchedAt: number | null) {
      db.exec("DELETE FROM reward_payments");
      db.prepare(`INSERT INTO reward_payments
        (payment_id,program_id,account_id,sender,recipient,amount_atomic,state,minimum_block,prepared_at,dispatch_at,guard_nonce)
        VALUES ('payment_001','program','account','0x33','0x55','1',?,'1',1,?,?)`).run(state, dispatchedAt, id);
    },
  };
}

test("an upgrade refuses an opened payment for the earlier wallet call", async t => {
  const f = await application(t);
  for (const state of ["awaiting_signature", "submitted", "review_required"]) {
    f.only(state, oldId, 2);
    await assert.rejects(f.check(), IN_FLIGHT, state);
    // The state alone is enough if the time was never stored.
    f.only(state, oldId, null);
    await assert.rejects(f.check(), IN_FLIGHT, state);
  }
  f.only("prepared", oldId, 2);
  await assert.rejects(f.check(), IN_FLIGHT);
  // Before activation the same selection is still a template.
  await assert.rejects(f.check(f.policy({ privatePracticeTemplate: { rewards: {} } })), IN_FLIGHT);
  // An ID that PayOnce did not make cannot be settled by it either.
  for (const id of ["0", "", "0x5053", ((0x5054n << 240n) | 17n).toString()]) {
    f.only("submitted", id, 2);
    await assert.rejects(f.check(), IN_FLIGHT, id);
  }
});

test("unopened, final and PayOnce payments do not block an upgrade", async t => {
  const f = await application(t);
  await f.check();
  f.only("prepared", oldId, null);
  await f.check();
  for (const state of ["confirmed", "cancelled"]) {
    f.only(state, oldId, 2);
    await f.check();
  }
  for (const state of ["prepared", "awaiting_signature", "submitted", "review_required", "confirmed", "cancelled"]) {
    f.only(state, payOnceId, 2);
    await f.check();
  }
  await (await application(t, false)).check();
});

test("reward payments are judged from exactly one readable application database", async t => {
  const f = await application(t);
  f.only("submitted", oldId, 2);
  // A site that never offered prizes is not read at all.
  await f.check(f.policy({}));
  await f.check(f.policy({ privatePractice: { learning: {} } }));
  await assert.rejects(f.check(f.policy(undefined, join(f.root, "absent"))), UNAVAILABLE);
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const second = join(f.root, "d1", "second.sqlite");
  await copyFile(f.file, second);
  await assert.rejects(f.check(), UNAVAILABLE);
  await writeFile(second, "not a database");
  await assert.rejects(f.check(), UNAVAILABLE);
  await rm(second);
  await assert.rejects(f.check(), IN_FLIGHT);
});

test("the upgrade checks reward payments before the stop and again before the backup", async () => {
  const source = await readFile("deploy/linux/web2-state-preserving-upgrade.ts", "utf8");
  const call = "await requireNoOldRewardPayment(priorPolicy);";
  const [first, second, ...more] = [...source.matchAll(new RegExp(call.replace(/[()]/g, "\\$&"), "g"))].map(match => match.index);
  const stop = source.indexOf('await advance("stopping", upgradeDigest)');
  const backup = source.indexOf('await advance("backing_up", upgradeDigest)');
  assert(first! > 0 && first! < stop && stop < second! && second! < backup && more.length === 0);
});
