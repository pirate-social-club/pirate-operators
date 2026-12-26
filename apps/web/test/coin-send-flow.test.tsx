// Component tests for Part 4a community coin Send (Earlier send, Checking,
// Sent, Not sent), per-device seen/recovery storage, coin-scoped Very palm
// scan apart from Rewards, Arabic RTL, and no MOSS opening without a double.
import { render, type JSX } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CoinWalletResponse,
  CommunityCoinCapability,
} from "../src/api-contract.ts";
import {
  ZERO_HASH,
  readStoredCoinSend,
  type CoinSendApprover,
  type CoinSendRecordView,
  type CoinSendStatusResponse,
  type CoinSendStorageLike,
} from "../src/wallet/coin-send-model.ts";
import { MemberWallet } from "../src/wallet/member-wallet.tsx";

const ADDRESS = "0xfa170000000000000000000000000000000014b1";
const COIN_ADDR = "0x0000000000000000000000000000000000000101";
const REWARDS_ADDR = "0x0000000000000000000000000000000000000102";
const CONTRACT_ADDR = "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830";
const RECIPIENT = "0x7a3f00000000000000000000000000000000c21d";
const PICTURE_HASH = "e".repeat(64);
const LINE_HASH = "0x" + "11".repeat(32);
const WHAT_1 = "0x" + "aa".repeat(32);
const WHAT_2 = "0x" + "bb".repeat(32);
const TX_HASH_1 = "0x" + "cc".repeat(32);

const liveCoin: CommunityCoinCapability = {
  name: "Harbor Lights",
  symbol: "HARBOR",
  pictureHash: PICTURE_HASH,
  dailyMin: 1_000,
  dailyMax: 2_000,
  streakEnabled: true,
};

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

function mount(ui: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(ui, host));
  return host;
}

