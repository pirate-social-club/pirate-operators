import { bytes32, hashJson, insist } from "../community/common.ts";
import type { RewardOfferInput } from "./contracts.ts";
import { anchorWallet, openingCommitment, type ManagedAnchorReader } from "./group-anchors.ts";
import { reserveChange } from "./group-reserve.ts";
import { groupTerms, sealCommitment, type GroupSource } from "./quicknet.ts";
import type { OfferRow, RewardStore } from "./store.ts";
import { rewardAmount } from "./validation.ts";

type Terms = Omit<RewardOfferInput, "purchaseHash">;
export interface Slot {
  program_id: string;
  offer_id: string;
  commitment: string;
  opening_nonce: string;
  seal_nonce: string;
  opening_hash: string | null;
  seal_hash: string | null;
  disposed: number;
}
const sender = (store: RewardStore) => anchorWallet(store.profile);
export const current = (store: RewardStore) => store.statement(
  `SELECT s.*, EXISTS(
     SELECT 1 FROM reward_offers o WHERE o.program_id=s.program_id AND o.offer_id=s.offer_id
       AND o.state='no_prize' AND json_extract(o.settlement_evidence,'$.schema')='pirate.group-missed/1'
       AND json_extract(o.settlement_evidence,'$.commitment')=s.commitment
       AND json_extract(o.settlement_evidence,'$.first.nonce')=s.opening_nonce
       AND json_extract(o.settlement_evidence,'$.second.nonce')=s.seal_nonce
   ) AS disposed FROM reward_anchor_slots s WHERE sender=?`, sender(store),
).first<Slot>();

// Claim the pair before returning anything that can be published. A retry
// reads the same plan. Losing a callback or missing a deadline never frees it.
export async function reservePair(
  store: RewardStore, terms: Terms, next: () => Promise<string>, now: () => number,
  /** Managed sender only: the signed opening, stored in the same batch as the pair. */
  signed?: (commitment: string, nonce: string) => Promise<D1PreparedStatement>,
) {
  const commitment = openingCommitment(hashJson(store.profile), terms);
  return store.atomic(async () => {
    const prior = await current(store);
    if (prior && !prior.seal_hash && !prior.disposed) {
      insist(prior.program_id === store.program && prior.offer_id === terms.offerId &&
        prior.commitment === commitment, "reward_anchor_busy", 409);
      // The signed opening is already durable. A retry resends it, never signs again.
      if (signed) return {
        value: { commitment, openingNonce: prior.opening_nonce, sealNonce: prior.seal_nonce },
        statements: [],
      };
      // After inclusion recover with attach(receipt), never reissue the opening.
      insist(!prior.opening_hash && await next() === prior.opening_nonce &&
        now() < terms.opensAt, "reward_anchor_nonce", 409);
      return {
        value: { commitment, openingNonce: prior.opening_nonce, sealNonce: prior.seal_nonce },
        statements: [],
      };
    }
    const duplicate = await store.statement(
      "SELECT 1 FROM reward_offers WHERE program_id=? AND (offer_id=? OR (drawing_id=? AND song_key=?))",
      store.program, terms.offerId, terms.drawingId, terms.songKey,
    ).first();
    insist(!duplicate, "reward_duplicate_group_draw", 409);
    const openingNonce = await next();
    const n = rewardAmount(openingNonce);
    insist((!prior || n > rewardAmount(prior.seal_nonce)) && n + 1n < (1n << 64n) - 1n,
      "reward_anchor_nonce", 409);
    const sealNonce = String(n + 1n);
    insist(now() < terms.opensAt, "reward_attachment_late", 409);
    return {
      value: { commitment, openingNonce, sealNonce },
      statements: [store.statement(
        `INSERT INTO reward_anchor_slots(sender,program_id,offer_id,commitment,opening_nonce,seal_nonce)
         VALUES(?,?,?,?,?,?) ON CONFLICT(sender) DO UPDATE SET
          program_id=excluded.program_id, offer_id=excluded.offer_id, commitment=excluded.commitment,
          opening_nonce=excluded.opening_nonce, seal_nonce=excluded.seal_nonce,
          opening_hash=NULL, seal_hash=NULL`,
        sender(store), store.program, terms.offerId, commitment, openingNonce, sealNonce,
      ), ...(signed ? [await signed(commitment, openingNonce)] : [])],
    };
  });
}

