// Who has won and how each prize stands, for the wallet that pays. It only
// reads: paying starts under Ready claims
// and goes on under Recorded payments.
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Card, CardContent, CardHeader, Type } from "../design-system.ts";
import type { RewardWinner, WinnerStatus } from "../shell/management/reward-tasks.ts";
import { WinnerRow } from "../shell/management/rewards-section.tsx";
import { dollars } from "./reward-wallet.ts";
import { rewardWinners, type RewardWinnersPage } from "./rewards-data.ts";

const order: WinnerStatus[] = ["finish", "ready", "paying", "unclaimed", "paid", "expired"];
const day = (at: number) =>
  new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/** The pages as one list: a drawing that meets the end of a page is one drawing. */
function drawingsOf(pages: readonly RewardWinnersPage[]) {
  const drawings = new Map<string, { id: string; title: string; winners: RewardWinner[] }>();
  for (const page of pages)
    for (const row of page.drawings) {
      const drawing = drawings.get(row.offerId) ?? {
        id: row.offerId,
        title: `${row.songTitle ?? "Drawing"} · ${day(row.drawnAt)}`,
        winners: [],
      };
      for (const winner of row.winners)
        drawing.winners.push({
          id: winner.id,
          name: winner.name ?? winner.wallet,
          wallet: winner.name ? winner.wallet : undefined,
          amount: dollars(winner.amountAtomic, page.decimals),
          status: winner.state,
          until:
            winner.state === "unclaimed" && winner.claimBy !== null
              ? `until ${day(winner.claimBy)}`
              : undefined,
        });
      drawings.set(row.offerId, drawing);
    }
  return [...drawings.values()].map((drawing) => ({
    ...drawing,
    winners: drawing.winners.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)),
  }));
}

export function RewardWinnersCard(props: {
  /** Another number reads the list again. */
  round: number;
  read?: typeof rewardWinners;
  /** Leads to the ready claims, when there are any. */
  onPay?: () => void;
  /** Leads to the recorded payments. */
  onFinish?: () => void;
}) {
  const [pages, setPages] = createSignal<readonly RewardWinnersPage[] | null>(null),
    [failed, setFailed] = createSignal(false),
    [reading, setReading] = createSignal(false);
  let shown = 1,
    serial = 0;
  onCleanup(() => void serial++);
  /** Reads every shown page again, because a payment changes rows in any of them. */
  async function read() {
    const mine = ++serial;
    setReading(true);
    try {
      const next: RewardWinnersPage[] = [];
      for (let after: string | undefined; next.length < shown; ) {
        const page = await (props.read ?? rewardWinners)(after);
        if (mine !== serial) return;
        next.push(page);
        if (!page.next) break;
        after = page.next;
      }
      setPages(next);
      setFailed(false);
    } catch {
      // Rows already read stay, but may be old: the line above them says so.
      if (mine === serial) setFailed(true);
    } finally {
      if (mine === serial) setReading(false);
    }
  }
  createEffect(() => props.round, () => void read());
  const drawings = createMemo(() => drawingsOf(pages() ?? []));
  return (
    <Card data-reward-winners>
      <CardHeader>
        <Type as="h2" variant="h3">
          Winners
        </Type>
      </CardHeader>
      <CardContent class="flex flex-col gap-4">
        <Show when={failed()}>
          <Type as="p" role="status">
            Couldn’t load the winners.
          </Type>
          <Button variant="outline" disabled={reading()} onClick={() => void read()}>
            Try again
          </Button>
        </Show>
        <For each={drawings()}>
          {(drawing) => (
            <section class="flex flex-col" aria-label={drawing.title}>
              <h3 class="text-sm font-medium text-muted-foreground">{drawing.title}</h3>
              <ul class="flex flex-col divide-y divide-border-soft border-b border-border-soft">
                <For each={drawing.winners}>{(winner) => <WinnerRow winner={winner} onFinish={props.onFinish} />}</For>
              </ul>
            </section>
          )}
        </For>
        <Show when={!failed() && !drawings().length}>
          <Type as="p">{pages() ? "No winners yet." : "Loading winners…"}</Type>
        </Show>
        <Show when={pages()?.at(-1)?.next}>
          <Button
            variant="outline"
            disabled={reading()}
            onClick={() => {
              shown++;
              void read();
            }}
          >
            Show more
          </Button>
        </Show>
        <Show when={props.onPay}>
          <Button onClick={() => props.onPay?.()}>Pay winners</Button>
        </Show>
      </CardContent>
    </Card>
  );
}
