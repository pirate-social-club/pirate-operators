/** Worker-safe pure append-only migration profile and top-level SQL statement
 * verification for same-installation Linux Web2 schema upgrades.
 *
 * Uses both an exact reviewed digest profile and a proper top-level SQLite
 * statement lexer/parser (respecting CREATE TRIGGER BEGIN ... END blocks,
 * comments, and quoted literals/identifiers) rather than keyword scanning. */

export interface MigrationPlanEntry {
  name: string;
  sha256: string;
  sql: string;
  statements: string[];
}

export interface AppendOnlyMigrationProfile {
  readonly id: string;
  /** "inherited" keeps whatever the prior ledger already had. */
  readonly privateDance: boolean | "inherited";
  readonly allowedAlteredTables?: ReadonlyArray<string>;
  readonly migrations: ReadonlyArray<{
    readonly name: string;
    readonly sha256: string;
  }>;
}

export const REWARD_CLAIM_EXPIRY_MIGRATION_NAME =
  "0024_reward_claim_expiry.sql";
export const REWARD_CLAIM_EXPIRY_MIGRATION_SHA256 =
  "b9151103c11abbf600c18b08a87f4aa6f874959bcc29f3dae130f1e015918a74";

export const STUDY_GRADER_V5_MIGRATION_NAME = "0028_study_grader_v5.sql";
export const STUDY_GRADER_V5_MIGRATION_SHA256 =
  "ab3f1b719b58a46a40c45582859cc049e5629353e79d0b5e8d8a4561071ab99a";

const DANCE_PRIVATE_ENTRY = {
  name: "0022_dance_private_practice.sql",
  sha256:
    "18c41e8e0bcb281ceda86b1bd6f3f3859232c143bd8728aebbd5bd1597f6f4d3",
} as const;

const DANCE_PRIVATE_VERDICT_ENTRY = {
  name: "0023_dance_private_verdict_release.sql",
  sha256:
    "dfa29b5cfa6bf55317506be2862ab3a1c9dbaf362fc719d539a84ed43aaaa57f",
} as const;

const REWARD_CLAIM_EXPIRY_ENTRY = {
  name: REWARD_CLAIM_EXPIRY_MIGRATION_NAME,
  sha256: REWARD_CLAIM_EXPIRY_MIGRATION_SHA256,
} as const;

const STUDY_GRADER_V5_ENTRY = {
  name: STUDY_GRADER_V5_MIGRATION_NAME,
  sha256: STUDY_GRADER_V5_MIGRATION_SHA256,
} as const;

export const LIVE_QUICKNET_AFTER_STUDY_PROFILE_ID = "live-quicknet-after-study-v1";

const LIVE_AFTER_STUDY_ENTRY = {
  name: "0029_live.sql",
  sha256: "e542a5b0eca1c5734a0b4bacccdde3153eff23884b21c45e9b0a7effe7c9e936",
} as const;

const QUICKNET_ENTRY = {
  name: "0030_quicknet.sql",
  sha256: "6e9a13bd6c7e98ceccf58b3e72428b22dde74903c83a397d08a93cbd3b030627",
} as const;

/** Bounded supported append-only migration profiles:
 * - private-dance-v1: 0022 + 0023 (pre-PR-139 privateDance)
 * - private-dance-rewards-expiry-v1: 0022 + 0023 + 0024 (current main privateDance + reward claim expiry)
 * - rewards-expiry-v1: 0024 only (current main base rewards without privateDance)
 * - live-after-study-v1: 0029 only, after Study v5 without legacy Live
 * - live-quicknet-after-study-v1: 0029 + 0030 on Study v5 with reward inventory
 * - study-grader-v5-v1: 0028 only, on an installation that is otherwise current
 * - the two 0024 profiles again, each followed by 0028 */
