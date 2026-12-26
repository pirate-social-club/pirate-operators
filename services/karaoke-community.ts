import { preparePrivateTicket, privateScopeHash, privateWeb2 } from "./karaoke-private-reconnect.ts";
import {
  recoveryScope,
  reservationFence,
} from "./karaoke-reservation-recovery.ts";
// Karaoke in the community application: the learner's tickets, per-line
// purchases, consent relay and reload recovery for one published song. The
// existing community purchase code runs unchanged on the application's D1
// database (migration 0008) with the real clock. The operator is reached by
// service binding; the learner's socket goes to the operator's public origin.
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  bytes32,
  CommunityError,
  insist,
  object,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  check,
  digest,
  verify,
  type Signed,
  type Ticket,
} from "../packages/protocol/index.ts";
import {
  quoteIdOf,
  validateManifest,
  verifyKaraokeResult,
  type AttemptStart,
  type KaraokeManifest,
  type KaraokeResultBody,
  type OperatorQuote,
} from "../packages/protocol/payments.ts";
import {
  ensureTicket,
  openTicket,
  settleTicket,
  signSegmentPurchase,
  trustedQuote,
  type WalletState,
} from "./community-purchases.ts";
import type { Env } from "./runtime.ts";
import { call, signatureChainId } from "./service-call.ts";
import { consentTypes } from "../packages/protocol/records.ts";
import { rememberKaraokePublication } from "./quicknet-karaoke.ts";
import { D1Store } from "./storage.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { publishedKaraoke } from "./karaoke-song.ts";
import { practiceAuthorization, signInV4 } from "./learning-sign-in.ts";
import { noteChainWithdrawal } from "./learning-public-results.ts";
import { songChange } from "./song-changes.ts";
import {
  coinReceiptInsertStatement,
  karaokeCoinReceipt,
  type CoinCompletionReceiptInput,
  type CoinReceiptHooks,
} from "./community-coin.ts";

/** The application's Karaoke bindings. Karaoke is off until all are present. */
export interface KaraokeEnv {
  KARAOKE_SPEECH_BUDGET?: DurableObjectNamespace<
    import("./speech-budget.ts").SpeechBudget
  >;
  KARAOKE_SERVICE_MODE?: "internal";
  KARAOKE_OPERATOR?: Fetcher;
  KARAOKE_OPERATOR_ADDRESS?: string;
  /** The operator's public origin, where the learner's socket connects. */
  KARAOKE_OPERATOR_ORIGIN?: string;
  /** The community's ticket and purchase signer: OperatorPayments signer(community). */
  KARAOKE_SIGNER_PRIVATE_KEY?: string;
  /** The community's address in OperatorPayments. */
  KARAOKE_COMMUNITY_ADDRESS?: string;
  KARAOKE_PAYMENT_CHAIN_ID?: string;
  KARAOKE_PAYMENT_TOKEN?: string;
  KARAOKE_PAYMENT_ASSET?: string;
  KARAOKE_RPC_URL?: string;
  KARAOKE_SIGNATURE_CHAIN_ID?: string;
  /**
   * The V4 results contract. When it is the directory's learning records, a
   * new run is published under the learner's sign-in, with no enrollment.
   */
  STUDY_RESULTS_V4_CONTRACT?: string;
}
export interface KaraokeLearner {
  wallet: string;
  /** The signed-in account; a V4 run binds its recorded sign-in. */
  account_id?: string;
  binding_id?: string;
}

const configured = (env: KaraokeEnv, config: CommunityConfig) =>
  !!(
    env.KARAOKE_OPERATOR &&
    env.KARAOKE_OPERATOR_ADDRESS &&
    env.KARAOKE_OPERATOR_ORIGIN &&
    /^0x[0-9a-fA-F]{64}$/.test(env.KARAOKE_SIGNER_PRIVATE_KEY ?? "") &&
    env.KARAOKE_COMMUNITY_ADDRESS &&
    env.KARAOKE_PAYMENT_CHAIN_ID &&
    (env.KARAOKE_PAYMENT_TOKEN || env.KARAOKE_PAYMENT_ASSET) &&
    env.KARAOKE_RPC_URL &&
    (env.KARAOKE_SERVICE_MODE === "internal" ||
      config.operatorPayments !== "0x0000000000000000000000000000000000000000")
  );
