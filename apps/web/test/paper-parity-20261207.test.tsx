// @vitest-environment jsdom
import { createSignal, flush } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { KaraokePracticeSurface } from "../src/karaoke/practice-surface.tsx";
import { storyStageLines } from "../src/karaoke/story-fixtures.ts";
import { ErrorState, StatusGlyph } from "../src/ui/error-state.tsx";
import {
  CommunityAccountSettings,
  CommunityProfilePage,
} from "../src/shell/profiles/pages.tsx";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import {
  ProfileRequestError,
  type ProfileClient,
} from "../src/shell/profiles/client.ts";
import type { OwnerProfile } from "../../../packages/community-profile/contracts.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import { safeVerifierLaunchUrl } from "../src/wallet/established/very-claim-presentation.tsx";
import { createWalletStoryData } from "../src/wallet/wallet-story-fixtures.ts";
import { WalletSponsoredSendSheet } from "../src/wallet/established/wallet-sponsored-send-sheet.tsx";
import { mossSponsoredSendDependencies } from "../src/wallet/moss-sponsored-send.ts";
import { DanceSongPage } from "../src/dance/source/dance-song-page.tsx";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { DanceResultPage } from "../src/dance/source/dance-result-page.tsx";
import {
  createProductionDanceProducer,
  DanceProductionPage,
} from "../src/dance/production.tsx";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";
import {
  captureFixture,
  consent,
  mediaFixture,
  reviewFixture,
  scope as danceScope,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const disposers: Array<() => void> = [];

function mount(view: () => any) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(view, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

beforeEach(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

const communityId = `0x${"1".repeat(64)}`;
const authorId = `0x${"2".repeat(64)}`;
const otherAuthorId = `0x${"3".repeat(64)}`;

function ownerFixture(displayName: string | null = "harbor.8s28"): OwnerProfile {
  return {
    schema: "pirate.community-profile-owner/1",
    communityId,
    accountId: "private-fixture-account",
    profile: {
      schema: "pirate.community-profile/1",
      communityId,
      authorId,
      revision: 1,
      displayName,
      bio: "Songs from the harbor, mostly at night.",
      avatarRef: null,
      coverRef: null,
    },
    capabilities: { metadata: true, publicMedia: false, handles: false },
  };
}

function makeProfileIntegration(options?: { unavailable?: boolean }) {
  const owner = ownerFixture();
  const client: ProfileClient = {
    owner: async () => {
      if (options?.unavailable) {
        throw new ProfileRequestError(503, "unavailable");
      }
      return owner;
    },
    public: async (id) => ({
      ...owner.profile,
      authorId: id,
      displayName: id === otherAuthorId ? "other.member" : owner.profile.displayName,
    }),
    authors: async () => [owner.profile],
    activity: async () => ({
      schema: "pirate.community-profile-activity/1",
      communityId,
      authorId,
      profile: owner.profile,
      items: [],
      nextCursor: null,
      window: "current-public-catalogue",
    }),
    receipt: async () => null,
    save: async () => {
      throw new Error("no write");
    },
  };
  return createCommunityProfileIntegration({
    communityId: () => communityId,
    identity: () => ({
      authorId,
      csrf: "csrf-test",
      scopeKey: "scope-test",
    }),
    ready: () => true,
    client: () => client,
  });
}

describe("Paper parity 2026-12-07: Karaoke Ready (223-0)", () => {
  test("renders close mark, Start CTA, and two-line primed preview before singing", () => {
    const host = mount(() => (
      <KaraokePracticeSurface
        title="Paper Moon"
        lines={storyStageLines}
        singingStatus="idle"
        onStartSinging={() => {}}
        onExit={() => {}}
      />
    ));

    const exit = host.querySelector<HTMLElement>("[data-exit-icon]");
    expect(exit?.getAttribute("data-exit-icon")).toBe("close");

    const buttons = Array.from(host.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).toContain("Start");
    expect(buttons).not.toContain("Start karaoke");

    const activeLine = host.querySelector(".karaoke-line-active");
    const nextLine = host.querySelector(".karaoke-line-next");
    expect(activeLine?.textContent).toContain(storyStageLines[0]!.text);
    expect(nextLine?.textContent).toContain(storyStageLines[1]!.text);
  });

  test("the stage has its song's cover, or Paper's backdrop, and the result has neither", () => {
    const surface = (props: { artworkSrc?: string; singingStatus: "idle" | "ended" }) => (
      <KaraokePracticeSurface
        title="Paper Moon"
        lines={storyStageLines}
        onStartSinging={() => {}}
        onExit={() => {}}
        {...props}
      />
    );
    const cover = "/api/public/posts/0x1/artwork";
    const has = (host: HTMLElement) => [
      host.querySelectorAll("[data-karaoke-backdrop]").length,
      host.querySelectorAll(`img[src="${cover}"]`).length,
    ];
    expect(has(mount(() => surface({ singingStatus: "idle" })))).toEqual([1, 0]);
    expect(has(mount(() => surface({ singingStatus: "idle", artworkSrc: cover })))).toEqual([0, 1]);
    expect(has(mount(() => surface({ singingStatus: "ended", artworkSrc: cover })))).toEqual([0, 0]);

    // A cover that does not load is a song without one, until there is another.
    const [src, setSrc] = createSignal(cover);
    const stage = mount(() => surface({ singingStatus: "idle", get artworkSrc() { return src(); } }));
    stage.querySelector("img")!.dispatchEvent(new Event("error"));
    flush();
    expect(has(stage)).toEqual([1, 0]);
    expect(stage.querySelector("img")).toBeNull();
    setSrc("/api/public/posts/0x2/artwork");
    flush();
    expect(stage.querySelector("img")?.getAttribute("src")).toBe("/api/public/posts/0x2/artwork");
  });
});

describe("Paper parity 2026-12-07: Profile (BCR-0/BOB-0) and Settings (EHX-0)", () => {
  test("removes public catalogue disclaimer, adds cover overflow menu with mobile Share, and keeps backed own-profile actions", async () => {
    const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.replaceState(null, "", "/?ref=review-marker#/account");
    try {
      const shareSpy = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(globalThis.navigator, "share", {
        value: shareSpy,
        configurable: true,
      });
      const logoutSpy = vi.fn().mockResolvedValue(undefined);
      const navSpy = vi.fn();
      const host = mount(() => {
        const integration = makeProfileIntegration();
        return (
          <CommunityProfilePage
            integration={integration}
            communityId={communityId}
            authorityKey="scope-test"
            navigate={navSpy}
            signIn={async () => {}}
            logout={logoutSpy}
            canSignIn
            canSignOut
          />
        );
      });

      await vi.waitFor(() => {
        expect(host.querySelector("[data-profile-layout]")).not.toBeNull();
      });

      expect(host.textContent).not.toContain(
        "This feed is limited to the current public catalogue.",
      );
      // One Edit, which opens the settings with the editor.
      const editButtons = Array.from(host.querySelectorAll("button, a")).filter(
        (el) => el.textContent?.trim() === "Edit",
      );
      expect(editButtons).toHaveLength(1);
      expect(editButtons[0]!.getAttribute("href")).toContain("#/settings");

      // Cover overflow menu exposes mobile sheet trigger with Share, Settings, Sign out.
      const sheetTrigger = host.querySelector<HTMLButtonElement>(
        '[data-profile-more="sheet"]',
      );
      expect(sheetTrigger).not.toBeNull();
      sheetTrigger!.click();

      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-profile-more-action="share"]'),
        ).not.toBeNull();
      });
      expect(
        document.body.querySelector('[data-profile-more-action="settings"]'),
      ).not.toBeNull();
      expect(
        document.body.querySelector('[data-profile-more-action="sign-out"]'),
      ).not.toBeNull();

      document.body
        .querySelector<HTMLButtonElement>('[data-profile-more-action="share"]')!
        .click();
      await vi.waitFor(() => {
        expect(shareSpy).toHaveBeenCalledTimes(1);
      });
      expect(shareSpy.mock.calls[0]![0]).toEqual({
        title: "harbor.8s28",
        url: `${window.location.origin}/#profile-${authorId}`,
      });
    } finally {
      window.history.replaceState(null, "", originalHref || "/");
    }
  });

  test("renders a profile that did not load with a red mark and Try again", async () => {
    const host = mount(() => {
      const integration = makeProfileIntegration({ unavailable: true });
      return (
        <CommunityProfilePage
          integration={integration}
          communityId={communityId}
          authorityKey="scope-test"
          navigate={() => {}}
          signIn={async () => {}}
          logout={async () => {}}
          canSignIn
          canSignOut
        />
      );
    });

    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-persona-profile-state="unavailable"]'),
      ).not.toBeNull();
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Couldn’t load this profile");
    expect(
      host.querySelector('[data-status-glyph="failed"]'),
    ).not.toBeNull();
  });

  test("renders Account Settings as flat divider list with only backed actions and no unbacked Telegram/Recordings", async () => {
    const downloadSpy = vi.fn().mockResolvedValue(undefined);
    const navSpy = vi.fn();
    const host = mount(() => {
      const integration = makeProfileIntegration();
      return (
        <CommunityAccountSettings
          integration={integration}
          navigate={navSpy}
          signIn={async () => {}}
          logout={async () => {}}
          canSignIn
          canSignOut
          learningPolicy={{
            termsUrl: "/learning/terms",
            privacyUrl: "/learning/privacy",
          }}
          services={{ privateHistory: downloadSpy }}
        />
      );
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("View profile");
    });

    const list = host.querySelector("[data-settings-list]");
    expect(list).not.toBeNull();
    // Flat list, no card wrappers around Settings sections.
    expect(host.querySelectorAll(".rounded-xl.border.bg-card")).toHaveLength(0);

    // Backed actions present.
    expect(host.textContent).toContain("View profile");
    expect(host.textContent).toContain("Wallet");
    // The handle entry lives on the profile only (Paper Flows/Auth/ChooseHandle).
    expect(host.textContent).not.toContain("Choose your name");
    expect(host.textContent).toContain("Download private history");
    expect(host.textContent).toContain("Terms");
    expect(host.textContent).toContain("Privacy");
    expect(host.textContent).toContain("Learning terms");
    expect(host.textContent).toContain("Learning privacy");
    expect(host.textContent).toContain("Sign out");

    // Community documents nav landmark preserved.
    const docsNav = host.querySelector('nav[aria-label="Community documents"]');
    expect(docsNav).not.toBeNull();

    // Unbacked rows absent when services not provided.
    expect(host.textContent).not.toContain("Telegram");
    expect(host.textContent).not.toContain("Recordings");
  });
});