async function flushUi(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeMemoryStorage(): CoinSendStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

function makeWallet(
  overrides: Partial<Extract<CoinWalletResponse, { live: true }>> = {},
): Extract<CoinWalletResponse, { live: true }> {
  return {
    live: true,
    network: "test",
    chainId: 6343,
    coin: {
      address: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: "Harbor Lights",
      symbol: "HARBOR",
      pictureHash: PICTURE_HASH,
      launchedAt: 1_793_552_450,
      perDay: 1_000,
      streakEnabled: true,
      dailyMin: 1_000,
      dailyMax: 2_000,
      leastSwap: 10_000,
      paused: false,
      deliveryPaused: false,
    },
    wallet: ADDRESS,
    checkedWallet: ADDRESS,
    scanned: true,
    hasEarned: true,
    streak: {
      days: 4,
      doneToday: true,
      nextBonus: { day: 7, coins: 5_000 },
      week: [true, true, true, true, false, false, false],
    },
    history: [
      { day: 10, activity: "study", coins: 1_300, bonus: 0, ago: 0 },
    ],
    coins: 48_000,
    coinWorthUsd: 0.05,
    usdm: "12.4",
    eth: "0.002",
    ethWorthUsd: 3.05,
    ready: { coins: 48_000, moreTomorrow: false, reason: "ok" },
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<CoinSendRecordView> = {},
): CoinSendRecordView {
  return {
    press: "press-1",
    status: "checking",
    chainId: 6343,
    contract: CONTRACT_ADDR,
    line: LINE_HASH,
    wallet: ADDRESS,
    to: RECIPIENT,
    amount: 5_000,
    before: ZERO_HASH,
    what: WHAT_1,
    until: 1_794_000_120,
    calls: [
      { to: CONTRACT_ADDR, value: "0", data: "0x1234" },
      { to: COIN_ADDR, value: "0", data: "0x5678" },
    ],
    txHash: null,
    sentAt: null,
    resultBlock: null,
    finalized: false,
    changedFrom: null,
    ...overrides,
  };
}

function makeStatus(
  overrides: Partial<CoinSendStatusResponse> = {},
): CoinSendStatusResponse {
  return {
    chainId: 6343,
    contract: CONTRACT_ADDR,
    line: LINE_HASH,
    open: null,
    press: null,
    recent: [],
    lastHash: ZERO_HASH,
    last: null,
    ...overrides,
  };
}

function findButton(root: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function openCoinDetail(host: HTMLElement) {
  const coinRow = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("HARBOR"),
  );
  expect(coinRow).toBeDefined();
  coinRow!.click();
  await flushUi();
}

test("coin-only Send flow: Checking -> dropped MOSS answer still settles to Sent via look(), refreshes backdrop, and marks seen on Done", async () => {
  const storage = makeMemoryStorage();
  let balance = 48_000;
  let statusCalls = 0;
  let settledOnChain = false;
  let storedPress: CoinSendRecordView | null = null;
  const pressBodies: Record<string, unknown>[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") {
      return Response.json(
        makeWallet({
          coins: balance,
          coinWorthUsd: balance === 48_000 ? 0.05 : 0.04,
          ready: { coins: balance, moreTomorrow: false, reason: "ok" },
        }),
      );
    }
    if (url === "/api/coin/transfers") {
      return Response.json({ transfers: [] });
    }
    if (url === "/api/coin/send/status") {
      statusCalls++;
      if (!storedPress) return Response.json(makeStatus());
      if (settledOnChain) {
        const done = {
          ...storedPress,
          status: "sent" as const,
          calls: [],
          txHash: TX_HASH_1,
          sentAt: 1_794_000_050,
          resultBlock: "200",
        };
        return Response.json(
          makeStatus({
            press: done,
            lastHash: done.what,
            last: {
              what: done.what,
              to: done.to,
              amount: done.amount,
              at: done.sentAt,
              txHash: TX_HASH_1,
              blockNumber: "200",
            },
          }),
        );
      }
      return Response.json(makeStatus({ open: storedPress, press: storedPress }));
    }
    if (url === "/api/coin/send/press") {
      pressBodies.push(body);
      storedPress = makeRecord({
        press: String(body.press),
        to: String(body.to),
        amount: Number(body.amount),
      });
      return Response.json(storedPress);
    }
    return new Response("not found", { status: 404 });
  });

  // MOSS double DROPS its answer (throws) after submitting on-chain:
  // look() (/api/coin/send/status) must be the sole judge!
  let releaseChain!: () => void;
  const approver = vi.fn<CoinSendApprover>(async () => {
    await new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    throw new Error("moss_answer_lost");
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendApprover={approver}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);

  // Open Send -> coin-only form (no ETH, no USDm, no Swap).
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("HARBOR");
  expect(dialog.textContent).not.toContain("USDm");
  expect(dialog.textContent).not.toContain("Choose token");
  expect(findButton(dialog, "Next")?.disabled).toBe(true);

  const inputs = [...dialog.querySelectorAll("input")];
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5,000");
  await flushUi();
  expect(findButton(dialog, "Next")?.disabled).toBe(false);
  findButton(dialog, "Next")!.click();
  await flushUi();

  // Review screen shows exact coin amount and details.
  expect(dialog.textContent).toContain("5,000 $HARBOR");
  expect(dialog.textContent).toContain("MegaETH");
  expect(dialog.textContent).toContain("Less than $0.01");

  // Press Send -> Checking this send (no Check again, no Cancel).
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(approver).toHaveBeenCalledTimes(1);
  expect(dialog.textContent).toContain("Checking this send");
  expect(dialog.textContent).toContain("Takes up to 2 minutes. You can close this.");
  expect(findButton(dialog, "Close")).toBeDefined();
  expect(findButton(dialog, "Check again")).toBeUndefined();
  expect(findButton(dialog, "Cancel")).toBeUndefined();

  // Recovery tuple persisted BEFORE/at handoff.
  const persistedDuringCheck = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
  expect(persistedDuringCheck.activePress?.what).toBe(WHAT_1);
  expect(persistedDuringCheck.seen).toBe(ZERO_HASH);

  // Even after the MOSS double drops/throws, sheet stays on Checking until chain confirms!
  releaseChain();
  await new Promise((r) => setTimeout(r, 30));
  await flushUi();
  expect(dialog.textContent).toContain("Checking this send");
  expect(statusCalls).toBeGreaterThanOrEqual(2);

  // Chain confirms -> settles to Sent and refreshes backdrop balance to 43,000!
  settledOnChain = true;
  balance = 43_000;
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();

  expect(dialog.textContent).toContain("Sent");
  expect(dialog.textContent).toContain("5,000 $HARBOR to 0x7a3f…c21d");
  expect(findButton(dialog, "Done")).toBeDefined();
  expect(findButton(dialog, "New send")).toBeDefined();
  expect(host.textContent).toContain("43,000");

  // Done marks seen on this device and closes the sheet.
  findButton(dialog, "Done")!.click();
  await flushUi();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  const afterDone = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
  expect(afterDone.seen).toBe(WHAT_1);
  expect(afterDone.activePress).toBeNull();
});

test("closing during Checking loses nothing; reopening recovers via activePress and settles to Not sent with Try again using a fresh press number", async () => {
  const storage = makeMemoryStorage();
  let expired = false;
  let storedPress: CoinSendRecordView | null = null;
  const seenStatusRecoveries: unknown[] = [];
  const pressIds: string[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") return Response.json(makeWallet());
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      if (body.recovery) seenStatusRecoveries.push(body.recovery);
      if (!storedPress) return Response.json(makeStatus());
      if (expired) {
        return Response.json(
          makeStatus({
            press: { ...storedPress, status: "not_sent", calls: [] },
          }),
        );
      }
      return Response.json(makeStatus({ open: storedPress, press: storedPress }));
    }
    if (url === "/api/coin/send/press") {
      pressIds.push(String(body.press));
      storedPress = makeRecord({
        press: String(body.press),
        what: pressIds.length === 1 ? WHAT_1 : WHAT_2,
        to: String(body.to),
        amount: Number(body.amount),
      });
      return Response.json(storedPress);
    }
    return new Response("not found", { status: 404 });
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendApprover={async () => {}}
      coinSendPollMs={20}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);

  // Start a send -> Checking this send -> press Close.
  findButton(host, "Send")!.click();
  await flushUi();
  let dialog = document.body.querySelector('[role="dialog"]')!;
  const inputs = [...dialog.querySelectorAll("input")];
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(dialog.textContent).toContain("Checking this send");

  findButton(dialog, "Close")!.click();
  await flushUi();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();

  // Reopen Send -> returns straight to Checking this send with recovery tuple!
  findButton(host, "Send")!.click();
  await flushUi();
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Checking this send");
  expect(seenStatusRecoveries.length).toBeGreaterThan(0);

  // Window expires without mining -> Not sent!
  expired = true;
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();
  expect(dialog.textContent).toContain("Not sent");
  expect(dialog.textContent).toContain("Your 5,000 $HARBOR didn’t move.");
  expect(findButton(dialog, "Try again")).toBeDefined();
  expect(findButton(dialog, "Cancel")).toBeDefined();

  // Try again returns to the form and starts a fresh press ID!
  findButton(dialog, "Try again")!.click();
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  expired = false;
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(pressIds.length).toBe(2);
  expect(pressIds[1]).not.toBe(pressIds[0]);
});