export const SUPPORTED_APPEND_ONLY_MIGRATION_PROFILES: ReadonlyArray<AppendOnlyMigrationProfile> =
  [
    {
      id: "private-dance-v1",
      privateDance: true,
      allowedAlteredTables: [],
      migrations: [DANCE_PRIVATE_ENTRY, DANCE_PRIVATE_VERDICT_ENTRY],
    },
    {
      id: "private-dance-rewards-expiry-v1",
      privateDance: true,
      allowedAlteredTables: ["reward_offers"],
      migrations: [
        DANCE_PRIVATE_ENTRY,
        DANCE_PRIVATE_VERDICT_ENTRY,
        REWARD_CLAIM_EXPIRY_ENTRY,
      ],
    },
    {
      id: "rewards-expiry-v1",
      privateDance: false,
      allowedAlteredTables: ["reward_offers"],
      migrations: [REWARD_CLAIM_EXPIRY_ENTRY],
    },
    {
      id: "live-after-study-v1",
      privateDance: "inherited",
      allowedAlteredTables: [],
      migrations: [LIVE_AFTER_STUDY_ENTRY],
    },
    {
      id: LIVE_QUICKNET_AFTER_STUDY_PROFILE_ID,
      privateDance: "inherited",
      allowedAlteredTables: ["reward_inventory"],
      migrations: [LIVE_AFTER_STUDY_ENTRY, QUICKNET_ENTRY],
    },
    {
      id: "study-grader-v5-v1",
      privateDance: "inherited",
      allowedAlteredTables: ["study_attempts"],
      migrations: [STUDY_GRADER_V5_ENTRY],
    },
    {
      id: "private-dance-rewards-expiry-study-grader-v5-v1",
      privateDance: true,
      allowedAlteredTables: ["reward_offers", "study_attempts"],
      migrations: [
        DANCE_PRIVATE_ENTRY,
        DANCE_PRIVATE_VERDICT_ENTRY,
        REWARD_CLAIM_EXPIRY_ENTRY,
        STUDY_GRADER_V5_ENTRY,
      ],
    },
    {
      id: "rewards-expiry-study-grader-v5-v1",
      privateDance: false,
      allowedAlteredTables: ["reward_offers", "study_attempts"],
      migrations: [REWARD_CLAIM_EXPIRY_ENTRY, STUDY_GRADER_V5_ENTRY],
    },
  ];

