import { isDeepStrictEqual as equal } from "node:util";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import { check, evidence, readBody, valid, WriteIssue } from "../packages/community-names/operator-write-intent.ts";
import { isCanonicalSharedLabel, requireV4, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import type { Verified } from "../packages/community-names/operator-policy-read.ts";
import { parseSharedRegistrySourceV4, verifySharedSourceV4, type PinnedV4Reader, type SharedV4SourceOptions }
  from "../packages/community-names/v4-source.ts";
import { agreed, funds, latestReader, terms, verifyAsset, YEAR, type Asset, type Order }
  from "../packages/community-names/member-payment-terms.ts";
import { explainsStep, historicalHold, paymentStore, type CheckedPayment, type Consent, type Plan, type Progress, type Proof, type Scope, type Step }
  from "../packages/community-names/member-payment-store.ts";
import { blockPlausible, canonical, checkUnreported, confirm, drift, exactEffect, nextStep, pendingEffect, renewalEffect,
  simulate, UnreportedEffect, verifyHistory } from "../packages/community-names/member-payment-evidence.ts";
import { claimsSnapshot, reminders, selection } from "../packages/community-names/member-payment-reminders.ts";

export interface MemberPaymentOptions {
  claimsDbPath: string;
  paymentsDbPath: string;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  usdm: Asset;
  entranceLabel(tld: string): string | null;
  // The host resolves the current session, checks the CSRF token and
  // re-reads proved wallet links on each call, including after network work.
  authenticate(request: Request): Promise<null | {
    subjectId: string; sessionWallet: Address; linkedWallets: readonly Address[]; csrfValid: boolean;
  }>;
}

async function member(options: MemberPaymentOptions, request: Request) {
  const session = await options.authenticate(request);
  if (!session) throw new WriteIssue(401, "unauthenticated");
  if (request.method === "POST" && request.headers.has("cookie") &&
    (!session.csrfValid || request.headers.get("origin") !== new URL(request.url).origin)) {
    throw new WriteIssue(403, "forbidden");
  }
  const wallets = [...new Set([session.sessionWallet, ...session.linkedWallets].map(w => getAddress(w)))].sort();
  requireV4(session.subjectId.length > 0 && session.subjectId.length <= 128 && !wallets.includes(zeroAddress),
    "invalid_session");
  return { subjectId: session.subjectId, sessionWallet: getAddress(session.sessionWallet), wallets };
}

function fields(body: unknown, keys: string[]) {
  valid(body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every(k => keys.includes(k)));
  return body as Record<string, unknown>;
}

function hash(value: unknown) {
  valid(typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value) && BigInt(value) !== 0n);
  return value.toLowerCase() as Hex;
}

function parseOrder(body: unknown, action: string): Order {
  const { signer, years, label, tokenId } = fields(body, ["signer", "years", action === "buy" ? "label" : "tokenId"]);
  valid(typeof signer === "string" && isAddress(signer) && signer !== zeroAddress &&
    typeof years === "number" && Number.isInteger(years) && years >= 1 && years <= 5);
  if (action === "buy") {
    valid(typeof label === "string" && parseNameLabel(label)?.ascii === label && isCanonicalSharedLabel(label));
    return { action, signer: getAddress(signer), years, label };
  }
  valid(typeof tokenId === "string" && /^[1-9][0-9]{0,77}$/.test(tokenId) && BigInt(tokenId) < 1n << 256n);
  return { action: "renew", signer: getAddress(signer), years, tokenId: BigInt(tokenId) };
}

function accept(body: unknown, plan: Plan): Consent {
  if (plan.terms.action === "renew") {
    fields(body, ["quoteId"]);
    return { maxRoyaltyBps: 0 };
  }
  const { maxRoyaltyBps = 0, makePrimary, selectionRevision } =
    fields(body, ["quoteId", "maxRoyaltyBps", "makePrimary", "selectionRevision"]);
  valid(typeof maxRoyaltyBps === "number" && Number.isInteger(maxRoyaltyBps) && maxRoyaltyBps >= 0 && maxRoyaltyBps <= 10000);
  check(maxRoyaltyBps === plan.terms.royaltyBps, "royalty_not_reviewed");
  if (makePrimary === undefined && selectionRevision === undefined) return { maxRoyaltyBps };
  valid(typeof makePrimary === "boolean" && typeof selectionRevision === "number" && Number.isSafeInteger(selectionRevision));
  check(selectionRevision === plan.selectionRevision);
  return { maxRoyaltyBps, choice: { makePrimary, selectionRevision } };
}

