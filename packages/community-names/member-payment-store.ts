import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Address, Hex } from "viem";
import { check, evidence, WriteIssue } from "./operator-write-intent.ts";
import type { Asset, Enrollment, Order, Terms } from "./member-payment-terms.ts";

export type Pin = { number: bigint; hash: Hex };
export type Scope = Enrollment & {
  communityId: Hex; chainId: number; registry: Address; deploymentBlock: string; subjectId: string; asset: Asset;
};
export type Quote = {
  scope: Scope; order: Order; terms: Terms; pin: Pin; deadline: bigint; estimatedExpiry: bigint;
  selectionRevision?: number;
};
export type Consent = { maxRoyaltyBps: number; choice?: { makePrimary: boolean; selectionRevision: number } };
export type Step = { method: "reset" | "approve" | "register" | "renew"; baseline: Pin; allowance: bigint };
export type Proof = Step & Pin & { hashTx: Hex; transactionIndex: number; expiry?: bigint; reverted: boolean };
export type Progress = {
  confirmed: Proof[]; step?: Step; pending?: Hex; hold?: string; observed?: string; conflict?: string;
};
export type Plan = Quote & { quoteId: Hex; consent?: Consent; progress: Progress; version: number };
export type CheckedPayment = { plan: Plan; progress: Progress };

export function historicalHold(reason?: string) {
  return reason === "receipt_unconfirmed" || reason === "checkpoint_orphaned";
}

function heldProgress(observed: Progress, current: Progress, reason: string, issued: unknown): Progress | undefined {
  if (current.hold === reason || (current.hold && !historicalHold(current.hold))) return;
  if (current.confirmed.length !== observed.confirmed.length) return;
  if (!observed.step) {
    // With no outstanding step, only hold receipts that priors() can
    // reconcile. Head lag alone says nothing about a settled transaction.
    const last = observed.confirmed.at(-1);
    if (!last || (last.expiry === undefined && !last.reverted) || reason === "heads_unsettled" ||
        current.step || current.pending || current.conflict === "already_consumed") return;
  } else if (!isDeepStrictEqual(current.step, observed.step)) {
    // A conflict can retire the step while the observer is reading the chain.
    // Restore only its exact handoff, never a different or settled step.
    if (current.step || !current.conflict || typeof issued !== "string") return;
    const step: Step = decode(issued);
    if (!isDeepStrictEqual(step, observed.step)) return;
    return { ...current, step, hold: reason, observed: undefined,
      conflict: current.conflict === "already_consumed" || current.conflict === "transaction_mismatch"
        ? undefined : current.conflict };
  }
  return { ...current, hold: reason, observed: undefined };
}

// Effects seen while a hint is pending may belong to that same receipt.
// Keep them separate so another quote can still settle a shared hash.
function observedProgress(observed: Progress, current: Progress, reason: string, issued: unknown): Progress | undefined {
  if (!observed.step || !observed.pending || current.confirmed.length !== observed.confirmed.length ||
      (current.hold && !historicalHold(current.hold))) return;
  if (current.pending === observed.pending && isDeepStrictEqual(current.step, observed.step)) {
    if (current.observed === reason || (current.observed && !historicalHold(current.observed))) return;
    return { ...current, observed: reason };
  }
  // Only a concurrent mismatch can turn this read into an independent hold.
  if (!current.pending && !current.step && current.conflict === "transaction_mismatch") {
    return heldProgress(observed, current, reason, issued);
  }
}

function issuedStep(previous: Progress, next: Progress) {
  const step = next.step ?? (next.conflict && next.confirmed.length === previous.confirmed.length
    ? previous.step : undefined);
  return step ? encode(step) : null;
}

function encode(value: unknown) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? { $integer: String(v) } : v);
}
function decode(value: string) {
  return JSON.parse(value, (_, v) => v && typeof v === "object" && Object.hasOwn(v, "$integer")
    ? BigInt(v.$integer) : v);
}
export function digest(value: unknown): Hex {
  return `0x${createHash("sha256").update(encode(value)).digest("hex")}`;
}

function paymentKey(plan: Plan) {
  // Changes to enrollment or session metadata must not bypass an earlier payment.
  const { chainId, registry, namespaceId } = plan.scope;
  return digest([chainId, registry, namespaceId, plan.order.signer, plan.terms.nameKey]);
}

