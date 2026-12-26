// A bad source, paid retry, cross-source verification, exposed evidence,
// position-dependent key or stale rejection would affect the whole quiz.
import assert from "node:assert/strict";
import test from "node:test";
import { validTrivia } from "../packages/community/song-trivia.ts";
import {
  englishQuiz, generateTrivia, previewTrivia, type Annotation, type Completion, type TriviaBatch,
} from "../services/song-trivia-generation.ts";

const ticket: Annotation = {
  songId: 7, referentId: 31, annotationId: 91, votes: 1, support: "artist",
  text: "The expired return ticket has no cash value. Keeping it makes the move feel reversible even though the narrator will never use it.",
};
const radio: Annotation = {
  ...ticket, referentId: 32, annotationId: 92, support: "community",
  text: "The red mark on the radio dial is not a storm warning. It marks a shared emergency frequency for two friends if the phones stop working.",
};
const source: TriviaBatch = { songId: 7, notes: [ticket, radio] };
const first = {
  id: 91, idea: "Reversible move", question: "In the annotation, why keep the expired ticket?",
  choices: ["To imagine going back", "To claim a late refund", "To recall a first trip", "To prove a past journey"],
  answer: "A", evidence: "makes the move feel reversible",
};
const second = {
  id: 92, idea: "Radio meeting point", question: "What does the annotation say the red mark on the dial identifies?",
  choices: ["A severe weather alert", "A backup meeting point", "A local music broadcast", "A nightly news bulletin"],
  answer: "B", evidence: "a shared emergency frequency",
};
const explanation = "The ticket lets the narrator imagine that the move could still be undone.";
const unused: Completion = async () => assert.fail("Unexpected model request");

test("source preview and generation both skip empty, weak, untrusted, mismatched or full sets for free", async () => {
  for (const notes of [
    [], [radio], [{ ...ticket, support: "verified" as const }], [{ ...ticket, songId: 8 }],
    [{ ...ticket, text: "Nice song." }], [radio, { ...ticket, support: "community" as const, votes: 0 }],
    [{ ...ticket, text: ticket.text + " https://example.org" }], [radio, { ...ticket, support: "excluded" as const }],
    [radio, { ...ticket, support: "verified" as const, votes: -1 }],
    [radio, { ...radio, annotationId: 93 }], [radio, { ...ticket, annotationId: 92 }],
  ]) {
    const batch = { songId: 7, notes };
    assert.equal(previewTrivia(batch).maxQuestions, 0);
    assert.deepEqual((await generateTrivia(batch, unused)).accepted, []);
  }
});