export const karaokeAvailable = configured;

/** New runs use V4 sign-in permission: internal results and V4 as the learning records. */
export const karaokeResultsV4 = (env: KaraokeEnv, config: CommunityConfig) =>
  env.KARAOKE_SERVICE_MODE === "internal" && !!signInV4(env, config);
/** The operator's answers about a V4 run's sign-in permission. */
const authorizationRefusals = new Set([
  "karaoke_authorization_pending",
  "karaoke_authorization_required",
  "karaoke_authorization_mismatch",
]);
/**
 * V4: the sign-in authorization a new run binds, chosen as for a Study
 * lesson; the learner's first start relays a pending sign-in inline. A
 * sign-in still being recorded is a retryable refusal.
 */
async function authorizationFor(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  atS: number,
) {
  insist(learner.account_id, "karaoke_authorization_required", 409);
  const chosen = await practiceAuthorization(
    ports.env,
    ports.db,
    learner.account_id!,
    learner.wallet,
    atS,
    (ports.now ?? Date.now)(),
  );
  if (chosen.id) return chosen.id;
  insist(!chosen.pending, "karaoke_authorization_pending", 409);
  throw new CommunityError("karaoke_authorization_required", 409);
}

/** The shape the existing community purchase code reads. */
function runtimeEnv(env: KaraokeEnv, config: CommunityConfig): Env {
  insist(configured(env, config), "karaoke_unavailable", 503);
  return {
    SERVICE_MODE: env.KARAOKE_SERVICE_MODE,
    OPERATOR: env.KARAOKE_OPERATOR!,
    OPERATOR_ADDRESS: env.KARAOKE_OPERATOR_ADDRESS as Address,
    PRIVATE_KEY: env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
    COMMUNITY_ID: config.communityId,
    COMMUNITY_ADDRESS: env.KARAOKE_COMMUNITY_ADDRESS,
    PAYMENT_CHAIN_ID: env.KARAOKE_PAYMENT_CHAIN_ID,
    PAYMENT_TOKEN: env.KARAOKE_PAYMENT_TOKEN ?? env.KARAOKE_PAYMENT_ASSET,
    PAYMENTS_CONTRACT: config.operatorPayments,
    RPC_URL: env.KARAOKE_RPC_URL,
    SIGNATURE_CHAIN_ID: env.KARAOKE_SIGNATURE_CHAIN_ID,
  } as unknown as Env;
}

/** The community purchase store, on its own table and the real clock. */
class KaraokeStore extends D1Store {
  private readonly clock: () => number;
  constructor(db: D1Database, clock: () => number) {
    super(db, 0, "karaoke_state");
    this.clock = clock;
  }
  override async now() {
    return Math.floor(this.clock() / 1000);
  }
}

export interface KaraokePorts {
  env: KaraokeEnv;
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
  now?: () => number;
  coinReceipts?: CoinReceiptHooks;
}
const socketUrl = (env: KaraokeEnv) => {
  const origin = new URL(env.KARAOKE_OPERATOR_ORIGIN!);
  origin.protocol = origin.protocol === "http:" ? "ws:" : "wss:";
  return new URL("/attempt", origin).toString();
};

async function prepared(ports: KaraokePorts, postId: Hex) {
  const env = runtimeEnv(ports.env, ports.config),
    store = new KaraokeStore(ports.db, ports.now ?? Date.now),
    manifest = await publishedKaraoke(
      ports.db,
      ports.config,
      ports.reads,
      postId,
    ),
    quote = await trustedQuote(env, store);
  validateManifest(manifest, quote.maxSegmentMs);
  const manifestSha256 = digest(manifest) as Hex;
  if (
    ports.env.KARAOKE_SERVICE_MODE === "internal" &&
    ports.reads.manifestAvailable
  )
    insist(
      await ports.reads.manifestAvailable(manifestSha256),
      "public_result_manifest_unavailable",
      503,
    );
  await store.set(`manifest:${manifestSha256}`, manifest);
  await store.set(`manifestFor:${manifest.songHash}`, manifestSha256);
  return { env, store, manifest, manifestSha256, quote };
}

/**
 * The ticket's session key is held here, per ticket, and only its connection
 * proof is given to the signed-in learner. Any tab or reload of the same
 * learner can then reconnect, and the browser needs no key material. The key
 * authorizes only that ticket's operator socket; records still need the
 * learner's own consent signature.
 */
