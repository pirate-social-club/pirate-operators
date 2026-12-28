import type { StudyTranscriber } from "../packages/study/speech-transcriber.ts";
import {
  TelegramError,
  telegramCheck,
  type BotRegistration,
  type TelegramAccountPort,
} from "../packages/telegram/contracts.ts";
import type { TelegramTrialGradingPort } from "../packages/telegram/grading.ts";
import type { TelegramBrokerPort } from "../packages/telegram/link-contracts.ts";
import type { TelegramDeliveryPort } from "../packages/telegram/messages.ts";
import type { TelegramPresentationPort } from "../packages/telegram/presentation.ts";
import { httpsOrigin } from "../packages/telegram/security.ts";
import type {
  TelegramCatalogPort,
  TelegramLinkedStudyPort,
} from "../packages/telegram/study-contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { TelegramBotViews, type SongSite } from "./telegram-bot-view.ts";
import { TelegramBot } from "./telegram-bot.ts";
import { TelegramGrants } from "./telegram-grants.ts";
import { TelegramLinking } from "./telegram-linking.ts";
import { TelegramOutbox } from "./telegram-outbox.ts";
import { telegramRuntime } from "./telegram-runtime.ts";
import {
  TelegramTrialSpeech,
  type LegacyTelegramSpeechAdmission,
  type TelegramSpeechAdmission,
  type TelegramVoiceFiles,
} from "./telegram-speech.ts";
import { TelegramSqlJournal } from "./telegram-store.ts";
import { TelegramStudyService } from "./telegram-study.ts";
import { keepTelegramChats, laterToken } from "./telegram-token-change.ts";
import { TelegramTrialLessons } from "./telegram-trial.ts";

function unavailable<T>(name: string): T {
  return new Proxy(Object.create(null), {
    get() {
      return async () => {
        throw new TelegramError(name, 503);
      };
    },
  }) as T;
}

/** Narrow mountable composition for the signup-free trial path. It uses the
 * durable journal, real update parser, trial lesson queue, native picker,
 * transactional outbox, strict bot-scope enforcement, and runtime wake path
 * while keeping account-linking and managed-publication surfaces unavailable. */
export function telegramSignupFreeCommunity(options: {
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  registration: BotRegistration;
  origin: string;
  songSite?: SongSite;
  webhookSecret: string;
  catalog: TelegramCatalogPort;
  speech: {
    admission: TelegramSpeechAdmission;
    legacyAdmission?: LegacyTelegramSpeechAdmission;
    sharedAdmission?: boolean;
    keyGeneration: string;
    transcriber: StudyTranscriber;
  };
  trialLimits: { perUserDailySpeech: number; maxOpenLessons: number };
  files: TelegramVoiceFiles;
  delivery: TelegramDeliveryPort;
  scheduleWork(atMs: number): Promise<void>;
  presentation?: TelegramPresentationPort;
  trialGrading?: TelegramTrialGradingPort;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const journal = new TelegramSqlJournal(options.storage);
  // Enforce single-community SQLite custody: a mounted signup-free store must
  // never silently mix registrations from another community.
  const existingCommunities = journal.entries<BotRegistration>("bot:");
  for (const row of existingCommunities) {
    telegramCheck(
      row.key === `bot:${options.registration.communityId}` &&
        row.value.communityId === options.registration.communityId,
      "telegram_wrong_community",
      409,
    );
  }
  const accounts: TelegramAccountPort = {
    async current() {
      throw new TelegramError("telegram_account_linking_unavailable", 503);
    },
  };
  const grants = new TelegramGrants(journal, accounts, now);
  const registration = journal.transaction(() => {
    const configured = grants.configure(options.registration);
    const previous = existingCommunities[0]?.value;
    if (previous && laterToken(configured, previous))
      keepTelegramChats(journal, configured, now());
    return configured;
  });
  const linking = new TelegramLinking(
    grants,
    unavailable<TelegramBrokerPort>("telegram_account_linking_unavailable"),
    "signup-free-unavailable",
    httpsOrigin(options.origin) + "/telegram/connect/return",
  );
  const trial = new TelegramTrialLessons(
    grants,
    options.catalog,
    options.trialLimits,
    options.trialGrading,
  );
  const linked = unavailable<TelegramLinkedStudyPort>(
    "telegram_account_linking_unavailable",
  );
  let study: TelegramStudyService;
  const speech = new TelegramTrialSpeech({
    store: journal,
    config: {
      communityId: registration.communityId,
      keyGeneration: options.speech.keyGeneration,
      ...(options.speech.sharedAdmission ? { sharedAdmission: true } : {}),
    },
    admission: options.speech.admission,
    ...(options.speech.legacyAdmission
      ? { legacyAdmission: options.speech.legacyAdmission }
      : {}),
    transcriber: options.speech.transcriber,
    files: options.files,
    permit: (job) => study.permit(job as TelegramStudyWork),
    beforeSubmission: (job) => study.beforeSubmission(job as TelegramStudyWork),
    now,
    grading: options.trialGrading,
  });
  study = new TelegramStudyService({
    grants,
    trial,
    speech,
    linked,
    files: options.files,
    catalog: options.catalog,
  });
  const outbox = new TelegramOutbox(grants, options.delivery);
  const views = new TelegramBotViews({
    linking,
    study,
    catalog: options.catalog,
    linked,
    origin: options.origin,
    songSite: options.songSite,
    presentation: options.presentation,
    linkingAvailable: false,
    combineVoicePrompt: true,
  });
  const bot = new TelegramBot({
    views,
    outbox,
    scope: registration,
    webhookSecret: options.webhookSecret,
  });
  const runtime = telegramRuntime(bot, options.scheduleWork, now);
  return {
    webhook: runtime.webhook,
    tick: runtime.tick,
    wake: runtime.wake,
    bot,
    study,
    grants,
    registration,
  };
}
