import { expect, test, type Page } from "@playwright/test";
import { holdFullAnswer } from "./capabilities-fixture.ts";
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
const danceLink = (page: Page) =>
  page.getByRole("link", { name: "Dance", exact: true });
const anySwitch = (page: Page) =>
  page.getByRole("button", { name: /turn(ing)? dance/i });

type Call = {
  postId: string;
  csrfToken: string | undefined;
  body: string | null;
  method: string;
};
/** The server's side of the switch: a saved choice shows in capabilities. */
function danceServer() {
  const off = new Set<string>(),
    calls: Call[] = [];
  return {
    off,
    calls,
    songs: () => ({ off: [...off], unsupported: [] as string[] }),
    accept(input: Call) {
      calls.push(input);
      const { enabled } = JSON.parse(input.body!) as { enabled: boolean };
      if (enabled) off.delete(input.postId);
      else off.add(input.postId);
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-switch/1",
          communityId,
          postId: input.postId,
          enabled,
        },
      };
    },
  };
}

test("every song offers Dance to visitors, and only the controller sees the switch", async ({
  page,
}) => {
  for (const authenticated of [false, true]) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await serveCommunity(page, authenticated, false, false, "strict-origin", {
      songs: true,
      membership: false,
      danceBootstrap: false,
      getDanceCapability: () => danceCapabilityV2,
    });
    await page.goto(songUrl);
    await page.reload();
    await expect(page.getByText("Fixture song")).toBeVisible();
    await expect(danceLink(page)).toBeVisible();
    await expect(anySwitch(page)).toHaveCount(0);
    const href = await danceLink(page).getAttribute("href");
    await page.getByRole("button", { name: "Rewards, 0 activities" }).click();
    const sheet = page.getByRole("dialog", { name: "Rewards" });
    await expect(sheet.getByRole("link", { name: "Dance", exact: true })).toHaveAttribute("href", href!);
    await expect(sheet.getByRole("button", { name: "Lottery terms" })).toHaveCount(0);
  }
});

test("a song that is off or has unusable audio offers no Dance", async ({
  page,
}) => {
  let songs = { off: [catalogPostId as string], unsupported: [] as string[] };
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => danceCapabilityV2,
    getDanceSongs: () => songs,
  });
  await page.goto(songUrl);
  await expect(
    page.getByRole("button", { name: "Turn Dance on" }),
  ).toBeVisible();
  await expect(danceLink(page)).toHaveCount(0);

  songs = { off: [], unsupported: [catalogPostId] };
  await page.reload();
  await expect(page.getByText("Dance can’t use this song’s audio.")).toBeVisible();
  await expect(anySwitch(page)).toHaveCount(0);
  await expect(danceLink(page)).toHaveCount(0);
});

test("the controller turns Dance off and on again by keyboard, once per press", async ({
  page,
}) => {
  const server = danceServer();
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => danceCapabilityV2,
    getDanceSongs: server.songs,
    onDanceSongSwitch: async (input) => {
      const answer = server.accept(input);
      if (server.calls.length === 1) await first;
      return answer;
    },
  });
  await page.goto(songUrl);
  await expect(danceLink(page)).toBeVisible();

  const turnOff = page.getByRole("button", { name: "Turn Dance off" });
  await turnOff.focus();
  await page.keyboard.press("Enter");
  const busy = page.getByRole("button", { name: "Turning Dance off…" });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute("aria-busy", "true");
  await page.keyboard.press("Enter");
  expect(server.calls).toEqual([
    {
      postId: catalogPostId,
      csrfToken: "fixture-csrf",
      body: '{"enabled":false}',
      method: "POST",
    },
  ]);
  release();
  await expect(page.getByRole("status")).toContainText(
    "Dance is off for this song.",
  );
  await expect(danceLink(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Turn Dance on" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Dance is on for this song.",
  );
  await expect(danceLink(page)).toBeVisible();
  expect(server.calls.map((call) => call.body)).toEqual([
    '{"enabled":false}',
    '{"enabled":true}',
  ]);
});

