import { createHash } from "node:crypto";
import {
  annotationRevision, eligibleAnnotation, englishQuiz, generateTrivia, indexAnnotations,
  previewTrivia, selectedAnnotations, type Accepted, type Annotation, type Completion,
  type Rejection, type TriviaBatch,
} from "./song-trivia-generation.ts";

/** Only a trusted host can issue a complete, monotonically numbered scan.
 * No raw notes or evidence quotes belong in the saved update state. */
export interface TriviaState {
  songId: number;
  postRevision: string;
  sequence: number;
  items: readonly Accepted[];
  hidden?: readonly string[];
  absent?: readonly string[];
  rejected?: readonly Rejection[];
  masterRevision?: string;
}

export type AnnotationScan =
  | { kind: "incomplete" }
  | { kind: "mismatch"; sequence: number }
  | { kind: "complete"; songId: number; postRevision: string; sequence: number; notes: readonly Annotation[] };

interface Offer {
  sequence: number;
  fingerprint: string;
  maxQuestions: number;
  maxCalls: number;
}

function stillSupported(item: Accepted, known: Map<number, Annotation>) {
  const note = known.get(item.source.annotationId);
  return note && note.referentId === item.source.referentId && eligibleAnnotation(note) &&
    annotationRevision(note).contentHash === item.source.contentHash;
}

// The one-question exception needs artist support. Operator hides affect
// visibility only and do not revoke support for another question.
function publish(state: TriviaState, known: Map<number, Annotation>) {
  const supported = state.items.filter(item => stillSupported(item, known));
  const visible = supported.filter(item => !state.hidden?.includes(item.id));
  const enough = supported.length > 1 || supported.some(item => known.get(item.source.annotationId)?.support === "artist");
  const quiz = enough && visible.length ? englishQuiz(state.songId, visible) : undefined;
  return { quiz, next: { ...state, masterRevision: quiz?.revision }, masterChanged: state.masterRevision !== quiz?.revision };
}

function batchFor(state: TriviaState, notes: readonly Annotation[]): TriviaBatch {
  return { songId: state.songId, notes, existing: state.items, rejected: state.rejected ?? [] };
}

/** A manual check can change visibility for free. It has no completion port.
 * An incomplete scan leaves the whole previous state alone. A mismatch hides
 * the entire quiz until the publisher confirms the recording again. */
export function planTriviaUpdate(state: TriviaState, scan: AnnotationScan) {
  return evaluate(state, scan, "manual");
}

function evaluate(state: TriviaState, scan: AnnotationScan, purpose: "manual" | "confirm") {
  const incomplete = { kind: "incomplete" } as const;
  const mismatch = { kind: "mismatch" } as const;
  if (scan.kind === "incomplete" || !Number.isSafeInteger(scan.sequence) || scan.sequence <= state.sequence ||
      !Number.isSafeInteger(state.sequence) || state.sequence < 0) return incomplete;
  if (scan.kind === "mismatch" || scan.songId !== state.songId || scan.postRevision !== state.postRevision) return mismatch;
  if (!state.postRevision || !Number.isSafeInteger(state.songId) || state.songId <= 0 ||
      state.items.length > 5 || state.items.some(item => item.source.songId !== state.songId) ||
      new Set(state.items.map(item => item.id)).size !== state.items.length) return incomplete;
  const known = indexAnnotations(scan.songId, scan.notes);
  if (!known) return incomplete;

  const items: Accepted[] = [], absent: string[] = [], hidden: string[] = [], removed: string[] = [];
  for (const item of state.items) {
    if (state.hidden?.includes(item.id)) hidden.push(item.id);
    else if (!known.has(item.source.annotationId) && (purpose === "confirm" || !state.absent?.includes(item.id))) {
      // One absence hides a question but keeps its slot and original order.
      absent.push(item.id);
    } else if (!stillSupported(item, known)) {
      removed.push(item.id);
      continue;
    }
    items.push(item);
  }
  const result = publish({ ...state, sequence: scan.sequence, items, hidden, absent }, known);
  const batch = batchFor(result.next, scan.notes);
  const limits = previewTrivia(batch);
  const selected = selectedAnnotations(batch).map(({ source, note }) => [source, note.support]);
  // Bind the ordered writer inputs and reservations. Ordinary vote changes
  // that affect neither eligibility nor order need no new offer.
  const fingerprint = createHash("sha256").update(JSON.stringify([
    state.songId, state.postRevision, items.map(item => [item.id, item.source, item.idea, item.question]),
    hidden, absent, result.next.masterRevision, selected, limits,
  ])).digest("hex");
  const unpaired = limits.maxQuestions === 1 && selected[0]?.[1] !== "artist" &&
    !items.some(item => stillSupported(item, known));
  const offer: Offer | undefined = limits.maxQuestions && !unpaired ? { sequence: scan.sequence, fingerprint, ...limits } : undefined;
  return { kind: "complete" as const, ...result, openSlots: 5 - items.length, removed, offer };
}

/** Offline confirmation boundary. A future host must separately bind price,
 * authorization and expiration, consume each offer once and reserve spending
 * atomically. Persist only if the complete state, including operator hides,
 * still matches. This fingerprint alone is never a spending authorization. */
export async function applyTriviaUpdate(
  state: TriviaState, scan: AnnotationScan, confirmed: Offer | undefined, complete: Completion,
) {
  const stale = { kind: "stale", plan: undefined } as const;
  if (!confirmed || confirmed.sequence !== state.sequence) return stale;
  // A confirmation re-read is not an independent manual removal check.
  const fresh = evaluate(state, scan, "confirm");
  if (fresh.kind === "mismatch") return fresh;
  if (fresh.kind !== "complete" || scan.kind !== "complete") return stale;
  if (!fresh.offer || fresh.offer.fingerprint !== confirmed.fingerprint ||
      fresh.offer.maxCalls !== confirmed.maxCalls || fresh.offer.maxQuestions !== confirmed.maxQuestions)
    return { kind: "stale" as const, plan: fresh };
  const batch = batchFor(fresh.next, scan.notes);
  const known = indexAnnotations(scan.songId, scan.notes)!;
  const { accepted, rejected } = await generateTrivia(batch, complete);
  const result = publish({
    ...fresh.next, items: [...fresh.next.items, ...accepted],
    rejected: [...(fresh.next.rejected ?? []), ...rejected],
  }, known);
  return { kind: "applied" as const, ...result };
}
