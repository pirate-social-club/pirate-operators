// Reusable wallet signer interface for operator C2 writes (Track Q2c-1).
// Never scripts MOSS; tests supply a stand-in OperatorWalletSigner directly.
import type { OperatorWriteCall } from "./operator-names-client.ts";

export type OperatorWalletSendResult =
  | { readonly status: "sent"; readonly transactionHash: string }
  | { readonly status: "rejected" }
  | { readonly status: "cancelled" }
  | { readonly status: "wrong-wallet"; readonly connectedAccount: string | null }
  | { readonly status: "failed"; readonly reason?: string }
  | { readonly status: "ambiguous"; readonly reason?: string };

export interface OperatorWalletSendOptions {
  readonly signal?: AbortSignal;
  /** Rechecked immediately before invoking eth_sendTransaction after wallet state reads. */
  readonly canStillPrompt?: () => boolean;
  /** Invoked synchronously immediately before eth_sendTransaction is issued to the provider. */
  readonly onBeforeSendTransaction?: () => void;
}

export interface OperatorWalletSigner {
  /** True when sendCall invokes options.onBeforeSendTransaction at the exact eth_sendTransaction boundary. */
  readonly reportsSendBoundary?: boolean;
  getAccount(signal?: AbortSignal): Promise<string | null>;
  getChainId(signal?: AbortSignal): Promise<number | null>;
  switchChain?(chainId: number, signal?: AbortSignal): Promise<void>;
  sendCall(call: OperatorWriteCall, options?: OperatorWalletSendOptions): Promise<OperatorWalletSendResult>;
}

export interface Eip1193ProviderLike {
  request(args: { readonly method: string; readonly params?: readonly unknown[] }): Promise<unknown>;
}

const TX_HASH_RE = /^0x(?!0{64}$)[0-9a-f]{64}$/i;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;

export function isValidTransactionHash(value: unknown): value is string {
  return typeof value === "string" && TX_HASH_RE.test(value);
}

/** True ONLY for an explicit pre-broadcast user rejection (EIP-1193 4001 / ACTION_REJECTED). */
export function isWalletUserRejectedError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { readonly code?: unknown; readonly cause?: unknown };
    if (record.code === 4001 || record.code === "4001" || record.code === "ACTION_REJECTED") {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function toHexQuantity(decimalOrHex: string): string {
  if (/^0x[0-9a-f]+$/i.test(decimalOrHex)) {
    return `0x${BigInt(decimalOrHex).toString(16)}`;
  }
  if (/^\d+$/u.test(decimalOrHex)) {
    return `0x${BigInt(decimalOrHex).toString(16)}`;
  }
  return "0x0";
}

function parseHexChainId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^0x[0-9a-f]+$/i.test(value)) {
    const parsed = Number.parseInt(value, 16);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** Wrap a standard EIP-1193 provider as an OperatorWalletSigner. */
export function createEip1193OperatorWallet(provider: Eip1193ProviderLike): OperatorWalletSigner {
  return {
    reportsSendBoundary: true,
    async getAccount() {
      const accounts = await provider.request({ method: "eth_accounts" });
      if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || !ADDRESS_RE.test(accounts[0])) {
        return null;
      }
      return accounts[0];
    },
    async getChainId() {
      const raw = await provider.request({ method: "eth_chainId" });
      return parseHexChainId(raw);
    },
    async switchChain(chainId) {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: `0x${chainId.toString(16)}` }],
      });
    },
    async sendCall(call, options) {
      // Verify active account and chain immediately before invoking eth_sendTransaction
      // so a provider can never receive a transaction on an unverified network or account.
      let accounts: unknown;
      let chainRaw: unknown;
      try {
        [accounts, chainRaw] = await Promise.all([
          provider.request({ method: "eth_accounts" }),
          provider.request({ method: "eth_chainId" }),
        ]);
      } catch {
        return { status: "failed", reason: "wallet_state_unverified" };
      }
      if (options?.canStillPrompt && !options.canStillPrompt()) {
        return { status: "cancelled" };
      }
      const connected =
        Array.isArray(accounts) && typeof accounts[0] === "string" && ADDRESS_RE.test(accounts[0])
          ? accounts[0]
          : null;
      if (!connected || connected.toLowerCase() !== call.from.toLowerCase()) {
        return { status: "wrong-wallet", connectedAccount: connected };
      }
      const activeChain = parseHexChainId(chainRaw);
      if (activeChain === null || activeChain !== call.chainId) {
        return { status: "failed", reason: "chain_mismatch" };
      }
      if (options?.canStillPrompt && !options.canStillPrompt()) {
        return { status: "cancelled" };
      }
      options?.onBeforeSendTransaction?.();
      try {
        const result = await provider.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: call.from,
              to: call.to,
              data: call.data,
              value: toHexQuantity(call.value),
            },
          ],
        });
        if (isValidTransactionHash(result)) {
          return { status: "sent", transactionHash: result.toLowerCase() };
        }
        return { status: "ambiguous", reason: "missing_transaction_hash" };
      } catch (error: unknown) {
        if (isWalletUserRejectedError(error)) {
          return { status: "rejected" };
        }
        // After invoking eth_sendTransaction, any non-4001 error (closed popup, timeout,
        // dropped transport) may still have broadcast the transaction. Never claim nothing changed.
        return {
          status: "ambiguous",
          reason: error instanceof Error ? error.message : "wallet_send_uncertain",
        };
      }
    },
  };
}