test("Screen 1 Sent earlier on a second device: Close keeps unseen, New send marks seen and opens form (English and Arabic RTL)", async () => {
  const nowMs = new Date(2026, 11, 26, 16, 0, 0).getTime();
  const sentAtSec = Math.floor(new Date(2026, 11, 26, 14, 20, 0).getTime() / 1000);
  const storageEn = makeMemoryStorage();
  const statusWithEarlier = makeStatus({
    lastHash: WHAT_1,
    last: {
      what: WHAT_1,
      to: RECIPIENT,
      amount: 5_000,
      at: sentAtSec,
      txHash: TX_HASH_1,
      blockNumber: "199",
    },
  });

  const makeFetcher = () =>
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/coin/wallet") return Response.json(makeWallet());
      if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
      if (url === "/api/coin/send/status") return Response.json(statusWithEarlier);
      return new Response("not found", { status: 404 });
    });

  // English device
  const hostEn = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={makeFetcher()}
      coinSendApprover={async () => {}}
      coinSendNowMs={() => nowMs}
      coinSendStorage={storageEn}
      csrf="csrf-token"
      locale="en"
    />
  ));
  await flushUi();
  await openCoinDetail(hostEn);
  findButton(hostEn, "Send")!.click();
  await flushUi();

  let dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sent earlier");
  expect(dialog.textContent).toContain(
    "5,000 $HARBOR to 0x7a3f…c21d · Today, 14:20",
  );
  // Close does NOT mark seen.
  findButton(dialog, "Close")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storageEn).seen).toBe(ZERO_HASH);

  // Reopen still shows Sent earlier; New send marks seen and opens form.
  findButton(hostEn, "Send")!.click();
  await flushUi();
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sent earlier");
  findButton(dialog, "New send")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storageEn).seen).toBe(WHAT_1);
  expect(findButton(dialog, "Next")).toBeDefined();
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();

  // Arabic RTL device: Sent earlier -> New send -> Checking -> Not sent (exact TEXTS.md Arabic copy)
  const storageAr = makeMemoryStorage();
  let arPress: CoinSendRecordView | null = null;
  let arNotSent = false;
  const arFetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") return Response.json(makeWallet());
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      if (arPress) {
        return Response.json(
          makeStatus({
            open: arNotSent ? null : arPress,
            press: arNotSent ? { ...arPress, status: "not_sent", calls: [] } : arPress,
            lastHash: WHAT_1,
          }),
        );
      }
      return Response.json(statusWithEarlier);
    }
    if (url === "/api/coin/send/press") {
      arPress = makeRecord({
        press: String(body.press),
        to: String(body.to),
        amount: Number(body.amount),
      });
      return Response.json(arPress);
    }
    return new Response("not found", { status: 404 });
  });
  const hostAr = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={arFetcher}
      coinSendApprover={async () => {}}
      coinSendNowMs={() => nowMs}
      coinSendPollMs={15}
      coinSendStorage={storageAr}
      csrf="csrf-token"
      locale="ar"
    />
  ));
  await flushUi();
  await openCoinDetail(hostAr);
  findButton(hostAr, "إرسال")!.click();
  await flushUi();
  const dialogAr = document.body.querySelector('[role="dialog"]')!;
  expect(
    dialogAr.getAttribute("dir") === "rtl" ||
      dialogAr.querySelector('[dir="rtl"][lang="ar"]') !== null,
  ).toBe(true);
  expect(dialogAr.textContent).toContain("تم الإرسال سابقاً");
  expect(dialogAr.textContent).toContain(
    "\u20685,000 $HARBOR\u2069 إلى \u20680x7a3f…c21d\u2069 · اليوم، \u206814:20\u2069",
  );
  expect(findButton(dialogAr, "إرسال جديد")).toBeDefined();
  expect(findButton(dialogAr, "إغلاق")).toBeDefined();

  // New send -> form -> review -> Checking (Arabic) -> Not sent (Arabic)
  findButton(dialogAr, "إرسال جديد")!.click();
  await flushUi();
  const arInputs = [...dialogAr.querySelectorAll("input")];
  setInputValue(arInputs[0]!, RECIPIENT);
  setInputValue(arInputs[1]!, "5000");
  await flushUi();
  findButton(dialogAr, "التالي")!.click();
  await flushUi();
  findButton(dialogAr, "إرسال \u20685,000 $HARBOR\u2069")!.click();
  await flushUi();
  expect(dialogAr.textContent).toContain("جارٍ التحقّق من هذا الإرسال");
  expect(dialogAr.textContent).toContain(
    "يستغرق حتى دقيقتين. يمكنك إغلاق هذه النافذة.",
  );
  expect(findButton(dialogAr, "إغلاق")).toBeDefined();
  expect(findButton(dialogAr, "إلغاء")).toBeUndefined();

  arNotSent = true;
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();
  expect(dialogAr.textContent).toContain("لم يتم الإرسال");
  expect(dialogAr.textContent).toContain(
    "لم يتحرّك رصيدك من \u20685,000 $HARBOR\u2069.",
  );
  expect(findButton(dialogAr, "حاول مرة أخرى")).toBeDefined();
  expect(findButton(dialogAr, "إلغاء")).toBeDefined();
});

