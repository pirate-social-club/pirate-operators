// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import { formatUnits } from "viem";
import type {
  ClaimOutcome as RewardClaimOutcome,
  RewardCredit,
} from "../../../../../packages/rewards/contracts.ts";
import type { LocaleCode } from "../../locale.ts";
import { walletStatusMessage } from "../wallet-status-locale.ts";

export type WinningView = Readonly<{
  creditId: string;
  amount: string;
  /** What was won, with its song and day. */
  source: string;
  status: string;
  detail: string | null;
  canClaim: boolean;
  /** Claimed and paid to the persona wallet, so it can be sent on. */
  canSend: boolean;
  sendActionLabel: string;
}>;

/** With the hour, because a prize lapses in the middle of its last day. */
const moment = (at: number, locale: LocaleCode) =>
  new Date(at).toLocaleString(locale === "ar" ? "ar" : undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Spec 015 §5.2a. Only participant pool winnings carry a claim; other credits
 * are paid without one and are not listed here. The amount shown is the
 * confirmed credit, never a projection (§5.2a.1).
 */
export function winningViews(
  credits: readonly RewardCredit[],
  locale: LocaleCode = "en",
): readonly WinningView[] {
  return credits.flatMap((credit): WinningView[] => {
    const claim = credit.claim;
    if (claim === null || claim.status === "expired") return [];
    const amount = `${formatUnits(BigInt(credit.amount_atomic), credit.token_decimals)} test USDm`;
    const base = {
      creditId: credit.credit_id,
      amount,
      source: [
        "Lottery win",
        credit.song_title,
        credit.won_at &&
          new Date(credit.won_at).toLocaleDateString(undefined, { day: "numeric", month: "short" }),
      ].filter(Boolean).join(" · "),
      canSend: false,
      sendActionLabel: "Send",
    };
    if (claim.status === "unclaimed") {
      return [
        {
          ...base,
          status: "",
          detail: typeof claim.claim_by === "number"
            ? walletStatusMessage(locale, "claimBy", { time: moment(claim.claim_by, locale) })
            : "Claim within 30 days.",
          canClaim: BigInt(credit.amount_atomic) > BigInt(credit.paid_atomic),
        },
      ];
    }
    if (claim.status === "subject_conflict") {
      return [
        {
          ...base,
          status: "On hold",
          detail:
            `This palm is linked to another account. Your winnings are held${typeof claim.claim_by === "number" ? ` until ${moment(claim.claim_by, "en")}` : ""}.`,
          canClaim: false,
        },
      ];
    }
    switch (claim.payout_status) {
      case "confirmed":
        return [
          {
            ...base,
            status: "Paid",
            detail: null,
            canClaim: false,
            canSend:
              credit.chain_id === 6343 &&
              credit.paid_atomic === credit.amount_atomic &&
              credit.claim.status === "accepted",
          },
        ];
      case "awaiting_payment":
        return [
          {
            ...base,
            status: "Claimed",
            detail: walletStatusMessage(locale, "awaitingPayment"),
            canClaim: false,
          },
        ];
      case "unconfirmed":
        return [
          {
            ...base,
            status: "Claimed",
            detail: "The payment isn’t confirmed yet.",
            canClaim: false,
          },
        ];
      default:
        return [
          {
            ...base,
            status: "Claimed",
            detail: "Sending to your wallet.",
            canClaim: false,
          },
        ];
    }
  });
}

export type ClaimStep =
  | Readonly<{ kind: "done" }>
  | Readonly<{ kind: "verify" }>
  | Readonly<{ kind: "held" }>
  | Readonly<{ kind: "support" }>
  | Readonly<{ kind: "unavailable" }>;

export function claimStep(outcome: RewardClaimOutcome): ClaimStep {
  switch (outcome) {
    case "accepted":
      return { kind: "done" };
    case "verification_missing":
    case "verification_stale":
      return { kind: "verify" };
    // Evidence for more than one Very subject is refused permanently; another
    // scan cannot fix it, so never send the user back round the scan.
    case "subject_conflict":
      return { kind: "held" };
    case "expired":
    default:
      return { kind: "unavailable" };
  }
}

/** Same-origin return path that resumes one claim after the palm scan. */
export function verifyToClaimUrl(creditId: string): string {
  const returnTo = `/wallet?claim=${encodeURIComponent(creditId)}`;
  return `/verify/very?purpose=reward_claim&return_to=${encodeURIComponent(returnTo)}`;
}