async function sessionKeyFor(
  store: KaraokeStore,
  current: WalletState | undefined,
  songHash: Hex,
) {
  if (current?.open && current.open.songHash === songHash)
    return current.open.sessionKey;
  const secret = generatePrivateKey(),
    address = privateKeyToAccount(secret).address;
  await store.set(`sessionSecret:${address}`, secret);
  return address;
}
async function connectionProof(
  store: KaraokeStore,
  sessionKey: Address,
  ticketId: Hex,
) {
  const secret = await store.get<Hex>(`sessionSecret:${sessionKey}`);
  insist(secret, "session_key_unavailable", 409);
  const account = privateKeyToAccount(secret);
  insist(
    account.address.toLowerCase() === sessionKey.toLowerCase(),
    "session_key_unavailable",
    409,
  );
  return account.signMessage({ message: `connect:${ticketId}` });
}

/**
 * Persists the signed public result index, lastTicket, and any qualifying coin
 * completion receipt in one atomic D1 batch BEFORE settleTicket clears
 * state.open, so a failure leaves the ticket open for durable retry.
 */
async function settleResult(
  env: Env,
  store: KaraokeStore,
  wallet: Address,
  postId: Hex,
  ticketId: Hex,
  result: Signed<KaraokeResultBody>,
  coinReceipt: CoinCompletionReceiptInput | null = null,
) {
  await store.batchSet(
    [
      {
        key: `publicKaraokeResult:${wallet.toLowerCase()}:${postId}:${ticketId}`,
        value: { postId, result },
      },
      {
        key: `lastTicket:${wallet}:${postId}`,
        value: ticketId,
      },
    ],
    coinReceipt ? [coinReceiptInsertStatement(store.db, coinReceipt)] : [],
  );
  await settleTicket(env, store, wallet, ticketId, true);
}

/**
 * A take left on another song must not keep the learner from this one. Its
 * ticket is released once it has a result, has expired, or its song was
 * withdrawn; reading that song again is not needed. A result is kept first.
 */
async function releaseOtherSong(
  ports: KaraokePorts,
  env: Env,
  store: KaraokeStore,
  wallet: Address,
  songHash: Hex,
) {
  const open = (await store.get<WalletState>(`wallet:${wallet}`))?.open;
  if (!open || open.songHash === songHash) return;
  const { ticketId } = open,
    postId = (await store.get<KaraokeManifest>(`manifest:${open.manifestSha256}`))
      ?.song?.postId,
    // Without a signed ticket the operator never had this take.
    ticket = await store.get<Signed<Ticket>>(`ticket:${ticketId}`),
    expired = (await store.now()) >= open.expiresAt,
    result = ticket && (await boundResult(env, store, ticket.body));
  if (result && postId) {
    const coinReceipt = ports.coinReceipts?.enabled
      ? karaokeCoinReceipt(
          ports.config.communityId,
          wallet,
          result.body,
          (ports.now ?? Date.now)(),
        )
      : null;
    await settleResult(env, store, wallet, postId, ticketId, result, coinReceipt);
    if (coinReceipt) ports.coinReceipts?.onSaved?.(coinReceipt.source);
    return;
  }
  // Before expiry a signed purchase could still be redeemed. An internal
  // operator sells none, so only there can a withdrawn song release early.
  if (
    expired ||
    (postId &&
      env.SERVICE_MODE === "internal" &&
      (await songChange(ports.db, ports.config.communityId, postId)).withdrawnAt)
  )
    await settleTicket(env, store, wallet, ticketId, true);
}

/**
 * One open ticket per learner; a retry for the same song returns it.
 * `endLessons` closes the account's open Study lessons in the community when
 * a refusal reveals a withdrawal made directly on chain.
 */
