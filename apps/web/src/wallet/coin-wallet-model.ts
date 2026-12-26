// View model and read-only HTTP loaders for the community coin in Wallet.
// Handles USDm, ETH, and community coin balances, Activity history, and lazy
// outgoing transfers without touching Send, Swap, or palm scan.
import { DAY, EPOCH } from "../../../../packages/community-coin/days.ts";
import type {
  CoinTransferEntry,
  CoinWalletHistoryEntry,
  CoinWalletResponse,
  CoinTransfersResponse,
} from "../api-contract.ts";
import type { LocaleCode } from "../locale.ts";
import {
  coinPictureUrl,
  formatWholeCoins,
} from "../ui/coin-activity-reward.tsx";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";
import type {
  CoinActivityItem,
  CoinWalletToken,
} from "./established/coin-wallet-view.tsx";

export type LiveCoinWalletData = Extract<CoinWalletResponse, { live: true }>;

const E18 = 10n ** 18n;

function parseWeiBigInt(raw: string | null | undefined): bigint | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/** Exact decimal value of an 18-decimal wei string for USD arithmetic. */
export function weiToNumber(raw: string | null | undefined): number | null {
  const value = parseWeiBigInt(raw);
  if (value === null) return null;
  const whole = value / E18;
  const frac = value % E18;
  const fracStr = frac.toString().padStart(18, "0");
  return Number(`${whole}.${fracStr}`);
}

/** Formats USD amounts with "$0.00", localized "Less than $0.01", or "$12.40". */
export function formatCoinUsd(
  amount: number | null,
  locale: LocaleCode,
): string {
  if (amount === null || !Number.isFinite(amount) || amount < 0) return "—";
  if (amount === 0) return "$0.00";
  if (amount < 0.01) return coinWalletMessage(locale, "underCent");
  return `$${amount.toLocaleString("en", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatUsdmBalance(weiRaw: string): string {
  const num = weiToNumber(weiRaw);
  if (num === null) return "—";
  if (num > 0 && num < 0.01) return "<0.01";
  return num.toLocaleString("en", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatEthBalance(weiRaw: string): string {
  const num = weiToNumber(weiRaw);
  if (num === null) return "—";
  if (num === 0) return "0";
  if (num < 0.0001) return "<0.0001";
  return num.toLocaleString("en", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
}

function shortAddress(address: string): string {
  return address.length >= 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

/** Formats a 17:00 UTC learning-day index using the UTC date on which that day ends. */
export function formatCoinDayUtc(day: number, locale: LocaleCode): string {
  const endMs = (EPOCH + (day + 1) * DAY) * 1000;
  try {
    return new Intl.DateTimeFormat(
      locale === "ar" ? "ar-u-nu-latn" : "en-GB",
      {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      },
    ).format(new Date(endMs));
  } catch {
    return new Date(endMs).toISOString().slice(0, 10);
  }
}

export function historyToActivityItems(
  history: readonly CoinWalletHistoryEntry[],
  locale: LocaleCode,
): CoinActivityItem[] {
  return history.map((entry, index) => {
    const total = entry.coins + entry.bonus;
    return {
      id: `earned-${entry.day}-${entry.activity}-${index}`,
      kind: entry.activity,
      ...(entry.ago === 0
        ? { dateKey: "today" as const }
        : entry.ago === 1
          ? { dateKey: "yesterday" as const }
          : { dateLabel: formatCoinDayUtc(entry.day, locale) }),
      amountLabel: `+${formatWholeCoins(total)}`,
      positive: true,
    };
  });
}

export function transfersToActivityItems(
  transfers: readonly CoinTransferEntry[],
): CoinActivityItem[] {
  return [...transfers]
    .sort((a, b) => {
      const ba = parseWeiBigInt(a.blockNumber) ?? 0n;
      const bb = parseWeiBigInt(b.blockNumber) ?? 0n;
      return bb > ba ? 1 : bb < ba ? -1 : 0;
    })
    .map((tx, index) => ({
      id: `sent-${tx.txHash}-${index}`,
      kind: "sent" as const,
      dateLabel: shortAddress(tx.to),
      amountLabel: `-${formatWholeCoins(tx.coins)}`,
      positive: false,
    }));
}

export interface CoinWalletPresentation {
  readonly totalUsd: string | null;
  readonly tokens: readonly CoinWalletToken[];
  readonly hubActivity: readonly CoinActivityItem[];
  readonly detailActivity: readonly CoinActivityItem[];
  readonly coinBalanceLabel: string;
  readonly coinUsdValue: string;
  readonly coinZeroBalance: boolean;
  readonly coinImageSrc: string | null;
  readonly chainUnavailable: boolean;
}

export function buildCoinWalletPresentation(
  wallet: LiveCoinWalletData,
  transfers: readonly CoinTransferEntry[],
  locale: LocaleCode,
): CoinWalletPresentation {
  const usdmWei = parseWeiBigInt(wallet.usdm);
  const usdmNum = weiToNumber(wallet.usdm);
  const ethWei = parseWeiBigInt(wallet.eth);
  const chainUnavailable =
    usdmWei === null ||
    ethWei === null ||
    wallet.coins === null ||
    wallet.ethWorthUsd === null ||
    wallet.coinWorthUsd === null;

  const coinImageSrc = coinPictureUrl(wallet.coin.pictureHash);
  const coinBalanceLabel =
    wallet.coins === null ? "—" : formatWholeCoins(wallet.coins);
  const coinUsdValue =
    wallet.coins === null
      ? "—"
      : wallet.coins === 0
        ? "$0.00"
        : formatCoinUsd(wallet.coinWorthUsd, locale);

  const tokens: CoinWalletToken[] = [];
  if (usdmWei !== null && usdmWei > 0n) {
    tokens.push({
      id: "usdm",
      kind: "usdm",
      symbol: "USDm",
      name: "MegaUSD",
      amount: formatUsdmBalance(wallet.usdm!),
      usdValue: formatCoinUsd(usdmNum, locale),
      hasBalance: true,
    });
  }
  if (ethWei !== null && ethWei > 0n) {
    tokens.push({
      id: "eth",
      kind: "eth",
      symbol: "ETH",
      name: "Ether",
      amount: formatEthBalance(wallet.eth!),
      usdValue: formatCoinUsd(wallet.ethWorthUsd, locale),
      hasBalance: true,
    });
  }
  if (wallet.hasEarned || (wallet.coins !== null && wallet.coins > 0)) {
    tokens.push({
      id: `coin:${wallet.coin.address.toLowerCase()}`,
      kind: "coin",
      symbol: wallet.coin.symbol,
      name: wallet.coin.name,
      amount: coinBalanceLabel,
      usdValue: coinUsdValue,
      hasBalance: (wallet.coins ?? 0) > 0,
      iconSrc: coinImageSrc,
    });
  }

  let totalUsd: string | null = null;
  if (!chainUnavailable && usdmNum !== null) {
    const sum = usdmNum + wallet.ethWorthUsd! + wallet.coinWorthUsd!;
    totalUsd = formatCoinUsd(sum, locale);
  }

  const hubActivity = historyToActivityItems(wallet.history, locale);
  const detailActivity = [
    ...transfersToActivityItems(transfers),
    ...hubActivity,
  ];

  return {
    totalUsd,
    tokens,
    hubActivity,
    detailActivity,
    coinBalanceLabel,
    coinUsdValue,
    coinZeroBalance: wallet.coins === null || wallet.coins <= 0,
    coinImageSrc,
    chainUnavailable,
  };
}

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
