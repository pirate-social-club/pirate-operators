import { bindOpening, bindSeal, reservePair, resolveMissed } from "./group-slots.ts";
import { backing, reserveChange } from "./group-reserve.ts";
import { groupOutcome, groupTerms, sealCommitment } from "./quicknet.ts";
import { bytes32, CommunityError, hashJson, insist, object } from "../community/common.ts";
import {
  assertRehearsalOffer,
  isRetiredRehearsal,
  rehearsalTermsFor,
} from "./rehearsal.ts";
import type {
  QualificationEntry,
  RewardOffer,
  RewardOfferInput,
  RewardSources,
} from "./contracts.ts";
import {
  checkRewardClosureEvidence,
  requiresRewardClosure,
  verifyRewardClosure,
  type RewardClosureSnapshot,
} from "./closure.ts";
import { MEGAPOT_CHAIN_ID } from "./megapot.ts";
import { canReceivePrize } from "./pay-once.ts";
import { RewardStore, type OfferRow } from "./store.ts";
import {
  rewardAddress,
  rewardAmount,
  rewardId,
  rewardTime,
} from "./validation.ts";

/** Results per source and candidates passed to close after Web2 sources merge. */
export const MAX_QUALIFIER_RESULTS = 20000;
/** Accounts entered per offer; settlement writes one credit each in one batch. */
export const MAX_REWARD_ENTRIES = 500;

/** Pinned at attachment; at most this many sources per offer. */
export const MAX_OFFER_RESULT_SOURCES = 8;

// Validate even results displaced by an earlier result from another source.
// Only closing filters out wallets that cannot receive a prize.
export function mergeRewardQualifiers(
  offer: Pick<RewardOfferInput, "opensAt" | "cutoffAt">,
  sources: readonly QualificationEntry[][],
  profile?: { payoutWallet: string },
): QualificationEntry[] {
  const earliest = new Map<string, QualificationEntry | undefined>();
  for (const source of sources) {
    insist(source.length <= MAX_QUALIFIER_RESULTS, "reward_entry_limit", 409);
    for (const entry of source) {
      rewardId(entry.accountId);
      bytes32(entry.evidenceHash);
      rewardTime(entry.completedAt);
      const wallet = rewardAddress(entry.wallet);
      insist(
        entry.completedAt >= offer.opensAt &&
          entry.completedAt < offer.cutoffAt,
        "reward_evidence_outside_window",
        409,
      );
      // Count every account, even if this wallet cannot take a share.
      if (!earliest.has(entry.accountId)) {
        insist(earliest.size < MAX_QUALIFIER_RESULTS, "reward_entry_limit", 409);
        earliest.set(entry.accountId, undefined);
      }
      if (profile && !canReceivePrize(profile, wallet)) continue;
      const prior = earliest.get(entry.accountId);
      insist(
        !prior || prior.wallet === wallet,
        "reward_qualifier_wallet_changed",
        409,
      );
      if (
        !prior ||
        entry.completedAt < prior.completedAt ||
        (entry.completedAt === prior.completedAt &&
          entry.evidenceHash < prior.evidenceHash)
      )
        earliest.set(entry.accountId, { ...entry, wallet });
    }
  }
  return [...earliest.values()]
    .filter((entry) => entry !== undefined)
    .sort((a, b) =>
      a.completedAt - b.completedAt || a.accountId.localeCompare(b.accountId),
    );
}

