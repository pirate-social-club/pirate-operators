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
  ensureClaimsDbScopeBound,
  listSelectedHandlesForName,
  listSelectedHandlesForTld,
  listStoredTlds,
  primaryChoiceDecisionDigest,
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
  parseSharedRegistrySourceV4,
  PinnedV4Reader,
  verifySharedSourceV4,
  type PinnedBlock,
  type SharedV4SourceOptions,
} from "./v4-source.ts";

export const V5_GRACE_PERIOD_SECONDS = 30n * 86400n;
export const DEFAULT_INDEXER_CHUNK_BLOCKS = 2000n;
export const DEFAULT_INDEXER_RETAIN_BLOCKS = 64n;
export const DEFAULT_MAX_REORG_REPLAY_CHUNKS = 20;
const LIVE_BATCH_LABEL_CONCURRENCY = 16;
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
  const parsedSource = parseSharedRegistrySourceV4(sourceOptions.source);
  const [v, latest] = await Promise.all([
    verifySharedSourceV4({ ...sourceOptions, cacheVerifiedDeployment: true }),
    PinnedV4Reader.open(
      sourceOptions.rpcUrl,
      "latest",
      BigInt(parsedSource.chainId),
      sourceOptions.rpcRetry,
    ),
  ]);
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
  const parsedSource = parseSharedRegistrySourceV4(sourceOptions.source);
  const [v, latest] = await Promise.all([
    verifySharedSourceV4({ ...sourceOptions, cacheVerifiedDeployment: true }),
    PinnedV4Reader.open(
      sourceOptions.rpcUrl,
      "latest",
      BigInt(parsedSource.chainId),
      sourceOptions.rpcRetry,
    ),
  ]);
  const safeNow = v.checkTime();
  const latestNow = latest.block.timestamp > safeNow ? latest.block.timestamp : safeNow;
  const uniqueLabels = Array.from(new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean)));
  const byLabel = new Map<string, LiveTokenAgreementV5>();

  for (let start = 0; start < uniqueLabels.length; start += LIVE_BATCH_LABEL_CONCURRENCY) {
    const slice = uniqueLabels.slice(start, start + LIVE_BATCH_LABEL_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async (label) => {
        const [safeState, latestState] = await Promise.all([
          readSingleBlockTokenState(v.reader, v.source.registry, v.abi, namespaceId, label, safeNow),
          readSingleBlockTokenState(latest, v.source.registry, v.abi, namespaceId, label, latestNow),
        ]);
        if (!safeState.active || !latestState.active) {
          return [
            label,
            {
              active: false,
              disagreement: safeState.active !== latestState.active,
              safeBlock: v.reader.block,
              latestBlock: latest.block,
            } satisfies LiveTokenAgreementV5,
          ] as const;
        }
        const agreed =
          safeState.tokenId === latestState.tokenId &&
          safeState.generation === latestState.generation &&
          safeState.holder === latestState.holder &&
          safeState.recordVersion === latestState.recordVersion;
        if (!agreed) {
          return [
            label,
            {
              active: false,
              disagreement: true,
              safeBlock: v.reader.block,
              latestBlock: latest.block,
            } satisfies LiveTokenAgreementV5,
          ] as const;
        }
        return [
          label,
          {
            active: true,
            disagreement: false,
            holder: safeState.holder,
            tokenId: safeState.tokenId,
            generation: safeState.generation,
            expiresAt: safeState.expiresAt! < latestState.expiresAt! ? safeState.expiresAt : latestState.expiresAt,
            recordVersion: safeState.recordVersion,
            safeBlock: v.reader.block,
            latestBlock: latest.block,
          } satisfies LiveTokenAgreementV5,
        ] as const;
      }),
    );
    for (const [label, agreement] of results) {
      byLabel.set(label, agreement);
    }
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

