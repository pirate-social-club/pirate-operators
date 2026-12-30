import type { ChatActor } from "./contracts.ts";
import type { TelegramPublicAudio } from "./study-contracts.ts";
import type { TelegramGrantCapture } from "./transitions.ts";

export interface TelegramButton {
  text: string;
  data?: string;
  url?: string;
}
export type TelegramNativeMessage =
  | { kind: "start-required" }
  | {
      kind: "text";
      text: string;
      buttons?: TelegramButton[][];
      forceReply?: boolean;
      home?: boolean;
      editMessageId?: number;
      promptKey?: string;
    }
  | {
      kind: "voice";
      audio: TelegramPublicAudio;
      caption?: string;
      forceReply?: boolean;
      promptKey?: string;
    }
  | { kind: "song"; audio: TelegramPublicAudio; title: string }
  | {
      kind: "document";
      filename: string;
      content: string;
      expiresAt: number;
      lessonId?: string;
    }
  | { kind: "pin"; targetEffect: string }
  | { kind: "unpin"; messageId: number };
export interface TelegramDelivery {
  messageId: number;
}
/** The message to edit was deleted, or can no longer be edited. */
export const TELEGRAM_MESSAGE_GONE = "telegram_message_gone";
export type TelegramDeliveryDisposition =
  | "retryable"
  | "rate_limited"
  | "permanent"
  | "auth_fault"
  | "blocked"
  | "unknown";
export class TelegramDeliveryError extends Error {
  readonly outcome: "known_failed" | "unknown";
  readonly retryAfterMs: number;
  readonly blocked: boolean;
  readonly disposition: TelegramDeliveryDisposition;
  readonly statusCode?: number;
  constructor(
    code: string,
    outcome: "known_failed" | "unknown",
    retryAfterMs = 1000,
    blocked = false,
    disposition?: TelegramDeliveryDisposition,
    statusCode?: number,
  ) {
    super(code);
    this.outcome = outcome;
    this.retryAfterMs = retryAfterMs;
    this.blocked = blocked;
    this.statusCode = statusCode;
    this.disposition =
      disposition ??
      (outcome === "unknown"
        ? "unknown"
        : blocked
          ? "blocked"
          : code === "telegram_rate_limited"
            ? "rate_limited"
            : code === "telegram_bot_unauthorized"
              ? "auth_fault"
              : code === "telegram_delivery_rejected"
                ? "permanent"
                : "retryable");
  }
}
export interface TelegramDeliveryPort {
  send(
    actor: ChatActor,
    message: TelegramNativeMessage,
    targetMessageId?: number,
    effectId?: string,
  ): Promise<TelegramDelivery>;
  /** A status lookup or retained response only; Telegram sendMessage has no
   * general idempotency key. Without this port, the outbox repeats an unknown send a
   * few times, so a reply can arrive twice but is not silently lost. */
  recover?(effectId: string): Promise<TelegramDelivery | null>;
}

export interface TelegramNoticeGuard {
  kind: "reminder" | "claim_ready" | "dance_reviewed";
  accountId: string | null;
  eventId: string;
}
export interface TelegramOutbound {
  effectId: string;
  /** Original webhook receipt time, absent on legacy rows and unrelated effects. */
  readonly receiptCreatedAt?: number;
  actor: ChatActor;
  /** The connection it was queued under, once a new token has taken it over. */
  queuedBy?: ChatActor;
  sequence: number;
  payload: TelegramNativeMessage;
  payloadDigest: string;
  grantId: string | null;
  authorityVersion: string | null;
  sessionId: string | null;
  notice: TelegramNoticeGuard | null;
  state: "pending" | "sending" | "unknown" | "sent" | "cancelled";
  /** Explicit opt-in set at enqueue time for 10/30/60 min unconfirmed retries. */
  longPauses?: true;
  tries: number;
  nextAt: number;
  messageId: number | null;
  failure?: string | null;
  /** A later button check cannot rule out an earlier send. */
  unconfirmedFailure?: string;
  resolvedAt?: number | null;
  unrecoverable?: boolean;
  escalatedAt?: number | null;
  blockCapture?: TelegramGrantCapture;
}

export const isTerminalOutboxRow = (row: TelegramOutbound) =>
  row.state === "sent" ||
  row.state === "cancelled" ||
  (row.state === "unknown" && row.unrecoverable === true);