// Both transitions run in the same revision-guarded batch as the offer change.
export async function bindOpening(store: RewardStore, input: RewardOfferInput, nonce: string,
  next: () => Promise<string>, now: () => number) {
  const slot = await current(store);
  insist(slot && !slot.disposed && slot.program_id === store.program && slot.offer_id === input.offerId &&
    slot.commitment === openingCommitment(hashJson(store.profile), input) &&
    slot.opening_nonce === nonce && !slot.opening_hash && !slot.seal_hash,
    "reward_anchor_slot", 409);
  // A funding audit or a guarded retry may have taken place since admission.
  insist(await next() === slot.seal_nonce, "reward_anchor_nonce", 409);
  insist(now() < input.opensAt, "reward_attachment_late", 409);
  // Nothing may attach once the seal nonce carries a stored transaction.
  if (store.profile.drawingWallet !== undefined) insist(!await store.statement(
    "SELECT 1 FROM reward_drawing_intents WHERE sender=? AND nonce=?", sender(store), slot.seal_nonce,
  ).first(), "reward_anchor_slot", 409);
  return store.statement("UPDATE reward_anchor_slots SET opening_hash=? WHERE sender=?",
    bytes32(input.purchaseHash), sender(store));
}

export async function bindSeal(store: RewardStore, id: string, openingHash: string,
  seal: { transactionHash: string; nonce: string }) {
  const slot = await current(store);
  insist(slot && !slot.disposed && slot.program_id === store.program && slot.offer_id === id &&
    slot.opening_hash === openingHash && slot.seal_nonce === seal.nonce && !slot.seal_hash,
    "reward_anchor_slot", 409);
  return store.statement("UPDATE reward_anchor_slots SET seal_hash=? WHERE sender=?",
    bytes32(seal.transactionHash), sender(store));
}

// A closed roster has exactly one valid seal. Without a local closed roster
// (and, for a managed sender, our own stored seal intent proving closure came
// before the nonce was spent), return undefined so a timely on-chain seal is kept.
async function onlySeal(
  store: RewardStore, input: RewardOfferInput, row: OfferRow | null, slot: Slot,
) {
  if (row?.state !== "closed") return undefined;
  const snapshot = await store.statement(
    "SELECT snapshot_hash FROM reward_closure_snapshots WHERE program_id=? AND offer_id=?",
    store.program, input.offerId,
  ).first<string>("snapshot_hash");
  insist(row.entries_json && snapshot, "reward_disposition_conflict", 409);
  const commitment = sealCommitment(store.profile, input, row.entries_json, snapshot);
  if (store.profile.drawingWallet !== undefined) {
    const intent = await store.statement(
      "SELECT kind,commitment FROM reward_drawing_intents WHERE sender=? AND nonce=?",
      sender(store), slot.seal_nonce,
    ).first<{ kind: string; commitment: string }>();
    if (intent?.kind !== "seal" || intent.commitment !== commitment) return undefined;
  }
  return commitment;
}

