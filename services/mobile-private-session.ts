import type { D1Database } from "@cloudflare/workers-types";
import type { Address, Hex } from "viem";
import type { AuthContext } from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import {
  bytes32,
  CommunityError,
  hashText,
  insist,
} from "../packages/community/common.ts";
import {
  MOBILE_SCOPE_STUDY_PRIVATE,
  clientAllowsScope,
  parseMobileAppClients,
  scopeIncludes,
  verifyAndRecordDpopProof,
} from "../packages/community/mobile-auth.ts";
import { supportsOrdinarySignIn } from "../packages/community/ordinary-sign-in.ts";
import { equalTokens } from "../packages/community/token-comparison.ts";
import type { DanceFence, SqlValue } from "../packages/dance/contracts.ts";
import { DANCE_DB_NOW } from "../packages/dance/store.ts";
import { StudyError } from "../packages/study/contracts.ts";
import type { DancePrivateActor } from "./dance-private-session.ts";

/** Shared request-session contract implemented by browser cookie and mobile DPoP private sessions. */
export interface PrivateStudyRequestSession {
  readonly actor: Readonly<DancePrivateActor>;
  readonly fences: readonly DanceFence[];
  readonly authKind?: "cookie" | "mobile-dpop";
  check(): Promise<void>;
}

const HEX_64 = /^[a-f0-9]{64}$/;
const WALLET_HEX = /^0x[0-9a-fA-F]{40}$/;

interface MobileEnvelope {
  readonly request: Request;
  readonly liveContext: AuthContext;
  readonly context: Readonly<AuthContext>;
  readonly signature: string;
  readonly clientsJson: () => string | undefined;
  readonly now: () => number;
}

interface MobileSnapshot {
  readonly identity_rowid: number;
  readonly token_rowid: number;
  readonly access_hash: string;
  readonly family_id: string;
  readonly refresh_hash: string;
  readonly token_created_at: number;
  readonly token_expires_at: number;
  readonly family_rowid: number;
  readonly community_id: string;
  readonly community_origin: string;
  readonly client_id: string;
  readonly account_id: string;
  readonly binding_id: string;
  readonly jkt: string;
  readonly scope: string;
  readonly family_created_at: number;
  readonly family_expires_at: number;
  readonly account_rowid: number;
  readonly author_id: Hex;
  readonly account_created_at: number;
  readonly binding_rowid: number;
  readonly binding_created_at: number;
  readonly namespace: string;
  readonly network: number;
  readonly wallet: Address;
  readonly blocked: number;
}

const SNAPSHOT_KEYS = [
  "identity_rowid",
  "token_rowid",
  "access_hash",
  "family_id",
  "refresh_hash",
  "token_created_at",
  "token_expires_at",
  "family_rowid",
  "community_id",
  "community_origin",
  "client_id",
  "account_id",
  "binding_id",
  "jkt",
  "scope",
  "family_created_at",
  "family_expires_at",
  "account_rowid",
  "author_id",
  "account_created_at",
  "binding_rowid",
  "binding_created_at",
  "namespace",
  "network",
  "wallet",
] as const;

const requestSignature = (request: Request) =>
  JSON.stringify([request.url, request.method, [...request.headers]]);

const sessionLost = () => new CommunityError("dance_private_session_changed", 409);

function assertStable(e: MobileEnvelope): void {
  insist(
    requestSignature(e.request) === e.signature &&
      e.liveContext.communityId === e.context.communityId &&
      e.liveContext.origin === e.context.origin,
    "dance_private_session_changed",
    409,
  );
  insist(
    supportsOrdinarySignIn(e.context.origin),
    "sign_in_unavailable",
    503,
  );
}

function freezeFence(sql: string, values: SqlValue[]): DanceFence {
  Object.freeze(values);
  return Object.freeze({ sql, values });
}

