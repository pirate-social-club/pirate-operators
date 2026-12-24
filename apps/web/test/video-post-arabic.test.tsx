// A page opened in Arabic says why a video did not go up in Arabic, and marks
// those words as Arabic for the reader and the screen reader. The address is
// set first: the media client loads its Arabic when it is itself loaded.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mediaErrorsLoaded } from "../src/media/client.ts";
import * as stories from "../src/media/video-post.stories.tsx";

vi.hoisted(() => history.replaceState(null, "", "?lang=ar"));

const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  URL.createObjectURL = () => "blob:story";
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test.each([
  ["NoRoom", "alert", "لا توجد مساحة لفيديو آخر. أزل واحدًا من Settings، أو حاول لاحقًا."],
  ["TooManyUnfinished", "alert", "هناك الكثير من الفيديوهات أو الرقصات غير المكتملة. اسحب فيديو من Settings، ضمن Your videos. تُزال الرقصات غير المكتملة بعد يومين."],
  ["UploadStopped", "status", "توقّف الرفع. الفيديو محفوظ هنا."],
] as const)("%s", async (name, role, words) => {
  await mediaErrorsLoaded;
  const story = stories[name] as unknown as {
    render: () => ReturnType<typeof document.createElement>;
  };
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => story.render(), host));
  await vi.waitFor(() => {
    if (name === "UploadStopped")
      [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Stop")?.click();
    const shown = [...host.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find((each) => each.textContent?.trim() === words);
    expect([shown?.lang, shown?.dir]).toEqual(["ar", "rtl"]);
  }, { timeout: 5_000 });
}, 20_000);
