// A complete bounded read covers at most one question per distinct passage.
export const triviaPageSize = 50;
export const triviaPageCount = 3;
export const triviaPassages = triviaPageSize * triviaPageCount;

/** An ungraded quiz. Only numeric source IDs cross the service boundary.
 * The client constructs links itself and never renders provider markup. */
export interface TriviaQuestion {
  prompt: string;
  choices: string[];
  answer: number;
  referentId?: number;
  explanation?: string;
}

export interface SongTrivia {
  songId: number;
  questions: TriviaQuestion[];
}

export interface VersionedQuestion extends TriviaQuestion {
  id: string;
  choiceIds: string[];
  answerId: string;
  explanation: string;
  referentId: number;
}

export interface VersionedTrivia extends SongTrivia {
  revision: string;
  language: string;
  questions: VersionedQuestion[];
}

const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const label = (value: unknown, max = 160) => typeof value === "string" && !!value.trim() && value.length <= max;
const normalizedChoice = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");

export function validTrivia(value: unknown): value is SongTrivia {
  const quiz = value as SongTrivia | null;
  const max = quiz && typeof quiz === "object" && "language" in quiz && quiz.language !== "en" ? 240 : 160;
  const playable = !!quiz && id(quiz.songId) && Array.isArray(quiz.questions) &&
    quiz.questions.length > 0 && quiz.questions.length <= triviaPassages &&
    quiz.questions.every(q => !!q && label(q.prompt, max) && Array.isArray(q.choices) &&
      q.choices.length === 4 && q.choices.every(choice => label(choice)) && new Set(q.choices).size === 4 &&
      Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4 &&
      (q.explanation === undefined || label(q.explanation, max)) &&
      (q.referentId === undefined || id(q.referentId)));
  if (!playable || !quiz) return false;
  // Old transport fixtures have no locale or identities. Never accept a
  // partial version as one of those legacy quizzes.
  if (!("language" in quiz || "revision" in quiz ||
      quiz.questions.some(q => "id" in q || "choiceIds" in q || "answerId" in q))) return true;
  return completeVersion(quiz as VersionedTrivia);
}

const token = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(s);

function completeVersion(quiz: VersionedTrivia) {
  if (!token(quiz.revision) || !token(quiz.language)) return false;
  if (quiz.language === "und" || localeKey(quiz.language) !== quiz.language) return false;
  const seen = new Set<string>();
  return quiz.questions.every(q => {
    const choices = q.choices.map(normalizedChoice);
    if (choices.includes("") || new Set(choices).size !== 4) return false;
    if (!id(q.referentId) || !label(q.explanation, quiz.language === "en" ? 160 : 240) || !token(q.id) || seen.has(q.id) ||
        !Array.isArray(q.choiceIds) || q.choiceIds.length !== 4 || !q.choiceIds.every(token) ||
        new Set(q.choiceIds).size !== 4 || q.choiceIds[q.answer] !== q.answerId) return false;
    seen.add(q.id);
    return true;
  });
}

function localeKey(tag: string) {
  try {
    const locale = new Intl.Locale(tag);
    if (locale.language !== "zh") return locale.language;
    // Default bare zh to Simplified while preserving explicit script and region.
    const script = locale.script ?? (locale.region ? locale.maximize().script : "Hans");
    return "zh-" + script;
  } catch { return undefined; }
}

/** Select only from already verified versions. Call at the start of a round.
 * Preferences are ordered by the caller, before the community fallback. */
export function selectTrivia(master: VersionedTrivia, prepared: readonly VersionedTrivia[],
                             preferences: readonly string[], community = "en") {
  if (master.language !== "en" || !validTrivia(master)) throw Error("Invalid English quiz");
  for (const language of [...preferences, community]) {
    const key = localeKey(language);
    if (!key) continue;
    if (key === "en") return master;
    const version = prepared.find(v => v?.language === key && v.songId === master.songId &&
      v.revision === master.revision && validTrivia(v) &&
      v.questions.length === master.questions.length && v.questions.every((q, i) => {
        const original = master.questions[i];
        return q.id === original.id && q.referentId === original.referentId && q.answerId === original.answerId &&
          q.choiceIds.every(choice => original.choiceIds.includes(choice));
      }));
    if (version) return version;
  }
  return master;
}

/** Display order only. Nothing is selected until the owner opts in. */
export const preparedLanguages = [
  { code: "es", label: "Spanish" },
  { code: "ru", label: "Russian" },
  { code: "zh-Hans", label: "Simplified Chinese" },
  { code: "ja", label: "Japanese" },
] as const;
export type PreparedLanguage = typeof preparedLanguages[number]["code"];
export const maxPreparedLanguages = 3;
