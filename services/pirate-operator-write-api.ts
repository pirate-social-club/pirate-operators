import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decodeFunctionResult, zeroAddress, type Hex } from "viem";
import { parseTldLabel } from "../packages/community-names/name-label.ts";
import type { OperatorAuctions } from "../packages/community-names/operator-auction-guard.ts";
import { enrollment, policyScope, stillEnrolled, type PolicyOptions } from "../packages/community-names/operator-policy-read.ts";
import { canonicalPins, checkInterveningChanges, confirm, SettingsObservation } from "../packages/community-names/operator-write-evidence.ts";
import { check, checkSurface, evidence, previewIntent, readBody, resumeHint, valid, WriteIssue,
  type Intent } from "../packages/community-names/operator-write-intent.ts";
import { planSteps, unsignedCall } from "../packages/community-names/operator-write-plan.ts";
import { localBinding, matchesState, observe, type State } from "../packages/community-names/operator-write-state.ts";
import type { SettingsHistory, SettingsProof, StoredPlan, WritePlans } from "../packages/community-names/operator-write-store.ts";
import { V4RegistryError } from "../packages/community-names/v4-codec.ts";
import { readVerifiedPaymentTokenDecimals, verifySharedSourceV4 } from "../packages/community-names/v4-source.ts";
import type { OperatorNamesReadApiOptions } from "./pirate-operator-names-read-api.ts";

export interface OperatorWriteOptions extends PolicyOptions {
  authenticate: OperatorNamesReadApiOptions["authenticate"];
  surface: "setup" | "manage";
  plans: WritePlans;
  auctions?: OperatorAuctions;
}

const stringify = (value: unknown) => JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item);
function json(value: unknown, status = 200) {
  return new Response(stringify(value), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", ...(status === 405 ? { allow: "POST" } : {}),
  } });
}

function identity(options: OperatorWriteOptions, namespaceId: Hex, intent: Intent): Hex {
  return `0x${createHash("sha256").update(stringify([policyScope(options), namespaceId, intent])).digest("hex")}`;
}

function checkPaidEdits(options: OperatorWriteOptions, intent: Intent, baseline: State, entrance: string | null) {
  if (options.surface === "setup" && intent.premiums.some(({ label }) => {
    const old = baseline.labels[label].primary;
    return label !== entrance && old !== null && old !== "not_for_sale" && old !== "0";
  })) throw new WriteIssue(403, "forbidden");
}

function completed(plan: StoredPlan) {
  return plan.confirmed.length > 0 &&
    plan.confirmed.length === planSteps(plan.scope, plan.baseline, plan.intent).length;
}

function problem(error: unknown, plan?: StoredPlan, paymentTokenDecimals?: number, verified = false) {
  if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") {
    return json({ error: error.code }, 503);
  }
  const reason = error instanceof WriteIssue ? error.message : "source_unavailable";
  const code = error instanceof WriteIssue ? error.status : 503;
  const resolvedDecimals = paymentTokenDecimals ?? plan?.baseline.paymentTokenDecimals;
  // Clients act on the body even on HTTP 503. Retain the saved details
  // during an outage without acknowledging the settings transaction.
  const canComplete = !!plan?.intent.gift || (verified && code !== 503);
  if (plan && code !== 403 && (canComplete || code === 503) && completed(plan)) {
    return json({ status: canComplete ? "complete" : "waiting", planId: plan.planId, scope: plan.scope,
      ...(resolvedDecimals !== undefined
        ? {
            paymentTokenDecimals: resolvedDecimals,
            effects: planSteps(plan.scope, plan.baseline, plan.intent).map(step => step.effect),
          }
        : {}),
      completed: plan.confirmed.length, confirmed: plan.confirmed, drift: code === 409 ? true : null,
      reason }, code === 503 ? 503 : 200);
  }
  if (code === 202 || code === 503) {
    return json({ status: "waiting", planId: plan?.planId, reason, error: code === 503 ? reason : undefined },
      code === 202 ? 200 : code);
  }
  return json({ status: code === 409 ? "conflict" : "error", error: reason, planId: plan?.planId,
    ...(error instanceof WriteIssue && error.blockedPrice !== undefined && resolvedDecimals !== undefined
      ? { blockedPrice: error.blockedPrice, paymentTokenDecimals: resolvedDecimals }
      : {}) }, code);
}