export function offerView(row: OfferRow): RewardOffer {
  const evidence = object(JSON.parse(row.purchase_evidence)),
    mode = evidence.mode;
  insist(
    mode === "simulated" || mode === "live-testnet" || mode === "quicknet-6343",
    "reward_purchase_mode_missing",
    503,
  );
  // The accepted sources are stored beside the attachment evidence and are
  // covered by the offer's input hash, which close re-checks.
  const sources = evidence.resultSources;
  insist(
    sources === undefined ||
      (Array.isArray(sources) && sources.every((x) => typeof x === "string")),
    "reward_offer_sources_invalid",
    503,
  );
  return {
    evidenceMode: mode,
    ...(mode === "quicknet-6343" && evidence.missed ? { missed: evidence.missed } : {}),
    offerId: row.offer_id,
    drawingId: row.drawing_id,
    songKey: row.song_key,
    opensAt: row.opens_at,
    cutoffAt: row.cutoff_at,
    purchaseHash: row.purchase_hash,
    ticketIds: JSON.parse(row.ticket_ids_json),
    ...(sources === undefined ? {} : { resultSources: sources as string[] }),
    state: row.state,
    entries: row.entries_json === null ? null : JSON.parse(row.entries_json),
    winningsUsdcAtomic: row.winnings_usdc_atomic,
    payoutAtomic: row.payout_atomic,
    remainderAtomic: row.remainder_atomic,
    settledAt: row.settled_at ?? null,
  };
}
/** Exactly the attached input, so its hash can be compared with the stored one. */
export function offerInput(offer: RewardOfferInput): RewardOfferInput {
  return {
    offerId: offer.offerId,
    drawingId: offer.drawingId,
    songKey: offer.songKey,
    cutoffAt: offer.cutoffAt,
    purchaseHash: offer.purchaseHash,
    ticketIds: offer.ticketIds,
    opensAt: offer.opensAt,
    ...(offer.resultSources === undefined
      ? {}
      : { resultSources: offer.resultSources }),
  };
}
async function snapshotHash(store: RewardStore, id: string) {
  return bytes32(await store.statement(
    "SELECT snapshot_hash FROM reward_closure_snapshots WHERE program_id=? AND offer_id=?",
    store.program, id,
  ).first<string>("snapshot_hash"));
}

export async function verifyStoredRewardClosure(
  store: RewardStore,
  source: RewardSources | undefined,
  row: OfferRow,
) {
  if (store.profile.mode === "quicknet-6343") {
    insist(offerView(row).evidenceMode === store.profile.mode &&
      source?.mode === store.profile.mode && requiresRewardClosure(row),
      "reward_group_closure_required", 503);
    if (row.settlement_evidence)
      insist(JSON.parse(row.settlement_evidence).snapshotHash === await snapshotHash(store, row.offer_id),
        "reward_seal_changed", 503);
    if (row.state === "settled" || row.state === "no_prize") {
      insist(row.entries_json && row.settlement_evidence, "reward_draw_missing", 503);
      const result = await groupOutcome(store.profile, offerInput(offerView(row)),
        row.entries_json, source.quicknet, undefined, row.settlement_evidence);
      insist(row.payout_atomic === String(result.payout) &&
        row.state === (result.payout ? "settled" : "no_prize"), "reward_draw_changed", 503);
    }
  }
  if (requiresRewardClosure(row))
    await verifyRewardClosure(store, source, row, offerInput(offerView(row)));
}

export async function verifyRewardOfferIds(
  store: RewardStore,
  source: RewardSources | undefined,
  offerIds: Iterable<string>,
) {
  const ids = [...new Set(offerIds)];
  if (ids.length === 0) return;
  insist(ids.length <= 50, "reward_payment_credit_limit", 409);
  const rows = await store
    .statement(
      `SELECT * FROM reward_offers WHERE program_id=? AND offer_id IN (${ids.map(() => "?").join(",")}) ORDER BY offer_id`,
      store.program,
      ...ids,
    )
    .all<OfferRow>();
  insist(rows.results.length === ids.length, "reward_offer_not_found", 503);
  for (const row of rows.results)
    await verifyStoredRewardClosure(store, source, row);
}

export async function verifyPaymentRewardClosures(
  store: RewardStore,
  source: RewardSources | undefined,
  paymentId: string,
) {
  const items = await store
    .statement(
      `SELECT c.offer_id FROM reward_payment_items i
     JOIN reward_credits c ON c.credit_id=i.credit_id
     WHERE i.payment_id=? AND c.program_id=? ORDER BY c.offer_id`,
      paymentId,
      store.program,
    )
    .all<{ offer_id: string }>();
  insist(items.results.length > 0, "reward_payment_items_missing", 503);
  await verifyRewardOfferIds(
    store,
    source,
    items.results.map((item) => item.offer_id),
  );
}

/**
 * A new offer fixes the result sources it accepts at attachment, before its
 * window opens: the operator's choice, or every live source when none is
 * named. A chosen set must include the source the community publishes to now.
 */
