/** Private D1 publication identity. Readiness is never reconstructed here.
 * The signed Bee owner is independent of the feed signing identity. */
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { LiveBroadcastView } from "../packages/community/live.ts";

interface Scope {
  communityId: string;
  setupId: string;
  accountId: string;
  hostWallet: string;
}
interface Claim { order: string; tx: string; batch: string; binding: string }
interface Selection { readonly paidOwner: string; readonly hostWallet: string }

export function paidWriterRecord(scope: Scope, owner: string, batchId: string, claim: Claim) {
  const schema = "pirate.live-paid-writer/1";
  const { order, tx, batch, binding } = claim;
  return { schema, batchId, digest: hashJson({ schema, ...scope, owner, order, tx, batch, binding }) };
}

export function invalidPaidWriter(): never {
  throw new CommunityError("live_paid_writer_invalid", 503);
}

/** Use the private row, even when the caller has only the public broadcast
 * view. Reject old hash-only rows instead of guessing a batch after restart. */
export async function readPaidLiveBatch(db: D1Database, view: LiveBroadcastView, selection: Selection) {
  const row = await db.prepare(
    `SELECT setup_id,account_id,broadcast_json FROM live_broadcasts
     WHERE community_id=? AND broadcast_id=?`,
  ).bind(view.communityId, view.id).first<Record<string, unknown>>();
  if (!row || row.setup_id !== view.setupId || row.account_id !== view.accountId) invalidPaidWriter();
  let stored;
  try { stored = JSON.parse(String(row.broadcast_json)); } catch { invalidPaidWriter(); }
  const claim = stored?.paidAdmission;
  const writer = claim?.writer;
  const word = (v: unknown) => typeof v === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
  if (stored?.id !== view.id || stored.communityId !== view.communityId ||
      stored.setupId !== view.setupId || stored.accountId !== view.accountId ||
      stored.mediaTransport !== "swarm" || writer?.schema !== "pirate.live-paid-writer/1" ||
      !word(writer.batchId) || claim.batch !== hashJson(writer.batchId) ||
      !word(claim.order) || !word(claim.tx) || !word(claim.binding)) invalidPaidWriter();
  const scope = { communityId: view.communityId, setupId: view.setupId,
    accountId: view.accountId, hostWallet: selection.hostWallet };
  const record = paidWriterRecord(scope, selection.paidOwner, writer.batchId, claim);
  if (writer.digest !== record.digest) invalidPaidWriter();
  // Bee's upload API takes the exact 32 bytes as unprefixed hex.
  return (writer.batchId as string).slice(2);
}