test("unscanned member hitting palm_scan_needed completes coin-scoped Very palm scan apart from Rewards and resumes Send automatically", async () => {
  const storage = makeMemoryStorage();
  let scanned = false;
  let palmCompleteCalls = 0;
  let sendPressCalls = 0;
  let sentOnChain = false;
  let storedPress: CoinSendRecordView | null = null;

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") {
      return Response.json(
        makeWallet({
          scanned,
          checkedWallet: scanned ? ADDRESS : null,
        }),
      );
    }
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      if (!storedPress) return Response.json(makeStatus());
      if (sentOnChain) {
        return Response.json(
          makeStatus({
            press: {
              ...storedPress,
              status: "sent",
              calls: [],
              txHash: TX_HASH_1,
              sentAt: 1_794_000_050,
            },
            lastHash: storedPress.what,
          }),
        );
      }
      return Response.json(makeStatus({ open: storedPress, press: storedPress }));
    }
    if (url === "/api/coin/send/press") {
      sendPressCalls++;
      if (!scanned) {
        return Response.json({ error: "palm_scan_needed" }, { status: 409 });
      }
      storedPress = makeRecord({
        press: String(body.press),
        to: String(body.to),
        amount: Number(body.amount),
      });
      return Response.json(storedPress);
    }
    if (url === "/api/coin/palm/intents") {
      return Response.json({
        alreadyScanned: false,
        wallet: ADDRESS,
        intent: {
          intent_id: "coin-intent-1",
          state: "pending",
          expires_at: Date.now() + 300_000,
          launch_url:
            "veros://verify?sessionId=s1&key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%3D&action=verify",
        },
      });
    }
    if (url === "/api/coin/palm/intents/coin-intent-1/complete") {
      palmCompleteCalls++;
      if (palmCompleteCalls === 1) {
        return Response.json({
          scanned: false,
          wallet: ADDRESS,
          intent: {
            intent_id: "coin-intent-1",
            state: "pending",
            expires_at: Date.now() + 300_000,
            launch_url:
              "veros://verify?sessionId=s1&key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%3D&action=verify",
          },
        });
      }
      scanned = true;
      return Response.json({
        scanned: true,
        wallet: ADDRESS,
        intent: {
          intent_id: "coin-intent-1",
          state: "verified",
          expires_at: Date.now() + 300_000,
          launch_url: null,
        },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const approver = vi.fn<CoinSendApprover>(async () => {
    sentOnChain = true;
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendApprover={approver}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);

  findButton(host, "Send")!.click();
  await flushUi();
  let dialog = document.body.querySelector('[role="dialog"]')!;
  const inputs = [...dialog.querySelectorAll("input")];
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();

  // First press returned 409 palm_scan_needed -> Very palm sheet opened!
  expect(sendPressCalls).toBe(1);
  expect(document.body.textContent).toContain("Scan your palm");

  // Polling completes palm scan -> automatically retries the pending Send press -> Sent!
  await new Promise((r) => setTimeout(r, 80));
  await flushUi();
  expect(scanned).toBe(true);
  expect(sendPressCalls).toBe(2);
  expect(approver).toHaveBeenCalledTimes(1);
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sent");
  expect(dialog.textContent).toContain("5,000 $HARBOR to 0x7a3f…c21d");
});

test("without a MOSS double, Review never calls window.open or /api/coin/send/press", async () => {
  const storage = makeMemoryStorage();
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  let pressCalls = 0;
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url === "/api/coin/wallet") return Response.json(makeWallet());
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") return Response.json(makeStatus());
    if (url === "/api/coin/send/press") {
      pressCalls++;
      return Response.json(makeRecord());
    }
    return new Response("not found", { status: 404 });
  });

  try {
    const host = mount(() => (
      <MemberWallet
        address={ADDRESS}
        coin={liveCoin}
        coinFetcher={fetcher}
        coinSendStorage={storage}
        csrf="csrf-token"
      />
    ));
    await flushUi();
    await openCoinDetail(host);
    findButton(host, "Send")!.click();
    await flushUi();
    const dialog = document.body.querySelector('[role="dialog"]')!;
    const inputs = [...dialog.querySelectorAll("input")];
    setInputValue(inputs[0]!, RECIPIENT);
    setInputValue(inputs[1]!, "5000");
    await flushUi();
    findButton(dialog, "Next")!.click();
    await flushUi();
    findButton(dialog, "Send 5,000 $HARBOR")!.click();
    await flushUi();

    expect(openSpy).not.toHaveBeenCalled();
    expect(pressCalls).toBe(0);
    expect(dialog.textContent).toContain("Couldn’t start this send right now.");
  } finally {
    openSpy.mockRestore();
  }
});

