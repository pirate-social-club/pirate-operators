// Only the public feed that consumed the opening response may offer a video.
let first: { video: HTMLVideoElement; claim: () => void } | undefined;

export function offerFirstVideo(video: HTMLVideoElement, claim: () => void) {
  first = { video, claim };
}

export function takeFirstVideo(url: string) {
  const offered = first;
  first = undefined;
  if (offered?.video.getAttribute("src") !== url) return;
  offered.claim();
  return offered.video;
}
