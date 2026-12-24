// Independently ported 2026-11-11; exact source/blob and adaptations: docs/archive/lanes/v1/v1-wallet-owner-parity-20261111.md.
import type {
  ClaimOutcome as RewardClaimOutcome,
  RewardCredit,
  RewardWalletView,
} from "../../../../../packages/rewards/contracts.ts";
import { dollars } from "../../live/reward-wallet.ts";
import type { LocaleCode } from "../../locale.ts";
import { drawingStatus } from "../reward-status.ts";
import { walletStatusMessage, type WalletStatusKey } from "../wallet-status-locale.ts";

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** The card names the time that is left in the last week only. */
const LAST_DAYS_MS = 7 * DAY_MS;
const tag = (locale: LocaleCode) => (locale === "ar" ? "ar" : undefined);
const day = (at: number, locale: LocaleCode) =>
  new Date(at).toLocaleDateString(tag(locale), { day: "numeric", month: "short" });
const words = (locale: LocaleCode) =>
  (key: WalletStatusKey, values?: Record<string, string>) => walletStatusMessage(locale, key, values);

export type ClaimCard = Readonly<{
  creditIds: readonly string[];
  /** What can be claimed now, all prizes together. */
  amount: string;
  /** The time left, the number of prizes or the song. Can be empty. */
  line: string;
  ending: boolean;
}>;

/** Rounded down, because a prize lapses in the middle of its last day. */
function timeLeft(left: number, locale: LocaleCode): string {
  const t = words(locale);
  if (left < HOUR_MS) return t("lastHour");
  const unit = left < DAY_MS ? "hour" : "day";
  return t("timeLeft", {
    time: new Intl.NumberFormat(tag(locale) ?? "en", { style: "unit", unit, unitDisplay: "long" })
      .format(Math.floor(left / (unit === "day" ? DAY_MS : HOUR_MS))),
  });
}

/** The prizes whose time ran out according to this device. */
export const outOfTime = (credits: readonly RewardCredit[], now: number) =>
  credits.filter(({ claim }) =>
    claim?.status === "unclaimed" && typeof claim.claim_by === "number" && claim.claim_by <= now);

/** One card for every prize that can be claimed now, or none. */
export function claimCard(
  credits: readonly RewardCredit[],
  locale: LocaleCode = "en",
  now = Date.now(),
): ClaimCard | null {
  const open = credits.filter(
    (credit) =>
      credit.claim?.status === "unclaimed" &&
      BigInt(credit.amount_atomic) > BigInt(credit.paid_atomic),
  );
  if (!open.length) return null;
  const sum = open.reduce(
    (total, credit) => total + BigInt(credit.amount_atomic) - BigInt(credit.paid_atomic),
    0n,
  );
  // Without a deadline the thirty days have not begun, and nothing can lapse.
  const deadlines = open.flatMap(({ claim }) => typeof claim.claim_by === "number" ? [claim.claim_by] : []);
  const left = Math.min(...deadlines) - now;
  const ending = left <= LAST_DAYS_MS;
  return {
    creditIds: open.map((credit) => credit.credit_id),
    amount: dollars(sum.toString(), open[0]!.token_decimals),
    line: ending
      ? timeLeft(left, locale)
      : open.length > 1
        ? words(locale)("prizes", { count: String(open.length) })
        : (open[0]!.song_title ?? ""),
    ending,
  };
}

export type ActivityState =
  | "paid" | "sending" | "notPaid" | "notConfirmed" | "cannotClaim" | "expired"
  | "entered" | "notEntered" | "noPrize" | "checking";

export type ActivityView = Readonly<{
  id: string;
  kind: "prize" | "drawing";
  state: ActivityState;
  /** The song that won, or what the row is about. */
  name: string;
  line: string;
  /** An amount, or one word about a drawing. */
  end: string;
  /** One more line, behind the arrow. */
  more?: string;
}>;

/**
 * Spec 015 §5.2a. Only participant pool winnings carry a claim; other credits
 * are paid without one and are not listed here. The amount shown is the
 * confirmed credit, never a projection (§5.2a.1), and only a payment that is
 * confirmed has a plus sign.
 */
export function activityViews(
  credits: readonly RewardCredit[],
  drawings: RewardWalletView["drawings"] = [],
  locale: LocaleCode = "en",
): readonly ActivityView[] {
  const t = words(locale);
  const rows: { at: number; row: ActivityView }[] = [];
  for (const credit of credits) {
    const { claim } = credit;
    if (claim === null || claim.status === "unclaimed") continue;
    const amount = dollars(credit.amount_atomic, credit.token_decimals);
    const row = (state: ActivityState, line: string, end = amount, more?: string) =>
      rows.push({
        at: credit.won_at ?? 0,
        row: { id: credit.credit_id, kind: "prize", state, name: credit.song_title || t("prize"), line, end, ...(more ? { more } : {}) },
      });
    if (claim.status === "expired") row("expired", t("expired"));
    else if (claim.status === "subject_conflict")
      row("cannotClaim", t("cannotClaim"), amount, t("cannotClaimLine"));
    else if (claim.payout_status === "confirmed")
      row("paid", credit.won_at ? day(credit.won_at, locale) : "", `+${amount}`);
    else if (claim.payout_status === "sending") row("sending", t("sending"));
    // Opened in a wallet: it may be out or not, so it is not called Sending.
    else if (claim.payout_status === "unconfirmed")
      row("notConfirmed", t("notConfirmed"), amount, t("notConfirmedLine"));
    else row("notPaid", t("notPaid"), amount, t("notPaidLine"));
  }
  // The prize of a drawing stands for it, here or on the claim card.
  const won = new Set(credits.map((credit) => credit.offer_id));
  for (const drawing of drawings) {
    const state = drawingStatus(drawing);
    if (state === null || won.has(drawing.offerId)) continue;
    rows.push({
      at: drawing.cutoffAt,
      row: { id: drawing.offerId, kind: "drawing", state, name: t("lottery"), line: day(drawing.cutoffAt, locale), end: t(state) },
    });
  }
  return rows.sort((a, b) => b.at - a.at).map(({ row }) => row);
}

/** The account scanned with another wallet, and the server pays only that one. */
export const isOtherWallet = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === "reward_claim_wallet_changed";

/** The claim got no clear answer. Its prize was read again and is still open. */
export class ClaimStillOpenError extends Error {}

export type ClaimStep =
  | Readonly<{ kind: "done" }>
  | Readonly<{ kind: "verify" }>
  | Readonly<{ kind: "held" }>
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
