// The live application's account handling for Study: another tab signing in as
// another account, signing out and back in, and a temporary session-check
// failure. Stale lesson state must clear; the current lesson must not be lost.
import { expect, test, type Page } from "@playwright/test";
import {
  accounts,
  serveAccounts,
  studyOverlay,
  studyHeading,
  exitStudy,
  openSettings,
  home,
  startStudy,
  expectAccount,
  signInCurrent as signIn,
} from "./account-fixture.ts";

test.use({
  permissions: ["microphone"],
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
    ],
  },
});
const heading = studyHeading;
const lessonParam = (page: Page) =>
  new URL(page.url()).searchParams.get("lesson");
const changed =
  "This changed. Reload to continue.";

test("another tab signing in as another account clears the open lesson; reload shows only that account's own lesson", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  await page.goto(state.lessonUrl(state.firstLesson.lessonId));
  await expect(heading(page)).toHaveText("Stay with me");
  // The cookie now belongs to the second account. This page still shows the
  // first account's lesson until it next talks to the server.
  state.signedInAs("second");
  await page.getByRole("button", { name: "Record", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(1100); // Intentional real capture duration.
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText(changed)).toBeVisible();
  await expect(
    studyOverlay(page).getByRole("button", { name: "Record", exact: true }),
  ).toHaveCount(0);
  await expect(
    studyOverlay(page).getByRole("heading", {
      name: "Stay with me",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    studyOverlay(page).getByRole("heading", {
      name: "Sign in to study",
      exact: true,
    }),
  ).toBeVisible();
  expect(state.counts.refusedAccount).toBeGreaterThan(0);
  // Nothing happened to the first account's lesson.
  expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
  expect(state.counts.abandons).toBe(0);
  // Reloading the same link under the second account opens its own lesson.
  await page.reload();
  await expect(heading(page)).toHaveText("Hold me close");
  const own = state.lessonsOf("second");
  expect(own).toHaveLength(1);
  expect(own[0].lessonId).not.toBe(state.firstLesson.lessonId);
  await expect.poll(() => lessonParam(page)).toBe(own[0].lessonId);
  expect(state.counts.foreign).toBe(1);
  expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
  await expectAccount(page, accounts.second, state.privateIds.second);
});

// Edit took the place of the Settings link. Ways to fail: no way to Settings is
// left, the menu is missing at one width, Settings opens the editor unasked, or
// signing out is not there.
for (const [device, size] of [
  ["phone", { width: 390, height: 844 }],
  ["computer", { width: 1280, height: 800 }],
] as const) test("a member reaches Settings beside Edit from the own profile on a " + device, async ({ page }) => {
  await page.setViewportSize(size);
  const state = await serveAccounts(page);
  state.signedInAs("first");
  await page.goto(new URL(state.url).origin + "/#/account");
  await expect(page.getByRole("link", { name: "Edit", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "More profile options", exact: true }).click();
  await page
    .getByRole(device === "phone" ? "button" : "menuitem", { name: "Settings", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit profile", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
});

test("signing out and back in resumes the same lesson; signing in as another account never shows it or its download", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  await page.goto(state.url);
  await expect(heading(page)).toHaveText("Stay with me");
  await expect.poll(() => lessonParam(page)).toBe(state.firstLesson.lessonId);
  await exitStudy(page);
  // Leaving Study drops its lesson link; sign-out is only reachable after that.
  expect(lessonParam(page)).toBeNull();
  await openSettings(page);
  await expect(
    page.getByRole("button", { name: "Download private history", exact: true }),
  ).toBeVisible();
  await expectAccount(page, accounts.first, state.privateIds.first);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Download private history", exact: true }),
  ).toHaveCount(0);
  // Same account again: the lesson in progress is resumed, not replaced.
  state.walletIs("first");
  await signIn(page);
  await startStudy(page);
  await expect(heading(page)).toHaveText("Stay with me");
  await expect.poll(() => lessonParam(page)).toBe(state.firstLesson.lessonId);
  expect(state.counts.starts).toBe(0);
  expect(state.counts.abandons).toBe(0);
  // Another account: no stale download, and Study opens its own lesson.
  await exitStudy(page);
  await openSettings(page);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  state.walletIs("second");
  await signIn(page);
  await expectAccount(page, accounts.second, state.privateIds.second);
  // No download is offered for the previous account, and with nothing else
  // to offer the settings menu is not shown.
  await expect(
    page.getByRole("button", { name: "Download private history", exact: true }),
  ).toHaveCount(0);
  await startStudy(page);
  await expect(heading(page)).toHaveText("Hold me close");
  const own = state.lessonsOf("second");
  expect(own).toHaveLength(1);
  await expect.poll(() => lessonParam(page)).toBe(own[0].lessonId);
  expect(state.counts.foreign).toBe(0);
  expect(state.counts.refusedAccount).toBe(0);
  expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
});

// On a shared browser the wallet still remembers the person before. Ways to
// fail: after Sign out the next person enters that account unasked, also when
// the reply to Sign out was lost; or a session that merely ended asks as well.
test("only signing out makes the next sign-in ask about the wallet's account", async ({ page }) => {
  const state = await serveAccounts(page);
  await page.goto(new URL(state.url).origin + "/#/");
  await signIn(page);
  state.walletStaysConnected();

  // The session ended by itself: the same person signs in with no question,
  // which would hold the sign-in up.
  state.signedInAs(null);
  await page.reload();
  await signIn(page);

  const signOut = async () => {
    await openSettings(page);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
  };
  const sheet = page.getByRole("dialog", { name: "Sign in" });
  const isAsked = async () => {
    await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
    await expect(sheet.getByText("0xa1a1…a1a1", { exact: true })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Use another account", exact: true })).toBeVisible();
    expect(await page.evaluate(async () => (await fetch("/api/session")).status)).toBe(401);
  };
  await signOut();
  await isAsked();
  await sheet.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();

  state.loseLogoutReply();
  await signOut();
  await expect(page.getByText("That didn’t work. Try again.")).toBeVisible();
  await page.reload();
  await isAsked();
});

// A second tab can ask who is signed in just before Sign out and hear it after.
// Way to fail: that late answer puts the address back, and nobody is asked.
test("a session read answered after signing out does not bring the account back", async ({ page }) => {
  const state = await serveAccounts(page);
  const kept = (tab: Page) => tab.evaluate(() => localStorage.getItem("last-sign-in"));
  await page.goto(new URL(state.url).origin + "/#/");
  await signIn(page);
  expect(await kept(page)).toBe(accounts.first);
  state.walletStaysConnected();
  await openSettings(page);

  const tab = await state.secondTab();
  const read = state.holdSessionReply();
  // Asked only once the page has taken the session in.
  const takenIn = tab.waitForRequest((request) => new URL(request.url()).pathname === "/api/profile/owner");
  await tab.goto(new URL(state.url).origin + "/#/account");
  await read.begun;
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect.poll(() => kept(page)).not.toBe(accounts.first);
  read.release();
  await takenIn;

  expect(await kept(tab)).not.toBe(accounts.first);
  await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByText("0xa1a1…a1a1", { exact: true })).toBeVisible();
});

test("a temporary sign-out response keeps the current lesson and its link", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const link = state.lessonUrl(state.firstLesson.lessonId);
  await page.goto(link);
  await expect(heading(page)).toHaveText("Stay with me");
  let reads = 0;
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/study/") || path === "/api/profile/owner") reads++;
  });
  // A confirmed 401 on reload shows sign-in, but the
  // lesson link survives and nothing is abandoned or restarted.
  state.signedInAs(null);
  await page.reload();
  await expect(
    studyOverlay(page).getByRole("button", {
      name: "Sign in to study",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    studyOverlay(page).getByRole("button", { name: "Record", exact: true }),
  ).toHaveCount(0);
  expect(page.url()).toBe(link);
  expect(reads).toBe(0);
  // Recovering in place by signing in resumes the same lesson.
  state.walletIs("first");
  await signIn(page);
  await expect(heading(page)).toHaveText("Stay with me");
  expect(lessonParam(page)).toBe(state.firstLesson.lessonId);
  const before = reads;
  // A later 401 followed by a plain reload also resumes it.
  state.signedInAs(null);
  await page.reload();
  await expect(
    studyOverlay(page).getByRole("button", {
      name: "Sign in to study",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    studyOverlay(page).getByRole("button", { name: "Record", exact: true }),
  ).toHaveCount(0);
  expect(reads).toBe(before);
  await expect(page).toHaveURL(link);
  state.signedInAs("first");
  await page.reload();
  await expect(heading(page)).toHaveText("Stay with me");
  expect(lessonParam(page)).toBe(state.firstLesson.lessonId);
  expect(state.counts.starts).toBe(0);
  expect(state.counts.abandons).toBe(0);
  expect(state.counts.foreign).toBe(0);
  expect(state.lessonsOf("second")).toHaveLength(0);
});

test("an unavailable session holds a linked lesson until Retry or reload confirms the account", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const link = state.lessonUrl(state.firstLesson.lessonId);
  await page.goto(link);
  await expect(heading(page)).toHaveText("Stay with me");

  let privateReads = 0, signIns = 0;
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/study/") || path === "/api/profile/owner") privateReads++;
    if (path.startsWith("/api/auth/")) signIns++;
  });
  for (const action of ["retry", "reload"] as const) {
    const previousReads = privateReads;
    state.failSessionChecks(1);
    await page.reload();
    const retry = page.getByRole("button", { name: /^try again$/i });
    await expect(retry).toBeVisible();
    await expect(page.getByRole("heading", { name: "Couldn’t load this song" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in to study" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Record", exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(link);
    expect(privateReads).toBe(previousReads);
    if (action === "retry") await retry.click();
    else await page.reload();
    await expect(heading(page)).toHaveText("Stay with me");
    await expect(page).toHaveURL(link);
    expect(privateReads).toBeGreaterThan(previousReads);
    expect(signIns).toBe(0);
    expect(state.counts.starts).toBe(0);
    expect(state.counts.abandons).toBe(0);
    expect(state.counts.foreign).toBe(0);
    expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
    expect(state.lessonsOf("second")).toHaveLength(0);
  }
});

test("a link to an ended lesson opens a new lesson instead", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  state.expireFirstLesson();
  state.signedInAs("first");
  await page.goto(state.lessonUrl(state.firstLesson.lessonId));
  await expect(heading(page)).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Expired Study session", exact: true }),
  ).toHaveCount(0);
  expect(state.counts.starts).toBe(1);
  expect(state.counts.abandons).toBe(0);
  expect(
    state.lessonsOf("first").some((lesson) => lesson.status === "expired"),
  ).toBe(true);
});

test("saved history after exit refuses a late response from the prior private account without new lesson work", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  await page.goto(state.lessonUrl(state.firstLesson.lessonId));
  await expect(heading(page)).toHaveText("Stay with me");
  await exitStudy(page);
  await openSettings(page);
  await expectAccount(page, accounts.first, state.privateIds.first);
  state.holdHistory();
  let downloads = 0;
  page.on("download", () => {
    downloads++;
  });
  const response = page.waitForResponse((value) =>
    value.url().endsWith("/history"),
  );
  await page
    .getByRole("button", { name: "Download private history", exact: true })
    .click();
  await expect.poll(state.historyRequests).toBe(1);
  state.signedInAs("second");
  state.releaseHistory();
  await (await response).finished();
  await expect(page.getByRole("alert")).toHaveText(
    "That didn’t work. Try again.",
  );
  expect(downloads).toBe(0);
  await expect(
    page.getByRole("button", { name: "Download private history", exact: true }),
  ).toHaveCount(0);
  expect(state.counts.starts).toBe(0);
  expect(state.counts.abandons).toBe(0);
  expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true }),
  ).toBeVisible();
  await expectAccount(page, accounts.second, state.privateIds.second);
  await expect(
    page.getByRole("button", { name: "Download private history", exact: true }),
  ).toHaveCount(0);
  expect(state.counts.starts).toBe(0);
});

