// Paper Flows/Rewards/Manage: the shared daily drawing, what needs the owner
// today, each song's entries and the drawings before.
import type { JSX } from "@solidjs/web";
import { For, Match, Show, Switch } from "solid-js";
import { Avatar, Button, IconCaretRight, cn } from "../../design-system.ts";
import { liveStatusLocale, wordsAttrs } from "../../live-status-locale.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import { PageActions } from "./page-actions.tsx";
import {
  accountCopy,
  taskCopy,
  type AccountTask,
  type PastDrawing,
  type RewardRow,
  type RewardSong,
  type RewardTask,
  type RewardWinner,
  type WinnerStatus,
} from "./reward-tasks.ts";

function Group(props: { label: string; children: JSX.Element }) {
  return (
    <section class="flex flex-col gap-2" aria-label={props.label}>
      <h2 class="text-sm font-medium text-muted-foreground">{props.label}</h2>
      <ul class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl bg-card">
        {props.children}
      </ul>
    </section>
  );
}

function Row(props: {
  title: string;
  detail: string;
  media?: JSX.Element;
  value?: string;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        class="flex w-full items-center gap-3 px-4 py-3 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => props.onClick()}
      >
        {props.media}
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate font-medium">{props.title}</span>
          <span class="truncate text-sm text-muted-foreground">{props.detail}</span>
        </span>
        <Show when={props.value} fallback={<IconCaretRight class="size-5 shrink-0 text-muted-foreground" />}>
          <span class="shrink-0 text-sm text-muted-foreground">{props.value}</span>
        </Show>
      </button>
    </li>
  );
}

