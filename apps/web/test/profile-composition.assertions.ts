// UNRUN. Coordinator mounts ProfileCompositionInput in an isolated harness.
import { expect, type Page } from "@playwright/test";
export async function assertEmptyProfile(page: Page) {
  await expect(page.locator("[data-profile-layout]")).toBeVisible();
  // A profile without a name reads as "User" plus six characters from its
  // author id (0x22…22; pinned literal from shell/fallback-name.ts).
  await expect(
    page.getByRole("heading", { name: "User NK79VD", exact: true }),
  ).toBeVisible();
  await expect(page.locator("[data-profile-layout]")).not.toContainText(
    "private-fixture-account",
  );
  await expect(
    page.getByText("No posts yet", { exact: true }),
  ).toBeVisible();
  const current = new URL(page.url());
  expect(current.search).toBe("?fixture=profile&case=empty");
  const settings = page
    .locator("[data-profile-layout]")
    .getByRole("link", { name: "Settings", exact: true });
  await expect(settings).toHaveCount(1);
  await expect(settings).toBeVisible();
  const href = await settings.getAttribute("href");
  expect(href).not.toBeNull();
  expect(href!.trim()).not.toBe("");
  const destination = new URL(href!, current);
  expect(destination.origin).toBe(current.origin);
  expect(destination.pathname).toBe("/");
  expect(destination.search).toBe(current.search);
  expect(destination.hash).toBe("#/settings");
}
export async function assertProfileReadRetry(page: Page) {
  await expect(page.getByRole("alert")).toContainText(
    "The profile could not be loaded.",
  );
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.locator("[data-profile-layout]")).toBeVisible();
}
export async function assertSourceLogoutRecovery(page: Page) {
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Sign out failed. Please try again.",
  );
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Wallet", exact: true }).click();
  await expect(page.locator("[data-profile-fixture]")).toHaveAttribute(
    "data-last-action",
    "/wallet",
  );
}

export async function assertActivityRetryAndSupportedSettingsOnly(page: Page) {
  await expect(
    page.locator("[data-profile-activity]").getByRole("alert").getByRole("heading"),
  ).toHaveText("Couldn’t load posts");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(
    page.getByText("No posts yet", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /delete.*recordings/i }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Telegram connections", { exact: true }),
  ).toHaveCount(0);
}

export async function assertLogoutSurvivesProfileReadFailure(page: Page) {
  await expect(
    page.getByText("Your account could not be checked.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Check again", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.locator("[data-profile-fixture]")).toHaveAttribute(
    "data-last-action",
    "logout",
  );
}
