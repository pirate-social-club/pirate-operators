import type { PostingStep } from "../../../../../../api-contract.ts";

/** Finished server steps, as the server counts them. */
export interface SongPublishProgress {
  readonly completed: number;
  readonly total: number;
}

export type SongSubmissionView =
  | { readonly status: "editing" }
  | {
      readonly status: "reconciling";
      readonly submissionId?: string;
      /** True when the server job paused at an uncertain step and exposes explicit resume recovery. */
      readonly resumable?: boolean;
      /** Server-reported reason code when reconciling/paused, if any. */
      readonly reasonCode?: string | null;
      readonly progress?: SongPublishProgress;
      readonly confirmed?: true;
      readonly steps?: readonly PostingStep[];
      readonly observedAt?: number;
    }
  | {
      readonly status: "uploading";
      readonly submissionId: string;
      readonly bytesSent: number;
      readonly bytesTotal: number;
    }
  | {
      readonly status: "processing";
      /** Already listed and proved while catalogue confirmation or timing continues. */
      readonly postHref?: string;
      readonly submissionId: string;
      readonly phase:
        | "reserve"
        | "awaiting_upload"
        | "finalize"
        | "analysis"
        | "decision"
        | "publish";
      readonly reasonCode?:
        | "publication_fee_exceeds_cap"
        | "publication_publisher_balance_low"
        | "community_registration_confirming"
        | "publication_permission_ended"
        | "publication_upload_unclear"
        | "publication_outdated_posted"
        | "publication_posted";
      readonly progress?: SongPublishProgress;
      readonly confirmed?: true;
      readonly steps?: readonly PostingStep[];
      readonly observedAt?: number;
    }
  | {
      readonly status: "action_required";
      readonly submissionId: string;
      readonly expiresAt: string;
      readonly referenceRequestRef: string;
    }
  | {
      readonly status: "manual_review";
      readonly submissionId: string;
      readonly reasonCode: "review_required" | "moderation_unavailable";
      readonly reviewRef: string;
    }
  | {
      readonly status: "published";
      readonly jobMissing?: true;
      readonly submissionId: string;
      readonly postHref: string;
      readonly karaokePending?: true;
      readonly postId: string;
    }
  | {
      readonly status: "blocked";
      readonly submissionId: string;
      readonly reasonCode: "policy_violation";
    }
  | {
      readonly status: "processing_failed";
      readonly submissionId: string;
      readonly reasonCode: string;
      readonly retryable: boolean;
      /** The server holds the song. It does not go on by itself. */
      readonly held?: true;
    }
  | {
      readonly status: "abandoned";
      readonly submissionId: string;
      readonly reasonCode: string;
    };

export type MediaSubmissionSnapshot = SongSubmissionView;
export const projectMediaSubmission = (
  receipt: MediaSubmissionSnapshot,
): SongSubmissionView => receipt;
