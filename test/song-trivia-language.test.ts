// Reordering a translated choice must preserve its answer. Mixing a stale
// quiz, wrong recording or writing system into the current revision must fail.
import assert from "node:assert/strict";
import test from "node:test";
import { prepareTranslation, prepareLanguages, translationPreview } from "../services/song-trivia-translation.ts";
import { preparedLanguages, selectTrivia, validTrivia, type VersionedTrivia } from "../packages/community/song-trivia.ts";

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
// Translation must bind every choice, retain the key across independent
// orderings and prevent unverified, stale or partial copies from appearing.
test("an explicit prepared language gets one translation and one independent alignment check", async () => {
  const calls: string[] = [];
  const translated = await prepareTranslation(english, "zh-Hans", async request => {
    calls.push(request.stage);
    const text = request.messages[1].content;
    assert.doesNotMatch(text, /answer|referentId|songId|choiceIds|rev-a|paper|annotationId|evidence/);
    const { items, language } = JSON.parse(text);
    assert.equal(language, "zh-Hans");
    assert.equal(items.length, 1);
    const q = items[0];
    const before = english.questions[0];
    const after = chinese.questions[0];
    if (request.stage === "translate") {
      assert.deepEqual(q.choices, before.choices);
      return { items: [{ index: 0, prompt: after.prompt, explanation: after.explanation, choices: ["喝咖啡", "乘车", "避雨", "吃饭"] }] };
    }
    const reference: string[] = q.english.choices;
    const local: string[] = q.translated.choices;
    assert.notDeepEqual(reference, before.choices);
    assert.notDeepEqual(local, ["喝咖啡", "乘车", "避雨", "吃饭"]);
    const dictionary: Record<string, string> = { "乘车": "A bus trip", "避雨": "Shelter", "吃饭": "A meal", "喝咖啡": "Coffee" };
    return { items: [{
      index: 0, issue: "none", answer: "ABCD"[local.indexOf("喝咖啡")],
      matches: local.map(word => "ABCD"[reference.indexOf(dictionary[word])]),
    }] };
  });
  assert.deepEqual(calls, ["translate", "check"]);
  assert.ok(translated);
  const q = translated.questions[0];
  assert.equal(q.choices[q.answer], "喝咖啡");
  assert.equal(q.answerId, english.questions[0].answerId);
  assert.equal(selectTrivia(english, [translated], ["zh-CN"]), translated);
  assert.equal(await prepareTranslation(english, "zh-Hans", async () => assert.fail("No translation needed"), translated)
    .then(copy => copy?.questions[0].explanation), q.explanation);
});

