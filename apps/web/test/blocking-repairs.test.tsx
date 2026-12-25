// Ways restricted-account copy and the owner's blocked list can fail:
// 1. A blocked member sees no shared banner, or sees "signed out" / "Couldn't load your account" / "Post it again"
//    on Study, Karaoke, Settings, Dance, or failed-video notices instead of the restricted sentence.
// 2. Settings blocks Wallet or Sign out for a restricted member, or reads a held 403 body.
// 3. The owner's blocked list renders when empty, omits profile links, or drops ?lang=ar.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import {
  accountRestrictedSentence,
  isAccountRestricted,
  setAccountRestricted,
} from "../src/live/account-restricted.ts";
import { RestrictedAccountBanner } from "../src/live/restricted-notice.tsx";
import { learningRequest } from "../src/karaoke/operator-learning-http.ts";
import { StudyPage } from "../src/study/page.tsx";
import { KaraokePage } from "../src/karaoke/page.tsx";
import { CommunityAccountSettings } from "../src/shell/profiles/settings.tsx";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import { BlockedAccounts } from "../src/shell/profiles/blocked-accounts.tsx";
import { LiveNotifications } from "../src/live/notifications.tsx";
import {
  DanceProductionPage,
  createProductionDanceProducer,
} from "../src/dance/production.tsx";
import { fallbackUserName } from "../src/shell/fallback-name.ts";

const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const authorId = "0x" + "3".repeat(64);
const otherAuthorId = "0x" + "4".repeat(64);
const wallet = "0x" + "a".repeat(40);
const sentence = accountRestrictedSentence("en");

let dispose: (() => void) | undefined;
const originalUrl = location.href;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setAccountRestricted(false);
  document.body.replaceChildren();
  history.replaceState(null, "", originalUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function held403() {
  let reads = 0;
  const response = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 403,
  });
  const original = response.json.bind(response);
  response.json = () => {
    reads++;
    return original();
  };
  return { response, reads: () => reads };
}

test("RestrictedAccountBanner shows the shared sentence in English and Arabic only when blocked", () => {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <RestrictedAccountBanner blocked={false} />, host);
  expect(host.textContent).toBe("");
  dispose();

  dispose = render(() => <RestrictedAccountBanner blocked={true} />, host);
  expect(host.textContent).toContain(sentence);
  dispose();

  history.replaceState(null, "", "/?lang=ar");
  host.replaceChildren();
  dispose = render(() => <RestrictedAccountBanner blocked={true} />, host);
  expect(host.textContent).toContain(accountRestrictedSentence("ar"));
  expect(host.querySelector('[dir="rtl"]')).not.toBeNull();
});

test("Study and Karaoke show the shared restricted sentence without reading a held 403 body", async () => {
  setAccountRestricted(true);
  const studyHeld = held403();
  vi.stubGlobal("fetch", async () => studyHeld.response);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <StudyPage
        postId={postId}
        title="Evening song"
        account={wallet}
        csrf="csrf-1"
        onExit={() => {}}
        onConnect={() => {}}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(studyHeld.reads()).toBe(0);
  expect(host.textContent).not.toContain("Sign in to study");
  expect(host.textContent).not.toContain("signed out");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  dispose();

  const karaokeHeld = held403();
  vi.stubGlobal("fetch", async () => karaokeHeld.response);
  host.replaceChildren();
  dispose = render(
    () => (
      <KaraokePage
        communityId={communityId}
        postId={postId}
        title="Evening song"
        account={wallet}
        csrf="csrf-1"
        onExit={() => {}}
        onConnect={() => {}}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(karaokeHeld.reads()).toBe(0);
  expect(host.textContent).not.toContain("Sign in to sing");
  expect(host.textContent).not.toContain("signed out");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  dispose();

  setAccountRestricted(false);
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (String(url) === "/api/session")
      return Response.json({ authenticated: true, mossAddress: wallet, blocked: true });
    throw Error("unexpected");
  });
  await expect(
    learningRequest("/api/karaoke/tickets", { account: wallet, csrf: "csrf-1", body: { postId } }),
  ).rejects.toMatchObject({ status: 403, code: "account_blocked", message: sentence });
  expect(isAccountRestricted()).toBe(true);
});

