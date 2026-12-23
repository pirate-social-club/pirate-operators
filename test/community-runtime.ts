import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";

const migrationCache = new Map<string, Promise<string[]>>();
const inFlightBatches = new Set<readonly D1PreparedStatement[]>();

/** Retain D1PreparedStatement proxies until db.batch settles so Miniflare's
 * FinalizationRegistry cannot send ProxyOps.FREE while the batch request is in flight. */
export async function runRetainedBatch(
  db: D1Database,
  prepared: readonly D1PreparedStatement[],
) {
  if (prepared.length === 0) return;
  inFlightBatches.add(prepared);
  try {
    await db.batch([...prepared]);
  } finally {
    inFlightBatches.delete(prepared);
  }
}

function migrationStatements(name: string): Promise<string[]> {
  let cached = migrationCache.get(name);
  if (!cached) {
    cached = readFile(
      new URL(`../apps/community-wizard/infra/migrations/${name}`, import.meta.url),
      "utf8",
    ).then((sql) =>
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    migrationCache.set(name, cached);
  }
  return cached;
}

const BASE_MIGRATIONS = [
  "0001_setup.sql",
  "0002_first_song.sql",
  "0003_publication_journal.sql",
  "0004_creator_connection.sql",
  "0005_input_capabilities.sql",
  "0006_song_stems.sql",
  "0007_owner_curated.sql",
  "0008_karaoke.sql",
  "0009_study.sql",
  "0010_study_retention.sql",
] as const;

const LIVE_MIGRATIONS = [
  "0025_live_swarm_publication.sql",
  "0026_live_broadcast_admission.sql",
  "0027_live_ingest_identity.sql",
] as const;

/** Only widens the saved grader CHECK, so a v4 community runs unchanged. */
const STUDY_GRADER_MIGRATION = "0028_study_grader_v5.sql";

/**
 * The community D1 and R2. Migration 0013 is the V4 sign-in authorization
 * schema, applied only for a V4 community, as a release applies it only when
 * V4 is selected; a V3 community runs with none of its tables or columns.
 */
export async function communityRuntime(
  options: { v4?: boolean; profiles?: boolean; runtime?: Miniflare } = {},
) {
  // Semantic D1/R2 qualification with the pinned local engine, not live
  // acceptance of the deployed November compatibility date.
  const runtime = options.runtime ?? new Miniflare({
    modules: true,
    script: "export default {fetch(){return new Response('fixture')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
  });
  try {
    const db = await runtime.getD1Database("DB"),
      // Miniflare's RPC proxy types erase native Date internals. The runtime
      // object exposes the real R2 API exercised below, not a storage mock.
      media = (await runtime.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const names: string[] = [...BASE_MIGRATIONS];
    if (options.v4) names.push("0013_learning_authorization.sql");
    if (options.profiles) names.push("0019_community_profiles.sql");
    names.push(...LIVE_MIGRATIONS, STUDY_GRADER_MIGRATION);
    const statementGroups = await Promise.all(names.map(migrationStatements));
    await runRetainedBatch(
      db,
      statementGroups.flat().map((statement) => db.prepare(statement)),
    );
    const applyV4 = () => apply(db, "0013_learning_authorization.sql");
    return {
      db,
      media,
      applyV4,
      dispose: () => runtime.dispose(),
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

/** Every installed database has this table too. The public song list reads it. */
export async function applyCatalogObligations(db: D1Database) {
  const sql = await readFile(new URL("../packages/community/catalog-obligation.sql", import.meta.url), "utf8");
  await runRetainedBatch(
    db,
    sql
      .replace(/^--.*$/gm, "")
      .split(/;\s*(?=CREATE\s|$)/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => db.prepare(part)),
  );
}

/** The installed tables that hold the application's original and its sign-ins,
 * without the checks that native-business.sql makes before it creates them. */
export async function applyNativeBusiness(db: D1Database) {
  // A sign-in's record may refer to uploaded media.
  await apply(db, "0015_community_media.sql");
  const sql = await readFile(new URL("../packages/community/native-business.sql", import.meta.url), "utf8");
  await runRetainedBatch(
    db,
    sql
      .split("-- native-transition-statement")
      .map((part) => part.trim())
      .filter((part) => /^CREATE (?:TABLE|TRIGGER) native_(?!application_transition_guard)/.test(part))
      .map((part) => db.prepare(part)),
  );
}

async function apply(db: D1Database, name: string) {
  const statements = await migrationStatements(name);
  await runRetainedBatch(
    db,
    statements.map((s) => db.prepare(s)),
  );
}