test("refusals keep the song as it was, and a lost session hides the switch", async ({
  page,
}) => {
  let answer = { status: 403, body: { error: "dance_song_selection_forbidden" } };
  let capabilitiesDown = false;
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => danceCapabilityV2,
    capabilitiesUnavailable: () => capabilitiesDown,
    onDanceSongSwitch: (input) => {
      if (answer.status !== 200) return answer;
      capabilitiesDown = true;
      return {
        status: 200,
        body: {
          version: "pirate.dance-song-switch/1",
          communityId,
          postId: input.postId,
          enabled: false,
        },
      };
    },
  });
  await page.goto(songUrl);
  const turnOff = page.getByRole("button", { name: "Turn Dance off" });
  for (const [next, message] of [
    [answer, "Only the community controller can change Dance for this song."],
    [
      { status: 500, body: { error: "internal_error" } },
      "Could not change Dance for this song.",
    ],
  ] as const) {
    answer = next;
    await turnOff.click();
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(turnOff).toBeEnabled();
    await expect(danceLink(page)).toBeVisible();
  }

  // Saved, but the new state could not be read back.
  answer = { status: 200, body: { error: "" } };
  await turnOff.click();
  await expect(page.getByRole("alert")).toContainText(
    "The change was saved. Reload to see it.",
  );

  capabilitiesDown = false;
  answer = { status: 401, body: { error: "session_required" } };
  await anySwitch(page).click();
  await expect(anySwitch(page)).toHaveCount(0);
});

test("the switch fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => danceCapabilityV2,
  });
  await page.goto(songUrl);
  const box = await page
    .getByRole("button", { name: "Turn Dance off" })
    .boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
  ).toBe(false);
});

test("a second song waits while the first is saved, without showing its progress", async ({
  page,
}) => {
  const server = danceServer();
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    initialOwnerSong: true,
    membership: false,
    danceBootstrap: true,
    getDanceCapability: () => danceCapabilityV2,
    getDanceSongs: server.songs,
    onDanceSongSwitch: async (input) => {
      const answer = server.accept(input);
      if (input.postId === catalogPostId) await first;
      return answer;
    },
  });
  await page.goto(songUrl);
  await page.getByRole("button", { name: "Turn Dance off" }).click();
  await expect(
    page.getByRole("button", { name: "Turning Dance off…" }),
  ).toBeDisabled();

  await page.goto(secondSongUrl);
  await expect(
    page.getByRole("heading", { name: "Earlier owner song", level: 1 }),
  ).toBeVisible();
  const second = page.getByRole("button", { name: "Turn Dance off" });
  await expect(second).toBeDisabled();
  await expect(second).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByRole("status")).toContainText(/another song/i);

  release();
  await expect(second).toBeEnabled();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(danceLink(page)).toBeVisible();
  await second.click();
  await expect(page.getByRole("status")).toContainText(
    "Dance is off for this song.",
  );
  expect(server.calls.map((call) => call.postId)).toEqual([
    catalogPostId,
    secondPostId,
  ]);
});

// The Dance page opens on the quick answer. The full one must not mount it
// again: a recording in progress lives in that page.
for (const late of ["equal", "another size limit", "failed"] as const)
  test(`an open Dance page stays when the full answer comes late: ${late}`, async ({ page }) => {
    await serveCommunity(page, true, false, true, "strict-origin", {
      songs: true,
      membership: false,
      danceBootstrap: true,
      getDanceCapability: () => danceCapabilityV2,
    });
    // Only whether the page stays is under test here, not what it reads.
    const reads: string[] = [];
    await page.route(`${origin}/api/dance/**`, (route) => {
      reads.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 503, json: { error: "fixture_outage" } });
    });
    const release = await holdFullAnswer(page, origin, () =>
      late === "failed"
        ? { status: 503, json: { error: "peer_unavailable" } }
        : { json: {
            schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false,
            upload: true, publication: true, rewards: false, study: false, membership: false,
            policyVersion: "fixture",
            dance: late === "equal" ? danceCapabilityV2
              : { ...danceCapabilityV2, media: { ...danceCapabilityV2.media, maximumBytes: 40 * 1024 * 1024 } },
          } });
    await page.goto(`${origin}/dance/${communityId}/posts/${catalogPostId}`);
    const dance = page.locator("[data-dance-normal-entry]");
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    await expect(dance.getByRole("alert")).toBeVisible();
    await dance.getByRole("main").evaluate((node) => { node.setAttribute("data-first-mount", ""); });
    const before = reads.length;

    await release();
    await page.waitForTimeout(1000);
    await expect(dance.locator("[data-first-mount]")).toHaveCount(1);
    expect(reads).toHaveLength(before);
  });
