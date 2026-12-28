// Delivery 2 holdings indexer, safe+latest live agreement verifier, multi-wallet
// holdings/received queries, and explicit primary-handle selection engine for V5.
//
// Invariants:
//  1. Uses strictly 3 core DB tables (`pirate_v5_indexed_blocks`, `pirate_v5_tokens`,
//     `pirate_v5_selected_handles`) with no separate token-events table.
//  2. Binds the claims DB strictly to one `(communityId, chainId, registry, deploymentBlock)`.
//  3. Verifies saved block hashes on every sync (even with no new block, same-height replacement,
//     or lower safe head), commits empty blocks and token updates atomically per bounded chunk,
//     and on reorg rewinds to the common ancestor and replays affected tokens from `minted_block`.
//  4. Backfills newly enrolled TLDs from `deploymentBlock` before advancing the global cursor.
//  5. Enforces BOTH `safe` and `latest` agreement on `(Active, holder, tokenId, recordVersion)`
//     so ending a choice never waits for the safe block.
//  6. Keeps every member's wish in `pirate_v5_selected_handles` with NO unique key on
//     `(namespace_id, label)` (never deleting a seller's choice; earliest valid chooser wins
//     when two accounts share a linked wallet).
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import {
  getAddress,
  parseEventLogs,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { formatShownName, parseNameLabel, parseTldLabel } from "./name-label.ts";
import {
  listSelectedHandlesForName,
  listSelectedHandlesForTld,
  listStoredTlds,
  type ActiveSelectedHandleRecord,
  type SelectedHandleRecord,
} from "./tld-store.ts";
import {
  requireNonzeroAddress,
  requireNonzeroBytes32,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
  V4RegistryError,
} from "./v4-codec.ts";
import {
  PinnedV4Reader,
  verifySharedSourceV4,
  type PinnedBlock,
  type SharedV4SourceOptions,
} from "./v4-source.ts";

export const V5_GRACE_PERIOD_SECONDS = 30n * 86400n;
export const DEFAULT_INDEXER_CHUNK_BLOCKS = 250n;
export const DEFAULT_INDEXER_RETAIN_BLOCKS = 256n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

const TRACKED_INDEXER_EVENTS = new Set<string>([
  "FreeNameClaimed",
  "NameRegistered",
  "NameGifted",
  "Transfer",
  "Renewed",
  "RecordsCleared",
  "TokenExported",
]);

export interface LiveTokenAgreementV5 {
  readonly active: boolean;
  readonly disagreement: boolean;
  readonly holder?: Address;
  readonly tokenId?: bigint;
  readonly generation?: bigint;
  readonly expiresAt?: bigint;
  readonly recordVersion?: bigint;
  readonly safeBlock: PinnedBlock;
  readonly latestBlock: PinnedBlock;
}

interface RawSingleBlockState {
  active: boolean;
  holder?: Address;
  tokenId?: bigint;
  generation?: bigint;
  expiresAt?: bigint;
  recordVersion?: bigint;
}

async function readSingleBlockTokenState(
  reader: PinnedV4Reader,
  registry: Address,
  abi: readonly unknown[],
  namespaceId: Hex,
  label: string,
  nowSec: bigint,
): Promise<RawSingleBlockState> {
  const [tokenId, generation, status] = (await reader.read(
    registry,
    abi as never,
    "currentToken",
    [namespaceId, label],
  )) as readonly [bigint, bigint, number];
  if (status !== 1 || generation === 0n) {
    return { active: false };
  }
  const expectedTokenId = sharedTokenIdFor(sharedNameKeyFor(namespaceId, label), generation);
  if (tokenId !== expectedTokenId) {
    throw new V4RegistryError("identity_mismatch", "V5 token identity differs");
  }
  const [holder, expiry, tokenNamespace, recordVersion] = (await Promise.all([
    reader.read(registry, abi as never, "effectiveOwner", [tokenId]),
    reader.read(registry, abi as never, "expiresAt", [tokenId]),
    reader.read(registry, abi as never, "namespaceOf", [tokenId]),
    reader.read(registry, abi as never, "recordVersion", [tokenId]),
  ])) as [Address, bigint, Hex, bigint];
  if (
    tokenNamespace.toLowerCase() !== namespaceId.toLowerCase() ||
    getAddress(holder) === ZERO_ADDRESS ||
    nowSec >= expiry
  ) {
    return { active: false };
  }
  return {
    active: true,
    holder: getAddress(holder),
    tokenId,
    generation,
    expiresAt: expiry,
    recordVersion,
  };
}

/** Verify on-chain active ownership and `recordVersion` at BOTH `safe` AND `latest` blocks.
 * A name is eligible for public profile/DNS publication ONLY when both blocks agree on
 * `(Active, holder, tokenId, generation, recordVersion)`. */
export async function observeLiveNameSafeAndLatestV5(
  sourceOptions: SharedV4SourceOptions,
  tld: string,
  label: string,
): Promise<LiveTokenAgreementV5> {
  const normalizedTld = parseTldLabel(tld);
  const normalizedLabel = label.trim().toLowerCase();
  if (!normalizedTld || !normalizedLabel) {
    throw new V4RegistryError("label_invalid", "invalid tld or label");
  }
  const namespaceId = sharedNamespaceIdFor(normalizedTld);
  const v = await verifySharedSourceV4({ ...sourceOptions, cacheVerifiedDeployment: true });
  const latest = await PinnedV4Reader.open(
    sourceOptions.rpcUrl,
    "latest",
    BigInt(v.source.chainId),
    sourceOptions.rpcRetry,
  );
  const safeNow = v.checkTime();
  const latestNow = latest.block.timestamp > safeNow ? latest.block.timestamp : safeNow;
  const [safeState, latestState] = await Promise.all([
    readSingleBlockTokenState(v.reader, v.source.registry, v.abi, namespaceId, normalizedLabel, safeNow),
    readSingleBlockTokenState(latest, v.source.registry, v.abi, namespaceId, normalizedLabel, latestNow),
  ]);
  await Promise.all([v.finish(), latest.verifyCanonical()]);

  if (!safeState.active || !latestState.active) {
    return {
      active: false,
      disagreement: safeState.active !== latestState.active,
      safeBlock: v.reader.block,
      latestBlock: latest.block,
    };
  }
  const agreed =
    safeState.tokenId === latestState.tokenId &&
    safeState.generation === latestState.generation &&
    safeState.holder === latestState.holder &&
    safeState.recordVersion === latestState.recordVersion;
  if (!agreed) {
    return {
      active: false,
      disagreement: true,
      safeBlock: v.reader.block,
      latestBlock: latest.block,
    };
  }
  return {
    active: true,
    disagreement: false,
    holder: safeState.holder,
    tokenId: safeState.tokenId,
    generation: safeState.generation,
    expiresAt: safeState.expiresAt! < latestState.expiresAt! ? safeState.expiresAt : latestState.expiresAt,
    recordVersion: safeState.recordVersion,
    safeBlock: v.reader.block,
    latestBlock: latest.block,
  };
}

/** Batch safe+latest verification for multiple labels in one TLD using one `safe` pin and one `latest` pin. */
export async function observeLiveLabelsSafeAndLatestBatchV5(
  sourceOptions: SharedV4SourceOptions,
  tld: string,
  labels: readonly string[],
): Promise<{
  safeBlock: PinnedBlock;
  latestBlock: PinnedBlock;
  byLabel: Map<string, LiveTokenAgreementV5>;
}> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) throw new V4RegistryError("label_invalid", "invalid tld");
  const namespaceId = sharedNamespaceIdFor(normalizedTld);
  const v = await verifySharedSourceV4({ ...sourceOptions, cacheVerifiedDeployment: true });
  const latest = await PinnedV4Reader.open(
    sourceOptions.rpcUrl,
    "latest",
    BigInt(v.source.chainId),
    sourceOptions.rpcRetry,
  );
  const safeNow = v.checkTime();
  const latestNow = latest.block.timestamp > safeNow ? latest.block.timestamp : safeNow;
  const uniqueLabels = Array.from(new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean)));
  const byLabel = new Map<string, LiveTokenAgreementV5>();

  for (const label of uniqueLabels) {
    const [safeState, latestState] = await Promise.all([
      readSingleBlockTokenState(v.reader, v.source.registry, v.abi, namespaceId, label, safeNow),
      readSingleBlockTokenState(latest, v.source.registry, v.abi, namespaceId, label, latestNow),
    ]);
    if (!safeState.active || !latestState.active) {
      byLabel.set(label, {
        active: false,
        disagreement: safeState.active !== latestState.active,
        safeBlock: v.reader.block,
        latestBlock: latest.block,
      });
      continue;
    }
    const agreed =
      safeState.tokenId === latestState.tokenId &&
      safeState.generation === latestState.generation &&
      safeState.holder === latestState.holder &&
      safeState.recordVersion === latestState.recordVersion;
    if (!agreed) {
      byLabel.set(label, {
        active: false,
        disagreement: true,
        safeBlock: v.reader.block,
        latestBlock: latest.block,
      });
      continue;
    }
    byLabel.set(label, {
      active: true,
      disagreement: false,
      holder: safeState.holder,
      tokenId: safeState.tokenId,
      generation: safeState.generation,
      expiresAt: safeState.expiresAt! < latestState.expiresAt! ? safeState.expiresAt : latestState.expiresAt,
      recordVersion: safeState.recordVersion,
      safeBlock: v.reader.block,
      latestBlock: latest.block,
    });
  }
  await Promise.all([v.finish(), latest.verifyCanonical()]);
  return { safeBlock: v.reader.block, latestBlock: latest.block, byLabel };
}