test("Settings shows the restricted sentence without reading a held 403 body and keeps Wallet and Sign out", async () => {
  const held = held403();
  vi.stubGlobal("fetch", async () => held.response);
  const navigated: string[] = [];
  const logout = vi.fn(async () => {});
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => communityId,
      identity: () => ({ authorId, csrf: "csrf-1", scopeKey: "csrf-1" }),
      ready: () => true,
      skipAnonymousOwnerRead: true,
    });
    return (
      <CommunityAccountSettings
        integration={integration}
        session={{ authenticated: true, authorId, mossAddress: wallet, csrf: "csrf-1", blocked: true }}
        navigate={(href) => navigated.push(href)}
        signIn={async () => {}}
        logout={logout}
        canSignIn
        canSignOut
      />
    );
  }, host);
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(held.reads()).toBe(0);
  expect(host.textContent).not.toContain("Couldn’t load your account");
  const buttons = [...host.querySelectorAll("button")];
  buttons.find((b) => b.textContent?.trim() === "Wallet")!.click();
  expect(navigated).toEqual(["/wallet"]);
  buttons.find((b) => b.textContent?.trim() === "Sign out")!.click();
  await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
});

test("Dance shows the restricted sentence without reading a held 403 body", async () => {
  setAccountRestricted(true);
  const held = held403();
  const producer = createProductionDanceProducer({
    session: {
      current: () => ({ communityId, generation: "gen-1", csrf: "csrf-1", authorId }),
      subscribe: () => () => {},
    },
    maximumBytes: 1024 * 1024,
    fetcher: async () => held.response,
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <DanceProductionPage
        producer={producer}
        communityId={communityId}
        route={{ kind: "post", postId }}
        onBack={() => {}}
        onSignIn={() => {}}
        onReview={() => {}}
        onManage={() => {}}
        onAccessLost={() => {}}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(held.reads()).toBe(0);
  expect(host.textContent).not.toContain("Sign in to view");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in")).toBe(false);
  producer.dispose();
});

test("failed video notice for a blocked account shows the restricted sentence in English and Arabic", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      items: [
        {
          kind: "video_failed",
          id: "11111111-1111-4111-8111-111111111111",
          at: Date.now() - 60_000,
          reason: "media_account_inactive",
        },
      ],
    }),
  );
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(sentence));
  expect(host.textContent).not.toContain("Post it again.");
  expect(host.querySelector('a[href="/#/publish"]')).toBeNull();
  dispose();

  history.replaceState(null, "", "/?lang=ar");
  host.replaceChildren();
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(accountRestrictedSentence("ar")));
  expect(host.querySelector('[dir="rtl"]')).not.toBeNull();
});

test("BlockedAccounts stays hidden when empty and renders plain profile links in English and Arabic when non-empty", async () => {
  const http = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ accounts: [] }))
    .mockResolvedValueOnce(
      Response.json({
        accounts: [
          { authorId, displayName: "Member One" },
          { authorId: otherAuthorId, displayName: null },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        accounts: [{ authorId, displayName: "Member One" }],
      }),
    );
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <BlockedAccounts authorityKey="owner-1" transport={http} />, host);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  expect(host.textContent?.trim()).toBe("");
  dispose();

  host.replaceChildren();
  dispose = render(() => <BlockedAccounts authorityKey="owner-2" transport={http} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("a")).toHaveLength(2));
  expect(host.textContent).toContain("Blocked accounts");
  const links = [...host.querySelectorAll("a")];
  expect(links[0]!.textContent).toContain("Member One");
  expect(new URL(links[0]!.href).hash).toBe(`#profile-${authorId}`);
  expect(links[1]!.textContent).toContain(fallbackUserName(otherAuthorId));
  expect(new URL(links[1]!.href).hash).toBe(`#profile-${otherAuthorId}`);
  dispose();

  history.replaceState(null, "", "/?lang=ar");
  host.replaceChildren();
  dispose = render(() => <BlockedAccounts authorityKey="owner-3" transport={http} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("a")).toHaveLength(1));
  expect(host.textContent).toContain("الحسابات المحظورة");
  const arLink = new URL(host.querySelector("a")!.href);
  expect(arLink.search).toBe("?lang=ar");
  expect(arLink.hash).toBe(`#profile-${authorId}`);
});
