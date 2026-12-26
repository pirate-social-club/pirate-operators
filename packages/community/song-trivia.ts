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

const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const label = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 160;

export function validTrivia(value: unknown): value is SongTrivia {
  const quiz = value as SongTrivia | null;
  return !!quiz && id(quiz.songId) && Array.isArray(quiz.questions) &&
    quiz.questions.length > 0 && quiz.questions.length <= 5 &&
    quiz.questions.every(q => !!q && label(q.prompt) && Array.isArray(q.choices) &&
      q.choices.length === 4 && q.choices.every(label) && new Set(q.choices).size === 4 &&
      Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4 &&
      (q.explanation === undefined || label(q.explanation)) &&
      (q.referentId === undefined || id(q.referentId)));
}
