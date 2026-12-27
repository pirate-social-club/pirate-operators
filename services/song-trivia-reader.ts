import { triviaPageSize as pageSize, triviaPageCount } from "../packages/community/song-trivia.ts";
import { z } from "zod";
import { checkRecording, type RecordingLookup } from "./song-trivia-source.ts";
import { annotationRevision, selectedAnnotations, type Annotation, type Completion } from "./song-trivia-generation.ts";
import { applyTriviaUpdate, planTriviaUpdate, type TriviaState } from "./song-trivia-updates.ts";

export interface TriviaProvider {
  /** Simulation only. No implicit network, credential or link resolver. */
  send: (request: Request) => Promise<Response>;
  identify?: RecordingLookup["identify"];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TriviaPost {
  title: string;
  artist: string;
  postRevision: string;
  reference: string;
}

const incomplete = { kind: "incomplete" } as const;
class Declined extends Error {}
const id = z.number().int().positive();

// The simulated contract deliberately requires positive visibility and
// pagination evidence. Verify these fields before connecting any provider.
const passage = z.object({
  id, type: z.enum(["lyric", "description"]),
  song_id: id.optional(), annotatable: z.object({ id }).optional(),
  hidden: z.boolean(), deleted: z.boolean(),
  annotations: z.array(z.object({
    id, song_id: id.optional(), referent_id: id.optional(),
    state: z.enum(["accepted", "rejected", "unreviewed", "deleted", "hidden"]),
    hidden: z.boolean(), deleted: z.boolean(), verified: z.boolean().optional(),
    votes_total: z.number().int().optional(), body: z.unknown(),
  })).min(1).max(50),
});

function project(ref: z.infer<typeof passage>, expected: number): Annotation[] {
  const songId = ref.song_id ?? ref.annotatable?.id;
  if (songId !== expected || (ref.annotatable && ref.annotatable.id !== songId)) throw Error();
  return ref.annotations.map(note => {
    if ((note.song_id !== undefined && note.song_id !== songId) ||
        (note.referent_id !== undefined && note.referent_id !== ref.id)) throw Error();
    const identity = { songId, referentId: ref.id, annotationId: note.id };
    const excluded = { ...identity, support: "excluded" as const, text: "", votes: 0 };
    if (ref.type !== "lyric" || ref.hidden || ref.deleted || note.hidden || note.deleted ||
        note.state !== "accepted") return excluded;
    const votes = note.votes_total;
    if (votes === undefined || note.verified === undefined) throw Error();
    const { plain } = z.object({ plain: z.string().min(1) }).parse(note.body);
    if (!plain.trim()) throw Error();
    if (votes < 0 || (!note.verified && votes === 0) || plain.length > 3000) return excluded;
    return { ...identity, support: note.verified ? "verified" : "community", votes, text: plain };
  });
}

async function readBody(response: Response, signal: AbortSignal) {
  if (response.redirected || response.status !== 200 || !response.body || signal.aborted) {
    void response.body?.cancel().catch(() => {});
    if (!response.redirected && !signal.aborted && [401, 403].includes(response.status)) throw new Declined();
    throw Error();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 2_000_000) throw Error();
      text += decoder.decode(chunk.value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode());
    if (data?.meta?.status === 401 || data?.meta?.status === 403) throw new Declined();
    if (data?.meta?.status !== 200 || !data.response) throw Error();
    return data.response as Record<string, unknown>;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function pages(songId: number, get: (path: string) => Promise<Record<string, unknown>>) {
  const seen = new Set<number>(), ids = new Set<number>();
  const notes: Annotation[] = [];
  for (let page = 1; page <= triviaPageCount; page++) {
    const data = await get("/referents?song_id=" + songId + "&per_page=" + pageSize + "&page=" + page);
    const refs = data.referents;
    if (!Array.isArray(refs) || refs.length > pageSize || (page > 1 && !refs.length) ||
        (data.next_page !== null && (data.next_page !== page + 1 || refs.length !== pageSize))) throw Error();
    for (const row of refs) {
      if (!Array.isArray(row?.annotations) || row.annotations.length > 50) throw Error();
      const ref = passage.parse(row);
      if (seen.has(ref.id)) throw Error();
      seen.add(ref.id);
      for (const note of project(ref, songId)) {
        if (ids.has(note.annotationId)) throw Error();
        ids.add(note.annotationId);
        notes.push(note);
      }
    }
    if (data.next_page === null) return { page, notes };
  }
  throw Error();
}

function signature(notes: Annotation[]) {
  return JSON.stringify(notes.map(note => [annotationRevision(note), note.support]));
}

// A single deadline covers lookup, metadata and both traversals, even for
// an injected resolver or transport that ignores cancellation.
async function read(post: TriviaPost, sequence: number, provider: TriviaProvider, state?: TriviaState) {
  const { postRevision, reference, title, artist } = post;
  if (!postRevision || !Number.isSafeInteger(sequence) || sequence < 1 || provider.signal?.aborted ||
      (state && (!Number.isSafeInteger(state.sequence) || state.sequence < 0 || sequence <= state.sequence))) return incomplete;
  if (state && state.postRevision !== postRevision) return { kind: "mismatch", sequence } as const;
  const duration = Math.min(15_000, provider.timeoutMs ?? 15_000);
  if (!Number.isSafeInteger(duration) || duration < 1) return incomplete;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  provider.signal?.addEventListener("abort", abort, { once: true });
  const end = performance.now() + duration;
  const timer = setTimeout(() => controller.abort(), duration);
  function guard() {
    if (signal.aborted || performance.now() >= end) throw Error();
  }
  const get = async (path: string) => {
    guard();
    const url = new URL(path, "https://api.genius.com");
    url.searchParams.set("text_format", "plain");
    return readBody(await provider.send(new Request(url, { signal, redirect: "error" })), signal);
  };
  async function scan() {
    let denied = false;
    const recording = await checkRecording(reference, { title, artist }, {
      identify: provider.identify,
      song: async id => {
        try { return (await get("/songs/" + id)).song; }
        catch (error) { denied = error instanceof Declined; throw error; }
      },
    });
    guard();
    if (denied) throw new Declined();
    if (recording.kind === "mismatch") return { kind: "mismatch", sequence } as const;
    if (recording.kind !== "matched") return recording;
    const { songId } = recording;
    if (state && state.songId !== songId)
      return { kind: "mismatch", sequence } as const;
    const first = await pages(songId, get);
    const last = first.page === 1 ? first : await pages(songId, get);
    if (first !== last && (first.page !== last.page || signature(first.notes) !== signature(last.notes))) return incomplete;
    guard();
    return { kind: "complete", sequence, postRevision, songId, notes: last.notes } as const;
  }
  try {
    const stopped = new Promise<typeof incomplete>(resolve =>
      signal.addEventListener("abort", () => resolve(incomplete), { once: true }));
    return await Promise.race([stopped, scan()]);
  } catch (error) {
    return error instanceof Declined ? { kind: "declined" } as const : incomplete;
  } finally {
    provider.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

/** Only the plan leaves this boundary. Checking has no completion port. */
export async function checkTriviaSource(post: TriviaPost, sequence: number, provider: TriviaProvider, state?: TriviaState) {
  const scan = await read(post, sequence, provider, state);
  if (scan.kind !== "complete") return scan;
  const { songId, notes, postRevision } = scan;
  const plan = planTriviaUpdate(state ?? { songId, postRevision, sequence: 0, items: [] }, scan);
  if (plan.kind !== "complete") return plan;
  const passages = selectedAnnotations({ songId, notes, existing: plan.next.items, rejected: plan.next.rejected }).length;
  return { ...plan, annotationCount: notes.length, passages };
}

/** The host owns this offer. A UI fingerprint is never spend authority. */
export async function confirmTriviaSource(
  post: TriviaPost, sequence: number, provider: TriviaProvider, state: TriviaState,
  offer: Parameters<typeof applyTriviaUpdate>[2], complete: Completion,
) {
  if (!offer || offer.sequence !== state.sequence) return { kind: "stale", plan: undefined } as const;
  const scan = await read(post, sequence, provider, state);
  if (scan.kind !== "complete") return scan;
  return applyTriviaUpdate(state, scan, offer, complete);
}
