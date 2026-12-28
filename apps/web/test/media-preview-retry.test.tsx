import { render } from "@solidjs/web";
import { expect, test, vi } from "vitest";
import { createMemoryExcerptDraftStore } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-draft.ts";
import { SongExcerptComposer, type SongStep } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-composer.tsx";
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

test("a blocked play shows the failure and Next stops the retried preview", async () => {
  const host = document.createElement("div");
  let step: SongStep | undefined;
  const reads: string[] = [];
  const dispose = render(() => (
    <SongExcerptComposer
      store={createMemoryExcerptDraftStore()}
      communityId="community"
      personaId="member"
      songs={async () => ({ songs: [{ title: "First", postId: "First", artworkSrc: null, artist: "" }], nextCursor: null })}
      read={async (request) => {
        const postId = request.kind === "post" ? request.postId : "";
        reads.push(postId);
        return { postId, title: postId, audioUrl: "blob:" + postId };
      }}
      onStep={(next) => { step = next; }}
    />
  ), host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const audio = host.querySelector("audio")!;
  const pause = vi.spyOn(audio, "pause").mockImplementation(() => {});
  const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
  try {
    expect(step?.kind).toBe("list");
    expect(step).not.toHaveProperty("next");
    play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    await vi.waitFor(() => expect(button("Play First")).toBeTruthy());
    button("Play First")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Preview unavailable"));
    button("Play First")!.click();
    await vi.waitFor(() => expect(button("Pause First")).toBeTruthy());
    expect(play).toHaveBeenCalledTimes(2);
    expect(button("Pause First")!.getAttribute("aria-current")).toBe("true");
    pause.mockClear();
    if (step?.kind !== "list" || !step.next) throw new Error("A ticked song offers Next");
    step.next();
    await vi.waitFor(() => expect(step?.kind).toBe("start"));
    expect(button("Pause First")).toBeNull();
    expect(pause).toHaveBeenCalled();
    await vi.waitFor(() => expect(reads).toEqual(["First", "First", "First"]));
  } finally {
    dispose();
  }
});
