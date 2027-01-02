/** Deterministic deployment migration preparation and initial-row bootstrap SQL
 * generator for the shared testnet stack. Runs with zero external packages on
 * Node 24 so a clean checkout can prepare or verify central/stack/migrations/*
 * before Alchemy runs. */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../record-signing.ts";

export interface MigrationManifestEntry {
  target: string;
  sha256: string;
}

export const HOSTED_PRIMARY_MIGRATION_NAME = "0002_hosted_primary.sql";
export const HOSTED_PRIMARY_MIGRATION_SQL =
  "CREATE TABLE hosted_primary(installation_id TEXT NOT NULL,enrollment_id TEXT NOT NULL REFERENCES hosted_enrollments(id),sequence INTEGER NOT NULL CHECK(sequence>=0),request_hash TEXT NOT NULL UNIQUE,record TEXT NOT NULL,PRIMARY KEY(installation_id,sequence));\n";

const MIGRATION_FILES: readonly { target: string; source?: string; inline?: string }[] = [
  { target: "registrar/0001_hosted_enrollment.sql", source: "packages/community/schema/hosted-enrollment.sql" },
  { target: `registrar/${HOSTED_PRIMARY_MIGRATION_NAME}`, inline: HOSTED_PRIMARY_MIGRATION_SQL },
  { target: "availability/0001_install_state.sql", source: "central/availability-route/store.sql" },
  { target: "publishing/0001_managed.sql", source: "apps/managed-moderation/migrations/0001_managed.sql" },
  { target: "publishing/0002_release_operations.sql", source: "apps/managed-moderation/migrations/0002_release_operations.sql" },
  { target: "publishing/0003_owner_curated.sql", source: "apps/managed-moderation/migrations/0003_owner_curated.sql" },
  { target: "publishing/0004_owner_budget_windows.sql", source: "apps/managed-moderation/migrations/0004_owner_budget_windows.sql" },
  { target: "publishing/0005_managed_publishing_admission.sql", source: "packages/release/schema/managed-publishing-admission.sql" },
  { target: "publishing/0006_managed_publishing_admission_window_rotation.sql", source: "packages/release/schema/managed-publishing-admission-window-rotation.sql" },
  { target: "recognition/0001_recognition.sql", source: "packages/recognition/schema.sql" },
  { target: "recognition/0002_recognition_operations.sql", source: "packages/recognition/operations-schema.sql" },
];

export async function prepareStackMigrations(repoRoot = process.cwd(), outBase = join(repoRoot, "central/stack/migrations")) {
  const manifest: MigrationManifestEntry[] = [];
  for (const entry of MIGRATION_FILES) {
    const content = entry.inline !== undefined
      ? entry.inline
      : await readFile(join(repoRoot, entry.source!), "utf8");
    const dest = join(outBase, entry.target);
    await mkdir(dirname(dest), { recursive: true });
    let existing: string | null = null;
    try {
      existing = await readFile(dest, "utf8");
    } catch {
      existing = null;
    }
    if (existing !== content) {
      const tmp = `${dest}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
      await writeFile(tmp, content, "utf8");
      await rename(tmp, dest);
    }
    manifest.push({
      target: entry.target,
      sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    });
  }
  return manifest;
}

export async function verifyStackMigrations(repoRoot = process.cwd(), outBase = join(repoRoot, "central/stack/migrations")) {
  for (const entry of MIGRATION_FILES) {
    const expected = entry.inline !== undefined
      ? entry.inline
      : await readFile(join(repoRoot, entry.source!), "utf8");
    const actual = await readFile(join(outBase, entry.target), "utf8");
    if (actual !== expected) {
      throw new Error(`stack_migration_drift:${entry.target}`);
    }
  }
}

function sqlLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

/** Deterministic idempotent bootstrap SQL for initial Publishing and Recognition
 * database rows (publishing installation anchor + signed recognition service policy). */
export function initialBootstrapSql(input: {
  publishingOrigin: string;
  publishingJournal: { epoch: string; restoreAnchorSha256: string };
  recognitionServicePolicy: SignedRecord<{
    schema: "pirate.shared-recognition-service-policy/1";
    profile: { namespace: string; sha256: string };
    journal: { epoch: string; restoreAnchorSha256: string };
  }>;
  serviceTrust: TrustAnchor;
}) {
  const policy = verifyRecord(input.recognitionServicePolicy, input.serviceTrust);
  if (policy.schema !== "pirate.shared-recognition-service-policy/1") {
    throw new Error("recognition_policy_schema_invalid");
  }
  const publishingSql =
    `INSERT INTO managed_publishing_installation(origin, epoch, restore_anchor_sha256) ` +
    `VALUES(${sqlLiteral(input.publishingOrigin)}, ${sqlLiteral(input.publishingJournal.epoch)}, ${sqlLiteral(input.publishingJournal.restoreAnchorSha256)}) ` +
    `ON CONFLICT(origin) DO NOTHING;`;
  const recognitionSql =
    `INSERT INTO shared_recognition_installation(namespace, profile_sha256, journal_epoch, restore_anchor_sha256) ` +
    `VALUES(${sqlLiteral(policy.profile.namespace)}, ${sqlLiteral(policy.profile.sha256)}, ${sqlLiteral(policy.journal.epoch)}, ${sqlLiteral(policy.journal.restoreAnchorSha256)}) ` +
    `ON CONFLICT(namespace) DO NOTHING;`;
  return { publishingSql, recognitionSql };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  prepareStackMigrations().then((manifest) => {
    process.stdout.write(JSON.stringify({ prepared: manifest.length, manifest }, null, 2) + "\n");
  });
}
