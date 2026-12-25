export interface VideoDeliveryState {
  readonly playback: "pending" | "ready" | "unavailable";
  readonly thumbnail: "pending" | "ready" | "unavailable";
}

export function videoPlaybackMessage(state: VideoDeliveryState): string {
  return state.playback === "pending"
    ? "Playback is being prepared."
    : "Not available here.";
}
export function videoThumbnailMessage(state: VideoDeliveryState): string {
  return state.thumbnail === "pending"
    ? "Thumbnail is being prepared."
    : state.thumbnail === "ready"
      ? "Thumbnail is ready."
      : "Not available here.";
}
