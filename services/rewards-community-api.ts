import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import {
  bytes32,
  exact,
  insist,
  integer,
  jsonBody,
  text,
} from "../packages/community/common.ts";
import type {
  RewardChain,
  RewardCredit,
  RewardOfferInput,
  RewardSources,
  RewardVerificationProvider,
  RewardsProfile,
  RewardWalletView,
} from "../packages/rewards/contracts.ts";
import {
  RewardStore,
  type OfferRow,
  type PaymentRow,
} from "../packages/rewards/store.ts";
import { RewardOffers, offerView } from "../packages/rewards/offers.ts";
import { ManagedDrawings } from "../packages/rewards/drawings.ts";
import { requiresRewardClosure } from "../packages/rewards/closure.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import { RewardPayments } from "../packages/rewards/payments.ts";
import {
  REWARD_CLAIM_EXPIRY_MS,
  rewardAddress,
  rewardId,
  rewardAmount,
} from "../packages/rewards/validation.ts";
import { equalTokens } from "../packages/community/token-comparison.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { rehearsalTerms } from "../packages/rewards/rehearsal.ts";
import { rewardWinners } from "../packages/rewards/winners.ts";
import { rewardCloseReadiness } from "../packages/rewards/close-readiness.ts";

interface RewardSong {
  songKey: string;
  title: string;
  postId?: string;
}
export interface RewardsApiPorts {
  db: D1Database;
  profile: RewardsProfile;
  chain: RewardChain;
  verification: RewardVerificationProvider;
  sources?: RewardSources;
  /** Why the sources are missing. Nothing new may be paid until they return. */
  sourcesError?: unknown;
  /** Throws while the owner has not released this work after a return. */
  requireReleased?: (work: "drawings" | "payouts") => Promise<void>;
  now?: () => number;
  /** With keys the songs they name, however old. Without, the newest ones. */
  songs?: (songKeys?: readonly string[]) => Promise<RewardSong[]>;
  /** The published songs behind this post, a page at a time. */
  olderSongs?: (after: string) => Promise<{ songs: RewardSong[]; next: string | null }>;
  /** Where the newest ones end, if there are older ones. */
  songsEnd?: () => Promise<string | null>;
  /** Safe-confirmed timestamp in Unix milliseconds; absence never unlocks closing. */
  confirmedCutoffTimestamp?: () => Promise<number>;
  /** Optional safe-confirmed chain timestamp in Unix milliseconds for offers
   * whose stored purchase requires on-chain closure evidence (such as Dance-
   * pinned offers on a simulated Web2 installation). */
  closureConfirmedCutoffTimestamp?: () => Promise<number>;
}
/** All older titles of the operator's page together. The page gives up at 15 s. */
const OLDER_TITLES_MS = 3_000;
/** The songs that can be read in that time: all at once, and each alone when
 * that fails or has used half of it. */
async function songsInTime(
  keys: readonly string[],
  read: (keys: readonly string[]) => Promise<RewardSong[]>,
) {
  if (!keys.length) return [];
  const found = new Map<string, RewardSong>(),
    until = performance.now() + OLDER_TITLES_MS,
    take = async (some: readonly string[]) => {
      try {
        for (const song of await read(some)) found.set(song.songKey, song);
        return true;
      } catch {
        return false;
      }
    },
    within = async (work: Promise<unknown>, ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((done) => { timer = setTimeout(done, ms, false); });
      try {
        return await Promise.race([work, late]);
      } finally {
        clearTimeout(timer);
      }
    };
  if (!(await within(take(keys), OLDER_TITLES_MS / 2)))
    await within(Promise.all(keys.map((key) => take([key]))), until - performance.now());
  return [...found.values()];
}
/** The offers whose song this wallet sang in time, split into takes that can
 * enter and takes that cannot. It reads the index of public results, and only
 * decides what the wallet page says: who enters a draw is decided when its
 * entries close, from the signed results. */
