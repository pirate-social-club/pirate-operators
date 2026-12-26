import { keccak256 } from "viem";
import { approvalGone, createLiveStorageWallet, type WalletOptions, type WalletResult } from "./live-storage-wallet.ts";

type Action = "approve" | "buy";
type Intent = Action | "check" | "connect" | "settle";
type Checked = { action: Action; before: string | null; validUntilMono: number };

// Origins share a browser lock. Only submission attempts are persisted, never authority.
export interface RecoveryBrowser {
  locks: {
    request(name: string, options: { mode: "exclusive"; ifAvailable: true },
      work: (lock: object | null) => Promise<WalletResult>): Promise<WalletResult>;
  };
  localStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

function replace(store: RecoveryBrowser["localStorage"], key: string,
                 expected: string | null, value: string | null) {
  if (store.getItem(key) !== expected) throw Error("record_changed");
  if (value === null) store.removeItem(key);
  else store.setItem(key, value);
  if (store.getItem(key) !== value) throw Error("record_unverified");
}

async function storageSlot(identity: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)));
  return "pirate.live-payment.v1." + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// Display only. Always check the slot again under the lock before dispatch.
export async function pendingStoragePurchase(order: string, payer: string) {
  const value = localStorage.getItem(await storageSlot(order + ":" + payer.toLowerCase()));
  // An approval costs nothing. What became of it is read before the next step.
  if (value === null || /^approve:([?]|0x(?!0{64}$)[a-f0-9]{64})$/.test(value)) return;
  if (/^buy:0x(?!0{64}$)[a-f0-9]{64}$/.test(value)) return { action: "buy", hash: value.slice(4) } as const;
  if (value === "buy:?") return { action: "buy", hash: undefined } as const;
  return { action: "unknown" } as const;
}

/** Saved transaction nonce for a pending purchase hash in this browser, if known. */
export async function pendingStoragePurchaseNonce(order: string, payer: string): Promise<string | undefined> {
  const key = await storageSlot(order + ":" + payer.toLowerCase());
  const value = localStorage.getItem(key);
  if (!value || !/^buy:0x(?!0{64}$)[a-f0-9]{64}$/.test(value)) return undefined;
  const hash = value.slice(4);
  const [known, own] = (localStorage.getItem(key + ".number") ?? "").split(":");
  return known === hash && own && /^(?:0|[1-9][0-9]{0,15})$/.test(own) ? own : undefined;
}

/** Something was asked of the wallet for this order, whatever became of it. */
export const askedBefore = async (order: string, payer: string) =>
  localStorage.getItem(await storageSlot(order + ":" + payer.toLowerCase())) !== null;

