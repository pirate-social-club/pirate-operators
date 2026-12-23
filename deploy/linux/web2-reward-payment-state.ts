/** Refuse an upgrade while a prize payment made for the earlier wallet call may
 * still be in flight. The successor can neither settle nor cancel it, and its
 * PayOnce contract would see it as unused, so the winner could be paid twice.
 * Reads a private snapshot and changes nothing. The chain is not consulted. */
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { isPayOnceId } from "../../packages/rewards/pay-once.ts";
import { listSqliteFiles } from "./web2-host-inspect.ts";
import { paidLiveSnapshot, unreadableReason } from "./web2-live-paid-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const UNAVAILABLE = "web2_upgrade_reward_payment_state_unavailable";
const IN_FLIGHT = "web2_upgrade_old_reward_payment_in_flight";
const APPLICATION_TABLES = ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"];

/** Whether an old payment is open, or undefined for another database. */
function oldPaymentInFlight(db: DatabaseSync): boolean | undefined {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
  if (!tables.has("reward_payments")) return false;
  // A prepared payment that was never opened can still be cancelled later, and
  // a confirmed or cancelled one is final. Any other state counts as open.
  return db.prepare(`SELECT guard_nonce AS id FROM reward_payments
    WHERE state NOT IN ('confirmed','cancelled') AND (state<>'prepared' OR dispatch_at IS NOT NULL)`).all()
    .some(({ id }) => typeof id !== "string" || !isPayOnceId(id));
}

export async function requireNoOldRewardPayment(
  policy: Pick<Web2RuntimeBindingPolicy, "graph" | "target" | "privatePractice" | "privatePracticeTemplate">,
): Promise<void> {
  if (!policy.privatePractice?.rewards && !policy.privatePracticeTemplate?.rewards) return;
  const { database } = policy.graph.stateRoots;
  const found: boolean[] = [];
  try {
    assert(database, UNAVAILABLE);
    for (const path of await listSqliteFiles(database, "reward_payments", "database")) {
      const open = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory, oldPaymentInFlight);
      if (open !== undefined) found.push(open);
    }
    // The backup needs exactly one application database too.
    assert(found.length === 1, UNAVAILABLE);
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (found[0]) throw new Error(IN_FLIGHT);
}