export interface ValidatedAppendOnlyTransition {
  mode: "same_schema" | "append_only";
  profileId: string | null;
  requiresPrivateDance: boolean;
  allowedAlteredTables: string[];
  priorCount: number;
  successorCount: number;
  priorLedgerDigest: string;
  successorLedgerDigest: string;
  appended: MigrationPlanEntry[];
  appendedDigest: string | null;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

type SqlToken =
  | { kind: "word"; value: string; upper: string }
  | { kind: "number"; value: string }
  | { kind: "string"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "punct"; value: string };

/** Tokenize SQLite SQL while accurately skipping comments and preserving quoted
 * literals and identifiers so keyword checks cannot be tricked by comments,
 * string literals, or trigger bodies. */
function tokenizeSqlite(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw Error("web2_upgrade_non_additive_migration_statement");
      continue;
    }
    if (ch === "'") {
      let out = "";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        out += sql[i++];
      }
      if (!closed) throw Error("web2_upgrade_non_additive_migration_statement");
      tokens.push({ kind: "string", value: out });
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let out = "";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            out += quote;
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        out += sql[i++];
      }
      if (!closed) throw Error("web2_upgrade_non_additive_migration_statement");
      tokens.push({ kind: "ident", value: out });
      continue;
    }
    if (ch === "[") {
      let out = "";
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "]") {
          i++;
          closed = true;
          break;
        }
        out += sql[i++];
      }
      if (!closed) throw Error("web2_upgrade_non_additive_migration_statement");
      tokens.push({ kind: "ident", value: out });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let start = i;
      while (i < n && /[0-9]/.test(sql[i]!)) i++;
      tokens.push({ kind: "number", value: sql.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      const value = sql.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}

function isWord(tok: SqlToken | undefined, upper: string): boolean {
  return tok?.kind === "word" && tok.upper === upper;
}

function isPunct(tok: SqlToken | undefined, value: string): boolean {
  return tok?.kind === "punct" && tok.value === value;
}

function isIdentifier(tok: SqlToken | undefined): boolean {
  return tok?.kind === "word" || tok?.kind === "ident";
}

function identValue(tok: SqlToken): string {
  return tok.kind === "word" ? tok.value : tok.kind === "ident" ? tok.value : "";
}

/** Verify a single split statement from an appended migration is strictly one
 * top-level additive statement:
 * - CREATE TABLE <new_name> ... (not TEMP, no trailing statements)
 * - CREATE [UNIQUE] INDEX <new_name> ON ... (no trailing statements)
 * - CREATE TRIGGER <new_name> ... BEGIN ... END; (proper block boundary check;
 *   BEFORE UPDATE/DELETE and internal trigger DML stay confined inside BEGIN..END)
 * - CREATE VIEW <new_name> AS ... (not TEMP, no trailing statements)
 * - INSERT INTO setup_schema(version) VALUES(<expectedSetupSchemaVersion>);
 *
 * Returns the kind and created object name (or null for setup_schema insert). */
export function parseTopLevelAdditiveSqlStatement(
  statement: string,
  expectedSetupSchemaVersion: number,
): {
  kind: "table" | "index" | "trigger" | "view" | "setup_schema_version";
  objectName: string | null;
} {
  if (typeof statement !== "string" || !statement.trim()) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }
  const tokens = tokenizeSqlite(statement);
  if (!tokens.length) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }

  // Must end with a single trailing semicolon (optional in splitters, but if
  // present must be the last token — never followed by another statement).
  let end = tokens.length;
  if (isPunct(tokens[end - 1], ";")) {
    end--;
  }
  if (end <= 0) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }
  const body = tokens.slice(0, end);

  // Case 1: INSERT INTO setup_schema(version) VALUES(<expectedSetupSchemaVersion>)
  if (isWord(body[0], "INSERT")) {
    if (
      body.length === 10 &&
      isWord(body[1], "INTO") &&
      isIdentifier(body[2]) &&
      identValue(body[2]!).toLowerCase() === "setup_schema" &&
      isPunct(body[3], "(") &&
      isIdentifier(body[4]) &&
      identValue(body[4]!).toLowerCase() === "version" &&
      isPunct(body[5], ")") &&
      isWord(body[6], "VALUES") &&
      isPunct(body[7], "(") &&
      body[8]?.kind === "number" &&
      Number(body[8].value) === expectedSetupSchemaVersion &&
      isPunct(body[9], ")")
    ) {
      return { kind: "setup_schema_version", objectName: null };
    }
    throw Error("web2_upgrade_non_additive_migration_statement");
  }

  // Case 2: CREATE ...
  if (!isWord(body[0], "CREATE")) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }
  if (isWord(body[1], "TEMP") || isWord(body[1], "TEMPORARY")) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }

  // CREATE TRIGGER <name> ... BEGIN <trigger-stmts>; END
  if (isWord(body[1], "TRIGGER")) {
    let idx = 2;
    if (
      isWord(body[idx], "IF") &&
      isWord(body[idx + 1], "NOT") &&
      isWord(body[idx + 2], "EXISTS")
    ) {
      idx += 3;
    }
    if (!isIdentifier(body[idx])) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    const triggerName = identValue(body[idx]!);
    if (triggerName.toLowerCase().startsWith("_pirate_")) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    // Locate BEGIN before any top-level semicolon, then ensure the matching
    // END is the final token of the statement (so no second top-level SQL
    // statement can be smuggled after END;).
    let beginIdx = -1;
    for (let j = idx + 1; j < body.length; j++) {
      if (isPunct(body[j], ";")) {
        throw Error("web2_upgrade_non_additive_migration_statement");
      }
      if (isWord(body[j], "BEGIN")) {
        beginIdx = j;
        break;
      }
    }
    if (beginIdx < 0 || beginIdx >= body.length - 2) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    // Track nested CASE ... END inside trigger body; the BEGIN block itself
    // must close at the exact last token (body.length - 1).
    let depth = 1;
    let endIdx = -1;
    for (let j = beginIdx + 1; j < body.length; j++) {
      if (isWord(body[j], "CASE") || isWord(body[j], "BEGIN")) {
        depth++;
      } else if (isWord(body[j], "END")) {
        depth--;
        if (depth === 0) {
          endIdx = j;
          break;
        }
      }
    }
    if (endIdx !== body.length - 1) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    return { kind: "trigger", objectName: triggerName };
  }

  // Non-trigger CREATE statements must contain ZERO internal semicolons.
  for (const tok of body) {
    if (isPunct(tok, ";")) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
  }

  // CREATE TABLE <name> (...)
  if (isWord(body[1], "TABLE")) {
    let idx = 2;
    if (
      isWord(body[idx], "IF") &&
      isWord(body[idx + 1], "NOT") &&
      isWord(body[idx + 2], "EXISTS")
    ) {
      idx += 3;
    }
    if (!isIdentifier(body[idx])) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    const tableName = identValue(body[idx]!);
    if (
      tableName.toLowerCase().startsWith("_pirate_") ||
      tableName.toLowerCase().startsWith("sqlite_")
    ) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    // Refuse CREATE TABLE ... AS SELECT ... (disallow hidden data copying)
    for (let j = idx + 1; j < body.length; j++) {
      if (isPunct(body[j], "(")) break;
      if (isWord(body[j], "AS")) {
        throw Error("web2_upgrade_non_additive_migration_statement");
      }
    }
    return { kind: "table", objectName: tableName };
  }

  // CREATE [UNIQUE] INDEX <name> ON ...
  if (
    isWord(body[1], "INDEX") ||
    (isWord(body[1], "UNIQUE") && isWord(body[2], "INDEX"))
  ) {
    let idx = isWord(body[1], "UNIQUE") ? 3 : 2;
    if (
      isWord(body[idx], "IF") &&
      isWord(body[idx + 1], "NOT") &&
      isWord(body[idx + 2], "EXISTS")
    ) {
      idx += 3;
    }
    if (!isIdentifier(body[idx])) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    const indexName = identValue(body[idx]!);
    if (
      indexName.toLowerCase().startsWith("_pirate_") ||
      indexName.toLowerCase().startsWith("sqlite_")
    ) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    return { kind: "index", objectName: indexName };
  }

  // CREATE VIEW <name> AS ...
  if (isWord(body[1], "VIEW")) {
    let idx = 2;
    if (
      isWord(body[idx], "IF") &&
      isWord(body[idx + 1], "NOT") &&
      isWord(body[idx + 2], "EXISTS")
    ) {
      idx += 3;
    }
    if (!isIdentifier(body[idx])) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    const viewName = identValue(body[idx]!);
    if (viewName.toLowerCase().startsWith("_pirate_")) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
    return { kind: "view", objectName: viewName };
  }

  throw Error("web2_upgrade_non_additive_migration_statement");
}

