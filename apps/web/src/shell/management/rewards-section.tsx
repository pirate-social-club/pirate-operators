// Paper Flows/Rewards/Manage.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Avatar, Button, IconCaretRight } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import {
  taskCopy,
  type RewardRow,
  type RewardSong,
  type RewardTask,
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
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        class="flex w-full items-center gap-3 px-4 py-3 text-start enabled:hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        disabled={props.disabled}
        onClick={() => props.onClick()}
      >
        {props.media}
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate font-medium">{props.title}</span>
          <span class="truncate text-sm text-muted-foreground">{props.detail}</span>
        </span>
        <Show when={!props.disabled}>
          <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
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

/** What needs the owner today, then every song that has or had rewards. */
export function RewardsHome(props: {
  readonly tasks: readonly RewardTask[];
  readonly songs: readonly RewardSong[];
  readonly onTask: (task: RewardTask) => void;
  readonly onSong: (song: RewardSong) => void;
}) {
  return (
    <Show
      when={props.tasks.length || props.songs.length}
      fallback={
        <div class="grid flex-1 place-items-center">
          <ErrorState centered title="No rewards yet" description="Boost a song to start one." />
        </div>
      }
    >
      <Show when={props.tasks.length}>
        <Group label="To do">
          <For each={props.tasks}>
            {(task) => (
              <Row
                title={taskCopy(task).title}
                detail={task.checking ? `${task.song} · Checking payment` : taskCopy(task).detail}
                disabled={task.checking}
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
    </Show>
  );
}

/** Who one payment covers. Next leads to a single Review for all of them. */
export function RewardWinners(props: {
  readonly task: Extract<RewardTask, { kind: "winners" }>;
  readonly onNext: () => void;
}) {
  return (
    <div class="flex flex-1 flex-col gap-4">
      <ul class="flex flex-col divide-y divide-border-soft border-b border-border-soft">
        <For each={props.task.winners}>
          {(winner) => (
            <li class="flex items-center gap-3 py-3">
              <Avatar size="sm" class="size-8 shrink-0" fallback={winner.name} fallbackSeed={winner.id} />
              <span class="min-w-0 flex-1 truncate font-medium">{winner.name}</span>
              <span class="font-semibold">{winner.amount}</span>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.task.unclaimed}>
        {(count) => (
          <p class="text-sm text-muted-foreground">
            {count() === 1 ? "1 hasn't claimed yet." : `${count()} haven't claimed yet.`}
          </p>
        )}
      </Show>
      <div class="sticky bottom-0 -mx-5 -mb-5 mt-auto border-t border-border-soft bg-background px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 md:static md:m-0 md:flex md:justify-end md:border-0 md:p-0">
        <Button class="w-full md:w-auto" onClick={() => props.onNext()}>
          Next
        </Button>
      </div>
    </div>
  );
}
