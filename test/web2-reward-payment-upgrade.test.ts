/** Failure modes this file covers, written before the code:
 * - an upgrade strands a payment that was opened for the earlier wallet call;
 * - a payment that was never opened, is final or belongs to PayOnce blocks it;
 * - a site without prizes, or without the table, is blocked;
 * - missing, doubled or unreadable state counts as settled;
 * - `community-upgrade` learns of it only after the stop, or under another name;
 * - only one of the two checks around the stop is there. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { signRecord } from "../deploy/linux/installed-records.ts";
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
  const quicknetSql = await readFile("apps/community-wizard/infra/migrations/0030_quicknet.sql", "utf8");
  const intentsSql = await readFile("apps/community-wizard/infra/migrations/0032_drawing_sender.sql", "utf8");
  const grab = (source: string, name: string) => {
    const match = new RegExp(`CREATE TABLE ${name} \\([\\s\\S]*?\\n\\);`).exec(source);
    assert(match, name);
    return match[0];
  };
  if (rewardsTable) {
    for (const ddl of [grab(sql, "reward_offers"), grab(sql, "reward_credits"), grab(sql, "reward_payments"),
      grab(quicknetSql, "reward_anchor_slots"), grab(intentsSql, "reward_drawing_intents")]) db.exec(ddl);
  }
  const policy = (change: object = { privatePractice: { rewards: {} } }, database: string | undefined = root) =>
    ({ target: { maintenanceDirectory: dir }, graph: { stateRoots: { database } }, ...change }) as unknown as Policy;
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

test("community-upgrade asks the same question of the installed site", async t => {
  const f = await application(t);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "site", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const signed = (body: object) => signRecord(body, trust, privateKey.export({ format: "der", type: "pkcs8" }));
  const folder = join(f.root, "../site"), service = join(folder, "service.json");
  await mkdir(join(folder, "service-secrets"), { recursive: true, mode: 0o700 });
  await writeFile(service, JSON.stringify({ trust, release: signed({ root: "/srv/release" }) }), { mode: 0o600 });
  await writeFile(join(folder, "service-secrets/backend.json"), JSON.stringify({ bindingPolicy: signed({
    target: { maintenanceDirectory: folder }, graph: { releaseRoot: "/srv/release", stateRoots: { database: f.root } }, privatePractice: { rewards: {} },
  }) }), { mode: 0o600 });
  const ask = async () => {
    const going = promisify(execFile)(process.execPath, ["deploy/linux/web2-upgrade-host-facts.ts", "reward-payments"]);
    going.child.stdin!.end(JSON.stringify({ service }));
    return JSON.parse((await going).stdout);
  };
  f.only("submitted", oldId, 2);
  assert.deepEqual(await ask(), { code: "web2_upgrade_old_reward_payment_in_flight" });
  f.only("confirmed", oldId, 2);
  assert.deepEqual(await ask(), { code: null });
  f.db.exec("DROP TABLE _pirate_web2_schema");
  assert.deepEqual(await ask(), { code: "web2_upgrade_reward_payment_state_unavailable" });
});

test("the upgrade checks reward payments before the stop and again before the backup", async () => {
  const source = await readFile("deploy/linux/web2-state-preserving-upgrade.ts", "utf8");
  const call = "await requireNoOldRewardPayment(priorPolicy);";
  const [first, second, ...more] = [...source.matchAll(new RegExp(call.replace(/[()]/g, "\\$&"), "g"))].map(match => match.index);
  const stop = source.indexOf('await advance("stopping", upgradeDigest)');
  const backup = source.indexOf('await advance("backing_up", upgradeDigest)');
  assert(first! > 0 && first! < stop && stop < second! && second! < backup && more.length === 0);
});

test("an upgrade refuses a drawing that closes within 60 minutes or is being opened, sealed, or drawn", async t => {
  const f = await application(t);
  const now = 1_800_000_000_000;
  const delayMs = 30 * 60 * 1000;
  const quicknetPolicy = f.policy({ privatePractice: { rewards: { profile: { mode: "quicknet-6343", quicknet: { delayMs } } } } });
  const roundFor = (cutoffAt: number) => String(1n + (BigInt(cutoffAt + delayMs) - 1_692_803_367_000n + 2999n) / 3000n);
  const revealFor = (round: string) => 1_692_803_367_000 + 3000 * (Number(round) - 1);
  const clear = () => {
    for (const table of ["reward_drawing_intents", "reward_anchor_slots", "reward_offers", "reward_credits"])
      f.db.exec(`DELETE FROM ${table}`);
  };
  const putOffer = (id: string, state: string, opensAt: number, cutoffAt: number, settlement: string | null = null) => {
    const round = roundFor(cutoffAt);
    f.db.prepare(`INSERT INTO reward_offers
      (program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,settlement_evidence)
      VALUES ('p1',?,?,'song',?,?,'0xopen','[]','input','{}',?,?)`).run(id, round, cutoffAt, opensAt, state, settlement);
    return round;
  };
  const putSlot = (id: string, openingHash: string | null, sealHash: string | null) =>
    f.db.prepare(`INSERT INTO reward_anchor_slots
      (sender,program_id,offer_id,commitment,opening_nonce,seal_nonce,opening_hash,seal_hash)
      VALUES ('0x11','p1',?,'0xcomm','1','2',?,?)`).run(id, openingHash, sealHash);
  const putIntent = (id: string, kind: string, nonce: string, terms: object | null) =>
    f.db.prepare(`INSERT INTO reward_drawing_intents
      (sender,nonce,program_id,offer_id,kind,commitment,terms_json,hash,raw,prepared_at)
      VALUES ('0x11',?,'p1',?,?,'0xcomm',?,?, '0x02', 1)`).run(nonce, id, kind, terms ? JSON.stringify(terms) : null, `0x${kind}${nonce}`);

  // 1. Open drawing closing later than 60 minutes, plus unclaimed prize on a settled drawing -> allowed.
  clear();
  const farCutoff = now + 60 * 60 * 1000 + 1;
  putOffer("far", "open", now - 60_000, farCutoff);
  putSlot("far", "0xopen", null);
  putOffer("settled", "settled", now - 7_200_000, now - 3_600_000, '{"seal":{}}');
  f.db.prepare(`INSERT INTO reward_credits
    (credit_id,program_id,offer_id,account_id,wallet,amount_atomic,claim_state)
    VALUES ('cred_1','p1','settled','acc_1','0x22','500','unclaimed')`).run();
  await requireNoOldRewardPayment(quicknetPolicy, now);

  // 2. Disposed missed drawing in reward_anchor_slots -> allowed.
  clear();
  putOffer("missed", "no_prize", now - 7_200_000, now - 3_600_000,
    JSON.stringify({ schema: "pirate.group-missed/1", commitment: "0xcomm", first: { nonce: "1" }, second: { nonce: "2" } }));
  putSlot("missed", "0xopen", null);
  await requireNoOldRewardPayment(quicknetPolicy, now);

  // 3. Open drawing closing within 60 minutes (boundary exact 60m and 30m) -> refused with wait time.
  for (const lead of [60 * 60 * 1000, 30 * 60 * 1000]) {
    clear();
    const cutoff = now + lead;
    const round = putOffer("soon", "open", now - 60_000, cutoff);
    putSlot("soon", "0xopen", null);
    const expected = new Date(revealFor(round) + 2 * 60 * 1000).toISOString();
    await assert.rejects(
      requireNoOldRewardPayment(quicknetPolicy, now),
      new RegExp(`^Error: web2_upgrade_reward_drawing_closing_soon: wait until ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
  }

  // 4. Drawing being opened (with terms_json, far cutoff vs short cutoff vs missed opening, and without intents).
  clear();
  const opensAt = now + 20 * 60 * 1000;
  const openFarCutoff = opensAt + 90 * 60 * 1000;
  putSlot("opening", null, null);
  putIntent("opening", "open", "1", { opensAt, cutoffAt: openFarCutoff, drawingId: roundFor(openFarCutoff) });
  await assert.rejects(
    requireNoOldRewardPayment(quicknetPolicy, now),
    new RegExp(`^Error: web2_upgrade_reward_drawing_opening: wait until ${new Date(opensAt).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  );

  clear();
  const shortCutoff = opensAt + 30 * 60 * 1000;
  const shortRound = roundFor(shortCutoff);
  putSlot("opening-short", null, null);
  putIntent("opening-short", "open", "1", { opensAt, cutoffAt: shortCutoff, drawingId: shortRound });
  await assert.rejects(
    requireNoOldRewardPayment(quicknetPolicy, now),
    new RegExp(`^Error: web2_upgrade_reward_drawing_opening: wait until ${new Date(revealFor(shortRound) + 2 * 60 * 1000).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  );

  clear();
  putSlot("opening-manual", null, null);
  await assert.rejects(requireNoOldRewardPayment(quicknetPolicy, now), /^Error: web2_upgrade_reward_drawing_opening$/);

  // 5. Drawing being sealed (open past cutoff, closed without settlement_evidence, or seal intent stored).
  clear();
  const sealingCutoff = now - 60_000;
  const sealingRound = putOffer("sealing", "closed", now - 3_600_000, sealingCutoff, null);
  putSlot("sealing", "0xopen", null);
  await assert.rejects(
    requireNoOldRewardPayment(quicknetPolicy, now),
    new RegExp(`^Error: web2_upgrade_reward_drawing_sealing: wait until ${new Date(revealFor(sealingRound) + 2 * 60 * 1000).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  );

  clear();
  const overdueCutoff = now - 60 * 60 * 1000;
  putOffer("overdue", "open", now - 7_200_000, overdueCutoff, null);
  await assert.rejects(requireNoOldRewardPayment(quicknetPolicy, now), /^Error: web2_upgrade_reward_drawing_sealing$/);

  // 6. Drawing sealed and awaiting draw (closed with settlement_evidence) -> refused with wait time.
  clear();
  const drawnCutoff = now - 5 * 60 * 1000;
  const drawnRound = putOffer("awaiting", "closed", now - 3_600_000, drawnCutoff, '{"seal":{"transactionHash":"0xseal"}}');
  putSlot("awaiting", "0xopen", "0xseal");
  await assert.rejects(
    requireNoOldRewardPayment(quicknetPolicy, now),
    new RegExp(`^Error: web2_upgrade_reward_drawing_awaiting_draw: wait until ${new Date(revealFor(drawnRound) + 2 * 60 * 1000).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  );

  // 7. Facts helper returns code and ISO until timestamp.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "site", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const signed = (body: object) => signRecord(body, trust, privateKey.export({ format: "der", type: "pkcs8" }));
  const folder = join(f.root, "../site-draw"), service = join(folder, "service.json");
  await mkdir(join(folder, "service-secrets"), { recursive: true, mode: 0o700 });
  await writeFile(service, JSON.stringify({ trust, release: signed({ root: "/srv/release" }) }), { mode: 0o600 });
  await writeFile(join(folder, "service-secrets/backend.json"), JSON.stringify({ bindingPolicy: signed({
    target: { maintenanceDirectory: folder }, graph: { releaseRoot: "/srv/release", stateRoots: { database: f.root } },
    privatePractice: { rewards: { profile: { mode: "quicknet-6343", quicknet: { delayMs } } } },
  }) }), { mode: 0o600 });
  clear();
  const liveNow = Date.now();
  const liveRound = putOffer("live-soon", "open", liveNow - 60_000, liveNow + 15 * 60 * 1000);
  const going = promisify(execFile)(process.execPath, ["deploy/linux/web2-upgrade-host-facts.ts", "reward-payments"]);
  going.child.stdin!.end(JSON.stringify({ service }));
  assert.deepEqual(JSON.parse((await going).stdout), {
    code: "web2_upgrade_reward_drawing_closing_soon",
    until: new Date(revealFor(liveRound) + 2 * 60 * 1000).toISOString(),
  });
});