/** Pick the winning candidate from ordered `pirate_v5_selected_handles` rows (`chosen_at_ms ASC`).
 * Enforces live `(holder, tokenId, recordVersion)` match and optional live wallet-link verification. */
export async function resolveWinningSelectedHandleV5(
  candidates: readonly ActiveSelectedHandleRecord[],
  live: { active: boolean; holder?: Address; tokenId?: bigint; recordVersion?: bigint },
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>,
): Promise<ActiveSelectedHandleRecord | null> {
  if (!live.active || !live.holder || live.tokenId === undefined || live.recordVersion === undefined) {
    return null;
  }
  const liveHolder = getAddress(live.holder);
  const liveTokenId = live.tokenId.toString();
  const liveRecordVersion = live.recordVersion.toString();
  for (const candidate of candidates) {
    if (getAddress(candidate.chosenWallet) !== liveHolder) continue;
    if (candidate.tokenId !== liveTokenId) continue;
    if (candidate.expectedRecordVersion !== liveRecordVersion) continue;
    if (isWalletLinked && !(await isWalletLinked(candidate.subjectId, candidate.chosenWallet))) {
      continue;
    }
    return candidate;
  }
  return null;
}

interface IndexedBlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

interface IndexedTokenRow {
  namespace_id: string;
  token_id: string;
  tld: string;
  name_key: string;
  label: string;
  generation: string;
  owner: string;
  expires_at: number;
  record_version: string;
  exported: number;
  superseded: number;
  minted_kind: "free" | "paid" | "gift";
  minted_recipient: string;
  minted_payer: string;
  minted_block: number;
  minted_at_ms: number;
  last_transfer_from: string | null;
  last_transfer_to: string | null;
  last_transfer_block: number | null;
  last_transfer_log_index: number | null;
  last_transfer_at_ms: number | null;
  updated_block: number;
}

function toHexBlockNumber(n: bigint): Hex {
  return `0x${n.toString(16)}` as Hex;
}

async function fetchBlockHeaderByNumber(
  client: PublicClient,
  blockNumber: bigint,
): Promise<IndexedBlockHeader | null> {
  const raw = (await client.request({
    method: "eth_getBlockByNumber",
    params: [toHexBlockNumber(blockNumber), false],
  } as never)) as { number: Hex; hash: Hex; parentHash: Hex; timestamp: Hex } | null;
  if (!raw || !raw.hash || !raw.parentHash) return null;
  return {
    number: BigInt(raw.number),
    hash: raw.hash.toLowerCase() as Hex,
    parentHash: raw.parentHash.toLowerCase() as Hex,
    timestamp: BigInt(raw.timestamp),
  };
}

interface DecodedTrackedLog {
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: bigint;
  blockHash: Hex;
  transactionIndex: number;
  logIndex: number;
}

function decodeAndSortChunkLogs(
  abi: readonly unknown[],
  rawLogs: readonly Log[],
  fromBlock: bigint,
  toBlock: bigint,
  headersByBlock: ReadonlyMap<bigint, IndexedBlockHeader>,
): DecodedTrackedLog[] {
  const verifiedRaw: Log[] = [];
  for (const log of rawLogs) {
    if (log.removed) {
      throw new V4RegistryError("reorg_detected", "encountered removed log during chunk sync");
    }
    if (log.blockNumber === null || log.blockHash === null || log.transactionIndex === null || log.logIndex === null) {
      throw new V4RegistryError("rpc_error", "pending or incomplete log returned for safe chunk");
    }
    if (log.blockNumber < fromBlock || log.blockNumber > toBlock) {
      throw new V4RegistryError("rpc_error", "log blockNumber outside requested chunk bounds");
    }
    const header = headersByBlock.get(log.blockNumber);
    if (!header || header.hash.toLowerCase() !== log.blockHash.toLowerCase()) {
      throw new V4RegistryError("reorg_detected", `log blockHash mismatch at block ${log.blockNumber}`);
    }
    verifiedRaw.push(log);
  }
  const parsed = parseEventLogs({
    abi: abi as never,
    logs: verifiedRaw,
    strict: false,
  }) as unknown as Array<{
    eventName?: string;
    args?: Record<string, unknown>;
    blockNumber: bigint;
    blockHash: Hex;
    transactionIndex: number;
    logIndex: number;
  }>;
  const tracked: DecodedTrackedLog[] = [];
  for (const entry of parsed) {
    if (!entry.eventName || !TRACKED_INDEXER_EVENTS.has(entry.eventName) || !entry.args) continue;
    tracked.push({
      eventName: entry.eventName,
      args: entry.args,
      blockNumber: entry.blockNumber,
      blockHash: entry.blockHash.toLowerCase() as Hex,
      transactionIndex: Number(entry.transactionIndex),
      logIndex: Number(entry.logIndex),
    });
  }
  tracked.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
    if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex - b.transactionIndex;
    return a.logIndex - b.logIndex;
  });
  return tracked;
}

/** Apply decoded logs grouped by transaction in two passes per tx:
 *  Pass 1: capture mint/registration/gift provenance (handling FreeNameClaimed emitted after _safeMint
 *          and NameGifted emitted after NameRegistered).
 *  Pass 2: apply Transfer, RecordsCleared, Renewed, TokenExported in strict logIndex order (including
 *          same-tx forwarding from an ERC-721 receiver hook!). */