function json(value: unknown, status = 200, allow?: string) {
  return new Response(JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", ...(allow && { allow }) },
  });
}

const approvalWarning = "Approval has no deadline. Any remaining allowance can outlive a failed or expired payment.";
function review(plan: Plan) {
  const { order, terms, quoteId, deadline, estimatedExpiry, selectionRevision, scope, consent } = plan;
  return { order, terms, quoteId, deadline, estimatedExpiry, selectionRevision, asset: scope.asset,
    registry: scope.registry, tld: scope.tld, namespaceId: scope.namespaceId, enrollmentEpoch: scope.enrollmentEpoch,
    choice: consent?.choice, confirmed: plan.progress.confirmed, approvalWarning, freshPreSignCheckRequired: true,
    warning: order.action === "buy"
      ? "V5 caps prices and royalty. Generation, price mix and revisions can change before mining."
      : "Anyone can pay. V5 cannot bind the holder or prior expiry. A transfer or another renewal can change the result." };
}

function attachHint(plan: Plan, hint: Hex, store: ReturnType<typeof paymentStore>) {
  const p = plan.progress;
  if (p.confirmed.some(proof => proof.hashTx === hint)) return plan;
  check(p.conflict !== "already_consumed", "already_consumed");
  const step = p.step ?? (p.conflict ? store.retiredStep(plan) : undefined);
  check(step && (!p.pending || p.pending === hint), "replacement_requires_review");
  return p.pending ? plan : store.save(plan, { ...p, step, pending: hint });
}

function usesAllowance(step: Step) {
  return step.method === "approve" || step.method === "reset";
}

function clearHold(progress: Progress): Progress {
  return { ...progress, hold: undefined, inferred: undefined, inferredExpiry: undefined,
    observed: undefined, observedExpiry: undefined };
}

function isMismatch(error: unknown): error is WriteIssue {
  return error instanceof WriteIssue && error.status === 409 && error.message === "transaction_mismatch";
}

type Payment = { owner: Plan; proof: Proof; fresh: boolean };
type PendingMode = "none" | "wait" | "safe-explain";
type ActiveCheck = { reason: string; expiry?: bigint } | { explained: true };

function canExplain(p: Progress) {
  return !p.hold || historicalHold(p.hold) || p.inferred;
}

// A mismatched hash rules out that transaction alone. Before retiring an
// active call, look for independent evidence that it may have executed.
async function checkActiveStep(v: Verified, latest: PinnedV4Reader, store: ReturnType<typeof paymentStore>,
                               plan: Plan, step: Step, extraPayments: Payment[] = [],
                               pendingMode: PendingMode = "none"): Promise<ActiveCheck | undefined> {
  try {
    if (canExplain(plan.progress) && await explainedBySibling(v, latest, store, plan, step, extraPayments, pendingMode)) {
      return { explained: true };
    }
    let allowance = step.allowance;
    if (usesAllowance(step)) {
      const { asset } = plan.scope;
      const { signer } = plan.order;
      const [money, tip] = await Promise.all([funds(v, v.reader, asset, signer), funds(v, latest, asset, signer)]);
      evidence(money.allowance === tip.allowance, "heads_unsettled");
      allowance = money.allowance;
    }
    await checkUnreported(v, latest, plan, step, allowance);
  } catch (error) {
    if (error instanceof WriteIssue && error.status === 202 && error.message !== "reconcile_previous_payment") {
      return { reason: error.message, expiry: error instanceof UnreportedEffect ? error.expiry : undefined };
    }
    throw error;
  }
}

