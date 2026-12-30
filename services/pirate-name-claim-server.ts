// Standalone runnable HTTP server entrypoint for the V4 `.pirate` name claim service.
// Mounts `pirateNameClaimApi` (/api/pirate-names/{quote,suggest,claims,...}) + GET /healthz,
// provides an atomic SQLite/D1 storage adapter with schema bootstrap for
// `schema/pirate-name-claims-v4.sql`, explicit typed configuration validation,
// asymmetric Ed25519 per-community bearer authentication, and graceful shutdown.
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import {
  getAddress,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
  type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import { createHsdIssuanceScopeProofPort } from "../packages/community-names/hns-binding.ts";
import { formatShownTld, parseTldLabel } from "../packages/community-names/name-label.ts";
import type { ScopeAuthorizationV4, SharedV4Timing, V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  isCanonicalSharedLabel,
  isCanonicalTldLabel,
  requireNonzeroAddress,
  requireNonzeroBytes32,
  requireUint64,
  sharedNamespaceIdFor,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  clearPrimaryHandleV5,
  getMemberPrimaryHandleV5,
  listMemberHoldingsV5,
  listMemberReceivedNamesV5,
  reconcileMemberUnlinkedWalletsV5,
  selectPrimaryHandleV5,
  syncHoldingsIndexV5,
  type HoldingsWorkerFreshnessV5,
  type SyncHoldingsIndexResult,
} from "../packages/community-names/holdings-indexer.ts";
import {
  assertActiveReader, installClaimsBarrier, isRetiredBucket, retireMaskedBucket,
} from "../packages/community-names/restore-hold.ts";
import {
  assertClaimsDbScopeMatches,
  assertClaimsSchemaUpToDate,
  ensureClaimsDbScopeBound,
  listStoredTlds,
  retireStoredTld,
  seedStoredTld,
  setStoredTldClaimsEnabled,
  upsertStoredTld,
} from "../packages/community-names/tld-store.ts";
import {
  parseSharedRegistrySourceV4,
  sharedRegistryV4Build,
  sharedSourceSha256V4,
  v4RegistryArtifact,
  type PinnedBlock,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";
import {
  writeClaimsEnabledWithAudit,
  type SerializedClaimsWriterPort,
} from "../packages/community-names/operator-claims-audit.ts";
import {
  ClaimAuthError,
  createEd25519TokenVerifier,
  parseEd25519PublicKeyDer,
  signEd25519ClaimAuthToken,
  type ClaimAuthConfig,
  type ClaimAuthTokenPayload,
  type ClaimTokenIssuerConfig,
} from "./pirate-name-claim-auth.ts";
import {
  createEd25519OperatorTokenVerifier,
  signEd25519OperatorAuthToken,
  type OperatorAuthConfig,
  type OperatorAuthTokenPayload,
  type VerifiedOperatorActor,
} from "./pirate-operator-auth.ts";
import {
  createLoopbackOperatorRecheck,
  parseOperatorRecheckClientConfig,
  type OperatorRecheckClientConfig,
  type OperatorRecheckResult,
} from "./pirate-operator-recheck-client.ts";
import {
  operatorClaimsApi,
  type OperatorClaimsAuthResult,
  type OperatorClaimsPricingState,
} from "./pirate-operator-claims-api.ts";
import { operatorNamesReadApi } from "./pirate-operator-names-read-api.ts";
import {
  canonicalGlueAddress,
  checkOperatorReadEnrollment,
  configuredOperatorReads,
  ManagedHsdRpcClient,
  parseOperatorReadConfig,
  type OperatorReadConfig,
} from "./pirate-operator-read-config.ts";
import type { OperatorTldReadOptions } from "../packages/community-names/operator-tld-read.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { policyScope, type PolicyOptions } from "../packages/community-names/operator-policy-read.ts";
import { operatorPolicyApi } from "./pirate-operator-policy-api.ts";
import { operatorWriteApi } from "./pirate-operator-write-api.ts";
import { sqliteWritePlans, type WritePlans } from "../packages/community-names/operator-write-store.ts";
import { memberPaymentApi, type MemberAuthResult } from "./pirate-member-payment-api.ts";
import { sqliteMemberPaymentStore, type MemberPaymentStore } from "../packages/community-names/member-payment-store.ts";
import { fallingAuctionApi, type FallingAuctionAuth } from "./pirate-falling-auction-api.ts";
import { sqliteFallingAuctionStore, type FallingAuctionStore } from "../packages/community-names/falling-auction-store.ts";
import { highestBidAuctionApi, type HighestBidAuctionAuth } from "./pirate-highest-bid-auction-api.ts";
import { sqliteHighestBidAuctionStore, type HighestBidAuctionStore } from "../packages/community-names/highest-bid-auction-store.ts";
import {
  createPirateNamesUnifiedRouter,
  normalizePirateNamesRoute,
  type PirateNamesExtensionRoute,
} from "./pirate-names-unified-router.ts";
import { createClaimAllowanceMonitor } from "./pirate-name-claim-allowance.ts";
import {
  isClaimChainPermitted,
  pirateNameClaimApi,
  PirateClaimServiceError,
  PirateNameClaimService,
  sanitizePublicErrorMessage,
  type PirateClaimGasConfig,
  type PirateClaimSubject,
  type PirateHandlesApiPort,
  type PirateTldRouteEntry,
  type PirateTldSummaryView,
  type SuggestRateLimitConfig,
} from "./pirate-name-claim-service.ts";
import type { SpecialNameRule } from "../packages/community-names/tld-admission.ts";

export const DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS = 900;
export const DEFAULT_INDEXER_INTERVAL_SECONDS = 15;
const MEGAETH_CHAIN_IDS = new Set<number>([6343, 4326]);

export {
  createLoopbackOperatorRecheck,
  parseOperatorRecheckClientConfig,
  signEd25519ClaimAuthToken,
  signEd25519OperatorAuthToken,
  type ClaimAuthConfig,
  type ClaimAuthTokenPayload,
  type ClaimTokenIssuerConfig,
  type OperatorAuthConfig,
  type OperatorAuthTokenPayload,
  type OperatorRecheckClientConfig,
  type OperatorRecheckResult,
  type PirateNamesExtensionRoute,
  type VerifiedOperatorActor,
};

const MAX_REQUEST_BODY_BYTES = 32_768;
const CLAIMS_SCHEMA_URL = new URL("../schema/pirate-name-claims-v4.sql", import.meta.url);

export function loadClaimsSchemaStatements(): string[] {
  const ddl = readFileSync(CLAIMS_SCHEMA_URL, "utf8");
  return ddl
    .split("-- @statement\n")
    .slice(1)
    .map((stmt) => stmt.trim())
    .filter(Boolean);
}

/** Execute `schema/pirate-name-claims-v4.sql` idempotently against any D1Database
 * and refuse to start if an existing database retains outdated table CHECK constraints. */
export async function bootstrapClaimsSchema(db: D1Database): Promise<void> {
  const statements = loadClaimsSchemaStatements();
  await db.batch(statements.map((sql) => db.prepare(sql)));
  await assertClaimsSchemaUpToDate(db);
}

function normalizeSqliteRow<T>(row: unknown): T | null {
  if (!row || typeof row !== "object") return null;
  // node:sqlite returns null-prototype rows; copy into a standard object to match Cloudflare D1.
  return Object.assign({}, row) as T;
}

class SqliteD1PreparedStatement {
  readonly #sqlite: DatabaseSync;
  readonly #sql: string;
  readonly #params: readonly SQLInputValue[];

  constructor(sqlite: DatabaseSync, sql: string, params: readonly SQLInputValue[] = []) {
    this.#sqlite = sqlite;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): SqliteD1PreparedStatement {
    return new SqliteD1PreparedStatement(this.#sqlite, this.#sql, values as SQLInputValue[]);
  }

  executeSync(): D1Result<Record<string, unknown>> {
    const stmt = this.#sqlite.prepare(this.#sql);
    const trimmed = this.#sql.trimStart().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || trimmed.startsWith("WITH")) {
      const rows = stmt.all(...this.#params).map((r) => normalizeSqliteRow<Record<string, unknown>>(r)!);
      return { success: true, results: rows, meta: {} as D1Result["meta"] };
    }
    const info = stmt.run(...this.#params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } as D1Result["meta"],
    };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.#sqlite.prepare(this.#sql);
    const row = normalizeSqliteRow<Record<string, unknown>>(stmt.get(...this.#params));
    if (!row) return null;
    if (colName !== undefined) return (row[colName] as T) ?? null;
    return row as unknown as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.#sqlite.prepare(this.#sql);
    const rows = stmt.all(...this.#params).map((r) => normalizeSqliteRow<T>(r)!);
    return { success: true, results: rows, meta: {} as D1Result["meta"] };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as unknown as D1Result<T>;
  }
}

/** Atomic SQLite adapter implementing the Cloudflare D1Database subset used by PirateNameClaimService. */
export function openClaimsSqliteD1(sqlitePath: string): {
  db: D1Database;
  sqlite: DatabaseSync;
  bootstrap: () => Promise<void>;
  close: () => void;
} {
  if (typeof sqlitePath !== "string" || sqlitePath.trim().length === 0) {
    throw new Error("invalid_config: sqlitePath must be a non-empty path or ':memory:'");
  }
  const trimmed = sqlitePath.trim();
  if (trimmed !== ":memory:") {
    mkdirSync(dirname(trimmed), { recursive: true });
  }
  const sqlite = new DatabaseSync(trimmed);
  sqlite.exec("PRAGMA foreign_keys = ON;");
  if (trimmed !== ":memory:") {
    // Use rollback-journal (DELETE) mode rather than WAL so separate unprivileged Unix users
    // (the DNS updater and the profile host) can open this file read-only without needing
    // directory write permission to create or lock a WAL `-shm` file.
    sqlite.exec("PRAGMA journal_mode = DELETE;");
    sqlite.exec("PRAGMA busy_timeout = 5000;");
  }

  const adapter = {
    prepare(sql: string) {
      return new SqliteD1PreparedStatement(sqlite, sql) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          if (!(stmt instanceof SqliteD1PreparedStatement)) {
            throw new Error("sqlite_d1_foreign_statement");
          }
          results.push(stmt.executeSync() as unknown as D1Result<T>);
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  let closed = false;
  return {
    db: adapter,
    sqlite,
    bootstrap: () => bootstrapClaimsSchema(adapter),
    close: () => {
      if (!closed) {
        closed = true;
        sqlite.close();
      }
    },
  };
}

export function createEd25519BearerAuthenticator(
  auth: ClaimAuthConfig,
  expectedCommunityId: Hex,
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
): (request: Request) => Promise<PirateClaimSubject | null> {
  const verify = createEd25519TokenVerifier(auth, expectedCommunityId, nowSec);
  return async (request: Request): Promise<PirateClaimSubject | null> => {
    try {
      return await verify(request.headers.get("authorization"));
    } catch (error) {
      if (error instanceof ClaimAuthError) {
        throw new PirateClaimServiceError("unauthorized", 401, error.message);
      }
      throw error;
    }
  };
}

export interface HsdProofConfig {
  nodeUrl: string;
  apiKey?: string;
  expectedNetwork: "main" | "regtest";
  expectedHolderAddress?: string;
  expectedGlueAddresses?: string[];
  requireEvmDelegation?: boolean;
  proofValiditySeconds?: number;
}

export interface PirateClaimServerTldConfig {
  tld: string;
  authorization: ScopeAuthorizationV4;
  claimsEnabled?: boolean;
  gas?: PirateClaimGasConfig;
  hsd?: HsdProofConfig;
  specialNameRules?: readonly SpecialNameRule[];
  suggestMaxAttempts?: number;
  suggestRateLimit?: SuggestRateLimitConfig;
}

export interface PirateClaimServerOperatorClaimsConfig {
  trustedOrigin: string;
  recheck: OperatorRecheckClientConfig;
}

export interface PirateClaimServerOperatorPolicyConfig {
  policyDbPath: string;
  entranceLabels?: Record<string, string | null>;
}

export interface PirateClaimServerOperatorWriteConfig {
  policyDbPath: string;
  plansDbPath: string;
  surface?: "setup" | "manage";
  entranceLabels?: Record<string, string | null>;
}

export interface PirateClaimServerMemberPaymentConfig {
  dbPath: string;
  defaultDeadlineSeconds?: number;
  entranceLabels?: Record<string, string | null>;
}

export interface PirateClaimServerAuctionConfig {
  auctionAddress: Address;
  dbPath: string;
  entranceLabels?: Record<string, string | null>;
}

export interface PirateClaimServerConfig {
  host: string;
  port: number;
  tld: string;
  /** Optional ordered list of TLDs offered by this server (defaults to single entry from `tld`/`authorization`). */
  tlds?: PirateClaimServerTldConfig[];
  claimsEnabled?: boolean;
  specialNameRules?: readonly SpecialNameRule[];
  sqlitePath?: string;
  rpcUrl: string;
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  maxSourceAgeSeconds: number;
  authorization: ScopeAuthorizationV4;
  timing: SharedV4Timing;
  gas: PirateClaimGasConfig;
  grantSignerPrivateKey?: Hex;
  submitterPrivateKey?: Hex;
  auth?: ClaimAuthConfig;
  operatorAuth?: OperatorAuthConfig;
  trustedOrigin?: string;
  operatorClaims?: PirateClaimServerOperatorClaimsConfig;
  operatorNamesRead?: OperatorReadConfig;
  operatorPolicy?: PirateClaimServerOperatorPolicyConfig;
  operatorWrite?: PirateClaimServerOperatorWriteConfig;
  memberPayment?: PirateClaimServerMemberPaymentConfig;
  fallingAuction?: PirateClaimServerAuctionConfig;
  highestBidAuction?: PirateClaimServerAuctionConfig;
  hsd?: HsdProofConfig;
  suggestMaxAttempts: number;
  suggestRateLimit?: SuggestRateLimitConfig;
  /** Background holdings, policy and pending-claim catch-up interval in seconds (default 15; 0 disables timer). */
  indexerIntervalSeconds?: number;
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid_config: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parseHttpUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`invalid_config: ${label} must be a non-empty URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid_config: ${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid_config: ${label} must use http or https`);
  }
  return value;
}

function parsePositiveBigInt(value: unknown, label: string, allowZero = false): bigint {
  let out: bigint;
  if (typeof value === "bigint") out = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) out = BigInt(value);
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) out = BigInt(value.trim());
  else throw new Error(`invalid_config: ${label} must be a non-negative integer`);
  if (allowZero ? out < 0n : out <= 0n) {
    throw new Error(`invalid_config: ${label} must be ${allowZero ? ">= 0" : "> 0"}`);
  }
  return out;
}

function parsePrivateKeyHex(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`invalid_config: ${label} must be a 32-byte 0x-prefixed hex key`);
  }
  if (/^0x0{64}$/.test(value)) {
    throw new Error(`invalid_config: ${label} must not be zero`);
  }
  return value as Hex;
}

function parseGas(rawGasVal: unknown, label: string): PirateClaimGasConfig {
  const rawGas = assertObject(rawGasVal, label);
  const gasLimit = parsePositiveBigInt(rawGas.gasLimit, `${label}.gasLimit`);
  const maxFeePerGas = parsePositiveBigInt(rawGas.maxFeePerGas, `${label}.maxFeePerGas`);
  const maxPriorityFeePerGas = parsePositiveBigInt(rawGas.maxPriorityFeePerGas, `${label}.maxPriorityFeePerGas`, true);
  if (maxPriorityFeePerGas > maxFeePerGas) {
    throw new Error(`invalid_config: ${label}.maxPriorityFeePerGas exceeds ${label}.maxFeePerGas`);
  }
  requireNonzeroBytes32(rawGas.budgetBucket, "invalid_config");
  const budgetLimitWei = parsePositiveBigInt(rawGas.budgetLimitWei, `${label}.budgetLimitWei`);
  if (budgetLimitWei < gasLimit * maxFeePerGas) {
    throw new Error(`invalid_config: ${label}.budgetLimitWei is smaller than one transaction maxGasWei`);
  }
  return {
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas,
    budgetBucket: rawGas.budgetBucket,
    budgetLimitWei,
  };
}

export function parseClaimServerConfig(raw: unknown): PirateClaimServerConfig {
  const obj = assertObject(raw, "config");
  const host = typeof obj.host === "string" && obj.host.trim() ? obj.host.trim() : "127.0.0.1";
  const rawPort = obj.port ?? 8787;
  const port = typeof rawPort === "string" && /^\d+$/.test(rawPort) ? Number(rawPort) : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("invalid_config: port must be an integer between 0 and 65535");
  }
  const tld = typeof obj.tld === "string" ? obj.tld.trim().toLowerCase() : "pirate";
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_config: invalid tld ${tld}`);
  }
  const sqlitePath = obj.sqlitePath === undefined ? undefined : String(obj.sqlitePath).trim();
  if (sqlitePath !== undefined && sqlitePath.length === 0) {
    throw new Error("invalid_config: sqlitePath cannot be empty");
  }
  const rpcUrl = parseHttpUrl(obj.rpcUrl, "rpcUrl");
  const source = parseSharedRegistrySourceV4(obj.source);
  const computedSourceSha = sharedSourceSha256V4(source);
  const expectedSourceSha256 = String(obj.expectedSourceSha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSourceSha256) || expectedSourceSha256 !== computedSourceSha) {
    throw new Error("invalid_config: expectedSourceSha256 does not match parsed V4 source");
  }
  const maxSourceAgeSeconds = Number(obj.maxSourceAgeSeconds ?? DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS);
  if (!Number.isSafeInteger(maxSourceAgeSeconds) || maxSourceAgeSeconds < 1 || maxSourceAgeSeconds > 5400) {
    throw new Error("invalid_config: maxSourceAgeSeconds must be an integer between 1 and 5400");
  }
  if (MEGAETH_CHAIN_IDS.has(source.chainId) && maxSourceAgeSeconds < DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS) {
    throw new Error(
      `invalid_config: maxSourceAgeSeconds must be >= ${DEFAULT_CLAIM_MAX_SOURCE_AGE_SECONDS} on MegaETH chains`,
    );
  }

  const parseAuthorization = (rawAuthVal: unknown, targetTld: string, label: string): ScopeAuthorizationV4 => {
    const rawAuth = assertObject(rawAuthVal, label);
    const expectedNamespaceId = sharedNamespaceIdFor(targetTld);
    requireNonzeroBytes32(rawAuth.namespaceId, "invalid_config");
    requireNonzeroBytes32(rawAuth.communityId, "invalid_config");
    requireNonzeroBytes32(rawAuth.installationId, "invalid_config");
    requireNonzeroBytes32(rawAuth.namespaceAuthorizationHash, "invalid_config");
    requireNonzeroBytes32(rawAuth.evidenceHash, "invalid_config");
    const nsAuthRev = parsePositiveBigInt(rawAuth.namespaceAuthorizationRevision, `${label}.namespaceAuthorizationRevision`);
    requireUint64(nsAuthRev, true, "invalid_config");
    if (rawAuth.namespaceId.toLowerCase() !== expectedNamespaceId.toLowerCase()) {
      throw new Error(`invalid_config: ${label}.namespaceId does not match tld`);
    }
    return {
      namespaceId: rawAuth.namespaceId,
      communityId: rawAuth.communityId,
      installationId: rawAuth.installationId,
      controller: requireNonzeroAddress(rawAuth.controller, "invalid_config"),
      namespaceAuthorizationHash: rawAuth.namespaceAuthorizationHash,
      namespaceAuthorizationRevision: nsAuthRev,
      evidenceHash: rawAuth.evidenceHash,
    };
  };

  const parseSpecialRules = (rawRules: unknown, label: string): SpecialNameRule[] | undefined => {
    if (rawRules === undefined) return undefined;
    if (!Array.isArray(rawRules)) {
      throw new Error(`invalid_config: ${label} must be an array`);
    }
    return rawRules.map((item, idx) => {
      const r = assertObject(item, `${label}[${idx}]`);
      const ruleLabel = typeof r.label === "string" ? r.label.trim().toLowerCase() : "";
      const ruleKind = typeof r.kind === "string" ? r.kind.trim().toLowerCase() : "";
      if (!isCanonicalSharedLabel(ruleLabel, 1) || !ruleKind) {
        throw new Error(`invalid_config: ${label}[${idx}] requires canonical label and non-empty kind`);
      }
      return { label: ruleLabel, kind: ruleKind };
    });
  };

  const parseHsd = (rawHsdVal: unknown, label: string): HsdProofConfig => {
    const rawHsd = assertObject(rawHsdVal, label);
    if (obj.operatorNamesRead !== undefined && (
      (rawHsd.requireEvmDelegation !== undefined && typeof rawHsd.requireEvmDelegation !== "boolean") ||
      (rawHsd.expectedHolderAddress !== undefined &&
        (typeof rawHsd.expectedHolderAddress !== "string" || !rawHsd.expectedHolderAddress.trim())) ||
      (rawHsd.expectedGlueAddresses !== undefined && (!Array.isArray(rawHsd.expectedGlueAddresses) ||
        rawHsd.expectedGlueAddresses.some(ip => typeof ip !== "string" || !ip.trim())))
    )) {
      throw new Error(`invalid_config: invalid delegation, holder or glue in ${label}`);
    }
    const expectedNetwork = rawHsd.expectedNetwork;
    if (expectedNetwork !== "main" && expectedNetwork !== "regtest") {
      throw new Error(`invalid_config: ${label}.expectedNetwork must be 'main' or 'regtest'`);
    }
    const proofValiditySeconds = Number(rawHsd.proofValiditySeconds ?? 3600);
    if (!Number.isSafeInteger(proofValiditySeconds) || proofValiditySeconds < 60 || proofValiditySeconds > 86_400) {
      throw new Error(`invalid_config: ${label}.proofValiditySeconds must be between 60 and 86400`);
    }
    return {
      nodeUrl: parseHttpUrl(rawHsd.nodeUrl, `${label}.nodeUrl`),
      ...(rawHsd.apiKey !== undefined ? { apiKey: String(rawHsd.apiKey) } : {}),
      expectedNetwork,
      ...(typeof rawHsd.expectedHolderAddress === "string" && rawHsd.expectedHolderAddress.trim()
        ? { expectedHolderAddress: rawHsd.expectedHolderAddress.trim().toLowerCase() }
        : {}),
      ...(Array.isArray(rawHsd.expectedGlueAddresses)
        ? { expectedGlueAddresses: rawHsd.expectedGlueAddresses.map(ip => obj.operatorNamesRead === undefined
            ? String(ip).trim() : canonicalGlueAddress(String(ip).trim())).filter(Boolean) }
        : {}),
      ...(rawHsd.requireEvmDelegation !== undefined ? { requireEvmDelegation: Boolean(rawHsd.requireEvmDelegation) } : {}),
      proofValiditySeconds,
    };
  };

  const parseRateLimit = (rawRlVal: unknown, label: string): SuggestRateLimitConfig => {
    const rawRl = assertObject(rawRlVal, label);
    const windowMs = Number(rawRl.windowMs);
    const maxRequests = Number(rawRl.maxRequests);
    if (
      !Number.isSafeInteger(windowMs) ||
      windowMs < 1_000 ||
      windowMs > 3_600_000 ||
      !Number.isSafeInteger(maxRequests) ||
      maxRequests < 1 ||
      maxRequests > 1_000
    ) {
      throw new Error(`invalid_config: ${label} requires windowMs (1000..3600000) and maxRequests (1..1000)`);
    }
    return { windowMs, maxRequests };
  };

  const hasMultiTlds = Array.isArray(obj.tlds) && obj.tlds.length > 0;
  const firstRawTld = hasMultiTlds ? assertObject((obj.tlds as unknown[])[0], "tlds[0]") : null;
  const primaryTld =
    typeof obj.tld === "string"
      ? obj.tld.trim().toLowerCase()
      : firstRawTld && typeof firstRawTld.tld === "string"
        ? firstRawTld.tld.trim().toLowerCase()
        : tld;
  if (!isCanonicalTldLabel(primaryTld)) {
    throw new Error(`invalid_config: invalid tld ${primaryTld}`);
  }
  const authorization = parseAuthorization(
    obj.authorization ?? firstRawTld?.authorization,
    primaryTld,
    "authorization",
  );

  const rawTiming = assertObject(obj.timing ?? { signingMarginSeconds: 30, inclusionMarginSeconds: 30 }, "timing");
  const signingMarginSeconds = Number(rawTiming.signingMarginSeconds);
  const inclusionMarginSeconds = Number(rawTiming.inclusionMarginSeconds);
  if (
    !Number.isSafeInteger(signingMarginSeconds) ||
    signingMarginSeconds <= 0 ||
    !Number.isSafeInteger(inclusionMarginSeconds) ||
    inclusionMarginSeconds <= 0 ||
    signingMarginSeconds + inclusionMarginSeconds > 900
  ) {
    throw new Error("invalid_config: timing margins must be positive integers summing to <= 900");
  }

  const gas = parseGas(obj.gas ?? firstRawTld?.gas, "gas");
  const specialNameRules = parseSpecialRules(obj.specialNameRules, "specialNameRules");
  const claimsEnabled = obj.claimsEnabled === undefined ? true : Boolean(obj.claimsEnabled);

  const grantSignerPrivateKey =
    obj.grantSignerPrivateKey === undefined ? undefined : parsePrivateKeyHex(obj.grantSignerPrivateKey, "grantSignerPrivateKey");
  const submitterPrivateKey =
    obj.submitterPrivateKey === undefined ? undefined : parsePrivateKeyHex(obj.submitterPrivateKey, "submitterPrivateKey");
  if (grantSignerPrivateKey && submitterPrivateKey) {
    const grantAddr = privateKeyToAccount(grantSignerPrivateKey).address;
    const subAddr = privateKeyToAccount(submitterPrivateKey).address;
    if (getAddress(grantAddr) === getAddress(subAddr)) {
      throw new Error("invalid_config: grantSignerPrivateKey and submitterPrivateKey must derive distinct addresses");
    }
  }

  let auth: ClaimAuthConfig | undefined;
  if (obj.auth !== undefined) {
    const rawAuthCfg = assertObject(obj.auth, "auth");
    const audience = typeof rawAuthCfg.audience === "string" ? rawAuthCfg.audience.trim() : "";
    if (!audience) {
      throw new Error("invalid_config: auth.audience must be non-empty");
    }
    const maxTokenLifetimeSeconds = Number(rawAuthCfg.maxTokenLifetimeSeconds ?? 300);
    if (!Number.isSafeInteger(maxTokenLifetimeSeconds) || maxTokenLifetimeSeconds < 1 || maxTokenLifetimeSeconds > 600) {
      throw new Error("invalid_config: auth.maxTokenLifetimeSeconds must be between 1 and 600");
    }
    const clockSkewSeconds = Number(rawAuthCfg.clockSkewSeconds ?? 30);
    if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 0 || clockSkewSeconds > 60) {
      throw new Error("invalid_config: auth.clockSkewSeconds must be between 0 and 60");
    }
    if (!Array.isArray(rawAuthCfg.issuers) || rawAuthCfg.issuers.length === 0) {
      throw new Error("invalid_config: auth.issuers must contain at least one Ed25519 issuer");
    }
    const seenIssuers = new Set<string>();
    const issuers: ClaimTokenIssuerConfig[] = rawAuthCfg.issuers.map((item, idx) => {
      const entry = assertObject(item, `auth.issuers[${idx}]`);
      const issuer = typeof entry.issuer === "string" ? entry.issuer.trim() : "";
      const keyId = entry.keyId === undefined ? "default" : String(entry.keyId).trim();
      if (!issuer || issuer.includes(":") || !keyId) {
        throw new Error(`invalid_config: auth.issuers[${idx}] requires non-empty issuer (without ':') and keyId`);
      }
      requireNonzeroBytes32(entry.communityId, "invalid_config");
      const publicKeyPem = typeof entry.publicKeyPem === "string" ? entry.publicKeyPem : "";
      parseEd25519PublicKeyDer(publicKeyPem, `auth.issuers[${idx}].publicKeyPem`);
      const dedupKey = `${issuer}\0${keyId}`;
      if (seenIssuers.has(dedupKey)) {
        throw new Error(`invalid_config: duplicate issuer/keyId (${issuer}/${keyId})`);
      }
      seenIssuers.add(dedupKey);
      return { issuer, communityId: entry.communityId, publicKeyPem, keyId };
    });
    auth = { audience, maxTokenLifetimeSeconds, clockSkewSeconds, issuers };
  }

  let operatorAuth: OperatorAuthConfig | undefined;
  if (obj.operatorAuth !== undefined) {
    const rawOpCfg = assertObject(obj.operatorAuth, "operatorAuth");
    const audience = typeof rawOpCfg.audience === "string" ? rawOpCfg.audience.trim() : "";
    if (!audience) {
      throw new Error("invalid_config: operatorAuth.audience must be non-empty");
    }
    if (auth && audience === auth.audience) {
      throw new Error("invalid_config: operatorAuth.audience must be distinct from auth.audience");
    }
    const maxTokenLifetimeSeconds = Number(rawOpCfg.maxTokenLifetimeSeconds ?? 60);
    if (!Number.isSafeInteger(maxTokenLifetimeSeconds) || maxTokenLifetimeSeconds < 1 || maxTokenLifetimeSeconds > 300) {
      throw new Error("invalid_config: operatorAuth.maxTokenLifetimeSeconds must be between 1 and 300");
    }
    const clockSkewSeconds = Number(rawOpCfg.clockSkewSeconds ?? 30);
    if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 0 || clockSkewSeconds > 60) {
      throw new Error("invalid_config: operatorAuth.clockSkewSeconds must be between 0 and 60");
    }
    if (!Array.isArray(rawOpCfg.issuers) || rawOpCfg.issuers.length === 0) {
      throw new Error("invalid_config: operatorAuth.issuers must contain at least one Ed25519 issuer");
    }
    const seenIssuers = new Set<string>();
    const issuers: ClaimTokenIssuerConfig[] = rawOpCfg.issuers.map((item, idx) => {
      const entry = assertObject(item, `operatorAuth.issuers[${idx}]`);
      const issuer = typeof entry.issuer === "string" ? entry.issuer.trim() : "";
      const keyId = entry.keyId === undefined ? "default" : String(entry.keyId).trim();
      if (!issuer || issuer.includes(":") || !keyId) {
        throw new Error(`invalid_config: operatorAuth.issuers[${idx}] requires non-empty issuer (without ':') and keyId`);
      }
      requireNonzeroBytes32(entry.communityId, "invalid_config");
      const publicKeyPem = typeof entry.publicKeyPem === "string" ? entry.publicKeyPem : "";
      parseEd25519PublicKeyDer(publicKeyPem, `operatorAuth.issuers[${idx}].publicKeyPem`);
      const dedupKey = `${issuer}\0${keyId}`;
      if (seenIssuers.has(dedupKey)) {
        throw new Error(`invalid_config: duplicate operator issuer/keyId (${issuer}/${keyId})`);
      }
      seenIssuers.add(dedupKey);
      return { issuer, communityId: entry.communityId, publicKeyPem, keyId };
    });
    operatorAuth = { audience, maxTokenLifetimeSeconds, clockSkewSeconds, issuers };
  }

  const parseCanonicalOrigin = (value: unknown, label: string): string => {
    const rawStr = typeof value === "string" ? value.trim() : "";
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawStr);
    } catch {
      throw new Error(`invalid_config: ${label} must be a valid http(s) origin`);
    }
    if (parsedOrigin.origin !== rawStr || (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:")) {
      throw new Error(`invalid_config: ${label} must be a canonical http(s) origin`);
    }
    return rawStr;
  };

  const parseEntranceLabels = (value: unknown, label: string): Record<string, string | null> | undefined => {
    if (value === undefined) return undefined;
    const rawObj = assertObject(value, label);
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(rawObj)) {
      const normalized = k.trim().toLowerCase();
      if (!isCanonicalTldLabel(normalized)) {
        throw new Error(`invalid_config: ${label} contains invalid tld ${k}`);
      }
      if (v !== null && typeof v !== "string") {
        throw new Error(`invalid_config: ${label}.${k} must be a string or null`);
      }
      if (obj.operatorNamesRead !== undefined && Object.hasOwn(out, normalized)) {
        throw new Error(`invalid_config: duplicate entrance policy for .${normalized}`);
      }
      out[normalized] = v;
    }
    return out;
  };

  const parseFileBackedDbPath = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`invalid_config: ${label} must be a non-empty file-backed sqlite path`);
    }
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (
      lower === ":memory:" ||
      lower.startsWith("file::memory:") ||
      (lower.startsWith("file:") && /(?:^|[?&])mode=memory(?:&|$)/.test(lower))
    ) {
      throw new Error(`invalid_config: ${label} must be a file-backed sqlite path (ephemeral :memory: is forbidden)`);
    }
    return trimmed;
  };

  const trustedOrigin =
    obj.trustedOrigin !== undefined ? parseCanonicalOrigin(obj.trustedOrigin, "trustedOrigin") : undefined;

  let operatorClaims: PirateClaimServerOperatorClaimsConfig | undefined;
  if (obj.operatorClaims !== undefined) {
    const rawOpClaims = assertObject(obj.operatorClaims, "operatorClaims");
    const opTrustedOrigin = parseCanonicalOrigin(rawOpClaims.trustedOrigin, "operatorClaims.trustedOrigin");
    const parsedOrigin = new URL(opTrustedOrigin);
    const rawRecheck = assertObject(rawOpClaims.recheck, "operatorClaims.recheck");
    const recheckInput: OperatorRecheckClientConfig = {
      upstreamUrl: String(rawRecheck.upstreamUrl ?? ""),
      ...(typeof rawRecheck.upstreamCaFile === "string" ? { upstreamCaFile: rawRecheck.upstreamCaFile } : {}),
      ...(typeof rawRecheck.upstreamCaPem === "string" ? { upstreamCaPem: rawRecheck.upstreamCaPem } : {}),
      ...(typeof rawRecheck.caPem === "string" ? { caPem: rawRecheck.caPem } : {}),
      upstreamServerName: String(rawRecheck.upstreamServerName ?? ""),
      communityHost:
        typeof rawRecheck.communityHost === "string" && rawRecheck.communityHost.trim()
          ? rawRecheck.communityHost.trim()
          : parsedOrigin.host,
      serviceAuthToken: String(rawRecheck.serviceAuthToken ?? ""),
      ...(typeof rawRecheck.path === "string" ? { path: rawRecheck.path } : {}),
      ...(rawRecheck.timeoutMs !== undefined ? { timeoutMs: Number(rawRecheck.timeoutMs) } : {}),
    };
    parseOperatorRecheckClientConfig(recheckInput);
    operatorClaims = { trustedOrigin: opTrustedOrigin, recheck: recheckInput };
  }

  let operatorPolicy: PirateClaimServerOperatorPolicyConfig | undefined;
  if (obj.operatorPolicy !== undefined) {
    const rawPolicy = assertObject(obj.operatorPolicy, "operatorPolicy");
    const entranceLabels = parseEntranceLabels(rawPolicy.entranceLabels, "operatorPolicy.entranceLabels");
    operatorPolicy = {
      policyDbPath: parseFileBackedDbPath(rawPolicy.policyDbPath, "operatorPolicy.policyDbPath"),
      ...(entranceLabels ? { entranceLabels } : {}),
    };
  }

  let operatorWrite: PirateClaimServerOperatorWriteConfig | undefined;
  if (obj.operatorWrite !== undefined) {
    const rawWrite = assertObject(obj.operatorWrite, "operatorWrite");
    const surface = rawWrite.surface === undefined ? "manage" : rawWrite.surface;
    if (surface !== "setup" && surface !== "manage") {
      throw new Error("invalid_config: operatorWrite.surface must be 'setup' or 'manage'");
    }
    const entranceLabels = parseEntranceLabels(rawWrite.entranceLabels, "operatorWrite.entranceLabels");
    operatorWrite = {
      policyDbPath: parseFileBackedDbPath(rawWrite.policyDbPath, "operatorWrite.policyDbPath"),
      plansDbPath: parseFileBackedDbPath(rawWrite.plansDbPath, "operatorWrite.plansDbPath"),
      surface,
      ...(entranceLabels ? { entranceLabels } : {}),
    };
  }

  let memberPayment: PirateClaimServerMemberPaymentConfig | undefined;
  if (obj.memberPayment !== undefined) {
    const rawPay = assertObject(obj.memberPayment, "memberPayment");
    const defaultDeadlineSeconds =
      rawPay.defaultDeadlineSeconds !== undefined ? Number(rawPay.defaultDeadlineSeconds) : undefined;
    if (
      defaultDeadlineSeconds !== undefined &&
      (!Number.isSafeInteger(defaultDeadlineSeconds) || defaultDeadlineSeconds < 60 || defaultDeadlineSeconds > 3600)
    ) {
      throw new Error("invalid_config: memberPayment.defaultDeadlineSeconds must be between 60 and 3600");
    }
    const entranceLabels = parseEntranceLabels(rawPay.entranceLabels, "memberPayment.entranceLabels");
    memberPayment = {
      dbPath: parseFileBackedDbPath(rawPay.dbPath, "memberPayment.dbPath"),
      ...(defaultDeadlineSeconds !== undefined ? { defaultDeadlineSeconds } : {}),
      ...(entranceLabels ? { entranceLabels } : {}),
    };
  }

  let fallingAuction: PirateClaimServerAuctionConfig | undefined;
  if (obj.fallingAuction !== undefined) {
    const rawAuc = assertObject(obj.fallingAuction, "fallingAuction");
    const entranceLabels = parseEntranceLabels(rawAuc.entranceLabels, "fallingAuction.entranceLabels");
    fallingAuction = {
      auctionAddress: requireNonzeroAddress(rawAuc.auctionAddress, "invalid_config"),
      dbPath: parseFileBackedDbPath(rawAuc.dbPath, "fallingAuction.dbPath"),
      ...(entranceLabels ? { entranceLabels } : {}),
    };
  }

  let highestBidAuction: PirateClaimServerAuctionConfig | undefined;
  if (obj.highestBidAuction !== undefined) {
    const rawAuc = assertObject(obj.highestBidAuction, "highestBidAuction");
    const entranceLabels = parseEntranceLabels(rawAuc.entranceLabels, "highestBidAuction.entranceLabels");
    highestBidAuction = {
      auctionAddress: requireNonzeroAddress(rawAuc.auctionAddress, "invalid_config"),
      dbPath: parseFileBackedDbPath(rawAuc.dbPath, "highestBidAuction.dbPath"),
      ...(entranceLabels ? { entranceLabels } : {}),
    };
  }

  let hsd: HsdProofConfig | undefined;
  if (obj.hsd !== undefined) {
    hsd = parseHsd(obj.hsd, "hsd");
  }

  const suggestMaxAttempts = Number(obj.suggestMaxAttempts ?? 8);
  if (!Number.isSafeInteger(suggestMaxAttempts) || suggestMaxAttempts < 1 || suggestMaxAttempts > 20) {
    throw new Error("invalid_config: suggestMaxAttempts must be between 1 and 20");
  }

  let suggestRateLimit: SuggestRateLimitConfig | undefined;
  if (obj.suggestRateLimit !== undefined) {
    suggestRateLimit = parseRateLimit(obj.suggestRateLimit, "suggestRateLimit");
  }

  let indexerIntervalSeconds: number | undefined;
  if (obj.indexerIntervalSeconds !== undefined) {
    const parsedInterval = Number(obj.indexerIntervalSeconds);
    if (!Number.isSafeInteger(parsedInterval) || parsedInterval < 0 || parsedInterval > 3600) {
      throw new Error("invalid_config: indexerIntervalSeconds must be an integer between 0 and 3600");
    }
    indexerIntervalSeconds = parsedInterval;
  }

  let parsedTlds: PirateClaimServerTldConfig[] | undefined;
  if (obj.tlds !== undefined) {
    if (!Array.isArray(obj.tlds) || obj.tlds.length === 0) {
      throw new Error("invalid_config: tlds must be a non-empty array when provided");
    }
    const seen = new Set<string>();
    parsedTlds = obj.tlds.map((rawEntry, idx) => {
      const e = assertObject(rawEntry, `tlds[${idx}]`);
      const entryTld = typeof e.tld === "string" ? e.tld.trim().toLowerCase() : "";
      if (!isCanonicalTldLabel(entryTld)) {
        throw new Error(`invalid_config: invalid tlds[${idx}].tld ${entryTld}`);
      }
      if (seen.has(entryTld)) {
        throw new Error(`invalid_config: duplicate tld ${entryTld}`);
      }
      seen.add(entryTld);
      const entryAuth = parseAuthorization(e.authorization, entryTld, `tlds[${idx}].authorization`);
      if (entryAuth.communityId.toLowerCase() !== authorization.communityId.toLowerCase()) {
        throw new Error(`invalid_config: tlds[${idx}].authorization.communityId must match primary communityId`);
      }
      const entryGas = e.gas !== undefined ? parseGas(e.gas, `tlds[${idx}].gas`) : undefined;
      const entryHsd = e.hsd !== undefined ? parseHsd(e.hsd, `tlds[${idx}].hsd`) : undefined;
      const entrySpecial = parseSpecialRules(e.specialNameRules, `tlds[${idx}].specialNameRules`);
      const entrySuggestMax =
        e.suggestMaxAttempts !== undefined ? Number(e.suggestMaxAttempts) : undefined;
      if (
        entrySuggestMax !== undefined &&
        (!Number.isSafeInteger(entrySuggestMax) || entrySuggestMax < 1 || entrySuggestMax > 20)
      ) {
        throw new Error(`invalid_config: tlds[${idx}].suggestMaxAttempts must be between 1 and 20`);
      }
      const entryRl =
        e.suggestRateLimit !== undefined ? parseRateLimit(e.suggestRateLimit, `tlds[${idx}].suggestRateLimit`) : undefined;
      return {
        tld: entryTld,
        authorization: entryAuth,
        claimsEnabled: e.claimsEnabled === undefined ? true : Boolean(e.claimsEnabled),
        ...(entryGas ? { gas: entryGas } : {}),
        ...(entryHsd ? { hsd: entryHsd } : {}),
        ...(entrySpecial ? { specialNameRules: entrySpecial } : {}),
        ...(entrySuggestMax !== undefined ? { suggestMaxAttempts: entrySuggestMax } : {}),
        ...(entryRl ? { suggestRateLimit: entryRl } : {}),
      };
    });
  }

  const config: PirateClaimServerConfig = {
    host,
    port,
    tld: primaryTld,
    ...(parsedTlds ? { tlds: parsedTlds } : {}),
    claimsEnabled,
    ...(specialNameRules ? { specialNameRules } : {}),
    ...(sqlitePath !== undefined ? { sqlitePath } : {}),
    rpcUrl,
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds,
    authorization,
    timing: { signingMarginSeconds, inclusionMarginSeconds },
    gas,
    ...(grantSignerPrivateKey ? { grantSignerPrivateKey } : {}),
    ...(submitterPrivateKey ? { submitterPrivateKey } : {}),
    ...(auth ? { auth } : {}),
    ...(operatorAuth ? { operatorAuth } : {}),
    ...(trustedOrigin ? { trustedOrigin } : {}),
    ...(operatorClaims ? { operatorClaims } : {}),
    ...(operatorPolicy ? { operatorPolicy } : {}),
    ...(operatorWrite ? { operatorWrite } : {}),
    ...(memberPayment ? { memberPayment } : {}),
    ...(fallingAuction ? { fallingAuction } : {}),
    ...(highestBidAuction ? { highestBidAuction } : {}),
    ...(hsd ? { hsd } : {}),
    suggestMaxAttempts,
    ...(suggestRateLimit ? { suggestRateLimit } : {}),
    ...(indexerIntervalSeconds !== undefined ? { indexerIntervalSeconds } : {}),
  };
  if (obj.operatorNamesRead !== undefined) {
    config.operatorNamesRead = parseOperatorReadConfig(obj.operatorNamesRead, config);
  }
  return config;
}

export function createHsdScopeProofPort(
  hsdConfig: HsdProofConfig & { expectedHolderAddress?: string },
  authorization: ScopeAuthorizationV4,
  nowSec: () => bigint = () => BigInt(Math.floor(Date.now() / 1000)),
  canonicalizeGlue = false,
): V4ScopeProofPort {
  const Client = canonicalizeGlue ? ManagedHsdRpcClient : HsdRpcClient;
  const client = new Client({
    nodeUrl: hsdConfig.nodeUrl,
    ...(hsdConfig.apiKey ? { apiKey: hsdConfig.apiKey } : {}),
    expectedNetwork: hsdConfig.expectedNetwork,
  });
  return createHsdIssuanceScopeProofPort(
    {
      client,
      proofValiditySeconds: hsdConfig.proofValiditySeconds,
      requireEvmDelegation: hsdConfig.requireEvmDelegation,
      expectedGlueAddresses: hsdConfig.expectedGlueAddresses,
      expectedHolderAddress: hsdConfig.expectedHolderAddress,
      nowSec,
    },
    authorization,
  );
}

export interface PirateOperatorAuthServerOptions {
  /** Trusted browser Origin expected on operator/member POST requests (e.g. "https://community.example"). */
  trustedOrigin: string;
  /** Optional explicit Ed25519 operator token auth config (defaults to `config.operatorAuth` or `${config.auth.audience}:operator`). */
  auth?: OperatorAuthConfig;
  /** Optional custom operator authenticator (defaults to `createEd25519OperatorTokenVerifier`). */
  authenticate?: (request: Request) => Promise<OperatorClaimsAuthResult> | OperatorClaimsAuthResult;
  /** Private loopback HTTPS recheck client configuration (alternative to supplying `recheckAuthorization` directly). */
  recheck?: OperatorRecheckClientConfig;
  /** Required live permission recheck callback (or constructed from `recheck`) invoked before entering the serialized queue AND right before `BEGIN IMMEDIATE` inside `beforeCommit`. */
  recheckAuthorization?: (
    actor: VerifiedOperatorActor,
    request: Request,
  ) => Promise<OperatorClaimsAuthResult | OperatorRecheckResult> | OperatorClaimsAuthResult | OperatorRecheckResult;
  /** Optional sourceOptions override for operator chain checks (defaults to the server's `sourceOptions`). */
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateOperatorClaimsServerOptions extends PirateOperatorAuthServerOptions {
  /** Optional pricing state reader for GET responses (defaults to `"unknown"`). */
  readPricingState?: (
    tld: string,
    safeBlock: PinnedBlock | null,
  ) => Promise<OperatorClaimsPricingState> | OperatorClaimsPricingState;
  /** Optional signer readiness check before re-opening claims. */
  verifySignerConfig?: (
    tld: string,
  ) => Promise<{ ok: true } | { ok: false; reason?: string }> | { ok: true } | { ok: false; reason?: string };
  /** Optional expected scope authorization hash resolver. */
  expectedScopeAuthorizationHash?: (tld: string) => Hex | null;
}

export interface PirateOperatorNamesReadServerOptions {
  hsd: OperatorTldReadOptions["hsd"];
  pdns: OperatorTldReadOptions["pdns"];
  expected: OperatorTldReadOptions["expected"];
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateOperatorPolicyServerOptions {
  policyDbPath: string;
  entranceLabel?: (tld: string) => string | null;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateOperatorWriteServerOptions {
  policyDbPath: string;
  entranceLabel?: (tld: string) => string | null;
  surface?: "setup" | "manage";
  plans?: WritePlans;
  plansDbPath?: string;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateMemberPaymentServerOptions {
  store?: MemberPaymentStore;
  dbPath?: string;
  entranceLabel?: (tld: string) => string | null;
  expectedOrigin?: string;
  defaultDeadlineSeconds?: number;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateFallingAuctionServerOptions {
  auctionAddress: Address;
  store?: FallingAuctionStore;
  dbPath?: string;
  allowedOrigin?: string;
  entranceLabel?: (tld: string) => string | null;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface PirateHighestBidAuctionServerOptions {
  auctionAddress: Address;
  store?: HighestBidAuctionStore;
  dbPath?: string;
  allowedOrigin?: string;
  entranceLabel?: (tld: string) => string | null;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
}

export interface StartClaimServerOptions {
  config: PirateClaimServerConfig;
  db?: D1Database;
  proofs?: V4ScopeProofPort;
  /** Optional per-TLD proof ports keyed by lowercase TLD name. */
  proofsByTld?: ReadonlyMap<string, V4ScopeProofPort> | Record<string, V4ScopeProofPort>;
  authenticate?: (request: Request) => Promise<PirateClaimSubject | null>;
  /** Optional live wallet-linkage verifier for multi-wallet selection & unlink enforcement. */
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  /** Optional trusted browser Origin shared by mutating member/operator/auction routes. */
  trustedOrigin?: string;
  /** Optional shared operator auth & live recheck configuration (also inherited from `operatorClaims`). */
  operatorAuth?: PirateOperatorAuthServerOptions;
  /** Optional mounted operator claims-enabled route (`/api/pirate-names/operator/tlds/:tld/claims-enabled`). */
  operatorClaims?: PirateOperatorClaimsServerOptions;
  /** Optional mounted C1a operator names read routes (`/api/pirate-names/operator/tlds*`). */
  operatorNamesRead?: PirateOperatorNamesReadServerOptions;
  /** Optional mounted C1b operator policy & gift-recipient routes. */
  operatorPolicy?: PirateOperatorPolicyServerOptions;
  /** Optional mounted C2 operator write preview & resume routes. */
  operatorWrite?: PirateOperatorWriteServerOptions;
  /** Optional mounted Small C3 member direct payment & expiry reminder routes. */
  memberPayment?: PirateMemberPaymentServerOptions;
  /** Optional mounted V5 falling-price auction routes. */
  fallingAuction?: PirateFallingAuctionServerOptions;
  /** Optional mounted V5 highest-bid auction routes. */
  highestBidAuction?: PirateHighestBidAuctionServerOptions;
  /** Optional extension route slots mounted on the unified router. */
  routerExtensions?: readonly PirateNamesExtensionRoute[];
  signGrant?: (typedData: unknown) => Promise<Hex>;
  submitterAddress?: Address;
  signSubmitterTx?: (tx: TransactionSerializableEIP1559) => Promise<TransactionSerializedEIP1559>;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  afterBroadcast?: (txHash: Hex) => Promise<void>;
  suggestGenerateCandidate?: (attempt: number) => string;
  /** Optional bounded chunk size for the single holdings-index catch-up loop (default 2000). */
  indexerChunkBlocks?: bigint;
  /** Background catch-up loop interval in seconds (default 15; pass 0 to disable periodic timer). */
  indexerIntervalSeconds?: number;
  /** Maximum age in ms since the last clean worker sync before `indexUpToDate` flips false. */
  indexFreshnessMaxAgeMs?: number;
  /** Start an immediate non-blocking holdings, policy and pending-choice pass at launch (default true when interval > 0). */
  startIndexerOnLaunch?: boolean;
  /** Run one bounded dropped-tx & unsigned-claim recovery pass on startup even when `indexerIntervalSeconds === 0` (default true). */
  startRecoveryOnLaunch?: boolean;
  /** Optional cap on rows processed per recovery pass (default 8; bounded to 1..32). */
  recoveryMaxRowsPerPass?: number;
  nowMs?: () => number;
  logError?: (line: string) => void;
}

const SAFE_ERROR_CODE_RE = /^[a-z0-9_:-]{1,64}$/i;

function sanitizeErrorCode(value: unknown, fallback = "internal_error"): string {
  return typeof value === "string" && SAFE_ERROR_CODE_RE.test(value) ? value : fallback;
}

function extractResponseErrorCode(body: Buffer, fallback = "internal_error"): string {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { error?: unknown };
    return sanitizeErrorCode(parsed?.error, fallback);
  } catch {
    return fallback;
  }
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const contentLength = req.headers["content-length"];
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new PirateClaimServiceError("payload_too_large", 413, `request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PirateClaimServiceError("payload_too_large", 413, `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function serializeAuthForStore(auth: ScopeAuthorizationV4, gas?: PirateClaimGasConfig): string {
  return JSON.stringify({
    ...auth,
    claimGas: gas ?? "inherit",
  }, (_, value) => typeof value === "bigint" ? value.toString() : value);
}

function parseStoredAuth(json: string): ScopeAuthorizationV4 {
  const raw = JSON.parse(json) as Record<string, unknown>;
  return {
    namespaceId: raw.namespaceId as Hex,
    communityId: raw.communityId as Hex,
    installationId: raw.installationId as Hex,
    controller: raw.controller as Address,
    namespaceAuthorizationHash: raw.namespaceAuthorizationHash as Hex,
    namespaceAuthorizationRevision: BigInt(String(raw.namespaceAuthorizationRevision)),
    evidenceHash: raw.evidenceHash as Hex,
  };
}

function storedGas(json: string | null): PirateClaimGasConfig | undefined | null {
  try {
    const gas = json && JSON.parse(json).claimGas;
    return gas === "inherit" ? undefined : parseGas(gas, "stored claimGas");
  } catch {
    // Legacy rows cannot prove whether they inherited the global allowance.
    return null;
  }
}

export interface PendingClaimRecoverySummary {
  rebroadcastCount: number;
  settledCount: number;
  skippedCount: number;
  uncertainCount: number;
}

export interface RunningClaimServer {
  server: Server;
  host: string;
  port: number;
  url: string;
  service: PirateNameClaimService;
  services: ReadonlyMap<string, PirateNameClaimService>;
  claimWriter: SerializedClaimsWriterPort;
  listTlds: () => PirateTldSummaryView[];
  /** Internal/test-only compatibility helper that updates `claims_enabled` without an operator audit row; production toggles must go through `operatorClaimsApi` / `claimWriter`. */
  setClaimsEnabled: (tld: string, enabled: boolean) => Promise<void>;
  retireTld: (tld: string) => Promise<void>;
  syncHoldingsIndex: (overrides?: {
    chunkBlocks?: bigint;
    retainBlockWindow?: bigint;
    maxReorgReplayChunks?: number;
  }) => Promise<SyncHoldingsIndexResult>;
  reconcilePendingPrimaryChoices: () => Promise<number>;
  recoverPendingClaims: () => Promise<PendingClaimRecoverySummary>;
  reconcileWalletUnlink: (subjectId: string, linkedWallets: readonly Address[]) => Promise<boolean>;
  addTld: (
    tldConfig: PirateClaimServerTldConfig,
    overrides?: { proofs?: V4ScopeProofPort; sourceOptions?: () => Promise<SharedV4SourceOptions> },
  ) => Promise<PirateNameClaimService>;
  close: () => Promise<void>;
}

export async function startPirateNameClaimServer(options: StartClaimServerOptions): Promise<RunningClaimServer> {
  const config = parseClaimServerConfig(options.config);
  if (config.operatorNamesRead && (options.operatorNamesRead || options.operatorPolicy || options.operatorWrite ||
      options.memberPayment || options.fallingAuction || options.highestBidAuction)) {
    throw new Error("invalid_config: configured operatorNamesRead cannot mix with injected record or entrance policies");
  }
  const managed = config.operatorNamesRead ? configuredOperatorReads(config, () => ownedSqlite!.sqlite) : undefined;
  const resolvedOperatorReadOpts: PirateOperatorNamesReadServerOptions | undefined = managed ?? options.operatorNamesRead;
  const entranceLookupFromMap =
    (map?: Record<string, string | null>): ((tld: string) => string | null) =>
      managed?.entranceLabel ?? ((tld) => map ? (map[tld.trim().toLowerCase()] ?? null) : null);

  const resolvedOperatorClaimsOpts: PirateOperatorClaimsServerOptions | undefined =
    options.operatorClaims ??
    (config.operatorClaims
      ? {
          trustedOrigin: config.operatorClaims.trustedOrigin,
          recheck: config.operatorClaims.recheck,
        }
      : undefined);
  const resolvedOperatorPolicyOpts: PirateOperatorPolicyServerOptions | undefined =
    options.operatorPolicy ??
    (config.operatorPolicy
      ? {
          policyDbPath: config.operatorPolicy.policyDbPath,
          entranceLabel: entranceLookupFromMap(config.operatorPolicy.entranceLabels),
        }
      : undefined);
  const resolvedOperatorWriteOpts: PirateOperatorWriteServerOptions | undefined =
    options.operatorWrite ??
    (config.operatorWrite
      ? {
          policyDbPath: config.operatorWrite.policyDbPath,
          plansDbPath: config.operatorWrite.plansDbPath,
          surface: config.operatorWrite.surface,
          entranceLabel: entranceLookupFromMap(config.operatorWrite.entranceLabels),
        }
      : undefined);
  const resolvedMemberPaymentOpts: PirateMemberPaymentServerOptions | undefined =
    options.memberPayment ??
    (config.memberPayment
      ? {
          dbPath: config.memberPayment.dbPath,
          defaultDeadlineSeconds: config.memberPayment.defaultDeadlineSeconds,
          entranceLabel: entranceLookupFromMap(config.memberPayment.entranceLabels),
        }
      : undefined);
  const resolvedFallingAuctionOpts: PirateFallingAuctionServerOptions | undefined =
    options.fallingAuction ??
    (config.fallingAuction
      ? {
          auctionAddress: config.fallingAuction.auctionAddress,
          dbPath: config.fallingAuction.dbPath,
          entranceLabel: entranceLookupFromMap(config.fallingAuction.entranceLabels),
        }
      : undefined);
  const resolvedHighestBidAuctionOpts: PirateHighestBidAuctionServerOptions | undefined =
    options.highestBidAuction ??
    (config.highestBidAuction
      ? {
          auctionAddress: config.highestBidAuction.auctionAddress,
          dbPath: config.highestBidAuction.dbPath,
          entranceLabel: entranceLookupFromMap(config.highestBidAuction.entranceLabels),
        }
      : undefined);

  const needsOperatorAuth = Boolean(
    resolvedOperatorClaimsOpts ||
      resolvedOperatorReadOpts ||
      resolvedOperatorPolicyOpts ||
      resolvedOperatorWriteOpts ||
      resolvedFallingAuctionOpts ||
      resolvedHighestBidAuctionOpts,
  );
  const needsFileBackedClaimsDb = Boolean(needsOperatorAuth || resolvedMemberPaymentOpts);
  const resolvedOperatorAuthOpts: PirateOperatorAuthServerOptions | undefined =
    options.operatorAuth ?? resolvedOperatorClaimsOpts;

  const validateCanonicalOrigin = (raw: string | undefined, label: string): string => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`invalid_config: ${label} must be a valid http(s) origin`);
    }
    if (parsed.origin !== trimmed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new Error(`invalid_config: ${label} must be a canonical http(s) origin`);
    }
    return trimmed;
  };

  if (needsFileBackedClaimsDb) {
    if (options.db) {
      throw new Error(
        "invalid_config: mounted operator/payment/auction handlers cannot be combined with an injected db; use a server-owned file-backed sqlitePath",
      );
    }
    if (!config.sqlitePath || config.sqlitePath === ":memory:") {
      throw new Error("invalid_config: mounted operator/payment/auction handlers require a file-backed sqlitePath");
    }
  }
  if (needsOperatorAuth) {
    if (!resolvedOperatorAuthOpts) {
      throw new Error(
        "invalid_config: operatorAuth or operatorClaims (with trustedOrigin and recheck) is required when mounting operator or auction handlers",
      );
    }
    validateCanonicalOrigin(resolvedOperatorAuthOpts.trustedOrigin, "operatorAuth.trustedOrigin");
    const hasCallback = typeof resolvedOperatorAuthOpts.recheckAuthorization === "function";
    const hasRecheckCfg = resolvedOperatorAuthOpts.recheck !== undefined;
    if (!hasCallback && !hasRecheckCfg) {
      throw new Error("invalid_config: operatorAuth.recheck or operatorAuth.recheckAuthorization is required");
    }
    if (hasRecheckCfg) {
      parseOperatorRecheckClientConfig(resolvedOperatorAuthOpts.recheck!);
    }
  }
  const assertFileBackedDbPath = (raw: string | undefined, label: string): string => {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new Error(`invalid_config: ${label} must be a non-empty file-backed sqlite path`);
    }
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (
      lower === ":memory:" ||
      lower.startsWith("file::memory:") ||
      (lower.startsWith("file:") && /(?:^|[?&])mode=memory(?:&|$)/.test(lower))
    ) {
      throw new Error(`invalid_config: ${label} must be a file-backed sqlite path (ephemeral :memory: is forbidden)`);
    }
    return trimmed;
  };

  const policyPath = resolvedOperatorPolicyOpts &&
    resolve(assertFileBackedDbPath(resolvedOperatorPolicyOpts.policyDbPath, "operatorPolicy.policyDbPath"));
  const writePolicyPath = resolvedOperatorWriteOpts &&
    resolve(assertFileBackedDbPath(resolvedOperatorWriteOpts.policyDbPath, "operatorWrite.policyDbPath"));
  if (policyPath && writePolicyPath && policyPath !== writePolicyPath) {
    throw new Error("invalid_config: operatorPolicy and operatorWrite must share one policyDbPath");
  }
  const policyDbPath = policyPath ?? writePolicyPath;
  // Plans and payments use literal programmatic filenames. Auctions trim
  // theirs. Pin each path once for both the sibling check and the actual open.
  const plansDbPath = resolvedOperatorWriteOpts?.plansDbPath;
  const paymentDbPath = resolvedMemberPaymentOpts?.dbPath;
  if (resolvedOperatorWriteOpts && !resolvedOperatorWriteOpts.plans) {
    assertFileBackedDbPath(plansDbPath, "operatorWrite.plansDbPath");
  }
  if (resolvedMemberPaymentOpts && !resolvedMemberPaymentOpts.store) {
    assertFileBackedDbPath(paymentDbPath, "memberPayment.dbPath");
  }
  const auctionPath = (opts: PirateFallingAuctionServerOptions | PirateHighestBidAuctionServerOptions | undefined,
    label: string) => {
    if (!opts) return undefined;
    requireNonzeroAddress(opts.auctionAddress, "invalid_config");
    return opts.store ? opts.dbPath?.trim() : assertFileBackedDbPath(opts.dbPath, label);
  };
  const fallingDbPath = auctionPath(resolvedFallingAuctionOpts, "fallingAuction.dbPath");
  const highestBidDbPath = auctionPath(resolvedHighestBidAuctionOpts, "highestBidAuction.dbPath");
  const sharedTrustedOrigin =
    options.trustedOrigin ??
    config.trustedOrigin ??
    resolvedOperatorAuthOpts?.trustedOrigin;
  if (resolvedMemberPaymentOpts) {
    validateCanonicalOrigin(
      resolvedMemberPaymentOpts.expectedOrigin ?? sharedTrustedOrigin,
      "memberPayment.expectedOrigin",
    );
  }
  if (resolvedFallingAuctionOpts) {
    validateCanonicalOrigin(
      resolvedFallingAuctionOpts.allowedOrigin ?? sharedTrustedOrigin,
      "fallingAuction.allowedOrigin",
    );
  }
  if (resolvedHighestBidAuctionOpts) {
    validateCanonicalOrigin(
      resolvedHighestBidAuctionOpts.allowedOrigin ?? sharedTrustedOrigin,
      "highestBidAuction.allowedOrigin",
    );
  }

  const dbScope = {
    chainId: config.source.chainId,
    registry: config.source.registry,
    deploymentBlock: config.source.deployment.blockNumber,
  } as const;
  const defaultSourceOptions =
    options.sourceOptions ??
    (async (): Promise<SharedV4SourceOptions> => ({
      source: config.source,
      expectedSourceSha256: config.expectedSourceSha256,
      rpcUrl: config.rpcUrl,
      maxAgeSeconds: config.maxSourceAgeSeconds,
      cacheVerifiedDeployment: true,
    }));
  const fileBackedClaimsDbPath =
    !options.db && config.sqlitePath && config.sqlitePath !== ":memory:" ? config.sqlitePath : null;
  const policyOptions = async (
    opts: PirateOperatorPolicyServerOptions | PirateOperatorWriteServerOptions,
  ): Promise<PolicyOptions> => ({
    claimsDbPath: fileBackedClaimsDbPath!,
    policyDbPath: policyDbPath!,
    communityId: config.authorization.communityId,
    sourceOptions: await (opts.sourceOptions ?? resolvedOperatorAuthOpts?.sourceOptions ?? defaultSourceOptions)(),
    entranceLabel: opts.entranceLabel ?? (() => null),
  });
  // Validate every mounted source before opening the claims file. Scope binding and
  // enrollment seeding are durable even if a later startup check rejects the config.
  for (const opts of [resolvedOperatorPolicyOpts, resolvedOperatorWriteOpts]) {
    if (!opts) continue;
    const scope = policyScope(await policyOptions(opts));
    if (scope.chainId !== dbScope.chainId || scope.registry.toLowerCase() !== dbScope.registry.toLowerCase() ||
        scope.deploymentBlock !== dbScope.deploymentBlock) {
      throw new Error("invalid_config: operator policy source must match the claims registry scope");
    }
  }

  const readSourceOptions =
    resolvedOperatorReadOpts?.sourceOptions ?? resolvedOperatorAuthOpts?.sourceOptions ?? defaultSourceOptions;
  if (resolvedOperatorReadOpts) {
    assertFileBackedDbPath(config.sqlitePath, "sqlitePath");
    const readSource = await readSourceOptions();
    if (config.source.chainId === 4326 || readSource.expectedSourceSha256 !== config.expectedSourceSha256 ||
        sharedSourceSha256V4(readSource.source) !== config.expectedSourceSha256) {
      throw new Error("invalid_config: operator read source must match the claims registry scope");
    }
    if (managed) {
      const servesCommunity = (issuer: ClaimTokenIssuerConfig) => issuer.communityId === config.authorization.communityId;
      const operatorAuth = resolvedOperatorAuthOpts?.auth ?? config.operatorAuth ?? config.auth;
      if ((!options.authenticate && !config.auth?.issuers.some(servesCommunity)) ||
          (!resolvedOperatorAuthOpts?.authenticate && !operatorAuth?.issuers.some(servesCommunity))) {
        throw new Error("invalid_config: Manage requires member and operator authorization for this community");
      }
      if ((!config.grantSignerPrivateKey && !options.signGrant) ||
          (!config.submitterPrivateKey && !(options.submitterAddress && options.signSubmitterTx))) {
        throw new Error("invalid_config: Manage requires configured grant and submitter signing");
      }
      checkOperatorReadEnrollment(config, parseStoredAuth);
    }
  }

  const fileExists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  const allowNew = !fileBackedClaimsDbPath || !fileExists(fileBackedClaimsDbPath);
  if (fileBackedClaimsDbPath && allowNew) {
    const siblings = [policyDbPath, plansDbPath, paymentDbPath, fallingDbPath, highestBidDbPath];
    const remnants = (path: string) => ["-wal", "-shm", "-journal"].some(suffix => fileExists(path + suffix));
    if (remnants(fileBackedClaimsDbPath) || siblings.some(path => path && (fileExists(path) || remnants(path)))) {
      throw new Error("missing_claims_db");
    }
  }
  const ownedSqlite = options.db ? null : openClaimsSqliteD1(config.sqlitePath ?? "");
  const db = options.db ?? ownedSqlite!.db;
  try {
    const expected = { communityId: config.authorization.communityId, ...dbScope,
      deploymentBlock: String(dbScope.deploymentBlock) };
    const installation = await installClaimsBarrier(db, expected, allowNew, loadClaimsSchemaStatements(), async () => {
      await assertClaimsSchemaUpToDate(db);
      if (!await assertClaimsDbScopeMatches(db, expected)) throw new Error("claims_scope_unbound");
    }, options.nowMs?.() ?? Date.now());
    const requireActive = async () => {
      if (!await installation.isActive()) throw new Error("restore_hold");
    };
    const requireDispatch = async () => {
      try { await requireActive(); } catch {
        throw new PirateClaimServiceError("service_unavailable", 503, "restore_hold");
      }
    };
    const authenticate =
      options.authenticate ??
      (config.auth
        ? createEd25519BearerAuthenticator(config.auth, config.authorization.communityId)
        : undefined);
    if (!authenticate) {
      throw new Error("invalid_config: either auth (Ed25519 issuer config) or injected authenticate port is required");
    }

    const grantAccount = config.grantSignerPrivateKey ? privateKeyToAccount(config.grantSignerPrivateKey) : undefined;
    const submitterAccount = config.submitterPrivateKey ? privateKeyToAccount(config.submitterPrivateKey) : undefined;
    const signGrant =
      options.signGrant ??
      (grantAccount ? (typedData: unknown) => grantAccount.signTypedData(typedData as never) : undefined);
    const submitterAddress = options.submitterAddress ?? submitterAccount?.address;
    const signSubmitterTx =
      options.signSubmitterTx ??
      (submitterAccount
        ? async (tx: TransactionSerializableEIP1559) =>
            (await submitterAccount.signTransaction(tx)) as TransactionSerializedEIP1559
        : undefined);
    if (!signGrant || !submitterAddress || !signSubmitterTx) {
      throw new Error("invalid_config: grant signer and submitter signing credentials or callbacks are required");
    }

    const lookupInjectedProofs = (targetTld: string): V4ScopeProofPort | undefined => {
      if (options.proofsByTld instanceof Map) return options.proofsByTld.get(targetTld);
      if (options.proofsByTld && typeof options.proofsByTld === "object") {
        return (options.proofsByTld as Record<string, V4ScopeProofPort>)[targetTld];
      }
      return options.proofs;
    };

    const tldEntries: PirateTldRouteEntry[] = [];
    const servicesMap = new Map<string, PirateNameClaimService>();
    // TLD writes are serialized. Fence dispatch while retirement commits, then
    // service identity distinguishes the original enrollment from any replacement.
    let retiringTld: string | undefined;

    const logError =
      options.logError ??
      ((line: string) => {
        console.error(line);
      });

    const allowance = createClaimAllowanceMonitor(db, servicesMap, logError);

    // The upgrade check and the signed recovery worker must agree on nonce custody.
    const unresolvedSignedClaims = `
      FROM pirate_v4_active_nonces n
      JOIN pirate_v4_claims c ON c.request_id = n.request_id
      WHERE n.chain_id = ?
        AND n.sender = ?
        AND NOT EXISTS (
          SELECT 1 FROM pirate_v4_claim_observations o
          WHERE o.request_id = n.request_id
            AND o.state IN ('consumed', 'expired-unconsumed')
        )
        AND NOT EXISTS (
          SELECT 1 FROM pirate_v4_slot_releases sr
          WHERE sr.request_id = n.request_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM pirate_v4_nonce_releases nr
          WHERE nr.request_id = n.request_id
        )`;
    const legacyPending = new Map<string, PirateTldRouteEntry>();
    const hasUnresolvedNonce = async (namespaceId: string) => Boolean(await db
      .prepare(`SELECT 1 ${unresolvedSignedClaims} AND lower(c.namespace_id) = ? LIMIT 1`)
      .bind(config.source.chainId, getAddress(submitterAddress).toLowerCase(), namespaceId.toLowerCase())
      .first());
    const checkLegacyRecovery = async (replacementNamespace?: string) => {
      for (const namespaceId of legacyPending.keys()) {
        if (replacementNamespace && namespaceId !== replacementNamespace) continue;
        if (await hasUnresolvedNonce(namespaceId)) {
          // The guard runs before ordinary nonce contention can wake the worker.
          triggerPendingClaimRecovery();
          throw new PirateClaimServiceError("service_unavailable", 503, "legacy signed claim awaiting recovery");
        }
        legacyPending.delete(namespaceId);
      }
    };

    type TldOverrides = {
      proofs?: V4ScopeProofPort;
      sourceOptions?: () => Promise<SharedV4SourceOptions>;
      sortOrder?: number;
      blockNewReservations?: boolean;
    };
    const buildTldEntry = (
      entryCfg: PirateClaimServerTldConfig,
      overrides?: TldOverrides,
    ): { entry: PirateTldRouteEntry; service: PirateNameClaimService } => {
      const normalizedTld = parseTldLabel(entryCfg.tld);
      if (!normalizedTld) {
        throw new Error(`invalid_config: invalid tld ${entryCfg.tld}`);
      }
      requireNonzeroBytes32(entryCfg.authorization.communityId, "invalid_config");
      if (entryCfg.authorization.communityId.toLowerCase() !== config.authorization.communityId.toLowerCase()) {
        throw new V4RegistryError(
          "indexer_scope_mismatch",
          `authorization.communityId for .${normalizedTld} does not match this server's communityId`,
        );
      }
      if (servicesMap.has(normalizedTld) || tldEntries.some((e) => e.tld === normalizedTld)) {
        throw new Error(`invalid_config: duplicate tld ${normalizedTld}`);
      }
      const hsdForTld = entryCfg.hsd ?? config.hsd;
      const proofs =
        overrides?.proofs ??
        lookupInjectedProofs(normalizedTld) ??
        (hsdForTld ? createHsdScopeProofPort(hsdForTld, entryCfg.authorization, undefined, !!managed) : undefined);
      if (!proofs) {
        throw new Error(`invalid_config: either hsd config or injected proofs port is required for .${normalizedTld}`);
      }
      const svc = new PirateNameClaimService({
        db,
        tld: normalizedTld,
        authorization: entryCfg.authorization,
        sourceOptions: overrides?.sourceOptions ?? defaultSourceOptions,
        proofs,
        timing: config.timing,
        gas: entryCfg.gas ?? config.gas,
        blockNewReservations: overrides?.blockNewReservations,
        async beforeGasReservation() {
          await requireDispatch();
          if (await isRetiredBucket(db, (entryCfg.gas ?? config.gas).budgetBucket)) {
            throw new PirateClaimServiceError("service_unavailable", 503, "budget_retired");
          }
          await checkLegacyRecovery();
        },
        onGasReserved: allowance.inspect,
        async signGrant(data) {
          await requireDispatch();
          return signGrant(data);
        },
        submitterAddress,
        async signSubmitterTx(tx) {
          await requireDispatch();
          return signSubmitterTx(tx);
        },
        ...(entryCfg.specialNameRules ? { specialNameRules: entryCfg.specialNameRules } : {}),
        ...(options.afterBroadcast ? { afterBroadcast: options.afterBroadcast } : {}),
        onClaimConfirmedOrChoiceSaved: () => {
          triggerHoldingsSync(true);
        },
        canDispatchRecovery(): boolean {
          if (ownedSqlite) assertActiveReader(ownedSqlite.sqlite, installation.generation);
          return retiringTld !== normalizedTld && servicesMap.get(normalizedTld) === svc;
        },
        onSubmitterNonceContention: () => {
          triggerPendingClaimRecovery();
        },
        ...(options.isWalletLinked ? { isWalletLinked: options.isWalletLinked } : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        suggest: {
          maxAttempts: entryCfg.suggestMaxAttempts ?? config.suggestMaxAttempts,
          ...(entryCfg.suggestRateLimit ?? config.suggestRateLimit
            ? { rateLimit: entryCfg.suggestRateLimit ?? config.suggestRateLimit }
            : {}),
          ...(options.suggestGenerateCandidate ? { generateCandidate: options.suggestGenerateCandidate } : {}),
        },
      });
      const order = overrides?.sortOrder ?? tldEntries.length;
      return {
        entry: {
          tld: normalizedTld,
          service: svc,
          claimsEnabled: entryCfg.claimsEnabled ?? true,
          order,
        },
        service: svc,
      };
    };

    const publishTldEntry = (built: { entry: PirateTldRouteEntry; service: PirateNameClaimService }): PirateNameClaimService => {
      tldEntries.push(built.entry);
      tldEntries.sort((a, b) => a.order - b.order || a.tld.localeCompare(b.tld));
      servicesMap.set(built.entry.tld, built.service);
      return built.service;
    };

    const registerTldEntry = (
      entryCfg: PirateClaimServerTldConfig,
      overrides?: TldOverrides,
    ): PirateNameClaimService => publishTldEntry(buildTldEntry(entryCfg, overrides));

    const initialTldConfigs: PirateClaimServerTldConfig[] =
      config.tlds && config.tlds.length > 0
        ? config.tlds
        : [
            {
              tld: config.tld,
              authorization: config.authorization,
              claimsEnabled: config.claimsEnabled ?? true,
              ...(config.hsd ? { hsd: config.hsd } : {}),
              ...(config.specialNameRules ? { specialNameRules: config.specialNameRules } : {}),
              suggestMaxAttempts: config.suggestMaxAttempts,
              ...(config.suggestRateLimit ? { suggestRateLimit: config.suggestRateLimit } : {}),
            },
          ];

    // Seed configured TLDs into persistent `pirate_v4_tlds` without clobbering existing persisted state
    // (so a TLD closed or added before restart stays closed or present after restart!).
    const configByTld = new Map<string, PirateClaimServerTldConfig>();
    for (let i = 0; i < initialTldConfigs.length; i++) {
      const item = initialTldConfigs[i]!;
      const normalized = item.tld.trim().toLowerCase();
      configByTld.set(normalized, item);
      await seedStoredTld(db, {
        tld: normalized,
        sortOrder: i,
        claimsEnabled: item.claimsEnabled ?? true,
        authorizationJson: serializeAuthForStore(item.authorization, item.gas),
        specialRulesJson: item.specialNameRules ? JSON.stringify(item.specialNameRules) : null,
        nowMs: options.nowMs?.() ?? Date.now(),
      });
    }

    const storedTlds = await listStoredTlds(db, { includeRetired: true });
    for (const row of storedTlds) {
      const cfgMatch = configByTld.get(row.tld);
      const gas = storedGas(row.authorizationJson);
      // INSERT OR IGNORE leaves the original override in storage. Tombstone it
      // even for a closed or retired TLD before any service can spend again.
      if (cfgMatch && gas && gas.budgetBucket.toLowerCase() !== (cfgMatch.gas ?? config.gas).budgetBucket.toLowerCase()) {
        await retireMaskedBucket(db, gas.budgetBucket);
      }
      const legacy = gas === null && await hasUnresolvedNonce(row.namespaceId);
      if (row.retired && !legacy) continue;
      if (legacy && !cfgMatch?.gas) {
        throw new Error(
          `invalid_config: pending signed claim for .${row.tld} requires static tlds[].gas with the original caps and bucket`,
        );
      }
      if (cfgMatch) {
        const built = buildTldEntry({ ...cfgMatch, claimsEnabled: row.claimsEnabled }, { sortOrder: row.sortOrder });
        // Keep the original service for reconciliation even if retirement removes its route.
        if (legacy) legacyPending.set(row.namespaceId.toLowerCase(), built.entry);
        if (!row.retired) publishTldEntry(built);
      } else if (row.authorizationJson) {
        const authorization = parseStoredAuth(row.authorizationJson);
        const storedRules = row.specialRulesJson
          ? (JSON.parse(row.specialRulesJson) as SpecialNameRule[])
          : undefined;
        registerTldEntry(
          {
            tld: row.tld,
            authorization,
            gas: gas ?? undefined,
            claimsEnabled: row.claimsEnabled,
            ...(storedRules ? { specialNameRules: storedRules } : {}),
          },
          { sortOrder: row.sortOrder, blockNewReservations: gas === null },
        );
      }
    }
    await allowance.checkStored();
    const service = tldEntries[0]?.service as PirateNameClaimService;

    const resolvedIndexerIntervalSec =
      options.indexerIntervalSeconds ?? config.indexerIntervalSeconds ?? DEFAULT_INDEXER_INTERVAL_SECONDS;
    const resolvedIndexFreshnessMaxAgeMs =
      options.indexFreshnessMaxAgeMs ??
      (resolvedIndexerIntervalSec > 0 ? Math.max(5_000, resolvedIndexerIntervalSec * 4 * 1000) : 60_000);
    // Remember the worker's last clean holdings sync so `/holdings`, `/received`, and `GET /primary`
    // answer strictly from ONE atomic DB batch with ZERO chain requests.
    const workerState: {
      lastSyncOk: boolean;
      lastSyncCompletedAtMs: number | null;
      lastSyncedBlockNumber: bigint | null;
      lastSyncedBlockHash: Hex | null;
    } = {
      lastSyncOk: false,
      lastSyncCompletedAtMs: null,
      lastSyncedBlockNumber: null,
      lastSyncedBlockHash: null,
    };

    const currentWorkerFreshness = (): HoldingsWorkerFreshnessV5 => ({
      lastSyncOk: workerState.lastSyncOk,
      lastSyncCompletedAtMs: workerState.lastSyncCompletedAtMs,
      lastSyncedBlockNumber: workerState.lastSyncedBlockNumber,
      lastSyncedBlockHash: workerState.lastSyncedBlockHash,
      maxAgeMs: resolvedIndexFreshnessMaxAgeMs,
      nowMs: options.nowMs?.() ?? Date.now(),
    });

    // Review-14 Point 3: Pending claim-attached wishes run in their own serialized step,
    // independent of holdings-index log reads, after checking DB scope.
    let activePendingChoicePromise: Promise<number> | null = null;
    const reconcilePendingPrimaryChoices = (): Promise<number> => {
      if (activePendingChoicePromise) return activePendingChoicePromise;
      activePendingChoicePromise = (async () => {
        try {
          await requireActive();
          await ensureClaimsDbScopeBound(
            db,
            {
              communityId: config.authorization.communityId,
              chainId: config.source.chainId,
              registry: config.source.registry,
              deploymentBlock: config.source.deployment.blockNumber,
            },
            options.nowMs?.() ?? Date.now(),
          );
          let total = 0;
          for (const entry of [...tldEntries]) {
            total += await entry.service.reconcilePendingPrimaryChoiceClaims();
          }
          return total;
        } finally {
          activePendingChoicePromise = null;
        }
      })();
      return activePendingChoicePromise;
    };

    const logHoldingsSyncError = (err: unknown) => {
      if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") {
        logError(JSON.stringify({ event: "claim_server_scope_mismatch", code: err.code }));
        return;
      }
      logError(
        JSON.stringify({
          event: "claim_server_holdings_sync_error",
          code: err instanceof V4RegistryError ? err.code : "sync_failed",
        }),
      );
    };

    // Single serialized catch-up loop for the holdings index.
    // Review-15 Point 2: invalidate `lastSyncOk` immediately when a replaced tip is found.
    // Review-15 Point 3 + Review-16: queue one follow-up run if a claim confirms or choice saves
    // mid-run; if the in-flight run fails (other than scope mismatch) while a follow-up was asked
    // for, log the failure and run that one follow-up once (no further retries).
    let activeSyncPromise: Promise<SyncHoldingsIndexResult> | null = null;
    let resyncRequested = false;

    const runHoldingsSyncLoop = (
      overrides?: {
        chunkBlocks?: bigint;
        retainBlockWindow?: bigint;
        maxReorgReplayChunks?: number;
      },
      afterFailureFollowUp = false,
      logFailureInLoop = false,
    ): Promise<SyncHoldingsIndexResult> => {
      if (activeSyncPromise) return activeSyncPromise;
      let thisRun!: Promise<SyncHoldingsIndexResult>;
      thisRun = (async () => {
        let followUpStarted = false;
        try {
          let nextOverrides = overrides;
          while (true) {
            resyncRequested = false;
            await requireActive();
            const result = await syncHoldingsIndexV5({
              db,
              communityId: config.authorization.communityId,
              sourceOptions: await defaultSourceOptions(),
              onReorgDetected: () => {
                workerState.lastSyncOk = false;
              },
              ...(nextOverrides?.chunkBlocks ?? options.indexerChunkBlocks
                ? { chunkBlocks: nextOverrides?.chunkBlocks ?? options.indexerChunkBlocks }
                : {}),
              ...(nextOverrides?.retainBlockWindow ? { retainBlockWindow: nextOverrides.retainBlockWindow } : {}),
              ...(nextOverrides?.maxReorgReplayChunks !== undefined
                ? { maxReorgReplayChunks: nextOverrides.maxReorgReplayChunks }
                : {}),
              nowMs: options.nowMs,
            });
            workerState.lastSyncOk = true;
            workerState.lastSyncCompletedAtMs = options.nowMs?.() ?? Date.now();
            workerState.lastSyncedBlockNumber = result.safeBlockNumber;
            workerState.lastSyncedBlockHash = result.safeBlockHash.toLowerCase() as Hex;
            if (!resyncRequested || shuttingDown) {
              return result;
            }
            nextOverrides = undefined;
          }
        } catch (err) {
          workerState.lastSyncOk = false;
          const isScopeMismatch =
            err instanceof V4RegistryError && err.code === "indexer_scope_mismatch";
          const shouldFollowUp =
            resyncRequested && !afterFailureFollowUp && !shuttingDown && !isScopeMismatch;
          if (shouldFollowUp || logFailureInLoop) {
            logHoldingsSyncError(err);
          }
          if (shouldFollowUp) {
            followUpStarted = true;
            resyncRequested = false;
            activeSyncPromise = null;
            void runHoldingsSyncLoop(undefined, true, true).catch(() => {});
          }
          throw err;
        } finally {
          if (!followUpStarted && activeSyncPromise === thisRun) {
            resyncRequested = false;
            activeSyncPromise = null;
          }
        }
      })();
      activeSyncPromise = thisRun;
      return thisRun;
    };

    const syncHoldingsIndex = async (overrides?: {
      chunkBlocks?: bigint;
      retainBlockWindow?: bigint;
      maxReorgReplayChunks?: number;
    }): Promise<SyncHoldingsIndexResult> => {
      while (activeSyncPromise) {
        await activeSyncPromise.catch(() => {});
      }
      return runHoldingsSyncLoop(overrides);
    };

    const triggerHoldingsSync = (queueFollowUpIfRunning = false) => {
      if (shuttingDown) return;
      if (activeSyncPromise) {
        if (queueFollowUpIfRunning) {
          resyncRequested = true;
        }
        return;
      }
      void runHoldingsSyncLoop(undefined, false, true).catch(() => {});
    };

    const triggerPendingChoiceReconcile = () => {
      if (shuttingDown || activePendingChoicePromise) return;
      void reconcilePendingPrimaryChoices().catch((err) => {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") {
          logError(JSON.stringify({ event: "claim_server_scope_mismatch", code: err.code }));
          return;
        }
        logError(
          JSON.stringify({
            event: "claim_server_pending_choice_error",
            code: err instanceof V4RegistryError ? err.code : "reconcile_failed",
          }),
        );
      });
    };

    // Bounded, non-overlapping SIGNED-ONLY background recovery pass for dropped/unmined
    // blocking nonces (under the submitter lock via each claim's own TLD service).
    // NEVER autonomously signs grants, NEVER signs transactions, and NEVER creates nonce
    // reservations; waiting unsigned claims are resumed only via the authenticated member
    // POST /api/pirate-names/claims/:requestId/resume route.
    const maxRecoveryRowsPerPass = Math.max(
      1,
      Math.min(32, Math.trunc(options.recoveryMaxRowsPerPass ?? 8)),
    );
    const recoveryReceiptWaitTimeoutMs = 1_500;
    let signedCursor: { nonce: number; requestId: Hex } | null = null;

    const isTldOpenForNewSign = async (tld: string): Promise<boolean> => {
      await requireActive();
      if (!isClaimChainPermitted(config.source.chainId)) return false;
      const liveEntry = tldEntries.find((e) => e.tld === tld);
      if (!liveEntry || !liveEntry.claimsEnabled) return false;
      const stored = await db
        .prepare("SELECT claims_enabled, retired FROM pirate_v4_tlds WHERE tld = ? LIMIT 1")
        .bind(tld)
        .first<{ claims_enabled: number; retired: number }>();
      return stored !== null && stored.claims_enabled === 1 && stored.retired === 0;
    };

    // Already-committed signed transactions MAY be rebroadcast even after local `claims_enabled = 0`
    // closure so a dropped tx on a closed TLD never jams other open TLDs sharing the submitter;
    // retired TLDs (`retired = 1`), changed enrollment epochs, and chain 4326 remain strictly blocked.
    const isTldEligibleForSignedRebroadcast = async (
      tld: string,
      expectedEnrollmentEpoch?: number,
    ): Promise<boolean> => {
      await requireActive();
      if (!isClaimChainPermitted(config.source.chainId)) return false;
      const liveEntry = tldEntries.find((e) => e.tld === tld);
      if (!liveEntry) return false;
      const stored = await db
        .prepare("SELECT retired, enrollment_epoch FROM pirate_v4_tlds WHERE tld = ? LIMIT 1")
        .bind(tld)
        .first<{ retired: number; enrollment_epoch: number }>();
      if (!stored || stored.retired !== 0) return false;
      if (expectedEnrollmentEpoch === undefined) return false;
      return Number(stored.enrollment_epoch) === expectedEnrollmentEpoch;
    };

    const listEligibleSignedRecoveryEntries = async (): Promise<PirateTldRouteEntry[]> => {
      if (!isClaimChainPermitted(config.source.chainId)) return [];
      const activeRows = (
        await db
          .prepare("SELECT tld FROM pirate_v4_tlds WHERE retired = 0")
          .all<{ tld: string }>()
      ).results;
      const activeSet = new Set(activeRows.map((r) => r.tld.toLowerCase()));
      return [...tldEntries].filter((e) => activeSet.has(e.tld.toLowerCase()));
    };

    let activePendingClaimRecoveryPromise: Promise<PendingClaimRecoverySummary> | null = null;
    const recoverPendingClaims = (): Promise<PendingClaimRecoverySummary> => {
      if (activePendingClaimRecoveryPromise) return activePendingClaimRecoveryPromise;
      activePendingClaimRecoveryPromise = (async () => {
        const summary: PendingClaimRecoverySummary = {
          rebroadcastCount: 0,
          settledCount: 0,
          skippedCount: 0,
          uncertainCount: 0,
        };
        try {
          if (shuttingDown) return summary;
          await requireActive();
          await ensureClaimsDbScopeBound(
            db,
            {
              communityId: config.authorization.communityId,
              chainId: config.source.chainId,
              registry: config.source.registry,
              deploymentBlock: config.source.deployment.blockNumber,
            },
            options.nowMs?.() ?? Date.now(),
          );
          if (shuttingDown) return summary;

          // Pre-launch safety refusal: never autonomously rebroadcast on a disallowed chain (chain 4326 while ALLOW_MEGAETH_MAINNET_CLAIMS is false).
          if (!isClaimChainPermitted(config.source.chainId)) {
            return summary;
          }

          // Retired legacy entries can still reconcile confirmation or expiry. Only
          // a live route with the same enrollment epoch can authorize rebroadcast.
          const entriesByNamespace = new Map(legacyPending);
          for (const entry of await listEligibleSignedRecoveryEntries()) {
            entriesByNamespace.set(entry.service.namespaceId.toLowerCase(), entry);
          }
          if (!entriesByNamespace.size) return summary;
          const eligibleNsIds = [...entriesByNamespace.keys()];
          const nsPlaceholders = eligibleNsIds.map(() => "?").join(",");

          // Bounded SQL page of signed active nonces,
          // rotating via signedCursor so a stuck mempool tx never starves later dropped txs.
          type ActiveNonceCandidate = {
            chain_id: number;
            sender: string;
            nonce: string;
            request_id: Hex;
            transaction_hash: Hex;
            namespace_id: Hex;
          };
          const senderLower = getAddress(submitterAddress).toLowerCase();
          const querySignedPage = async (
            after: { nonce: number; requestId: Hex } | null,
            limit: number,
          ): Promise<ActiveNonceCandidate[]> => {
            if (limit <= 0) return [];
            const cursorClause = after
              ? "AND (CAST(n.nonce AS INTEGER) > ? OR (CAST(n.nonce AS INTEGER) = ? AND n.request_id > ?))"
              : "";
            const bindValues: unknown[] = [
              config.source.chainId,
              senderLower,
              ...eligibleNsIds,
              ...(after ? [after.nonce, after.nonce, after.requestId] : []),
              limit,
            ];
            return (
              await db
                .prepare(
                  `SELECT n.chain_id, n.sender, n.nonce, n.request_id, n.transaction_hash, c.namespace_id
                   ${unresolvedSignedClaims}
                     AND lower(c.namespace_id) IN (${nsPlaceholders})
                     ${cursorClause}
                   ORDER BY CAST(n.nonce AS INTEGER) ASC, n.request_id ASC
                   LIMIT ?`,
                )
                .bind(...bindValues)
                .all<ActiveNonceCandidate>()
            ).results;
          };

          let activeNonces = await querySignedPage(signedCursor, maxRecoveryRowsPerPass);
          if (activeNonces.length === 0 && signedCursor !== null) {
            signedCursor = null;
            activeNonces = await querySignedPage(null, maxRecoveryRowsPerPass);
          }
          if (activeNonces.length > 0) {
            const lastSigned = activeNonces[activeNonces.length - 1]!;
            const lastNonceNum = Number(lastSigned.nonce);
            signedCursor =
              activeNonces.length >= maxRecoveryRowsPerPass && Number.isSafeInteger(lastNonceNum)
                ? { nonce: lastNonceNum, requestId: lastSigned.request_id }
                : null;
          } else {
            signedCursor = null;
          }

          const rebroadcasted: Array<{ entry: PirateTldRouteEntry; requestId: Hex; txHash: Hex }> = [];
          const toReconcile: Array<{ entry: PirateTldRouteEntry; requestId: Hex }> = [];

          for (const row of activeNonces) {
            if (shuttingDown) return summary;
            const entry = entriesByNamespace.get(row.namespace_id.toLowerCase());
            if (!entry) {
              summary.skippedCount += 1;
              continue;
            }
            const nonceNum = Number(row.nonce);
            if (!Number.isSafeInteger(nonceNum) || nonceNum < 0) {
              summary.skippedCount += 1;
              continue;
            }
            try {
              const step = await entry.service.recoverActiveNonceClaim(
                row.request_id,
                nonceNum,
                row.transaction_hash,
                { canSend: (expectedEpoch) => isTldEligibleForSignedRebroadcast(entry.tld, expectedEpoch) },
              );
              if (step.outcome === "rebroadcast") {
                summary.rebroadcastCount += 1;
                rebroadcasted.push({ entry, requestId: row.request_id, txHash: row.transaction_hash });
              } else if (step.outcome === "settled" || step.outcome === "expired") {
                toReconcile.push({ entry, requestId: row.request_id });
              } else if (step.outcome === "uncertain") {
                summary.uncertainCount += 1;
              } else {
                summary.skippedCount += 1;
              }
            } catch (err) {
              if (
                (err instanceof PirateClaimServiceError || err instanceof V4RegistryError) &&
                err.code === "indexer_scope_mismatch"
              ) {
                throw err;
              }
              summary.uncertainCount += 1;
            }
          }

          // Receipt waits & reconciliation run strictly OUTSIDE the submitter lock with short bounded timeouts.
          for (const item of rebroadcasted) {
            if (shuttingDown) return summary;
            try {
              const view = await item.entry.service.waitAndReconcileRecoveredClaim(
                item.requestId,
                item.txHash,
                recoveryReceiptWaitTimeoutMs,
              );
              if (view?.state === "consumed") summary.settledCount += 1;
            } catch (err) {
              if (
                (err instanceof PirateClaimServiceError || err instanceof V4RegistryError) &&
                err.code === "indexer_scope_mismatch"
              ) {
                throw err;
              }
            }
          }
          for (const item of toReconcile) {
            if (shuttingDown) return summary;
            try {
              const view = await item.entry.service.reconcileClaim(item.requestId);
              if (view.state === "consumed") summary.settledCount += 1;
            } catch (err) {
              if (
                (err instanceof PirateClaimServiceError || err instanceof V4RegistryError) &&
                err.code === "indexer_scope_mismatch"
              ) {
                throw err;
              }
            }
          }

          return summary;
        } finally {
          activePendingClaimRecoveryPromise = null;
        }
      })();
      return activePendingClaimRecoveryPromise;
    };

    const triggerPendingClaimRecovery = () => {
      if (shuttingDown || activePendingClaimRecoveryPromise) return;
      void recoverPendingClaims().catch((err) => {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") {
          logError(JSON.stringify({ event: "claim_server_scope_mismatch", code: err.code }));
          return;
        }
        logError(
          JSON.stringify({
            event: "claim_server_pending_recovery_error",
            code: err instanceof V4RegistryError ? err.code : "recovery_failed",
          }),
        );
      });
    };

    const runWorkerTick = () => {
      if (shuttingDown) return;
      triggerHoldingsSync();
      triggerPendingChoiceReconcile();
      triggerPendingClaimRecovery();
      triggerPolicySync();
    };

    const handlesPort: PirateHandlesApiPort = {
      async listHoldings(subject) {
        return listMemberHoldingsV5({
          db,
          communityId: config.authorization.communityId,
          subjectId: subject.subjectId,
          recipient: subject.recipient,
          wallets: subject.wallets,
          scope: dbScope,
          workerFreshness: currentWorkerFreshness(),
          nowMs: options.nowMs?.(),
          isWalletLinked: options.isWalletLinked,
        });
      },
      async listReceived(subject) {
        return listMemberReceivedNamesV5({
          db,
          communityId: config.authorization.communityId,
          subjectId: subject.subjectId,
          recipient: subject.recipient,
          wallets: subject.wallets,
          scope: dbScope,
          workerFreshness: currentWorkerFreshness(),
          nowMs: options.nowMs?.(),
          isWalletLinked: options.isWalletLinked,
        });
      },
      async getPrimary(subject) {
        return getMemberPrimaryHandleV5({
          db,
          communityId: config.authorization.communityId,
          subjectId: subject.subjectId,
          recipient: subject.recipient,
          wallets: subject.wallets,
          scope: dbScope,
          workerFreshness: currentWorkerFreshness(),
          nowMs: options.nowMs?.(),
          isWalletLinked: options.isWalletLinked,
        });
      },
      async selectPrimary(subject, input) {
        const result = await selectPrimaryHandleV5({
          db,
          communityId: config.authorization.communityId,
          subjectId: subject.subjectId,
          authorId: subject.authorId,
          recipient: subject.recipient,
          wallets: subject.wallets,
          tld: input.tld,
          label: input.label,
          sourceOptions: defaultSourceOptions,
          expectedSelectionRevision: input.expectedSelectionRevision,
          isWalletLinked: options.isWalletLinked,
          nowMs: options.nowMs,
        });
        triggerHoldingsSync(true);
        return result;
      },
      async clearPrimary(subject, input) {
        return clearPrimaryHandleV5({
          db,
          communityId: config.authorization.communityId,
          subjectId: subject.subjectId,
          expectedSelectionRevision: input.expectedSelectionRevision,
          nowMs: options.nowMs,
        });
      },
    };

    const startedAtMs = Date.now();
    let shuttingDown = false;
    let inFlight = 0;
    let drainResolve: (() => void) | null = null;
    const emitHttp5xxLog = (route: string, status: number, code: string) => {
      if (status < 500) return;
      logError(
        JSON.stringify({
          event: "claim_server_http_5xx",
          route,
          status,
          code: sanitizeErrorCode(code, "internal_error"),
        }),
      );
    };
    const sendResponse = async (
      res: ServerResponse,
      route: string,
      response: Response,
      fallbackCode = "internal_error",
    ): Promise<void> => {
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status >= 500) {
        emitHttp5xxLog(route, response.status, extractResponseErrorCode(body, fallbackCode));
      }
      res.writeHead(response.status, headers);
      res.end(body);
    };

    // Sole serialized TLD write queue shared by `operatorClaimsApi`, `setClaimsEnabled`,
    // `retireTld`, and `addTld` so `pirate_v4_tlds` and `operator_claims_audit` commit
    // atomically and the in-memory `tldEntries` cache stays coherent without a second DB write.
    let tldWriteTail: Promise<void> = Promise.resolve();
    const enqueueTldWrite = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tldWriteTail.then(requireActive).then(fn);
      tldWriteTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };

    const claimWriter: SerializedClaimsWriterPort = {
      async setClaimsEnabled(input) {
        if (!fileBackedClaimsDbPath) {
          throw new Error(
            "invalid_config: claimWriter requires a server-owned file-backed sqlitePath (cannot be used with injected db)",
          );
        }
        return enqueueTldWrite(async () => {
          const result = await writeClaimsEnabledWithAudit(
            fileBackedClaimsDbPath,
            input,
            () => options.nowMs?.() ?? Date.now(),
          );
          if (result.ok) {
            const entry = tldEntries.find((e) => e.tld === input.tld);
            if (entry) entry.claimsEnabled = result.claimsEnabled;
          }
          return result;
        });
      },
    };

    let operatorAuthCheck: ((request: Request) => Promise<OperatorClaimsAuthResult | OperatorRecheckResult>) | undefined;
    let operatorSimpleAuth: ((request: Request) => Promise<"operator" | "unauthenticated" | "forbidden">) | undefined;
    if (needsOperatorAuth && resolvedOperatorAuthOpts) {
      const opAuthOpts = resolvedOperatorAuthOpts;
      const recheckFn =
        opAuthOpts.recheckAuthorization ??
        (opAuthOpts.recheck
          ? createLoopbackOperatorRecheck(opAuthOpts.recheck, config.authorization.communityId)
          : undefined);
      if (typeof recheckFn !== "function") {
        throw new Error("invalid_config: operatorAuth.recheck or operatorAuth.recheckAuthorization is required");
      }
      const resolvedOperatorAuth =
        opAuthOpts.auth ??
        config.operatorAuth ??
        (config.auth
          ? {
              audience: `${config.auth.audience}:operator`,
              maxTokenLifetimeSeconds: Math.min(config.auth.maxTokenLifetimeSeconds ?? 60, 60),
              clockSkewSeconds: config.auth.clockSkewSeconds,
              issuers: config.auth.issuers,
            }
          : undefined);
      if (!opAuthOpts.authenticate) {
        if (!resolvedOperatorAuth) {
          throw new Error(
            "invalid_config: operator handlers require operator auth config or an authenticate callback",
          );
        }
        if (config.auth && resolvedOperatorAuth.audience === config.auth.audience) {
          throw new Error("invalid_config: operatorAuth.audience must be distinct from auth.audience");
        }
      }
      const nowSec = () => Math.floor((options.nowMs?.() ?? Date.now()) / 1000);
      const baseOperatorAuth =
        opAuthOpts.authenticate ??
        createEd25519OperatorTokenVerifier(
          resolvedOperatorAuth!,
          config.authorization.communityId,
          nowSec,
        );
      operatorAuthCheck = async (request: Request): Promise<OperatorClaimsAuthResult | OperatorRecheckResult> => {
        const verified = await baseOperatorAuth(request);
        if (verified.status !== "authenticated") return verified;
        const actor: VerifiedOperatorActor =
          "rawActorId" in verified
            ? (verified as VerifiedOperatorActor)
            : {
                status: "authenticated",
                actorId: verified.actorId,
                rawActorId: verified.actorId,
                sessionHash: "",
                bindingId: "",
                issuer: "",
                role: verified.role,
                ...(verified.delegatedTlds ? { delegatedTlds: verified.delegatedTlds } : {}),
                csrfVerified: verified.csrfVerified === true,
                method: request.method.toUpperCase() as "GET" | "POST" | "PUT" | "DELETE",
                path: new URL(request.url).pathname,
                iat: nowSec(),
                exp: nowSec() + 60,
              };
        const rechecked = await recheckFn(actor, request);
        if (rechecked.status !== "authenticated") return rechecked;
        // Re-verify token expiry after the async live permission recheck returns so a token
        // that expired while queued or during a slow recheck fails closed before BEGIN IMMEDIATE.
        if ("exp" in verified && typeof verified.exp === "number" && nowSec() >= verified.exp) {
          return { status: "unauthenticated" };
        }
        return rechecked;
      };
      const opTrustedOrigin = validateCanonicalOrigin(opAuthOpts.trustedOrigin, "operatorAuth.trustedOrigin");
      operatorSimpleAuth = async (request: Request): Promise<"operator" | "unauthenticated" | "forbidden"> => {
        const checked = await operatorAuthCheck!(request);
        if (checked.status !== "authenticated") return checked.status;
        if (request.method.toUpperCase() !== "GET") {
          if (checked.csrfVerified !== true) return "forbidden";
          const reqOrigin = request.headers.get("origin");
          if (reqOrigin !== opTrustedOrigin) return "forbidden";
          const fetchSite = request.headers.get("sec-fetch-site");
          if (fetchSite !== null && fetchSite.trim().toLowerCase() !== "same-origin" && fetchSite.trim().toLowerCase() !== "none") {
            return "forbidden";
          }
        }
        return "operator";
      };
    }

    const resolveMemberSubjectSafe = async (request: Request): Promise<PirateClaimSubject | null> => {
      try {
        return await authenticate(request);
      } catch (error) {
        if (error instanceof PirateClaimServiceError && error.status === 401) {
          return null;
        }
        throw error;
      }
    };

    const jsonStatusResponse = (error: string, status: number): Response =>
      Response.json(
        { error },
        { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
      );

    let operatorClaimsHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedOperatorClaimsOpts) {
      const opOpts = resolvedOperatorClaimsOpts;
      const operatorSourceOptions = opOpts.sourceOptions ?? resolvedOperatorAuthOpts?.sourceOptions ?? defaultSourceOptions;
      operatorClaimsHandler = async (request: Request) =>
        operatorClaimsApi(request, {
          claimsDbPath: fileBackedClaimsDbPath!,
          communityId: config.authorization.communityId,
          sourceOptions: await operatorSourceOptions(),
          trustedOrigin: opOpts.trustedOrigin,
          claimWriter,
          authenticate: operatorAuthCheck!,
          recheckAuthorization: operatorAuthCheck!,
          ...(opOpts.expectedScopeAuthorizationHash
            ? { expectedScopeAuthorizationHash: opOpts.expectedScopeAuthorizationHash }
            : {}),
          readPricingState: opOpts.readPricingState ?? (() => "unknown"),
          verifySignerConfig:
            opOpts.verifySignerConfig ??
            ((tld) => (servicesMap.has(tld) ? { ok: true } : { ok: false, reason: "signer_not_ready" })),
          nowMs: options.nowMs,
        });
    }

    let operatorNamesReadHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedOperatorReadOpts) {
      const readOpts = resolvedOperatorReadOpts;
      operatorNamesReadHandler = async (request: Request) =>
        operatorNamesReadApi(request, {
          claimsDbPath: fileBackedClaimsDbPath!,
          communityId: config.authorization.communityId,
          sourceOptions: await readSourceOptions(),
          hsd: readOpts.hsd,
          pdns: readOpts.pdns,
          expected: readOpts.expected,
          authenticate: operatorSimpleAuth!,
        });
    }

    const policyWorker = resolvedOperatorPolicyOpts ?? resolvedOperatorWriteOpts;
    // One chunk per turn. Coalesce wakes and put lagging namespaces at the back of the queue.
    const policyQueue = new Set<PirateTldRouteEntry>();
    let activePolicySyncPromise: Promise<void> | null = null;
    let policyTimer: ReturnType<typeof setTimeout> | undefined;
    const drainPolicyQueue = () => {
      if (shuttingDown || !policyWorker || activePolicySyncPromise || policyTimer) return;
      activePolicySyncPromise = (async () => {
        for (let remaining = 8; remaining > 0 && !shuttingDown; remaining--) {
          const entry = policyQueue.values().next().value;
          if (!entry) break;
          policyQueue.delete(entry);
          try {
            await requireActive();
            const opts = await policyOptions(policyWorker);
            if (shuttingDown || !tldEntries.includes(entry)) continue;
            const result = await syncOperatorPolicyIndex(opts, entry.tld);
            if (!result.snapshotReady && !shuttingDown && tldEntries.includes(entry)) policyQueue.add(entry);
          } catch (error) {
            policyQueue.delete(entry);
            logError(JSON.stringify({
              event: "claim_server_policy_sync_error", tld: entry.tld,
              code: error instanceof V4RegistryError ? error.code : "sync_failed",
            }));
          }
        }
      })().finally(() => {
        activePolicySyncPromise = null;
        if (!shuttingDown && policyQueue.size) {
          policyTimer = setTimeout(() => {
            policyTimer = undefined;
            drainPolicyQueue();
          }, 250);
          policyTimer.unref();
        }
      });
    };
    const triggerPolicySync = (target?: string) => {
      if (shuttingDown || !policyWorker) return;
      for (const entry of tldEntries) {
        if (target === undefined || entry.tld === target) policyQueue.add(entry);
      }
      drainPolicyQueue();
    };

    // A new safe hash invalidates even a previously complete checkpoint. Wake only on
    // authenticated misses, without waiting for replay or changing the API response.
    const wakeOnPolicyMiss = (request: Request, response: Response | null) => {
      const match = /\/tlds\/([^/]+)\/(?:overrides|write-preview|write-resume)$/.exec(new URL(request.url).pathname);
      if (match && response?.ok) {
        void response.clone().json().then(value => {
          const body = value as { snapshotReady?: boolean; safeBlockHash?: Hex; reason?: string };
          if ((body.snapshotReady === false && body.safeBlockHash) || body.reason === "waiting_for_policy_index") {
            const tld = parseTldLabel(decodeURIComponent(match[1]));
            if (tld) triggerPolicySync(tld);
          }
        }).catch(() => logError(JSON.stringify({ event: "claim_server_policy_wake_error" })));
      }
      return response;
    };

    let operatorPolicyHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedOperatorPolicyOpts) {
      const polOpts = resolvedOperatorPolicyOpts;
      operatorPolicyHandler = async request =>
        wakeOnPolicyMiss(request, await operatorPolicyApi(request, {
          ...await policyOptions(polOpts),
          isWalletLinked: polOpts.isWalletLinked ?? options.isWalletLinked ?? (async () => false),
          authenticate: operatorSimpleAuth!,
        }));
    }

    let operatorWriteHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedOperatorWriteOpts) {
      const writeOpts = resolvedOperatorWriteOpts;
      const plans = writeOpts.plans ?? sqliteWritePlans(plansDbPath!);
      operatorWriteHandler = async request =>
        wakeOnPolicyMiss(request, await operatorWriteApi(request, {
          ...await policyOptions(writeOpts),
          surface: writeOpts.surface ?? "manage",
          plans,
          authenticate: operatorSimpleAuth!,
        }));
    }

    let memberPaymentHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedMemberPaymentOpts) {
      const payOpts = resolvedMemberPaymentOpts;
      const paySourceOptions = payOpts.sourceOptions ?? defaultSourceOptions;
      const payExpectedOrigin = validateCanonicalOrigin(
        payOpts.expectedOrigin ?? sharedTrustedOrigin,
        "memberPayment.expectedOrigin",
      );
      const store = payOpts.store ?? sqliteMemberPaymentStore(paymentDbPath!);
      const memberAuth = async (request: Request): Promise<MemberAuthResult> => {
        const subject = await resolveMemberSubjectSafe(request);
        if (!subject) return { status: "unauthenticated" };
        const linkedWallets =
          subject.wallets && subject.wallets.length > 0 ? subject.wallets : [subject.recipient];
        return {
          status: "authenticated",
          subject: subject.subjectId,
          linkedWallets,
          csrfVerified: true,
        };
      };
      memberPaymentHandler = async (request: Request) =>
        memberPaymentApi(request, {
          claimsDbPath: fileBackedClaimsDbPath!,
          communityId: config.authorization.communityId,
          sourceOptions: await paySourceOptions(),
          store,
          entranceLabel: payOpts.entranceLabel ?? (() => null),
          authenticate: memberAuth,
          expectedOrigin: payExpectedOrigin,
          ...(payOpts.defaultDeadlineSeconds !== undefined
            ? { defaultDeadlineSeconds: payOpts.defaultDeadlineSeconds }
            : {}),
        });
    }

    const resolveAuctionAuth = async (
      request: Request,
    ): Promise<
      | { kind: "reject"; response: Response }
      | { kind: "ok"; auth: (FallingAuctionAuth & HighestBidAuctionAuth) | null }
    > => {
      const pathname = new URL(request.url).pathname;
      if (pathname.startsWith("/api/pirate-names/operator/")) {
        const checked = await operatorAuthCheck!(request);
        if (checked.status === "unauthenticated") {
          return { kind: "reject", response: jsonStatusResponse("unauthenticated", 401) };
        }
        if (checked.status !== "authenticated") {
          return { kind: "reject", response: jsonStatusResponse("forbidden", 403) };
        }
        const wallet = "wallet" in checked && checked.wallet ? checked.wallet : null;
        return {
          kind: "ok",
          auth: {
            subject: checked.actorId,
            role: "operator",
            wallet,
            csrfVerified: checked.csrfVerified === true,
            ...(checked.role === "tld_delegate" && checked.delegatedTlds
              ? { delegatedTlds: checked.delegatedTlds }
              : {}),
          },
        };
      }
      const subject = await resolveMemberSubjectSafe(request);
      if (!subject) return { kind: "ok", auth: null };
      return {
        kind: "ok",
        auth: {
          subject: subject.subjectId,
          role: "member",
          wallet: subject.recipient,
          csrfVerified: true,
        },
      };
    };

    let fallingAuctionHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedFallingAuctionOpts) {
      const faOpts = resolvedFallingAuctionOpts;
      const faSourceOptions = faOpts.sourceOptions ?? resolvedOperatorAuthOpts?.sourceOptions ?? defaultSourceOptions;
      const faAllowedOrigin = validateCanonicalOrigin(
        faOpts.allowedOrigin ?? sharedTrustedOrigin,
        "fallingAuction.allowedOrigin",
      );
      const store = faOpts.store ?? sqliteFallingAuctionStore(fallingDbPath!);
      fallingAuctionHandler = async (request: Request) => {
        const authRes = await resolveAuctionAuth(request);
        if (authRes.kind === "reject") return authRes.response;
        return fallingAuctionApi(request, {
          claimsDbPath: fileBackedClaimsDbPath!,
          communityId: config.authorization.communityId,
          auctionAddress: faOpts.auctionAddress,
          allowedOrigin: faAllowedOrigin,
          sourceOptions: await faSourceOptions(),
          store,
          authenticate: async () => authRes.auth,
          entranceLabel: faOpts.entranceLabel ?? (() => null),
        });
      };
    }

    let highestBidAuctionHandler: ((request: Request) => Promise<Response | null>) | undefined;
    if (resolvedHighestBidAuctionOpts) {
      const hbOpts = resolvedHighestBidAuctionOpts;
      const hbSourceOptions = hbOpts.sourceOptions ?? resolvedOperatorAuthOpts?.sourceOptions ?? defaultSourceOptions;
      const hbAllowedOrigin = validateCanonicalOrigin(
        hbOpts.allowedOrigin ?? sharedTrustedOrigin,
        "highestBidAuction.allowedOrigin",
      );
      const store = hbOpts.store ?? sqliteHighestBidAuctionStore(highestBidDbPath!);
      highestBidAuctionHandler = async (request: Request) => {
        const authRes = await resolveAuctionAuth(request);
        if (authRes.kind === "reject") return authRes.response;
        return highestBidAuctionApi(request, {
          claimsDbPath: fileBackedClaimsDbPath!,
          communityId: config.authorization.communityId,
          auctionAddress: hbOpts.auctionAddress,
          allowedOrigin: hbAllowedOrigin,
          sourceOptions: await hbSourceOptions(),
          store,
          authenticate: async () => authRes.auth,
          entranceLabel: hbOpts.entranceLabel ?? (() => null),
        });
      };
    }

    const unifiedRouter = createPirateNamesUnifiedRouter({
      memberClaims: (webRequest) =>
        pirateNameClaimApi(webRequest, {
          getTlds: () => tldEntries,
          handles: handlesPort,
          isTldOpenForSend: (tld) => isTldOpenForNewSign(tld),
          authenticate,
        }),
      ...(operatorClaimsHandler ? { operatorClaimsEnabled: operatorClaimsHandler } : {}),
      ...(operatorNamesReadHandler ? { operatorNamesRead: operatorNamesReadHandler } : {}),
      ...(operatorPolicyHandler ? { operatorPolicy: operatorPolicyHandler } : {}),
      ...(operatorWriteHandler ? { operatorWrite: operatorWriteHandler } : {}),
      ...(memberPaymentHandler ? { memberPayment: memberPaymentHandler } : {}),
      ...(fallingAuctionHandler ? { fallingAuction: fallingAuctionHandler } : {}),
      ...(highestBidAuctionHandler ? { highestBidAuction: highestBidAuctionHandler } : {}),
      ...(options.routerExtensions ? { extensions: options.routerExtensions } : {}),
    });

    const server = createServer(async (req, res) => {
      inFlight += 1;
      let route = "unmatched";
      try {
        await requireDispatch();
        const hostHeader = req.headers.host ?? `${config.host}:${config.port}`;
        const url = new URL(req.url ?? "/", `http://${hostHeader}`);
        route = normalizePirateNamesRoute(url.pathname);
        if (url.pathname === "/healthz") {
          if (req.method !== "GET" && req.method !== "HEAD") {
            await sendResponse(
              res,
              route,
              Response.json(
                { error: "method_not_allowed" },
                { status: 405, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
              ),
            );
            return;
          }
          const status = shuttingDown ? 503 : 200;
          const body = {
            ok: !shuttingDown,
            schema: "pirate.v4-claim-server-health/1",
            tld: config.tld,
            tlds: tldEntries.map((e) => ({ tld: e.tld, claimsEnabled: e.claimsEnabled, order: e.order })),
            chainId: config.source.chainId,
            registry: config.source.registry,
            sourceCommit: v4RegistryArtifact.provenance.commit,
            abiSha256: sharedRegistryV4Build.abiSha256,
            uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
          };
          await sendResponse(
            res,
            route,
            Response.json(body, {
              status,
              headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
            }),
            "service_unavailable",
          );
          return;
        }
        if (shuttingDown) {
          await sendResponse(
            res,
            route,
            Response.json(
              { error: "service_unavailable", message: "server is shutting down" },
              { status: 503, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
            ),
            "service_unavailable",
          );
          return;
        }
        const bodyBuf = await readBoundedBody(req, MAX_REQUEST_BODY_BYTES);
        const reqHeaders = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") reqHeaders.set(key, value);
          else if (Array.isArray(value)) reqHeaders.set(key, value.join(", "));
        }
        const webRequest = new Request(url.toString(), {
          method: req.method ?? "GET",
          headers: reqHeaders,
          ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}),
        });
        await requireDispatch();
        const response = await unifiedRouter(webRequest);
        if (!response) {
          await sendResponse(
            res,
            route,
            Response.json(
              { error: "not_found" },
              { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
            ),
          );
          return;
        }
        await sendResponse(res, route, response);
      } catch (error) {
        const status = error instanceof PirateClaimServiceError ? error.status : 500;
        const code = error instanceof PirateClaimServiceError ? error.code : "internal_error";
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = sanitizePublicErrorMessage(status, code, rawMessage);
        if (!res.headersSent) {
          await sendResponse(
            res,
            route,
            Response.json(
              { error: code, message },
              { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
            ),
            code,
          );
        } else if (status >= 500) {
          emitHttp5xxLog(route, status, code);
        }
      } finally {
        inFlight -= 1;
        if (shuttingDown && inFlight === 0 && drainResolve) {
          drainResolve();
          drainResolve = null;
        }
      }
    });

    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(config.port, config.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("claim_server_bind_failed");
    }

    const shouldStartOnLaunch =
      options.startIndexerOnLaunch ?? (resolvedIndexerIntervalSec > 0);
    const shouldRunStartupRecovery = options.startRecoveryOnLaunch ?? true;
    let indexerTimer: ReturnType<typeof setInterval> | null = null;
    if (shouldStartOnLaunch) {
      triggerHoldingsSync();
      triggerPendingChoiceReconcile();
      triggerPolicySync();
    }
    if (shouldRunStartupRecovery) {
      triggerPendingClaimRecovery();
    }
    if (resolvedIndexerIntervalSec > 0) {
      indexerTimer = setInterval(() => {
        runWorkerTick();
      }, resolvedIndexerIntervalSec * 1000);
      indexerTimer.unref?.();
    }

    let closePromise: Promise<void> | null = null;
    const close = () => {
      if (closePromise) return closePromise;
      shuttingDown = true;
      resyncRequested = false;
      clearTimeout(policyTimer);
      policyQueue.clear();
      if (indexerTimer) {
        clearInterval(indexerTimer);
        indexerTimer = null;
      }
      closePromise = (async () => {
        if (activePolicySyncPromise) await activePolicySyncPromise;
        while (activeSyncPromise) {
          await activeSyncPromise.catch(() => {});
        }
        if (activePendingChoicePromise) {
          await activePendingChoicePromise.catch(() => {});
        }
        if (activePendingClaimRecoveryPromise) {
          await activePendingClaimRecoveryPromise.catch(() => {});
        }
        server.closeIdleConnections();
        const serverClosed = new Promise<void>((resolveClose, rejectClose) => {
          server.close((err) => (err ? rejectClose(err) : resolveClose()));
        });
        if (inFlight > 0) {
          await new Promise<void>((resolveDrain) => {
            drainResolve = resolveDrain;
          });
        }
        server.closeAllConnections();
        await serverClosed;
        await tldWriteTail.catch(() => {});
        ownedSqlite?.close();
      })();
      return closePromise;
    };

    return {
      server,
      host: address.address,
      port: address.port,
      url: `http://${address.address}:${address.port}`,
      service,
      services: servicesMap,
      claimWriter,
      listTlds: () =>
        tldEntries.map((e) => ({
          tld: e.tld,
          shownTld: formatShownTld(e.tld),
          claimsEnabled: e.claimsEnabled,
          order: e.order,
        })),
      async setClaimsEnabled(targetTld: string, enabled: boolean) {
        return enqueueTldWrite(async () => {
          const normalized = targetTld.trim().toLowerCase();
          const entry = tldEntries.find((e) => e.tld === normalized);
          if (!entry) throw new Error(`unknown_tld: ${targetTld}`);
          await setStoredTldClaimsEnabled(db, normalized, enabled, options.nowMs?.() ?? Date.now());
          entry.claimsEnabled = enabled;
        });
      },
      async retireTld(targetTld: string) {
        return enqueueTldWrite(async () => {
          const normalized = parseTldLabel(targetTld);
          if (!normalized) throw new Error(`invalid_tld: ${targetTld}`);
          retiringTld = normalized;
          try {
            await retireStoredTld(db, normalized, options.nowMs?.() ?? Date.now());
          } finally {
            retiringTld = undefined;
          }
          const idx = tldEntries.findIndex((e) => e.tld === normalized);
          if (idx >= 0) {
            policyQueue.delete(tldEntries[idx]);
            tldEntries.splice(idx, 1);
          }
          servicesMap.delete(normalized);
        });
      },
      syncHoldingsIndex,
      reconcilePendingPrimaryChoices,
      recoverPendingClaims,
      async reconcileWalletUnlink(subjectId: string, linkedWallets: readonly Address[]) {
        await requireActive();
        return reconcileMemberUnlinkedWalletsV5(db, {
          communityId: config.authorization.communityId,
          subjectId,
          linkedWallets,
          nowMs: options.nowMs?.(),
        });
      },
      async addTld(
        tldConfig: PirateClaimServerTldConfig,
        overrides?: { proofs?: V4ScopeProofPort; sourceOptions?: () => Promise<SharedV4SourceOptions> },
      ) {
        return enqueueTldWrite(async () => {
          const nextOrder = tldEntries.length > 0 ? Math.max(...tldEntries.map((e) => e.order)) + 1 : 0;
          const gas = tldConfig.gas === undefined ? undefined : parseGas(tldConfig.gas, "tld.gas");
          const built = buildTldEntry({ ...tldConfig, gas }, { ...overrides, sortOrder: nextOrder });
          // An upsert would replace the legacy gas metadata needed to guard this nonce on restart.
          await checkLegacyRecovery(built.service.namespaceId.toLowerCase());
          await upsertStoredTld(db, {
            tld: built.entry.tld,
            sortOrder: nextOrder,
            claimsEnabled: built.entry.claimsEnabled,
            retired: false,
            authorizationJson: serializeAuthForStore(tldConfig.authorization, gas),
            specialRulesJson: tldConfig.specialNameRules ? JSON.stringify(tldConfig.specialNameRules) : null,
            nowMs: options.nowMs?.() ?? Date.now(),
          });
          publishTldEntry(built);
          await allowance.checkStored(built.service.config.gas.budgetBucket);
          triggerPolicySync(built.entry.tld);
          return built.service;
        });
      },
      close,
    };
  } catch (error) {
    ownedSqlite?.close();
    throw error;
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: { config: { type: "string" } },
  });
  const configPath = values.config ?? process.env.PIRATE_CLAIM_CONFIG_PATH;
  if (!configPath) {
    throw new Error("usage: node services/pirate-name-claim-server.ts --config <path.json>");
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const merged: Record<string, unknown> = {
    ...raw,
    ...(process.env.PIRATE_CLAIM_GRANT_SIGNER_KEY ? { grantSignerPrivateKey: process.env.PIRATE_CLAIM_GRANT_SIGNER_KEY } : {}),
    ...(process.env.PIRATE_CLAIM_SUBMITTER_KEY ? { submitterPrivateKey: process.env.PIRATE_CLAIM_SUBMITTER_KEY } : {}),
  };
  if (merged.hsd && typeof merged.hsd === "object" && !Array.isArray(merged.hsd) && process.env.PIRATE_CLAIM_HSD_API_KEY) {
    merged.hsd = { ...(merged.hsd as Record<string, unknown>), apiKey: process.env.PIRATE_CLAIM_HSD_API_KEY };
  }
  if (
    merged.operatorClaims &&
    typeof merged.operatorClaims === "object" &&
    !Array.isArray(merged.operatorClaims) &&
    process.env.PIRATE_OPERATOR_RECHECK_TOKEN
  ) {
    const rawOp = merged.operatorClaims as Record<string, unknown>;
    if (rawOp.recheck && typeof rawOp.recheck === "object" && !Array.isArray(rawOp.recheck)) {
      merged.operatorClaims = {
        ...rawOp,
        recheck: {
          ...(rawOp.recheck as Record<string, unknown>),
          serviceAuthToken: process.env.PIRATE_OPERATOR_RECHECK_TOKEN,
        },
      };
    }
  }
  const config = parseClaimServerConfig(merged);
  const running = await startPirateNameClaimServer({ config });
  process.stdout.write(
    `${JSON.stringify({ event: "claim_server_started", url: running.url, tld: config.tld, chainId: config.source.chainId })}\n`,
  );
  const handleSignal = (signal: string) => {
    void running.close().then(
      () => {
        process.stdout.write(`${JSON.stringify({ event: "claim_server_stopped", signal })}\n`);
        process.exit(0);
      },
      (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
}

export function isMainEntrypoint(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

const isMain = isMainEntrypoint();
if (isMain) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