/** Strict exact-token statement verifier exclusively for the reviewed
 * 0024_reward_claim_expiry.sql migration (exact SHA-256 bound):
 * 1. PRAGMA foreign_keys = ON
 * 2. ALTER TABLE reward_offers ADD COLUMN settled_at INTEGER
 * 3. UPDATE reward_offers SET settled_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 *    WHERE state = 'settled' AND settled_at IS NULL */
function parseReviewedRewardClaimExpiryStatement(
  statement: string,
): "pragma_fk" | "alter_reward_offers_settled_at" | "backfill_reward_offers_settled_at" {
  if (typeof statement !== "string" || !statement.trim()) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }
  const tokens = tokenizeSqlite(statement);
  if (!tokens.length) {
    throw Error("web2_upgrade_non_additive_migration_statement");
  }
  let end = tokens.length;
  if (isPunct(tokens[end - 1], ";")) end--;
  if (end <= 0) throw Error("web2_upgrade_non_additive_migration_statement");
  const body = tokens.slice(0, end);
  for (const tok of body) {
    if (isPunct(tok, ";")) {
      throw Error("web2_upgrade_non_additive_migration_statement");
    }
  }
  // PRAGMA foreign_keys = ON
  if (
    body.length === 4 &&
    isWord(body[0], "PRAGMA") &&
    isIdentifier(body[1]) &&
    identValue(body[1]!).toLowerCase() === "foreign_keys" &&
    isPunct(body[2], "=") &&
    isWord(body[3], "ON")
  ) {
    return "pragma_fk";
  }
  // ALTER TABLE reward_offers ADD COLUMN settled_at INTEGER
  if (
    body.length === 7 &&
    isWord(body[0], "ALTER") &&
    isWord(body[1], "TABLE") &&
    isIdentifier(body[2]) &&
    identValue(body[2]!).toLowerCase() === "reward_offers" &&
    isWord(body[3], "ADD") &&
    isWord(body[4], "COLUMN") &&
    isIdentifier(body[5]) &&
    identValue(body[5]!).toLowerCase() === "settled_at" &&
    isWord(body[6], "INTEGER")
  ) {
    return "alter_reward_offers_settled_at";
  }
  // UPDATE reward_offers SET settled_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  // WHERE state = 'settled' AND settled_at IS NULL
  if (
    body.length === 26 &&
    isWord(body[0], "UPDATE") &&
    isIdentifier(body[1]) &&
    identValue(body[1]!).toLowerCase() === "reward_offers" &&
    isWord(body[2], "SET") &&
    isIdentifier(body[3]) &&
    identValue(body[3]!).toLowerCase() === "settled_at" &&
    isPunct(body[4], "=") &&
    isWord(body[5], "CAST") &&
    isPunct(body[6], "(") &&
    isWord(body[7], "STRFTIME") &&
    isPunct(body[8], "(") &&
    body[9]?.kind === "string" &&
    body[9].value === "%s" &&
    isPunct(body[10], ",") &&
    body[11]?.kind === "string" &&
    body[11].value === "now" &&
    isPunct(body[12], ")") &&
    isWord(body[13], "AS") &&
    isWord(body[14], "INTEGER") &&
    isPunct(body[15], ")") &&
    isPunct(body[16], "*") &&
    body[17]?.kind === "number" &&
    body[17].value === "1000" &&
    isWord(body[18], "WHERE") &&
    isIdentifier(body[19]) &&
    identValue(body[19]!).toLowerCase() === "state" &&
    isPunct(body[20], "=") &&
    body[21]?.kind === "string" &&
    body[21].value === "settled" &&
    isWord(body[22], "AND") &&
    isIdentifier(body[23]) &&
    identValue(body[23]!).toLowerCase() === "settled_at" &&
    isWord(body[24], "IS") &&
    isWord(body[25], "NULL")
  ) {
    return "backfill_reward_offers_settled_at";
  }
  throw Error("web2_upgrade_non_additive_migration_statement");
}