test("unclear finalized transaction shows Check your wallet’s history with tx (never Sent or Not sent), requires explicit confirmation, and unlocks sending (EN and AR)", async () => {
  const storage = makeMemoryStorage();
  const unclearRecord = makeRecord({
    press: "press-unclear",
    status: "unclear",
    what: WHAT_1,
    calls: [],
    txHash: TX_HASH_1,
    sentAt: 1_794_000_050,
    resultBlock: "155",
    finalized: true,
  });
  let phase: "checking" | "unclear" = "checking";

  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url === "/api/coin/wallet") return Response.json(makeWallet());
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      if (phase === "checking") {
        const openRec = { ...unclearRecord, status: "checking" as const, finalized: false, txHash: null };
        return Response.json(makeStatus({ open: openRec, press: openRec, recent: [openRec] }));
      }
      return Response.json(
        makeStatus({
          open: null,
          press: unclearRecord,
          recent: [unclearRecord],
          lastHash: WHAT_1,
          last: {
            what: WHAT_1,
            to: null,
            amount: null,
            at: 1_794_000_050,
            txHash: TX_HASH_1,
            blockNumber: "155",
            unclear: true,
          },
        }),
      );
    }
    return new Response("not found", { status: 404 });
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
      locale="en"
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();

  // Checking -> unclear after finality.
  phase = "unclear";
  await new Promise((r) => setTimeout(r, 50));
  await flushUi();

  let dialog = document.body.querySelector('[role="dialog"]')!;
  const stateEl = dialog.querySelector('[data-coin-send-state="unclear"]');
  expect(stateEl).not.toBeNull();
  expect(stateEl?.getAttribute("data-coin-send-tx")).toBe(TX_HASH_1);
  expect(dialog.textContent).toContain("Check your wallet’s history");
  expect(dialog.textContent).toContain("Transaction 0xcccc…cccc");
  expect(dialog.textContent).not.toContain("Not sent");
  expect(dialog.textContent).not.toContain("Sent earlier");
  expect(stateEl?.querySelector("h2")?.textContent).toBe(
    "Check your wallet’s history",
  );

  // Closing without confirming (Escape) does NOT mark seen!
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(ZERO_HASH);

  // Clicking "New send" marks WHAT_1 seen and opens the Send form!
  findButton(dialog, "New send")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(WHAT_1);
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[data-coin-send-state="details"]')).not.toBeNull();

  // Arabic RTL on a fresh device (seen = 0x0) sees unseen unclear from status.last!
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();
  const storageAr = makeMemoryStorage();
  const hostAr = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendPollMs={15}
      coinSendStorage={storageAr}
      csrf="csrf-token"
      locale="ar"
    />
  ));
  await flushUi();
  await openCoinDetail(hostAr);
  findButton(hostAr, "إرسال")!.click();
  await flushUi();

  const dialogAr = document.body.querySelector('[role="dialog"]')!;
  expect(dialogAr.querySelector('[data-coin-send-state="unclear"]')).not.toBeNull();
  expect(dialogAr.textContent).toContain("تحقّق من سجل محفظتك");
  expect(dialogAr.textContent).toContain("المعاملة \u20680xcccc…cccc\u2069");
  expect(dialogAr.textContent).not.toContain("تم الإرسال");
  expect(dialogAr.textContent).not.toContain("لم يتم الإرسال");
  findButton(dialogAr, "تم")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storageAr).seen).toBe(WHAT_1);
});
