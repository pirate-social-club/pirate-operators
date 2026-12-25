/** @jsxImportSource @solidjs/web */
import type { Accessor } from "solid-js";

/** Why the server refused a text post. Only a definitive answer lands here;
 * anything the client could not read is unconfirmed, never a refusal. */
export type TextSubmissionRejection =
  | "not_allowed"
  | "invalid"
  | "held"
  | "blocked";

export interface TextSubmissionDraft {
  readonly accountId: string;
  readonly communityId: string;
  readonly title: string;
  readonly body: string;
  readonly ageGatePolicy: "none" | "18_plus";
  readonly authorHandle?: string;
  readonly authorAvatarSrc?: string | null;
}

/**
 * What the author's own pending post is doing. `sending` covers every attempt
 * the author does not need to know about; `delayed` is the same work after
 * enough attempts that saying nothing would be misleading. Neither means the
 * post failed: only `rejected` is a server answer that it was refused.
 * `sign_in_required` holds the request until its account is signed in again.
 */
export type TextSubmissionStatus =
  | "sending"
  | "delayed"
  | "sign_in_required"
  | "published"
  | "rejected";

export interface TextSubmissionItem extends TextSubmissionDraft {
  readonly id: string;
  readonly createdAt: string;
  readonly status: TextSubmissionStatus;
  readonly postHref: string | null;
  readonly postId: string | null;
  readonly rejection: TextSubmissionRejection | null;
}

export interface TextSubmissionStore {
  readonly items: Accessor<readonly TextSubmissionItem[]>;
  /** Shows the post at once and delivers it underneath. Returns its id. */
  readonly submit: (draft: TextSubmissionDraft) => string;
  /** Sends the retained request again now instead of waiting for the timer. */
  readonly retry: (id: string) => void;
  /**
   * Stops work on an item and forgets it. For an item the server has not
   * answered this does not cancel anything: a request already sent can still
   * publish. Surfaces offer it only for a published or refused post.
   */
  readonly dismiss: (id: string) => void;
  /**
   * Forgets every item that belongs to a different account. The retained
   * request is dropped without being replayed; an earlier attempt may already
   * have published.
   */
  readonly retainAccount: (accountId: string) => void;
  /**
   * The session ended without the author signing out: hold every request,
   * including one still being prepared, without sending or forgetting it.
   */
  readonly pause: () => void;
  /**
   * The author signed out: stop every retry and forget every request. A
   * request already sent may still have published; nothing is replayed.
   */
  readonly clear: () => void;
  /** This account is signed in: send the requests that were held for it. */
  readonly resume: (accountId: string) => void;
  readonly dispose: () => void;
}