async function readMobileSnapshot(
  e: MobileEnvelope,
  db: D1Database,
  accessHash: string,
  jkt: string,
  initial: boolean,
): Promise<MobileSnapshot> {
  assertStable(e);
  const clients = parseMobileAppClients(e.clientsJson(), e.context.origin);
  if (!clients) {
    throw initial
      ? new CommunityError("invalid_token", 401)
      : sessionLost();
  }
  const nowMs = e.now();
  const row = await db
    .prepare(
      `SELECT i.rowid AS identity_rowid,
              t.rowid AS token_rowid, t.access_hash, t.family_id, t.refresh_hash,
              t.created_at AS token_created_at, t.expires_at AS token_expires_at,
              f.rowid AS family_rowid, f.community_id, f.community_origin, f.client_id,
              f.account_id, f.binding_id, f.jkt, f.scope,
              f.created_at AS family_created_at, f.expires_at AS family_expires_at,
              a.rowid AS account_rowid, a.author_id, a.created_at AS account_created_at,
              c.rowid AS binding_rowid, c.created_at AS binding_created_at,
              c.namespace, c.network, c.subject AS wallet,
              ${isBlocked("a.account_id")} AS blocked
       FROM mobile_access_tokens t
       JOIN mobile_token_families f ON f.family_id = t.family_id
       JOIN community_accounts a ON a.account_id = f.account_id
       JOIN credential_bindings c ON c.binding_id = f.binding_id AND c.account_id = a.account_id
       JOIN application_identity i ON i.id = 1 AND i.community_id = f.community_id AND i.community_origin = f.community_origin
       WHERE t.access_hash = ?
         AND t.expires_at > ?
         AND f.revoked_at IS NULL
         AND f.expires_at > ?
         AND f.community_id = ?
         AND f.community_origin = ?
         AND c.namespace = 'moss'
         AND c.network = 6343`,
    )
    .bind(accessHash, nowMs, nowMs, e.context.communityId, e.context.origin)
    .first<MobileSnapshot>();
  assertStable(e);

  if (!row || !equalTokens(row.jkt, jkt)) {
    throw initial ? new CommunityError("invalid_token", 401) : sessionLost();
  }
  const client = clients.find((c) => c.clientId === row.client_id);
  if (!client || !clientAllowsScope(client, row.scope)) {
    throw initial ? new CommunityError("invalid_token", 401) : sessionLost();
  }
  if (row.blocked) {
    throw new CommunityError("account_blocked", 403);
  }
  if (!scopeIncludes(row.scope, MOBILE_SCOPE_STUDY_PRIVATE)) {
    throw initial ? new CommunityError("insufficient_scope", 403) : sessionLost();
  }

  const expectedWallet = e.request.headers.get("x-study-account");
  if (expectedWallet === null || !WALLET_HEX.test(expectedWallet)) {
    throw new StudyError("study_account_required", 400);
  }
  if (expectedWallet.toLowerCase() !== row.wallet.toLowerCase()) {
    throw new StudyError("study_account_changed", 409);
  }

  for (const key of [
    "identity_rowid",
    "token_rowid",
    "family_rowid",
    "account_rowid",
    "binding_rowid",
  ] as const) {
    insist(
      Number.isSafeInteger(row[key]) && row[key] > 0,
      "dance_private_session_changed",
      409,
    );
  }
  for (const key of [
    "token_created_at",
    "family_created_at",
    "account_created_at",
    "binding_created_at",
  ] as const) {
    insist(
      Number.isSafeInteger(row[key]) && row[key] >= 0,
      "dance_private_session_changed",
      409,
    );
  }
  bytes32(row.author_id);
  insist(
    /^0x[0-9a-f]{40}$/.test(row.wallet) && BigInt(row.wallet) !== 0n,
    "dance_private_session_changed",
    409,
  );
  return row;
}

function buildMobileFences(
  s: MobileSnapshot,
  context: Readonly<AuthContext>,
  nowMs: number,
): readonly DanceFence[] {
  return Object.freeze([
    freezeFence(
      "EXISTS(SELECT 1 FROM application_identity WHERE rowid=? AND id=1 AND community_id=? AND community_origin=?)",
      [s.identity_rowid, context.communityId, context.origin],
    ),
    freezeFence(
      `EXISTS(SELECT 1 FROM mobile_access_tokens WHERE rowid=? AND access_hash=? AND family_id=?
       AND refresh_hash=? AND created_at=? AND expires_at=? AND expires_at>${DANCE_DB_NOW} AND expires_at>?)`,
      [
        s.token_rowid,
        s.access_hash,
        s.family_id,
        s.refresh_hash,
        s.token_created_at,
        s.token_expires_at,
        nowMs,
      ],
    ),
    freezeFence(
      `EXISTS(SELECT 1 FROM mobile_token_families WHERE rowid=? AND family_id=? AND community_id=?
       AND community_origin=? AND client_id=? AND account_id=? AND binding_id=? AND jkt=?
       AND scope=? AND created_at=? AND expires_at=? AND expires_at>${DANCE_DB_NOW} AND expires_at>?
       AND revoked_at IS NULL)`,
      [
        s.family_rowid,
        s.family_id,
        context.communityId,
        context.origin,
        s.client_id,
        s.account_id,
        s.binding_id,
        s.jkt,
        s.scope,
        s.family_created_at,
        s.family_expires_at,
        nowMs,
      ],
    ),
    freezeFence(
      "EXISTS(SELECT 1 FROM community_accounts WHERE rowid=? AND account_id=? AND author_id=? AND created_at=?)",
      [s.account_rowid, s.account_id, s.author_id, s.account_created_at],
    ),
    freezeFence(
      "EXISTS(SELECT 1 FROM credential_bindings WHERE rowid=? AND binding_id=? AND account_id=? AND namespace='moss' AND network=6343 AND subject=? AND created_at=?)",
      [
        s.binding_rowid,
        s.binding_id,
        s.account_id,
        s.wallet,
        s.binding_created_at,
      ],
    ),
    freezeFence(`NOT ${isBlocked("?")}`, [s.account_id]),
  ]);
}