const STUDY_ATTEMPT_COLUMNS =
  "attempt_id,account_id,community_id,request_id,line_json,policy,started_at,completed_at,state,audio_digest,audio_duration_ms,lesson_id,presentation_number,take_number,grade_json,failure";

/** The one table rebuild an upgrade may run: 0028 recreates study_attempts with
 * a wider grader CHECK. The table is dropped, so every statement must match in
 * order, above all the copy of every column that precedes the drop. */
function verifyReviewedStudyGraderV5Statements(
  statements: readonly string[],
): void {
  const refuse = () => {
    throw Error("web2_upgrade_non_additive_migration_statement");
  };
  const rows = statements.filter((statement) => statement.trim());
  const [create, ...rest] = rows;
  if (!create) return refuse();
  const created = parseTopLevelAdditiveSqlStatement(create, 28);
  if (created.kind !== "table" || created.objectName !== "study_attempts_v5")
    refuse();
  const spelled = (statement: string) =>
    tokenizeSqlite(statement)
      .map((token) => token.value)
      .join(" ");
  const expected = [
    `INSERT INTO study_attempts_v5(${STUDY_ATTEMPT_COLUMNS}) SELECT ${STUDY_ATTEMPT_COLUMNS} FROM study_attempts;`,
    "DROP TABLE study_attempts;",
    "ALTER TABLE study_attempts_v5 RENAME TO study_attempts;",
    "CREATE INDEX study_attempts_owner ON study_attempts(account_id,community_id,started_at DESC);",
    "INSERT INTO setup_schema(version) VALUES(28);",
  ];
  if (
    rest.length !== expected.length ||
    !rest.every((statement, i) => spelled(statement) === spelled(expected[i]!))
  )
    refuse();
}

