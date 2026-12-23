// How the held-gate alert could go wrong:
//  1. a gate that blocks every community is noticed only by a waiting creator
//  2. the alert is lost with a log line, a restart or a failed log sink
//  3. it fires for a gate that moves normally, or restarts its clock each minute
//  4. it repeats every minute, or falls silent while the gate is still held
//  5. it carries a community, an answer, a credential or a provider identifier
//  6. a failing alert stops recovery, or a failing queue stops the alert
//  7. a blocked catalog with no song at the gate raises nothing
//  8. an installed database loses its saved state, or its first migration changes
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "../harness/local-miniflare.ts";
import { recognitionMigrations } from "../harness/managed-web2-operations.ts";
import { runAlchemyD1Migrations } from "./fixtures/alchemy-d1-migrations.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const events = (s: StallFixture) => s.read("gate_events");

test("a gate held for more than ten minutes raises one redacted alert that survives a restart, then one each hour", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    // Changed: a 503 or code 2004 no longer keeps a song at the gate; HTTP 403 still does.
    s.identify.push(Response.json({ status: { code: 2004, msg: "private provider text" } }, { status: 403 }));
    const song = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(song.id);
    await s.f.runShared(other.id);
    const tick = async (n: number) => { s.clock.offset += minutes(n); await s.f.recoverShared(); };
    await tick(0);
    await tick(9);
    assert.deepEqual([s.alerts, await events(s)], [[], []]);
    s.f.restart();
    await tick(2);
    const [alert, ...more] = s.alerts;
    assert.equal(more.length, 0);
    assert.deepEqual({ ...alert, heldMs: 0 }, { event: "recognition_gate_alert", reservationId: song.id,
      status: "resolvable", reason: "identification_inconclusive", heldMs: 0 });
    assert.ok(alert!.heldMs >= minutes(11) && alert!.heldMs < minutes(12));
    const [row, ...rest] = await events(s);
    assert.equal(rest.length, 0);
    assert.deepEqual([row!.kind, row!.holder, row!.reason, row!.actor_role, row!.held_ms], ["alert", song.id, "identification_inconclusive", "service", alert!.heldMs]);
    const text = JSON.stringify([alert, row]);
    for (const secret of [song.intent.communityId, song.intent.communityOrigin, song.intent.creatorKey, song.intent.audioSha256, "private provider text", "fixture-key", "explicit-fixture-token"])
      assert.ok(!text.includes(String(secret)));
    for (let i = 0; i < 5; i++) await tick(10);
    assert.equal(s.alerts.length, 1);
    await tick(11);
    assert.deepEqual([s.alerts.length, (await events(s)).length], [2, 2]);
    // Saved history cannot be rewritten.
    await assert.rejects(s.f.db.prepare("DELETE FROM shared_recognition_gate_events").run());
    await assert.rejects(s.f.db.prepare("UPDATE shared_recognition_gate_events SET reason='x'").run());
  } finally { await s.f.dispose(); }
});

test("the next song at the gate starts its own ten minutes, and an open gate raises nothing", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    // Changed: a 503 or code 2004 no longer keeps a song at the gate; HTTP 403 still does.
    s.identify.push(html(403));
    const song = await s.song();
    await s.f.recoverShared();
    s.clock.offset += minutes(20);
    await s.f.recoverShared();
    assert.equal(s.alerts.length, 0, "a song waiting behind an open gate does not hold it");
    await s.f.runShared(song.id);
    await s.f.recoverShared();
    assert.equal(s.alerts.length, 0);
    s.clock.offset += minutes(11);
    await s.f.recoverShared();
    assert.deepEqual(s.alerts.map(a => a.reason), ["identification_inconclusive"]);
  } finally { await s.f.dispose(); }
});

test("neither a queue outage nor a missing alert table stops the other half", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    // Changed: a 503 or code 2004 no longer keeps a song at the gate; HTTP 403 still does.
    s.identify.push(Response.json({ status: { code: 2004 } }, { status: 403 }));
    const song = await s.song();
    await s.f.runShared(song.id);
    await s.f.recoverShared();
    s.clock.offset += minutes(11);
    s.f.flags.queueOutage = true;
    await assert.rejects(s.f.recoverShared());
    assert.equal(s.alerts.length, 1);
    s.f.flags.queueOutage = false;
    await s.f.db.prepare("DROP TABLE shared_recognition_gate_watch").run();
    s.f.wakes.length = 0;
    await s.f.recoverShared();
    assert.ok(s.f.wakes.some(w => w.kind === "reservation" && w.reservationId === song.id));
    assert.equal(s.failures.at(-1)!.stage, "gate_watch");
  } finally { await s.f.dispose(); }
});

test("a catalog blocked with no song at the gate is also reported", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(html(502));
    const song = await s.song();
    await s.f.runShared(song.id);
    await s.f.runRecording(String((await s.read("recordings"))[0]!.recording_id));
    await s.f.db.prepare("UPDATE shared_recognition_original_gate SET reservation_id=NULL").run();
    await s.f.recoverShared();
    s.clock.offset += minutes(11);
    await s.f.recoverShared();
    assert.deepEqual(s.alerts.map(a => [a.reservationId, a.status, a.reason]), [[null, "blocked", "catalog_unsettled"]]);
  } finally { await s.f.dispose(); }
});

test("an installed recognition database gains the history as a second migration and keeps its first", { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "recognition-migrations-"));
  const mf = new Miniflare({ modules: true, script: "export default {}", compatibilityDate: "2026-08-06", d1Databases: ["DB"] });
  t.after(async () => { await mf.dispose(); await rm(root, { recursive: true, force: true }); });
  const db = await mf.getD1Database("DB"), first = { recognitionMigrationName: "0001_shared_recognition.sql" };
  const apply = async (names: ReturnType<typeof recognitionMigrations>) => {
    for (const { name, source } of names) await copyFile(source, join(root, name));
    await runAlchemyD1Migrations(db, root);
    return (await db.prepare("SELECT name,hash FROM __alchemy_migrations ORDER BY id").all<{ name: string; hash: string }>()).results;
  };
  // A package built before the history existed names one migration.
  const before = await apply(recognitionMigrations(first));
  assert.deepEqual(before.map(m => m.name), [first.recognitionMigrationName]);
  await db.prepare("INSERT INTO shared_recognition_original_gate VALUES('installed','0xsong')").run();
  const after = await apply(recognitionMigrations({ ...first, recognitionOperationsMigrationName: "0002_recognition_operations.sql" }));
  assert.deepEqual([after[0], after.map(m => m.name)], [before[0], [first.recognitionMigrationName, "0002_recognition_operations.sql"]]);
  assert.deepEqual((await db.prepare("SELECT * FROM shared_recognition_original_gate").all()).results, [{ namespace: "installed", reservation_id: "0xsong" }]);
  assert.deepEqual((await db.prepare("SELECT * FROM shared_recognition_gate_events").all()).results, []);
});