function offerSources(
  sources: RewardSources["resultSources"],
  pinned: string[] | undefined,
): string[] | undefined {
  if (!sources) {
    insist(pinned === undefined, "reward_offer_sources_unavailable", 409);
    return undefined;
  }
  const chosen = pinned ?? [...(sources.defaults ?? sources.accepted)];
  insist(
    Array.isArray(chosen) &&
      chosen.length > 0 &&
      chosen.length <= MAX_OFFER_RESULT_SOURCES &&
      new Set(chosen).size === chosen.length &&
      chosen.every((x) => sources.accepted.includes(bytes32(x))) &&
      chosen.includes(sources.current),
    "reward_offer_sources_invalid",
    409,
  );
  return chosen;
}
export class RewardOffers {
  readonly store: RewardStore;
  readonly source: RewardSources;
  readonly now: () => number;
  constructor(
    store: RewardStore,
    source: RewardSources,
    now: () => number = Date.now,
  ) {
    this.store = store;
    this.source = source;
    this.now = now;
    insist(
      store.profile.mode === source.mode,
      "reward_evidence_mode_mismatch",
      503,
    );
  }
  async reserveOpening(raw: Omit<RewardOfferInput, "purchaseHash">,
    signed?: (terms: Omit<RewardOfferInput, "purchaseHash">, commitment: string, nonce: string) =>
      Promise<D1PreparedStatement>) {
    const anchor = this.source.quicknet;
    insist(this.store.profile.mode === "quicknet-6343" && anchor && this.source.closure,
      "reward_group_closure_required", 503);
    const terms = {
      offerId: rewardId(raw.offerId), drawingId: raw.drawingId, songKey: bytes32(raw.songKey),
      opensAt: rewardTime(raw.opensAt), cutoffAt: rewardTime(raw.cutoffAt),
      ticketIds: raw.ticketIds,
      resultSources: offerSources(this.source.resultSources, raw.resultSources),
    };
    insist(terms.opensAt < terms.cutoffAt, "reward_window_invalid");
    groupTerms(this.store.profile, terms);
    return reservePair(this.store, terms, () => anchor.nextNonce(), this.now,
      signed && ((commitment, nonce) => signed(terms, commitment, nonce)));
  }

  async resolveMissed(raw: RewardOfferInput, nextHash: string) {
    const anchor = this.source.quicknet;
    insist(anchor && this.source.closure, "reward_group_closure_required", 503);
    const input = offerInput({ ...raw, offerId: rewardId(raw.offerId), songKey: bytes32(raw.songKey),
      purchaseHash: bytes32(raw.purchaseHash),
      resultSources: offerSources(this.source.resultSources, raw.resultSources) });
    insist(rewardTime(input.opensAt) < rewardTime(input.cutoffAt), "reward_window_invalid");
    return resolveMissed(this.store, anchor, input, bytes32(nextHash), this.now);
  }

