import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CURRENT_RETURN, currentReturn, permitDigest, validDigest } from "../../services/return-marker.ts";
import type { D1Database } from "@cloudflare/workers-types";
import { CommunityError } from "../../packages/community/common.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, type Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { canonicalPublicKeyIdentity, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { selectWeb2PrivateDance, validateWeb2SchemaPlan, type Web2SchemaPlan } from "./web2-initialization.ts";

/** Allows one copy to come back on one machine. The community issuer signs it.
 * The copy holds that key, so this stops accidents, not somebody with the copy. */
export interface CommunityReturn {
  schema: "pirate.web2-community-return/1";
  installationId: string;
  durableScope: string;
  communityId: string;
  /** SHA-256 of the copy that was brought back. */
  copySha256: string;
  /** The plan in that copy. Only this one may be replaced. */
  originalDigest: string;
  /** The new machine. The record is worth nothing on another one. */
  hostFingerprint: string;
}
/** Whether this machine is the one that takes this community back. Such a site
 * can have Study, Karaoke and Dance on the chain before its first plan. Throws
 * on a record that the community's issuer did not sign. */
export async function returnPermitted(plans: string, trust: TrustAnchor,
  site: Pick<CommunityReturn, "installationId" | "durableScope" | "communityId" | "hostFingerprint">) {
  const permit = await readPrivateJSON<SignedRecord<CommunityReturn>>(join(plans, "web2-return.json")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!permit) return false;
  const body = verifyRecord(permit, trust);
  return body.schema === "pirate.web2-community-return/1" && body.installationId === site.installationId &&
    body.durableScope === site.durableScope && body.communityId === site.communityId && body.hostFingerprint === site.hostFingerprint;
}
export interface ReturnMigrationPlan {
  releaseSha256: string;
  migrations: { name: string; sha256: string }[];
  web2Schema: Web2SchemaPlan;
}
export type CopyReleaseNoteState = "missing" | "damaged";
export interface ReturnReleaseWarning {
  copyRelease: CopyReleaseNoteState;
  thisRelease: string;
  copyReleaseSha256?: string;
  thisReleaseSha256?: string;
}
export interface ReturnReleaseCheck {
  ok: boolean;
  copyRelease: string | null;
  copyReleaseState?: CopyReleaseNoteState;
  thisRelease: string | null;
  warning?: ReturnReleaseWarning;
}
export function otherReleaseError(check: Pick<ReturnReleaseCheck, "copyRelease" | "copyReleaseState" | "thisRelease">) {
  return new CommunityError("community_return_other_release", 409, {
    copyRelease: check.copyRelease ?? check.copyReleaseState ?? "missing",
    thisRelease: check.thisRelease ?? "unknown",
  });
}
const COMMIT = /^[a-f0-9]{40}$/;
const commitOrNull = (value: string | null | undefined) =>
  typeof value === "string" && COMMIT.test(value) ? value : null;
async function storedReleaseSha256(db: D1Database) {
  const has = await db.prepare("SELECT 1 AS yes FROM pragma_table_info('_pirate_web2_schema') WHERE name='release_sha256'").first();
  if (!has) return undefined;
  const row = await db.prepare("SELECT release_sha256 FROM _pirate_web2_schema WHERE singleton=1")
    .first<{ release_sha256?: string }>();
  return typeof row?.release_sha256 === "string" && /^[a-f0-9]{64}$/.test(row.release_sha256) ? row.release_sha256 : undefined;
}

const ACTIVE = "_pirate_web2_active_release";
const TRIGGERS = ["native_original_no_update", "native_business_no_update"];
const GUARD = "_pirate_web2_return_guard";
/** As web2-initialization.ts records it, without this transaction's own guard. */
const SCHEMA = `(SELECT json_group_array(json_array(type,name,tbl_name,sql)) FROM
  (SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name<>'${GUARD}' ORDER BY type,name,tbl_name))`;

/** Copy and placement inspect the entire snapshot before the cutover guard exists. */
export function returnSchemaIntact(db: DatabaseSync, digest: string) {
  const trigger = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?");
  return TRIGGERS.every(name => trigger.get(name)) &&
    db.prepare(`SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND schema_json=(
      SELECT json_group_array(json_array(type,name,tbl_name,sql))
      FROM (SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name))`).get() !== undefined &&
    db.prepare("SELECT 1 FROM native_business_bindings WHERE original_digest IS NOT ?").get(digest) === undefined &&
    db.prepare("PRAGMA foreign_key_check").get() === undefined;
}

