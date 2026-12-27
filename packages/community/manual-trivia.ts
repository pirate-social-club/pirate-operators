import type { VersionedTrivia } from "./song-trivia.ts";

export interface TriviaQuote {
  quoteId: string;
  songId: number;
  title: string;
  artist: string;
  passages: number;
  maxQuestions: number;
  maxCents: number;
}

export type AnnotationCheck =
  | "no-access" | "stale" | "incomplete" | "needs-id" | "suppressed" | "restored" | "mismatch"
  | "eligible" | "genius-unavailable" | "no-source" | "unsuitable" | "unresolved" | "unchanged" | "daily-limit" | "depleted" | "declined" | "full"
  | TriviaQuote;

export type Confirmation = "needs-id" | "no-access" | "applied" | "stale" | "incomplete" | "genius-unavailable" | "mismatch" | "empty";

/** One post revision. The trusted host decides access on each action. */
export interface ManualTrivia {
  view(): { allowed: boolean; owner: boolean; linked: boolean; hidden: boolean; quiz?: VersionedTrivia };
  check(reference?: string): Promise<AnnotationCheck>;
  confirm(quoteId: string): Promise<Confirmation>;
  hide(hidden: boolean): Promise<void>;
  cancel(): void;
}
