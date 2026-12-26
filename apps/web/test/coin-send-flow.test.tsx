// Component tests for Part 4a stateless community coin Send (SIMPLER.md rules
// 1 to 17): Earlier send, Checking, Sent, Not sent, Unclear (Done blue above
// New send), per-review frozen shown + 6-byte nonce, denied storage, Rule 13
// reorg after Done, Rule 14 replaced, Rule 11 delivery_slow, Rule 9 monotonic
// block guard, Rule 17 10-retry cap + pruning, coin-scoped Very palm scan
// apart from Rewards, Arabic RTL, and zero MOSS opening without a double.
import { render, type JSX } from "@solidjs/web";
import { getAddress, zeroAddress, type Hex } from "viem";
import { buildCoinSendCalls, coinSendLine } from "../../../packages/community-coin/send.ts";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CoinWalletResponse,
  CommunityCoinCapability,
} from "../src/api-contract.ts";
import {
  ZERO_HASH,
  readStoredCoinSend,
  type CoinSendApprover,
  type CoinSendPrepareResponse,
  type CoinSendStatusResponse,
  type CoinSendStorageLike,
} from "../src/wallet/coin-send-model.ts";
import { createCoinSendController } from "../src/wallet/coin-send-controller.ts";
import { CoinSendFlow } from "../src/wallet/coin-send-flow.tsx";
import { MemberWallet } from "../src/wallet/member-wallet.tsx";

const ADDRESS = "0xfa170000000000000000000000000000000014b1";
const COIN_ADDR = "0x0000000000000000000000000000000000000101";
const REWARDS_ADDR = "0x0000000000000000000000000000000000000102";
const POOL_ADDR = "0x0000000000000000000000000000000000000103";
const CONTRACT_ADDR = "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830";
const RECIPIENT = "0x7a3f00000000000000000000000000000000c21d";
const RECIPIENT_2 = "0x9b4e00000000000000000000000000000000a912";
const PICTURE_HASH = "e".repeat(64);
const COMMUNITY_ID = "0x" + "11".repeat(32);
const LINE_HASH = coinSendLine(COMMUNITY_ID);
const WHAT_0 = "0x" + "99".repeat(32);
const WHAT_1 = "0x" + "aa".repeat(32);
const WHAT_2 = "0x" + "bb".repeat(32);
const TX_HASH_1 = "0x" + "cc".repeat(32);
const BLOCK_HASH_1 = "0x" + "55".repeat(32);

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
  vi.useRealTimers();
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

function makeDeniedStorage(): CoinSendStorageLike {
  return {
    getItem: () => {
      throw new Error("storage_denied");
    },
    setItem: () => {
      throw new Error("storage_denied");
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
      oneAtATime: CONTRACT_ADDR,
      pool: POOL_ADDR,
      communityId: COMMUNITY_ID,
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

function makeStatus(
  overrides: Partial<CoinSendStatusResponse> = {},
): CoinSendStatusResponse {
  return {
    chainId: 6343,
    contract: CONTRACT_ADDR,
    line: LINE_HASH,
    blockNumber: "200",
    blockHash: BLOCK_HASH_1,
    blockTime: 1_794_000_000,
    lastHash: ZERO_HASH,
    head: { kind: "ready" },
    results: {},
    ...overrides,
  };
}

function makePrepared(
  body: Record<string, unknown>,
  blockNumber = "200",
  blockTime = 1_794_000_000,
): Extract<CoinSendPrepareResponse, { kind: "prepared" }> {
  const before = String(body.shown) as Hex;
  const nonce = String(body.nonce) as Hex;
  const to = String(body.to) as Hex;
  const amount = Number(body.amount);
  const until = blockTime + 120;
  const built = buildCoinSendCalls({
    chainId: 6343, contract: CONTRACT_ADDR, coin: COIN_ADDR,
    account: ADDRESS, line: LINE_HASH, before, until, nonce, to, amount,
  });
  return {
    kind: "prepared", chainId: 6343, contract: CONTRACT_ADDR, line: LINE_HASH,
    blockNumber, blockHash: BLOCK_HASH_1, blockTime, wallet: ADDRESS,
    to, amount, before, until, nonce, ...built, results: {},
  };
}

function firstWhat(body: Record<string, unknown>): string {
  return (body.presses as { what: string }[])[0]!.what;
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

test("coin-only Send flow: saves press before handoff, dropped MOSS answer still settles via look, refreshes backdrop, and keeps unfinalized press until final", async () => {
  const storage = makeMemoryStorage();
  let balance = 48_000;
  let blockNum = 200;
  let statusCalls = 0;
  let settledOnChain = false;
  let finalizedOnChain = false;
  let savedBeforeHandoff = false;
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
      blockNum++;
      if (body.presses) {
        if (settledOnChain) {
          return Response.json(
            makeStatus({
              blockNumber: String(blockNum),
              lastHash: firstWhat(body),
              results: { [firstWhat(body)]: {
                status: "sent",
                finalized: finalizedOnChain,
                what: firstWhat(body),
                before: ZERO_HASH,
                until: 1_794_000_120,
                to: RECIPIENT,
                amount: 5_000,
                at: 1_794_000_050,
                txHash: TX_HASH_1,
                blockNumber: String(blockNum),
              } },
            }),
          );
        }
        return Response.json(
          makeStatus({
            blockNumber: String(blockNum),
            results: { [firstWhat(body)]: {
              status: "checking",
              finalized: false,
              what: firstWhat(body),
              blockNumber: String(blockNum),
            } },
          }),
        );
      }
      return Response.json(makeStatus({ blockNumber: String(blockNum) }));
    }
    if (url === "/api/coin/send/press") {
      pressBodies.push(body);
      return Response.json(
        makePrepared(body, String(++blockNum)),
      );
    }
    return new Response("not found", { status: 404 });
  });

  // Rule 3: storage MUST already hold the press BEFORE approver runs!
  // MOSS double DROPS its answer (throws) -> look() must remain sole judge.
  let releaseChain!: () => void;
  const approver = vi.fn<CoinSendApprover>(async ({ calls }) => {
    const stored = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
    const press = stored.presses[makePrepared(pressBodies[0]!).what];
    savedBeforeHandoff = JSON.stringify(press?.calls) === JSON.stringify(calls);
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
      coinSendNowMs={() => 1_794_000_010_000}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);

  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("HARBOR");
  expect(dialog.textContent).not.toContain("USDm");
  expect(dialog.textContent).not.toContain("Choose token");
  expect(findButton(dialog, "Next")?.disabled).toBe(true);

  const inputs = [...dialog.querySelectorAll("input")];
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5,000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();

  expect(approver).toHaveBeenCalledTimes(1);
  expect(savedBeforeHandoff).toBe(true);
  expect(String(pressBodies[0]?.nonce)).toMatch(/^0x[0-9a-f]{12}$/);
  expect(dialog.textContent).toContain("Checking this send");
  expect(dialog.textContent).toContain("Takes up to 2 minutes. You can close this.");
  expect(findButton(dialog, "Close")).toBeDefined();
  expect(findButton(dialog, "Check again")).toBeUndefined();
  expect(findButton(dialog, "Cancel")).toBeUndefined();

  // Dropped MOSS answer leaves Checking open until chain confirms.
  releaseChain();
  await new Promise((r) => setTimeout(r, 30));
  await flushUi();
  expect(dialog.textContent).toContain("Checking this send");
  expect(statusCalls).toBeGreaterThanOrEqual(2);

  // Settles to Sent (unfinalized first -> keeps unfinalized in storage; then finalizes!).
  settledOnChain = true;
  balance = 43_000;
  await new Promise((r) => setTimeout(r, 35));
  await flushUi();
  expect(dialog.textContent).toContain("Sent");
  expect(dialog.textContent).toContain("5,000 $HARBOR to 0x7a3f…c21d");
  expect(host.textContent).toContain("43,000");
  const what = makePrepared(pressBodies[0]!).what;
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses[what]?.what).toBe(what);

  // Finality alone does not acknowledge a result. Done clears this record.
  finalizedOnChain = true;
  await new Promise((r) => setTimeout(r, 35));
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses[what]?.finalized).toBe(true);

  findButton(dialog, "Done")!.click();
  await flushUi();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(what);
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses).toEqual({});
});

test("closing during Checking recovers on reopen, settles to Not sent, and Try again carries presses with a fresh 6-byte nonce (Rule 7 + 8 + 17)", async () => {
  const storage = makeMemoryStorage();
  let expired = false;
  let blockNum = 200;
  const pressCalls: Record<string, unknown>[] = [];
  const checkBodies: Record<string, unknown>[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") return Response.json(makeWallet());
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      blockNum++;
      if (body.presses) {
        checkBodies.push(body);
        if (expired) {
          return Response.json(
            makeStatus({
              blockNumber: String(blockNum),
              results: { [firstWhat(body)]: {
                status: "not_sent",
                finalized: false,
                what: firstWhat(body),
                lastHash: ZERO_HASH,
              } },
            }),
          );
        }
        return Response.json(
          makeStatus({
            blockNumber: String(blockNum),
            results: { [firstWhat(body)]: {
              status: "checking",
              finalized: false,
              what: firstWhat(body),
              blockNumber: String(blockNum),
            } },
          }),
        );
      }
      return Response.json(makeStatus({ blockNumber: String(blockNum) }));
    }
    if (url === "/api/coin/send/press") {
      pressCalls.push(body);
      return Response.json(
        makePrepared(body, String(++blockNum)),
      );
    }
    return new Response("not found", { status: 404 });
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      coinSendApprover={async () => {}}
      coinSendNowMs={() => 1_794_000_010_000}
      coinSendPollMs={20}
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
  expect(dialog.textContent).toContain("Checking this send");

  findButton(dialog, "Close")!.click();
  await flushUi();

  // Reopen -> recovers Checking from persisted unfinalized press.
  findButton(host, "Send")!.click();
  await flushUi();
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Checking this send");
  expect(checkBodies.length).toBeGreaterThan(0);

  // Expiry on an unfinalized block keeps the record.
  expired = true;
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();
  expect(dialog.textContent).toContain("Not sent");
  expect(dialog.textContent).toContain("Your 5,000 $HARBOR didn’t move.");
  expect(Object.keys(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses)).toHaveLength(1);

  // Try again carries this record with the same predecessor and a fresh nonce.
  findButton(dialog, "Try again")!.click();
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  expired = false;
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();

  expect(pressCalls).toHaveLength(2);
  expect(pressCalls[1]!.shown).toBe(ZERO_HASH);
  expect(pressCalls[1]!.nonce).not.toBe(pressCalls[0]!.nonce);
  const prior = pressCalls[1]!.presses as { what: string }[];
  expect(prior.map((p) => p.what)).toEqual([makePrepared(pressCalls[0]!).what]);
});

