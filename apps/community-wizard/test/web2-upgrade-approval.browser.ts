// The owner's approval of an upgrade: what the page says at its button when the
// MOSS window is awaited, closed without a signature, on another account, or
// never opens, and what stands there after the approval.
//
// Ways this can fail:
// - the page says nothing while the window is open, or after it was closed at
//   once, by a blocker or by hand;
// - a refusal stands under the title, out of sight from the button;
// - the refusal of another account does not say which account to choose;
// - the button moves when the line fills, or stays busy afterwards;
// - a window that signed nothing still sends an approval;
// - after the approval the confirmation is out of sight, the button stays, or
//   the approval is sent twice;
// - the reply to the approval is lost, and a failure stands beside the
//   confirmation;
// - the network is late, and the owner has to sign again, or is told nothing;
// - a long value widens the page, or a list loses its bullets, because the
//   page's own classes are missing from the stylesheet.
//
// The built page and its opener code are real. The upgrade service and the
// signing window are stand-ins, and nothing is signed.
import { expect, test, type BrowserContext } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hashJson } from "../../../packages/community/common.ts";
import { installationPlanCommitmentTypedData } from "../../../packages/community/web2-installation-commitment.ts";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
// Nothing has to listen at either address; every request is answered here.
const origin = "http://127.0.0.1:8794";
const signingOrigin = "https://signing.fixture.example";

const hex = (digit: string) => `0x${digit.repeat(64)}` as const;
const data = installationPlanCommitmentTypedData(
  { chainId: 6343, directory: `0x${"1".repeat(40)}` } as Parameters<typeof installationPlanCommitmentTypedData>[0],
  {
    enrollmentId: hex("2"), communityId: hex("3"), installationId: hex("4"), generation: 2, planId: "upgrade",
    durableScope: "5".repeat(64), releaseArtifactDigest: hex("6"), releaseSourceDigest: hex("7"),
    targetDigest: "8".repeat(64), hostFingerprint: "fixture",
  },
);
const view = {
  schema: "pirate.web2-upgrade-approval-view/1",
  planDigest: "9".repeat(64),
  state: "review",
  address: "https://songs.example.com",
  note: ["Uploads resume after a lost connection."],
  kind: "release",
  // As long as a real upgrade, so that the title is out of sight at the button.
  changes: ["Version", "Program image", "Files", "Installation", "Database", "Telegram", "Mirrors", "Runs until"].map(
    (label) => ({ label, text: "1 → 2" }),
  ),
  unchanged: ["Your community and the account that owns it"],
  during: ["Your community is offline for a few minutes."],
  reviewer: { releaseId: "release-2", keySha256: "a".repeat(64) },
  approveBeforeMs: Date.UTC(2027, 0, 15, 12),
  details: [{ label: "Release folder", text: "/srv/releases/1 → /srv/releases/2" }],
  signing: { origin: signingOrigin, controller: `0x${"b".repeat(36)}4a9f`, requestDigest: hashJson(data), data },
};

// Each stand-in speaks the signing window's side of the protocol, or closes.
const speaks = (onRequest: string) => `<!doctype html><title>Stand-in</title><script>
  const protocol = "pirate.web2-moss-window/1";
  addEventListener("message", ({ data: r }) => { ${onRequest} });
  opener.postMessage({ protocol, kind: "ready" }, "*");
</script>`;
const staysOpen = speaks("");
const answers = (fields: string) => speaks(`opener.postMessage({ protocol, kind: "response", channel: r.channel,
  requestDigest: r.requestDigest, purpose: r.purpose, network: "testnet", ${fields} }, "*");`);
const onAnotherAccount = answers(`status: "error", code: "web2_wallet_account_changed"`);
// Not a signature of anything: the stand-in service checks none.
const signs = answers(`status: "signed", address: r.expectedController, signature: "0x01"`);
const closesAtOnce = "<!doctype html><script>window.close()</script>";

test.use({ viewport: { width: 390, height: 844 } });

/** The built page, the upgrade service and the signing origin. */
async function standIns(context: BrowserContext, replyLost = false) {
  const stand = { signing: closesAtOnce, approvals: [] as unknown[], late: [] as unknown[], lateReplies: 0 };
  const answer = () => ({ csrf: "fixture", view: { ...view, state: stand.approvals.length ? "approved" : "review" } });
  await context.route(origin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/upgrade/state") return route.fulfill({ json: answer() });
    if (path === "/api/upgrade/approve") {
      if (stand.late.length < stand.lateReplies) {
        stand.late.push(route.request().postDataJSON());
        return route.fulfill({ status: 503, json: { error: "late", code: "web2_upgrade_approval_chain_late" } });
      }
      stand.approvals.push(route.request().postDataJSON());
      return replyLost ? route.abort() : route.fulfill({ json: answer() });
    }
    const file = path === "/" ? "index.html" : path.slice(1);
    if (!/^(index\.html|assets\/[\w.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      body: await readFile(dist + file),
    });
  });
  await context.route(signingOrigin + "/**", (route) => route.fulfill({ contentType: "text/html", body: stand.signing }));
  return stand;
}

