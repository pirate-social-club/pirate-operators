import { recoverTypedDataAddress, type Address, type Hex } from "viem";
import {
  amount,
  bytes32,
  exact,
  hashJson,
  insist,
  integer,
  object,
  text,
} from "../community/common.ts";
import { address, chain, httpsOrigin } from "../community/manifest-core.ts";
import {
  reserveBudget,
  settleBudget,
  type BudgetKey,
  type ReservationCondition,
} from "../community/budgets.ts";
import { ownerOnly } from "../community/owner-policy.ts";

/**
 * Bounded owner budget for the unregistered owner policy. Reviewed operator
 * configuration of the paying service; a request body never selects it.
 * There is no registration section: the policy has no registration operation.
 */
export interface OwnerEarlySupersessionPermit {
  schema: "pirate.owner-early-supersession-permit/1";
  communityId: Hex;
  ownerWallet: Address;
  chainId: number;
  postsContract: Address;
  priorGrantSha256: Hex;
  priorValidFrom: number;
  priorExpiresAt: number;
  priorLimitsSha256: Hex;
  priorAdmissionReference: string;
  successorUnsignedGrantSha256: Hex;
  successorValidFrom: number;
  successorExpiresAt: number;
  successorAdmissionReference: string;
  signature: Hex;
}

export interface OwnerBudgetGrant {
  schema: "pirate.owner-publishing-grant/1";
  sha256: string;
  communityId: string;
  communityOrigin: string;
  ownerWallet: string;
  policy: { version: string; sha256: string };
  destination: { chainId: number; postsContract: string; publisher: string };
  validFrom: number;
  expiresAt: number;
  limits: {
    songs: number;
    pinAdds: number;
    pinBytes: string;
    recognitionRequests: number;
    postFeeWei: string;
  };
  earlySupersession?: OwnerEarlySupersessionPermit;
}
/**
 * The most a signed grant may allow for its whole period. A number cannot be
 * raised once it is signed, so none of these may end before ten years at 1000
 * posts a day, which is 3,650,000 posts. Each count is enough for 10,000,000
 * songs: 3 pins and 2 recognition requests each. A video uses 2 pins, and 1 more
 * when it is hidden. pinBytes holds 3,650,000 videos of the largest size, 32 MiB,
 * more than one and a half times. The small balance of the publisher wallet
 * protects network fees only. Storage is billed by the pinning provider, and
 * pinAdds and pinBytes are its only total. These may only grow: a signed grant
 * must stay valid.
 */
export const OWNER_GRANT_MAXIMA = {
  songs: 10_000_000,
  pinAdds: 30_000_000,
  pinBytes: 200n * 1024n ** 4n,
  recognitionRequests: 20_000_000,
  postFeeWei: 10n * 10n ** 18n,
} as const;
/** The most one post may reserve. What it did not cost is given back. */
export const OWNER_POST_FEE_WEI = 30_000_000_000_000n;
export type OwnerBudgetAsset =
  | "songs"
  | "pin_adds"
  | "pin_bytes"
  | "recognition_requests"
  | "post_fee_wei";

export const ownerGrantDigest = (grant: OwnerBudgetGrant) => {
  const { sha256, ...scope } = grant;
  return hashJson(scope);
};

export const unsignedOwnerGrantDigest = (grant: OwnerBudgetGrant) => {
  const { sha256: _sha256, earlySupersession: _permit, ...scope } = grant;
  return hashJson(scope);
};

export function ownerEarlySupersessionTypedData(
  permit: Omit<OwnerEarlySupersessionPermit, "signature">,
) {
  return {
    domain: {
      name: "Pirate Owner Early Supersession Permit",
      version: "1",
      chainId: permit.chainId,
      verifyingContract: permit.postsContract as Address,
    },
    primaryType: "OwnerEarlySupersessionPermit" as const,
    types: {
      OwnerEarlySupersessionPermit: [
        { name: "schema", type: "string" },
        { name: "communityId", type: "bytes32" },
        { name: "ownerWallet", type: "address" },
        { name: "priorGrantSha256", type: "bytes32" },
        { name: "priorValidFrom", type: "uint64" },
        { name: "priorExpiresAt", type: "uint64" },
        { name: "priorLimitsSha256", type: "bytes32" },
        { name: "priorAdmissionReference", type: "string" },
        { name: "successorUnsignedGrantSha256", type: "bytes32" },
        { name: "successorValidFrom", type: "uint64" },
        { name: "successorExpiresAt", type: "uint64" },
        { name: "successorAdmissionReference", type: "string" },
      ],
    },
    message: {
      schema: permit.schema,
      communityId: permit.communityId as Hex,
      ownerWallet: permit.ownerWallet as Address,
      priorGrantSha256: permit.priorGrantSha256 as Hex,
      priorValidFrom: BigInt(permit.priorValidFrom),
      priorExpiresAt: BigInt(permit.priorExpiresAt),
      priorLimitsSha256: permit.priorLimitsSha256 as Hex,
      priorAdmissionReference: permit.priorAdmissionReference,
      successorUnsignedGrantSha256: permit.successorUnsignedGrantSha256 as Hex,
      successorValidFrom: BigInt(permit.successorValidFrom),
      successorExpiresAt: BigInt(permit.successorExpiresAt),
      successorAdmissionReference: permit.successorAdmissionReference,
    },
  };
}

