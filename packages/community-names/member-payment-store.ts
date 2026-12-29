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
  confirmed: Proof[]; step?: Step; pending?: Hex; hold?: string; inferred?: boolean;
  inferredExpiry?: bigint; observed?: string; observedExpiry?: bigint; conflict?: string;
};
export type Plan = Quote & { quoteId: Hex; consent?: Consent; progress: Progress; version: number };
export type CheckedPayment = { plan: Plan; progress: Progress };

export function historicalHold(reason?: string) {
  return reason === "receipt_unconfirmed" || reason === "checkpoint_orphaned";
}

function heldProgress(observed: Progress, current: Progress, reason: string, issued: unknown,
                      inferred = false, expiry?: bigint): Progress | undefined {
  const raised = expiry !== undefined && (current.inferredExpiry === undefined || expiry > current.inferredExpiry);
  // Preserve the highest observed extension even if a shorter payment settles.
  if (current.hold && !historicalHold(current.hold)) {
    if (!current.inferred || historicalHold(reason) || (inferred && !raised)) return;
    if (inferred) reason = current.hold;
  } else if (current.hold === reason && (!current.inferred || (inferred && !raised))) {
    return;
  }
  const indirect = inferred && (!current.hold || current.inferred);
  const update = {
    hold: reason, observed: undefined, observedExpiry: undefined, inferred: indirect || undefined,
    inferredExpiry: indirect ? (raised ? expiry : current.inferredExpiry) : undefined,
  };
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
    return { ...current, step, ...update,
      conflict: current.conflict === "already_consumed" || current.conflict === "transaction_mismatch"
        ? undefined : current.conflict };
  }
  return { ...current, ...update };
}