test("the upgrade page says at its button what became of the MOSS window", async ({ page, context }) => {
  const stand = await standIns(context);
  await page.goto(origin + "/?setup=web2-upgrade");
  const button = page.getByRole("button", { name: "Approve with MOSS" });
  const waiting = page.getByText("Finish in the MOSS window.", { exact: true });
  const closed = page.getByText("The MOSS window closed. Try again.", { exact: true });
  const alert = page.getByRole("alert");
  await button.evaluate((node) => node.scrollIntoView({ block: "end" }));
  const top = () => button.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const idle = await top();

  // Closed at once, as a blocker does it.
  await button.click();
  await expect(closed).toBeInViewport();
  await expect(button).toBeEnabled();
  expect(await top()).toBe(idle);

  // Open and awaited, then closed by hand.
  stand.signing = staysOpen;
  const opened = page.waitForEvent("popup");
  await button.click();
  const popup = await opened;
  await expect(waiting).toBeInViewport();
  await expect(closed).toHaveCount(0);
  await expect(button).toBeDisabled();
  expect(await top()).toBe(idle);
  await popup.close();
  await expect(closed).toBeInViewport();
  await expect(waiting).toHaveCount(0);
  await expect(button).toBeEnabled();
  expect(await top()).toBe(idle);

  // Another account: the refusal names the one to choose, once, at the button.
  stand.signing = onAnotherAccount;
  await button.click();
  await expect(alert).toHaveText("Choose the account ending in 4a9f in MOSS, then approve again.");
  await expect(alert).toHaveCount(1);
  await expect(alert).toBeInViewport();
  await expect(waiting).toHaveCount(0);
  await expect(closed).toHaveCount(0);
  await expect(button).toBeEnabled();
  const details = await page.getByText("Details", { exact: true }).boundingBox(),
    said = await alert.boundingBox(),
    pressed = await button.boundingBox();
  expect(said!.y).toBeGreaterThan(details!.y);
  expect(said!.y + said!.height).toBeLessThanOrEqual(pressed!.y);

  // Not opened at all.
  await page.evaluate(() => {
    window.open = () => null;
  });
  await button.click();
  await expect(alert).toHaveText("Your browser blocked the MOSS window. Allow it, then approve again.");
  await expect(alert).toHaveCount(1);
  await expect(alert).toBeInViewport();
  expect(stand.approvals).toEqual([]);
  // The page's own classes are in the stylesheet.
  await expect(page.locator("details dd").first()).toHaveCSS("word-break", "break-all");
  await expect(page.locator("ul").first()).toHaveCSS("list-style-type", "disc");
});

test("while the network is late, the page sends the same signature again by itself", async ({ page, context }) => {
  const stand = await standIns(context);
  stand.signing = signs;
  stand.lateReplies = 2;
  await page.clock.install();
  await page.goto(origin + "/?setup=web2-upgrade");
  const button = page.getByRole("button", { name: "Approve with MOSS" });
  await button.click();
  for (const count of [1, 2]) {
    await expect.poll(() => stand.late.length).toBe(count);
    await expect(page.getByText("Signed. Waiting for the network.", { exact: false })).toBeInViewport();
    await expect(button).toBeDisabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    // The page may start its pause a moment after its text is there.
    await page.clock.runFor(16_000);
  }
  await expect(page.getByRole("heading", { level: 1, name: "Upgrade approved", exact: true })).toBeAttached();
  await expect(page.getByText("Signed. Waiting for the network.", { exact: false })).toHaveCount(0);
  expect(stand.late).toEqual([stand.approvals[0], stand.approvals[0]]);
  expect(stand.approvals).toHaveLength(1);
});

for (const reply of ["arrives", "is lost"])
  test(`after an approval whose reply ${reply}, the confirmation stands where the button was`, async ({ page, context }) => {
    const stand = await standIns(context, reply === "is lost");
    stand.signing = signs;
    await page.goto(origin + "/?setup=web2-upgrade");
    const button = page.getByRole("button", { name: "Approve with MOSS" });
    await button.click();
    const title = page.getByRole("heading", { level: 1, name: "Upgrade approved", exact: true });
    await expect(title).toBeAttached();
    await expect(page.getByText("The server continues by itself. You can close this page.", { exact: true })).toBeInViewport();
    await expect(title).not.toBeInViewport();
    await expect(button).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(stand.approvals).toEqual([
      { planDigest: view.planDigest, requestDigest: view.signing.requestDigest, signature: "0x01" },
    ]);
  });

test("the built Wizard page opens when AbortSignal.any and AbortSignal.timeout are missing", async ({ page, context }) => {
  await standIns(context);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.addInitScript(() => {
    delete (AbortSignal as { any?: unknown }).any;
    delete (AbortSignal as { timeout?: unknown }).timeout;
  });
  await page.goto(origin + "/?setup=web2-upgrade");
  await expect(page.getByRole("heading", { level: 1, name: "Approve this upgrade", exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(
    await page.evaluate(() => ({
      any: typeof AbortSignal.any,
      timeout: typeof AbortSignal.timeout,
    })),
  ).toEqual({ any: "function", timeout: "function" });
});
