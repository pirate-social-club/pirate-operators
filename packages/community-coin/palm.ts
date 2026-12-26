// Coin-scoped Very palm verification, completely independent of Rewards.
// Reuses packages/rewards/very-{proof,transport,provider}.ts, stores only the
// community-scoped opaque subject hash in Ledger.checked (never raw proofs or
// biometric data), and enforces one palm, one member, one wallet per community.
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  encodeAbiParameters,
  isAddress,
  keccak256,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { bytes32, insist } from "../community/common.ts";
import type {
  RewardVerificationProvider,
  VerificationIntent,
} from "../rewards/contracts.ts";
import { SCALAR_FIELD } from "../rewards/very-proof.ts";
import { rewardVeryProvider } from "../rewards/very-provider.ts";
import type { VeryEndpoints } from "../rewards/very-transport.ts";
import { onlyTest } from "./chain.ts";
import { CoinSendError } from "./send.ts";

/** Public Pirate Very application ID (non-secret; see docs/deferred/very-probe.md). */
export const DEFAULT_COIN_VERY_APP_ID =
  "fa6bb1db-51dd-4673-915a-b945e7a895a0" as const;

export const COIN_PALM_OPENING_TTL_MS = 30_000;
export const COIN_PALM_PENDING_TTL_MS = 300_000;
export const COIN_PALM_SCAN_WINDOW_MS = 600_000;
export const COIN_PALM_MAX_SCANS_PER_WINDOW = 5;
export const COIN_PALM_PROVIDER_PAUSE_MS = 2_000;

const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const VERY_APP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const INTENT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const PROVIDER_SESSION_RE = /^[A-Za-z0-9_-]{1,256}$/;

/** Community-scoped Very scope and 160-bit externalNullifier for the coin,
 * domain-separated from manual Rewards (`pirate-manual-rewards-scope/2`). */
export function coinPalmScope(communityId: string, chainId: number): {
  readonly scope: Hex;
  readonly externalNullifier: string;
} {
  onlyTest(chainId);
  const normalized = bytes32(communityId.toLowerCase());
  const scope = keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "bytes32" }, { type: "uint256" }],
      ["pirate-community-coin-palm-scope/1", normalized, BigInt(chainId)],
    ),
  ).toLowerCase() as Hex;
  const mapped = keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "bytes32" }],
      ["pirate-very-external-nullifier/2", scope],
    ),
  );
  const externalNullifier = (BigInt(mapped) & ((1n << 160n) - 1n)).toString();
  insist(externalNullifier !== "0", "invalid_coin_palm_scope");
  return { scope, externalNullifier };
}

/** Converts a verified decimal Very subject into an opaque 32-byte hash bound
 * to this community's coin scope. Never stores raw palm or proof data. */
export function coinPalmSubjectHash(scope: Hex, subject: string): Hex {
  if (
    typeof subject !== "string" ||
    !/^[1-9][0-9]{0,76}$/.test(subject) ||
    BigInt(subject) >= SCALAR_FIELD
  ) {
    throw new CoinSendError("subject_hash_invalid", 400);
  }
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "bytes32" }, { type: "uint256" }],
      ["pirate-community-coin-palm-subject/1", bytes32(scope), BigInt(subject)],
    ),
  ).toLowerCase() as Hex;
}

export interface CoinPalmOpenResult {
  readonly alreadyScanned: boolean;
  readonly wallet: Address;
  readonly intent: VerificationIntent | null;
}

export interface CoinPalmReadResult {
  readonly scanned: boolean;
  readonly wallet: Address;
  readonly conflict?: "palm_taken" | "wallet_taken";
  /** True when Very rejected or cancelled verification (distinct from TTL expiry). */
  readonly rejected?: true;
  readonly intent: VerificationIntent;
}

