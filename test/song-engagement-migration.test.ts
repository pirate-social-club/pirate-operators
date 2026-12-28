import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  REVIEWED_APPEND_ONLY_MIGRATIONS,
  SONG_ENGAGEMENT_MIGRATION,
  validateAppendOnlyMigrationTransition,
  type MigrationPlanEntry,
} from "../deploy/linux/web2-append-only-migrations.ts";
import { hash } from "../deploy/linux/backend-state.ts";
import { composeHost } from "../deploy/linux/web2-host-compose.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { installationMigrationSelection } from "../harness/linux-full-target/build-local-installation.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { songMigrations as plan, writeSongPlan } from "./fixtures/web2-song-migrations.ts";
import { makeUpMigration } from "./fixtures/web2-next-migration.ts";

// A shared directory can change older publishing plans, omit the current song
// schema, fill a historical gap, or lose an entry after the song migration.
const directory = "apps/community-wizard/infra/migrations";
const files = readdirSync(directory);
const song = "0033_song_engagement.sql", order = "0034_song_publication_order.sql";
const base = { rewards: true, ownerPublishing: true, v4: true, rewardClosure: true, media: true, dance: true };
const web2 = installationMigrationSelection(base, { profile: "web2-first-song/1" });

test("the shared directory preserves the exact rewards and publishing inventories", () => {
  const common = files.filter(name => /^00(0[1-9]|10)_/.test(name)).sort();
  const shared = ["0019_community_profiles.sql", "0024_reward_claim_expiry.sql"];
  const rewards = { rewards: true, ownerPublishing: false, v4: false };
  assert.deepEqual(communityMigrations(files, rewards), [...common, "0011_manual_rewards.sql", ...shared]);
  assert.deepEqual(communityMigrations(files, { ...rewards, ownerPublishing: true }),
    [...common, "0011_manual_rewards.sql", "0012_owner_budget_windows.sql", ...shared]);
  for (const selected of [base, { ...base, studyGraderV5: false }, { ...base, liveSwarm: true }])
    assert(!communityMigrations(files, selected).some(name => name === song || name === order));
});

test("fresh Web2 without optional services selects the reviewed song migrations but cannot retrofit earlier options", async () => {
  const historical = plan(communityMigrations(files.filter(name => name < "0033"), web2));
  assert.equal(historical.at(-1)?.name, "0028_study_grader_v5.sql");
  const fresh = plan(communityMigrations(files, web2));
  const rows = fresh.filter(row => row.name >= "0033");
  assert.deepEqual(rows.map(row => [row.name, row.sha256, row.statements.length]),
    [[song, SONG_ENGAGEMENT_MIGRATION.sha256, 6],
      [order, REVIEWED_APPEND_ONLY_MIGRATIONS.find(row => row.name === order)?.sha256, 1]]);
  assert.deepEqual(fresh, [...historical, ...rows]);
  assert.equal((await validateAppendOnlyMigrationTransition(fresh, fresh)).mode, "same_schema");
  await assert.rejects(validateAppendOnlyMigrationTransition(historical, fresh),
    /web2_upgrade_unreviewed_migration_append_profile/);
  const withLive = plan(communityMigrations(files, { ...web2, liveSwarm: true }));
  await assert.rejects(validateAppendOnlyMigrationTransition(fresh, withLive),
    /web2_upgrade_migration_not_pure_append/);
});

