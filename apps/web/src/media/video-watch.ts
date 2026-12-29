import type { MediaStatus } from "../../../../packages/community-media/contracts.ts";
import { MediaHttpError } from "./client.ts";

/** As often as the page reads its songs again. */
const EVERY_MS = 15_000;
/** Lists read for a video that is ready. One can leave it out for a moment, but
 * a video that may not be shown never comes. */
const LISTS = 4;

/** Asks about a member's own video until it is posted or will not be, also after
 * the form has closed. Only its status is asked for until then: the list of
 * videos is read again once there is something new in it. */
export async function watchPostedVideo(options: {
  status: () => Promise<MediaStatus>;
  listed: () => boolean;
  refresh: () => void;
  signal: AbortSignal;
}) {
  const { signal } = options;
  for (let lists = 0; lists < LISTS; ) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, EVERY_MS);
      signal.addEventListener("abort", done);
    });
    if (signal.aborted || options.listed()) return;
    if (document.visibilityState === "hidden") continue;
    try {
      const { state } = await options.status();
      if (signal.aborted) return;
      if (state === "ready") {
        lists++;
        options.refresh();
      } else if (state !== "queued" && state !== "processing") return;
    } catch (error) {
      // An answer that will not change. Any other failure is asked again.
      if (error instanceof MediaHttpError && [401, 403, 404, 409, 410].includes(error.status)) return;
    }
  }
}
