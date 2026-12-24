// Queued accepted-composition cases; simulated ports only, no provider/body acceptance.
import { test, expect, type Page } from "@playwright/test";
import { PAY_ONCE } from "../../../packages/rewards/pay-once.ts";
import {
  walletFixture as fixture,
  walletOrigin as origin,
  recipient,
  count,
  reviewQuoted,
} from "./reward-wallet-owner-browser-helpers.ts";

for (const [name, width, height] of [
  ["desktop", 1440, 1000],
  ["phone", 390, 844],
] as const) {
  test(`accepted pilot wallet and ReceiveSheet on ${name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const errors = await fixture(page);
    await expect(
      page.getByRole("heading", { name: "Wallet", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Balance", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Assets", exact: true }),
    ).toHaveCount(0);
    if (width < 600) {
      // Pinned PortfolioStory uses p-5 around the actual composition.
      await expect
        .poll(async () =>
          Math.round(
            (await page
              .getByRole("heading", { name: "Wallet", exact: true })
              .boundingBox())!.x,
          ),
        )
        .toBe(20);
    }
    await expect(
      page.getByRole("heading", { name: "Your wallets", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Refresh balances" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Claim", exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Lottery winnings" }),
    ).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath(`wallet-${name}.png`),
      fullPage: true,
    });
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Receive", exact: true });
    await expect(dialog.locator(".font-mono")).toHaveText("0x111111…111111");
    await expect(
      dialog.getByText("Send test USDm to this address.", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Copy address" }),
    ).toBeVisible();
    if (width > 600)
      await expect
        .poll(async () => Math.round((await dialog.boundingBox())!.width))
        .toBe(480);
    else
      await expect
        .poll(async () =>
          Math.abs(
            (await dialog.boundingBox())!.y +
              (await dialog.boundingBox())!.height -
              height,
          ),
        )
        .toBeLessThanOrEqual(1);
    expect(await count(page, "fixture_sends")).toBe(0);
    expect(await count(page, "fixture_guard_calls")).toBe(0);
    await page.screenshot({
      path: test.info().outputPath(`receive-${name}.png`),
      fullPage: true,
    });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(errors).toEqual([]);
  });
}
async function claimWin(page: Page) {
  await page.getByRole("button", { name: "Claim", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(/^Pays to .+’s wallet\.$/)).toBeVisible();
  await sheet.getByRole("button", { name: "Claim", exact: true }).click();
}
test("palm return resumes the same intent and source WalletWinnings claims the credit once", async ({
  page,
}) => {
  const errors = await fixture(page);
  await claimWin(page);
  await expect(
    page.getByAltText("Scan with Very.org to verify this claim"),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByAltText("Scan with Very.org to verify this claim"),
  ).toBeVisible();
  expect(await count(page, "fixture_intents")).toBe(1);
  await page.evaluate(() => localStorage.setItem("fixture_verified", "true"));
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(await count(page, "fixture_claims")).toBe(2);
  expect(await count(page, "fixture_intents")).toBe(1);
  await page.reload();
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(await count(page, "fixture_claims")).toBe(2);
  expect(errors).toEqual([]);
});
test("confirmed payout is separate from balance, pending zero and no extra claim or Send", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("fixture_claimed", "true");
    localStorage.setItem("fixture_paid", "true");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await fixture(page);
  await expect(
    page.getByText("+$0.03", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/^You won/),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Claim", exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(await count(page, "fixture_claims")).toBe(0);
  expect(await count(page, "fixture_sends")).toBe(0);
  expect(errors).toEqual([]);
});
test("hosted Send is explicit navigation; reload/history never replays a transfer or creates guarded intent", async ({
  page,
  context,
}) => {
  const errors = await fixture(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Send test USDm" });
  await expect(dialog.getByText("Choose who to pay and how much in your wallet.")).toBeVisible();
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect(
    dialog.getByText("Check your wallet before you send again."),
  ).toBeVisible();
  // The status surface is conservative while the SDK chunk is still loading.
  // Observe this explicit dispatch before testing reload/replay behavior.
  await expect.poll(() => count(page, "fixture_sends")).toBe(1);
  expect(await count(page, "fixture_guard_calls")).toBe(0);
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("fixture_send_request")!),
    ),
  ).toEqual({ token: "0x" + "33".repeat(20) });
  await page.reload();
  expect(await count(page, "fixture_sends")).toBe(1);
  const other = await context.newPage();
  await fixture(other);
  await other.getByRole("button", { name: "Send", exact: true }).click();
  dialog = other.getByRole("dialog", { name: "Send test USDm" });
  await dialog.getByRole("button", { name: "Open wallet history" }).click();
  await expect.poll(() => count(page, "fixture_history")).toBe(1);
  expect(await count(page, "fixture_sends")).toBe(1);
  expect(await count(page, "fixture_prepares")).toBe(0);
  expect(errors).toEqual([]);
});
// Ways the Wallet can still mislead about money:
// 1. Another account or network is open in the wallet: Send must say so, stay
//    on the form and send nothing. Afterwards the same form still works.
// 2. A send leaves the old balance on the page, or its lost answer is shown as
//    failed and offers a second send.
// 3. A payment nobody can confirm reads as not sent yet, or as failed.
// 4. A prize lapses and nothing said that its time was running out.
test("Send names the wrong account or network, and sends once it is right", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const go = dialog.getByRole("button", { name: "Continue in wallet", exact: true });
  await page.evaluate(() => localStorage.setItem("fixture_wallet_account", "0x" + "44".repeat(20)));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await go.click();
  await expect(dialog.getByRole("alert")).toHaveText(`Open account 0x${"11".repeat(20)} in your wallet.`);
  await expect(go).toBeEnabled();
  await page.evaluate(() => {
    localStorage.removeItem("fixture_wallet_account");
    localStorage.setItem("fixture_wallet_network", "mainnet");
  });
  await go.click();
  await expect(dialog.getByRole("alert")).toHaveText("Switch your wallet to the MegaETH test network.");
  expect(await count(page, "fixture_sends")).toBe(0);
  await page.evaluate(() => localStorage.removeItem("fixture_wallet_network"));
  // The account changes again before the next press.
  await page.evaluate(() => localStorage.setItem("fixture_wallet_account", "0x" + "44".repeat(20)));
  await go.click();
  await expect(dialog.getByRole("alert")).toContainText("Open account");
  expect(await count(page, "fixture_sends")).toBe(0);
  await page.evaluate(() => localStorage.removeItem("fixture_wallet_account"));
  await go.click();
  await expect.poll(() => count(page, "fixture_sends")).toBe(1);
  expect(errors).toEqual([]);
});
// A browser that paid a prize remembers the payout account. Asked without a name,
// the wallet returns that one and offers no way to switch.
test("Send and the wallet history let the wallet switch from the account it remembers", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const payout = "0x" + "44".repeat(20), own = "0x" + "11".repeat(20);
  const remember = () => page.evaluate((account) => {
    localStorage.setItem("fixture_wallet_account", account);
    localStorage.setItem("fixture_switch_accepted", "true");
  }, payout);
  const account = () => page.evaluate(() => localStorage.getItem("fixture_wallet_account"));
  await remember();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await dialog.getByRole("button", { name: "Open wallet history" }).click();
  await expect.poll(() => count(page, "fixture_history")).toBe(1);
  expect(await account()).toBe(own);
  await remember();
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect.poll(() => count(page, "fixture_sends")).toBe(1);
  expect(await account()).toBe(own);
  await expect(dialog.getByText(/Open account/)).toHaveCount(0);
  expect(await count(page, "fixture_switch_offers")).toBe(2);
  expect(errors).toEqual([]);
});
test("a send whose answer is lost reads the balance again and offers no second send", async ({ page }) => {
  const errors = await fixture(page);
  await page.evaluate(() => localStorage.setItem("fixture_balance_after_send", "10000000000000000"));
  await expect(page.getByText("$0.01", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect(page.getByText("$0.01", { exact: true }).first()).toBeVisible();
  await expect(dialog.getByText("Check your wallet before you send again.")).toBeVisible();
  // Opening the history with another account open is refused on this screen.
  await page.evaluate(() => localStorage.setItem("fixture_wallet_account", "0x" + "44".repeat(20)));
  await dialog.getByRole("button", { name: "Open wallet history" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Open account");
  await expect(dialog.getByRole("button", { name: "Continue in wallet", exact: true })).toHaveCount(0);
  expect(await count(page, "fixture_sends")).toBe(1);
  expect(errors).toEqual([]);
});
test("a prize says how long it can still be claimed, and an unconfirmed payment says it is unconfirmed", async ({ page }) => {
  const at = Date.now() + 3.5 * 86_400_000;
  await page.addInitScript((value) => localStorage.setItem("fixture_claim_by", String(value)), at);
  const errors = await fixture(page);
  await expect(page.getByText("3 days left", { exact: true })).toBeVisible();
  await expect(page.getByText(/palm scan/)).toHaveCount(0);
  await page.evaluate(() => {
    localStorage.setItem("fixture_claimed", "true");
    localStorage.setItem("fixture_unconfirmed", "true");
  });
  await page.getByRole("button", { name: "Refresh balances" }).click();
  await expect(page.getByText(/Not paid yet|days left|\+\$/)).toHaveCount(0);
  await page.getByRole("button", { name: /Not confirmed yet/ }).click();
  await expect(
    page.getByRole("dialog", { name: "Not confirmed yet" }).getByText("The payment may already be on its way."),
  ).toBeVisible();
  expect(errors).toEqual([]);
});
test("changed account closes old Receive and reloads before showing the next identity", async ({
  page,
}) => {
  const errors = await fixture(page);
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Receive" })).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem("fixture_account", "0x" + "22".repeat(20));
    history.replaceState(null, "", "/wallet?claim=credit_0001");
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page
    .getByRole("button", { name: "Refresh balances", exact: true })
    .click();
  await expect(page).toHaveURL(origin + "/wallet");
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Receive" });
  await expect(
    dialog.getByText("0x" + "22".repeat(20), { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("0x" + "11".repeat(20), { exact: true }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});
test("account change landing under an open Receive removes the old address and actions before the reload", async ({
  page,
}) => {
  const errors = await fixture(page);
  const oldAddress = "0x" + "11".repeat(20);
  type Screen = { text: string; buttons: string[]; hub: boolean };
  // The old document's last screen, recorded at pagehide and read back after
  // the reload.
  await page.evaluate(() => {
    const readScreen = () => ({
      text: document.body.innerText,
      buttons: [...document.querySelectorAll("button")].map(
        (button) =>
          button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "",
      ),
      hub: document.querySelector("[data-wallet-hub]") !== null,
    });
    Object.assign(window, { readScreen });
    addEventListener(
      "pagehide",
      () =>
        sessionStorage.setItem(
          "wallet_at_pagehide",
          JSON.stringify(readScreen()),
        ),
      { once: true },
    );
    localStorage.setItem("fixture_hold_wallet", "true");
    localStorage.setItem("fixture_account", "0x" + "22".repeat(20));
  });
  // Receive opens while the refresh is still reading the next account.
  await page
    .getByRole("button", { name: "Refresh balances", exact: true })
    .click();
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Receive" })
      .getByText(oldAddress, { exact: true }),
  ).toBeVisible();
  // The same reading finds all of it before the change, so its absence later counts.
  const before = await page.evaluate(() =>
    (window as unknown as { readScreen(): Screen }).readScreen(),
  );
  expect(before.hub).toBe(true);
  expect(before.text).toContain(oldAddress);
  for (const name of ["Receive", "Send", "Refresh balances"])
    expect(before.buttons).toContain(name);
  await page.evaluate(() =>
    (window as unknown as { releaseWalletRead(): void }).releaseWalletRead(),
  );
  const read = () =>
    page.evaluate(() => sessionStorage.getItem("wallet_at_pagehide"));
  await expect.poll(() => read().catch(() => null)).not.toBeNull();
  const unloaded = JSON.parse((await read())!) as Screen;
  expect(errors).toEqual([]);
  expect(unloaded.hub).toBe(false);
  expect(unloaded.text).not.toContain(oldAddress);
  expect(unloaded.text).not.toContain("0x111111…111111");
  for (const name of ["Receive", "Send", "Refresh balances"])
    expect(unloaded.buttons).not.toContain(name);
});
test("a refresh during a send keeps its screen and offers no second send", async ({ page }) => {
  const errors = await fixture(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  const check = dialog.getByText("Check your wallet before you send again.");
  await expect(check).toBeVisible();
  await expect.poll(() => count(page, "fixture_sends")).toBe(1);
  const refresh = page.getByRole("button", { name: "Refresh balances" });
  // Dispatched, so that a press outside the dialog is not what is tested here.
  await page.evaluate(() => localStorage.setItem("fixture_hold_wallet", "true"));
  await refresh.dispatchEvent("click");
  await expect(refresh).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => (window as unknown as { releaseWalletRead(): void }).releaseWalletRead());
  await expect(refresh).toBeEnabled();
  await expect(check).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Continue in wallet", exact: true })).toHaveCount(0);
  expect(await count(page, "fixture_sends")).toBe(1);
  expect(errors).toEqual([]);
});
// Ways a send the wallet was asked for can be lost from sight:
// 1. The wallet never answers, and nothing but a reload closes the sheet.
// 2. After closing or reloading, Send starts empty, and the same send is made
//    again. Or the reminder stays after the wallet said yes, or blocks Send.
// 3. The reminder appears although the wallet was never asked.
test("a wallet that never answers can be left, and Send then says it was asked", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const reminder = dialog.getByText(/^You asked your wallet to send at .*\. Check there first\.$/);
  const send = page.getByRole("button", { name: "Send", exact: true });
  const go = dialog.getByRole("button", { name: "Continue in wallet", exact: true });
  await page.evaluate(() => localStorage.setItem("fixture_sdk_status", "silent"));
  await send.click();
  await expect(go).toBeVisible();
  await expect(reminder).toHaveCount(0);
  await go.click();
  await expect(dialog.getByText("Your wallet may still send after you close this.")).toBeVisible();
  await page.evaluate(() => localStorage.setItem("fixture_balance", "10000000000000000"));
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("$0.01", { exact: true }).first()).toBeVisible();
  await send.click();
  await expect(reminder).toBeVisible();
  // The silent wallet still has the lock, and only a reload gives it back.
  await go.click();
  await expect(dialog.getByRole("alert")).toHaveText("Reload this page to use your wallet again.");
  await expect(go).toHaveCount(0);
  await dialog.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await send.click();
  await expect(reminder).toBeVisible();
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("wallet-send-asked:"))!;
    localStorage.setItem(key, String(Date.UTC(2026, 0, 5, 12)));
  });
  await page.reload();
  await send.click();
  await expect(dialog.getByText(/^You asked your wallet to send on .*2026.* at .*\. Check there first\.$/)).toBeVisible();
  // It blocks nothing, and a send the wallet confirms leaves the earlier one open.
  await page.evaluate(() => localStorage.setItem("fixture_sdk_status", "approved"));
  await go.click();
  await expect(dialog.getByRole("heading", { name: "Sent", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await send.click();
  await expect(dialog.getByText(/You asked your wallet to send on .*2026/)).toBeVisible();
  await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dialog.getByText(/You asked your wallet to send/)).toHaveCount(0);
  await expect(dialog.getByText("Choose who to pay and how much in your wallet.")).toBeVisible();
  await page.reload();
  await send.click();
  await expect(go).toBeVisible();
  await expect(dialog.getByText(/You asked your wallet to send/)).toHaveCount(0);
  expect(await count(page, "fixture_sends")).toBe(2);
  expect(errors).toEqual([]);
});
// Ways one screen for every answer misled:
// 1. A sent, declined or failed send all read "check your wallet".
// 2. An answer that proves nothing is called sent or not sent.
// 3. The wallet answers "cancelled" when its window closes, also in the middle of
//    sending. Called "not sent", with Try again, that pays twice.
// 4. The next Send then no longer says to check the earlier one.
test("a wallet closed in the middle of sending is not called declined, and the next Send says to check it", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const send = page.getByRole("button", { name: "Send", exact: true });
  await page.evaluate(() => localStorage.setItem("fixture_sdk_status", "closed-while-sending"));
  await send.click();
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Waiting for your wallet", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => "closeWallet" in window)).toBe(true);
  await page.evaluate(() => {
    localStorage.setItem("fixture_balance", "10000000000000000");
    (window as unknown as { closeWallet(): void }).closeWallet();
  });
  await expect(dialog.getByRole("heading", { name: "Couldn’t confirm the send", exact: true })).toBeVisible();
  await expect(dialog.getByText("Check your wallet before you send again.", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Not sent|declined/)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Open wallet history", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  // The money did leave.
  await expect(page.getByText("$0.01", { exact: true }).first()).toBeVisible();
  await page.reload();
  await send.click();
  await expect(dialog.getByText(/^You asked your wallet to send at .*\. Check there first\.$/)).toBeVisible();
  expect(await count(page, "fixture_sends")).toBe(1);
  expect(errors).toEqual([]);
});
test("each answer of the wallet has its own screen, and only a clear one is called sent or failed", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const heading = (name: string) => dialog.getByRole("heading", { name, exact: true });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const answer = (status: string, receipt?: string) =>
    page.evaluate(([value, said]) => {
      localStorage.setItem("fixture_sdk_status", value!);
      if (said) localStorage.setItem("fixture_receipt_status", said);
    }, [status, receipt]);
  await answer("approved", "reverted");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(dialog.getByText(/You asked your wallet to send/)).toHaveCount(0);
  await button("Continue in wallet").click();
  await expect(heading("Send failed")).toBeVisible();
  await answer("error");
  await button("Try again").click();
  await button("Continue in wallet").click();
  await expect(heading("Couldn’t confirm the send")).toBeVisible();
  await expect(button("Try again")).toHaveCount(0);
  await button("Close").first().click();
  // Nor is a wallet that was closed a no.
  await answer("cancelled");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await button("Continue in wallet").click();
  await expect(heading("Couldn’t confirm the send")).toBeVisible();
  await expect(button("Try again")).toHaveCount(0);
  await button("Close").first().click();
  // A receipt that says neither is not a yes.
  for (const [receipt, title] of [["pending", "Couldn’t confirm the send"], ["success", "Sent"]] as const) {
    await answer("approved", receipt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await button("Continue in wallet").click();
    await expect(heading(title)).toBeVisible();
    await expect(dialog.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", new RegExp(`/tx/0x${"aa".repeat(32)}$`));
    await button(title === "Sent" ? "Done" : "Close").first().click();
  }
  expect(await count(page, "fixture_sends")).toBe(5);
  expect(errors).toEqual([]);
});
test("an answer that comes after closing clears the reminder and reads the balance", async ({ page }) => {
  const errors = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  await page.evaluate(() => localStorage.setItem("fixture_sdk_status", "late"));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect(dialog.getByText("Your wallet may still send after you close this.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.evaluate(() => {
    localStorage.setItem("fixture_balance", "10000000000000000");
    (window as unknown as { answerSend(): void }).answerSend();
  });
  await expect(page.getByText("$0.01", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Continue in wallet", exact: true })).toBeVisible();
  await expect(dialog.getByText(/You asked your wallet to send/)).toHaveCount(0);
  expect(errors).toEqual([]);
});
test("another tab cannot use the wallet under an open send, and a switched account is named", async ({ page, context }) => {
  const errors = await fixture(page);
  const second = await context.newPage();
  await fixture(second);
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  const other = second.getByRole("dialog", { name: "Send test USDm" });
  await page.evaluate(() => localStorage.setItem("fixture_sdk_status", "late"));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
  await expect(dialog.getByText("Your wallet may still send after you close this.")).toBeVisible();
  // The wallet's history opens the wallet too, as a sign-in would.
  await second.getByRole("button", { name: "Send", exact: true }).click();
  await other.getByRole("button", { name: "Open wallet history", exact: true }).click();
  await expect(other.getByText("Your wallet is busy in another tab.")).toBeVisible();
  expect(await count(page, "fixture_history")).toBe(0);
  await page.evaluate(() => {
    localStorage.setItem("fixture_wallet_account", `0x${"22".repeat(20)}`);
    (window as unknown as { answerSend(): void }).answerSend();
  });
  await expect(dialog.getByText("The account in your wallet changed. Check both accounts for this send.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "View transaction" })).toHaveCount(0);
  await expect(dialog.getByText(/not sent|nothing was sent/i)).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(dialog.getByText(/^You asked your wallet to send at/)).toBeVisible();
  expect(errors).toEqual([]);
});
test("same-account refresh updates the balance on the same hub", async ({
  page,
}) => {
  const errors = await fixture(page);
  const total = page.getByText("Balance", { exact: true }).locator("..");
  await expect(total).toContainText("$0.03");
  const card = await total.elementHandle();
  await page.evaluate(() => localStorage.setItem("fixture_paid", "true"));
  await page
    .getByRole("button", { name: "Refresh balances", exact: true })
    .click();
  // 23204550198600016 atomic units at 18 decimals.
  await expect(total).toContainText("$0.023204550198600016");
  // The figure changed inside the card shown before the refresh.
  expect(await card!.evaluate((node) => node.isConnected)).toBe(true);
  expect(await card!.evaluate((node) => node.textContent)).toContain(
    "$0.023204550198600016",
  );
  expect(errors).toEqual([]);
});
test("late clipboard completion cannot mark another identity as copied", async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) =>
            Object.assign(window, { releaseCopyOld: resolve }),
          ),
      },
    }),
  );
  const errors = await fixture(page, "receive-switch");
  const dialog = page.getByRole("dialog", { name: "Receive" });
  await dialog.getByRole("button", { name: "Copy address" }).click();
  await page.evaluate(() => dispatchEvent(new Event("fixture-account-switch")));
  await expect(
    dialog.getByText("0x" + "22".repeat(20), { exact: true }),
  ).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { releaseCopyOld(): void }).releaseCopyOld(),
  );
  await expect(
    dialog.getByRole("button", { name: "Copy address", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Copied", exact: true }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});
test("quoted Max reviews exact fee/recipient; a reload follows the same send to its end without a second call", async ({
  page,
}) => {
  const errors = await fixture(page, "quoted"),
    dialog = await reviewQuoted(page);
  await dialog
    .getByRole("button", { name: "Send 0.028 test USDm", exact: true })
    .click();
  await expect(
    dialog.getByRole("heading", { name: "Sending", exact: true }),
  ).toBeVisible();
  const before = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("fixture_intent")!).payment.guardNonce,
  );
  const token = await page.evaluate(
    () => JSON.parse(localStorage.getItem("fixture_intent")!).payment.token,
  );
  const request = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fixture_guard_request")!),
  );
  const word = (value: bigint | string) =>
    BigInt(value).toString(16).padStart(64, "0");
  const amount = word(28000000000000000n);
  const terms = {
    maxGasAllowance: "500000000000",
    silent: false,
    silentUIApproveFallback: false,
    sponsor: false,
  };
  expect(request).toEqual([
    {
      address: token,
      data: `0x095ea7b3${word(PAY_ONCE.address)}${amount}`,
      ...terms,
    },
    {
      address: PAY_ONCE.address,
      data: `0x76bbf425${word(before)}${word(token)}${word(recipient)}${amount}`,
      ...terms,
    },
  ]);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Sending", exact: true }),
  ).toBeVisible();
  for (const name of ["Check again", "Retry this send", "Try again", "Cancel"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  const reads = await count(page, "fixture_reconciles");
  await expect
    .poll(() => count(page, "fixture_reconciles"), { timeout: 10_000 })
    .toBeGreaterThan(reads);
  await page.evaluate(() => localStorage.setItem("fixture_settled", "true"));
  await expect(
    page.getByRole("heading", { name: "Sent", exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  expect(await count(page, "fixture_guard_calls")).toBe(1);
  expect(await count(page, "fixture_prepares")).toBe(1);
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("fixture_intent")!).payment.guardNonce,
    ),
  ).toBe(before);
  expect(errors).toEqual([]);
});
test("lost prepare response recovers the server intent before any fresh details or signing", async ({
  page,
}) => {
  await fixture(page, "quoted");
  await page.evaluate(() =>
    localStorage.setItem("fixture_prepare_failure", "true"),
  );
  const dialog = page.getByRole("dialog", { name: "Send test USDm" });
  await dialog.getByLabel("To", { exact: true }).fill(recipient);
  await dialog.getByLabel("Amount", { exact: true }).fill("0.001");
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await dialog
    .getByRole("button", { name: "Send 0.001 test USDm", exact: true })
    .click();
  await expect(dialog.getByText(/Nothing new was signed/)).toBeVisible();
  expect(await count(page, "fixture_prepares")).toBe(1);
  await expect(
    dialog.getByRole("button", { name: "Max", exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await dialog.getByRole("button", { name: "New send", exact: true }).click();
  await expect(dialog.getByLabel("To", { exact: true })).toHaveValue("");
  expect(await count(page, "fixture_guard_calls")).toBe(0);
});
test("after the wallet closes on a send, trying again and cancelling both use the same payment ID", async ({
  page,
}) => {
  await fixture(page, "quoted");
  await page.evaluate(() => localStorage.setItem("fixture_declined", "true"));
  const dialog = await reviewQuoted(page);
  await dialog
    .getByRole("button", { name: "Send 0.028 test USDm", exact: true })
    .click();
  await expect(
    dialog.getByRole("heading", { name: "Couldn’t confirm the send", exact: true }),
  ).toBeVisible();
  const before = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("fixture_intent")!).payment.guardNonce,
  );
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect.poll(() => count(page, "fixture_guard_calls")).toBe(2);
  const again = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fixture_guard_request")!),
  );
  expect(again[1].data.slice(0, 74)).toBe(
    `0x76bbf425${BigInt(before).toString(16).padStart(64, "0")}`,
  );
  await dialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect.poll(() => count(page, "fixture_guard_calls")).toBe(3);
  const request = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fixture_guard_request")!),
  );
  expect(request.data).toBe(
    `0xc4d252f5${BigInt(before).toString(16).padStart(64, "0")}`,
  );
  expect(await count(page, "fixture_prepares")).toBe(1);
});
test("Close entries stays disabled after wall cutoff until safe-head confirmation arrives", async ({
  page,
}) => {
  const errors = await fixture(page, "operator");
  await expect(
    page.getByRole("button", { name: "Close entries" }),
  ).toBeDisabled();
  await expect(
    page.getByText(/Waiting for the chain to confirm the cutoff/),
  ).toBeVisible();
  await page.evaluate(() => dispatchEvent(new Event("fixture-confirm")));
  await expect(
    page.getByRole("button", { name: "Close entries" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Close entries" }).click();
  expect(await count(page, "fixture_closes")).toBe(1);
  expect(errors).toEqual([]);
});

test("Close confirmation expires independently of another response", async ({
  page,
}) => {
  await page.clock.install();
  const errors = await fixture(page, "operator");
  await page.evaluate(() => dispatchEvent(new Event("fixture-confirm")));
  const close = page.getByRole("button", { name: "Close entries" });
  await expect(close).toBeEnabled();
  await page.clock.runFor(61001);
  await expect(close).toBeDisabled();
  await expect(
    page.getByText("Refresh to check chain confirmation."),
  ).toBeVisible();
  expect(await count(page, "fixture_closes")).toBe(0);
  expect(errors).toEqual([]);
});

test("a stalled operator refresh expires and releases the polling slot", async ({
  page,
}) => {
  await page.clock.install();
  const errors = await fixture(page, "operator-stall");
  const close = page.getByRole("button", { name: "Close entries" });
  await expect(close).toBeEnabled();
  await page.clock.runFor(31001);
  await expect(close).toBeDisabled();
  await page.clock.runFor(16000);
  expect(await count(page, "fixture_operator_reads")).toBeGreaterThanOrEqual(3);
  expect(await count(page, "fixture_closes")).toBe(0);
  expect(errors).toEqual([]);
});