export interface CoinPalmOpenHooks {
  readonly checkedWallet: (member: Address) => Address | null;
  readonly serialize?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface CoinPalmReadHooks extends CoinPalmOpenHooks {
  readonly recordScanned: (
    member: Address,
    wallet: Address,
    subjectHash: Hex,
    atSeconds: number,
  ) => void;
}

interface PalmIntentRow {
  intent_id: string;
  member: string;
  wallet: string;
  challenge: string;
  key_hex: string;
  provider_id: string;
  launch_url: string;
  state: VerificationIntent["state"];
  rejected: number;
  expires_at: number;
  created_at: number;
}

const COIN_PALM_SCHEMA_SQL = `
create table if not exists coin_palm_intents (
  intent_id text primary key,
  member text not null,
  wallet text not null,
  challenge text not null,
  key_hex text not null,
  provider_id text not null,
  launch_url text not null,
  state text not null check (state in ('opening', 'pending', 'verified', 'expired', 'subject_conflict')),
  rejected integer not null default 0,
  expires_at integer not null,
  created_at integer not null
) strict;
create index if not exists idx_coin_palm_intents_member_wallet
  on coin_palm_intents (member, wallet, created_at);
`;

function normalizeMember(value: string): Address {
  if (!LOWER_ADDRESS_RE.test(value) || value === zeroAddress) {
    throw new CoinSendError("member_invalid", 400);
  }
  return value as Address;
}

function normalizeWallet(value: string): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new CoinSendError("address_invalid", 400);
  }
  const lower = value.toLowerCase() as Address;
  if (lower === zeroAddress) throw new CoinSendError("address_invalid", 400);
  return lower;
}

function normalizeIntentId(value: string): string {
  if (typeof value !== "string" || !INTENT_ID_RE.test(value)) {
    throw new CoinSendError("coin_palm_intent_not_found", 404);
  }
  return value;
}

function toPublicIntent(row: PalmIntentRow): VerificationIntent {
  return {
    intent_id: row.intent_id,
    state: row.state,
    expires_at: row.expires_at,
    launch_url: row.state === "pending" && row.launch_url ? row.launch_url : null,
  };
}

export interface CoinPalmBookConfig {
  readonly chainId: number;
  readonly communityId: string;
  readonly veryAppId?: string;
  readonly provider?: RewardVerificationProvider;
  readonly veryEndpoints?: VeryEndpoints;
  readonly veryFetch?: typeof fetch;
  readonly nowMs?: () => number;
  readonly pollPauseMs?: number;
}

/** Manages Very palm verification intents for one community coin in coin.sqlite.
 * Keeps external Very HTTPS calls outside SQLite serialization so a slow bridge
 * never blocks other coin service operations. */
export class CoinPalmBook {
  readonly #db: DatabaseSync;
  readonly #ownsDb: boolean;
  readonly #scope: Hex;
  readonly #externalNullifier: string;
  readonly #veryAppId: string;
  readonly #provider: RewardVerificationProvider;
  readonly #nowMs: () => number;
  readonly #pollPauseMs: number;
  readonly #lastPolledAt = new Map<string, number>();

