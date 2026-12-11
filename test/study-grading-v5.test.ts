import test from "node:test";
import assert from "node:assert/strict";
import {
  gradeEnglishTranscriptV4 as v4,
  gradeEnglishTranscriptV5 as v5,
  gradeTranscriptV2,
  STUDY_TRANSCRIPT_GRADER_POLICY_V5,
} from "../packages/study/transcript-grading.ts";
import { assessStudySpokenRerecord } from "../packages/study/spoken-rerecord.ts";
import {
  studyGraderAt,
  validateStudyGraderActivation,
  STUDY_SCORING_POLICY_V5_HASH,
} from "../packages/study/grader-revision.ts";
import { STUDY_SCORING_POLICY_HASH } from "../packages/protocol/learning-results-v3.ts";

test("v5 accepts dropped-g and wanna equivalents without rewriting historical v4", () => {
  for (const [reference, heard] of [
    ["I got nothin'", "I got nothing"],
    ["Nothin’ can stop us", "Nothing can stop us"],
    ["I wanna dance", "I want to dance"],
    ["I'm walkin' home", "I am walking home"],
    ["Runnin' past somethin'", "Running past something"],
  ]) {
    assert.equal(v5(reference, heard).correct, true, reference);
    assert.equal(v5(heard, reference).correct, true, reference);
  }
  assert.equal(v4("I got nothin'", "I got nothing").correct, false);
  assert.equal(v4("I wanna dance", "I want to dance").correct, false);
  for (const [reference, heard] of [
    ["Nothing can stop us", "Something can stop us"],
    ["I wanna dance", "I do not want to dance"],
    ["I want two", "I want three"],
    ["Nothin'", ""],
    ["Within thin walls", "With thing walls"],
  ])
    assert.equal(
      v5(reference, heard).correct,
      false,
      `${reference} / ${heard}`,
    );
  assert.equal(
    gradeTranscriptV2(
      "wanna",
      "want to",
      "fr",
      STUDY_TRANSCRIPT_GRADER_POLICY_V5,
    ).correct,
    false,
  );
});

test("v5 hears a dropped-g word that a provider split into its stem and a small word", () => {
  const blues = "Those jazzin' blues are driving me insane";
  for (const [reference, heard] of [
    [blues, "Those jazz and blues are driving me insane"],
    [blues, "Those jazz in blues are driving me insane"],
    [blues, "Those jazz and blues are drive in me insane"],
    ["Those jazzing blues", "Those jazz and blues"],
    ["Runnin’ down the road", "Run and down the road"],
    ["Walkin' and talkin'", "Walk in and talk in"],
    ["Hopin' for a letter", "Hope and for a letter"],
    ["Hoppin' down the road", "Hop and down the road"],
    ["Leavin' and changin'", "Leave and and change in"],
    ["Puttin' on the style", "Put in on the style"],
    ["Beginnin' to see", "Begin and to see"],
    ["Openin' the door", "Open and the door"],
    ["Arguin' all night", "Argue and all night"],
    ["Goin' home and bein' free", "Go in home and be in free"],
    [
      "There's nothin' to them but that blue refrain",
      "There's nothing to them but that blue refrain",
    ],
  ] as const) {
    const grade = v5(reference, heard);
    assert.equal(grade.matchKind, "exact", `${reference} / ${heard}`);
    assert.deepEqual(grade.missing, []);
    assert.deepEqual(grade.extra, []);
  }
  // Historical v4 results keep the grade they were given.
  for (const reference of [blues, blues.replace("jazzin'", "jazzing")])
    assert.equal(
      v4(reference, "Those jazz and blues are driving me insane").correct,
      false,
    );

  // A different word that shares the participle's stem is still the wrong word.
  for (const [sung, said] of [
    ["hopin'", "hop"],
    ["hoppin'", "hope"],
    ["starin'", "star"],
    ["starrin'", "stare"],
    ["ridin'", "rid"],
    ["winnin'", "wine"],
    ["pinin'", "pin"],
    ["bitin'", "bit"],
    ["doin'", "doe"],
    ["dyin'", "dye"],
    ["singin'", "singe"],
    ["breathin'", "breath"],
    ["pastin'", "past"],
    ["rangin'", "rang"],
    ["evenin'", "even"],
    ["buttin'", "but"],
  ] as const)
    for (const ending of ["and", "in"]) {
      const written = sung.replace("'", "g");
      for (const word of [sung, written])
        assert.equal(
          v5(
            `I was ${word} all day long`,
            `I was ${said} ${ending} all day long`,
          ).correct,
          false,
          `${word} / ${said} ${ending}`,
        );
    }

  // Neither the rest of the line nor the word itself is graded more loosely.
  for (const [reference, heard] of [
    [blues, "Those jazz and blues are not driving me insane"],
    [blues, "Those jazz and 2 blues are driving me insane"],
    [blues, "Those jazz and blues are driving insane"],
    [blues, "Those jazz and blues are driving me wild"],
    [blues, "Those rock and blues are driving me insane"],
    [blues, "Those jazz or blues are driving me insane"],
    [blues, "Those jazz and and blues are driving me insane"],
    ["There's nothin' to them", "There's not in to them"],
    ["There's nothin' to them", "There's noth and to them"],
    ["Notin' the time", "Not in the time"],
    ["Teasin' me", "Teas and me"],
    ["Bein' free", "Bee and free"],
    ["Rock and roll", "Rockin' roll"],
    ["Bring the thunder", "Br and the thunder"],
  ] as const)
    assert.equal(
      v5(reference, heard).correct,
      false,
      `${reference} / ${heard}`,
    );
  // The rule is English, and belongs to this revision alone.
  assert.equal(
    gradeTranscriptV2(
      "jazzing",
      "jazz and",
      "fr",
      STUDY_TRANSCRIPT_GRADER_POLICY_V5,
    ).correct,
    false,
  );
});