  async attach(raw: RewardOfferInput) {
    let input = offerInput(raw);
    rewardId(input.offerId);
    rewardAmount(input.drawingId);
    bytes32(input.songKey);
    bytes32(input.purchaseHash);
    rewardTime(input.opensAt);
    rewardTime(input.cutoffAt);
    const prior = await this.store
      .statement(
        "SELECT input_hash FROM reward_offers WHERE program_id=? AND offer_id=?",
        this.store.program,
        input.offerId,
      )
      .first<{ input_hash: string }>();
    if (prior) {
      // Resubmitting without pins matches an offer whose pins were defaulted.
      const live = this.source.resultSources;
      insist(
        prior.input_hash === hashJson(input) ||
          (input.resultSources === undefined &&
            !!live &&
            prior.input_hash ===
              hashJson({
                ...input,
                resultSources: [...(live.defaults ?? live.accepted)],
              })),
        "reward_offer_conflict",
        409,
      );
      const stored = await this.store.offer(input.offerId);
      insist(!JSON.parse(stored.purchase_evidence).missed, "reward_group_missed", 409);
      return offerView(stored);
    }
    // A retired rehearsal keeps its original offer and terms; it never reopens.
    insist(
      !isRetiredRehearsal(this.store.profile, input.offerId),
      "reward_rehearsal_retired",
      409,
    );
    insist(
      input.opensAt >= this.now() && input.cutoffAt > input.opensAt,
      "reward_window_invalid",
    );
    const resultSources = offerSources(
      this.source.resultSources,
      input.resultSources,
    );
    input = offerInput({ ...input, resultSources });
    const group = this.store.profile.mode === "quicknet-6343";
    if (group) {
      groupTerms(this.store.profile, input);
      insist(this.source.quicknet && this.source.closure?.requires(input),
        "reward_group_closure_required", 503);
    }
    insist(
      group || (input.ticketIds.length > 0 &&
        input.ticketIds.length <= 50 &&
        new Set(input.ticketIds).size === input.ticketIds.length),
      "invalid_reward_tickets",
    );
    for (const id of input.ticketIds) rewardAmount(id);
    const longestWindowMs = await this.source.longestWindow?.(input);
    if (longestWindowMs !== undefined && input.cutoffAt - input.opensAt > longestWindowMs)
      throw new CommunityError("reward_window_too_long", 400, { longestWindowMs });
    const closureVersion = this.source.closure?.requires(input) ? 1 : undefined;
    if (closureVersion === 1) await this.source.closure?.admit?.(input);
    const opening = group
      ? await this.source.quicknet!.admit(input, hashJson(this.store.profile)) : undefined;
    const evidence = group
      ? { mode: "quicknet-6343" as const, receiptHash: opening!.transactionHash }
      : await this.source.purchase(input, this.store.profile);
    if (group) insist(evidence.receiptHash === input.purchaseHash, "reward_anchor_changed", 409);
    bytes32(evidence.receiptHash);
    const checked = group ? await backing(this.store, this.source.quicknet!.chain) : undefined;
    const hold = group ? groupTerms(this.store.profile, input).prize : 0n;
    const expectedMode =
      this.store.profile.rehearsal?.offerId === input.offerId
        ? "simulated"
        : this.store.profile.mode;
    insist(
      evidence.mode === expectedMode,
      "reward_purchase_mode_mismatch",
      503,
    );
    if (this.store.profile.rehearsal?.offerId === input.offerId)
      assertRehearsalOffer(this.store.profile, input);
    return this.store.atomic(async () => {
      const prior = await this.store
        .statement(
          "SELECT input_hash FROM reward_offers WHERE program_id=? AND offer_id=?",
          this.store.program,
          input.offerId,
        )
        .first<{ input_hash: string }>();
      const hash = hashJson(input);
      if (prior) {
        insist(prior.input_hash === hash, "reward_offer_conflict", 409);
        return {
          value: offerView(await this.store.offer(input.offerId)),
          statements: [],
        };
      }
      insist(
        this.now() < input.cutoffAt && this.now() <= input.opensAt,
        "reward_attachment_late",
        409,
      );
      if (group) {
        const duplicate = await this.store.statement(
          "SELECT 1 FROM reward_offers WHERE program_id=? AND drawing_id=? AND song_key=?",
          this.store.program, input.drawingId, input.songKey,
        ).first();
        insist(!duplicate, "reward_duplicate_group_draw", 409);
      }
      const insert = this.store.statement(
        `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state) VALUES(?,?,?,?,?,?,?,?,?,?,'open')`,
        this.store.program,
        input.offerId,
        input.drawingId,
        input.songKey,
        input.opensAt,
        input.cutoffAt,
        input.purchaseHash,
        JSON.stringify(input.ticketIds),
        hash,
        JSON.stringify({
          ...evidence,
          ...(group ? { holdAtomic: String(hold) } : {}),
          ...(input.resultSources === undefined
            ? {}
            : { resultSources: input.resultSources }),
          ...(closureVersion === undefined ? {} : { closureVersion }),
        }),
      );
      return {
        value: {
          ...input,
          evidenceMode: evidence.mode,
          state: "open" as const,
          entries: null,
          winningsUsdcAtomic: null,
          payoutAtomic: null,
          remainderAtomic: null,
          settledAt: null,
        },
        statements: [
          insert,
          ...(group ? [
            await reserveChange(this.store, hold, checked),
            await bindOpening(this.store, input, opening!.nonce,
              () => this.source.quicknet!.nextNonce(), this.now),
          ] : []),
          ...input.ticketIds.map((id) =>
            this.store.statement(
              "INSERT INTO reward_tickets(source_ticket_id,program_id,offer_id) VALUES(?,?,?)",
              evidence.mode === "simulated"
                ? `simulated:${this.store.program}:${id}`
                : `${MEGAPOT_CHAIN_ID}:${id}`,
              this.store.program,
              input.offerId,
            ),
          ),
        ],
      };
    });
  }
  async close(id: string) {
    const stored = await this.store.offer(rewardId(id)),
      input = offerView(stored);
    let beforeMs: number | undefined;
    let closeBeforeMs: number | undefined;
    if (input.evidenceMode === "quicknet-6343") {
      insist(!JSON.parse(stored.purchase_evidence).missed, "reward_group_missed", 409);
      beforeMs = groupTerms(this.store.profile, offerInput(input)).beforeMs;
      insist(requiresRewardClosure(stored) && this.source.quicknet,
        "reward_group_closure_required", 503);
      if (input.state === "open") insist(this.now() < beforeMs, "reward_group_close_late", 409);
    }
    if (input.state !== "open") return input;
    insist(this.now() >= input.cutoffAt, "reward_cutoff_not_reached", 409);
    // The sources read are exactly those pinned when the offer was attached.
    insist(
      hashJson(offerInput(input)) === stored.input_hash,
      "reward_offer_input_changed",
      503,
    );
    const closure = this.source.closure;
    const required = requiresRewardClosure(stored);
    insist(!required || closure, "reward_closure_unavailable", 503);
    const scanned = required
      ? await closure!.scan(offerInput(input), stored.input_hash)
      : null;
    if (scanned)
      checkRewardClosureEvidence(offerInput(input), scanned.evidence);
    const candidates =
      scanned?.entries ?? (await this.source.qualifiers(input));
    insist(
      candidates.length <= MAX_QUALIFIER_RESULTS,
      "reward_entry_limit",
      409,
    );
    return this.store.atomic(async () => {
      const row = await this.store.offer(id);
      if (row.state !== "open")
        return { value: offerView(row), statements: [] };
      insist(
        row.input_hash === stored.input_hash &&
          row.purchase_evidence === stored.purchase_evidence,
        "reward_offer_input_changed",
        503,
      );
      // Anyone with an account may earn; no operator approval exists. Past
      // the entry limit the earliest qualifying accounts enter, so an offer
      // can always close. Each entry's wallet must be that account's MOSS sign-in.
      const sorted = mergeRewardQualifiers(
        { opensAt: row.opens_at, cutoffAt: row.cutoff_at },
        [candidates],
        this.store.profile,
      )
        .slice(0, MAX_REWARD_ENTRIES)
        .sort((a, b) => a.accountId.localeCompare(b.accountId));
      const currentBindings = sorted.filter(
        (entry) => !scanned?.captured.has(hashJson(entry)),
      );
      for (let i = 0; i < currentBindings.length; i += 90) {
        const chunk = currentBindings.slice(i, i + 90);
        const bound = await this.store
          .statement(
            `SELECT account_id,subject FROM credential_bindings WHERE namespace='moss' AND network=6343 AND account_id IN (${chunk.map(() => "?").join(",")})`,
            ...chunk.map((e) => e.accountId),
          )
          .all<{ account_id: string; subject: string }>();
        for (const entry of chunk)
          insist(
            bound.results.some(
              (b) =>
                b.account_id === entry.accountId && b.subject === entry.wallet,
            ),
            "reward_qualifier_wallet_changed",
            409,
          );
      }
      if (beforeMs !== undefined) insist(this.now() < beforeMs, "reward_group_close_late", 409);
      const snapshot: RewardClosureSnapshot | null = scanned && {
        schema: "pirate.reward-closure/1",
        programId: this.store.program,
        inputHash: row.input_hash,
        entriesHash: hashJson(sorted),
        evidence: scanned.evidence,
      };
      if (snapshot) await closure!.verify(offerInput(input), snapshot.evidence);
      if (beforeMs !== undefined) {
        // Verification can cross the deadline. Translate a supplied clock's
        // remaining time to UTC for SQLite. A retry cannot extend that window.
        const utc = Date.now();
        const remaining = beforeMs - (this.now === Date.now ? utc : this.now());
        insist(remaining > 0, "reward_group_close_late", 409);
        closeBeforeMs = Math.min(closeBeforeMs ?? Infinity, utc + remaining);
      }
      return {
        closeBeforeMs,
        value: { ...offerView(row), state: "closed" as const, entries: sorted },
        statements: [
          this.store.statement(
            "UPDATE reward_offers SET state='closed',entries_json=? WHERE program_id=? AND offer_id=?",
            JSON.stringify(sorted),
            this.store.program,
            id,
          ),
          ...(snapshot
            ? [
                this.store.statement(
                  "INSERT INTO reward_closure_snapshots(program_id,offer_id,snapshot_json,snapshot_hash) VALUES(?,?,?,?)",
                  this.store.program,
                  id,
                  JSON.stringify(snapshot),
                  hashJson(snapshot),
                ),
              ]
            : []),
        ],
      };
    });
  }
  async sealPlan(id: string) {
    const row = await this.store.offer(rewardId(id));
    insist(this.store.profile.mode === "quicknet-6343" && row.state === "closed" &&
      row.entries_json, "reward_seal_not_closed", 409);
    await verifyStoredRewardClosure(this.store, this.source, row);
    const input = offerInput(offerView(row));
    const snapshot = await snapshotHash(this.store, id);
    return {
      commitment: sealCommitment(this.store.profile, input, row.entries_json, snapshot),
      snapshotHash: snapshot,
      beforeMs: groupTerms(this.store.profile, input).beforeMs,
    };
  }

