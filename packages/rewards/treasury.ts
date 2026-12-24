import { bytes32, CommunityError, insist } from "../community/common.ts";
import type { ConfirmedTransfer, RewardChain } from "./contracts.ts";
import { RewardStore } from "./store.ts";
import { rewardAmount, rewardId } from "./validation.ts";

const tooManyPayouts = new Set(["reward_audit_transaction_limit", "reward_audit_event_limit"]);

/** Read-only on chain. Classifications record operator decisions; they never submit transfers. */
export class RewardTreasury {
  readonly store: RewardStore;
  readonly chain: RewardChain;
  constructor(store: RewardStore, chain: RewardChain) {
    this.store = store;
    this.chain = chain;
  }
  async unmatched() {
    return (
      await this.store
        .statement(
          `SELECT o.transaction_hash,o.log_index,o.receipt_json FROM reward_outgoing o
  LEFT JOIN reward_payments p ON p.program_id=o.program_id AND p.transaction_hash=o.transaction_hash AND p.transfer_log_index=o.log_index AND p.state='confirmed'
  LEFT JOIN reward_costs c ON c.program_id=o.program_id AND c.transaction_hash=o.transaction_hash AND c.log_index=o.log_index
  WHERE o.program_id=? AND p.payment_id IS NULL AND c.cost_id IS NULL
  AND json_extract(o.receipt_json,'$.amountAtomic')<>'0' AND json_extract(o.receipt_json,'$.recipient')<>? ORDER BY o.transaction_hash,o.log_index LIMIT 101`,
          this.store.program,
          this.store.profile.payoutWallet,
        )
        .all<{
          transaction_hash: string;
          log_index: number;
          receipt_json: string;
        }>()
    ).results;
  }
  async audit() {
    await this.store.init();
    const group = this.store.profile.mode === "quicknet-6343";
    const readInventory = () => this.store
      .statement("SELECT * FROM reward_inventory WHERE program_id=?", this.store.program)
      .first<{
        audit_cursor: string | null;
        received_atomic: string;
        funding_high?: string | null;
        audit_high?: string | null;
      }>();
    const inventory = await readInventory();
    const funding = await this.store
      .statement(
        "SELECT destination_json FROM reward_funding WHERE program_id=? ORDER BY funding_id LIMIT 500",
        this.store.program,
      )
      .all<{ destination_json: string }>();
    if (!funding.results.length)
      return { complete: true, range: null, unmatched: await this.unmatched() };
    const earliest = funding.results.reduce(
      (min, row) => {
        const n = rewardAmount(
          (JSON.parse(row.destination_json) as ConfirmedTransfer).blockNumber,
        );
        return min === null || n < min ? n : min;
      },
      null as bigint | null,
    )!;
    const from = inventory?.audit_cursor
        ? rewardAmount(inventory.audit_cursor)
        : earliest,
      head = rewardAmount(
        await this.chain.confirmedPosition(this.store.profile),
      );
    // Return the actual audit boundary, never a subsequent inventory read.
    // Binding receipts too detects a rewind followed by a second audit (ABA).
    insist(inventory, "reward_inventory_missing", 503);
    // The cursor can rewind to a late receipt. Neither the highest counted
    // deposit nor a previously scanned height may disappear on a rewind.
    if (group) {
      insist(inventory.funding_high != null && inventory.audit_high !== undefined,
        "reward_audit_history_missing", 503);
      insist(head >= rewardAmount(inventory.funding_high) &&
        (inventory.audit_high === null || head >= rewardAmount(inventory.audit_high)),
        "reward_audit_head_regressed", 409);
    }
    const range = (through: bigint) => ({
      from: String(from), through: String(through), cursor: String(through + 1n),
      received: inventory.received_atomic,
    });
    if (from > head) {
      if (group)
        insist(from === head + 1n && inventory.audit_high === String(head), "reward_audit_head_regressed", 409);
      return { complete: true, range: range(head), unmatched: await this.unmatched() };
    }
    let to = from + 9999n < head ? from + 9999n : head,
      events: ConfirmedTransfer[];
    // A range with too many payouts for one reading is halved. The place is
    // saved after each part, so the next audit goes on behind it.
    for (;;) {
      try {
        events = await this.chain.outgoing(
          this.store.profile,
          from.toString(),
          to.toString(),
        );
        insist(events.length <= 100, "reward_audit_event_limit", 409);
        break;
      } catch (error) {
        if (to === from || !(error instanceof CommunityError && tooManyPayouts.has(error.code)))
          throw error;
        to = from + (to - from) / 2n;
      }
    }
    for (const e of events)
      insist(
        e.chainId === 6343 &&
          e.sender === this.store.profile.payoutWallet &&
          e.token === this.store.profile.token &&
          rewardAmount(e.blockNumber) >= from &&
          rewardAmount(e.blockNumber) <= to,
        "reward_audit_event_mismatch",
        503,
      );
    await this.store.atomic(async () => {
      const current = await readInventory();
      insist(
        current?.audit_cursor === inventory.audit_cursor &&
          (!group || (current.received_atomic === inventory.received_atomic &&
            current.audit_high === inventory.audit_high && current.funding_high === inventory.funding_high)),
        "reward_audit_changed",
        409,
      );
      const cursor =
        current?.audit_cursor && rewardAmount(current.audit_cursor) > to + 1n
          ? current.audit_cursor
          : (to + 1n).toString();
      return {
        value: null,
        statements: [
          ...events.map((e) =>
            this.store.statement(
              "INSERT INTO reward_outgoing(program_id,transaction_hash,log_index,receipt_json) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
              this.store.program,
              e.transactionHash,
              e.logIndex,
              JSON.stringify(e),
            ),
          ),
          group
            ? this.store.statement(
                "UPDATE reward_inventory SET audit_cursor=?,audit_high=? WHERE program_id=?",
                cursor, inventory.audit_high != null && rewardAmount(inventory.audit_high) > to
                  ? inventory.audit_high : String(to),
                this.store.program,
              )
            : this.store.statement(
                "UPDATE reward_inventory SET audit_cursor=? WHERE program_id=?",
                cursor, this.store.program,
              ),
        ],
      };
    });
    return { complete: to === head, range: range(to), unmatched: await this.unmatched() };
  }
  async cost(id: string, hash: string, index: number) {
    rewardId(id);
    bytes32(hash);
    insist(
      Number.isSafeInteger(index) && index >= 0,
      "invalid_reward_log_index",
    );
    const observed = await this.store
      .statement(
        "SELECT receipt_json FROM reward_outgoing WHERE program_id=? AND transaction_hash=? AND log_index=?",
        this.store.program,
        hash,
        index,
      )
      .first<{ receipt_json: string }>();
    insist(observed, "reward_cost_not_observed", 409);
    const event = JSON.parse(observed.receipt_json) as ConfirmedTransfer;
    insist(
      event.recipient !== this.store.profile.payoutWallet &&
        rewardAmount(event.amountAtomic) > 0n,
      "reward_cost_not_outflow",
      409,
    );
    const verified = await this.chain.transfer(this.store.profile, hash, {
      sender: event.sender,
      recipient: event.recipient,
      amountAtomic: event.amountAtomic,
      logIndex: index,
    });
    insist(
      verified &&
        verified.logIndex === index &&
        verified.blockHash === event.blockHash,
      "reward_cost_receipt_changed",
      409,
    );
    await this.store.atomic(async () => {
      const existing = await this.store
        .statement(
          "SELECT * FROM reward_costs WHERE program_id=? AND transaction_hash=? AND log_index=?",
          this.store.program,
          hash,
          index,
        )
        .first();
      if (existing) return { value: null, statements: [] };
      const payment = await this.store
        .statement(
          "SELECT payment_id FROM reward_payments WHERE program_id=? AND ((transaction_hash=? AND transfer_log_index=?) OR (state IN ('prepared','awaiting_signature','submitted','review_required') AND recipient=? AND amount_atomic=?))",
          this.store.program,
          hash,
          index,
          event.recipient,
          event.amountAtomic,
        )
        .first();
      insist(!payment, "reward_cost_matches_payment", 409);
      // A database that came back from a copy may have lost this payment and still
      // owe the prize. As an expense, it would leave that prize to be paid again.
      const owed = verified.payOnce && await this.store
        .statement(
          "SELECT credit_id FROM reward_credits WHERE program_id=? AND wallet=? AND paid_atomic='0' LIMIT 1",
          this.store.program,
          event.recipient,
        )
        .first();
      insist(!owed, "reward_cost_is_payment", 409);
      // The copy can also be from before the drawing of that prize ended. A
      // reserved pair without an offer is a drawing whose opening had just begun.
      const unfinished = verified.payOnce && (await this.store
        .statement(
          "SELECT 1 AS yes FROM reward_offers WHERE program_id=? AND state NOT IN ('settled','no_prize') LIMIT 1",
          this.store.program,
        )
        .first() ?? (this.store.profile.mode === "quicknet-6343" && await this.store
        .statement(
          "SELECT 1 AS yes FROM reward_anchor_slots s WHERE program_id=? AND NOT EXISTS(SELECT 1 FROM reward_offers o WHERE o.program_id=s.program_id AND o.offer_id=s.offer_id)",
          this.store.program,
        )
        .first()));
      insist(!unfinished, "reward_cost_drawing_unfinished", 409);
      const inventory = await this.store
        .statement(
          "SELECT received_atomic,reserved_atomic,paid_atomic,cost_atomic FROM reward_inventory WHERE program_id=?",
          this.store.program,
        )
        .first<{
          received_atomic: string;
          reserved_atomic: string;
          paid_atomic: string;
          cost_atomic: string;
        }>();
      insist(inventory, "reward_inventory_missing", 503);
      const cost = rewardAmount(event.amountAtomic);
      insist(
        cost > 0n &&
          rewardAmount(inventory.received_atomic) -
            rewardAmount(inventory.reserved_atomic) -
            rewardAmount(inventory.paid_atomic) -
            rewardAmount(inventory.cost_atomic) >=
            cost,
        "reward_cost_exceeds_available_inventory",
        409,
      );
      return {
        value: null,
        statements: [
          this.store.statement(
            "INSERT INTO reward_costs(cost_id,program_id,transaction_hash,log_index,amount_atomic,receipt_json) VALUES(?,?,?,?,?,?)",
            id,
            this.store.program,
            hash,
            index,
            cost.toString(),
            JSON.stringify(verified),
          ),
          this.store.statement(
            "UPDATE reward_inventory SET cost_atomic=? WHERE program_id=?",
            (rewardAmount(inventory.cost_atomic) + cost).toString(),
            this.store.program,
          ),
        ],
      };
    });
    return verified;
  }
}
