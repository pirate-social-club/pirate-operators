import { songReference } from "./genius-reference.ts";

export function geniusURL(input: string) {
  const url = input.trim();
  return /^https:\/\//iu.test(url) && songReference(input) ? url : undefined;
}

export interface TriviaPublication {
  communityId: string;
  postId: string;
  submissionId: string;
  postRevision: string;
}

export interface PublicationTrivia {
  ready(): boolean;
  published(event: TriviaPublication & { url: string }): void;
}

export interface TriviaStatus {
  state: "idle" | "running" | "added" | "unchanged" | "failed";
  linked: boolean;
  count?: number;
}

export interface OwnerTrivia {
  read(): TriviaStatus;
  subscribe(changed: () => void): () => void;
  generate(url?: string): void;
}
