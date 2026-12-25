// Member pages answering HTTP 401 trigger session recheck instead of stranding
// the user on "Couldn't load ..." / "Try again".
import { render } from "@solidjs/web";
import { createRoot, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { setSessionRecheck } from "../src/live/session-recheck.ts";
import { switchDanceForSong } from "../src/live/api.ts";
import { LiveNotifications } from "../src/live/notifications.tsx";
import { createUnreadNotifications } from "../src/live/notifications-seen.ts";
import { ReturnRelease } from "../src/live/return-release.tsx";
import { RewardWinnersCard } from "../src/live/reward-winners.tsx";
import { RewardGroupPanel } from "../src/live/reward-group-panel.tsx";
import { drawingsData } from "../src/live/rewards-data.ts";
import { BlockedAccounts } from "../src/shell/profiles/blocked-accounts.tsx";
import { OwnerVideos } from "../src/media/owner-videos.tsx";
import { createProfileClient } from "../src/shell/profiles/client.ts";
import { createProfileController } from "../src/shell/profiles/controller.ts";
import { ProfileModeration } from "../src/shell/profiles/moderation.tsx";
import { createPirateNamesHttp } from "../src/shell/pirate-names.ts";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "../src/media/live-broadcast.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "2".repeat(64);
const unauthorized = () => Response.json({ error: "session_required" }, { status: 401 });

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  setSessionRecheck(null);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("LiveNotifications awaits session recheck on 401 without flashing Couldn't load notifications", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => unauthorized()));
  const host = document.body.appendChild(document.createElement("div"));
  let rechecks = 0;
  setSessionRecheck(async () => {
    rechecks++;
    // Simulate entry.tsx clearing session and unmounting LiveNotifications.
    dispose?.();
    dispose = undefined;
  });
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(rechecks).toBe(1));
  expect(host.textContent).not.toContain("Couldn’t load notifications");
  expect(host.textContent).not.toContain("Try again");
});

test("unread notifications poller triggers session recheck on 401", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => unauthorized()));
  const recheck = vi.fn(async () => {});
  setSessionRecheck(recheck);
  createRoot((stop) => {
    dispose = stop;
    createUnreadNotifications({
      communityId: () => communityId,
      authorId: () => authorId,
      open: () => false,
      covered: () => false,
    });
  });
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
});

test("member settings and operator pages trigger session recheck on 401 instead of dead-ending on Try again", async () => {
  const recheck = vi.fn(async () => {});
  setSessionRecheck(recheck);
  vi.stubGlobal("fetch", vi.fn(async () => unauthorized()));

  // ReturnRelease (Settings -> On hold)
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <ReturnRelease csrf="fixture-csrf" />, host);
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  dispose();

  // RewardWinnersCard (/operator/rewards)
  recheck.mockClear();
  dispose = render(() => <RewardWinnersCard round={1} />, host);
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  dispose();

  // RewardGroupPanel (/operator/rewards)
  recheck.mockClear();
  dispose = render(
    () => <RewardGroupPanel songs={[]} offers={[]} drawings={drawingsData("fixture-csrf")} onChange={() => {}} />,
    host,
  );
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  dispose();

  // BlockedAccounts (Settings -> Blocked accounts)
  recheck.mockClear();
  dispose = render(() => <BlockedAccounts authorityKey="fixture-key" />, host);
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  dispose();

  // OwnerVideos (Settings -> Your videos)
  recheck.mockClear();
  dispose = render(
    () => (
      <OwnerVideos
        authorityKey="fixture-key"
        accountId="account-1"
        csrf={() => "fixture-csrf"}
        onWithdrawn={() => {}}
      />
    ),
    host,
  );
  const expand = await vi.waitFor(() => {
    flush();
    const button = host.querySelector("button");
    expect(button).toBeTruthy();
    return button!;
  });
  expand.click();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  dispose();

  // PirateNames handle check
  recheck.mockClear();
  const names = createPirateNamesHttp({ fetch: async () => unauthorized(), csrf: () => "fixture-csrf" });
  await expect(names.mine()).rejects.toThrow();
  expect(recheck).toHaveBeenCalledTimes(1);
});

