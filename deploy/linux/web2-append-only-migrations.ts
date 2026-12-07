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
  readonly privateDance: boolean;
  readonly migrations: ReadonlyArray<{
    readonly name: string;
    readonly sha256: string;
  }>;
}

/** First bounded supported append-only migration profile (0022 + 0023). */
export const SUPPORTED_APPEND_ONLY_MIGRATION_PROFILES: ReadonlyArray<AppendOnlyMigrationProfile> =
  [
    {
      id: "private-dance-v1",
      privateDance: true,
      migrations: [
        {
          name: "0022_dance_private_practice.sql",
          sha256:
            "18c41e8e0bcb281ceda86b1bd6f3f3859232c143bd8728aebbd5bd1597f6f4d3",
        },
        {
          name: "0023_dance_private_verdict_release.sql",
          sha256:
            "dfa29b5cfa6bf55317506be2862ab3a1c9dbaf362fc719d539a84ed43aaaa57f",
        },
      ],
    },
  ];

export interface ValidatedAppendOnlyTransition {
  mode: "same_schema" | "append_only";
  profileId: string | null;
  requiresPrivateDance: boolean;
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
 *   1. Exact match against a bounded reviewed append-only profile (0022+0023), AND
 *   2. Top-level parsed additive SQL verification of every statement in every
 *      appended migration (including proper CREATE TRIGGER BEGIN..END parsing). */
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
  if (!matchedProfile) {
    throw Error("web2_upgrade_unreviewed_migration_append_profile");
  }

  for (const migration of appended) {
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
    requiresPrivateDance: matchedProfile.privateDance,
    priorCount: priorPrefix.length,
    successorCount: successorMigrations.length,
    priorLedgerDigest,
    successorLedgerDigest,
    appended,
    appendedDigest,
  };
}
