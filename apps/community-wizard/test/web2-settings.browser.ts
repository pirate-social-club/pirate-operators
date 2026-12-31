// The finished page and the Settings behind its button. Ways this can fail:
// 1. An action that only Settings has cannot be reached: on a phone, right to
//    left, after a reload, or after the browser comes back to setup.
// 2. A page opened from Settings goes back to somewhere else.
// 3. Something waits for the owner, and setup hides it behind the button.
// 4. Settings opens for what the owner cannot settle, or closes by itself.
// 5. Setup that finishes on this page does not show the finished page.
// 6. The first publishing grant ends, and the owner is sent back to Approval 3.
import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createWizardServer } from "../server/http.ts";
import type { Web2WizardView } from "../server/web2-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings, settingsRow } from "./web2-live.ts";
import { routeFirst } from "./route-first.ts";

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
  backupCopy: { at: Date.UTC(2026, 11, 25, 14, 30), overdue: false },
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
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
        await finished(page);
        await expect(page.getByText("songs.example.com", { exact: true })).toBeVisible();
        await expect(page.locator("main button, main a[href]")).toHaveText(["Settings", "Open community"]);
        await layout("finished");

        // The same after a reload.
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await openSettings(page);
          await layout("settings");
          // The styles of the older pages stop outside setup.
          expect(await page.evaluate(() => {
            const group = getComputedStyle(document.querySelector("main h2")!);
            return [getComputedStyle(document.documentElement).lineHeight, group.letterSpacing, group.marginBottom, /georgia/i.test(group.fontFamily)];
          })).toEqual(["24px", "normal", "0px", false]);
          for (const [open, title] of [
            ["club.hns-test", "Handshake records"],
            ["harbor.eth", "harbor.eth"],
            ["ElevenLabs", "Replace ElevenLabs key"],
            ["Storage", "Storage"],
            ["Telegram", "Telegram"],
            ["Posting wallet", "Posting wallet"],
            ["Room for new posts", "Room for new posts"],
            ["Backup copy", "Backup copy"],
          ] as const) {
            await settingsRow(page, open).click();
            await expect(heading(page, title)).toBeVisible();
            await layout(open.replace(/\W/g, "-"));
            if (open === "harbor.eth") await expect(button(page, "Check")).toBeEnabled();
            if (open === "Telegram") {
              await expect(page.getByText("harborlightsbot", { exact: true })).toBeVisible();
              for (const action of ["Disconnect", "Replace"]) await expect(button(page, action)).toBeEnabled();
            }
            if (open === "Storage") {
              await expect(button(page, "Check again")).toBeEnabled();
              await button(page, "Replace key").click();
              await expect(heading(page, "Connect storage")).toBeVisible();
              await button(page, "Back").click();
              await expect(heading(page, "Storage")).toBeVisible();
            }
            if (open === "Posting wallet") {
              await expect(page.locator("main")).toContainText("About 25,000 posts");
              // Shortened to read, whole to copy.
              await expect(page.getByText("0x5555…5555", { exact: true })).toBeVisible();
              await button(page, "Copy address").click();
              await expect(button(page, "address copied")).toBeVisible();
              expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(wallet.address);
            }
            if (open === "Room for new posts") await expect(page.locator("main")).toContainText("New posts are kept here.LeftAbout 24 GB");
            if (open === "Backup copy") await expect(page.locator("main")).toContainText("Last backup sent2026-12-25 14:30 UTC");
            await button(page, "Back").click();
            await settings(page);
          }
          await expect(page.getByRole("region").getByRole("button")).toHaveText([
            "club.hns-testHandshake", "harbor.ethENS",
            "ElevenLabsConnected", "StorageConnected", "Telegramharborlightsbot",
            "Posting wallet25,000 posts left", "Room for new posts24 GB left", "Backup copy2026-12-25 14:30 UTC",
          ]);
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