test("Screen 1 Sent earlier on a second device (EN & AR RTL): Close keeps unseen, New send marks seen", async () => {
  const nowMs = new Date(2026, 11, 26, 16, 0, 0).getTime();
  const sentAtSec = Math.floor(new Date(2026, 11, 26, 14, 20, 0).getTime() / 1000);
  const statusWithEarlier = makeStatus({
    lastHash: WHAT_1,
    head: {
      kind: "unseen",
      payment: {
        status: "sent",
        finalized: true,
        what: WHAT_1,
        before: ZERO_HASH,
        until: sentAtSec + 120,
        to: RECIPIENT,
        amount: 5_000,
        at: sentAtSec,
        txHash: TX_HASH_1,
        blockNumber: "199",
      },
    },
  });

  // English device
  const storageEn = makeMemoryStorage();
  const hostEn = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input) => {
        const url = String(input);
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") return Response.json(statusWithEarlier);
        return new Response("not found", { status: 404 });
      }}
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
  expect(dialog.textContent).toContain("5,000 $HARBOR to 0x7a3f…c21d · Today, 14:20");
  findButton(dialog, "Close")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storageEn).seen).toBe(ZERO_HASH);

  findButton(hostEn, "Send")!.click();
  await flushUi();
  dialog = document.body.querySelector('[role="dialog"]')!;
  findButton(dialog, "New send")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storageEn).seen).toBe(WHAT_1);
  expect(findButton(dialog, "Next")).toBeDefined();
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();

  // Arabic RTL device
  const storageAr = makeMemoryStorage();
  let arNotSent = false;
  let arBlock = 200;
  const hostAr = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") {
          arBlock++;
          if (body.presses) {
            return Response.json(
              makeStatus({
                blockNumber: String(arBlock),
                results: { [firstWhat(body)]: arNotSent
                  ? {
                      status: "not_sent",
                      finalized: true,
                      what: firstWhat(body),
                      lastHash: WHAT_1,
                    }
                  : {
                      status: "checking",
                      finalized: false,
                      what: firstWhat(body),
                      blockNumber: String(arBlock),
                    } },
              }),
            );
          }
          return Response.json({ ...statusWithEarlier, blockNumber: String(arBlock) });
        }
        if (url === "/api/coin/send/press") {
          return Response.json(
            makePrepared(body, String(++arBlock), Math.floor(nowMs / 1000)),
          );
        }
        return new Response("not found", { status: 404 });
      }}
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
  expect(dialogAr.textContent).toContain("يستغرق حتى دقيقتين. يمكنك إغلاق هذه النافذة.");

  arNotSent = true;
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();
  expect(dialogAr.textContent).toContain("لم يتم الإرسال");
  expect(dialogAr.textContent).toContain("لم يتحرّك رصيدك من \u20685,000 $HARBOR\u2069.");
});

