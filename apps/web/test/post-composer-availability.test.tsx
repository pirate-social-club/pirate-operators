import { render } from "@solidjs/web";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CommunityPostComposer,
  type CommunityPostComposerProps,
  type SongComposerPort,
  type TextComposerPort,
} from "../src/media/community-post-composer.tsx";
import type { MediaClient } from "../src/media/client.ts";
import type { VideoComposerPorts } from "../src/media/video-flow.ts";

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const noPosting = "Not available here.";
const song = (allowed: boolean, chooseFile = vi.fn()) =>
  ({
    owner: { items: () => [] },
    capability: { allowed, reason: "fixture" },
    composer: {},
    publish: vi.fn(),
    chooseFile,
    unresolved: () => false,
    render: () => <p>Song form</p>,
  }) as unknown as SongComposerPort;
const text = (allowed: boolean, submit = vi.fn()) =>
  ({
    owner: { items: () => [], submit },
    capability: { allowed, reason: "fixture" },
  }) as unknown as TextComposerPort;
const video = {} as VideoComposerPorts;

function mount(ports: Partial<CommunityPostComposerProps>, phone = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <CommunityPostComposer
          open
          onOpenChange={() => {}}
          community={{ id: "0x1111", name: "Harbor Lights" }}
          accountId="account-a"
          client={{} as MediaClient}
          {...ports}
        />
      ),
      host,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) =>
        (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === name,
    );
  return { host, button, title: () => host.querySelector<HTMLInputElement>("#text-post-title") };
}

describe.each([
  ["desktop", false],
  ["phone", true],
] as const)("what a community takes, %s", (_name, phone) => {
  test("a song-only community shows the song entry and never says posting is unavailable", () => {
    const chooseFile = vi.fn();
    const view = mount({ song: song(true, chooseFile) }, phone);
    expect(view.host.textContent).not.toContain(noPosting);
    if (!phone) {
      // A computer opens on the form itself.
      expect(view.host.textContent).toContain("Song form");
      expect(view.title()).toBeNull();
      return;
    }
    expect(view.button("Post a song")).toBeDefined();
    // No form that can never be sent.
    expect(view.title()).toBeNull();
    expect(view.button("Post")).toBeUndefined();

    const picker = view.host.querySelector<HTMLInputElement>('input[aria-label="Choose a song file"]')!;
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    Object.defineProperty(picker, "files", { value: [file] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(chooseFile).toHaveBeenCalledWith(file);
  });

  test("a community that takes video shows the video entry and no warning", () => {
    // On a computer the song form is up when songs are taken, under the kinds.
    for (const ports of [{ video }, { video, song: song(false) }, ...(phone ? [{ video, song: song(true) }] : [])]) {
      const view = mount(ports, phone);
      expect(view.host.textContent).not.toContain(noPosting);
      expect(view.button("Post a video")).toBeDefined();
    }
  });

  test("a community that takes nothing says so and cannot be posted to", () => {
    for (const ports of [{}, { song: song(false) }, { text: text(false), song: song(false) }]) {
      const view = mount(ports, phone);
      expect(view.host.textContent).toContain(noPosting);
      expect(view.button("Post a song")).toBeUndefined();
      expect(view.button("Post a video")).toBeUndefined();
      expect(view.button("Post")!.disabled).toBe(true);
    }
  });

  test("text stays the form where text is taken, beside whatever else is", () => {
    const submit = vi.fn();
    for (const ports of [{ text: text(true, submit) }, { text: text(true, submit), song: song(true), video }]) {
      const view = mount(ports, phone);
      expect(view.host.textContent).not.toContain(noPosting);
      expect(view.title()).not.toBeNull();
      expect(view.button("Post")).toBeDefined();
    }
  });
});
