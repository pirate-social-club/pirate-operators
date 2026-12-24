// A file of its own: a constant more in common.ts changes the pinned bundles of the hosted Workers.
import { MAX_AUDIO_BYTES } from "./common.ts";

/** Room that a new song needs: the recording, its two stems and the copy that is played later. */
export const SONG_ROOM = 4 * MAX_AUDIO_BYTES;
