import { createHash } from "node:crypto";
import { z } from "zod";
import { validTrivia, type VersionedTrivia, type TriviaQuestion } from "../packages/community/song-trivia.ts";
import { completionRequest, draft, verdict } from "./song-trivia-prompts.ts";

/** The caller supplies screened, permitted prose from one confirmed recording.
 * Only explicit artist endorsement earns "artist". A badge earns "verified".
 * Never include lyrics, markup, account details, or raw provider objects. */
export interface Annotation {
  songId: number;
  referentId: number;
  annotationId: number;
  support: "artist" | "verified" | "community" | "excluded";
  votes: number;
  text: string;
}

interface Revision {
  songId: number;
  referentId: number;
  annotationId: number;
  contentHash: string;
}
export interface Accepted {
  id: string;
  choiceIds: string[];
  source: Revision;
  idea: string;
  question: TriviaQuestion;
}
export interface Rejection extends Revision {
  reason: string;
}
export interface TriviaBatch {
  songId: number;
  notes: readonly Annotation[];
  /** Include reserved slots for hidden items. */
  existing?: readonly Accepted[];
  rejected?: readonly Rejection[];
  /** Explicitly re-quoted skipped or ill-formatted drafts only. */
  reconsider?: readonly number[];
}
interface Result {
  accepted: Accepted[];
  rejected: Rejection[];
  /** Initial publication only. Merge visible items before versioning an update. */
  quiz?: VersionedTrivia;
}
export type Completion = (request: ReturnType<typeof completionRequest>) => Promise<unknown>;

const id = (n: number) => Number.isSafeInteger(n) && n > 0;
const normalize = (s: string) => s.normalize("NFC").replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replace(/\s+/gu, " ").trim();
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const position = /\b(?:[Oo]ption|[Cc]hoice|[Aa]nswer)\s+(?:is\s+)?[(]?[A-D]\b|\b(?:[Ff]irst|[Ss]econd|[Tt]hird|[Ff]ourth)\s+(?:choice|option|answer)\b/u;

function plain(text: string, max: number) {
  return typeof text === "string" && text.length <= max && text.trim() === text && !!fold(text) &&
    !/(?:https?:|www\.|@|[<>]|[\p{Cc}\p{Cf}])/iu.test(text);
}

function supported(note: string, evidence: string) {
  return plain(evidence, 200) && normalize(evidence).length >= 12 && normalize(note).includes(normalize(evidence));
}

function copied(note: string, text: string, count = 8) {
  const words = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const source = " " + words(note).join(" ") + " ";
  const output = words(text);
  for (let i = 0; i + count <= output.length; i++) {
    if (source.includes(" " + output.slice(i, i + count).join(" ") + " ")) return true;
  }
  return false;
}

// English writing heuristic. Ignore common question framing and short words
// so a paraphrase cannot simply split a copied claim across two fields.
const framing = new Set(("the and but for how what why this that from about did does say says annotation according " +
  "which who where are was with have into its their they were can has there not would rather interpretation suggest").split(" "));
function reconstructs(note: string, question: string, answer: string) {
  const words = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter(w => w.length > 2 && !framing.has(w)));
  const source = words(note), stem = words(question), key = words(answer);
  const both = new Set([...stem, ...key]);
  const hits = (terms: Set<string>) => [...terms].filter(w => source.has(w)).length;
  return hits(both) >= 7 && (hits(both) >= both.size * 0.8 || (hits(key) >= 4 && hits(key) >= key.size * 0.8));
}

const rank = { artist: 3, verified: 2, community: 1, excluded: 0 };
export function eligibleAnnotation(n: Annotation) {
  if (!id(n.referentId) || !id(n.annotationId) || !Number.isSafeInteger(n.votes) ||
      !plain(n.text, 1400) || !["artist", "verified", "community"].includes(n.support) ||
      n.votes < 0 || (n.support === "community" && n.votes === 0)) return false;
  const chars = n.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const spaced = n.text.split(/\s+/u).length;
  const unspaced = n.text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  return n.support === "artist" ? chars >= 45 || unspaced >= 25 :
    (n.text.length >= 100 && chars >= 65 && spaced >= 15) || unspaced >= 50;
}

export function annotationRevision(note: Annotation): Revision {
  const { songId, annotationId, referentId } = note;
  return { songId, annotationId, referentId, contentHash: hash(normalize(note.text)) };
}

/** A corrupt scan must never be interpreted as an empty song. Keep
 * disqualified notes here so updates can distinguish them from absences. */