test("unscanned member hitting palm_scan_needed completes coin-scoped Very palm scan and resumes Send with same frozen shown & nonce", async () => {
  const storage = makeMemoryStorage();
  let scanned = false;
  let palmCompleteCalls = 0;
  let releaseScan = () => {};
  const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
  let sentOnChain = false;
  let blockNum = 200;
  const pressBodies: Record<string, unknown>[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === "/api/coin/wallet") {
      return Response.json(
        makeWallet({ scanned, checkedWallet: scanned ? ADDRESS : null }),
      );
    }
    if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
    if (url === "/api/coin/send/status") {
      blockNum++;
      if (body.presses && sentOnChain) {
        return Response.json(
          makeStatus({
            blockNumber: String(blockNum),
            lastHash: firstWhat(body),
            results: { [firstWhat(body)]: {
              status: "sent",
              finalized: true,
              what: firstWhat(body),
              before: ZERO_HASH,
              until: 1_794_000_120,
              to: RECIPIENT,
              amount: 5_000,
              at: 1_794_000_050,
              txHash: TX_HASH_1,
              blockNumber: String(blockNum),
            } },
          }),
        );
      }
      return Response.json(makeStatus({ blockNumber: String(blockNum) }));
    }
    if (url === "/api/coin/send/press") {
      pressBodies.push(body);
      if (!scanned) {
        return Response.json({ error: "palm_scan_needed" }, { status: 409 });
      }
      return Response.json(
        makePrepared(body, String(++blockNum)),
      );
    }
    if (url === "/api/coin/palm/intents") {
      return Response.json({
        alreadyScanned: false,
        wallet: ADDRESS,
        intent: {
          intent_id: "coin-intent-1",
          state: "opening",
          expires_at: Date.now() + 300_000,
          launch_url: null,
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
      await scanGate;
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

  expect(pressBodies).toHaveLength(1);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Scan your palm"));
  expect(palmCompleteCalls).toBeGreaterThanOrEqual(1);
  releaseScan();

  await new Promise((r) => setTimeout(r, 80));
  await flushUi();
  expect(scanned).toBe(true);
  expect(pressBodies).toHaveLength(2);
  expect(pressBodies[1]!.shown).toBe(pressBodies[0]!.shown);
  expect(pressBodies[1]!.nonce).toBe(pressBodies[0]!.nonce);
  expect(approver).toHaveBeenCalledTimes(1);
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sent");
});

test("without a MOSS double, Review never calls window.open or /api/coin/send/press", async () => {
  const storage = makeMemoryStorage();
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  let pressCalls = 0;

  try {
    const host = mount(() => (
      <MemberWallet
        address={ADDRESS}
        coin={liveCoin}
        coinFetcher={async (input) => {
          const url = String(input);
          if (url === "/api/coin/wallet") return Response.json(makeWallet());
          if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
          if (url === "/api/coin/send/status") return Response.json(makeStatus());
          if (url === "/api/coin/send/press") {
            pressCalls++;
            throw new Error("unexpected preparation without an approver");
          }
          return new Response("not found", { status: 404 });
        }}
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

test("unclear finalized state puts Done first (primary blue) above New send, handles pruned block fallback (Rule 15), and requires explicit confirm (EN & AR)", async () => {
  for (const [locale, txHash, expectedLine] of [
    ["en", TX_HASH_1, "Transaction 0xcccc…cccc"],
    ["en", null, "Block 155"],
    ["ar", TX_HASH_1, "المعاملة \u20680xcccc…cccc\u2069"],
    ["ar", null, "الكتلة \u2068155\u2069"],
  ] as const) {
    const storage = makeMemoryStorage();
    const host = mount(() => (
      <MemberWallet
        address={ADDRESS}
        coin={liveCoin}
        coinFetcher={async (input) => {
          const url = String(input);
          if (url === "/api/coin/wallet") return Response.json(makeWallet());
          if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
          if (url === "/api/coin/send/status") {
            return Response.json(
              makeStatus({
                lastHash: WHAT_1,
                head: {
                  kind: "unseen",
                  payment: {
                    status: "unclear",
                    finalized: true,
                    what: WHAT_1,
                    txHash,
                    blockNumber: "155",
                    at: txHash ? 1_794_000_050 : null,
                  },
                },
              }),
            );
          }
          return new Response("not found", { status: 404 });
        }}
        coinSendApprover={async () => {}}
        coinSendStorage={storage}
        csrf="csrf-token"
        locale={locale}
      />
    ));
    await flushUi();
    await openCoinDetail(host);
    findButton(host, locale === "ar" ? "إرسال" : "Send")!.click();
    await flushUi();

    const dialog = document.body.querySelector('[role="dialog"]')!;
    const pane = dialog.querySelector('[data-coin-send-state="unclear"]')!;
    expect(pane).not.toBeNull();
    expect(pane.querySelector("h2")?.textContent?.trim()).toBe(
      locale === "ar" ? "تحقّق من سجل محفظتك" : "Check your wallet’s history",
    );
    expect(pane.textContent).toContain(expectedLine);

    // DECISION.md: Done is primary blue (first), New send is below it (second).
    const buttons = [...pane.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(
      locale === "ar" ? ["تم", "إرسال جديد"] : ["Done", "New send"],
    );

    // Escape / dismiss does NOT mark seen.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushUi();
    expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(ZERO_HASH);

    // Reopen and confirm via New send -> marks seen and unlocks Send form!
    findButton(host, locale === "ar" ? "إرسال" : "Send")!.click();
    await flushUi();
    const reopened = document.body.querySelector('[role="dialog"]')!;
    findButton(reopened, locale === "ar" ? "إرسال جديد" : "New send")!.click();
    await flushUi();
    expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(WHAT_1);
    expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses).toEqual({});
    expect(reopened.querySelector('[data-coin-send-state="details"]')).not.toBeNull();

    disposers.splice(0).forEach((d) => d());
    document.body.replaceChildren();
  }
});

test("Rule 2 + denied storage: another tab writing storage cannot change open Review's frozen shown, and denied storage still lets Send work in memory", async () => {
  // Part A: frozen shown immune to cross-tab storage writes.
  const sharedStorage = makeMemoryStorage();
  const pressBodies: Record<string, unknown>[] = [];
  const approve = vi.fn<CoinSendApprover>(async () => {});
  const hostA = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") return Response.json(makeStatus());
        if (url === "/api/coin/send/press") {
          pressBodies.push(body);
          return Response.json(makePrepared(body));
        }
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={approve}
      coinSendStorage={sharedStorage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(hostA);
  findButton(hostA, "Send")!.click();
  await flushUi();
  const dialogA = document.body.querySelector('[role="dialog"]')!;
  const inputsA = [...dialogA.querySelectorAll("input")];
  setInputValue(inputsA[0]!, RECIPIENT);
  setInputValue(inputsA[1]!, "5000");
  await flushUi();
  findButton(dialogA, "Next")!.click();
  await flushUi();

  // Change storage while the frozen request is in flight.
  findButton(dialogA, "Send 5,000 $HARBOR")!.click();
  sharedStorage.setItem(
    `pirate.coin-send.v3:${ADDRESS}:${COIN_ADDR}`,
    JSON.stringify({
      seen: WHAT_0,
      maxBlock: "200",
      presses: {},
    }),
  );

  await flushUi();
  // Tab A MUST still send its own frozen shown (ZERO_HASH), NOT WHAT_0!
  expect(pressBodies[0]?.shown).toBe(ZERO_HASH);
  expect(approve).not.toHaveBeenCalled();
  expect(sheet("review")).toBeNull();
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();

  // Part B: completely denied storage still allows acknowledging Sent earlier and submitting in memory!
  const deniedPresses: Record<string, unknown>[] = [];
  const hostB = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") {
          return Response.json(
            makeStatus({
              lastHash: WHAT_0,
              head: {
                kind: "unseen",
                payment: {
                  status: "sent",
                  finalized: true,
                  what: WHAT_0,
                  before: ZERO_HASH,
                  until: 1_794_000_000,
                  to: RECIPIENT,
                  amount: 1_000,
                  at: 1_793_999_900,
                  txHash: TX_HASH_1,
                  blockNumber: "199",
                },
              },
            }),
          );
        }
        if (url === "/api/coin/send/press") {
          deniedPresses.push(body);
          return Response.json(makePrepared(body));
        }
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
      coinSendStorage={makeDeniedStorage()}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(hostB);
  findButton(hostB, "Send")!.click();
  await flushUi();
  const dialogB = document.body.querySelector('[role="dialog"]')!;
  expect(dialogB.textContent).toContain("Sent earlier");
  findButton(dialogB, "New send")!.click();
  await flushUi();
  const inputsB = [...dialogB.querySelectorAll("input")];
  setInputValue(inputsB[0]!, RECIPIENT);
  setInputValue(inputsB[1]!, "5000");
  await flushUi();
  findButton(dialogB, "Next")!.click();
  await flushUi();
  findButton(dialogB, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(deniedPresses[0]?.shown).toBe(WHAT_0);
});

test("Rule 13 reorg after clicking Done on unfinalized Sent catches reversal on reopen and reverts shown to W0", async () => {
  const storage = makeMemoryStorage();
  storage.setItem(
    `pirate.coin-send.v3:${ADDRESS}:${COIN_ADDR}`,
    JSON.stringify({
      seen: WHAT_0,
      maxBlock: "199",
      presses: {},
    }),
  );

  let phase: "sent_unfinalized" | "reorged_not_sent" = "sent_unfinalized";
  let blockNum = 200;

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/press") {
          return Response.json(
            makePrepared(body, String(++blockNum)),
          );
        }
        if (url === "/api/coin/send/status") {
          blockNum++;
          if (body.presses) {
            if (phase === "sent_unfinalized") {
              return Response.json(
                makeStatus({
                  blockNumber: String(blockNum),
                  lastHash: firstWhat(body),
                  results: { [firstWhat(body)]: {
                    status: "sent",
                    finalized: false,
                    what: firstWhat(body),
                    before: WHAT_0,
                    until: 1_794_000_120,
                    to: RECIPIENT,
                    amount: 5_000,
                    at: 1_794_000_050,
                    txHash: TX_HASH_1,
                    blockNumber: String(blockNum),
                  } },
                }),
              );
            }
            return Response.json(
              makeStatus({
                blockNumber: String(blockNum),
                lastHash: WHAT_0,
                results: { [firstWhat(body)]: {
                  status: "not_sent",
                  finalized: true,
                  what: firstWhat(body),
                  lastHash: WHAT_0,
                } },
              }),
            );
          }
          return Response.json(
            makeStatus({ blockNumber: String(blockNum), lastHash: WHAT_0 }),
          );
        }
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);

  // Send W1 behind W0 -> unfinalized Sent -> click Done.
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
  await new Promise((r) => setTimeout(r, 40));
  await flushUi();
  expect(dialog.textContent).toContain("Sent");
  findButton(dialog, "Done")!.click();
  await flushUi();
  // Still kept as unfinalized even after Done!
  const afterDone = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
  expect(afterDone.seen).not.toBe(WHAT_0);
  expect(afterDone.presses[afterDone.seen]?.what).toBe(afterDone.seen);
  expect(afterDone.presses[afterDone.seen]?.reported).toBe("sent");

  // Reorg takes back W1 -> reopening Send catches it immediately and shows Not sent!
  phase = "reorged_not_sent";
  findButton(host, "Send")!.click();
  await flushUi();
  dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Not sent");
  expect(dialog.textContent).toContain("Your 5,000 $HARBOR didn’t move.");
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(WHAT_0);
});

test("Rule 14 replaced shows winning payment instead of didn't move; Rule 11 delivery_slow offers onChainCoins; Rule 9 ignores older blocks and drops 2-minute promise on outage", async () => {
  const storage = makeMemoryStorage();
  let mode: "slow_delivery" | "race_replaced" = "slow_delivery";
  let statusCount = 0;
  let releasePoll2 = () => {};
  let releasePoll3 = () => {};
  const poll2Gate = new Promise<void>((resolve) => {
    releasePoll2 = resolve;
  });
  const poll3Gate = new Promise<void>((resolve) => {
    releasePoll3 = resolve;
  });

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url === "/api/coin/wallet") {
          return Response.json(makeWallet());
        }
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/press") {
          if (mode === "slow_delivery") {
            return Response.json(
              { error: "delivery_slow", onChainCoins: 2_000 },
              { status: 503 },
            );
          }
          return Response.json(makePrepared(body, "210"));
        }
        if (url === "/api/coin/send/status") {
          if (!body.presses) return Response.json(makeStatus({ blockNumber: "205" }));
          statusCount++;
          if (statusCount === 1) {
            // Outage -> switches copy from "Takes up to 2 minutes" to "Still checking".
            return Response.json({ error: "try_again" }, { status: 503 });
          }
          if (statusCount === 2) {
            await poll2Gate;
            // Rule 9: stale older block 204 (< 210) MUST be ignored (no false Not sent!).
            return Response.json(
              makeStatus({
                blockNumber: "204",
                results: { [firstWhat(body)]: {
                  status: "not_sent",
                  finalized: false,
                  what: firstWhat(body),
                  lastHash: ZERO_HASH,
                } },
              }),
            );
          }
          await poll3Gate;
          // Rule 14: newer block 212 reports winning payment replaced this press!
          return Response.json(
            makeStatus({
              blockNumber: "212",
              lastHash: WHAT_2,
              results: { [firstWhat(body)]: {
                status: "replaced",
                finalized: true,
                what: firstWhat(body),
                lastHash: WHAT_2,
                replacedBy: {
                  status: "sent",
                  finalized: true,
                  what: WHAT_2,
                  before: ZERO_HASH,
                  until: 1_794_000_120,
                  to: RECIPIENT_2,
                  amount: 5_000,
                  at: 1_794_000_060,
                  txHash: TX_HASH_1,
                  blockNumber: "212",
                },
              } },
            }),
          );
        }
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
      coinSendPollMs={15}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;

  // Rule 11: try sending 5,000 -> 503 delivery_slow offers 2,000 already in wallet!
  const inputs = [...dialog.querySelectorAll("input")];
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(dialog.textContent).toContain(
    "Delivery is taking longer. 2,000 $HARBOR in your wallet now.",
  );
  expect((dialog.querySelectorAll("input")[1] as HTMLInputElement).value).toBe("2000");

  // Submit 2,000 -> Poll 1 (503 outage) switches copy to "Still checking" (no 2-minute promise).
  mode = "race_replaced";
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 2,000 $HARBOR")!.click();
  await new Promise((r) => setTimeout(r, 25));
  await flushUi();
  expect(dialog.textContent).toContain("Still checking. You can close this.");
  expect(dialog.textContent).not.toContain("Takes up to 2 minutes");

  // Release Poll 2 (stale older block 204 reporting not_sent) -> MUST be ignored!
  releasePoll2();
  await new Promise((r) => setTimeout(r, 30));
  await flushUi();
  expect(dialog.textContent).toContain("Still checking. You can close this.");
  expect(dialog.textContent).not.toContain("Not sent");

  // Release Poll 3 (block 212 replaced) -> shows winning payment as Sent earlier!
  releasePoll3();
  await new Promise((r) => setTimeout(r, 30));
  await flushUi();
  expect(dialog.textContent).toContain("Sent earlier");
  expect(dialog.textContent).toContain("5,000 $HARBOR to 0x9b4e…a912");
});

test("Ten unresolved retries block an eleventh until one finalizes, and an empty head resets the review", async () => {
  const storage = makeMemoryStorage();
  const tenPrior = Array.from({ length: 10 }, (_, i) => ({
    what: `0x${(i + 1).toString(16).padStart(64, "0")}`,
    to: RECIPIENT,
    amount: 100,
    until: 1_794_000_120,
  }));
  storage.setItem(
    `pirate.coin-send.v2:${ADDRESS}:${COIN_ADDR}`,
    JSON.stringify({
      seen: WHAT_0,
      maxBlock: "200",
      unfinalized: null,
      priorNotSent: tenPrior,
    }),
  );

  let phase: "cap_full" | "prune_one" | "head_none" = "cap_full";
  let blockNum = 200;

  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input) => {
        const url = String(input);
        if (url === "/api/coin/wallet") return Response.json(makeWallet());
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") {
          blockNum++;
          const results = Object.fromEntries(tenPrior.map(({ what }, i) => [
            what, { what, status: "not_sent" as const, finalized: phase !== "cap_full" && i === 0, lastHash: WHAT_0 },
          ]));
          if (phase === "head_none") {
            return Response.json(
              makeStatus({
                blockNumber: String(blockNum),
                lastHash: ZERO_HASH,
                head: { kind: "none", finalized: false },
                results,
              }),
            );
          }
          return Response.json(
            makeStatus({
              blockNumber: String(blockNum),
              lastHash: WHAT_0,
              head: { kind: "ready" },
              results,
            }),
          );
        }
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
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
  setInputValue(inputs[1]!, "100");
  await flushUi();

  // The previous storage shape kept the shared predecessor in seen.
  const prior = Object.values(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses);
  expect(prior.map((press) => press.what)).toEqual(tenPrior.map((press) => press.what));
  expect(prior.every((press) => press.before === WHAT_0)).toBe(true);
  // All 10 unfinalized -> refuses 11th and shows waiting message.
  findButton(dialog, "Next")!.click();
  await flushUi();
  expect(dialog.textContent).toContain("Earlier payments are still being checked.");
  expect(dialog.querySelector('[data-coin-send-state="review"]')).toBeNull();

  // Only the finalized entry is pruned. Next opens Review.
  phase = "prune_one";
  findButton(dialog, "Next")!.click();
  await flushUi();
  expect(Object.keys(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses)).toHaveLength(9);
  expect(dialog.querySelector('[data-coin-send-state="review"]')).not.toBeNull();

  // Close, then simulate chain head reverting to zero (`head: { kind: "none" }`) -> resets cleanly!
  findButton(dialog, "Close")?.click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await flushUi();
  phase = "head_none";
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog2 = document.body.querySelector('[role="dialog"]')!;
  expect(dialog2.textContent).toContain("Your earlier send didn’t go through.");
  findButton(dialog2, "Try again")!.click();
  await flushUi();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(ZERO_HASH);
});

test("DECISION.md (04:28 UTC) #1 & #2: refuses coin, OneAtATime, pool, rewards, self, zero, and wrong EIP-55 checksum before review; accepts all-lower/all-upper; true words for daily_cap, paused, empty (EN & AR)", async () => {
  const checksummed = getAddress(RECIPIENT);
  const badChecksum = checksummed.replace(/[a-fA-F]/, (ch) =>
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
  );
  const allCaps = `0x${RECIPIENT.slice(2).toUpperCase()}`;

  const storage = makeMemoryStorage();
  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input) => {
        const url = String(input);
        if (url === "/api/coin/wallet") {
          return Response.json(
            makeWallet({
              ready: { coins: 0, moreTomorrow: false, reason: "empty" },
            }),
          );
        }
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") return Response.json(makeStatus());
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
      coinSendStorage={storage}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();

  const dialog = document.body.querySelector('[role="dialog"]')!;
  // Empty supply shows honest empty text (never "More arrive tomorrow") and disables Max!
  expect(dialog.textContent).toContain(
    "0 ready now. The community’s coin supply is empty.",
  );
  expect(dialog.textContent).not.toContain("More arrive tomorrow");
  expect(findButton(dialog, "Max")?.disabled).toBe(true);
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();

  // Check recipient refusal & checksum validation before Review on an openable wallet.
  const host2 = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={async (input) => {
        const url = String(input);
        if (url === "/api/coin/wallet") {
          return Response.json(
            makeWallet({
              ready: { coins: 2_000, moreTomorrow: true, reason: "daily_cap" },
            }),
          );
        }
        if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (url === "/api/coin/send/status") return Response.json(makeStatus());
        return new Response("not found", { status: 404 });
      }}
      coinSendApprover={async () => {}}
      coinSendStorage={makeMemoryStorage()}
      csrf="csrf-token"
    />
  ));
  await flushUi();
  await openCoinDetail(host2);
  findButton(host2, "Send")!.click();
  await flushUi();
  const dialog2 = document.body.querySelector('[role="dialog"]')!;
  expect(dialog2.textContent).toContain("2,000 ready today. More arrive tomorrow.");

  const [toInput, amountInput] = [...dialog2.querySelectorAll("input")] as [
    HTMLInputElement,
    HTMLInputElement,
  ];
  setInputValue(amountInput, "100");

  // Wrong mixed-case EIP-55 checksum -> "Check this address." and Next disabled!
  setInputValue(toInput, badChecksum);
  await flushUi();
  expect(dialog2.textContent).toContain("Check this address.");
  expect(findButton(dialog2, "Next")?.disabled).toBe(true);

  // Every forbidden contract/address refused before Review!
  for (const forbidden of [
    COIN_ADDR,
    CONTRACT_ADDR,
    POOL_ADDR,
    REWARDS_ADDR,
    ADDRESS,
    zeroAddress,
  ]) {
    setInputValue(toInput, forbidden);
    await flushUi();
    expect(dialog2.textContent).toContain("Can’t send to this address.");
    expect(findButton(dialog2, "Next")?.disabled).toBe(true);
  }

  // All lowercase, all uppercase, and valid EIP-55 mixed-case are accepted!
  for (const valid of [RECIPIENT, allCaps, checksummed]) {
    setInputValue(toInput, valid);
    await flushUi();
    expect(findButton(dialog2, "Next")?.disabled).toBe(false);
  }
  disposers.splice(0).forEach((d) => d());
  document.body.replaceChildren();

  // Arabic paused & empty true words + Arabic checksum message
  for (const [reason, expectedAr] of [
    ["paused", "\u20682,000\u2069 جاهزة الآن. تسليم العملات متوقّف مؤقّتاً."],
    ["empty", "\u20682,000\u2069 جاهزة الآن. رصيد العملات لدى المجتمع فارغ."],
  ] as const) {
    const hostAr = mount(() => (
      <MemberWallet
        address={ADDRESS}
        coin={liveCoin}
        coinFetcher={async (input) => {
          const url = String(input);
          if (url === "/api/coin/wallet") {
            return Response.json(
              makeWallet({
                ready: { coins: 2_000, moreTomorrow: false, reason },
              }),
            );
          }
          if (url === "/api/coin/transfers") return Response.json({ transfers: [] });
          if (url === "/api/coin/send/status") return Response.json(makeStatus());
          return new Response("not found", { status: 404 });
        }}
        coinSendApprover={async () => {}}
        coinSendStorage={makeMemoryStorage()}
        csrf="csrf-token"
        locale="ar"
      />
    ));
    await flushUi();
    await openCoinDetail(hostAr);
    findButton(hostAr, "إرسال")!.click();
    await flushUi();
    const dialogAr = document.body.querySelector('[role="dialog"]')!;
    expect(dialogAr.textContent).toContain(expectedAr);
    expect(dialogAr.textContent).not.toContain("والمزيد يصل غداً");

    const toInputAr = dialogAr.querySelectorAll("input")[0] as HTMLInputElement;
    setInputValue(toInputAr, badChecksum);
    await flushUi();
    expect(dialogAr.textContent).toContain("تحقّق من هذا العنوان.");
    disposers.splice(0).forEach((d) => d());
    document.body.replaceChildren();
  }
});


test("an older or failed open stays Checking and a mismatched transfer never reaches approval", async () => {
  const storage = makeMemoryStorage();
  storage.setItem(`pirate.coin-send.v3:${ADDRESS}:${COIN_ADDR}`, JSON.stringify({
    seen: ZERO_HASH, maxBlock: "200", presses: {},
  }));
  let phase: "offline" | "old" | "ready" = "offline";
  let error = "tamper";
  const approve = vi.fn<CoinSendApprover>(async () => {});
  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinSendStorage={storage}
      coinSendPollMs={10}
      coinSendApprover={approve}
      csrf="csrf-token"
      coinFetcher={async (input, init) => {
        if (input === "/api/coin/wallet") return Response.json(makeWallet());
        if (input === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (input === "/api/coin/send/status") {
          if (phase === "offline") return Response.json({ error: "try_again" }, { status: 503 });
          return Response.json(makeStatus({ blockNumber: phase === "old" ? "199" : "201" }));
        }
        if (input === "/api/coin/send/press") {
          if (error !== "tamper") {
            return Response.json({ error: "rest_later", reason: error, onChainCoins: 50 }, { status: 409 });
          }
          const body = JSON.parse(String(init?.body));
          const prepared = makePrepared(body, "202");
          const changed = makePrepared({ ...body, to: RECIPIENT_2 }, "202");
          return Response.json({ ...prepared, calls: [prepared.calls[0], changed.calls[1]] });
        }
        return new Response(null, { status: 404 });
      }}
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Still checking");
  phase = "old";
  await flushUi(30);
  expect(dialog.querySelector("input")).toBeNull();
  phase = "ready";
  await flushUi(30);
  const inputs = dialog.querySelectorAll("input");
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(approve).not.toHaveBeenCalled();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses).toEqual({});
  expect(dialog.textContent).toContain("Couldn’t start this send");
  error = "paused";
  findButton(dialog, "Send 5,000 $HARBOR")!.click();
  await flushUi();
  expect(dialog.textContent).toContain("Coin delivery is paused");
  expect(dialog.textContent).toContain("send up to 50");
  expect(dialog.textContent).not.toContain("tomorrow");
  error = "empty";
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 50 $HARBOR")!.click();
  await flushUi();
  expect(dialog.textContent).toContain("coin supply is empty");
  expect(dialog.textContent).not.toContain("tomorrow");
  error = "daily_cap";
  findButton(dialog, "Next")!.click();
  await flushUi();
  findButton(dialog, "Send 50 $HARBOR")!.click();
  await flushUi();
  expect(dialog.textContent).toContain("More coins arrive tomorrow.");
});

test("reopening an empty receive-only wallet keeps both tabs’ checks and discovers a reversed Not sent", async () => {
  const storage = makeMemoryStorage();
  const key = `pirate.coin-send.v3:${ADDRESS}:${COIN_ADDR}`;
  const press = { what: WHAT_1, before: ZERO_HASH, amount: 5000, to: RECIPIENT,
    until: 1_794_000_120, reported: "checking", calls: [] };
  storage.setItem(key, JSON.stringify({ seen: ZERO_HASH, maxBlock: "200", presses: { [WHAT_1]: press } }));
  let landed = false;
  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinSendStorage={storage}
      coinSendPollMs={15}
      csrf="csrf-token"
      coinFetcher={async (input, init) => {
        if (input === "/api/coin/wallet") return Response.json(makeWallet({ coins: 0, hasEarned: false }));
        if (input === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (input === "/api/coin/send/status") {
          const body = JSON.parse(String(init?.body));
          const results = Object.fromEntries(body.presses.map(({ what }: { what: string }) => [
            what, landed && what === WHAT_1
              ? { ...press, status: "sent", finalized: true, at: 1_794_000_050, txHash: TX_HASH_1, blockNumber: "202" }
              : { what, status: "not_sent", finalized: false, lastHash: ZERO_HASH },
          ]));
          return Response.json(makeStatus({ blockNumber: landed ? "202" : "201", results }));
        }
        return new Response(null, { status: 404 });
      }}
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Not sent");
  const state = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
  storage.setItem(key, JSON.stringify({ ...state, presses: {
    ...state.presses, [WHAT_2]: { ...press, what: WHAT_2 },
  } }));
  landed = true;
  await flushUi(45);
  expect(dialog.textContent).toContain("Sent");
  expect(dialog.textContent).toContain("5,000 $HARBOR to");
  findButton(dialog, "Done")!.click();
  await flushUi();
  expect(Object.keys(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses)).toEqual([WHAT_2]);
});

test.each(["pool", "scan"])("an unavailable %s stops approval and explains the wait", async (missing) => {
  const approval = vi.fn<CoinSendApprover>(async () => {});
  const host = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinSendStorage={makeMemoryStorage()}
      coinSendApprover={approval}
      csrf="csrf-token"
      coinFetcher={async (input) => {
        if (input === "/api/coin/wallet") {
          return Response.json(makeWallet({
            scanned: false, checkedWallet: null, ready: null,
            coin: { ...makeWallet().coin, pool: missing === "pool" ? null : POOL_ADDR },
          }));
        }
        if (input === "/api/coin/transfers") return Response.json({ transfers: [] });
        if (input === "/api/coin/send/status") return Response.json(makeStatus());
        if (input === "/api/coin/send/press") {
          return Response.json({ error: "palm_scan_needed" }, { status: 409 });
        }
        if (input === "/api/coin/palm/intents") {
          return Response.json({ error: "coin_palm_rate_limited", retryAfterSeconds: 537 }, { status: 429 });
        }
        return new Response(null, { status: 404 });
      }}
    />
  ));
  await flushUi();
  await openCoinDetail(host);
  findButton(host, "Send")!.click();
  await flushUi();
  const dialog = document.body.querySelector('[role="dialog"]')!;
  const inputs = dialog.querySelectorAll("input");
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await flushUi();
  findButton(dialog, "Next")!.click();
  await flushUi();
  if (missing === "pool") {
    expect(findButton(dialog, "Send 5,000 $HARBOR")).toBeUndefined();
    expect(dialog.textContent).toContain("Couldn’t start this send");
  } else {
    findButton(dialog, "Send 5,000 $HARBOR")!.click();
    await flushUi();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Next scan in 537 seconds."));
  }
  expect(approval).not.toHaveBeenCalled();
});

// Each mount has its own controller and live sheet, as in two separate tabs.
function mountSendTab(storage: CoinSendStorageLike, fetcher: typeof fetch) {
  const wallet = makeWallet();
  const approver = vi.fn<CoinSendApprover>(async () => {});
  let controller!: ReturnType<typeof createCoinSendController>;
  mount(() => {
    controller = createCoinSendController({
      wallet: () => wallet, address: () => ADDRESS, csrf: () => "csrf-token",
      locale: () => "en", onRefreshWallet: () => {}, storage, fetcher, approver,
      pollIntervalMs: 2_000,
    });
    return <CoinSendFlow controller={controller} wallet={wallet} walletAddress={ADDRESS} locale="en" />;
  });
  return { controller, approver };
}

const sendKey = `pirate.coin-send.v3:${ADDRESS}:${COIN_ADDR}`;
const firstPress = {
  what: WHAT_1, before: ZERO_HASH, amount: 5000, to: RECIPIENT,
  until: 1_794_000_120, reported: "checking", calls: [],
};
const went = {
  ...firstPress, status: "sent" as const, finalized: true, at: 1_794_000_050,
  txHash: TX_HASH_1, blockNumber: "201",
};
const absent = { what: WHAT_1, status: "not_sent" as const, finalized: true, lastHash: ZERO_HASH };
const sheet = (state: string) => document.querySelector(`[data-coin-send-state="${state}"]`)!;
const tick = (ms = 1) => vi.advanceTimersByTimeAsync(ms);

const savedSend = (storage: CoinSendStorageLike) => readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
const provisional = { ...went, finalized: false };
const missing = { ...absent, finalized: false };
const winner = { ...went, what: WHAT_0, amount: 9000, to: RECIPIENT_2 };

async function openTab(storage: CoinSendStorageLike, fetcher: typeof fetch) {
  const tab = mountSendTab(storage, fetcher);
  await tab.controller.openSend();
  await tick();
  return tab;
}

async function clickSendAction(panel: Element, label: string) {
  findButton(panel, label)!.click();
  await tick();
}

test.each([
  ["sent", "poll"], ["sent", "click"], ["earlier", "poll"], ["earlier", "click"],
])("a retired %s disappears on the next %s without acknowledging a vanished payment", async (panel, action) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: WHAT_0, maxBlock: "200",
    presses: { [WHAT_1]: { ...firstPress, before: WHAT_0 } } }));
  const payment = { ...provisional, before: WHAT_0,
    ...(panel === "earlier" ? { what: WHAT_2, amount: 7000 } : {}) };
  let reversed = false;
  const status: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    return Response.json(makeStatus(reversed ? {
      blockNumber: "202", lastHash: WHAT_0,
      results: body.presses ? { [WHAT_1]: { ...absent, lastHash: WHAT_0 } } : {},
    } : {
      blockNumber: "201", lastHash: payment.what, head: { kind: "unseen", payment },
      results: { [WHAT_1]: panel === "sent" ? payment : {
        what: WHAT_1, status: "replaced", finalized: false, lastHash: WHAT_2, replacedBy: payment,
      } },
    }));
  };
  const a = await openTab(storage, status);
  expect(sheet(panel).textContent).toContain(panel === "sent" ? "5,000" : "7,000");
  reversed = true;
  const b = await openTab(storage, status);
  await clickSendAction(sheet("not-sent"), "Cancel");
  expect(savedSend(storage)).toMatchObject({ seen: WHAT_0, presses: {} });
  if (action === "poll") await tick(2_010);
  else await clickSendAction(sheet(panel), "New send");
  expect(savedSend(storage).seen).toBe(WHAT_0);
  expect(sheet(panel)).toBeNull();
  expect(sheet("details")).toBeTruthy();
  expect(a.approver).not.toHaveBeenCalled();
  expect(b.approver).not.toHaveBeenCalled();
});