// The producer and host can agree on an omission, an alias or changed bytes.
// A correct file hash can also conceal a different executable split.
test("current Web2 build and host reject incomplete song inventories without a services entry", async t => {
  const tools = await realpath(await mkdtemp(join(tmpdir(), "song-plan-")));
  t.after(() => rm(tools, { recursive: true, force: true }));
  const migrations = plan(communityMigrations(files, web2));
  const first = migrations.find(row => row.name === "0002_first_song.sql")!;
  const current = migrations.find(row => row.name === song)!;
  const without = migrations.filter(row => row !== current);
  const alias = { ...current, name: "0033_other.sql" };
  const change = (row: MigrationPlanEntry, patch: Partial<MigrationPlanEntry>) =>
    migrations.map(item => item === row ? { ...row, ...patch } : item);
  const altered = (row: MigrationPlanEntry) =>
    change(row, { sql: " " + row.sql, sha256: hash(" " + row.sql),
      statements: row.statements.map((part, i) => i ? part : " " + part) });
  const [one, two, ...rest] = current.statements;
  const refused = [
    without, change(current, alias), [...migrations, alias], [...migrations, current],
    migrations.filter(row => row !== first), [...without.filter(row => row !== first), current, first],
    altered(first), altered(current), change(current, { sha256: hash("different") }),
    change(current, { sql: current.sql + " " }), change(current, { statements: [current.sql] }),
    change(current, { statements: [one + two, "", ...rest] }),
    change(current, { statements: [one + "\n", two.slice(1), ...rest] }),
    change(current, { statements: [two, one, ...rest] }),
  ];
  const build = (migrationPlan: MigrationPlanEntry[]) => buildCompleteLinuxArtifacts({
    profile: "web2-first-song/1", web2Schema: {}, migrations: web2, migrationPlan, actorModules: [],
    sourceRoot: tools, output: tools + "-out", esbuildCLI: join(tools, "missing-compiler"),
  } as unknown as Parameters<typeof buildCompleteLinuxArtifacts>[0]);
  const communityId = h("c"), services = await hostServicesFixture(communityId, []);
  const compose = async (rows: MigrationPlanEntry[], inventory = rows) => composeHost({
    facts: { schema: "pirate.web2-host-facts/1", hostname: "community.example", features: [], paths: { tools } },
    identities: { hostname: "community.example", communityId }, services,
    bootstrap: { files: await writeSongPlan(tools, rows, inventory) },
  } as unknown as Parameters<typeof composeHost>[0]);
  // A valid plan reaches the absent compiler. No release is built here.
  await assert.rejects(build(migrations), { code: "ENOENT", path: join(tools, "missing-compiler") });
  const reason = /host_setup_song_engagement_migration_required/;
  for (const rows of refused) {
    await assert.rejects(build(rows), /web2_song_engagement_migration_required/);
    await assert.rejects(compose(rows), reason);
  }
  await assert.rejects(compose(without, migrations), reason);
  await assert.rejects(compose(migrations, without), reason);
  await assert.rejects(compose(migrations, [...migrations, alias]), reason);
  await assert.rejects(compose(migrations, altered(first)), reason);
  await assert.rejects(compose(migrations, altered(current)), reason);
});

test("a populated 0032 installation gains only empty song tables and retains the next migration for review", async t => {
  const full = { ...web2, privateDance: true, liveSwarm: true, livePaid: true, quicknet: true, drawingSender: true };
  const prior = plan(communityMigrations(files.filter(name => name < "0033"), full));
  assert.equal(prior.at(-1)?.name, "0032_drawing_sender.sql");
  const current = plan(communityMigrations(files, full));
  const step = await validateAppendOnlyMigrationTransition(prior, current);
  assert.equal(step.profileId, "append-0033-0034-v1");
  assert.deepEqual(step.appended.map(row => row.name), [song, order]);
  await assert.rejects(validateAppendOnlyMigrationTransition(prior, [...current, ...step.appended]),
    /web2_upgrade_migration_not_pure_append/);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const row of prior) db.exec(row.sql);
  db.exec("INSERT INTO community_accounts VALUES ('existing','author',1)");
  const accounts = db.prepare("SELECT * FROM community_accounts");
  const saved = accounts.all();
  for (const sql of step.appended.flatMap(row => row.statements)) db.exec(sql);
  assert.deepEqual(accounts.all(), saved);
  assert.deepEqual(db.prepare("SELECT * FROM song_memberships").all(), []);
  assert.deepEqual(db.prepare("SELECT * FROM song_participants").all(), []);

  const { migration } = makeUpMigration("live_paid_orders");
  assert.deepEqual(communityMigrations([migration.name, song], base), [migration.name]);
  const future = communityMigrations([migration.name, ...files], full);
  assert.deepEqual(future, [...current.map(row => row.name), migration.name]);
  await assert.rejects(validateAppendOnlyMigrationTransition(current, [...current, migration]),
    /web2_upgrade_unreviewed_migration_append_profile/);
});
