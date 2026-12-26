import { render, type JSX } from "@solidjs/web";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ActivityStatusShell } from "../src/ui/activity-status-shell.tsx";
import { WalletWinnings } from "../src/wallet/established/wallet-winnings.tsx";
import { VeryClaimPresentation } from "../src/wallet/established/very-claim-presentation.tsx";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { CommunityPageShell } from "../src/shell/reference/community-page-shell.tsx";
import {
  turnOffPublicResults,
  turnOnPublicResults,
} from "../src/live/public-results.ts";
import { stopPublicEnrollment } from "../src/live/learning-revocation.ts";
import { post } from "../src/live/api.ts";
import type { RewardCredit } from "../../../packages/rewards/contracts.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(view, host));
  return host;
}

describe("Item 2 Paper and copy parity fixes", () => {
  test("renders the loading spinner above the heading in ActivityStatusShell", () => {
    const host = mount(() => (
      <ActivityStatusShell
        title="Starting karaoke…"
        loading
        asMain
        mainLabel="Karaoke"
      />
    ));
    const status = host.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    const first = status!.firstElementChild;
    const heading = status!.querySelector("h1");
    expect(heading?.textContent).toBe("Starting karaoke…");
    // Paper StatusState Waiting puts the spinner mark above the heading.
    expect(first).not.toBe(heading);
    expect(first?.tagName.toLowerCase()).toBe("svg");
  });

  test("aligns WalletWinnings within the same 640px centered column as WalletHub", () => {
    const credit: RewardCredit = {
      credit_id: "credit-align-1",
      offer_id: "offer-1",
      account_id: "acct-1",
      chain_id: 6343,
      token_address: "0x" + "33".repeat(20),
      token_decimals: 18,
      amount_atomic: "5000000000000000000",
      paid_atomic: "0",
      claim: { status: "unclaimed", payout_status: "awaiting_payment" },
      payment_id: null,
    };
    const host = mount(() => (
      <WalletWinnings
        data={{
          async credits() {
            return { items: [credit] };
          },
          async claim() {
            throw new Error("unused");
          },
        }}
        walletLabel="harbor.pirate"
        chainId={6343}
        currentCredits={[credit]}
        drawings={[
          {
            offerId: "offer-1",
            drawingId: "draw-1",
            cutoffAt: Date.UTC(2026, 11, 7, 12, 0, 0),
            state: "open",
            qualified: true,
          },
        ]}
      />
    ));
    const group = host.querySelector('[role="group"][aria-label="Pool winnings"]');
    expect(group).not.toBeNull();
    expect(group!.className).toContain("max-w-[640px]");
    expect(group!.className).toContain("mx-auto");
  });

  test("styles the Open Very CTA as a primary button link on a phone while the app is not open", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    );
    mount(() => (
      <VeryClaimPresentation
        intent={{
          intent_id: "intent-1",
          state: "pending",
          expires_at: Date.now() + 60_000,
          launch_url: "https://verify.example/palm?intent=intent-1",
        }}
        verifierOpened={false}
        qr=""
        busy={false}
        retrying={false}
        onCheck={() => {}}
        onCancel={() => {}}
      />
    ));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('section[data-route-path="/verify/very"][data-claim-sheet-state="ready"]')).not.toBeNull();
    const link = dialog!.querySelector('a[href^="https://verify.example"]');
    expect(link).not.toBeNull();
    expect(link!.textContent).toBe("Open Very.org app");
    expect(link!.className).toContain("bg-primary");
    expect(dialog!.querySelector("main")).toBeNull();
  });

  test("uses plain Sign in copy and hides raw 0x addresses in fallback AccountSettings", async () => {
    const rawAddress = "0x" + "ab".repeat(20);
    const baseProps = {
      view: "settings" as const,
      hash: "#/settings",
      communityId: "0x1111",
      name: "Harbor Collective",
      feed: null,
      settling: false,
      study: false,
      publisher: false,
      canSignIn: true,
      rewards: false,
      offers: null,
      busy: false,
      error: false,
      context: () => ({
        version: 1 as const,
        songs: [],
        communityId: "0x1111",
        communityOrigin: "https://community.example",
        account: null,
        session: null,
        csrf: null,
        busy: false,
        canSignIn: true,
        rewards: false,
        navigate: () => {},
        signIn: () => {},
        signOut: () => {},
        refresh: () => {},
      }),
      onNavigate: () => {},
      onSignIn: () => {},
      onSignOut: () => {},
      onRefresh: () => {},
      onLearningLink: () => {},
    };
    const anonHost = mount(() => (
      <CommunityPages {...baseProps} session={null} />
    ));
    await vi.waitFor(() => expect(anonHost.textContent).toContain("Sign in"));
    expect(anonHost.textContent).not.toContain("MOSS");

    const signedInHost = mount(() => (
      <CommunityPages
        {...baseProps}
        session={{
          authenticated: true,
          authorId: "0x" + "22".repeat(32),
          mossAddress: rawAddress,
          csrf: "csrf-1",
          creator: null,
          pendingConnection: null,
          publicResults: "off",
          publisher: false,
        }}
      />
    ));
    await vi.waitFor(() => expect(signedInHost.textContent).toContain("Sign out"));
    expect(signedInHost.textContent).not.toContain(rawAddress);
    expect(signedInHost.textContent).not.toContain("MOSS");
  });

  test("omits MOSS jargon from auth and learning-results status messages", async () => {
    const messages: string[] = [];
    await turnOnPublicResults({
      async enable() {},
      async signIn() {},
      status: (m) => messages.push(m),
    });
    await turnOffPublicResults({
      async request() {
        return {
          primaryType: "Revocation",
          domain: {
            name: "Learning Results",
            version: "4",
            chainId: 6343,
            verifyingContract: "0x" + "44".repeat(20),
          },
          types: {},
          message: {},
          target: {
            version: 4,
            chainId: 6343,
            contract: "0x" + "44".repeat(20),
          },
        };
      },
      async submit() {
        return { state: "success" };
      },
      wallet: {
        async signConsent() {
          return "0x1234";
        },
      },
      status: (m) => messages.push(m),
    });
    await stopPublicEnrollment({
      async list() {
        return {
          pendingEnrollment: false,
          grants: [
            {
              revocationPending: false,
              target: {
                version: 3,
                chainId: 6343,
                contract: "0x" + "55".repeat(20),
              },
            },
          ],
        };
      },
      async request(target) {
        return {
          primaryType: "Revocation",
          domain: {
            name: "Learning Results",
            version: "3",
            chainId: 6343,
            verifyingContract: target.contract,
          },
          types: {},
          message: {},
          target,
        };
      },
      async submit() {
        return { state: "success" };
      },
      wallet: {
        async signConsent() {
          return "0x5678";
        },
      },
      status: (m) => messages.push(m),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "invalid_login_signature" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      await post("/api/auth/verify", {});
    } catch (error) {
      messages.push((error as Error).message);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(messages.length).toBeGreaterThanOrEqual(4);
    for (const m of messages) {
      expect(m).not.toMatch(/\bMOSS\b/i);
    }
  });

  test("retires unresolved community header skeleton on settled initial error while preserving resolved community header on posts error", () => {
    const unresolvedHost = mount(() => (
      <CommunityPageShell
        community={{ id: "c-1", name: "", posts: [] }}
        feed={() => ({ kind: "error" })}
        feedErrorDescription="The community is temporarily unavailable. Please try again."
        onRetry={() => {}}
      />
    ));
    expect(unresolvedHost.querySelector("[data-community-avatar-loading]")).toBeNull();
    expect(unresolvedHost.querySelector("[data-community-banner]")).toBeNull();
    expect(unresolvedHost.querySelector("[data-community-tabs]")).toBeNull();
    expect(unresolvedHost.querySelector("h1")?.textContent).toBe(
      "Couldn’t load the community",
    );
    expect(unresolvedHost.textContent).toContain(
      "The community is temporarily unavailable. Please try again.",
    );

    const resolvedHost = mount(() => (
      <CommunityPageShell
        community={{ id: "c-1", name: "Harbor Collective", posts: [] }}
        feed={() => ({ kind: "error" })}
        onRetry={() => {}}
      />
    ));
    expect(resolvedHost.querySelector("[data-community-banner]")).not.toBeNull();
    expect(resolvedHost.querySelector("[data-community-tabs]")).not.toBeNull();
    expect(resolvedHost.querySelector("h1")?.textContent).toBe(
      "Harbor Collective",
    );
    expect(resolvedHost.textContent).toContain(
      "Couldn’t load posts",
    );
  });
});