test("failed or absent translation requests leave the master alone and never retry uncertain charges", async () => {
  for (const unsupported of ["en", "zh-TW", "", "ru-RU"]) {
    assert.equal(await prepareTranslation(english, unsupported, async () => assert.fail()), undefined);
  }
  const item = { index: 0, prompt: "Что означает пустой ящик?", explanation: "Хлеб ещё в печи.",
    choices: ["Выпить кофе", "Сесть в автобус", "Укрыться от дождя", "Пообедать"] };
  for (const broken of [
    { ...item, index: 1 }, { ...item, prompt: english.questions[0].prompt }, { ...item, explanation: "Смотри https://example.org" },
    { ...item, choices: ["Кофе", "кофе!", "Дождь", "Обед"] }, { ...item, choices: item.choices.slice(1) },
  ]) {
    const result = await prepareTranslation(english, "ru", async request => {
      assert.equal(request.stage, "translate");
      return { items: [broken] };
    });
    assert.equal(result, undefined);
  }
  for (const issue of ["none", "meaning", "clue", "language", "explanation"]) {
    const result = await prepareTranslation(english, "ru", async request => request.stage === "translate"
      ? { items: [item] } : { items: [{ index: 0, issue, answer: "A", matches: ["A", "A", "B", "B"] }] });
    assert.equal(result, undefined);
  }
  let attempts = 0;
  await assert.rejects(prepareTranslation(english, "ru", async () => {
    attempts++;
    throw new Error("Unknown cost");
  }), /Unknown cost/);
  assert.equal(attempts, 1);
  assert.equal(english.language, "en");
});
test("a quote covers only requested languages and an interrupted call stops the batch", async () => {
  assert.deepEqual(translationPreview([]), { languages: [], maxCalls: 0 });
  assert.equal(translationPreview(["zh-Hans", "ru", "ja"]).maxCalls, 6);
  assert.throws(() => translationPreview(["ja", "ja"]));
  assert.throws(() => translationPreview(["fr"]));
  const empty = await prepareLanguages(english, [], async () => assert.fail());
  assert.equal(empty.versions.length, 0);
  let count = 0;
  const interrupted = await prepareLanguages(english, ["zh-Hans", "ru", "ja"], async request => {
    count++;
    const { language } = JSON.parse(request.messages[1].content);
    assert.equal(language, "ru");
    throw new Error("Uncertain cost");
  }, [chinese]);
  assert.deepEqual(interrupted.versions, [chinese]);
  assert.equal(interrupted.stoppedAt, "ru");
  assert.equal(count, 1);
});
test("the checker must independently match Japanese choices and solve the right answer", async () => {
  for (const fault of ["none", "swapped", "wrong answer", "meaning", "language"]) {
    const choices = ["コーヒーを飲む", "バスに乗る", "雨宿りする", "食事をする"];
    const version = await prepareTranslation(english, "ja", async request => {
      if (request.stage === "translate") return { items: [{
        index: 0, prompt: "空の箱は何をする時間があるという合図ですか？", choices, explanation: "パンはまだ焼き上がっていません。",
      }] };
      const [q] = JSON.parse(request.messages[1].content).items;
      const local: string[] = q.translated.choices;
      const matches = local.map(text => "ABCD"[q.english.choices.indexOf(english.questions[0].choices[choices.indexOf(text)])]);
      if (fault === "swapped") [matches[1], matches[2]] = [matches[2], matches[1]];
      return { items: [{
        index: 0, issue: fault === "meaning" || fault === "language" ? fault : "none",
        answer: "ABCD"[local.indexOf(choices[fault === "wrong answer" ? 1 : 0])], matches,
      }] };
    });
    assert.equal(version?.language, fault === "none" ? "ja" : undefined);
  }
});
test("short shared terms survive translation, while labels, wrong scripts and English filler stop before checking", async () => {
  const master = { ...english, questions: [{
    ...english.questions[0], prompt: "Who ends the debate in the annotation's reading of 鶴の一声?",
    choices: ["The youngest member", "The host", "The signer", "DJ"],
    explanation: "A younger voice settles the debate.",
  }] };
  const item = {
    index: 0, prompt: "注释中提到的「鶴の一声」指谁平息了争论？",
    choices: ["最年轻的成员", "主持人", "签字人", "DJ"], explanation: "一位年轻成员的话结束了争论。",
  };
  let stages = 0;
  const result = await prepareLanguages(master, ["zh-Hans"], async request => {
    stages++;
    if (request.stage === "translate") return { items: [item] };
    return { items: [] };
  });
  assert.equal(stages, 2);
  assert.deepEqual(result.failures, [{ language: "zh-Hans", reason: "invalid_check" }]);
  for (const [language, change] of [
    ["ja", { prompt: "谁平息了争论？" }],
    ["zh-Hans", { prompt: "注释中提到的「鶴の一言」指谁平息了争论？" }],
    ["zh-Hans", { prompt: "Who ends the debate in this note 沙？" }],
    ["zh-Hans", { explanation: "选项 A 的观点是正确的。" }],
    ["zh-Hans", { explanation: "选项A的观点是正确的。" }],
    ["zh-Hans", { explanation: "一位年轻成员结束了争论。 " }],
    ["zh-Hans", { explanation: "一位年轻成员结束了争论。{{name}}" }],
    ...["① 最年轻的成员", "A. 最年轻的成员", "(A) 最年轻的成员"].map(label =>
      ["zh-Hans", { choices: [label, ...item.choices.slice(1)] }] as const),
  ] as const) {
    const failed = await prepareLanguages(master, [language], async request => {
      assert.equal(request.stage, "translate");
      return { items: [{ ...item, ...change }] };
    });
    assert.deepEqual(failed.failures, [{ language, reason: "invalid_text" }]);
  }
});
test("short media terms and Russian prose are not option labels, including before a language check", async () => {
  const media = { ...english, questions: [{ ...english.questions[0], choices: ["Coffee", "FM radio", "R&B", "MP3"] }] };
  for (const [language, prompt, choices, explanation] of [
    ["ja", "どの音が最後に聞こえますか？", ["コーヒー", "ラジオ", "R&B", "MP3"], "最後に聞こえる音です。"],
    ["zh-Hans", "最后能听见什么声音？", ["咖啡", "FM电台", "R&B", "MP3"], "这是最后听到的声音。"],
    ["ru", "Что слышно в конце?", ["Кофе", "Радио", "R&B", "MP3"], "Звучит другой вариант в последнем куплете."],
  ] as const) {
    const result = await prepareLanguages(media, [language], async request => request.stage === "translate"
      ? { items: [{ index: 0, prompt, choices, explanation }] } : { items: [] });
    assert.deepEqual(result.failures, [{ language, reason: "invalid_check" }]);
  }
});

