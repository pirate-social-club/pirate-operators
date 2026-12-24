// Live-page row of the disk that new posts fill. The owner reads it before posts stop.
import { Show } from "solid-js";
import type { PostRoom } from "../../../../packages/community-media/room.ts";
import { cn, IconWarningCircle } from "../design-system.ts";
import { IconHardDrive } from "./setup-marks.tsx";

const GB = 1024 ** 3;
export function postRoomDetail({ left, low, live }: PostRoom): string {
  if (left === undefined) return `Couldn’t read the server’s disk. Nobody can post${live ? " or start a new live" : ""} until it can be read.`;
  // Rounded down, so it never promises more than there is.
  const room = left < GB ? "Less than 1 GB" : `About ${Math.floor(left / GB).toLocaleString("en-US")} GB`;
  if (!low) return `${room} left`;
  const wayOut = "Get a larger disk, or wait: most videos are deleted 30 days after they were posted.";
  const stops = live ? "new posts and new lives" : "new posts";
  return left === 0 ? `No room left, so ${stops} have stopped. ${wayOut}` : `${room} left, then ${stops} stop. ${wayOut}`;
}

export function PostRoomRow(props: { room: PostRoom }) {
  return (
    <section
      aria-label="Room for new posts"
      class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4"
    >
      <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
        <IconHardDrive class="size-[22px]" />
      </span>
      <div class="min-w-0 flex-1">
        <div class="text-base font-semibold leading-6">Room for new posts</div>
        <p class={cn("text-sm leading-5", props.room.low ? "text-destructive-text" : "text-muted-foreground")}>
          {postRoomDetail(props.room)}
        </p>
      </div>
      <Show when={props.room.low}>
        <IconWarningCircle aria-hidden="true" class="size-6 shrink-0 text-destructive-text" />
      </Show>
    </section>
  );
}
