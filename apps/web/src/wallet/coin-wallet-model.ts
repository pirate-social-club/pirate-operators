// Browser HTTP loaders for community coin wallet balances and lazy outgoing
// transfers, re-exporting pure presentation helpers from coin-wallet-presentation.ts.
import type {
  CoinTransferEntry,
  CoinTransfersResponse,
  CoinWalletResponse,
} from "../api-contract.ts";
export {
  buildCoinWalletPresentation,
  formatCoinDayUtc,
  formatCoinUsd,
  formatEthBalance,
  formatUsdmBalance,
  historyToActivityItems,
  parseDecimalAmount,
  transfersToActivityItems,
  type CoinActivityItem,
  type CoinTokenKind,
  type CoinWalletPresentation,
  type CoinWalletToken,
  type LiveCoinWalletData,
} from "./coin-wallet-presentation.ts";

export async function fetchCoinWallet(input: {
  readonly account: string;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<
  | { readonly ok: true; readonly data: CoinWalletResponse }
  | { readonly ok: false; readonly status: number }
> {
  try {
    const response = await (input.fetcher ?? fetch)("/api/coin/wallet", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(/^0x[0-9a-f]{40}$/i.test(input.account)
          ? { "x-study-account": input.account }
          : {}),
      },
      signal: input.signal,
    });
    if (!response.ok) return { ok: false, status: response.status };
    const data = (await response.json()) as CoinWalletResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function fetchCoinTransfers(input: {
  readonly account: string;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<readonly CoinTransferEntry[] | null> {
  try {
    const response = await (input.fetcher ?? fetch)("/api/coin/transfers", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(/^0x[0-9a-f]{40}$/i.test(input.account)
          ? { "x-study-account": input.account }
          : {}),
      },
      signal: input.signal,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<CoinTransfersResponse>;
    return Array.isArray(data.transfers) ? data.transfers : [];
  } catch {
    return null;
  }
}