test("one batch produces independently verified, playable questions with no private notes or evidence", async () => {
  const stages: string[] = [];
  const result = await generateTrivia(source, async request => {
    stages.push(request.stage);
    const data = JSON.parse(request.messages[1].content);
    assert.equal(request.response_format.json_schema.strict, true);
    assert.doesNotMatch(JSON.stringify(request.response_format.json_schema.schema),
      /"(?:maxItems|minItems|minimum|maximum|exclusiveMinimum)":/u);
    if (request.stage === "write") {
      assert.deepEqual(data.notes.map((n: { id: number }) => n.id), [91, 92]);
      return { questions: [first, second] };
    }
    assert.deepEqual(Object.keys(data).sort(), ["choices", "note", "question"]);
    const a = data.note === ticket.text;
    assert.equal(data.note, a ? ticket.text : radio.text);
    assert.equal(data.question, a ? first.question : second.question);
    assert.notDeepEqual(data.choices, a ? first.choices : second.choices);
    const correct = a ? "To imagine going back" : "A backup meeting point";
    return {
      reason: "ok", answer: "ABCD"[data.choices.indexOf(correct)],
      evidence: a ? "Keeping it makes the move feel reversible" : "shared emergency frequency for two friends",
      explanation: a ? explanation : "The two friends could find one another by radio during a telephone outage.",
    };
  });
  assert.deepEqual(stages, ["write", "verify", "verify"]);
  assert.ok(validTrivia(result.quiz));
  assert.deepEqual(result.quiz.questions.map(q => q.choices[q.answer]), [first.choices[0], second.choices[1]]);
  assert.deepEqual(result.quiz.questions.map(q => q.referentId), [31, 32]);
  assert.equal(result.quiz.questions[0].explanation, explanation);
  assert.equal(result.quiz.language, "en");
  assert.ok(result.quiz.revision);
  for (const item of result.quiz.questions) {
    assert.ok(item.id && item.answerId && item.choiceIds);
    assert.equal(item.choiceIds[item.answer], item.answerId);
  }
  assert.equal(new Set(result.accepted.flatMap(row => row.choiceIds)).size, 8);
  assert.equal(new Set(result.accepted.map(row => row.id)).size, 2);
  assert.doesNotMatch(JSON.stringify(result), /shared emergency frequency|makes the move feel reversible/);
  assert.doesNotMatch(JSON.stringify(result.quiz), /contentHash|idea|evidence|votes/);
  const existing = result.accepted;
  assert.deepEqual(englishQuiz(7, existing), result.quiz);
  const more = await generateTrivia({ ...source, existing: [existing[0]] }, async request => {
    if (request.stage === "write") return { questions: [second] };
    const { choices } = JSON.parse(request.messages[1].content);
    return { answer: "ABCD"[choices.indexOf(second.choices[1])], reason: "ok", evidence: second.evidence,
      explanation: "The two friends could find one another by radio during a telephone outage." };
  });
  assert.equal(more.accepted.length, 1);
  assert.equal(more.quiz, undefined);
  assert.deepEqual(englishQuiz(7, [existing[0], ...more.accepted]), result.quiz);
  const revised = { ...existing[0], question: { ...existing[0].question, explanation: "A different explanation." } };
  const edited = englishQuiz(7, [revised, existing[1]]);
  assert.notEqual(edited.revision, result.quiz.revision);
  assert.notEqual(edited.questions[0].id, result.quiz.questions[0].id);
  assert.equal(edited.questions[1].id, result.quiz.questions[1].id);
  assert.throws(() => englishQuiz(9, existing));
  assert.throws(() => englishQuiz(7, [existing[0], existing[0]]));
  assert.equal(previewTrivia({ ...source, existing }).maxQuestions, 0);
  assert.equal(previewTrivia({ ...source, existing: [existing[0]] }).maxQuestions, 1);
  const next = { ...ticket, referentId: 88, annotationId: 99, text: ticket.text + " Another fact." };
  assert.equal(previewTrivia({ songId: 7, notes: [next], existing: [...existing, ...existing, existing[0]] }).maxQuestions, 0);
});

test("a writer overshoot keeps valid siblings and cannot increase the quoted solver count", async () => {
  let calls = 0;
  const result = await generateTrivia(source, async request => {
    ++calls;
    assert.equal(request.response_format.json_schema.schema.additionalProperties, false);
    if (request.stage === "write") {
      assert.partialDeepStrictEqual(request.response_format.json_schema.schema, {
        properties: { questions: { items: { additionalProperties: false } } },
      });
      return { questions: [first, second, first] };
    }
    const { choices, note } = JSON.parse(request.messages[1].content);
    const a = note === ticket.text;
    return { answer: "ABCD"[choices.indexOf(a ? first.choices[0] : second.choices[1])], reason: "ok",
      evidence: a ? first.evidence : second.evidence, explanation: a ? explanation : "The radio is a backup for the phones." };
  });
  assert.equal(result.accepted.length, 2);
  assert.equal(calls, 3);
});

test("line breaks in evidence and short, closely matched choices preserve a usable question", async () => {
  const text = "  " + ticket.text.replace("it makes", "it\r\n\tmakes") + "  ";
  const choices = ["To imagine returning home", "To seek a cash refund", "To recall a first trip", "To prove a past trip"];
  const result = await generateTrivia({ songId: 7, notes: [{ ...ticket, text }] }, async request => {
    if (request.stage === "write") return { questions: [{ ...first, choices }] };
    const data = JSON.parse(request.messages[1].content);
    assert.equal(data.note, ticket.text);
    return { reason: "ok", answer: "ABCD"[data.choices.indexOf(choices[0])], evidence: first.evidence, explanation };
  });
  assert.equal(result.accepted.length, 1);
});

test("invalid or repetitive siblings never reach a paid solver and do not remove a supported item", async () => {
  for (const bad of [
    { ...second, id: 444 }, { ...second, evidence: first.evidence }, { ...second, evidence: "is a storm warning" },
    { ...second, choices: [...second.choices, "Extra answer"] }, { ...second, idea: first.idea },
    { ...second, question: "Why is a backup meeting point on the dial?" },
    { ...second, choices: ["To imagine going back", "to imagine going back!", "Another choice", "Something else"] },
    { ...second, choices: ["A.", "The only answer of any conceivable length", "Yes", "No"] },
    { ...second, question: "<b>Where is the mark?</b>" }, null,
  ]) {
    let solves = 0;
    const result = await generateTrivia(source, async request => {
      if (request.stage === "write") return { questions: [first, bad] };
      ++solves;
      const data = JSON.parse(request.messages[1].content);
      assert.equal(data.note, ticket.text);
      return { answer: "ABCD"[data.choices.indexOf(first.choices[0])], reason: "ok", explanation, evidence: first.evidence };
    });
    assert.equal(solves, 1);
    assert.deepEqual(result.accepted.map(row => row.source.annotationId), [91]);
  }
});

