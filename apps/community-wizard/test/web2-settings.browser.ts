// The finished page and the Settings behind its button. Ways this can fail:
// 1. An action that only Settings has cannot be reached: on a phone, right to
//    left, after a reload, or after the browser comes back to setup.
// 2. A page opened from Settings goes back to somewhere else.
// 3. Something waits for the owner, and setup hides it behind the button.
// 4. Settings opens for what the owner cannot settle, or closes by itself.
// 5. Setup that finishes on this page does not show the finished page.
import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createWizardServer } from "../server/http.ts";
import type { Web2WizardView } from "../server/web2-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings } from "./web2-live.ts";

const GB = 1024 ** 3;
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const finished = (page: Page) => expect(heading(page, "Your community is live")).toBeVisible();
const settings = (page: Page) => expect(heading(page, "Settings")).toBeVisible();

const ens = {
  state: "published", ens: "harbor.eth", ipns: "k51example", canonicalOrigin: "https://songs.example.com",
  checkedListener: { rootCid: "bafyroot", carSha256: "c".repeat(64), sourceCommit: "d".repeat(40) },
  published: { ipns: "k51example", rootCid: "bafyroot", carSha256: "c".repeat(64), sourceCommit: "d".repeat(40), publishedAt: 1 },
  mirrorAdmission: "admitted", check: null, storageReady: true,
} as unknown as NonNullable<Web2WizardView["ensMirror"]>;
const wallet = {
  address: "0x5555555555555555555555555555555555555555", network: "MegaETH testnet", balance: { posts: 25_252, low: false },
} as const;

/** Every row, and nothing that waits for the owner. */
const settled = () => liveView({
  mediaStorage: { state: "saved", generation: 1, observation: { outcome: "ok", checkedAt: 1, pinCount: 3 } },
  speechCredential: { state: "saved", generation: 1, observation: { outcome: "ok", checkedAt: 1 } },
  postingWallet: wallet,
  postRoom: { left: 24 * GB, low: false, live: true },
  telegram: { state: "connected", generation: 1, username: "@harborlightsbot" } as Web2WizardView["telegram"],
  handshake: {
    hostname: "club.hns-test", redirectRunning: true,
    records: [{ type: "A", at: "club.hns-test", value: "203.0.113.10" }],
  } as Web2WizardView["handshake"],
  ensMirror: ens,
});

