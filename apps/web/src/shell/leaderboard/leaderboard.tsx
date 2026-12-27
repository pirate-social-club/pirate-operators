import { For, Match, Show, Switch } from "solid-js";
import {
  Avatar, IconArrowLeft, IconButton, IconCheck, IconFire, cn,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import type { Leaderboard, PersonalStanding, Standing } from "./projection.ts";

const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const dayCount = (count: number) => count === 1 ? "1 day" : `${count} days`;

function StreakSummary(props: { viewer: PersonalStanding }) {
  return (
    <section aria-label="Your streak" class="rounded-2xl border border-border-soft bg-card p-5 lg:col-start-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-3 text-warning">
          <IconFire filled class="size-10 shrink-0" />
          <div>
            <div class="text-4xl leading-10 font-bold tabular-nums">{props.viewer.current}</div>
            <div class="text-sm leading-5 text-foreground">day streak</div>
          </div>
        </div>
        <div class="text-end" aria-label={`Your rank ${props.viewer.rank}`}>
          <div class="text-3xl leading-10 font-bold tabular-nums">{props.viewer.rank}</div>
          <div class="text-sm leading-5 text-muted-foreground">your rank</div>
        </div>
      </div>
      <div role="list" aria-label="This week's streak days" class="flex justify-between pt-4">
        <For each={days}>
          {(day, index) => {
            const earned = () => props.viewer.week[index()];
            return (
              <div role="listitem" aria-label={`${day}: ${earned() ? "earned" : "not earned"}`}
                class="flex flex-col items-center gap-1 text-xs text-muted-foreground">
                <span class={cn("grid size-6 place-items-center rounded-full",
                  earned() ? "bg-warning text-background" : "border-2 border-border")}>
                  <Show when={earned()}><IconCheck class="size-3.5" /></Show>
                </span>
                {day[0]}
              </div>
            );
          }}
        </For>
      </div>
      <div class="mt-4 grid grid-cols-2 border-t border-border-soft pt-4">
        <div>
          <div class="text-base leading-6 font-semibold">{dayCount(props.viewer.best)}</div>
          <div class="text-sm leading-5 text-muted-foreground">Best streak</div>
        </div>
        <div>
          <div class="text-base leading-6 font-semibold">{dayCount(props.viewer.days)}</div>
          <div class="text-sm leading-5 text-muted-foreground">In total</div>
        </div>
      </div>
    </section>
  );
}

function LeaderboardRow(props: { row: Standing; own?: boolean }) {
  return (
    <div class={cn("flex min-w-0 items-center gap-2", props.own
      ? "h-14 rounded-xl border border-primary bg-primary-subtle px-[calc(0.5rem-1px)] font-semibold"
      : "h-[52px] px-2")}>
      <span class={cn("min-w-8 shrink-0 text-center tabular-nums", !props.own && "text-muted-foreground")}>
        {props.row.rank}
      </span>
      <Avatar class="shrink-0" size="sm" fallback={props.row.handle} />
      <bdi class="min-w-0 flex-1 truncate" title={props.own ? undefined : props.row.handle}>
        {props.own ? "You" : props.row.handle}
      </bdi>
      <span class="inline-flex min-w-14 shrink-0 items-center justify-end gap-1.5 font-bold text-warning tabular-nums"
        aria-label={`${props.row.current} day streak`}>
        <span>{props.row.current}</span>
        <IconFire filled class="size-5 shrink-0" />
      </span>
    </div>
  );
}

function Standings(props: { board: Extract<Leaderboard, { kind: "ready" }> }) {
  return (
    <Show when={props.board.rows.length} fallback={<ErrorState page="whole" tone="calm" title="No streaks yet" />}>
      <div class={cn("grid min-w-0 items-start gap-3 pt-5 text-base leading-6 md:pt-4 lg:gap-6",
        props.board.viewer && "pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-0 lg:grid-cols-[minmax(0,1fr)_320px]")}>
        <Show when={props.board.viewer}>
          {(viewer) => <StreakSummary viewer={viewer()} />}
        </Show>
        <div class="min-w-0 md:rounded-2xl md:border md:border-border-soft md:p-3 lg:col-start-1 lg:row-start-1">
          <ol aria-label="Leaderboard" class="flex flex-col">
            <For each={props.board.rows}>
              {(row) => <li value={row.rank}><LeaderboardRow row={row} /></li>}
            </For>
          </ol>
          <Show when={props.board.viewer}>
            {(viewer) => (
              <div class="fixed inset-x-0 bottom-0 z-30 border-t border-border-soft bg-background px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:static md:mt-3 md:px-0 md:pb-0">
                <LeaderboardRow row={viewer()} own />
              </div>
            )}
          </Show>
        </div>
      </div>
    </Show>
  );
}

export function LeaderboardPage(props: {
  title: string;
  board: Leaderboard;
  onBack: () => void;
  onSignIn?: () => void;
  onRetry?: () => void;
}) {
  const ready = () => {
    const board = props.board;
    return board.kind === "ready" ? board : undefined;
  };
  return (
    <div class="w-full md:px-8">
      <main class="mx-auto w-full min-w-0 max-w-[960px] px-4 pt-[calc(env(safe-area-inset-top)+3.5rem)] text-foreground md:px-0 md:pt-6 md:pb-12">
        <header class="fixed inset-x-0 top-0 z-40 border-b border-border-soft bg-background pt-[env(safe-area-inset-top)] md:static md:border-0 md:pt-0">
          <div class="flex h-14 items-center gap-2 px-5 md:px-0">
            <IconButton aria-label="Back" class="size-10 shrink-0" variant="ghost" onClick={props.onBack}>
              <IconArrowLeft class="size-5 rtl:rotate-180" />
            </IconButton>
            <div class="min-w-0 flex-1 text-center md:text-start">
              <h1 class="truncate text-base leading-5 font-semibold">Leaderboard</h1>
              <div class="truncate text-sm leading-5 text-muted-foreground">{props.title}</div>
            </div>
            <div class="w-10 shrink-0 md:hidden" />
          </div>
        </header>
        <Switch>
          <Match when={props.board.kind === "loading"}>
            <ListSkeleton label="Loading leaderboard" rows={8} class="pt-5" />
          </Match>
          <Match when={props.board.kind === "signed-out"}>
            <ErrorState page="whole" tone="calm" title="Sign in to see the leaderboard"
              primaryAction={props.onSignIn ? { label: "Sign in", onClick: props.onSignIn } : undefined} />
          </Match>
          <Match when={props.board.kind === "unavailable"}>
            <ErrorState page="whole" tone="failed" error title="Leaderboard unavailable"
              primaryAction={props.onRetry ? { label: "Try again", onClick: props.onRetry } : undefined} />
          </Match>
          <Match when={ready()}>{(board) => <Standings board={board()} />}</Match>
        </Switch>
      </main>
    </div>
  );
}
