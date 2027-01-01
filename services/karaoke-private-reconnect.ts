// Grantless Web2 uses the same reservation and operator ticket on create and
// reload. No account metadata is added to the signed ticket or public result.
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { insist } from "../packages/community/common.ts";
import { provenMember } from "../packages/community/proven.ts";
import { digest, sign, verify, type Signed, type Ticket } from "../packages/protocol/index.ts";
import { quoteIdOf, type AttemptStart, type KaraokeManifest, type OperatorQuote } from "../packages/protocol/payments.ts";
import { signReservedTicket, type Reservation, type WalletState } from "./community-purchases.ts";
import type { KaraokeLearner, KaraokePorts } from "./karaoke-community.ts";
import { requireKaraokeRequestSession } from "./karaoke-request-session.ts";
import { reservationHash } from "./karaoke-reservation-recovery.ts";
import type { Env } from "./runtime.ts";
import { call, signatureChainId } from "./service-call.ts";
import type { D1Store } from "./storage.ts";

export function privateWeb2(ports: KaraokePorts) {
  return ports.config.schema === "pirate.community-config/4" &&
    ports.config.chainId === 6343 && ports.env.KARAOKE_SERVICE_MODE === "internal";
}

export function privateScopeHash(ports: KaraokePorts, learner: KaraokeLearner, postId: Hex) {
  const { env, config } = ports;
  insist(privateWeb2(ports) && learner.account_id && learner.binding_id &&
    env.KARAOKE_PAYMENT_CHAIN_ID === "6343" && env.KARAOKE_SIGNATURE_CHAIN_ID === "6343",
    "reward_karaoke_binding", 409);
  return digest({
    accountId: learner.account_id, bindingId: learner.binding_id, wallet: learner.wallet,
    postId, communityId: config.communityId, publisher: config.publisher,
    issuer: privateKeyToAccount(env.KARAOKE_SIGNER_PRIVATE_KEY as Hex).address,
    community: env.KARAOKE_COMMUNITY_ADDRESS, operator: env.KARAOKE_OPERATOR_ADDRESS,
    origin: new URL(env.KARAOKE_OPERATOR_ORIGIN!).origin,
    payments: config.operatorPayments, token: env.KARAOKE_PAYMENT_TOKEN ?? env.KARAOKE_PAYMENT_ASSET,
  });
}

type Dispatch = { state: "unexposed" | "acknowledged"; ticketHash: Hex; ownerHash: Hex };
const dispatchKey = (id: Hex) => "karaokePrivateDispatch:" + id;

// Absence is never evidence that a proof was withheld. Older signed rows
// must still have an exact operator record, just like acknowledged rows.
export async function privateDispatch(store: D1Store, ticket: Signed<Ticket>) {
  const id = ticket.body.ticketId;
  const record = await store.get<Dispatch>(dispatchKey(id));
  if (record === undefined) return undefined;
  const owner = await store.get("karaokeTicketOwner:" + id);
  insist(owner && record && (record.state === "unexposed" || record.state === "acknowledged") &&
    record.ticketHash === digest(ticket) && record.ownerHash === digest(owner),
    "karaoke_reservation_mismatch", 409);
  return record.state;
}

