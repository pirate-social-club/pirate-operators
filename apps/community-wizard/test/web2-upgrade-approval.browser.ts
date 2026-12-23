// The owner's approval of an upgrade: what the page says at its button when the
// MOSS window is awaited, closed without a signature, on another account, or
// never opens.
//
// Ways this can fail:
// - the page says nothing while the window is open, or after it was closed at
//   once, by a blocker or by hand;
// - a refusal stands under the title, out of sight from the button;
// - the refusal of another account does not say which account to choose;
// - the button moves when the line fills, or stays busy afterwards;
// - a window that signed nothing still sends an approval.
//
// The built page and its opener code are real. The upgrade service and the
// signing window are stand-ins, and nothing is signed.
import { expect, test } from "@playwright/test";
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
  changes: [{ label: "Installation", text: "1 → 2" }],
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
const onAnotherAccount = speaks(`opener.postMessage({ protocol, kind: "response", channel: r.channel,
  requestDigest: r.requestDigest, purpose: r.purpose, network: "testnet",
  status: "error", code: "web2_wallet_account_changed" }, "*");`);
const closesAtOnce = "<!doctype html><script>window.close()</script>";

test.use({ viewport: { width: 390, height: 844 } });

test("the upgrade page says at its button what became of the MOSS window", async ({ page, context }) => {
  let signingPage = closesAtOnce,
    approvals = 0;
  await context.route(origin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/upgrade/state") return route.fulfill({ json: { csrf: "fixture", view } });
    if (path === "/api/upgrade/approve") {
      approvals++;
      return route.fulfill({ status: 500, json: { error: "unexpected" } });
    }
    const file = path === "/" ? "index.html" : path.slice(1);
    if (!/^(index\.html|assets\/[\w.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      body: await readFile(dist + file),
    });
  });
  await context.route(signingOrigin + "/**", (route) => route.fulfill({ contentType: "text/html", body: signingPage }));

  await page.goto(origin + "/?setup=web2-upgrade");
  const button = page.getByRole("button", { name: "Approve with MOSS" });
  const waiting = page.getByText("Finish in the MOSS window.", { exact: true });
  const closed = page.getByText("The MOSS window closed. Nothing was approved.", { exact: true });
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
  signingPage = staysOpen;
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
  signingPage = onAnotherAccount;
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
  expect(approvals).toBe(0);
});
