import { Button } from "./ui.ts";

type Shown = "pending" | "private" | "failed" | "published";
const WORDS: Record<Shown, string> = {
  pending: "Your result is saved but not published yet.",
  private: "Your result is saved but not published.",
  failed: "Your result is saved but could not be published.",
  published: "Your result is published.",
};

/** What the results screen says about publishing this result, in plain words
 * (workspace_owner answer of December 3). Pending and private are unresolved:
 * the operator re-reads a private result from chain when it is checked, so it
 * may still turn published. A published result the chain has not confirmed
 * yet (`confirmed: false`) may still be published again, so it reads as
 * pending, as the Study panel does; a record without the flag is final. A
 * state this page does not know reads as pending. Only unresolved statuses
 * offer "Check again", which re-reads this result and never retries
 * publishing. It does not infer qualification or a payout.
 */
function shown(state: string, confirmed: boolean | undefined): Shown {
  if (state === "published") return confirmed === false ? "pending" : "published";
  if (state === "failed" || state === "private") return state;
  return "pending";
}

/** No publication record, no panel. */
export function KaraokeCompletionStatus(props: {
  publication: { state: string; confirmed?: boolean } | null;
  error?: string | null;
  onCheck(): void;
}) {
  const status = () =>
    props.publication
      ? shown(props.publication.state, props.publication.confirmed)
      : null;
  return (
    <>
      {status() ? (
        <div
          data-karaoke-publication={status() ?? undefined}
          class="space-y-3 rounded-xl border border-border-soft p-4"
        >
          <p role="status">{WORDS[status()!]}</p>
          {props.error ? <p role="alert">{props.error}</p> : null}
          {status() === "pending" || status() === "private" ? (
            <Button variant="secondary" onClick={props.onCheck}>
              Check again
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