async function reserveTicket(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
  endLessons: () => Promise<unknown> = async () => undefined,
) {
  const postId = bytes32(value.postId);
  const { env, store, manifest, manifestSha256, quote } = await prepared(
      ports,
      postId,
    ),
    wallet = learner.wallet as Address;
  await releaseOtherSong(ports, env, store, wallet, manifest.songHash);
  const current = await store.get<WalletState>(`wallet:${wallet}`),
    now = await store.now(),
    // A new V4 run binds the learner's sign-in, refused before any ticket or
    // session key while it is being recorded. An open ticket keeps its own.
    authorizationId =
      karaokeResultsV4(ports.env, ports.config) &&
      current?.open?.songHash !== manifest.songHash
        ? await authorizationFor(ports, learner, now)
        : undefined,
    sessionKey = await sessionKeyFor(store, current, manifest.songHash),
    lastEndMs = manifest.segments.at(-1)!.endMs,
    open = await openTicket(
      store,
      wallet,
      {
        songHash: manifest.songHash,
        sessionKey,
        quoteId: quoteIdOf(quote),
        manifestSha256,
        maxPaidSegments: manifest.segments.length,
        maxAmount: (
          BigInt(manifest.segments.length) * BigInt(quote.segmentPrice)
        ).toString(),
        maxDurationMs: lastEndMs + 5000,
        issuedAt: now,
        expiresAt: now + Math.ceil(lastEndMs / 1000) + 120,
        ...(privateWeb2(ports) && !authorizationId && !current?.open?.authorizationId
          ? { privateScopeHash: privateScopeHash(ports, learner, postId) }
          : {}),
        ...(authorizationId
          ? {
              authorizationId,
              recoveryScope: await recoveryScope(
                ports,
                learner,
                env,
                postId,
                quote,
                authorizationId,
              ),
            }
          : {}),
      },
      (sequence) =>
        digest({
          community: env.COMMUNITY_ID,
          participant: wallet,
          songHash: manifest.songHash,
          sequence,
        }) as Hex,
    ).catch((error: Error) => {
      // Codes from the shared purchase code become client errors here.
      insist(false, error.message, 409);
      throw error;
    });
  const fence = open.recoveryScope
    ? reservationFence(ports, learner, env, store, postId, open, manifestSha256)
    : undefined;
  const preparedPrivate = (open.privateScopeHash || privateWeb2(ports)) && !open.authorizationId
    ? await preparePrivateTicket(ports, learner, env, store, postId, open, manifestSha256)
    : undefined;
  insist(preparedPrivate !== null, "karaoke_reservation_expired", 409);
  const ticket = preparedPrivate?.ticket ?? await ensureTicket(
    env,
    store,
    wallet,
    open,
    fence?.live,
  ).catch(async (error: Error) => {
    // The operator's sign-in permission answers reach the learner. A
    // withdrawal made outside the application is noted first.
    if (
      error.message === "karaoke_authorization_required" &&
      karaokeResultsV4(ports.env, ports.config) &&
      learner.account_id
    )
      await noteChainWithdrawal(
        ports.env,
        ports.db,
        { account_id: learner.account_id, wallet: learner.wallet },
        endLessons,
      ).catch(() => false);
    if (authorizationRefusals.has(error.message))
      insist(false, error.message, 409);
    throw error;
  });
  const proof = await connectionProof(store, open.sessionKey, open.ticketId);
  await fence?.live();
  await preparedPrivate?.live();
  return { ticket, socketUrl: socketUrl(ports.env), proof };
}

export async function karaokePurchase(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
) {
  const env = runtimeEnv(ports.env, ports.config),
    store = new KaraokeStore(ports.db, ports.now ?? Date.now);
  check(env.SERVICE_MODE !== "internal", "purchases_disabled");
  try {
    return await signSegmentPurchase(env, store, learner.wallet as Address, {
      ticketId: bytes32(value.ticketId),
      segmentId: String(value.segmentId ?? ""),
      take: Number(value.take ?? 0),
      attemptStart: value.attemptStart as Signed<AttemptStart> | undefined,
    });
  } catch (error) {
    insist(false, (error as Error).message, 409);
    throw error;
  }
}

async function ownedTicket(store: KaraokeStore, wallet: string, ticketId: Hex) {
  const ticket = await store.get<Signed<Ticket>>(`ticket:${ticketId}`);
  insist(
    ticket && ticket.body.participant.toLowerCase() === wallet.toLowerCase(),
    "ticket_not_found",
    404,
  );
  return ticket;
}

