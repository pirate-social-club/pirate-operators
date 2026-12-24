import type { ChatActor } from "./contracts.ts";
import type { TelegramPublicAudio } from "./study-contracts.ts";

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
