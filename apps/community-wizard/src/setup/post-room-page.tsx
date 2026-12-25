// The disk that new posts fill, opened from Settings. The owner reads it before posts stop.
import { Show } from "solid-js";
import type { PostRoom } from "../../../../packages/community-media/room.ts";
import { SONG_ROOM } from "../../../../packages/community/song-room.ts";
import { SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { roomFull, roomLeft } from "./settings-values.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

/** What is wrong, if anything is. Uploads and paying for a new Live are refused
 * while the disk is full or does not answer. A Live that is already paid still
 * starts then, so this does not say that nobody can go live. */
export function postRoomProblem({ left, low, live }: PostRoom): string | undefined {
  const newLive = live ? " or set up a new live" : "";
  const nobody = `Nobody can post${newLive}.`;
  if (left === undefined) return `Couldn’t check the disk. ${nobody}`;
  if (roomFull(left)) return `Full. ${nobody}`;
  // A small video still fits when a song no longer does. A new Live needs more than a song.
  if (left < SONG_ROOM) return `Almost full. Nobody can post a song${newLive}.`;
  return low ? "Get a larger disk, or posting stops." : undefined;
}

function leftText(left: number): string {
  if (left === 0) return "None";
  return left < 1024 ** 3 ? roomLeft(left) : `About ${roomLeft(left)}`;
}

export function PostRoomPage(props: { room: PostRoom; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading
        error={postRoomProblem(props.room)}
        line="New posts are kept here."
        onBack={props.onBack}
        title="Room for new posts"
      />
      <SettingsFacts label="Room for new posts">
        <Show when={props.room.left !== undefined}>
          <SettingsFact label="Left" value={leftText(props.room.left ?? 0)} />
        </Show>
        <SettingsFact label="Videos" value="Older ones go when space runs low" />
      </SettingsFacts>
    </SetupShell>
  );
}