const ADMISSION_REF_RE = /^[A-Za-z0-9:_./-]{1,200}(?![\s\S])/;

export function validateOwnerGrant(input: unknown): OwnerBudgetGrant {
  const g = object(input);
  const hasPermit = Object.hasOwn(g, "earlySupersession");
  exact(g, [
    "schema",
    "sha256",
    "communityId",
    "communityOrigin",
    "ownerWallet",
    "policy",
    "destination",
    "validFrom",
    "expiresAt",
    "limits",
    ...(hasPermit ? ["earlySupersession"] : []),
  ]);
  const policy = object(g.policy),
    destination = object(g.destination),
    limits = object(g.limits);
  exact(policy, ["version", "sha256"]);
  exact(destination, ["chainId", "postsContract", "publisher"]);
  exact(limits, [
    "songs",
    "pinAdds",
    "pinBytes",
    "recognitionRequests",
    "postFeeWei",
  ]);
  const grant: OwnerBudgetGrant = {
    schema: "pirate.owner-publishing-grant/1",
    sha256: bytes32(g.sha256),
    communityId: bytes32(g.communityId),
    communityOrigin: httpsOrigin(g.communityOrigin),
    ownerWallet: address(g.ownerWallet),
    policy: { version: String(policy.version), sha256: bytes32(policy.sha256) },
    destination: {
      chainId: chain(destination.chainId),
      postsContract: address(destination.postsContract),
      publisher: address(destination.publisher),
    },
    validFrom: integer(g.validFrom, 1, Number.MAX_SAFE_INTEGER),
    expiresAt: integer(g.expiresAt, 1, Number.MAX_SAFE_INTEGER),
    limits: {
      songs: integer(limits.songs, 1, OWNER_GRANT_MAXIMA.songs),
      pinAdds: integer(limits.pinAdds, 1, OWNER_GRANT_MAXIMA.pinAdds),
      pinBytes: amount(limits.pinBytes).toString(),
      recognitionRequests: integer(
        limits.recognitionRequests,
        1,
        OWNER_GRANT_MAXIMA.recognitionRequests,
      ),
      postFeeWei: amount(limits.postFeeWei).toString(),
    },
  };
  if (hasPermit) {
    const p = object(g.earlySupersession);
    exact(p, [
      "schema",
      "communityId",
      "ownerWallet",
      "chainId",
      "postsContract",
      "priorGrantSha256",
      "priorValidFrom",
      "priorExpiresAt",
      "priorLimitsSha256",
      "priorAdmissionReference",
      "successorUnsignedGrantSha256",
      "successorValidFrom",
      "successorExpiresAt",
      "successorAdmissionReference",
      "signature",
    ]);
    const priorRef = text(p.priorAdmissionReference, 200);
    const successorRef = text(p.successorAdmissionReference, 200);
    const permit: OwnerEarlySupersessionPermit = {
      schema: "pirate.owner-early-supersession-permit/1",
      communityId: bytes32(p.communityId) as Hex,
      ownerWallet: address(p.ownerWallet) as Address,
      chainId: chain(p.chainId),
      postsContract: address(p.postsContract) as Address,
      priorGrantSha256: bytes32(p.priorGrantSha256) as Hex,
      priorValidFrom: integer(p.priorValidFrom, 1, Number.MAX_SAFE_INTEGER),
      priorExpiresAt: integer(p.priorExpiresAt, 1, Number.MAX_SAFE_INTEGER),
      priorLimitsSha256: bytes32(p.priorLimitsSha256) as Hex,
      priorAdmissionReference: priorRef,
      successorUnsignedGrantSha256: bytes32(p.successorUnsignedGrantSha256) as Hex,
      successorValidFrom: integer(p.successorValidFrom, 1, Number.MAX_SAFE_INTEGER),
      successorExpiresAt: integer(p.successorExpiresAt, 1, Number.MAX_SAFE_INTEGER),
      successorAdmissionReference: successorRef,
      signature: (typeof p.signature === "string" ? p.signature : "") as Hex,
    };
    const unsignedDigest = unsignedOwnerGrantDigest(grant);
    insist(
      p.schema === permit.schema &&
        permit.communityId === grant.communityId &&
        permit.ownerWallet === grant.ownerWallet &&
        permit.chainId === grant.destination.chainId &&
        permit.postsContract === grant.destination.postsContract &&
        permit.priorValidFrom < permit.priorExpiresAt &&
        permit.priorValidFrom < grant.validFrom &&
        grant.validFrom < permit.priorExpiresAt &&
        permit.successorValidFrom === grant.validFrom &&
        permit.successorExpiresAt === grant.expiresAt &&
        permit.priorGrantSha256 !== unsignedDigest &&
        permit.successorUnsignedGrantSha256 === unsignedDigest &&
        ADMISSION_REF_RE.test(permit.priorAdmissionReference) &&
        ADMISSION_REF_RE.test(permit.successorAdmissionReference) &&
        permit.priorAdmissionReference !== permit.successorAdmissionReference &&
        /^0x[0-9a-f]{130}(?![\s\S])/.test(permit.signature),
      "owner_grant_binding_invalid",
      503,
    );
    grant.earlySupersession = permit;
  }
  insist(
    g.schema === grant.schema &&
      ownerOnly(grant.policy) &&
      grant.validFrom < grant.expiresAt &&
      grant.sha256 === ownerGrantDigest(grant),
    "owner_grant_binding_invalid",
    503,
  );
  insist(
    amount(grant.limits.pinBytes) > 0n &&
      amount(grant.limits.pinBytes) <= OWNER_GRANT_MAXIMA.pinBytes &&
      amount(grant.limits.postFeeWei) > 0n &&
      amount(grant.limits.postFeeWei) <= OWNER_GRANT_MAXIMA.postFeeWei,
    "owner_grant_exceeds_test_bounds",
    503,
  );
  return grant;
}

