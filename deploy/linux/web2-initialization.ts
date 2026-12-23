import { nativeCanonical } from "../../packages/community/native-business-binding.ts";
import { web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { REVIEWED_APPEND_ONLY_MIGRATIONS, validateAppendOnlyMigrationTransition } from "./web2-append-only-migrations.ts";

/** Explicit fresh-Web2 schema selection, not a numbered migration or upgrade.
 * The installed release pins the complete plan. Owning SQL guards and the
 * initialization ledger commit in one real D1 batch, including trigger bodies. */
export interface Web2SchemaPlan {
  schema: "pirate.linux-web2-schema/1";
  overlays: Array<{
    name: string;
    sha256: string;
    sql: string;
    statements: string[];
  }>;
}
const names = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];
const privateDanceMigrations = [
  [
    "0022_dance_private_practice.sql",
    "18c41e8e0bcb281ceda86b1bd6f3f3859232c143bd8728aebbd5bd1597f6f4d3",
  ],
  [
    "0023_dance_private_verdict_release.sql",
    "dfa29b5cfa6bf55317506be2862ab3a1c9dbaf362fc719d539a84ed43aaaa57f",
  ],
] as const;
const catalogPrivateDanceContext =
  "UPDATE catalog_phase_schema_guard SET private_dance=";
const defaultCatalogPrivateDanceContext =
  "-- catalog-phase-statement\n" +
  catalogPrivateDanceContext +
  "0 WHERE singleton=1;";
const defaultNativePrivateDanceContext =
  "WITH private_dance_context(enabled) AS (VALUES (0)),";
const boundNativePrivateDanceContext =
  "WITH private_dance_context(enabled) AS (VALUES (?)),";