// A Web2 ticket signs the wallet. Retain its account separately, outside
// public readback. Older tickets can use only the unique MOSS binding that
// already existed in the ticket issuance second. Never repoint an owner.
export async function pinKaraokeOwner(db: D1Database, ticket: Ticket, accountId?: string) {
  const key = "karaokeTicketOwner:" + ticket.ticketId;
  const wallet = ticket.participant.toLowerCase();
  const bound = await db.prepare(
    `SELECT binding_id,account_id FROM credential_bindings WHERE namespace='moss'
     AND network=6343 AND subject=? AND created_at<?`,
  ).bind(wallet, (ticket.issuedAt + 1) * 1000).first<{binding_id: string; account_id: string}>();
  insist(bound && (accountId === undefined || bound.account_id === accountId),
    "reward_karaoke_binding", 409);
  const value = JSON.stringify({ accountId: bound.account_id, bindingId: bound.binding_id,
    wallet, ticketHash: digest(ticket) });
  await db.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)").bind(key, value).run();
  const saved = await db.prepare(
    `SELECT 1 AS present FROM karaoke_state k JOIN credential_bindings b
       ON b.binding_id=? AND b.account_id=? AND b.subject=? AND b.namespace='moss' AND b.network=6343
     WHERE k.key=? AND k.value=?`,
  ).bind(bound.binding_id, bound.account_id, wallet, key, value).first();
  insist(saved, "reward_karaoke_binding", 409);
  return bound.account_id;
}

/** The operator's signed result, bound to this community's ticket, manifest and quote. */
export async function boundResult(
  env: Pick<Env, "OPERATOR" | "OPERATOR_ADDRESS" | "SIGNATURE_CHAIN_ID">,
  store: Pick<D1Store, "get">,
  ticket: Ticket,
): Promise<Signed<KaraokeResultBody> | null> {
  let signed: Signed<KaraokeResultBody>;
  try {
    signed = await call<Signed<KaraokeResultBody>>(env.OPERATOR, "/result", {
      ticketId: ticket.ticketId,
    });
  } catch (error) {
    if ((error as Error).message === "result_not_final") return null;
    throw error;
  }
  const data = await verify(
    signed,
    "result",
    env.OPERATOR_ADDRESS,
    signatureChainId(env),
  );
  check(
    data.ticketId === ticket.ticketId &&
      data.participant === ticket.participant &&
      data.communityId === ticket.communityId &&
      data.songHash === ticket.songHash &&
      data.manifestSha256 === ticket.manifestSha256 &&
      data.quoteId === ticket.quoteId &&
      data.community === ticket.community &&
      data.mode === ticket.mode &&
      data.attemptId === digest(data.ticketId),
    "result_binding_mismatch",
  );
  verifyKaraokeResult(
    data,
    (await store.get<KaraokeManifest>(`manifest:${ticket.manifestSha256}`))!,
    (await store.get<OperatorQuote>(`quote:${ticket.quoteId}`))!,
  );
  return signed;
}

/** The operator still settles this take: expected right after its end. Its own
 * check answers so too, and over the internal call that has no class. */
const settling = (error: Error): never => {
  insist(error.message !== "karaoke_result_pending", error.message, 409);
  throw error;
};
export const karaokeTicket = (...input: Parameters<typeof reserveTicket>) =>
  reserveTicket(...input).catch(settling);
export const karaokeAttempt = (...input: Parameters<typeof readAttempt>) =>
  readAttempt(...input).catch(settling);

/**
 * Reload recovery. The learner's open ticket for this song, so the same tab
 * can reconnect within the operator's window; or its final result, which
 * also releases the ticket so another take can begin.
 */
