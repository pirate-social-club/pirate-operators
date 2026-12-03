// Contract baseline, browser half (task record pirate-ui-design-lock-20261121,
// "Contract baseline scope"): focus containment and return for the shared
// Modal, which is the dialog on a wide screen and the bottom Sheet on a phone.
// It runs in real Chromium on the wallet's Receive dialog, in the existing
// wallet harness. Roles, names and key handlers are in test/ui-contracts.test.tsx.
import { test, expect } from "@playwright/test";
import { walletFixture as fixture } from "./reward-wallet-owner-browser-helpers.ts";

for (const [name, width, height] of [
  ["desktop", 1440, 1000],
  ["phone", 390, 844],
] as const)
  test(`the Receive dialog holds focus and gives it back on ${name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const errors = await fixture(page);
    const trigger = page.getByRole("button", { name: "Receive", exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Receive", exact: true });
    await expect(dialog).toBeVisible();
    const focused = () =>
      dialog.evaluate((surface) => {
        const active = document.activeElement;
        return surface.contains(active)
          ? `${active?.tagName}:${active?.getAttribute("aria-label") ?? active?.textContent?.trim()}`
          : null;
      });
    await expect.poll(focused).not.toBeNull();

    // Tab and Shift+Tab each move between the dialog's controls and never
    // leave it. Each direction keeps its own record, so a direction that
    // leaves focus where it is fails even when the other one works.
    const stops = await dialog.evaluate(
      (surface) =>
        surface.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ).length,
    );
    for (const key of ["Tab", "Shift+Tab"]) {
      const visited = new Set<string>();
      for (let press = 0; press < stops + 2; press++) {
        await page.keyboard.press(key);
        const at = await focused();
        expect(at, `${key} ${press + 1} left the dialog`).not.toBeNull();
        visited.add(at!);
      }
      expect(
        visited.size,
        `${key} only reached ${[...visited].join(", ")}`,
      ).toBeGreaterThan(1);
    }

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
