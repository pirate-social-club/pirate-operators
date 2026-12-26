import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { SignInSheet } from "../src/live/sign-in-sheet.tsx";
import { CommunitySongComposer } from "../src/media/community-ui/post-composer.tsx";
import { SongStep } from "../src/media/community-ui/song-step.tsx";
import { CommunityComposerHost } from "../src/media/community-host.tsx";
import { createCommunityComposerScope } from "../src/media/community-composer-scope.ts";
import { CATALOG_RELEASE_POLICY } from "../src/media/community-contracts.ts";
import type { SongComposerState } from "../src/media/reference/src/features/posts/post-composer/types.ts";
import type { PostComposerController } from "../src/media/reference/src/features/posts/post-composer/controller.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

function mount(view: () => ReturnType<typeof CommunitySongComposer>) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(view, host));
  return host;
}

describe("Journey 2 defects (failing-first regressions)", () => {
  test("signed-out mobile Home exposes a visible Sign in control without a hidden wrapper", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onSignIn = vi.fn();
    disposers.push(
      render(
        () => (
          <CommunityPages
            view="home"
            hash="#/"
            name="Harbor Lights"
            description="Late-night recordings"
            communityId="0x1111"
            feed={{
              schema: "pirate.community-feed/1",
              communityId: "0x1111",
              posts: [],
            }}
            session={null}
            settling={false}
            busy={false}
            error={false}
            study={false}
            karaoke={false}
            publisher={false}
            canSignIn
            rewards={false}
            offers={null}
            context={() => ({
              version: 1,
              communityId: "0x1111",
              session: null,
              songs: [],
            })}
            onSignIn={onSignIn}
            onSignOut={() => {}}
            onRefresh={() => {}}
            onNavigate={() => {}}
            onLearningLink={() => {}}
          />
        ),
        host,
      ),
    );
    const signInButton = await vi.waitFor(() => {
      const found = [...host.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "Sign in",
      );
      expect(found).toBeDefined();
      return found!;
    });
    // On mobile (< md), no ancestor may carry the `hidden` class that hides Sign in.
    let node: HTMLElement | null = signInButton.parentElement;
    while (node && node !== host) {
      expect(node.classList.contains("hidden")).toBe(false);
      node = node.parentElement;
    }
    signInButton.click();
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  test("SongStep removeAudio clears audio without dead onTabChange('text') call", () => {
    const onTabChange = vi.fn();
    const songUpdate = vi.fn();
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const controller = {
      isMobile: () => true,
      song: {
        state: {
          title: "Midnight Waves",
          primaryAudioUpload: file,
          primaryAudioLabel: "midnight-waves.mp3",
        },
        update: songUpdate,
      },
      fields: {
        lyricsValue: "",
        onLyricsValueChange: vi.fn(),
      },
      tabs: {
        activeTab: "song",
        onTabChange,
      },
    } as unknown as PostComposerController;

    const host = mount(() => <SongStep controller={controller} />);
    const removeButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove audio"]',
    );
    expect(removeButton).not.toBeNull();
    removeButton!.click();
    expect(songUpdate).toHaveBeenCalledTimes(1);
    expect(onTabChange).not.toHaveBeenCalled();
  });

  test("the song form is one page: no review step, language, release policy or videos row", () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const onSubmit = vi.fn();

    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          issue: () => "",
        }}
        submit={{ label: "Post", onSubmit }}
      />
    ));
    expect(host.querySelector<HTMLTextAreaElement>("#song-track-title")!.value).toBe("Midnight Waves");
    expect(host.querySelector("#song-lyrics")).not.toBeNull();
    expect(host.textContent).not.toContain("Review");
    expect(host.textContent).not.toContain("Language");
    expect(host.textContent).not.toContain("English");
    expect(host.textContent).not.toContain(CATALOG_RELEASE_POLICY);
    expect(host.textContent?.toLowerCase()).not.toContain("pirate");
    expect(host.textContent).not.toContain("Release policy");
    expect(host.textContent?.toLowerCase()).not.toContain("derivative");
    expect(host.textContent).not.toContain("Videos");
    expect(host.querySelectorAll('input[type="radio"], input[type="checkbox"]')).toHaveLength(0);
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent?.trim())).not.toContain("Continue");
    buttons.find((b) => b.textContent?.trim() === "Post")!.click();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test("the fields themselves say what is missing while Post is disabled", async () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    // The owner of the form holds its values, as the real host does.
    const [song, setSong] = createSignal<SongComposerState>({ title: "", primaryAudioUpload: file, vocalAudioUpload: file });
    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        song={song()}
        onSongChange={(next) => setSong(() => next)}
        release={{ authorized: () => true, policy: () => CATALOG_RELEASE_POLICY, issue: () => "" }}
        submit={{ label: "Post", onSubmit: () => {} }}
      />
    ));
    const post = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Post")!;
    expect(post.disabled).toBe(true);
    // What a screen reader says of a field beyond its name.
    const description = (label: string) => {
      const field = host.querySelector(`[aria-label="${label}"]`)!;
      return document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent;
    };
    expect(host.textContent).not.toContain("To post");
    expect(host.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(host.querySelector("#song-track-title")!.getAttribute("aria-required")).toBe("true");
    expect(host.querySelector("#song-artist")!.hasAttribute("aria-required")).toBe(false);
    for (const label of ["Add instrumental", "Upload instrumental"]) expect(description(label), label).toBe("Required");
    for (const label of ["Upload audio", "Upload vocals"]) expect(description(label), label).toBeUndefined();
    const title = host.querySelector<HTMLTextAreaElement>("#song-track-title")!;
    title.value = "Midnight Waves";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(song().title).toBe("Midnight Waves"));
    expect(post.disabled).toBe(true);
    const instrumental = host.querySelector<HTMLInputElement>('[aria-label="Upload instrumental"]')!;
    Object.defineProperty(instrumental, "files", { configurable: true, value: [file] });
    instrumental.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(post.disabled).toBe(false));
    expect(description("Upload instrumental")).toBeUndefined();
  });

  test("a saved song's files and words are fixed, and Post stays available", () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          issue: () => "",
        }}
        songFlowRuntime={{
          prepared: true,
          retained: true,
          locked: false,
          prepare: async () => true,
        }}
        submit={{ label: "Post", onSubmit: () => {} }}
      />
    ));
    expect(host.querySelector<HTMLTextAreaElement>("#song-track-title")!.disabled).toBe(true);
    expect(host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.disabled).toBe(true);
    const buttons = [...host.querySelectorAll("button")];
    for (const label of ["Remove audio", "Remove instrumental", "Remove vocals", "Add full song"])
      expect(buttons.some((b) => b.getAttribute("aria-label") === label), label).toBe(false);
    const post = buttons.find((b) => b.textContent?.trim() === "Post")!;
    expect(post.disabled).toBe(false);
  });

  test("uploading shows its progress and a Stop button instead of the form", async () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const onStopUpload = vi.fn();
    const [uploading, setUploading] = createSignal(false);
    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          issue: () => "",
        }}
        songFlowRuntime={{
          prepared: false,
          retained: false,
          locked: false,
          get uploading() {
            return uploading();
          },
          uploadProgress: { completedFiles: 0, totalFiles: 3 },
          onStopUpload,
          prepare: async () => true,
        }}
        submit={{ label: "Post", onSubmit: () => setUploading(true) }}
      />
    ));
    [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Post")!.click();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Uploading");
    });
    expect(host.textContent).toContain("0 of 3 files. Keep this page open.");
    expect(host.textContent).not.toContain("%");
    expect(host.querySelector("#song-track-title")).toBeNull();
    const stopButton = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Stop",
    );
    expect(stopButton).toBeDefined();
    stopButton!.click();
    expect(onStopUpload).toHaveBeenCalledTimes(1);
  });

  test("CommunityComposerHost renders distinct ErrorState for retryable 503 vs auth-required 401", () => {
    const onRetry = vi.fn();
    const onSignIn = vi.fn();

    const host503 = document.createElement("div");
    document.body.append(host503);
    disposers.push(
      render(() => {
        const scope = createCommunityComposerScope({
          current: () => null,
          loading: () => false,
          refreshFeed: async () => {},
        });
        return (
          <CommunityComposerHost
            open
            scope={scope}
            onOpenChange={() => {}}
            unavailable={() => ({
              tone: "retryable",
              title: "Couldn’t load your profile",
              description: "Your community profile is temporarily unavailable.",
              actionLabel: "Try again",
              onAction: onRetry,
              actionDisabled: false,
            })}
          />
        );
      }, host503),
    );
    expect(host503.querySelector('[role="alert"]')).not.toBeNull();
    expect(host503.textContent).toContain("Couldn’t load your profile");
    const retryBtn = [...host503.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Try again",
    );
    expect(retryBtn).toBeDefined();
    retryBtn!.click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    const host401 = document.createElement("div");
    document.body.append(host401);
    disposers.push(
      render(() => {
        const scope = createCommunityComposerScope({
          current: () => null,
          loading: () => false,
          refreshFeed: async () => {},
        });
        return (
          <CommunityComposerHost
            open
            scope={scope}
            onOpenChange={() => {}}
            unavailable={() => ({
              tone: "blocked",
              title: "Sign in required",
              description: "Sign in again to post a song.",
              actionLabel: "Sign in",
              onAction: onSignIn,
              actionDisabled: false,
            })}
          />
        );
      }, host401),
    );
    expect(host401.querySelector('[role="alert"]')).not.toBeNull();
    expect(host401.textContent).toContain("Sign in required");
    expect(
      [...host401.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "Try again",
      ),
    ).toBeUndefined();
    const signInBtn = [...host401.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Sign in",
    );
    expect(signInBtn).toBeDefined();
    signInBtn!.click();
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  test("the sign-in sheet is one message with at most one button, and only an error can be closed", () => {
    for (const [state, text, buttons] of [
      ["working", "Signing in…", []],
      ["failed", "Couldn’t sign in", ["Try again"]],
      ["unavailable", "Can’t sign in right now", ["Reload"]],
      ["busy", "Couldn’t sign inYour wallet is busy in another tab.", ["Try again"]],
      ["held", "Couldn’t sign inReload this page to use your wallet again.", ["Reload"]],
      ["waiting", "Waiting for the networkSign-in goes on by itself.", []],
    ] as const) {
      const onRetry = vi.fn(), onReload = vi.fn(), onClose = vi.fn();
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(() => <SignInSheet forceMobile state={state}
        onRetry={onRetry} onReload={onReload} onClose={onClose} />, host));
      const dialog = document.body.querySelector('[role="dialog"]')!;
      const shown = [...dialog.querySelectorAll("button")];
      expect(dialog.textContent, state).toBe(text + buttons.join(""));
      expect(shown.map((button) => button.textContent?.trim()), state).toEqual(buttons);
      expect(dialog.querySelector("a"), state).toBeNull();
      shown[0]?.click();
      expect(onRetry, state).toHaveBeenCalledTimes((buttons as readonly string[]).includes("Try again") ? 1 : 0);
      expect(onReload, state).toHaveBeenCalledTimes((buttons as readonly string[]).includes("Reload") ? 1 : 0);
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(onClose, state).toHaveBeenCalledTimes(state === "working" ? 0 : 1);
      disposers.splice(0).forEach((dispose) => dispose());
      document.body.replaceChildren();
    }
  });
});
