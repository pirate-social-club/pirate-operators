// The Wallet in a community that has not turned rewards on. Ways it can fail a
// member, all against the actual built app:
// 1. There is no way to it: its tab or row is missing.
// 2. It is a dead end: an error, another person's wallet, or a number that
//    nothing has read.
// 3. Signed out on a phone, nothing there signs in; signed in, it asks anyway.
// 4. It asks the community for rewards that it does not have.
// 5. A read fails, and the page asks for a sign-in that it has no button for.
import { expect, test } from "@playwright/test";
import { origin, serveCommunity } from "./community-fixture.ts";
import { noHorizontalOverflow } from "./community-controls.ts";

const address = "0x" + "2".repeat(40);

for (const [width, height] of [[390, 844], [1280, 900]] as const)
  test(`a member reaches their wallet without rewards (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    await page.goto(origin);
    const tab =
      width < 768
        ? page.getByRole("navigation", { name: "Primary navigation" }).getByRole("button", { name: "Wallet", exact: true })
        : page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Wallet", exact: true });
    await tab.click();
    await expect(page).toHaveURL(origin + "/wallet");
    await expect(page.getByRole("heading", { level: 1, name: "Wallet", exact: true })).toBeVisible();
    await expect(tab).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("—", { exact: true })).toBeVisible();
    await expect(page.getByText(/\$0|Rewards|Claim|unavailable/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    await noHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`wallet-${width}.png`) });

    await page.getByRole("button", { name: "Receive", exact: true }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText(address, { exact: true })).toBeAttached();
    await expect(sheet.getByRole("img", { name: "Receive address QR code" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`wallet-receive-${width}.png`) });
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);

    // The settings row leads here too.
    await page.goto(origin + "/#/settings");
    await page.getByRole("button", { name: "Wallet", exact: true }).last().click();
    await expect(page).toHaveURL(origin + "/wallet");
    await expect(page.locator("[data-member-wallet]")).toBeVisible();
    expect(state.events.filter(({ path }) => path.startsWith("/api/rewards"))).toEqual([]);
  });

test("a visitor can sign in from the wallet, and a member is never asked to", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveCommunity(page, false, false, false, "strict-origin", { songs: true });
  await page.goto(origin + "/wallet");
  await expect(page.getByText("Sign in to see your wallet", { exact: true })).toBeVisible();
  const signIn = page.getByRole("main").getByRole("button", { name: "Sign in", exact: true });
  await expect(signIn).toBeEnabled();
  await expect(page.getByRole("button", { name: "Receive" })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("wallet-signed-out.png") });

  // Held while it is unknown who this is: no flash of either answer.
  const member = await context.newPage();
  await member.setViewportSize({ width: 390, height: 844 });
  await serveCommunity(member, true, false, false, "strict-origin", { songs: true });
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await member.route(origin + "/api/session", async (route) => {
    await held;
    await route.fallback();
  });
  await member.goto(origin + "/wallet");
  await expect(member.getByRole("status").filter({ hasText: "Loading" })).toBeVisible();
  await expect(member.getByText("Sign in to see your wallet")).toHaveCount(0);
  answer();
  await expect(member.locator("[data-member-wallet]")).toBeVisible();
});

// 6. Someone else signed in in another tab, and this one still hands out the
//    first account's address. Or it does so because the check was not answered in
//    time, or drops a member whose session merely could not be read.
for (const how of ["coming back to the tab", "pressing Receive"] as const)
  test(`another account's address is shown after ${how}`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    await page.goto(origin + "/wallet");
    const receive = page.getByRole("button", { name: "Receive", exact: true });
    await expect(receive).toBeEnabled();
    const known = await page.evaluate(async () => (await fetch("/api/session")).json());
    const other = "0x" + "4".repeat(40);
    const dialog = page.getByRole("dialog");
    let reads = 0, answer: "none" | "other" = "none";
    await page.route(origin + "/api/session", (route) => {
      reads++;
      return answer === "none" ? route.abort()
        : route.fulfill({ json: { ...known, authorId: "someone-else", mossAddress: other, csrf: "other-csrf" } });
    });
    // A read that fails changes nothing.
    await receive.click();
    await expect(dialog.getByText(address, { exact: true })).toBeAttached();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(reads).toBeGreaterThan(0);
    answer = "other";
    if (how === "coming back to the tab") {
      const before = reads;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => reads).toBeGreaterThan(before);
    } else {
      await receive.click();
      await page.waitForTimeout(300);
      await expect(page.getByText(address)).toHaveCount(0);
      await expect(dialog).toHaveCount(0);
    }
    await receive.click();
    await expect(dialog.getByText(other, { exact: true })).toBeAttached();
    await expect(page.getByText(address)).toHaveCount(0);
  });