// Two tabs sharing one browser notice sign-in and sign-out via the storage event
// of `last-sign-in` and read /api/session once, with no polling or extra reads
// in a single tab.
test("sign-in and sign-out in one tab update another open tab via one session read, with no extra single-tab reads", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  const originUrl = new URL(state.url).origin;
  let pageSessionReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/session") pageSessionReads++;
  });

  await page.goto(originUrl + "/#/");
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  expect(pageSessionReads).toBe(1);
  // Ordinary single tab: signing in adds only its own sign-in check, no storage loop or polling.
  await signIn(page);
  const afterSingleSignIn = pageSessionReads;
  await page.waitForTimeout(350);
  expect(pageSessionReads).toBe(afterSingleSignIn);

  const tab = await state.secondTab();
  let tabSessionReads = 0;
  tab.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/session") tabSessionReads++;
  });
  await tab.goto(originUrl + "/#/account");
  await expect(
    tab.getByText("Fixture first account", { exact: true }).first(),
  ).toBeVisible();
  expect(tabSessionReads).toBe(1);

  // Sign out in tab 1: tab 2 notices forgetSignIn()'s storage event and reads /api/session once.
  await openSettings(page);
  tabSessionReads = 0;
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  await expect(
    tab.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  await expect(
    tab.getByText("Fixture first account", { exact: true }),
  ).toHaveCount(0);
  await tab.waitForTimeout(250);
  expect(tabSessionReads).toBe(1);

  // Sign in as the second account in tab 1: tab 2 notices rememberSignIn() and reads /api/session once.
  tabSessionReads = 0;
  state.walletIs("second");
  await signIn(page);
  await expect(
    tab.getByText("Fixture second account", { exact: true }).first(),
  ).toBeVisible();
  await tab.waitForTimeout(250);
  expect(tabSessionReads).toBe(1);
});

