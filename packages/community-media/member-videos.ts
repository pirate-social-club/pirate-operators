// The owner's switch that stops the videos of all members, not the owner's own.
// One row beside the other small facts in karaoke_state, so an installed community
// needs no migration. A video that already has its place at the storage is finished.
// One that has none waits, and goes in its turn once members may post again.
const STOPPED = "memberVideosStopped";
/** The form keeps a video that is refused with a code that begins so. */
export const MEMBER_VIDEOS_STOPPED = "media_capacity_full_members_stopped";
export const memberVideosStopped =
  `EXISTS(SELECT 1 FROM karaoke_state stops WHERE stops.key='${STOPPED}')`;
export const areMemberVideosStopped = async (db: D1Database) =>
  (await db.prepare(`SELECT ${memberVideosStopped} AS stopped`).first<{ stopped: number }>())?.stopped === 1;
export const stopMemberVideos = (db: D1Database, stopped: boolean, now: number) =>
  (stopped
    ? db.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)").bind(STOPPED, String(now))
    : db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(STOPPED)
  ).run();
