import { keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { bytes32, CommunityError, hashJson, insist } from "../community/common.ts";
import type { RewardOfferInput, RewardSources } from "./contracts.ts";
import {
  DRAWING_GAS, DRAWING_MAX_FEE_PER_GAS, DRAWING_REPLACEMENT_MAX_FEE_PER_GAS, type DrawingIntent, type DrawingSender,
} from "./drawing-sender.ts";
import { anchorWallet, isSealWord, missedMarker, type AnchorSight, type ManagedAnchorReader } from "./group-anchors.ts";
import { backing, reserveChange } from "./group-reserve.ts";
import { current, type Slot } from "./group-slots.ts";
import { offerInput, offerView, RewardOffers } from "./offers.ts";
import { groupTerms, type GroupSource } from "./quicknet.ts";
import type { OfferRow, RewardStore } from "./store.ts";
import { rewardId, rewardTime } from "./validation.ts";

/** A new drawing opens no sooner than this. Retries of a stored one are exempt. */
export const DRAWING_MIN_LEAD_MS = 30 * 60 * 1000;
/** Nobody can cancel a drawing, and no other opens before it ends, so a mistyped
 * month is refused. */
export const DRAWING_MAX_AHEAD_MS = 14 * 24 * 60 * 60 * 1000;
/** The longest expected gap between scheduled ticks. */
export const DRAWING_TICK_MS = 60 * 1000;
const POLL_MS = 5000;
const BLOCKED_POLL_MS = 30000;
const MAX_WAIT_MS = 60 * 60 * 1000;

type Terms = DrawingIntent["terms"];
type Kind = DrawingIntent["kind"];
interface Stored {
  nonce: string;
  offer_id: string;
  kind: Kind;
  commitment: string;
  hash: string;
  raw: string;
  prepared_at: number;
}
export interface DrawingStatus {
  gas?: { address: string; remaining: number | null };
  phase: "idle" | "opening" | "open" | "sealing" | "sealed" | "settled" | "missed" | "blocked";
  reason?: "seal_on_chain";
  offerId?: string;
  songKey?: string;
  opensAt?: number;
  cutoffAt?: number;
  sealBeforeMs?: number;
  next: "open" | "close" | "recover" | "settle" | "wait";
  retryAfterMs?: number;
}

function isTimelySealOnChain(
  seen: AnchorSight,
  cutoffAt: number,
  beforeMs: number,
) {
  return !!seen.proof && seen.proof.status === "0x1" &&
    seen.proof.timestampMs >= cutoffAt && seen.proof.timestampMs < beforeMs &&
    isSealWord(seen.anchor);
}
export type DrawingRequest = Pick<RewardOfferInput, "offerId" | "songKey" | "opensAt" | "cutoffAt">;

/** Same rounding as groupTerms, which rejects any other round. */
function drawingRound(cutoffAt: number, delayMs: number) {
  return String(1n + (BigInt(rewardTime(cutoffAt + delayMs)) - 1692803367000n + 2999n) / 3000n);
}

/** Bind the returned bytes to this nonce and data before they become durable. */
async function checkSigned(signed: { hash: string; raw: string }, wallet: string, nonce: string, data: string,
  maxFee: bigint = DRAWING_MAX_FEE_PER_GAS) {
  const code = "reward_drawing_transaction";
  insist(typeof signed?.raw === "string" && /^0x02(?:[0-9a-f]{2}){1,512}$/.test(signed.raw), code, 503);
  const raw = signed.raw as `0x02${string}`;
  let tx, from;
  try {
    tx = parseTransaction(raw);
    from = await recoverTransactionAddress({ serializedTransaction: raw });
  } catch {
    // Parser errors can quote their input. Keep signed bytes out of them.
    throw new CommunityError(code, 503);
  }
  insist(signed.hash === keccak256(raw) && from.toLowerCase() === wallet &&
    tx.chainId === 6343 && BigInt(tx.nonce ?? 0) === BigInt(nonce) &&
    tx.to?.toLowerCase() === wallet && (tx.value ?? 0n) === 0n && tx.data === data &&
    !tx.accessList?.length && tx.gas !== undefined && tx.gas <= DRAWING_GAS &&
    tx.maxFeePerGas !== undefined && tx.maxFeePerGas <= maxFee, code, 503);
}

/**
 * One service-held sender, one drawing at a time. Every step derives from
 * stored rows and canonical chain reads, so any request may resume any
 * interruption. A nonce is signed once; recovery resends the stored bytes. The
 * one exception repeats a stored transaction at a higher fee cap, while the
 * base fee is above the first. Either may be mined: both carry the same data.
 */
export class ManagedDrawings {
  readonly store: RewardStore;
  readonly offers: RewardOffers;
  readonly now: () => number;
  readonly wallet: string;
  readonly source: GroupSource & ManagedAnchorReader;
  readonly signer: DrawingSender;
  constructor(store: RewardStore, sources: RewardSources, now: () => number = Date.now) {
    insist(store.profile.drawingWallet !== undefined, "reward_route_not_found", 404);
    const source = sources.quicknet as (GroupSource & Partial<ManagedAnchorReader>) | undefined;
    insist(source?.sight && source.spender && source.verifyReleased && sources.closure, "reward_sources_not_qualified", 503);
    insist(source.drawingSender, "reward_drawing_sender_unavailable", 503);
    this.store = store;
    this.wallet = anchorWallet(store.profile);
    this.source = source as GroupSource & ManagedAnchorReader;
    this.signer = source.drawingSender;
    this.offers = new RewardOffers(store, sources, now);
    this.now = now;
  }

  private stored(nonce: string) {
    return this.store.statement(
      "SELECT * FROM reward_drawing_intents WHERE sender=? AND nonce=?", this.wallet, nonce,
    ).first<Stored>();
  }
  private async terms(id: string) {
    const json = await this.store.statement(
      "SELECT terms_json FROM reward_drawing_intents WHERE program_id=? AND offer_id=? AND kind='open'",
      this.store.program, id,
    ).first<string>("terms_json");
    return json === null ? null : JSON.parse(json) as Terms;
  }
  private row(id: string) {
    return this.store.statement(
      "SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?", this.store.program, id,
    ).first<OfferRow>();
  }

  async open(request: DrawingRequest, published: () => Promise<boolean>): Promise<DrawingStatus> {
    const policy = this.store.profile.quicknet;
    insist(policy, "reward_quicknet_profile", 503);
    const id = rewardId(request.offerId);
    const terms: Terms = {
      offerId: id, drawingId: drawingRound(request.cutoffAt, policy.delayMs),
      songKey: bytes32(request.songKey), opensAt: rewardTime(request.opensAt),
      cutoffAt: rewardTime(request.cutoffAt), ticketIds: [],
      resultSources: [this.store.profile.resultSourceHash],
    };
    const prior = await this.terms(id);
    if (prior) insist(hashJson(prior) === hashJson(terms), "reward_offer_conflict", 409);
    else {
      insist(terms.opensAt - this.now() >= DRAWING_MIN_LEAD_MS, "reward_drawing_lead", 409);
      insist(terms.cutoffAt - this.now() <= DRAWING_MAX_AHEAD_MS, "reward_drawing_too_far", 409);
      insist(await published(), "reward_song_not_published", 409);
      // A sealed drawing frees the pair, but opening over it would hide an
      // unsettled one from the operator.
      const slot = await current(this.store);
      const last = slot && slot.offer_id !== id ? await this.row(slot.offer_id) : null;
      insist(!slot || slot.offer_id === id || slot.disposed ||
        last?.state === "settled" || last?.state === "no_prize", "reward_anchor_busy", 409);
      // Refuse an unfunded prize before a nonce is spent. Attachment holds it.
      const { prize } = groupTerms(this.store.profile, terms);
      await reserveChange(this.store, prize, await backing(this.store, this.source.chain));
      await this.offers.reserveOpening(terms, (pinned, commitment, nonce) =>
        this.sign("open", nonce, commitment, pinned));
    }
    await this.advance(id);
    return this.status(id);
  }

  async act(action: "close" | "recover" | "settle", offerId: string): Promise<DrawingStatus> {
    const id = rewardId(offerId);
    const terms = await this.terms(id);
    insist(terms, "reward_drawing_not_found", 404);
    if (action === "close") insist(this.now() >= terms.cutoffAt, "reward_cutoff_not_reached", 409);
    await this.advance(id);
    if (action === "settle") {
      const row = await this.row(id);
      insist(row, "reward_entries_not_closed", 409);
      if (!JSON.parse(row.purchase_evidence).missed) await this.offers.settle(id);
    }
    return this.status(id);
  }

  /**
   * One scheduled pass over the drawing an operator already opened: attach,
   * close, seal, recover or settle, whichever is due. It never opens one.
   * Safe beside operator requests and other ticks. A refusal is thrown with
   * its code and changes nothing, so the next tick simply tries again.
   */
  async tick(): Promise<DrawingStatus> {
    const slot = await current(this.store);
    if (slot && slot.program_id === this.store.program && await this.terms(slot.offer_id)) {
      await this.advance(slot.offer_id);
      const row = await this.row(slot.offer_id);
      if (row?.state === "closed" && row.settlement_evidence &&
        this.now() >= groupTerms(this.store.profile, offerInput(offerView(row))).reveal)
        await this.offers.settle(slot.offer_id);
    }
    return this.state();
  }

  /** Takes every step the clock and chain already allow. Never settles. */
  private async advance(id: string): Promise<void> {
    const slot = await current(this.store);
    if (!slot || slot.program_id !== this.store.program || slot.offer_id !== id ||
      slot.seal_hash || slot.disposed) return;
    const terms = await this.terms(id);
    if (!terms) return;
    const { beforeMs } = groupTerms(this.store.profile, terms);
    let row = await this.row(id), purchaseHash = row?.purchase_hash;
    if (!row) {
      // Even after opensAt the opening nonce must be spent to free the pair.
      const first = await this.outcome(slot.opening_nonce);
      if (!first.proof) {
        if (first.state === "absent" && first.ours && await this.raiseFee(slot.opening_nonce, terms))
          await this.send(slot.opening_nonce);
        return;
      }
      if (this.now() <= terms.opensAt && first.ours && first.proof.status === "0x1")
        await this.offers.attach({ ...terms, purchaseHash: first.proof.transactionHash });
      if (this.now() < beforeMs) return;
      purchaseHash = first.proof.transactionHash;
    } else if (row.state === "open" && this.now() >= terms.cutoffAt && this.now() < beforeMs) {
      const ahead = await this.outcome(slot.seal_nonce);
      if (isTimelySealOnChain(ahead, terms.cutoffAt, beforeMs))
        throw new CommunityError("reward_seal_found_on_chain", 409);
      // Only positive proof that the seal nonce is unused allows closing.
      if (ahead.state !== "absent") {
        if (!ahead.proof) return;
      } else {
        await this.offers.close(id);
        row = await this.store.offer(id);
      }
    }
    const second = await this.outcome(slot.seal_nonce);
    if (!second.proof) {
      if (second.state === "absent" && (second.ours ? await this.raiseFee(slot.seal_nonce, terms)
        : await this.signSecond(slot, terms, row, beforeMs, second.safeMs))) await this.send(slot.seal_nonce);
      return;
    }
    // Whoever sent it, a timely transaction carrying the frozen commitment is
    // the seal. Anything else is released only on complete proof that it cannot be one.
    const { status, timestampMs, transactionHash } = second.proof;
    const expectedSeal = row?.state === "closed" ? (await this.offers.sealPlan(id)).commitment : undefined;
    if (expectedSeal && status === "0x1" && timestampMs >= terms.cutoffAt &&
      timestampMs < beforeMs && second.anchor === expectedSeal)
      await this.offers.confirmSeal(id, transactionHash);
    else if (isTimelySealOnChain(second, terms.cutoffAt, beforeMs) &&
      (!expectedSeal || (await this.stored(slot.seal_nonce))?.kind !== "seal"))
      throw new CommunityError("reward_seal_found_on_chain", 409);
    else await this.offers.resolveMissed({ ...terms, purchaseHash: purchaseHash! }, transactionHash);
  }

  /** What safely spent a nonce. Resends our stored bytes if nothing has. */
  private async outcome(nonce: string): Promise<AnchorSight & { ours: boolean }> {
    const stored = await this.stored(nonce);
    const seen = await this.source.sight(nonce, stored?.hash);
    if (seen.state === "absent" && stored) await this.send(nonce);
    if (seen.state !== "foreign") return { ...seen, ours: !!stored };
    const hash = await this.source.spender(nonce);
    insist(hash, "reward_anchor_history", 503);
    const spent = await this.source.sight(nonce, hash);
    // Bytes we outbid carry the same data, and still count when they are mined.
    return { ...spent, ours: !!stored && (hash === stored.hash || spent.anchor === stored.commitment) };
  }

  /** The seal, or the missed marker once no timely seal can exist. Called only
   * for a nonce with nothing stored: a stored seal never becomes a marker. */
  private async signSecond(slot: Slot, terms: Terms, row: OfferRow | null, beforeMs: number, safeMs: number) {
    const id = terms.offerId, nonce = slot.seal_nonce;
    const seal = row?.state === "closed" && this.now() < beforeMs;
    // Safe time only advances, so a marker signed after it passes the deadline
    // cannot itself be mined before it. An unattached pair waits as well.
    if (!seal && (this.now() < beforeMs || safeMs < beforeMs)) return false;
    const commitment = seal ? (await this.offers.sealPlan(id)).commitment
      : missedMarker(hashJson(this.store.profile), id, slot.commitment);
    await this.store.atomic(async () => {
      if (await this.stored(nonce)) return { value: null, statements: [] };
      const pair = await current(this.store), latest = await this.row(id);
      insist(pair && pair.offer_id === id && pair.seal_nonce === nonce &&
        !pair.seal_hash && !pair.disposed && latest?.state === row?.state &&
        !latest?.settlement_evidence && (!seal || this.now() < beforeMs), "reward_drawing_changed", 409);
      insist(await this.source.nextNonce() === nonce, "reward_anchor_nonce", 409);
      return { value: null, statements: [
        await this.sign(seal ? "seal" : "miss", nonce, commitment, terms)] };
    });
    return true;
  }

  /** Outbids our own stored transaction once the base fee has passed its cap.
   * Without this the nonce, and the prize behind it, wait for the fee to fall. */
  private async raiseFee(nonce: string, terms: Terms) {
    const old = await this.stored(nonce);
    if (!old || !this.signer.outpriced ||
      !await this.signer.outpriced({ hash: old.hash, raw: old.raw })) return false;
    let signed;
    try {
      signed = await this.prepare({ programId: this.store.program, offerId: old.offer_id, kind: old.kind,
        nonce, commitment: old.commitment, terms, replaces: old.hash }, DRAWING_REPLACEMENT_MAX_FEE_PER_GAS);
    } catch (error) {
      // Another caller raised it first. Send what is stored now.
      if ((await this.stored(nonce))?.hash !== old.hash) return true;
      throw error;
    }
    await this.store.atomic(async () => ({ value: null, statements: [this.store.statement(
      "UPDATE reward_drawing_intents SET hash=?,raw=? WHERE sender=? AND nonce=? AND hash=?",
      signed.hash, signed.raw, this.wallet, nonce, old.hash,
    )] }));
    // The first hash leaves the table here, and may still be the one mined.
    console.warn(JSON.stringify({ event: "reward_drawing_fee_raised", offerId: old.offer_id,
      kind: old.kind, replaced: old.hash, hash: signed.hash }));
    return true;
  }

  private async prepare(intent: DrawingIntent, maxFee?: bigint) {
    let signed;
    try {
      signed = await this.signer.prepare(intent);
    } catch (error) {
      // Refusal codes are safe to show. Anything else may quote its input.
      if (error instanceof CommunityError) throw new CommunityError(error.code, error.status);
      throw new CommunityError("reward_drawing_prepare_failed", 503);
    }
    await checkSigned(signed, this.wallet, intent.nonce, intent.commitment, maxFee);
    return signed;
  }

  /** Signs and returns the insert. Its caller commits it before anything is sent. */
  private async sign(kind: Kind, nonce: string, commitment: string, terms: Terms) {
    const programId = this.store.program, { offerId } = terms;
    const maxFee = kind === "open" ? DRAWING_MAX_FEE_PER_GAS : DRAWING_REPLACEMENT_MAX_FEE_PER_GAS;
    const signed = await this.prepare({ programId, offerId, kind, nonce, commitment, terms }, maxFee);
    return this.store.statement(
      `INSERT INTO reward_drawing_intents(sender,nonce,program_id,offer_id,kind,commitment,
        terms_json,hash,raw,prepared_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      this.wallet, nonce, programId, offerId, kind, commitment,
      kind === "open" ? JSON.stringify(terms) : null, signed.hash, signed.raw, this.now(),
    );
  }

  /** Sends only what a fresh read finds stored. Inclusion alone decides the outcome. */
  private async send(nonce: string) {
    const stored = await this.stored(nonce);
    insist(stored, "reward_drawing_intent_missing", 503);
    await checkSigned(stored, this.wallet, nonce, stored.commitment, DRAWING_REPLACEMENT_MAX_FEE_PER_GAS);
    try {
      await this.signer.submit({ hash: stored.hash, raw: stored.raw });
    } catch (error) {
      // Unknown, not failed: the bytes may have reached the network. Provider
      // errors can quote the request, so log a refusal code or nothing.
      console.warn(JSON.stringify({ event: "reward_drawing_submit_unknown", offerId: stored.offer_id,
        kind: stored.kind, code: error instanceof CommunityError ? error.code : null }));
    }
  }

  /**
   * Reads only: never signs, sends, audits or changes a drawing. While ticks
   * are on schedule next is wait. It names an operator action only once that
   * step is two ticks overdue, or the pair is blocked. tick() ignores next.
   */
  async status(offerId?: string): Promise<DrawingStatus> {
    const read = this.signer.remainingDrawings;
    if (!read) return this.state(offerId);
    // Fee availability must never change the result of an opening or seal.
    const [status, remaining] = await Promise.all([this.state(offerId), read().catch(() => null)]);
    return { ...status, gas: { address: this.wallet, remaining } };
  }

  private async state(offerId?: string): Promise<DrawingStatus> {
    const slot = await current(this.store);
    const id = offerId ?? slot?.offer_id;
    if (!id) return { phase: "idle", next: "open" };
    const blocked = { phase: "blocked", next: "wait", retryAfterMs: BLOCKED_POLL_MS } as const;
    const terms = await this.terms(id);
    if (!terms) return { offerId: id, ...blocked };
    const { beforeMs, reveal } = groupTerms(this.store.profile, terms);
    const base = { offerId: id, songKey: terms.songKey, opensAt: terms.opensAt,
      cutoffAt: terms.cutoffAt, sealBeforeMs: beforeMs };
    const row = await this.row(id);
    if (row && JSON.parse(row.purchase_evidence).missed) return { ...base, phase: "missed", next: "open" };
    if (row?.state === "settled" || row?.state === "no_prize")
      return { ...base, phase: "settled", next: "open" };
    const at = this.now();
    const wait = (ms: number) =>
      ({ next: "wait" as const, retryAfterMs: Math.min(Math.max(ms, 1000), MAX_WAIT_MS) });
    const due = (next: "close" | "recover" | "settle", since: number) => {
      const late = since + 2 * DRAWING_TICK_MS - at;
      return late > 0 ? wait(Math.min(late, POLL_MS)) : { next, retryAfterMs: POLL_MS };
    };
    if (row?.settlement_evidence)
      return { ...base, phase: "sealed", ...(at < reveal ? wait(reveal - at) : due("settle", reveal)) };
    if (slot?.offer_id !== id || slot.program_id !== this.store.program) return { ...base, ...blocked };
    const first = await this.stored(slot.opening_nonce), second = await this.stored(slot.seal_nonce);
    let spent = false;
    try {
      // An attached opening is known by its own hash, which may be one we outbid.
      const seen = [await this.source.sight(slot.opening_nonce, row?.purchase_hash ?? first?.hash),
        await this.source.sight(slot.seal_nonce, second?.hash)];
      if (seen[1].state === "unsafe" && !second && row?.state !== "closed")
        return { ...base, ...blocked };
      if (seen[1].state === "foreign" && (row?.state !== "closed" || second?.kind !== "seal")) {
        try {
          const hash = await this.source.spender(slot.seal_nonce);
          if (hash) {
            const spent = await this.source.sight(slot.seal_nonce, hash);
            if (isTimelySealOnChain(spent, terms.cutoffAt, beforeMs))
              return { ...base, ...blocked, reason: "seal_on_chain" };
          }
        } catch {
          // Pruned history or silent chain: stay blocked without claiming a seal.
        }
      }
      // Ticks try to dispose of it too, but the operator should know at once.
      if (seen.some((x) => x.state === "foreign")) return { ...base, ...blocked,
        next: !row && at < beforeMs ? "wait" : "recover" };
      spent = seen[0].state === "safe";
    } catch {
      // An unreadable chain is not evidence of a foreign nonce.
    }
    const signed = second?.prepared_at ?? 0;
    // An opening that missed its attachment can only wait out the deadline.
    if (!row) return { ...base, phase: "opening", ...(second ? due("recover", signed)
      : at >= beforeMs ? due("recover", beforeMs)
      : spent && at > terms.opensAt ? wait(beforeMs - at) : due("recover", first?.prepared_at ?? 0)) };
    if (row.state === "closed" || second)
      return { ...base, phase: "sealing", ...due("recover", second ? signed : terms.cutoffAt) };
    return { ...base, phase: "open", ...(at < terms.cutoffAt ? wait(terms.cutoffAt - at)
      : at < beforeMs ? due("close", terms.cutoffAt) : due("recover", beforeMs)) };
  }
}
