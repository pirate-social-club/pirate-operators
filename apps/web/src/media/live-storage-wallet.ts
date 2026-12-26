import { LIVE_LAST_MOMENT_MS } from "../../../../packages/community/live.ts";
import { deadlineFrom } from "./live-site-time.ts";
import { sponsorReview, type MountedFunding } from "./live-storage-review.ts";

// Only the selected direct provider. No discovery, transport or session access.
export interface EIP1193Provider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
}

export interface WalletOrder {
  handle: string;
  chainId: number;
  funding: MountedFunding;
}

export interface WalletOptions {
  provider: EIP1193Provider;
  payer: string;
  // Both inputs come from the authenticated payer review. Never pass public status.
  reviewed: WalletOrder;
  readCurrent(signal: AbortSignal): Promise<WalletOrder>;
  current(): boolean;
  visible(): boolean;
  canSubmit?(): boolean;
  /** Tells the service that a purchase is about to be asked of the wallet. */
  opening?(signal: AbortSignal): Promise<void>;
  /** The wallet sent the purchase, even if this page has stopped waiting for it. */
  sent?(): void;
  signal: AbortSignal;
}

/** "0x" is an ordinary account, proper even hex with content is a smart
 * account, and anything else (null or malformed) is unknown. */
export function classifyAccountCode(code: unknown): "eoa" | "smart" | "unknown" {
  if (typeof code !== "string") return "unknown";
  if (code === "0x") return "eoa";
  if (/^0x(?:[0-9a-f]{2})+$/i.test(code)) return "smart";
  return "unknown";
}

type Action = "approve" | "buy";
// "replaces" is the nonzero allowance that an approval would change to the exact total.
type Estimate = {
  state: "estimate"; action: Action; feeWei: bigint;
  validUntilMs: number; validForMs: number; validUntilMono: number;
  replaces?: bigint;
};
type Submission = { state: "pending" | "unknown"; action: Action; hash?: string };
type Block = "cancelled" | "hidden" | "stale" | "expired" | "changed" | "check_required" |
  "account" | "chain" | "not_eoa" | "other_purchase" | "token_balance" | "allowance" | "gas_balance" |
  "unavailable" | "rejected" | "approval_failed" | "approval_replaced" | "ending" | "on_its_way" | "settling" | "price_changed" | "disk_full" | "disk_unknown" | "live_held";

export type WalletResult = Estimate | Submission |
  { state: "purchase_mined" | "purchase_failed"; hash: string } |
  { state: "pending"; action?: undefined; hash?: undefined } |
  { state: Block | "connected" | "busy" };

class Stop {
  readonly state: Block;
  constructor(state: Block) { this.state = state; }
}

// Project only terms the payer reviewed. sponsorReview owns payment identity and ABI validation.
function project({ handle, chainId, funding }: WalletOrder, payer: string) {
  if (typeof handle !== "string" || !/^[0-9a-f]{64}$/.test(handle) || chainId !== 100 ||
      funding.phase !== "review" || funding.review?.payer !== payer ||
      !Array.isArray(funding.transactions) || funding.transactions.length !== 0 ||
      "batchId" in funding || "fundedUntilMs" in funding || "approvalHash" in funding ||
      !Number.isFinite(new Date(funding.expiresAtMs).getTime()))
    throw new Stop("changed");
  const { requests, phase } = sponsorReview(funding).view;
  if (phase === "expired") throw new Stop("expired");
  if (!requests || typeof requests.perChunk !== "string" || BigInt(requests.total) >= (1n << 256n))
    throw new Stop("changed");
  const { community, amountDisplay, expiresAtMs } = funding;
  const expiresMono = deadlineFrom(funding, funding.expiresInMs, funding.expiresAtMs);
  if (expiresMono === undefined) throw new Stop("changed");
  return { requests, expiresAtMs, expiresMono, key: JSON.stringify([handle, community, amountDisplay, expiresAtMs, requests]) };
}

function quantity(value: unknown) {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(value))
    throw new Stop("unavailable");
  return BigInt(value);
}

function tokenAmount(value: unknown) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Stop("unavailable");
  return BigInt(value);
}

/** For how long nothing may be on its way before an approval counts as gone. */
const GONE_MS = 30_000;
/**
 * An approval without a receipt may have been replaced in the wallet, by a faster
 * one or by a cancellation. A faster one sets the allowance, which is read on its
 * own. This tells the rest: the network does not know this approval, and nothing
 * else of the account is on its way. Anything unclear means that it still waits.
 */
export function approvalGone(payer: string) {
  let since: number | undefined;
  return async (hash: string, read: (method: string, params: unknown[]) => Promise<unknown>) => {
    let gone = false;
    try {
      const latest = quantity(await read("eth_getTransactionCount", [payer, "latest"]));
      gone = await read("eth_getTransactionByHash", [hash]) === null &&
        quantity(await read("eth_getTransactionCount", [payer, "pending"])) === latest;
    } catch (error) {
      if (error instanceof Stop && error.state !== "unavailable") throw error;
    }
    if (!gone) since = undefined;
    else since ??= performance.now();
    return since !== undefined && performance.now() - since >= GONE_MS;
  };
}