// A write refused with 403 csrf_required reads /api/session once; same-account
// resends once without losing typed edits; otherwise the page shows real state
// and a plain sentence (never "Couldn't load the community."), keeping edits.
test("two tabs recover 403 csrf_required once for the same account without losing typed edits and refuse another account plainly", async ({
  page,
}) => {
  const state = await serveAccounts(page);
  const originUrl = new URL(state.url).origin;
  state.signedInAs("first");
  await page.goto(originUrl + "/#/");
  await openSettings(page);

  const nameField = page.locator("#profile-display-name");
  const bioField = page.locator("#profile-bio");
  await expect(nameField).toBeVisible();

  let pageSessionReads = 0;
  let profilePutTokens: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/session") pageSessionReads++;
    if (path === "/api/profile/owner" && request.method() === "PUT") {
      profilePutTokens.push(request.headers()["x-csrf-token"] ?? "");
    }
  });

  // 1. Stale CSRF while still the same account: reads /api/session once, retries PUT once, saves typed text.
  await nameField.fill("Kept across refresh");
  await bioField.fill("Typed before token rotated");
  state.rotateCsrf();
  pageSessionReads = 0;
  profilePutTokens = [];
  await page.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(page.getByText("Profile saved.", { exact: true })).toBeVisible();
  expect(pageSessionReads).toBe(1);
  expect(profilePutTokens).toHaveLength(2);
  expect(profilePutTokens[0]).not.toBe(profilePutTokens[1]);
  expect(state.profileOf("first").displayName).toBe("Kept across refresh");
  expect(state.profileOf("first").bio).toBe("Typed before token rotated");
  await expect(page.getByText("Couldn’t load the community.")).toHaveCount(0);

  // 2. Same account signing in again from a second tab updates CSRF in tab 1 without wiping typed edits.
  await nameField.fill("Typed during second tab sign-in");
  await bioField.fill("Unsaved bio kept intact");
  state.signedInAs(null);
  const tab = await state.secondTab();
  await tab.goto(originUrl + "/#/");
  await expect(
    tab.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  pageSessionReads = 0;
  const synced = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/session",
  );
  state.walletIs("first");
  await signIn(tab);
  expect((await synced).status()).toBe(200);
  expect(pageSessionReads).toBe(1);
  await expect(nameField).toHaveValue("Typed during second tab sign-in");
  await expect(bioField).toHaveValue("Unsaved bio kept intact");

  // 3. Stale CSRF when /api/session is unavailable: no retry, typed edits stay, plain sentence shown.
  await nameField.fill("Unsaved during outage");
  await bioField.fill("Bio preserved on refusal");
  state.rotateCsrf();
  state.failSessionChecks(1);
  pageSessionReads = 0;
  profilePutTokens = [];
  await page.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(changed);
  expect(pageSessionReads).toBe(1);
  expect(profilePutTokens).toHaveLength(1);
  await expect(nameField).toHaveValue("Unsaved during outage");
  await expect(bioField).toHaveValue("Bio preserved on refusal");
  await expect(page.getByText("Couldn’t load the community.")).toHaveCount(0);

  // 4. Stale CSRF when another account now holds the session: never retries onto the other account,
  //    updates to show the real signed-in account and a plain sentence.
  state.signedInAs("second");
  pageSessionReads = 0;
  profilePutTokens = [];
  await page.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(
    page.getByText("Another account is signed in.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Fixture second account", { exact: true }).first(),
  ).toBeVisible();
  expect(pageSessionReads).toBe(1);
  expect(profilePutTokens).toHaveLength(1);
  expect(state.profileOf("second").displayName).toBe("Fixture second account");
  expect(state.profileOf("second").bio).toBeNull();
  await expect(page.getByText("Couldn’t load the community.")).toHaveCount(0);
});