  constructor(dbOrPath: string | DatabaseSync, config: CoinPalmBookConfig) {
    onlyTest(config.chainId);
    const { scope, externalNullifier } = coinPalmScope(
      config.communityId,
      config.chainId,
    );
    const appId = config.veryAppId ?? DEFAULT_COIN_VERY_APP_ID;
    insist(VERY_APP_ID_RE.test(appId), "invalid_very_app_id", 503);
    this.#scope = scope;
    this.#externalNullifier = externalNullifier;
    this.#veryAppId = appId;
    this.#provider =
      config.provider ??
      rewardVeryProvider(config.veryFetch ?? fetch, config.veryEndpoints);
    this.#nowMs = config.nowMs ?? Date.now;
    this.#pollPauseMs = config.pollPauseMs ?? COIN_PALM_PROVIDER_PAUSE_MS;

    if (typeof dbOrPath === "string") {
      this.#db = new DatabaseSync(dbOrPath);
      this.#ownsDb = true;
      this.#db.exec(
        "pragma journal_mode = wal; pragma synchronous = full; pragma busy_timeout = 5000;",
      );
    } else {
      this.#db = dbOrPath;
      this.#ownsDb = false;
    }
    this.#db.exec(COIN_PALM_SCHEMA_SQL);
    const cols = this.#db
      .prepare("pragma table_info(coin_palm_intents)")
      .all() as unknown as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === "rejected")) {
      this.#db.exec(
        "alter table coin_palm_intents add column rejected integer not null default 0;",
      );
    }
  }

  get scope(): Hex {
    return this.#scope;
  }

  get externalNullifier(): string {
    return this.#externalNullifier;
  }

  close(): void {
    if (this.#ownsDb) this.#db.close();
  }

  #lapse(atMs: number): void {
    this.#db
      .prepare(
        "update coin_palm_intents set state = 'expired', key_hex = '', launch_url = '' where state in ('opening', 'pending') and expires_at <= ?",
      )
      .run(atMs);
    if (this.#lastPolledAt.size > 256) {
      const cutoff = atMs - COIN_PALM_PENDING_TTL_MS;
      for (const [id, polledAt] of this.#lastPolledAt) {
        if (polledAt <= cutoff) this.#lastPolledAt.delete(id);
      }
    }
  }

  #getOwned(
    intentId: string,
    member: Address,
    wallet: Address,
  ): PalmIntentRow | null {
    const row = this.#db
      .prepare(
        "select * from coin_palm_intents where intent_id = ? and member = ? and wallet = ?",
      )
      .get(intentId, member, wallet) as unknown as PalmIntentRow | undefined;
    return row ?? null;
  }

  #closeIntent(
    intentId: string,
    state: "verified" | "expired" | "subject_conflict",
    rejected = false,
  ): void {
    this.#db
      .prepare(
        "update coin_palm_intents set state = ?, rejected = ?, key_hex = '', launch_url = '' where intent_id = ? and state in ('opening', 'pending')",
      )
      .run(state, rejected ? 1 : 0, intentId);
    this.#lastPolledAt.delete(intentId);
  }

  #mayPoll(intentId: string, nowMs: number): boolean {
    if (this.#pollPauseMs <= 0) return true;
    const prev = this.#lastPolledAt.get(intentId);
    if (prev !== undefined && nowMs - prev < this.#pollPauseMs) {
      return false;
    }
    this.#lastPolledAt.set(intentId, nowMs);
    return true;
  }

  async openIntent(
    input: { readonly member: Address; readonly wallet: Address },
    hooks: CoinPalmOpenHooks,
  ): Promise<CoinPalmOpenResult> {
    const member = normalizeMember(input.member);
    const wallet = normalizeWallet(input.wallet);
    const runAtomic =
      hooks.serialize ??
      (async <T>(fn: () => Promise<T> | T): Promise<T> => await fn());

    const prepared = await runAtomic(() => {
      const checked = hooks.checkedWallet(member);
      if (checked !== null) {
        if (checked.toLowerCase() !== wallet) {
          throw new CoinSendError("wallet_changed", 409);
        }
        return { kind: "already_scanned" as const };
      }

      const nowMs = this.#nowMs();
      this.#lapse(nowMs);

      const open = this.#db
        .prepare(
          "select * from coin_palm_intents where member = ? and wallet = ? and state in ('opening', 'pending') and expires_at > ? order by expires_at desc limit 1",
        )
        .get(member, wallet, nowMs) as unknown as PalmIntentRow | undefined;
      if (open) {
        return { kind: "existing" as const, row: open };
      }

      const recent = this.#db
        .prepare(
          "select count(*) as n, min(created_at) as oldest from coin_palm_intents where member = ? and created_at > ?",
        )
        .get(member, nowMs - COIN_PALM_SCAN_WINDOW_MS) as unknown as
        | { n: number; oldest: number | null }
        | undefined;
      if (recent && recent.n >= COIN_PALM_MAX_SCANS_PER_WINDOW) {
        const retryMs =
          recent.oldest !== null
            ? Math.max(1000, recent.oldest + COIN_PALM_SCAN_WINDOW_MS - nowMs)
            : COIN_PALM_SCAN_WINDOW_MS;
        throw new CoinSendError("coin_palm_rate_limited", 429, {
          retryAfterSeconds: Math.ceil(retryMs / 1000),
        });
      }

      this.#provider.assertConfigured?.();

      const intentId = randomUUID();
      const keyBytes = randomBytes(32);
      const keyHex = keyBytes.toString("hex");
      const challenge = BigInt(
        `0x${randomBytes(16).toString("hex")}`,
      ).toString();
      const openingExpires = nowMs + COIN_PALM_OPENING_TTL_MS;
      const pendingExpires = nowMs + COIN_PALM_PENDING_TTL_MS;

      const row: PalmIntentRow = {
        intent_id: intentId,
        member,
        wallet,
        challenge,
        key_hex: keyHex,
        provider_id: "",
        launch_url: "",
        state: "opening",
        rejected: 0,
        expires_at: openingExpires,
        created_at: nowMs,
      };
      this.#db
        .prepare(
          `insert into coin_palm_intents(
            intent_id, member, wallet, challenge, key_hex, provider_id,
            launch_url, state, expires_at, created_at
          ) values (?, ?, ?, ?, ?, '', '', 'opening', ?, ?)`,
        )
        .run(
          row.intent_id,
          row.member,
          row.wallet,
          row.challenge,
          row.key_hex,
          row.expires_at,
          row.created_at,
        );
      return {
        kind: "created" as const,
        row,
        keyBytes,
        pendingExpires,
      };
    });

    if (prepared.kind === "already_scanned") {
      return { alreadyScanned: true, wallet, intent: null };
    }
    if (prepared.kind === "existing") {
      return {
        alreadyScanned: false,
        wallet,
        intent: toPublicIntent(prepared.row),
      };
    }

    // External Very bridge call runs outside SQLite serialization.
    let opened: { id: string; launchUrl: string };
    try {
      opened = await this.#provider.open(
        this.#veryAppId,
        this.#externalNullifier,
        prepared.row.challenge,
        prepared.keyBytes,
        prepared.pendingExpires,
      );
      if (
        !PROVIDER_SESSION_RE.test(opened.id) ||
        !opened.launchUrl.startsWith("veros://verify?")
      ) {
        throw new Error("invalid_session");
      }
    } catch {
      await runAtomic(() => {
        this.#closeIntent(prepared.row.intent_id, "expired");
      });
      throw new CoinSendError("coin_palm_unavailable", 503);
    } finally {
      prepared.keyBytes.fill(0);
    }

    const updated = await runAtomic(() => {
      const nowMs = this.#nowMs();
      this.#db
        .prepare(
          "update coin_palm_intents set provider_id = ?, launch_url = ?, state = 'pending', expires_at = ? where intent_id = ? and state = 'opening' and expires_at > ?",
        )
        .run(
          opened.id,
          opened.launchUrl,
          prepared.pendingExpires,
          prepared.row.intent_id,
          nowMs,
        );
      const saved = this.#getOwned(prepared.row.intent_id, member, wallet);
      if (!saved) throw new CoinSendError("coin_palm_intent_not_found", 404);
      if (
        (saved.state === "opening" || saved.state === "pending") &&
        saved.expires_at <= nowMs
      ) {
        this.#closeIntent(saved.intent_id, "expired");
        return { ...saved, state: "expired" as const, launch_url: "" };
      }
      return saved;
    });

    return {
      alreadyScanned: false,
      wallet,
      intent: toPublicIntent(updated),
    };
  }

  async readIntent(
    input: {
      readonly member: Address;
      readonly wallet: Address;
      readonly intentId: string;
      readonly poll: boolean;
    },
    hooks: CoinPalmReadHooks,
  ): Promise<CoinPalmReadResult> {
    const member = normalizeMember(input.member);
    const wallet = normalizeWallet(input.wallet);
    const intentId = normalizeIntentId(input.intentId);
    const runAtomic =
      hooks.serialize ??
      (async <T>(fn: () => Promise<T> | T): Promise<T> => await fn());

    const snapshot = await runAtomic(() => {
      const checked = hooks.checkedWallet(member);
      if (checked !== null && checked.toLowerCase() !== wallet) {
        throw new CoinSendError("wallet_changed", 409);
      }
      const row = this.#getOwned(intentId, member, wallet);
      if (!row) throw new CoinSendError("coin_palm_intent_not_found", 404);
      const nowMs = this.#nowMs();
      if (
        (row.state === "opening" || row.state === "pending") &&
        row.expires_at <= nowMs
      ) {
        this.#closeIntent(intentId, "expired");
        return {
          row: { ...row, state: "expired" as const, key_hex: "", launch_url: "" },
          shouldPoll: false,
        };
      }
      const shouldPoll =
        input.poll &&
        row.state === "pending" &&
        row.key_hex.length === 64 &&
        this.#mayPoll(intentId, nowMs);
      return { row, shouldPoll };
    });

    if (!snapshot.shouldPoll) {
      return {
        scanned: snapshot.row.state === "verified",
        wallet,
        ...(snapshot.row.rejected === 1 ? { rejected: true as const } : {}),
        intent: toPublicIntent(snapshot.row),
      };
    }

    const keyBytes = Uint8Array.from(Buffer.from(snapshot.row.key_hex, "hex"));
    let subject: string | null;
    try {
      subject = await this.#provider.subject(
        snapshot.row.provider_id,
        keyBytes,
        this.#externalNullifier,
        snapshot.row.challenge,
        snapshot.row.expires_at,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "provider_unavailable_or_invalid"
      ) {
        // Bridge/verifier unreachable says nothing about the scan; keep intent open.
        throw new CoinSendError("coin_palm_unavailable", 503);
      }
      // Provider answered that verification failed, was cancelled, or proof
      // failed binding/cryptographic verification: close this session marked
      // rejected so the client shows "unchecked" instead of "timed out".
      const closed = await runAtomic(() => {
        this.#closeIntent(intentId, "expired", true);
        return this.#getOwned(intentId, member, wallet);
      });
      return {
        scanned: false,
        wallet,
        rejected: true as const,
        intent: toPublicIntent(
          closed ?? { ...snapshot.row, state: "expired", rejected: 1, launch_url: "" },
        ),
      };
    } finally {
      keyBytes.fill(0);
    }

    if (subject === null) {
      return {
        scanned: false,
        wallet,
        intent: toPublicIntent(snapshot.row),
      };
    }

    const subjectHash = coinPalmSubjectHash(this.#scope, subject);

    return await runAtomic(() => {
      const nowMs = this.#nowMs();
      const saved = this.#getOwned(intentId, member, wallet);
      if (!saved) throw new CoinSendError("coin_palm_intent_not_found", 404);
      if (saved.state !== "pending") {
        return {
          scanned: saved.state === "verified",
          wallet,
          ...(saved.rejected === 1 ? { rejected: true as const } : {}),
          intent: toPublicIntent(saved),
        };
      }
      if (saved.expires_at <= nowMs) {
        this.#closeIntent(intentId, "expired");
        throw new CoinSendError("coin_palm_expired", 409);
      }

      try {
        hooks.recordScanned(
          member,
          wallet,
          subjectHash,
          Math.floor(nowMs / 1000),
        );
      } catch (error) {
        const code =
          error instanceof Error ? error.message : String(error ?? "");
        if (code === "palm_taken" || code === "wallet_taken") {
          this.#closeIntent(intentId, "subject_conflict");
          return {
            scanned: false,
            wallet,
            conflict: code,
            intent: toPublicIntent({
              ...saved,
              state: "subject_conflict",
              launch_url: "",
            }),
          };
        }
        if (code === "wallet_changed") {
          this.#closeIntent(intentId, "expired");
          throw new CoinSendError("wallet_changed", 409);
        }
        throw error;
      }

      this.#closeIntent(intentId, "verified");
      return {
        scanned: true,
        wallet,
        intent: toPublicIntent({
          ...saved,
          state: "verified",
          launch_url: "",
        }),
      };
    });
  }
}