// A sibling receipt only explains the cancelled call if both heads still
// match that exact settlement. A further extension needs its own evidence.
async function explainedBySibling(v: Verified, latest: PinnedV4Reader, store: ReturnType<typeof paymentStore>,
                                  plan: Plan, step: Step, extraPayments: Payment[] = [], pendingMode: PendingMode = "none") {
  if (step.method !== "register" && step.method !== "renew") return false;
  await canonical(latest, step.baseline);
  for (const { owner, proof } of extraPayments) {
    if (explainsStep(owner, proof, plan) && await exactEffect(v, latest, owner, plan, proof)) return true;
  }
  let uncertain = false;
  const siblings = store.priors(plan);
  const safeExpiries = new Set<bigint>();
  for (const owner of siblings) {
    const stored = owner.progress.confirmed.find(item => explainsStep(owner, item, plan));
    if (!stored) continue;
    try {
      const confirmed = await verifyHistory(v, owner, latest);
      const proof = confirmed.find(item => explainsStep(owner, item, plan));
      if (!proof) continue;
      if (await exactEffect(v, latest, owner, plan, proof)) return true;
      if (proof.method === "renew" && proof.expiry !== undefined) safeExpiries.add(proof.expiry);
    } catch (error) {
      if (!(error instanceof WriteIssue && error.status === 202)) throw error;
      // A temporary outage belongs to the receipt. A replacement branch
      // or a further extension still needs independent evidence on this step.
      if (await blockPlausible(v.reader, stored) && await blockPlausible(latest, stored) &&
          await exactEffect(v, latest, owner, plan, stored)) {
        store.hold(owner, error.message);
        uncertain = true;
      }
    }
  }
  evidence(!uncertain, "reconcile_previous_payment");
  if (pendingMode === "none") return false;
  for (const owner of siblings) {
    const { pending, step: issued } = owner.progress;
    if (!pending || issued?.method !== step.method) continue;
    let history: Proof[];
    try { history = await verifyHistory(v, owner, latest); }
    catch (error) {
      if (error instanceof WriteIssue) continue;
      throw error;
    }
    // Safe can advance before the sibling saves its receipt. Only that
    // sibling may claim it, but a verified receipt can rule out a wrong hint.
    let proof: Proof;
    try { proof = await confirm(v, owner, issued, pending, history.at(-1)); }
    catch (error) {
      if (!(error instanceof WriteIssue)) throw error;
      if (pendingMode !== "wait") continue;
      try { proof = await confirm({ ...v, reader: latest }, owner, issued, pending, history.at(-1)); }
      catch (tipError) {
        if (tipError instanceof WriteIssue) continue;
        throw tipError;
      }
      if (proof.number > v.reader.block.number && explainsStep(owner, proof, plan) &&
          await pendingEffect(v, latest, owner, plan, proof, safeExpiries)) {
        throw new WriteIssue(202, "reconcile_previous_payment");
      }
      continue;
    }
    if (!explainsStep(owner, proof, plan) || !await exactEffect(v, latest, owner, plan, proof)) continue;
    if (pendingMode === "safe-explain") return true;
    throw new WriteIssue(202, "reconcile_previous_payment");
  }
  return false;
}

class PriorHold extends WriteIssue {
  readonly quoteIds: Hex[];
  constructor(quoteIds: Hex[]) {
    super(202, "reconcile_previous_payment");
    this.quoteIds = quoteIds;
  }
}

