import { createMemo } from "solid-js";
import { MediaFeed } from "./MediaFeed.tsx";
import { mediaClient } from "./client.ts";

export function DanceHomeRoute(props: {
  csrf: () => string;
  onSong: (songKey: string, songRevision: number) => void;
  onBrowseSongs: () => void;
  showUnsupportedLabels?: boolean;
}) {
  const client = createMemo(() => mediaClient(props.csrf));
  return (
    <MediaFeed
      client={client()}
      onSong={props.onSong}
      onBrowseSongs={props.onBrowseSongs}
      showUnsupportedLabels={props.showUnsupportedLabels ?? true}
      moreBelowHeader={false}
    />
  );
}
