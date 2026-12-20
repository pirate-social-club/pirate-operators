import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { communityMigrations } from "../harness/package-migrations.ts";

test("paid orders require explicit selection with Study v5 and fresh Live", async () => {
  const legacy = [
    "0025_live_swarm_publication.sql",
    "0026_live_broadcast_admission.sql",
    "0027_live_ingest_identity.sql",
  ];
  const study = "0028_study_grader_v5.sql",
    live = "0029_live.sql";
  const quicknet = "0030_quicknet.sql",
    paid = "0031_live_paid_orders.sql";
  const files = [paid, quicknet, live, study, ...legacy];
  const base = { rewards: true, ownerPublishing: true, v4: true, rewardClosure: true };
  const fresh = { ...base, liveSwarm: true, studyGraderV5: true };
  const selected = { ...fresh, livePaid: true };

  assert.deepEqual(communityMigrations(files, base), []);
  assert.deepEqual(communityMigrations(files, { ...base, liveSwarm: true }), legacy);
  assert.deepEqual(communityMigrations(files, fresh), [study, live]);
  assert.deepEqual(communityMigrations(files, { ...fresh, quicknet: true }), [study, live, quicknet]);
  assert.deepEqual(communityMigrations(files, selected), [study, live, paid]);
  assert.deepEqual(communityMigrations(files, { ...selected, quicknet: true }), [study, live, quicknet, paid]);
  for (const flag of ["liveSwarm", "studyGraderV5"]) {
    assert.throws(
      () => communityMigrations(files, { ...selected, [flag]: false }),
      /live_paid_schema_required/,
    );
  }
  for (const missing of [study, live, paid]) {
    assert.throws(
      () =>
        communityMigrations(
          files.filter((p) => p !== missing),
          selected,
        ),
      /live_paid_schema_required/,
    );
  }

  // Pin the ledger definition used by the release builder.
  const sql = await readFile(new URL("../apps/community-wizard/infra/migrations/" + paid, import.meta.url));
  assert.equal(
    createHash("sha256").update(sql).digest("hex"),
    "0fa100bde40788c658688a46a1caa6e74d8b38b7f50a4dd0318262ebbecb29f9",
  );
});