async function readAttempt(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  postId: Hex,
) {
  const env = runtimeEnv(ports.env, ports.config),
    store = new KaraokeStore(ports.db, ports.now ?? Date.now),
    wallet = learner.wallet as Address,
    state = await store.get<WalletState>(`wallet:${wallet}`),
    last = await store.get<Hex>(`lastTicket:${wallet}:${postId}`);
  if (!state?.open && !last) return { state: "none" as const };
  const manifest = await publishedKaraoke(
      ports.db,
      ports.config,
      ports.reads,
      postId,
      true,
    ),
    ticketId =
      state?.open &&
      (state.open.recoveryScope?.postId === postId ||
        state.open.songHash === manifest.songHash)
        ? state.open.ticketId
        : last;
  if (!ticketId) return { state: "none" as const };
  const open = state?.open?.ticketId === ticketId ? state.open : undefined;
  const fence = open?.recoveryScope
    ? reservationFence(
        ports,
        learner,
        env,
        store,
        postId,
        open,
        digest(manifest) as Hex,
      )
    : undefined;
  let preparationChecked = false;
  let signedTicket = await store.get<Signed<Ticket>>(`ticket:${ticketId}`);
  let recoveredPrivate: Awaited<ReturnType<typeof preparePrivateTicket>> | undefined;
  if (!signedTicket && open?.privateScopeHash) {
    recoveredPrivate = await preparePrivateTicket(ports, learner, env, store, postId, open, digest(manifest));
    if (!recoveredPrivate) {
      await settleTicket(env, store, wallet, ticketId, false);
      return { state: "none" as const };
    }
    signedTicket = recoveredPrivate.ticket;
  } else if (!signedTicket && open) {
    // No manual hidden ticket POST, new reservation, key, quote or sequence.
    insist(fence, "karaoke_recovery_scope_required", 409);
    await fence.live();
    signedTicket = await ensureTicket(env, store, wallet, open, fence.live);
    preparationChecked = true;
  }
  const ticket = (await ownedTicket(store, wallet, ticketId)).body,
    result = await boundResult(env, store, ticket);
  if (
    !result &&
    open &&
    !preparationChecked &&
    (open.recoveryScope || open.authorizationId)
  ) {
    // Existing signed row can precede failed/lost preparation acknowledgement.
    // Both interrupted stages go through the same current private-work fence.
    insist(fence, "karaoke_recovery_scope_required", 409);
    await fence.live();
    signedTicket = await ensureTicket(env, store, wallet, open, fence.live);
  }
  const preparedPrivate = recoveredPrivate ?? (!result && open && (open.privateScopeHash || privateWeb2(ports)) &&
      !open.authorizationId && (await store.now()) < open.expiresAt
    ? await preparePrivateTicket(ports, learner, env, store, postId, open, digest(manifest), signedTicket)
    : undefined);
  if (preparedPrivate && open) {
    signedTicket = preparedPrivate.ticket;
    open.startedAt = preparedPrivate.startedAt;
  } else if (
    state?.open?.ticketId === ticketId &&
    env.SERVICE_MODE === "internal" &&
    !result
  ) {
    const signedStart = await call<Signed<AttemptStart> | null>(
      env.OPERATOR,
      "/attempt-start",
      { ticketId },
    );
    if (signedStart) {
      const start = await verify(
        signedStart,
        "attempt_start",
        env.OPERATOR_ADDRESS,
        signatureChainId(env),
      );
      check(start.ticketId === ticketId, "attempt_start_mismatch");
      state.open.startedAt = start.startedAt;
    }
  }
  if (state?.open?.ticketId === ticketId) {
    // Scoped recovery keeps uncertain terminal work held at exact expiry.
    // The original unscoped expiry branch remains below for legacy callers.
    if (!result && (await store.now()) >= state.open.expiresAt) {
      insist(!state.open.recoveryScope, "karaoke_reservation_expired", 409);
      await settleTicket(env, store, wallet, ticketId, false);
      return { state: "none" as const };
    }
    if (!result) {
      insist(signedTicket, "ticket_not_found", 404);
      const proof = await connectionProof(store, ticket.sessionKey, ticketId);
      await fence?.live();
      await preparedPrivate?.live();
      return {
        state: "open" as const,
        ticket: signedTicket,
        // From the operator's start, set by the first purchase, on this
        // clock: the page resumes the song here, whatever its own clock says.
        elapsedMs:
          state.open.startedAt === null
            ? null
            : Math.max(0, ((await store.now()) - state.open.startedAt) * 1000),
        socketUrl: socketUrl(ports.env),
        proof,
      };
    }
    const coinReceipt = ports.coinReceipts?.enabled
      ? karaokeCoinReceipt(
          ports.config.communityId,
          wallet,
          result.body,
          (ports.now ?? Date.now)(),
        )
      : null;
    await settleResult(env, store, wallet, postId, ticketId, result, coinReceipt);
    if (coinReceipt) ports.coinReceipts?.onSaved?.(coinReceipt.source);
  }
  insist(result, "karaoke_result_pending", 409);
  const coinReceipt = ports.coinReceipts?.enabled
    ? karaokeCoinReceipt(
        ports.config.communityId,
        wallet,
        result.body,
        (ports.now ?? Date.now)(),
      )
    : null;
  // Idempotent repair on retry after settlement if the public index entry is absent.
  const publicIndexKey = `publicKaraokeResult:${wallet.toLowerCase()}:${postId}:${ticketId}`;
  if (!(await store.get(publicIndexKey))) {
    await store.batchSet(
      [{ key: publicIndexKey, value: { postId, result } }],
      coinReceipt ? [coinReceiptInsertStatement(store.db, coinReceipt)] : [],
    );
    if (coinReceipt) ports.coinReceipts?.onSaved?.(coinReceipt.source);
  }
  const record = await call<{
    attemptId: Hex;
    consented: boolean;
    consent: { domain: unknown; message: unknown } | null;
    publication: { state: string; reason?: string; revision?: number; confirmed?: boolean } | null;
  }>(env.OPERATOR, "/record", { ticketId });
  if (learner.account_id && env.SERVICE_MODE === "internal") {
    await rememberKaraokePublication({
      db: ports.db, config: ports.config, operatorAddress: env.OPERATOR_ADDRESS,
      signatureChainId: signatureChainId(env), accountId: learner.account_id,
      postId, result, record, observedAt: (ports.now ?? Date.now)(),
    });
  }
  return {
    state: "finished" as const,
    result,
    record: {
      ...record,
      // Everything a wallet needs to sign it, without protocol code.
      consent: record.consent && {
        ...record.consent,
        types: consentTypes,
        primaryType: "Consent" as const,
      },
    },
  };
}