test("ProfileController save 401 invokes onUnauthorized", async () => {
  const owner = {
    schema: "pirate.community-profile-owner/1",
    communityId,
    accountId: "account-1",
    profile: {
      schema: "pirate.community-profile/1",
      communityId,
      authorId,
      revision: 1,
      displayName: "Member",
      bio: null,
      avatarRef: null,
      coverRef: null,
    },
    capabilities: { metadata: true, handles: false, publicMedia: false },
  };
  const onUnauthorized = vi.fn();
  const client = createProfileClient(communityId, (async (url, init) => {
    if (init?.method === "PUT") return unauthorized();
    if (String(url).includes("/mutations/"))
      return Response.json({ schema: "pirate.community-profile-receipt-read/1", receipt: null });
    return Response.json(owner);
  }) as typeof fetch);
  const controller = createProfileController({
    client,
    identity: () => ({ authorId, csrf: "fixture-csrf", scopeKey: "fixture" }),
    changed: () => {},
    onUnauthorized,
  });
  await controller.load();
  expect(controller.state.view.kind).toBe("ready");
  await controller.save({ displayName: "Updated", bio: null, avatarRef: null, coverRef: null });
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
  controller.dispose();
});

test("LiveBroadcastFlow setup 401 triggers session recheck and prompts Sign in instead of Try again", async () => {
  const recheck = vi.fn(async () => {});
  const signIn = vi.fn();
  setSessionRecheck(recheck);
  const unavailable = async (): Promise<never> => { throw new Error("unexpected"); };
  const ports: LiveBroadcastPorts = {
    active: async () => null,
    resume: unavailable,
    openPreview: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream,
    createSetup: async () => { throw new Error("session_required"); },
    goLive: unavailable,
    readBroadcast: unavailable,
    endBroadcast: unavailable,
    uploadFile: unavailable,
    startCapture: unavailable,
  };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveBroadcastFlow ports={ports} onClose={() => {}} onSignIn={signIn} />, host);
  const input = await vi.waitFor(() => {
    flush();
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Live title"]');
    expect(field).toBeTruthy();
    return field!;
  });
  input.value = "Session ended live";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Continue")!.click();
  const goLiveButton = await vi.waitFor(() => {
    flush();
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Go live");
    expect(btn && !btn.disabled).toBeTruthy();
    return btn!;
  });
  goLiveButton.click();
  await vi.waitFor(() => {
    flush();
    expect(recheck).toHaveBeenCalledTimes(1);
    expect([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Sign in")).toBeTruthy();
  });
  expect(host.textContent).not.toContain("Try again in a moment.");
});

test("public-page operator buttons (switchDanceForSong and ProfileModeration) trigger session recheck on 401", async () => {
  const recheck = vi.fn(async () => {});
  setSessionRecheck(recheck);
  vi.stubGlobal("fetch", vi.fn(async () => unauthorized()));
  await expect(switchDanceForSong("0x" + "1".repeat(64), true, "fixture-csrf")).rejects.toThrow();
  expect(recheck).toHaveBeenCalledTimes(1);

  recheck.mockClear();
  const controller = "0x" + "a".repeat(40);
  const avatarRef = `/api/public/authors/${authorId}/media/avatar/${"a".repeat(64)}.png`;
  const member = {
    schema: "pirate.community-profile/1" as const,
    communityId,
    authorId,
    revision: 1,
    displayName: "Member",
    bio: null,
    avatarRef,
    coverRef: null,
  };
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === "/.well-known/pirate-community.json") {
      return Response.json({
        schema: "pirate.community-config/4",
        communityId,
        app: { origin: location.origin },
        controller,
      });
    }
    if (url === `/api/public/authors/${authorId}`) return Response.json(member);
    if (url === `/api/profile/operator/block/${authorId}`) return unauthorized();
    if (url === "/api/profile/operator/remove-media") return unauthorized();
    throw new Error("unexpected " + url);
  };
  vi.stubGlobal("fetch", fetcher);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <ProfileModeration
        session={{ mossAddress: controller, csrf: "fixture-csrf" }}
        member={member}
        client={createProfileClient(communityId, fetcher)}
        refresh={() => {}}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));

  recheck.mockClear();
  const removeButton = await vi.waitFor(() => {
    flush();
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Remove avatar");
    expect(btn).toBeTruthy();
    return btn!;
  });
  removeButton.click();
  const confirmButton = await vi.waitFor(() => {
    flush();
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Confirm removal");
    expect(btn).toBeTruthy();
    return btn!;
  });
  confirmButton.click();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
});
