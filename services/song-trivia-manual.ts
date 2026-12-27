import { englishMaxCents } from "./song-trivia-prompts.ts";
import { randomUUID } from "node:crypto";
import type { AnnotationCheck, Confirmation, ManualTrivia } from "../packages/community/manual-trivia.ts";
import type { VersionedTrivia } from "../packages/community/song-trivia.ts";
import type { Completion } from "./song-trivia-generation.ts";
import { checkTriviaSource, confirmTriviaSource, type TriviaPost, type TriviaProvider } from "./song-trivia-reader.ts";
import type { TriviaState } from "./song-trivia-updates.ts";

interface Simulation {
  post: Omit<TriviaPost, "reference">;
  provider: TriviaProvider;
  complete: Completion;
  inputNanoUsd: number;
  outputNanoUsd: number;
  dailyCents: number;
  visibility?(quiz: VersionedTrivia | undefined): void;
  /** Return nothing if the session or the post revision is no longer valid. */
  access(): { role: "owner" | "publisher"; actor: string } | undefined;
}

type Plan = Extract<Awaited<ReturnType<typeof checkTriviaSource>>, { kind: "complete" }>;
interface Pending {
  id: string;
  maxCents: number;
  actor: string;
  post: TriviaPost;
  state: TriviaState;
  offer: NonNullable<Plan["offer"]>;
}

/** Single-process simulation only. No route, persistent storage or payment.
 * Never turn this into spend authority by supplying a live completion. */
export function manualTrivia(host: Simulation, budget = { reserved: 0 }): ManualTrivia {
  const { title, artist, postRevision } = host.post;
  // Model one day conservatively. An uncertain dispatch retains its entire
  // reservation. Only a separate durable host could account for real spend.
  function price(offer: Pending["offer"]) {
    try {
      const cents = englishMaxCents(host.inputNanoUsd, host.outputNanoUsd, offer);
      if (Number.isSafeInteger(budget.reserved) && budget.reserved >= 0 && Number.isSafeInteger(host.dailyCents) && host.dailyCents >= 0)
        return cents <= host.dailyCents - budget.reserved ? cents : "daily-limit" as const;
    } catch { /* invalid rate */ }
    return undefined;
  }
  let state: TriviaState | undefined, quiz: VersionedTrivia | undefined;
  let pending: Pending | undefined;
  let reading: AbortController | undefined;
  function provider() {
    reading = new AbortController();
    return { ...host.provider, signal: reading.signal };
  }
  let hidden = false, sequence = 0, epoch = 0;
  function cancel() {
    epoch++;
    reading?.abort();
    reading = undefined;
    pending = undefined;
  }
  function valid(version: number, actor: string, owner = false) {
    const access = host.access();
    return !!actor && !hidden && epoch === version && actor === access?.actor && (!owner || access.role === "owner");
  }
  function invalidated() {
    return host.access()?.actor ? "stale" as const : "no-access" as const;
  }
  function save(result: Pick<Plan, "next" | "quiz">) {
    state = result.next;
    quiz = result.quiz;
    host.visibility?.(quiz);
  }
  function failure(kind: string): "mismatch" | "genius-unavailable" | "incomplete" {
    if (kind === "mismatch") {
      quiz = undefined;
      host.visibility?.(undefined);
      return "mismatch";
    }
    return kind === "declined" ? "genius-unavailable" : "incomplete";
  }

  async function check(reference?: string): Promise<AnnotationCheck> {
    cancel();
    const access = host.access();
    if (!access?.actor) return "no-access";
    if (hidden || (state && reference !== undefined)) return "stale";
    const version = epoch;
    const post = { title, artist, postRevision, reference: state ? String(state.songId) : reference ?? "" };
    const result = await checkTriviaSource(post, ++sequence, provider(), state);
    if (!valid(version, access.actor)) return invalidated();
    if (result.kind === "invalid") return "unresolved";
    if (result.kind === "needs_id") return "needs-id";
    if (result.kind !== "complete") return failure(result.kind);
    const previous = quiz;
    if (state) save(result);
    if (!result.offer) {
      if (previous && (!result.quiz || result.quiz.questions.length < previous.questions.length)) return "suppressed";
      if (result.quiz && result.quiz.questions.length > (previous?.questions.length ?? 0)) return "restored";
      if (!result.annotationCount) return "no-source";
      return state ? "unchanged" : "unsuitable";
    }
    if (access.role !== "owner" || !valid(version, access.actor, true)) return "eligible";
    const maxCents = price(result.offer);
    if (maxCents === undefined) return "incomplete";
    if (maxCents === "daily-limit") return maxCents;
    pending = { maxCents, id: randomUUID(), actor: access.actor, post, state: result.next, offer: result.offer };
    return { quoteId: pending.id, songId: result.next.songId, title, artist, maxCents,
      maxQuestions: result.offer.maxQuestions, passages: result.passages };
  }

  async function confirm(quoteId: string): Promise<Confirmation> {
    const held = pending;
    if (!held || quoteId !== held.id) return "stale";
    cancel(); // Consume synchronously. Even a failed re-read needs a new check.
    const version = epoch;
    const current = () => valid(version, held.actor, true);
    if (!current()) return invalidated();
    if (price(held.offer) !== held.maxCents) return "stale";
    const expired = Error("trivia_price_changed");
    let remaining = held.offer.maxCalls;
    const result = await confirmTriviaSource(held.post, ++sequence, provider(), held.state, held.offer, async request => {
      if (!current() || remaining < 1) throw Error("stale");
      if (remaining === held.offer.maxCalls) {
        if (price(held.offer) !== held.maxCents) throw expired;
        budget.reserved += held.maxCents;
      }
      remaining--;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([host.complete(request), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("timeout")), 15_000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }).catch(error => {
      if (error === expired || !current()) return { kind: "stale", plan: undefined } as const;
      throw Error("trivia_completion_failed");
    });
    if (!current()) return invalidated();
    if (result.kind === "stale") {
      if (state && result.plan) save(result.plan);
      return "stale";
    }
    if (result.kind === "needs_id") return "needs-id";
    if (result.kind !== "applied") return failure(result.kind);
    const added = result.next.items.length > held.state.items.length;
    // A first attempt with no winners did not establish a source. A
    // subsequent attempt requires re-entry or another check and a new quote.
    if (state || added) save(result);
    return added && result.quiz ? "applied" : "empty";
  }

  return {
    check, confirm, cancel,
    view() {
      const access = host.access();
      return { allowed: !!access?.actor, owner: !!access?.actor && access.role === "owner", linked: !!state, hidden,
        quiz: access?.actor && !hidden && quiz ? structuredClone(quiz) : undefined };
    },
    async hide(value) {
      const access = host.access();
      if (!access?.actor || access.role !== "owner" || !state) throw Error("trivia_unavailable");
      cancel();
      hidden = value;
    },
  };
}