function parseAndSortChunkLogs(
  abi: readonly unknown[],
  rawLogs: readonly Log[],
  fromBlock: bigint,
  toBlock: bigint,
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

function verifyDecodedLogsAgainstHeaders(
  decoded: readonly DecodedTrackedLog[],
  headersByBlock: ReadonlyMap<bigint, IndexedBlockHeader>,
): void {
  for (const entry of decoded) {
    const header = headersByBlock.get(entry.blockNumber);
    if (!header || header.hash.toLowerCase() !== entry.blockHash.toLowerCase()) {
      throw new V4RegistryError("reorg_detected", `log blockHash mismatch at block ${entry.blockNumber}`);
    }
  }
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

/** Fetch block headers ONLY for the end of the chunk (`toBlock`) and for blocks containing
 * tracked logs — NEVER walking empty blocks one by one. Reuses `safeBlock` directly when
 * `toBlock === safeBlock.number` and `safeBlock.parentHash` is already known. */
async function fetchChunkHeaders(
  client: PublicClient,
  fromBlock: bigint,
  toBlock: bigint,
  trackedLogs: readonly DecodedTrackedLog[],
  safeBlock: PinnedBlock,
  expectedParentHashOfFrom: Hex | null,
): Promise<Map<bigint, IndexedBlockHeader>> {
  const headers = new Map<bigint, IndexedBlockHeader>();
  const blocksToFetch = new Set<bigint>([toBlock]);
  for (const log of trackedLogs) {
    blocksToFetch.add(log.blockNumber);
  }
  const sortedBlocks = Array.from(blocksToFetch).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const b of sortedBlocks) {
    if (b === safeBlock.number && safeBlock.parentHash) {
      headers.set(b, {
        number: safeBlock.number,
        hash: safeBlock.hash.toLowerCase() as Hex,
        parentHash: safeBlock.parentHash.toLowerCase() as Hex,
        timestamp: safeBlock.timestamp,
      });
      continue;
    }
    const hdr = await fetchBlockHeaderByNumber(client, b);
    if (!hdr || hdr.number !== b) {
      throw new V4RegistryError("reorg_detected", `unable to fetch canonical header for block ${b}`);
    }
    headers.set(b, hdr);
  }
  if (expectedParentHashOfFrom !== null && headers.has(fromBlock)) {
    const firstHdr = headers.get(fromBlock)!;
    if (firstHdr.parentHash.toLowerCase() !== expectedParentHashOfFrom.toLowerCase()) {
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
  /** Maximum chunk span for in-place reorg log replay before switching to resumable full rebuild (default 20). */
  maxReorgReplayChunks?: number;
  /** Called immediately when the saved canonical tip hash no longer matches the chain (before rewind/replay finishes). */
  onReorgDetected?: () => void;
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
  const maxReorgReplayChunks = options.maxReorgReplayChunks ?? DEFAULT_MAX_REORG_REPLAY_CHUNKS;
  if (chunkBlocks < 1n) throw new V4RegistryError("source_invalid", "chunkBlocks must be >= 1");
  if (retainWindow < 1n) throw new V4RegistryError("source_invalid", "retainBlockWindow must be >= 1");
  if (!Number.isSafeInteger(maxReorgReplayChunks) || maxReorgReplayChunks < 1) {
    throw new V4RegistryError("source_invalid", "maxReorgReplayChunks must be a positive integer");
  }
  const nowMs = options.nowMs ?? Date.now;

  const v = await verifySharedSourceV4({ ...options.sourceOptions, cacheVerifiedDeployment: true });
  const client = v.reader.client;
  const safeBlock = v.reader.block;
  const communityIdLower = options.communityId.toLowerCase() as Hex;
  const chainId = v.source.chainId;
  const registryLower = v.source.registry.toLowerCase() as Address;
  const deploymentBlock = BigInt(v.source.deployment.blockNumber);
  const deploymentBlockStr = deploymentBlock.toString();

  // 1. Enforce strict durable DB scope binding to one (communityId, chainId, registry, deploymentBlock).
  await ensureClaimsDbScopeBound(
    options.db,
    {
      communityId: options.communityId,
      chainId,
      registry: v.source.registry,
      deploymentBlock,
    },
    nowMs(),
  );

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
      options.onReorgDetected?.();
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

        // Correction #2 + Review-14 Point 2: replay contract logs from `minted_block` up to `ancestorNum`
        // for any older token (minted <= ancestorNum) whose state changed after `ancestorNum`.
        // If the earliest affected mint is more than `maxReorgReplayChunks` chunks back (default 20),
        // switch to the full resumable rebuild from `deploymentBlock` instead so every chunk is saved
        // atomically and carries on cleanly across ticks even if the safe pin ages past maxAgeSeconds.
        const affectedOlder = (
          await options.db
            .prepare(
              "SELECT token_id, namespace_id, tld, minted_block FROM pirate_v5_tokens WHERE minted_block <= ? AND updated_block > ?",
            )
            .bind(Number(ancestorNum), Number(ancestorNum))
            .all<{ token_id: string; namespace_id: string; tld: string; minted_block: number }>()
        ).results;

        let minMintedBlock = ancestorNum;
        for (const r of affectedOlder) {
          const mb = BigInt(r.minted_block);
          if (mb < minMintedBlock) minMintedBlock = mb;
        }
        const replayChunks =
          affectedOlder.length > 0
            ? (ancestorNum - minMintedBlock + chunkBlocks) / chunkBlocks
            : 0n;

        if (replayChunks > BigInt(maxReorgReplayChunks)) {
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
          const restoredTokens = new Map<string, IndexedTokenRow>();
          const restoredDirty = new Set<string>();
          if (affectedOlder.length > 0) {
            const restrictIds = new Set<string>(affectedOlder.map((r) => String(r.token_id)));
            const replayNamespaces = new Map<string, string>();
            for (const r of affectedOlder) {
              replayNamespaces.set(r.namespace_id.toLowerCase(), r.tld.toLowerCase());
            }
            for (let fromB = minMintedBlock; fromB <= ancestorNum; fromB += chunkBlocks) {
              const toB = fromB + chunkBlocks - 1n <= ancestorNum ? fromB + chunkBlocks - 1n : ancestorNum;
              const rawLogs = await client.getLogs({
                address: v.source.registry,
                fromBlock: fromB,
                toBlock: toB,
              });
              const decoded = parseAndSortChunkLogs(v.abi, rawLogs, fromB, toB);
              const hdrs = await fetchChunkHeaders(client, fromB, toB, decoded, safeBlock, null);
              verifyDecodedLogsAgainstHeaders(decoded, hdrs);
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
          const decoded = parseAndSortChunkLogs(v.abi, rawLogs, fromB, toB);
          const hdrs = await fetchChunkHeaders(client, fromB, toB, decoded, safeBlock, null);
          verifyDecodedLogsAgainstHeaders(decoded, hdrs);
          const dirty = new Set<string>();
          applyLogsToWorkingTokens(decoded, hdrs, targetNs, workingTokens, dirty);
          await v.finish();
          const stmts: D1PreparedStatement[] = [];
          for (const tid of dirty) {
            stmts.push(buildTokenUpsertStatement(options.db, workingTokens.get(tid)!));
          }
          stmts.push(
            options.db
              .prepare("UPDATE pirate_v4_tlds SET backfilled_block = ?, updated_at_ms = ? WHERE tld = ? AND retired = 0")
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
      const decoded = parseAndSortChunkLogs(v.abi, rawLogs, fromB, toB);
      const hdrs = await fetchChunkHeaders(client, fromB, toB, decoded, safeBlock, cursorHash);
      verifyDecodedLogsAgainstHeaders(decoded, hdrs);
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
      // Retain the latest `retainWindow` saved chunk ends / log-block checkpoints as rewind points.
      batch.push(
        options.db
          .prepare(
            `DELETE FROM pirate_v5_indexed_blocks
             WHERE community_id=? AND chain_id=? AND registry=?
               AND block_number NOT IN (
                 SELECT block_number FROM pirate_v5_indexed_blocks
                 WHERE community_id=? AND chain_id=? AND registry=?
                 ORDER BY block_number DESC
                 LIMIT ?
               )`,
          )
          .bind(
            communityIdLower,
            chainId,
            registryLower,
            communityIdLower,
            chainId,
            registryLower,
            Number(retainWindow),
          ),
      );
      // Advance `backfilled_block` ONLY for the exact TLDs that were read in this chunk (never
      // for a TLD added concurrently while the chunk was running!).
      for (const processedTld of activeTlds) {
        batch.push(
          options.db
            .prepare("UPDATE pirate_v4_tlds SET backfilled_block = ? WHERE tld = ? AND retired = 0")
            .bind(toB.toString(), processedTld.tld),
        );
      }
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

export interface HoldingsIndexStatusV5 {
  readonly indexedBlockNumber: bigint | null;
  readonly indexedBlockHash: Hex | null;
  readonly unbackfilledTlds: string[];
}

export async function readHoldingsIndexStatusV5(
  db: D1Database,
  communityId: Hex,
  chainId: number,
  registry: Address,
): Promise<HoldingsIndexStatusV5> {
  const tip = await db
    .prepare(
      `SELECT block_number, block_hash FROM pirate_v5_indexed_blocks
       WHERE community_id=? AND chain_id=? AND registry=?
       ORDER BY block_number DESC LIMIT 1`,
    )
    .bind(communityId.toLowerCase(), chainId, getAddress(registry).toLowerCase())
    .first<{ block_number: number; block_hash: string }>();
  const activeTlds = await listStoredTlds(db, { includeRetired: false });
  if (!tip) {
    return {
      indexedBlockNumber: null,
      indexedBlockHash: null,
      unbackfilledTlds: activeTlds.map((t) => t.tld),
    };
  }
  const indexedBlockNumber = BigInt(tip.block_number);
  const unbackfilledTlds = activeTlds
    .filter((t) => t.backfilledBlock === null || t.backfilledBlock < indexedBlockNumber)
    .map((t) => t.tld);
  return {
    indexedBlockNumber,
    indexedBlockHash: tip.block_hash.toLowerCase() as Hex,
    unbackfilledTlds,
  };
}

export interface MemberHoldingsViewV5 {
  readonly schema: "pirate.v5-member-holdings/1";
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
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
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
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

// Read both counters even before the first choice. Only the member-facing
// revision includes changes to the wallet set. A pending claim for a wallet
// that stayed linked still compares against the original selection row.
const memberSelectionSql = `SELECT s.*, r.extra_revision
  FROM (SELECT ? AS community_id, ? AS subject_id) m
  LEFT JOIN pirate_v5_selected_handles s USING (community_id, subject_id)
  LEFT JOIN pirate_v5_publication_revisions r USING (community_id, subject_id)`;

const unchangedWalletRevision = `(SELECT extra_revision FROM pirate_v5_publication_revisions
  WHERE community_id = ? AND subject_id = ?) IS ?`;

type MemberSelectionRow = (RawSelectedHandleDbRow | { selection_revision: null }) & { extra_revision: number | null };

function memberSelection(row: MemberSelectionRow) {
  const existing = row.selection_revision === null ? null : mapRawSelectedHandle(row);
  const walletRevision = row.extra_revision;
  const selectionRevision = (existing?.selectionRevision ?? 0) + (walletRevision ?? 0);
  return { existing, walletRevision, selectionRevision };
}

async function readMemberSelection(db: D1Database, communityId: Hex, subjectId: string) {
  const row = await db.prepare(memberSelectionSql).bind(communityId.toLowerCase(), subjectId).first<MemberSelectionRow>();
  if (!row) throw new Error("missing member selection snapshot");
  return memberSelection(row);
}

// Bind community, subject and lowercase wallet. A request can prove a link
// only within the last authoritative set, never expand that set.
export const excludedPublicationWallet = `SELECT 1 FROM pirate_v5_publication_wallets w
  WHERE w.community_id = ? AND w.subject_id = ?
    AND ? NOT IN (SELECT value FROM json_each(w.wallets_json))`;

/**
 * Accept only a complete current snapshot from the ordered account writer.
 * To resume after unlink, deliver a newer complete set including the wallet,
 * then make a new choice. No relink reopens a withdrawn idempotency key.
 * Return whether any choice was withdrawn, independent of snapshot updates.
 */
export async function reconcileMemberUnlinkedWalletsV5(
  db: D1Database,
  input: {
    communityId: Hex;
    subjectId: string;
    linkedWallets: readonly Address[];
    nowMs?: number;
  },
): Promise<boolean> {
  const community = input.communityId.toLowerCase();
  const linked = JSON.stringify(
    [...new Set(input.linkedWallets.map((wallet) => requireNonzeroAddress(wallet, "invalid_wallet").toLowerCase()))].sort(),
  );
  const now = input.nowMs ?? Date.now();
  const outstanding = `SELECT c.request_id FROM pirate_v4_claims c
    WHERE lower(c.community_id) = ? AND c.subject_id = ?
      AND lower(c.recipient) NOT IN (SELECT value FROM json_each(?))
      AND json_extract(c.prepared_json, '$.selectAsPrimary') = 1
      AND NOT EXISTS (
        SELECT 1 FROM pirate_v4_claim_observations o WHERE o.request_id = c.request_id
          AND json_extract(o.observation_json, '$.kind') = 'pirate.v5-primary-choice-decision/1'
      )`;

  // Decision digests are computed outside SQLite. Recheck coverage inside the
  // transaction in case another claim was reserved while collecting request IDs.
  for (let attempt = 0; ; attempt++) {
    const wishes = await db.prepare(outstanding).bind(community, input.subjectId, linked).all<{ request_id: Hex }>();
    const guard = `unlink:${now}:${Math.random().toString(16).slice(2)}`;
    try {
      const results = await db.batch([
        db.prepare(
          `INSERT INTO pirate_v5_publication_wallets(community_id, subject_id, wallets_json)
           VALUES(?, ?, ?) ON CONFLICT(community_id, subject_id)
           DO UPDATE SET wallets_json = excluded.wallets_json
           WHERE wallets_json <> excluded.wallets_json`,
        ).bind(community, input.subjectId, linked),
        // Each distinct delivery advances the member's revision exactly once.
        // Clearing an affected selection below already accounts for that bump.
        db.prepare(
          `INSERT INTO pirate_v5_publication_revisions(community_id, subject_id, extra_revision)
           SELECT ?, ?, NOT EXISTS (
             SELECT 1 FROM pirate_v5_selected_handles
             WHERE community_id = ? AND subject_id = ? AND status = 'selected'
               AND chosen_wallet NOT IN (SELECT value FROM json_each(?))
           ) WHERE changes() = 1
           ON CONFLICT(community_id, subject_id)
           DO UPDATE SET extra_revision = extra_revision + excluded.extra_revision`,
        ).bind(community, input.subjectId, community, input.subjectId, linked),
        db.prepare(
          `UPDATE pirate_v5_primary_quotes SET withdrawn = 1
           WHERE community_id = ? AND subject_id = ? AND withdrawn = 0
             AND recipient NOT IN (SELECT value FROM json_each(?))`,
        ).bind(community, input.subjectId, linked),
        // Test the wallet at write time. A confirmation that won the race is
        // cleared here. A later confirmation loses its immutable decision insert.
        db.prepare(
          `UPDATE pirate_v5_selected_handles
           SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL,
               generation=NULL, expected_record_version=NULL, chosen_wallet=NULL, source_request_id=NULL,
               selection_revision = selection_revision + 1, updated_at_ms = ?
           WHERE community_id = ? AND subject_id = ? AND status = 'selected'
             AND chosen_wallet NOT IN (SELECT value FROM json_each(?))`,
        ).bind(now, community, input.subjectId, linked),
        ...wishes.results.map((row) => skipClaimChoiceStatement(db, row.request_id, "recipient_wallet_unlinked", now)),
        db.prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, 0 WHERE EXISTS (${outstanding})`,
        ).bind(guard, community, input.subjectId, linked),
      ]);
      return results.slice(2).some((result) => (result.meta?.changes ?? 0) > 0);
    } catch (err) {
      const missedWish = err instanceof Error && err.message.includes("CHECK constraint failed: valid=1");
      if (!missedWish || attempt >= 2) throw err;
    }
  }
}

function classifyIndexedTokenStatus(tok: IndexedTokenRow, nowSec: bigint): "active" | "grace" | "released" {
  if (tok.exported === 1 || tok.superseded === 1 || tok.owner === ZERO_ADDRESS) return "released";
  const exp = BigInt(tok.expires_at);
  if (nowSec < exp) return "active";
  if (nowSec < exp + V5_GRACE_PERIOD_SECONDS) return "grace";
  return "released";
}

export interface HoldingsWorkerFreshnessV5 {
  readonly lastSyncOk: boolean;
  readonly lastSyncCompletedAtMs: number | null;
  readonly lastSyncedBlockNumber: bigint | null;
  readonly lastSyncedBlockHash: Hex | null;
  readonly maxAgeMs: number;
  readonly nowMs: number;
}

export interface HoldingsDbScopeExpectationV5 {
  readonly chainId: number;
  readonly registry: Address;
  readonly deploymentBlock: bigint | string;
}

interface RawSelectedHandleDbRow {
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
}

function mapRawSelectedHandle(row: RawSelectedHandleDbRow): SelectedHandleRecord {
  return {
    communityId: row.community_id.toLowerCase() as Hex,
    subjectId: String(row.subject_id),
    authorId: row.author_id ? (row.author_id.toLowerCase() as Hex) : null,
    status: row.status === "selected" ? "selected" : "cleared",
    tld: row.tld ? row.tld.toLowerCase() : null,
    namespaceId: row.namespace_id ? (row.namespace_id.toLowerCase() as Hex) : null,
    label: row.label ? row.label.toLowerCase() : null,
    tokenId: row.token_id !== null && row.token_id !== undefined ? String(row.token_id) : null,
    generation: row.generation !== null && row.generation !== undefined ? String(row.generation) : null,
    expectedRecordVersion:
      row.expected_record_version !== null && row.expected_record_version !== undefined
        ? String(row.expected_record_version)
        : null,
    chosenWallet: row.chosen_wallet ? getAddress(row.chosen_wallet) : null,
    selectionRevision: Number(row.selection_revision),
    chosenAtMs: Number(row.chosen_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    sourceRequestId: row.source_request_id ? (row.source_request_id.toLowerCase() as Hex) : null,
  };
}

function isActiveSelectedRow(row: SelectedHandleRecord): row is ActiveSelectedHandleRecord {
  return (
    row.status === "selected" &&
    row.tld !== null &&
    row.namespaceId !== null &&
    row.label !== null &&
    row.tokenId !== null &&
    row.generation !== null &&
    row.expectedRecordVersion !== null &&
    row.chosenWallet !== null
  );
}

interface AtomicMemberHoldingsSnapshot {
  readonly indexedBlockNumber: bigint | null;
  readonly indexedBlockHash: Hex | null;
  readonly indexedBlockTimestamp: bigint | null;
  readonly unbackfilledTlds: string[];
  readonly indexUpToDate: boolean;
  readonly effectiveNowSec: bigint;
  readonly selectionRevision: number;
  readonly primary: MemberPrimarySelectionViewV5 | null;
  readonly tokenRows: IndexedTokenRow[];
}

/** Read DB scope, indexed cursor, active TLD backfill progress, member selection + candidates,
 * chosen token row, and member token rows in ONE atomic `db.batch([...])` snapshot with ZERO
 * chain/RPC calls. Closes the snapshot race between rows, backfill progress, and cursor. */
async function readAtomicMemberHoldingsSnapshotV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  wallets: readonly Address[];
  includeTokenRows: boolean;
  scope?: HoldingsDbScopeExpectationV5;
  workerFreshness?: HoldingsWorkerFreshnessV5;
  nowSec?: bigint;
  nowMs?: number;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  indexUpToDateOverride?: boolean;
  indexedBlockNumberOverride?: string | null;
}): Promise<AtomicMemberHoldingsSnapshot> {
  const communityLower = options.communityId.toLowerCase() as Hex;
  const walletsLower = options.wallets.map((w) => w.toLowerCase());
  const stmts: D1PreparedStatement[] = [
    // 0: singleton DB scope binding
    options.db.prepare("SELECT community_id, chain_id, registry, deployment_block FROM pirate_v5_db_scope WHERE id=1"),
    // 1: indexed block cursor tip
    options.scope
      ? options.db
          .prepare(
            `SELECT block_number, block_hash, block_timestamp FROM pirate_v5_indexed_blocks
             WHERE community_id=? AND chain_id=? AND registry=?
             ORDER BY block_number DESC LIMIT 1`,
          )
          .bind(communityLower, options.scope.chainId, getAddress(options.scope.registry).toLowerCase())
      : options.db
          .prepare(
            `SELECT block_number, block_hash, block_timestamp FROM pirate_v5_indexed_blocks
             WHERE community_id=?
             ORDER BY block_number DESC LIMIT 1`,
          )
          .bind(communityLower),
    // 2: active (non-retired) enrolled TLDs and backfill progress
    options.db.prepare(
      `SELECT tld, namespace_id, backfilled_block, authorization_json
       FROM pirate_v4_tlds WHERE retired = 0 ORDER BY sort_order ASC, tld ASC`,
    ),
    // 3: member's selection and wallet revision
    options.db.prepare(memberSelectionSql).bind(communityLower, options.subjectId),
    // 4: ordered active candidates for the member's chosen (namespace_id, label) on a non-retired TLD
    options.db
      .prepare(
        `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
         FROM pirate_v5_selected_handles self_h
         JOIN pirate_v5_selected_handles h
           ON h.community_id = self_h.community_id
          AND h.namespace_id = self_h.namespace_id
          AND h.label = self_h.label
          AND h.status = 'selected'
         JOIN pirate_v4_tlds t
           ON lower(t.namespace_id) = h.namespace_id
          AND t.retired = 0
         WHERE self_h.community_id = ?
           AND self_h.subject_id = ?
           AND self_h.status = 'selected'
         ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
      )
      .bind(communityLower, options.subjectId),
    // 5: indexed token row for the member's chosen token_id
    options.db
      .prepare(
        `SELECT tok.*
         FROM pirate_v5_selected_handles self_h
         JOIN pirate_v5_tokens tok ON tok.token_id = self_h.token_id
         WHERE self_h.community_id = ?
           AND self_h.subject_id = ?
           AND self_h.status = 'selected'`,
      )
      .bind(communityLower, options.subjectId),
  ];

  const includeTokensQuery = options.includeTokenRows && walletsLower.length > 0;
  if (includeTokensQuery) {
    const placeholders = walletsLower.map(() => "?").join(",");
    stmts.push(
      options.db
        .prepare(
          `SELECT tok.*
           FROM pirate_v5_tokens tok
           JOIN pirate_v4_tlds t ON lower(t.namespace_id) = tok.namespace_id
           WHERE t.retired = 0 AND tok.exported = 0 AND tok.superseded = 0 AND tok.owner IN (${placeholders})
           ORDER BY t.sort_order ASC, tok.tld ASC, tok.label ASC`,
        )
        .bind(...walletsLower),
    );
  }

  const batchResults = await options.db.batch(stmts);
  const scopeRows = (batchResults[0]?.results ?? []) as Array<{
    community_id: string;
    chain_id: number;
    registry: string;
    deployment_block: string;
  }>;
  if (scopeRows.length > 0 && options.scope) {
    const sr = scopeRows[0]!;
    if (
      sr.community_id.toLowerCase() !== communityLower ||
      Number(sr.chain_id) !== options.scope.chainId ||
      sr.registry.toLowerCase() !== getAddress(options.scope.registry).toLowerCase() ||
      String(sr.deployment_block) !== String(options.scope.deploymentBlock)
    ) {
      throw new V4RegistryError(
        "indexer_scope_mismatch",
        "claims DB (pirate_v5_db_scope) is bound to a different community, chain, registry, or deployment block",
      );
    }
  }

  const tipRows = (batchResults[1]?.results ?? []) as Array<{
    block_number: number;
    block_hash: string;
    block_timestamp: number;
  }>;
  const tip = tipRows[0] ?? null;
  const indexedBlockNumber = tip ? BigInt(tip.block_number) : null;
  const indexedBlockHash = tip ? (tip.block_hash.toLowerCase() as Hex) : null;
  const indexedBlockTimestamp = tip ? BigInt(tip.block_timestamp) : null;

  const activeTldRows = (batchResults[2]?.results ?? []) as Array<{
    tld: string;
    namespace_id: string;
    backfilled_block: string | null;
    authorization_json: string | null;
  }>;
  for (const row of activeTldRows) {
    if (row.authorization_json) {
      let parsed: { communityId?: unknown } | null = null;
      try {
        parsed = JSON.parse(row.authorization_json) as { communityId?: unknown };
      } catch {}
      if (
        parsed &&
        typeof parsed.communityId === "string" &&
        parsed.communityId.length === 66 &&
        parsed.communityId.toLowerCase() !== communityLower
      ) {
        throw new V4RegistryError(
          "indexer_scope_mismatch",
          "claims DB (pirate_v4_tlds) contains a TLD bound to another community",
        );
      }
    }
  }
  const unbackfilledTlds =
    indexedBlockNumber === null
      ? activeTldRows.map((t) => t.tld)
      : activeTldRows
          .filter(
            (t) =>
              t.backfilled_block === null ||
              !/^\d+$/.test(t.backfilled_block) ||
              BigInt(t.backfilled_block) < indexedBlockNumber,
          )
          .map((t) => t.tld);

  let indexUpToDate: boolean;
  if (options.workerFreshness) {
    const wf = options.workerFreshness;
    const workerRecent =
      wf.lastSyncOk &&
      wf.lastSyncCompletedAtMs !== null &&
      wf.nowMs >= wf.lastSyncCompletedAtMs &&
      wf.nowMs - wf.lastSyncCompletedAtMs <= wf.maxAgeMs;
    indexUpToDate =
      workerRecent &&
      indexedBlockNumber !== null &&
      indexedBlockHash !== null &&
      wf.lastSyncedBlockNumber !== null &&
      wf.lastSyncedBlockHash !== null &&
      indexedBlockNumber === wf.lastSyncedBlockNumber &&
      indexedBlockHash === wf.lastSyncedBlockHash.toLowerCase() &&
      unbackfilledTlds.length === 0;
  } else {
    indexUpToDate = options.indexUpToDateOverride ?? (indexedBlockNumber !== null && unbackfilledTlds.length === 0);
  }

  const wallNowSec = BigInt(Math.floor((options.nowMs ?? options.workerFreshness?.nowMs ?? Date.now()) / 1000));
  const effectiveNowSec =
    options.nowSec !== undefined
      ? options.nowSec
      : indexedBlockTimestamp !== null && indexedBlockTimestamp > wallNowSec
        ? indexedBlockTimestamp
        : wallNowSec;

  const { existing: sel, selectionRevision } = memberSelection(batchResults[3]!.results[0] as MemberSelectionRow);

  let primary: MemberPrimarySelectionViewV5 | null = null;
  if (sel && isActiveSelectedRow(sel)) {
    const walletSet = new Set(walletsLower);
    if (walletSet.has(sel.chosenWallet.toLowerCase())) {
      const candidateRows = ((batchResults[4]?.results ?? []) as RawSelectedHandleDbRow[])
        .map(mapRawSelectedHandle)
        .filter(isActiveSelectedRow);
      const chosenTok = ((batchResults[5]?.results ?? []) as IndexedTokenRow[])[0] ?? null;
      if (
        candidateRows.length > 0 &&
        chosenTok !== null &&
        classifyIndexedTokenStatus(chosenTok, effectiveNowSec) === "active"
      ) {
        const indexedState = {
          active: true,
          holder: getAddress(chosenTok.owner),
          tokenId: BigInt(chosenTok.token_id),
          recordVersion: BigInt(chosenTok.record_version),
        };
        const winner = await resolveWinningSelectedHandleV5(candidateRows, indexedState, options.isWalletLinked);
        if (winner && winner.subjectId === options.subjectId) {
          primary = {
            tld: winner.tld,
            label: winner.label,
            name: `${winner.label}.${winner.tld}`,
            shownName: formatShownName(winner.label, winner.tld),
            tokenId: winner.tokenId,
            generation: winner.generation,
            expectedRecordVersion: winner.expectedRecordVersion,
            chosenWallet: winner.chosenWallet,
            selectionRevision,
            chosenAtMs: winner.chosenAtMs,
          };
        }
      }
    }
  }

  const tokenRows = includeTokensQuery ? ((batchResults[6]?.results ?? []) as IndexedTokenRow[]) : [];

  return {
    indexedBlockNumber,
    indexedBlockHash,
    indexedBlockTimestamp,
    unbackfilledTlds,
    indexUpToDate,
    effectiveNowSec,
    selectionRevision,
    primary,
    tokenRows,
  };
}

/** List every Active and private Grace name held across all of a member's server-proven wallets
 * on this community's own active (non-retired) TLDs. Answers strictly from ONE atomic database
 * batch (ZERO chain RPC requests). Never lists foreign TLDs. Strictly read-only. */
export async function listMemberHoldingsV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec?: bigint;
  nowMs?: number;
  scope?: HoldingsDbScopeExpectationV5;
  workerFreshness?: HoldingsWorkerFreshnessV5;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  indexUpToDate?: boolean;
  indexedBlockNumber?: string | null;
}): Promise<MemberHoldingsViewV5> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const snapshot = await readAtomicMemberHoldingsSnapshotV5({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    includeTokenRows: true,
    scope: options.scope,
    workerFreshness: options.workerFreshness,
    nowSec: options.nowSec,
    nowMs: options.nowMs,
    isWalletLinked: options.isWalletLinked,
    indexUpToDateOverride: options.indexUpToDate,
    indexedBlockNumberOverride: options.indexedBlockNumber,
  });
  const indexedBlockNumber =
    options.indexedBlockNumber !== undefined
      ? options.indexedBlockNumber
      : snapshot.indexedBlockNumber !== null
        ? snapshot.indexedBlockNumber.toString()
        : null;
  const holdings: MemberHoldingItemV5[] = [];
  for (const tok of snapshot.tokenRows) {
    const status = classifyIndexedTokenStatus(tok, snapshot.effectiveNowSec);
    if (status === "released") continue;
    const isChosen =
      snapshot.primary !== null &&
      snapshot.primary.tld === tok.tld &&
      snapshot.primary.label === tok.label &&
      snapshot.primary.tokenId === String(tok.token_id) &&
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
    indexUpToDate: snapshot.indexUpToDate,
    indexedBlockNumber,
    wallets,
    selectionRevision: snapshot.selectionRevision,
    primary: snapshot.primary,
    holdings,
  };
}

/** Derive "You received a name" notifications from `pirate_v5_tokens` (one item per current
 * ownership period where the name arrived via external transfer, operator gift, or paid-by-other).
 * Answers strictly from ONE atomic database batch (ZERO chain RPC requests). */
export async function listMemberReceivedNamesV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec?: bigint;
  nowMs?: number;
  scope?: HoldingsDbScopeExpectationV5;
  workerFreshness?: HoldingsWorkerFreshnessV5;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  indexUpToDate?: boolean;
  indexedBlockNumber?: string | null;
}): Promise<MemberReceivedViewV5> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const walletSet = new Set(wallets.map((w) => w.toLowerCase()));
  const snapshot = await readAtomicMemberHoldingsSnapshotV5({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    includeTokenRows: true,
    scope: options.scope,
    workerFreshness: options.workerFreshness,
    nowSec: options.nowSec,
    nowMs: options.nowMs,
    isWalletLinked: options.isWalletLinked,
    indexUpToDateOverride: options.indexUpToDate,
    indexedBlockNumberOverride: options.indexedBlockNumber,
  });
  const indexedBlockNumber =
    options.indexedBlockNumber !== undefined
      ? options.indexedBlockNumber
      : snapshot.indexedBlockNumber !== null
        ? snapshot.indexedBlockNumber.toString()
        : null;
  const items: MemberReceivedItemV5[] = [];
  for (const tok of snapshot.tokenRows) {
    const status = classifyIndexedTokenStatus(tok, snapshot.effectiveNowSec);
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
      snapshot.primary !== null &&
      snapshot.primary.tld === tok.tld &&
      snapshot.primary.label === tok.label &&
      snapshot.primary.tokenId === String(tok.token_id) &&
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
    indexUpToDate: snapshot.indexUpToDate,
    indexedBlockNumber,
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
  const initialTldEpoch = tldEntry.enrollmentEpoch;

  // Review-15 Point 1: Read the subject's selection_revision BEFORE asking the chain so a
  // concurrent clear or retire+re-add arriving while the chain check is in flight is never undone.
  const { existing, walletRevision, selectionRevision: currentRev } =
    await readMemberSelection(options.db, options.communityId, options.subjectId);
  const revisionScope = [options.communityId.toLowerCase(), options.subjectId, walletRevision];
  if (options.expectedSelectionRevision !== undefined && options.expectedSelectionRevision !== currentRev) {
    throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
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
  const walletScope = [communityLower, options.subjectId, holderLower];
  if (await options.db.prepare(excludedPublicationWallet).bind(...walletScope).first()) {
    throw new PrimaryHandleError("wallet_not_linked", 403, "holding wallet is no longer linked to this account");
  }
  // A revision-less PUT could have been waiting in authentication since
  // before an unlink. After any delivery, require a fresh member readback.
  if (walletRevision !== null && options.expectedSelectionRevision === undefined) {
    throw new PrimaryHandleError("selection_conflict", 409, "read the current selection revision before choosing a primary");
  }
  const tokenIdStr = live.tokenId.toString();
  const generationStr = live.generation.toString();
  const recordVerStr = live.recordVersion.toString();
  const authorLower = options.authorId.toLowerCase();

  // Review-13 point 12: If another account sharing this wallet already holds the winning choice
  // for this exact name, report that explicitly instead of returning it as the caller's primary!
  const existingCandidates = await listSelectedHandlesForName(
    options.db,
    normalizedTld,
    normalizedLabel,
    options.communityId,
  );
  const existingWinner = await resolveWinningSelectedHandleV5(existingCandidates, live, options.isWalletLinked);
  if (existingWinner !== null && existingWinner.subjectId !== options.subjectId) {
    throw new PrimaryHandleError(
      "name_already_chosen",
      409,
      "another account using this wallet already chose this name",
    );
  }

  // Idempotent re-selection of the exact same active choice preserves `chosen_at_ms` tie-break position,
  // ONLY if neither the selection revision nor the TLD's enrollment_epoch changed during the chain read.
  if (
    existing &&
    existing.status === "selected" &&
    existing.namespaceId === namespaceLower &&
    existing.label === normalizedLabel &&
    existing.tokenId === tokenIdStr &&
    existing.expectedRecordVersion === recordVerStr &&
    existing.chosenWallet?.toLowerCase() === holderLower
  ) {
    const [latestSel, latestTld] = await Promise.all([
      readMemberSelection(options.db, options.communityId, options.subjectId),
      options.db
        .prepare("SELECT retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
        .bind(namespaceLower)
        .first<{ retired: number; enrollment_epoch: number }>(),
    ]);
    if (!latestTld || Number(latestTld.retired) === 1) {
      throw new PrimaryHandleError("unknown_tld", 404, `tld .${normalizedTld} is not an active community TLD`);
    }
    if (latestSel.selectionRevision !== currentRev || Number(latestTld.enrollment_epoch) !== initialTldEpoch) {
      throw new PrimaryHandleError("selection_conflict", 409, "selection revision or tld enrollment changed concurrently");
    }
    return {
      schema: "pirate.v5-primary-handle/1",
      selectionRevision: currentRev,
      primary: {
        tld: normalizedTld,
        label: normalizedLabel,
        name: `${normalizedLabel}.${normalizedTld}`,
        shownName: formatShownName(normalizedLabel, normalizedTld),
        tokenId: tokenIdStr,
        generation: generationStr,
        expectedRecordVersion: recordVerStr,
        chosenWallet: live.holder,
        selectionRevision: currentRev,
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
             SELECT ?, CASE WHEN changes()=1 AND EXISTS(
               SELECT 1 FROM pirate_v4_tlds WHERE lower(namespace_id)=? AND retired=0 AND enrollment_epoch=?
             ) AND NOT EXISTS (${excludedPublicationWallet}) AND ${unchangedWalletRevision} THEN 1 ELSE 0 END`,
          )
          .bind(guardId, namespaceLower, initialTldEpoch, ...walletScope, ...revisionScope),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    } else {
      await options.db.batch([
        options.db
          .prepare(
            `UPDATE pirate_v5_selected_handles
             SET author_id=?, status='selected', tld=?, namespace_id=?, label=?,
                 token_id=?, generation=?, expected_record_version=?, chosen_wallet=?,
                 selection_revision=selection_revision+1, chosen_at_ms=?, updated_at_ms=?, source_request_id=NULL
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
            now,
            now,
            communityLower,
            options.subjectId,
            existing.selectionRevision,
          ),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 AND EXISTS(
               SELECT 1 FROM pirate_v4_tlds WHERE lower(namespace_id)=? AND retired=0 AND enrollment_epoch=?
             ) AND NOT EXISTS (${excludedPublicationWallet}) AND ${unchangedWalletRevision} THEN 1 ELSE 0 END`,
          )
          .bind(guardId, namespaceLower, initialTldEpoch, ...walletScope, ...revisionScope),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("CHECK constraint failed") || msg.includes("UNIQUE constraint failed")) {
      const stillActiveTld = await options.db
        .prepare("SELECT retired, enrollment_epoch FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
        .bind(namespaceLower)
        .first<{ retired: number; enrollment_epoch: number }>();
      if (!stillActiveTld || Number(stillActiveTld.retired) === 1) {
        throw new PrimaryHandleError("unknown_tld", 404, `tld .${normalizedTld} is not an active community TLD`);
      }
      if (Number(stillActiveTld.enrollment_epoch) !== initialTldEpoch) {
        throw new PrimaryHandleError("selection_conflict", 409, "tld enrollment changed concurrently");
      }
      throw new PrimaryHandleError("selection_conflict", 409, "selection revision changed concurrently");
    }
    throw err;
  }

  // Post-write check against concurrent shared-wallet chooser race: never report as caller's primary
  // if another account with an earlier `chosen_at_ms` won the same wallet + name simultaneously.
  const postCandidates = await listSelectedHandlesForName(
    options.db,
    normalizedTld,
    normalizedLabel,
    options.communityId,
  );
  const postWinner = await resolveWinningSelectedHandleV5(postCandidates, live, options.isWalletLinked);
  if (postWinner !== null && postWinner.subjectId !== options.subjectId) {
    throw new PrimaryHandleError(
      "name_already_chosen",
      409,
      "another account using this wallet already chose this name",
    );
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
  const { existing, walletRevision, selectionRevision: currentRev } =
    await readMemberSelection(options.db, options.communityId, options.subjectId);
  const revisionScope = [options.communityId.toLowerCase(), options.subjectId, walletRevision];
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
             SELECT ?, CASE WHEN changes()=1 AND ${unchangedWalletRevision} THEN 1 ELSE 0 END`,
          )
          .bind(guardId, ...revisionScope),
        options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
      ]);
    } else {
      await options.db.batch([
        options.db
          .prepare(
            `UPDATE pirate_v5_selected_handles
             SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL,
                 generation=NULL, expected_record_version=NULL, chosen_wallet=NULL,
                 selection_revision=selection_revision+1, updated_at_ms=?, source_request_id=NULL
             WHERE community_id=? AND subject_id=? AND selection_revision=?`,
          )
          .bind(now, communityLower, options.subjectId, existing.selectionRevision),
        options.db
          .prepare(
            `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
             SELECT ?, CASE WHEN changes()=1 AND ${unchangedWalletRevision} THEN 1 ELSE 0 END`,
          )
          .bind(guardId, ...revisionScope),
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
  const { existing } = await readMemberSelection(db, communityId, subjectId);
  return existing?.selectionRevision ?? 0;
}

export { primaryChoiceDecisionDigest };

export async function readClaimPrimaryChoiceDecision(
  db: D1Database,
  requestId: Hex,
): Promise<"applied" | "skipped" | null> {
  const digest = primaryChoiceDecisionDigest(requestId);
  const row = await db
    .prepare(
      "SELECT observation_json FROM pirate_v4_claim_observations WHERE request_id = ? AND observation_digest = ?",
    )
    .bind(requestId.toLowerCase(), digest)
    .first<{ observation_json: string }>();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.observation_json) as { decision?: unknown };
    if (parsed.decision === "applied" || parsed.decision === "skipped") return parsed.decision;
  } catch {}
  return "skipped";
}

export function skipClaimChoiceStatement(
  db: D1Database,
  requestId: Hex,
  reason: string,
  now: number,
  unlessActiveQuote: Hex | null = null,
): D1PreparedStatement {
  const digest = primaryChoiceDecisionDigest(requestId);
  const payload = JSON.stringify({
    kind: "pirate.v5-primary-choice-decision/1",
    decision: "skipped",
    reason,
    decidedAtMs: now,
  });
  // A skipped wish is never evidence of consumption, even if recorded before settlement.
  return db
    .prepare(
      `INSERT OR IGNORE INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms)
       SELECT ?, ?, 'pending', ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM pirate_v5_primary_quotes WHERE choice_id = ? AND withdrawn = 0)`,
    )
    .bind(requestId.toLowerCase(), digest, payload, now, unlessActiveQuote);
}

async function recordClaimChoiceSkipped(db: D1Database, requestId: Hex, reason: string, now: number): Promise<void> {
  await skipClaimChoiceStatement(db, requestId, reason, now).run();
}

export type ClaimPrimaryChoiceOutcome =
  | { readonly outcome: "applied"; readonly reason: "applied" }
  | { readonly outcome: "skipped"; readonly reason: string }
  | { readonly outcome: "uncertain"; readonly reason: string };

/** Decide a confirmed primary wish at most once. Unavailable evidence leaves it
 * open for a later request or worker. Unlink can already have retired the wish. */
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
  /** Only positive evidence from this authenticated request, never from a stored claim. */
  requestSubject?: { subjectId: string; wallets?: readonly Address[] };
  claimTimeSelectionRevision: number;
  claimTimeTldEpoch?: number;
  sourceOptions: () => Promise<SharedV4SourceOptions>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  nowMs?: () => number;
}): Promise<ClaimPrimaryChoiceOutcome> {
  const now = (options.nowMs ?? Date.now)();
  const reqLower = options.requestId.toLowerCase() as Hex;

  const priorDecision = await readClaimPrimaryChoiceDecision(options.db, reqLower);
  if (priorDecision !== null) {
    return { outcome: "skipped", reason: `already_decided_${priorDecision}` };
  }

  const activeTlds = await listStoredTlds(options.db, { includeRetired: false });
  const tldEntry = activeTlds.find((t) => t.tld === options.tld.toLowerCase());
  if (!tldEntry) {
    await recordClaimChoiceSkipped(options.db, reqLower, "tld_retired", now);
    return { outcome: "skipped", reason: "tld_retired" };
  }
  if (options.claimTimeTldEpoch !== undefined && tldEntry.enrollmentEpoch !== options.claimTimeTldEpoch) {
    await recordClaimChoiceSkipped(options.db, reqLower, "tld_retired", now);
    return { outcome: "skipped", reason: "tld_retired" };
  }

  const { existing } = await readMemberSelection(options.db, options.communityId, options.subjectId);
  const currentRev = existing?.selectionRevision ?? 0;
  if (currentRev !== options.claimTimeSelectionRevision) {
    await recordClaimChoiceSkipped(options.db, reqLower, "selection_revision_changed", now);
    return { outcome: "skipped", reason: "selection_revision_changed" };
  }
  if (existing?.sourceRequestId?.toLowerCase() === reqLower) {
    await recordClaimChoiceSkipped(options.db, reqLower, "already_applied", now);
    return { outcome: "skipped", reason: "already_applied" };
  }

  // The live checker takes precedence over any proxy evidence. Absence from
  // a request's wallet list is not an authoritative unlink.
  if (options.isWalletLinked) {
    let linked: boolean;
    try {
      linked = await options.isWalletLinked(options.subjectId, options.recipient);
    } catch {
      return { outcome: "uncertain", reason: "wallet_link_unreadable" };
    }
    if (linked === false) {
      await recordClaimChoiceSkipped(options.db, reqLower, "recipient_wallet_unlinked", now);
      return { outcome: "skipped", reason: "recipient_wallet_unlinked" };
    }
    if (linked !== true) return { outcome: "uncertain", reason: "wallet_link_unreadable" };
  }

  // If the member has an existing selected handle on an active TLD, verify it on chain WITHOUT
  // treating an unreadable/failing chain check as absence!
  if (
    existing &&
    existing.status === "selected" &&
    existing.tld &&
    existing.label &&
    existing.chosenWallet &&
    activeTlds.some((t) => t.tld === existing.tld)
  ) {
    let existingWalletStillLinked = true;
    // The recipient already passed the checker. Reuse that decision for the same wallet.
    if (options.isWalletLinked && getAddress(existing.chosenWallet) !== getAddress(options.recipient)) {
      try {
        existingWalletStillLinked = await options.isWalletLinked(options.subjectId, existing.chosenWallet);
      } catch {
        return { outcome: "uncertain", reason: "wallet_link_unreadable" };
      }
    }
    if (existingWalletStillLinked) {
      let existingLive: LiveTokenAgreementV5;
      try {
        existingLive = await observeLiveNameSafeAndLatestV5(
          await options.sourceOptions(),
          existing.tld,
          existing.label,
        );
      } catch (err) {
        if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
        return { outcome: "uncertain", reason: "existing_choice_chain_unreadable" };
      }
      if (existingLive.disagreement) {
        return { outcome: "uncertain", reason: "existing_choice_unsettled" };
      }
      if (
        existingLive.active &&
        existingLive.holder &&
        getAddress(existingLive.holder) === getAddress(existing.chosenWallet) &&
        existingLive.tokenId?.toString() === existing.tokenId &&
        existingLive.recordVersion?.toString() === existing.expectedRecordVersion
      ) {
        await recordClaimChoiceSkipped(options.db, reqLower, "existing_valid_choice", now);
        return { outcome: "skipped", reason: "existing_valid_choice" };
      }
    }
  }

  if (
    !options.isWalletLinked &&
    (options.requestSubject?.subjectId !== options.subjectId ||
      !options.requestSubject.wallets?.some(wallet => wallet.toLowerCase() === options.recipient.toLowerCase()))
  ) {
    return { outcome: "uncertain", reason: "recipient_wallet_unproven" };
  }

  // Verify the newly claimed token is STILL active, held by `recipient`, at `recordVersion === 0n`
  // with safe+latest agreement (and if chain is unreadable or unsettled, decide nothing!).
  let live: LiveTokenAgreementV5;
  try {
    live = await observeLiveNameSafeAndLatestV5(
      await options.sourceOptions(),
      options.tld,
      options.label,
    );
  } catch (err) {
    if (err instanceof V4RegistryError && err.code === "indexer_scope_mismatch") throw err;
    return { outcome: "uncertain", reason: "claimed_token_chain_unreadable" };
  }
  if (live.disagreement) {
    return { outcome: "uncertain", reason: "claimed_token_unsettled" };
  }
  if (
    !live.active ||
    !live.holder ||
    getAddress(live.holder) !== getAddress(options.recipient) ||
    live.tokenId !== options.tokenId ||
    live.recordVersion !== 0n
  ) {
    await recordClaimChoiceSkipped(options.db, reqLower, "claimed_token_ineligible", now);
    return { outcome: "skipped", reason: "claimed_token_ineligible" };
  }

  // Do not overwrite if another account using this wallet already chose this name first.
  const existingForName = await listSelectedHandlesForName(
    options.db,
    tldEntry.tld,
    options.label.toLowerCase(),
    options.communityId,
  );
  const currentWinner = await resolveWinningSelectedHandleV5(existingForName, live, options.isWalletLinked);
  if (currentWinner !== null && currentWinner.subjectId !== options.subjectId) {
    await recordClaimChoiceSkipped(options.db, reqLower, "name_already_chosen", now);
    return { outcome: "skipped", reason: "name_already_chosen" };
  }

  const communityLower = options.communityId.toLowerCase();
  const namespaceLower = tldEntry.namespaceId.toLowerCase();
  const labelLower = options.label.toLowerCase();
  const holderLower = options.recipient.toLowerCase();
  const authorLower = options.authorId.toLowerCase();
  const decisionDigest = primaryChoiceDecisionDigest(reqLower);
  const appliedPayload = JSON.stringify({
    kind: "pirate.v5-primary-choice-decision/1",
    decision: "applied",
    reason: "applied",
    decidedAtMs: now,
  });
  const g1 = `cc1:${reqLower.slice(2, 18)}:${now}:${Math.random().toString(16).slice(2)}`;
  const g2 = `cc2:${reqLower.slice(2, 18)}:${now}:${Math.random().toString(16).slice(2)}`;

  // Atomically commit BOTH the primary selection write AND the immutable `"applied"` decision
  // observation in ONE batch so a claim can NEVER apply twice or apply after a concurrent clear/retire.
  try {
    const selectionStmt =
      options.claimTimeSelectionRevision === 0
        ? options.db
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
        : options.db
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
            );

    await options.db.batch([
      selectionStmt,
      options.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN changes()=1 AND EXISTS(
             SELECT 1 FROM pirate_v4_tlds WHERE lower(namespace_id)=? AND retired=0
               AND (? IS NULL OR enrollment_epoch = ?)
           ) AND NOT EXISTS (${excludedPublicationWallet}) THEN 1 ELSE 0 END`,
        )
        .bind(g1, namespaceLower, options.claimTimeTldEpoch ?? null, options.claimTimeTldEpoch ?? null,
          communityLower, options.subjectId, holderLower),
      options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(g1),
      options.db
        .prepare(
          `INSERT OR IGNORE INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms)
           VALUES(?, ?, 'consumed', ?, ?)`,
        )
        .bind(reqLower, decisionDigest, appliedPayload, now),
      options.db
        .prepare(
          `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
           SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
        )
        .bind(g2),
      options.db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(g2),
    ]);
    return { outcome: "applied", reason: "applied" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("CHECK constraint failed") || msg.includes("UNIQUE constraint failed")) {
      const already = await readClaimPrimaryChoiceDecision(options.db, reqLower);
      if (already !== null) {
        return { outcome: "skipped", reason: `already_decided_${already}` };
      }
      await recordClaimChoiceSkipped(options.db, reqLower, "concurrent_selection_or_retire", now);
      return { outcome: "skipped", reason: "concurrent_selection_or_retire" };
    }
    throw err;
  }
}

/** Read current active primary selection for a member strictly from ONE atomic database
 * batch (ZERO chain RPC requests). */
export async function getMemberPrimaryHandleV5(options: {
  db: D1Database;
  communityId: Hex;
  subjectId: string;
  recipient: Address;
  wallets?: readonly Address[];
  nowSec?: bigint;
  nowMs?: number;
  scope?: HoldingsDbScopeExpectationV5;
  workerFreshness?: HoldingsWorkerFreshnessV5;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  indexUpToDate?: boolean;
  indexedBlockNumber?: string | null;
}): Promise<{
  schema: "pirate.v5-primary-handle/1";
  indexUpToDate: boolean;
  indexedBlockNumber: string | null;
  selectionRevision: number;
  primary: MemberPrimarySelectionViewV5 | null;
}> {
  const wallets = normalizeServerWallets(options.recipient, options.wallets);
  const snapshot = await readAtomicMemberHoldingsSnapshotV5({
    db: options.db,
    communityId: options.communityId,
    subjectId: options.subjectId,
    wallets,
    includeTokenRows: false,
    scope: options.scope,
    workerFreshness: options.workerFreshness,
    nowSec: options.nowSec,
    nowMs: options.nowMs,
    isWalletLinked: options.isWalletLinked,
    indexUpToDateOverride: options.indexUpToDate,
    indexedBlockNumberOverride: options.indexedBlockNumber,
  });
  const indexedBlockNumber =
    options.indexedBlockNumber !== undefined
      ? options.indexedBlockNumber
      : snapshot.indexedBlockNumber !== null
        ? snapshot.indexedBlockNumber.toString()
        : null;
  return {
    schema: "pirate.v5-primary-handle/1",
    indexUpToDate: snapshot.indexUpToDate,
    indexedBlockNumber,
    selectionRevision: snapshot.selectionRevision,
    primary: snapshot.primary,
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