test("Spanish leads the suggestions without opting anyone in or adding a fourth translation", async () => {
  assert.deepEqual(preparedLanguages.map(item => item.code), ["es", "ru", "zh-Hans", "ja"]);
  assert.deepEqual(translationPreview(), { languages: [], maxCalls: 0 });
  assert.deepEqual(translationPreview(["es", "ru", "zh-Hans"]), { languages: ["es", "ru", "zh-Hans"], maxCalls: 6 });
  assert.throws(() => translationPreview(["es", "ru", "zh-Hans", "ja"]));
  assert.equal(translationPreview(["ja", "es"]).maxCalls, 4);
  assert.throws(() => translationPreview(["es-MX"]));
  assert.equal(selectTrivia(english, [], ["es-MX"]), english);
  const choices = ["Tomar café", "Ir en autobús", "Buscar refugio", "Comer"];
  const item = { index: 0, prompt: "¿Para qué queda tiempo según la caja vacía?",
    choices, explanation: "La primera tanda de pan sigue en el horno." };
  const calls: string[] = [];
  const result = await prepareLanguages(english, ["es"], async request => {
    calls.push(request.stage);
    const { language, items } = JSON.parse(request.messages[1].content);
    assert.equal(language, "es");
    if (request.stage === "translate") return { items: [item] };
    const local: string[] = items[0].translated.choices;
    const reference: string[] = items[0].english.choices;
    const meaning: Record<string, string> = {
      "Tomar café": "Coffee", "Ir en autobús": "A bus trip", "Buscar refugio": "Shelter", "Comer": "A meal",
    };
    return { items: [{ index: 0, issue: "none", answer: "ABCD"[local.indexOf("Tomar café")],
      matches: local.map(text => "ABCD"[reference.indexOf(meaning[text])]) }] };
  });
  assert.deepEqual(calls, ["translate", "check"]);
  assert.deepEqual(result.failures, []);
  const version = result.versions[0];
  assert.equal(version.language, "es");
  assert.equal(version.questions[0].answerId, "coffee");
  assert.equal(selectTrivia(english, result.versions, ["es-MX"]), version);
  assert.equal(selectTrivia(english, result.versions, [], "es-ES"), version);
  assert.equal(selectTrivia(english, result.versions, ["en", "es"]), english);
  for (const change of [
    { prompt: "¿What does the empty crate mean?" }, { explanation: "La respuesta correcta es la A." },
    { explanation: "La opción B es correcta." }, { explanation: "パンはまだ焼き上がっていません。" },
    { choices: ["A. Café", ...choices.slice(1)] },
  ]) {
    const bad = await prepareLanguages(english, ["es"], async request => {
      assert.equal(request.stage, "translate");
      return { items: [{ ...item, ...change }] };
    });
    assert.deepEqual(bad.failures, [{ language: "es", reason: "invalid_text" }]);
  }
});

test("Spanish keeps shared words, song titles and ordinary prepositions through the independent check", async () => {
  const choices = ["Radio", "Hotel", "What We Left Behind", "Piano"];
  const master = { ...english, questions: [{ ...english.questions[0], choices,
    prompt: "What brings back the memory in The Last Train?",
    explanation: "The broadcast is a response to an earlier goodbye." }] };
  const result = await prepareTranslation(master, "es", async request => {
    if (request.stage === "translate") return { items: [{
      index: 0, prompt: "¿Qué evoca el recuerdo en The Last Train?", choices,
      explanation: "La emisión es una respuesta a una despedida anterior.",
    }] };
    const [q] = JSON.parse(request.messages[1].content).items;
    const local: string[] = q.translated.choices;
    return { items: [{ index: 0, issue: "none", answer: "ABCD"[local.indexOf("Radio")],
      matches: local.map(text => "ABCD"[q.english.choices.indexOf(text)]) }] };
  });
  assert.ok(result);
  assert.equal(result.questions[0].choices[result.questions[0].answer], "Radio");
});
