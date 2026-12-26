import type { LiveSetupView } from "../../../../packages/community/live.ts";
import {
  rememberDeadline,
  remainingDurationMs,
  serverClock,
  type ServerClock,
} from "../media/live-site-time.ts";
import { sponsorReview, type MountedFunding } from "../media/live-storage-review.ts";
import type { WalletOrder } from "../media/live-storage-wallet.ts";

const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const key = /^[a-f0-9]{64}$/;
const setupPath = "/api/live/setup/";
const publicPath = "/api/public/live-payment/";

const settling = {
  price_update: "Swarm is updating its storage price.",
};
type Settling = keyof typeof settling;

export class CheckoutUnavailable extends Error {
  constructor(readonly status = 0,
    readonly code?: "live_quote_settling" | "live_quote_changed" | "live_disk_full" | "live_disk_unknown" | "community_return_broadcasts_held" | "community_registration_confirming" |
      "live_payment_on_its_way" | "live_price_ending" | "live_session_expiring" | "live_payer_smart_account" | "live_other_purchase",
    readonly waitingFor?: Settling, readonly untilMs?: number) {
    super("live_checkout_unavailable");
  }
}

// Only these exact replies prove that the server quoted and saved nothing.
async function refusal(response: Response) {
  const body: unknown = await response.json().catch(() => null);
  const { error, waitingFor, untilMs } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (response.status === 409 && (error === "live_quote_changed" || error === "community_return_broadcasts_held" ||
      error === "live_payer_smart_account" || error === "live_other_purchase")) return new CheckoutUnavailable(409, error);
  if (response.status === 409 && error === "live_price_ending") return new CheckoutUnavailable(409, error);
  if (response.status === 409 && error === "live_payment_on_its_way")
    return new CheckoutUnavailable(409, error, undefined, Number.isSafeInteger(untilMs) ? untilMs as number : undefined);
  if (response.status === 503 && error === "live_quote_settling" &&
      typeof waitingFor === "string" && Object.hasOwn(settling, waitingFor))
    return new CheckoutUnavailable(503, error, waitingFor as Settling);
  if (response.status === 401 && error === "live_session_expiring") return new CheckoutUnavailable(401, error);
  if (response.status === 503 && (error === "community_registration_confirming" || error === "live_disk_full" || error === "live_disk_unknown")) return new CheckoutUnavailable(503, error);
  return new CheckoutUnavailable(response.status);
}

const WAIT_MS = 90_000, RETRY_MS = 5_000;

// Repeat a request only after a confirmed settling reply. A lost reply, timeout
// or any other refusal ends the wait, because the server may have acted on it.
export async function whileSettling<T>(
  request: () => Promise<T>, signal: AbortSignal, progress: (message: string) => void,
): Promise<T> {
  const deadline = performance.now() + WAIT_MS;
  try {
    for (;;) {
      signal.throwIfAborted();
      try { return await request(); }
      catch (error) {
        if (!(error instanceof CheckoutUnavailable) || !error.waitingFor ||
            performance.now() + RETRY_MS > deadline) throw error;
        signal.throwIfAborted();
        progress(settling[error.waitingFor] + " Checking again for up to 90 seconds…");
      }
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, RETRY_MS);
        signal.addEventListener("abort", stop, { once: true });
      });
    }
  } finally { if (!signal.aborted) progress(""); }
}

export const stillSettling = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_quote_settling";
/** The server has no room for a broadcast, so nobody should pay for one. */
export const diskFull = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_disk_full";
/** The community came back from a copy and its owner has not started Live again. */
export const liveHeld = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "community_return_broadcasts_held";
/** A payment for an earlier price may still arrive, so nobody should pay for another. */
export const paymentOnItsWay = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_payment_on_its_way" ? error : undefined;
/** The payer address has EIP-7702 smart-account code on Gnosis and cannot reserve or pay. */
export const smartAccount = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_payer_smart_account";
/** Another purchase reached the chain under this order's batch id and cannot count. */
export const otherPurchaseError = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_other_purchase";
/** The first full minute after that wait. */
export const waitOver = (untilMs: number) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" })
  .format(Math.ceil(untilMs / 60_000) * 60_000);