/** The bootstrap calls this after verifying numbered source bytes and ledger. */
export function selectWeb2PrivateDance(
  migrations: readonly { name: string; sha256: string }[],
) {
  const matches = migrations.filter((row) =>
    privateDanceMigrations.some(([name]) => row.name === name),
  );
  if (!matches.length) return false;
  const start = migrations.findIndex(
    (row) => row.name === privateDanceMigrations[0][0],
  );
  if (
    matches.length !== privateDanceMigrations.length ||
    start < 0 ||
    !privateDanceMigrations.every(
      ([name, sha256], i) =>
        migrations[start + i]?.name === name &&
        migrations[start + i]?.sha256 === sha256,
    )
  )
    throw Error("web2_private_dance_migrations_changed");
  return true;
}
const digest = async (text: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
const schemaDocument = `(SELECT json_group_array(json_array(type,name,tbl_name,sql)) FROM
  (SELECT type,name,tbl_name,sql FROM sqlite_schema
   WHERE name<>'_pirate_web2_transition_guard' ORDER BY type,name,tbl_name))`;
const guard =
  "CREATE TABLE _pirate_web2_transition_guard(valid INTEGER NOT NULL CONSTRAINT web2_schema_refusal CHECK(valid=1))";

export async function validateWeb2SchemaPlan(
  input: Web2SchemaPlan,
  options: { privateDance?: boolean } = {},
) {
  const plan = structuredClone(input);
  if (
    plan?.schema !== "pirate.linux-web2-schema/1" ||
    Object.keys(plan).sort().join(",") !== "overlays,schema" ||
    !Array.isArray(plan.overlays) ||
    plan.overlays.length !== names.length
  )
    throw Error("web2_schema_plan_invalid");
  for (const [i, row] of plan.overlays.entries()) {
    if (
      Object.keys(row).sort().join(",") !== "name,sha256,sql,statements" ||
      row.name !== names[i] ||
      typeof row.sql !== "string" ||
      row.sql.length > 256 * 1024 ||
      !Array.isArray(row.statements) ||
      !row.statements.length ||
      !row.statements.every((s) => typeof s === "string" && s.trim()) ||
      row.statements.join("") !== row.sql ||
      row.sha256 !== (await digest(row.sql))
    )
      throw Error("web2_schema_source_changed");
  }
  const privateDance = options.privateDance === true;
  const nativeGuard = plan.overlays[2]?.statements[3];
  if (
    privateDance &&
    plan.overlays[0]?.statements[2]?.trim() !== defaultCatalogPrivateDanceContext
  )
    throw Error("web2_catalog_private_dance_context_changed");
  if (
    privateDance &&
    nativeGuard?.split(defaultNativePrivateDanceContext).length !== 2
  )
    throw Error("web2_native_private_dance_context_changed");
  const selected = privateDance ? { plan, privateDance: true } : plan;
  const manifestSha256 = await digest(JSON.stringify(selected));
  return { plan, privateDance, manifestSha256 };
}

export async function initializeWeb2Schema(
  db: D1Database,
  input: Web2SchemaPlan,
  releaseSha256: string,
  options: { privateDance?: boolean } = {},
) {
  if (!/^[a-f0-9]{64}(?![\s\S])/.test(releaseSha256))
    throw Error("web2_schema_plan_invalid");
  const { plan, privateDance, manifestSha256 } = await validateWeb2SchemaPlan(
    input,
    options,
  );
  const existing = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE lower(name)='_pirate_web2_schema'",
    )
    .first();
  if (existing) {
    // Source/release and the COMPLETE executable/table/index schema must still
    // match the atomically retained postimage. No reapplication or data copying.
    await db.batch([
      db.prepare(guard),
      db
        .prepare(
          `INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN
        (SELECT count(*) FROM _pirate_web2_schema)=1 AND EXISTS(
          SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND manifest_sha256=? AND release_sha256=?
          AND schema_json=${schemaDocument}) THEN 1 ELSE 0 END`,
        )
        .bind(manifestSha256, releaseSha256),
      db.prepare("DROP TABLE _pirate_web2_transition_guard"),
    ]);
    return { manifestSha256, alreadyInitialized: true };
  }
  await db.batch([
    db.prepare(
      "CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),manifest_sha256 TEXT NOT NULL,release_sha256 TEXT NOT NULL,schema_json TEXT NOT NULL)",
    ),
    ...plan.overlays.flatMap((row, overlay) =>
      row.statements.map((sql, statement) => {
        if (privateDance && overlay === 0 && statement === 2)
          return db
            .prepare(catalogPrivateDanceContext + "? WHERE singleton=1")
            .bind(1);
        if (privateDance && overlay === 2 && statement === 3)
          return db
            .prepare(
              sql.replace(
                defaultNativePrivateDanceContext,
                boundNativePrivateDanceContext,
              ),
            )
            .bind(1);
        return db.prepare(sql);
      }),
    ),
    db.prepare(guard),
    db.prepare(
      "INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END",
    ),
    db
      .prepare(
        `INSERT INTO _pirate_web2_schema VALUES(1,?,?,${schemaDocument})`,
      )
      .bind(manifestSha256, releaseSha256),
    db.prepare("DROP TABLE _pirate_web2_transition_guard"),
  ]);
  return { manifestSha256, alreadyInitialized: false };
}

/** Explicit same-installation Web2 release upgrade on an already-initialized D1.
 * Keeps native_application_original(singleton=1) immutable, verifies zero
 * unapproved DDL/migration drift, records _pirate_web2_active_release, and
 * advances _pirate_linux_migrations and _pirate_web2_schema atomically. */
