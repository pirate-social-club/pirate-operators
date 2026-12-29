import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";
import { digest } from "../packages/protocol/index.ts";
import { StudyError } from "../packages/study/contracts.ts";
import {
  TELEGRAM_OPEN_MS,
  TelegramError,
  actorKey,
  sameScope,
  telegramCheck,
  validateScope,
  type BotScope,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import {
  parseTelegramUpdate,
  type TelegramUpdate,
  type UpdateReceipt,
} from "../packages/telegram/updates.ts";
import {
  equalSecret,
  privateHeaders,
  readJson,
} from "../packages/telegram/security.ts";
import type { TelegramNativeMessage } from "../packages/telegram/messages.ts";
import type {
  TelegramStudySession,
  TelegramStudyWork,
} from "../packages/telegram/work.ts";
import type { TelegramBotViews } from "./telegram-bot-view.ts";
import {
  isTerminalOutboxRow,
  type TelegramOutbound,
  type TelegramOutbox,
} from "./telegram-outbox.ts";
import { laterToken } from "./telegram-token-change.ts";
import { claimTelegramControl, TelegramReceiptPending } from "./telegram-study.ts";
import { telegramScanDue } from "./telegram-store.ts";

export const MAX_UPDATE_TRIES = 5;
export const UNSUPPORTED_REPLY_WINDOW_MS = 3_600_000;
export const UNSUPPORTED_REPLY_LIMIT = 10;

const CHECKING_ANSWER = "Checking your answer. Your progress is saved.";

const UNUSABLE_SONG_STUDY_ERRORS = new Set([
  "insufficient_study_lines",
  "invalid_study_lines",
  "study_reference_mismatch",
  "study_manifest_mismatch",
  "invalid_study_song",
  "invalid_line_version",
  "unsupported_line_length",
  "invalid_study_language",
  "invalid_manifest_digest",
]);

const IGNORED_UPDATE_ERRORS = new Set([
  "telegram_update_unsupported",
  "telegram_private_chat_required",
  "telegram_forwarded_message_refused",
  "telegram_command_unsupported",
  "telegram_callback_wrong_bot",
  "telegram_voice_wrong_bot",
  "telegram_callback_invalid",
  "telegram_voice_invalid",
]);

function isWellFormedTelegramEnvelope(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const updateId = (value as Record<string, unknown>).update_id;
  return (
    typeof updateId === "number" &&
    Number.isSafeInteger(updateId) &&
    updateId >= 0
  );
}

function updateFailureCode(error: unknown): string {
  if (error instanceof TelegramError) return error.code;
  if (
    error instanceof Error &&
    /^[a-z][a-z0-9_]{1,80}$/.test(error.message)
  ) {
    return error.message;
  }
  return "telegram_unavailable";
}

function scrubTerminalUpdate(update: TelegramUpdate): TelegramUpdate {
  return update.kind === "voice"
    ? {
        id: update.id,
        actor: update.actor,
        messageId: update.messageId,
        kind: "command",
        command: "help",
      }
    : update;
}

export type { UpdateReceipt };

/** Ordinary native fallback; optional widget rendering is supplied through
 * TelegramPresentationPort after the UI lane's review. */
export class TelegramBot {
  readonly views: TelegramBotViews;
  readonly outbox: TelegramOutbox;
  readonly scope: BotScope;
  readonly webhookSecret: string;
  constructor(options: {
    views: TelegramBotViews;
    outbox: TelegramOutbox;
    scope: BotScope;
    webhookSecret: string;
  }) {
    this.views = options.views;
    this.outbox = options.outbox;
    this.scope = validateScope(options.scope);
    this.webhookSecret = options.webhookSecret;
    telegramCheck(
      /^[A-Za-z0-9_-]{32,256}$/.test(options.webhookSecret),
      "telegram_webhook_secret_required",
    );
  }
  async webhook(request: Request): Promise<Response> {
    try {
      telegramCheck(request.method === "POST", "method_not_allowed", 405);
      telegramCheck(
        await equalSecret(
          request.headers.get("x-telegram-bot-api-secret-token") ?? "",
          this.webhookSecret,
        ),
        "telegram_webhook_unauthorized",
        403,
      );
      this.views.linking.grants.current(this.scope);
      const body = await readJson(request);
      let update: TelegramUpdate;
      try {
        update = parseTelegramUpdate(body, this.scope);
      } catch (error) {
        if (
          !(error instanceof TelegramError) ||
          (!IGNORED_UPDATE_ERRORS.has(error.code) &&
            !(
              error.code === "telegram_identity_invalid" &&
              isWellFormedTelegramEnvelope(body)
            ) &&
            this.views.linkingAvailable)
        )
          throw error;
        return Response.json(
          { ok: true, ignored: error.code },
          { headers: privateHeaders() },
        );
      }
      telegramCheck(
        sameScope(update.actor, this.scope),
        "telegram_wrong_bot",
        403,
      );
      this.views.linking.grants.current(this.scope);
      const key = `update:${this.scope.communityId}:${this.scope.botId}:${update.id}`,
        { generation: _generation, ...actorIdentity } = update.actor,
        fingerprint = digest({ ...update, actor: actorIdentity }),
        grants = this.views.linking.grants;
      let ignored: string | null = null;
      grants.store.transaction(() => {
        const previous = grants.store.get<UpdateReceipt>(key);
        if (previous) {
          telegramCheck(
            previous.fingerprint === fingerprint,
            "telegram_update_conflict",
            409,
          );
          return;
        }
        const now = grants.now();
        if (update.kind === "unsupported_private") {
          const limitKey = `unsupported-reply:${actorKey(update.actor)}`;
          const bucket =
            grants.store.get<{ start: number; count: number }>(limitKey);
          const active =
            bucket !== undefined &&
            now >= bucket.start &&
            now - bucket.start < UNSUPPORTED_REPLY_WINDOW_MS;
          const count = active ? bucket.count : 0;
          if (count >= UNSUPPORTED_REPLY_LIMIT) {
            ignored = "telegram_reply_rate_limited";
            return;
          }
          grants.store.set(limitKey, {
            start: active ? bucket.start : now,
            count: count + 1,
          });
        }
        const record: UpdateReceipt = {
          update,
          fingerprint,
          state: "queued",
          retryAt: now,
          createdAt: now,
          tries: 0,
          failure: null,
          failedAt: null,
        };
        grants.store.set(key, record);
        grants.store.set(`update-ready:${key}`, key);
      });
      if (ignored) {
        return Response.json(
          { ok: true, ignored },
          { headers: privateHeaders() },
        );
      }
      return Response.json(
        update.kind === "callback"
          ? { method: "answerCallbackQuery", callback_query_id: update.queryId }
          : { ok: true },
        { headers: privateHeaders() },
      );
    } catch (error) {
      return Response.json(
        {
          // A failed journal write must be retried by either transport.
          error: error instanceof TelegramError ? error.code : "telegram_unavailable",
        },
        {
          status: error instanceof TelegramError ? error.status : 503,
          headers: privateHeaders(),
        },
      );
    }
  }
  private async commands(
    update: TelegramUpdate,
    receiptKey: string,
    createdAt: number,
  ): Promise<TelegramNativeMessage[]> {
    const actor = update.actor,
      grants = this.views.linking.grants,
      study = this.views.study,
      linking = this.views.linkingAvailable;
    // Without account linking no notice is ever sent and no reward is known.
    const help = (): TelegramNativeMessage[] => [
      {
        kind: "text",
        text: linking
          ? "Use /songs to practise, /download to save the current song, or /settings for notifications."
          : "Use /songs to practise, /stop to end a lesson, or /download to save the current song.",
      },
    ];
    if (update.kind === "command" && update.command === "start")
      grants.start(actor);
    grants.binding(actor);
    if (update.kind === "invalid_voice")
      return [
        {
          kind: "text",
          text: this.views.linkingAvailable
            ? "Reply to the lesson line with a voice message between 1 and 60 seconds."
            : "To practice, reply to the lesson line with a voice message between 1 and 60 seconds.",
        },
      ];
    if (update.kind === "unsupported_private") {
      const activeId = grants.store.get<string>(
        `active-session:${actorKey(actor)}`,
      );
      const session = activeId
        ? grants.store.get<TelegramStudySession>(
            `session:${actorKey(actor)}:${activeId}`,
          )
        : undefined;
      const lessonOpen =
        session?.view.status === "active" &&
        session.view.prompt !== null &&
        !grants.store.get(`linked-history-expired:${actorKey(actor)}:${activeId}`) &&
        (session.mode !== "trial" ||
          grants.now() < session.view.startedAt + TELEGRAM_OPEN_MS);
      if (lessonOpen && (await this.views.catalog.withdrawn?.(session!.view.prompt!.line.postId)))
        await study.resume(actor);
      return lessonOpen
        ? [
            {
              kind: "text",
              text: "Reply to the lesson line with a voice message to answer.",
            },
          ]
        : help();
    }
    if (update.kind === "voice") {
      const job = await study.accept(
        actor,
        update.voice,
        update.replyMessageId,
        update.id,
        createdAt,
      );
      grants.store.set(`job-ready:${job.id}`, job.id);
      return [];
    }
    if (update.kind === "callback") {
      const applied =
        grants.store.get<UpdateReceipt>(receiptKey)?.preferenceApplied;
      const action = applied
        ? { kind: "preferences" as const, ...applied }
        : this.views.action(actor, update.token, update.messageId);
      if (action.kind === "songs")
        return [
          await this.views.home(
            actor,
            action.page,
            action.older,
            update.messageId,
          ),
        ];
      if (action.kind === "preferences") {
        if (!linking) return help();
        if (action.key !== "reminders") await grants.assert(actor);
        grants.store.transaction(() => {
          const receipt = grants.store.get<UpdateReceipt>(receiptKey)!;
          if (
            receipt.preferenceApplied ||
            receipt.state === "complete" ||
            receipt.state === "failed"
          )
            return;
          telegramCheck(
            grants.store.get<number>(`control:${actorKey(actor)}`) ===
              update.id,
            "telegram_control_stale",
            409,
          );
          const prefs = grants.preferences(actor),
            value = action.value ?? !prefs[action.key];
          grants.setPreferences(actor, { ...prefs, [action.key]: value });
          grants.store.set(receiptKey, {
            ...receipt,
            preferenceApplied: { key: action.key, value },
          });
        });
        return [this.views.settings(actor)];
      }
      if (action.kind === "resume")
        return this.views.resumed(await study.resume(actor, update.id));
      const request = String(update.id),
        view = await study.start(actor, action.key, request, update.id),
        replaced =
          view.mode === "trial"
            ? study.options.trial.replaced(actor, request)
            : null;
      return [
        ...(replaced ? [this.views.replaced(replaced)] : []),
        ...(await this.views.resumed(view)),
      ];
    }
    const command = update.kind === "command" ? update.command : "help";
    switch (command) {
      case "start":
      case "songs":
        return [await this.views.home(actor)];
      case "resume":
        return this.views.resumed(await study.resume(actor, update.id));
      case "download": {
        const { song } = await this.views.selected(actor);
        return [{ kind: "song", audio: song.publicAudio, title: song.title }];
      }
      case "rewards":
        if (!linking) return help();
        return [await this.views.rewards(actor)];
      case "connect":
        if (!this.views.linkingAvailable)
          return [
            {
              kind: "text",
              text: "Account linking is unavailable in this trial.",
            },
          ];
        return [
          {
            kind: "text",
            text:
              grants.read(actor)?.revokedAt === null
                ? "Your account is connected."
                : "Connect your account for future lessons.",
            buttons: [[await this.views.accountButton(actor)]],
          },
        ];
      case "settings":
        if (!linking) return help();
        return [this.views.settings(actor)];
      case "history":
        return [await this.views.history(actor)];
      case "website": {
        const { song } = await this.views.selected(actor);
        return [
          {
            kind: "text",
            text: "Continue on website",
            buttons: [
              [
                {
                  text: "Open song",
                  url: await this.views.songLink(actor, song.song),
                },
              ],
            ],
          },
        ];
      }
      case "stop": {
        const ended = study.stop(actor, update.id, createdAt);
        grants.setPreferences(actor, {
          reminders: false,
          rewards: false,
          dance: false,
        });
        return [
          {
            kind: "text",
            text: ended
              ? `Your lesson has ended.${ended.answerWaiting ? " Your last answer will not be graded." : ""} Use /songs to start another.${linking ? " Notifications are paused too. Change them in /settings." : ""}`
              : linking
                ? "Notifications paused. Change them in /settings."
                : "You have no open lesson. Use /songs to start one.",
          },
        ];
      }
      default:
        return help();
    }
  }
  async processUpdate(key: string) {
    const grants = this.views.linking.grants;
    const receipt = grants.store.get<UpdateReceipt>(key);
    if (!receipt || receipt.state === "complete" || receipt.state === "failed") {
      grants.store.delete(`update-ready:${key}`);
      return;
    }
    if (receipt.retryAt > grants.now()) return;
    // The bot has a new token since this object started. Its successor answers.
    if (laterToken(receipt.update.actor, this.scope)) return;
    const update = receipt.update,
      control =
        update.kind === "callback" ||
        (update.kind === "command" &&
          ["start", "songs", "resume"].includes(update.command));
    let scopeCurrent = sameScope(update.actor, this.scope);
    if (scopeCurrent) {
      try {
        grants.current(this.scope);
      } catch {
        scopeCurrent = false;
      }
    }
    if (!scopeCurrent) {
      grants.store.transaction(() => {
        const current = grants.store.get<UpdateReceipt>(key);
        if (
          current &&
          current.state !== "complete" &&
          current.state !== "failed"
        ) {
          grants.store.set(key, {
            ...current,
            state: "complete",
            update: scrubTerminalUpdate(current.update),
          });
        }
        grants.store.delete(`update-ready:${key}`);
      });
      return;
    }
    const claimed = grants.store.transaction(() => {
      const current = grants.store.get<UpdateReceipt>(key)!;
      if (
        current.state === "complete" ||
        current.state === "failed" ||
        current.retryAt > grants.now()
      )
        return false;
      if (control && !claimTelegramControl(grants, update.actor, update.id, current.createdAt)) {
        grants.store.set(key, {
          ...current,
          state: "complete",
          update: scrubTerminalUpdate(current.update),
        });
        grants.store.delete(`update-ready:${key}`);
        return false;
      }
      const nextTries = (current.tries ?? 0) + 1;
      if (nextTries > MAX_UPDATE_TRIES) {
        this.failUpdate(
          key,
          current,
          update,
          control,
          current.failure ?? "telegram_update_retries_exhausted",
        );
        return false;
      }
      grants.store.set(key, {
        ...current,
        state: "processing",
        tries: nextTries,
        retryAt: grants.now() + 30_000,
      });
      return true;
    });
    if (!claimed) return;
    let messages: TelegramNativeMessage[];
    let terminalFailure: string | undefined;
    let terminalFailureCause: string | undefined;
    try {
      // Continue only the saved attempt. A delayed song tap must never start
      // a new lesson or repeat a different command.
      messages = receipt.returnedAttemptId
        ? await this.views.resumed(
            await this.views.study.resume(update.actor, update.id, receipt.returnedAttemptId),
          )
        : await this.commands(update, key, receipt.createdAt);
    } catch (error) {
      const unusableSongCode =
        error instanceof StudyError && UNUSABLE_SONG_STUDY_ERRORS.has(error.code)
          ? error.code
          : undefined;
      const code =
        error instanceof TelegramError
          ? error.code
          : unusableSongCode
            ? "telegram_song_unusable"
            : "telegram_unavailable";
      if (code === "telegram_control_stale") messages = [];
      else if (error instanceof TelegramReceiptPending || code === "telegram_unavailable") {
        if (!(error instanceof TelegramError)) logUnnamedError("telegram update", error);
        const failure = updateFailureCode(error);
        grants.store.transaction(() => {
          const current = grants.store.get<UpdateReceipt>(key);
          if (
            !current ||
            current.state === "complete" ||
            current.state === "failed"
          )
            return;
          const tries = current.tries ?? 1;
          if (tries >= MAX_UPDATE_TRIES) {
            this.failUpdate(key, current, update, control, failure);
          } else if (error instanceof TelegramReceiptPending) {
            if (!current.returnedAttemptId && grants.store.get(`control:${actorKey(update.actor)}`) === update.id) {
              const sessionId = grants.store.get<string>(`active-session:${actorKey(update.actor)}`);
              this.outbox.enqueue(
                update.actor,
                `${key}:checking`,
                { kind: "text", text: CHECKING_ANSWER },
                sessionId ? { sessionId } : undefined,
                current.createdAt,
              );
            }
            grants.store.set(key, {
              ...current,
              returnedAttemptId: error.attemptId,
              retryAt: error.retryAt,
            });
          } else {
            grants.store.set(key, {
              ...current,
              failure,
            });
          }
        });
        if (error instanceof TelegramReceiptPending) return;
        throw error;
      } else if (code === "telegram_start_required")
        messages = [{ kind: "start-required" }];
      else if (code === "telegram_song_withdrawn")
        messages = await this.withdrawnReply(update.actor);
      else {
        if (code === "telegram_song_unusable") {
          terminalFailure = code;
          terminalFailureCause = unusableSongCode;
        }
        messages = [
          {
            kind: "text",
            text:
              code === "telegram_song_unusable"
                ? "This song is not ready for practice right now. Use /songs to pick another."
                : code === "telegram_history_expired"
                  ? "This lesson's private history has expired. Use /songs to start a new lesson."
                  : code === "telegram_authority_changed"
                    ? "Your learning permission changed. Use /resume for a new lesson."
                    : code === "telegram_reply_to_current_prompt"
                      ? "Reply to the current lesson line to continue."
                      : code === "telegram_trial_budget_exhausted"
                        ? "The daily speech practice limit is reached. Try again tomorrow."
                        : code === "telegram_choose_song" ||
                            code === "telegram_button_stale"
                        ? "Use /songs to continue."
                        : code === "telegram_answer_pending"
                          ? CHECKING_ANSWER
                          : code === "telegram_start_required"
                            ? "Send /start to reconnect this chat."
                            : "Learning is unavailable right now. Your progress is saved.",
          },
        ];
      }
    }
    let grantGuard: { grantId: string; authorityVersion: string } | undefined;
    const remembered = grants.read(update.actor);
    if (
      remembered?.revokedAt === null &&
      !messages.every((message) => message.kind === "start-required")
    ) {
      try {
        const fresh = await grants.assert(update.actor, remembered.id);
        grantGuard = {
          grantId: fresh.id,
          authorityVersion: fresh.authorityVersion,
        };
      } catch {
        messages = [
          {
            kind: "text",
            text: "Your account is unavailable. Open account settings to continue.",
          },
        ];
      }
    }
    grants.store.transaction(() => {
      const current = grants.store.get<UpdateReceipt>(key);
      if (
        !current ||
        current.state === "complete" ||
        current.state === "failed"
      )
        return;
      if (
        !control ||
        grants.store.get<number>(`control:${actorKey(update.actor)}`) ===
          update.id
      ) {
        const hasPrompt = messages.some(
          (message) =>
            (message.kind === "text" || message.kind === "voice") &&
            message.promptKey,
        );
        const guard = {
          ...grantGuard,
          ...(hasPrompt
            ? { sessionId: this.views.study.session(update.actor).view.id }
            : {}),
        };
        messages.forEach((message, index) => {
          const effect = `${key}:${index}`;
          const rowGuard =
            hasPrompt || message.kind === "document"
              ? { ...guard, longPauses: true }
              : guard;
          this.outbox.enqueue(update.actor, effect, message, rowGuard, current.createdAt);
          if (message.kind === "text" && message.home && !message.editMessageId)
            this.outbox.enqueue(
              update.actor,
              `${key}:pin`,
              { kind: "pin", targetEffect: effect },
              { ...guard, longPauses: true },
              current.createdAt,
            );
        });
      }
      // Keep only the normalized command/attachment facts required for replay;
      // arbitrary text and the original webhook body were never retained.
      grants.store.set(key, {
        ...current,
        state: "complete",
        update: scrubTerminalUpdate(current.update),
        ...(terminalFailure ? { failure: terminalFailure } : {}),
        ...(terminalFailureCause ? { failureCause: terminalFailureCause } : {}),
      });
      grants.store.delete(`update-ready:${key}`);
    });
  }
  private failUpdate(
    key: string,
    current: UpdateReceipt,
    update: TelegramUpdate,
    control: boolean,
    failure: string,
  ) {
    const grants = this.views.linking.grants;
    if (
      !control ||
      grants.store.get<number>(`control:${actorKey(update.actor)}`) ===
        update.id
    ) {
      this.outbox.enqueue(update.actor, `${key}:failed`, {
        kind: "text",
        text: "Could not finish that request right now. Please try again later.",
      }, undefined, current.createdAt);
    }
    grants.store.set(key, {
      ...current,
      state: "failed",
      update: scrubTerminalUpdate(current.update),
      failure,
      failedAt: grants.now(),
    });
    grants.store.delete(`update-ready:${key}`);
  }
  private async withdrawnReply(actor: ChatActor): Promise<TelegramNativeMessage[]> {
    return [
      { kind: "text", text: "This song is no longer available." },
      ...(await this.views.home(actor).then((m) => [m], () => [])),
    ];
  }
  async processWork(id: string) {
    const grants = this.views.linking.grants;
    const storedJob = grants.store.get<TelegramStudyWork>(`speech-job:${id}`);
    if (storedJob && storedJob.actor.communityId !== this.scope.communityId) {
      grants.store.delete(`job-ready:${id}`);
      return;
    }
    // The bot has a new token since this tick began. Its successor grades it.
    if (storedJob && laterToken(storedJob.actor, this.scope)) return;
    const job = await this.views.study.work(id);
    const withdrawn =
      (job.state === "cancelled" && job.failure === "telegram_song_withdrawn") ||
      (job.state === "applied" && !job.rendered && Boolean(await this.views.catalog.withdrawn?.(job.line.postId)));
    if (job.state === "cancelled" && !withdrawn) {
      grants.store.delete(`job-ready:${id}`);
      return;
    }
    if (laterToken(job.actor, this.scope)) return;
    if (!sameScope(job.actor, this.scope)) {
      if (job.state === "applied" || job.state === "refused" || withdrawn) {
        grants.store.delete(`job-ready:${id}`);
      }
      return;
    }
    try {
      grants.current(this.scope);
    } catch {
      return;
    }
    if ((!withdrawn && job.state !== "applied") || job.rendered) return;
    if (withdrawn && job.state === "applied") await this.views.study.permit(job).catch(() => undefined);
    const messages = withdrawn ? await this.withdrawnReply(job.actor) : await this.views.outcome(job);
    grants.store.transaction(() => {
      const current = grants.store.get<TelegramStudyWork>(`speech-job:${id}`)!;
      if (!current || current.rendered) return;
      // Daily-limit replies say "Try again tomorrow" and lose their sense after
      // midnight: keep sessionId (so lesson changes cancel them) but omit longPauses.
      const dailyLimit =
        !withdrawn &&
        !job.grade &&
        (job.failure === "speech_member_daily_limit_reached" ||
          job.failure === "speech_capacity_unavailable" ||
          job.failure === "speech_budget_exhausted");
      const guard = {
        ...(withdrawn ? {} : { sessionId: job.lessonId }),
        ...(job.grant ? { grantId: job.grant.id, authorityVersion: job.grant.authorityVersion } : {}),
        ...(!withdrawn && !dailyLimit ? { longPauses: true } : {}),
      };
      messages.forEach((message, index) => {
        const effect = `outcome:${id}:${index}`;
        this.outbox.enqueue(job.actor, effect, message, guard);
        if (message.kind === "text" && message.home && !message.editMessageId)
          this.outbox.enqueue(job.actor, `outcome:${id}:pin`, { kind: "pin", targetEffect: effect }, { ...guard, longPauses: true });
      });
      grants.store.set(`speech-job:${id}`, { ...current, rendered: true });
      grants.store.delete(`job-ready:${id}`);
    });
  }
  async tick(limit = 20) {
    telegramCheck(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 100,
      "telegram_tick_limit_invalid",
    );
    const grants = this.views.linking.grants,
      now = grants.now(),
      actors = new Map<string, ChatActor>();
    for (const item of telegramScanDue<string>(
      grants.store,
      "update-ready:",
      limit,
      (entry) => {
        const receipt = grants.store.get<UpdateReceipt>(entry.value);
        if (
          !receipt ||
          receipt.state === "complete" ||
          receipt.state === "failed"
        )
          return true;
        if (!sameScope(receipt.update.actor, this.scope)) return true;
        return receipt.retryAt <= now;
      },
    )) {
      const receipt = grants.store.get<UpdateReceipt>(item.value);
      if (receipt && sameScope(receipt.update.actor, this.scope))
        actors.set(actorKey(receipt.update.actor), receipt.update.actor);
      await this.processUpdate(item.value).catch(() => undefined);
    }
    for (const item of telegramScanDue<string>(
      grants.store,
      "job-ready:",
      limit,
      (entry) => {
        const job = grants.store.get<TelegramStudyWork>(
          `speech-job:${entry.value}`,
        );
        if (!job) return true;
        if (job.actor.communityId !== this.scope.communityId) return true;
        if (
          job.state === "assessed" ||
          job.state === "refused" ||
          job.state === "applied" ||
          job.state === "cancelled"
        )
          return true;
        return job.nextAt <= now;
      },
    )) {
      const job = grants.store.get<TelegramStudyWork>(
        `speech-job:${item.value}`,
      );
      if (job && sameScope(job.actor, this.scope))
        actors.set(actorKey(job.actor), job.actor);
      await this.processWork(item.value).catch(() => undefined);
    }
    let scopeCurrent = false;
    try {
      grants.current(this.scope);
      scopeCurrent = true;
    } catch {
      scopeCurrent = false;
    }
    if (scopeCurrent)
      for (const actor of this.outbox.tellLostReplies(this.scope))
        actors.set(actorKey(actor), actor);
    const drainNow = grants.now();
    for (const item of telegramScanDue<ChatActor>(
      grants.store,
      "outbox-ready:",
      limit,
      (entry) => {
        if (!sameScope(entry.value, this.scope)) return scopeCurrent;
        const head =
          grants.store.get<number>(`outbox-head:${actorKey(entry.value)}`) ?? 1;
        const row = grants.store.get<TelegramOutbound>(
          `outbox:${actorKey(entry.value)}:${String(head).padStart(16, "0")}`,
        );
        if (!row) return true;
        if (isTerminalOutboxRow(row)) return true;
        if (scopeCurrent && !sameScope(row.actor, this.scope)) return true;
        return row.nextAt <= drainNow;
      },
    )) {
      if (sameScope(item.value, this.scope)) {
        actors.set(actorKey(item.value), item.value);
      } else if (scopeCurrent) {
        const remaining = this.outbox.retireStaleScope(item.value, this.scope);
        if (remaining) actors.set(actorKey(remaining), remaining);
      }
    }
    for (const actor of actors.values())
      await this.outbox.drain(actor, 20, scopeCurrent ? this.scope : undefined);
    return { actors: actors.size };
  }
}
