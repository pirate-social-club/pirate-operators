import { expect, test } from "@playwright/test";
import {
  catalogPostId,
  communityId,
  origin,
  serveCommunity,
} from "./community-fixture.ts";

const danceCapabilityV2 = {
  version: "pirate.dance-capability/2",
  communityId,
  captureProfile: "private-v2",
  media: {
    version: "pirate.community-media/1",
    purpose: "private-review",
    policyVersion: "pirate.dance-private/1",
    maximumBytes: 50 * 1024 * 1024,
  },
};

const songUrl = `${origin}/#song-${catalogPostId}`;
const secondPostId = "0x" + "7".repeat(64);
const secondSongUrl = `${origin}/#song-${secondPostId}`;

test("hides Dance bootstrap action for signed-out visitors, non-controllers, and disabled Dance policy", async ({
  page,
}) => {
  // Signed-out visitor
  await serveCommunity(page, false, false, false, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: false,
  });
  await page.goto(songUrl);
  await expect(page.getByText("Fixture song")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /enable dance/i }),
  ).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Dance", exact: true })).toHaveCount(0);

  // Non-controller member (or controller when Dance is disabled by policy):
  // session.danceBootstrap is false and capabilities.dance is absent.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: false,
  });
  await page.reload();
  await expect(page.getByText("Fixture song")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /enable dance/i }),
  ).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Dance", exact: true })).toHaveCount(0);
});

test("controller enables Dance on published song via keyboard, guards pending/duplicate calls, and refreshes capabilities", async ({
  page,
}) => {
  let danceReady = false;
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const calls: Array<{
    postId: string;
    csrfToken: string | undefined;
    body: string | null;
    method: string;
  }> = [];

  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => (danceReady ? danceCapabilityV2 : undefined),
    onDanceSongBootstrap: async (input) => {
      calls.push(input);
      if (calls.length === 1) await firstInFlight;
      danceReady = true;
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-selection/1",
          communityId,
          accountId: "fixture-controller-account",
          postId: input.postId,
          songKey: "0x" + "9".repeat(64),
          contextRevision: 2,
          selectionRevision: 1,
          selected: {},
        },
      };
    },
  });

  await page.goto(songUrl);
  await expect(page.getByText("Fixture song")).toBeVisible();
  const enableButton = page.getByRole("button", { name: "Enable Dance" });
  await expect(enableButton).toBeVisible();
  await expect(page.getByRole("link", { name: "Dance", exact: true })).toHaveCount(0);

  // Activate via keyboard Enter and verify pending state blocks duplicate requests.
  await enableButton.focus();
  await expect(enableButton).toBeFocused();
  await page.keyboard.press("Enter");

  const busyButton = page.getByRole("button", { name: "Enabling Dance…" });
  await expect(busyButton).toBeVisible();
  await expect(busyButton).toBeDisabled();
  await expect(busyButton).toHaveAttribute("aria-busy", "true");

  // Rapid duplicate click/Enter while pending must not issue a second POST.
  await page.keyboard.press("Enter");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    postId: catalogPostId,
    csrfToken: "fixture-csrf",
    body: "{}",
    method: "POST",
  });

  releaseFirst();

  // Capabilities refresh brings in the Dance activity link and confirmation status.
  await expect(
    page.getByRole("link", { name: "Dance", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    "Dance is enabled for this song.",
  );

  // Repeat click after completion is idempotent and leaves UI clean.
  await enableButton.click();
  await expect
    .poll(() => calls.length)
    .toBe(2);
  await expect(
    page.getByRole("link", { name: "Dance", exact: true }),
  ).toHaveCount(1);
  await expect(page.getByRole("status")).toContainText(
    "Dance is enabled for this song.",
  );
});

test("handles 403 permission denial, 409 conflict, 500 server error, capability refresh failure, and 401 session loss", async ({
  page,
}) => {
  let mode: "forbidden" | "conflict" | "server-error" | "cap-fail" | "unauth" =
    "forbidden";
  let capsUnavailable = false;

  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    capabilitiesUnavailable: () => capsUnavailable,
    onDanceSongBootstrap: async (input) => {
      if (mode === "forbidden")
        return {
          status: 403,
          body: { error: "dance_song_selection_forbidden" },
        };
      if (mode === "conflict")
        return {
          status: 409,
          body: { error: "dance_selection_binding_changed" },
        };
      if (mode === "server-error")
        return { status: 500, body: { error: "internal_error" } };
      if (mode === "unauth")
        return { status: 401, body: { error: "session_required" } };
      capsUnavailable = true;
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-selection/1",
          communityId,
          accountId: "fixture-controller-account",
          postId: input.postId,
          songKey: "0x" + "9".repeat(64),
          contextRevision: 2,
          selectionRevision: 1,
          selected: {},
        },
      };
    },
  });

  await page.goto(songUrl);
  const enableButton = page.getByRole("button", { name: "Enable Dance" });
  await expect(enableButton).toBeVisible();

  // 403 permission error
  await enableButton.click();
  await expect(page.getByRole("alert")).toContainText(
    "Only the community controller can enable Dance for this song.",
  );
  await expect(enableButton).toBeEnabled();
  await expect(page.getByRole("link", { name: "Dance", exact: true })).toHaveCount(0);

  // 409 conflict error
  mode = "conflict";
  await enableButton.click();
  await expect(page.getByRole("alert")).toContainText(
    "Dance selection changed for this song.",
  );
  await expect(enableButton).toBeEnabled();

  // 500 retryable error
  mode = "server-error";
  await enableButton.click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not enable Dance for this song.",
  );
  await expect(enableButton).toBeEnabled();

  // 200 succeeded but /api/capabilities refresh failed closed
  mode = "cap-fail";
  await enableButton.click();
  await expect(page.getByRole("alert")).toContainText(
    "capabilities could not be refreshed",
  );
  await expect(page.getByRole("link", { name: "Dance", exact: true })).toHaveCount(0);

  // 401 session loss clears session and hides controller action
  capsUnavailable = false;
  mode = "unauth";
  await enableButton.click();
  await expect(
    page.getByRole("button", { name: /enable dance/i }),
  ).toHaveCount(0);
});

