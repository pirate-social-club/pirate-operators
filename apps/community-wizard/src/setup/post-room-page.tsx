// The disk that new posts fill, opened from Settings. The owner reads it before posts stop.
import type { PostRoom } from "../../../../packages/community-media/room.ts";
import { roomLeft } from "./settings-values.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

export function postRoomDetail({ left, low, live }: PostRoom): string {
  if (left === undefined) return `Couldn’t read the server’s disk. Nobody can post${live ? " or start a new live" : ""} until it can be read.`;
  const room = left < 1024 ** 3 ? roomLeft(left) : `About ${roomLeft(left)}`;
  if (!low) return `${room} left`;
  const wayOut = "Get a larger disk, or wait: most videos are deleted 30 days after they were posted.";
  const stops = live ? "new posts and new lives" : "new posts";
  return left === 0 ? `No room left, so ${stops} have stopped. ${wayOut}` : `${room} left, then ${stops} stop. ${wayOut}`;
}

export function PostRoomPage(props: { room: PostRoom; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading
        error={props.room.low ? postRoomDetail(props.room) : undefined}
        line={postRoomDetail(props.room)}
        onBack={props.onBack}
        title="Room for new posts"
      />
    </SetupShell>
  );
}
