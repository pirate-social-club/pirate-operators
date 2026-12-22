// Drives the real composer in one or two tabs of the same browser.

import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { vi } from "vitest";
import { CommunityComposerHost } from "../../src/media/community-host.tsx";
import { createCommunityComposerScope } from "../../src/media/community-composer-scope.ts";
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
  options: { video?: boolean } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const [context, setContext] = createSignal(hostContext(), { ownedWrite: true });
  const [open, setOpen] = createSignal(true, { ownedWrite: true });
  const dispose = render(() => {
    const scope = createCommunityComposerScope({
      current: context,
      refreshFeed: async () => {},
      transport: server.transport,
      platform: store.platform,
      observeIntervalMs: 60_000,
    });
    return (
      <CommunityComposerHost
        scope={scope}
        open={open()}
        onOpenChange={setOpen}
        // Only the New post picker asks whether video can be posted here.
        video={options.video ? ({} as never) : undefined}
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
    async fill(title = "Fixture song") {
      await until(() => input("Upload audio"), "the form");
      choose("Upload audio", mp3("master"));
      await until(() => self.title(), "the title from the file");
      type("song-track-title", title);
      type("song-lyrics", "Fixture lyrics");
      choose("Upload instrumental", mp3("instrumental"));
      choose("Upload vocals", mp3("vocals"));
    },
    posted: () => host.querySelector("[data-posted-song]"),
    alert: () => host.querySelector('[role="alert"]')?.textContent ?? "",
    signIn(csrf: string) {
      setContext(hostContext(csrf));
      flush();
    },
    /** Leave the composer and come back to it in the same page. */
    async reopen() {
      self.press("Close composer");
      await until(() => !button("Close composer"), "the composer to close");
      setOpen(true);
      flush();
    },
    close: dispose,
  };
  return self;
}