async function sungSongs(db: D1Database, wallet: string, offers: readonly OfferRow[]) {
  const prefix = `publicKaraokeResult:${wallet.toLowerCase()}:`;
  const takes = await db
    .prepare(
      `SELECT DISTINCT lower(json_extract(k.value,'$.result.body.songHash')) AS song,
              CAST(json_extract(k.value,'$.result.body.endedAt') AS INTEGER)*1000 AS ended,
              CASE WHEN json_extract(k.value,'$.result.body.status')='completed'
                AND json_type(k.value,'$.result.body.lastAudioAt') IN ('integer','real')
                AND json_type(k.value,'$.result.body.lines')='array'
                AND EXISTS(SELECT 1 FROM json_each(k.value,'$.result.body.lines') l
                           WHERE json_extract(l.value,'$.status')='assessed')
              THEN 1 ELSE 0 END AS counts
       FROM karaoke_state k WHERE k.key>=? AND k.key<? AND json_valid(k.value)
         AND json_extract(k.value,'$.result.body.mode')='performance'
         AND json_type(k.value,'$.result.body.endedAt') IN ('integer','real')
         AND CAST(json_extract(k.value,'$.result.body.endedAt') AS INTEGER)*1000>=?`,
    )
    .bind(prefix, prefix + "\uffff", Math.min(...offers.map((offer) => offer.opens_at)))
    .all<{ song: string; ended: number; counts: number }>()
    .catch(() => ({ results: [] as { song: string; ended: number; counts: number }[] }));
  const counted = new Set<string>(), notCounted = new Set<string>();
  for (const offer of offers) {
    const matching = takes.results.filter((take) =>
      take.song === offer.song_key.toLowerCase() &&
      take.ended >= offer.opens_at && take.ended < offer.cutoff_at);
    if (matching.some((take) => take.counts === 1)) counted.add(offer.offer_id);
    else if (matching.length > 0) notCounted.add(offer.offer_id);
  }
  return { counted, notCounted };
}
const READY_PAGE = 500;
/** Accepted credits that wait for a payment, ordered by account. A page ends
 * with a whole account, unless one account alone fills it. */