function applyLogsToWorkingTokens(
  logs: readonly DecodedTrackedLog[],
  headersByBlock: ReadonlyMap<bigint, IndexedBlockHeader>,
  targetNamespaces: ReadonlyMap<string, string>, // lowercase namespaceId -> tld
  tokensById: Map<string, IndexedTokenRow>,
  dirtyTokenIds: Set<string>,
  restrictTokenIds?: ReadonlySet<string>,
): void {
  // Group contiguous logs by (blockNumber, transactionIndex).
  let i = 0;
  while (i < logs.length) {
    const first = logs[i]!;
    let j = i + 1;
    while (
      j < logs.length &&
      logs[j]!.blockNumber === first.blockNumber &&
      logs[j]!.transactionIndex === first.transactionIndex
    ) {
      j += 1;
    }
    const txLogs = logs.slice(i, j);
    i = j;

    const header = headersByBlock.get(first.blockNumber);
    if (!header) {
      throw new V4RegistryError("reorg_detected", `missing header for block ${first.blockNumber}`);
    }
    const blockNum = Number(first.blockNumber);
    const blockTimeMs = Number(header.timestamp) * 1000;

    // Pass 1: creation provenance (`FreeNameClaimed`, `NameRegistered`, `NameGifted`).
    for (const log of txLogs) {
      if (log.eventName === "FreeNameClaimed") {
        const ns = String(log.args.namespaceId ?? "").toLowerCase();
        const tld = targetNamespaces.get(ns);
        if (!tld) continue;
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const nameKey = String(log.args.nameKey ?? "").toLowerCase();
        const label = String(log.args.label ?? "").toLowerCase();
        const generation = BigInt(log.args.generation as bigint | string | number).toString();
        const recipient = String(log.args.recipient ?? ZERO_ADDRESS).toLowerCase();
        const expiry = Number(BigInt(log.args.expiry as bigint | string | number));
        // Mark any prior generation of this (namespaceId, nameKey) superseded.
        for (const existing of tokensById.values()) {
          if (
            existing.namespace_id === ns &&
            existing.name_key === nameKey &&
            existing.token_id !== tokenId &&
            existing.superseded === 0
          ) {
            existing.superseded = 1;
            existing.updated_block = blockNum;
            dirtyTokenIds.add(existing.token_id);
          }
        }
        tokensById.set(tokenId, {
          namespace_id: ns,
          token_id: tokenId,
          tld,
          name_key: nameKey,
          label,
          generation,
          owner: recipient,
          expires_at: expiry,
          record_version: "0",
          exported: 0,
          superseded: 0,
          minted_kind: "free",
          minted_recipient: recipient,
          minted_payer: recipient,
          minted_block: blockNum,
          minted_at_ms: blockTimeMs,
          last_transfer_from: null,
          last_transfer_to: null,
          last_transfer_block: null,
          last_transfer_log_index: null,
          last_transfer_at_ms: null,
          updated_block: blockNum,
        });
        dirtyTokenIds.add(tokenId);
      } else if (log.eventName === "NameRegistered") {
        const ns = String(log.args.namespaceId ?? "").toLowerCase();
        const tld = targetNamespaces.get(ns);
        if (!tld) continue;
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const nameKey = String(log.args.nameKey ?? "").toLowerCase();
        const label = String(log.args.label ?? "").toLowerCase();
        const generation = BigInt(log.args.generation as bigint | string | number).toString();
        const recipient = String(log.args.recipient ?? ZERO_ADDRESS).toLowerCase();
        const payer = String(log.args.payer ?? recipient).toLowerCase();
        const expiry = Number(BigInt(log.args.expiry as bigint | string | number));
        for (const existing of tokensById.values()) {
          if (
            existing.namespace_id === ns &&
            existing.name_key === nameKey &&
            existing.token_id !== tokenId &&
            existing.superseded === 0
          ) {
            existing.superseded = 1;
            existing.updated_block = blockNum;
            dirtyTokenIds.add(existing.token_id);
          }
        }
        tokensById.set(tokenId, {
          namespace_id: ns,
          token_id: tokenId,
          tld,
          name_key: nameKey,
          label,
          generation,
          owner: recipient,
          expires_at: expiry,
          record_version: "0",
          exported: 0,
          superseded: 0,
          minted_kind: "paid",
          minted_recipient: recipient,
          minted_payer: payer,
          minted_block: blockNum,
          minted_at_ms: blockTimeMs,
          last_transfer_from: null,
          last_transfer_to: null,
          last_transfer_block: null,
          last_transfer_log_index: null,
          last_transfer_at_ms: null,
          updated_block: blockNum,
        });
        dirtyTokenIds.add(tokenId);
      } else if (log.eventName === "NameGifted") {
        const ns = String(log.args.namespaceId ?? "").toLowerCase();
        if (!targetNamespaces.has(ns)) continue;
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const operator = String(log.args.operator ?? ZERO_ADDRESS).toLowerCase();
        const existing = tokensById.get(tokenId);
        if (existing) {
          existing.minted_kind = "gift";
          existing.minted_payer = operator;
          existing.updated_block = blockNum;
          dirtyTokenIds.add(tokenId);
        }
      }
    }

    // Pass 2: ordered state mutations (`Transfer`, `RecordsCleared`, `Renewed`, `TokenExported`).
    for (const log of txLogs) {
      if (log.eventName === "RecordsCleared") {
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const tok = tokensById.get(tokenId);
        if (!tok) continue;
        tok.record_version = BigInt(log.args.recordVersion as bigint | string | number).toString();
        tok.updated_block = blockNum;
        dirtyTokenIds.add(tokenId);
      } else if (log.eventName === "Transfer") {
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const tok = tokensById.get(tokenId);
        if (!tok) continue;
        const from = String(log.args.from ?? ZERO_ADDRESS).toLowerCase();
        const to = String(log.args.to ?? ZERO_ADDRESS).toLowerCase();
        if (from === ZERO_ADDRESS) {
          // Initial mint transfer; provenance already captured in Pass 1.
          tok.owner = to;
          tok.updated_block = blockNum;
          dirtyTokenIds.add(tokenId);
        } else if (to === ZERO_ADDRESS) {
          // Burn (superseded generation or export).
          tok.owner = ZERO_ADDRESS;
          if (tok.exported === 0) tok.superseded = 1;
          tok.updated_block = blockNum;
          dirtyTokenIds.add(tokenId);
        } else {
          tok.owner = to;
          tok.updated_block = blockNum;
          if (from !== to) {
            tok.last_transfer_from = from;
            tok.last_transfer_to = to;
            tok.last_transfer_block = blockNum;
            tok.last_transfer_log_index = log.logIndex;
            tok.last_transfer_at_ms = blockTimeMs;
          }
          dirtyTokenIds.add(tokenId);
        }
      } else if (log.eventName === "Renewed") {
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const tok = tokensById.get(tokenId);
        if (!tok) continue;
        tok.expires_at = Number(BigInt(log.args.expiry as bigint | string | number));
        tok.updated_block = blockNum;
        dirtyTokenIds.add(tokenId);
      } else if (log.eventName === "TokenExported") {
        const tokenId = BigInt(log.args.tokenId as bigint | string | number).toString();
        if (restrictTokenIds && !restrictTokenIds.has(tokenId)) continue;
        const tok = tokensById.get(tokenId);
        if (!tok) continue;
        tok.exported = 1;
        tok.owner = ZERO_ADDRESS;
        tok.record_version = BigInt(log.args.recordVersion as bigint | string | number).toString();
        tok.updated_block = blockNum;
        dirtyTokenIds.add(tokenId);
      }
    }
  }
}