export type OwnerGrantOrderingTarget = Pick<
  OwnerBudgetGrant,
  | "sha256"
  | "communityId"
  | "ownerWallet"
  | "destination"
  | "validFrom"
  | "expiresAt"
  | "limits"
>;

export interface GrantWindowRefs {
  previousAdmissionReference: string;
  successorAdmissionReference: string;
}

/** Browser-safe structural check for an early-supersession pair. Callers that
 * authorize state transitions must also verify the owner EIP-712 signature via
 * verifyOwnerEarlySupersessionPermit. */
export function isEarlySupersessionGrantPair(
  previous: OwnerGrantOrderingTarget,
  successor: OwnerBudgetGrant,
  refs?: GrantWindowRefs,
): boolean {
  const p = successor.earlySupersession;
  if (!p) return false;
  return (
    previous.validFrom < successor.validFrom &&
    successor.validFrom < previous.expiresAt &&
    p.schema === "pirate.owner-early-supersession-permit/1" &&
    p.communityId === previous.communityId &&
    p.communityId === successor.communityId &&
    p.ownerWallet === previous.ownerWallet &&
    p.ownerWallet === successor.ownerWallet &&
    p.chainId === previous.destination.chainId &&
    p.chainId === successor.destination.chainId &&
    p.postsContract === previous.destination.postsContract &&
    p.postsContract === successor.destination.postsContract &&
    p.priorGrantSha256 === previous.sha256 &&
    p.priorValidFrom === previous.validFrom &&
    p.priorExpiresAt === previous.expiresAt &&
    p.priorLimitsSha256 === hashJson(previous.limits) &&
    p.successorUnsignedGrantSha256 === unsignedOwnerGrantDigest(successor) &&
    p.successorValidFrom === successor.validFrom &&
    p.successorExpiresAt === successor.expiresAt &&
    p.priorAdmissionReference !== p.successorAdmissionReference &&
    (!refs ||
      (p.priorAdmissionReference === refs.previousAdmissionReference &&
        p.successorAdmissionReference === refs.successorAdmissionReference))
  );
}

/** Common browser-safe ordering predicate: ordinary non-overlapping succession
 * OR a structurally valid prior-bound early-supersession permit. */