test("v5 normalization never lets a meaningful omitted word use the phonetic budget", () => {
  for (const [reference, heard] of [
    ["We wanna go home", "We want to home"],
    ["I wanna know", "I want to"],
    ["We want to go home", "We wanna home"],
    ["I wanna see you", "I want to you"],
    ["I wanna dance", "I want dance"],
  ]) {
    const grade = v5(reference, heard);
    assert.equal(grade.correct, false, `${reference} / ${heard}`);
    assert.ok(grade.missing.length > 0);
  }
  // Deliberate historical acceptance is frozen, not silently hardened.
  assert.equal(v4("I want to know", "I want to").correct, true);
  assert.equal(v5("I wanna know", "I want to know").correct, true);
  assert.equal(
    v5("I wanna see the light", "I want to see light").correct,
    true,
  );
});

test("centralized rerecord thresholds protect negations and numbers and retain confident language evidence", () => {
  const assess = (
    reference: string,
    heard: string,
    language = "en",
    confidence = 0.99,
  ) =>
    assessStudySpokenRerecord({
      grade: v5(reference, heard),
      expectedLanguage: "en",
      detectedLanguage: language,
      detectedLanguageConfidence: confidence,
    });
  assert.equal(
    assess(
      "We let them sing the song until dawn",
      "We let them really sing the song until dawn",
    ).candidateReason,
    "single_insertion",
  );
  assert.equal(
    assess("We let them sing the song until dawn", "Unrelated voice")
      .candidateReason,
    "low_voice_overlap",
  );
  assert.equal(
    assess(
      "We let them sing the song until dawn",
      "We let them sing song until dawn",
      "fr",
      0.8,
    ).candidateReason,
    null,
  ); // accepted matches never re-record
  assert.equal(
    assess(
      "We let them sing the song until dawn",
      "We never let them sing the song until dawn",
    ).candidateReason,
    null,
  );
  assert.equal(
    assess(
      "We let them sing the song until dawn",
      "We let two them sing the song until dawn",
    ).candidateReason,
    null,
  );
  assert.equal(
    assess(
      "We let them sing the song until dawn",
      "We let them hear the tune till morning",
      "fr",
      0.8,
    ).candidateReason,
    "language_mismatch",
  );
});

test("activation uses exact period boundary and changes the policy hash prospectively", () => {
  const activation = {
    schema: "pirate.study-grader-activation/1" as const,
    revision: STUDY_TRANSCRIPT_GRADER_POLICY_V5,
    epochStartS: 1793552400,
    periodSeconds: 86400,
    effectivePeriod: 4,
    effectiveAtMs: (1793552400 + 4 * 86400) * 1000,
  };
  assert.equal(
    studyGraderAt(activation.effectiveAtMs - 1, activation),
    "script_aware_token_phonetic_v4",
  );
  assert.equal(
    studyGraderAt(activation.effectiveAtMs, activation),
    STUDY_TRANSCRIPT_GRADER_POLICY_V5,
  );
  assert.equal(
    studyGraderAt(activation.effectiveAtMs),
    "script_aware_token_phonetic_v4",
  );
  assert.throws(
    () =>
      validateStudyGraderActivation({
        ...activation,
        effectiveAtMs: activation.effectiveAtMs + 1,
      }),
    /activation_invalid/,
  );
  assert.notEqual(STUDY_SCORING_POLICY_V5_HASH, STUDY_SCORING_POLICY_HASH);
});
