// Reordering a translated choice must preserve its answer. Mixing a stale
// quiz, wrong recording or writing system into the current revision must fail.
import assert from "node:assert/strict";
import test from "node:test";
import { selectTrivia, validTrivia, type VersionedTrivia } from "../packages/community/song-trivia.ts";

const english: VersionedTrivia = {
  songId: 7, language: "en", revision: "rev-a",
  questions: [{
    id: "paper", choiceIds: ["coffee", "bus", "rain", "meal"], answerId: "coffee",
    prompt: "What does the empty crate leave time for?", choices: ["Coffee", "A bus trip", "Shelter", "A meal"],
    answer: 0, explanation: "The first batch is still baking.", referentId: 4,
  }],
};
const chinese: VersionedTrivia = {
  ...english, language: "zh-Hans",
  questions: [{
    ...english.questions[0], prompt: "空箱子意味着还有时间做什么？", choices: ["乘车", "避雨", "吃饭", "喝咖啡"],
    choiceIds: ["bus", "rain", "meal", "coffee"], answer: 3, explanation: "第一批面包还在烤。",
  }],
};

test("a prepared version can reorder choices while keeping the same answer, locale and current song revision", () => {
  assert.ok(validTrivia(chinese));
  assert.equal(selectTrivia(english, [chinese], ["zh-CN"]), chinese);
  assert.equal(selectTrivia(english, [chinese], ["zh"]), chinese);
  for (const locale of ["zh-CN", "zh", "ru-RU", "und"]) {
    assert.equal(validTrivia({ ...chinese, language: locale }), false);
  }
  assert.equal(selectTrivia(english, [chinese], ["ru", "ZH-sg"]), chinese);
  assert.equal(selectTrivia(english, [chinese], ["zh-Hans-TW"]), chinese);
  for (const locale of ["zh-TW", "zh-Hant-CN", "zh-MO", "zh-HK", "en-GB", "ja-JP", "not_valid"]) {
    assert.equal(selectTrivia(english, [chinese], [locale]), english);
  }
  assert.equal(selectTrivia(english, [chinese], ["en", "zh-CN"]), english);
  assert.equal(selectTrivia(english, [chinese], [], "zh-CN"), chinese);
  assert.equal(selectTrivia(english, [], ["zh-CN"]), english);
});

test("malformed and stale translations cannot override the English answer or cross versions", () => {
  const q = chinese.questions[0];
  for (const change of [
    { answer: 0 }, { choiceIds: ["coffee", "coffee", "rain", "meal"] }, { answerId: undefined }, { id: "" },
  ]) assert.equal(validTrivia({ ...chinese, questions: [{ ...q, ...change }] }), false);
  assert.equal(validTrivia({ ...chinese, questions: [q, q] }), false);
  assert.equal(validTrivia({ ...chinese, questions: [{ ...q, choices: ["Tea", "tea!", "Coffee", "Bread"] }] }), false);
  assert.equal(validTrivia({ ...chinese, language: "ru", questions: [{ ...q, explanation: "слово ".repeat(32).trim() }] }), true);
  assert.equal(validTrivia({ ...chinese, revision: undefined }), false);
  assert.equal(validTrivia({ ...chinese, language: "not_valid" }), false);
  for (const changed of [
    { ...chinese, revision: "rev-b" }, { ...chinese, songId: 8 },
    ...[{ answerId: "bus", answer: 0 }, { id: "changed" }, { referentId: 3 },
      { choiceIds: ["car", "rain", "meal", "coffee"] }].map(delta => ({ ...chinese, questions: [{ ...q, ...delta }] })),
  ]) {
    assert.equal(selectTrivia(english, [changed], ["zh-CN"]), english);
  }
});