export function isValidGrantWindowOrder(
  previous: OwnerGrantOrderingTarget,
  successor: OwnerBudgetGrant,
  refs?: GrantWindowRefs,
): boolean {
  return (
    previous.expiresAt <= successor.validFrom ||
    isEarlySupersessionGrantPair(previous, successor, refs)
  );
}

/** True when a prior budget period strictly precedes current (including across
 * chained early supersessions A->B->C where A.validFrom < C.validFrom). */
export function isPriorBudgetPeriod(
  period: { validFrom: number; expiresAt: number },
  current: OwnerBudgetGrant,
): boolean {
  return (
    period.validFrom < period.expiresAt &&
    period.validFrom < current.validFrom
  );
}

export interface ActiveGrantWindow {
  validFrom: number;
  expiresAt: number;
  /** Trusted predecessor window from a verified early-supersession permit on
   * the active managed registration, never learned from an external reply. */
  earlySupersedes?: { validFrom: number; expiresAt: number };
}

/** True when an owner window was retired by an active non-overlapping window
 * or by an active window whose trusted early-supersession permit binds that
 * exact predecessor window. */
export function isWindowRetiredByActive(
  owner: { validFrom: number; expiresAt: number },
  active: ActiveGrantWindow,
  nowSeconds: number,
): boolean {
  if (!(active.validFrom <= nowSeconds && nowSeconds < active.expiresAt)) {
    return false;
  }
  if (owner.expiresAt <= active.validFrom) return true;
  const prior = active.earlySupersedes;
  return (
    !!prior &&
    prior.validFrom < active.validFrom &&
    active.validFrom < prior.expiresAt &&
    owner.validFrom === prior.validFrom &&
    owner.expiresAt === prior.expiresAt
  );
}

export async function verifyOwnerEarlySupersessionPermitSignature(
  grant: OwnerBudgetGrant,
  now?: number,
): Promise<OwnerEarlySupersessionPermit> {
  const permit = grant.earlySupersession;
  insist(permit, "owner_early_supersession_permit_mismatch", 409);
  if (now !== undefined) {
    requireOwnerGrantTime(grant, now);
  }
  insist(
    permit.schema === "pirate.owner-early-supersession-permit/1" &&
      permit.communityId === grant.communityId &&
      permit.ownerWallet === grant.ownerWallet &&
      permit.chainId === grant.destination.chainId &&
      permit.postsContract === grant.destination.postsContract &&
      permit.priorValidFrom < grant.validFrom &&
      grant.validFrom < permit.priorExpiresAt &&
      permit.successorValidFrom === grant.validFrom &&
      permit.successorExpiresAt === grant.expiresAt &&
      permit.successorUnsignedGrantSha256 === unsignedOwnerGrantDigest(grant) &&
      permit.priorAdmissionReference !== permit.successorAdmissionReference,
    "owner_early_supersession_permit_mismatch",
    409,
  );
  const { signature, ...unsigned } = permit;
  let recovered: Address;
  try {
    recovered = await recoverTypedDataAddress({
      ...ownerEarlySupersessionTypedData(unsigned),
      signature,
    });
  } catch {
    insist(false, "owner_early_supersession_permit_invalid", 403);
  }
  insist(
    recovered.toLowerCase() === grant.ownerWallet,
    "owner_early_supersession_permit_invalid",
    403,
  );
  return permit;
}

export async function verifyOwnerEarlySupersessionPermit(
  previous: OwnerGrantOrderingTarget,
  successor: OwnerBudgetGrant,
  options?: {
    previousAdmissionReference?: string;
    successorAdmissionReference?: string;
    now?: number;
  },
): Promise<OwnerEarlySupersessionPermit> {
  const refs =
    options?.previousAdmissionReference !== undefined ||
    options?.successorAdmissionReference !== undefined
      ? {
          previousAdmissionReference: options.previousAdmissionReference ?? "",
          successorAdmissionReference: options.successorAdmissionReference ?? "",
        }
      : undefined;
  insist(
    isEarlySupersessionGrantPair(previous, successor, refs),
    "owner_early_supersession_permit_mismatch",
    409,
  );
  return verifyOwnerEarlySupersessionPermitSignature(successor, options?.now);
}

/**
 * Consumption is keyed by owner, community and policy plus the signed window,
 * never by grant hash or configuration revision. Replacing the grant or
 * publishing a new configuration inside the window reuses the same buckets.
 */