function buildTokenUpsertStatement(db: D1Database, tok: IndexedTokenRow): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO pirate_v5_tokens(
         namespace_id, token_id, tld, name_key, label, generation, owner, expires_at,
         record_version, exported, superseded, minted_kind, minted_recipient, minted_payer,
         minted_block, minted_at_ms, last_transfer_from, last_transfer_to, last_transfer_block,
         last_transfer_log_index, last_transfer_at_ms, updated_block
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(token_id) DO UPDATE SET
         owner = excluded.owner,
         expires_at = excluded.expires_at,
         record_version = excluded.record_version,
         exported = excluded.exported,
         superseded = excluded.superseded,
         minted_kind = excluded.minted_kind,
         minted_recipient = excluded.minted_recipient,
         minted_payer = excluded.minted_payer,
         minted_block = excluded.minted_block,
         minted_at_ms = excluded.minted_at_ms,
         last_transfer_from = excluded.last_transfer_from,
         last_transfer_to = excluded.last_transfer_to,
         last_transfer_block = excluded.last_transfer_block,
         last_transfer_log_index = excluded.last_transfer_log_index,
         last_transfer_at_ms = excluded.last_transfer_at_ms,
         updated_block = excluded.updated_block`,
    )
    .bind(
      tok.namespace_id,
      tok.token_id,
      tok.tld,
      tok.name_key,
      tok.label,
      tok.generation,
      tok.owner,
      tok.expires_at,
      tok.record_version,
      tok.exported,
      tok.superseded,
      tok.minted_kind,
      tok.minted_recipient,
      tok.minted_payer,
      tok.minted_block,
      tok.minted_at_ms,
      tok.last_transfer_from,
      tok.last_transfer_to,
      tok.last_transfer_block,
      tok.last_transfer_log_index,
      tok.last_transfer_at_ms,
      tok.updated_block,
    );
}

async function loadExistingTokensMap(
  db: D1Database,
  namespaceIds?: readonly string[],
): Promise<Map<string, IndexedTokenRow>> {
  let rows: IndexedTokenRow[];
  if (namespaceIds && namespaceIds.length > 0) {
    const placeholders = namespaceIds.map(() => "?").join(",");
    rows = (
      await db
        .prepare(`SELECT * FROM pirate_v5_tokens WHERE namespace_id IN (${placeholders})`)
        .bind(...namespaceIds)
        .all<IndexedTokenRow>()
    ).results;
  } else {
    rows = (await db.prepare("SELECT * FROM pirate_v5_tokens").all<IndexedTokenRow>()).results;
  }
  const map = new Map<string, IndexedTokenRow>();
  for (const r of rows) {
    map.set(String(r.token_id), {
      ...r,
      token_id: String(r.token_id),
      generation: String(r.generation),
      expires_at: Number(r.expires_at),
      record_version: String(r.record_version),
      exported: Number(r.exported),
      superseded: Number(r.superseded),
      minted_block: Number(r.minted_block),
      minted_at_ms: Number(r.minted_at_ms),
      last_transfer_block: r.last_transfer_block !== null ? Number(r.last_transfer_block) : null,
      last_transfer_log_index: r.last_transfer_log_index !== null ? Number(r.last_transfer_log_index) : null,
      last_transfer_at_ms: r.last_transfer_at_ms !== null ? Number(r.last_transfer_at_ms) : null,
      updated_block: Number(r.updated_block),
    });
  }
  return map;
}

async function fetchChunkHeaders(
  client: PublicClient,
  fromBlock: bigint,
  toBlock: bigint,
  retainWindow: bigint,
  rawLogs: readonly Log[],
  expectedParentHashOfFrom: Hex | null,
): Promise<Map<bigint, IndexedBlockHeader>> {
  const headers = new Map<bigint, IndexedBlockHeader>();
  const span = toBlock - fromBlock + 1n;
  const blocksToFetch = new Set<bigint>();
  if (span <= retainWindow) {
    for (let b = fromBlock; b <= toBlock; b += 1n) blocksToFetch.add(b);
  } else {
    blocksToFetch.add(fromBlock);
    blocksToFetch.add(toBlock);
    const tailStart = toBlock - retainWindow + 1n;
    for (let b = tailStart; b <= toBlock; b += 1n) blocksToFetch.add(b);
    for (const log of rawLogs) {
      if (log.blockNumber !== null) blocksToFetch.add(log.blockNumber);
    }
  }
  const sortedBlocks = Array.from(blocksToFetch).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const b of sortedBlocks) {
    const hdr = await fetchBlockHeaderByNumber(client, b);
    if (!hdr || hdr.number !== b) {
      throw new V4RegistryError("reorg_detected", `unable to fetch canonical header for block ${b}`);
    }
    headers.set(b, hdr);
  }
  if (expectedParentHashOfFrom !== null) {
    const firstHdr = headers.get(fromBlock);
    if (!firstHdr || firstHdr.parentHash.toLowerCase() !== expectedParentHashOfFrom.toLowerCase()) {
      throw new V4RegistryError("reorg_detected", `parentHash mismatch at block ${fromBlock}`);
    }
  }
  for (let idx = 1; idx < sortedBlocks.length; idx++) {
    const prevNum = sortedBlocks[idx - 1]!;
    const curNum = sortedBlocks[idx]!;
    if (curNum === prevNum + 1n) {
      const prevHdr = headers.get(prevNum)!;
      const curHdr = headers.get(curNum)!;
      if (curHdr.parentHash.toLowerCase() !== prevHdr.hash.toLowerCase()) {
        throw new V4RegistryError("reorg_detected", `parentHash break between blocks ${prevNum} and ${curNum}`);
      }
    }
  }
  return headers;
}

export interface SyncHoldingsIndexOptions {
  db: D1Database;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  chunkBlocks?: bigint;
  retainBlockWindow?: bigint;
  nowMs?: () => number;
}

export interface SyncHoldingsIndexResult {
  readonly schema: "pirate.v5-holdings-sync/1";
  readonly safeBlockNumber: bigint;
  readonly safeBlockHash: Hex;
  readonly safeBlockTimestamp: bigint;
  readonly reorged: boolean;
  readonly rewoundToBlock: bigint | null;
  readonly backfilledTlds: string[];
  readonly chunksProcessed: number;
  readonly tokensUpdated: number;
}

/** Catch up the local holdings index to the canonical `safe` block in bounded chunks.
 * Handles outages, empty blocks, same-height / lower-head reorgs (with log replay of
 * affected older tokens from `minted_block`), and full backfill of newly enrolled TLDs. */
export async function syncHoldingsIndexV5(
  options: SyncHoldingsIndexOptions,
): Promise<SyncHoldingsIndexResult> {
  requireNonzeroBytes32(options.communityId, "invalid_community_id");
  const chunkBlocks = options.chunkBlocks ?? DEFAULT_INDEXER_CHUNK_BLOCKS;
  const retainWindow = options.retainBlockWindow ?? DEFAULT_INDEXER_RETAIN_BLOCKS;
  if (chunkBlocks < 1n) throw new V4RegistryError("source_invalid", "chunkBlocks must be >= 1");
  if (retainWindow < 1n) throw new V4RegistryError("source_invalid", "retainBlockWindow must be >= 1");
  const nowMs = options.nowMs ?? Date.now;

  const v = await verifySharedSourceV4({ ...options.sourceOptions, cacheVerifiedDeployment: true });
  const client = v.reader.client;
  const safeBlock = v.reader.block;
  const communityIdLower = options.communityId.toLowerCase() as Hex;
  const chainId = v.source.chainId;
  const registryLower = v.source.registry.toLowerCase() as Address;
  const deploymentBlock = BigInt(v.source.deployment.blockNumber);
  const deploymentBlockStr = deploymentBlock.toString();

  // 1. Enforce strict DB scope binding to one (communityId, chainId, registry, deploymentBlock).
  const existingScopes = (
    await options.db
      .prepare(
        "SELECT DISTINCT community_id, chain_id, registry, deployment_block FROM pirate_v5_indexed_blocks LIMIT 2",
      )
      .all<{ community_id: string; chain_id: number; registry: string; deployment_block: string }>()
  ).results;
  for (const sc of existingScopes) {
    if (
      sc.community_id.toLowerCase() !== communityIdLower ||
      Number(sc.chain_id) !== chainId ||
      sc.registry.toLowerCase() !== registryLower ||
      String(sc.deployment_block) !== deploymentBlockStr
    ) {
      throw new V4RegistryError(
        "indexer_scope_mismatch",
        `claims DB is already bound to (${sc.community_id}, chain ${sc.chain_id}, ${sc.registry}, deploy ${sc.deployment_block})`,
      );
    }
  }

  // 2. Verify saved block window against live canonical headers (even when no new block arrived,
  //    on same-height hash replacement, or when safe head dropped lower after a reorg).
  const savedBlocks = (
    await options.db
      .prepare(
        `SELECT block_number, block_hash, parent_hash, block_timestamp
         FROM pirate_v5_indexed_blocks
         WHERE community_id=? AND chain_id=? AND registry=?
         ORDER BY block_number DESC`,
      )
      .bind(communityIdLower, chainId, registryLower)
      .all<{ block_number: number; block_hash: string; parent_hash: string; block_timestamp: number }>()
  ).results;

  let cursorBlock = deploymentBlock - 1n;
  let cursorHash: Hex | null = null;
  let reorged = false;
  let rewoundToBlock: bigint | null = null;
  let chunksProcessed = 0;
  let tokensUpdated = 0;

  if (savedBlocks.length > 0) {
    const savedTip = savedBlocks[0]!;
    const savedTipNum = BigInt(savedTip.block_number);
    let tipMatches = false;
    if (savedTipNum === safeBlock.number) {
      tipMatches = savedTip.block_hash.toLowerCase() === safeBlock.hash.toLowerCase();
    } else if (savedTipNum < safeBlock.number) {
      const liveTip = await fetchBlockHeaderByNumber(client, savedTipNum);
      tipMatches = liveTip !== null && liveTip.hash.toLowerCase() === savedTip.block_hash.toLowerCase();
    }
    if (tipMatches) {
      cursorBlock = savedTipNum;
      cursorHash = savedTip.block_hash.toLowerCase() as Hex;
    } else {
      reorged = true;
      // Walk backward through retained window to locate the highest matching ancestor <= safeBlock.number.
      let ancestor: { block_number: number; block_hash: string } | null = null;
      for (const row of savedBlocks) {
        const bNum = BigInt(row.block_number);
        if (bNum > safeBlock.number) continue;
        const liveHdr =
          bNum === safeBlock.number
            ? { hash: safeBlock.hash.toLowerCase() as Hex }
            : await fetchBlockHeaderByNumber(client, bNum);
        if (liveHdr && liveHdr.hash.toLowerCase() === row.block_hash.toLowerCase()) {
          ancestor = row;
          break;
        }
      }

      if (!ancestor) {
        // Reorg deeper than retained window: full clean rebuild from deploymentBlock.
        await v.finish();
        await options.db.batch([
          options.db
            .prepare("DELETE FROM pirate_v5_indexed_blocks WHERE community_id=? AND chain_id=? AND registry=?")
            .bind(communityIdLower, chainId, registryLower),
          options.db.prepare("DELETE FROM pirate_v5_tokens"),
          options.db.prepare("UPDATE pirate_v4_tlds SET backfilled_block = NULL"),
        ]);
        cursorBlock = deploymentBlock - 1n;
        cursorHash = null;
        rewoundToBlock = null;
      } else {
        const ancestorNum = BigInt(ancestor.block_number);
        const ancestorHash = ancestor.block_hash.toLowerCase() as Hex;
        rewoundToBlock = ancestorNum;

        // Correction #2: replay contract logs from `minted_block` up to `ancestorNum` for any
        // older token (minted <= ancestorNum) whose state changed after `ancestorNum`.
        const affectedOlder = (
          await options.db
            .prepare(
              "SELECT token_id, namespace_id, tld, minted_block FROM pirate_v5_tokens WHERE minted_block <= ? AND updated_block > ?",
            )
            .bind(Number(ancestorNum), Number(ancestorNum))
            .all<{ token_id: string; namespace_id: string; tld: string; minted_block: number }>()
        ).results;

        const restoredTokens = new Map<string, IndexedTokenRow>();
        const restoredDirty = new Set<string>();
        if (affectedOlder.length > 0) {
          const restrictIds = new Set<string>(affectedOlder.map((r) => String(r.token_id)));
          const replayNamespaces = new Map<string, string>();
          let minMintedBlock = ancestorNum;
          for (const r of affectedOlder) {
            replayNamespaces.set(r.namespace_id.toLowerCase(), r.tld.toLowerCase());
            const mb = BigInt(r.minted_block);
            if (mb < minMintedBlock) minMintedBlock = mb;
          }
          for (let fromB = minMintedBlock; fromB <= ancestorNum; fromB += chunkBlocks) {
            const toB = fromB + chunkBlocks - 1n <= ancestorNum ? fromB + chunkBlocks - 1n : ancestorNum;
            const rawLogs = await client.getLogs({
              address: v.source.registry,
              fromBlock: fromB,
              toBlock: toB,
            });
            const hdrs = await fetchChunkHeaders(client, fromB, toB, retainWindow, rawLogs, null);
            const decoded = decodeAndSortChunkLogs(v.abi, rawLogs, fromB, toB, hdrs);
            applyLogsToWorkingTokens(decoded, hdrs, replayNamespaces, restoredTokens, restoredDirty, restrictIds);
          }
        }

        // Confirm ancestor and safeBlock are still canonical before committing the rewind.
        const verifyAncestor = await fetchBlockHeaderByNumber(client, ancestorNum);
        if (!verifyAncestor || verifyAncestor.hash.toLowerCase() !== ancestorHash) {
          throw new V4RegistryError("reorg_detected", "ancestor moved during reorg rewind");
        }
        await v.finish();

        const rewindBatch: D1PreparedStatement[] = [
          options.db
            .prepare(
              "DELETE FROM pirate_v5_indexed_blocks WHERE community_id=? AND chain_id=? AND registry=? AND block_number > ?",
            )
            .bind(communityIdLower, chainId, registryLower, Number(ancestorNum)),
          options.db
            .prepare("DELETE FROM pirate_v5_tokens WHERE minted_block > ?")
            .bind(Number(ancestorNum)),
          options.db
            .prepare(
              "UPDATE pirate_v4_tlds SET backfilled_block = ? WHERE backfilled_block IS NOT NULL AND CAST(backfilled_block AS INTEGER) > ?",
            )
            .bind(ancestorNum.toString(), Number(ancestorNum)),
        ];
        for (const tid of restoredDirty) {
          const tok = restoredTokens.get(tid);
          if (tok) rewindBatch.push(buildTokenUpsertStatement(options.db, tok));
        }
        // Delete any affected older token that no longer exists on the canonical history at ancestorNum.
        for (const r of affectedOlder) {
          if (!restoredTokens.has(String(r.token_id))) {
            rewindBatch.push(
              options.db.prepare("DELETE FROM pirate_v5_tokens WHERE token_id = ?").bind(String(r.token_id)),
            );
          }
        }
        await options.db.batch(rewindBatch);
        tokensUpdated += restoredDirty.size;
        cursorBlock = ancestorNum;
        cursorHash = ancestorHash;
      }
    }
  }

  // 3. Read active (non-retired) enrolled community TLDs.
  const activeTlds = await listStoredTlds(options.db, { includeRetired: false });
  const activeNamespaceToTld = new Map<string, string>();
  for (const t of activeTlds) {
    activeNamespaceToTld.set(t.namespaceId.toLowerCase(), t.tld);
  }

  // 4. Backfill any newly enrolled TLD from `deploymentBlock` to `cursorBlock` BEFORE advancing global cursor!
  const backfilledTlds: string[] = [];
  if (cursorBlock >= deploymentBlock && activeTlds.length > 0) {
    const needsBackfill = activeTlds.filter(
      (t) => t.backfilledBlock === null || t.backfilledBlock < cursorBlock,
    );
    if (needsBackfill.length > 0) {
      for (const tldRow of needsBackfill) {
        const nsLower = tldRow.namespaceId.toLowerCase();
        const startBlock =
          tldRow.backfilledBlock !== null && tldRow.backfilledBlock >= deploymentBlock
            ? tldRow.backfilledBlock + 1n
            : deploymentBlock;
        const workingTokens = await loadExistingTokensMap(options.db, [nsLower]);
        const targetNs = new Map<string, string>([[nsLower, tldRow.tld]]);
        for (let fromB = startBlock; fromB <= cursorBlock; fromB += chunkBlocks) {
          const toB = fromB + chunkBlocks - 1n <= cursorBlock ? fromB + chunkBlocks - 1n : cursorBlock;
          const rawLogs = await client.getLogs({
            address: v.source.registry,
            fromBlock: fromB,
            toBlock: toB,
          });
          const hdrs = await fetchChunkHeaders(client, fromB, toB, retainWindow, rawLogs, null);
          const decoded = decodeAndSortChunkLogs(v.abi, rawLogs, fromB, toB, hdrs);
          const dirty = new Set<string>();
          applyLogsToWorkingTokens(decoded, hdrs, targetNs, workingTokens, dirty);
          await v.finish();
          const stmts: D1PreparedStatement[] = [];
          for (const tid of dirty) {
            stmts.push(buildTokenUpsertStatement(options.db, workingTokens.get(tid)!));
          }
          stmts.push(
            options.db
              .prepare("UPDATE pirate_v4_tlds SET backfilled_block = ?, updated_at_ms = ? WHERE tld = ?")
              .bind(toB.toString(), nowMs(), tldRow.tld),
          );
          await options.db.batch(stmts);
          tokensUpdated += dirty.size;
          chunksProcessed += 1;
        }
        backfilledTlds.push(tldRow.tld);
      }
    }
  }

  // 5. Catch up global canonical cursor from `max(deploymentBlock, cursorBlock + 1n)` to `safeBlock.number`
  //    in bounded chunks, including empty blocks, committing headers + tokens + backfill cursor atomically!
  const startCatchup = cursorBlock < deploymentBlock ? deploymentBlock : cursorBlock + 1n;
  if (startCatchup <= safeBlock.number) {
    const workingTokens = await loadExistingTokensMap(
      options.db,
      activeTlds.length > 0 ? Array.from(activeNamespaceToTld.keys()) : undefined,
    );
    for (let fromB = startCatchup; fromB <= safeBlock.number; fromB += chunkBlocks) {
      const toB = fromB + chunkBlocks - 1n <= safeBlock.number ? fromB + chunkBlocks - 1n : safeBlock.number;
      const rawLogs = await client.getLogs({
        address: v.source.registry,
        fromBlock: fromB,
        toBlock: toB,
      });
      const hdrs = await fetchChunkHeaders(client, fromB, toB, retainWindow, rawLogs, cursorHash);
      const decoded = decodeAndSortChunkLogs(v.abi, rawLogs, fromB, toB, hdrs);
      const dirty = new Set<string>();
      if (activeNamespaceToTld.size > 0) {
        applyLogsToWorkingTokens(decoded, hdrs, activeNamespaceToTld, workingTokens, dirty);
      }

      // Confirm safeBlock remained canonical before committing the chunk.
      await v.finish();

      const commitTimeMs = nowMs();
      const batch: D1PreparedStatement[] = [];
      for (const tid of dirty) {
        batch.push(buildTokenUpsertStatement(options.db, workingTokens.get(tid)!));
      }
      const sortedHeaderBlocks = Array.from(hdrs.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const bNum of sortedHeaderBlocks) {
        const hdr = hdrs.get(bNum)!;
        batch.push(
          options.db
            .prepare(
              `INSERT OR REPLACE INTO pirate_v5_indexed_blocks(
                 community_id, chain_id, registry, deployment_block, block_number,
                 block_hash, parent_hash, block_timestamp, indexed_at_ms
               ) VALUES(?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              communityIdLower,
              chainId,
              registryLower,
              deploymentBlockStr,
              Number(hdr.number),
              hdr.hash.toLowerCase(),
              hdr.parentHash.toLowerCase(),
              Number(hdr.timestamp),
              commitTimeMs,
            ),
        );
      }
      const pruneBefore = toB >= retainWindow ? toB - retainWindow + 1n : 0n;
      if (pruneBefore > 0n) {
        batch.push(
          options.db
            .prepare(
              "DELETE FROM pirate_v5_indexed_blocks WHERE community_id=? AND chain_id=? AND registry=? AND block_number < ?",
            )
            .bind(communityIdLower, chainId, registryLower, Number(pruneBefore)),
        );
      }
      batch.push(
        options.db
          .prepare("UPDATE pirate_v4_tlds SET backfilled_block = ? WHERE retired = 0")
          .bind(toB.toString()),
      );
      await options.db.batch(batch);

      const endHdr = hdrs.get(toB)!;
      cursorBlock = toB;
      cursorHash = endHdr.hash.toLowerCase() as Hex;
      tokensUpdated += dirty.size;
      chunksProcessed += 1;
    }
  } else {
    await v.finish();
  }

  return {
    schema: "pirate.v5-holdings-sync/1",
    safeBlockNumber: safeBlock.number,
    safeBlockHash: safeBlock.hash,
    safeBlockTimestamp: safeBlock.timestamp,
    reorged,
    rewoundToBlock,
    backfilledTlds,
    chunksProcessed,
    tokensUpdated,
  };
}