test("a late Done on a final receipt cannot overwrite the next acknowledgement", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let next = false;
  const status: typeof fetch = async () => Response.json(makeStatus(next
    ? { blockNumber: "202", lastHash: WHAT_2, head: { kind: "unseen",
        payment: { ...went, what: WHAT_2, before: WHAT_1, amount: 7000 } } }
    : { blockNumber: "201", lastHash: WHAT_1, results: { [WHAT_1]: went } }));
  await openTab(storage, status);
  const first = sheet("sent");
  const b = await openTab(storage, status);
  await clickSendAction(document.querySelectorAll('[data-coin-send-state="sent"]')[1]!, "Done");
  expect(savedSend(storage).seen).toBe(WHAT_1);
  next = true;
  await b.controller.openSend();
  await tick();
  await clickSendAction(sheet("earlier"), "New send");
  expect(savedSend(storage).seen).toBe(WHAT_2);
  await clickSendAction(first, "Done");
  expect(savedSend(storage).seen).toBe(WHAT_2);
});

test("a provisional receipt acknowledged and finalized elsewhere retires on the next poll", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let final = false;
  const status: typeof fetch = async (_, init) => Response.json(makeStatus({
    blockNumber: final ? "202" : "201", lastHash: WHAT_1,
    results: JSON.parse(String(init?.body)).presses ? { [WHAT_1]: final ? went : provisional } : {},
  }));
  await openTab(storage, status);
  const b = await openTab(storage, status);
  await clickSendAction(document.querySelectorAll('[data-coin-send-state="sent"]')[1]!, "Done");
  final = true;
  await b.controller.openSend();
  await tick();
  b.controller.close();
  await tick(2_010);
  expect(savedSend(storage).presses).toEqual({});
  expect(savedSend(storage).seen).toBe(WHAT_1);
  expect(sheet("sent")).toBeNull();
  expect(sheet("details")).toBeTruthy();
});

