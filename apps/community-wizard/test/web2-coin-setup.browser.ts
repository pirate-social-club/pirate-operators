// Real Chromium browser tests for Part 2 (community coin setup and Settings
// row in the paired Wizard). Runs against the built dist/ bundle, real
// createWizardServer, real createWeb2CoinWizardState, and real
// createCommunityCoinService + SQLite with an identity-aware, delayed,
// single-launch 6343 test chain double. Captures full-page screenshots for
// review. Zero MOSS window, zero real network or money.
import { expect, test, type Page } from "@playwright/test";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, Hex } from "viem";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../../../deploy/linux/community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
  degradedCoinOwnerPort,
  type Web2CoinView,
} from "../../../deploy/linux/community-coin-service.ts";
import {
  coinRootPath,
  ensureCoinStorage,
  openExistingCoinStorage,
  type CoinStorageHandle,
} from "../../../deploy/linux/community-coin-storage.ts";
import { networks, TEST_CHAIN_ID } from "../../../packages/community-coin/network.ts";
import { TestCoinChain } from "../../../test/fixtures/community-coin-test-chain.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinSetup,
  createWeb2CoinWizardState,
  readStoredCoinAttemptPicture,
  verifyPreparedLaunchIdentity,
  type Web2CoinOwnerPort,
} from "../server/web2-coin-setup.ts";
import {
  createWeb2CoinUpkeep,
  type Web2CoinReturnedFound,
  type Web2CoinUpkeepOutcome,
} from "../server/web2-coin-upkeep.ts";
import type { Web2ActionView, Web2Setup, Web2WizardView } from "../server/web2-setup.ts";
import { pendingCoinAttemptStorageKey } from "../src/setup/coin-step.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings, settingsRow } from "./web2-live.ts";

const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const OWNER = "0x4444444444444444444444444444444444444444" as Address;