function readPlan(row: Record<string, unknown>): Plan {
  const quote = decode(String(row.quote));
  check(digest(quote) === row.id);
  return { ...quote, quoteId: row.id, consent: row.consent && decode(String(row.consent)),
    progress: decode(String(row.progress)), version: Number(row.version) };
}

// Reverts can disappear or succeed on a replacement branch. Pending hashes
// still need verification even when the original quote is no longer accessible.
const priorEvidence = `(json_type(progress,'$.confirmed[#-1].expiry') IS NOT NULL
  OR json_extract(progress,'$.confirmed[#-1].reverted') = 1
  OR (json_extract(progress,'$.pending') IS NOT NULL AND json_type(progress,'$.step') IS NOT NULL))`;

function priors(db: DatabaseSync, plan: Plan) {
  const key = paymentKey(plan);
  return db.prepare(`SELECT * FROM member_payment WHERE id<>?
    AND json_extract(quote,'$.terms.nameKey')=? AND json_extract(quote,'$.order.signer')=?
    AND ${priorEvidence} ORDER BY id`)
    .all(plan.quoteId, plan.terms.nameKey, plan.order.signer).map(readPlan).filter(p => paymentKey(p) === key);
}

// Never install even a single table into an existing claims, policy or write database.
export function paymentStore(path: string) {
  function use<T>(run: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('member_payment','member_settlement')`).get()) throw new Error("dedicated_store_required");
      db.exec(`CREATE TABLE IF NOT EXISTS member_payment (
        id TEXT PRIMARY KEY, quote TEXT NOT NULL, consent TEXT, progress TEXT NOT NULL, version INTEGER NOT NULL,
        held_payment TEXT, issued_step TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS payment_holds ON member_payment(held_payment) WHERE held_payment IS NOT NULL;
      CREATE INDEX IF NOT EXISTS payment_history ON member_payment(
        json_extract(quote,'$.terms.nameKey'), json_extract(quote,'$.order.signer'), id
      ) WHERE ${priorEvidence};
      CREATE TABLE IF NOT EXISTS member_settlement (
        chain INTEGER NOT NULL, hash TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(chain,hash)
      ) STRICT`);
      // Reopened stores can retain steps that are still present in progress.
      const hasStep = () => db.prepare("SELECT 1 FROM pragma_table_info('member_payment') WHERE name='issued_step'").get();
      if (!hasStep()) {
        db.exec("BEGIN IMMEDIATE");
        if (!hasStep()) db.exec(`ALTER TABLE member_payment ADD COLUMN issued_step TEXT;
          UPDATE member_payment SET issued_step=json_extract(progress,'$.step') WHERE json_type(progress,'$.step') IS NOT NULL`);
        db.exec("COMMIT");
      }
      return run(db);
    } finally {
      db.close();
    }
  }
  function getRow(db: DatabaseSync, quoteId: Hex) {
    return db.prepare("SELECT * FROM member_payment WHERE id=?").get(quoteId);
  }
  // A poll can change the version or attach a hash without resolving the
  // observed step. Merge uncertainty into that step under the write lock.
  function record(plan: Plan, reason: string, merge: typeof heldProgress) {
    use(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = getRow(db, plan.quoteId);
        if (row) {
          const current = readPlan(row);
          const progress = merge(plan.progress, current.progress, reason, row.issued_step);
          if (progress) db.prepare("UPDATE member_payment SET progress=?, held_payment=?, version=version+1 WHERE id=?")
            .run(encode(progress), paymentKey(current), plan.quoteId);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  return {
    get: (quoteId: Hex) => use(db => {
      const row = getRow(db, quoteId);
      return row && readPlan(row);
    }),
    // Only an explicit transaction hint can reopen a retired call for confirmation.
    retiredStep(plan: Plan): Step | undefined {
      return use(db => {
        const row = getRow(db, plan.quoteId);
        evidence(row && row.version === plan.version, "progress_changed");
        return typeof row.issued_step === "string" ? decode(row.issued_step) : undefined;
      });
    },
    hold: (plan: Plan, reason: string) => record(plan, reason, heldProgress),
    observe: (plan: Plan, reason: string) => record(plan, reason, observedProgress),
    priors: (plan: Plan) => use(db => priors(db, plan)),
    quote(quote: Quote) {
      const id = digest(quote);
      use(db => db.prepare("INSERT INTO member_payment(id,quote,progress,version) VALUES (?,?,?,0) ON CONFLICT(id) DO NOTHING")
        .run(id, encode(quote), encode({ confirmed: [] })));
      return id;
    },
    // Only the initial acceptance can set consent. Consume proof and advance
    // that exact version together, including when two workers race on resume.
    save(plan: Plan, progress: Progress, consent = plan.consent, verified?: CheckedPayment[]): Plan {
      return use(db => {
        function update(state: Progress, held: Hex | null) {
          const result = db.prepare(`UPDATE member_payment SET consent=coalesce(consent,?), progress=?, held_payment=?,
            issued_step=?, version=version+1 WHERE id=? AND version=?`).run(consent ? encode(consent) : null,
              encode(state), held, issuedStep(plan.progress, state), plan.quoteId, plan.version);
          evidence(result.changes === 1, "progress_changed");
        }
        // A different block or duration creates a different quote. It must
        // never circumvent a pending or orphaned step for the same name.
        const key = paymentKey(plan);
        db.exec("BEGIN IMMEDIATE");
        try {
          if (verified) {
            // Detect any competing settlement or hint since the network reads.
            const current = priors(db, plan);
            evidence(current.length === verified.length && current.every((prior, i) =>
              prior.quoteId === verified[i].plan.quoteId && prior.version === verified[i].plan.version), "progress_changed");
          }
          const held = progress.pending || progress.hold ? key : null;
          // Reject stale resumes first. A direct confirmation takes precedence
          // over another quote waiting on the same hash.
          update(progress, held);
          const claimed: Hex[] = [];
          function consume(owner: Plan, proof: Proof) {
            const result = db.prepare("INSERT OR IGNORE INTO member_settlement VALUES (?,?,?)")
              .run(owner.scope.chainId, proof.hashTx, owner.quoteId);
            if (!result.changes) return false;
            claimed.push(proof.hashTx);
            return true;
          }
          for (const proof of progress.confirmed.slice(plan.progress.confirmed.length)) {
            check(consume(plan, proof), "already_consumed");
          }
          // Only an unheld duplicate can yield its claim to a shared receipt.
          const ordered = (verified ?? []).toSorted((a, b) =>
            Number(Boolean(b.plan.progress.hold)) - Number(Boolean(a.plan.progress.hold)));
          for (const { plan: prior, progress: state } of ordered) {
            if (encode(state) === encode(prior.progress)) continue;
            let resolved = state;
            for (const proof of state.confirmed.slice(prior.progress.confirmed.length)) {
              if (consume(prior, proof)) continue;
              evidence(!prior.progress.hold, "reconcile_previous_payment");
              resolved = { confirmed: prior.progress.confirmed, conflict: "already_consumed" };
            }
            db.prepare(`UPDATE member_payment SET progress=?, held_payment=NULL, issued_step=?, version=version+1 WHERE id=?`)
              .run(encode(resolved), issuedStep(prior.progress, resolved), prior.quoteId);
          }
          for (const hash of claimed) {
            // A second quote waiting solely on this receipt has lost the claim.
            // Preserve prior proofs and never release an independent hold.
            db.prepare(`UPDATE member_payment SET held_payment=NULL, version=version+1,
                issued_step=coalesce(issued_step, json_extract(progress,'$.step')),
                progress=json_object('confirmed', json_extract(progress,'$.confirmed'), 'conflict','already_consumed')
              WHERE held_payment=? AND json_extract(progress,'$.pending')=?
                AND json_extract(progress,'$.hold') IS NULL`).run(key, hash);
          }
          if (progress.step && !held && !progress.conflict) {
            evidence(!db.prepare("SELECT 1 FROM member_payment WHERE held_payment=? AND id<>?")
              .get(key, plan.quoteId), "reconcile_previous_payment");
          }
          db.exec("COMMIT");
          return { ...plan, consent, progress, version: plan.version + 1 };
        } catch (error) {
          db.exec("ROLLBACK");
          if (error instanceof WriteIssue && error.message === "already_consumed") {
            const p = plan.progress;
            if (p.hold) {
              // A duplicate hint cannot resolve a separate hold. Keep the
              // outstanding step so its own transaction can still be verified.
              update({ ...p, pending: undefined, observed: undefined }, key);
            } else {
              update({ confirmed: p.confirmed, conflict: error.message }, null);
            }
          }
          throw error;
        }
      });
    },
  };
}