// 7. Coming back to the tab starts a second read while Receive waits for the
//    first. The first answer is dropped, and Receive opens on the old address.
test("Receive waits for the newest answer about who is signed in", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  await page.goto(origin + "/wallet");
  const receive = page.getByRole("button", { name: "Receive", exact: true });
  await expect(receive).toBeEnabled();
  const known = await page.evaluate(async () => (await fetch("/api/session")).json());
  const other = "0x" + "4".repeat(40);
  const answers: (() => Promise<void>)[] = [];
  await page.route(origin + "/api/session", (route) => {
    answers.push(() => route.fulfill({
      json: { ...known, authorId: "someone-else", mossAddress: other, csrf: "other-csrf" },
    }));
  });
  await receive.click();
  await expect.poll(() => answers.length).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => answers.length).toBe(2);
  const dialog = page.getByRole("dialog");
  await answers[0]!();
  await page.waitForTimeout(300);
  await expect(dialog).toHaveCount(0);
  await answers[1]!();
  await expect(page.getByText(address)).toHaveCount(0);
  await receive.click();
  await expect.poll(() => answers.length).toBe(3);
  await answers[2]!();
  await expect(dialog.getByText(other, { exact: true })).toBeAttached();
  await expect(page.getByText(address)).toHaveCount(0);
});

// 8. The first answer names another account and the newer read fails. Then
//    nobody knows whose address this is, and Receive must not show it.
test("Receive stays closed when an answer named another account and the next one failed", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  await page.goto(origin + "/wallet");
  const receive = page.getByRole("button", { name: "Receive", exact: true });
  await expect(receive).toBeEnabled();
  const known = await page.evaluate(async () => (await fetch("/api/session")).json());
  const answers: ((other: boolean) => Promise<void>)[] = [];
  await page.route(origin + "/api/session", (route) => {
    answers.push((other) => other
      ? route.fulfill({ json: { ...known, authorId: "someone-else", mossAddress: "0x" + "4".repeat(40), csrf: "other-csrf" } })
      : route.fulfill({ status: 503, json: { error: "unavailable" } }));
  });
  await receive.click();
  await expect.poll(() => answers.length).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => answers.length).toBe(2);
  await answers[0]!(true);
  await answers[1]!(false);
  await expect(page.getByText("Couldn’t check your account")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // It stays closed until an answer comes, and then the hub is the other one's.
  await receive.click();
  await expect.poll(() => answers.length).toBe(3);
  await answers[2]!(false);
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// 9. Receive is open while another tab's account shows up: it closes, and the
//    member is told why.
test("an open Receive closes with a reason when an answer names another account", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  await page.goto(origin + "/wallet");
  const receive = page.getByRole("button", { name: "Receive", exact: true });
  await expect(receive).toBeEnabled();
  await receive.click();
  await expect(page.getByRole("dialog").getByText(address, { exact: true })).toBeAttached();
  const known = await page.evaluate(async () => (await fetch("/api/session")).json());
  const answers: ((other: boolean) => Promise<void>)[] = [];
  await page.route(origin + "/api/session", (route) => {
    answers.push((other) => other
      ? route.fulfill({ json: { ...known, authorId: "someone-else", mossAddress: "0x" + "4".repeat(40), csrf: "other-csrf" } })
      : route.fulfill({ status: 503, json: { error: "unavailable" } }));
  });
  for (const count of [1, 2]) {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => answers.length).toBe(count);
  }
  await answers[0]!(true);
  await expect(page.getByText("Your account may have changed.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await answers[1]!(false);
});

test("a community that cannot say whether it has rewards does not hide them", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  await page.route(origin + "/api/capabilities", (route) => route.fulfill({ status: 503, json: { error: "peer_unavailable" } }));
  await page.route(origin + "/api/rewards/**", (route) => route.fulfill({ status: 503, json: { error: "peer_unavailable" } }));
  await page.goto(origin + "/wallet");
  await expect(page.getByRole("heading", { name: "Couldn’t load your wallet" })).toBeVisible();
  await expect(page.locator("[data-member-wallet]")).toHaveCount(0);
});

