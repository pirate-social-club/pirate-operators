import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { mediaErrorText, type MediaClient } from "../src/media/client.ts";
import { mediaErrorsAr } from "../src/media/media-error-locale.ts";
import { MediaUpload } from "../src/media/MediaUpload.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

test("video error messages and file picker advertise only MP4 and MOV, not WebM", () => {
  expect(mediaErrorText("media_video_invalid")).toBe("Choose an MP4 or MOV video with a valid picture.");
  expect(mediaErrorText("media_video_invalid")).not.toMatch(/webm/i);
  expect(mediaErrorsAr.media_video_invalid[0]).toBe("Choose an MP4 or MOV video with a valid picture.");
  expect(mediaErrorsAr.media_video_invalid[1]).not.toMatch(/webm/i);

  const host = document.body.appendChild(document.createElement("div"));
  const client = {
    feed: vi.fn(), linked: vi.fn(), capability: vi.fn(),
    reserve: vi.fn(), upload: vi.fn(), status: vi.fn(),
    retry: vi.fn(), withdraw: vi.fn(), abandon: vi.fn(),
  } as unknown as MediaClient;
  dispose = render(() => (
    <MediaUpload
      client={client}
      purpose="public-feed"
      selection={{
        songKey: "0x" + "1".repeat(64),
        songRevision: 1,
        startSample: 0,
        durationSamples: 480_000,
        title: "Fixture song",
      }}
      capability={{ allowed: true, reason: "ok" }}
      onClose={vi.fn()}
    />
  ), host);
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]');
  expect(picker).not.toBeNull();
  expect(picker!.getAttribute("accept")).toBe("video/mp4,video/quicktime");
});
