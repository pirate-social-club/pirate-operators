// Independently adopted from api-next a5c63b8; provenance and policy in docs/archive/handoffs/study-slice-handoff.md.
import {
  phoneticStreamSimilarity,
  tokenPhoneCount,
} from "../scoring/english-phonetics.ts";

export const STUDY_TRANSCRIPT_GRADER_POLICY_V1 =
  "script_aware_token_diff_v1" as const;
export const STUDY_TRANSCRIPT_GRADER_POLICY_V2 =
  "script_aware_token_phonetic_v2" as const;
export const STUDY_TRANSCRIPT_GRADER_POLICY_V3 =
  "script_aware_token_phonetic_v3" as const;
export const STUDY_TRANSCRIPT_GRADER_POLICY_V4 =
  "script_aware_token_phonetic_v4" as const;
export const STUDY_TRANSCRIPT_GRADER_POLICY_V5 =
  "script_aware_token_phonetic_v5" as const;

export type StudyTranscriptGraderPolicyRevision =
  | typeof STUDY_TRANSCRIPT_GRADER_POLICY_V1
  | typeof STUDY_TRANSCRIPT_GRADER_POLICY_V2
  | typeof STUDY_TRANSCRIPT_GRADER_POLICY_V3
  | typeof STUDY_TRANSCRIPT_GRADER_POLICY_V4
  | typeof STUDY_TRANSCRIPT_GRADER_POLICY_V5;
export type StudyTranscriptMatchKind = "exact" | "phonetic" | "none";

export const studyTranscriptReviewGrade = (
  matchKind: StudyTranscriptMatchKind,
  attemptNumber: number,
): "again" | "hard" | "good" =>
  matchKind === "none"
    ? "again"
    : matchKind === "exact" && attemptNumber === 1
      ? "good"
      : "hard";

export type StudyTokenPositionV2 = Readonly<{
  token: string;
  position: number;
}>;
export type StudyTokenSubstitutionV2 = Readonly<{
  expected: StudyTokenPositionV2;
  heard: string;
}>;

export type StudyTranscriptGradeV2 = Readonly<{
  correct: boolean;
  matchKind: StudyTranscriptMatchKind;
  heardTranscript: string;
  matched: readonly StudyTokenPositionV2[];
  missing: readonly StudyTokenPositionV2[];
  extra: readonly string[];
  substituted: readonly StudyTokenSubstitutionV2[];
  policyRevision: StudyTranscriptGraderPolicyRevision;
  rerecordReason?:
    | "language_mismatch"
    | "low_voice_overlap"
    | "single_insertion";
}>;

