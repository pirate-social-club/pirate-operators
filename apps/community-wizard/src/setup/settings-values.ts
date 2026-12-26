// What each Settings row says at its end. No SolidJS or DOM imports.
import type { BackupCopy, PostRoom } from "../../../../packages/community-media/room.ts";
import { MAX_MEDIA_BYTES } from "../../../../packages/community-media/validation.ts";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import type { Web2CoinUpkeepView } from "../../server/web2-coin-upkeep.ts";
import type { Web2WizardView } from "../../server/web2-setup.ts";
import type { Web2MediaStorageView } from "../../server/web2-storage-setup.ts";
import { coinSettingsValue } from "./coin-step.ts";
import { coinUpkeepMessage } from "./coin-upkeep-locale.ts";
import { ensRowProblem } from "./ens-mirror-model.ts";
import { storageRowStatus } from "./storage-status.ts";

export { coinSettingsValue as coinValue };

export interface RowValue {
  text: string;
  /** Something is wrong or runs out. The page it opens says what to do. */
  warning?: boolean;
}

const GB = 1024 ** 3;
const connected: RowValue = { text: "Connected" };
const notConnected: RowValue = { text: "Not connected" };
const needsAttention: RowValue = { text: "Needs attention", warning: true };

/** The bot's name as people read it. The server keeps Telegram's "@". */
export const botName = (username: string) => username.replace(/^@/, "");

/** Two leading digits: the fee moves, so a precise number would be false. */
export function aboutPosts(posts: number): string {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, posts))) - 1);
  return `${(Math.floor(posts / unit) * unit).toLocaleString("en-US")} ${posts === 1 ? "post" : "posts"}`;
}

export function walletValue({ balance, feesTooHigh }: Web2PostingWalletView): RowValue {
  if (!balance) return { text: "Couldn’t check", warning: true };
  if (feesTooHigh) return { text: "Fees too high", warning: true };
  return balance.low ? { text: "Add funds", warning: true } : { text: `${aboutPosts(balance.posts)} left` };
}

/** Rounded down, so it never promises more than there is. */
export function roomLeft(left: number): string {
  return left < GB ? "Less than 1 GB" : `${Math.floor(left / GB).toLocaleString("en-US")} GB`;
}

/** Nothing can be posted. Even the smallest video needs its own size and this much for its copy. */
export const roomFull = (left: number) => left <= MAX_MEDIA_BYTES;

export function roomValue({ left, low }: PostRoom): RowValue {
  if (left === undefined) return { text: "Couldn’t check", warning: true };
  if (roomFull(left)) return { text: "Full", warning: true };
  return low ? { text: "Almost full", warning: true } : { text: `${roomLeft(left)} left` };
}

/** UTC to the minute, so every screen and operator log reads the same time. */
export function backupCopyTime(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function backupCopyValue({ at, overdue, unreadable }: BackupCopy): RowValue {
  if (unreadable) return { text: "Couldn’t check", warning: true };
  if (at === undefined) return { text: "None yet", ...(overdue ? { warning: true } : {}) };
  return { text: backupCopyTime(at), ...(overdue ? { warning: true } : {}) };
}

/** What is wrong with the last backup copy, if anything is. */
export function backupCopyProblem({ overdue, unreadable, coinMissing }: BackupCopy, arabic = false): string | undefined {
  if (unreadable) {
    return arabic
      ? "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم."
      : "Couldn’t check the last backup. Ask your server operator.";
  }
  if (coinMissing) {
    return arabic
      ? "لا تتضمن أحدث نسخة احتياطية عملتك بعد. اسأل مشغّل الخادم."
      : "The latest backup doesn’t include your coin yet. Ask your server operator.";
  }
  if (!overdue) return undefined;
  return arabic
    ? "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم."
    : "No backup for two days. Ask your server operator.";
}

/** Only the server's report about itself, so a running name claims nothing more. */
export function handshakeValue(name: { redirectRunning?: boolean }): RowValue | undefined {
  return name.redirectRunning ? undefined : { text: "Not running", warning: true };
}

/** Like the Handshake name, it says nothing while nothing is known to be wrong. */
export function ensValue(name: Parameters<typeof ensRowProblem>[0]): RowValue | undefined {
  const problem = ensRowProblem(name);
  return problem ? { text: problem, warning: true } : undefined;
}

export function storageValue(media: Web2MediaStorageView): RowValue {
  const { connected: works, warning } = storageRowStatus(media);
  return warning ? needsAttention : works ? connected : notConnected;
}

/** `accepted` is whether ElevenLabs took the saved key when it was last asked. */
export function speechValue(state: string, accepted: boolean): RowValue {
  if (accepted) return connected;
  return state === "saved" ? needsAttention : notConnected;
}

export function telegramValue(bot: NonNullable<Web2WizardView["telegram"]>): RowValue {
  if (bot.state === "disconnecting") return needsAttention;
  if (bot.state !== "connected") return notConnected;
  // Without a connected bot the row opens Connect Telegram, which says nothing of an earlier one.
  return bot.cleanupPending || !bot.username ? needsAttention : { text: botName(bot.username) };
}

export function coinUpkeepValue(coin: Web2CoinUpkeepView, arabic = false): RowValue {
  const locale = arabic ? "ar" : "en";
  if (coin.returnCheck === "chain-unreachable") {
    // No notice in Settings about a coin nobody chose when no coin files exist on disk.
    if (coin.hasLocalState === false) {
      return { text: coinUpkeepMessage(locale, "rowNotSetUp") };
    }
    return { text: coinUpkeepMessage(locale, "rowCheckChain"), warning: true };
  }
  if (coin.status === "key-missing") return { text: coinUpkeepMessage(locale, "rowKeyMissing"), warning: true };
  if (coin.returnCheck === "coin-found-key-matches") {
    return { text: coinUpkeepMessage(locale, "rowFoundOnChain"), warning: true };
  }
  if (coin.status === "unknown") {
    return coin.error
      ? { text: coinUpkeepMessage(locale, "rowUnavailable"), warning: true }
      : { text: coinUpkeepMessage(locale, "rowChecking") };
  }
  if (!coin.available) return { text: coinUpkeepMessage(locale, "rowUnavailable"), warning: true };
  if (coin.status === "not-set-up") return { text: coinUpkeepMessage(locale, "rowNotSetUp") };
  if (coin.status === "not-finished") return { text: coinUpkeepMessage(locale, "rowNotFinished") };
  if (coin.deliveryPaused) return { text: coinUpkeepMessage(locale, "rowPaused"), warning: true };
  if (coin.deliveryHeld) return { text: coinUpkeepMessage(locale, "rowOnHold"), warning: true };
  if (coin.copyNeededAfterLaunch) return { text: coinUpkeepMessage(locale, "rowCopyNeeded"), warning: true };
  return { text: coin.coin?.symbol ? `$${coin.coin.symbol}` : coinUpkeepMessage(locale, "rowLive") };
}
