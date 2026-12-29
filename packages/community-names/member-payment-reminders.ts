import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";
import type { Verified } from "./operator-policy-read.ts";
import { digest } from "./member-payment-store.ts";
import { agreed, tokenState, type Enrollment } from "./member-payment-terms.ts";
import { openReadOnlyClaimsDb } from "./tld-store.ts";
import { requireV4, sharedNamespaceIdFor } from "./v4-codec.ts";
import type { PinnedV4Reader } from "./v4-source.ts";
import { parseNameLabel } from "./name-label.ts";

export type Deployment = { communityId: Hex; chainId: number; registry: Address; deploymentBlock: string };
export function enrollments(path: string, scope: Deployment, entranceLabel: (tld: string) => string | null) {
  const db = openReadOnlyClaimsDb(path);
  try {
    requireV4(db.assertScopeMatches(scope), "indexer_scope_mismatch");
    return db.listTlds().map(({ tld, namespaceId, enrollmentEpoch, backfilledBlock }) => {
      requireV4(namespaceId === sharedNamespaceIdFor(tld), "indexer_scope_mismatch");
      const label = entranceLabel(tld);
      const entrance = label === null ? null : parseNameLabel(label)?.ascii;
      requireV4(entrance !== undefined, "invalid_config");
      return { tld, namespaceId, enrollmentEpoch, entrance, backfilledBlock };
    });
  } finally {
    db.close();
  }
}

export function selection(path: string, scope: Deployment, subject: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare(`SELECT selection_revision FROM pirate_v5_selected_handles
      WHERE community_id=? AND subject_id=?`).get(scope.communityId, subject);
    return Number(row?.selection_revision ?? 0);
  } finally {
    db.close();
  }
}

type Indexed = { token_id: string; namespace_id: Hex; owner: Address; tld: string; generation: string;
  expires_at: string; label: string; record_version: string; name_key: Hex };

export function holdings(path: string, scope: Deployment, wallets: Address[]) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const cursor = db.prepare(`SELECT CAST(block_number AS TEXT) AS height,block_hash FROM pirate_v5_indexed_blocks
      WHERE community_id=? AND chain_id=? AND registry=? AND deployment_block=? ORDER BY block_number DESC LIMIT 1`)
      .get(scope.communityId, scope.chainId, scope.registry.toLowerCase(), scope.deploymentBlock);
    const tokens = db.prepare(`SELECT token_id,namespace_id,owner,tld,generation,CAST(expires_at AS TEXT) AS expires_at,
        label,record_version,name_key FROM pirate_v5_tokens
      WHERE exported=0 AND superseded=0 AND owner IN (SELECT value FROM json_each(?)) ORDER BY token_id`)
      .all(JSON.stringify(wallets.map(w => w.toLowerCase()))) as unknown as Indexed[];
    return { cursor, tokens };
  } finally {
    db.close();
  }
}

const day = 86_400n;
function threshold(expiry: bigint, end: bigint, now: bigint) {
  if (now >= end || expiry - now > 30n * day) return null;
  return now >= expiry ? "grace" : expiry - now <= 7n * day ? "7d" : "30d";
}

export async function reminders(v: Verified, latest: PinnedV4Reader, scope: Deployment, subjectId: string,
  rows: (Enrollment & { backfilledBlock: bigint | null })[], index: ReturnType<typeof holdings>) {
  const { number, hash } = v.reader.block;
  const unknown = { indexUpToDate: false, reminders: null };
  if (index.cursor?.height !== String(number) || index.cursor.block_hash !== hash ||
      rows.some(row => row.backfilledBlock === null || row.backfilledBlock < number)) return unknown;
  const result = [];
  for (const item of index.tokens) {
    const row = rows.find(e => e.tld === item.tld);
    if (!row) continue;
    const tokenId = BigInt(item.token_id);
    const state = await agreed(v, latest, async reader => {
      const token = await tokenState(v, reader, tokenId);
      if (!token) return null;
      const boundary = threshold(token.expiry, token.graceEnd, reader.block.timestamp);
      return { token, boundary };
    });
    if (!state || state.token.namespaceId !== row.namespaceId || item.namespace_id !== row.namespaceId ||
        state.token.nameKey !== item.name_key || state.token.label !== item.label ||
        state.token.generation !== BigInt(item.generation) || state.token.recordVersion !== BigInt(item.record_version) ||
        state.token.expiry !== BigInt(item.expires_at)) return unknown;
    const { token, boundary } = state;
    if (!boundary) continue;
    if (token.registrant !== getAddress(item.owner) || !token.availableYears.length) return unknown;
    const key = digest([subjectId, scope.communityId, row.enrollmentEpoch, scope.chainId, scope.registry,
      tokenId, token.generation, token.expiry]);
    result.push({ ...token, key, threshold: boundary, tld: row.tld });
  }
  return { indexUpToDate: true, reminders: result };
}
