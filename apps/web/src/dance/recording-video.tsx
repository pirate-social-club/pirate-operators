import type { JSX } from "@solidjs/web";
import { omit, onCleanup } from "solid-js";

type RecordingVideoProps = Omit<JSX.VideoHTMLAttributes<HTMLVideoElement>, "ref"> & {
  bind?: (element: HTMLVideoElement | undefined) => void;
};

export function RecordingVideo(props: RecordingVideoProps) {
  let video: HTMLVideoElement | undefined;
  const attributes = omit(props, "bind");
  // Own the recording for exactly the lifetime of this conditional video.
  // Solid 2 ref callbacks run outside the component's cleanup scope.
  onCleanup(() => {
    if (!video) return;
    props.bind?.(undefined);
    video.pause();
    video.removeAttribute("src");
    video.load();
  });
  return (
    <video
      {...attributes}
      ref={(element) => {
        video = element;
        props.bind?.(element);
      }}
    />
  );
}
