import { Button } from "../design-system.ts";

type KaraokePublication = {
  state: string;
  confirmed?: boolean;
  checkedAt?: number;
};
type Shown = "pending" | "confirming" | "private" | "failed" | "published";
const WORDS: Record<Shown, string> = {
  pending: "Your result is saved but not published yet.",
  confirming: "Publication is awaiting confirmation.",
  private: "Your result is saved but not published.",
  failed: "Your result is saved but could not be published.",
  published: "Your result is published.",
};

/** What the results screen says about publishing this result, in plain words
 * (workspace_owner answer of December 3). "Check again" re-reads this result
 * and never retries publishing, so it is offered only where the operator may
 * still change the record (`services/learning-results.ts`):
 * - pending;
 * - a published learning-results record with `confirmed: false`: on chain,
 *   confirmed 12 blocks deep, and published again if the chain loses it;
 * - a private record with `checkedAt`: its transaction was allocated and then
 *   withheld, and the operator re-reads it from chain every 10 minutes.
 * A private record without `checkedAt` was kept private before anything was
 * sent; the operator never reads it again, and its exact shape is pinned by
 * the operator tests. Failed, and published when confirmed or in the older
 * records format (no flag), are final. A state this page does not know reads
 * as pending. It does not infer qualification or a payout.
 */
function shown(publication: KaraokePublication): Shown {
  switch (publication.state) {
    case "published":
      return publication.confirmed === false ? "confirming" : "published";
    case "private":
    case "failed":
      return publication.state;
    default:
      return "pending";
  }
}
const unresolved = (publication: KaraokePublication, status: Shown) =>
  status === "pending" ||
  status === "confirming" ||
  (status === "private" && publication.checkedAt !== undefined);

/** No publication record, no panel. */
export function KaraokeCompletionStatus(props: {
  publication: KaraokePublication | null;
  error?: string | null;
  onCheck(): void;
}) {
  const status = () => (props.publication ? shown(props.publication) : null);
  return (
    <>
      {status() ? (
        <div
          data-karaoke-publication={status() ?? undefined}
          class="space-y-3 rounded-xl border border-border-soft p-4"
        >
          <p role="status">{WORDS[status()!]}</p>
          {props.error ? <p role="alert">{props.error}</p> : null}
          {unresolved(props.publication!, status()!) ? (
            <Button variant="secondary" onClick={props.onCheck}>
              Check again
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