for (const [failed, opens] of [
  ["/api/capabilities", "sign-in"],
  ["/api/public/community", "the reason"],
] as const)
  test(`a visitor can still press Sign in when ${failed} fails, which opens ${opens}`, async ({ page }) => {
    await serveCommunity(page, false, false, false, "strict-origin", { songs: true });
    await page.route(origin + failed, (route) => route.fulfill({ status: 503, json: { error: "peer_unavailable" } }));
    const answered = page.waitForResponse(origin + failed);
    await page.goto(origin + "/wallet");
    await answered;
    await expect(page.getByText("Sign in to see your wallet", { exact: true })).toBeVisible();
    const signIn = page.getByRole("main").getByRole("button", { name: "Sign in", exact: true });
    await expect(signIn).toBeEnabled();
    const unavailable = page.locator('[data-sign-in-state="unavailable"]');
    if (opens === "sign-in") {
      for (const path of ["/#/account", "/#/settings", "/#/notifications"]) {
        await page.goto(origin + path);
        await expect(signIn).toBeEnabled();
      }
      await expect(unavailable).toHaveCount(0);
      return;
    }
    await signIn.click();
    await expect(unavailable).toBeVisible();
    await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
  });

test("Your songs says so when nobody can tell who is signed in, and Try again asks again", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  let down = true;
  await page.route(origin + "/api/session", (route) =>
    down ? route.fulfill({ status: 503, json: { error: "peer_unavailable" } }) : route.fallback());
  await page.goto(origin + "/#/songs");
  const main = page.getByRole("main");
  await expect(main.getByText("Couldn’t load your songs", { exact: true })).toBeVisible();
  await expect(main.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  down = false;
  await main.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(main.getByText("Couldn’t load your songs", { exact: true })).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
});

test("a visitor can still sign in, and is promised no Join, when nobody can say what the community offers", async ({ page }) => {
  await serveCommunity(page, false, false, false, "strict-origin", { songs: true });
  await page.route(origin + "/api/capabilities", (route) => route.fulfill({ status: 503, json: { error: "peer_unavailable" } }));
  const answered = page.waitForResponse(origin + "/api/capabilities");
  await page.goto(origin + "/#/community");
  await answered;
  const signIn = page.getByRole("button", { name: "Sign in", exact: true }).filter({ visible: true }).first();
  await expect(signIn).toBeEnabled();
  await expect(page.getByRole("button", { name: /^Join/ })).toHaveCount(0);
  // Signing in opens the wallet; the page itself shows nothing yet.
  await page.route("https://account.megaeth.com/**", (route) => route.fulfill({ contentType: "text/html", body: "" }));
  const wallet = page.waitForRequest((request) => new URL(request.url()).host === "account.megaeth.com");
  await signIn.click();
  await wallet;
});
