import { digest } from "../packages/protocol/index.ts";
import {
  TELEGRAM_HISTORY_MS,
  actorKey,
  sameActor,
  telegramCheck,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import type {
  TelegramButton,
  TelegramNativeMessage,
} from "../packages/telegram/messages.ts";
import {
  nativeTelegramPresentation,
  publicOfferText,
  type TelegramPresentationPort,
} from "../packages/telegram/presentation.ts";
import type {
  TelegramCatalogPort,
  TelegramEndedLesson,
  TelegramLessonView,
  TelegramLinkedStudyPort,
} from "../packages/telegram/study-contracts.ts";
import { httpsOrigin, randomToken } from "../packages/telegram/security.ts";
import type { TelegramLinking } from "./telegram-linking.ts";
import type { TelegramStudyService } from "./telegram-study.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";

/** A page of the newest songs, or of the ones behind a post, with the page that
 * led there. */
interface SongsPage {
  kind: "songs";
  page: number;
  older?: { after: string; from: SongsPage };
}
export type TelegramAction =
  | { kind: "song"; key: string }
  | SongsPage
  | { kind: "resume" }
  | {
      kind: "preferences";
      key: "reminders" | "rewards" | "dance";
      value?: boolean;
    };
interface ActionRecord {
  actor: ChatActor;
  action: TelegramAction;
  expiresAt: number;
}
/** Read a current, controller-approved grant only for a verified Handshake primary. */
export type SongSite = () => Promise<{
  origin: string; communityId: string; generation: number; origins: readonly string[];
} | undefined>;

export class TelegramBotViews {
  readonly songSite?: SongSite;
  readonly linking: TelegramLinking;
  readonly study: TelegramStudyService;
  readonly catalog: TelegramCatalogPort;
  readonly linked: TelegramLinkedStudyPort;
  readonly origin: string;
  readonly presentation: TelegramPresentationPort;
  readonly linkingAvailable: boolean;
  readonly combineVoicePrompt: boolean;
  constructor(options: {
    linking: TelegramLinking;
    study: TelegramStudyService;
    catalog: TelegramCatalogPort;
    linked: TelegramLinkedStudyPort;
    origin: string;
    songSite?: SongSite;
    presentation?: TelegramPresentationPort;
    linkingAvailable?: boolean;
    combineVoicePrompt?: boolean;
  }) {
    this.linking = options.linking;
    this.study = options.study;
    this.catalog = options.catalog;
    this.linked = options.linked;
    this.origin = httpsOrigin(options.origin);
    this.songSite = options.songSite;
    this.presentation = options.presentation ?? nativeTelegramPresentation;
    this.linkingAvailable = options.linkingAvailable ?? true;
    this.combineVoicePrompt = options.combineVoicePrompt ?? false;
  }
  button(
    actor: ChatActor,
    text: string,
    action: TelegramAction,
  ): TelegramButton {
    const token = randomToken();
    this.linking.grants.store.set(`action:${actorKey(actor)}:${token}`, {
      actor,
      action,
      expiresAt: this.linking.grants.now() + TELEGRAM_HISTORY_MS,
    } satisfies ActionRecord);
    return { text, data: token };
  }
  action(actor: ChatActor, token: string, messageId: number) {
    this.linking.grants.binding(actor);
    const record = this.linking.grants.store.get<ActionRecord>(
      `action:${actorKey(actor)}:${token}`,
    );
    telegramCheck(
      record &&
        sameActor(record.actor, actor) &&
        record.expiresAt > this.linking.grants.now() &&
        this.linking.grants.store.get<number>(
          `button-message:${actorKey(actor)}:${token}`,
        ) === messageId &&
        this.linking.grants.store
          .get<string[]>(`button-current:${actorKey(actor)}:${messageId}`)
          ?.includes(token),
      "telegram_button_stale",
      409,
    );
    return record.action;
  }
  async accountButton(actor: ChatActor): Promise<TelegramButton> {
    const grant = this.linking.grants.read(actor);
    if (grant?.revokedAt === null)
      return { text: "Account", url: `${this.origin}/#settings/telegram` };
    const reference = await this.linking.pending(actor);
    return {
      text: "Connect account",
      url: `${this.origin}/telegram/connect?reference=${reference}`,
    };
  }
  /** `tapped` is the message whose button asked for the list. Only a tap on the
   * list itself changes it in place; anything else gets a new one below. */
  async home(actor: ChatActor, page = 0, older?: SongsPage["older"], tapped?: number): Promise<TelegramNativeMessage> {
    const remembered = this.linking.grants.read(actor),
      grant =
        remembered?.revokedAt === null
          ? await this.linking.grants.assert(actor, remembered.id)
          : null;
    const result = await this.catalog.list(actor, grant, older?.after);
    telegramCheck(
      result.songs.every((song) => song.song.communityId === actor.communityId),
      "telegram_wrong_community",
      403,
    );
    const sorted = [...result.songs].sort(
      (a, b) => Number((b.streak ?? 0) > 0) - Number((a.streak ?? 0) > 0),
    );
    telegramCheck(
      Number.isSafeInteger(page) &&
        page >= 0 &&
        page <= Math.ceil(sorted.length / 12),
      "telegram_page_invalid",
    );
    const songs = sorted.slice(page * 12, page * 12 + 12),
      buttons = [
        ...(this.linkingAvailable ? [[await this.accountButton(actor)]] : []),
        ...songs.map((song) => [
          this.button(actor, song.title.slice(0, 100), {
            kind: "song",
            key: song.key,
          }),
        ]),
      ];
    const here = (at: number): SongsPage => ({ kind: "songs", page: at, ...(older ? { older } : {}) });
    const previous = page > 0 ? here(page - 1) : older?.from,
      more =
        (page + 1) * 12 < sorted.length
          ? here(page + 1)
          : result.next
            ? { ...here(0), older: { after: result.next, from: here(page) } }
            : undefined;
    if (previous) buttons.push([this.button(actor, "Previous songs", previous)]);
    if (more) buttons.push([this.button(actor, "More songs", more)]);
    const message = this.presentation.home(
      {
        songs,
        drawAt: result.drawAt,
        connected: !!grant,
        readAt: this.linking.grants.now(),
      },
      buttons,
    );
    return message.kind === "text" &&
      tapped !== undefined &&
      tapped ===
        this.linking.grants.store.get<number>(`home-message:${actorKey(actor)}`)
      ? { ...message, editMessageId: tapped }
      : message;
  }
  async prompt(view: TelegramLessonView): Promise<TelegramNativeMessage[]> {
    if (!view.prompt) return [];
    const audio = await this.catalog
      .referenceAudio(view.prompt.line)
      .catch(() => null);
    if (audio && this.combineVoicePrompt) {
      const caption = `Say it back with a voice message:\n${view.prompt.line.text}`;
      if (caption.length <= 1024)
        return [
          {
            kind: "voice" as const,
            audio,
            caption,
            forceReply: true,
            promptKey: view.prompt.key,
          },
        ];
    }
    return [
      this.presentation.prompt(view),
      ...(audio
        ? [{ kind: "voice" as const, audio, promptKey: view.prompt.key }]
        : []),
    ];
  }
  /** The next line of a lesson, or word that the lesson is over. */
  async resumed(view: TelegramLessonView): Promise<TelegramNativeMessage[]> {
    return view.prompt
      ? this.prompt(view)
      : [
          {
            kind: "text",
            text: "This lesson has ended. Use /songs to start another.",
          },
        ];
  }
  replaced(ended: TelegramEndedLesson): TelegramNativeMessage {
    return {
      kind: "text",
      text: `Your other lesson has ended.${ended.answerWaiting ? " Your last answer there will not be graded." : ""} If you pick that song again, it starts over.`,
    };
  }
  async selected(actor: ChatActor) {
    const key = this.linking.grants.store.get<string>(
      `active-song:${actorKey(actor)}`,
    );
    telegramCheck(key, "telegram_choose_song", 409);
    const remembered = this.linking.grants.read(actor),
      grant =
        remembered?.revokedAt === null
          ? await this.linking.grants.assert(actor, remembered.id)
          : null;
    return { song: await this.catalog.song(actor, key, grant), grant };
  }
  settings(actor: ChatActor): TelegramNativeMessage {
    const prefs = this.linking.grants.preferences(actor);
    const keys = Object.keys(prefs) as (keyof typeof prefs)[];
    return {
      kind: "text",
      text: "Notifications",
      buttons: keys.map((key) => [
        this.button(
          actor,
          `${key[0].toUpperCase() + key.slice(1)}: ${prefs[key] ? "on" : "off"}`,
          { kind: "preferences", key, value: !prefs[key] },
        ),
      ]),
    };
  }
  async outcome(job: TelegramStudyWork): Promise<TelegramNativeMessage[]> {
    const view = job.resultView!;
    if (!job.grade) {
      if (job.failure === "speech_member_daily_limit_reached")
        return [
          {
            kind: "text",
            text: "You have reached your daily speech practice limit. Try again tomorrow.",
          },
        ];
      if (
        job.failure === "speech_capacity_unavailable" ||
        job.failure === "speech_budget_exhausted"
      )
        return [
          {
            kind: "text",
            text:
              job.mode === "trial"
                ? "Today’s free practice is taken. Try again tomorrow."
                : "The daily speech practice limit is reached. Try again tomorrow.",
          },
        ];
      return [
        {
          kind: "text",
          text:
            job.failure === "telegram_grade_unconfirmed"
              ? "I couldn’t confirm that grade. Please record the line again."
              : job.failure === "telegram_recording_unreadable"
                ? "I couldn’t open that recording. It didn’t count. Please record the line again."
              : job.failure === "telegram_recording_unavailable"
                ? "I couldn’t get your recording from Telegram. It didn’t count. Please record the line again."
              : this.linkingAvailable
                ? "Speech is unavailable. Your progress is saved. Try this line again."
                : "The grading service is unavailable. Try again.",
        },
        ...(await this.prompt(view)),
      ];
    }
    if (
      (job.grade as typeof job.grade & { rerecordReason?: string })
        .rerecordReason
    )
      return [
        {
          kind: "text",
          text: "I didn't catch that recording. Send another voice message to try again.",
        },
        ...(await this.prompt(view)),
      ];
    const messages = [
      !job.grade.correct && !this.linkingAvailable
        ? ({ kind: "text", text: "Incorrect. Try again." } as const)
        : this.presentation.verdict(job.grade.correct),
    ];
    if (view.status === "active")
      return [...messages, ...(await this.prompt(view))];
    let facts: {
      streak: number | null;
      participation: "entered" | "pending" | "none" | "unavailable";
    } = { streak: null, participation: "none" };
    if (job.grant) {
      const grant = await this.linking.grants.assert(job.actor, job.grant.id);
      const song = await this.catalog.song(job.actor, job.songKey, grant);
      facts = await this.linked
        .personal(job.actor, grant, song)
        .catch(() => ({ streak: null, participation: "unavailable" as const }));
    }
    const buttons =
      view.mode === "trial" && this.linkingAvailable
        ? [[await this.accountButton(job.actor)]]
        : [[this.button(job.actor, "Songs", { kind: "songs", page: 0 })]];
    return [...messages, this.presentation.result(view, facts, buttons)];
  }
  async songLink(actor: ChatActor, song: { communityId: string; postId: string }) {
    const path = "/#song-" + song.postId;
    // The bot outlives changes to the page grant. Never retain a selection.
    try {
      const grant = await this.songSite?.();
      if (grant?.generation === 2 && grant.origin === this.origin &&
          grant.communityId === actor.communityId && song.communityId === actor.communityId) {
        const pages = grant.origins.filter(page => {
          const url = new URL(page);
          return page === httpsOrigin(page) && !url.port && /^.+\.eth\..+$/.test(url.hostname);
        });
        if (pages.length === 1) return pages[0] + path;
      }
    } catch { /* No fresh grant. Keep the original destination. */ }
    return this.origin + path;
  }
  async rewards(actor: ChatActor): Promise<TelegramNativeMessage> {
    const { song, grant } = await this.selected(actor);
    let text = `${song.title}\n\n${publicOfferText(song.offers, this.linking.grants.now())}`;
    if (grant) {
      const personal = await this.linked
        .personal(actor, grant, song)
        .catch(() => null);
      text += personal
        ? `\n\nYour participation: ${personal.participation}.${personal.claimable ? " A claim is available on the website." : ""}`
        : "\n\nYour reward status is unavailable.";
    } else text += "\n\nTrial lessons do not earn rewards.";
    return {
      kind: "text",
      text,
      buttons: [
        [
          {
            text: "Continue on website",
            url: await this.songLink(actor, song.song),
          },
        ],
      ],
    };
  }
  async history(actor: ChatActor): Promise<TelegramNativeMessage> {
    const session = this.study.session(actor);
    if (session.mode === "linked")
      return {
        kind: "text",
        text: "Download private lesson history from Learning settings.",
        buttons: [
          [
            {
              text: "Continue on website",
              url: `${this.origin}/#settings/learning`,
            },
          ],
        ],
      };
    const history = this.study.options.trial.history(actor, session.view.id);
    return {
      kind: "document",
      lessonId: session.view.id,
      filename: "private-lesson-history.json",
      content: JSON.stringify(history, null, 2),
      expiresAt:
        history.lesson.completedAt === null
          ? this.linking.grants.now() + 300_000
          : history.lesson.completedAt + TELEGRAM_HISTORY_MS,
    };
  }
}
