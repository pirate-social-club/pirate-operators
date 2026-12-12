// A camera can still be starting when the user taps Record. Share the
// outstanding request only while this element still has the same stream.
const starts = new WeakMap<HTMLVideoElement, {
  source: HTMLVideoElement["srcObject"];
  promise: Promise<void>;
}>();

export function playCameraPreview(video: HTMLVideoElement): Promise<void> {
  const source = video.srcObject;
  const current = starts.get(video);
  if (current && current.source === source) return current.promise;
  const promise = video.play();
  starts.set(video, { source, promise });
  const clear = () => {
    if (starts.get(video)?.promise === promise) starts.delete(video);
  };
  promise.then(clear, clear);
  return promise;
}
