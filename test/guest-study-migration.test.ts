// Actual pinned Alchemy parser/executor over local workerd D1. No deployment,
// provider, browser or network credential is involved.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { Miniflare } from "miniflare";
import {
  communityMigrations,
  GUEST_STUDY_MIGRATION,
} from "../harness/package-migrations.ts";
import {
  ownerMigrationRecords,
  applyOwnerMigrationRecords,
  ownerMigrationLedger,
} from "./owner-publishing-migration-fixture.ts";

const base = "apps/community-wizard/infra/migrations/";
async function fixture() {
  const runtime = new Miniflare({
    modules: true,
    script:
      "export default {fetch(){return new Response('guest migration fixture')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  const db = await runtime.getD1Database("DB");
  return { db, dispose: () => runtime.dispose() };
}
async function records() {
  const names = (await readdir(new URL("../" + base, import.meta.url)))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
  assert.deepEqual(
    names.map((name) => Number(name.slice(0, 4))),
    Array.from({ length: 23 }, (_, index) => index + 1),
  );
  return ownerMigrationRecords(names.map((name) => base + name));
}
const guestTable = async (db: D1Database) =>
  !!(await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='guest_study_bearers'",
    )
    .first());

test("guest bearer migration appends to Linux selections and leaves hosted history intact", async () => {
  const names = (await readdir(new URL("../" + base, import.meta.url))).sort();
  for (const selected of [
    { rewards: false, ownerPublishing: false, v4: false },
    {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    },
  ]) {
    const baseline = communityMigrations(names, selected);
    assert.equal(baseline.includes(GUEST_STUDY_MIGRATION), false);
    assert.equal(
      names.filter((name) => name === GUEST_STUDY_MIGRATION).length,
      1,
    );
    assert.deepEqual(communityMigrations(names, { ...selected, guestStudy: true }), [
      ...baseline,
      GUEST_STUDY_MIGRATION,
    ]);
  }
});

test(
  "actual Alchemy fresh and existing installed upgrades apply guest storage once and preserve prior rows",
  { timeout: 30000 },
  async () => {
    const all = await records();
    assert.equal(all.at(-1)!.name, GUEST_STUDY_MIGRATION);
    {
      const f = await fixture();
      try {
        await applyOwnerMigrationRecords(f.db, all);
        assert.equal(await guestTable(f.db), true);
        assert.equal((await ownerMigrationLedger(f.db)).length, 23);
        assert.equal(
          await f.db
            .prepare("SELECT count(*) n FROM setup_schema WHERE version=23")
            .first<number>("n"),
          1,
        );
        const ledger = await ownerMigrationLedger(f.db);
        await applyOwnerMigrationRecords(f.db, all);
        assert.deepEqual(await ownerMigrationLedger(f.db), ledger);
      } finally {
        await f.dispose();
      }
    }
    {
      const f = await fixture();
      try {
        await applyOwnerMigrationRecords(f.db, all.slice(0, 22));
        await f.db.batch([
          f.db.prepare(
            "INSERT INTO community_accounts VALUES('retained-guest-migration-account','retained-author',10)",
          ),
          f.db.prepare(
            "INSERT INTO learning_settings VALUES('retained-guest-migration-account',100,100,NULL)",
          ),
        ]);
        const before = (
          await f.db.prepare("SELECT * FROM community_accounts").all()
        ).results;
        assert.equal(await guestTable(f.db), false);
        await applyOwnerMigrationRecords(f.db, all);
        assert.equal(await guestTable(f.db), true);
        assert.deepEqual(
          (await f.db.prepare("SELECT * FROM community_accounts").all()).results,
          before,
        );
        assert.equal((await ownerMigrationLedger(f.db)).length, 23);
        assert.deepEqual(
          (await f.db.prepare("PRAGMA foreign_key_check").all()).results,
          [],
        );
      } finally {
        await f.dispose();
      }
    }
  },
);