  async confirmSeal(id: string, hash: string) {
    const plan = await this.sealPlan(id);
    const closed = await this.store.offer(id);
    const source = this.source.quicknet;
    insist(source, "reward_seal_source_missing", 503);
    if (closed.settlement_evidence) {
      insist(JSON.parse(closed.settlement_evidence).seal.transactionHash === hash,
        "reward_seal_conflict", 409);
    } else insist(this.now() >= closed.cutoff_at, "reward_seal_late", 409);
    // The deadline applies to canonical inclusion. After a lost reply the
    // same pre-reveal commitment can be observed later, even after restart.
    const seal = await source.verifySeal(offerInput(offerView(closed)),
      plan.commitment, plan.beforeMs, bytes32(hash));
    insist(seal.transactionHash === hash && seal.commitment === plan.commitment &&
      Number.isSafeInteger(seal.timestampMs) &&
      seal.timestampMs >= closed.cutoff_at && seal.timestampMs < plan.beforeMs,
      "reward_seal_changed", 409);
    return this.store.atomic(async () => {
      const row = await this.store.offer(id);
      insist(row.state === "closed" && row.input_hash === closed.input_hash &&
        row.entries_json === closed.entries_json && await snapshotHash(this.store, id) === plan.snapshotHash,
        "reward_seal_changed", 409);
      const evidence = { commitment: plan.commitment, snapshotHash: plan.snapshotHash, seal };
      if (row.settlement_evidence) {
        insist(hashJson(JSON.parse(row.settlement_evidence)) === hashJson(evidence),
          "reward_seal_conflict", 409);
        return { value: seal, statements: [] };
      }
      return { value: seal, statements: [this.store.statement(
        "UPDATE reward_offers SET settlement_evidence=? WHERE program_id=? AND offer_id=?",
        JSON.stringify(evidence), this.store.program, id,
      ), await bindSeal(this.store, id, row.purchase_hash, seal)] };
    });
  }