describe("Paper parity 2026-12-07: Shared status glyphs (ECM-0)", () => {
  test("StatusGlyph and ErrorState render distinct state-specific glyphs", () => {
    const cases: Array<{
      tone: "waiting" | "uncertain" | "held" | "failed" | "recoverable" | "done" | "retryable" | "blocked" | "resumable";
      expectedGlyph: string;
      expectSvg?: boolean;
      error?: boolean;
    }> = [
      { tone: "waiting", expectedGlyph: "waiting", expectSvg: true },
      { tone: "uncertain", expectedGlyph: "uncertain", expectSvg: true },
      { tone: "held", expectedGlyph: "held" },
      { tone: "resumable", expectedGlyph: "held" },
      { tone: "failed", expectedGlyph: "failed", expectSvg: true, error: true },
      { tone: "blocked", expectedGlyph: "failed", expectSvg: true, error: true },
      { tone: "recoverable", expectedGlyph: "recoverable", expectSvg: true, error: true },
      { tone: "retryable", expectedGlyph: "recoverable", expectSvg: true, error: true },
      { tone: "done", expectedGlyph: "done", expectSvg: true },
    ];

    for (const item of cases) {
      const host = mount(() => (
        <ErrorState
          title={`State ${item.tone}`}
          tone={item.tone}
          error={item.error}
        />
      ));
      const glyph = host.querySelector(`[data-status-glyph="${item.expectedGlyph}"]`);
      expect(glyph, `expected glyph ${item.expectedGlyph} for tone ${item.tone}`).not.toBeNull();
      // Decorative marks must not leak punctuation text into role="alert" textContent.
      expect(glyph?.textContent?.trim()).toBe("");
      if (item.expectSvg) {
        expect(glyph?.querySelector("svg")).not.toBeNull();
      }
      if (item.error) {
        const alert = host.querySelector('[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert?.textContent?.trim()).toBe(`State ${item.tone}`);
      } else {
        expect(host.querySelector('[role="alert"]')).toBeNull();
      }
    }

    // Direct StatusGlyph export renders cleanly without text leakage.
    const direct = mount(() => <StatusGlyph kind="uncertain" />);
    const uncertain = direct.querySelector('[data-status-glyph="uncertain"]');
    expect(uncertain?.querySelector("svg")).not.toBeNull();
    expect(uncertain?.textContent?.trim()).toBe("");
  });

  test("neutral ErrorState with neither error nor tone renders no status glyph", () => {
    const host = mount(() => <ErrorState title="Sign in to sing" />);
    expect(host.querySelector("[data-status-glyph]")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
const WINDOWS_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const NATIVE_VERIFIER_URL =
  "veros://verify?sessionId=fixture-device&action=verify";

function stubDevice(userAgent: string, maxTouchPoints: number) {
  Object.defineProperties(navigator, {
    userAgent: { configurable: true, value: userAgent },
    maxTouchPoints: { configurable: true, value: maxTouchPoints },
  });
}

const pendingNativeCode = async () => ({
  ...(await createWalletStoryData("verify-claim").intent()),
  launch_url: NATIVE_VERIFIER_URL,
});

/** Mounts the wallet with a veros:// verifier and records every launch of it. */
function nativeWallet(
  overrides: Partial<ReturnType<typeof createWalletStoryData>> = {},
) {
  const intent = vi.fn(overrides.intent ?? pendingNativeCode);
  const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
  const launched: string[] = [];
  const intercept = (event: MouseEvent) => {
    const href = (event.target as HTMLElement | null)
      ?.closest?.("a")
      ?.getAttribute("href");
    if (!href?.startsWith("veros:")) return;
    event.preventDefault();
    launched.push(href);
  };
  document.addEventListener("click", intercept, true);
  disposers.push(() => document.removeEventListener("click", intercept, true));
  const host = mount(() => (
    <LiveRewardWallet
      csrf="csrf-wallet-device"
      onExit={() => {}}
      data={{
        ...createWalletStoryData("verify-claim"),
        poll: pendingNativeCode,
        ...overrides,
        intent,
      }}
    />
  ));
  return { host, intent, launched, openWindow };
}

async function press(root: ParentNode, label: string) {
  const button = await vi.waitFor(() => {
    const found = Array.from(root.querySelectorAll("button")).find(
      (b) =>
        b.textContent?.trim() === label ||
        b.getAttribute("aria-label") === label,
    );
    expect(found).not.toBeUndefined();
    expect(found!.disabled).toBe(false);
    return found!;
  });
  button.click();
}

/** The sheet names the wallet that is paid, and nothing is claimed before it. */
async function confirmClaim() {
  const sheet = await vi.waitFor(() => {
    const found = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(found?.textContent).toContain("Pays to ");
    return found!;
  });
  await press(sheet, "Claim");
}
async function claimWin(host: HTMLElement) {
  await press(host, "Claim");
  await confirmClaim();
}

const qrSheet = () =>
  vi.waitFor(() => {
    const sheet = document.body.querySelector<HTMLElement>(
      '[role="dialog"] [data-claim-sheet-state="ready"]',
    );
    expect(sheet).not.toBeNull();
    expect(
      sheet!.querySelector('img[alt="Scan with Very.org to verify this claim"]'),
    ).not.toBeNull();
    return sheet!;
  });

/** Very that does not open is said after a moment, so this waits longer. */
const phoneSheet = (state: "ready" | "waiting") =>
  vi.waitFor(() => {
    const sheet = document.body.querySelector<HTMLElement>(
      `[role="dialog"] [data-claim-sheet-state="${state}"]`,
    );
    expect(sheet).not.toBeNull();
    return sheet!;
  }, { timeout: 4_000 });

const codeSheet = (text: string) =>
  vi.waitFor(() => {
    const sheet = document.body.querySelector<HTMLElement>(
      '[role="dialog"] [data-claim-sheet-state="code"]',
    );
    expect(sheet?.textContent).toContain(text);
    return sheet!;
  });

describe("Paper parity 2026-12-07: Wallet (AU1-0, AW2-0, 2QA-0, 2RP-0, 2WW-0, 2XE-0)", () => {
  // The established flow is the phone one; a computer never opens Very.
  beforeEach(() => stubDevice(IPHONE_SAFARI, 5));
  afterEach(() => {
    // Drop the own properties so the environment's own getters show again.
    Reflect.deleteProperty(navigator, "userAgent");
    Reflect.deleteProperty(navigator, "maxTouchPoints");
  });

  test("Open Very performs user-initiated verifier handoff into Waiting state, and rejects unsafe schemes", async () => {
    window.history.replaceState(null, "", "/wallet");
    expect(safeVerifierLaunchUrl("https://verify.example/palm?intent=1")).toBe(
      "https://verify.example/palm?intent=1",
    );
    expect(safeVerifierLaunchUrl("veros://verify?sessionId=abc")).toBe(
      "veros://verify?sessionId=abc",
    );
    expect(safeVerifierLaunchUrl("javascript:alert(1)")).toBeNull();
    expect(safeVerifierLaunchUrl("data:text/html,hi")).toBeNull();

    const popup = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(popup as unknown as Window);

    const host = mount(() => (
      <LiveRewardWallet
        csrf="csrf-wallet"
        identity={{
          address: `0x${"11".repeat(20)}`,
          displayName: "harbor.8s28",
        }}
        onExit={() => {}}
        data={createWalletStoryData("verify-claim")}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    expect(host.textContent).toContain("Balance");
    expect(host.textContent).not.toContain("Total balance");
    expect(host.textContent).toContain("You won $5.00Harbor Lights");
    expect(host.textContent).not.toContain("USDC");

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    );
    expect(claimBtn).not.toBeUndefined();
    claimBtn!.click();
    await confirmClaim();

    // State 1 (2QA-0 / 2WW-0): compact scan prompt only, no Waiting text or 240px QR yet.
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[role="dialog"] [data-claim-sheet-state="prompt"]'),
      ).not.toBeNull();
    });
    expect(openSpy).not.toHaveBeenCalled();

    // Wallet hub stays mounted underneath the claim sheet.
    expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();

    const promptDialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"]',
    )!;
    expect(promptDialog.textContent).toContain("Scan your palmYou must prove you’re a unique human.");
    expect(promptDialog.textContent).not.toContain("Waiting for Very.org");
    expect(
      promptDialog.querySelector('img[alt="Scan with Very.org to verify this claim"]'),
    ).toBeNull();

    const scanBtn = Array.from(promptDialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Open Very.org app",
    );
    expect(scanBtn).not.toBeUndefined();
    scanBtn!.click();

    // State 2 (2RP-0 + 2XE-0): Open Very opens verifier popup on first click and enters Waiting state.
    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="waiting"]',
        ),
      ).not.toBeNull();
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(popup.opener).toBeNull();
    expect(popup.location.replace).toHaveBeenCalledWith(
      "https://verify.example/palm?intent=intent-story-verify-1",
    );
    expect(popup.close).not.toHaveBeenCalled();

    const waitingDialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"]',
    )!;
    expect(waitingDialog.textContent).toContain("Waiting for Very.org");
    // Nobody can scan a code on the phone that shows it.
    expect(waitingDialog.querySelector("img, a")).toBeNull();
  });

  test("blocked popup and reload keep honest ready-to-open fallback with zero auto-launch on reload", async () => {
    window.history.replaceState(null, "", "/wallet");
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const host = mount(() => (
      <LiveRewardWallet
        csrf="csrf-wallet-blocked"
        onExit={() => {}}
        data={createWalletStoryData("verify-claim")}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    );
    claimBtn!.click();
    await confirmClaim();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[role="dialog"] [data-claim-sheet-state="prompt"]'),
      ).not.toBeNull();
    });

    const scanBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((b) => b.textContent?.trim() === "Open Very.org app");
    scanBtn!.click();

    // Popup blocked -> honest ready-to-open fallback instead of falsely claiming Waiting for Very.
    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="ready"]',
        ),
      ).not.toBeNull();
    });
    const readyDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(readyDialog.textContent).toContain("The app didn’t open");
    expect(readyDialog.querySelector("img")).toBeNull();
    expect(readyDialog.textContent).not.toContain("Waiting for Very.org");

    const openLink = readyDialog.querySelector<HTMLAnchorElement>(
      'a[href^="https://verify.example/palm"]',
    )!;
    openLink.addEventListener("click", (e) => e.preventDefault());
    openLink.click();
    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="waiting"]',
        ),
      ).not.toBeNull();
    });

    // Reload on /verify/very?...&intent=... must NEVER auto-launch window.open.
    openSpy.mockClear();
    while (disposers.length) disposers.pop()!();
    window.history.replaceState(
      null,
      "",
      "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit-story-1&intent=intent-story-verify-1",
    );
    mount(() => (
      <LiveRewardWallet
        csrf="csrf-wallet-reload"
        onExit={() => {}}
        data={createWalletStoryData("verify-claim")}
      />
    ));
    await vi.waitFor(() => {
      expect(
        document.body.querySelector(
          '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="ready"]',
        ),
      ).not.toBeNull();
    });
    expect(openSpy).not.toHaveBeenCalled();
  });

  test("cancelling the prompt after an intent error closes reserved popup and clears stale notice", async () => {
    window.history.replaceState(null, "", "/wallet");
    const popup = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      close: vi.fn(() => {
        popup.closed = true;
      }),
    };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const baseData = createWalletStoryData("verify-claim");
    const host = mount(() => (
      <LiveRewardWallet
        csrf="csrf-wallet-err"
        onExit={() => {}}
        data={{
          ...baseData,
          intent: async () => {
            throw Error("Verifier unreachable");
          },
        }}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    );
    claimBtn!.click();
    await confirmClaim();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[role="dialog"] [data-claim-sheet-state="prompt"]'),
      ).not.toBeNull();
    });

    const promptDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const scanBtn = Array.from(promptDialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Open Very.org app",
    );
    scanBtn!.click();

    await vi.waitFor(() => {
      expect(promptDialog.textContent).toContain("Verifier unreachable");
    });
    expect(popup.close).toHaveBeenCalledTimes(1);

    const cancelBtn = Array.from(promptDialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    );
    cancelBtn!.click();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(host.textContent).not.toContain("Verifier unreachable");
  });

  for (const [device, userAgent, maxTouchPoints, narrow] of [
    ["a Mac", MAC_SAFARI, 0, false],
    ["a Windows touch laptop", WINDOWS_CHROME, 10, false],
    ["a narrow computer window", WINDOWS_CHROME, 0, true],
  ] as const) {
    test(`on ${device}, Claim shows the QR code directly and never follows an app link`, async () => {
      stubDevice(userAgent, maxTouchPoints);
      if (narrow) {
        const matchMedia = window.matchMedia;
        vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
          ...matchMedia(query),
          matches: query.includes("max-width"),
        }));
      }
      window.history.replaceState(null, "", "/wallet");
      const wallet = nativeWallet();
      await vi.waitFor(() =>
        expect(wallet.host.textContent).toContain("You won $5.00Harbor Lights"),
      );
      expect(wallet.intent).not.toHaveBeenCalled();

      // Cancel on the first sheet claims nothing.
      await press(wallet.host, "Claim");
      await press(document.body.querySelector('[role="dialog"]')!, "Cancel");
      await vi.waitFor(() =>
        expect(document.body.querySelector('[role="dialog"]')).toBeNull(),
      );
      expect(wallet.intent).not.toHaveBeenCalled();

      await claimWin(wallet.host);
      const sheet = await qrSheet();
      expect(wallet.intent).toHaveBeenCalledTimes(1);
      expect(sheet.textContent).toContain("Scan your palmYou must prove you’re a unique human.Scan with the Very.org app");
      expect(sheet.textContent).not.toContain("Open Very.org app");
      expect(sheet.querySelector("a")).toBeNull();
      expect(wallet.launched).toEqual([]);
      expect(wallet.openWindow).not.toHaveBeenCalled();

      await press(sheet, "Close");
      await vi.waitFor(() =>
        expect(document.body.querySelector('[role="dialog"]')).toBeNull(),
      );
      expect(wallet.intent).toHaveBeenCalledTimes(1);
    });
  }

  for (const [device, userAgent, maxTouchPoints, phone] of [
    ["a computer", WINDOWS_CHROME, 0, false],
    ["a phone", IPHONE_SAFARI, 5, true],
  ] as const) {
    /** Claims with every code request held open until the test answers it. */
    async function heldCode() {
      stubDevice(userAgent, maxTouchPoints);
      window.history.replaceState(null, "", "/wallet");
      const requests: { answer(id: string): void; signal?: AbortSignal }[] = [];
      const wallet = nativeWallet({
        intent: async (signal) => {
          const id = await new Promise<string>((answer) =>
            requests.push({ answer, signal }),
          );
          return { ...(await pendingNativeCode()), intent_id: id };
        },
      });
      await claimWin(wallet.host);
      if (phone) await press(document.body, "Open Very.org app");
      const sheet = await vi.waitFor(() => {
        const found = document.body.querySelector<HTMLElement>('[role="dialog"]');
        if (phone) expect(found?.textContent).toContain("Waiting for Very.org");
        else expect(found?.querySelector('[aria-label="Loading QR code"]')).toBeTruthy();
        return found!;
      });
      expect(requests).toHaveLength(1);
      return { wallet, requests, sheet };
    }

    test(`on ${device}, a code request with no answer ends after 20 seconds and late answers are ignored`, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { wallet, requests, sheet } = await heldCode();
        await vi.advanceTimersByTimeAsync(18_000);
        const ended = "Couldn’t load the code";
        expect(sheet.textContent).not.toContain(ended);
        expect(requests[0]!.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(sheet.textContent).toContain(ended);
        expect(requests[0]!.signal?.aborted).toBe(true);
        expect(requests).toHaveLength(1);

        await press(sheet, phone ? "Open Very.org app" : "New code");
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toHaveLength(2);

        // The first answer arrives while the second request is still open.
        requests[0]!.answer("intent-late-1");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(document.body.querySelector("[data-very-verifier-panel]")).toBeNull();
        expect(location.pathname).toBe("/wallet");
        expect(wallet.launched).toEqual([]);

        requests[1]!.answer("intent-newer-1");
        await (phone ? phoneSheet("waiting") : qrSheet());
        expect(new URL(location.href).searchParams.get("intent")).toBe(
          "intent-newer-1",
        );
        expect(requests).toHaveLength(2);
        expect(wallet.launched).toEqual(phone ? [NATIVE_VERIFIER_URL] : []);
      } finally {
        vi.useRealTimers();
      }
    });

    // The button under a code leads to the app, so there only the cross closes.
    for (const control of phone ? (["Cancel", "Close"] as const) : (["Close"] as const)) {
      test(`on ${device}, ${control} works while the code loads and a late answer changes nothing`, async () => {
        const { wallet, requests, sheet } = await heldCode();
        await press(sheet, control);
        await vi.waitFor(() =>
          expect(document.body.querySelector('[role="dialog"]')).toBeNull(),
        );
        expect(requests[0]!.signal?.aborted).toBe(true);

        requests[0]!.answer("intent-late-1");
        await new Promise((done) => setTimeout(done, 50));
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(location.pathname + location.search).toBe("/wallet");
        expect(wallet.host.textContent).toContain("You won $5.00Harbor Lights");
        expect(wallet.host.textContent).not.toContain("aborted");
        expect(wallet.launched).toEqual([]);
        expect(requests).toHaveLength(1);
      });
    }
  }

  test("on a computer, a failed code request stays on the sheet until New code is pressed", async () => {
    stubDevice(WINDOWS_CHROME, 0);
    window.history.replaceState(null, "", "/wallet");
    let failures = 1;
    const wallet = nativeWallet({
      intent: async () => {
        if (failures-- > 0) throw Error("Verifier unreachable");
        return pendingNativeCode();
      },
    });
    await claimWin(wallet.host);
    const sheet = await codeSheet("Verifier unreachable");
    expect(sheet.textContent).toContain("Couldn’t load the code");
    expect(wallet.intent).toHaveBeenCalledTimes(1);

    await press(sheet, "New code");
    await qrSheet();
    expect(wallet.intent).toHaveBeenCalledTimes(2);
    expect(wallet.launched).toEqual([]);
  });

  for (const [ending, expire] of [
    [
      "an expired state",
      async () => ({
        intent_id: "intent-story-verify-1",
        state: "expired" as const,
        expires_at: Date.now() - 1,
        launch_url: null,
      }),
    ],
    [
      "a scan that came too late",
      async () => {
        throw Object.assign(Error("Too late"), {
          status: 409,
          code: "reward_verification_expired",
        });
      },
    ],
  ] as const) {
    test(`on a computer, ${ending} offers New code and asks for one only when pressed`, async () => {
      stubDevice(WINDOWS_CHROME, 0);
      window.history.replaceState(null, "", "/wallet");
      let expired = true;
      const wallet = nativeWallet({
        poll: () => (expired ? expire() : pendingNativeCode()),
      });
      await claimWin(wallet.host);
      const sheet = await codeSheet("Code expired");
      expect(sheet.querySelector("img")).toBeNull();
      expect(wallet.intent).toHaveBeenCalledTimes(1);

      expired = false;
      await press(sheet, "New code");
      await qrSheet();
      expect(wallet.intent).toHaveBeenCalledTimes(2);
      expect(wallet.launched).toEqual([]);
    });
  }

  for (const [ending, expire] of [
    [
      "an expired code",
      async () => ({
        ...(await pendingNativeCode()),
        state: "expired" as const,
        expires_at: Date.now() - 1,
        launch_url: null,
      }),
    ],
    [
      "a scan that came too late",
      async () => {
        throw Object.assign(Error("Too late"), {
          status: 409,
          code: "reward_verification_expired",
        });
      },
    ],
  ] as const) {
    test(`on a computer, returning to ${ending} asks for nothing until New code is pressed`, async () => {
      stubDevice(WINDOWS_CHROME, 0);
      window.history.replaceState(
        null,
        "",
        "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit-story-1&intent=intent-story-verify-1",
      );
      let expired = true;
      const poll = vi.fn(() => (expired ? expire() : pendingNativeCode()));
      const wallet = nativeWallet({ poll });
      const sheet = await codeSheet("Code expired");
      expect(poll).toHaveBeenCalledTimes(1);
      expect(wallet.intent).not.toHaveBeenCalled();
      expect(wallet.host.textContent).not.toContain("can no longer be claimed");

      expired = false;
      await press(sheet, "New code");
      await qrSheet();
      expect(wallet.intent).toHaveBeenCalledTimes(1);
    });
  }

  test("on a computer, Refresh is off while a claim runs, and the QR code follows", async () => {
    stubDevice(WINDOWS_CHROME, 0);
    window.history.replaceState(null, "", "/wallet");
    const story = createWalletStoryData("verify-claim");
    let hold = false;
    let answerClaim!: () => void;
    const claimAnswer = new Promise<void>((resolve) => (answerClaim = resolve));
    const wallet = nativeWallet({
      wallet: async () => {
        if (!hold) return story.wallet();
        hold = false;
        return new Promise(() => {});
      },
      claim: async (id) => {
        await claimAnswer;
        return story.claim(id);
      },
    });
    await claimWin(wallet.host);
    // A refresh now would take over the read that settles the claim.
    hold = true;
    wallet.host
      .querySelector<HTMLButtonElement>('button[aria-label="Refresh balances"]')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hold).toBe(true);
    hold = false;
    answerClaim();
    await qrSheet();
    expect(wallet.intent).toHaveBeenCalledTimes(1);
  });

  for (const [device, userAgent, maxTouchPoints] of [
    ["an iPhone", IPHONE_SAFARI, 5],
    ["an Android phone", ANDROID_CHROME, 5],
    ["an iPad reporting as a Mac", MAC_SAFARI, 5],
  ] as const) {
    test(`on ${device}, Open Very opens it once, and the sheet waits when the app covers the page`, async () => {
      stubDevice(userAgent, maxTouchPoints);
      window.history.replaceState(null, "", "/wallet");
      const wallet = nativeWallet();
      await claimWin(wallet.host);
      await vi.waitFor(() =>
        expect(
          document.body.querySelector('[data-claim-sheet-state="prompt"]'),
        ).not.toBeNull(),
      );
      expect(wallet.intent).not.toHaveBeenCalled();
      expect(wallet.launched).toEqual([]);

      await press(document.body, "Open Very.org app");
      expect((await phoneSheet("waiting")).textContent).toContain("Waiting for Very.org");
      expect(wallet.launched).toEqual([NATIVE_VERIFIER_URL]);
      // Nothing covered the page, so the app may not be there.
      const sheet = await phoneSheet("ready");
      expect(sheet.textContent).toContain("The app didn’t open");
      expect(
        sheet.querySelector('a[href^="veros://verify"]')?.textContent?.trim(),
      ).toBe("Open again");
      expect(sheet.querySelector("img")).toBeNull();

      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      const waiting = await phoneSheet("waiting");
      expect(waiting.textContent).toContain("Waiting for Very.org");
      expect(waiting.querySelector("a, img")).toBeNull();
    });
  }

  test("native veros://verify handoff closes blank popup, keeps the link in the wallet without target=_blank, and never auto-launches on reload", async () => {
    window.history.replaceState(null, "", "/wallet");
    const verosUrl = "veros://verify?sessionId=fixture-native&action=verify";
    const popup = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      close: vi.fn(() => {
        popup.closed = true;
      }),
    };
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(popup as unknown as Window);
    const clickedUris: string[] = [];
    const interceptVeros = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest?.("a");
      if (anchor?.getAttribute("href")?.startsWith("veros:")) {
        event.preventDefault();
        clickedUris.push(anchor.getAttribute("href")!);
      }
    };
    document.addEventListener("click", interceptVeros, true);
    try {
      const baseData = createWalletStoryData("verify-claim");
      const nativeData = {
        ...baseData,
        intent: async () => ({
          ...(await baseData.intent()),
          launch_url: verosUrl,
        }),
        poll: async (id: string) => ({
          ...(await baseData.poll(id)),
          launch_url: verosUrl,
        }),
      };
      const host = mount(() => (
        <LiveRewardWallet
          csrf="csrf-wallet-veros"
          onExit={() => {}}
          data={nativeData}
        />
      ));

      await vi.waitFor(() => {
        expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
      });

      const claimBtn = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Claim",
      );
      claimBtn!.click();
      await confirmClaim();

      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[role="dialog"] [data-claim-sheet-state="prompt"]'),
        ).not.toBeNull();
      });

      const scanBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
      ).find((b) => b.textContent?.trim() === "Open Very.org app");
      scanBtn!.click();

      await vi.waitFor(() => {
        expect(
          document.body.querySelector(
            '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="ready"]',
          ),
        ).not.toBeNull();
      }, { timeout: 4_000 });

      // Reserved blank popup must be closed (never left on about:blank); native URI requested in-place once.
      expect(popup.close).toHaveBeenCalledTimes(1);
      expect(popup.location.replace).not.toHaveBeenCalled();
      expect(clickedUris).toEqual([verosUrl]);

      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.textContent).toContain("The app didn’t open");
      expect(dialog.querySelector("img")).toBeNull();
      const openLink = dialog.querySelector<HTMLAnchorElement>('a[href^="veros://verify"]');
      expect(openLink?.getAttribute("href")).toBe(verosUrl);
      expect(openLink?.getAttribute("target")).toBeNull();

      // Reload on /verify/very?...&intent=... must NEVER auto-launch veros:// or open a popup.
      openSpy.mockClear();
      clickedUris.length = 0;
      while (disposers.length) disposers.pop()!();
      window.history.replaceState(
        null,
        "",
        "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit-story-1&intent=intent-story-verify-1",
      );
      mount(() => (
        <LiveRewardWallet
          csrf="csrf-wallet-veros-reload"
          onExit={() => {}}
          data={nativeData}
        />
      ));
      await vi.waitFor(() => {
        expect(
          document.body.querySelector(
            '[role="dialog"] [data-route-path="/verify/very"][data-claim-sheet-state="ready"]',
          ),
        ).not.toBeNull();
      });
      expect(openSpy).not.toHaveBeenCalled();
      expect(clickedUris).toEqual([]);
    } finally {
      document.removeEventListener("click", interceptVeros, true);
    }
  });

  test("WalletSponsoredSendSheet uses community-neutral copy while keeping test USDm identity", async () => {
    const view = {
      accountId: "11111111-1111-4111-8111-111111111111",
      schema: "pirate.learner-wallet/1" as const,
      address: `0x${"11".repeat(20)}`,
      chainId: 6343 as const,
      token: `0x${"33".repeat(20)}`,
      decimals: 18,
      balanceAtomic: "30000000000000000",
      operator: false,
      practiceOnly: true,
      drawings: [],
    };
    const deps = mossSponsoredSendDependencies({
      view: () => view,
      send: async () => {},
      loadMoss: async () => ({
        connect: async () => ({ address: view.address }),
        send: async () => ({}),
      }) as any,
    });
    mount(() => (
      <WalletSponsoredSendSheet
        accountId={view.address}
        personaId={`6343:${view.address}:${view.token}`}
        walletAddress={view.address}
        onClose={() => {}}
        dependencies={deps}
      />
    ));

    await vi.waitFor(() => {
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog?.textContent).toContain("Open wallet history");
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Send test USDm");
    expect(dialog.textContent).not.toContain("MOSS");
    expect(dialog.textContent).not.toContain("Pirate");
    expect(dialog.textContent).toContain("Open wallet history");
  });
});

