// A sung line longer than one billing segment covers. Forced alignment
// stretches a word over the silence behind it, so such a word is cut first;
// a line that is really long is then divided between words. Everything here is
// a pure function of the published words and their one stored alignment, so
// every run, ticket and result of a song names the same lines. A line within
// the limit is never touched: its manifest, and so its results, stay as they were.
import type { Hex } from "viem";
import { hashJson } from "../community/common.ts";
import { check } from "../protocol/index.ts";
import type { ManifestLine, ManifestWord } from "../protocol/payments.ts";

/** How long a sung word is believed in a line that is too long. The letters
 * count for a line written without spaces, which is one long "word". */
const WORD_MS = 3000;
const LETTER_MS = 400;
/** A silence between words long enough to be a pause and not articulation. */
const PAUSE_MS = 300;

type LineIdentity = Pick<ManifestLine, "lineId" | "lineVersion">;
type TimedLine = Omit<ManifestLine, "ordinal">;

/** The occurrence ID of the words of a published line from `firstWord` on. */
export const linePartId = (
  line: LineIdentity,
  firstWord: number,
  words: number,
): Hex =>
  hashJson({
    schema: "pirate.karaoke.line-part/1",
    lineId: line.lineId,
    lineVersion: line.lineVersion,
    firstWord,
    words,
  });

function believed(word: ManifestWord): ManifestWord {
  const letters = word.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0,
    longest = Math.max(WORD_MS, letters * LETTER_MS);
  return { ...word, endMs: Math.min(word.endMs, word.startMs + longest) };
}

const spanMs = (words: readonly ManifestWord[]) =>
  words.at(-1)!.endMs - words[0]!.startMs;

/** Divides at the longest pause, else at the word boundary nearest the
 * middle, until every part fits. The earlier boundary wins a tie. */
function divided(words: ManifestWord[], maxMs: number): ManifestWord[][] {
  if (spanMs(words) <= maxMs) return [words];
  const middle = (words[0]!.startMs + words.at(-1)!.endMs) / 2;
  let at = 0,
    bestPause = -1,
    bestDistance = Infinity;
  for (let i = 1; i < words.length; i++) {
    const from = words[i - 1]!.endMs,
      to = words[i]!.startMs,
      pause = to - from >= PAUSE_MS ? to - from : 0,
      distance = Math.abs((from + to) / 2 - middle);
    // Both sides must last, or they could not be a line.
    if (spanMs(words.slice(0, i)) <= 0 || spanMs(words.slice(i)) <= 0) continue;
    if (pause > bestPause || (pause === bestPause && distance < bestDistance))
      [at, bestPause, bestDistance] = [i, pause, distance];
  }
  check(at > 0, "karaoke_line_too_long");
  return [
    ...divided(words.slice(0, at), maxMs),
    ...divided(words.slice(at), maxMs),
  ];
}

/** The published text of each part, whose words follow each other in it. */
function partTexts(text: string, parts: readonly ManifestWord[][]) {
  let cursor = 0;
  return parts.map((words) => {
    let start = -1;
    for (const word of words) {
      while (/\s/u.test(text[cursor] ?? "")) cursor++;
      check(text.startsWith(word.text, cursor), "invalid_timed_lyrics");
      if (start < 0) start = cursor;
      cursor += word.text.length;
    }
    return text.slice(start, cursor);
  });
}

/** The scored lines of one published line: itself unless it is too long. */
export function singableLines(line: TimedLine, maxMs: number): TimedLine[] {
  if (line.endMs - line.startMs <= maxMs) return [line];
  const words = line.words.map(believed),
    parts = divided(words, maxMs);
  if (parts.length === 1)
    return [{ ...line, endMs: words.at(-1)!.endMs, words }];
  const texts = partTexts(line.text, parts);
  let firstWord = 0;
  return parts.map((part, i) => {
    const lineId = linePartId(line, firstWord, part.length);
    firstWord += part.length;
    return {
      lineId,
      lineVersion: line.lineVersion,
      text: texts[i]!,
      startMs: part[0]!.startMs,
      endMs: part.at(-1)!.endMs,
      words: part,
    };
  });
}

/** Whether a part's words are its text, spaces aside: those between words, and
 * those in a label such as "[Chorus x2]", which the provider times as one word. */
function wordsMakeText(part: ManifestLine) {
  const compact = (value: string) => value.replace(/\s+/gu, "");
  return (
    typeof part.text === "string" &&
    part.text.length > 0 &&
    Array.isArray(part.words) &&
    part.words.length > 0 &&
    part.words.every((word) => typeof word?.text === "string" && word.text.trim()) &&
    compact(part.words.map((word) => word.text).join("")) === compact(part.text)
  );
}

/** Whether a song can be sung without the lines that its alignment gives no
 * length: three quarters of its published sung lines must remain. One rule for
 * making a song's manifest and for proving a result of it. */
export const enoughLines = (kept: number, published: number) =>
  kept > 0 && kept * 4 >= published * 3;

/** Whether scored lines are these published lines, in order, each whole or
 * completely divided as above, or left out while enough remain. */
export function linesOfPublished(
  published: readonly (LineIdentity & { text: string })[],
  scored: readonly ManifestLine[],
) {
  let next = 0,
    kept = 0;
  for (const line of published) {
    const whole = scored[next];
    if (!whole) break;
    if (whole.lineId === line.lineId) {
      if (whole.lineVersion !== line.lineVersion || whole.text !== line.text)
        return false;
      next++;
      kept++;
      continue;
    }
    // Neither the line nor its first part: left out. A line that is not
    // published here, or not in this place, then stays over at the end.
    if (
      !Array.isArray(whole.words) ||
      whole.lineId !== linePartId(line, 0, whole.words.length)
    )
      continue;
    kept++;
    const text = line.text.trim();
    let cursor = 0,
      firstWord = 0;
    while (cursor < text.length) {
      const part = scored[next++];
      while (/\s/u.test(text[cursor] ?? "")) cursor++;
      if (
        !part ||
        !wordsMakeText(part) ||
        part.lineVersion !== line.lineVersion ||
        part.lineId !== linePartId(line, firstWord, part.words.length) ||
        !text.startsWith(part.text, cursor)
      )
        return false;
      cursor += part.text.length;
      firstWord += part.words.length;
    }
  }
  return next === scored.length && enoughLines(kept, published.length);
}
