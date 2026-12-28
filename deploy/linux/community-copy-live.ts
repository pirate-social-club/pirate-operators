import type { DatabaseSync } from "node:sqlite";
import { LIVE_LINK_RECORD, paymentHandle, paymentPointer } from "../../services/community-live-evidence.ts";
import { liveSetupKey, type PaidSetupScope } from "../../services/community-live-setup.ts";
import { stepKey } from "../../services/live-payment-hold.ts";

// Only the payment challenge and its session imply that a link resolved.
// Match the site's origin and the entire canonical or named payer scope.
// Consumed and expired rows still count. Keep only hashed object names.
function scopedPointers(db: DatabaseSync) {
  const pointers = new Set<string>();
  const rows = db.prepare(`SELECT c.community_id, c.community_origin, i.community_origin AS origin
    FROM login_challenges c JOIN application_identity i ON i.id=1 AND i.community_id=c.community_id
    WHERE instr(c.community_origin, '/#/live-payment/')>0`);
  for (const row of rows.iterate()) {
    const scope = String(row.community_origin).replace(/^payer-session:/, "");
    const prefix = String(row.origin) + "/#/live-payment/";
    if (!scope.startsWith(prefix)) continue;
    const match = /^([0-9a-f]{64})(?::named-member:0x[0-9a-f]{64})?$/.exec(scope.slice(prefix.length));
    if (match) pointers.add(paymentPointer(String(row.community_id), match[1]!));
  }
  return pointers;
}

// Only on the private snapshot, before dropping sign-ins. Preserve evidence
// across a second copy even when the first archive was already incomplete.
// Nothing here creates a pointer, restores access or changes a payment.
export function requiredLiveRecords(db: DatabaseSync, has: (table: string) => boolean, index: Set<string>) {
  const gone = new Set<string>();
  const orders = new Map<string, PaidSetupScope>(), pointers = new Map<string, string>();
  const problems = new Map<string, string>();
  const marks = new Map<string, unknown>();
  if (has("karaoke_state")) {
    for (const row of db.prepare("SELECT key,value FROM karaoke_state WHERE key GLOB ?").iterate(LIVE_LINK_RECORD + "*"))
      marks.set(String(row.key).slice(LIVE_LINK_RECORD.length), row.value);
  }
  const unbound = new Set<string>();
  for (const name of index) if (/^live\/[^/]+\/payment-link\//.test(name)) unbound.add(name);

  let withoutEvidence = 0;
  if (has("live_paid_orders")) {
    const scopes = has("login_challenges") ? scopedPointers(db) : new Set<string>();
    const remember = has("karaoke_state")
      ? db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)") : undefined;
    const needsSetup = has("live_broadcasts") ? `tx IS NOT NULL AND NOT EXISTS(SELECT 1 FROM live_broadcasts b
      WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')` : "tx IS NOT NULL";
    const rows = db.prepare(`SELECT community_id AS communityId, setup_id AS setupId, account_id AS accountId,
      host_wallet AS hostWallet, owner, nonce, (${needsSetup}) AS needsSetup FROM live_paid_orders o`);
    for (const row of rows.iterate()) {
      const { communityId, setupId, accountId, hostWallet, owner, nonce: order } =
        row as PaidSetupScope & { hostWallet: string; nonce: string };
      const link = { communityId, setupId, accountId, hostWallet, owner, order };
      const pointer = paymentPointer(communityId, paymentHandle(link));
      const marked = marks.has(order), mark = marks.get(order);
      marks.delete(order);
      const required = unbound.delete(pointer) || marked || scopes.has(pointer) ||
        index.has(stepKey(link, "opened")) || index.has(stepKey(link, "sent"));
      if (required) {
        if (marked && mark !== pointer)
          problems.set(pointer, "the Live link record does not match its order");
        if (!marked) {
          if (remember) remember.run(LIVE_LINK_RECORD + order, pointer);
          else problems.set(pointer, "the Live link record cannot be preserved");
        }
        if (!index.has(pointer)) gone.add(pointer);
        else pointers.set(pointer, setupId);
      } else withoutEvidence++;

      // Issued links still resolve after expiry, settlement or a broadcast.
      // Independently keep the existing paid, unstarted setup requirement.
      if (required || row.needsSetup) {
        const key = liveSetupKey(communityId, setupId);
        if (index.has(key)) orders.set(key, { communityId, setupId, accountId, owner });
        else gone.add(key);
      }
    }
  }
  if (marks.size) problems.set("Live payment links", "a Live link record has no matching order");
  for (const name of unbound) problems.set(name, "the Live link pointer has no matching order");
  return { orders, pointers, problems, withoutEvidence, gone };
}