  async settle(id: string, claimHash?: string) {
    const stored = await this.store.offer(rewardId(id));
    const input = offerView(stored);
    const group = this.store.profile.mode === "quicknet-6343";
    insist(group === (input.evidenceMode === "quicknet-6343"), "reward_group_mode", 503);
    if (group) {
      insist(claimHash === undefined, "reward_group_no_override", 400);
      insist(!JSON.parse(stored.purchase_evidence).missed, "reward_group_missed", 409);
      if (input.state === "settled" || input.state === "no_prize")
        await verifyStoredRewardClosure(this.store, this.source, stored);
    }
    // A rehearsal ID that names an offer attached with real evidence would
    // route its settlement to the simulated prize; only that offer is refused.
    insist(
      input.evidenceMode === "simulated" ||
        !rehearsalTermsFor(this.store.profile, input.offerId),
      "reward_rehearsal_offer_conflict",
      409,
    );
    if (
      input.evidenceMode === "simulated" &&
      this.store.profile.mode === "live-testnet"
    ) {
      assertRehearsalOffer(this.store.profile, input);
      insist(
        claimHash === undefined,
        "reward_rehearsal_has_no_collection_transaction",
        409,
      );
    }
    if (input.state === "settled" || input.state === "no_prize") return input;
    insist(input.state !== "open", "reward_entries_not_closed", 409);
    await verifyStoredRewardClosure(this.store, this.source, stored);
    let observed: unknown;
    let usdcAtomic: string | null = null;
    let payout: bigint;
    if (group) {
      insist(stored.entries_json, "reward_entries_not_closed", 409);
      const result = await groupOutcome(this.store.profile, offerInput(input),
        stored.entries_json, this.source.quicknet, this.now(), stored.settlement_evidence);
      observed = result.evidence;
      payout = result.payout;
    } else {
      if (claimHash) bytes32(claimHash);
      const ticket = await this.source.winnings(
        input,
        this.store.profile,
        claimHash,
      );
      insist(
        ticket.mode === input.evidenceMode,
        "reward_settlement_mode_mismatch",
        503,
      );
      const usdc = rewardAmount(ticket.usdcAtomic);
      if (
        input.evidenceMode === "simulated" &&
        this.store.profile.mode === "live-testnet"
      ) {
        const terms = assertRehearsalOffer(this.store.profile, input);
        insist(
          claimHash === undefined &&
            ticket.usdcAtomic === terms.prizeUsdcAtomic,
          "reward_rehearsal_settlement_changed",
          409,
        );
      }
      if (input.evidenceMode === "live-testnet" && usdc > 0n) {
        bytes32(ticket.transactionHash);
        bytes32(ticket.blockHash);
        rewardAmount(ticket.blockNumber);
      }
      bytes32(ticket.receiptHash);
      // Owner direction: preserve the nominal settled dollar amount; treasury covers conversion fees.
      payout = usdc * 10n ** BigInt(this.store.profile.decimals - 6);
      observed = ticket;
      usdcAtomic = usdc.toString();
    }
    rewardAmount(payout.toString());
    return this.store.atomic(async () => {
      const row = await this.store.offer(id);
      insist(
        offerView(row).evidenceMode === input.evidenceMode,
        "reward_settlement_mode_mismatch",
        503,
      );
      if (group)
        insist(row.entries_json === stored.entries_json && row.input_hash === stored.input_hash &&
          row.purchase_evidence === stored.purchase_evidence, "reward_draw_changed", 503);
      if (row.state === "settled" || row.state === "no_prize") {
        insist(
          row.winnings_usdc_atomic === usdcAtomic &&
            (!group || row.payout_atomic === String(payout)),
          "reward_settlement_changed",
          409,
        );
        return { value: offerView(row), statements: [] };
      }
      insist(
        row.state === "closed" && row.entries_json !== null,
        "reward_entries_not_closed",
        409,
      );
      if (group) insist(row.settlement_evidence === stored.settlement_evidence,
        "reward_seal_changed", 503);
      await verifyStoredRewardClosure(this.store, this.source, row);
      const entries: QualificationEntry[] = JSON.parse(row.entries_json);
      const share = entries.length ? payout / BigInt(entries.length) : 0n;
      const remainder = payout - share * BigInt(entries.length);
      const state: RewardOffer["state"] = payout === 0n ? "no_prize" : "settled";
      const hold = group ? groupTerms(this.store.profile, offerInput(input)).prize : 0n;
      if (group) insist(JSON.parse(row.purchase_evidence).holdAtomic === String(hold),
        "reward_reservation_corrupt", 503);
      const settledAt = state === "settled" ? this.now() : null;
      return {
        value: {
          ...offerView(row),
          state,
          winningsUsdcAtomic: usdcAtomic,
          payoutAtomic: payout.toString(),
          remainderAtomic: remainder.toString(),
          settledAt,
        },
        statements: [
          this.store.statement(
            "UPDATE reward_offers SET state=?,winnings_usdc_atomic=?,payout_atomic=?,remainder_atomic=?,settlement_evidence=?,settled_at=? WHERE program_id=? AND offer_id=?",
            state,
            usdcAtomic,
            payout.toString(),
            remainder.toString(),
            JSON.stringify(observed),
            settledAt,
            this.store.program,
            id,
          ),
          ...(group ? [await reserveChange(this.store, payout - remainder - hold)] : []),
          ...(share === 0n
            ? []
            : entries.map((entry) =>
                this.store.statement(
                  "INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic) VALUES(?,?,?,?,?,?)",
                  `credit_${hashJson([this.store.program, id, entry.accountId]).slice(2)}`,
                  this.store.program,
                  id,
                  entry.accountId,
                  entry.wallet,
                  share.toString(),
                ),
              )),
        ],
      };
    });
  }
}