describe("Paper parity 2026-12-07: Dance Submitted (4HT-0) and Verdict (4J3-0)", () => {
  test("DanceSongPage renders translucent Your video verdict pill with semantic tone", async () => {
    const f = simulatedSource();
    Object.assign(f.c, captureFixture(Date.now()));
    f.setStatus(mediaFixture(f.c));
    const baseReview = reviewFixture(f.c);
    const passedReview = {
      ...baseReview,
      state: "passed" as const,
      decision: {
        commandId: "cmd-pass-1",
        intentId: "cmd-pass-1",
        localIntegrityHash: `0x${"ab".repeat(32)}`,
        preimage: {
          submissionId: baseReview.reviewId,
          verdict: "pass" as const,
          intentAcceptedAtMs: baseReview.receipt.trustedSubmittedAtMs + 1000,
        },
      },
      canonical: {
        version: "pirate.dance-verdict/1" as const,
        verification: "coordinator-validated/1" as const,
        commandId: "cmd-pass-1",
        submissionId: baseReview.reviewId,
        intentIntegrityHash: `0x${"ab".repeat(32)}`,
        verdict: "pass" as const,
        canonical: true,
        removed: false as const,
        finality: "safe" as const,
        committedAtSeconds: String(Math.floor(Date.now() / 1000)),
        source: { ...f.c.source },
      },
    };
    const host = mount(() => (
      <DanceSongPage
        communityId={danceScope.communityId}
        songKey={danceScope.songKey}
        account={{
          current: () => danceScope,
          load: async () => danceScope,
          subscribe: () => () => {},
        }}
        catalogue={{
          options: async () => ({
            choices: [
              {
                ...danceScope,
                title: "Harbor Lights",
                durationMs: f.c.durationSamples / 48,
                playback: "ready",
                recordingAllowed: true,
              },
            ],
            consent,
            owner: false,
            cursor: null,
          }),
          latest: async () => passedReview as any,
        }}
        playback={f.ports.playback}
        source={(selected, terms, current) => ({
          ...f.ports,
          scope: selected,
          consent: terms,
          currentScope: current,
          nowMs: Date.now,
        })}
        onBack={() => {}}
        onSignIn={() => {}}
      />
    ));

    await vi.waitFor(() => {
      expect(
        host.querySelector('button[aria-label^="Open Dance 1"]'),
      ).not.toBeNull();
    });
    host.querySelector<HTMLButtonElement>('button[aria-label^="Open Dance 1"]')!.click();

    await vi.waitFor(() => {
      expect(host.querySelector("[data-dance-verdict-pill]")).not.toBeNull();
    });
    const pill = host.querySelector<HTMLElement>("[data-dance-verdict-pill]")!;
    expect(pill.textContent).toContain("Your video");
    expect(pill.textContent).toContain("Passed");
    expect(pill.querySelector(".text-success")).not.toBeNull();
  });

  test("DanceSongPage displays a Reward pill only on routine tiles carrying an attached offerId", async () => {
    const f = simulatedSource();
    const rewardedRef = { id: `0x${"11".repeat(32)}`, revision: 1 };
    const memberRef = { id: `0x${"22".repeat(32)}`, revision: 1 };
    const host = mount(() => (
      <DanceSongPage
        communityId={danceScope.communityId}
        songKey={danceScope.songKey}
        account={{
          current: () => danceScope,
          load: async () => danceScope,
          subscribe: () => () => {},
        }}
        catalogue={{
          options: async () => ({
            choices: [
              {
                ...danceScope,
                reference: rewardedRef,
                offerId: "offer_owner_routine_01",
                title: "Harbor Lights",
                durationMs: 7000,
                playback: "ready",
                recordingAllowed: true,
              },
              {
                ...danceScope,
                reference: memberRef,
                offerId: null,
                title: "Harbor Lights",
                durationMs: 7000,
                playback: "ready",
                recordingAllowed: true,
              },
            ],
            consent,
            owner: false,
            cursor: null,
          }),
          latest: async () => null,
        }}
        playback={f.ports.playback}
        source={(selected, terms, current) => ({
          ...f.ports,
          scope: selected,
          consent: terms,
          currentScope: current,
          nowMs: Date.now,
        })}
        onBack={() => {}}
        onSignIn={() => {}}
      />
    ));

    await vi.waitFor(() => {
      expect(
        host.querySelector('button[aria-label^="Open Dance 1"]'),
      ).not.toBeNull();
    });
    const ownerTile = host.querySelector<HTMLButtonElement>(
      'button[aria-label^="Open Dance 1"]',
    )!;
    const memberTile = host.querySelector<HTMLButtonElement>(
      'button[aria-label^="Open Dance 2"]',
    )!;
    expect(ownerTile.querySelector("[data-dance-offer-pill]")?.textContent?.trim()).toBe("Reward");
    expect(memberTile.querySelector("[data-dance-offer-pill]")).toBeNull();
  });

  test("DanceReviewPage displays sent date without songLabel, supports private-v2 default-on toggle, and resolves songLabel from scoped catalogue", async () => {
    const f = simulatedSource();
    Object.assign(f.c, captureFixture(Date.now()));
    f.setStatus(mediaFixture(f.c));
    const pendingReview = reviewFixture(f.c);
    f.setReview(pendingReview);

    // Direct/reopen without songLabel still renders the known trusted sent date independently.
    const noLabelHost = mount(() => (
      <DanceReviewPage
        source={f.ports}
        reviewId={pendingReview.reviewId}
        onBack={() => {}}
        onAccessLost={() => {}}
      />
    ));

    await vi.waitFor(() => {
      expect(noLabelHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
    });
    const noLabelMeta = noLabelHost.querySelector("[data-dance-submitted-meta]");
    expect(noLabelMeta?.textContent).toMatch(/^Sent\s+\S+/);
    expect(noLabelMeta?.querySelector("time[datetime]")).not.toBeNull();
    expect(noLabelHost.textContent).not.toContain("If your dance passes, you get");
    const doneBtn = noLabelHost.querySelector<HTMLButtonElement>(
      "[data-dance-submitted-done]",
    );
    expect(doneBtn?.textContent?.trim()).toBe("Done");

    // Private-v2 awaiting_review capture with songLabel preserves default-on visibility switch and omits unbacked rewards.
    const v2 = danceCaptureV2Fixture();
    const v2Capture = {
      ...v2.privateCapture,
      consent: {
        accepted: true as const,
        version: "private-fixture/2",
        termsHash: v2.privateCapture.termsHash,
        publicityPolicyHash: v2.publicityPolicyHash,
        receiptId: "cap-cmd-v2",
        accountId: v2.privateCapture.learner.accountId,
        captureId: v2.privateCapture.captureId,
        captureHash: v2.privateCapture.captureHash,
        acceptedAtMs: v2.privateCapture.reservedAtMs + 1,
      },
    };
    const sealedAtMs = v2Capture.reservedAtMs + 5_000;
    const v2PendingReview = {
      version: "pirate.dance/1" as const,
      reviewId: v2Capture.captureId,
      revision: 1,
      capture: v2Capture,
      media: {
        communityId: v2Capture.communityId,
        accountId: v2Capture.learner.accountId,
        songKey: v2Capture.songKey,
        songRevision: v2Capture.songRevision,
        audioSha256: v2Capture.audioSha256,
        mediaPolicyVersion: v2Capture.mediaPolicyVersion,
        recordingSha256: `0x${"ab".repeat(32)}`,
        startSample: v2Capture.startSample,
        durationSamples: v2Capture.durationSamples,
      },
      receipt: {
        submissionId: v2Capture.captureId,
        communityId: v2Capture.communityId,
        accountId: v2Capture.learner.accountId,
        mediaId: "11111111-1111-4111-8111-111111111111",
        bindingCommitment: `0x${"ef".repeat(32)}`,
        sealedAtMs,
        trustedSubmittedAtMs: sealedAtMs + 10_000,
        reviewDeadlineMs: sealedAtMs + 604_800_000,
        mediaRevision: 1,
        showPubliclyIfPassed: true,
      },
      state: "awaiting_review" as const,
      localDenied: false,
      decision: null,
      canonical: null,
      publicationChoice: {
        showPubliclyIfPassed: true,
        revision: 1,
        closed: false,
        releaseState: "pending" as const,
        releasedMediaId: null,
        reason: null,
      },
    };
    // Non-blocking optional catalogue title read on real DanceProductionPage:
    // 1. Authenticated review and trusted sent date render immediately while /api/dance/catalogue is held.
    // 2. Different songRevision with same songKey is rejected (never mislabels submission).
    // 3. Exact sameDanceTarget choice reactively fills in the song label.
    // 4. 401/403 from optional catalogue read revokes access and clears review/toggle.
    // 5. Unmount aborts the pending catalogue read cleanly.
    const makeCatalogueResponse = (choices: unknown[]) =>
      Response.json({
        version: "pirate.dance-catalogue/1",
        communityId: v2Capture.communityId,
        accountId: v2Capture.learner.accountId,
        owner: false,
        cursor: null,
        consent: {
          version: "private-fixture/2",
          termsHash: v2Capture.termsHash,
          publicityPolicyHash: v2.publicityPolicyHash,
          text: "Perform the selected dance.",
          admission: "admitted",
        },
        choices,
      });
    const exactChoice = {
      communityId: v2Capture.communityId,
      songKey: v2Capture.songKey,
      songRevision: v2Capture.songRevision,
      audioSha256: v2Capture.audioSha256,
      reference: v2Capture.reference
        ? { id: v2Capture.reference.id, revision: v2Capture.reference.revision }
        : null,
      offerId: v2Capture.offer?.offerId ?? null,
      title: "Harbor Lights",
      durationMs: v2Capture.durationSamples / 48,
      playback: "ready",
      recordingAllowed: true,
    };

    const makeProducerWithCatalogueHandler = (
      onCatalogue: (signal?: AbortSignal) => Promise<Response>,
    ) => {
      const baseProducer = createProductionDanceProducer({
        session: {
          current: () => ({
            communityId: v2Capture.communityId,
            generation: "gen-v2",
            csrf: "csrf-v2",
            authorId,
          }),
          subscribe: () => () => {},
        },
        maximumBytes: 50_000_000,
        profile: "private-v2",
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input), "https://community.example");
          if (url.pathname === "/api/profile/owner") {
            return Response.json({
              schema: "pirate.community-profile-owner/1",
              communityId: v2Capture.communityId,
              accountId: v2Capture.learner.accountId,
              profile: {
                schema: "pirate.community-profile/1",
                communityId: v2Capture.communityId,
                authorId,
                revision: 1,
                displayName: "harbor.8s28",
                bio: "",
                avatarRef: null,
                coverRef: null,
              },
              capabilities: { metadata: true, publicMedia: false, handles: false },
            });
          }
          if (url.pathname === `/api/dance/reviews/${encodeURIComponent(v2PendingReview.reviewId)}`) {
            return Response.json(v2PendingReview);
          }
          if (url.pathname === "/api/dance/catalogue") {
            return onCatalogue(init?.signal ?? undefined);
          }
          return Response.json({ error: "unexpected" }, { status: 404 });
        }) as typeof fetch,
      });
      return {
        ...baseProducer,
        async reviewSource(id: string, signal: AbortSignal) {
          const resolved = await baseProducer.reviewSource(id, signal);
          return {
            ...resolved,
            source: { ...resolved.source, journal: f.ports.journal },
          };
        },
      };
    };

    // Case A: Held catalogue does not block review/sent date; matching choice updates label reactively.
    let resolveCatalogue!: (res: Response) => void;
    const heldProducer = makeProducerWithCatalogueHandler(
      () => new Promise<Response>((resolve) => { resolveCatalogue = resolve; }),
    );
    try {
      const heldHost = mount(() => (
        <DanceProductionPage
          producer={heldProducer}
          communityId={v2Capture.communityId}
          route={{ kind: "review", reviewId: v2PendingReview.reviewId }}
          onBack={() => {}}
          onSignIn={() => {}}
          onReview={() => {}}
          onManage={() => {}}
          onAccessLost={() => {}}
        />
      ));
      await vi.waitFor(() => {
        expect(heldHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
      });
      expect(heldHost.querySelector("[data-dance-submitted-meta]")?.textContent).toMatch(
        /^Sent\s+\S+/,
      );
      expect(
        heldHost
          .querySelector<HTMLButtonElement>("[data-dance-pending-video-switch]")
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      expect(heldHost.textContent).not.toContain("If your dance passes, you get");

      // Now release matching exact-target catalogue response -> song title updates reactively.
      resolveCatalogue(makeCatalogueResponse([exactChoice]));
      await vi.waitFor(() => {
        expect(heldHost.querySelector("[data-dance-submitted-meta]")?.textContent).toContain(
          "Harbor Lights · sent ",
        );
      });
    } finally {
      heldProducer.dispose();
    }

    // Case B: Different songRevision with same songKey must NOT mislabel the old submission.
    const diffRevProducer = makeProducerWithCatalogueHandler(async () =>
      makeCatalogueResponse([
        {
          ...exactChoice,
          songRevision: v2Capture.songRevision + 1,
          title: "Later revision title",
        },
      ]),
    );
    try {
      const diffRevHost = mount(() => (
        <DanceProductionPage
          producer={diffRevProducer}
          communityId={v2Capture.communityId}
          route={{ kind: "review", reviewId: v2PendingReview.reviewId }}
          onBack={() => {}}
          onSignIn={() => {}}
          onReview={() => {}}
          onManage={() => {}}
          onAccessLost={() => {}}
        />
      ));
      await vi.waitFor(() => {
        expect(diffRevHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(diffRevHost.querySelector("[data-dance-submitted-meta]")?.textContent).toMatch(
        /^Sent\s+\S+/,
      );
      expect(diffRevHost.textContent).not.toContain("Later revision title");
    } finally {
      diffRevProducer.dispose();
    }

    // Case C: 403 from optional catalogue read revokes access and clears metadata and toggle.
    let resolveDenied!: (res: Response) => void;
    const accessLostSpy = vi.fn();
    const deniedProducer = makeProducerWithCatalogueHandler(
      () => new Promise<Response>((resolve) => { resolveDenied = resolve; }),
    );
    try {
      const deniedHost = mount(() => (
        <DanceProductionPage
          producer={deniedProducer}
          communityId={v2Capture.communityId}
          route={{ kind: "review", reviewId: v2PendingReview.reviewId }}
          onBack={() => {}}
          onSignIn={() => {}}
          onReview={() => {}}
          onManage={() => {}}
          onAccessLost={accessLostSpy}
        />
      ));
      await vi.waitFor(() => {
        expect(deniedHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
      });
      resolveDenied(Response.json({ error: "dance_request_denied" }, { status: 403 }));
      await vi.waitFor(() => {
        expect(accessLostSpy).toHaveBeenCalledTimes(1);
      });
      expect(deniedHost.querySelector("[data-dance-submitted-meta]")).toBeNull();
      expect(deniedHost.querySelector("[data-dance-pending-video-switch]")).toBeNull();
      expect(deniedHost.textContent).toContain("Sign in to view your recording.");
    } finally {
      deniedProducer.dispose();
    }

    // Case D: Unmount while catalogue read is pending aborts its AbortSignal.
    let capturedSignal: AbortSignal | undefined;
    const unmountProducer = makeProducerWithCatalogueHandler(
      (signal) =>
        new Promise<Response>(() => {
          capturedSignal = signal;
        }),
    );
    try {
      const unmountHost = mount(() => (
        <DanceProductionPage
          producer={unmountProducer}
          communityId={v2Capture.communityId}
          route={{ kind: "review", reviewId: v2PendingReview.reviewId }}
          onBack={() => {}}
          onSignIn={() => {}}
          onReview={() => {}}
          onManage={() => {}}
          onAccessLost={() => {}}
        />
      ));
      await vi.waitFor(() => {
        expect(unmountHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
        expect(capturedSignal).not.toBeUndefined();
      });
      expect(capturedSignal!.aborted).toBe(false);
      disposers.pop()!();
      expect(capturedSignal!.aborted).toBe(true);
    } finally {
      unmountProducer.dispose();
    }

    // DanceResultPage with Passed canonical verdict renders done status glyph and songLabel.
    const passedReview = {
      ...pendingReview,
      state: "passed" as const,
      decision: {
        commandId: "cmd-pass-2",
        intentId: "cmd-pass-2",
        localIntegrityHash: `0x${"cd".repeat(32)}`,
        preimage: {
          submissionId: pendingReview.reviewId,
          verdict: "pass" as const,
          intentAcceptedAtMs: pendingReview.receipt.trustedSubmittedAtMs + 1000,
        },
      },
      canonical: {
        version: "pirate.dance-verdict/1" as const,
        verification: "coordinator-validated/1" as const,
        commandId: "cmd-pass-2",
        submissionId: pendingReview.reviewId,
        intentIntegrityHash: `0x${"cd".repeat(32)}`,
        verdict: "pass" as const,
        canonical: true,
        removed: false as const,
        finality: "safe" as const,
        committedAtSeconds: String(Math.floor(Date.now() / 1000)),
        source: { ...f.c.source },
      },
    };
    f.setReview(passedReview as any);
    const resultHost = mount(() => (
      <DanceResultPage
        source={f.ports}
        songLabel="Harbor Lights"
        reviewId={pendingReview.reviewId}
        onBack={() => {}}
        onManage={() => {}}
        onSignIn={() => {}}
        onAccessLost={() => {}}
      />
    ));

    await vi.waitFor(() => {
      expect(resultHost.querySelector('[data-dance-result="ready"]')).not.toBeNull();
    });
    expect(resultHost.querySelector('[data-status-glyph="done"]')).not.toBeNull();
    expect(resultHost.querySelector("header")?.textContent).toContain("Harbor Lights");
    expect(resultHost.textContent).toContain("Passed");
    expect(resultHost.textContent).toContain("Harbor Lights · sent");
  });
});