test("reject ambiguous, unsupported, leaked or disagreeing answers without retrying the same revision", async () => {
  for (const fault of ["ambiguous", "bad_premise", "unsupported", "wrong", "quote", "position", "copy"]) {
    const batch = { songId: 7, notes: [ticket] };
    const result = await generateTrivia(batch, async request => {
      if (request.stage === "write") return { questions: [first] };
      const data = JSON.parse(request.messages[1].content);
      const reject = ["ambiguous", "bad_premise", "unsupported"].includes(fault);
      return {
        reason: reject ? fault : "ok",
        answer: reject ? "reject" : "ABCD"[data.choices.indexOf(first.choices[fault === "wrong" ? 1 : 0])],
        explanation: fault === "position" ? "This matches option A." : fault === "copy" ? ticket.text : explanation,
        evidence: fault === "quote" ? second.evidence : first.evidence,
      };
    });
    assert.equal(result.quiz, undefined);
    assert.equal(result.rejected.length, 1);
    assert.equal(previewTrivia({ ...batch, rejected: result.rejected }).maxQuestions, 0);
    const edited = { ...ticket, text: ticket.text + " The move was permanent." };
    assert.equal(previewTrivia({ songId: 7, notes: [edited], rejected: result.rejected }).maxQuestions, 1);
  }
});

test("a lone community result never starts an initial quiz, an empty or broken writer stops, and errors propagate once", async () => {
  for (const reply of [{ questions: [] }, { questions: [second] }, { questions: Array(13).fill(first) }, null]) {
    const result = await generateTrivia(source, async request => {
      assert.equal(request.stage, "write");
      return reply;
    });
    assert.equal(result.quiz, undefined);
  }
  const skipped = await generateTrivia(source, async () => ({ questions: [] }));
  assert.equal(skipped.rejected.length, 2);
  assert.equal(previewTrivia({ ...source, rejected: skipped.rejected }).maxCalls, 0);
  assert.equal(previewTrivia({ ...source, rejected: skipped.rejected, reconsider: [91] }).maxQuestions, 1);
  let calls = 0;
  await assert.rejects(generateTrivia(source, async () => {
    ++calls;
    throw new Error("Uncertain charge");
  }), /Uncertain charge/);
  assert.equal(calls, 1);
});
test("community sources need two passes to start, and identical drafts replay with the same option order", async () => {
  const batch = { songId: 7, notes: [{ ...ticket, support: "community" as const }, radio] };
  const orders: string[] = [];
  const solve: Completion = async request => {
    if (request.stage === "write") return { questions: [first, second] };
    const { note, choices } = JSON.parse(request.messages[1].content);
    const a = note === ticket.text;
    orders.push(choices.join(" "));
    return {
      answer: "ABCD"[choices.indexOf(a ? first.choices[0] : second.choices[1])], reason: "ok",
      explanation: a ? "Keeping the ticket makes the choice a little less final." : "The radio can stand in for a failed phone line.",
      evidence: a ? first.evidence : second.evidence,
    };
  };
  const one = await generateTrivia(batch, solve);
  const two = await generateTrivia(batch, solve);
  assert.equal(one.accepted.length, 2);
  assert.deepEqual(one, two);
  assert.deepEqual(orders.slice(0, 2), orders.slice(2));
  let calls = 0;
  const failed = await generateTrivia(batch, async request => {
    ++calls;
    return request.stage === "write" ? solve(request) :
      { answer: "reject", reason: "unsupported", evidence: "", explanation: "" };
  });
  assert.equal(calls, 2);
  assert.equal(failed.quiz, undefined);
});
test("a prompt and answer cannot reconstruct an annotation even when each uses shorter runs", async () => {
  const note = { ...ticket, text: "The thin rustle in the final minute comes from unfolding discarded ballots. Their late opening shows that the formal vote mattered very little." };
  const result = await generateTrivia({ songId: 7, notes: [note] }, async request => {
    assert.equal(request.stage, "write");
    return { questions: [{
      ...first, question: "According to the annotation, what produces the thin rustle in the final minute?",
      choices: ["Unfolding discarded ballots", "Sorting the evening mail", "Folding paper decorations", "Opening a fresh notebook"],
      evidence: "unfolding discarded ballots",
    }] };
  });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected[0].reason, "failed_check");
});