// The terminal offer is the durable disposition, including for an opening
// never attached. Preserve the nonce floor and never label a spend as a seal.
export async function resolveMissed(
  store: RewardStore, source: GroupSource, input: RewardOfferInput, nextHash: string, now: () => number,
) {
  const { beforeMs, prize } = groupTerms(store.profile, input);
  const profileHash = hashJson(store.profile);
  const commitment = openingCommitment(profileHash, input);
  const inputHash = hashJson(input);
  const id = input.offerId;
  const schema = "pirate.group-missed/1";
  const managed = store.profile.drawingWallet !== undefined;
  return store.atomic(async () => {
    const row = await store.statement(
      "SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?", store.program, id,
    ).first<OfferRow>();
    if (row?.state === "no_prize" && row.settlement_evidence) {
      const prior = JSON.parse(row.settlement_evidence);
      insist(prior.schema === schema && prior.commitment === commitment &&
        row.input_hash === inputHash && prior.first.transactionHash === input.purchaseHash &&
        prior.second.transactionHash === nextHash, "reward_disposition_conflict", 409);
      return { value: prior, statements: [] };
    }
    const slot = await current(store);
    insist(slot && slot.program_id === store.program && slot.offer_id === id &&
      slot.commitment === commitment && !slot.seal_hash && !slot.disposed &&
      ((managed && row) || now() >= beforeMs), "reward_anchor_slot", 409);
    if (row) {
      const purchase = JSON.parse(row.purchase_evidence);
      insist((row.state === "open" || row.state === "closed") && !row.settlement_evidence &&
        row.input_hash === inputHash && row.purchase_hash === input.purchaseHash &&
        slot.opening_hash === input.purchaseHash && purchase.receiptHash === input.purchaseHash &&
        purchase.mode === "quicknet-6343" && purchase.holdAtomic === String(prize) &&
        purchase.releasedAt === undefined && !await store.statement(
          "SELECT 1 FROM reward_credits WHERE program_id=? AND offer_id=?", store.program, id,
        ).first(), "reward_disposition_conflict", 409);
    } else insist(!slot.opening_hash, "reward_anchor_slot", 409);
    const { verifyReleased } = source as GroupSource & Partial<ManagedAnchorReader>;
    insist(managed ? verifyReleased : source.verifyMissed, "reward_sources_not_qualified", 503);
    const proof = managed
      ? await verifyReleased!(input.purchaseHash, nextHash, {
        cutoffAt: input.cutoffAt, beforeMs, seal: await onlySeal(store, input, row, slot) })
      : await source.verifyMissed!(input.purchaseHash, nextHash, beforeMs);
    insist(proof.first.transactionHash === input.purchaseHash && proof.second.transactionHash === nextHash &&
      proof.first.nonce === slot.opening_nonce && proof.second.nonce === slot.seal_nonce &&
      (!row || (proof.first.status === "0x1" && proof.first.timestampMs < input.opensAt)) &&
      (managed || proof.second.timestampMs >= beforeMs) && BigInt(proof.nextNonce) > BigInt(slot.seal_nonce),
      "reward_anchor_disposition", 409);
    const reason = !row ? "missed_opening" : row.state === "open" ? "missed_close" : "missed_seal";
    const value = {
      schema, reason, profileHash, commitment, inputHash, chainId: 6343, sender: sender(store),
      beforeMs, resolvedAt: now(), releasedAtomic: row ? String(prize) : "0", ...proof,
    };
    const audit = JSON.stringify(value);
    const statements = row ? [
      store.statement(
        `UPDATE reward_offers SET state='no_prize',payout_atomic='0',remainder_atomic='0',
         settlement_evidence=?,purchase_evidence=json_set(purchase_evidence,'$.missed',?)
         WHERE program_id=? AND offer_id=?`, audit, reason, store.program, id),
      await reserveChange(store, -prize),
    ] : [store.statement(
      `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,
        purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,payout_atomic,
        remainder_atomic,settlement_evidence) VALUES(?,?,?,?,?,?,?,'[]',?,?,'no_prize','0','0',?)`,
      store.program, id, input.drawingId, input.songKey, input.opensAt, input.cutoffAt,
      input.purchaseHash, inputHash, JSON.stringify({ mode: "quicknet-6343", missed: reason,
        resultSources: input.resultSources, holdAtomic: "0" }), audit,
    )];
    return { value, statements };
  });
}
