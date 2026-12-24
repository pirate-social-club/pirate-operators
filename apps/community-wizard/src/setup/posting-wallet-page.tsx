// The wallet that pays the network fees of every post, opened from Settings.
// Posts that wait for funds go on by themselves after a refill, so it has no button.
import { Show } from "solid-js";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { AddressFact, SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { aboutPosts } from "./settings-values.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

/** What is wrong, if anything is. */
export function postingWalletProblem({ balance, feesTooHigh }: Web2PostingWalletView): string | undefined {
  if (!balance) return "Couldn’t check the balance.";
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
        line="Pays the fee for each new post."
        onBack={props.onBack}
        title="Posting wallet"
      />
      <SettingsFacts label="Posting wallet">
        <Show when={props.wallet.balance}>
          {(balance) => (
            <SettingsFact label="Left" value={balance().posts ? `About ${aboutPosts(balance().posts)}` : "No posts"} />
          )}
        </Show>
        <SettingsFact label="Network" value={props.wallet.network} />
        <AddressFact address={props.wallet.address} />
      </SettingsFacts>
    </SetupShell>
  );
}