export function indexAnnotations(songId: number, notes: readonly Annotation[]) {
  const known = new Map<number, Annotation>();
  for (const raw of notes) {
    if (raw.songId !== songId || !id(raw.annotationId) || !id(raw.referentId) ||
        typeof raw.text !== "string") return;
    // Preserve a too-long note as present. The per-note length check will
    // exclude it without dropping the remaining evidence for this song.
    const note = raw.text.length > 3000 ? raw : { ...raw, text: raw.text.replace(/[\t\r\n ]+/gu, " ").trim() };
    const other = known.get(note.annotationId);
    if (other && (other.referentId !== note.referentId || other.text !== note.text ||
        other.support !== note.support || other.votes !== note.votes)) return;
    known.set(note.annotationId, note);
  }
  return known;
}

export function selectedAnnotations({ songId, notes, existing = [], rejected = [], reconsider = [] }: TriviaBatch) {
  const pool: { note: Annotation; source: Revision }[] = [];
  const slots = 5 - existing.length;
  if (!id(songId) || slots <= 0 || existing.some(row => row.source.songId !== songId)) return pool;
  const known = indexAnnotations(songId, notes);
  if (!known) return pool;
  const used = existing.map(row => row.source);
  let bytes = 0;
  for (const note of [...known.values()].filter(eligibleAnnotation).sort((a, b) =>
    rank[b.support] - rank[a.support] || b.votes - a.votes || a.annotationId - b.annotationId)) {
    const source = annotationRevision(note);
    const { annotationId, referentId, contentHash } = source;
    if (used.some(r => r.referentId === referentId || r.annotationId === annotationId || r.contentHash === contentHash) ||
        rejected.some(r => r.songId === songId && r.annotationId === annotationId &&
          r.referentId === referentId && r.contentHash === contentHash &&
          !(reconsider.includes(annotationId) && ["skipped", "failed_check", "ambiguous", "bad_premise", "giveaway", "invalid_reply"].includes(r.reason)))) continue;
    const size = Buffer.byteLength(note.text);
    if (bytes + size > 6000) continue;
    bytes += size;
    used.push(source);
    pool.push({ note: { ...note }, source });
    if (pool.length >= Math.max(8, 2 * slots)) break;
  }
  return pool;
}

function limits(pool: ReturnType<typeof selectedAnnotations>, occupied: number) {
  const maxQuestions = occupied === 0 && pool.length === 1 && pool[0].note.support !== "artist"
    ? 0 : Math.min(pool.length, Math.max(0, 5 - occupied));
  return { maxQuestions, maxCalls: maxQuestions ? maxQuestions + 1 : 0 };
}

export function previewTrivia(batch: TriviaBatch) {
  return limits(selectedAnnotations(batch), batch.existing?.length ?? 0);
}

type Draft = z.infer<typeof draft>;
function usable(q: Draft, note: string) {
  if (reconstructs(note, q.question, q.choices["ABCD".indexOf(q.answer)]) || !plain(q.idea, 60) || !plain(q.question, 160) || !supported(note, q.evidence) ||
      copied(note, q.question) || position.test(q.question)) return false;
  if (q.choices.some(c => !plain(c, 80) || /^\p{Ll}|^\(?[A-D][.):]/u.test(c) ||
      fold(q.question).includes(fold(c)) || copied(note, c, 5) || position.test(c))) return false;
  if (new Set(q.choices.map(fold)).size !== 4) return false;
  const lengths = q.choices.map(c => c.length);
  const correct = lengths.splice("ABCD".indexOf(q.answer), 1)[0];
  return correct <= Math.max(Math.max(...lengths) + 5, 1.15 * Math.max(...lengths)) &&
    Math.max(correct, ...lengths) <= 2.5 * Math.min(correct, ...lengths);
}