export function RewardRows(props: { rows: readonly RewardRow[] }) {
  return (
    <dl class="flex flex-col divide-y divide-border-soft border-b border-border-soft">
      <For each={props.rows}>
        {(row) => (
          <div class="flex items-center justify-between gap-4 py-3.5">
            <dt class="text-muted-foreground">{row.label}</dt>
            <dd class="min-w-0 truncate font-semibold">{row.value}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

function PastDrawings(props: { past: readonly PastDrawing[] }) {
  return (
    <section class="flex flex-col gap-2" aria-label="Past drawings">
      <h2 class="text-sm font-medium text-muted-foreground">Past drawings</h2>
      <ul class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl bg-card">
        <For each={props.past}>
          {(drawing) => (
            <li class="flex gap-3 px-4 py-2 text-sm">
              <span class="w-24 shrink-0 py-1 text-muted-foreground">{drawing.date}</span>
              <ul class="flex min-w-0 flex-1 flex-col">
                <For each={drawing.results}>
                  {(result) => (
                    <li class="flex justify-between gap-3 py-1">
                      <span class="min-w-0 truncate">{result.song}</span>
                      <span class="shrink-0 text-muted-foreground">{result.outcome}</span>
                    </li>
                  )}
                </For>
              </ul>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

export interface RewardsHomeProps {
  readonly state?: "ready" | "loading" | "failed";
  readonly onRetry?: () => void;
  /** "Closes 18:00", "Picking winners" or "Result is late". */
  readonly drawing: string;
  /** Money to look after. Shown first: an unknown transfer blocks the rest. */
  readonly accountTasks?: readonly AccountTask[];
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly past: readonly PastDrawing[];
  readonly onAccountTask?: (task: AccountTask) => void;
  readonly onTask: (task: RewardTask) => void;
  readonly onSong: (song: RewardSong) => void;
}

export function RewardsHome(props: RewardsHomeProps) {
  const toDo = () => (props.accountTasks?.length ?? 0) + props.tasks.length;
  return (
    <Switch>
      <Match when={props.state === "loading"}>
        <ListSkeleton label="Loading rewards" rows={7} />
      </Match>
      <Match when={props.state === "failed"}>
        <ErrorState
          page="whole"
          error
          tone="failed"
          title="Couldn’t load rewards"
          primaryAction={{ label: "Try again", onClick: () => props.onRetry?.() }}
        />
      </Match>
      <Match when={!toDo() && !props.songs.length}>
        <ErrorState page="whole" tone="calm" title="No rewards yet" />
      </Match>
      <Match when={true}>
        <div class="flex items-center justify-between gap-4">
          <h2 class="font-semibold">Today’s drawing</h2>
          <span class="text-muted-foreground">{props.drawing}</span>
        </div>
        <Show when={toDo()}>
          <Group label="To do">
            <For each={props.accountTasks ?? []}>
              {(task) => (
                <Row
                  title={accountCopy(task).title}
                  detail={accountCopy(task).detail}
                  onClick={() => props.onAccountTask?.(task)}
                />
              )}
            </For>
            <For each={props.tasks}>
              {(task) => (
                <Row
                  title={taskCopy(task).title}
                  detail={task.checking ? "Checking payment" : taskCopy(task).detail}
                  onClick={() => props.onTask(task)}
                />
              )}
            </For>
          </Group>
        </Show>
        <Show when={props.songs.length}>
          <Group label="Songs">
            <For each={props.songs}>
              {(song) => (
                <Row
                  title={song.title}
                  detail={song.summary}
                  value={song.left}
                  media={
                    <span class="size-10 shrink-0 overflow-hidden rounded-lg bg-muted">
                      <Show when={song.coverSrc}>
                        {(src) => <img src={src()} alt="" class="size-full object-cover" />}
                      </Show>
                    </span>
                  }
                  onClick={() => props.onSong(song)}
                />
              )}
            </For>
          </Group>
        </Show>
        <Show when={props.past.length}>
          <PastDrawings past={props.past} />
        </Show>
      </Match>
    </Switch>
  );
}

const winnerStatus: Record<WinnerStatus, { label: string; class: string }> = {
  ready: { label: "Ready", class: "text-primary-text" },
  finish: { label: "Finish payment", class: "text-primary-text" },
  paying: { label: "Paying", class: "text-muted-foreground" },
  unclaimed: { label: "Not claimed yet", class: "text-muted-foreground" },
  paid: { label: "Paid", class: "text-success" },
  expired: { label: "Expired", class: "text-muted-foreground" },
};

const statusWords = (status: WinnerStatus) =>
  status === "finish" && liveStatusLocale() === "ar" ? "أكمل الدفع" : winnerStatus[status].label;

/** One winner: who, how much, and how it stands, or what `action` offers. */
export function WinnerRow(props: {
  readonly winner: RewardWinner;
  readonly action?: JSX.Element;
  /** Leads to the open payment that "Finish payment" speaks of. */
  readonly onFinish?: () => void;
}) {
  const status = () => (
    <span class={cn("text-sm", winnerStatus[props.winner.status].class)} {...wordsAttrs(statusWords(props.winner.status))}>
      {statusWords(props.winner.status)}
    </span>
  );
  return (
    <li class="flex items-center gap-3 py-3">
      <Avatar size="sm" class="size-8 shrink-0" fallback={props.winner.name} fallbackSeed={props.winner.name} />
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="line-clamp-2 font-medium [overflow-wrap:anywhere]" data-winner-name>
          {/* "tidewatcher.pirate" goes on at its dot, not at its last letter. */}
          <bdi>
            <For each={props.winner.name.split(/(?=\.)/)}>{(part) => <><wbr />{part}</>}</For>
          </bdi>
        </span>
        <Show when={props.winner.wallet}>
          <span class="truncate text-sm text-muted-foreground"><bdi>{props.winner.wallet}</bdi></span>
        </Show>
      </span>
      <Show
        when={props.action}
        fallback={
          <span class="flex shrink-0 flex-col items-end">
            <span class={cn("font-semibold", props.winner.status === "expired" && "text-muted-foreground")}>
              {props.winner.amount}
            </span>
            <Show when={props.winner.status === "finish" && props.onFinish} fallback={status()}>
              <button type="button" class="-my-1 py-1 underline underline-offset-4" onClick={() => props.onFinish?.()}>
                {status()}
              </button>
            </Show>
            <Show when={props.winner.until}>
              <span class="text-xs text-muted-foreground">{props.winner.until}</span>
            </Show>
          </span>
        }
      >
        <span class="shrink-0 font-semibold">{props.winner.amount}</span>
        {props.action}
      </Show>
    </li>
  );
}

/** Everyone a drawing owes, and how each one stands. */
export function RewardWinners(props: {
  readonly task: Extract<RewardTask, { kind: "winners" }>;
  /** A payment for another task is open. */
  readonly blocked?: boolean;
  readonly onReview: () => void;
  readonly onPayOne: (winner: RewardWinner) => void;
  /** Goes back to this task's open payment. */
  readonly onOpen: () => void;
}) {
  const paying = () => props.task.winners.some((winner) => winner.status === "paying");
  const payable = () => props.task.winners.some((winner) => winner.status === "ready");
  // One payment at a time: nothing else is offered while one is out.
  const held = () => !!props.blocked || !!props.task.open || !!props.task.checking || paying();
  return (
    <div class="flex flex-1 flex-col gap-4">
      <ul class="flex flex-col divide-y divide-border-soft border-b border-border-soft">
        <For each={props.task.winners}>
          {(winner) => (
            <WinnerRow
              winner={winner}
              action={
                props.task.oneAtATime &&
                (winner.status === "ready" || props.task.open?.winnerId === winner.id) ? (
                  <Show
                    when={props.task.open?.winnerId === winner.id}
                    fallback={
                      <Button
                        size="sm"
                        aria-label={`Pay ${winner.name}`}
                        disabled={held()}
                        onClick={() => props.onPayOne(winner)}
                      >
                        Pay
                      </Button>
                    }
                  >
                    <Button size="sm" variant="secondary" onClick={() => props.onOpen()}>
                      {props.task.checking ? "Check" : "Finish"}
                    </Button>
                  </Show>
                ) : undefined
              }
            />
          )}
        </For>
      </ul>
      <Show when={props.blocked}>
        <p class="text-sm text-muted-foreground">Finish the other payment first.</p>
      </Show>
      <Show when={!props.task.oneAtATime && (payable() || paying())}>
        <PageActions>
          <Button disabled={held()} onClick={() => props.onReview()}>
            {paying() ? `Paying ${props.task.amount}` : `Review ${props.task.amount}`}
          </Button>
        </PageActions>
      </Show>
    </div>
  );
}