test("mobile viewport keeps Dance bootstrap button usable with adequate touch target and no overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let danceReady = false;
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => (danceReady ? danceCapabilityV2 : undefined),
    onDanceSongBootstrap: async (input) => {
      danceReady = true;
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-selection/1",
          communityId,
          accountId: "fixture-controller-account",
          postId: input.postId,
          songKey: "0x" + "9".repeat(64),
          contextRevision: 2,
          selectionRevision: 1,
          selected: {},
        },
      };
    },
  });

  await page.goto(songUrl);
  const enableButton = page.getByRole("button", { name: "Enable Dance" });
  await expect(enableButton).toBeVisible();
  const box = await enableButton.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);

  await enableButton.click();
  await expect(
    page.getByRole("link", { name: "Dance", exact: true }),
  ).toBeVisible();
});

test("blocks silent ignored clicks on a second song while another song is enabling without showing false progress", async ({
  page,
}) => {
  let danceReady = false;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondInFlight = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const calls: Array<{
    postId: string;
    csrfToken: string | undefined;
    body: string | null;
    method: string;
  }> = [];

  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    initialOwnerSong: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => (danceReady ? danceCapabilityV2 : undefined),
    onDanceSongBootstrap: async (input) => {
      calls.push(input);
      if (input.postId === catalogPostId) await firstInFlight;
      if (input.postId === secondPostId) await secondInFlight;
      danceReady = true;
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-selection/1",
          communityId,
          accountId: "fixture-controller-account",
          postId: input.postId,
          songKey: "0x" + "9".repeat(64),
          contextRevision: 2,
          selectionRevision: 1,
          selected: {},
        },
      };
    },
  });

  await page.goto(songUrl);
  await expect(
    page.getByRole("heading", { name: "Published fixture song", level: 1 }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Enable Dance" }).click();

  const firstBusy = page.getByRole("button", { name: "Enabling Dance…" });
  await expect(firstBusy).toBeVisible();
  await expect(firstBusy).toBeDisabled();
  await expect(firstBusy).toHaveAttribute("aria-busy", "true");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.postId).toBe(catalogPostId);

  // Rapidly navigate to a second song while the first POST is still in flight.
  await page.goto(secondSongUrl);
  await expect(
    page.getByRole("heading", { name: "Earlier owner song", level: 1 }),
  ).toBeVisible();

  // Second song button must be disabled to prevent silent ignored clicks,
  // while keeping its idle label and no aria-busy so it never shows false progress.
  const secondButton = page.getByRole("button", { name: "Enable Dance" });
  await expect(secondButton).toBeVisible();
  await expect(secondButton).toBeDisabled();
  await expect(secondButton).not.toHaveAttribute("aria-busy", "true");
  await expect(
    page.getByRole("button", { name: "Enabling Dance…" }),
  ).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText(/another song/i);
  expect(calls).toHaveLength(1);

  // Navigating back to the first song while still in flight preserves its true progress state.
  await page.goto(songUrl);
  await expect(
    page.getByRole("heading", { name: "Published fixture song", level: 1 }),
  ).toBeVisible();
  await expect(firstBusy).toBeVisible();
  await expect(firstBusy).toBeDisabled();
  await expect(firstBusy).toHaveAttribute("aria-busy", "true");
  await expect(page.getByRole("status")).toHaveCount(0);

  // Return to the second song and finish the first request.
  await page.goto(secondSongUrl);
  await expect(
    page.getByRole("heading", { name: "Earlier owner song", level: 1 }),
  ).toBeVisible();
  await expect(secondButton).toBeDisabled();

  releaseFirst();

  // Once the first request finishes, the second song unlocks without claiming it was enabled.
  await expect(secondButton).toBeEnabled();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Dance", exact: true }),
  ).toBeVisible();

  // Controller can now enable Dance for the second song directly.
  await secondButton.click();
  const secondBusy = page.getByRole("button", { name: "Enabling Dance…" });
  await expect(secondBusy).toBeVisible();
  await expect(secondBusy).toBeDisabled();
  await expect(secondBusy).toHaveAttribute("aria-busy", "true");
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({
    postId: secondPostId,
    csrfToken: "fixture-csrf",
    body: "{}",
    method: "POST",
  });

  releaseSecond();
  await expect(secondButton).toBeEnabled();
  await expect(page.getByRole("status")).toContainText(
    "Dance is enabled for this song.",
  );
});