function addressWord(address: string) { return address.slice(2).padStart(64, "0"); }
function transactionHash(value: unknown): value is string {
  return typeof value === "string" && /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(value);
}
function sameAddress(value: unknown, expected: string) {
  return typeof value === "string" && value.toLowerCase() === expected;
}

// Translate only provider errors. A failed order read or guard cannot release a send lock.
class ProviderFailure {
  readonly code: unknown;
  constructor(error: unknown) {
    if (error && typeof error === "object" && "code" in error) this.code = error.code;
  }
}

export function createLiveStorageWallet(options: WalletOptions) {
  const { provider, current, visible, readCurrent } = options;
  const payer = options.payer.toLowerCase();
  const gone = approvalGone(payer);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  let pin: ReturnType<typeof project> | undefined;
  let invalid: Block = "changed";
  try { pin = project(options.reviewed, payer); }
  catch (error) { if (error instanceof Stop) invalid = error.state; }

  let busy = false;
  let estimate: Estimate | undefined;
  let approvalHash: string | undefined;
  let locked: Submission | undefined;

  async function run(intent: Action | "check" | "connect"): Promise<WalletResult> {
    if (busy) return { state: "busy" };
    if (locked) return { ...locked };
    if (!pin) return { state: invalid };
    const { requests, key } = pin;
    const previous = estimate;
    estimate = undefined;
    const action = intent === "check" || intent === "connect" ? undefined : intent;
    if (action && previous?.action !== action) return { state: "check_required" };
    busy = true;
    // Nothing new begins in the last moments. A request already open goes on.
    const lastMono = () => intent === "connect" ? pin!.expiresMono : pin!.expiresMono - LIVE_LAST_MOMENT_MS;
    const deadlineMono = Math.min(lastMono(), action && previous ? previous.validUntilMono : performance.now() + 60000);
    const timer = new AbortController();
    const active = AbortSignal.any([signal, timer.signal]);
    let timeout = setTimeout(() => timer.abort(), Math.max(0, deadlineMono - performance.now()));

    let dispatched = false;

    function guard() {
      if (signal.aborted) throw new Stop("cancelled");
      if (current() !== true) throw new Stop("stale");
      if (!dispatched && visible() !== true) throw new Stop("hidden");
      // Verification can pause spending during preflight. Once the wallet
      // has the request, keep listening for its reply.
      if (action && !dispatched && options.canSubmit?.() === false) throw new Stop("check_required");
      const nowMono = performance.now();
      if (nowMono >= pin!.expiresMono) throw new Stop("expired");
      if (!dispatched && nowMono >= lastMono()) throw new Stop("ending");
      if (timer.signal.aborted || (!dispatched && nowMono >= deadlineMono))
        throw new Stop(action ? "check_required" : "unavailable");
    }

    // A provider cannot be aborted. Stop awaiting it and discard any late settlement.
    async function wait<T>(start: () => Promise<T>): Promise<T> {
      guard();
      let abort: (() => void) | undefined;
      try {
        const result = start();
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(new Stop("cancelled"));
          if (active.aborted) abort();
          else active.addEventListener("abort", abort, { once: true });
        });
        return await Promise.race([stopped, result]);
      } finally {
        if (abort) active.removeEventListener("abort", abort);
        guard();
      }
    }

    // Every question to the service precedes a dispatch, so each refusal leaves
    // nothing pending.
    function service<T>(ask: () => Promise<T>) {
      return wait(ask).catch((error: unknown) => {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "live_quote_settling") throw new Stop("settling");
        if (code === "live_quote_changed") throw new Stop("price_changed");
        if (code === "live_disk_full") throw new Stop("disk_full");
        if (code === "community_return_broadcasts_held") throw new Stop("live_held");
        if (code === "live_disk_unknown") throw new Stop("disk_unknown");
        if (code === "live_payment_on_its_way") throw new Stop("on_its_way");
        if (code === "live_price_ending") throw new Stop("ending");
        if (code === "live_payer_smart_account") throw new Stop("not_eoa");
        if (code === "live_other_purchase") throw new Stop("other_purchase");
        throw error;
      });
    }

    async function refresh() {
      const fresh = await service(() => readCurrent(active));
      try {
        const next = project(fresh, payer);
        if (next.key !== key) throw new Stop("changed");
        pin = next;
      } catch (error) { throw error instanceof Stop && error.state === "expired" ? error : new Stop("changed"); }
    }

    function rpc(method: string, params: readonly unknown[] = []) {
      return wait(async () => {
        if (method === "eth_sendTransaction") {
          // The estimate authorizes opening the wallet. Once it is open, keep
          // listening for the decision until the quote or the session ends.
          clearTimeout(timeout);
          timeout = setTimeout(() => timer.abort(), Math.max(0, pin!.expiresMono - performance.now()));
          dispatched = true;
        }
        try {
          const answer = provider.request({ method, params });
          // Also when the payer confirms after this page has stopped waiting.
          if (dispatched && action === "buy")
            void answer.then(hash => { if (transactionHash(hash)) options.sent?.(); }).catch(() => {});
          return await answer;
        }
        catch (error) { throw new ProviderFailure(error); }
      });
    }

    async function identity() {
      if (await rpc("eth_chainId") !== "0x64") throw new Stop("chain");
      const accounts = await rpc("eth_accounts");
      if (!Array.isArray(accounts) || !sameAddress(accounts[0], payer)) throw new Stop("account");
      const code = classifyAccountCode(await rpc("eth_getCode", [payer, "latest"]));
      if (code === "smart") throw new Stop("not_eoa");
      if (code !== "eoa") throw new Stop("unavailable");
    }

    const read = async (data: string) =>
      tokenAmount(await rpc("eth_call", [{ to: requests.token, data }, "latest"]));
    const allowed = () => read("0xdd62ed3e" + addressWord(payer) + addressWord(requests.postage));

    async function funds(): Promise<{ next: Action; replaces?: bigint }> {
      const { total } = requests;
      const balance = await read("0x70a08231" + addressWord(payer));
      if (balance < BigInt(total)) throw new Stop("token_balance");
      const allowance = await allowed();
      if (allowance === BigInt(total)) return { next: "buy" };
      // An approval already sent for this order is never followed by another.
      if (approvalHash) throw new Stop("allowance");
      return allowance === 0n ? { next: "approve" } : { next: "approve", replaces: allowance };
    }

    try {
      await refresh();
      if (intent === "connect") {
        const accounts = await rpc("eth_requestAccounts");
        if (!Array.isArray(accounts) || !sameAddress(accounts[0], payer)) throw new Stop("account");
      }
      await identity();
      if (intent === "connect") return { state: "connected" };

      if (approvalHash) {
        const receipt = await rpc("eth_getTransactionReceipt", [approvalHash]);
        if (receipt === null) {
          // A faster approval has another hash. The exact amount is what counts,
          // and it is read again before the purchase.
          if (await allowed() !== BigInt(requests.total)) {
            if (await gone(approvalHash, rpc)) throw new Stop("approval_replaced");
            return { state: "pending", action: "approve", hash: approvalHash };
          }
        } else {
          const r = receipt as Record<string, unknown> | undefined;
          if (!r || r.transactionHash !== approvalHash || !sameAddress(r.from, payer) ||
              !sameAddress(r.to, requests.token)) throw new Stop("unavailable");
          if (r.status !== "0x1") throw new Stop("approval_failed");
        }
      }

      const { next, replaces } = await funds();
      if (action && next !== action) throw new Stop("allowance");
      if (action && replaces !== previous?.replaces) throw new Stop("check_required");
      // Use a new object for each request. Never pass through provider or order extras.
      const tx = () => ({
        chainId: "0x64", from: payer, value: "0x0",
        to: next === "approve" ? requests.token : requests.postage,
        data: next === "approve" ? requests.approval : requests.purchase,
      });
      const gas = quantity(await rpc("eth_estimateGas", [tx()]));
      const price = quantity(await rpc("eth_gasPrice"));
      if (!gas || !price) throw new Stop("unavailable");
      const feeWei = gas * price;
      const available = quantity(await rpc("eth_getBalance", [payer, "latest"]));
      if (available < feeWei) throw new Stop("gas_balance");
      guard();
      if (!action) {
        const effectiveDeadline = Math.min(lastMono(), deadlineMono);
        const validForMs = Math.max(0, Math.round(effectiveDeadline - performance.now()));
        estimate = {
          state: "estimate", action: next, feeWei,
          validUntilMs: Date.now() + validForMs, validForMs, validUntilMono: effectiveDeadline,
          ...(replaces === undefined ? {} : { replaces }),
        };
        return { ...estimate };
      }
      // The displayed fee is an estimate. The click checks the current cost
      // against the balance, and the wallet asks the payer to confirm it.
      if (!previous) throw new Stop("check_required");
      if (action === "buy" && options.opening) await service(() => options.opening!(active));
      await refresh();
      await identity();
      const latest = await funds();
      if (latest.next !== action) throw new Stop("allowance");
      if (latest.replaces !== previous.replaces) throw new Stop("check_required");

      const hash = await rpc("eth_sendTransaction", [tx()]);
      guard();
      if (!transactionHash(hash) ||
          hash.toLowerCase() === approvalHash) throw new Stop("unavailable");
      const pending = { state: "pending", action, hash: hash.toLowerCase() } as const;
      if (action === "approve") approvalHash = pending.hash;
      else locked = pending;
      return { ...pending };
    } catch (error) {
      const code = error instanceof ProviderFailure ? error.code : undefined;
      if (code === 4001) return { state: "rejected" };
      if (dispatched && action) {
        locked = { state: code === -32002 ? "pending" : "unknown", action };
        return { ...locked };
      }
      if (code === -32002) return { state: "pending" };
      return { state: error instanceof Stop ? error.state : "unavailable" };
    } finally {
      clearTimeout(timeout);
      busy = false;
    }
  }

  return {
    connect: () => run("connect"),
    check: () => run("check"),
    approve: () => run("approve"),
    buy: () => run("buy"),
    cancel: () => lifetime.abort(),
  };
}
