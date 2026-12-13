import { render } from "@solidjs/web";
import { expect, test, vi } from "vitest";
import { SongReviewPreview } from "../src/media/reference/src/features/posts/video-submission/song-review-preview.tsx";

test("unmounting a starting preview releases both players and invalidates pending play", async () => {
  const host = document.createElement("div");
  let finishPlay!: () => void;
  const pending = new Promise<void>((resolve) => { finishPlay = resolve; });
  const audio = {
    currentTime: 0,
    play: vi.fn(() => pending),
    pause: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const dispose = render(() => (
    <SongReviewPreview
      videoUrl="blob:preview"
      audioUrl="blob:audio"
      bounds={{ startMs: 2000, endMs: 9000 }}
      createAudio={() => audio}
    />
  ), host);
  const video = host.querySelector("video")!;
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  const frames = vi.spyOn(window, "requestAnimationFrame");
  try {
    host.querySelector("button")!.click();
    expect(audio.currentTime).toBe(2);
    expect(audio.play).toHaveBeenCalledOnce();
    dispose();
    expect(pause).toHaveBeenCalledOnce();
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(audio.removeEventListener.mock.calls).toEqual(audio.addEventListener.mock.calls);
    frames.mockClear();
    finishPlay();
    await pending;
    await Promise.resolve();
    expect(frames).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
