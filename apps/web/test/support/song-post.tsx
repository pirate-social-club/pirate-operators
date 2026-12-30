// Drives the real composer in one or two tabs of the same browser.

import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { vi } from "vitest";
import { CommunityComposerHost } from "../../src/media/community-host.tsx";
import { createCommunityComposerScope } from "../../src/media/community-composer-scope.ts";
import type { UploadLeaseWait } from "../../src/media/community-song-controller.ts";
import { browser, hostContext, mp3, service } from "../../src/media/community-song.fixtures.ts";
export { browser, hostContext, mp3, service };

// jsdom's files cannot read their own bytes.
if (!Blob.prototype.arrayBuffer)
  Blob.prototype.arrayBuffer = function (this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };

export async function until(check: () => unknown, what = "condition") {
  await vi.waitFor(() => {
    flush();
    if (!check()) throw new Error(`Still waiting for ${what}`);
  }, { timeout: 4000, interval: 5 });
}

/** One browser tab showing the composer. */
export function tab(
  server: ReturnType<typeof service>,
  store: ReturnType<typeof browser>,
  options: {
    video?: boolean;
    liveHost?: boolean;
    observeIntervalMs?: number;
    refreshFeed?: () => Promise<void>;
    uploadWait?: UploadLeaseWait;
  } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const contextFor = (csrf?: string) => {
    const value = hostContext(csrf);
    return options.liveHost ? { ...value, session: { ...value.session, liveHost: true } } : value;
  };
  const [context, setContext] = createSignal(contextFor(), { ownedWrite: true });
  const [open, setOpen] = createSignal(true, { ownedWrite: true });
  let scope!: ReturnType<typeof createCommunityComposerScope>;
  const dispose = render(() => {
    scope = createCommunityComposerScope({
      current: context,
      refreshFeed: options.refreshFeed ?? (async () => {}),
      transport: server.transport,
      platform: store.platform,
      observeIntervalMs: options.observeIntervalMs ?? 60_000,
      uploadWait: options.uploadWait,
    });
    return (
      <CommunityComposerHost
        scope={scope}
        open={open()}
        onOpenChange={setOpen}
        // Only the New post picker asks whether video can be posted here.
        video={options.video ? ({} as never) : undefined}
        onLive={options.liveHost ? () => {} : undefined}
      />
    );
  }, host);
  const buttons = () => [...host.querySelectorAll("button")];
  const button = (name: string) =>
    buttons().find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === name);
  const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const choose = (label: string, file: File) => {
    const field = input(label);
    Object.defineProperty(field, "files", { configurable: true, value: [file] });
    field.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
  };
  const type = (id: string, value: string) => {
    const field = host.querySelector<HTMLTextAreaElement>(`#${id}`)!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  /** The composer's close, whichever screen it is showing. */
  const leave = async () => {
    // The form says Cancel on a computer, where a phone has a cross.
    const ways = ["Close composer", "Close song status", "Cancel"];
    self.press(ways.find((name) => button(name)) ?? ways[0]!);
    await until(() => !ways.some((name) => button(name)), "the composer to close");
  };
  const self = {
    host,
    text: () => host.textContent ?? "",
    button,
    choose,
    type,
    title: () => host.querySelector<HTMLTextAreaElement>("#song-track-title")?.value,
    press(name: string) {
      const target = button(name);
      if (!target) throw new Error(`No ${name} button in: ${host.textContent}`);
      target.click();
      flush();
    },
    /** Waits for the button to be usable, then presses it. */
    async tap(name: string) {
      await until(() => button(name) && !button(name)!.disabled, `${name} to be usable`);
      self.press(name);
    },
    async fill(title = "Fixture song", recording = "master") {
      await until(() => input("Upload audio"), "the form");
      choose("Upload audio", mp3(recording));
      await until(() => self.title(), "the title from the file");
      type("song-track-title", title);
      type("song-lyrics", "Fixture lyrics");
      choose("Upload instrumental", mp3("instrumental"));
      choose("Upload vocals", mp3("vocals"));
    },
    posted: () => host.querySelector("[data-posted-song]"),
    alert: () => host.querySelector('[role="alert"]')?.textContent ?? "",
    signIn(csrf: string) {
      setContext(contextFor(csrf));
      flush();
    },
    /** The New post picker is up, with no song form. */
    newPost: () => !!host.querySelector("[data-text-post-panel]"),
    /** A file picker stands behind Song only when there is nothing to return to. */
    picksFile: () => !!input("Choose a song file"),
    /** Leave the composer and come back to it in the same page. */
    async reopen() {
      await leave();
      setOpen(true);
      flush();
    },
    /** The feed's Status button for a sent song, then the composer it opens. */
    async status(id: string) {
      await leave();
      scope.openStatus(id);
      setOpen(true);
      flush();
    },
    close: dispose,
  };
  return self;
}
