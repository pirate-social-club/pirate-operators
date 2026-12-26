// Real Chromium browser tests for Part 2 (community coin setup and Settings
// row in the paired Wizard). Runs against the built dist/ bundle, real
// createWizardServer, and real createCommunityCoinService + SQLite with an
// in-memory 6343 test chain and the wanted readPicture double. Zero MOSS
// window, zero real network or money.
import { expect, test, type Page } from "@playwright/test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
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
} from "../../../deploy/linux/community-coin-service.ts";
import {
  ensureCoinStorage,
  openExistingCoinStorage,
  type CoinStorageHandle,
} from "../../../deploy/linux/community-coin-storage.ts";
import type { Chain, Launched, Paid } from "../../../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../../../packages/community-coin/days.ts";
import {
  networks,
  TEST_CHAIN_ID,
  type Network,
} from "../../../packages/community-coin/network.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinSetup,
  type Web2CoinOwnerPort,
} from "../server/web2-coin-setup.ts";
import type { Web2ActionView, Web2Setup, Web2WizardView } from "../server/web2-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings, settingsRow } from "./web2-live.ts";

const E18 = 10n ** 18n;
const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const OWNER = "0x4444444444444444444444444444444444444444" as Address;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const dayAt = (day: number, offset = 100) => EPOCH + day * DAY + offset;

class BrowserPretendChain {
  readonly net: Network = networks.test;
  now = 100n;
  clock = dayAt(0);
  ownerDollars = 0;
  coinsPerDollar = 1_000_000;
  rpcFails = false;
  launchedResult: Launched | null = null;
  onChainSigner: Address = ("0x" + "01".repeat(20)) as Address;
  onChainPaused = false;
  signerWei = 10n ** 16n;
  held_ = new Map<string, number>();

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      this.#checkRpc();
      return address.toLowerCase() === this.onChainSigner.toLowerCase()
        ? this.signerWei
        : 0n;
    },
    getGasPrice: async () => {
      this.#checkRpc();
      return 1_000_000n;
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      this.#checkRpc();
      if (functionName === "paused") return this.onChainPaused;
      if (functionName === "signer") return this.onChainSigner;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    getContractEvents: async () => {
      this.#checkRpc();
      return [];
    },
  };

  #checkRpc() {
    if (this.rpcFails) throw new Error("HTTP request failed: timed out");
  }

  async block() {
    this.#checkRpc();
    return this.now;
  }

  async nextBlock() {
    this.#checkRpc();
    this.now++;
  }

  async time() {
    this.#checkRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    this.#checkRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      return (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n;
    }
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }

  async ethWorth(amount: bigint) {
    this.#checkRpc();
    return (Number(amount) / 1e18) * 1500;
  }

  async funds(_payer: Address, dollars: number) {
    this.#checkRpc();
    const fee = 0.6;
    const feeRoom = 1;
    const missing = Math.max(0, Math.ceil(dollars + feeRoom - this.ownerDollars));
    return {
      pay: null,
      usdm: (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n,
      eth: 0n,
      has: this.ownerDollars,
      fee,
      missing,
      most: Math.max(0, Math.floor(this.ownerDollars - feeRoom)),
    };
  }

  async estimate(dollars: number) {
    this.#checkRpc();
    return Math.round(dollars * this.coinsPerDollar);
  }

  async launch(s: {
    attempt: Hex;
    starters?: Address[];
    dollars: number;
  }) {
    this.#checkRpc();
    if (this.ownerDollars < s.dollars + 1) throw new Error("not_enough");
    const starter =
      s.starters?.find((x) => this.net.starters.includes(x)) ?? STARTER_ADDR;
    const coins = Math.round(s.dollars * this.coinsPerDollar);
    return {
      starter,
      coins,
      calls: [
        {
          to: starter,
          value: String(BigInt(Math.round(s.dollars * 100)) * 10n ** 14n),
          data: "0xdeadbeef" as Hex,
        },
      ],
    };
  }

  async launched() {
    this.#checkRpc();
    return this.launchedResult;
  }

  async look(
    _rewards: Address,
    of: Address,
    ids: readonly Hex[],
  ): Promise<{ there: number; was: (Paid | null)[] }> {
    this.#checkRpc();
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map(() => null),
    };
  }

  async dailyCeiling() {
    this.#checkRpc();
    return 1_000_000n * E18;
  }

  async leftToday() {
    this.#checkRpc();
    return 1_000_000;
  }

  completeLaunchOnChain(input: {
    attempt: Hex;
    name: string;
    symbol: string;
    coins: number;
  }) {
    this.held_.set(REWARDS_ADDR.toLowerCase(), input.coins);
    this.launchedResult = {
      starter: STARTER_ADDR,
      attempt: input.attempt,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: input.name,
      symbol: input.symbol,
      at: this.clock,
    };
  }
}