// ---------------------------------------------------------------------------
// Member holdings, received names, and explicit primary-handle selection API
// ---------------------------------------------------------------------------

export interface MemberHoldingItemV5 {
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly generation: string;
  readonly owner: Address;
  readonly recordVersion: string;
  readonly status: "active" | "grace";
  readonly expiresAt: string;
  readonly graceEndsAt: string;
  readonly renewable: true;
  readonly selectable: boolean;
  readonly mintedKind: "free" | "paid" | "gift";
  readonly isChosen: boolean;
}

export interface MemberPrimarySelectionViewV5 {
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly generation: string;
  readonly expectedRecordVersion: string;
  readonly chosenWallet: Address;
  readonly selectionRevision: number;
  readonly chosenAtMs: number;
}

export interface MemberHoldingsViewV5 {
  readonly schema: "pirate.v5-member-holdings/1";
  readonly wallets: Address[];
  readonly selectionRevision: number;
  readonly primary: MemberPrimarySelectionViewV5 | null;
  readonly holdings: MemberHoldingItemV5[];
}

export interface MemberReceivedItemV5 {
  readonly periodId: string;
  readonly message: "You received a name";
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly owner: Address;
  readonly status: "active" | "grace";
  readonly receivedKind: "transfer" | "gift" | "paid_for_you";
  readonly from: Address;
  readonly blockNumber: string;
  readonly receivedAtMs: number;
  readonly isChosen: boolean;
}

export interface MemberReceivedViewV5 {
  readonly schema: "pirate.v5-member-received/1";
  readonly wallets: Address[];
  readonly items: MemberReceivedItemV5[];
}

function normalizeServerWallets(recipient: Address, wallets?: readonly Address[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const raw of [recipient, ...(wallets ?? [])]) {
    const addr = requireNonzeroAddress(raw, "invalid_wallet");
    const lower = addr.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(addr);
    }
  }
  return out;
}

