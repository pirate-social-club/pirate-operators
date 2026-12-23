import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  STUDY_GRADER_V5_MIGRATION_NAME,
  STUDY_GRADER_V5_MIGRATION_SHA256,
} from "./web2-append-only-migrations.ts";

// Reviewed SQL pins from web2-append-only-migrations.ts, 0031_live_paid_orders.sql
// and 0032_drawing_sender.sql.
// The last field is the number of executable statements from split-migrations.py.
const study = [STUDY_GRADER_V5_MIGRATION_NAME, STUDY_GRADER_V5_MIGRATION_SHA256, 6] as const;
const live = ["0029_live.sql", "e542a5b0eca1c5734a0b4bacccdde3153eff23884b21c45e9b0a7effe7c9e936", 7] as const;
const quicknet = ["0030_quicknet.sql", "6e9a13bd6c7e98ceccf58b3e72428b22dde74903c83a397d08a93cbd3b030627", 3] as const;
const paid = ["0031_live_paid_orders.sql", "0fa100bde40788c658688a46a1caa6e74d8b38b7f50a4dd0318262ebbecb29f9", 1] as const;
const drawing = ["0032_drawing_sender.sql", "f92af483254919e72f6c7814fe9d2a551fbd1afcb92a3f27fc600ba3ee96fc07", 1] as const;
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

  // The drawing sender only ever follows Quicknet. Without 0030 it stays unplanned.
  const expected = Object.hasOwn(files, "sql/" + quicknet[0])
    ? [study, live, quicknet, paid, ...(Object.hasOwn(files, "sql/" + drawing[0]) ? [drawing] : [])]
    : [study, live, paid];
  // Compare both directions so unplanned files, including legacy Live, cannot hide.
  for (const path of Object.keys(files)) {
    if (/^sql\/[0-9]{4}_/.test(path) && path.slice(4, 8) >= "0025")
      assert(expected.some(([name]) => path === "sql/" + name), refusal);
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
    assert(entry && row.name === entry[0], refusal);
    const [name, pin, count] = entry;
    assert(Object.hasOwn(files, "sql/" + name) && files["sql/" + name] === pin &&
      row.sha256 === pin && typeof row.sql === "string" && hash(row.sql) === pin, refusal);
    assert(Array.isArray(row.statements) && row.statements.length === count &&
      row.statements.every((part: unknown, i: number) => typeof part === "string" &&
        part.trim().length > 0 && (i === count - 1 || part.endsWith(";"))) &&
      row.statements.join("") === row.sql, refusal);
  }
  assert(index === expected.length, refusal);
}