/** What must stay the same for this to be the same community. The rest of a plan
 * describes the machine, the release or the moment. */
function identity({ record: { body }, durableScope, trust }: Web2NativeOriginal) {
  const { draft } = body;
  return nativeCanonical({
    durableScope,
    issuer: canonicalPublicKeyIdentity(trust),
    planId: body.planId,
    installationId: body.installationId,
    origin: draft.origin,
    name: draft.name,
    enrollmentId: draft.enrollment.enrollmentId,
    communityId: draft.enrollment.communityId,
    directoryInstallationId: draft.enrollment.installationId,
    configurationUri: draft.enrollment.configurationUri,
    deployment: draft.deployment,
    configuration: draft.configuration,
  });
}
/** Null in the first plan of a site that was installed before it was registered.
 * The enrollment and the community above are the same in both. */
const registration = ({ record: { body: { enrollment } } }: Web2NativeOriginal) =>
  enrollment.schema === "pirate.linux-web2-enrollment-evidence/1" ? enrollment.transactionHash : null;

/** The records of the old machine, to keep before they are replaced. */
export async function readReturnedPlan(db: D1Database) {
  const original = await db.prepare("SELECT original_digest,original_json FROM native_application_original WHERE singleton=1")
    .first<{ original_digest: string; original_json: string }>();
  assert(original, "community_return_plan_missing");
  const upgraded = await db.prepare("SELECT 1 AS yes FROM sqlite_schema WHERE type='table' AND name=?").bind(ACTIVE).first();
  const upgrade = upgraded
    ? await db.prepare(`SELECT upgrade_json FROM ${ACTIVE} WHERE singleton=1`).first<{ upgrade_json: string }>() : null;
  assert(!upgraded || upgrade, "community_return_plan_missing");
  return { digest: original.original_digest, original: original.original_json, upgrade: upgrade?.upgrade_json ?? null };
}

/** Whether the database has exactly the tables of this release. The first start
 * refuses any other, and a community that comes back is not upgraded on the way. */
export async function madeByRelease(db: D1Database, plan: ReturnMigrationPlan) {
  const ledger = (await db.prepare("SELECT ordinal,name,sha256 FROM _pirate_linux_migrations ORDER BY ordinal")
    .all<{ ordinal: number; name: string; sha256: string }>()).results;
  const { manifestSha256 } = await validateWeb2SchemaPlan(plan.web2Schema, { privateDance: selectWeb2PrivateDance(plan.migrations) });
  const schema = await db.prepare("SELECT manifest_sha256 FROM _pirate_web2_schema WHERE singleton=1")
    .first<{ manifest_sha256: string }>();
  return ledger.length === plan.migrations.length && ledger.every((row, i) => row.ordinal === i + 1 &&
    row.name === plan.migrations[i]!.name && row.sha256 === plan.migrations[i]!.sha256) && schema?.manifest_sha256 === manifestSha256;
}

/** Both host setup and the final cutover use this check. Another release is
 * refused also when both have the same tables. A copy with a missing or damaged
 * release note is not refused for that; it warns and names both releases. */
export async function checkReturnRelease(
  db: D1Database,
  plan: ReturnMigrationPlan,
  releases?: { copyRelease?: string | null; copyReleaseState?: CopyReleaseNoteState; thisRelease?: string | null },
): Promise<ReturnReleaseCheck> {
  const copyRelease = commitOrNull(releases?.copyRelease);
  const copyReleaseState: CopyReleaseNoteState | undefined =
    copyRelease === null ? (releases?.copyReleaseState ?? "missing") : undefined;
  const thisRelease = commitOrNull(releases?.thisRelease);
  if (releases?.thisRelease !== undefined && releases.thisRelease !== null && thisRelease === null) {
    return { ok: false, copyRelease, ...(copyReleaseState ? { copyReleaseState } : {}), thisRelease: null };
  }
  if (!await madeByRelease(db, plan)) {
    return { ok: false, copyRelease, ...(copyReleaseState ? { copyReleaseState } : {}), thisRelease };
  }
  if (copyRelease !== null && thisRelease !== null && copyRelease !== thisRelease) {
    return { ok: false, copyRelease, thisRelease };
  }
  if (copyRelease === null && thisRelease !== null) {
    const copyReleaseSha256 = await storedReleaseSha256(db);
    const noteState = copyReleaseState!;
    return {
      ok: true,
      copyRelease: null,
      copyReleaseState: noteState,
      thisRelease,
      warning: {
        copyRelease: noteState,
        thisRelease,
        ...(copyReleaseSha256 ? { copyReleaseSha256, thisReleaseSha256: plan.releaseSha256 } : {}),
      },
    };
  }
  return { ok: true, copyRelease, ...(copyReleaseState ? { copyReleaseState } : {}), thisRelease };
}