/** Consent after the socket has closed: the operator checks the learner's signature. */
export async function karaokeConsent(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
) {
  const env = runtimeEnv(ports.env, ports.config),
    store = new KaraokeStore(ports.db, ports.now ?? Date.now),
    ticketId = bytes32(value.ticketId);
  await ownedTicket(store, learner.wallet, ticketId);
  return call<{ consented: boolean; attemptId: Hex }>(
    env.OPERATOR,
    "/consent",
    {
      ticketId,
      signature: object(value).signature,
    },
  );
}

/** Standing consent is requested before ticket preparation; the operator verifies it. */
export async function karaokeEnrollments(
  ports: KaraokePorts,
  learner: KaraokeLearner,
) {
  const env = runtimeEnv(ports.env, ports.config);
  check(env.SERVICE_MODE === "internal", "enrollment_unavailable");
  return call(env.OPERATOR, "/enrollment/list", { learner: learner.wallet });
}

export async function karaokeEnrollment(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
) {
  const env = runtimeEnv(ports.env, ports.config);
  check(env.SERVICE_MODE === "internal", "enrollment_unavailable");
  if (!value.signature) {
    check(
      value.activity === undefined || value.activity === "study",
      "unsupported_activity",
    );
    return call(env.OPERATOR, "/enrollment/request", {
      learner: learner.wallet,
      target: value.target,
      activity: value.activity,
    });
  }
  const enrollment = object(value.enrollment);
  check(
    String(enrollment.learner).toLowerCase() === learner.wallet.toLowerCase(),
    "wrong_learner",
  );
  return call(env.OPERATOR, "/enrollment", {
    enrollment,
    signature: value.signature,
    target: value.target,
  });
}

export async function karaokeHistory(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
) {
  const env = runtimeEnv(ports.env, ports.config),
    store = new KaraokeStore(ports.db, ports.now ?? Date.now);
  const ticketId = bytes32(value.ticketId),
    ticket = await ownedTicket(store, learner.wallet, ticketId);
  return call(env.OPERATOR, "/history", {
    ticketId,
    proof: await connectionProof(store, ticket.body.sessionKey, ticketId),
  });
}

export async function karaokeRevokeEnrollment(
  ports: KaraokePorts,
  learner: KaraokeLearner,
  value: Record<string, unknown>,
) {
  const env = runtimeEnv(ports.env, ports.config);
  check(env.SERVICE_MODE === "internal", "enrollment_unavailable");
  return call(env.OPERATOR, "/enrollment/revoke", {
    learner: learner.wallet,
    target: value.target,
    ...(value.signature
      ? {
          nonce: String(object(value.message).nonce),
          signature: value.signature,
        }
      : {}),
  });
}