async function readSubjectSelectionRow(
  db: D1Database,
  communityId: Hex,
  subjectId: string,
): Promise<SelectedHandleRecord | null> {
  const row = await db
    .prepare(
      `SELECT community_id, subject_id, author_id, status, tld, namespace_id, label, token_id,
              generation, expected_record_version, chosen_wallet, selection_revision, chosen_at_ms,
              updated_at_ms, source_request_id
       FROM pirate_v5_selected_handles
       WHERE community_id = ? AND subject_id = ?`,
    )
    .bind(communityId.toLowerCase(), subjectId)
    .first<{
      community_id: string;
      subject_id: string;
      author_id: string | null;
      status: string;
      tld: string | null;
      namespace_id: string | null;
      label: string | null;
      token_id: string | null;
      generation: string | null;
      expected_record_version: string | null;
      chosen_wallet: string | null;
      selection_revision: number;
      chosen_at_ms: number;
      updated_at_ms: number;
      source_request_id: string | null;
    }>();
  if (!row) return null;
  return {
    communityId: row.community_id.toLowerCase() as Hex,
    subjectId: String(row.subject_id),
    authorId: row.author_id ? (row.author_id.toLowerCase() as Hex) : null,
    status: row.status === "selected" ? "selected" : "cleared",
    tld: row.tld ? row.tld.toLowerCase() : null,
    namespaceId: row.namespace_id ? (row.namespace_id.toLowerCase() as Hex) : null,
    label: row.label ? row.label.toLowerCase() : null,
    tokenId: row.token_id !== null ? String(row.token_id) : null,
    generation: row.generation !== null ? String(row.generation) : null,
    expectedRecordVersion: row.expected_record_version !== null ? String(row.expected_record_version) : null,
    chosenWallet: row.chosen_wallet ? getAddress(row.chosen_wallet) : null,
    selectionRevision: Number(row.selection_revision),
    chosenAtMs: Number(row.chosen_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    sourceRequestId: row.source_request_id ? (row.source_request_id.toLowerCase() as Hex) : null,
  };
}

/** If a member's chosen wallet is no longer in their server-proven linked wallets (e.g. after unlink),
 * atomically clear their selection so unlinking ends publication permanently even if later re-linked. */
export async function reconcileMemberUnlinkedWalletsV5(
  db: D1Database,
  input: {
    communityId: Hex;
    subjectId: string;
    linkedWallets: readonly Address[];
    nowMs?: number;
  },
): Promise<boolean> {
  const existing = await readSubjectSelectionRow(db, input.communityId, input.subjectId);
  if (!existing || existing.status !== "selected" || !existing.chosenWallet) return false;
  const linkedLower = new Set(input.linkedWallets.map((w) => w.toLowerCase()));
  if (linkedLower.has(existing.chosenWallet.toLowerCase())) return false;
  const now = input.nowMs ?? Date.now();
  const res = await db
    .prepare(
      `UPDATE pirate_v5_selected_handles
       SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL,
           generation=NULL, expected_record_version=NULL, chosen_wallet=NULL,
           selection_revision = selection_revision + 1, updated_at_ms = ?
       WHERE community_id = ? AND subject_id = ? AND selection_revision = ?`,
    )
    .bind(now, input.communityId.toLowerCase(), input.subjectId, existing.selectionRevision)
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

function classifyIndexedTokenStatus(tok: IndexedTokenRow, nowSec: bigint): "active" | "grace" | "released" {
  if (tok.exported === 1 || tok.superseded === 1 || tok.owner === ZERO_ADDRESS) return "released";
  const exp = BigInt(tok.expires_at);
  if (nowSec < exp) return "active";
  if (nowSec < exp + V5_GRACE_PERIOD_SECONDS) return "grace";
  return "released";
}

async function queryMemberTokenRows(
  db: D1Database,
  walletsLower: readonly string[],
): Promise<IndexedTokenRow[]> {
  if (walletsLower.length === 0) return [];
  const placeholders = walletsLower.map(() => "?").join(",");
  return (
    await db
      .prepare(
        `SELECT tok.*
         FROM pirate_v5_tokens tok
         JOIN pirate_v4_tlds t ON lower(t.namespace_id) = tok.namespace_id
         WHERE t.retired = 0 AND tok.exported = 0 AND tok.superseded = 0 AND tok.owner IN (${placeholders})
         ORDER BY t.sort_order ASC, tok.tld ASC, tok.label ASC`,
      )
      .bind(...walletsLower)
      .all<IndexedTokenRow>()
  ).results;
}

/** Check whether a subject's stored selection currently counts (matching chain safe+latest if
 * `sourceOptions` is provided, active non-retired TLD, linked wallet, and earliest-chooser tie-break). */
async function evaluateSubjectPrimaryChoice(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  wallets: readonly Address[];
  nowSec: bigint;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: number;
}): Promise<{ selectionRevision: number; primary: MemberPrimarySelectionViewV5 | null }> {
  await reconcileMemberUnlinkedWalletsV5(options.db, {
    communityId: options.communityId,
    subjectId: options.subjectId,
    linkedWallets: options.wallets,
    nowMs: options.nowMs,
  });
  const sel = await readSubjectSelectionRow(options.db, options.communityId, options.subjectId);
  if (!sel) return { selectionRevision: 0, primary: null };
  if (
    sel.status !== "selected" ||
    !sel.tld ||
    !sel.namespaceId ||
    !sel.label ||
    !sel.tokenId ||
    !sel.generation ||
    !sel.expectedRecordVersion ||
    !sel.chosenWallet
  ) {
    return { selectionRevision: sel.selectionRevision, primary: null };
  }
  const walletSet = new Set(options.wallets.map((w) => w.toLowerCase()));
  if (!walletSet.has(sel.chosenWallet.toLowerCase())) {
    return { selectionRevision: sel.selectionRevision, primary: null };
  }
  const candidates = await listSelectedHandlesForName(options.db, sel.tld, sel.label);
  if (candidates.length === 0) {
    // TLD retired or removed.
    return { selectionRevision: sel.selectionRevision, primary: null };
  }

  let liveState: { active: boolean; holder?: Address; tokenId?: bigint; recordVersion?: bigint };
  if (options.sourceOptions) {
    const live = await observeLiveNameSafeAndLatestV5(await options.sourceOptions(), sel.tld, sel.label);
    liveState = live;
  } else {
    // Fallback to indexed token row when caller did not pass RPC sourceOptions.
    const tok = await options.db
      .prepare("SELECT * FROM pirate_v5_tokens WHERE token_id = ?")
      .bind(sel.tokenId)
      .first<IndexedTokenRow>();
    if (!tok || classifyIndexedTokenStatus(tok, options.nowSec) !== "active") {
      return { selectionRevision: sel.selectionRevision, primary: null };
    }
    liveState = {
      active: true,
      holder: getAddress(tok.owner),
      tokenId: BigInt(tok.token_id),
      recordVersion: BigInt(tok.record_version),
    };
  }
  const winner = await resolveWinningSelectedHandleV5(candidates, liveState, options.isWalletLinked);
  if (!winner || winner.subjectId !== options.subjectId) {
    return { selectionRevision: sel.selectionRevision, primary: null };
  }
  return {
    selectionRevision: sel.selectionRevision,
    primary: {
      tld: winner.tld,
      label: winner.label,
      name: `${winner.label}.${winner.tld}`,
      shownName: formatShownName(winner.label, winner.tld),
      tokenId: winner.tokenId,
      generation: winner.generation,
      expectedRecordVersion: winner.expectedRecordVersion,
      chosenWallet: winner.chosenWallet,
      selectionRevision: winner.selectionRevision,
      chosenAtMs: winner.chosenAtMs,
    },
  };
}

/** List every Active and private Grace name held across all of a member's server-proven wallets
 * on this community's own active (non-retired) TLDs. Never lists foreign TLDs. */
export async function listMemberHoldingsV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec: bigint;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: number;
}): Promise<MemberHoldingsViewV5> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const walletsLower = wallets.map((w) => w.toLowerCase());
  const { selectionRevision, primary } = await evaluateSubjectPrimaryChoice({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    nowSec: options.nowSec,
    sourceOptions: options.sourceOptions,
    isWalletLinked: options.isWalletLinked,
    nowMs: options.nowMs,
  });
  const rows = await queryMemberTokenRows(options.db, walletsLower);
  const holdings: MemberHoldingItemV5[] = [];
  for (const tok of rows) {
    const status = classifyIndexedTokenStatus(tok, options.nowSec);
    if (status === "released") continue;
    const isChosen =
      primary !== null &&
      primary.tld === tok.tld &&
      primary.label === tok.label &&
      primary.tokenId === String(tok.token_id) &&
      status === "active";
    holdings.push({
      tld: tok.tld,
      label: tok.label,
      name: `${tok.label}.${tok.tld}`,
      shownName: formatShownName(tok.label, tok.tld),
      tokenId: String(tok.token_id),
      generation: String(tok.generation),
      owner: getAddress(tok.owner),
      recordVersion: String(tok.record_version),
      status,
      expiresAt: String(tok.expires_at),
      graceEndsAt: (BigInt(tok.expires_at) + V5_GRACE_PERIOD_SECONDS).toString(),
      renewable: true,
      selectable: status === "active",
      mintedKind: tok.minted_kind,
      isChosen,
    });
  }
  return {
    schema: "pirate.v5-member-holdings/1",
    wallets,
    selectionRevision,
    primary,
    holdings,
  };
}

/** Derive "You received a name" notifications from `pirate_v5_tokens` (one item per current
 * ownership period where the name arrived via external transfer, operator gift, or paid-by-other). */
