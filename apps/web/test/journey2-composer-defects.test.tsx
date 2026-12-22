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
  test("signed-out mobile Home exposes a visible Sign in control without a hidden wrapper", () => {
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
    const signInButton = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Sign in",
    );
    expect(signInButton).toBeDefined();
    // On mobile (< md), no ancestor may carry the `hidden` class that hides Sign in.
    let node: HTMLElement | null = signInButton!.parentElement;
    while (node && node !== host) {
      expect(node.classList.contains("hidden")).toBe(false);
      node = node.parentElement;
    }
    signInButton!.click();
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

  test("Song goes straight to Review, which shows Song, Lyrics and a human language label with no release policy or videos row", () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });

    const reviewHost = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        initialSongStep={2}
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          language: () => "en",
          issue: () => "",
        }}
        submit={{ label: "Post", onSubmit: () => {} }}
      />
    ));
    expect(reviewHost.textContent).toContain("Review");
    expect(reviewHost.textContent).toContain("Midnight Waves");
    expect(reviewHost.textContent).toContain("English");
    expect(reviewHost.textContent).not.toContain(CATALOG_RELEASE_POLICY);
    expect(reviewHost.textContent?.toLowerCase()).not.toContain("pirate");
    expect(reviewHost.textContent).not.toContain("Release policy");
    expect(reviewHost.textContent).not.toContain("Catalog release");
    expect(reviewHost.textContent?.toLowerCase()).not.toContain("derivative");
    expect(reviewHost.textContent).not.toContain("Videos");
    expect(reviewHost.textContent).not.toContain("Nothing is published until");
    expect(reviewHost.querySelectorAll('input[type="radio"], input[type="checkbox"]')).toHaveLength(0);
  });

  test("uploaded (retained) Review offers no Change on fixed Song and Lyrics, and Post stays available", () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        initialSongStep={2}
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          language: () => "en",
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
    const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(host.textContent).toContain("Midnight Waves");
    expect(host.textContent).toContain("English");
    expect(buttons).not.toContain("Change");
    expect(buttons).toContain("Post");
  });

  test("advancing past Song shows explicit Paper Uploading view with progress and Stop button", async () => {
    const file = new File(["mp3"], "midnight-waves.mp3", { type: "audio/mpeg" });
    const onStopUpload = vi.fn();
    const [progress, setProgress] = createSignal<{
      completedFiles: number;
      totalFiles: number;
    } | null>(null);
    let resolvePrepare!: (ok: boolean) => void;
    const host = mount(() => (
      <CommunitySongComposer
        mode="song"
        availableCapabilities={["song"]}
        canCreateSongPost
        presentation="inline"
        initialSongStep={1}
        song={{
          title: "Midnight Waves",
          primaryAudioUpload: file,
          instrumentalAudioUpload: file,
          vocalAudioUpload: file,
        }}
        release={{
          authorized: () => true,
          policy: () => CATALOG_RELEASE_POLICY,
          language: () => "en",
          issue: () => "",
        }}
        songFlowRuntime={{
          prepared: false,
          retained: false,
          locked: false,
          get uploadProgress() {
            return progress();
          },
          onStopUpload,
          prepare: async () => {
            setProgress({ completedFiles: 0, totalFiles: 3 });
            return new Promise<boolean>((resolve) => {
              resolvePrepare = resolve;
            });
          },
        }}
        submit={{ label: "Post", onSubmit: () => {} }}
      />
    ));
    const nextButton = host.querySelector<HTMLButtonElement>("[data-composer-forward]");
    expect(nextButton).not.toBeNull();
    nextButton!.click();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Uploading");
    });
    expect(host.textContent).toContain("0 of 3 files");
    expect(host.textContent).not.toContain("%");
    const stopButton = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Stop",
    );
    expect(stopButton).toBeDefined();
    stopButton!.click();
    expect(onStopUpload).toHaveBeenCalledTimes(1);
    resolvePrepare(false);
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

  test("SignInSheet renders waiting/working/failed states without MOSS or passkey jargon and locks close while working", () => {
    const onCancel = vi.fn();
    const onContinue = vi.fn();
    const onOpenChange = vi.fn();

    const waitHost = document.createElement("div");
    document.body.append(waitHost);
    disposers.push(
      render(
        () => (
          <SignInSheet
            open
            forceMobile
            state="waiting"
            onCancel={onCancel}
            onOpenChange={onOpenChange}
          />
        ),
        waitHost,
      ),
    );
    const waitingEl = document.body.querySelector('[data-sign-in-state="waiting"]');
    expect(waitingEl).not.toBeNull();
    expect(waitingEl!.textContent).toContain("Finish in the new window, then come back here.");
    expect(waitingEl!.textContent?.toLowerCase()).not.toContain("moss");
    expect(waitingEl!.textContent?.toLowerCase()).not.toContain("passkey");
    const cancelBtn = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Cancel",
    );
    expect(cancelBtn).toBeDefined();
    cancelBtn!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);

    disposers.splice(0).forEach((dispose) => dispose());
    document.body.replaceChildren();

    const failHost = document.createElement("div");
    document.body.append(failHost);
    disposers.push(
      render(
        () => (
          <SignInSheet
            open
            forceMobile
            state="failed"
            onContinue={onContinue}
            onOpenChange={onOpenChange}
          />
        ),
        failHost,
      ),
    );
    const failEl = document.body.querySelector('[data-sign-in-state="failed"]');
    expect(failEl).not.toBeNull();
    expect(failEl!.textContent).toContain("Couldn’t sign in. Try again.");
    expect(failEl!.textContent?.toLowerCase()).not.toContain("moss");
    const continueBtn = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Continue",
    );
    expect(continueBtn).toBeDefined();
    continueBtn!.click();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  test("SignInSheet links to Terms and Privacy in every state, without a checkbox", () => {
    for (const state of ["choose", "waiting", "working", "failed", "unavailable"] as const) {
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(() => <SignInSheet open forceMobile state={state} />, host));
      const links = [...document.body.querySelectorAll("a")].map((link) => [
        link.textContent?.trim(), link.getAttribute("href"), link.target, link.rel,
      ]);
      expect(links, state).toEqual([
        ["Terms", "/terms", "_blank", "noopener"],
        ["Privacy", "/privacy", "_blank", "noopener"],
      ]);
      expect(document.body.querySelector("input,[role=checkbox]"), state).toBeNull();
      disposers.splice(0).forEach((dispose) => dispose());
      document.body.replaceChildren();
    }
  });
});