async function readyCredits(store: RewardStore, account = "", credit = "") {
  const rows = (
    await store
      .statement(
        `SELECT c.account_id,c.wallet,c.credit_id,c.amount_atomic FROM reward_credits c WHERE c.program_id=? AND c.claim_state='accepted' AND c.payment_id IS NULL AND c.paid_atomic='0' AND (c.account_id,c.credit_id)>(?,?) ORDER BY c.account_id,c.credit_id LIMIT ${READY_PAGE + 1}`,
        store.program,
        account,
        credit,
      )
      .all<{
        account_id: string;
        wallet: string;
        credit_id: string;
        amount_atomic: string;
      }>()
  ).results;
  const behind = rows[READY_PAGE];
  if (!behind) return { ready: rows, next: null };
  const whole = rows.filter((row) => row.account_id !== behind.account_id);
  const ready = whole.length ? whole : rows.slice(0, READY_PAGE);
  const last = ready.at(-1)!;
  return { ready, next: `${last.account_id}.${last.credit_id}` };
}
/** Uses the pilot's host-only account cookie. No central persona or Privy authentication is accepted. */
export async function rewardsCommunityApi(
  request: Request,
  ports: RewardsApiPorts,
  context: AuthContext,
  headers: Headers,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname;
  if (
    !path.startsWith("/api/rewards/") &&
    !path.startsWith("/api/operator/rewards")
  )
    return null;
  // A prize that a blocked account has won stays theirs to claim and to send on.
  const access = {
    evenBlocked:
      path.startsWith("/api/rewards/") && path !== "/api/rewards/offers",
  };
  const session =
    request.method === "GET"
      ? await accountSession(request, ports.db, context, undefined, access)
      : await authenticatedWrite(request, ports.db, context, access);
  // Optional captured-session guards for private paginated reads. Existing single-read
  // clients stay compatible; the wallet adapter always supplies the session guard.
  if (
    request.method === "GET" &&
    (path === "/api/rewards/wallet" || path === "/api/rewards/credits")
  ) {
    const csrf = request.headers.get("x-csrf-token");
    const owner = request.headers.get("x-pirate-reward-owner");
    if (csrf !== null || owner !== null)
      insist(
        csrf !== null &&
          equalTokens(csrf, session.csrf_token) &&
          (owner === null || owner === session.account_id),
        "reward_session_changed",
        403,
      );
  }
  const principal = {
      accountId: session.account_id,
      wallet: rewardAddress(session.wallet),
    },
    store = new RewardStore(ports.db, ports.profile);
  await store.init();
  const claims = new RewardClaims(store, ports.verification, ports.now),
    payments = new RewardPayments(store, ports.chain, ports.now, ports.sources);
  const treasury = new RewardTreasury(store, ports.chain);
  const reply = (value: unknown) => Response.json(value, { headers });
  const get = () => insist(request.method === "GET", "method_not_allowed", 405),
    post = () => insist(request.method === "POST", "method_not_allowed", 405);
  /** The published songs among these keys. */
  const songsOf = async (keys: readonly string[]) => {
    const wanted = new Set(keys);
    if (!wanted.size || !ports.songs) return [];
    return (await ports.songs([...wanted])).filter((song) => wanted.has(song.songKey));
  };
  const songPublished = async (songKey: string) => (await songsOf([songKey])).length > 0;
  // A win is worth showing without its song when the songs cannot be read.
  const titled = async (credits: RewardCredit[]): Promise<RewardCredit[]> => {
    if (!credits.length) return credits;
    const songs = await songsOf(credits.flatMap((credit) => credit.song_key ?? [])).catch(() => []);
    return credits.map((credit) => ({
      ...credit,
      song_title: songs.find((s) => s.songKey === credit.song_key)?.title ?? null,
    }));
  };
  const isOperator = principal.wallet === ports.profile.operatorWallet;
  if (path === "/api/rewards/offers") {
    get();
    const at = (ports.now ?? Date.now)();
    const rows = await store
      .statement(
        "SELECT * FROM reward_offers WHERE program_id=? AND state='open' AND cutoff_at>? AND (?=0 OR opens_at<=?) ORDER BY cutoff_at LIMIT 100",
        store.program, at, ports.profile.mode === "quicknet-6343" ? 1 : 0, at,
      )
      .all<OfferRow>();
    // Nobody is offered a prize while its drawing waits for the owner after a return.
    const held = rows.results.length > 0 &&
      await (ports.requireReleased?.("drawings") ?? Promise.resolve()).then(() => false, () => true);
    const offers = held ? [] : rows.results;
    const songs = await songsOf(offers.map((row) => row.song_key));
    return reply({
      practiceOnly: true,
      offers: offers.map((r) => ({
        offerId: r.offer_id,
        postId: songs.find((s) => s.songKey === r.song_key)?.postId ?? null,
        drawingId: r.drawing_id,
        opensAt: r.opens_at,
        cutoffAt: r.cutoff_at,
        ticketCount: (JSON.parse(r.ticket_ids_json) as string[]).length,
        ...(ports.profile.mode === "quicknet-6343" ? { mode: ports.profile.mode } : {}),
        ...(ports.profile.quicknet ? { chance: {
          numerator: ports.profile.quicknet.numerator,
          denominator: ports.profile.quicknet.denominator,
        } } : {}),
      })),
    });
  }
  if (path === "/api/rewards/wallet") {
    get();
    let balance: string | null = null;
    try {
      balance = await ports.chain.balance(ports.profile, principal.wallet);
    } catch {
      /* Never render an unavailable balance as zero. */
    }
    const drawings = await store
      .statement(
        "SELECT * FROM reward_offers WHERE program_id=? AND json_extract(purchase_evidence,'$.missed') IS NULL ORDER BY cutoff_at DESC LIMIT 100",
        store.program,
      )
      .all<OfferRow>();
    const undecided = ports.profile.mode === "quicknet-6343"
      ? drawings.results.filter((row) => row.entries_json === null)
      : [];
    const sung = undecided.length
      ? await sungSongs(ports.db, principal.wallet, undecided)
      : { counted: new Set<string>(), notCounted: new Set<string>() };
    const value: RewardWalletView = {
      schema: "pirate.learner-wallet/1",
      address: principal.wallet,
      chainId: 6343,
      token: ports.profile.token,
      decimals: ports.profile.decimals,
      balanceAtomic: balance,
      operator: isOperator,
      practiceOnly: true,
      drawings: drawings.results.map((row) => ({
        offerId: row.offer_id,
        drawingId: row.drawing_id,
        cutoffAt: row.cutoff_at,
        state: row.state,
        qualified:
          row.entries_json === null
            ? null
            : (JSON.parse(row.entries_json) as { accountId: string }[]).some(
                (e) => e.accountId === principal.accountId,
              ),
        ...(undecided.includes(row)
          ? {
              sung: sung.counted.has(row.offer_id),
              ...(sung.notCounted.has(row.offer_id) ? { takeDidNotCount: true } : {}),
            }
          : {}),
      })),
    };
    return reply({ ...value, accountId: principal.accountId });
  }
  if (path === "/api/rewards/credits") {
    get();
    const cursor = url.searchParams.get("cursor") ?? "",
      raw = url.searchParams.get("limit") ?? "100";
    insist(/^[1-9][0-9]{0,2}$/.test(raw), "invalid_reward_page");
    const limit = integer(Number(raw), 1, 100);
    if (cursor) rewardId(cursor);
    const rows = await store.credits(principal.accountId, cursor, limit + 1),
      items = rows.slice(0, limit),
      now = (ports.now ?? Date.now)();
    return reply({
      object: "reward_credit_list",
      accountId: principal.accountId,
      items: await titled(items.map((r) => store.creditView(r, now))),
      next_cursor: rows.length > limit ? items.at(-1)!.credit_id : null,
    });
  }
  const claim = /^\/api\/rewards\/credits\/([a-zA-Z0-9_-]{8,128})\/claim$/.exec(
    path,
  );
  if (claim) {
    post();
    const result = await claims.claim(principal, claim[1]);
    return reply({ ...result, credit: (await titled([result.credit]))[0]! });
  }
  if (path === "/api/rewards/claim-verification-intents") {
    post();
    return reply(await claims.intent(principal));
  }
  const intent =
    /^\/api\/rewards\/verification-intents\/([a-zA-Z0-9_-]{8,128})(\/complete)?$/.exec(
      path,
    );
  if (intent) {
    if (intent[2]) post();
    else get();
    return reply(await claims.readIntent(principal, intent[1], !!intent[2]));
  }
  if (path.startsWith("/api/operator/rewards")) {
    insist(isOperator, "reward_operator_required", 403);
    // The profile opts in, never the request. Only then does the service sign.
    const managed = ports.profile.drawingWallet !== undefined;
    if (path === "/api/operator/rewards/drawings") {
      insist(managed, "reward_route_not_found", 404);
      insist(request.method === "GET" || request.method === "POST", "method_not_allowed", 405);
      insist(ports.sources, "reward_sources_not_qualified", 503);
      const drawings = new ManagedDrawings(store, ports.sources, ports.now);
      if (request.method === "GET") return reply(await drawings.status());
      await ports.requireReleased?.("drawings");
      const body = await jsonBody(request);
      if (body.action === "open") {
        exact(body, ["action", "offerId", "songKey", "opensAt", "cutoffAt"]);
        const songKey = bytes32(body.songKey);
        return reply(await drawings.open({
          offerId: text(body.offerId, 128), songKey,
          opensAt: integer(body.opensAt, 0, Number.MAX_SAFE_INTEGER),
          cutoffAt: integer(body.cutoffAt, 0, Number.MAX_SAFE_INTEGER),
        }, () => songPublished(songKey)));
      }
      exact(body, ["action", "offerId"]);
      insist(body.action === "close" || body.action === "recover" || body.action === "settle",
        "invalid_reward_drawing_action");
      return reply(await drawings.act(body.action, text(body.offerId, 128)));
    }
    if (path === "/api/operator/rewards/songs") {
      get();
      const after = url.searchParams.get("after");
      insist(after && url.search === `?after=${after}`, "invalid_reward_page");
      return reply(await ports.olderSongs?.(bytes32(after)) ?? { songs: [], next: null });
    }
    if (path === "/api/operator/rewards/ready") {
      get();
      const after = /^\?after=([a-zA-Z0-9_-]{8,128})\.([a-zA-Z0-9_-]{8,128})$/.exec(url.search);
      insist(after, "invalid_reward_page");
      return reply(await readyCredits(store, after[1], after[2]));
    }
    if (path === "/api/operator/rewards/winners") {
      get();
      const after = /^\?after=([0-9]{1,15})\.([a-zA-Z0-9_-]{8,128})\.([a-zA-Z0-9_-]{8,128})$/.exec(url.search);
      insist(after || !url.search, "invalid_reward_page");
      const page = await rewardWinners(store, context.communityId, (ports.now ?? Date.now)(),
        after ? { cutoffAt: Number(after[1]), offerId: after[2]!, creditId: after[3]! } : undefined);
      const songs = await songsInTime([...new Set(page.drawings.map((row) => row.songKey))], songsOf);
      return reply({
        token: ports.profile.token,
        decimals: ports.profile.decimals,
        drawings: page.drawings.map(({ songKey, ...drawing }) => ({
          ...drawing,
          songTitle: songs.find((song) => song.songKey === songKey)?.title ?? null,
        })),
        next: page.next,
      });
    }
    if (path === "/api/operator/rewards") {
      get();
      const [offers, paymentRows, ready, inventory, funding] =
        await Promise.all([
          store
            .statement(
              "SELECT * FROM reward_offers WHERE program_id=? ORDER BY cutoff_at DESC LIMIT 100",
              store.program,
            )
            .all<OfferRow>(),
          store
            .statement(
              "SELECT * FROM reward_payments WHERE program_id=? ORDER BY prepared_at DESC LIMIT 100",
              store.program,
            )
            .all<PaymentRow>(),
          readyCredits(store),
          store
            .statement(
              "SELECT received_atomic,reserved_atomic,paid_atomic,cost_atomic FROM reward_inventory WHERE program_id=?",
              store.program,
            )
            .first(),
          store
            .statement(
              "SELECT funding_id,kind,source_json,amount_atomic,transaction_hash,log_index FROM reward_funding WHERE program_id=? ORDER BY funding_id LIMIT 100",
              store.program,
            )
            .all(),
        ]);
      const checkedAt = (ports.now ?? Date.now)();
      const liabilities = { total: 0n, unclaimed: 0n, held: 0n, accepted: 0n };
      // Equal credits are counted, not added up: a sum in SQL would overflow.
      const unpaid = await store
        .statement(
          `SELECT c.claim_state,c.amount_atomic,COUNT(*) AS credits
           FROM reward_credits c
           JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
           WHERE c.program_id=? AND c.paid_atomic='0'
             AND NOT (c.claim_state IN ('unclaimed','subject_conflict') AND o.${store.claimStartColumn} IS NOT NULL AND o.${store.claimStartColumn} + ? <= ?)
           GROUP BY c.claim_state,c.amount_atomic`,
          store.program,
          REWARD_CLAIM_EXPIRY_MS,
          checkedAt,
        )
        .all<{ claim_state: string; amount_atomic: string; credits: number }>();
      for (const { claim_state, amount_atomic, credits } of unpaid.results) {
        const amount = rewardAmount(amount_atomic) * BigInt(credits);
        liabilities.total += amount;
        liabilities[
          claim_state === "unclaimed"
            ? "unclaimed"
            : claim_state === "subject_conflict"
              ? "held"
              : "accepted"
        ] += amount;
      }
      const viewedOffers = offers.results.map(offerView);
      const closureOfferIds = new Set<string>();
      for (const row of offers.results) {
        if (row.state === "open" && requiresRewardClosure(row)) {
          closureOfferIds.add(row.offer_id);
        }
      }
      const hasClosureSource = Boolean(ports.sources?.closure);
      const hasClosureClock = Boolean(ports.closureConfirmedCutoffTimestamp);
      const splitClosureReadiness =
        hasClosureClock || (closureOfferIds.size > 0 && !hasClosureSource);
      const readClock = async (
        reader: (() => Promise<number>) | undefined,
      ): Promise<number | null> => {
        if (!reader) return null;
        try {
          const timestamp = await reader();
          return Number.isSafeInteger(timestamp) && timestamp >= 0
            ? timestamp
            : null;
        } catch {
          // Keep balances and liabilities available when confirmation cannot be read.
          return null;
        }
      };
      const needsDefaultClock = offers.results.some(
        (offer) =>
          offer.state === "open" &&
          offer.cutoff_at <= checkedAt &&
          (!splitClosureReadiness || !closureOfferIds.has(offer.offer_id)),
      );
      const needsClosureClock =
        hasClosureSource &&
        hasClosureClock &&
        offers.results.some(
          (offer) =>
            offer.state === "open" &&
            offer.cutoff_at <= checkedAt &&
            closureOfferIds.has(offer.offer_id),
        );
      const [defaultConfirmedTimestamp, closureConfirmedTimestamp] =
        await Promise.all([
          needsDefaultClock
            ? readClock(ports.confirmedCutoffTimestamp)
            : Promise.resolve(null),
          needsClosureClock
            ? readClock(ports.closureConfirmedCutoffTimestamp)
            : Promise.resolve(null),
        ]);
      const closeReadiness = splitClosureReadiness
        ? {
            schema: "pirate.reward-close-readiness/1" as const,
            checkedAt,
            offers: {
              ...rewardCloseReadiness(
                viewedOffers.filter(
                  (offer) => !closureOfferIds.has(offer.offerId),
                ),
                checkedAt,
                defaultConfirmedTimestamp,
              ).offers,
              ...rewardCloseReadiness(
                viewedOffers.filter((offer) =>
                  closureOfferIds.has(offer.offerId),
                ),
                checkedAt,
                hasClosureSource ? closureConfirmedTimestamp : null,
              ).offers,
            },
          }
        : rewardCloseReadiness(
            viewedOffers,
            checkedAt,
            defaultConfirmedTimestamp,
          );
      const newest = await (ports.songs?.() ?? Promise.resolve([]));
      // Titles of older drawings. One that cannot be read, or only slowly, must
      // not take the buttons for closing and paying with it.
      const older = [...new Set(offers.results.map((row) => row.song_key))]
        .filter((key) => !newest.some((song) => song.songKey === key));
      const olderSongs = await songsInTime(older, songsOf);
      return reply({
        closeReadiness,
        ...(managed ? { managedDrawings: true } : {}),
        ...(ports.profile.mode === "quicknet-6343" ? { mode: ports.profile.mode } : {}),
        offers: viewedOffers,
        // What a new offer accepts when the operator names no sources.
        resultSources: ports.sources?.resultSources ?? null,
        payments: await Promise.all(
          paymentRows.results.map((p) => store.paymentView(p)),
        ),
        ready: ready.ready,
        // Where /api/operator/rewards/ready goes on from.
        readyNext: ready.next,
        inventory,
        liabilities: Object.fromEntries(
          Object.entries(liabilities).map(([key, value]) => [
            key,
            value.toString(),
          ]),
        ),
        unmatched: (await treasury.unmatched()).map((r) =>
          JSON.parse(r.receipt_json),
        ),
        observedBalanceAtomic: await ports.chain
          .balance(ports.profile, ports.profile.payoutWallet)
          .catch(() => null),
        funding: funding.results,
        payoutWallet: ports.profile.payoutWallet,
        practiceOnly: true,
        simulatedWinnings: ports.profile.mode === "simulated",
        rehearsal: rehearsalTerms(ports.profile),
        decimals: ports.profile.decimals,
        token: ports.profile.token,
        chainId: 6343,
        songs: [...newest, ...olderSongs],
        // Where /api/operator/rewards/songs goes on from.
        songsEnd: await ports.songsEnd?.() ?? null,
      });
    }
    post();
    const body = await jsonBody(request);
    if (path === "/api/operator/rewards/audit")
      return reply(await treasury.audit());
    if (path === "/api/operator/rewards/costs")
      return reply(
        await treasury.cost(
          text(body.id, 128),
          bytes32(body.hash),
          integer(body.logIndex, 0, 100000),
        ),
      );
    if (path === "/api/operator/rewards/funding")
      insist(
        body.kind === "prefunding" || body.kind === "conversion",
        "invalid_reward_funding_kind",
      );
    if (path === "/api/operator/rewards/funding")
      return reply(
        await payments.fund(
          text(body.id, 128),
          bytes32(body.hash),
          integer(body.logIndex, 0, 100000),
          {
            kind: body.kind === "conversion" ? "conversion" : "prefunding",
            sourceUsdcAtomic: text(body.sourceUsdcAtomic, 78),
            sourceTransactionHash:
              body.sourceTransactionHash === null
                ? null
                : bytes32(body.sourceTransactionHash),
            feeUsdcAtomic: text(body.feeUsdcAtomic, 78),
          },
        ),
      );
    if (path === "/api/operator/rewards/payments")
      return reply(
        await payments.prepare(text(body.id, 128), text(body.accountId, 128)),
      );
    const payment =
      /^\/api\/operator\/rewards\/payments\/([a-zA-Z0-9_-]{8,128})\/(dispatch|outcome|transaction|recover|reconcile|cancel)$/.exec(
        path,
      );
    if (payment) {
      const [_, id, action] = payment;
      if (action === "dispatch") {
        insist(
          body.action === "pay" || body.action === "cancel",
          "invalid_reward_payment_action",
        );
        if (body.action === "pay" && ports.sourcesError !== undefined)
          throw ports.sourcesError;
        if (body.action === "pay") await ports.requireReleased?.("payouts");
        return reply(
          await payments.dispatch(id, body.action, text(body.attemptId, 128)),
        );
      }
      if (action === "outcome") {
        insist(
          body.outcome === "approved" ||
            body.outcome === "cancelled" ||
            body.outcome === "error" ||
            body.outcome === "unknown",
          "invalid_reward_wallet_outcome",
        );
        return reply(
          await payments.outcome(
            id,
            text(body.attemptId, 128),
            body.outcome,
            body.hash === undefined ? undefined : bytes32(body.hash),
          ),
        );
      }
      if (action === "transaction")
        return reply(
          await payments.attach(
            id,
            bytes32(body.hash),
            text(body.attemptId, 128),
          ),
        );
      if (action === "recover")
        return reply(await payments.recover(id, bytes32(body.hash)));
      if (action === "reconcile") return reply(await payments.reconcile(id));
      return reply(await payments.cancelPrepared(id));
    }
    // A managed pair has one writer. The attended offer routes are not a second one.
    insist(!managed, "reward_drawing_managed", 409);
    // Everything from here on opens, closes or settles a drawing.
    await ports.requireReleased?.("drawings");
    insist(ports.sources, "reward_sources_not_qualified", 503);
    const offers = new RewardOffers(store, ports.sources, ports.now);
    const group = ports.profile.mode === "quicknet-6343";
    const missed = path === "/api/operator/rewards/offers/resolve-missed";
    const reserve = path === "/api/operator/rewards/offers/reserve";
    const seal =
      /^\/api\/operator\/rewards\/offers\/([a-zA-Z0-9_-]{8,128})\/(seal-plan|confirm-seal)$/.exec(path);
    if (reserve || missed || seal) {
      insist(group, "reward_route_not_found", 404);
      const { quicknet, closure } = ports.sources;
      insist(
        ports.profile.chainId === 6343 && ports.profile.quicknet &&
          typeof quicknet?.nextNonce === "function" &&
          typeof quicknet.admit === "function" &&
          typeof quicknet.verifySeal === "function" &&
          typeof quicknet.verifyRound === "function" &&
          typeof quicknet.chain?.balanceAt === "function" &&
          typeof closure?.requires === "function" &&
          typeof closure.scan === "function" &&
          typeof closure.verify === "function",
        "reward_sources_not_qualified", 503,
      );
      if (seal) {
        if (seal[2] === "seal-plan") {
          exact(body, []);
          return reply(await offers.sealPlan(seal[1]));
        }
        exact(body, ["sealHash"]);
        return reply(await offers.confirmSeal(seal[1], bytes32(body.sealHash)));
      }
    }
    if (!group) insist(!Object.hasOwn(body, "mode") && !Object.hasOwn(body, "round") &&
      !Object.hasOwn(body, "anchorHash"), "reward_unexpected_draw", 400);
    if (reserve || missed || path === "/api/operator/rewards/offers") {
      if (group) {
        const fields = ["offerId", "songKey", "opensAt", "cutoffAt", "round"];
        exact(body, reserve ? fields : missed ? [...fields, "anchorHash", "nextHash"] : [...fields, "anchorHash"]);
        const songKey = bytes32(body.songKey);
        const terms = {
          offerId: text(body.offerId, 128),
          drawingId: text(body.round, 78),
          songKey,
          opensAt: integer(body.opensAt, 0, Number.MAX_SAFE_INTEGER),
          cutoffAt: integer(body.cutoffAt, 0, Number.MAX_SAFE_INTEGER),
          ticketIds: [],
        };
        if (missed) return reply(await offers.resolveMissed(
          { ...terms, purchaseHash: bytes32(body.anchorHash) }, bytes32(body.nextHash),
        ));
        insist(await songPublished(songKey), "reward_song_not_published", 409);
        if (reserve) return reply(await offers.reserveOpening(terms));
        return reply(await offers.attach({ ...terms, purchaseHash: bytes32(body.anchorHash) }));
      }
      insist(
        Array.isArray(body.ticketIds) &&
          body.ticketIds.every((x) => typeof x === "string"),
        "invalid_reward_tickets",
      );
      const input: RewardOfferInput = {
        offerId: text(body.offerId, 128),
        drawingId: text(body.drawingId, 78),
        songKey: bytes32(body.songKey),
        opensAt: integer(body.opensAt, 0, Number.MAX_SAFE_INTEGER),
        cutoffAt: integer(body.cutoffAt, 0, Number.MAX_SAFE_INTEGER),
        purchaseHash: bytes32(body.purchaseHash),
        ticketIds: body.ticketIds,
        ...(body.resultSources === undefined
          ? {}
          : {
              resultSources: (() => {
                insist(
                  Array.isArray(body.resultSources) &&
                    body.resultSources.length <= 8,
                  "reward_offer_sources_invalid",
                );
                return body.resultSources.map((x) => bytes32(x));
              })(),
            }),
      };
      insist(await songPublished(input.songKey), "reward_song_not_published", 409);
      return reply(await offers.attach(input));
    }
    const offer =
      /^\/api\/operator\/rewards\/offers\/([a-zA-Z0-9_-]{8,128})\/(close|settle)$/.exec(
        path,
      );
    if (offer && group) exact(body, []);
    if (offer)
      return reply(
        await (offer[2] === "close"
          ? offers.close(offer[1])
          : offers.settle(
              offer[1],
              body.claimHash === undefined
                ? undefined
                : bytes32(body.claimHash),
            )),
      );
  }
  insist(false, "reward_route_not_found", 404);
}