test("two reversed sends with one winner stay distinct across a stale click, close and reload", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const prior = { ...firstPress, reported: "sent", acknowledged: true };
  storage.setItem(sendKey, JSON.stringify({ seen: WHAT_2, presses: {
    [WHAT_1]: prior, [WHAT_2]: { ...prior, what: WHAT_2, before: WHAT_1, amount: 7000 },
  } }));
  const status: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const results = Object.fromEntries((body.presses ?? []).map(({ what }: { what: string }) =>
      [what, { what, status: "replaced", finalized: true, lastHash: WHAT_0, replacedBy: winner }]));
    return Response.json(makeStatus({ blockNumber: "202", lastHash: WHAT_0, results,
      head: body.shown === WHAT_0 ? { kind: "ready" } : { kind: "unseen", payment: winner } }));
  };
  const a = await openTab(storage, status);
  const first = sheet("earlier");
  expect(first.textContent).toContain("9,000 $HARBOR to 0x9b4e…a912");
  expect.soft(first.textContent).toContain("5,000 $HARBOR to 0x7a3f…c21d");
  expect(first.textContent).not.toContain("7,000");
  const b = await openTab(storage, status);
  await clickSendAction(document.querySelectorAll('[data-coin-send-state="earlier"]')[1]!, "New send");
  expect(savedSend(storage).seen).toBe(WHAT_0);
  expect(Object.keys(savedSend(storage).presses)).toEqual([WHAT_2]);
  expect(document.querySelectorAll('[data-coin-send-state="earlier"]')[1]?.textContent).toContain("7,000");
  b.controller.close();
  await tick();
  await clickSendAction(first, "New send");
  expect(sheet("earlier").textContent).toContain("7,000 $HARBOR to 0x7a3f…c21d");
  a.controller.close();
  await tick();
  expect(savedSend(storage).presses[WHAT_2]?.noticePending).toBe(true);
  await openTab(storage, status);
  expect(sheet("earlier").textContent).toContain("9,000 $HARBOR to 0x9b4e…a912");
  expect(sheet("earlier").textContent).toContain("7,000 $HARBOR to 0x7a3f…c21d");
  expect(sheet("earlier").textContent).not.toContain("5,000");
  await clickSendAction(sheet("earlier"), "New send");
  expect(savedSend(storage).presses).toEqual({});
  expect(savedSend(storage).seen).toBe(WHAT_0);
  expect(sheet("details")).toBeTruthy();
});

test.each(["before", "after"])("a failure dismissed elsewhere cannot prefill a retry %s the next poll", async (when) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  const status: typeof fetch = async () => Response.json(makeStatus({ results: { [WHAT_1]: missing } }));
  await openTab(storage, status);
  await openTab(storage, status);
  await clickSendAction(document.querySelectorAll('[data-coin-send-state="not-sent"]')[1]!, "Cancel");
  if (when === "after") await tick(2_010);
  findButton(document, "Try again")?.click();
  await tick();
  expect(sheet("not-sent")).toBeNull();
  expect([...sheet("details").querySelectorAll("input")].map((input) => input.value)).toEqual(["", ""]);
});

test.each(["sent", "not-sent"])("Checking preserves the previous %s acknowledgement until evidence changes", async (panel) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let phase = 0;
  const tab = await openTab(storage, async () => Response.json(makeStatus({
    blockNumber: String(201 + phase), lastHash: panel === "sent" ? WHAT_1 : ZERO_HASH,
    results: { [WHAT_1]: phase === 1
      ? { what: WHAT_1, status: "checking", finalized: false, blockNumber: "202" }
      : panel === "sent" ? provisional : missing },
  })));
  await clickSendAction(sheet(panel), panel === "sent" ? "Done" : "Cancel");
  phase = 1;
  await tab.controller.openSend();
  await tick();
  expect(sheet("checking")).toBeTruthy();
  phase = 2;
  await tick(2_010);
  expect(sheet(panel)).toBeNull();
  expect(sheet("details")).toBeTruthy();
  expect(savedSend(storage).seen).toBe(panel === "sent" ? WHAT_1 : ZERO_HASH);
});