export const ownerBudgetKey = (
  grant: OwnerBudgetGrant,
  asset: OwnerBudgetAsset,
): BudgetKey => ({
  scope: `owner:${grant.communityId}:${grant.ownerWallet}:${grant.policy.version}`,
  period: `${grant.validFrom}-${grant.expiresAt}`,
  asset,
});
export const ownerBudgetCeiling = (
  grant: OwnerBudgetGrant,
  asset: OwnerBudgetAsset,
) =>
  ({
    songs: String(grant.limits.songs),
    pin_adds: String(grant.limits.pinAdds),
    pin_bytes: grant.limits.pinBytes,
    recognition_requests: String(grant.limits.recognitionRequests),
    post_fee_wei: grant.limits.postFeeWei,
  })[asset];

const OWNER_ASSETS: readonly OwnerBudgetAsset[] = [
  "songs",
  "pin_adds",
  "pin_bytes",
  "recognition_requests",
  "post_fee_wei",
];
/** Binds every ceiling of a window; a replacement must carry the same limits. */
export const ownerLimitsDigest = (grant: OwnerBudgetGrant) =>
  hashJson(grant.limits);

/**
 * Claims the owner window atomically in this service's database. One batch
 * either creates the scope's window, keeps the identical window, or advances
 * to a later non-overlapping one, and in the same transaction configures all
 * five owner budgets of that window from the grant that first claimed it. Two
 * concurrent overlapping grants cannot both be admitted, a superseded window
 * can no longer open new spending, and a replacement grant inside the window
 * cannot change any ceiling, including ones not yet used. Each paying service
 * calls this on its own database.
 */
export async function claimOwnerWindow(
  db: D1Database,
  grant: OwnerBudgetGrant,
  now = Math.floor(Date.now() / 1000),
) {
  insist(
    now >= grant.validFrom && now < grant.expiresAt,
    "owner_grant_outside_window",
    403,
  );
  const key = ownerBudgetKey(grant, "songs"),
    limits = ownerLimitsDigest(grant);
  for (const value of [key.scope, key.period])
    insist(/^[A-Za-z0-9:_./-]{1,160}$/.test(value), "invalid_budget_scope");
  const permit = grant.earlySupersession
    ? await verifyOwnerEarlySupersessionPermitSignature(grant, now)
    : undefined;
  const upsertWindow = permit
    ? db
        .prepare(
          `INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)
          ON CONFLICT(scope) DO UPDATE SET valid_from=excluded.valid_from,expires_at=excluded.expires_at,limits_sha256=excluded.limits_sha256
          WHERE owner_budget_windows.expires_at <= excluded.valid_from
             OR (
               owner_budget_windows.valid_from = ?
               AND owner_budget_windows.expires_at = ?
               AND owner_budget_windows.limits_sha256 = ?
               AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='managed_publishing_registrations')
               AND NOT EXISTS(
                 SELECT 1 FROM spending_reservations
                 WHERE scope = owner_budget_windows.scope
                   AND period = (owner_budget_windows.valid_from || '-' || owner_budget_windows.expires_at)
                   AND status = 'reserved'
               )
             )`,
        )
        .bind(
          key.scope,
          grant.validFrom,
          grant.expiresAt,
          limits,
          permit.priorValidFrom,
          permit.priorExpiresAt,
          permit.priorLimitsSha256,
        )
    : db
        .prepare(
          `INSERT INTO owner_budget_windows(scope,valid_from,expires_at,limits_sha256) VALUES(?,?,?,?)
          ON CONFLICT(scope) DO UPDATE SET valid_from=excluded.valid_from,expires_at=excluded.expires_at,limits_sha256=excluded.limits_sha256
          WHERE owner_budget_windows.expires_at <= excluded.valid_from`,
        )
        .bind(key.scope, grant.validFrom, grant.expiresAt, limits);
  await db.batch([
    upsertWindow,
    // Ceilings are written only for the window this batch holds, with the
    // limits that window was claimed with.
    ...OWNER_ASSETS.map((asset) =>
      db
        .prepare(
          `INSERT INTO spending_budgets(scope,period,asset,ceiling)
          SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM owner_budget_windows WHERE scope=? AND valid_from=? AND expires_at=? AND limits_sha256=?)
          ON CONFLICT DO NOTHING`,
        )
        .bind(
          key.scope,
          key.period,
          asset,
          ownerBudgetCeiling(grant, asset),
          key.scope,
          grant.validFrom,
          grant.expiresAt,
          limits,
        ),
    ),
  ]);
  const row = await db
    .prepare(
      "SELECT valid_from,expires_at,limits_sha256 FROM owner_budget_windows WHERE scope=?",
    )
    .bind(key.scope)
    .first<{ valid_from: number; expires_at: number; limits_sha256: string }>();
  insist(row, "owner_budget_window_unavailable", 503);
  insist(
    row.valid_from === grant.validFrom && row.expires_at === grant.expiresAt,
    row.valid_from > grant.validFrom
      ? "owner_budget_window_superseded"
      : "owner_budget_window_overlap",
    409,
  );
  insist(row.limits_sha256 === limits, "owner_budget_limits_changed", 409);
  const ceilings = await db
    .prepare(
      "SELECT asset,ceiling FROM spending_budgets WHERE scope=? AND period=?",
    )
    .bind(key.scope, key.period)
    .all<{ asset: string; ceiling: string }>();
  const bound = new Map(ceilings.results.map((r) => [r.asset, r.ceiling]));
  insist(
    OWNER_ASSETS.every((a) => bound.get(a) === ownerBudgetCeiling(grant, a)),
    "budget_profile_changed",
    409,
  );
  return key;
}