const normalizeText = (value: string): string =>
  value
    .normalize("NFKD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("und")
    .replaceAll(/[‘’‛′`´]/gu, "'")
    .replaceAll(/[^\p{L}\p{N}'\s]/gu, " ")
    .trim()
    .replaceAll(/\s+/gu, " ");

export const gradeAcceptedTextV2 = (
  submitted: string,
  acceptedAnswers: readonly string[],
): boolean => {
  const candidate = normalizeText(submitted);
  return (
    candidate.length > 0 &&
    acceptedAnswers.some((answer) => normalizeText(answer) === candidate)
  );
};

export const gradeExactChoiceV2 = (
  submittedChoiceKey: string,
  correctChoiceKey: string,
): boolean => submittedChoiceKey === correctChoiceKey;

const ignoredEnglishRecallTokens = new Set(["a", "an", "the"]);

// Tokens whose substitution, omission or insertion changes what the line
// says rather than how it was fragmented or inflected. Phonetic tolerance
// must never absorb these under revision v3.
const meaningChangingEnglishTokens = new Set([
  "not",
  "no",
  "never",
  "none",
  "nothing",
  "nobody",
  "nowhere",
  "nor",
  "cannot",
  "cant",
  "without",
]);

export const isMeaningChangingStudyToken = (token: string): boolean =>
  /\p{N}/u.test(token) || meaningChangingEnglishTokens.has(token);

const expandEnglishContractions = (value: string): string =>
  value
    .replace(/\b(can)'t\b/giu, "$1 not")
    .replace(/\b(won)'t\b/giu, "will not")
    .replace(/\b(i)'m\b/giu, "$1 am")
    .replace(/\b([a-z]+)'re\b/giu, "$1 are")
    .replace(/\b([a-z]+)'ve\b/giu, "$1 have")
    .replace(/\b([a-z]+)'ll\b/giu, "$1 will")
    .replace(/\b([a-z]+)'d\b/giu, "$1 would")
    .replace(/\b([a-z]+)'s\b/giu, "$1 is");

// Revision v4 canonicalizes the negative contractions v1-v3 leave alone:
// providers expand them (isn't heard as is not) and the resulting diff then
// touches a negation token, which the meaning-changing guard refuses, so an
// equivalent reading was rejected. Curly apostrophes from lyric typography
// are normalized first because expansion runs before normalizeText. Bare
// forms precede the apostrophe rules, and the can't/won't special cases
// precede the general apostrophized rule, or can't expands to ca not and
// won't to wo not; cannot, cant, and wont converge with can't and won't on
// their expanded forms. The legacy bare ill, id, im, and ive rewrites are
// deliberately not ported: those are ordinary words and not homophones of
// their contractions.
const expandEnglishContractionsV4 = (value: string): string =>
  value
    .replaceAll(/[‘’‛′`´]/gu, "'")
    .replace(/\bcannot\b/giu, "can not")
    .replace(/\bcant\b/giu, "can not")
    .replace(/\bwont\b/giu, "will not")
    .replace(
      /\b(is|are|was|were|do|does|did|has|have|had|could|should|would|must)nt\b/giu,
      "$1 not",
    )
    .replace(/\b(can)'t\b/giu, "$1 not")
    .replace(/\b(won)'t\b/giu, "will not")
    .replace(/\b([a-z]+)n't\b/giu, "$1 not")
    .replace(/\b(i)'m\b/giu, "$1 am")
    .replace(/\b([a-z]+)'re\b/giu, "$1 are")
    .replace(/\b([a-z]+)'ve\b/giu, "$1 have")
    .replace(/\b([a-z]+)'ll\b/giu, "$1 will")
    .replace(/\b([a-z]+)'d\b/giu, "$1 would")
    .replace(/\b([a-z]+)'s\b/giu, "$1 is");

const normalizeEnglishRecallToken = (token: string): string => {
  const compact = token.replaceAll("'", "");
  if (compact.length > 4 && compact.endsWith("ies"))
    return `${compact.slice(0, -3)}y`;
  if (compact.length > 4 && /(ches|shes|xes|zes|ses)$/u.test(compact)) {
    return compact.slice(0, -2);
  }
  return compact.length > 3 && compact.endsWith("s")
    ? compact.slice(0, -1)
    : compact;
};

// V5 only. Canonicalizing before the diff keeps the negative meaning of
// nothin' protected. Do not strip arbitrary final n/g or rewrite ordinary
// words such as "within", "thin" or "wan".
const expandEnglishContractionsV5 = (value: string): string =>
  expandEnglishContractionsV4(value)
    .replace(/\bwanna\b/giu, "want to")
    .replace(/\b(nothin|somethin|anythin|everythin)\b'?/giu, "$1g")
    // These short forms are unambiguous English participles, even when STT
    // omits the apostrophe. A general two-letter stem rule would also turn
    // ordinary words such as thin, coin, skin and grin into different tokens.
    .replace(/\b(go|do|be|ly|dy|ty|vy|us|ow)in\b'?/giu, "$1ing")
    .replace(/\b([a-z]{3,})in'(?![a-z])/giu, "$1ing");

const rawTokens = (
  value: string,
  dominantLanguage: string | null,
  expand: (value: string) => string,
): string[] => {
  const english = dominantLanguage?.split("-", 1)[0] === "en";
  const normalized = normalizeText(english ? expand(value) : value);
  if (normalized.length === 0) return [];
  return [
    ...new Intl.Segmenter(undefined, { granularity: "word" }).segment(
      normalized,
    ),
  ]
    .filter(({ isWordLike }) => isWordLike === true)
    .map(({ segment }) => segment);
};

const tokens = (
  value: string,
  dominantLanguage: string | null,
  expand: (value: string) => string,
): string[] => {
  const english = dominantLanguage?.split("-", 1)[0] === "en";
  const segmented = rawTokens(value, dominantLanguage, expand);
  if (!english) return segmented;
  return segmented
    .map(normalizeEnglishRecallToken)
    .filter(
      (token) => token.length > 0 && !ignoredEnglishRecallTokens.has(token),
    );
};

const englishRecallWordForms = (
  value: string,
  expand: (value: string) => string,
): string[] =>
  rawTokens(value, "en", expand).filter((word) => {
    const token = normalizeEnglishRecallToken(word);
    return token.length > 0 && !ignoredEnglishRecallTokens.has(token);
  });

// A provider may change whitespace without changing any letters. Align those
// adjacent spans before counting omitted/inserted words. Never join across a
// negation or number: their existing meaning-changing guard must still see them.
const joinedTokenSpan = (
  words: readonly string[],
  end: number,
  target: string,
): number => {
  const normalizedTarget = normalizeEnglishRecallToken(target);
  if (isMeaningChangingStudyToken(normalizedTarget)) return 0;
  let joined = "";
  for (let start = end - 1; start >= 0; start -= 1) {
    const word = words[start] as string;
    if (isMeaningChangingStudyToken(normalizeEnglishRecallToken(word)))
      return 0;
    joined = word + joined;
    // Only normalize an ending after assembling the span: normalizing "news"
    // first would lose the internal s in "news paper" → "newspaper".
    // Recall normalization removes at most two letters from a word's ending.
    if (joined.length > normalizedTarget.length + 2) return 0;
    if (
      end - start > 1 &&
      normalizeEnglishRecallToken(joined) === normalizedTarget
    ) {
      return end - start;
    }
  }
  return 0;
};

// V5 only. A sung dropped-g participle ("jazzin' blues") is often transcribed
// as its verb and a separate "and" or "in" ("jazz and blues"). Only that exact
// pair stands for the participle: English must spell the first word's own -ing
// form as the expected word, so "run and" is runnin' and "hope and" is hopin',
// but "hop and" is hoppin' and never hopin'. Neither may carry a negation or
// number.
const shortVerbs = new Set(["go", "do", "be"]);
// Words whose spelling alone would make them another verb's participle.
const otherWords = new Set(
  (
    "bath breath cloth loath sheath sooth teeth wreath bast hast past wast " +
    "lung rang secret caste singe swinge tinge but even her off out"
  ).split(" "),
);
const participlesOf = (verb: string): string[] => {
  if ((verb.length < 3 && !shortVerbs.has(verb)) || otherWords.has(verb))
    return [];
  // A plural or third person: teas is not how teasing is heard.
  if (/[^s]s$/u.test(verb)) return [];
  // hope, hoping; argue, arguing. See and dye keep their e.
  if (/[a-z][^aeiouy]e$|ue$/u.test(verb)) return [`${verb.slice(0, -1)}ing`];
  const plain = `${verb}ing`,
    doubled = `${verb}${verb.at(-1)}ing`;
  // One syllable doubles its last letter: hop, hopping. Longer verbs may:
  // begin, beginning, but open, opening.
  if (/^(?:qu|[^aeiou])*[aeiouy][^aeiouwxy]$/u.test(verb)) return [doubled];
  return /(?:qu|[^aeiou])[aeiouy][^aeiouwxy]$/u.test(verb)
    ? [plain, doubled]
    : [plain];
};
const splitParticipleEndings = new Set(["and", "in"]);
const SPLIT_PARTICIPLE_WORDS = 2;
const isSplitParticiple = (
  words: readonly string[],
  end: number,
  target: string,
): boolean => {
  if (end < SPLIT_PARTICIPLE_WORDS) return false;
  const verb = words[end - 2] as string;
  return (
    splitParticipleEndings.has(words[end - 1] as string) &&
    /^[a-z]+$/u.test(verb) &&
    !isMeaningChangingStudyToken(target) &&
    !isMeaningChangingStudyToken(verb) &&
    participlesOf(verb).includes(target)
  );
};

/** A split participle can only turn a refusal into a match, so it is tried
 * last and every reading the ordinary comparison accepts keeps its own diff. */
export const gradeTranscriptV2 = (
  reference: string,
  heardTranscript: string,
  dominantLanguage: string | null,
  policyRevision: StudyTranscriptGraderPolicyRevision,
): StudyTranscriptGradeV2 => {
  const compare = (splitParticiples: boolean) =>
    compareTranscript(
      reference,
      heardTranscript,
      dominantLanguage,
      policyRevision,
      splitParticiples,
    );
  const grade = compare(false);
  if (grade.correct || policyRevision !== STUDY_TRANSCRIPT_GRADER_POLICY_V5)
    return grade;
  const split = compare(true);
  return split.correct ? split : grade;
};

const compareTranscript = (
  reference: string,
  heardTranscript: string,
  dominantLanguage: string | null,
  policyRevision: StudyTranscriptGraderPolicyRevision,
  splitParticiples: boolean,
): StudyTranscriptGradeV2 => {
  const v3 = policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V3;
  const v5 = policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V5;
  const v4 = policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V4 || v5;
  const english = dominantLanguage?.split("-", 1)[0] === "en";
  let alignWordBoundaries = v4 && english;
  const expand = v5
    ? expandEnglishContractionsV5
    : v4
      ? expandEnglishContractionsV4
      : expandEnglishContractions;
  let expected = tokens(reference, dominantLanguage, expand);
  let actual = tokens(heardTranscript, dominantLanguage, expand);
  const expectedForms = alignWordBoundaries
    ? englishRecallWordForms(reference, expand)
    : expected;
  const actualForms = alignWordBoundaries
    ? englishRecallWordForms(heardTranscript, expand)
    : actual;
  // Revisions v3 and v4 refuse vacuous comparisons: when article and stopword
  // filtering empties both sides, compare the unfiltered segmentation so an
  // article-only line versus silence is incorrect while the same article on
  // both sides stays exact.
  if ((v3 || v4) && expected.length === 0 && actual.length === 0) {
    const rawExpected = rawTokens(reference, dominantLanguage, expand);
    const rawActual = rawTokens(heardTranscript, dominantLanguage, expand);
    if (rawExpected.length === 0) {
      // No meaningful reference remains: refuse rather than score an empty
      // comparison as a match.
      return {
        correct: false,
        matchKind: "none",
        heardTranscript,
        matched: [],
        missing: [],
        extra: [],
        substituted: [],
        policyRevision,
      };
    }
    expected = rawExpected;
    actual = rawActual;
    // The filtered word-form arrays no longer index these unfiltered tokens.
    alignWordBoundaries = false;
  }
  const distance = Array.from({ length: expected.length + 1 }, (_, left) =>
    Array.from({ length: actual.length + 1 }, (_, right) =>
      left === 0 ? right : right === 0 ? left : 0,
    ),
  );
  for (let left = 1; left <= expected.length; left += 1) {
    for (let right = 1; right <= actual.length; right += 1) {
      const row = distance[left];
      if (row === undefined) continue;
      row[right] =
        expected[left - 1] === actual[right - 1]
          ? (distance[left - 1]?.[right - 1] ?? 0)
          : 1 +
            Math.min(
              distance[left - 1]?.[right] ?? 0,
              row[right - 1] ?? 0,
              distance[left - 1]?.[right - 1] ?? 0,
            );
      if (alignWordBoundaries) {
        const joinedExpected = joinedTokenSpan(
          expectedForms,
          left,
          actualForms[right - 1] as string,
        );
        const joinedActual = joinedTokenSpan(
          actualForms,
          right,
          expectedForms[left - 1] as string,
        );
        if (joinedExpected > 0) {
          row[right] = Math.min(
            row[right] as number,
            distance[left - joinedExpected]?.[right - 1] ?? 0,
          );
        }
        if (joinedActual > 0) {
          row[right] = Math.min(
            row[right] as number,
            distance[left - 1]?.[right - joinedActual] ?? 0,
          );
        }
        if (
          splitParticiples &&
          isSplitParticiple(
            actualForms,
            right,
            expectedForms[left - 1] as string,
          )
        ) {
          row[right] = Math.min(
            row[right] as number,
            distance[left - 1]?.[right - SPLIT_PARTICIPLE_WORDS] ?? 0,
          );
        }
      }
    }
  }
  const matched: StudyTokenPositionV2[] = [];
  const missing: StudyTokenPositionV2[] = [];
  const extra: string[] = [];
  const substituted: StudyTokenSubstitutionV2[] = [];
  // What was heard, with each split participle read as the word it stands for.
  const heard = [...actual];
  let left = expected.length;
  let right = actual.length;
  while (left > 0 || right > 0) {
    if (alignWordBoundaries && left > 0 && right > 0) {
      const joinedExpected = joinedTokenSpan(
        expectedForms,
        left,
        actualForms[right - 1] as string,
      );
      const joinedActual = joinedTokenSpan(
        actualForms,
        right,
        expectedForms[left - 1] as string,
      );
      if (
        joinedExpected > 0 &&
        distance[left]?.[right] === distance[left - joinedExpected]?.[right - 1]
      ) {
        for (
          let position = left - 1;
          position >= left - joinedExpected;
          position -= 1
        ) {
          matched.push({ token: expected[position] as string, position });
        }
        left -= joinedExpected;
        right -= 1;
        continue;
      }
      if (
        joinedActual > 0 &&
        distance[left]?.[right] === distance[left - 1]?.[right - joinedActual]
      ) {
        matched.push({
          token: expected[left - 1] as string,
          position: left - 1,
        });
        left -= 1;
        right -= joinedActual;
        continue;
      }
    }
    if (
      left > 0 &&
      right > 0 &&
      expected[left - 1] === actual[right - 1] &&
      distance[left]?.[right] === distance[left - 1]?.[right - 1]
    ) {
      matched.push({ token: expected[left - 1] as string, position: left - 1 });
      left -= 1;
      right -= 1;
    } else if (
      splitParticiples &&
      alignWordBoundaries &&
      left > 0 &&
      right > 0 &&
      isSplitParticiple(
        actualForms,
        right,
        expectedForms[left - 1] as string,
      ) &&
      distance[left]?.[right] ===
        distance[left - 1]?.[right - SPLIT_PARTICIPLE_WORDS]
    ) {
      matched.push({ token: expected[left - 1] as string, position: left - 1 });
      heard.splice(
        right - SPLIT_PARTICIPLE_WORDS,
        SPLIT_PARTICIPLE_WORDS,
        expected[left - 1] as string,
      );
      left -= 1;
      right -= SPLIT_PARTICIPLE_WORDS;
    } else if (
      left > 0 &&
      right > 0 &&
      distance[left]?.[right] === 1 + (distance[left - 1]?.[right - 1] ?? 0)
    ) {
      substituted.push({
        expected: { token: expected[left - 1] as string, position: left - 1 },
        heard: actual[right - 1] as string,
      });
      left -= 1;
      right -= 1;
    } else if (
      left > 0 &&
      distance[left]?.[right] === 1 + (distance[left - 1]?.[right] ?? 0)
    ) {
      missing.push({ token: expected[left - 1] as string, position: left - 1 });
      left -= 1;
    } else {
      extra.push(actual[right - 1] as string);
      right -= 1;
    }
  }
  matched.reverse();
  missing.reverse();
  extra.reverse();
  substituted.reverse();
  const exact =
    missing.length === 0 && extra.length === 0 && substituted.length === 0;
  // Revisions v3 and v4 refuse phonetic acceptance when a negation or
  // numeric token was substituted, inserted or dropped: those changes alter
  // what the line says, and the phonetic budget must never absorb them.
  const meaningChanged =
    (v3 || v4) &&
    (missing.some(({ token }) => isMeaningChangingStudyToken(token)) ||
      extra.some(isMeaningChangingStudyToken) ||
      substituted.some(
        ({ expected: mismatch, heard }) =>
          isMeaningChangingStudyToken(mismatch.token) ||
          isMeaningChangingStudyToken(heard),
      ));
  const phonetic =
    !exact &&
    english &&
    (policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V2 ||
      policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V3 ||
      policyRevision === STUDY_TRANSCRIPT_GRADER_POLICY_V4 ||
      v5)
      ? phoneticStreamSimilarity(expected, heard)
      : null;
  // Ported calibration: the floor accepts short inflection/fragmentation errors,
  // while the cap prevents long lines from absorbing semantic substitutions.
  const phoneticBudget =
    phonetic === null
      ? 0
      : Math.max(2, Math.min(Math.floor(0.15 * phonetic.length), 4));
  // Revision v4 bounds whole-word drift: inflection and fragmentation stay
  // acceptable, but the unmatched added and missing tokens together may not
  // reach three phones, so a single inserted or deleted short word can no
  // longer ride the phonetic budget. The weight uses the same primitive as
  // the stream comparison.
  const unmatchedPhoneWeight = v4
    ? [...missing.map(({ token }) => token), ...extra].reduce(
        (sum, token) => sum + tokenPhoneCount(token),
        0,
      )
    : 0;
  const matchKind: StudyTranscriptMatchKind = exact
    ? "exact"
    : phonetic?.available === true &&
        phonetic.distance <= phoneticBudget &&
        !meaningChanged &&
        // V5 normalization can expose an omission that the short-phone budget
        // previously absorbed. After article filtering and span alignment,
        // every remaining missing token is meaningful. Historical revisions
        // retain their original acceptance behavior.
        (!v5 || missing.length === 0) &&
        unmatchedPhoneWeight < 3
      ? "phonetic"
      : "none";
  // Revision v2 cleared the diff on phonetic acceptance; v3 keeps it so the
  // learner sees what changed even on an accepted near-match.
  const clearDiff = matchKind === "phonetic" && !v3 && !v5;
  return {
    correct: matchKind !== "none",
    matchKind,
    heardTranscript,
    matched: clearDiff ? [] : matched,
    missing: clearDiff ? [] : missing,
    extra: clearDiff ? [] : extra,
    substituted: clearDiff ? [] : substituted,
    policyRevision,
  };
};

export const gradeEnglishTranscriptV2 = (
  reference: string,
  heardTranscript: string,
) =>
  gradeTranscriptV2(
    reference,
    heardTranscript,
    "en",
    STUDY_TRANSCRIPT_GRADER_POLICY_V2,
  );

export const gradeEnglishTranscriptV3 = (
  reference: string,
  heardTranscript: string,
) =>
  gradeTranscriptV2(
    reference,
    heardTranscript,
    "en",
    STUDY_TRANSCRIPT_GRADER_POLICY_V3,
  );

export const gradeEnglishTranscriptV4 = (
  reference: string,
  heardTranscript: string,
) =>
  gradeTranscriptV2(
    reference,
    heardTranscript,
    "en",
    STUDY_TRANSCRIPT_GRADER_POLICY_V4,
  );

export const gradeEnglishTranscriptV5 = (
  reference: string,
  heardTranscript: string,
) =>
  gradeTranscriptV2(
    reference,
    heardTranscript,
    "en",
    STUDY_TRANSCRIPT_GRADER_POLICY_V5,
  );