test.each(["identical", "changed"])("a failed Cancel write recovers when the result at a newer block is %s", async (result) => {
  vi.useFakeTimers();
  const shared = makeMemoryStorage();
  shared.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let full = false;
  const flaky = { getItem: shared.getItem, setItem(key: string, value: string) {
    if (full) throw new Error("storage_full");
    shared.setItem(key, value);
  } };
  let advanced = false;
  const status: typeof fetch = async () => Response.json(makeStatus({
    blockNumber: advanced ? "210" : "201",
    results: { [WHAT_1]: advanced && result === "changed" ? {
      what: WHAT_1, status: "replaced", finalized: true, lastHash: WHAT_0, replacedBy: winner,
    } : missing },
  }));
  const a = await openTab(flaky, status);
  full = true;
  await clickSendAction(sheet("not-sent"), "Cancel");
  expect(savedSend(shared).presses[WHAT_1]?.noticePending).toBe(true);
  advanced = true;
  await openTab(shared, status);
  disposers.pop()!();
  full = false;
  await a.controller.openSend();
  await tick();
  expect(savedSend(shared).maxBlock).toBe("210");
  disposers.pop()!();
  await openTab(shared, status);
  if (result === "changed") expect(sheet("earlier").textContent).toContain("9,000");
  else expect(sheet("details")).toBeTruthy();
});

test("a changed winner cannot be acknowledged from the previous correction before polling", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let changed = false;
  const status: typeof fetch = async () => {
    const payment = changed ? winner : { ...provisional, what: WHAT_2, amount: 7000 };
    return Response.json(makeStatus({ lastHash: payment.what, blockNumber: changed ? "202" : "201",
      head: { kind: "unseen", payment }, results: { [WHAT_1]: {
        what: WHAT_1, status: "replaced", finalized: changed, lastHash: payment.what, replacedBy: payment,
      } } }));
  };
  await openTab(storage, status);
  expect(sheet("earlier").textContent).toContain("7,000");
  changed = true;
  const b = await openTab(storage, status);
  b.controller.close();
  await tick();
  await clickSendAction(sheet("earlier"), "New send");
  expect(savedSend(storage).seen).toBe(ZERO_HASH);
  expect(savedSend(storage).presses[WHAT_1]?.noticePending).toBe(true);
  expect(sheet("earlier").textContent).toContain("9,000");
});

async function sendFive() {
  const inputs = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input');
  setInputValue(inputs[0]!, RECIPIENT);
  setInputValue(inputs[1]!, "5000");
  await tick();
  findButton(document, "Next")!.click();
  await tick();
  findButton(document, "Send 5,000 $HARBOR")!.click();
  await tick();
}

test.each(["before", "after"])("a retry cannot become a new payment when another tab confirms it %s a delayed poll returns", async (timing) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  let resolvePoll!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { resolvePoll = resolve; });
  let prepared: ReturnType<typeof makePrepared> | undefined;
  let reads = 0;
  const a = mountSendTab(storage, async (path, init) => {
    const body = JSON.parse(String(init?.body));
    if (path === "/api/coin/send/press") {
      prepared = makePrepared(body, "201");
      return Response.json(prepared);
    }
    if (!body.presses) return Response.json(makeStatus({ blockNumber: body.minBlock ?? "200", lastHash: body.shown }));
    if (++reads === 2) return delayed;
    return Response.json(makeStatus({ blockNumber: "202", results: {
      [prepared!.what]: { ...absent, what: prepared!.what, finalized: false },
    } }));
  });
  await a.controller.openSend();
  await tick();
  await sendFive();
  await tick(2_010);
  expect(reads).toBe(2);
  expect(sheet("not-sent").textContent).toContain("5,000");
  const what = prepared!.what;
  const b = mountSendTab(storage, async () => Response.json(makeStatus({
    blockNumber: "203", lastHash: what, results: { [what]: { ...went, what } },
  })));
  const release = async () => {
    resolvePoll(Response.json(makeStatus({ blockNumber: "202", results: {
      [what]: { ...absent, what, finalized: false },
    } })));
    await tick();
  };
  if (timing === "after") await release();
  await b.controller.openSend();
  await tick();
  findButton(sheet("sent"), "Done")!.click();
  await tick();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(what);
  if (timing === "before") {
    await release();
    await tick(2_010);
  }
  findButton(document, "Try again")?.click();
  await tick();
  expect(document.body.textContent).not.toContain("Not sent");
  expect([...document.querySelectorAll("input")].map((input) => input.value)).toEqual(["", ""]);
  expect(findButton(document, "Next")?.disabled).toBe(true);
  expect(a.approver).toHaveBeenCalledTimes(1);
});

test("a vanished replacement gives way to the final Not sent for the original payment", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  storage.setItem(sendKey, JSON.stringify({ seen: WHAT_0, maxBlock: "200",
    presses: { [WHAT_1]: { ...firstPress, before: WHAT_0 } } }));
  const winner = { ...went, before: WHAT_0, what: WHAT_2, amount: 7000, finalized: false };
  let restored = false;
  const tab = mountSendTab(storage, async () => Response.json(restored
    ? makeStatus({ blockNumber: "202", lastHash: WHAT_0, results: {
        [WHAT_1]: { ...absent, lastHash: WHAT_0 },
      } })
    : makeStatus({ blockNumber: "201", lastHash: WHAT_2, head: { kind: "unseen", payment: winner },
        results: { [WHAT_1]: { what: WHAT_1, status: "replaced", finalized: false,
          lastHash: WHAT_2, replacedBy: winner } } })));
  await tab.controller.openSend();
  await tick();
  expect(document.body.textContent).toContain("Sent earlier");
  expect(document.body.textContent).toContain("7,000");
  restored = true;
  await tick(2_010);
  expect(document.body.textContent).toContain("Your 5,000 $HARBOR didn’t move.");
  expect(document.body.textContent).not.toContain("Sent earlier");
  findButton(document, "Try again")!.click();
  await tick();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).seen).toBe(WHAT_0);
});

test("two acknowledged payments that reverse together each get a notice across dismissal and reload", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const prior = { ...firstPress, reported: "sent", acknowledged: true };
  storage.setItem(sendKey, JSON.stringify({ seen: WHAT_2, maxBlock: "200", presses: {
    [WHAT_1]: prior, [WHAT_2]: { ...prior, what: WHAT_2, before: WHAT_1, amount: 7000 },
  } }));
  const fetcher: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    return Response.json(makeStatus({ blockNumber: "202",
      head: body.shown === ZERO_HASH ? { kind: "ready" } : { kind: "none", finalized: true },
      results: { [WHAT_1]: absent, [WHAT_2]: { what: WHAT_2, status: "replaced", finalized: true,
        lastHash: ZERO_HASH, replacedBy: { status: "none", lastHash: ZERO_HASH } } },
    }));
  };
  for (const amount of ["5,000", "7,000"]) {
    const tab = mountSendTab(storage, fetcher);
    await tab.controller.openSend();
    await tick();
    expect(sheet("not-sent").textContent).toContain(`Your ${amount} $HARBOR didn’t move.`);
    findButton(sheet("not-sent"), "Cancel")!.click();
    await tick();
    disposers.pop()!();
  }
  const state = readStoredCoinSend(ADDRESS, COIN_ADDR, storage);
  expect(state.seen).toBe(ZERO_HASH);
  expect(state.presses).toEqual({});
});

test("a recovered write retains a second tab’s pending payment, acknowledgement and highest block across reload", async () => {
  vi.useFakeTimers();
  const shared = makeMemoryStorage();
  shared.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, maxBlock: "200", presses: { [WHAT_1]: firstPress } }));
  let full = true;
  const flaky = { getItem: shared.getItem, setItem(key: string, value: string) {
    if (full) throw new Error("storage_full");
    shared.setItem(key, value);
  } };
  const snapshots: Record<string, unknown>[] = [];
  const check: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    snapshots.push(body);
    const results = Object.fromEntries(body.presses.map(({ what }: { what: string }) =>
      [what, { what, status: "checking", finalized: false, blockNumber: "201" }]));
    return Response.json(makeStatus({ blockNumber: body.minBlock === "210" ? "211" : String(200 + snapshots.length), results }));
  };
  const a = mountSendTab(flaky, check);
  await a.controller.openSend();
  await tick();
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, shared).maxBlock).toBe("200");
  let next!: string;
  const b = mountSendTab(shared, async (path, init) => {
    if (path === "/api/coin/send/press") {
      const prepared = makePrepared(JSON.parse(String(init?.body)), "210");
      next = prepared.what;
      return Response.json(prepared);
    }
    return Response.json(makeStatus({ blockNumber: "209", lastHash: WHAT_1, results: { [WHAT_1]: went } }));
  });
  await b.controller.openSend();
  await tick();
  findButton(sheet("sent"), "New send")!.click();
  await tick();
  await sendFive();
  expect(b.approver).toHaveBeenCalledTimes(1);
  b.controller.close();
  full = false;
  await tick(4_010);
  a.controller.close();
  const reload = mountSendTab(shared, check);
  await reload.controller.openSend();
  expect(snapshots.at(-1)).toMatchObject({ shown: WHAT_1, minBlock: "211", presses: [{ what: next }] });
});

test.each(["opening", "preparing", "after handoff"])("a stalled response body while %s recovers through status alone", async (phase) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  let stalled = false;
  let preparations = 0;
  let reads = 0;
  const tab = mountSendTab(storage, async (path, init) => {
    const body = JSON.parse(String(init?.body));
    const preparing = path === "/api/coin/send/press";
    if (preparing) preparations++;
    else reads++;
    if (!stalled && phase === (preparing ? "preparing" : body.presses ? "after handoff" : "opening")) {
      stalled = true;
      return new Response(new ReadableStream());
    }
    if (preparing) return Response.json(makePrepared(body));
    if (!body.presses) return Response.json(makeStatus());
    const what = firstWhat(body);
    return Response.json(makeStatus({ blockNumber: "201", lastHash: what, results: { [what]: { ...went, what } } }));
  });
  void tab.controller.openSend();
  await tick();
  if (phase !== "opening") await sendFive();
  await tick(10);
  expect(stalled).toBe(true);
  await tick(60_000);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(preparations).toBe(phase === "opening" ? 0 : 1);
  expect(tab.approver).toHaveBeenCalledTimes(phase === "after handoff" ? 1 : 0);
  if (phase === "after handoff") expect(sheet("sent").textContent).toContain("5,000");
  else expect(findButton(document, "Next")).toBeDefined();
});