/** The atomic condition every new owner reservation commits under. */
export const ownerWindowCondition = (grant: OwnerBudgetGrant) => ({
  clause:
    "EXISTS(SELECT 1 FROM owner_budget_windows WHERE scope=? AND valid_from=? AND expires_at=? AND limits_sha256=?)",
  binds: [
    ownerBudgetKey(grant, "songs").scope,
    grant.validFrom,
    grant.expiresAt,
    ownerLimitsDigest(grant),
  ],
  code: "owner_budget_window_not_current",
});

/** Refuses new owner spending outside the grant's signed time range. */
export function requireOwnerGrantTime(
  grant: OwnerBudgetGrant,
  now = Math.floor(Date.now() / 1000),
) {
  insist(
    now >= grant.validFrom && now < grant.expiresAt,
    "owner_grant_outside_window",
    403,
  );
}

/**
 * New spending under an owner grant. The grant must be inside its signed time
 * range, its window is claimed (binding every ceiling), and the window must
 * still be current with the same limits when the reservation commits; an
 * earlier successful claim alone does not authorize it. Replays of an existing
 * reservation return before any of these checks, and settlement uses
 * settleBudget with ownerBudgetKey directly, so superseded or expired windows
 * stay readable and settleable.
 */
export async function reserveOwnerBudget(
  db: D1Database,
  grant: OwnerBudgetGrant,
  asset: OwnerBudgetAsset,
  reservationId: string,
  requestHash: string,
  requested: string,
  now?: number,
  admissionCondition?: () => Promise<ReservationCondition>,
) {
  const key = ownerBudgetKey(grant, asset),sample=()=>now ?? Math.floor(Date.now()/1000);
  // An existing reservation is replayed without a currently valid grant: it is
  // reconciliation of spending already authorized, not new spending.
  const existing = await db
    .prepare(
      "SELECT request_hash,amount FROM spending_reservations WHERE reservation_id=? AND scope=? AND period=? AND asset=?",
    )
    .bind(reservationId, key.scope, key.period, key.asset)
    .first<{ request_hash: string; amount: string }>();
  if (existing) {
    insist(
      existing.request_hash === requestHash && existing.amount === requested,
      "reservation_conflict",
      409,
    );
    return key;
  }
  requireOwnerGrantTime(grant, sample());
  await claimOwnerWindow(db, grant, sample());
  // Lazy: original identity comparison above precedes any live admission read.
  // Never replace the owner-window predicate with a service admission precheck.
  const extra=await admissionCondition?.(),window=ownerWindowCondition(grant);
  requireOwnerGrantTime(grant,sample());
  const condition=extra ? {clause:`(${window.clause}) AND (${extra.clause})`,binds:[...window.binds,...extra.binds],code:extra.code} : window;
  await reserveBudget(
    db,
    reservationId,
    requestHash,
    [key],
    requested,
    condition,
  );
  return key;
}

/**
 * Settles an owner reservation from its reconciled receipt. It needs no valid
 * window or unexpired grant, only the original reservation.
 */
export async function settleOwnerBudget(
  db: D1Database,
  grant: OwnerBudgetGrant,
  asset: OwnerBudgetAsset,
  reservationId: string,
  actual: string,
) {
  await settleBudget(db, reservationId, [ownerBudgetKey(grant, asset)], actual);
}