// Recover the exact solver order on replay of a saved draft.
function shuffled(key: string) {
  const order = [0, 1, 2, 3];
  for (let i = 3; i > 0; i--) {
    const j = Number.parseInt(key.slice(i * 4, i * 4 + 4), 16) % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order.every((n, i) => n === i) ? order.reverse() : order;
}

function duplicate(previous: Accepted[], q: Draft) {
  return previous.some(p => fold(p.idea) === fold(q.idea) || fold(p.question.prompt) === fold(q.question) ||
    fold(p.question.choices[p.question.answer]) === fold(q.choices["ABCD".indexOf(q.answer)]));
}

/** One authorized batch. The injected host owns reservation, persistence and
 * cancellation before every call. Never retry an uncertain completion here. */
export async function generateTrivia(batch: TriviaBatch, complete: Completion): Promise<Result> {
  const { songId, existing = [] } = batch;
  const pool = selectedAnnotations(batch);
  const { maxQuestions } = limits(pool, existing.length);
  const accepted: Accepted[] = [];
  const rejected: Rejection[] = [];
  if (!maxQuestions) return { accepted, rejected };
  const payload = {
    limit: maxQuestions,
    covered: existing.map(row => row.idea),
    notes: pool.map(({ note }) => ({ id: note.annotationId, text: note.text })),
  };
  const response = await complete(completionRequest("write", payload, maxQuestions));
  const envelope = z.strictObject({ questions: z.array(z.unknown()).max(12) }).safeParse(response);
  // The host stores attempts separately from durable source rejections.
  // Never re-quote the same skipped revision without an explicit request.
  const attempted = new Set<number>();
  let unpaired: number | undefined;
  function outcome(): Result {
    if (accepted.length < maxQuestions) {
      for (const { source } of pool) {
        if (!accepted.some(a => a.source === source) && !rejected.some(r => r.annotationId === source.annotationId)) {
          if (unpaired === source.annotationId || (attempted.size >= maxQuestions && !attempted.has(source.annotationId))) continue;
          const reason = !envelope.success ? "invalid_reply" : attempted.has(source.annotationId) ? "failed_check" : "skipped";
          rejected.push({ ...source, reason });
        }
      }
    }
    return { accepted, rejected, quiz: accepted.length && !existing.length ? englishQuiz(songId, accepted) : undefined };
  }
  if (!envelope.success) return outcome();

  const candidates: { q: Draft; note: Annotation; source: Revision }[] = [];
  for (const raw of envelope.data.questions) {
    const parsed = draft.safeParse(raw);
    if (!parsed.success) continue;
    const q = parsed.data;
    const entry = pool.find(row => row.note.annotationId === q.id);
    if (!entry || candidates.some(c => c.q.id === q.id)) continue;
    attempted.add(q.id);
    if (!usable(q, entry.note.text) || duplicate([...existing], q)) continue;
    candidates.push({ q, ...entry });
    if (candidates.length === maxQuestions) break;
  }

  for (const [i, { q, source, note }] of candidates.entries()) {
    if (!existing.length && !accepted.length && i === candidates.length - 1 && note.support !== "artist") {
      unpaired = q.id;
      break;
    }
    if (duplicate([...existing, ...accepted], q)) continue;
    const key = hash(JSON.stringify([songId, source.annotationId, source.contentHash, q.question, q.choices]));
    const order = shuffled(key);
    const choices = order.map(i => q.choices[i]);
    const check = await complete(completionRequest("verify", { note: note.text, question: q.question, choices }, 1));
    const parsed = verdict.safeParse(check);
    if (!parsed.success) continue;
    const { answer, reason, evidence, explanation } = parsed.data;
    const index = "ABCD".indexOf(answer);
    if (reason !== "ok" || index < 0 || order[index] !== "ABCD".indexOf(q.answer) ||
        !supported(note.text, evidence) || !plain(explanation, 160) || position.test(explanation) || copied(note.text, explanation)) {
      rejected.push({ ...source, reason: reason === "ok" ? "failed_check" : reason });
      continue;
    }
    const question: TriviaQuestion = {
      prompt: q.question, choices, answer: index, explanation, referentId: source.referentId,
    };
    accepted.push({ id: key, choiceIds: order.map(i => key + "-" + i), source, idea: q.idea, question });
  }
  if (!existing.length && accepted.length === 1 &&
      !pool.some(row => row.source === accepted[0].source && row.note.support === "artist")) {
    unpaired = accepted[0].source.annotationId;
    accepted.length = 0;
  }
  return outcome();
}

/** Version the complete visible quiz, never an incremental generation result. */
export function englishQuiz(songId: number, accepted: readonly Accepted[]): VersionedTrivia {
  if (accepted.some(item => item.source.songId !== songId)) throw Error("Mismatched source");
  const questions = accepted.map(({ id, choiceIds, question, source }) => ({
    ...question, id: hash(JSON.stringify([id, question, choiceIds])), choiceIds, answerId: choiceIds[question.answer],
    explanation: question.explanation!, referentId: source.referentId,
  }));
  const quiz = { songId, language: "en", revision: hash(JSON.stringify([songId, questions])), questions };
  if (!validTrivia(quiz)) throw Error("Invalid English quiz");
  return quiz;
}