export async function upgradeWeb2Schema(
  db: D1Database,
  input: Web2SchemaPlan,
  options: {
    previousReleaseSha256: string;
    releaseSha256: string;
    originalRaw: string;
    upgradeRaw: string;
    migrations: Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    privateDance?: boolean;
  },
) {
  const { manifestSha256 } = await validateWeb2SchemaPlan(input, {
    privateDance: options.privateDance,
  });
  const verified = await web2NativeUpgrade(
    options.upgradeRaw,
    options.originalRaw,
  );
  if (
    options.previousReleaseSha256 !== verified.upgrade.previousReleaseSha256 ||
    options.releaseSha256 !== verified.upgrade.releaseSha256 ||
    !Array.isArray(options.migrations) ||
    !options.migrations.length
  )
    throw Error("web2_upgrade_plan_invalid");
  for (const m of options.migrations) {
    if (
      typeof m.name !== "string" ||
      typeof m.sql !== "string" ||
      !Array.isArray(m.statements) ||
      m.statements.join("") !== m.sql ||
      (await digest(m.sql)) !== m.sha256
    )
      throw Error("Migration bytes changed");
  }
  const hasSchema = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='_pirate_web2_schema'",
    )
    .first();
  const hasMigrations = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='_pirate_linux_migrations'",
    )
    .first();
  const hasOriginal = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='native_application_original'",
    )
    .first();
  if (!hasSchema || !hasMigrations || !hasOriginal)
    throw Error("web2_upgrade_uninitialized_database");

  const savedMigrations = (
    await db
      .prepare("SELECT ordinal,name,sha256,release_sha256 FROM _pirate_linux_migrations ORDER BY ordinal")
      .all<{ ordinal: number; name: string; sha256: string; release_sha256: string }>()
  ).results;
  for (let i = 0; i < savedMigrations.length; i++) {
    if (savedMigrations[i]!.ordinal !== i + 1)
      throw Error("Migration ledger changed");
  }
  const transition = await validateAppendOnlyMigrationTransition(
    savedMigrations,
    options.migrations,
  ).catch((err) => {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "web2_upgrade_migration_not_pure_append")
      throw Error("Migration ledger changed");
    throw err;
  });

  const originalCanonical = nativeCanonical(verified.original),
    upgradeCanonical = nativeCanonical(verified.upgrade),
    communityId = verified.original.record.body.draft.enrollment.communityId,
    origin = verified.original.record.body.draft.origin,
    targetGeneration = verified.upgrade.record.body.generation,
    priorMigrationCount = savedMigrations.length,
    migrationCount = options.migrations.length;

  const populatedTables = [
    "community_accounts",
    "community_sessions",
    "community_profiles",
    "native_business_bindings",
    "publication_catalog_obligations",
  ] as const;

  const readPopulatedCounts = async () => {
    const counts: Array<{ table: string; count: number }> = [];
    for (const table of [
      ...populatedTables,
      // A changed table must come back with every row it had.
      ...new Set(transition.allowedAlteredTables),
    ]) {
      const exists = await db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?")
        .bind(table)
        .first();
      if (!exists) continue;
      const row = await db
        .prepare(`SELECT count(*) AS c FROM ${table}`)
        .first<{ c: number }>();
      counts.push({ table, count: Number(row?.c ?? 0) });
    }
    return counts;
  };

  const buildAppendStatements = () => {
    const stmts: D1PreparedStatement[] = [];
    for (const [offset, migration] of transition.appended.entries()) {
      for (const sql of migration.statements) {
        if (sql.trim()) stmts.push(db.prepare(sql));
      }
      stmts.push(
        db
          .prepare(
            "INSERT INTO _pirate_linux_migrations(ordinal,name,sha256,release_sha256) VALUES(?,?,?,?)",
          )
          .bind(
            priorMigrationCount + offset + 1,
            migration.name,
            migration.sha256,
            options.releaseSha256,
          ),
      );
    }
    return stmts;
  };

  const buildPostGuard = (populatedCounts: Array<{ table: string; count: number }>) => {
    const populatedChecks = populatedCounts
      .map((entry) => `AND (SELECT count(*) FROM ${entry.table})=${entry.count}`)
      .join(" ");
    const allowedAltered = new Set(transition.allowedAlteredTables);
    const added = new Map<string, string>(), rebuilt = new Set<string>();
    for (const { name } of transition.appended) {
      const { alters, adds } = REVIEWED_APPEND_ONLY_MIGRATIONS.find((row) => row.name === name)!;
      if (alters && adds) added.set(alters, (added.get(alters) ?? "") + adds.map((column) => ", " + column).join(""));
      else if (alters === "study_attempts") rebuilt.add(alters);
      else if (alters) throw Error("web2_upgrade_unreviewed_migration_append_profile");
    }
    const excludeAllowedAlteredSql = transition.allowedAlteredTables
      .map(
        (table) =>
          `AND NOT (json_extract(p.value,'$[0]')='table' AND json_extract(p.value,'$[1]')='${table}')`,
      )
      .join(" ");
    const verifyAllowedAlteredSql = [
      // The table is the old one with exactly these columns. SQLite writes them
      // after the last column, before any constraint of the table. A table that
      // an earlier migration of this same step made or rebuilt has no old text
      // to compare with. Its statements are pinned.
      ...[...added].map(([table, columns]) => {
        const text = columns.replaceAll("'", "''");
        return `AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='${table}' AND instr(sql,'${text}')>0)` +
          (rebuilt.has(table) ? "" : ` AND NOT EXISTS(
              SELECT 1 FROM json_each((SELECT schema_json FROM _pirate_web2_schema WHERE singleton=1)) AS p
              JOIN sqlite_schema AS s ON s.type='table' AND s.name='${table}'
              WHERE json_extract(p.value,'$[0]')='table' AND json_extract(p.value,'$[1]')=s.name
                AND replace(s.sql,'${text}','') IS NOT json_extract(p.value,'$[3]')
            )`);
      }),
      ...(allowedAltered.has("reward_inventory")
        ? [
            `AND NOT EXISTS(SELECT 1 FROM reward_inventory WHERE funding_high IS NOT NULL OR audit_high IS NOT NULL)
              AND NOT EXISTS(SELECT 1 FROM reward_anchor_slots)`,
          ]
        : []),
      ...(allowedAltered.has("study_attempts")
        ? [
            `AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='study_attempts' AND instr(sql,'''script_aware_token_phonetic_v4'',''script_aware_token_phonetic_v5''')>0)`,
          ]
        : []),
    ].join(" ");
    const priorPreservedCheck =
      transition.mode === "append_only"
        ? `AND NOT EXISTS(
            SELECT 1 FROM json_each((SELECT schema_json FROM _pirate_web2_schema WHERE singleton=1)) AS p
            WHERE 1=1 ${excludeAllowedAlteredSql}
              AND NOT EXISTS(
                SELECT 1 FROM sqlite_schema AS s
                WHERE s.type=json_extract(p.value,'$[0]')
                  AND s.name=json_extract(p.value,'$[1]')
                  AND s.tbl_name=json_extract(p.value,'$[2]')
                  AND CAST(s.sql AS BLOB) IS CAST(json_extract(p.value,'$[3]') AS BLOB)
              )
          ) ${verifyAllowedAlteredSql}`
        : "";
    return db
      .prepare(
        `INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN
          NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
          AND EXISTS(SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?)
          AND EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
          AND (SELECT count(*) FROM _pirate_linux_migrations)=?
          AND (SELECT count(*) FROM _pirate_linux_migrations WHERE release_sha256=?)=?
          ${priorPreservedCheck}
          ${populatedChecks}
          THEN 1 ELSE 0 END`,
      )
      .bind(
        verified.originalDigest,
        originalCanonical,
        communityId,
        origin,
        migrationCount,
        options.releaseSha256,
        migrationCount,
      );
  };

  const resolveExpectedPriorManifest = async () => {
    if (transition.mode === "same_schema") return manifestSha256;
    if (transition.requiresPrivateDance !== (options.privateDance === true)) {
      throw Error("web2_upgrade_private_dance_mismatch");
    }
    const priorSchemaRow = await db
      .prepare(
        "SELECT manifest_sha256,release_sha256 FROM _pirate_web2_schema WHERE singleton=1",
      )
      .first<{ manifest_sha256: string; release_sha256: string }>();
    if (
      !priorSchemaRow ||
      priorSchemaRow.release_sha256 !== options.previousReleaseSha256
    ) {
      throw Error("web2_schema_refusal");
    }
    return priorSchemaRow.manifest_sha256;
  };

  const hasActiveTable = await db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='_pirate_web2_active_release'",
    )
    .first();

  if (!hasActiveTable) {
    if (
      verified.upgrade.previousGeneration !==
        verified.original.record.body.generation ||
      verified.upgrade.previousUpgradeDigest !== undefined
    )
      throw Error("web2_upgrade_refusal");
    if (
      !savedMigrations.every(
        (r) => r.release_sha256 === options.previousReleaseSha256,
      )
    )
      throw Error("Migration ledger changed");
    const expectedPriorManifest = await resolveExpectedPriorManifest();
    const populatedCounts = await readPopulatedCounts();
    await db.batch([
      db.prepare(guard),
      db
        .prepare(
          `INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN
          (SELECT count(*) FROM _pirate_web2_schema)=1 AND EXISTS(
            SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND manifest_sha256=? AND release_sha256=?
            AND schema_json=${schemaDocument})
          AND EXISTS(SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?)
          AND EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
          AND (SELECT count(*) FROM _pirate_linux_migrations)=?
          AND (SELECT count(*) FROM _pirate_linux_migrations WHERE release_sha256=?)=?
          THEN 1 ELSE 0 END`,
        )
        .bind(
          expectedPriorManifest,
          options.previousReleaseSha256,
          verified.originalDigest,
          originalCanonical,
          communityId,
          origin,
          priorMigrationCount,
          options.previousReleaseSha256,
          priorMigrationCount,
        ),
      ...buildAppendStatements(),
      db.prepare(
        `CREATE TABLE _pirate_web2_active_release(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          original_digest TEXT NOT NULL REFERENCES native_application_original(original_digest),
          generation INTEGER NOT NULL CHECK(generation>1),
          upgrade_digest TEXT NOT NULL CHECK(length(upgrade_digest)=64),
          release_sha256 TEXT NOT NULL CHECK(length(release_sha256)=64),
          upgrade_json TEXT NOT NULL CHECK(json_valid(upgrade_json))
        )`,
      ),
      db
        .prepare(
          "INSERT INTO _pirate_web2_active_release(singleton,original_digest,generation,upgrade_digest,release_sha256,upgrade_json) VALUES(1,?,?,?,?,?)",
        )
        .bind(
          verified.originalDigest,
          targetGeneration,
          verified.upgradeDigest,
          options.releaseSha256,
          upgradeCanonical,
        ),
      db
        .prepare("UPDATE _pirate_linux_migrations SET release_sha256=?")
        .bind(options.releaseSha256),
      buildPostGuard(populatedCounts),
      db
        .prepare(
          `UPDATE _pirate_web2_schema SET manifest_sha256=?,release_sha256=?,schema_json=${schemaDocument} WHERE singleton=1`,
        )
        .bind(manifestSha256, options.releaseSha256),
      db.prepare("DROP TABLE _pirate_web2_transition_guard"),
    ]);
    return {
      manifestSha256,
      alreadyUpgraded: false,
      generation: targetGeneration,
      upgradeDigest: verified.upgradeDigest,
      appendedMigrations: transition.appended.map((m) => ({
        name: m.name,
        sha256: m.sha256,
      })),
    };
  }

  const active = await db
    .prepare(
      "SELECT original_digest,generation,upgrade_digest,release_sha256,upgrade_json FROM _pirate_web2_active_release WHERE singleton=1",
    )
    .first<{
      original_digest: string;
      generation: number;
      upgrade_digest: string;
      release_sha256: string;
      upgrade_json: string;
    }>();
  if (!active) throw Error("web2_upgrade_refusal");

  // Exact idempotent replay / restart of the already-active upgraded release.
  if (
    active.original_digest === verified.originalDigest &&
    active.generation === targetGeneration &&
    active.upgrade_digest === verified.upgradeDigest &&
    active.release_sha256 === options.releaseSha256 &&
    active.upgrade_json === upgradeCanonical
  ) {
    if (
      transition.mode !== "same_schema" ||
      !savedMigrations.every((r) => r.release_sha256 === options.releaseSha256)
    )
      throw Error("Migration ledger changed");
    await db.batch([
      db.prepare(guard),
      db
        .prepare(
          `INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN
          (SELECT count(*) FROM _pirate_web2_schema)=1 AND EXISTS(
            SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND manifest_sha256=? AND release_sha256=?
            AND schema_json=${schemaDocument})
          AND EXISTS(SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?)
          AND EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
          AND EXISTS(SELECT 1 FROM _pirate_web2_active_release WHERE singleton=1 AND original_digest=? AND generation=? AND upgrade_digest=? AND release_sha256=? AND upgrade_json=?)
          AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
          THEN 1 ELSE 0 END`,
        )
        .bind(
          manifestSha256,
          options.releaseSha256,
          verified.originalDigest,
          originalCanonical,
          communityId,
          origin,
          verified.originalDigest,
          targetGeneration,
          verified.upgradeDigest,
          options.releaseSha256,
          upgradeCanonical,
        ),
      db.prepare("DROP TABLE _pirate_web2_transition_guard"),
    ]);
    return {
      manifestSha256,
      alreadyUpgraded: true,
      generation: targetGeneration,
      upgradeDigest: verified.upgradeDigest,
      appendedMigrations: [],
    };
  }

  // Forward chain from generation N (>= 2) -> N+1.
  if (
    active.original_digest === verified.originalDigest &&
    active.generation === verified.upgrade.previousGeneration &&
    active.upgrade_digest === verified.upgrade.previousUpgradeDigest &&
    active.release_sha256 === options.previousReleaseSha256 &&
    targetGeneration > active.generation
  ) {
    if (
      !savedMigrations.every(
        (r) => r.release_sha256 === options.previousReleaseSha256,
      )
    )
      throw Error("Migration ledger changed");
    const expectedPriorManifest = await resolveExpectedPriorManifest();
    const populatedCounts = await readPopulatedCounts();
    await db.batch([
      db.prepare(guard),
      db
        .prepare(
          `INSERT INTO _pirate_web2_transition_guard SELECT CASE WHEN
          (SELECT count(*) FROM _pirate_web2_schema)=1 AND EXISTS(
            SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND manifest_sha256=? AND release_sha256=?
            AND schema_json=${schemaDocument})
          AND EXISTS(SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?)
          AND EXISTS(SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?)
          AND EXISTS(SELECT 1 FROM _pirate_web2_active_release WHERE singleton=1 AND original_digest=? AND generation=? AND upgrade_digest=? AND release_sha256=?)
          AND (SELECT count(*) FROM _pirate_linux_migrations)=?
          AND (SELECT count(*) FROM _pirate_linux_migrations WHERE release_sha256=?)=?
          THEN 1 ELSE 0 END`,
        )
        .bind(
          expectedPriorManifest,
          options.previousReleaseSha256,
          verified.originalDigest,
          originalCanonical,
          communityId,
          origin,
          verified.originalDigest,
          verified.upgrade.previousGeneration,
          verified.upgrade.previousUpgradeDigest,
          options.previousReleaseSha256,
          priorMigrationCount,
          options.previousReleaseSha256,
          priorMigrationCount,
        ),
      ...buildAppendStatements(),
      db
        .prepare(
          "UPDATE _pirate_web2_active_release SET generation=?,upgrade_digest=?,release_sha256=?,upgrade_json=? WHERE singleton=1",
        )
        .bind(
          targetGeneration,
          verified.upgradeDigest,
          options.releaseSha256,
          upgradeCanonical,
        ),
      db
        .prepare("UPDATE _pirate_linux_migrations SET release_sha256=?")
        .bind(options.releaseSha256),
      buildPostGuard(populatedCounts),
      db
        .prepare(
          `UPDATE _pirate_web2_schema SET manifest_sha256=?,release_sha256=?,schema_json=${schemaDocument} WHERE singleton=1`,
        )
        .bind(manifestSha256, options.releaseSha256),
      db.prepare("DROP TABLE _pirate_web2_transition_guard"),
    ]);
    return {
      manifestSha256,
      alreadyUpgraded: false,
      generation: targetGeneration,
      upgradeDigest: verified.upgradeDigest,
      appendedMigrations: transition.appended.map((m) => ({
        name: m.name,
        sha256: m.sha256,
      })),
    };
  }

  throw Error("web2_upgrade_refusal");
}