/** Check the issuer, both originals and this host without authorizing a replacement. */
async function checkedReturnPlans(input: Pick<Parameters<typeof replaceReturnedPlan>[0],
  "db" | "permit" | "plan" | "hostFingerprint" | "kept" | "returnId">) {
  const { permit } = input;
  const plan = await web2NativeOriginal(input.plan);
  const old = await web2NativeOriginal(input.kept.original);
  verifyRecord(permit, plan.trust);
  const { body } = plan.record;
  const digest = nativeDigest(plan), json = nativeCanonical(plan);
  assert(permit.body.schema === "pirate.web2-community-return/1" &&
    permit.body.installationId === body.installationId &&
    permit.body.durableScope === body.durableScope &&
    permit.body.communityId === body.draft.enrollment.communityId &&
    permit.body.originalDigest === input.kept.digest &&
    permit.body.originalDigest === nativeDigest(old), "community_return_permit_changed");
  assert(permit.body.hostFingerprint === input.hostFingerprint &&
    body.hostFingerprint === input.hostFingerprint, "community_return_other_machine");
  assert(identity(plan) === identity(old) && [null, registration(plan)].includes(registration(old)), "community_return_other_community");

  const stored = await readReturnedPlan(input.db);
  const marker = await currentReturn(input.db);
  const { returnId } = input, { copySha256 } = permit.body, permitSha256 = permitDigest(permit);
  assert(validDigest(copySha256) && (returnId === undefined || validDigest(returnId)), "community_return_hold_changed");
  if (stored.digest === digest) {
    assert(stored.original === json && stored.upgrade === null, "community_return_plan_changed");
    assert(marker && marker.copySha256 === copySha256 && marker.permitSha256 === permitSha256 &&
      (returnId === undefined || marker.returnId === returnId), "community_return_hold_changed");
  } else {
    assert(stored.digest === permit.body.originalDigest && stored.original === nativeCanonical(old),
      "community_return_plan_changed");
    if (returnId !== undefined) {
      assert(marker?.returnId !== returnId && !await input.db.prepare("SELECT 1 FROM karaoke_state WHERE key GLOB ? LIMIT 1")
        .bind(`communityReturn:${returnId}:*`).first(), "community_return_hold_changed");
    }
  }
  return { plan, digest, json, stored, marker, copySha256, permitSha256 };
}

/** Host retries must supply an independent ID before any settlement or start. */
export async function checkReturnCutover(input: Parameters<typeof checkedReturnPlans>[0] & { returnId: string }) {
  assert(validDigest(input.returnId), "community_return_hold_changed");
  return checkedReturnPlans(input);
}

export async function committedReturnPlan(input: Parameters<typeof checkReturnCutover>[0]) {
  const { plan, digest, stored } = await checkReturnCutover(input);
  assert(stored.digest === digest, "community_return_plan_changed");
  return plan;
}

/** Put the plan that the owner just signed in the place of the old machine's.
 * Everything that names the old plan changes in one transaction, which itself
 * requires the old plan. A second run finds the new one and changes nothing. */