/** The state, the row that says so with its value, and the words on the page it opens. */
const waits: [string, () => Partial<Web2WizardView>, string, string, string][] = [
  ["the posting wallet is low", () => ({ postingWallet: { ...wallet, balance: { posts: 0, low: true, waitingSongs: 2 } } }), "Posting wallet", "Add funds", "Add funds. 2 posts are waiting."],
  ["there is little room for posts", () => ({ postRoom: { left: 3 * GB, low: true, live: false } }), "Room for new posts", "Almost full", "Get a larger disk, or posting stops."],
  ["not even a small video fits", () => ({ postRoom: { left: 32 * 1024 ** 2, low: true, live: true } }), "Room for new posts", "Full", "Full. Nobody can post or set up a new live."],
  ["only a small video fits", () => ({ postRoom: { left: 32 * 1024 ** 2 + 1, low: true, live: true } }), "Room for new posts", "Almost full", "Almost full. Nobody can post a song or set up a new live."],
  ["no song fits any more", () => ({ postRoom: { left: 100 * 1024 ** 2 - 1, low: true, live: true } }), "Room for new posts", "Almost full", "Almost full. Nobody can post a song or set up a new live."],
  ["the backup copy is older than two days", () => ({ backupCopy: { at: Date.UTC(2026, 11, 22, 14, 30), overdue: true } }), "Backup copy", "2026-12-22 14:30 UTC", "No backup for two days. Ask your server operator."],
  ["no backup copy has left after two days", () => ({ backupCopy: { overdue: true } }), "Backup copy", "None yet", "No backup for two days. Ask your server operator."],
  ["the backup copy record cannot be read", () => ({ backupCopy: { overdue: true, unreadable: true } }), "Backup copy", "Couldn’t check", "Couldn’t check the last backup. Ask your server operator."],
  ["Filebase refused the key", () => ({ mediaStorage: { state: "saved", generation: 1, observation: { outcome: "declined", checkedAt: 1 } } }), "Storage", "Needs attention", "Filebase refused the key."],
  ["Filebase did not answer the last check", () => ({ mediaStorage: { state: "saved", generation: 1, observation: { outcome: "unavailable", checkedAt: 1 } } }), "Storage", "Needs attention", "Couldn’t reach Filebase. Try again."],
  ["community files are missing from active storage", () => ({ mediaStorage: { state: "saved", generation: 1, observation: { outcome: "ok", checkedAt: 1 }, configurationMissing: true } }), "Storage", "Needs attention", "Community files aren’t confirmed in this storage yet."],
  ["ElevenLabs refused the key", () => ({ speechCredential: { state: "saved", generation: 1, observation: { outcome: "unavailable", checkedAt: 2 }, definitiveObservation: { outcome: "declined", checkedAt: 1 } } }), "ElevenLabs", "Needs attention", "ElevenLabs"],
  ["the Handshake name does not run", () => ({ handshake: { ...settled().handshake!, redirectRunning: false } }), "club.hns-test", "Not running", "Add these to your name."],
  ["the .eth name is not published", () => ({ ensMirror: { ...ens, state: "idle", ipns: null, published: null } }), "harbor.eth", "Not published", "harbor.eth"],
  ["the .eth name points elsewhere", () => ({ ensMirror: { ...ens, check: { outcome: "elsewhere", checkedAt: 1 } } }), "harbor.eth", "Needs attention", "harbor.eth"],
];
for (const [name, part, row, value, words] of waits) {
  test(`setup opens Settings while ${name}`, async ({ page }) => {
    const waiting = { ...settled(), ...part() };
    const w = await wizard(page, waiting);
    try {
      await settings(page);
      await expect(settingsRow(page, row)).toContainText(value);
      await settingsRow(page, row).click();
      await expect(page.locator("main")).toContainText(words);
      await button(page, "Back").click();
      await settings(page);
      // The owner has seen it, so leaving stays possible. Opening setup again shows it again.
      await button(page, "Back").click();
      await finished(page);
      await w.look();
      await finished(page);
      await page.reload();
      await settings(page);
      await expect(settingsRow(page, row)).toContainText(value);
      w.show(settled());
      await page.reload();
      await finished(page);
    } finally {
      await w.close();
    }
  });
}

test("setup opens Settings while the .eth name is switched off", async ({ page }) => {
  const w = await wizard(page, { ...settled(), ensMirror: null, ensMirrorDown: true });
  try {
    await settings(page);
    await expect(page.getByText("This server isn’t set up for ENS.")).toBeVisible();
  } finally {
    await w.close();
  }
});

test("an address that cannot be copied is shown whole", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  const w = await wizard(page, settled());
  try {
    await openSettings(page);
    await settingsRow(page, "Posting wallet").click();
    await expect(page.getByText("0x5555…5555", { exact: true })).toBeVisible();
    await button(page, "Copy address").click();
    await expect(page.getByRole("alert")).toContainText("Copy the address manually");
    await expect(page.getByText("0x5555…5555", { exact: true })).toHaveCount(0);
    const whole = page.getByText(wallet.address, { exact: true });
    expect((await whole.boundingBox())!.width).toBeGreaterThan(100);
  } finally {
    await w.close();
  }
});