/** Unmounted. Only the host selects the authenticated surface, source and stores. */
export async function operatorWriteApi(request: Request, options: OperatorWriteOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/write-(preview|resume)$/.exec(url.pathname);
  if (!match) return null;
  let plan: StoredPlan | undefined;
  let paymentTokenDecimals: number | undefined;
  let hint: Hex | null = null;
  let completionVerified = false;
  try {
    const auth = await options.authenticate(request);
    if (auth === "unauthenticated") return json({ error: "unauthenticated" }, 401);
    if (auth !== "operator") return json({ error: "forbidden" }, 403);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    let segment: string;
    try { segment = decodeURIComponent(match[1]); } catch { return json({ error: "invalid_tld" }, 400); }
    const tld = parseTldLabel(segment);
    if (!tld) return json({ error: "invalid_tld" }, 400);
    valid(!url.search);
    const row = enrollment(options, tld);
    if (!row) return json({ error: "tld_not_found" }, 404);
    const body = await readBody(request);
    const store = options.plans;
    let intent: Intent;
    if (match[2] === "resume") {
      const { planId, transactionHash } = resumeHint(body);
      plan = store.get(planId);
      if (!plan || plan.scope.tld !== tld || planId !== identity(options, row.namespaceId, plan.intent)) {
        return json({ error: "plan_not_found" }, 404);
      }
      intent = plan.intent;
      hint = transactionHash;
    } else {
      intent = previewIntent(body);
      plan = store.get(identity(options, row.namespaceId, intent));
    }
    checkSurface(intent, options.surface);
    const scope = localBinding(options, row, intent);
    const { review } = intent;
    const sameScope = !row.retired && review.enrollmentEpoch === row.enrollmentEpoch &&
      (!plan || isDeepStrictEqual(scope, plan.scope));
    // On replay, verify the saved transaction before reporting local drift.
    if (!plan || intent.gift || !completed(plan)) check(sameScope);
    if (plan) checkPaidEdits(options, intent, plan.baseline, scope.entranceLabel);
    // Recheck a previously verified revert for display only. A conflict
    // stays locked even if the node later loses or changes its answer.
    if (plan?.conflict && !(plan.conflict === "transaction_mismatch" && !intent.gift &&
        plan.pending && plan.pendingNonce !== undefined && (!hint || hint === plan.pending))) {
      throw new WriteIssue(409, plan.conflict);
    }
    if (plan && hint && !plan.confirmed.some(p => p.hashTx === hint)) {
      check(!plan.pending || plan.pending === hint, "replacement_requires_review");
      if (!plan.pending && plan.confirmed.length < planSteps(scope, plan.baseline, intent).length) {
        // Remember a reported submission even across a source outage or process restart.
        evidence(store.advance(plan, { pending: hint, confirmed: plan.confirmed }), "progress_changed");
        plan = { ...plan, pending: hint, confirmedHistory: undefined, version: plan.version + 1 };
      }
    }

    try {
      const v = await verifySharedSourceV4(options.sourceOptions);
      let finished = false;
      let pinsVerified = false;
      try {
        paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken);
        const { number, hash } = v.reader.block;
        if (plan) {
          await canonicalPins(v, plan);
          pinsVerified = true;
          check(sameScope);
        } else check(review.safeBlockNumber === number && review.safeBlockHash === hash);
        const storedSteps = plan && planSteps(scope, plan.baseline, intent);
        const confirmed = [...(plan?.confirmed ?? [])];
        let proof: SettingsProof | undefined;
        if (plan?.pending && storedSteps) {
          check(!intent.gift || plan.baseline.authority.controller === scope.operator, "owner_approval_required");
          try {
            const result = await confirm(v, plan, storedSteps[confirmed.length], plan.pending);
            confirmed.push(result.pin);
            proof = result.proof;
          } catch (error) {
            if (error instanceof WriteIssue) throw error;
            if (!intent.gift) throw new SettingsObservation("unknown");
            throw new WriteIssue(202, "receipt_unconfirmed");
          }
          if (plan.conflict) throw new WriteIssue(409, plan.conflict);
          // A verified final transaction stays complete even if the name has
          // already moved or the policy index has yet to catch up.
          if (confirmed.length === storedSteps.length) {
            await v.finish();
            check(stillEnrolled(options, row) && isDeepStrictEqual(localBinding(options, row, intent), scope));
            evidence(store.advance(plan, { pending: null, confirmed }), "progress_changed");
            plan = { ...plan, pending: null, confirmed, version: plan.version + 1 };
          }
        }

        const { latest, state, validUntil } = await observe(options, v, row, scope, intent);
        const baseline = plan?.baseline ?? state;
        check(baseline.sale.operator === scope.operator);
        if (!plan) checkPaidEdits(options, intent, baseline, scope.entranceLabel);
        const steps = storedSteps ?? planSteps(scope, baseline, intent);
        const split = !!intent.gift && baseline.authority.controller !== scope.operator;
        const planId = identity(options, row.namespaceId, intent);
        const remaining = steps.slice(confirmed.length);
        const expected = confirmed.length ? steps[confirmed.length - 1].state : baseline;
        const drift = !matchesState(expected, state, intent);
        let confirmedHistory: SettingsHistory | undefined;
        if (plan && remaining.length) {
          if (!plan.pending && matchesState(remaining[0].state, state, intent)) {
            throw new WriteIssue(202, "missing_transaction_hash");
          }
          check(!drift);
          confirmedHistory = await checkInterveningChanges(v, plan, steps, confirmed, proof);
          // Surface a confirmed intervening change even after a provisional hold.
          evidence(plan.pending || !plan.missingHash, "missing_transaction_hash");
        }
        const requiresFresh = remaining.some(step => !step.reduction);
        function checkAuthority() {
          if (!requiresFresh) return;
          check(!state.authority.paused && validUntil > v.checkTime() && validUntil > latest.block.timestamp,
            "authority_lapsed");
          check(state.successor.active === zeroAddress, "successor_active");
        }
        checkAuthority();
        const step = remaining[0];
        const blocked = !split && step && options.auctions !== undefined
          ? await (await import("../packages/community-names/operator-auction-guard.ts"))
            .auctionGuard(options.auctions, v, latest, scope.namespaceId, state, remaining)
          : undefined;
        const call = !blocked && !split && step ? unsignedCall(scope, step) : undefined;
        if (call) {
          const result = await latest.client.request({ method: "eth_call", params: [
            { from: call.from, to: call.to, data: call.data, value: "0x0" },
            { blockHash: latest.block.hash, requireCanonical: true },
          ] } as never) as Hex;
          if (step.method === "gift") {
            check(decodeFunctionResult({ abi: v.abi, functionName: "gift", data: result }) ===
              step.state.labels[intent.gift!.label].tokenId, "gift_simulation_changed");
          } else evidence(result === "0x", "simulation_unconfirmed");
        }
        if (state.paymentToken.toLowerCase() !== v.source.constructor.paymentToken.toLowerCase()) {
          paymentTokenDecimals = await readVerifiedPaymentTokenDecimals(v.reader, state.paymentToken);
        }
        await Promise.all([latest.verifyCanonical(), v.finish()]);
        finished = true;
        checkAuthority();
        check(stillEnrolled(options, row) && isDeepStrictEqual(localBinding(options, row, intent), scope));
        if (plan) {
          if (confirmed.length !== plan.confirmed.length || !isDeepStrictEqual(confirmedHistory, plan.confirmedHistory)) {
            evidence(store.advance(plan, { pending: null, confirmed, confirmedHistory }), "progress_changed");
          } else evidence(store.get(planId)?.version === plan.version, "progress_changed");
        } else if (!blocked) {
          plan = store.create({ planId, scope, intent, baseline, pin: { number, hash } });
          evidence(plan.version === 0 && isDeepStrictEqual(plan.baseline, baseline), "progress_changed");
        }
        // A live auction can close. Do not store a permanent Settings conflict.
        if (blocked) {
          if (!blocked.auction) return problem(blocked.issue, plan);
          return json({ status: "conflict", error: blocked.issue.message, planId: plan?.planId, auction: blocked.auction }, 409);
        }
        const expires = v.checkTime() + 60n;
        return json({
          status: !steps.length ? "noop" : !step ? "complete" : split ? "blocked" : "ready",
          planId, scope, checkedBlock: { number, hash }, latestBlock: latest.block,
          expectedSigner: scope.operator, ownerApprovalRequired: split, contractSigner: "operator",
          reason: split ? "product_owner_approval_required" : undefined,
          expiresAt: requiresFresh && expires > validUntil ? validUntil : expires,
          freshPreSignCheckRequired: true,
          warning: "V5 has no on-chain revision or deadline guard. Expiry is advisory. Recheck before signing.",
          paymentToken: state.paymentToken, paymentTokenDecimals, policyRevision: state.policy.revision,
          authorityValidUntil: validUntil, controller: baseline.authority.controller,
          effects: steps.map(step => step.effect), completed: confirmed.length, confirmed,
          drift, call,
        });
      } catch (error) {
        // An unrecorded submission can appear at latest and then disappear
        // before safe advances. Never offer the call again on a new handle.
        if (plan && !plan.pending && !plan.missingHash && error instanceof WriteIssue &&
            (error.message === "heads_unsettled" || error.message === "missing_transaction_hash") &&
            plan.confirmed.length < planSteps(scope, plan.baseline, intent).length) {
          evidence(store.advance(plan, { pending: null, confirmed: plan.confirmed, missingHash: true }), "progress_changed");
        }
        throw error;
      } finally {
        if (!finished) await v.finish();
        completionVerified = pinsVerified;
      }
    } finally {
      // Even pending/error paths must not disguise a swapped claims database.
      check(stillEnrolled(options, row) && isDeepStrictEqual(localBinding(options, row, intent), scope));
    }
  } catch (error) {
    // Only reached after both the canonical finish and the enrollment
    // check. A concurrent confirmation invalidates even a read-only answer.
    if (plan && error instanceof SettingsObservation) {
      if (plan.pending && hint && hint !== plan.pending) return problem(error, plan);
      const { state, nonce, nonceSpent, proof, confirmedHistory } = error;
      const pendingProof = proof === undefined ? plan.pendingProof : proof ?? undefined;
      const pendingNonce = nonce ?? plan.pendingNonce;
      const conflict = state === "reverted" ? error.message : plan.conflict;
      try {
        const update = conflict !== plan.conflict || pendingNonce !== plan.pendingNonce ||
          !isDeepStrictEqual(pendingProof, plan.pendingProof) || !isDeepStrictEqual(confirmedHistory, plan.confirmedHistory);
        const current = update ? options.plans.advance(plan, {
          pending: plan.pending, confirmed: plan.confirmed, pendingNonce, pendingProof,
          confirmedHistory, missingHash: plan.missingHash, conflict,
        }) : options.plans.get(plan.planId)?.version === plan.version;
        if (!current) return problem(new WriteIssue(202, "progress_changed"), plan);
      } catch {
        return json({ error: "plan_store_unavailable" }, 503);
      }
      if (!plan.pending) return problem(error, plan);
      if (plan.conflict && state !== "reverted") return problem(new WriteIssue(409, plan.conflict), plan);
      const evidence = { stepIndex: plan.confirmed.length, transactionHash: plan.pending, state, nonce, nonceSpent };
      return state === "reverted"
        ? json({ status: "conflict", error: error.message, planId: plan.planId, evidence }, 409)
        : json({ status: "waiting", reason: error.message, planId: plan.planId, evidence });
    }
    if (plan && error instanceof WriteIssue && error.status === 409 && !plan.conflict && !completed(plan)) {
      try {
        const current = options.plans.advance(plan, { confirmed: plan.confirmed, pending: plan.pending,
          pendingNonce: plan.pendingNonce, conflict: error.message });
        if (!current) return problem(new WriteIssue(202, "progress_changed"), plan);
      } catch {
        return json({ error: "plan_store_unavailable" }, 503);
      }
    }
    return problem(error, plan, paymentTokenDecimals, completionVerified);
  }
}