async function wizard(page: Page, first: Web2WizardView, act?: (action: string) => Web2WizardView) {
  let view = first;
  const actions: string[] = [];
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    {
      web2: {
        snapshot: () => view,
        async send(action: string) {
          actions.push(action);
          if (!act) throw new Error("no action expected");
          return (view = act(action));
        },
      } as never,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  await page.goto(`http://127.0.0.1:${address.port}/?setup=linux-web2`);
  return {
    actions,
    show: (next: Web2WizardView) => void (view = next),
    /** The page reads again when it is seen again. */
    look: () => Promise.all([
      page.waitForResponse("**/api/web2/state"),
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    ]),
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

for (const direction of ["ltr", "rtl"] as const) {
  test.describe(`on a phone, ${direction}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, locale: direction === "rtl" ? "ar" : "en-US" });

    test("the finished page has no rows, and Settings reaches every action and comes back", async ({ page }, info) => {
      // Setup has no Arabic text. A browser that translates it also turns it around.
      await page.addInitScript((dir) => {
        document.addEventListener("DOMContentLoaded", () => { document.documentElement.dir = dir; });
      }, direction);
      const w = await wizard(page, settled());
      const layout = async (label: string) => {
        expect(await page.evaluate(setupLayoutProblems, { rail: false }), label).toEqual([]);
        await page.screenshot({ path: info.outputPath(`${label}-${direction}.png`), fullPage: true });
      };
      try {
        await finished(page);
        await expect(page.getByText("songs.example.com", { exact: true })).toBeVisible();
        await expect(page.locator("main button, main a[href]")).toHaveText(["Settings", "Open community"]);
        await layout("finished");

        // The same after a reload.
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await openSettings(page);
          await layout("settings");
          for (const [open, title] of [
            ["Replace token", "Connect storage"],
            ["Replace ElevenLabs key", "Replace ElevenLabs key"],
            ["Telegram bot @harborlightsbot", "Telegram"],
            ["Records for club.hns-test", "Handshake records"],
            ["Open harbor.eth", "harbor.eth"],
          ] as const) {
            await button(page, open).click();
            await expect(heading(page, title)).toBeVisible();
            if (title === "harbor.eth") await expect(button(page, "Check")).toBeEnabled();
            await button(page, "Back").click();
            await settings(page);
          }
          await expect(button(page, "Check storage")).toBeEnabled();
          const posting = page.getByRole("region", { name: "Posting wallet", exact: true });
          await expect(posting).toContainText("Enough for about 25,000 posts");
          await expect(posting.getByRole("button", { name: "Copy address", exact: true })).toBeEnabled();
          await expect(page.getByRole("region", { name: "Room for new posts", exact: true })).toContainText("About 24 GB left");
          await button(page, "Back").click();
          await finished(page);
        }

        // Out to the community, and back with the browser's own button.
        await page.route("https://songs.example.com/**", (route) =>
          route.fulfill({ contentType: "text/html", body: "<h1>The community</h1>" }));
        await page.getByRole("link", { name: "Open community", exact: true }).click();
        await expect(heading(page, "The community")).toBeVisible();
        await page.goBack();
        await openSettings(page);
        expect(w.actions).toEqual([]);
      } finally {
        await w.close();
      }
    });
  });
}

const waits: [string, () => Partial<Web2WizardView>, string][] = [
  ["the posting wallet is low", () => ({ postingWallet: { ...wallet, balance: { posts: 0, low: true, waitingSongs: 2 } } }), "Add funds. 2 posts are waiting."],
  ["there is little room for posts", () => ({ postRoom: { left: 3 * GB, low: true, live: false } }), "About 3 GB left, then new posts stop."],
  ["Filebase refused the key", () => ({ mediaStorage: { state: "saved", generation: 1, observation: { outcome: "declined", checkedAt: 1 } } }), "Key declined by Filebase."],
  ["Filebase did not answer the last check", () => ({ mediaStorage: { state: "saved", generation: 1, observation: { outcome: "unavailable", checkedAt: 1 } } }), "Couldn’t reach Filebase. Try again."],
  ["ElevenLabs refused the key", () => ({ speechCredential: { state: "saved", generation: 1, observation: { outcome: "unavailable", checkedAt: 2 }, definitiveObservation: { outcome: "declined", checkedAt: 1 } } }), "ElevenLabs"],
  ["the Handshake name does not run", () => ({ handshake: { ...settled().handshake!, redirectRunning: false } }), "Not running"],
  ["the .eth name is not published", () => ({ ensMirror: { ...ens, state: "idle", ipns: null, published: null } }), "Not published"],
  ["the .eth name points elsewhere", () => ({ ensMirror: { ...ens, check: { outcome: "elsewhere", checkedAt: 1 } } }), "Needs attention"],
  ["the .eth name is switched off", () => ({ ensMirror: null, ensMirrorDown: true }), "This server isn’t set up for ENS."],
];
for (const [name, part, message] of waits) {
  test(`setup opens Settings while ${name}`, async ({ page }) => {
    const waiting = { ...settled(), ...part() };
    const w = await wizard(page, waiting);
    try {
      await settings(page);
      await expect(page.getByText(message)).toBeVisible();
      // The owner has seen it, so leaving stays possible. Opening setup again shows it again.
      await button(page, "Back").click();
      await finished(page);
      await w.look();
      await finished(page);
      await page.reload();
      await settings(page);
      await expect(page.getByText(message)).toBeVisible();
      w.show(settled());
      await page.reload();
      await finished(page);
    } finally {
      await w.close();
    }
  });
}

test("what passes by itself keeps the finished page, and its row still says so", async ({ page }) => {
  const w = await wizard(page, {
    ...settled(),
    postingWallet: { ...wallet, feesTooHigh: true },
  });
  try {
    await openSettings(page);
    await expect(page.getByText("Network fees are too high.")).toBeVisible();
    w.show({ ...settled(), postingWallet: { ...wallet, balance: undefined } });
    await page.reload();
    await openSettings(page);
    await expect(page.getByText("Couldn’t read the balance.")).toBeVisible();
  } finally {
    await w.close();
  }
});

test("a wallet that runs low opens Settings on an open page, which then stays, and each new shortage counts", async ({ page }) => {
  const low = { ...settled(), postingWallet: { ...wallet, balance: { posts: 12, low: true } } };
  const w = await wizard(page, settled());
  try {
    await finished(page);
    for (const time of ["first", "second"]) {
      w.show(low);
      await w.look();
      await settings(page);
      await expect(page.getByText("Add funds. About 12 posts left.")).toBeVisible();
      w.show(settled());
      await w.look();
      await expect(page.getByText("Enough for about 25,000 posts"), time).toBeVisible();
      await settings(page);
      await button(page, "Back").click();
      await finished(page);
    }
  } finally {
    await w.close();
  }
});

test("setup that finishes here shows the finished page, also with a .eth name still to publish", async ({ page }) => {
  const live = { ...settled(), ensMirror: { ...ens, state: "idle", ipns: null, published: null } as typeof ens };
  const publishing = { ...live.publishing!, attached: false, live: false, pending: true };
  const w = await wizard(page, { ...live, publishing }, () => live);
  try {
    // The last approval was given; the server's answer to it finishes setup.
    await finished(page);
    expect(w.actions).toEqual(["publishing-reconcile"]);
    await w.look();
    await finished(page);
    await openSettings(page);
    await expect(page.getByText("Not published")).toBeVisible();
    await button(page, "Back").click();
    await finished(page);
    await page.reload();
    await settings(page);
  } finally {
    await w.close();
  }
});
