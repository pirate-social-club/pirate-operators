import { CommunityError } from "../packages/community/common.ts";
import type { OperationResult } from "../packages/community/publication.ts";
import {
  executePosting,
  reconcilePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";

// A sent transaction counts one block behind the head, so the look right after
// the send nearly always comes too early. These further looks take three
// seconds; a new delivery would repeat every opening check instead.
const RECEIPT_LOOK_MS = [200, 300, 500, 1000, 1000] as const;

export type ReceiptPause = (ms: number) => Promise<void>;
const sleep: ReceiptPause = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Sends once, then looks for the receipt of those same bytes a few more times.
 * No look sends anything. A post that is still open, or a look that fails,
 * leaves the caller with the original pending error and its own later checks. */
export async function executePostingAndLook(
  operation: ExternalOperation,
  ports: PostingPorts,
  pause: ReceiptPause = sleep,
): Promise<OperationResult> {
  try {
    return await executePosting(operation, ports);
  } catch (error) {
    if (!(error instanceof CommunityError) || error.code !== "publication_pending")
      throw error;
    try {
      for (const ms of RECEIPT_LOOK_MS) {
        await pause(ms);
        const seen = await reconcilePosting(operation, ports);
        if (seen.kind === "confirmed") return seen;
      }
    } catch {
      /* The later checks read it again and name the reason. */
    }
    throw error;
  }
}
