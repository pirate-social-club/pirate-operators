import { render } from "@solidjs/web";
import { expect, test, vi } from "vitest";
import { SongPicker } from "../src/media/reference/src/features/posts/post-composer/song-picker.tsx";

function picker() {
  const host = document.createElement("div");
  const songs = ["First", "Second"].map(title => ({
    title, postId: title, artworkSrc: null, artist: "",
  }));
  const preview = vi.fn(async (id: string, _signal: AbortSignal) => "blob:" + id);
  const dispose = render(() => (
    <SongPicker
      communityId="community"
      personaId="member"
      source={async () => ({ songs, nextCursor: null })}
      preview={preview}
      onPick={() => {}}
      onLink={() => {}}
    />
  ), host);
  const audio = host.querySelector("audio")!;
  vi.spyOn(audio, "pause").mockImplementation(() => {});
  const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  return { host, button, preview, play, dispose };
}

test("a failed preview can be retried on the same song", async () => {
  const { host, button, preview, dispose } = picker();
  try {
    preview.mockRejectedValueOnce(new Error("offline"));
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
    button("Play First")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Preview unavailable"));
    button("Play First")!.click();
    await vi.waitFor(() => expect(button("Pause First")).toBeTruthy());
    expect(preview).toHaveBeenCalledTimes(2);
    expect(preview.mock.calls[0]![1].aborted).toBe(true);
  } finally {
    dispose();
  }
});

test("a late resume rejection leaves the next preview playing", async () => {
  const { button, play, dispose } = picker();
  try {
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
    button("Play First")!.click();
    await vi.waitFor(() => expect(button("Pause First")).toBeTruthy());
    button("Pause First")!.click();
    let reject!: () => void;
    play.mockImplementationOnce(() => new Promise<void>((_, fail) => {
      reject = () => fail(new DOMException("paused", "AbortError"));
    }));
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
    button("Play First")!.click();
    await vi.waitFor(() => expect(button("Pause First")).toBeTruthy());
    button("Play Second")!.click();
    await vi.waitFor(() => expect(button("Pause Second")).toBeTruthy());
    reject();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button("Pause Second")).toBeTruthy();
    expect(play).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
  }
});

test("a blocked play shows the failure and Use stops the retried preview", async () => {
  const { host, button, play, dispose } = picker();
  try {
    play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
    button("Play First")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Preview unavailable"));
    button("Play First")!.click();
    await vi.waitFor(() => expect(button("Pause First")).toBeTruthy());
    expect(play).toHaveBeenCalledTimes(2);
    button("Use First")!.click();
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
  } finally {
    dispose();
  }
});