/** Request-owned DPoP private Study authority.
 * Verifies the DPoP proof once on open (recording replay protection once),
 * re-checks the exact D1 identity/token/family/block/client snapshot on every check(),
 * and supplies atomic SQL fences for studyV5Database write batches. */
export class MobilePrivateRequestSession implements PrivateStudyRequestSession {
  readonly authKind = "mobile-dpop" as const;
  private readonly envelope: MobileEnvelope;
  private readonly db: D1Database;
  private readonly facts: Readonly<MobileSnapshot>;
  private readonly capturedActor: Readonly<DancePrivateActor>;
  private invalid = false;

  private constructor(
    e: MobileEnvelope,
    db: D1Database,
    facts: MobileSnapshot,
  ) {
    this.envelope = e;
    this.db = db;
    this.facts = Object.freeze({ ...facts });
    this.capturedActor = Object.freeze({
      accountId: facts.account_id,
      wallet: facts.wallet,
      bindingId: facts.binding_id,
      authorId: facts.author_id,
    });
  }

  static async open(params: {
    readonly request: Request;
    readonly db: D1Database;
    readonly context: AuthContext;
    readonly clientsJson: () => string | undefined;
    readonly now?: () => number;
  }): Promise<MobilePrivateRequestSession> {
    const { request, db, context, clientsJson } = params;
    const now = params.now ?? Date.now;
    insist(
      request.method === "GET" || request.method === "POST" || request.method === "PUT",
      "method_not_allowed",
      405,
    );
    bytes32(context.communityId);
    const originUrl = new URL(context.origin);
    insist(
      originUrl.protocol === "https:" && originUrl.origin === context.origin,
      "invalid_community_origin",
    );
    insist(supportsOrdinarySignIn(context.origin), "sign_in_unavailable", 503);
    insist(request.headers.get("cookie") === null, "invalid_request", 400);

    const authHeader = request.headers.get("authorization")?.trim() ?? "";
    insist(authHeader.startsWith("DPoP "), "invalid_token", 401);
    const accessToken = authHeader.slice(5).trim();
    insist(HEX_64.test(accessToken), "invalid_token", 401);

    const reqUrl = new URL(request.url);
    insist(reqUrl.origin === context.origin, "wrong_host", 403);

    const e: MobileEnvelope = {
      request,
      liveContext: context,
      context: Object.freeze({ ...context }),
      signature: requestSignature(request),
      clientsJson,
      now,
    };

    // Fail closed if mobile clients are unconfigured or malformed before recording DPoP replays.
    const clients = parseMobileAppClients(clientsJson(), context.origin);
    insist(clients !== null, "invalid_token", 401);

    // Record (jkt, jti) replay exactly once per HTTP request.
    const proof = await verifyAndRecordDpopProof({
      db,
      dpopHeader: request.headers.get("dpop"),
      expectedMethod: request.method as "GET" | "POST" | "PUT",
      expectedUri: `${context.origin}${reqUrl.pathname}`,
      expectedAccessToken: accessToken,
      nowMs: now(),
    });
    assertStable(e);

    const accessHash = hashText(accessToken);
    const facts = await readMobileSnapshot(e, db, accessHash, proof.jkt, true);
    const session = new MobilePrivateRequestSession(e, db, facts);
    await session.check();
    return session;
  }

  private assertActive(): void {
    try {
      if (this.invalid) throw sessionLost();
      assertStable(this.envelope);
      const nowMs = this.envelope.now();
      insist(
        nowMs < this.facts.token_expires_at && nowMs < this.facts.family_expires_at,
        "dance_private_session_changed",
        409,
      );
    } catch (error) {
      this.invalid = true;
      if (error instanceof CommunityError && error.code === "sign_in_unavailable") {
        throw error;
      }
      throw sessionLost();
    }
  }

  get actor(): Readonly<DancePrivateActor> {
    this.assertActive();
    return this.capturedActor;
  }

  get fences(): readonly DanceFence[] {
    this.assertActive();
    return buildMobileFences(this.facts, this.envelope.context, this.envelope.now());
  }

  async check(): Promise<void> {
    this.assertActive();
    try {
      const current = await readMobileSnapshot(
        this.envelope,
        this.db,
        this.facts.access_hash,
        this.facts.jkt,
        false,
      );
      this.assertActive();
      insist(
        SNAPSHOT_KEYS.every((key) => current[key] === this.facts[key]),
        "dance_private_session_changed",
        409,
      );
    } catch (error) {
      this.invalid = true;
      if (
        error instanceof CommunityError &&
        (error.code === "account_blocked" || error.code === "sign_in_unavailable")
      ) {
        throw error;
      }
      if (error instanceof StudyError && error.code === "study_account_changed") {
        throw error;
      }
      if (error instanceof CommunityError || error instanceof StudyError) {
        throw sessionLost();
      }
      throw new CommunityError("dance_private_session_uncertain", 503);
    }
  }
}