async function priorPayments(v: Verified, latest: PinnedV4Reader, store: ReturnType<typeof paymentStore>,
                             plan: Plan, current: Progress) {
  // A blocker on one quote must not hide provisional effects on another.
  let pass1Blocker = false;
  const heldPriors: Hex[] = [];
  const payments: Payment[] = [];
  const mismatches: { entry: CheckedPayment; step: Step; confirmed: Proof[] }[] = [];
  function noteSettlements(owner: Plan, proofs: Proof[]) {
    for (const [index, proof] of proofs.entries()) {
      if (!proof.reverted && proof.expiry !== undefined) {
        payments.push({ owner, proof, fresh: index >= owner.progress.confirmed.length });
      }
    }
  }
  async function explainedExact(prior: Plan, freshOnly: boolean) {
    for (const { owner, proof, fresh } of payments) {
      if ((!freshOnly || fresh) && explainsStep(owner, proof, prior) &&
          await exactEffect(v, latest, owner, prior, proof)) return true;
    }
    return false;
  }
  noteSettlements(plan, current.confirmed);
  // Verify receipts before attributing effects, preserving ID order for save().
  const verified: CheckedPayment[] = store.priors(plan).map(prior => ({ plan: prior, progress: prior.progress }));
  for (const entry of verified) {
    const prior = entry.plan;
    const { pending, step, hold, conflict } = prior.progress;
    // A free extension cannot cause a payment or execute again after its
    // deadline. Keep it in the version check without rewriting its evidence.
    if (prior.terms.totalCost === 0n && plan.terms.totalCost === 0n &&
        prior.deadline < v.reader.block.timestamp && !step && !pending && !hold) continue;
    if (step && !pending && !prior.progress.confirmed.length) continue;
    try {
      const confirmed = await verifyHistory(v, prior, latest);
      if (pending && step) {
        // Only the original review can prove what the submitted hash authorized.
        try {
          const proof = await confirm(v, prior, step, pending, confirmed.at(-1));
          confirmed.push(proof);
          entry.progress = proof.reverted ? { confirmed, conflict: "reverted" } : { confirmed };
        } catch (error) {
          if (!canExplain(prior.progress)) throw error;
          if (error instanceof WriteIssue && error.status === 202 && !conflict) {
            const active = await checkActiveStep(v, latest, store, prior, step);
            if (active && "reason" in active) store.observe(prior, active.reason, active.expiry);
            throw error;
          }
          if (!isMismatch(error)) throw error;
          mismatches.push({ entry, step, confirmed });
        }
      } else if (!equal(confirmed, prior.progress.confirmed) || (!step && hold)) {
        entry.progress = step ? { ...prior.progress, confirmed } : clearHold({ ...prior.progress, confirmed });
      }
      noteSettlements(prior, confirmed);
    } catch (error) {
      if (!(error instanceof WriteIssue)) throw error;
      if (!pending) store.hold(prior, error.message);
      pass1Blocker = true;
    }
  }
  // A correct sibling can sort after the wrong hint. Resolve mismatches only
  // once every proof in this scan is available for the same atomic save.
  for (const { entry, step, confirmed } of mismatches) {
    const prior = entry.plan;
    const { conflict, hold } = prior.progress;
    try {
      const active = conflict ? undefined : await checkActiveStep(v, latest, store, prior, step, payments);
      if (!(active && "explained" in active)) {
        const observed = active?.reason ?? prior.progress.observed;
        if (observed || (hold && !historicalHold(hold))) {
          if (observed) store.hold(prior, observed);
          pass1Blocker = true;
          continue;
        }
      }
      entry.progress = { confirmed, conflict: conflict ?? "transaction_mismatch" };
    } catch (error) {
      if (!(error instanceof WriteIssue)) throw error;
      pass1Blocker = true;
    }
  }
  for (const entry of verified) {
    const { plan: prior, progress } = entry;
    const { pending, step, hold, conflict } = progress;
    if (!step || pending) continue;
    // A receipt verified in this pass can release a matching inference
    // when save() atomically claims it. Independent holds still block.
    if (!pass1Blocker && progress.inferred && await explainedExact(prior, false)) {
      if (!await explainedExact(prior, true)) entry.progress = clearHold(progress);
      continue;
    }
    const sticky = hold && !historicalHold(hold);
    if (sticky) {
      heldPriors.push(prior.quoteId);
      if (!progress.inferred || conflict || step.method !== "renew") continue;
    }
    // Wallet-wide allowance changes cannot identify an unsigned approval.
    if (!hold && (usesAllowance(step) || await explainedExact(prior, false))) continue;
    try {
      if (hold && !sticky) {
        if (!progress.confirmed.length) await verifyHistory(v, prior, latest);
        await canonical(latest, step.baseline);
        if (await explainedExact(prior, false)) {
          entry.progress = clearHold(progress);
          continue;
        }
      } else if (!hold && !progress.confirmed.length) {
        await verifyHistory(v, prior, latest);
      }
      if (!conflict) await checkUnreported(v, latest, prior, step, step.allowance);
      if (hold && !sticky) entry.progress = clearHold(progress);
    } catch (error) {
      if (!(error instanceof WriteIssue)) throw error;
      const expiry = error instanceof UnreportedEffect ? error.expiry : undefined;
      if (!sticky || expiry !== undefined) store.holdPrior(prior, error.message, expiry);
      if (sticky) continue;
      heldPriors.push(prior.quoteId);
    }
  }
  if (pass1Blocker) throw new WriteIssue(202, "reconcile_previous_payment");
  if (heldPriors.length) throw new PriorHold(heldPriors);
  const watermark = plan.terms.action === "renew" ? store.watermark(plan) : undefined;
  if (watermark !== undefined) {
    // Only a receipt that this save will claim can clear the watermark.
    for (const { owner, proof, fresh } of payments) {
      if (fresh && proof.method === "renew" && proof.expiry !== undefined && proof.expiry >= watermark &&
          await exactEffect(v, latest, owner, plan, proof)) return verified;
    }
    throw new WriteIssue(202, "reconcile_previous_payment");
  }
  return verified;
}

