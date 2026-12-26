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
const label = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 160;

export function validTrivia(value: unknown): value is SongTrivia {
  const quiz = value as SongTrivia | null;
  const playable = !!quiz && id(quiz.songId) && Array.isArray(quiz.questions) &&
    quiz.questions.length > 0 && quiz.questions.length <= 5 &&
    quiz.questions.every(q => !!q && label(q.prompt) && Array.isArray(q.choices) &&
      q.choices.length === 4 && q.choices.every(label) && new Set(q.choices).size === 4 &&
      Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4 &&
      (q.explanation === undefined || label(q.explanation)) &&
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
  try {
    if (new Intl.Locale(quiz.language).baseName !== quiz.language) return false;
  } catch { return false; }
  const seen = new Set<string>();
  return quiz.questions.every(q => {
    if (!id(q.referentId) || !label(q.explanation) || !token(q.id) || seen.has(q.id) ||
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
    const script = locale.script ?? locale.maximize().script;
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
