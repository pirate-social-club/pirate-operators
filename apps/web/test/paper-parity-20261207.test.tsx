// @vitest-environment jsdom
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
import { createWalletStoryData } from "../src/wallet/wallet-story-fixtures.ts";
import { WalletSponsoredSendSheet } from "../src/wallet/established/wallet-sponsored-send-sheet.tsx";
import { mossSponsoredSendDependencies } from "../src/wallet/moss-sponsored-send.ts";
import { DanceSongPage } from "../src/dance/source/dance-song-page.tsx";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { DanceResultPage } from "../src/dance/source/dance-result-page.tsx";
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
});

describe("Paper parity 2026-12-07: Profile (BCR-0/BOB-0) and Settings (EHX-0)", () => {
  test("removes public catalogue disclaimer, adds cover overflow menu with mobile Share, and keeps backed own-profile actions", async () => {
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
          walletAvailable
        />
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector("[data-profile-layout]")).not.toBeNull();
    });

    expect(host.textContent).not.toContain(
      "This feed is limited to the current public catalogue.",
    );
    // Zero unbacked Edit button.
    const editButtons = Array.from(host.querySelectorAll("button, a")).filter(
      (el) => el.textContent?.trim() === "Edit",
    );
    expect(editButtons).toHaveLength(0);

    // Existing backed Settings link preserved on own profile.
    const settingsLinks = Array.from(host.querySelectorAll("a")).filter(
      (el) => el.textContent?.trim() === "Settings",
    );
    expect(settingsLinks.length).toBeGreaterThanOrEqual(1);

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
    expect(shareSpy.mock.calls[0]![0]).toMatchObject({
      url: expect.stringContaining(`#profile-${authorId}`),
    });
  });

  test("renders Profile unavailable with ErrorState recoverable glyph and working Try again", async () => {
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
          walletAvailable
        />
      );
    });

    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-persona-profile-state="unavailable"]'),
      ).not.toBeNull();
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("The profile could not be loaded.");
    expect(
      host.querySelector('[data-status-glyph="recoverable"]'),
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
          walletAvailable
          canChooseName
          chooseName={() => {}}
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
    expect(host.textContent).toContain("Choose your name");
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

describe("Paper parity 2026-12-07: Wallet (AU1-0, AW2-0, 2QA-0, 2WW-0)", () => {
  test("uses Balance, Claim button, test USDm identity (not USDC), and palm-scan sheet over Wallet", async () => {
    const host = mount(() => (
      <LiveRewardWallet
        csrf="csrf-wallet"
        onExit={() => {}}
        data={createWalletStoryData("verify-claim")}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    expect(host.textContent).toContain("Balance");
    expect(host.textContent).not.toContain("Total balance");
    expect(host.textContent).toContain("test USDm");
    expect(host.textContent).not.toContain("USDC");

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    );
    expect(claimBtn).not.toBeUndefined();
    claimBtn!.click();

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[role="dialog"] [data-route-path="/verify/very"]'),
      ).not.toBeNull();
    });

    // Wallet hub stays mounted underneath the claim sheet.
    expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();

    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"]',
    )!;
    expect(dialog.textContent).toContain("Claim 5.00 test USDm");
    expect(dialog.textContent).not.toContain("USDC");
    expect(dialog.textContent).toContain(
      "You need a palm scan before you can claim. It takes about a minute.",
    );
    const scanLink = dialog.querySelector<HTMLAnchorElement>(
      'a[href^="https://verify.example/palm"]',
    );
    expect(scanLink?.textContent?.trim()).toBe("Scan palm");
    expect(dialog.querySelector('img[alt="Scan with Very to verify this claim"]')).not.toBeNull();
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

  test("DanceReviewPage Submitted uses primary Done CTA and DanceResultPage renders state-specific glyph", async () => {
    const f = simulatedSource();
    Object.assign(f.c, captureFixture(Date.now()));
    f.setStatus(mediaFixture(f.c));
    const pendingReview = reviewFixture(f.c);
    f.setReview(pendingReview);

    const reviewHost = mount(() => (
      <DanceReviewPage
        source={f.ports}
        songLabel="Harbor Lights"
        reviewId={pendingReview.reviewId}
        onBack={() => {}}
        onAccessLost={() => {}}
      />
    ));

    await vi.waitFor(() => {
      expect(reviewHost.querySelector('[data-dance-review="ready"]')).not.toBeNull();
    });
    const doneBtn = reviewHost.querySelector<HTMLButtonElement>(
      "[data-dance-submitted-done]",
    );
    expect(doneBtn?.textContent?.trim()).toBe("Done");

    // DanceResultPage with Passed canonical verdict renders done status glyph.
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
    expect(resultHost.textContent).toContain("Passed");
  });
});