test("recovery checks every saved payment in bounded requests before allowing another send", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const payments = Array.from({ length: 11 }, (_, i) => ({
    ...firstPress, what: "0x" + String(i + 1).padStart(64, "0"), reported: "not_sent",
  }));
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, maxBlock: "200",
    presses: Object.fromEntries(payments.map((p) => [p.what, p])) }));
  const batches: string[][] = [];
  const tab = mountSendTab(storage, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const ids = body.presses.map(({ what }: { what: string }) => what) as string[];
    batches.push(ids);
    if (ids.length > 10) return new Response(null, { status: 400 });
    return Response.json(makeStatus({
      results: Object.fromEntries(ids.map((what) => [what, { ...absent, what }])),
    }));
  });
  await tab.controller.openSend();
  await tick(2_010);
  expect(batches.every((ids) => ids.length <= 10)).toBe(true);
  expect(new Set(batches.flat())).toEqual(new Set(payments.map((p) => p.what)));
  expect(readStoredCoinSend(ADDRESS, COIN_ADDR, storage).presses).toEqual({});
  expect(findButton(document, "Next")).toBeDefined();
  expect(tab.approver).not.toHaveBeenCalled();
});

function interruptedWrites() {
  const shared = makeMemoryStorage();
  shared.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, presses: { [WHAT_1]: firstPress } }));
  let blocked = false;
  const flaky = { getItem: shared.getItem, setItem(key: string, value: string) {
    if (blocked) throw new Error("storage_full");
    shared.setItem(key, value);
  } };
  return { shared, flaky, block(value: boolean) { blocked = value; } };
}

test.each(["shared", "local"])("a %s Cancel survives interrupted writes across finality in either tab", async (side) => {
  vi.useFakeTimers();
  const { shared, flaky, block } = interruptedWrites();
  let height = 201;
  const status: typeof fetch = async (_, init) => Response.json(makeStatus({
    blockNumber: String(height), results: JSON.parse(String(init?.body)).presses
      ? { [WHAT_1]: height === 201 ? missing : absent } : {},
  }));
  const a = await openTab(flaky, status);
  const first = sheet("not-sent");
  await tick(500);
  const b = await openTab(shared, status);
  const second = document.querySelectorAll('[data-coin-send-state="not-sent"]')[1]!;
  block(true);
  height++;
  await tick(1_498); // Only the first tab's timer has fired.
  expect(savedSend(shared).maxBlock).toBe("201");
  if (side === "shared") {
    await clickSendAction(second, "Cancel");
    block(false);
    await clickSendAction(first, "Try again");
    expect([...sheet("details").querySelectorAll("input")].map((input) => input.value)).toEqual(["", ""]);
  } else {
    height++;
    await clickSendAction(first, "Cancel");
    await tick(510);
    expect(savedSend(shared).maxBlock).toBe("203");
    disposers.pop()!();
    block(false);
    await a.controller.openSend();
    await tick();
    expect(sheet("details")).toBeTruthy();
  }
  a.controller.close();
  await openTab(shared, status);
  expect(sheet("not-sent")).toBeNull();
  expect(savedSend(shared).presses).toEqual({});
  expect(a.approver).not.toHaveBeenCalled();
  expect(b.approver).not.toHaveBeenCalled();
});

test("a remote provisional receipt cannot advance the head after another tab observes its disappearance", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  let vanished = false;
  const status: typeof fetch = async () => Response.json(makeStatus(vanished
    ? { blockNumber: "202" }
    : { blockNumber: "201", lastHash: WHAT_1, head: { kind: "unseen", payment: provisional } }));
  const a = await openTab(storage, status);
  vanished = true;
  const b = await openTab(storage, status);
  b.controller.close();
  await tick();
  await clickSendAction(sheet("earlier"), "New send");
  expect(savedSend(storage).seen).toBe(ZERO_HASH);
  expect(sheet("details")).toBeTruthy();
  expect(a.approver).not.toHaveBeenCalled();
});

test.each(["poll", "Cancel", "Try again"])("a remote head returning after provisional absence supersedes the old failure on %s", async (action) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  let phase = 0;
  const status: typeof fetch = async () => Response.json(makeStatus({
    blockNumber: String(201 + phase), lastHash: phase === 1 ? ZERO_HASH : WHAT_1,
    results: phase === 0 ? {} : { [WHAT_1]: phase === 1 ? missing : provisional },
    head: phase === 0 ? { kind: "unseen", payment: provisional }
      : phase === 1 ? { kind: "none", finalized: false } : { kind: "ready" },
  }));
  const a = await openTab(storage, status);
  await clickSendAction(sheet("earlier"), "New send");
  a.controller.close();
  phase++;
  await a.controller.openSend();
  await tick();
  expect(sheet("not-sent")).toBeTruthy();
  phase++;
  if (action === "poll") await tick(2_010);
  else {
    const b = await openTab(storage, status);
    b.controller.close();
    await tick();
    await clickSendAction(sheet("not-sent"), action);
  }
  expect(savedSend(storage).seen).toBe(WHAT_1);
  expect(sheet("not-sent")).toBeNull();
  if (action !== "Cancel") expect(sheet("details")).toBeTruthy();
  expect(a.approver).not.toHaveBeenCalled();
});

test.each(["Done", "New send", "failed write", "unchanged"])("a suspended Sent screen accepts only the same final result on %s", async (action) => {
  vi.useFakeTimers();
  const { shared, flaky, block } = interruptedWrites();
  let final = false;
  const status: typeof fetch = async (_, init) => Response.json(makeStatus({
    blockNumber: final ? "202" : "201", lastHash: WHAT_1,
    results: JSON.parse(String(init?.body)).presses ? { [WHAT_1]: !final ? provisional
      : action === "unchanged" ? went
      : { status: "unclear", finalized: true, what: WHAT_1, txHash: null, blockNumber: "201", at: null } } : {},
  }));
  const a = await openTab(flaky, status);
  const sent = sheet("sent");
  if (action === "failed write") {
    block(true);
    await clickSendAction(sent, "Done");
  }
  final = true;
  const b = await openTab(shared, status);
  if (action !== "unchanged") expect(sheet("unclear").textContent).toContain("Block 201");
  b.controller.close();
  await tick();
  if (action === "failed write") {
    block(false);
    await a.controller.openSend();
    await tick();
  } else await clickSendAction(sent, action === "New send" ? action : "Done");
  if (action !== "unchanged") {
    expect(savedSend(shared).seen).toBe(ZERO_HASH);
    a.controller.close();
    await tick();
    await openTab(shared, status);
    expect(sheet("unclear").textContent).toContain("Check your wallet’s history");
    const done = findButton(sheet("unclear"), "Done")!;
    done.focus();
    for (const type of ["keydown", "keyup"]) {
      done.dispatchEvent(new KeyboardEvent(type, { key: "Escape", bubbles: true, cancelable: true }));
    }
    await tick();
    expect(sheet("unclear")).toBeNull();
    expect(savedSend(shared).seen).toBe(ZERO_HASH);
    await openTab(shared, status);
    await clickSendAction(sheet("unclear"), "Done");
  }
  expect(savedSend(shared).seen).toBe(WHAT_1);
  expect(savedSend(shared).presses).toEqual({});
  expect(a.approver).not.toHaveBeenCalled();
});

test("equal failed amounts identify each original recipient across Try again and reload", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const prior = { ...firstPress, reported: "sent", acknowledged: true };
  storage.setItem(sendKey, JSON.stringify({ seen: WHAT_2, presses: {
    [WHAT_1]: prior, [WHAT_2]: { ...prior, what: WHAT_2, before: WHAT_1, to: RECIPIENT_2 },
  } }));
  const status: typeof fetch = async (_, init) => Response.json(makeStatus({
    blockNumber: "202", head: JSON.parse(String(init?.body)).shown === ZERO_HASH
      ? { kind: "ready" } : { kind: "none", finalized: true },
    results: { [WHAT_1]: absent, [WHAT_2]: { what: WHAT_2, status: "replaced", finalized: true,
      lastHash: ZERO_HASH, replacedBy: { status: "none", lastHash: ZERO_HASH } } },
  }));
  await openTab(storage, status);
  expect(sheet("not-sent").textContent).toContain("0x7a3f…c21d");
  await clickSendAction(sheet("not-sent"), "Try again");
  expect(sheet("not-sent").textContent).toContain("0x9b4e…a912");
  disposers.pop()!();
  await openTab(storage, status);
  expect(sheet("not-sent").textContent).toContain("0x9b4e…a912");
  expect(sheet("not-sent").textContent).not.toContain("0x7a3f…c21d");
  await clickSendAction(sheet("not-sent"), "Cancel");
  expect(savedSend(storage).presses).toEqual({});
});

test("a later Checking read blocks stale Try again without forgetting a pending failure", async () => {
  vi.useFakeTimers();
  const { shared } = interruptedWrites();
  let phase = 0;
  const status: typeof fetch = async () => Response.json(makeStatus({
    blockNumber: String(201 + phase), results: { [WHAT_1]: phase === 1
      ? { status: "checking", finalized: false, what: WHAT_1, blockNumber: "202" } : missing },
  }));
  const a = await openTab(shared, status);
  phase++;
  const b = await openTab(shared, status);
  b.controller.close();
  await tick();
  await clickSendAction(sheet("not-sent"), "Try again");
  expect(sheet("checking")).toBeTruthy();
  phase++;
  await tick(2_010);
  expect(sheet("not-sent").textContent).toContain("5,000");
  expect(a.approver).not.toHaveBeenCalled();
});

test("an interrupted remote acknowledgement cannot overwrite a newer empty observation", async () => {
  vi.useFakeTimers();
  const { shared, flaky, block } = interruptedWrites();
  shared.map.clear();
  let vanished = false;
  const requests: string[] = [];
  const status: typeof fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)).shown);
    return Response.json(makeStatus(vanished
      ? { blockNumber: "202" }
      : { blockNumber: "201", lastHash: WHAT_1, head: { kind: "unseen", payment: provisional } }));
  };
  const a = await openTab(flaky, status);
  block(true);
  await clickSendAction(sheet("earlier"), "New send");
  a.controller.close();
  vanished = true;
  await openTab(shared, status);
  disposers.pop()!();
  block(false);
  await a.controller.openSend();
  await tick();
  expect(requests.at(-1)).toBe(ZERO_HASH);
  expect(savedSend(shared).seen).toBe(ZERO_HASH);
  expect(sheet("details")).toBeTruthy();
});

