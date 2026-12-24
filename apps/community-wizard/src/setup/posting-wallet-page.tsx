// The wallet that pays the network fees of every post, opened from Settings.
// Posts that wait for funds go on by themselves after a refill, so it has no button.
import { Show } from "solid-js";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { aboutPosts } from "./settings-values.ts";
import { RecordRow } from "./setup-pages.tsx";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

/** What is wrong, if anything is. */
export function postingWalletProblem({ balance, feesTooHigh }: Web2PostingWalletView): string | undefined {
  if (!balance) return "Couldn’t read the balance.";
  if (feesTooHigh) return `Network fees are too high.${balance.waitingSongs ? " Posts are waiting." : ""}`;
  if (!balance.low) return undefined;
  const waiting = balance.waitingSongs;
  if (waiting) return `Add funds. ${waiting} ${waiting === 1 ? "post is" : "posts are"} waiting.`;
  return balance.posts === 0 ? "Add funds to post." : `Add funds. About ${aboutPosts(balance.posts)} left.`;
}

export function PostingWalletPage(props: { wallet: Web2PostingWalletView; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading
        error={postingWalletProblem(props.wallet)}
        line="Pays the network fees of every post."
        onBack={props.onBack}
        title="Posting wallet"
      />
      <section aria-label="Posting wallet" class="flex flex-col rounded-lg border border-border px-3 py-1">
        <Show when={props.wallet.balance}>
          {(balance) => <RecordRow label="Left" value={`${balance().posts ? "About " : ""}${aboutPosts(balance().posts)}`} />}
        </Show>
        <RecordRow label="Network" value={props.wallet.network} />
        <RecordRow copy label="Address" last value={props.wallet.address} wrap />
      </section>
    </SetupShell>
  );
}