async function makeBrowserHarness(options: {
  mode: "none" | "degraded" | "live-service";
  withUpkeep?: boolean;
  returned?: boolean;
  hasCoinStateOnDisk?: () => Promise<boolean>;
  isLiveCoinCopied?: () => Promise<boolean>;
  checkReturnedCoinLaunch?: () => Promise<Web2CoinReturnedFound | null>;
}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wizard-coin-browser-")));
  await chmod(dir, 0o700);
  const chain = new TestCoinChain();
  let storageHandle: CoinStorageHandle | null = null;
  let coinService: ReturnType<typeof createCommunityCoinService> | null = null;
  let coinPort: Web2CoinOwnerPort | undefined;
  let actionGate: Promise<void> | null = null;
  let releaseActionGate: (() => void) | null = null;

  if (options.mode === "degraded") {
    coinPort = degradedCoinOwnerPort("coin_key_missing", "test", TEST_CHAIN_ID);
  } else if (options.mode === "live-service") {
    coinService = createCommunityCoinService({
      network: "test",
      chainId: TEST_CHAIN_ID,
      communityId: COMMUNITY_ID,
      clock: () => chain.clock,
      resolveOwner: () => OWNER,
      async getExistingStorage() {
        if (storageHandle) return storageHandle;
        storageHandle = await openExistingCoinStorage({
          wizardDirectory: dir,
          network: "test",
          chainId: TEST_CHAIN_ID,
          communityId: COMMUNITY_ID,
        });
        return storageHandle;
      },
      async ensureStorage() {
        if (storageHandle) return storageHandle;
        storageHandle = await ensureCoinStorage({
          wizardDirectory: dir,
          network: "test",
          chainId: TEST_CHAIN_ID,
          communityId: COMMUNITY_ID,
        });
        return storageHandle;
      },
      openProgram(storage, hooks) {
        chain.onChainSigner = storage.signerAddress;
        return createCoinProgramAdapter(storage, {
          net: networks.test,
          chain: chain.asChain(),
          beforeSend: hooks.beforeSend,
        });
      },
      estimateWithoutStorage: (dollars, perDay, streak) =>
        createCoinEstimator(networks.test, chain.asChain())(
          dollars,
          perDay,
          streak,
        ),
    });
    coinPort = coinService.owner;
  }

  const coinSetup = createWeb2CoinSetup(coinPort, {
    readAttemptPicture: readStoredCoinAttemptPicture(dir),
    readChainTime: async () => chain.time(),
  });
  const coinUpkeep =
    options.withUpkeep && coinPort
      ? createWeb2CoinUpkeep({
          coin: coinPort,
          ...(options.returned ? { returned: true } : {}),
          ...(options.hasCoinStateOnDisk
            ? { hasCoinStateOnDisk: options.hasCoinStateOnDisk }
            : {}),
          ...(options.isLiveCoinCopied
            ? { isLiveCoinCopied: options.isLiveCoinCopied }
            : {}),
          ...(options.checkReturnedCoinLaunch
            ? { checkReturnedCoinLaunch: options.checkReturnedCoinLaunch }
            : {}),
        })
      : null;
  const wizardCoinState = coinSetup.configured
    ? await createWeb2CoinWizardState(dir)
    : null;
  const applyWizardState = (v: Web2CoinView | null): Web2CoinView | null =>
    v && v.available && v.status !== "live" && wizardCoinState?.isStepSkipped()
      ? { ...v, stepSkipped: true }
      : v;
  let coinCache: Web2CoinView | null = null;
  if (coinUpkeep) {
    await coinUpkeep.refresh();
    coinCache = applyWizardState(coinUpkeep.rawSnapshot());
  } else {
    coinCache = applyWizardState(await coinSetup.readSafe());
  }
  const actions: string[] = [];
  const skipWaiters: Array<() => void> = [];

  const snapshot = (): Web2WizardView =>
    liveView({
      ...(options.returned ? { returned: true as const } : {}),
      selection: {
        name: "Harbor",
        origin: "https://harbor.example",
        controller: OWNER,
        publisher: ("0x" + "55".repeat(20)) as Hex,
        communityId: COMMUNITY_ID,
        installationId: ("0x" + "66".repeat(32)) as Hex,
        configurationUri: "ipfs://harbor-config",
      },
      activation: { live: true } as Web2WizardView["activation"],
      coin: applyWizardState(
        coinUpkeep ? coinUpkeep.rawSnapshot() : coinCache,
      ),
      ...(coinUpkeep ? { coinUpkeep: coinUpkeep.snapshot() } : {}),
    });

  const web2 = {
    snapshot,
    triggerCoinUpkeepRefresh() {
      if (coinUpkeep) {
        coinUpkeep.triggerRefresh();
      } else if (coinSetup.configured) {
        void coinSetup.readSafe().then((next) => {
          coinCache = applyWizardState(next);
        });
      }
    },
    readCoinPicture: (hash: string) => coinSetup.readPicture(hash),
    async send(action: string, payload: unknown): Promise<Web2ActionView> {
      actions.push(action);
      if (!action.startsWith("coin-")) {
        throw new Error(`unexpected action ${action}`);
      }
      if (
        coinUpkeep &&
        (action === "coin-delivery-pause" ||
          action === "coin-delivery-resume" ||
          action === "coin-delivery-reconcile" ||
          action === "coin-return-check")
      ) {
        let outcome: Web2CoinUpkeepOutcome;
        if (action === "coin-delivery-pause") {
          const r = await coinUpkeep.setPaused(true);
          outcome = { action, state: "paused", deliveryPaused: r.deliveryPaused };
        } else if (action === "coin-delivery-resume") {
          const r = await coinUpkeep.setPaused(false);
          outcome = { action, state: "resumed", deliveryPaused: r.deliveryPaused };
        } else if (action === "coin-delivery-reconcile") {
          const r = await coinUpkeep.reconcile();
          outcome = { action, state: "reconciled", ...r };
        } else {
          const r = await coinUpkeep.checkReturnLaunch();
          outcome = { action, state: r.returnCheck, ...r };
        }
        coinCache = applyWizardState(coinUpkeep.rawSnapshot());
        return Object.assign(snapshot(), { outcome });
      }
      if (action === "coin-skip") {
        // Persist skip in Wizard state BEFORE the coin service runs, matching web2-setup.ts.
        await wizardCoinState?.setStepSkipped(true);
      }
      if (actionGate) {
        await actionGate;
      }
      const outcome = await coinSetup.act(action, payload, {
        owner: OWNER,
        communityId: COMMUNITY_ID,
      });
      if (outcome.action === "coin-prepare-launch") {
        verifyPreparedLaunchIdentity(outcome.prepared, {
          owner: OWNER,
          communityId: COMMUNITY_ID,
        });
        await wizardCoinState?.setStepSkipped(false);
      } else if (outcome.action === "coin-keep") {
        await wizardCoinState?.setStepSkipped(false);
      }
      if (coinUpkeep) {
        await coinUpkeep.refresh(false, { fresh: true });
        coinCache = applyWizardState(coinUpkeep.rawSnapshot());
      } else {
        coinCache = applyWizardState(await coinSetup.readSafe());
      }
      if (action === "coin-skip") {
        while (skipWaiters.length) skipWaiters.shift()!();
      }
      return Object.assign(snapshot(), { outcome });
    },
    async settled() {},
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("server address unavailable");
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    dir,
    origin,
    chain,
    actions,
    ownerPort: coinPort,
    refreshUpkeep: async () => {
      if (coinUpkeep) {
        await coinUpkeep.refresh(false, { fresh: true });
        coinCache = applyWizardState(coinUpkeep.rawSnapshot());
      }
    },
    blockActions() {
      if (!actionGate) {
        actionGate = new Promise<void>((resolve) => {
          releaseActionGate = resolve;
        });
      }
    },
    unblockActions() {
      const done = releaseActionGate;
      actionGate = null;
      releaseActionGate = null;
      done?.();
    },
    waitForNextSkipSaved: () =>
      new Promise<void>((resolve) => skipWaiters.push(resolve)),
    async close() {
      const done = releaseActionGate;
      actionGate = null;
      releaseActionGate = null;
      done?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await coinService?.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

async function toggleSwitch(page: Page, name: string): Promise<void> {
  const input = page.getByRole("switch", { name });
  await expect(input).toBeAttached();
  // Kobalte Switch places a visually-hidden <input role="switch"> behind its
  // clickable control track sibling; click the visible track as a pointer user does.
  await input.locator("xpath=following-sibling::div[1]").click();
}

async function makePngBuffer(page: Page, fill: string): Promise<Buffer> {
  const b64 = await page.evaluate((color) => {
    const canvas = document.createElement("canvas");
    canvas.width = 200;
    canvas.height = 200;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 200, 200);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, fill);
  return Buffer.from(b64, "base64");
}

test.describe("Community coin setup and Settings", () => {
  test("a site without a coin behaves identically with zero coin step, row, or requests", async ({
    page,
  }) => {
    const h = await makeBrowserHarness({ mode: "none" });
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(page.getByText("Rewards", { exact: true })).toHaveCount(0);
      await expect(settingsRow(page, "Coin")).toHaveCount(0);
      expect(h.actions).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a degraded coin service never holds up setup or Settings and localizes its error code in Arabic", async ({
    page,
  }, info) => {
    const h = await makeBrowserHarness({ mode: "degraded" });
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Needs attention");
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Coin")).toBeVisible();
      await expect(page.locator('[data-error-code="coin_key_missing"]')).toBeVisible();
      await button(page, "Back").click();
      await expect(heading(page, "Settings")).toBeVisible();

      // Arabic Settings detail shows localized "رمز الخطأ:" instead of English "Error code:".
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${h.origin}/?setup=linux-web2&lang=ar`);
      await openSettings(page);
      await settingsRow(page, "العملة").click();
      await expect(page.getByText("رمز الخطأ:", { exact: false })).toBeVisible();
      await expect(page.getByText("Error code:", { exact: false })).toHaveCount(0);
      await page.screenshot({
        path: info.outputPath("coin-unavailable-ar-390.png"),
        fullPage: true,
      });
    } finally {
      await h.close();
    }
  });

  test("plain Skip holds across reload without community-coin files; emptied fields stay empty across reload", async ({
    page,
  }) => {
    const h = await makeBrowserHarness({ mode: "live-service" });
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your coin")).toBeVisible();

      // Plain Skip leaves immediately, stays skipped after reload, and creates zero files under community-coin/.
      const plainSaved = h.waitForNextSkipSaved();
      await button(page, "Skip").click();
      await expect(heading(page, "Your community is live")).toBeVisible();
      await plainSaved;
      await expect(lstat(coinRootPath(h.dir))).rejects.toThrow(/ENOENT/);

      await page.reload();
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Not set up");

      // Reopen Coin, reject invalid picture, upload PNG, save a full draft, then go back,
      // clear Symbol + remove picture, and Skip: emptied fields MUST stay empty after reload.
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Your coin")).toBeVisible();
      await page.getByLabel("Upload coin picture").setInputFiles({
        name: "bad.png",
        mimeType: "image/png",
        buffer: Buffer.from("<svg/>"),
      });
      await expect(page.getByRole("alert")).toHaveText(
        "Choose a JPEG, PNG or WebP image.",
      );
      await page.getByLabel("Upload coin picture").setInputFiles({
        name: "coin.png",
        mimeType: "image/png",
        buffer: await makePngBuffer(page, "#226688"),
      });
      await expect(button(page, "Remove picture")).toBeVisible();
      await page.getByLabel("Name").fill("Harbor Partial");
      await page.getByLabel("Symbol").fill("HARBOR");
      const partialSaved = h.waitForNextSkipSaved();
      await button(page, "Skip").click();
      await expect(heading(page, "Settings")).toBeVisible();
      await expect(settingsRow(page, "Coin")).toContainText("Not finished");
      await partialSaved;

      // Verify uploaded picture serves via real coinService.owner.readPicture across reload.
      await page.reload();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Not finished");
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Your coin")).toBeVisible();
      const img = page.locator('img[src^="/api/web2/coin-picture/"]');
      await expect(img).toBeVisible();
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);

      // Save full draft (going to Daily rewards -> Continue -> Add money), then return,
      // empty Symbol + remove picture, and Skip: emptied values must stay empty on reload.
      await button(page, "Continue").click();
      await expect(heading(page, "Daily rewards")).toBeVisible();
      await button(page, "Continue").click();
      await expect(heading(page, "Add $51")).toBeVisible();
      await button(page, "Back").click();
      await button(page, "Back").click();
      await expect(heading(page, "Your coin")).toBeVisible();
      await page.getByLabel("Symbol").fill("");
      await button(page, "Remove picture").click();
      const clearedSaved = h.waitForNextSkipSaved();
      await button(page, "Skip").click();
      await expect(heading(page, "Settings")).toBeVisible();
      await clearedSaved;

      await page.reload();
      await openSettings(page);
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Your coin")).toBeVisible();
      await expect(page.getByLabel("Name")).toHaveValue("Harbor Partial");
      await expect(page.getByLabel("Symbol")).toHaveValue("");
      await expect(page.locator('img[src^="/api/web2/coin-picture/"]')).toHaveCount(0);
    } finally {
      await h.close();
    }
  });

  test("stalled service never blocks Skip or Back while saving/checking, and reload before saving finishes keeps Skip for both plain and unfinished drafts", async ({
    page,
  }) => {
    const h = await makeBrowserHarness({ mode: "live-service" });
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your coin")).toBeVisible();

      // 1. Plain Skip while service is completely stalled: leaves immediately AND
      // reloading BEFORE the stalled coin-skip finishes still stays on live!
      h.blockActions();
      const t0 = Date.now();
      await button(page, "Skip").click();
      await expect(heading(page, "Your community is live")).toBeVisible({
        timeout: 2_000,
      });
      expect(Date.now() - t0).toBeLessThan(2_000);
      await page.reload();
      await expect(heading(page, "Your community is live")).toBeVisible({
        timeout: 2_000,
      });
      h.unblockActions();

      // 2. Unfinished draft on Daily rewards: while Continue (coin-keep) is
      // stalled, Back and Skip remain enabled; clicking Skip leaves immediately
      // AND reloading BEFORE the stalled skip saves still stays dismissed!
      await h.ownerPort!.keep({
        draft: {
          name: "Harbor Lights",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      });
      await page.reload();
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Add $51")).toBeVisible();
      await button(page, "Back").click();
      await expect(heading(page, "Daily rewards")).toBeVisible();

      h.blockActions();
      await button(page, "Continue").click();
      // While Continue is saving, Skip and Back must BOTH stay enabled.
      await expect(button(page, "Skip")).toBeEnabled();
      await expect(button(page, "Back")).toBeEnabled();
      const t1 = Date.now();
      await button(page, "Skip").click();
      await expect(heading(page, "Settings")).toBeVisible({ timeout: 2_000 });
      expect(Date.now() - t1).toBeLessThan(2_000);
      // Reload BEFORE unblocking the stalled service: must stay dismissed on live!
      await page.reload();
      await expect(heading(page, "Your community is live")).toBeVisible({
        timeout: 2_000,
      });
      h.unblockActions();

      // 3. Stalled checking spinner on a saved draft: Skip exits immediately.
      await openSettings(page);
      h.blockActions();
      await settingsRow(page, "Coin").click();
      await expect(button(page, "Skip")).toBeVisible({ timeout: 2_000 });
      const t2 = Date.now();
      await button(page, "Skip").click();
      await expect(heading(page, "Settings")).toBeVisible({ timeout: 2_000 });
      expect(Date.now() - t2).toBeLessThan(2_000);
    } finally {
      h.unblockActions();
      await h.close();
    }
  });

  test("full flow: disclosures, unknown-fee guard, real QR, 90% rule, installed not-ready, two real windows, Check-again exit, late inclusion, and live Settings", async ({
    page,
    context,
  }, info) => {
    test.setTimeout(90_000);
    const h = await makeBrowserHarness({ mode: "live-service" });
    const popups: string[] = [];
    page.on("popup", (popup) => popups.push(popup.url()));
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your coin")).toBeVisible();
      await expect(
        page.getByText("Name, symbol and picture can’t be changed later.", {
          exact: true,
        }),
      ).toBeVisible();
      await page.screenshot({
        path: info.outputPath("your-coin-en-1440.png"),
        fullPage: true,
      });
      await page.setViewportSize({ width: 1280, height: 720 });

      // Validation on Your coin.
      await page.getByLabel("Name").fill("");
      await page.getByLabel("Symbol").fill("H");
      await button(page, "Continue").click();
      await expect(page.getByText("Enter a name.", { exact: true })).toBeVisible();
      await expect(
        page.getByText("2 to 10 letters or numbers.", { exact: true }),
      ).toBeVisible();

      await page.getByLabel("Name").fill("Harbor Lights");
      await page.getByLabel("Symbol").fill("harbor");
      await expect(page.getByLabel("Symbol")).toHaveValue("HARBOR");
      await page.getByLabel("Upload coin picture").setInputFiles({
        name: "harbor.png",
        mimeType: "image/png",
        buffer: await makePngBuffer(page, "#1b4d5c"),
      });
      await button(page, "Continue").click();

      // Daily rewards estimate (real days.ts = 190 days -> about 6 months) and streak toggle.
      await expect(heading(page, "Daily rewards")).toBeVisible();
      await expect(page.getByText("50 million $HARBOR", { exact: true })).toBeVisible();
      await expect(
        page.getByText("Lasts 100 daily members about 6 months", { exact: true }),
      ).toBeVisible();
      const streakSwitch = page.getByRole("switch", { name: "Streak bonus" });
      await expect(streakSwitch).toBeChecked();
      await toggleSwitch(page, "Streak bonus");
      await expect(streakSwitch).not.toBeChecked();
      await expect(
        page.getByText("Lasts 100 daily members about 16 months", { exact: true }),
      ).toBeVisible();
      await toggleSwitch(page, "Streak bonus");
      await expect(streakSwitch).toBeChecked();
      await expect(
        page.getByText("Lasts 100 daily members about 6 months", { exact: true }),
      ).toBeVisible();

      // Invalid dollar amount validation.
      await page.getByLabel("You put in").fill("$0");
      await button(page, "Continue").click();
      await expect(page.getByText("Check the amount.", { exact: true })).toBeVisible();
      await page.getByLabel("You put in").fill("$50");
      await button(page, "Continue").click();

      // Add money: real QR code (never example SVG), testnet label, Copy address button.
      await expect(heading(page, "Add $51")).toBeVisible();
      await expect(
        page.getByText("USDm or ETH on MegaETH testnet, fees included.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.getByText("0x4444…4444", { exact: true })).toBeVisible();
      await expect(page.getByText("$0.00", { exact: true })).toBeVisible();
      await expect(
        page
          .getByRole("button", { name: "Copy address", exact: true })
          .filter({ hasText: "Copy address" }),
      ).toBeVisible();
      const qr = page.getByRole("img", { name: "Your address as a QR code" });
      await expect(qr).toBeVisible();
      const qrSrc = await qr.getAttribute("src");
      expect(qrSrc?.startsWith("data:image/png;base64,")).toBe(true);
      const html = await page.content();
      expect(html.includes("coin-address-qr")).toBe(false);
      expect(html.includes("coin-harbor")).toBe(false);

      // Partial deposit updates heading and wallet balance via polling.
      h.chain.setOwnerDollars(OWNER, 20);
      await expect(heading(page, "Add $31")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("$20.00", { exact: true })).toBeVisible();

      // Pre-funded approval page: unknown estimate hides Approve and shows Couldn't check + Try again.
      await button(page, "Back").click();
      await expect(heading(page, "Daily rewards")).toBeVisible();
      await page.getByLabel("You put in").fill("$10");
      h.chain.estimateFails = true;
      await button(page, "Continue").click();
      await expect(heading(page, "Create your coin")).toBeVisible();
      await expect(
        page.getByText("Couldn’t check the latest amount or fee. Try again.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(button(page, "Approve")).toHaveCount(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: info.outputPath("create-coin-terms-unknown-390.png"),
        fullPage: true,
      });
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      h.chain.estimateFails = false;
      await button(page, "Try again").click();
      await expect(button(page, "Approve")).toBeVisible();
      await expect(page.getByText("$10.00", { exact: true })).toBeVisible();
      await expect(page.getByText("0x4444…4444", { exact: true })).toBeVisible();
      await expect(page.getByText("MegaETH testnet", { exact: true })).toBeVisible();
      await expect(
        page.getByText(
          "Name, symbol, picture, first purchase and owner can’t be changed later.",
          { exact: true },
        ),
      ).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 720 });

      // Back -> restore $50 -> Add $31 -> $46 arrives -> 90% rule freezes $45.00.
      await button(page, "Back").click();
      await page.getByLabel("You put in").fill("$50");
      await button(page, "Continue").click();
      await expect(heading(page, "Add $31")).toBeVisible();
      h.chain.setOwnerDollars(OWNER, 46);
      await expect(heading(page, "Create your coin")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("$45.00", { exact: true })).toBeVisible();
      await expect(page.getByText("45 million $HARBOR", { exact: true })).toBeVisible();
      await expect(page.getByText("About $0.60", { exact: true })).toBeVisible();
      await expect(page.getByText("0x4444…4444", { exact: true })).toBeVisible();
      await expect(page.getByText("MegaETH testnet", { exact: true })).toBeVisible();

      for (const [width, height, rail, shot] of [
        [1440, 900, true, "create-coin-en-1440.png"],
        [390, 844, false, "create-coin-en-390.png"],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => window.scrollTo(0, 0));
        expect(await page.evaluate(setupLayoutProblems, { rail })).toEqual([]);
        await page.screenshot({ path: info.outputPath(shot), fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      // Installed site: pressing Approve says this step is not ready yet and pays nothing.
      const prepareBefore = h.actions.filter((a) => a === "coin-prepare-launch").length;
      await button(page, "Approve").click();
      await expect(
        page.getByText("This step isn’t ready yet. Nothing can be paid.", {
          exact: true,
        }),
      ).toBeVisible();
      expect(popups).toEqual([]);
      expect(h.actions.filter((a) => a === "coin-prepare-launch").length).toBe(
        prepareBefore,
      );

      // Open a SECOND REAL browser window in the same context on Create your coin.
      const page2 = await context.newPage();
      try {
        await page2.goto(`${h.origin}/?setup=linux-web2`);
        await expect(heading(page2, "Create your coin")).toBeVisible({
          timeout: 10_000,
        });

        // Window 1 prepares an attempt and writes it to real localStorage: Chromium
        // fires a genuine cross-window StorageEvent into Window 2, locking Window 2
        // into read-only "Checking your coin" with NO Approve and NO Back!
        const prepared = await h.ownerPort!.prepareLaunch({
          wish: {
            name: "Harbor Lights",
            symbol: "HARBOR",
            picture: "",
            dollars: 45,
            perDay: 1000,
            streak: true,
          },
        });
        const pendingKey = pendingCoinAttemptStorageKey({
          communityId: COMMUNITY_ID,
          ownerAddress: OWNER,
        })!;
        const pendingPayload = JSON.stringify({
          attempt: prepared.attempt,
          communityId: COMMUNITY_ID,
          ownerAddress: OWNER,
          dollars: 45,
          coins: prepared.coins,
          symbol: "HARBOR",
          preparedChainTime: h.chain.clock,
        });
        await page.evaluate(
          ([k, payload]) => localStorage.setItem(k, payload),
          [pendingKey, pendingPayload],
        );
        await expect(heading(page2, "Checking your coin")).toBeVisible({
          timeout: 5_000,
        });
        await expect(button(page2, "Approve")).toHaveCount(0);
        await expect(button(page2, "Back")).toHaveCount(0);

        // Reloading Window 1 while a launch was sent does NOT reopen the setup
        // step; Settings shows "Checking" and opens "Checking your coin".
        await page.reload();
        await expect(heading(page, "Your community is live")).toBeVisible({
          timeout: 10_000,
        });
        await openSettings(page);
        await expect(settingsRow(page, "Coin")).toContainText("Checking");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({
          path: info.outputPath("coin-settings-checking-en-390.png"),
          fullPage: true,
        });
        await settingsRow(page, "Coin").click();
        await expect(heading(page, "Checking your coin")).toBeVisible({
          timeout: 15_000,
        });
        await expect(button(page, "Check again")).toBeVisible();
        await expect(button(page, "Approve")).toHaveCount(0);
        await expect(button(page, "Back")).toBeEnabled();
        expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
        await page.screenshot({
          path: info.outputPath("coin-unconfirmed-en-390.png"),
          fullPage: true,
        });
        await page.setViewportSize({ width: 1280, height: 720 });

        // Late inclusion: while chain RPC fails, Check again stays on Checking
        // your coin (showing an error code) and Back stays enabled; once the tx
        // is included late on chain, Check again settles straight into live.
        h.chain.rpcFails = true;
        await button(page, "Check again").click();
        await expect(button(page, "Back")).toBeEnabled();
        await expect(page.locator("[data-error-code]")).toBeVisible({
          timeout: 10_000,
        });
        await expect(heading(page, "Checking your coin")).toBeVisible();
        await expect(button(page, "Approve")).toHaveCount(0);

        // Clean chain answer { live: false } BEFORE 5 minutes by chain block
        // time does NOT clear the attempt: stays on Checking your coin with no Approve.
        h.chain.rpcFails = false;
        h.chain.clock += 120;
        await button(page, "Check again").click();
        await expect(
          page.getByText(
            "Not confirmed on the network yet. Check again in a moment.",
            { exact: true },
          ),
        ).toBeVisible({ timeout: 5_000 });
        await expect(heading(page, "Checking your coin")).toBeVisible();
        await expect(button(page, "Approve")).toHaveCount(0);

        // After 5 minutes by the chain's own block time with a clean { live: false },
        // Check again exits to Create your coin AND warns that an earlier approval
        // may still go through and costs only its fee.
        h.chain.clock += 180;
        await button(page, "Check again").click();
        await expect(heading(page, "Create your coin")).toBeVisible({
          timeout: 10_000,
        });
        await expect(
          page.getByText(
            "An earlier approval may still go through. Only one coin can launch; an extra transaction costs only its fee.",
            { exact: true },
          ),
        ).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
        await page.screenshot({
          path: info.outputPath("create-coin-after-wait-en-390.png"),
          fullPage: true,
        });
        await page.setViewportSize({ width: 1280, height: 720 });

        // Re-record pending attempt, simulate late inclusion on chain, and
        // confirm Check again transitions straight to "HARBOR is live".
        await page.evaluate(
          ([k, payload]) => localStorage.setItem(k, payload),
          [pendingKey, pendingPayload],
        );
        await page.reload();
        await openSettings(page);
        await expect(settingsRow(page, "Coin")).toContainText("Checking");
        await h.chain.executeLaunchCalls(prepared.calls, OWNER);
        h.chain.signerWei = 0n;
        await settingsRow(page, "Coin").click();
        await expect(heading(page, "HARBOR is live")).toBeVisible({
          timeout: 10_000,
        });
      } finally {
        await page2.close();
      }
      await expect(
        page.getByText("45 million coins for your members", { exact: true }),
      ).toBeVisible();
      await button(page, "Done").click();
      await expect(heading(page, "Settings")).toBeVisible();
      await expect(settingsRow(page, "Coin")).toContainText("Live");
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Coin")).toBeVisible();
      // Coin name and symbol stand once in Settings, not duplicated under the heading.
      await expect(page.getByText("Harbor Lights", { exact: false })).toHaveCount(1);
      await expect(
        page.getByText("Fee account is empty", { exact: true }),
      ).toBeVisible();
      await page.getByLabel("Coins a day").fill("1,500");
      await toggleSwitch(page, "Streak bonus");
      await expect(
        page.getByRole("switch", { name: "Streak bonus" }),
      ).not.toBeChecked();
      await button(page, "Save").click();
      await expect(
        page.getByText("Changes apply from tomorrow.", { exact: true }),
      ).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("coin-settings-live-en-390.png"),
        fullPage: true,
      });
    } finally {
      await h.close();
    }
  });

  test("Arabic (?lang=ar) renders RTL coin setup, approval disclosures, unconfirmed state, and live Settings cleanly", async ({
    page,
  }, info) => {
    test.setTimeout(60_000);
    const h = await makeBrowserHarness({ mode: "live-service" });
    h.chain.setOwnerDollars(OWNER, 60);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${h.origin}/?setup=linux-web2&lang=ar`);
      await expect(heading(page, "عملتك")).toBeVisible();
      await expect(
        page.getByText("لا يمكن تغيير الاسم أو الرمز أو الصورة لاحقاً.", {
          exact: true,
        }),
      ).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("your-coin-ar-390.png"),
        fullPage: true,
      });

      await page.getByLabel("الاسم").fill("أضواء الميناء");
      await page.getByLabel("الرمز").fill("HARBOR");
      await button(page, "متابعة").click();
      await expect(heading(page, "المكافآت اليومية")).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await button(page, "متابعة").click();
      await expect(heading(page, "أنشئ عملتك")).toBeVisible();
      await expect(
        page.getByText(
          "لا يمكن تغيير الاسم أو الرمز أو الصورة أو الشراء الأول أو المالك لاحقاً.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.getByText("المحفظة", { exact: true })).toBeVisible();
      await expect(page.getByText("الشبكة", { exact: true })).toBeVisible();
      await expect(
        page.getByText("\u2068أضواء الميناء\u2069 · \u2066$HARBOR\u2069", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(button(page, "موافقة")).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("create-coin-ar-390.png"),
        fullPage: true,
      });

      await button(page, "موافقة").click();
      await expect(
        page.getByText("هذه الخطوة غير جاهزة بعد. لم يُدفع شيء.", {
          exact: true,
        }),
      ).toBeVisible();

      // Unresolved pending attempt in Arabic shows Check-again screen (no Approve).
      const prepared = await h.ownerPort!.prepareLaunch({
        wish: {
          name: "أضواء الميناء",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      });
      const pendingKey = pendingCoinAttemptStorageKey({
        communityId: COMMUNITY_ID,
        ownerAddress: OWNER,
      })!;
      await page.evaluate(
        ([k, payload]) => localStorage.setItem(k, payload),
        [
          pendingKey,
          JSON.stringify({
            attempt: prepared.attempt,
            communityId: COMMUNITY_ID,
            ownerAddress: OWNER,
            dollars: 50,
            coins: prepared.coins,
            symbol: "HARBOR",
          }),
        ],
      );
      await page.reload();
      await expect(heading(page, "Your community is live")).toBeVisible({
        timeout: 10_000,
      });
      await openSettings(page);
      await expect(settingsRow(page, "العملة")).toContainText("جارٍ التحقّق");
      await settingsRow(page, "العملة").click();
      await expect(heading(page, "جارٍ التحقّق من عملتك")).toBeVisible({
        timeout: 15_000,
      });
      await expect(button(page, "تحقّق مرة أخرى")).toBeVisible();
      await expect(button(page, "موافقة")).toHaveCount(0);
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("coin-unconfirmed-ar-390.png"),
        fullPage: true,
      });

      // Confirm on chain -> Check again -> live Settings shows Arabic AddressFact & CopyButton.
      await h.chain.executeLaunchCalls(prepared.calls, OWNER);
      h.chain.signerWei = 0n;
      await button(page, "تحقّق مرة أخرى").click();
      await expect(
        page.getByRole("heading", { level: 1, name: /HARBOR.*نشطة الآن/ }),
      ).toBeVisible({ timeout: 10_000 });
      await button(page, "تم").click();
      await expect(settingsRow(page, "العملة")).toContainText("نشطة");
      await settingsRow(page, "العملة").click();
      await expect(page.getByText("محفظة المالك", { exact: true })).toBeVisible();
      await expect(page.getByText("العنوان", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "نسخ العنوان", exact: true }).first(),
      ).toBeVisible();
      await expect(page.getByText("Address", { exact: true })).toHaveCount(0);
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("coin-settings-live-ar-390.png"),
        fullPage: true,
      });
    } finally {
      await h.close();
    }
  });

  test("unified coin setup + coin upkeep: single Rewards row, live Coin Settings rules + pause/reconcile/resume + copy alert, and returned key-missing blocks setup", async ({
    page,
  }, info) => {
    // 1. Live coin with BOTH view.coin and view.coinUpkeep populated from one read:
    //    only ONE Rewards group and ONE Coin row, copy-needed alert, rules save + pause/reconcile/resume.
    let copied = false;
    const hLive = await makeBrowserHarness({
      mode: "live-service",
      withUpkeep: true,
      isLiveCoinCopied: async () => copied,
    });
    try {
      hLive.chain.setOwnerDollars(OWNER, 60);
      const prepared = await hLive.ownerPort!.prepareLaunch({
        wish: {
          name: "Harbor Lights",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      });
      await hLive.chain.executeLaunchCalls(prepared.calls, OWNER);
      await hLive.ownerPort!.confirmLaunch();
      await hLive.refreshUpkeep();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${hLive.origin}/?setup=linux-web2`);
      // copyNeededAfterLaunch opens Settings automatically with ONE Rewards group and ONE Coin row.
      await expect(heading(page, "Settings")).toBeVisible();
      await expect(page.getByText("Rewards", { exact: true })).toHaveCount(1);
      await expect(settingsRow(page, "Coin")).toHaveCount(1);
      await expect(settingsRow(page, "Coin")).toContainText("Copy needed");

      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Coin")).toBeVisible();
      await expect(page.getByRole("alert")).toContainText(
        "The latest backup doesn’t include $HARBOR yet.",
      );
      await expect(button(page, "Save")).toBeVisible();
      await expect(button(page, "Pause payments")).toBeVisible();
      await expect(button(page, "Check chain")).toBeVisible();

      // Pause payments, check chain, resume payments, and save daily rules on the unified page.
      await button(page, "Pause payments").click();
      await expect(button(page, "Resume payments")).toBeVisible();
      await button(page, "Check chain").click();
      await expect(
        page.getByText("Everything matches", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Harbor Lights", { exact: false })).toHaveCount(1);
      await button(page, "Resume payments").click();
      await expect(button(page, "Pause payments")).toBeVisible();

      await page.getByLabel("Coins a day").fill("1,250");
      await button(page, "Save").click();
      await expect(
        page.getByText("Changes apply from tomorrow.", { exact: true }),
      ).toBeVisible();
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("coin-settings-unified-en-390.png"),
        fullPage: true,
      });

      // Back to Settings after backup copy completes -> row says Live, Arabic layout clean.
      copied = true;
      await hLive.refreshUpkeep();
      await page.goto(`${hLive.origin}/?setup=linux-web2&lang=ar`);
      await openSettings(page);
      await expect(settingsRow(page, "العملة")).toHaveCount(1);
      await expect(settingsRow(page, "العملة")).toContainText("نشطة");
      await settingsRow(page, "العملة").click();
      await expect(button(page, "إيقاف المدفوعات مؤقتاً")).toBeVisible();
      await expect(button(page, "التحقّق من السلسلة")).toBeVisible();
      await expect(button(page, "حفظ")).toBeVisible();
      await button(page, "التحقّق من السلسلة").click();
      await expect(page.getByText("كل شيء متطابق", { exact: true })).toBeVisible();
      await expect(page.getByText("Harbor Lights", { exact: false })).toHaveCount(1);
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({
        path: info.outputPath("coin-settings-unified-ar-390.png"),
        fullPage: true,
      });
    } finally {
      await hLive.close();
    }

    // 2. Returned server with BOTH view.coin and view.coinUpkeep where chain has a launch
    //    and local key is missing: setup NEVER auto-opens; Settings opens with Key missing
    //    and opens CoinUpkeepPage without any setup or second-launch action.
    const hReturned = await makeBrowserHarness({
      mode: "live-service",
      withUpkeep: true,
      returned: true,
      checkReturnedCoinLaunch: async () => ({
        address: "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
        rewards: "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
        starter: networks.test.starters[0]!,
        signer: "0x1212121212121212121212121212121212121212",
        name: "Harbor Lights",
        symbol: "HARBOR",
        launchedAt: 1_793_552_400,
      }),
    });
    try {
      await page.goto(`${hReturned.origin}/?setup=linux-web2`);
      await expect(heading(page, "Settings")).toBeVisible();
      await expect(page.getByText("Rewards", { exact: true })).toHaveCount(1);
      await expect(settingsRow(page, "Coin")).toHaveCount(1);
      await expect(settingsRow(page, "Coin")).toContainText("Key missing");
      await settingsRow(page, "Coin").click();
      await expect(
        heading(page, "Coin found, its key is missing"),
      ).toBeVisible();
      await expect(button(page, "Continue")).toHaveCount(0);
      await expect(button(page, "Pause payments")).toHaveCount(0);
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    } finally {
      await hReturned.close();
    }

    // 3. Returned server without coin files during a chain outage offers "Try again"
    //    and unlocks setup once the chain recovers without needing a restart.
    let returnChainUp = false;
    const hOutage = await makeBrowserHarness({
      mode: "live-service",
      withUpkeep: true,
      returned: true,
      hasCoinStateOnDisk: async () => false,
      checkReturnedCoinLaunch: async () => {
        if (!returnChainUp) throw new Error("rpc_down");
        return null;
      },
    });
    try {
      await page.goto(`${hOutage.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Not set up");
      await settingsRow(page, "Coin").click();
      await expect(button(page, "Try again")).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
      returnChainUp = true;
      await button(page, "Try again").click();
      await expect(heading(page, "Your coin")).toBeVisible({ timeout: 10_000 });
    } finally {
      await hOutage.close();
    }

    // 4. Browser without Web Locks API withholds Approve and shows one line
    //    saying to use another browser.
    const hNoLock = await makeBrowserHarness({ mode: "live-service" });
    hNoLock.chain.setOwnerDollars(OWNER, 60);
    const noLockPage = await page.context().newPage();
    try {
      await noLockPage.addInitScript(() => {
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: undefined,
        });
      });
      await noLockPage.setViewportSize({ width: 390, height: 844 });
      await noLockPage.goto(`${hNoLock.origin}/?setup=linux-web2`);
      await expect(heading(noLockPage, "Your coin")).toBeVisible();
      await button(noLockPage, "Continue").click();
      await expect(heading(noLockPage, "Daily rewards")).toBeVisible();
      await button(noLockPage, "Continue").click();
      await expect(heading(noLockPage, "Create your coin")).toBeVisible();
      await expect(
        noLockPage.getByText("Use another browser to create your coin.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(button(noLockPage, "Approve")).toHaveCount(0);
      await expect(button(noLockPage, "Try again")).toHaveCount(0);
      expect(await noLockPage.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await noLockPage.screenshot({
        path: info.outputPath("create-coin-no-lock-en-390.png"),
        fullPage: true,
      });
    } finally {
      await noLockPage.close();
      await hNoLock.close();
    }
  });
});