test("a replacement that becomes Unclear requires its own explicit confirmation", async () => {
  vi.useFakeTimers();
  const { shared } = interruptedWrites();
  let changed = false;
  const status: typeof fetch = async () => {
    const payment = changed
      ? { status: "unclear" as const, what: WHAT_0, finalized: true as const, blockNumber: "201", txHash: null, at: null }
      : { ...winner, finalized: false };
    return Response.json(makeStatus({
      blockNumber: changed ? "202" : "201", lastHash: WHAT_0, head: { kind: "unseen", payment },
      results: { [WHAT_1]: { what: WHAT_1, status: "replaced", finalized: changed,
        lastHash: WHAT_0, replacedBy: payment } },
    }));
  };
  await openTab(shared, status);
  changed = true;
  const b = await openTab(shared, status);
  b.controller.close();
  await tick();
  await clickSendAction(sheet("earlier"), "New send");
  expect(savedSend(shared).seen).toBe(ZERO_HASH);
  expect(sheet("unclear").textContent).toContain("0x7a3f…c21d");
  await clickSendAction(sheet("unclear"), "Done");
  expect(savedSend(shared).seen).toBe(WHAT_0);
  expect(savedSend(shared).presses).toEqual({});
});

test("a new remote receipt blocks a retry even when the final original is already retired", async () => {
  vi.useFakeTimers();
  const { shared } = interruptedWrites();
  let changed = false;
  const status: typeof fetch = async () => Response.json(makeStatus(changed
    ? { blockNumber: "202", lastHash: WHAT_0, head: { kind: "unseen", payment: winner } }
    : { blockNumber: "201", results: { [WHAT_1]: absent } }));
  const a = await openTab(shared, status);
  await clickSendAction(sheet("not-sent"), "Try again");
  expect(sheet("details").querySelector("input")?.value).toBe(RECIPIENT);
  changed = true;
  const b = await openTab(shared, status);
  b.controller.close();
  await tick();
  await clickSendAction(sheet("details"), "Next");
  expect(sheet("review")).toBeNull();
  expect(sheet("earlier").textContent).toContain("9,000");
  expect(a.approver).not.toHaveBeenCalled();
});

test("ten final corrections cannot starve a recovered eleventh press or hide its win", async () => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const originals = Array.from({ length: 10 }, (_, i) => ({
    ...firstPress, what: "0x" + String(i + 1).padStart(64, "0"), amount: i + 1, reported: "not_sent",
  }));
  storage.setItem(sendKey, JSON.stringify({ seen: ZERO_HASH, maxBlock: "200",
    presses: Object.fromEntries([...originals, firstPress].map((p) => [p.what, p])) }));
  const batches: string[][] = [];
  const tab = await openTab(storage, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const ids: string[] = (body.presses ?? []).map(({ what }: { what: string }) => what);
    batches.push(ids);
    return Response.json(makeStatus({
      blockNumber: "202", lastHash: WHAT_1,
      head: body.shown === WHAT_1 ? { kind: "ready" } : { kind: "unseen", payment: went },
      results: Object.fromEntries(ids.map((what) => [what, what === WHAT_1 ? went : {
        what, status: "replaced", finalized: true, lastHash: WHAT_1, replacedBy: went,
      }])),
    }));
  });
  expect(sheet("details")).toBeNull();
  await tick(2_010);
  expect(new Set(batches.flat())).toEqual(new Set([...originals, firstPress].map((p) => p.what)));
  expect(sheet("sent").textContent).toContain("5,000");
  await clickSendAction(sheet("sent"), "New send");
  const remaining = new Set(originals.map((p) => p.what));
  while (remaining.size) {
    expect(sheet("details")).toBeNull();
    const panel = sheet("earlier");
    expect(panel.textContent).toContain("5,000");
    const original = tab.controller.earlier()?.original;
    expect(remaining.delete(original!.what)).toBe(true);
    expect(panel.textContent).toContain(`${original!.amount} $HARBOR to 0x7a3f…c21d`);
    await clickSendAction(panel, "New send");
  }
  expect(batches.every((ids) => ids.length <= 10)).toBe(true);
  expect(savedSend(storage)).toMatchObject({ seen: WHAT_1, presses: {} });
  expect(sheet("details")).toBeTruthy();
  expect(tab.approver).not.toHaveBeenCalled();
});

const remoteWarning = {
  status: "unclear" as const, what: WHAT_1, finalized: true as const,
  blockNumber: "201", txHash: null, at: null,
};

test.each(["gone", "warning", "final", "missing", "prepare"])(
  "a matching remote head stays under observation through an unchanged poll until %s", async (end) => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    let reads = 0;
    const tab = await openTab(storage, async (path, init) => {
      const body = JSON.parse(String(init?.body));
      const asked = body.presses?.some((p: { what: string }) => p.what === WHAT_1);
      if (path === "/api/coin/send/press") {
        if (!asked) return Response.json(makePrepared(body, "203"));
        return Response.json({ ...makeStatus({ blockNumber: "203", lastHash: WHAT_1,
          results: { [WHAT_1]: remoteWarning } }), head: undefined, kind: "prior_went", payment: remoteWarning });
      }
      const height = String(200 + ++reads);
      if (reads === 1) return Response.json(makeStatus({ blockNumber: height, lastHash: WHAT_1,
        head: { kind: "unseen", payment: provisional } }));
      if (reads > 2 && end === "gone") return Response.json(makeStatus({ blockNumber: height,
        head: { kind: "none", finalized: true }, results: asked ? { [WHAT_1]: absent } : {} }));
      const result = reads === 2 ? provisional : end === "warning" ? remoteWarning : went;
      return Response.json(makeStatus({ blockNumber: height, lastHash: WHAT_1,
        results: asked && !(end === "missing" && reads > 2) ? { [WHAT_1]: result } : {} }));
    });
    await clickSendAction(sheet("earlier"), "New send");
    await tick(2_010);
    expect(sheet("details")).toBeTruthy();
    expect(savedSend(storage).remote?.finalized).toBe(false);
    if (end === "prepare") await sendFive();
    else await tick(2_010);
    if (end === "gone") expect(sheet("not-sent").textContent).toContain("5,000");
    else if (end === "missing") expect(sheet("checking")).toBeTruthy();
    else if (end === "final") {
      expect(savedSend(storage).remote?.finalized).toBe(true);
      await tick(4_010);
      expect(reads).toBe(3);
      expect(sheet("details")).toBeTruthy();
    } else {
      expect(sheet("unclear").textContent).toContain("Block 201");
      tab.controller.close();
      await tab.controller.openSend();
      await tick();
      expect(sheet("unclear")).toBeTruthy();
      await clickSendAction(sheet("unclear"), "New send");
      expect(sheet("details")).toBeTruthy();
    }
    expect(tab.approver).not.toHaveBeenCalled();
  },
);

test.each(["same", "warning"])("a recovered remote decision after a ready poll meets a newer %s receipt", async (end) => {
  vi.useFakeTimers();
  const { shared, flaky, block } = interruptedWrites();
  shared.map.clear();
  let height = 201;
  const shown: string[] = [];
  const status: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    shown.push(body.shown);
    const payment = height < 203 ? provisional : end === "same" ? went : remoteWarning;
    return Response.json(makeStatus({ blockNumber: String(height), lastHash: WHAT_1,
      head: body.shown === WHAT_1 ? { kind: "ready" } : { kind: "unseen", payment },
      results: body.presses ? { [WHAT_1]: payment } : {} }));
  };
  const a = await openTab(flaky, status);
  block(true);
  await clickSendAction(sheet("earlier"), "New send");
  height++;
  await tick(2_010);
  expect(shown.at(-1)).toBe(WHAT_1);
  a.controller.close();
  height++;
  const b = await openTab(shared, status);
  expect(savedSend(shared).seen).toBe(ZERO_HASH);
  b.controller.close();
  block(false);
  height++;
  await a.controller.openSend();
  await tick();
  const expected = end === "same" ? WHAT_1 : ZERO_HASH;
  expect(shown.at(-1)).toBe(expected);
  expect(savedSend(shared).seen).toBe(expected);
  expect(sheet("earlier")).toBeNull();
  expect(sheet(end === "same" ? "details" : "unclear")).toBeTruthy();
  expect(a.approver).not.toHaveBeenCalled();
});

test.each(["before submit", "in flight"])("ordinary Review expires when another tab dismisses a reversal %s", async (timing) => {
  vi.useFakeTimers();
  const storage = makeMemoryStorage();
  const presses: string[] = [];
  let vanish = false;
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => { finish = resolve; });
  const status: typeof fetch = async (path, init) => {
    const body = JSON.parse(String(init?.body));
    if (path === "/api/coin/send/press") {
      presses.push(body.shown);
      return delayed;
    }
    return Response.json(makeStatus(!vanish
      ? { blockNumber: "201", lastHash: WHAT_1, head: { kind: "unseen", payment: provisional } }
      : body.shown === WHAT_1 ? { blockNumber: "202", head: { kind: "none", finalized: true },
        results: body.presses ? { [WHAT_1]: absent } : {} }
      : { blockNumber: "203" }));
  };
  const a = await openTab(storage, status);
  await clickSendAction(sheet("earlier"), "New send");
  a.controller.setTo(RECIPIENT);
  a.controller.setAmount("5000");
  await a.controller.goToReview();
  await tick();
  const send = findButton(sheet("review"), "Send 5,000 $HARBOR")!;
  if (timing === "in flight") {
    send.click();
    await tick();
  }
  vanish = true;
  await openTab(storage, status);
  await clickSendAction(sheet("not-sent"), "Cancel");
  expect(savedSend(storage).seen).toBe(ZERO_HASH);
  if (timing === "before submit") send.click();
  finish(Response.json({ ...makeStatus({ blockNumber: "203" }), head: undefined, kind: "none", finalized: true }));
  await tick();
  expect(presses).toEqual(timing === "before submit" ? [] : [WHAT_1]);
  expect(sheet("review")).toBeNull();
  expect([...sheet("details").querySelectorAll("input")].map((input) => input.value)).toEqual(["", ""]);
  expect(savedSend(storage).seen).toBe(ZERO_HASH);
  expect(a.approver).not.toHaveBeenCalled();
});