export async function listMemberReceivedNamesV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec: bigint;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: number;
}): Promise<MemberReceivedViewV5> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const walletsLower = wallets.map((w) => w.toLowerCase());
  const walletSet = new Set(walletsLower);
  const { primary } = await evaluateSubjectPrimaryChoice({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    nowSec: options.nowSec,
    sourceOptions: options.sourceOptions,
    isWalletLinked: options.isWalletLinked,
    nowMs: options.nowMs,
  });
  const rows = await queryMemberTokenRows(options.db, walletsLower);
  const items: MemberReceivedItemV5[] = [];
  for (const tok of rows) {
    const status = classifyIndexedTokenStatus(tok, options.nowSec);
    if (status === "released") continue;

    let receivedKind: "transfer" | "gift" | "paid_for_you" | null = null;
    let fromAddr: Address | null = null;
    let blockNumber = "";
    let receivedAtMs = 0;
    let periodId = "";

    if (tok.last_transfer_from !== null && tok.last_transfer_to !== null) {
      if (!walletSet.has(tok.last_transfer_from.toLowerCase())) {
        receivedKind = "transfer";
        fromAddr = getAddress(tok.last_transfer_from);
        blockNumber = String(tok.last_transfer_block ?? tok.updated_block);
        receivedAtMs = Number(tok.last_transfer_at_ms ?? tok.minted_at_ms);
        periodId = `transfer:${tok.token_id}:${tok.record_version}`;
      }
    } else if (tok.minted_kind === "gift") {
      receivedKind = "gift";
      fromAddr = getAddress(tok.minted_payer);
      blockNumber = String(tok.minted_block);
      receivedAtMs = Number(tok.minted_at_ms);
      periodId = `gift:${tok.token_id}:0`;
    } else if (tok.minted_kind === "paid" && !walletSet.has(tok.minted_payer.toLowerCase())) {
      receivedKind = "paid_for_you";
      fromAddr = getAddress(tok.minted_payer);
      blockNumber = String(tok.minted_block);
      receivedAtMs = Number(tok.minted_at_ms);
      periodId = `paid:${tok.token_id}:0`;
    }

    if (!receivedKind || !fromAddr) continue;
    const isChosen =
      primary !== null &&
      primary.tld === tok.tld &&
      primary.label === tok.label &&
      primary.tokenId === String(tok.token_id) &&
      status === "active";
    items.push({
      periodId,
      message: "You received a name",
      tld: tok.tld,
      label: tok.label,
      name: `${tok.label}.${tok.tld}`,
      shownName: formatShownName(tok.label, tok.tld),
      tokenId: String(tok.token_id),
      owner: getAddress(tok.owner),
      status,
      receivedKind,
      from: fromAddr,
      blockNumber,
      receivedAtMs,
      isChosen,
    });
  }
  items.sort((a, b) => b.receivedAtMs - a.receivedAtMs || a.name.localeCompare(b.name));
  return {
    schema: "pirate.v5-member-received/1",
    wallets,
    items,
  };
}

export class PrimaryHandleError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message = code) {
    super(message);
    this.name = "PrimaryHandleError";
    this.code = code;
    this.status = status;
  }
}

/** Explicitly choose one active name held in any of the member's server-proven wallets as
 * their primary handle for this community. Never deletes another member's row. */
