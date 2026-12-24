// Live-page row of the wallet that pays the network fees of every post. Posts
// that wait for funds go on by themselves after a refill, so it has no button.
import { Show } from "solid-js";
import { cn, IconWarningCircle, TokenETH } from "../design-system.ts";
import type { Web2PostingWalletView } from "../../server/web2-posting-wallet.ts";
import { CopyButton } from "./setup-shell.tsx";

/** Two leading digits: the fee moves, so a precise number would be false. */
function about(posts: number): string {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, posts))) - 1);
  return (Math.floor(posts / unit) * unit).toLocaleString("en-US");
}

export function postingWalletDetail(wallet: Web2PostingWalletView): string {
  const balance = wallet.balance;
  if (!balance) return "Couldn’t read the balance.";
  if (wallet.feesTooHigh) return `Network fees are too high.${balance.waitingSongs ? " Posts are waiting." : ""}`;
  const posts = `${about(balance.posts)} ${balance.posts === 1 ? "post" : "posts"}`;
  if (!balance.low) return `Enough for about ${posts}`;
  const waiting = balance.waitingSongs;
  if (waiting) return `Add funds. ${waiting} ${waiting === 1 ? "post is" : "posts are"} waiting.`;
  return balance.posts === 0 ? "Add funds to post." : `Add funds. About ${posts} left.`;
}

export function PostingWalletRow(props: { wallet: Web2PostingWalletView }) {
  const attention = () => !props.wallet.balance || props.wallet.balance.low || props.wallet.feesTooHigh;
  return (
    <section
      aria-label="Posting wallet"
      class="flex flex-col gap-1.5 rounded-2xl border border-border px-5 py-4"
      data-posting-wallet=""
    >
      <div class="flex items-center gap-4">
        <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
          <TokenETH class="size-[22px]" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="text-base font-semibold leading-6">Posting wallet</div>
          <p class={cn("text-sm leading-5", attention() ? "text-destructive-text" : "text-muted-foreground")}>
            {postingWalletDetail(props.wallet)}
          </p>
        </div>
        <Show when={attention()}>
          <IconWarningCircle aria-hidden="true" class="size-6 shrink-0 text-destructive-text" />
        </Show>
      </div>
      {/* Copy gives the whole address. The button is taller than its line, so it reaches into the space around it. */}
      <div class="-my-2 -me-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2">
        <p class="text-sm leading-5 text-muted-foreground">
          {props.wallet.network} ·{" "}
          <span aria-hidden="true" class="font-mono text-foreground" title={props.wallet.address}>
            {props.wallet.address.slice(0, 6)}…{props.wallet.address.slice(-4)}
          </span>
          <span class="sr-only">{props.wallet.address}</span>
        </p>
        <CopyButton class="contents" label="address" value={props.wallet.address} />
      </div>
    </section>
  );
}