// The SQL digest pins the file. Check the split that D1 actually executes too.
function verifyQuicknetStatements(statements: readonly string[]) {
  const [funding, audit, slots] = statements;
  if (
    statements.length !== 3 ||
    funding !== "ALTER TABLE reward_inventory ADD COLUMN funding_high TEXT;" ||
    audit !== "\nALTER TABLE reward_inventory ADD COLUMN audit_high TEXT;" ||
    !slots
  ) throw Error("web2_upgrade_non_additive_migration_statement");
  const created = parseTopLevelAdditiveSqlStatement(slots, 30);
  if (created.kind !== "table" || created.objectName !== "reward_anchor_slots")
    throw Error("web2_upgrade_non_additive_migration_statement");
}

function parseMigrationNumericPrefix(name: string): number {
  const m = /^(\d{4})_[A-Za-z0-9_]+\.sql$/.exec(name);
  if (!m) throw Error("web2_upgrade_migration_not_pure_append");
  return Number(m[1]);
}

async function verifyMigrationEntries(
  migrations: readonly MigrationPlanEntry[],
): Promise<string> {
  if (!Array.isArray(migrations) || !migrations.length) {
    throw Error("web2_upgrade_plan_invalid");
  }
  const seen = new Set<string>();
  let lastPrefix = -1;
  for (const m of migrations) {
    if (
      typeof m?.name !== "string" ||
      typeof m.sha256 !== "string" ||
      typeof m.sql !== "string" ||
      !Array.isArray(m.statements) ||
      !m.statements.length ||
      m.statements.join("") !== m.sql ||
      (await sha256Hex(m.sql)) !== m.sha256
    ) {
      throw Error("Migration bytes changed");
    }
    const prefix = parseMigrationNumericPrefix(m.name);
    if (seen.has(m.name) || prefix <= lastPrefix) {
      throw Error("web2_upgrade_migration_not_pure_append");
    }
    seen.add(m.name);
    lastPrefix = prefix;
  }
  return sha256Hex(
    JSON.stringify(migrations.map((m) => ({ name: m.name, sha256: m.sha256 }))),
  );
}

/** Validate a migration ledger transition from prior -> successor:
 * - Verifies byte integrity of every successor migration entry.
 * - Requires prior to be an exact byte-identical prefix of successor.
 * - For same-schema (zero appended migrations), returns mode: "same_schema".
 * - For schema-migrating upgrades (appended.length > 0), requires BOTH:
 *   1. Exact match against a bounded reviewed append-only profile, AND
 *   2. Top-level parsed additive SQL verification of every statement in every
 *      appended migration (including proper CREATE TRIGGER BEGIN..END parsing),
 *      or the exact statements of a reviewed 0024, 0028 or 0030. */