export async function preparePrivateTicket(
  ports: KaraokePorts, learner: KaraokeLearner, env: Env, store: D1Store,
  postId: Hex, open: Reservation, manifestHash: Hex, retained?: Signed<Ticket>,
) {
  const session = requireKaraokeRequestSession(ports);
  await session.check(learner);
  const wallet = learner.wallet as Address, id = open.ticketId;
  const mismatch = "karaoke_reservation_mismatch";
  const scope = privateScopeHash(ports, learner, postId);
  const saved = await store.get<Signed<Ticket>>("ticket:" + id);
  // A pre-upgrade ticket needs an existing, exact owner marker. Never infer
  // its original binding from the wallet currently signing in.
  insist(!open.authorizationId && !open.recoveryScope && open.manifestSha256 === manifestHash &&
    (open.privateScopeHash === scope || (open.privateScopeHash === undefined && saved)) &&
    (!retained || (saved && digest(saved) === digest(retained))), mismatch, 409);
  const ticket = await signReservedTicket(env, wallet, open);
  const ticketHash = digest(ticket);
  insist(!saved || digest(saved) === ticketHash, mismatch, 409);
  const ownerKey = "karaokeTicketOwner:" + id;
  const owner = { accountId: learner.account_id, bindingId: learner.binding_id,
    wallet: wallet.toLowerCase(), ticketHash: digest(ticket.body) };
  const manifest = await store.get<KaraokeManifest>("manifest:" + manifestHash);
  const quote = await store.get<OperatorQuote>("quote:" + open.quoteId);
  insist(manifest && digest(manifest) === manifestHash && manifest.songHash === open.songHash &&
    quote && quoteIdOf(quote) === open.quoteId, mismatch, 409);

  const key = dispatchKey(id);
  const pending: Dispatch = { state: "unexposed", ticketHash, ownerHash: digest(owner) };
  const acknowledged: Dispatch = { ...pending, state: "acknowledged" };
  async function current() {
    const state = await store.get<WalletState>("wallet:" + wallet);
    insist(state?.open && reservationHash(state.open) === reservationHash(open) &&
      digest({ community: env.COMMUNITY_ID, participant: wallet, songHash: open.songHash,
        sequence: state.sequence - 1 }) === id && privateScopeHash(ports, learner, postId) === scope,
      mismatch, 409);
    await session.check(learner);
  }
  async function live(requireAck = true) {
    const envelope = await store.get<Signed<Ticket>>("ticket:" + id);
    const marker = await ports.db.prepare(
      `SELECT 1 AS present FROM karaoke_state k JOIN credential_bindings b
         ON b.binding_id=? AND b.account_id=? AND b.subject=? AND b.namespace='moss'
         AND b.network=6343 AND b.created_at<? WHERE k.key=? AND k.value=?`,
    ).bind(owner.bindingId, owner.accountId, owner.wallet, (open.issuedAt + 1) * 1000,
      ownerKey, JSON.stringify(owner)).first();
    insist(envelope && digest(envelope) === ticketHash, mismatch, 409);
    insist(marker, "reward_karaoke_binding", 409);
    if (requireAck) insist(await privateDispatch(store, ticket) === "acknowledged", mismatch, 409);
    await current();
    insist(open.expiresAt > await store.now(), mismatch, 409);
  }

  if (!saved) {
    await current();
    const pinned = await store.get(ownerKey);
    insist(pinned === undefined || digest(pinned) === digest(owner), "reward_karaoke_binding", 409);
    const prior = await store.get(key);
    insist(prior === undefined || digest(prior) === digest(pending), mismatch, 409);
    if (open.expiresAt <= await store.now()) return null;
    const secret = await store.get<Hex>("sessionSecret:" + open.sessionKey);
    insist(secret && privateKeyToAccount(secret).address.toLowerCase() === open.sessionKey.toLowerCase(),
      "session_key_unavailable", 409);
    await store.insertIfAbsent(ownerKey, owner);
    const retainedOwner = await store.get(ownerKey);
    insist(retainedOwner && digest(retainedOwner) === digest(owner), "reward_karaoke_binding", 409);
    // Commit positive evidence of non-exposure before making the signed row discoverable.
    await store.insertIfAbsent(key, pending);
    await store.insertIfAbsent("ticket:" + id, ticket);
  }
  await live(false);
  const priorState = await privateDispatch(store, ticket);
  const unexposed = priorState === "unexposed";
  async function prepare(existingOnly: boolean) {
    // Beside the ticket, which the browser gets too: what the site's own records
    // say about the singer now, signed for this ticket. Left out if not proven.
    const proven = await provenMember(ports.db, ports.config.communityId, learner.account_id!);
    const reply = await call<{prepared: boolean}>(env.OPERATOR, "/prepare", {
      ticket, manifest, ...(existingOnly ? { existingOnly: true } : {}),
      ...(proven ? { provenSinger:
        await sign("karaoke_singer_proven", { ticketId: id }, env.PRIVATE_KEY, signatureChainId(env)) } : {}),
    });
    insist(reply?.prepared === true, "karaoke_prepare_unconfirmed", 503);
  }
  async function readStart() {
    const evidence = await call<Signed<AttemptStart> | {preparedTicketHash: Hex} | null>(
      env.OPERATOR, "/attempt-start", { ticketId: id, ticketHash },
    );
    insist(evidence, "karaoke_prepare_unconfirmed", 503);
    if ("preparedTicketHash" in evidence) {
      insist(digest(evidence) === digest({ preparedTicketHash: ticketHash }),
        "karaoke_prepare_unconfirmed", 503);
      return null;
    }
    const start = await verify(evidence, "attempt_start", env.OPERATOR_ADDRESS, signatureChainId(env));
    insist(start.ticketId === id && start.attemptId === digest(id) &&
      Number.isSafeInteger(start.startedAt) && start.startedAt >= open.issuedAt &&
      start.startedAt < open.expiresAt, "attempt_start_mismatch", 409);
    return start.startedAt;
  }

  let startedAt: number | null;
  if (unexposed) {
    // Only the request that claimed this exact pending row can create and
    // acknowledge it. Never steal a running dispatch on a timer.
    const claimed = { ...pending, creating: crypto.randomUUID() };
    const swap = async (from: Dispatch, to: Dispatch) => {
      const result = await ports.db.prepare(
        "UPDATE karaoke_state SET value = ? WHERE key = ? AND value = ?",
      ).bind(JSON.stringify(to), key, JSON.stringify(from)).run();
      return result.meta.changes === 1;
    };
    try {
      insist(await swap(pending, claimed), "karaoke_prepare_in_progress", 503);
      await live(false);
      await prepare(false);
      startedAt = await readStart();
      await live(false);
      insist(await swap(claimed, acknowledged), mismatch, 409);
    } catch (error) {
      // A lost acknowledgement reply must never reset a committed row.
      await swap(claimed, pending);
      throw error;
    }
  } else {
    // A replay validates existing operator state without ever recreating it.
    startedAt = await readStart();
    await live(false);
    await prepare(true);
    if (priorState === undefined) {
      await live(false);
      await store.update<Dispatch>(key, prior => {
        insist(prior === undefined || digest(prior) === digest(acknowledged), mismatch, 409);
        return acknowledged;
      });
    }
  }
  await live();
  return { ticket, startedAt, live };
}
