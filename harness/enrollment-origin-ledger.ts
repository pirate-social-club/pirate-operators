// The stock Worker owns all preparation, signing, dispatch and settlement.
// Read its primary ledger without copying raw originals into operator evidence.
import { type Hex, type PublicClient } from "viem";
import { canonical, CommunityError, hashJson, insist, integer, object } from "../packages/community/common.ts";
import { enrollmentDocument, parseEnrollment, policyDocument, policyHash, safeView, setupView, assertFreshBlock, wei, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { bindWeb2RegistrationTransaction, observeWeb2Registration, type Web2RegistrationPlan } from "../packages/community/web2-registration-chain.ts";

export interface LedgerPorts {
  policy: HostedPolicy;
  client: PublicClient;
  now(): number;
  query(sql: string, params: string[]): Promise<unknown[]>;
}

export interface Selected {
  plan: Web2RegistrationPlan;
  enrollmentId: Hex;
  primary: boolean | null;
}

// Only the private diagnostic needs this projection. Count global holds once,
// including reservations made before nonce allocation. Never return another
// enrollment's identifier or payload. One extra row detects truncation.
const holdLimit = 64;
const holdProjection = `(SELECT json_group_array(json_object('amount', amount, 'unmatched', missing))
    FROM (SELECT h.amount, m.id IS NULL AS missing
      FROM spending_reservations h LEFT JOIN hosted_operations m ON m.id=h.reservation_id
      WHERE h.scope=b.scope AND h.period=b.period AND h.asset=b.asset
        AND h.status='reserved' AND substr(h.reservation_id, length(?) + 1) = ?
      ORDER BY h.reservation_id LIMIT ${holdLimit + 1})) AS holds,`;

function pendingHolds(row: Record<string, unknown>) {
  const rows: unknown[] = JSON.parse(String(row.holds));
  const known = rows.slice(0, holdLimit);
  let reserved = 0n, unmatched = 0, unmatchedWei = 0n;
  for (const entry of known) {
    const hold = object(entry), amount = wei(hold.amount);
    reserved += amount;
    if (hold.unmatched === 1) {
      unmatched++;
      unmatchedWei += amount;
    }
  }
  const complete = rows.length <= holdLimit && row.reserved !== null && reserved === wei(row.reserved);
  return { count: known.length, reservedWei: String(reserved), selected: row.status === "reserved",
    unmatched, unmatchedWei: String(unmatchedWei), coverage: complete ? "global-registration-only" : "incomplete" };
}

export function ledger(io: LedgerPorts, selected: Selected, diagnose = false) {
  return readLedger(io, selected, diagnose ? "diagnose" : "normal");
}

// Never accept the planning snapshot or an expiry supplied by the caller alone.
export async function checkFirstPreparation(io: LedgerPorts, selected: Selected, challenge: unknown) {
  const { checkedHostedPreparation } = await import("../packages/community-setup/hosted-enrollment-client.ts");
  const current = await readLedger(io, selected, "first");
  const now = integer(io.now(), 1, Number.MAX_SAFE_INTEGER);
  const signed = checkedHostedPreparation(challenge, selected.plan, io.policy, now);
  insist(current.prepared && current.state === "prepared" && current.covered && current.competing === 0 &&
    signed.enrollmentId === selected.enrollmentId && signed.expiresAt === current.prepared.expiresAt &&
    canonical(signed.enrollment) === canonical(enrollmentDocument(current.prepared)) &&
    signed.expiresAt - integer(io.now(), now, Number.MAX_SAFE_INTEGER) >= 86_400, "first_preparation_inactive");
}

async function readLedger(io: LedgerPorts, selected: Selected, mode: "normal" | "diagnose" | "first") {
  const diagnose = mode === "diagnose";
  const { policy: p } = io, { enrollmentId: id, plan, primary } = selected;
  // Disarm can reach observation after removal even when selection failed.
  insist(typeof primary === "boolean", "host_selection_changed");
  const rows = await io.query(`SELECT s.version, s.budget_namespace,
    p.body, p.policy, p.request_hash AS preparation_hash, p.invite_id,
    e.community_id, e.installation_id, e.allowance_id, e.invite_id AS redeemed_invite,
    o.id, o.state, o.kind, o.sender, o.chain_id, o.payload, o.nonce, o.attempts,
    o.request_hash, o.reservation, o.raw, o.tx_hash, o.receipt,
    b.ceiling, b.reserved, b.spent, r.amount, r.status, r.request_hash AS reservation_hash,
    ${diagnose ? holdProjection : ""}
    (SELECT count(*) FROM hosted_operations WHERE sender=? AND chain_id=?
      AND enrollment_id<>? AND state NOT IN ('consumed','reverted')) AS competing,
    (SELECT max(nonce) FROM hosted_operations WHERE sender=? AND chain_id=? AND enrollment_id<>?) AS previous,
    (SELECT count(*) FROM hosted_enrollments WHERE id<>? AND (community_id=? OR installation_id=?)) AS conflicts
    FROM hosted_schema s LEFT JOIN hosted_preparations p ON p.id=?
    LEFT JOIN hosted_enrollments e ON e.id=? LEFT JOIN hosted_operations o ON o.enrollment_id=?
    LEFT JOIN spending_budgets b ON b.scope=? AND b.period='lifetime' AND b.asset=?
    LEFT JOIN spending_reservations r ON r.reservation_id=? AND r.scope=b.scope AND r.period=b.period AND r.asset=b.asset`,
    [...(diagnose ? [id, `:registration:${plan.profile.directory}`] : []),
      p.registrar, String(plan.profile.chainId), id, p.registrar, String(plan.profile.chainId), id, id,
      plan.profile.communityId, plan.profile.installationId, id, id, id, `hosted:${p.pilotId}:global`,
      `native:${plan.profile.chainId}`, `${id}:registration:${plan.profile.directory}`]);
  insist(rows.length === 1, "ambiguous_registration");
  const row = object(rows[0]);
  insist(row.version === 1 && (row.budget_namespace === p.pilotId || row.budget_namespace === null && row.body === null)
    && row.conflicts === 0, "enrollment_ledger_conflict");
  const bound = wei(p.registrationGas) * wei(p.maxFeePerGas) + wei(p.extraFeeCeiling);
  const available = row.ceiling === null ? wei(p.globalCeiling) : wei(row.ceiling) - wei(row.reserved) - wei(row.spent);
  insist(row.ceiling === null || row.ceiling === p.globalCeiling, "enrollment_budget_changed");
  const prepared = row.body === null ? null : parseEnrollment(JSON.parse(String(row.body)));
  if (prepared) {
    insist(prepared.id === id && prepared.inviteId === null && prepared.allowanceId === null && row.invite_id === null &&
      prepared.plan.commitment === plan.commitment && prepared.policyHash === policyHash(p) && prepared.noticeSha256 === p.noticeSha256 &&
      row.policy === canonical(policyDocument(p)) && row.preparation_hash === hashJson({
        plan: plan.commitment, policy: policyHash(p), notice: p.noticeSha256,
        ...(primary ? { hostnameMode: "hns-primary" } : {}),
      }), "preparation_changed");
  }
  if (mode === "first") {
    // A claim or a reservation can precede the operation. Leave all such work alone.
    insist(row.community_id === null && row.id === null && row.amount === null &&
      (row.ceiling === null || row.reserved === "0"), "registration_work_unresolved");
  }
  if (row.community_id !== null) {
    insist(prepared && row.community_id === plan.profile.communityId && row.installation_id === plan.profile.installationId &&
      row.allowance_id === null && row.redeemed_invite === null, "enrollment_changed");
  }
  const payload = canonical({ to: plan.profile.directory, data: plan.data, value: "0", gas: p.registrationGas,
    maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas, extraFeeCeiling: p.extraFeeCeiling });
  const expected = hashJson({ enrollmentId: id, kind: "registration", sender: p.registrar, payload, chainId: plan.profile.chainId });
  if (row.amount !== null) insist(row.amount === String(bound) && row.reservation_hash === expected &&
    (row.status === "reserved" || row.status === "settled" && ["consumed", "reverted"].includes(String(row.state))),
    "registration_reservation_changed");
  const common = { prepared, bound, previous: row.previous, competing: row.competing,
    holds: diagnose ? pendingHolds(row) : null, attempts: row.attempts ?? 0,
    covered: row.amount !== null || available >= bound };
  if (row.id === null) {
    // Both IDs can be held before the Worker allocates a nonce, with or without a hold.
    // Ordinary redemption may bind before arming and keeps its existing recovery path.
    const state = primary && row.community_id !== null ? "claim-unresolved" : prepared ? "prepared" : "unprepared";
    return { ...common, state, pending: null, original: null, receipt: null };
  }
  insist(row.community_id !== null && row.kind === "registration" && row.id === `${id}:registration:${plan.profile.directory}` &&
    row.chain_id === plan.profile.chainId && row.sender === p.registrar && row.payload === payload &&
    row.request_hash === expected && row.amount === row.reservation && row.amount === String(bound), "registration_changed");
  const nonce = integer(row.nonce, 0, Number.MAX_SAFE_INTEGER);
  const pending = { nonce, requestHash: expected };
  if (row.state === "planned") {
    insist(row.raw === null && row.tx_hash === null && row.receipt === null && row.attempts === 0, "planned_operation_changed");
    return { ...common, state: row.state, pending, original: null, receipt: null };
  }
  insist(typeof row.raw === "string" && ["signed","dispatched","consumed","reverted"].includes(String(row.state)),
    "unknown_registration_state");
  const original = await bindWeb2RegistrationTransaction(plan, row.raw as Hex, { nonce,
    gas: wei(p.registrationGas), maxFeePerGas: wei(p.maxFeePerGas), maxPriorityFeePerGas: wei(p.maxPriorityFeePerGas) });
  insist(row.tx_hash === original.transactionHash && row.attempts === (row.state === "signed" ? 0 : 1),
    "registration_original_changed");
  return { ...common, state: String(row.state), pending, original, receipt: row.receipt };
}

export async function preflight(io: LedgerPorts, selected: Selected, current: Awaited<ReturnType<typeof ledger>>) {
  const { client, policy: p, now } = io, { plan } = selected;
  insist(current.state !== "claim-unresolved", "registration_claim_unresolved");
  insist(current.competing === 0, "other_registration_pending");
  insist(current.covered && (!current.prepared || current.prepared.expiresAt > now()), "registration_budget_or_expiry");
  insist(["unprepared", "prepared", "planned"].includes(current.state), "observe_original_only");
  // The newest block is enough. A replaced block shows in the inclusion check
  // after the registration, and settlement still needs a safe block.
  const head = await setupView(client, p, now), blockNumber = head.number;
  const sender = p.registrar, to = p.deployment.directory;
  const nonce = await client.getTransactionCount({ address: sender, blockTag: "pending" });
  insist((current.previous === null || Number(current.previous) < nonce)
    && (!current.pending || current.pending.nonce === nonce), "registration_nonce_changed");
  const [permission, balance, count, simulation] = await Promise.all([
    client.readContract({ address: to, abi: directoryV3Abi, functionName: "registrarPermission", blockNumber }),
    client.getBalance({ address: sender, blockNumber }),
    client.getTransactionCount({ address: sender, blockNumber }),
    client.call({ account: sender, to, data: plan.data, gas: wei(p.registrationGas), value: 0n, blockNumber }),
  ]);
  insist(permission.account.toLowerCase() === sender &&
    permission.revision === plan.registrarRevision && permission.totalRegistered < permission.totalLimit &&
    permission.validUntil > BigInt(now()) && count === nonce && balance >= current.bound &&
    head.baseFeePerGas !== null && head.baseFeePerGas <= wei(p.maxFeePerGas) &&
    simulation.data === plan.profile.communityId, "registrar_not_ready");
  assertFreshBlock(head, p, now());
  insist((await client.getBlock({ blockNumber })).hash === head.hash, "registrar_view_changed");
  return nonce;
}

// An included registration can unblock installation without releasing its D1
// reservation. The ordinary observer still owns closure.
export async function includedRegistration(io: LedgerPorts, current: Awaited<ReturnType<typeof ledger>>, nonce: number) {
  const tx = current.original;
  insist(tx && tx.nonce === nonce && current.competing === 0 &&
    (current.previous === null || Number(current.previous) < nonce), "registration_nonce_changed");
  insist((current.state === "dispatched" || current.state === "consumed") && typeof current.receipt === "string",
    "registration_inclusion_unconfirmed");
  const saved = object(JSON.parse(current.receipt));
  const observed = await observeWeb2Registration(io.client, tx, "latest");
  insist(observed.status === "consumed", "registration_inclusion_unconfirmed");
  const { receipt } = observed;
  const head = await setupView(io.client, io.policy, io.now);
  insist(receipt.blockNumber <= head.number && saved.transactionHash === tx.transactionHash &&
    saved.blockHash === receipt.blockHash && saved.blockNumber === String(receipt.blockNumber),
    "registration_receipt_changed");
  const address = io.policy.registrar;
  const [count, pending, block, pinned] = await Promise.all([
    io.client.getTransactionCount({ address, blockNumber: head.number }),
    io.client.getTransactionCount({ address, blockTag: "pending" }),
    io.client.getBlock({ blockNumber: receipt.blockNumber }),
    io.client.getBlock({ blockNumber: head.number }),
  ]);
  insist(count === nonce + 1 && pending === count, "registration_nonce_changed");
  insist(block.hash === receipt.blockHash && pinned.hash === head.hash, "registration_receipt_changed");
  assertFreshBlock(head, io.policy, io.now());
  return { transactionHash: tx.transactionHash, nonce, blockNumber: String(receipt.blockNumber),
    blockHash: receipt.blockHash, communityId: observed.communityId };
}

export async function safeRegistration(io: LedgerPorts, current: Awaited<ReturnType<typeof ledger>>, diagnose: boolean) {
  const tx = current.original;
  const unconfirmed = { observation: "unconfirmed", registration: null } as const;
  if (!tx || current.state === "signed") return unconfirmed;
  // A safe block that is too old settles nothing, and says nothing against the
  // registration either. Setup goes on with the inclusion.
  const safe = await safeView(io.client, io.policy, io.now).catch(error => {
    if (error instanceof CommunityError && error.code === "hosted_safe_view_unavailable") return null;
    throw error;
  });
  if (!safe) return { observation: "unavailable", registration: null } as const;
  const observed = await observeWeb2Registration(io.client, tx);
  if (observed.status === "pending") return unconfirmed;
  const awaiting = current.state === "dispatched";
  if (!diagnose) {
    insist(observed.status === "consumed", "registration_reverted");
    if (awaiting) return unconfirmed;
  }
  const { receipt } = observed;
  if (receipt.blockNumber > safe.number) return unconfirmed;
  // A safe observation may precede local reconciliation. Authenticate any
  // provisional receipt too, but only a reconciled success can close.
  insist(awaiting || current.state === observed.status, "registration_receipt_changed");
  if (!awaiting || current.receipt !== null) {
    let saved;
    try { saved = object(JSON.parse(String(current.receipt))); }
    catch (error) {
      if (!diagnose) throw error;
      throw new CommunityError("registration_receipt_changed");
    }
    insist(saved.transactionHash === tx.transactionHash && saved.blockHash === receipt.blockHash &&
      saved.blockNumber === String(receipt.blockNumber), "registration_receipt_changed");
  }
  insist((await io.client.getBlock({ blockNumber: safe.number })).hash === safe.hash, "registration_receipt_changed");
  if (observed.status === "reverted") return { observation: "reverted", registration: null } as const;
  if (awaiting) return { observation: "awaiting-reconciliation", registration: null } as const;
  return { observation: "safe", registration: { transactionHash: tx.transactionHash, nonce: tx.nonce,
    blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash, communityId: observed.communityId,
    safeBlockNumber: String(safe.number), safeBlockHash: safe.hash } } as const;
}