export function createRecoveryWallet(options: WalletOptions, browser?: RecoveryBrowser) {
  const { provider, reviewed } = options;
  const payer = options.payer.toLowerCase();
  const { order, token, payer: reviewedPayer } = reviewed.funding.review ?? {};
  const identity = reviewed.chainId === 100 && reviewedPayer === payer &&
    /^0x(?!0{40}$)[a-f0-9]{40}$/.test(payer) &&
    typeof order === "string" && /^0x(?!0{64}$)[a-f0-9]{64}$/.test(order)
    ? order + ":" + payer : undefined;

  let busy = false;
  let dispatched = false;
  let checked: Checked | undefined;
  let localApproval: string | undefined;
  let reserve: (() => void) | undefined;
  const gone = approvalGone(payer);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const wallet = createLiveStorageWallet({
    ...options, signal,
    provider: {
      request(call) {
        if (call.method === "eth_sendTransaction") {
          if (!reserve) throw Error("no_reservation");
          reserve();
        }
        return provider.request(call);
      },
    },
  });

  async function withReader<T>(
    deadlineMono: number,
    work: (read: (method: string, params?: unknown[]) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    const timer = new AbortController();
    const active = AbortSignal.any([signal, timer.signal]);
    const timeout = setTimeout(() => timer.abort(), Math.max(0, deadlineMono - performance.now()));
    function guard() {
      active.throwIfAborted();
      if (options.current() !== true || options.visible() !== true || performance.now() >= deadlineMono)
        throw Error("stale");
    }
    async function read(method: string, params: unknown[] = []) {
      guard();
      let stop!: () => void;
      const stopped = new Promise<never>((_, reject) => { stop = () => reject(Error("stopped")); });
      active.addEventListener("abort", stop, { once: true });
      try {
        return await Promise.race([stopped, provider.request({ method, params })]);
      } finally {
        active.removeEventListener("abort", stop);
        guard();
      }
    }
    try { return await work(read); }
    finally { clearTimeout(timeout); }
  }

  // The controller checks its own approval. After reload, repeat that read for
  // the stored hash before showing a buy estimate and again on the buy click.
  async function receiptBlock(hash: string, deadline: number, action: Action = "approve"): Promise<WalletResult | undefined> {
    return await withReader(deadline, async (read) => {
      if (await read("eth_chainId") !== "0x64") return { state: "chain" };
      const result = await read("eth_getTransactionReceipt", [hash]);
      if (result === null) return { state: "pending", action, hash };
      const r = result as Record<string, unknown>;
      if (!r || r.transactionHash !== hash || typeof r.from !== "string" || r.from.toLowerCase() !== payer ||
          typeof r.to !== "string" ||
          r.to.toLowerCase() !== (action === "approve" ? token : reviewed.funding.contractAddress) ||
          (r.status !== "0x1" && r.status !== "0x0")) return { state: "unavailable" };
      if (action === "buy") return { state: r.status === "0x1" ? "purchase_mined" : "purchase_failed", hash };
      if (r.status !== "0x1") return { state: "approval_failed" };
    });
  }

  // A request whose answer was lost. The contract keeps one batch for each payer
  // and order, so a second purchase of the same order can never go through. The
  // counts come first: a payment mined between the reads then shows as a batch.
  async function undecided(action: Action, deadline: number): Promise<WalletResult | undefined> {
    return await withReader(deadline, async (read) => {
      if (await read("eth_chainId") !== "0x64") return { state: "chain" };
      const count = async (block: string) => {
        const value = await read("eth_getTransactionCount", [payer, block]);
        if (typeof value !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(value)) throw Error("count");
        return BigInt(value);
      };
      const latest = await count("latest");
      const pending = await count("pending");
      const batch = keccak256(`0x${payer.slice(2).padStart(64, "0")}${order!.slice(2)}`);
      const stored = await read("eth_call",
        [{ to: reviewed.funding.contractAddress, data: "0xc81e25ab" + batch.slice(2) }, "latest"]);
      if (typeof stored !== "string" || !/^0x[0-9a-f]{384}$/i.test(stored)) throw Error("batch");
      if (BigInt(stored) !== 0n) return { state: "unknown", action: "buy" };
      if (pending !== latest) return { state: "unknown", action };
    });
  }

  function validTxNonce(tx: unknown, hash: string): string | undefined {
    if (!tx || typeof tx !== "object") return undefined;
    const t = tx as Record<string, unknown>;
    if (t.hash !== hash || typeof t.from !== "string" || t.from.toLowerCase() !== payer) return undefined;
    if (t.to !== undefined && t.to !== null &&
        (typeof t.to !== "string" || t.to.toLowerCase() !== reviewed.funding.contractAddress.toLowerCase()))
      return undefined;
    const expectedInput = reviewed.funding.review?.purchase.toLowerCase();
    if (t.input !== undefined && expectedInput &&
        (typeof t.input !== "string" || t.input.toLowerCase() !== expectedInput))
      return undefined;
    if (typeof t.nonce !== "string" || !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(t.nonce)) return undefined;
    return String(BigInt(t.nonce));
  }

  /** Best-effort read of the sent transaction's nonce immediately at send time
   * so a fast cancel in the wallet is recognised as soon as the chain is final. */
  async function rememberSentNonce(hash: string, store: RecoveryBrowser["localStorage"], key: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const tx = await Promise.race([
        provider.request({ method: "eth_getTransactionByHash", params: [hash] }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3_000); }),
      ]);
      const nonce = validTxNonce(tx, hash);
      if (nonce !== undefined) {
        try { store.setItem(key + ".number", hash + ":" + nonce); } catch { /* best effort */ }
        options.sentNonce?.(nonce);
      }
    } catch {
      // Never block or lose a sent purchase if the wallet RPC cannot return the pending tx.
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A sent purchase without a receipt. True once a final block holds another
   * transaction with its number and the contract holds no purchase of this order:
   * then it was cancelled or replaced in the wallet and can never go through. The
   * number is kept, because the network forgets a replaced transaction. Without
   * it, or without an answer, the purchase still waits.
   */
  async function purchaseReplaced(hash: string, store: RecoveryBrowser["localStorage"], key: string) {
    try {
      return await withReader(performance.now() + 15_000, async (read) => {
        const number = (value: unknown) => {
          if (typeof value !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(value)) throw Error("number");
          return BigInt(value);
        };
        const tx = await read("eth_getTransactionByHash", [hash]) as Record<string, unknown> | null;
        if (tx) {
          const nonce = validTxNonce(tx, hash);
          if (nonce !== undefined) {
            store.setItem(key + ".number", hash + ":" + nonce);
            options.sentNonce?.(nonce);
          }
          return false;
        }
        const [known, own] = (store.getItem(key + ".number") ?? "").split(":");
        if (known !== hash || !own || !/^(?:0|[1-9][0-9]{0,15})$/.test(own)) return false;
        options.sentNonce?.(own);
        if (await read("eth_chainId") !== "0x64" ||
            number(await read("eth_getTransactionCount", [payer, "finalized"])) <= BigInt(own)) return false;
        return await read("eth_getTransactionReceipt", [hash]) === null &&
          await undecided("buy", performance.now() + 15_000) === undefined;
      });
    } catch { return false; }
  }

  async function connectForReceipt(deadline: number): Promise<WalletResult> {
    try {
      return await withReader(deadline, async (read) => {
        const requested = await read("eth_requestAccounts");
        if (!Array.isArray(requested) || typeof requested[0] !== "string" ||
            requested[0].toLowerCase() !== payer) return { state: "account" };
        if (await read("eth_chainId") !== "0x64") return { state: "chain" };
        const accounts = await read("eth_accounts");
        if (!Array.isArray(accounts) || typeof accounts[0] !== "string" ||
            accounts[0].toLowerCase() !== payer) return { state: "account" };
        if (await read("eth_getCode", [payer, "latest"]) !== "0x") return { state: "not_eoa" };
        return { state: "connected" };
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === 4001) return { state: "rejected" };
      if (code === -32002) return { state: "pending" };
      if (signal.aborted) return { state: "cancelled" };
      if (options.current() !== true) return { state: "stale" };
      if (options.visible() !== true) return { state: "hidden" };
      return { state: "unavailable" };
    }
  }

  async function run(intent: Intent): Promise<WalletResult> {
    if (busy) return { state: "busy" };
    if (!identity) return { state: "changed" };
    busy = true;
    const previous = checked;
    checked = undefined;
    let sent: Action | undefined;
    try {
      if (intent === "connect") {
        const key = await storageSlot(identity);
        const store = browser ? browser.localStorage : window.localStorage;
        const before = store.getItem(key);
        if (before !== null && /^buy:0x(?!0{64}$)[a-f0-9]{64}$/.test(before)) {
          return await connectForReceipt(performance.now() + 60_000);
        }
        return await wallet.connect();
      }
      const key = await storageSlot(identity);
      const locks: RecoveryBrowser["locks"] = browser ? browser.locks : navigator.locks;
      return await locks.request(key, { mode: "exclusive", ifAvailable: true }, async (lock): Promise<WalletResult> => {
        if (!lock) return { state: "busy" };
        const store = browser ? browser.localStorage : window.localStorage;
        const before = store.getItem(key);
        let approval: string | undefined;
        if (before !== null) {
          const match = /^(approve|buy):([?]|0x(?!0{64}$)[a-f0-9]{64})$/.exec(before);
          if (!match) return { state: "unavailable" };
          const action = match[1] as Action;
          const hash = match[2]!;
          if (hash === "?") {
            // The mark stays until the next request replaces it, so every
            // check and every spend reads the chain again.
            const open = await undecided(action, previous?.validUntilMono ?? performance.now() + 15_000);
            if (open) return open;
          } else if (action === "buy") {
            // The receipt is for display. Only the service may accept payment.
            // Never remove this marker, even for a reverted or missing receipt.
            if (intent !== "check") return { state: "check_required" };
            let result = await receiptBlock(hash, performance.now() + 15_000, action);
            if (result?.state === "pending" && await purchaseReplaced(hash, store, key))
              result = { state: "purchase_failed", hash };
            // Another request for this order may have bought it, which makes this
            // one revert. It failed only once the chain shows no purchase.
            if (result?.state === "purchase_failed") {
              const open = await undecided(action, performance.now() + 15_000);
              if (open) return open;
            }
            if (!result || store.getItem(key) !== before) return { state: "unavailable" };
            return result;
          } else approval = hash;
        }
        if (intent === "settle") return { state: "check_required" };
        if (localApproval && approval !== localApproval) return { state: "unavailable" };

        if (intent === "check") {
          const result = await wallet.check();
          if (result.state !== "estimate") return result;
          if (approval && !localApproval) {
            const block = await receiptBlock(approval, result.validUntilMono);
            // The exact amount is allowed, so a faster approval took its place.
            if (block && !(block.state === "pending" && result.action === "buy")) {
              return block.state === "pending" && await withReader(result.validUntilMono, read => gone(approval, read))
                ? { state: "approval_replaced" } : block;
            }
          }
          if (approval && result.action !== "buy") return { state: "allowance" };
          if (store.getItem(key) !== before) return { state: "unavailable" };
          checked = { action: result.action, before, validUntilMono: result.validUntilMono };
          return result;
        }

        if (!previous || previous.action !== intent || previous.before !== before ||
            (approval && intent !== "buy")) return { state: "check_required" };
        if (approval && !localApproval) {
          const block = await receiptBlock(approval, previous.validUntilMono);
          // The controller reads the exact allowance again before it sends.
          if (block && block.state !== "pending") return block;
        }

        // Write only at the actual send boundary, after the controller's final
        // preflight. There is no await between verified reservation and request.
        const marker = intent + ":?";
        let failed = false;
        reserve = () => {
          reserve = undefined;
          try {
            const stale = () => signal.aborted || performance.now() >= previous.validUntilMono ||
              options.current() !== true || options.visible() !== true;
            if (stale()) throw Error("stale");
            replace(store, key, before, marker);
            if (stale()) {
              // Nothing reached the provider. Restore only our own marker.
              replace(store, key, marker, before);
              throw Error("stale");
            }
            sent = intent;
            dispatched = true;
          } catch {
            failed = true;
            throw Error("reservation_failed");
          }
        };
        const result = await wallet[intent]();
        if (failed) return { state: "unavailable" };
        if (!sent) return result;
        // Only the controller's settled result may change the marker. A late
        // provider promise has no reference to this settlement path.
        if (result.state === "rejected") {
          replace(store, key, marker, before);
          return result;
        }
        if (result.state === "pending" && result.action === intent && result.hash) {
          if (result.hash === approval) return { state: "unknown", action: intent };
          replace(store, key, marker, intent + ":" + result.hash);
          if (intent === "approve") localApproval = result.hash;
          else await rememberSentNonce(result.hash, store, key);
          return result;
        }
        return { state: result.state === "pending" ? "pending" : "unknown", action: intent };
      });
    } catch {
      return sent ? { state: "unknown", action: sent } : { state: "unavailable" };
    } finally {
      reserve = undefined;
      dispatched = false;
      busy = false;
    }
  }

  return {
    connect: () => run("connect"),
    check: () => run("check"),
    /** "check_required" once the chain shows that a lost request bought nothing. */
    settle: () => run("settle"),
    approve: () => run("approve"),
    buy: () => run("buy"),
    sending: () => dispatched,
    cancel: () => lifetime.abort(),
  };
}