// Effects seen while a hint is pending may belong to that same receipt.
// Keep them separate so another quote can still settle a shared hash.
function observedProgress(observed: Progress, current: Progress, reason: string, issued: unknown,
                          _inferred = false, expiry?: bigint): Progress | undefined {
  if (!observed.step || !observed.pending || current.confirmed.length !== observed.confirmed.length ||
      (current.hold && !historicalHold(current.hold) && !current.inferred)) return;
  if (current.pending === observed.pending && isDeepStrictEqual(current.step, observed.step)) {
    const raised = expiry !== undefined && (current.observedExpiry === undefined || expiry > current.observedExpiry);
    const sticky = current.observed && !historicalHold(current.observed);
    if (!raised && (sticky || current.observed === reason)) return;
    // A mismatch will discard the hint. Keep any higher threshold on the
    // existing inference as well, so a shorter proof cannot release it later.
    const inferredExpiry = current.inferred && expiry !== undefined &&
      (current.inferredExpiry === undefined || expiry > current.inferredExpiry) ? expiry : current.inferredExpiry;
    return { ...current, observed: sticky ? current.observed : reason, inferredExpiry,
      observedExpiry: raised ? expiry : current.observedExpiry };
  }
  // Only a concurrent mismatch can turn this read into an independent hold.
  if (!current.pending && !current.step && current.conflict === "transaction_mismatch") {
    return heldProgress(observed, current, reason, issued, false, expiry);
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

// Callers restrict both plans to the same chain, registry, signer and name.
export function explainsStep(owner: Plan, proof: Proof, candidate: Plan) {
  const { step } = candidate.progress;
  if (proof.reverted || proof.expiry === undefined || !step || step.method !== proof.method ||
      step.baseline.number >= proof.number) return false;
  if (proof.method === "renew") {
    const { inferredExpiry, observedExpiry } = candidate.progress;
    return candidate.terms.action === "renew" && proof.expiry >= candidate.terms.proposedExpiry &&
      (inferredExpiry === undefined || proof.expiry >= inferredExpiry) &&
      (observedExpiry === undefined || proof.expiry >= observedExpiry);
  }
  return proof.method === "register" && owner.terms.action === "buy" && candidate.terms.action === "buy" &&
    owner.terms.generation >= candidate.terms.generation;
}

function extraExpiry(progress: Progress, proof: Proof) {
  const { observedExpiry } = progress;
  if (proof.method === "renew" && !proof.reverted && proof.expiry !== undefined &&
      observedExpiry !== undefined && observedExpiry > proof.expiry) return observedExpiry;
}

function inferDuplicate(p: Progress, reason: string, expiry?: bigint): Progress {
  return { ...p, pending: undefined, observed: undefined, observedExpiry: undefined,
    hold: reason, inferred: true, inferredExpiry: expiry };
}

function readPlan(row: Record<string, unknown>): Plan {
  const quote = decode(String(row.quote));
  check(digest(quote) === row.id);
  return { ...quote, quoteId: row.id, consent: row.consent && decode(String(row.consent)),
    progress: decode(String(row.progress)), version: Number(row.version) };
}

// Check every issued call, including those with no submitted hash. Settled
// receipts and reverts still need verification after a chain reorganization.
const priorEvidence = `(json_type(progress,'$.confirmed[#-1].expiry') IS NOT NULL
  OR json_extract(progress,'$.confirmed[#-1].reverted') = 1
  OR json_type(progress,'$.step') IS NOT NULL)`;

function priors(db: DatabaseSync, plan: Plan) {
  const key = paymentKey(plan);
  return db.prepare(`SELECT * FROM member_payment WHERE id<>?
    AND json_extract(quote,'$.terms.nameKey')=? AND json_extract(quote,'$.order.signer')=?
    AND ${priorEvidence} ORDER BY id`)
    .all(plan.quoteId, plan.terms.nameKey, plan.order.signer).map(readPlan).filter(p => paymentKey(p) === key);
}

function maxConfirmedRenewal(db: DatabaseSync, plan: Plan) {
  let max = 0n;
  for (const owner of [plan, ...priors(db, plan)]) {
    for (const proof of owner.progress.confirmed) {
      if (proof.method === "renew" && !proof.reverted && proof.expiry !== undefined && proof.expiry > max) {
        max = proof.expiry;
      }
    }
  }
  return max;
}

function readWatermark(db: DatabaseSync, key: Hex) {
  const row = db.prepare("SELECT observed_expiry FROM member_renewal_watermark WHERE payment_key=?").get(key);
  return row && BigInt(String(row.observed_expiry));
}

// A late observation can outlive both the pending hash and the step that
// saw it. Keep the greatest unexplained expiry under the same payment lock.
function raiseWatermark(db: DatabaseSync, plan: Plan, expiry: bigint) {
  if (plan.terms.action !== "renew") return;
  const key = paymentKey(plan);
  if (expiry <= (readWatermark(db, key) ?? 0n) || expiry <= maxConfirmedRenewal(db, plan)) return;
  db.prepare("INSERT OR REPLACE INTO member_renewal_watermark(payment_key, observed_expiry) VALUES (?, ?)")
    .run(key, String(expiry));
}

// Never install even a single table into an existing claims, policy or write database.
export function paymentStore(path: string) {
  function use<T>(run: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('member_payment','member_settlement','member_renewal_watermark')`).get()) throw new Error("dedicated_store_required");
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
      ) STRICT;
      CREATE TABLE IF NOT EXISTS member_renewal_watermark (
        payment_key TEXT PRIMARY KEY, observed_expiry TEXT NOT NULL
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
  function record(plan: Plan, expiry?: bigint, change?: { reason: string; merge: typeof heldProgress; inferred?: boolean }) {
    use(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = getRow(db, plan.quoteId);
        if (row) {
          const current = readPlan(row);
          if (expiry !== undefined) raiseWatermark(db, current, expiry);
          const progress = change?.merge(plan.progress, current.progress, change.reason, row.issued_step,
            change.inferred, expiry);
          // A receipt may have settled while the scan was reading the chain.
          const explained = progress && progress.inferred && priors(db, current).some(owner =>
            owner.progress.confirmed.some(proof => explainsStep(owner, proof, { ...current, progress })));
          if (progress && !explained) db.prepare("UPDATE member_payment SET progress=?, held_payment=?, version=version+1 WHERE id=?")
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
    hold: (plan: Plan, reason: string) => record(plan, undefined, { reason, merge: heldProgress }),
    holdPrior: (plan: Plan, reason: string, expiry?: bigint) =>
      record(plan, expiry, { reason, merge: heldProgress, inferred: true }),
    observe: (plan: Plan, reason: string, expiry?: bigint) => record(plan, expiry, { reason, merge: observedProgress }),
    noteRenewal: (plan: Plan, expiry: bigint) => record(plan, expiry),
    watermark: (plan: Plan) => use(db => readWatermark(db, paymentKey(plan))),
    priors: (plan: Plan) => use(db => priors(db, plan)),
    quote(quote: Quote) {
      const id = digest(quote);
      use(db => db.prepare("INSERT INTO member_payment(id,quote,progress,version) VALUES (?,?,?,0) ON CONFLICT(id) DO NOTHING")
        .run(id, encode(quote), encode({ confirmed: [] })));
      return id;
    },
    // Only the initial acceptance can set consent. Consume proof and advance
    // that exact version together, including when two workers race on resume.
    save(plan: Plan, progress: Progress, consent = plan.consent, verified?: CheckedPayment[], releaseInferred = true): Plan {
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
          const claimed: { owner: Plan; proof: Proof }[] = [];
          function consume(owner: Plan, proof: Proof) {
            const result = db.prepare("INSERT OR IGNORE INTO member_settlement VALUES (?,?,?)")
              .run(owner.scope.chainId, proof.hashTx, owner.quoteId);
            if (!result.changes) return false;
            claimed.push({ owner, proof });
            return true;
          }
          for (const proof of progress.confirmed.slice(plan.progress.confirmed.length)) {
            check(consume(plan, proof), "already_consumed");
          }
          function savePrior(prior: Plan, state: Progress) {
            db.prepare(`UPDATE member_payment SET progress=?, held_payment=?, issued_step=?, version=version+1 WHERE id=?`)
              .run(encode(state), state.hold || state.pending ? key : null, issuedStep(prior.progress, state), prior.quoteId);
          }
          // Only an unheld duplicate can yield its claim to a shared receipt.
          const ordered = (verified ?? []).toSorted((a, b) =>
            Number(Boolean(b.plan.progress.hold)) - Number(Boolean(a.plan.progress.hold)));
          for (const { plan: prior, progress: state } of ordered) {
            if (encode(state) === encode(prior.progress)) continue;
            let resolved = state;
            for (const proof of state.confirmed.slice(prior.progress.confirmed.length)) {
              if (consume(prior, proof)) continue;
              const winner = claimed.find(item => item.proof.hashTx === proof.hashTx);
              evidence(!prior.progress.hold && extraExpiry(prior.progress, proof) === undefined &&
                (!winner || extraExpiry(winner.owner.progress, proof) === undefined) &&
                (releaseInferred || prior.progress.observed === undefined), "reconcile_previous_payment");
              resolved = { confirmed: prior.progress.confirmed, conflict: "already_consumed" };
            }
            savePrior(prior, resolved);
          }
          for (const { owner, proof } of claimed) {
            const ownerExtra = extraExpiry(owner.progress, proof);
            // Sharing a hash only accounts for the extension in that receipt.
            const duplicates = db.prepare(`SELECT * FROM member_payment WHERE held_payment=? AND id<>?
              AND json_extract(progress,'$.pending')=? AND json_extract(progress,'$.hold') IS NULL`)
              .all(key, owner.quoteId, proof.hashTx);
            for (const row of duplicates) {
              const candidate = readPlan(row);
              const p = candidate.progress;
              const own = extraExpiry(p, proof);
              const extra = own !== undefined && (ownerExtra === undefined || own > ownerExtra) ? own : ownerExtra;
              if (extra !== undefined || (!releaseInferred && p.observed !== undefined)) {
                savePrior(candidate, inferDuplicate(p, p.observed ?? owner.progress.observed ?? "heads_unsettled",
                  extra ?? p.observedExpiry));
              } else {
                savePrior(candidate, { confirmed: p.confirmed, conflict: "already_consumed" });
              }
            }
            // The settling quote may be the only poll that saw a second renewal.
            if (ownerExtra !== undefined) {
              for (const candidate of priors(db, owner)) {
                const p = candidate.progress;
                if (p.step?.method !== "renew" || p.pending || p.conflict || candidate.terms.action !== "renew" ||
                    candidate.terms.proposedExpiry > ownerExtra) continue;
                // A new preview cannot itself be the earlier outstanding call.
                if (candidate.quoteId === plan.quoteId && !plan.progress.step) continue;
                const raised = heldProgress(p, p, owner.progress.observed ?? "heads_unsettled", null, true, ownerExtra);
                if (raised) savePrior(candidate, raised);
              }
            }
            if (!releaseInferred || proof.reverted || proof.expiry === undefined) continue;
            if (proof.method === "renew") {
              const watermark = readWatermark(db, key);
              if (watermark !== undefined && proof.expiry >= watermark) {
                db.prepare("DELETE FROM member_renewal_watermark WHERE payment_key=?").run(key);
              }
            }
            // One payment can match more than one preview. Release only
            // matching inferences, in the same transaction as settlement.
            const candidates = db.prepare(`SELECT * FROM member_payment WHERE held_payment=? AND id<>?
              AND json_extract(progress,'$.pending') IS NULL AND json_extract(progress,'$.inferred')=1`)
              .all(key, owner.quoteId);
            for (const row of candidates) {
              const candidate = readPlan(row);
              if (!explainsStep(owner, proof, candidate)) continue;
              db.prepare(`UPDATE member_payment SET held_payment=NULL, version=version+1,
                progress=json_remove(progress,'$.hold','$.inferred','$.inferredExpiry','$.observed','$.observedExpiry') WHERE id=?`).run(candidate.quoteId);
            }
          }
          if (progress.step && !held && !progress.conflict) {
            // An observation can arrive after the scan without changing a quote version.
            if (plan.terms.action === "renew") evidence(readWatermark(db, key) === undefined, "reconcile_previous_payment");
            evidence(!db.prepare("SELECT 1 FROM member_payment WHERE held_payment=?")
              .get(key), "reconcile_previous_payment");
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
              update({ ...p, pending: undefined, observed: undefined, observedExpiry: undefined }, key);
            } else if (p.pending && p.observed && p.observedExpiry !== undefined) {
              const row = db.prepare(`SELECT p.* FROM member_settlement s JOIN member_payment p ON s.id=p.id
                WHERE s.chain=? AND s.hash=?`).get(plan.scope.chainId, p.pending);
              const winner = row && readPlan(row).progress.confirmed.find(item => item.hashTx === p.pending);
              if (winner?.expiry === undefined || winner.expiry < p.observedExpiry) {
                update(inferDuplicate(p, p.observed, p.observedExpiry), key);
              } else update({ confirmed: p.confirmed, conflict: error.message }, null);
            } else update({ confirmed: p.confirmed, conflict: error.message }, null);
          }
          throw error;
        }
      });
    },
  };
}
