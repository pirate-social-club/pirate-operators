import { digest } from "../packages/protocol/index.ts";
import {
  actorKey,
  sameScope,
  telegramCheck,
  type BotScope,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import {
  TELEGRAM_MESSAGE_GONE,
  TelegramDeliveryError,
  isTerminalOutboxRow,
  type TelegramDelivery,
  type TelegramDeliveryPort,
  type TelegramNativeMessage,
  type TelegramNoticeGuard,
  type TelegramOutbound,
} from "../packages/telegram/messages.ts";
import { TelegramGrants } from "./telegram-grants.ts";
import { laterToken } from "./telegram-token-change.ts";
import type { TelegramStudySession } from "../packages/telegram/work.ts";
import { telegramNoticeLocal } from "./telegram-notifications.ts";
import type { TelegramManagedPublication } from "./telegram-managed-publication.ts";

export { isTerminalOutboxRow, type TelegramOutbound };

const MAX_RATE_LIMIT_TRIES = 8;
const MAX_RETRYABLE_TRIES = 3;
const MAX_RETRY_DELAY_MS = 3600_000;
const SEND_LEASE_MS = 30_000;
/** Telegram has no way to ask whether a message arrived. A reply that may be
 * lost is sent again after these pauses: seeing it twice is better than never. */
/** Base short pauses are the default for every unconfirmed message. */
const SHORT_UNCONFIRMED_PAUSES_MS = [5_000, 30_000, 120_000];
/** Extended pauses (10, 30, 60 min) apply only to messages that carry a
 * staleness guard rechecked before each try (notice, lesson session excluding
 * :checking, expiring document, or target-checked pin) or are on this short
 * allowlist of messages that keep their sense an hour later:
 * - *:unsent (song download fallback still true and actionable)
 * - lost-reply:* (post-token-rotation /resume prompt still valid)
 * - expired:* (recording expired and did not count; outlives lesson)
 * - unpin (idempotent cleanup of superseded home message). */
const LONG_UNCONFIRMED_PAUSES_MS = [
  ...SHORT_UNCONFIRMED_PAUSES_MS,
  600_000,
  1_800_000,
  3_600_000,
];
const usesLongUnconfirmedPauses = (row: TelegramOutbound) => {
  if (row.effectId.endsWith(":checking")) return false;
  if (
    row.notice !== null ||
    row.sessionId !== null ||
    row.payload.kind === "document" ||
    row.payload.kind === "pin"
  )
    return true;
  return (
    row.effectId.endsWith(":unsent") ||
    row.effectId.startsWith("lost-reply:") ||
    row.effectId.startsWith("expired:") ||
    row.payload.kind === "unpin"
  );
};
const unconfirmedPause = (row: TelegramOutbound) =>
  // A whole song is large, and slow to repeat.
  row.payload.kind === "song" && row.tries > 1
    ? undefined
    : (usesLongUnconfirmedPauses(row)
        ? LONG_UNCONFIRMED_PAUSES_MS
        : SHORT_UNCONFIRMED_PAUSES_MS)[Math.max(0, row.tries - 1)];

/** Members whose reply was due while the bot's token no longer worked. */
export const LOST_REPLY = "lost-reply:";

function deterministicJitterMs(
  actor: ChatActor,
  effectId: string,
  tries: number,
  baseDelayMs: number,
) {
  const maxJitter = Math.min(1000, Math.floor(baseDelayMs * 0.25));
  if (maxJitter <= 0) return 0;
  const hash = digest([actorKey(actor), effectId, tries]);
  return Number.parseInt(hash.slice(2, 6), 16) % (maxJitter + 1);
}

/** Retire the former native verdict copy while preserving delivery identity. */
export function scrubTelegramVerdict(row: TelegramOutbound): TelegramOutbound {
  if (
    !row.effectId.startsWith("outcome:") ||
    row.payload.kind !== "text" ||
    !row.payload.text.startsWith("Incorrect\nYou said:")
  )
    return row;
  return { ...row, payload: { ...row.payload, text: "Incorrect" } };
}

export class TelegramOutbox {
  readonly grants: TelegramGrants;
  readonly delivery: TelegramDeliveryPort;
  readonly publication?: TelegramManagedPublication;
  readonly noticeCheck?: (
    actor: ChatActor,
    guard: TelegramNoticeGuard,
  ) => Promise<void>;
  constructor(
    grants: TelegramGrants,
    delivery: TelegramDeliveryPort,
    noticeCheck?: (
      actor: ChatActor,
      guard: TelegramNoticeGuard,
    ) => Promise<void>,
    publication?: TelegramManagedPublication,
  ) {
    this.grants = grants;
    this.delivery = delivery;
    this.noticeCheck = noticeCheck;
    this.publication = publication;
  }
  enqueue(
    actor: ChatActor,
    effectId: string,
    payload: TelegramNativeMessage,
    guard?: {
      grantId?: string;
      authorityVersion?: string;
      sessionId?: string;
      notice?: TelegramNoticeGuard;
    },
    receiptCreatedAt?: number,
  ) {
    if (payload.kind === "document" && payload.lessonId) {
      telegramCheck(
        !guard?.sessionId || guard.sessionId === payload.lessonId,
        "telegram_history_lesson_mismatch",
      );
      guard = { ...guard, sessionId: payload.lessonId };
    }
    if (payload.kind === "document" && payload.expiresAt <= this.grants.now())
      payload = { kind: "text", text: "Private history expired." };
    return this.grants.store.transaction(() => {
      const id = digest([actorKey(actor), effectId]),
        indexKey = `outbox-effect:${id}`;
      const oldKey = this.grants.store.get<string>(indexKey),
        previous = oldKey
          ? this.grants.store.get<TelegramOutbound>(oldKey)
          : undefined;
      // The same message queued before a token change is still the same.
      const generation =
        previous && laterToken(actor, previous.queuedBy ?? previous.actor)
          ? (previous.queuedBy ?? previous.actor).generation
          : actor.generation;
      const payloadDigest = digest({
        payload,
        guard: guard ?? null,
        actor: { ...actor, generation },
      });
      if (previous) {
        telegramCheck(
          previous.payloadDigest === payloadDigest,
          "telegram_delivery_conflict",
          409,
        );
        return previous;
      }
      const sequenceKey = `outbox-sequence:${actorKey(actor)}`,
        sequence = (this.grants.store.get<number>(sequenceKey) ?? 0) + 1;
      const key = `outbox:${actorKey(actor)}:${String(sequence).padStart(16, "0")}`;
      const row: TelegramOutbound = {
        effectId,
        ...(receiptCreatedAt === undefined ? {} : { receiptCreatedAt }),
        actor,
        sequence,
        payload,
        payloadDigest,
        grantId: guard?.grantId ?? null,
        authorityVersion: guard?.authorityVersion ?? null,
        sessionId: guard?.sessionId ?? null,
        notice: guard?.notice ?? null,
        state: "pending",
        tries: 0,
        nextAt: this.grants.now(),
        messageId: null,
      };
      this.grants.store.set(sequenceKey, sequence);
      this.grants.store.set(indexKey, key);
      this.grants.store.set(key, row);
      if (row.sessionId)
        this.grants.store.set(
          `lesson-delivery:${actorKey(actor)}:${row.sessionId}:${id}`,
          key,
        );
      this.grants.store.set(`outbox-ready:${actorKey(actor)}`, actor);
      return row;
    });
  }
  private async permitted(row: TelegramOutbound) {
    if (row.payload.kind === "start-required") this.grants.current(row.actor);
    else this.grants.binding(row.actor);
    if (row.notice) {
      telegramCheck(this.noticeCheck, "telegram_notice_guard_required", 503);
      await this.noticeCheck(row.actor, row.notice);
    }
    if (row.grantId) {
      const grant = await this.grants.assert(row.actor, row.grantId);
      telegramCheck(
        grant.authorityVersion === row.authorityVersion,
        "telegram_authority_changed",
        403,
      );
    }
    this.permittedLocal(row);
  }
  private permittedLocal(row: TelegramOutbound) {
    if (row.payload.kind === "start-required") this.grants.current(row.actor);
    else this.grants.binding(row.actor);
    if (row.notice) telegramNoticeLocal(this.grants, row.actor, row.notice);
    if (row.grantId) {
      const grant = this.grants.read(row.actor);
      telegramCheck(
        grant?.id === row.grantId && grant.revokedAt === null,
        "telegram_authority_changed",
        403,
      );
    }
    if (row.payload.kind === "document")
      telegramCheck(
        row.payload.expiresAt > this.grants.now(),
        "telegram_history_expired",
        410,
      );
    if (row.sessionId) {
      telegramCheck(
        this.grants.store.get<string>(
          `active-session:${actorKey(row.actor)}`,
        ) === row.sessionId,
        "telegram_lesson_changed",
        409,
      );
      if (
        (row.payload.kind === "text" || row.payload.kind === "voice") &&
        row.payload.promptKey
      ) {
        const session = this.grants.store.get<TelegramStudySession>(
          `session:${actorKey(row.actor)}:${row.sessionId}`,
        );
        telegramCheck(
          session?.view.prompt?.key === row.payload.promptKey,
          "telegram_prompt_changed",
          409,
        );
      }
    }
  }
  /** Cancel and retire stale-scope outbox rows without invoking delivery or
   * recovery for retired bots or generations. Returns the first current-scope
   * actor remaining on this shared queue, or null once retired. */
  retireStaleScope(
    actor: ChatActor,
    scope: BotScope,
    limit = 20,
  ): ChatActor | null {
    telegramCheck(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 50,
      "telegram_drain_limit_invalid",
    );
    const readyKey = `outbox-ready:${actorKey(actor)}`;
    const headKey = `outbox-head:${actorKey(actor)}`;
    return this.grants.store.transaction(() => {
      let currentActor: ChatActor | null = null;
      for (let i = 0; i < limit; i++) {
        const head = this.grants.store.get<number>(headKey) ?? 1;
        const key = `outbox:${actorKey(actor)}:${String(head).padStart(16, "0")}`;
        const stored = this.grants.store.get<TelegramOutbound>(key);
        if (!stored) {
          this.grants.store.delete(readyKey);
          return null;
        }
        if (isTerminalOutboxRow(stored)) {
          this.grants.store.set(headKey, head + 1);
          continue;
        }
        if (sameScope(stored.actor, scope)) {
          this.grants.store.set(readyKey, stored.actor);
          currentActor = stored.actor;
          break;
        }
        this.grants.store.set(key, { ...stored, state: "cancelled" });
        if (laterToken(scope, stored.actor)) this.noteLostReply(stored);
        this.grants.store.set(headKey, head + 1);
      }
      if (!currentActor) {
        const nextHead = this.grants.store.get<number>(headKey) ?? 1;
        const nextKey = `outbox:${actorKey(actor)}:${String(nextHead).padStart(16, "0")}`;
        if (!this.grants.store.get<TelegramOutbound>(nextKey)) {
          this.grants.store.delete(readyKey);
        }
      }
      return currentActor;
    });
  }
  private advanceHead(actor: ChatActor, headKey: string, nextHead: number) {
    this.grants.store.set(headKey, nextHead);
    const nextKey = `outbox:${actorKey(actor)}:${String(nextHead).padStart(16, "0")}`;
    if (!this.grants.store.get<TelegramOutbound>(nextKey)) {
      this.grants.store.delete(`outbox-ready:${actorKey(actor)}`);
    }
  }
  /** A song is the whole answer to /download, so its loss is said. Call before
   * the head advances, in the same transaction. */
  private tellSongUnsent(row: TelegramOutbound) {
    if (row.payload.kind !== "song") return;
    this.enqueue(row.actor, `${row.effectId}:unsent`, {
      kind: "text",
      text: "The song may not have arrived. Send /download to try again, or play it on the website.",
    }, undefined, row.receiptCreatedAt);
  }
  /** The token no longer works, so nothing can be said now. */
  private noteLostReply(row: TelegramOutbound) {
    if (row.payload.kind !== "pin" && row.payload.kind !== "unpin")
      this.grants.store.set(LOST_REPLY + actorKey(row.actor), row.actor);
  }
  private tellLostReply(actor: ChatActor) {
    this.grants.store.delete(LOST_REPLY + actorKey(actor));
    this.enqueue(actor, `lost-reply:${actor.generation}`, {
      kind: "text",
      text: "Send /resume to go on.",
    });
  }
  /** Once the bot has a new token, tells each of these members how to go on. */
  tellLostReplies(scope: BotScope) {
    return this.grants.store.transaction(() =>
      this.grants.store
        .entries<ChatActor>(LOST_REPLY)
        .filter(({ value }) => laterToken(scope, value))
        .map(({ value }) => {
          const actor = { ...value, generation: scope.generation };
          this.tellLostReply(actor);
          return actor;
        }),
    );
  }
  private cancelDependentPin(
    actor: ChatActor,
    targetEffect: string,
    candidateSequence: number,
    now: number,
  ) {
    const pinKey = `outbox:${actorKey(actor)}:${String(candidateSequence).padStart(16, "0")}`;
    const pinRow = this.grants.store.get<TelegramOutbound>(pinKey);
    if (
      pinRow &&
      pinRow.state === "pending" &&
      pinRow.payload.kind === "pin" &&
      pinRow.payload.targetEffect === targetEffect
    ) {
      this.grants.store.set(pinKey, {
        ...pinRow,
        state: "cancelled",
        failure: "telegram_pin_target_unavailable",
        resolvedAt: now,
      });
      return true;
    }
    return false;
  }
  /** The list to edit is gone, so the same row sends it as a new one. Once: it
   * is no longer an edit. Call in a transaction. */
  private sendInstead(key: string, now: number) {
    const current = this.grants.store.get<TelegramOutbound>(key)!;
    if (current.payload.kind !== "text" || !current.payload.editMessageId)
      return false;
    const { editMessageId: _gone, ...payload } = current.payload;
    this.grants.store.set(key, {
      ...current,
      payload,
      state: "pending",
      tries: 0,
      nextAt: now,
    });
    if (payload.home)
      this.enqueue(
        current.actor,
        `${current.effectId}:pin`,
        { kind: "pin", targetEffect: current.effectId },
        current.grantId
          ? {
              grantId: current.grantId,
              authorityVersion: current.authorityVersion!,
            }
          : undefined,
        current.receiptCreatedAt,
      );
    return true;
  }
  private escalateUnconfirmed(
    key: string,
    row: TelegramOutbound,
    failure: string,
    headKey: string,
    head: number,
    reason: "send" | "expired" | "refused" = "send",
  ) {
    const requireLeaseExpired = reason === "expired";
    const now = this.grants.now();
    this.grants.store.transaction(() => {
      const current = this.grants.store.get<TelegramOutbound>(key);
      if (
        !current ||
        (current.state !== "sending" && current.state !== "unknown") ||
        isTerminalOutboxRow(current) ||
        (requireLeaseExpired && current.nextAt > now)
      )
        return;
      // Content removed while it was being sent is not sent again.
      const pause =
        reason !== "refused" && digest(current.payload) === digest(row.payload)
          ? unconfirmedPause(current)
          : undefined;
      if (pause !== undefined) {
        this.grants.store.set(key, {
          ...current,
          state: "pending",
          failure,
          ...(row.payload.kind === "text" && row.payload.buttons &&
            { unconfirmedFailure: failure }),
          // An expired lease has already waited.
          nextAt: requireLeaseExpired ? now : now + pause,
        });
        return;
      }
      this.grants.store.set(key, {
        ...current,
        state: "unknown",
        unrecoverable: true,
        failure,
        escalatedAt: now,
        resolvedAt: now,
      });
      this.grants.store.set(
        `outbox-escalated:${actorKey(row.actor)}:${String(row.sequence).padStart(16, "0")}`,
        {
          kind: "unconfirmed_delivery",
          effectId: row.effectId,
          actorHash: actorKey(row.actor),
          sequence: row.sequence,
          tries: current.tries,
          failure,
          escalatedAt: now,
        },
      );
      this.tellSongUnsent(row);
      const pinCancelled = this.cancelDependentPin(
        row.actor,
        row.effectId,
        head + 1,
        now,
      );
      this.advanceHead(row.actor, headKey, head + (pinCancelled ? 2 : 1));
    });
  }
  async drain(actor: ChatActor, limit = 20, scope?: BotScope) {
    telegramCheck(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 50,
      "telegram_drain_limit_invalid",
    );
    let sent = 0;
    for (let i = 0; i < limit; i++) {
      const headKey = `outbox-head:${actorKey(actor)}`,
        head = this.grants.store.get<number>(headKey) ?? 1;
      const key = `outbox:${actorKey(actor)}:${String(head).padStart(16, "0")}`,
        stored = this.grants.store.get<TelegramOutbound>(key);
      if (!stored) {
        this.grants.store.delete(`outbox-ready:${actorKey(actor)}`);
        break;
      }
      const value = scrubTelegramVerdict(stored);
      if (value !== stored) this.grants.store.set(key, value);
      if (isTerminalOutboxRow(value)) {
        this.grants.store.set(headKey, head + 1);
        continue;
      }
      if (scope && laterToken(value.actor, scope)) break;
      if (scope && !sameScope(value.actor, scope)) {
        this.grants.store.set(key, { ...value, state: "cancelled" });
        if (laterToken(scope, value.actor)) this.noteLostReply(value);
        this.grants.store.set(headKey, head + 1);
        continue;
      }
      const item = { key, value };
      if (value.nextAt > this.grants.now()) break;
      let row = item.value;
      try {
        await this.permitted(row);
      } catch (error) {
        const status =
          error && typeof error === "object" && "status" in error
            ? Number(error.status)
            : 503;
        if ([403, 409, 410].includes(status)) {
          const current = this.grants.store.get<TelegramOutbound>(item.key)!;
          this.grants.store.set(item.key, { ...current, state: "cancelled" });
          continue;
        }
        break;
      }
      if (row.state === "sending" || row.state === "unknown") {
        if (!this.delivery.recover) {
          this.escalateUnconfirmed(
            item.key,
            row,
            row.failure ?? "telegram_delivery_uncertain",
            headKey,
            head,
            "expired",
          );
          continue;
        }
        const receipt = await this.delivery
          .recover(row.effectId)
          .catch(() => null);
        if (!receipt) {
          const current = this.grants.store.get<TelegramOutbound>(item.key)!;
          if (current.state === "sending" || current.state === "unknown")
            this.grants.store.set(item.key, { ...current, state: "unknown" });
          break;
        }
        this.finish(item.key, row, receipt);
        sent++;
        continue;
      }
      if (row.payload.kind === "pin") {
        const targetDelivered = this.grants.store.get<number>(
          `delivered:${actorKey(actor)}:${row.payload.targetEffect}`,
        );
        if (!targetDelivered) {
          const targetId = digest([actorKey(actor), row.payload.targetEffect]);
          const targetKey = this.grants.store.get<string>(
            `outbox-effect:${targetId}`,
          );
          const targetRow = targetKey
            ? this.grants.store.get<TelegramOutbound>(targetKey)
            : undefined;
          if (!targetRow || isTerminalOutboxRow(targetRow)) {
            const now = this.grants.now();
            this.grants.store.transaction(() => {
              const current = this.grants.store.get<TelegramOutbound>(item.key)!;
              this.grants.store.set(item.key, {
                ...current,
                state: "cancelled",
                failure: "telegram_pin_target_unavailable",
                resolvedAt: now,
              });
              this.advanceHead(actor, headKey, head + 1);
            });
            continue;
          }
          break;
        }
      }
      // A wake must exist before the call can return a blocking observation.
      if (this.publication) await this.publication.arm();
      else
        telegramCheck(
          !this.grants.store.get(
            `bot-publication-managed:${actor.communityId}`,
          ),
          "telegram_managed_publication_required",
          503,
        );
      const claimed = this.grants.store.transaction(() => {
        const current = this.grants.store.get<TelegramOutbound>(item.key)!;
        if (current.state !== "pending") return false;
        this.permittedLocal(current);
        row = {
          ...current,
          state: "sending",
          tries: current.tries + 1,
          nextAt: this.grants.now() + SEND_LEASE_MS,
          blockCapture: this.grants.publicationCapture(current.actor),
        };
        this.grants.store.set(item.key, row);
        return true;
      });
      if (!claimed) break;
      try {
        const target =
          row.payload.kind === "pin"
            ? this.grants.store.get<number>(
                `delivered:${actorKey(actor)}:${row.payload.targetEffect}`,
              )
            : undefined;
        if (row.payload.kind === "pin")
          telegramCheck(target, "telegram_pin_target_pending", 409);
        this.finish(
          item.key,
          row,
          await this.delivery.send(
            row.actor,
            row.payload,
            target,
            row.effectId,
          ),
        );
        sent++;
      } catch (error) {
        const deliveryError =
          error instanceof TelegramDeliveryError ? error : null;
        const disposition = deliveryError ? deliveryError.disposition : "unknown";
        const failure = deliveryError
          ? deliveryError.message
          : "telegram_delivery_uncertain";
        const now = this.grants.now();
        if (disposition === "unknown" && !this.delivery.recover) {
          this.escalateUnconfirmed(item.key, row, failure, headKey, head);
          break;
        }
        // Stop retrying a denied button without erasing a lost response.
        if (
          row.unconfirmedFailure &&
          (failure === "telegram_button_origin_invalid" ||
            (failure === "telegram_song_site_unavailable" && row.tries >= MAX_RETRYABLE_TRIES))
        ) {
          this.escalateUnconfirmed(item.key, row, row.unconfirmedFailure, headKey, head, "refused");
          continue;
        }
        if (disposition === "permanent") {
          this.grants.store.transaction(() => {
            if (failure === TELEGRAM_MESSAGE_GONE && this.sendInstead(item.key, now))
              return;
            const current = this.grants.store.get<TelegramOutbound>(item.key)!;
            this.grants.store.set(item.key, {
              ...current,
              state: "cancelled",
              failure,
              resolvedAt: now,
            });
            if (
              failure === "telegram_generation_inactive" ||
              failure === "telegram_not_connected"
            )
              this.noteLostReply(row);
            else this.tellSongUnsent(row);
            const pinCancelled = this.cancelDependentPin(
              row.actor,
              row.effectId,
              head + 1,
              now,
            );
            this.advanceHead(actor, headKey, head + (pinCancelled ? 2 : 1));
          });
          continue;
        }
        if (disposition === "auth_fault") {
          this.grants.store.transaction(() => {
            const current = this.grants.store.get<TelegramOutbound>(item.key)!;
            this.grants.store.set(item.key, {
              ...current,
              state: "cancelled",
              failure,
              resolvedAt: now,
            });
            this.grants.store.set(
              `bot-auth-fault:${row.actor.communityId}:${row.actor.botId}:${row.actor.generation}`,
              {
                communityId: row.actor.communityId,
                botId: row.actor.botId,
                generation: row.actor.generation,
                effectId: row.effectId,
                actorHash: actorKey(row.actor),
                code: failure,
                detectedAt: now,
              },
            );
            this.grants.store.set(
              `outbox-escalated:${actorKey(row.actor)}:${String(row.sequence).padStart(16, "0")}`,
              {
                kind: "auth_fault",
                effectId: row.effectId,
                actorHash: actorKey(row.actor),
                sequence: row.sequence,
                tries: current.tries,
                failure,
                escalatedAt: now,
              },
            );
            this.noteLostReply(row);
            const pinCancelled = this.cancelDependentPin(
              row.actor,
              row.effectId,
              head + 1,
              now,
            );
            this.advanceHead(actor, headKey, head + (pinCancelled ? 2 : 1));
          });
          break;
        }
        this.grants.store.transaction(() => {
          if (deliveryError?.blocked) {
            if (this.publication && row.blockCapture)
              this.publication.block(row.actor, row.effectId, row.blockCapture);
            else this.grants.block(row.actor);
          }
          const current = this.grants.store.get<TelegramOutbound>(item.key)!;
          if (disposition === "blocked") {
            this.grants.store.set(item.key, {
              ...current,
              state: "cancelled",
              failure,
              resolvedAt: now,
            });
            return;
          }
          if (disposition === "rate_limited") {
            const retryAfterMs = Math.max(
              1000,
              Math.min(MAX_RETRY_DELAY_MS, deliveryError?.retryAfterMs ?? 1000),
            );
            const expBackoffMs = Math.min(
              60_000,
              1000 * 2 ** Math.min(Math.max(0, row.tries - 1), 6),
            );
            const baseDelayMs = Math.max(retryAfterMs, expBackoffMs);
            const jitterMs = deterministicJitterMs(
              row.actor,
              row.effectId,
              row.tries,
              baseDelayMs,
            );
            const delayMs = Math.min(MAX_RETRY_DELAY_MS, baseDelayMs + jitterMs);
            if (row.tries < MAX_RATE_LIMIT_TRIES) {
              this.grants.store.set(item.key, {
                ...current,
                state: "pending",
                failure,
                nextAt: now + delayMs,
              });
            } else {
              this.grants.store.set(item.key, {
                ...current,
                state: "cancelled",
                failure,
                resolvedAt: now,
              });
              this.tellSongUnsent(row);
              const pinCancelled = this.cancelDependentPin(
                row.actor,
                row.effectId,
                head + 1,
                now,
              );
              this.advanceHead(actor, headKey, head + (pinCancelled ? 2 : 1));
            }
            return;
          }
          if (disposition === "retryable") {
            const baseDelayMs = Math.min(
              MAX_RETRY_DELAY_MS,
              Math.max(
                deliveryError?.retryAfterMs ?? 1000,
                1000 * 2 ** Math.min(Math.max(0, row.tries - 1), 4),
              ),
            );
            if (row.tries < MAX_RETRYABLE_TRIES) {
              this.grants.store.set(item.key, {
                ...current,
                state: "pending",
                failure,
                nextAt: now + baseDelayMs,
              });
            } else {
              this.grants.store.set(item.key, {
                ...current,
                state: "cancelled",
                failure,
                resolvedAt: now,
              });
              this.tellSongUnsent(row);
              const pinCancelled = this.cancelDependentPin(
                row.actor,
                row.effectId,
                head + 1,
                now,
              );
              this.advanceHead(actor, headKey, head + (pinCancelled ? 2 : 1));
            }
            return;
          }
          this.grants.store.set(item.key, {
            ...current,
            state: "unknown",
            failure,
            nextAt:
              now +
              (deliveryError
                ? Math.min(MAX_RETRY_DELAY_MS, deliveryError.retryAfterMs)
                : 1000),
          });
        });
        break;
      }
    }
    return sent;
  }
  private finish(
    key: string,
    row: TelegramOutbound,
    receipt: TelegramDelivery,
  ) {
    telegramCheck(
      Number.isSafeInteger(receipt.messageId) && receipt.messageId > 0,
      "telegram_delivery_receipt_invalid",
      503,
    );
    this.grants.store.transaction(() => {
      // Retention can scrub a payload while a delivery is in flight. Never
      // restore a stale captured private body when its receipt returns.
      const current = this.grants.store.get<TelegramOutbound>(key)!;
      const lost = this.grants.store.get<ChatActor>(LOST_REPLY + actorKey(row.actor));
      // The same token works again.
      if (lost && sameScope(lost, row.actor)) this.tellLostReply(row.actor);
      this.grants.store.set(key, {
        ...current,
        state: "sent",
        messageId: receipt.messageId,
        failure: null,
        unconfirmedFailure: undefined,
        unrecoverable: false,
        escalatedAt: null,
      });
      this.grants.store.delete(
        `outbox-escalated:${actorKey(row.actor)}:${String(row.sequence).padStart(16, "0")}`,
      );
      this.grants.store.set(
        `delivered:${actorKey(row.actor)}:${row.effectId}`,
        receipt.messageId,
      );
      // An edit may arrive after a newer list, and does not take its place.
      if (
        row.payload.kind === "text" &&
        row.payload.home &&
        !row.payload.editMessageId
      ) {
        const homeKey = `home-message:${actorKey(row.actor)}`,
          old = this.grants.store.get<number>(homeKey);
        this.grants.store.set(homeKey, receipt.messageId);
        if (old && old !== receipt.messageId)
          this.enqueue(row.actor, `${row.effectId}:unpin`, {
            kind: "unpin",
            messageId: old,
          }, undefined, row.receiptCreatedAt);
      }
      if (row.payload.kind === "text")
        for (const button of row.payload.buttons?.flat() ?? [])
          if (button.data)
            this.grants.store.set(
              `button-message:${actorKey(row.actor)}:${button.data}`,
              receipt.messageId,
            );
      if (row.payload.kind === "text")
        this.grants.store.set(
          `button-current:${actorKey(row.actor)}:${receipt.messageId}`,
          row.payload.buttons
            ?.flat()
            .flatMap((button) => (button.data ? [button.data] : [])) ?? [],
        );
      if (
        (row.payload.kind === "text" || row.payload.kind === "voice") &&
        row.payload.promptKey
      )
        this.grants.store.set(
          `prompt-delivery:${actorKey(row.actor)}:${receipt.messageId}`,
          row.payload.promptKey,
        );
      const headKey = `outbox-head:${actorKey(row.actor)}`;
      if ((this.grants.store.get<number>(headKey) ?? 1) === row.sequence)
        this.advanceHead(row.actor, headKey, row.sequence + 1);
    });
  }
}
