/** Values are read from a real media element; unknown metadata stays unknown. */
export function mediaFacts(
  media: Pick<HTMLMediaElement, "duration" | "currentTime" | "readyState">,
) {
  return {
    duration:
      media.readyState >= 1 &&
      Number.isFinite(media.duration) &&
      media.duration > 0
        ? media.duration
        : undefined,
    position:
      Number.isFinite(media.currentTime) && media.currentTime >= 0
        ? media.currentTime
        : undefined,
  };
}
export function timeLabel(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
    return "--:--";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
export function seekMedia(
  media: Pick<HTMLMediaElement, "duration" | "currentTime" | "readyState">,
  ms: number,
) {
  const { duration } = mediaFacts(media);
  if (duration === undefined || !Number.isFinite(ms)) return false;
  media.currentTime = Math.max(0, Math.min(duration, ms / 1000));
  return true;
}

// A native pause cannot cancel a start that is still waiting for access
// or metadata. Keep that intent with the session that owns the element.
const managed = new WeakMap<HTMLMediaElement, () => void>();

export function registerPlaybackPause(
  media: HTMLMediaElement,
  pause: () => void,
) {
  managed.set(media, pause);
  return () => managed.delete(media);
}

export function pauseMedia(media: HTMLMediaElement) {
  const pause = managed.get(media);
  if (pause) pause();
  else media.pause();
}