export async function selectPrimaryHandleV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  authorId?: Hex;
  recipient: Address;
  wallets?: readonly Address[];
  tld: string;
  label: string;
  sourceOptions: () => Promise<SharedV4SourceOptions>;
  expectedSelectionRevision?: number;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: () => number;
}): Promise<{
  schema: "pirate.v5-primary-handle/1";
  selectionRevision: number;
  primary: MemberPrimarySelectionViewV5;
}> {
  if (!options.authorId) {
    throw new PrimaryHandleError("author_identity_required", 403, "author identity is required to publish a profile handle");
  }
  requireNonzeroBytes32(options.communityId, "invalid_community_id");
  requireNonzeroBytes32(options.authorId, "invalid_author_id");
  const normalizedTld = parseTldLabel(options.tld);
  if (!normalizedTld) throw new PrimaryHandleError("invalid_tld", 400, "invalid tld");
  const parsedLabel = parseNameLabel(options.label);
  if (!parsedLabel) throw new PrimaryHandleError("invalid_label", 400, "invalid label");
  const normalizedLabel = parsedLabel.ascii;

  const activeTlds = await listStoredTlds(options.db, { includeRetired: false });
  const tldEntry = activeTlds.find((t) => t.tld === normalizedTld);
  if (!tldEntry) {
    throw new PrimaryHandleError("unknown_tld", 404, `tld .${normalizedTld} is not an active community TLD`);
  }

  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const walletSet = new Set(wallets.map((w) => w.toLowerCase()));
  const live = await observeLiveNameSafeAndLatestV5(await options.sourceOptions(), normalizedTld, normalizedLabel);
  if (!live.active || !live.holder || live.tokenId === undefined || live.generation === undefined || live.recordVersion === undefined) {
    throw new PrimaryHandleError(
      live.disagreement ? "name_ownership_unsettled" : "name_not_active",
      409,
      live.disagreement
        ? "safe and latest blocks disagree on ownership or record version"
        : "name is not currently active on chain",
    );
  }
  if (!walletSet.has(live.holder.toLowerCase())) {
    throw new PrimaryHandleError("name_not_held", 403, "authenticated member does not hold this name in a linked wallet");
  }
  if (options.isWalletLinked && !(await options.isWalletLinked(options.subjectId, live.holder))) {
    throw new PrimaryHandleError("wallet_not_linked", 403, "holding wallet is no longer linked to this account");
  }

  const now = (options.nowMs ?? Date.now)();
  const communityLower = options.communityId.toLowerCase();
  const namespaceLower = tldEntry.namespaceId.toLowerCase();
  const holderLower = live.holder.toLowerCase();
  const tokenIdStr = live.tokenId.toString();
  const generationStr = live.generation.toString();
  const recordVerStr = live.recordVersion.toString();
  const authorLower = options.authorId.toLowerCase();

  const existing = await readSubjectSelectionRow(options.db, options.communityId, options.subjectId);
  const currentRev = existing?.selectionRevision ?? 0;
  if (options.expectedSelectionRevision !== undefined && options.expectedSelectionRevision !== currentRev) {
    throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
  }

  // Idempotent re-selection of the exact same active choice preserves `chosen_at_ms` tie-break position.
  if (
    existing &&
    existing.status === "selected" &&
    existing.namespaceId === namespaceLower &&
    existing.label === normalizedLabel &&
    existing.tokenId === tokenIdStr &&
    existing.expectedRecordVersion === recordVerStr &&
    existing.chosenWallet?.toLowerCase() === holderLower
  ) {
    return {
      schema: "pirate.v5-primary-handle/1",
      selectionRevision: existing.selectionRevision,
      primary: {
        tld: normalizedTld,
        label: normalizedLabel,
        name: `${normalizedLabel}.${normalizedTld}`,
        shownName: formatShownName(normalizedLabel, normalizedTld),
        tokenId: tokenIdStr,
        generation: generationStr,
        expectedRecordVersion: recordVerStr,
        chosenWallet: live.holder,
        selectionRevision: existing.selectionRevision,
        chosenAtMs: existing.chosenAtMs,
      },
    };
  }

  const nextRev = currentRev + 1;
  const guardId = `sel:${communityLower}:${options.subjectId}:${nextRev}:${now}:${Math.random().toString(16).slice(2)}`;
  try {
    if (!existing) {
      await options.db.batch([
        options.db
          .prepare(
            `INSERT OR IGNORE INTO pirate_v5_selected_handles(
               community_id, subject_id, author_id, status, tld, namespace_id, label,
               token_id, generation, expected_record_version, chosen_wallet,
               selection_revision, chosen_at_ms, updated_at_ms, source_request_id
             ) VALUES(?,?,?,'selected',?,?,?,?,?,?,?,1,?,?,NULL)`,
          )
          .bind(
            communityLower,
            options.subjectId,
            authorLower,
            normalizedTld,
            namespaceLower,
            normalizedLabel,
            tokenIdStr,
            generationStr,
            recordVerStr,
            holderLower,
            now,
            now,
          ),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
          )
          .bind(guardId),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    } else {
      await options.db.batch([
        options.db
          .prepare(
            `UPDATE pirate_v5_selected_handles
             SET author_id=?, status='selected', tld=?, namespace_id=?, label=?,
                 token_id=?, generation=?, expected_record_version=?, chosen_wallet=?,
                 selection_revision=?, chosen_at_ms=?, updated_at_ms=?, source_request_id=NULL
             WHERE community_id=? AND subject_id=? AND selection_revision=?`,
          )
          .bind(
            authorLower,
            normalizedTld,
            namespaceLower,
            normalizedLabel,
            tokenIdStr,
            generationStr,
            recordVerStr,
            holderLower,
            nextRev,
            now,
            now,
            communityLower,
            options.subjectId,
            currentRev,
          ),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
          )
          .bind(guardId),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("CHECK constraint failed") || msg.includes("UNIQUE constraint failed")) {
      throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
    }
    throw err;
  }

  return {
    schema: "pirate.v5-primary-handle/1",
    selectionRevision: nextRev,
    primary: {
      tld: normalizedTld,
      label: normalizedLabel,
      name: `${normalizedLabel}.${normalizedTld}`,
      shownName: formatShownName(normalizedLabel, normalizedTld),
      tokenId: tokenIdStr,
      generation: generationStr,
      expectedRecordVersion: recordVerStr,
      chosenWallet: live.holder,
      selectionRevision: nextRev,
      chosenAtMs: now,
    },
  };
}

/** Explicitly clear a member's chosen primary handle. Increments `selection_revision` (or creates
 * a `cleared` row at revision 1) so neither a reorg nor a pending claim-attached choice undoes it. */
export async function clearPrimaryHandleV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  expectedSelectionRevision?: number;
  nowMs?: () => number;
}): Promise<{
  schema: "pirate.v5-primary-handle/1";
  selectionRevision: number;
  primary: null;
}> {
  requireNonzeroBytes32(options.communityId, "invalid_community_id");
  const now = (options.nowMs ?? Date.now)();
  const communityLower = options.communityId.toLowerCase();
  const existing = await readSubjectSelectionRow(options.db, options.communityId, options.subjectId);
  const currentRev = existing?.selectionRevision ?? 0;
  if (options.expectedSelectionRevision !== undefined && options.expectedSelectionRevision !== currentRev) {
    throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
  }
  const nextRev = currentRev + 1;
  const guardId = `clr:${communityLower}:${options.subjectId}:${nextRev}:${now}:${Math.random().toString(16).slice(2)}`;
  try {
    if (!existing) {
      await options.db.batch([
        options.db
          .prepare(
            `INSERT OR IGNORE INTO pirate_v5_selected_handles(
               community_id, subject_id, author_id, status, tld, namespace_id, label,
               token_id, generation, expected_record_version, chosen_wallet,
               selection_revision, chosen_at_ms, updated_at_ms, source_request_id
             ) VALUES(?,?,NULL,'cleared',NULL,NULL,NULL,NULL,NULL,NULL,NULL,1,?,?,NULL)`,
          )
          .bind(communityLower, options.subjectId, now, now),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
          )
          .bind(guardId),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    } else {
      await options.db.batch([
        options.db
          .prepare(
            `UPDATE pirate_v5_selected_handles
             SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL,
                 generation=NULL, expected_record_version=NULL, chosen_wallet=NULL,
                 selection_revision=?, updated_at_ms=?, source_request_id=NULL
             WHERE community_id=? AND subject_id=? AND selection_revision=?`,
          )
          .bind(nextRev, now, communityLower, options.subjectId, currentRev),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
          )
          .bind(guardId),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("CHECK constraint failed") || msg.includes("UNIQUE constraint failed")) {
      throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
    }
    throw err;
  }
  return {
    schema: "pirate.v5-primary-handle/1",
    selectionRevision: nextRev,
    primary: null,
  };
}

/** Read current `selection_revision` for `(communityId, subjectId)` (0 if no row exists yet). */
export async function readCurrentSelectionRevisionV5(
  db: D1Database,
  communityId: Hex,
  subjectId: string,
): Promise<number> {
  const row = await readSubjectSelectionRow(db, communityId, subjectId);
  return row?.selectionRevision ?? 0;
}

/** Correction #4: apply an explicit claim-attached primary choice ONCE when the claim succeeds,
 * ONLY if `selectAsPrimary` was explicitly stored on that claim AND the member has no valid
 * choice by then AND did not clear or change a choice since clicking claim (`selection_revision`
 * still matches `claimTimeSelectionRevision`). Never overwrites a later clear or choice, and
 * never activates an already-transferred token. */
export async function applyClaimAttachedPrimaryChoiceV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  authorId: Hex;
  requestId: Hex;
  tld: string;
  label: string;
  recipient: Address;
  tokenId: bigint;
  generation: bigint;
  claimTimeSelectionRevision: number;
  sourceOptions: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: () => number;
}): Promise<boolean> {
  const activeTlds = await listStoredTlds(options.db, { includeRetired: false });
  const tldEntry = activeTlds.find((t) => t.tld === options.tld.toLowerCase());
  if (!tldEntry) return false;

  const existing = await readSubjectSelectionRow(options.db, options.communityId, options.subjectId);
  const currentRev = existing?.selectionRevision ?? 0;
  // Member cleared or changed their choice since clicking claim (or this claim was already applied!).
  if (currentRev !== options.claimTimeSelectionRevision) return false;
  if (existing?.sourceRequestId?.toLowerCase() === options.requestId.toLowerCase()) return false;

  // If the member already has a valid active choice right now on a non-retired TLD with a still-linked wallet, do not overwrite it!
  if (
    existing &&
    existing.status === "selected" &&
    existing.tld &&
    existing.label &&
    existing.chosenWallet &&
    activeTlds.some((t) => t.tld === existing.tld)
  ) {
    const existingWalletStillLinked = options.isWalletLinked
      ? await options.isWalletLinked(options.subjectId, existing.chosenWallet)
      : true;
    if (existingWalletStillLinked) {
      const existingLive = await observeLiveNameSafeAndLatestV5(
        await options.sourceOptions(),
        existing.tld,
        existing.label,
      ).catch(() => null);
      if (
        existingLive &&
        existingLive.active &&
        existingLive.holder &&
        getAddress(existingLive.holder) === getAddress(existing.chosenWallet) &&
        existingLive.tokenId?.toString() === existing.tokenId &&
        existingLive.recordVersion?.toString() === existing.expectedRecordVersion
      ) {
        return false;
      }
    }
  }

  // Verify the newly claimed token is STILL active, held by `recipient`, at `recordVersion === 0n`
  // with safe+latest agreement (never publish a token already transferred away before reconciliation!).
  const live = await observeLiveNameSafeAndLatestV5(
    await options.sourceOptions(),
    options.tld,
    options.label,
  ).catch(() => null);
  if (
    !live ||
    !live.active ||
    !live.holder ||
    getAddress(live.holder) !== getAddress(options.recipient) ||
    live.tokenId !== options.tokenId ||
    live.recordVersion !== 0n
  ) {
    return false;
  }

  const now = (options.nowMs ?? Date.now)();
  const communityLower = options.communityId.toLowerCase();
  const namespaceLower = tldEntry.namespaceId.toLowerCase();
  const labelLower = options.label.toLowerCase();
  const holderLower = options.recipient.toLowerCase();
  const authorLower = options.authorId.toLowerCase();
  const reqLower = options.requestId.toLowerCase();

  if (options.claimTimeSelectionRevision === 0) {
    const res = await options.db
      .prepare(
        `INSERT OR IGNORE INTO pirate_v5_selected_handles(
           community_id, subject_id, author_id, status, tld, namespace_id, label,
           token_id, generation, expected_record_version, chosen_wallet,
           selection_revision, chosen_at_ms, updated_at_ms, source_request_id
         ) VALUES(?,?,?,'selected',?,?,?,?,?,?,?,1,?,?,?)`,
      )
      .bind(
        communityLower,
        options.subjectId,
        authorLower,
        tldEntry.tld,
        namespaceLower,
        labelLower,
        options.tokenId.toString(),
        options.generation.toString(),
        "0",
        holderLower,
        now,
        now,
        reqLower,
      )
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  const res = await options.db
    .prepare(
      `UPDATE pirate_v5_selected_handles
       SET author_id=?, status='selected', tld=?, namespace_id=?, label=?,
           token_id=?, generation=?, expected_record_version='0', chosen_wallet=?,
           selection_revision = selection_revision + 1, chosen_at_ms=?, updated_at_ms=?,
           source_request_id=?
       WHERE community_id=? AND subject_id=? AND selection_revision=?`,
    )
    .bind(
      authorLower,
      tldEntry.tld,
      namespaceLower,
      labelLower,
      options.tokenId.toString(),
      options.generation.toString(),
      holderLower,
      now,
      now,
      reqLower,
      communityLower,
      options.subjectId,
      options.claimTimeSelectionRevision,
    )
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

/** Read current active primary selection for a member (verified live if `sourceOptions` is supplied). */
export async function getMemberPrimaryHandleV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec: bigint;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: number;
}): Promise<{
  schema: "pirate.v5-primary-handle/1";
  selectionRevision: number;
  primary: MemberPrimarySelectionViewV5 | null;
}> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const { selectionRevision, primary } = await evaluateSubjectPrimaryChoice({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    nowSec: options.nowSec,
    sourceOptions: options.sourceOptions,
    isWalletLinked: options.isWalletLinked,
    nowMs: options.nowMs,
  });
  return {
    schema: "pirate.v5-primary-handle/1",
    selectionRevision,
    primary,
  };
}

/** Build a live wallet-linkage verifier backed by the community's `credential_bindings` table. */
export function createCommunityDbWalletLinkChecker(
  communityDb: D1Database,
  issuer?: string,
): (subjectId: string, wallet: Address) => Promise<boolean> {
  const prefix = issuer ? `${issuer}:` : null;
  return async (subjectId: string, wallet: Address): Promise<boolean> => {
    let accountId = subjectId;
    if (prefix && accountId.startsWith(prefix)) {
      accountId = accountId.slice(prefix.length);
    } else if (!prefix && accountId.includes(":")) {
      accountId = accountId.slice(accountId.indexOf(":") + 1);
    }
    const row = await communityDb
      .prepare(
        "SELECT 1 AS linked FROM credential_bindings WHERE account_id=? AND namespace='moss' AND network=6343 AND lower(subject)=lower(?) LIMIT 1",
      )
      .bind(accountId, wallet)
      .first<{ linked: number }>();
    return row?.linked === 1;
  };
}

export { listSelectedHandlesForTld, listSelectedHandlesForName };