export const tryAfter = (untilMs?: number) => untilMs ? "Try again after " + waitOver(untilMs) + "." : "Try again in a few minutes.";
/** The server cannot say whether it has room. The next try may tell. */
export const diskUnknown = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "live_disk_unknown";
/** A new community takes no payment before its registration is final. */
export const networkUnconfirmed = (error: unknown) =>
  error instanceof CheckoutUnavailable && error.code === "community_registration_confirming";
export const networkWait = "Waiting for the network to confirm this new community. Paying opens in a few minutes.";

function check(value: unknown): asserts value {
  if (!value) throw new CheckoutUnavailable();
}

function parseLink(prefix: string, value: unknown) {
  check(typeof value === "string" && value.startsWith(prefix));
  const handle = value.slice(prefix.length);
  check(key.test(handle));
  return handle;
}

export type Observation = {
  /** "live" and "ended": the live it paid for has begun, or is over. Only a payer is told. */
  phase: "waiting" | "expired" | "confirming" | "preparing" | "released" | "ready" | "live" | "ended" | "other_purchase";
  tx?: string;
  validUntilMs?: number;
  /** How long this answer holds from arrival, capped locally to one minute. */
  validForMs?: number;
  /** Monotonic `performance.now()` deadline until which this observation holds. */
  validUntilMono?: number;
  /** Two payments arrived. The time is for the storage that has to wait: this one if `own`. */
  second?: { own: boolean; untilMs: number };
  /** Until when a payment for this or an earlier price may still arrive, once a wallet was opened. */
  heldUntilMs?: number;
  /** Remaining hold duration from arrival, and its monotonic deadline. */
  heldForMs?: number;
  heldUntilMono?: number;
  /** While nothing was found: a page of this payer asked the wallet, or got a hash. */
  reported?: "opened" | "sent";
};

