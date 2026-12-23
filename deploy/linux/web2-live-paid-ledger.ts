import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  REVIEWED_APPEND_ONLY_MIGRATIONS,
  STUDY_GRADER_V5_MIGRATION_NAME,
} from "./web2-append-only-migrations.ts";

const REQUIRED = [STUDY_GRADER_V5_MIGRATION_NAME, "0029_live.sql", "0031_live_paid_orders.sql"];
const refusal = "web2_live_paid_ledger_required";
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** Caller supplies the verified bootstrap inventory and original migration-plan.json bytes.
 * This checks fresh schema evidence only. It grants no runtime authority. */
export function requireFreshLivePaidLedger(
  generation: number,
  files: Readonly<Record<string, string>>,
  planBytes: Uint8Array,
): void {
  assert(generation === 1, refusal);
  requirePaidLivePlan(files, planBytes);
}

export function requirePaidLivePlan(files: Readonly<Record<string, string>>, planBytes: Uint8Array): void {
  assert(Object.hasOwn(files, "migration-plan.json") &&
    hash(planBytes) === files["migration-plan.json"], refusal);
  let plan;
  try {
    plan = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(planBytes));
  } catch {
    throw new Error(refusal);
  }
  assert(plan?.schema === "pirate.linux-migration-plan/1" && Array.isArray(plan.migrations), refusal);

  // What this release has of the reviewed migrations after 0025. One whose need
  // is missing stays unplanned, as the drawing sender without Quicknet.
  const has = (name: string) => Object.hasOwn(files, "sql/" + name);
  const expected = REVIEWED_APPEND_ONLY_MIGRATIONS.filter(({ name, needs = [] }) => name >= "0025" &&
    (REQUIRED.includes(name) || has(name) && needs.every(need => need < "0025" || has(need))));
  // Compare both directions so unplanned files, including legacy Live, cannot hide.
  for (const path of Object.keys(files)) {
    if (/^sql\/[0-9]{4}_/.test(path) && path.slice(4, 8) >= "0025")
      assert(expected.some(({ name }) => path === "sql/" + name), refusal);
  }

  let previous = -1;
  let index = 0;
  for (const row of plan.migrations) {
    assert(typeof row?.name === "string" && /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(row.name), refusal);
    const version = Number(row.name.slice(0, 4));
    assert(version > previous, refusal);
    previous = version;
    if (version < 25) continue;
    const entry = expected[index++];
    assert(entry && row.name === entry.name, refusal);
    const { name, sha256: pin, statements: count } = entry;
    assert(Object.hasOwn(files, "sql/" + name) && files["sql/" + name] === pin &&
      row.sha256 === pin && typeof row.sql === "string" && hash(row.sql) === pin, refusal);
    assert(Array.isArray(row.statements) && row.statements.length === count &&
      row.statements.every((part: unknown, i: number) => typeof part === "string" &&
        part.trim().length > 0 && (i === count - 1 || part.endsWith(";"))) &&
      row.statements.join("") === row.sql, refusal);
  }
  assert(index === expected.length, refusal);
}