export async function validateAppendOnlyMigrationTransition(
  priorPrefix: ReadonlyArray<{ name: string; sha256: string }>,
  successorMigrations: readonly MigrationPlanEntry[],
): Promise<ValidatedAppendOnlyTransition> {
  if (!Array.isArray(priorPrefix) || !priorPrefix.length) {
    throw Error("web2_upgrade_plan_invalid");
  }
  const successorLedgerDigest = await verifyMigrationEntries(successorMigrations);
  if (successorMigrations.length < priorPrefix.length) {
    throw Error("web2_upgrade_migration_not_pure_append");
  }
  for (let i = 0; i < priorPrefix.length; i++) {
    const prev = priorPrefix[i]!;
    const next = successorMigrations[i]!;
    if (prev.name !== next.name || prev.sha256 !== next.sha256) {
      throw Error("web2_upgrade_migration_not_pure_append");
    }
  }
  const priorLedgerDigest = await sha256Hex(
    JSON.stringify(priorPrefix.map((m) => ({ name: m.name, sha256: m.sha256 }))),
  );
  const appended = successorMigrations.slice(priorPrefix.length);
  if (!appended.length) {
    return {
      mode: "same_schema",
      profileId: null,
      requiresPrivateDance: false,
      allowedAlteredTables: [],
      priorCount: priorPrefix.length,
      successorCount: successorMigrations.length,
      priorLedgerDigest,
      successorLedgerDigest,
      appended: [],
      appendedDigest: null,
    };
  }

  const matchedProfile = SUPPORTED_APPEND_ONLY_MIGRATION_PROFILES.find(
    (profile) =>
      profile.migrations.length === appended.length &&
      profile.migrations.every(
        (expected, idx) =>
          appended[idx]!.name === expected.name &&
          appended[idx]!.sha256 === expected.sha256,
      ),
  );
  if (
    !matchedProfile ||
    (matchedProfile.id === LIVE_QUICKNET_AFTER_STUDY_PROFILE_ID &&
      (!priorPrefix.some((m) => m.name === "0011_manual_rewards.sql" &&
        m.sha256 === "7de556f8d9619f17eef00f982e5bc483bc15b46afb51967972b1815b2acef7eb") ||
       !priorPrefix.some((m) => m.name === "0014_reward_closure_snapshots.sql" &&
        m.sha256 === "f473e9aa10574255000a3cb9632d887aeb0b03cfc50546ccadf45ed5c521666d") ||
       !priorPrefix.some((m) => m.name === REWARD_CLAIM_EXPIRY_ENTRY.name &&
        m.sha256 === REWARD_CLAIM_EXPIRY_ENTRY.sha256))) ||
    (matchedProfile.migrations[0]?.name === LIVE_AFTER_STUDY_ENTRY.name &&
      (priorPrefix.at(-1)?.name !== STUDY_GRADER_V5_ENTRY.name ||
        priorPrefix.at(-1)?.sha256 !== STUDY_GRADER_V5_ENTRY.sha256 ||
        priorPrefix.some((m) => /^002[567]_/.test(m.name))))
  ) {
    throw Error("web2_upgrade_unreviewed_migration_append_profile");
  }

  for (const migration of appended) {
    if (migration.name === QUICKNET_ENTRY.name) {
      verifyQuicknetStatements(migration.statements);
      continue;
    }
    if (
      migration.name === REWARD_CLAIM_EXPIRY_MIGRATION_NAME &&
      migration.sha256 === REWARD_CLAIM_EXPIRY_MIGRATION_SHA256
    ) {
      const seenKinds = new Set<string>();
      for (const stmt of migration.statements) {
        if (!stmt.trim()) continue;
        const kind = parseReviewedRewardClaimExpiryStatement(stmt);
        if (seenKinds.has(kind)) {
          throw Error("web2_upgrade_non_additive_migration_statement");
        }
        seenKinds.add(kind);
      }
      if (!seenKinds.has("alter_reward_offers_settled_at")) {
        throw Error("web2_upgrade_non_additive_migration_statement");
      }
      continue;
    }
    if (
      migration.name === STUDY_GRADER_V5_MIGRATION_NAME &&
      migration.sha256 === STUDY_GRADER_V5_MIGRATION_SHA256
    ) {
      verifyReviewedStudyGraderV5Statements(migration.statements);
      continue;
    }
    const expectedVersion = parseMigrationNumericPrefix(migration.name);
    let sawSetupVersion = false;
    for (const stmt of migration.statements) {
      if (!stmt.trim()) continue;
      const parsed = parseTopLevelAdditiveSqlStatement(stmt, expectedVersion);
      if (parsed.kind === "setup_schema_version") {
        if (sawSetupVersion) {
          throw Error("web2_upgrade_non_additive_migration_statement");
        }
        sawSetupVersion = true;
      }
    }
  }

  const appendedDigest = await sha256Hex(
    JSON.stringify(appended.map((m) => ({ name: m.name, sha256: m.sha256 }))),
  );
  return {
    mode: "append_only",
    profileId: matchedProfile.id,
    requiresPrivateDance:
      matchedProfile.privateDance === "inherited"
        ? priorPrefix.some((m) => m.name === DANCE_PRIVATE_ENTRY.name)
        : matchedProfile.privateDance,
    allowedAlteredTables: [...(matchedProfile.allowedAlteredTables ?? [])],
    priorCount: priorPrefix.length,
    successorCount: successorMigrations.length,
    priorLedgerDigest,
    successorLedgerDigest,
    appended,
    appendedDigest,
  };
}