// Private reads are scoped to this page and its session. Only the host capture
// client can start a broadcast. No wallet reply is sent to these endpoints.
// `payer`: this page belongs to whoever pays, so the server reads the session of
// that wallet and never the member's.
export function liveCheckout(
  csrf: () => string,
  lifetime: AbortSignal,
  payer = false,
  clock: ServerClock = serverClock(),
) {
  async function request<T>(path: string, options: {
    post?: boolean; body?: string; public?: boolean; signal?: AbortSignal; durations?: boolean;
    extraHeaders?: Record<string, string>;
  } = {}): Promise<{ body: T; receivedAt: number; dateMs?: number }> {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]);
    signal.throwIfAborted();
    const headers = new Headers();
    if (!options.public) {
      const token = csrf();
      check(token);
      headers.set("x-csrf-token", token);
      if (payer) headers.set("x-live-payer", "1");
    }
    if (options.durations) headers.set("x-live-durations", "1");
    if (options.extraHeaders) {
      for (const [name, value] of Object.entries(options.extraHeaders)) headers.set(name, value);
    }
    if (options.body) headers.set("content-type", "application/json");
    const sentAt = performance.now();
    const response = await fetch(path, {
      headers, method: options.post ? "POST" : "GET", body: options.body, signal,
      cache: "no-store", credentials: options.public ? "omit" : "same-origin",
      referrerPolicy: "no-referrer", redirect: "error",
    });
    const receivedAt = performance.now();
    const dateMs = clock.heard(response.headers?.get("date") ?? null, sentAt, receivedAt);
    if (!response.ok) throw await refusal(response);
    const body = await response.json();
    signal.throwIfAborted();
    return { body, receivedAt, dateMs };
  }
  return {
    clock,
    async create(requestId: string, title: string) {
      const { body } = await request<{ setup: LiveSetupView; reservationPath: string }>("/api/live/setup", {
        post: true, body: JSON.stringify({ requestId, title }),
      });
      check(id.test(body.setup.id) && body.setup.title === title);
      return { setup: body.setup, invitation: parseLink(setupPath + "reserve/", body.reservationPath) };
    },
    async reserve(handle: string) {
      check(key.test(handle));
      const { body: reply } = await request<{ reserved: boolean }>(setupPath + "reserve/" + handle, { post: true });
      check(reply.reserved === true);
    },
    /** The payment of the order this wallet reserved. The server takes the payer's
     * session along, so nobody signs twice. It refuses every other wallet. */
    async carryOn(handle: string) {
      check(key.test(handle));
      const { body: reply } = await request<{ sponsorUrl: string }>("/api/live/payer/live-invite/" + handle + "/continue", { post: true });
      return parseLink(publicPath, reply.sponsorUrl);
    },
    /**
     * The order that waits, or else the invitation that nobody has used yet.
     * `held` learns until when an earlier payment may still arrive, if one may.
     */
    async reserved(
      held?: (untilMs?: number, untilMono?: number) => void,
      onOtherPurchase?: (seen: boolean) => void,
    ) {
      const { body: { setupId, invitation, heldUntilMs, heldForMs, otherPurchase }, receivedAt, dateMs } = await request<{
        setupId: string | null; invitation?: { title: string; reservationPath: string };
        heldUntilMs?: number; heldForMs?: number; otherPurchase?: boolean;
      }>("/api/live/reserved-setup");
      const until = Number.isSafeInteger(heldUntilMs) ? heldUntilMs : undefined;
      const left = until !== undefined
        ? remainingDurationMs(Number.isSafeInteger(heldForMs) ? heldForMs : undefined, until, dateMs)
        : undefined;
      held?.(until, left !== undefined ? receivedAt + left : undefined);
      onOtherPurchase?.(otherPurchase === true);
      if (setupId === null) {
        if (!invitation) return null;
        check(typeof invitation.title === "string" && invitation.title.trim());
        return { title: invitation.title, invitation: parseLink(setupPath + "reserve/", invitation.reservationPath) };
      }
      check(typeof setupId === "string" && id.test(setupId));
      const { body: { setup } } = await request<{ setup: LiveSetupView }>(setupPath + setupId);
      check(setup.id === setupId && typeof setup.title === "string" && setup.title.trim());
      return { setup };
    },
    async paymentLink(setup: LiveSetupView, issue: boolean) {
      check(id.test(setup.id));
      const { body: reply } = await request<{sponsorUrl: string}>(setupPath + setup.id + "/payment-link", { post: issue });
      return parseLink(publicPath, reply.sponsorUrl);
    },
    async status(handle: string, community: string) {
      check(key.test(handle));
      const { body: { funding }, receivedAt, dateMs } = await request<{ funding: MountedFunding }>(publicPath + handle, { public: true });
      check(funding.community === community && !("review" in funding) && !("payer" in funding) &&
        (funding.phase === "review" || funding.phase === "preparing" || funding.phase === "released" ||
          funding.phase === "expired") &&
        (funding.expiresInMs === undefined || (Number.isSafeInteger(funding.expiresInMs) && funding.expiresInMs >= 0)));
      const left = remainingDurationMs(funding.expiresInMs, funding.expiresAtMs, dateMs);
      if (left !== undefined) rememberDeadline(funding, receivedAt + left);
      const view = sponsorReview(funding).view;
      check(funding.phase === "preparing" || funding.phase === "released" ? view.purchaseHash && funding.transactions.length === 1
        : funding.transactions.length === 0);
      return { funding, view };
    },
    async review(handle: string, terms: MountedFunding, payer: string, signal?: AbortSignal) {
      check(key.test(handle));
      const { body: order, receivedAt, dateMs } = await request<WalletOrder>("/api/live/payment-review/" + handle, { signal });
      const { funding } = order;
      check(order.chainId === 100 && order.handle === handle && terms.phase === "review" &&
        funding.method === terms.method && funding.network === terms.network && funding.community === terms.community &&
        funding.amountDisplay === terms.amountDisplay && funding.contractAddress === terms.contractAddress &&
        funding.expiresAtMs === terms.expiresAtMs && funding.transactions.length === 0 &&
        funding.phase === "review" && funding.review?.payer === payer &&
        (funding.expiresInMs === undefined || (Number.isSafeInteger(funding.expiresInMs) && funding.expiresInMs > 0)));
      const left = remainingDurationMs(funding.expiresInMs, funding.expiresAtMs, dateMs);
      if (left !== undefined) rememberDeadline(funding, receivedAt + left);
      check(sponsorReview(funding).view.requests);
      return order;
    },
    /** Before the wallet is asked to pay, and once it has sent the payment. */
    async progress(handle: string, step: "opened" | "sent", signal?: AbortSignal, nonce?: string) {
      check(key.test(handle));
      const extraHeaders = step === "sent" && nonce !== undefined && /^(?:0|[1-9][0-9]{0,15})$/.test(nonce)
        ? { "x-live-payment-nonce": nonce } : undefined;
      const { body: reply } = await request<{ recorded: boolean }>(
        "/api/live/payment-progress/" + handle + "/" + step, { post: true, signal, extraHeaders });
      check(reply.recorded === true);
    },
    async confirm(handle: string, known?: string, signal?: AbortSignal): Promise<Observation> {
      check(key.test(handle));
      const { body, receivedAt, dateMs } = await request<Observation & { handle: string; chainId: number }>(
        "/api/live/payment-confirmation/" + handle, { post: true, signal, durations: true });
      check(body.handle === handle && body.chainId === 100);
      const { phase, tx, validUntilMs, validForMs, second, heldUntilMs, heldForMs, reported } = body;
      if (phase === "other_purchase") {
        check(!known &&
          (tx === undefined || (typeof tx === "string" && hash.test(tx))) &&
          Object.keys(body).length === 3 + Number(tx !== undefined) + Number(heldUntilMs !== undefined) + Number(heldForMs !== undefined) &&
          (heldUntilMs === undefined || Number.isSafeInteger(heldUntilMs)) &&
          (heldForMs === undefined || (heldUntilMs !== undefined && Number.isSafeInteger(heldForMs) && heldForMs >= 0)));
        const heldLeft = heldUntilMs !== undefined ? remainingDurationMs(heldForMs, heldUntilMs, dateMs) : undefined;
        return {
          phase,
          ...(tx ? { tx } : {}),
          ...(heldUntilMs === undefined ? {} : { heldUntilMs }),
          ...(heldLeft === undefined ? {} : { heldForMs: heldLeft, heldUntilMono: receivedAt + heldLeft }),
        };
      }
      if (phase === "waiting" || phase === "expired") {
        check(!known &&
          Object.keys(body).length === 3 + Number(heldUntilMs !== undefined) + Number(heldForMs !== undefined) + Number(reported !== undefined) &&
          (heldUntilMs === undefined || Number.isSafeInteger(heldUntilMs)) &&
          (heldForMs === undefined || (heldUntilMs !== undefined && Number.isSafeInteger(heldForMs) && heldForMs >= 0)) &&
          (reported === undefined || reported === "opened" || reported === "sent"));
        const heldLeft = heldUntilMs !== undefined ? remainingDurationMs(heldForMs, heldUntilMs, dateMs) : undefined;
        return {
          phase,
          ...(heldUntilMs === undefined ? {} : { heldUntilMs }),
          ...(heldLeft === undefined ? {} : { heldForMs: heldLeft, heldUntilMono: receivedAt + heldLeft }),
          ...(reported ? { reported } : {}),
        };
      }
      if (phase === "live" || phase === "ended") {
        check(payer && typeof tx === "string" && hash.test(tx) && (!known || known === tx) && Object.keys(body).length === 4);
        return { phase, tx };
      }
      check((phase === "confirming" || phase === "preparing" || phase === "released" || phase === "ready") &&
        typeof tx === "string" && hash.test(tx) && (!known || known === tx) &&
        typeof validUntilMs === "number" && Number.isSafeInteger(validUntilMs) &&
        (validForMs === undefined || (typeof validForMs === "number" && Number.isSafeInteger(validForMs))) &&
        Object.keys(body).length === 5 + Number(validForMs !== undefined) + Number(second !== undefined) &&
        (second === undefined || (typeof second.own === "boolean" && Number.isSafeInteger(second.untilMs))));
      const remaining = remainingDurationMs(validForMs, validUntilMs, dateMs);
      check(remaining !== undefined && remaining > 0);
      // Limit the local preview to one minute using monotonic elapsed time.
      // Starting a broadcast still requires a fresh server-side check.
      const capped = Math.min(remaining, 60_000);
      return {
        phase, tx, validUntilMs, validForMs: capped, validUntilMono: receivedAt + capped,
        ...(second ? { second } : {}),
      };
    },
  };
}

export type LiveCheckout = ReturnType<typeof liveCheckout>;