export async function replaceReturnedPlan(input: {
  db: D1Database;
  permit: SignedRecord<CommunityReturn>;
  /** The host always supplies the checked hold ID. A database-only replacement
   * without a file gets a fresh ID on transition and cannot release work. */
  returnId?: string;
  /** The original that this machine's setup wrote and signed. */
  plan: string;
  migrationPlan: ReturnMigrationPlan;
  /** The commit recorded in the copy, or null if the copy lacked a readable note. */
  copyRelease?: string | null;
  /** Whether a missing commit came from an absent or damaged note. */
  copyReleaseState?: CopyReleaseNoteState;
  /** The commit of this server's release. */
  thisRelease?: string | null;
  hostFingerprint: string;
  /** `readReturnedPlan`, as it was kept in files before the first run. */
  kept: { digest: string; original: string };
  /** Throws unless the service lease is held and no container of this site exists. */
  assertStopped(): Promise<void>;
  /** Throws unless the owner signed exactly this new plan. */
  assertApproved(plan: Web2NativeOriginal): Promise<void>;
}): Promise<{ digest: string; replaced: boolean; releaseWarning?: ReturnReleaseWarning }> {
  const { db, migrationPlan } = input;
  const { plan, digest, json, stored, marker, copySha256, permitSha256 } = await checkedReturnPlans(input);
  if (stored.digest === digest) return { digest, replaced: false };
  const returnId = input.returnId ?? randomBytes(32).toString("hex");
  assert(returnId !== marker?.returnId, "community_return_hold_changed");

  // Setup compared this before it placed the copy. The first start does too, but by then the old plan would be gone.
  const release = await checkReturnRelease(db, migrationPlan, {
    copyRelease: input.copyRelease,
    copyReleaseState: input.copyReleaseState,
    thisRelease: input.thisRelease,
  });
  if (!release.ok) throw otherReleaseError(release);

  const triggers = (await db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name IN (?,?) ORDER BY name`)
    .bind(...TRIGGERS).all<{ name: string; sql: string }>()).results;
  assert(triggers.length === TRIGGERS.length, "community_return_schema_changed");
  await input.assertStopped();
  await input.assertApproved(plan);
  const require = (condition: string, ...values: unknown[]) =>
    db.prepare(`INSERT INTO ${GUARD} SELECT CASE WHEN ${condition} THEN 1 ELSE 0 END`).bind(...values);
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys=ON"),
    db.prepare(`CREATE TABLE ${GUARD}(valid INTEGER NOT NULL CONSTRAINT community_return_refusal CHECK(valid=1))`),
    require("EXISTS(SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?)",
      stored.digest, stored.original),
    require("NOT EXISTS(SELECT 1 FROM native_business_bindings WHERE original_digest<>?)", stored.digest),
    require(`(SELECT schema_json FROM _pirate_web2_schema WHERE singleton=1)=${SCHEMA}`),
    require("(SELECT value FROM karaoke_state WHERE key=?) IS ?", CURRENT_RETURN, marker?.raw ?? null),
    require("NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key GLOB ?)", `communityReturn:${returnId}:*`),
    db.prepare(`INSERT INTO karaoke_state(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind(CURRENT_RETURN, JSON.stringify({ returnId, copySha256, permitSha256 })),
    ...triggers.map((row) => db.prepare(`DROP TRIGGER ${row.name}`)),
    ...(stored.upgrade === null ? [] : [db.prepare(`DROP TABLE ${ACTIVE}`)]),
    db.prepare("UPDATE native_application_original SET original_digest=?,original_json=? WHERE singleton=1").bind(digest, json),
    db.prepare("UPDATE native_business_bindings SET original_digest=?").bind(digest),
    ...triggers.map((row) => db.prepare(row.sql)),
    require("NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)"),
    // The same schema as before, less the record of the upgrade.
    require(`${SCHEMA}=(SELECT json_group_array(json(value)) FROM (SELECT value FROM json_each(
      (SELECT schema_json FROM _pirate_web2_schema WHERE singleton=1))
      WHERE json_extract(value,'$[2]')<>'${ACTIVE}' ORDER BY key))`),
    db.prepare("UPDATE _pirate_linux_migrations SET release_sha256=?").bind(migrationPlan.releaseSha256),
    db.prepare(`UPDATE _pirate_web2_schema SET release_sha256=?,schema_json=${SCHEMA} WHERE singleton=1`)
      .bind(migrationPlan.releaseSha256),
    db.prepare(`DROP TABLE ${GUARD}`),
  ]);
  return { digest, replaced: true, ...(release.warning ? { releaseWarning: release.warning } : {}) };
}