async function makeBrowserHarness(options: {
  mode: "none" | "degraded" | "live-service";
}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wizard-coin-browser-")));
  await chmod(dir, 0o700);
  const chain = new BrowserPretendChain();
  let storageHandle: CoinStorageHandle | null = null;
  let coinService: ReturnType<typeof createCommunityCoinService> | null = null;
  let coinPort: Web2CoinOwnerPort | undefined;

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
          chain: chain as unknown as Chain,
          beforeSend: hooks.beforeSend,
        });
      },
      estimateWithoutStorage: (dollars, perDay, streak) =>
        createCoinEstimator(networks.test, chain as unknown as Chain)(
          dollars,
          perDay,
          streak,
        ),
    });
    coinPort = {
      ...coinService.owner,
      async readPicture(hash: string) {
        return storageHandle?.readPicture(hash) ?? null;
      },
    };
  }

  const coinSetup = createWeb2CoinSetup(coinPort);
  let coinCache = await coinSetup.readSafe();
  const actions: string[] = [];

  const snapshot = (): Web2WizardView =>
    liveView({
      activation: { live: true } as Web2WizardView["activation"],
      coin: coinCache,
    });

  const web2 = {
    snapshot,
    async refreshCoin() {
      if (coinSetup.configured) coinCache = await coinSetup.readSafe();
    },
    readCoinPicture: (hash: string) => coinSetup.readPicture(hash),
    async send(action: string, payload: unknown): Promise<Web2ActionView> {
      actions.push(action);
      if (!action.startsWith("coin-")) {
        throw new Error(`unexpected action ${action}`);
      }
      const outcome = await coinSetup.act(action, payload);
      coinCache = await coinSetup.readSafe();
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
    origin,
    chain,
    actions,
    ownerPort: coinPort,
    async close() {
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

  test("a degraded coin service never holds up setup or Settings and shows its error code", async ({
    page,
  }) => {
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
    } finally {
      await h.close();
    }
  });

  test("Skip keeps partial input and picture across reload; plain Skip stays Not set up", async ({
    page,
  }) => {
    const h = await makeBrowserHarness({ mode: "live-service" });
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your coin")).toBeVisible();

      // Plain Skip without editing keeps Settings at "Not set up".
      await button(page, "Skip").click();
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Not set up");

      // Reopen Coin, reject invalid picture, upload real PNG, type partial name without symbol, and Skip.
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
      await page.getByLabel("Symbol").fill("");
      await button(page, "Skip").click();

      // Settings now reads "Not finished" and persists across reload with picture served by hash.
      await expect(heading(page, "Settings")).toBeVisible();
      await expect(settingsRow(page, "Coin")).toContainText("Not finished");
      await page.reload();
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Not finished");
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Your coin")).toBeVisible();
      await expect(page.getByLabel("Name")).toHaveValue("Harbor Partial");
      await expect(page.getByLabel("Symbol")).toHaveValue("");
      const img = page.locator('img[src^="/api/web2/coin-picture/"]');
      await expect(img).toBeVisible();
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);
    } finally {
      await h.close();
    }
  });

  test("full flow: validation, estimate, real QR, polling, 90% rule, installed-site not-ready button, chain reconciliation, and live Settings", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const h = await makeBrowserHarness({ mode: "live-service" });
    const popups: string[] = [];
    page.on("popup", (popup) => popups.push(popup.url()));
    try {
      await page.goto(`${h.origin}/?setup=linux-web2`);
      await expect(heading(page, "Your coin")).toBeVisible();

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

      // Daily rewards estimate and streak toggle.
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

      // Layout check at desktop and phone widths.
      for (const [width, height, rail] of [
        [1440, 900, true],
        [390, 844, false],
      ] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail })).toEqual([]);
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      // Partial deposit updates heading and wallet balance via polling.
      h.chain.ownerDollars = 20;
      await expect(heading(page, "Add $31")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("$20.00", { exact: true })).toBeVisible();

      // Back -> lower amount to $10 (covered) goes straight to Create your coin.
      await button(page, "Back").click();
      await expect(heading(page, "Daily rewards")).toBeVisible();
      await page.getByLabel("You put in").fill("$10");
      await button(page, "Continue").click();
      await expect(heading(page, "Create your coin")).toBeVisible();
      await expect(page.getByText("$10.00", { exact: true })).toBeVisible();

      // Back -> restore $50 -> Add $31 -> $46 arrives after asking -> 90% rule freezes $45.00.
      await button(page, "Back").click();
      await page.getByLabel("You put in").fill("$50");
      await button(page, "Continue").click();
      await expect(heading(page, "Add $31")).toBeVisible();
      h.chain.ownerDollars = 46;
      await expect(heading(page, "Create your coin")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("$45.00", { exact: true })).toBeVisible();
      await expect(page.getByText("45 million $HARBOR", { exact: true })).toBeVisible();
      await expect(page.getByText("About $0.60", { exact: true })).toBeVisible();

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

      // Simulate an attempt prepared and confirmed on chain; reloading reconciles straight to live.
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
      h.chain.completeLaunchOnChain({
        attempt: prepared.attempt,
        name: "Harbor Lights",
        symbol: "HARBOR",
        coins: prepared.coins,
      });
      h.chain.signerWei = 0n;

      await page.reload();
      await expect(heading(page, "HARBOR is live")).toBeVisible({ timeout: 10_000 });
      await expect(
        page.getByText("45 million coins for your members", { exact: true }),
      ).toBeVisible();
      await button(page, "Done").click();
      await expect(heading(page, "Your community is live")).toBeVisible();

      // Settings row now says Live and opens CoinSettingsPage with fee account warning + rule update.
      await openSettings(page);
      await expect(settingsRow(page, "Coin")).toContainText("Live");
      await settingsRow(page, "Coin").click();
      await expect(heading(page, "Coin")).toBeVisible();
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
      // Clicking Save scrolled the 720px desktop viewport down; check phone layout from the top.
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("Arabic (?lang=ar) renders RTL coin setup and Settings with clean phone layout", async ({
    page,
  }) => {
    const h = await makeBrowserHarness({ mode: "live-service" });
    h.chain.ownerDollars = 60;
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${h.origin}/?setup=linux-web2&lang=ar`);
      await expect(heading(page, "عملتك")).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await page.getByLabel("الاسم").fill("أضواء الميناء");
      await page.getByLabel("الرمز").fill("HARBOR");
      await button(page, "متابعة").click();
      await expect(heading(page, "المكافآت اليومية")).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await button(page, "متابعة").click();
      await expect(heading(page, "أنشئ عملتك")).toBeVisible();
      await button(page, "موافقة").click();
      await expect(
        page.getByText("هذه الخطوة غير جاهزة بعد. لم يُدفع شيء.", {
          exact: true,
        }),
      ).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await button(page, "Back").click();
      await button(page, "تخطّي").click();
      await expect(heading(page, "Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "العملة")).toContainText("غير مكتملة");
    } finally {
      await h.close();
    }
  });
});
