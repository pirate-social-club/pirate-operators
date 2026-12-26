// Pure, runtime-agnostic Wallet presentation logic for USDm, ETH, and
// community coin balances and activity. Imported by both the browser wallet
// model and cross-layer Node integration tests against the coin service.
import { DAY, EPOCH } from "../../../../packages/community-coin/days.ts";
import type {
  CoinTransferEntry,
  CoinWalletHistoryEntry,
  CoinWalletResponse,
} from "../api-contract.ts";
import type { LocaleCode } from "../locale.ts";
import {
  coinPictureUrl,
  formatWholeCoins,
} from "../ui/coin-format.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";

export type CoinTokenKind = "coin" | "usdm" | "eth";

export interface CoinWalletToken {
  readonly id: string;
  readonly kind: CoinTokenKind;
  readonly symbol: string;
  readonly name: string;
  readonly amount: string;
  readonly usdValue: string;
  readonly hasBalance: boolean;
  /** Optional custom icon URL; pass null for a live coin with no picture. */
  readonly iconSrc?: string | null;
}

export interface CoinActivityItem {
  readonly id: string;
  readonly kind: "study" | "karaoke" | "dance" | "sent";
  readonly dateLabel?: string;
  readonly dateKey?: "today" | "yesterday";
  readonly amountLabel: string;
  readonly positive: boolean;
}

export type LiveCoinWalletData = Extract<CoinWalletResponse, { live: true }>;

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function parseBlockNumber(raw: string | null | undefined): bigint | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/** Parses non-negative decimal balance strings returned by /v1/member/view
 * (`formatUnits(usdmWei, 18)` / `formatEther(ethWei)`), such as "12.4", "5", or "0.002". */
export function parseDecimalAmount(
  raw: string | null | undefined,
): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function isPositiveDecimal(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return DECIMAL_RE.test(trimmed) && /[1-9]/.test(trimmed);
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

export function formatUsdmBalance(decimalRaw: string): string {
  const num = parseDecimalAmount(decimalRaw);
  if (num === null) return "—";
  if (isPositiveDecimal(decimalRaw) && num < 0.01) return "<0.01";
  return num.toLocaleString("en", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatEthBalance(decimalRaw: string): string {
  const num = parseDecimalAmount(decimalRaw);
  if (num === null) return "—";
  if (!isPositiveDecimal(decimalRaw)) return "0";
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
      const ba = parseBlockNumber(a.blockNumber) ?? 0n;
      const bb = parseBlockNumber(b.blockNumber) ?? 0n;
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
  hasActiveSend = false,
): CoinWalletPresentation {
  const usdmNum = parseDecimalAmount(wallet.usdm);
  const ethNum = parseDecimalAmount(wallet.eth);
  const chainUnavailable =
    usdmNum === null ||
    ethNum === null ||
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
  if (usdmNum !== null && isPositiveDecimal(wallet.usdm)) {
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
  if (ethNum !== null && isPositiveDecimal(wallet.eth)) {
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
  if (hasActiveSend || wallet.hasEarned || (wallet.coins !== null && wallet.coins > 0)) {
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