// Unmounted. The only network dependency is a host-selected local read endpoint.
export async function memberPaymentApi(request: Request, options: MemberPaymentOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const route = /^\/api\/pirate-names\/member\/(?:reminders|tlds\/([^/]+)\/(buy|renew)-(quote|preview|resume))$/.exec(url.pathname);
  if (!route) return null;
  const [, segment, action, operation] = route;
  const store = paymentStore(options.paymentsDbPath);
  let plan: Plan | undefined;
  let allowance: bigint | undefined;
  let pins = {};
  try {
    const account = await member(options, request);
    const { wallets, subjectId } = account;
    const method = segment ? "POST" : "GET";
    if (request.method !== method) return json({ error: "method_not_allowed" }, 405, method);
    valid(!url.search);
    let tld: string | null = null;
    if (segment) {
      try { tld = parseTldLabel(decodeURIComponent(segment)); } catch { valid(false); }
      valid(tld);
    }
    const body = segment ? await readBody(request) : undefined;
    const { claimsDbPath: path, sourceOptions, entranceLabel } = options;
    const source = parseSharedRegistrySourceV4(sourceOptions.source);
    const endpoint = new URL(sourceOptions.rpcUrl);
    requireV4(source.chainId !== 4326 && /^0x[0-9a-f]{64}$/i.test(options.communityId) &&
      endpoint.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname), "invalid_config");
    const deployment = { chainId: source.chainId, registry: getAddress(source.registry),
      deploymentBlock: source.deployment.blockNumber, communityId: options.communityId.toLowerCase() as Hex };
    const asset: Asset = { chainId: options.usdm.chainId, address: getAddress(options.usdm.address),
      decimals: options.usdm.decimals };
    const snapshot = () => claimsSnapshot(path, deployment, entranceLabel, tld ? undefined : wallets);
    const { rows, index } = snapshot();
    const row = rows.find(r => r.tld === tld);
    let scope: Scope | undefined, order: Order | undefined, consent: Consent | undefined;
    if (tld) {
      if (!row) throw new WriteIssue(404, "tld_not_found");
      scope = { ...deployment, asset, tld, namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch,
        entrance: row.entrance, subjectId };
      let hint: Hex | undefined;
      if (operation === "quote") order = parseOrder(body, action);
      else {
        const input = fields(body, operation === "resume" ? ["quoteId", "transactionHash"] :
          ["quoteId", "makePrimary", "selectionRevision", "maxRoyaltyBps"]);
        const stored = store.get(hash(input.quoteId));
        if (!stored || !equal(stored.scope, scope) || stored.order.action !== action) throw new WriteIssue(404, "quote_not_found");
        order = stored.order;
        if (operation === "preview") {
          consent = accept(body, stored);
          check(!stored.consent || equal(consent, stored.consent), "consent_changed");
        } else {
          check(stored.consent, "acceptance_required");
          if (input.transactionHash !== undefined) hint = hash(input.transactionHash);
        }
        plan = stored;
      }
      if (!wallets.includes(order.signer)) throw new WriteIssue(403, "forbidden");
      if (plan && hint) plan = attachHint(plan, hint, store);
    }

    async function recheck() {
      if (!equal(account, await member(options, request))) throw new WriteIssue(403, "forbidden");
      const current = snapshot();
      if (index) check(equal({ rows, index }, current), "index_changed");
      else {
        const active = current.rows.find(r => r.tld === tld);
        check(active && active.enrollmentEpoch === row?.enrollmentEpoch && active.entrance === row.entrance);
      }
    }
    let next: Progress | undefined;
    let mismatchHold: string | undefined;
    let mismatchExpiry: bigint | undefined;
    let mismatchChecked = false;
    let mismatchExplained = false;
    let checked = false;
    try {
      const v = await verifySharedSourceV4(sourceOptions);
      let latest: PinnedV4Reader | undefined;
      let pendingChecked = false;
      let pendingObserved: Extract<ActiveCheck, { reason: string }> | undefined;
      let finished = false;
      async function finish() {
        try { await Promise.all([v.finish(), latest?.verifyCanonical()]); }
        catch (error) {
          // A provisional effect may disappear even between reading latest
          // and verifying its pin. Persist uncertainty before surfacing 503.
          if (plan && pendingChecked) {
            store.observe(plan, pendingObserved?.reason ?? "checkpoint_unconfirmed", pendingObserved?.expiry);
          } else if (plan && (plan.progress.step || plan.progress.confirmed.length) && (!plan.progress.pending || mismatchChecked)) {
            store.hold(plan, mismatchHold ?? plan.progress.observed ?? "checkpoint_unconfirmed");
          }
          throw error;
        } finally {
          finished = true;
          try { await recheck(); }
          catch (error) {
            if (plan && mismatchChecked && !mismatchExplained) {
              const promote = mismatchHold ?? plan.progress.observed;
              if (promote) store.hold(plan, promote);
            }
            throw error;
          } finally { checked = true; }
        }
      }
      let effectsChecked = false;
      try {
        latest = await latestReader(v, sourceOptions);
        pins = { checkedBlock: v.reader.block, latestBlock: latest.block };
        await agreed(v, latest, reader => verifyAsset(v, reader, asset));
        if (index) {
          const result = await reminders(v, latest, deployment, subjectId, rows, index);
          await finish();
          return json({ ...result, ...pins, asset });
        }
        requireV4(row && order && scope, "invalid_config");
        if (plan) {
          const p = plan.progress;
          const confirmed = await verifyHistory(v, plan, latest);
          next = equal(confirmed, p.confirmed) ? p : { ...p, confirmed };
          // With no outstanding handoff, verified history resolves the hold.
          // A missing hash for an issued call still needs explicit evidence.
          if (p.hold && !p.step && !p.pending) next = clearHold({ ...p, confirmed });
          if (p.pending && p.step) {
            try {
              const proof = await confirm(v, plan, p.step, p.pending, confirmed.at(-1));
              next = { confirmed: [...confirmed, proof] };
            } catch (error) {
              if (!p.conflict && canExplain(p)) {
                if (error instanceof WriteIssue && error.status === 202) {
                  pendingChecked = true;
                  const active = await checkActiveStep(v, latest, store, plan, p.step);
                  if (active && "reason" in active) {
                    pendingObserved = active;
                    try {
                      // Report an agreed allowance on a pending payment, but never use
                      // wallet-wide changes as evidence that this payment executed.
                      if (!usesAllowance(p.step) && plan.terms.totalCost > 0n) {
                        const [safe, tip] = await Promise.all([
                          funds(v, v.reader, asset, order.signer), funds(v, latest, asset, order.signer),
                        ]);
                        if (safe.allowance === tip.allowance) allowance = safe.allowance;
                      }
                    } finally { store.observe(plan, active.reason, active.expiry); }
                  }
                } else if (isMismatch(error)) {
                  mismatchChecked = true;
                  const active = await checkActiveStep(v, latest, store, plan, p.step, [], "safe-explain");
                  mismatchExplained = Boolean(active && "explained" in active);
                  if (active && "reason" in active) {
                    mismatchHold = active.reason;
                    mismatchExpiry = active.expiry;
                  }
                }
              }
              throw error;
            }
          }
          const last = next.confirmed.at(-1);
          if (last?.expiry !== undefined) {
            // The canonical receipt settles payment. Later funds are display only.
            const [money, changed, exact] = await Promise.all([
              funds(v, latest, asset, order.signer), drift(v, latest, plan, last.expiry),
              exactEffect(v, latest, plan, plan, last),
            ]);
            // A later extension may be visible before any other preview runs.
            // Record it before final verification, never on a read-only replay.
            if (next !== p && !exact && last.method === "renew") {
              const { reason, expiry } = await renewalEffect(v, latest, plan);
              if (expiry > last.expiry) {
                store.noteRenewal(plan, expiry);
                for (const prior of store.priors(plan)) {
                  const { step, pending, conflict } = prior.progress;
                  if (step?.method !== "renew" || conflict || prior.terms.action !== "renew" ||
                      prior.terms.proposedExpiry > expiry) continue;
                  if (!pending) store.holdPrior(prior, reason, expiry);
                  else if (pending === last.hashTx) store.observe(prior, reason, expiry);
                }
              }
            }
            await finish();
            if (next !== p || next.hold) plan = store.save(plan, { confirmed: next.confirmed }, plan.consent, undefined, exact);
            return json({ status: "complete", ...review(plan), ...pins, ...money, drift: changed });
          }
        }
        const [money, tip] = await Promise.all([
          funds(v, v.reader, asset, order.signer), funds(v, latest, asset, order.signer),
        ]);
        const allowanceAgreed = money.allowance === tip.allowance;
        if (allowanceAgreed) allowance = money.allowance;
        if (plan && next?.step && !next.pending) {
          // A settled sibling invalidates these terms even during unrelated allowance lag.
          if (canExplain(next) && await explainedBySibling(v, latest, store, plan, next.step, [], "wait")) {
            next = clearHold(next);
            throw new WriteIssue(409, latest.block.timestamp > plan.deadline ? "deadline_expired" : "terms_changed");
          }
          if (usesAllowance(next.step)) evidence(allowanceAgreed, "heads_unsettled");
          await checkUnreported(v, latest, plan, next.step, money.allowance);
          if (historicalHold(next.hold)) next = clearHold(next);
        }
        // A shorter renewal can cause lag without reaching this step's expiry.
        // Check sibling calls before waiting on funds or terms.
        const fundsLag = !allowanceAgreed || money.balance !== tip.balance;
        const initialPriors = plan && next && !next.pending && !next.conflict &&
          !next.confirmed.at(-1)?.reverted && (fundsLag || next.step || money.balance >= plan.terms.totalCost)
          ? await priorPayments(v, latest, store, plan, next) : undefined;
        if (fundsLag) {
          // An unrelated allowance change cannot extend an expired payment.
          if (plan && next?.step && !usesAllowance(next.step) && !next.hold && !next.pending && !next.conflict) {
            check(latest.block.timestamp <= plan.deadline, "deadline_expired");
          }
          await finish();
          if (plan && next && !plan.progress.pending && next !== plan.progress) store.save(plan, next);
          return json({ status: "waiting", reason: "heads_unsettled", ...pins, approvalWarning });
        }
        if (!plan) {
          const current = await terms(v, latest, row, order);
          const end = (current.action === "buy" ? current.authorityValidUntil : current.graceEnd) - 1n;
          const short = latest.block.timestamp + 300n;
          const deadline = short < end ? short : end;
          const estimatedExpiry = current.action === "buy" ? latest.block.timestamp + BigInt(order.years) * YEAR
            : current.proposedExpiry;
          const { number, hash } = latest.block;
          await finish();
          const quote = { scope, order, terms: current, pin: { number, hash }, deadline, estimatedExpiry,
            ...(action === "buy" && { selectionRevision: selection(path, deployment, subjectId) }) };
          const quoteId = store.quote(quote);
          return json({ status: "quote", ...pins, ...money, ...review({ ...quote, quoteId, progress: { confirmed: [] }, version: 0 }) });
        }

        requireV4(next, "missing_progress");
        const last = next.confirmed.at(-1);
        if (last?.reverted) throw new WriteIssue(409, "reverted");
        // Price or eligibility can change without the issued call taking effect.
        effectsChecked = true;
        if (next.conflict) throw new WriteIssue(409, next.conflict);
        check(latest.block.timestamp <= plan.deadline, "deadline_expired");
        const current = await terms(v, latest, row, order, true);
        check(equal(plan.terms, current), "terms_changed");
        if (last) check(allowance === (last.method === "reset" ? 0n : current.totalCost), "allowance_changed");
        else if (next.step && !usesAllowance(next.step)) check(money.allowance >= current.totalCost, "allowance_changed");
        evidence(!next.hold, next.hold);
        const accepted = { ...plan, consent: plan.consent ?? consent };
        const step = next.step ?? nextStep(accepted, money.allowance, latest);
        const verified = money.balance >= current.totalCost
          ? initialPriors ?? await priorPayments(v, latest, store, plan, next) : undefined;
        const call = verified ? await simulate(latest, accepted, step) : undefined;
        await finish();
        if (!plan.consent && consent?.choice?.makePrimary) {
          check(selection(path, deployment, subjectId) === plan.selectionRevision, "selection_changed");
        }
        plan = store.save(plan, call ? { ...next, step } : next, accepted.consent, verified);
        return json({ status: call ? "ready" : "insufficient_funds", ...review(plan), ...pins, ...money, call });
      } catch (error) {
        // Preserve evidence before final verification or loss of access can
        // mask it. A conflict or another quote's hold is not new evidence.
        if (!effectsChecked && plan && error instanceof WriteIssue && error.status === 202 &&
            error.message !== "reconcile_previous_payment" && error.message !== "progress_changed" &&
            (plan.progress.step || plan.progress.confirmed.length) && !plan.progress.pending) {
          store.hold(plan, error.message);
        }
        throw error;
      } finally {
        if (!finished) await finish();
      }
    } catch (error) {
      if (!checked) await recheck();
      // A concurrent resume may have settled the earlier call during recheck.
      if (error instanceof PriorHold) evidence(error.quoteIds.some(id => store.get(id)?.progress.hold), "progress_changed");
      if (plan && error instanceof WriteIssue && error.status === 409 &&
          error.message !== "already_consumed" && error.message !== "progress_changed" &&
          (plan.progress.step || (next && next !== plan.progress))) {
        let base = next ?? plan.progress;
        // A proven mismatch disqualifies only the hint. Keep independent
        // evidence and the original conflict so the real hash can still settle.
        const mismatch = error.message === "transaction_mismatch";
        const promote = mismatch && !mismatchExplained ? mismatchHold ?? base.observed : undefined;
        if (mismatch && mismatchChecked && (mismatchExplained || (!promote && historicalHold(base.hold)))) {
          base = clearHold(base);
        }
        if (promote && historicalHold(base.hold)) base = { ...clearHold(base), hold: promote };
        if (base.inferred && mismatchExpiry !== undefined &&
            (base.inferredExpiry === undefined || mismatchExpiry > base.inferredExpiry)) {
          base = { ...base, inferredExpiry: mismatchExpiry };
        }
        const hold = base.hold ?? promote;
        const observed = mismatch ? undefined : base.observed;
        const observedExpiry = mismatch ? undefined : base.observedExpiry;
        const pending = mismatch ? undefined : base.pending;
        const conflict = mismatch && (hold || base.conflict) ? base.conflict : error.message;
        const step = hold || pending ? base.step : undefined;
        try { store.save(plan, { ...base, pending, step, hold, observed, observedExpiry, conflict }); }
        catch (saveError) {
          // A concurrent retirement can change the version without settling the call.
          if (promote) store.hold(plan, promote);
          throw saveError;
        }
      }
      throw error;
    }
  } catch (error) {
    const status = error instanceof WriteIssue ? error.status : 503;
    const reason = error instanceof WriteIssue ? error.message :
      error instanceof V4RegistryError && error.code === "indexer_scope_mismatch" ? error.code : "source_unavailable";
    const details = status === 403 || status === 401 ? {} : { ...pins, allowance, approvalWarning };
    if (status === 202) return json({ status: "waiting", reason, ...details, ...(segment ? {} : { indexUpToDate: false, reminders: null }) });
    return json({ status: status === 409 ? "conflict" : "error", error: reason, ...details }, status);
  }
}