test("what passes by itself keeps the finished page, and its row still says so", async ({ page }) => {
  const w = await wizard(page, {
    ...settled(),
    postingWallet: { ...wallet, feesTooHigh: true },
  });
  try {
    await openSettings(page);
    await expect(settingsRow(page, "Posting wallet")).toContainText("Fees too high");
    w.show({ ...settled(), postingWallet: { ...wallet, balance: undefined }, backupCopy: { overdue: false } });
    await page.reload();
    await openSettings(page);
    await expect(settingsRow(page, "Posting wallet")).toContainText("Couldn’t check");
    await expect(settingsRow(page, "Backup copy")).toContainText("None yet");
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
      await expect(settingsRow(page, "Posting wallet")).toContainText("Add funds");
      w.show(settled());
      await w.look();
      await expect(settingsRow(page, "Posting wallet"), time).toContainText("25,000 posts left");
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
    await expect(settingsRow(page, "harbor.eth")).toContainText("Not published");
    await button(page, "Back").click();
    await finished(page);
    await page.reload();
    await settings(page);
  } finally {
    await w.close();
  }
});

test("the finished page and Settings stay after the first publishing grant has ended", async ({ page }) => {
  const live = settled();
  const w = await wizard(page, { ...live, publishing: { ...live.publishing!, live: false } });
  try {
    await openSettings(page);
    await settingsRow(page, "Telegram").click();
    await expect(button(page, "Replace")).toBeEnabled();
    await expect(button(page, "Approve")).toHaveCount(0);
    expect(w.actions).toEqual([]);
  } finally {
    await w.close();
  }
});

test("Backup copy labels the row as Last backup sent in Arabic under ?lang=ar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const w = await wizard(page, settled());
  try {
    await page.goto(new URL(page.url()).origin + "/?setup=linux-web2&lang=ar");
    await openSettings(page);
    await settingsRow(page, "Backup copy").click();
    await expect(heading(page, "Backup copy")).toBeVisible();
    await expect(page.getByText("آخر نسخة احتياطية أُرسلت", { exact: true })).toBeVisible();
    await expect(page.locator("main")).toContainText("2026-12-25 14:30 UTC");
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  } finally {
    await w.close();
  }
});

for (const lang of ["en", "ar"] as const) {
  test(`Settings shows a live speech refusal in ${lang} and says nothing new when absent`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const refused = {
      ...settled(),
      speechCredential: {
        state: "saved" as const,
        generation: 1,
        observation: { outcome: "ok" as const, checkedAt: 1 },
        refusedAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
    };
    const w = await wizard(page, refused);
    try {
      if (lang === "ar") await page.goto(new URL(page.url()).origin + "/?setup=linux-web2&lang=ar");
      await settings(page);
      const rowText = lang === "ar" ? "رُفضت خدمة الكلام" : "Speech was refused";
      await expect(settingsRow(page, "ElevenLabs")).toContainText(rowText);
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await settingsRow(page, "ElevenLabs").click();
      await expect(heading(page, "Replace ElevenLabs key")).toBeVisible();
      await expect(
        page.getByText(
          lang === "ar"
            ? "رُفضت خدمة الكلام. تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، أو استبدل المفتاح."
            : "Speech was refused. Check your credits or limit at ElevenLabs first, or replace the key.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(button(page, "Check again")).toBeEnabled();
      await expect(button(page, "Save")).toBeEnabled();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      // Without refusedAt (cleared or unreadable /status), the row says nothing new.
      w.show(settled());
      await page.reload();
      await openSettings(page);
      await expect(settingsRow(page, "ElevenLabs")).toContainText("Connected");
    } finally {
      await w.close();
    }
  });
}

test("a failed Telegram disconnect on one bot never shows Try again after another window replaces it", async ({ page }) => {
  const w = await wizard(page, settled());
  try {
    await openSettings(page);
    await settingsRow(page, "Telegram").click();
    await expect(heading(page, "Telegram")).toBeVisible();
    await expect(page.getByText("harborlightsbot", { exact: true })).toBeVisible();

    // Pre-server drop on disconnecting generation 1 sets disconnectFailed for generation 1 only.
    await routeFirst(page, "**/api/web2/telegram-disconnect", (route) => route.abort("failed"));
    await button(page, "Disconnect").click();
    await expect(page.getByText("Couldn’t disconnect harborlightsbot.", { exact: true })).toBeVisible();
    await expect(button(page, "Try again")).toBeVisible();

    // Another window replaces the bot with generation 2 and focus returns to this window.
    w.show({
      ...settled(),
      telegram: { state: "connected", generation: 2, username: "@harbornightsbot" } as Web2WizardView["telegram"],
    });
    await w.look();
    await expect(page.getByText("harbornightsbot", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open in Telegram", exact: true })).toHaveAttribute(
      "href",
      "https://t.me/harbornightsbot",
    );
    await expect(button(page, "Try again")).toHaveCount(0);
    await expect(page.getByText(/Couldn’t disconnect/)).toHaveCount(0);
    await expect(button(page, "Disconnect")).toBeEnabled();
    expect(w.actions).toEqual([]);
  } finally {
    await w.close();
  }
});
