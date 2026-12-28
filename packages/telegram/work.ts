import type { StudyLine } from "../study/contracts.ts";
import type { StudyTranscriptGraderPolicyRevision } from "../study/transcript-grading.ts";
import type { ChatActor, TelegramGrant } from "./contracts.ts";
import type { TelegramGrade } from "./grading.ts";
import type { TelegramLessonView, TelegramVoiceInput } from "./study-contracts.ts";

export interface TelegramSpeechJob {
  id: string;
  actor: ChatActor;
  /** Original webhook receipt within this community and bot, absent on legacy jobs. */
  readonly updateReceipt?: { readonly updateId: number; readonly createdAt: number };
  lessonId: string;
  promptKey: string;
  line: StudyLine;
  policy: StudyTranscriptGraderPolicyRevision;
  presentation: number;
  take: number;
  voice: TelegramVoiceInput | null;
  audioDigest: string | null;
  reservedDay: number;
  acceptedAt: number;
  durationMs: number;
  state:
    | "queued"
    | "dispatching"
    | "uncertain"
    | "releasing"
    | "settling"
    | "retry_wait"
    | "assessed"
    | "refused"
    | "applied"
    | "cancelled";
  retry: number;
  nextAt: number;
  /** Failed downloads of this recording, separate from provider retries. */
  downloads?: number;
  /** Unanswered calls to the shared speech budget for this recording. */
  budgetWaits?: number;
  finishedAt: number | null;
  grade: TelegramGrade | null;
  failure: string | null;
  dispatchToken?: string;
  submissionStarted?: boolean;
  reservation?: { keyGeneration: string; started: boolean; shared?: boolean };
  resolution?: {
    state: "succeeded" | "refused" | "unknown";
    evidenceDigest: string;
  };
  releaseTo?: "cancelled" | "refused";
  retryOnRefusal?: boolean;
  /** Tries of this recording that sent nothing to the speech provider. */
  unsentTries?: number;
}

export interface TelegramStudySession {
  actor: ChatActor;
  mode: "trial" | "linked";
  grant: TelegramGrant | null;
  view: TelegramLessonView;
}
export interface TelegramStudyWork extends TelegramSpeechJob {
  mode: "trial" | "linked";
  grant: TelegramGrant | null;
  songKey: string;
  expected: NonNullable<TelegramLessonView["prompt"]>;
  resultView: TelegramLessonView | null;
  rendered: boolean;
  voiceFingerprint: string;
}
