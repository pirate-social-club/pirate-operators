// Behavioral component + client + codec tests for Track Q2c-1:
// Saving Price, Premium, Reserved, Sales, and Entrance Protection via C2 + Wallet.
// Exercises exact server wire shapes from services/pirate-operator-write-api.ts and
// packages/community-names/operator-write-intent.ts.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ManageTldsPage,
  type ManageTldsPageProps,
  type ManageTldsView,
} from "../src/shell/names/manage-tlds-page.tsx";
import {
  createOperatorNamesClient,
  mapOperatorOverridesToScreen,
  type OperatorClaimsEnabledResponse,
  type OperatorLengthPrice,
  type OperatorOverridesResponse,
  type OperatorPolicyResponse,
  type OperatorTldSummary,
  type OperatorWriteCall,
  type OperatorWritePreviewRequest,
  type OperatorWriteResumeRequest,
} from "../src/shell/names/operator-names-client.ts";
import {
  createEip1193OperatorWallet,
  type OperatorWalletSendResult,
  type OperatorWalletSigner,
} from "../src/shell/names/operator-wallet.ts";
import {
  buildEntranceRepairChanges,
  buildPremiumChanges,
  buildPriceChanges,
  buildReservedChanges,
  canonicalLabelAscii,
  canonicalLabelVisualLength,
  isPricePolicyEditable,
  mapBlockedPriceToLengthRow,
  parseRoyaltyPercentToBps,
  parseTokenAmountToAtomic,
} from "../src/shell/names/operator-write-codec.ts";
import {
  createMemoryWriteLock,
  createMemoryWriteStorage,
  writeDeliveryQueueKey,
  writeStorageKey,
  type OperatorCurrentAttemptRecord,
  type OperatorPendingHashDelivery,
  type OperatorWriteStorage,
} from "../src/shell/names/operator-write-flow.ts";

const OPERATOR_ADDR = "0x1111111111111111111111111111111111111111";
const OTHER_WALLET = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SELLER_ADDR = "0x5555555555555555555555555555555555555555";
const REGISTRY_ADDR = "0x2222222222222222222222222222222222222222";
const BLOCK_HASH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PLAN_ID = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TX_HASH_1 = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const TX_HASH_2 = "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const E18 = (whole: string) => `${whole}${"0".repeat(18)}`;

let disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers = [];
  document.body.replaceChildren();
  vi.useRealTimers();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function makeSummary(overrides: Partial<OperatorTldSummary> = {}): OperatorTldSummary {
  return {
    tld: "harbor",
    displayTld: "harbor",
    namespaceId: "0x1111111111111111111111111111111111111111111111111111111111111111",
    claimsEnabled: true,
    retired: false,
    enrollmentEpoch: 1,
    authorityStatus: "open",
    authorityValidUntil: "1900000000",
    issuanceEnabled: true,
    salesEnabled: true,
    indexUpToDate: true,
    indexedBlockNumber: "100",
    backfilledBlock: "100",
    countsKnown: true,
    activeCount: 42,
    graceCount: 0,
    recordsStatus: "ok",
    needsSwitch: false,
    confirmations: 12,
    ...overrides,
  };
}

function makeClaims(overrides: Partial<OperatorClaimsEnabledResponse> = {}): OperatorClaimsEnabledResponse {
  return {
    tld: "harbor",
    namespaceId: "0x1111111111111111111111111111111111111111111111111111111111111111",
    claimsEnabled: true,
    salesEnabled: true,
    salesHeadAgreement: "agreed",
    pricingState: "paid",
    version: 1_700_000_000_001,
    enrollmentEpoch: 1,
    existingClaimsPreserved: true,
    recentAudits: [],
    ...overrides,
  };
}

function makeDefaultLengthPrices(): readonly OperatorLengthPrice[] {
  return [
    { length: 1, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: "0" },
    { length: 2, repeats: false, primaryPrice: E18("100"), annualRenewalPrice: E18("200") },
    { length: 3, repeats: false, primaryPrice: E18("50"), annualRenewalPrice: E18("100") },
    { length: 4, repeats: false, primaryPrice: E18("25"), annualRenewalPrice: E18("25") },
    { length: 5, repeats: false, primaryPrice: E18("25"), annualRenewalPrice: E18("25") },
    { length: 6, repeats: false, primaryPrice: E18("5"), annualRenewalPrice: E18("5") },
    { length: 7, repeats: false, primaryPrice: E18("5"), annualRenewalPrice: E18("5") },
    { length: 8, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: E18("1") },
  ];
}

function makePolicy(overrides: Partial<OperatorPolicyResponse> = {}): OperatorPolicyResponse {
  return {
    tld: "harbor",
    displayTld: "harbor",
    retired: false,
    enrollmentEpoch: 1,
    operator: OPERATOR_ADDR,
    entranceLabel: "club",
    entranceProtectionDrift: false,
    safeBlockNumber: "100",
    safeBlockHash: BLOCK_HASH,
    authorityStatus: "open",
    paymentTokenDecimals: 18,
    salesEnabled: true,
    royaltyBps: 250,
    minFreeLabelLength: 8,
    lengthPrices: makeDefaultLengthPrices(),
    hasExtraTiers: false,
    distinctLongRenewals: false,
    ...overrides,
  };
}

function makeOverrides(overrides: Partial<OperatorOverridesResponse> = {}): OperatorOverridesResponse {
  return {
    tld: "harbor",
    displayTld: "harbor",
    retired: false,
    enrollmentEpoch: 1,
    entranceLabel: "club",
    safeBlockNumber: "100",
    safeBlockHash: BLOCK_HASH,
    indexedBlockNumber: "100",
    overrideEpoch: "1",
    paymentTokenDecimals: 18,
    indexUpToDate: true,
    snapshotReady: true,
    countsKnown: true,
    pricedCount: 2,
    reservedCount: 4,
    sellers: [SELLER_ADDR],
    overrides: [
      {
        label: "admin",
        displayLabel: "admin",
        visibleLength: 5,
        hasPremiumPrice: true,
        primaryPrice: "not_for_sale",
        annualRenewalPrice: "0",
        isBlocked: true,
        reservedFor: null,
        isCommunityEntrance: false,
      },
      {
        label: "club",
        displayLabel: "club",
        visibleLength: 4,
        hasPremiumPrice: true,
        primaryPrice: "not_for_sale",
        annualRenewalPrice: "0",
        isBlocked: true,
        reservedFor: null,
        isCommunityEntrance: true,
      },
      {
        label: "dj",
        displayLabel: "dj",
        visibleLength: 2,
        hasPremiumPrice: true,
        primaryPrice: E18("250"),
        annualRenewalPrice: E18("250"),
        isBlocked: false,
        reservedFor: null,
        isCommunityEntrance: false,
      },
      {
        label: "nightowl",
        displayLabel: "nightowl",
        visibleLength: 8,
        hasPremiumPrice: false,
        primaryPrice: null,
        annualRenewalPrice: null,
        isBlocked: false,
        reservedFor: OTHER_WALLET,
        isCommunityEntrance: false,
      },
      {
        label: "vault",
        displayLabel: "vault",
        visibleLength: 5,
        hasPremiumPrice: true,
        primaryPrice: E18("90"),
        annualRenewalPrice: E18("180"),
        isBlocked: false,
        reservedFor: SELLER_ADDR,
        isCommunityEntrance: false,
      },
    ],
    nextCursor: null,
    ...overrides,
  };
}

function makeCall(overrides: Partial<OperatorWriteCall> = {}): OperatorWriteCall {
  return {
    chainId: 6343,
    from: OPERATOR_ADDR,
    to: REGISTRY_ADDR,
    value: "0",
    data: "0x12345678",
    method: "setRoyaltyBps",
    ...overrides,
  };
}

function makeReady(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready",
    planId: PLAN_ID,
    expectedSigner: OPERATOR_ADDR,
    ownerApprovalRequired: false,
    paymentTokenDecimals: 18,
    expiresInSeconds: 60,
    effects: [{ method: "setRoyaltyBps" }],
    completed: 0,
    confirmed: [],
    call: makeCall(),
    ...overrides,
  };
}

function makeStoredAttempt(
  overrides: Partial<OperatorCurrentAttemptRecord> = {},
): OperatorCurrentAttemptRecord {
  return {
    attemptId: "att-stored-1",
    tld: "harbor",
    planId: PLAN_ID,
    stepIndex: 0,
    totalSteps: 1,
    binding: { operator: OPERATOR_ADDR, enrollmentEpoch: 1 },
    request: {
      review: {
        operator: OPERATOR_ADDR,
        enrollmentEpoch: 1,
        safeBlockNumber: "100",
        safeBlockHash: BLOCK_HASH,
      },
      changes: { royaltyBps: 500 },
    },
    baseline: { royaltyBps: 250 },
    createdAtMs: Date.now(),
    transactionHash: null,
    ...overrides,
  };
}

function readSave(storage: OperatorWriteStorage) {
  return JSON.parse(storage.getItem(writeStorageKey("harbor")) ?? '{"active":null,"unacked":[]}') as {
    active: (OperatorCurrentAttemptRecord & { state: string }) | null;
    unacked: { transactionHash: string }[];
    receipts?: { planId: string; transactionHash: string }[];
  };
}

function expectConflict(storage: OperatorWriteStorage) {
  const saved = readSave(storage);
  expect(saved.active).toMatchObject({ state: "conflict", transactionHash: TX_HASH_1 });
  expect(saved.unacked).toEqual([]);
  expect(storage.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();
}

async function settle(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    flush();
  }
}

async function mountPage(props: ManageTldsPageProps): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const resolvedProps: ManageTldsPageProps = {
    writeLock: createMemoryWriteLock(),
    ...props,
  };
  const dispose = render(() => <ManageTldsPage {...resolvedProps} />, host);
  disposers.push(dispose);
  await settle();
  return host;
}

function findButtonByText(root: ParentNode, pattern: RegExp): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find((node) => pattern.test(node.textContent ?? ""));
  if (!button) throw new Error(`Button matching ${pattern} not found in:\n${root.textContent}`);
  return button;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeWallet(
  options: {
    account?: string | null;
    chainId?: number;
    sendCall?: (call: OperatorWriteCall) => Promise<OperatorWalletSendResult>;
  } = {},
) {
  const sendSpy = vi.fn(
    options.sendCall ?? (async () => ({ status: "sent", transactionHash: TX_HASH_1 }) as const),
  );
  const wallet: OperatorWalletSigner = {
    getAccount: vi.fn(async () => (options.account === undefined ? OPERATOR_ADDR : options.account)),
    getChainId: vi.fn(async () => options.chainId ?? 6343),
    sendCall: sendSpy,
  };
  return { wallet, sendSpy };
}

describe("Track Q2c-1 pure BigInt codec, cap, hold isolation, and wallet wrapper", () => {
  test("converts decimal prices and royalty percents via exact BigInt/integer math and retains extra tiers beyond 8 chars", () => {
    expect(parseTokenAmountToAtomic("0", 18)).toBe("0");
    expect(parseTokenAmountToAtomic("Free", 18)).toBe("0");
    expect(parseTokenAmountToAtomic("1,000", 18)).toBe(E18("1000"));
    expect(parseTokenAmountToAtomic("0.123456789012345678", 18)).toBe("123456789012345678");
    expect(parseTokenAmountToAtomic("1000000.000000000000000001", 18)).toBe("1000000000000000000000001");
    expect(parseTokenAmountToAtomic("25.5", 6)).toBe("25500000");
    // Too many fractional digits -> rejected
    expect(parseTokenAmountToAtomic("1.23", 1)).toBeNull();
    expect(parseTokenAmountToAtomic("10", null)).toBeNull();

    expect(parseRoyaltyPercentToBps("0")).toBe(0);
    expect(parseRoyaltyPercentToBps("2.5")).toBe(250);
    expect(parseRoyaltyPercentToBps("5")).toBe(500);
    expect(parseRoyaltyPercentToBps("2.05")).toBe(205);
    expect(parseRoyaltyPercentToBps("100")).toBe(10_000);
    expect(parseRoyaltyPercentToBps("100.01")).toBeNull();
    expect(parseRoyaltyPercentToBps("1.234")).toBeNull();

    // Policy with 10 tiers (distinct renewals at 9 and 10 characters)
    const policy10 = makePolicy({
      hasExtraTiers: true,
      distinctLongRenewals: true,
      lengthPrices: [
        ...makeDefaultLengthPrices().slice(0, 7),
        { length: 8, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: E18("1") },
        { length: 9, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: E18("2") },
        { length: 10, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: E18("3") },
      ],
    });
    const built = buildPriceChanges(
      [
        { first: "0", varies: true }, // 8+
        { first: "7" }, // 7 changed from 5 -> 7
        { first: "5" },
        { first: "25" },
        { first: "25" },
        { first: "50", after: "100" },
        { first: "100", after: "200" },
        { first: "0", off: true },
      ],
      { discount: "0", royalty: "3.25" },
      policy10,
    );
    expect(built.error).toBeUndefined();
    expect(built.changes?.royaltyBps).toBe(325);
    expect(built.changes?.tiers).toHaveLength(10);
    expect(built.changes?.tiers?.[6]).toEqual({ primary: E18("7"), renewal: E18("7") });
    // Distinct renewals for lengths 9 and 10 are retained verbatim!
    expect(built.changes?.tiers?.[8]).toEqual({ primary: "not_for_sale", renewal: E18("2") });
    expect(built.changes?.tiers?.[9]).toEqual({ primary: "not_for_sale", renewal: E18("3") });
  });

  test("enforces 16-name cap on Premium & Reserved, never sends other-wallet/auction holds, and repairs entrance as not_for_sale premium", () => {
    const policy = makePolicy({ entranceProtectionDrift: true });
    const overrides = makeOverrides();

    // 17 premium changes (retaining unchanged read-only `vault`) -> rejected
    const seventeenPremium = [
      { label: "vault", price: { first: "90", after: "180" } },
      ...Array.from({ length: 17 }, (_, i) => ({
        label: `prem${i + 1}`,
        price: { first: "10" },
      })),
    ];
    expect(buildPremiumChanges(seventeenPremium, overrides, policy).error).toBe("too_many_changes");

    // 17 reserved changes -> rejected
    const seventeenReserved = Array.from({ length: 17 }, (_, i) => `res${i + 1}`);
    expect(buildReservedChanges(seventeenReserved, overrides, policy).error).toBe("too_many_changes");

    // Reserved diff: removes `admin`, adds `support`; attempting to touch held `nightowl` / `vault` / `club` fails closed!
    expect(buildReservedChanges(["support", "nightowl"], overrides, policy).error).toBe("protected_hold");
    expect(buildReservedChanges(["support", "vault"], overrides, policy).error).toBe("protected_hold");
    expect(buildReservedChanges(["support", "club"], overrides, policy).error).toBe("protected_entrance");
    const resBuilt = buildReservedChanges(["support"], overrides, policy);
    expect(resBuilt.error).toBeUndefined();
    expect(resBuilt.changes?.reservations).toBeUndefined();
    expect(resBuilt.changes?.premiums).toEqual([
      { label: "support", price: { primary: "not_for_sale", renewal: E18("5") } },
      { label: "admin", price: null },
    ]);

    // Entrance repair sends `premiums: [{ label: "club", price: { primary: "not_for_sale", renewal } }]`
    // using the current length-4 tier renewal ($25), NEVER `reservations`!
    const repair = buildEntranceRepairChanges(policy, overrides);
    expect(repair).toEqual({
      premiums: [{ label: "club", price: { primary: "not_for_sale", renewal: E18("25") } }],
    });
    expect(repair?.reservations).toBeUndefined();

    // Blocked price routes to exact length row via BigInt + decimals
    const route = mapBlockedPriceToLengthRow(
      { primary: E18("50"), renewal: E18("100") },
      18,
      undefined,
      policy.lengthPrices,
    );
    expect(route.lengthLabel).toBe("3 characters");
    expect(route.formattedPrice).toBe("$50");
  });

  test("EIP-1193 wallet wrapper classifies 4001 as rejected and closed/timeout errors as ambiguous", async () => {
    const rejectedWallet = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") return [OPERATOR_ADDR];
        if (method === "eth_chainId") return "0x18c7";
        const err = new Error("User denied") as Error & { code: number };
        err.code = 4001;
        throw err;
      },
    });
    expect(await rejectedWallet.sendCall(makeCall())).toEqual({ status: "rejected" });

    const timeoutWallet = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") return [OPERATOR_ADDR];
        if (method === "eth_chainId") return "0x18c7";
        throw new Error("Wallet popup closed without answer");
      },
    });
    expect((await timeoutWallet.sendCall(makeCall())).status).toBe("ambiguous");
  });
});

describe("ManageTldsPage (Track Q2c-1 C2 + Wallet Save Flows)", () => {
  test("1. single-step save persists { planId, transactionHash } BEFORE write-resume, polls waiting -> complete -> done + refresh", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    const previewBodies: OperatorWritePreviewRequest[] = [];
    const resumeBodies: OperatorWriteResumeRequest[] = [];
    let persistedBeforeFirstResume: string | null = null;
    let resumeCalls = 0;
    let serverRoyaltyBps = 250;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ royaltyBps: serverRoyaltyBps }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        expect((init?.headers as Record<string, string>)?.["x-csrf-token"]).toBe("csrf-123");
        previewBodies.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        if (resumeCalls === 0) {
          persistedBeforeFirstResume = storage.getItem(writeStorageKey("harbor"));
        }
        resumeCalls += 1;
        resumeBodies.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        if (resumeCalls === 1) {
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
        }
        serverRoyaltyBps = 500;
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet, sendSpy } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "csrf-123" });
    const host = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });

    const royaltyInput = host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!;
    expect(royaltyInput).toBeTruthy();
    setInputValue(royaltyInput, "5");
    await settle();

    findButtonByText(host, /^Save$/u).click();
    await settle();

    // Exact review + ONLY royaltyBps changed (tiers omitted!)
    expect(previewBodies).toHaveLength(1);
    expect(previewBodies[0]).toEqual({
      review: {
        operator: OPERATOR_ADDR,
        enrollmentEpoch: 1,
        safeBlockNumber: "100",
        safeBlockHash: BLOCK_HASH,
      },
      changes: { royaltyBps: 500 },
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Hash was persisted BEFORE first write-resume call!
    expect(persistedBeforeFirstResume).not.toBeNull();
    const savedAttempt = JSON.parse(persistedBeforeFirstResume!).active as OperatorCurrentAttemptRecord;
    expect(savedAttempt.planId).toBe(PLAN_ID);
    expect(savedAttempt.transactionHash).toBe(TX_HASH_1);

    // Currently polling `waiting` -> SaveSheet shows "Saving…"
    expect(document.body.textContent).toContain("Saving…");
    expect(resumeBodies[0]).toEqual({ planId: PLAN_ID, transactionHash: TX_HASH_1 });

    // Advance poll timer -> server returns `complete` -> storage cleared + SaveSheet shows "Saved" + policy refreshed!
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(document.body.textContent).toContain("Saved");
    expect(storage.getItem(writeStorageKey("harbor"))).toBeNull();
  });

  test("2. multi-step save waits for user tap on next part, fetches fresh ready before wallet, and refusal in middle shows part (not rejected)", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let resumeCalls = 0;
    const step1Call = makeCall({ data: "0x11111111", method: "setLengthPrices" });
    const step2StaleCall = makeCall({ data: "0x22222222", method: "setRoyaltyBps" });
    const step2FreshCall = makeCall({ data: "0x33333333", method: "setRoyaltyBps" });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(
          makeReady({
            effects: [{ method: "setLengthPrices" }, { method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
            completed: 0,
            call: step1Call,
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
        }
        if (resumeCalls === 2) {
          // Step 1 confirmed -> ready for step 2
          return jsonResponse(
            makeReady({
              effects: [{ method: "setLengthPrices" }, { method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
              completed: 1,
              confirmed: [{ hashTx: TX_HASH_1 }],
              call: step2StaleCall,
            }),
          );
        }
        // Fresh ready right before opening wallet for step 2!
        return jsonResponse(
          makeReady({
            effects: [{ method: "setLengthPrices" }, { method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
            completed: 1,
            confirmed: [{ hashTx: TX_HASH_1 }],
            call: step2FreshCall,
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    let walletCalls = 0;
    const { wallet, sendSpy } = makeWallet({
      sendCall: async () => {
        walletCalls += 1;
        if (walletCalls === 1) return { status: "sent", transactionHash: TX_HASH_1 };
        return { status: "rejected" };
      },
    });
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "4");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Poll confirms step 1 -> transitions to "next" WITHOUT auto-opening wallet!
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Confirm the next part");
    expect(document.body.textContent).toContain("1 of 3 saved");

    // User taps Confirm -> fetches FRESH ready (step2FreshCall!) -> wallet refuses -> phase "part"!
    findButtonByText(document.body, /^Confirm$/u).click();
    await settle();
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[1]?.[0]).toEqual(step2FreshCall);
    expect(document.body.textContent).toContain("Couldn’t save everything");
    expect(document.body.textContent).not.toContain("Nothing was changed.");
  });

  test("3. reload with persisted { planId, transactionHash } automatically replays hash to write-resume without re-opening wallet", async () => {
    const storage = createMemoryWriteStorage();
    storage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-reload-1", transactionHash: TX_HASH_1 })),
    );

    const resumeBodies: OperatorWriteResumeRequest[] = [];
    let resolveResume!: (res: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeBodies.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return new Promise<Response>((resolve) => {
          resolveResume = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet, sendSpy } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      initialView: { page: "tld", tld: "harbor" },
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(resumeBodies).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
    expect(host.textContent).toContain("Saving…");

    resolveResume(
      jsonResponse({
        status: "complete",
        planId: PLAN_ID,
        completed: 1,
        effects: [{ method: "setRoyaltyBps" }],
        confirmed: [{ hashTx: TX_HASH_1 }],
      }),
    );
    await settle();
    expect(storage.getItem(writeStorageKey("harbor"))).toBeNull();
  });

  test("4. wallet closed without answer (ambiguous) and 202 missing_transaction_hash stay on saving and NEVER re-offer the same call", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let resumeCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(makeReady());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 202);
        }
        // Even if server later returns ready for step 0, NEVER offer the same call to wallet again!
        return jsonResponse(makeReady({ completed: 0 }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet, sendSpy } = makeWallet({
      sendCall: async () => ({ status: "ambiguous", reason: "popup_closed" }),
    });
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "6");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(resumeCalls).toBe(1);
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");

    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(resumeCalls).toBe(2);
    // Still NEVER offered the same call again!
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Saving…");
  });

  test("5. two-tab coordination: second tab sees active pending plan/hash and NEVER opens the wallet", async () => {
    const sharedStorage = createMemoryWriteStorage();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const tab1Wallet = makeWallet();
    const tab2Wallet = makeWallet();
    const sharedLock = createMemoryWriteLock();
    const client = createOperatorNamesClient({ fetch: fetchMock });

    const host1 = await mountPage({
      client,
      wallet: tab1Wallet.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLock,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    const host2 = await mountPage({
      client,
      wallet: tab2Wallet.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLock,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });

    // Tab 1 starts save and broadcasts tx hash
    setInputValue(host1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host1, /^Save$/u).click();
    await settle();
    expect(tab1Wallet.sendSpy).toHaveBeenCalledTimes(1);

    // Tab 2 tries to save the same TLD -> MUST NOT open wallet!
    setInputValue(host2.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "7");
    await settle();
    findButtonByText(host2, /^Save$/u).click();
    await settle();
    expect(tab2Wallet.sendSpy).not.toHaveBeenCalled();
  });

  test("6. wrong wallet, ownerApprovalRequired, 409 conflict + blockedPrice routing, and 503 recovery while saving", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let mode: "wrong-wallet" | "owner" | "conflict" | "blocked-price" | "503-recover" = "wrong-wallet";
    let resumeCalls = 0;
    let policyFetches = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        policyFetches += 1;
        return jsonResponse(makePolicy());
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        if (mode === "owner") {
          return jsonResponse({
            status: "blocked",
            planId: PLAN_ID,
            ownerApprovalRequired: true,
            reason: "product_owner_approval_required",
            completed: 0,
          });
        }
        if (mode === "conflict") {
          return jsonResponse({ status: "conflict", error: "snapshot_changed", planId: PLAN_ID }, 409);
        }
        if (mode === "blocked-price") {
          return jsonResponse(
            {
              status: "conflict",
              error: "blocked_name",
              planId: PLAN_ID,
              blockedPrice: { primary: E18("50"), renewal: E18("100") },
              paymentTokenDecimals: 18,
            },
            409,
          );
        }
        return jsonResponse(makeReady());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "source_unavailable" }, 503);
        }
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // A. Wrong wallet -> shows Wrong wallet + expected short address, zero sendCall!
    const wrongWallet = makeWallet({ account: OTHER_WALLET });
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      wallet: wrongWallet.wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();
    expect(wrongWallet.sendSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Wrong wallet");
    expect(document.body.textContent).toContain("0x1111…1111");

    // B. ownerApprovalRequired -> shows owner phase, zero wallet prompt!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    mode = "owner";
    const okWallet = makeWallet();
    const hostOwner = await mountPage({
      client,
      wallet: okWallet.wallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostOwner.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostOwner, /^Save$/u).click();
    await settle();
    expect(okWallet.sendSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("The owner has to do this");

    // C. 409 conflict -> shows Something changed and refreshes policy!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    mode = "conflict";
    const beforeConflictFetches = policyFetches;
    const hostConflict = await mountPage({
      client,
      wallet: okWallet.wallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostConflict.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostConflict, /^Save$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Something changed");
    expect(policyFetches).toBeGreaterThan(beforeConflictFetches + 1);

    // D. 409 blockedPrice -> routes to exact length row ("3 characters: $50")!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    mode = "blocked-price";
    const hostBlocked = await mountPage({
      client,
      wallet: okWallet.wallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostBlocked.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostBlocked, /^Save$/u).click();
    await settle();
    expect(hostBlocked.textContent).toContain("3 characters");
    expect(hostBlocked.textContent).toContain("$50");

    // E. 503 while saving -> stays on Saving… and recovers on poll!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    mode = "503-recover";
    const host503 = await mountPage({
      client,
      wallet: okWallet.wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host503.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host503, /^Save$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(document.body.textContent).toContain("Saved");
  });

  test("7. unprotected community address shows openAddress/ownOpen and sends entrance as not_for_sale premium (never reservation)", async () => {
    const previewBodies: OperatorWritePreviewRequest[] = [];
    const storage = createMemoryWriteStorage();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ entranceProtectionDrift: true }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        // Entrance `club` is not yet in overrides because it is unprotected!
        return jsonResponse(
          makeOverrides({
            overrides: makeOverrides().overrides.filter((o) => !o.isCommunityEntrance),
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodies.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setPremiumPrices" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={client}
            wallet={wallet}
            writeStorage={storage}
            writeLock={createMemoryWriteLock()}
            view={view()}
            onViewChange={setView}
          />
        ),
        host,
      ),
    );
    await settle();

    // TldPage shows openAddress warning
    expect(host.textContent).toContain("club.harbor isn’t reserved.");

    // Navigate to Reserved names -> shows ownOpen + Reserve button
    findButtonByText(host, /^Reserved names/u).click();
    await settle();
    expect(host.textContent).toContain("club.harbor");
    expect(host.textContent).toContain("Not reserved");

    findButtonByText(host, /^Reserve$/u).click();
    await settle();

    expect(previewBodies).toHaveLength(1);
    expect(previewBodies[0]?.changes).toEqual({
      premiums: [{ label: "club", price: { primary: "not_for_sale", renewal: E18("25") } }],
    });
    expect(previewBodies[0]?.changes.reservations).toBeUndefined();
    expect(document.body.textContent).toContain("Saved");
  });

  test("8. salesEnabled toggle saves via C2, 403 during save cancels everything and calls onNotFound once, and in-flight save does not block claims switch on other TLDs", async () => {
    const previewBodies: OperatorWritePreviewRequest[] = [];
    const storage = createMemoryWriteStorage();
    let trigger403 = false;
    let lightsClaims = false;
    const onNotFound = vi.fn();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: true, salesEnabled: false }),
            makeSummary({ tld: "lights", displayTld: "lights", claimsEnabled: lightsClaims, salesEnabled: true }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: true, salesEnabled: false }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "lights", claimsEnabled: lightsClaims }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" && init?.method === "POST") {
        lightsClaims = true;
        return jsonResponse({
          claimsEnabled: true,
          changed: true,
          version: 1_700_000_000_002,
          enrollmentEpoch: 1,
          salesEnabled: true,
          existingClaimsPreserved: true,
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ salesEnabled: false }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/policy") {
        return jsonResponse(makePolicy({ tld: "lights", displayTld: "lights", salesEnabled: true }));
      }
      if (url.includes("/overrides")) {
        return jsonResponse(makeOverrides());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        if (trigger403) return jsonResponse({ error: "forbidden" }, 403);
        previewBodies.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady({ call: makeCall({ method: "setSalesEnabled" }) }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        if (trigger403) return jsonResponse({ error: "forbidden" }, 403);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={client}
            wallet={wallet}
            writeStorage={storage}
            writeLock={createMemoryWriteLock()}
            writePollBaseMs={60_000}
            view={view()}
            onViewChange={setView}
            onNotFound={onNotFound}
          />
        ),
        host,
      ),
    );
    await settle();

    // Paid names off -> click Turn on -> sends { salesEnabled: true }
    expect(host.textContent).toContain("Paid names are off");
    findButtonByText(host, /^Turn on$/u).click();
    await settle();
    expect(previewBodies[0]?.changes).toEqual({ salesEnabled: true });

    // Switch to `lights` while `harbor` save is in flight -> Q2a claiming switch on `lights` still works!
    setView({ page: "tld", tld: "lights" });
    await settle();
    const lightsSwitch = host.querySelector<HTMLInputElement>('input[aria-label="Members can claim"]')!;
    expect(lightsSwitch.disabled).toBe(false);
    lightsSwitch.click();
    await settle();
    expect(lightsClaims).toBe(true);

    // Return to `harbor` -> TldPage still shows Saving… banner!
    setView({ page: "tld", tld: "harbor" });
    await settle();
    expect(host.textContent).toContain("Saving…");

    // 403 during save cancels everything and calls onNotFound ONCE!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    storage.removeItem(writeStorageKey("harbor"));
    trigger403 = true;
    const host403 = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      onNotFound,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(host403, /^Turn on$/u).click();
    await settle();
    expect(onNotFound).toHaveBeenCalledTimes(1);
    expect(host403.textContent).toContain("Page not found");
  });

  test("9. R1 #1: unverified/failed chainId blocks signing; post-switch recheck verifies chain/account and fetches fresh ready", async () => {
    const storage = createMemoryWriteStorage();
    const initialCall = makeCall({ data: "0xaaaaaaaa", method: "setRoyaltyBps" });
    const freshPostSwitchCall = makeCall({ data: "0xbbbbbbbb", method: "setRoyaltyBps" });
    let resumeCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(makeReady({ call: initialCall }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          return jsonResponse(makeReady({ call: freshPostSwitchCall }));
        }
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // A. Thrown/null chainId lookup -> fails closed, ZERO sendCall!
    const sendSpyNull = vi.fn(async () => ({ status: "sent", transactionHash: TX_HASH_1 }) as const);
    const nullChainWallet: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => {
        throw new Error("rpc_down");
      }),
      sendCall: sendSpyNull,
    };
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const hostA = await mountPage({
      client,
      wallet: nullChainWallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle();
    expect(sendSpyNull).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Couldn’t save");

    // B. Wrong chain -> switchChain succeeds -> re-reads chain & account -> fetches FRESH ready -> signs freshPostSwitchCall!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let currentChain = 1;
    const sendSpySwitch = vi.fn(
      async (_call: OperatorWriteCall) => ({ status: "sent", transactionHash: TX_HASH_1 }) as const,
    );
    const switchWallet: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => currentChain),
      switchChain: vi.fn(async (target) => {
        currentChain = target;
      }),
      sendCall: sendSpySwitch,
    };
    const hostB = await mountPage({
      client,
      wallet: switchWallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostB.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle(60);
    expect(switchWallet.switchChain).toHaveBeenCalledWith(6343);
    expect(sendSpySwitch).toHaveBeenCalledTimes(1);
    expect(sendSpySwitch.mock.calls[0]?.[0]).toEqual(freshPostSwitchCall);
    expect(document.body.textContent).toContain("Saved");
  });

  test("10. R1 #2: 404 plan_not_found and unreadable 200 resume after send preserve stored hash and stay in saving", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let resumeCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) return jsonResponse({ error: "plan_not_found" }, 404);
        if (resumeCalls === 2) return new Response("not-json{{{", { status: 200 });
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet, sendSpy } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();

    // After 404 plan_not_found: record is STILL persisted, sheet stays Saving… (never "Nothing was changed.")
    expect(storage.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");

    // After unreadable HTTP 200 body: STILL persisted and Saving…
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(resumeCalls).toBe(2);
    expect(storage.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");

    // Eventually recovers cleanly without ever re-opening wallet!
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Saved");
  });

  test("11. R1 #3/#4/#5: failing storage blocks signing, concurrent two-tab prompts open wallet once, missing-hash does not loop, and follower recovers after refusal", async () => {
    // A. Disabled/throwing storage -> fails closed BEFORE signing!
    const brokenStorage: OperatorWriteStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    const fetchBasic = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const brokenWallet = makeWallet();
    const clientA = createOperatorNamesClient({ fetch: fetchBasic });
    const hostBroken = await mountPage({
      client: clientA,
      wallet: brokenWallet.wallet,
      writeStorage: brokenStorage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostBroken.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostBroken, /^Save$/u).click();
    await settle();
    expect(brokenWallet.sendSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Couldn’t save");

    // B. Simultaneous two-tab prompt attempt -> wallet opens AT MOST ONCE; then Tab 1 refuses -> Tab 2 exits saving cleanly!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const sharedStorage = createMemoryWriteStorage();
    let resolveTab1Wallet!: (res: OperatorWalletSendResult) => void;
    const fetchConcurrent = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") return jsonResponse(makeReady({ completed: 0 }));
      return jsonResponse({ error: "not_found" }, 404);
    });
    const clientB = createOperatorNamesClient({ fetch: fetchConcurrent });
    const w1 = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveTab1Wallet = resolve; }),
    });
    const w2 = makeWallet();

    const sharedLockB = createMemoryWriteLock();
    const h1 = await mountPage({
      client: clientB,
      wallet: w1.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLockB,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    const h2 = await mountPage({
      client: clientB,
      wallet: w2.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLockB,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(h1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    setInputValue(h2.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    // Click Save in BOTH tabs simultaneously before awaiting!
    findButtonByText(h1, /^Save$/u).click();
    findButtonByText(h2, /^Save$/u).click();
    await settle();

    // Exactly ONE wallet prompt opened; Tab 2 waits on the lock showing "Confirm in your wallet"!
    expect(w1.sendSpy.mock.calls.length + w2.sendSpy.mock.calls.length).toBe(1);
    expect(document.body.textContent).toContain("Confirm in your wallet");

    // Tab 1 clearly refuses (4001) -> removes attempt record & releases lock -> Tab 2 rereads empty storage and returns to idle (NEVER auto-sends)!
    resolveTab1Wallet({ status: "rejected" });
    await settle();
    expect(sharedStorage.getItem(writeStorageKey("harbor"))).toBeNull();
    expect(w1.sendSpy.mock.calls.length + w2.sendSpy.mock.calls.length).toBe(1);

    // C. Stored attempt with `transactionHash: null` and free Web Lock -> `unsure` (no polling loop, no storage rewrite)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageLoop = createMemoryWriteStorage();
    const setSpy = vi.spyOn(storageLoop, "setItem");
    storageLoop.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-loop-1", transactionHash: null })),
    );
    setSpy.mockClear();

    const fetchMissing = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const clientC = createOperatorNamesClient({ fetch: fetchMissing });
    const hostUnsure = await mountPage({
      client: clientC,
      wallet: makeWallet().wallet,
      writeStorage: storageLoop,
      writePollBaseMs: 60_000,
      initialView: { page: "tld", tld: "harbor" },
    });
    expect(setSpy).not.toHaveBeenCalled();
    // Clicking the Saving… banner opens SaveSheet in `unsure` ("Not confirmed yet")!
    findButtonByText(hostUnsure, /Saving…/u).click();
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
  });

  test("12. R1 #6/#7: late ready after leaving TLD does NOT open wallet, and reload into default list replays persisted pending hash", async () => {
    const storage = createMemoryWriteStorage();
    let resolveDelayedPreview!: (res: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [makeSummary({ tld: "harbor" }), makeSummary({ tld: "lights", displayTld: "lights" })],
        });
      }
      if (url.includes("/claims-enabled")) return jsonResponse(makeClaims());
      if (url.includes("/policy")) return jsonResponse(makePolicy());
      if (url.includes("/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return new Promise<Response>((resolve) => {
          resolveDelayedPreview = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet, sendSpy } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "prices", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={client}
            wallet={wallet}
            writeStorage={storage}
            writeLock={createMemoryWriteLock()}
            view={view()}
            onViewChange={setView}
          />
        ),
        host,
      ),
    );
    await settle();

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();

    // Navigate away to another TLD BEFORE preview resolves -> late `ready` MUST NOT open wallet!
    setView({ page: "tld", tld: "lights" });
    await settle();
    resolveDelayedPreview(jsonResponse(makeReady()));
    await settle();
    expect(sendSpy).not.toHaveBeenCalled();

    // Reload into default "list" view with a persisted pending hash -> immediately replays write-resume!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const listStorage = createMemoryWriteStorage();
    listStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-list-1", transactionHash: TX_HASH_1 })),
    );
    const replayed: OperatorWriteResumeRequest[] = [];
    const fetchListReload = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        replayed.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const listWallet = makeWallet();
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchListReload }),
      wallet: listWallet.wallet,
      writeStorage: listStorage,
      // Default view is `{ page: "list" }`!
    });
    expect(listWallet.sendSpy).not.toHaveBeenCalled();
    expect(replayed).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
    expect(listStorage.getItem(writeStorageKey("harbor"))).toBeNull();
  });

  test("13. R1 #8-#12: stale overrides pin blocks edits, own reservation release preserves paid price, canonical punycode protection & emoji entrance length 1, 7-tier royalty-only edit, malformed comma rejected, and validation errors surfaced", async () => {
    // A. Own operator reservation (non-seller) is editable & releasing it sends claimant: null WITHOUT wiping paid price!
    const ownHoldOverrides = makeOverrides({
      overrides: [
        ...makeOverrides().overrides,
        {
          label: "ownpaid",
          displayLabel: "ownpaid",
          visibleLength: 7,
          hasPremiumPrice: true,
          primaryPrice: E18("75"),
          annualRenewalPrice: E18("75"),
          isBlocked: false,
          reservedFor: OPERATOR_ADDR,
          isCommunityEntrance: false,
        },
        {
          label: "xn--qg8h",
          displayLabel: "🌊",
          visibleLength: 1,
          hasPremiumPrice: false,
          primaryPrice: null,
          annualRenewalPrice: null,
          isBlocked: false,
          reservedFor: OTHER_WALLET,
          isCommunityEntrance: false,
        },
      ],
    });
    const policy = makePolicy();
    const mapped = mapOperatorOverridesToScreen(ownHoldOverrides, { operator: OPERATOR_ADDR });
    expect(mapped.reserved).toContain("ownpaid");
    expect(mapped.held.some((h) => h.label === "ownpaid")).toBe(false);
    expect(mapped.held.some((h) => h.label === "🌊")).toBe(true);

    // Releasing `ownpaid` sends ONLY reservations: [{ label: "ownpaid", claimant: null }] (paid price untouched!)
    const releaseOwn = buildReservedChanges(["admin"], ownHoldOverrides, policy);
    expect(releaseOwn.error).toBeUndefined();
    expect(releaseOwn.changes).toEqual({
      reservations: [{ label: "ownpaid", claimant: null }],
    });

    // B. Canonical punycode alias `xn--qg8h` of emoji hold `🌊` is recognized as protected!
    expect(canonicalLabelAscii("🌊")).toBe("xn--qg8h");
    expect(canonicalLabelVisualLength("xn--qg8h")).toBe(1);
    expect(buildReservedChanges(["admin", "ownpaid", "xn--qg8h"], ownHoldOverrides, policy).error).toBe(
      "protected_hold",
    );
    expect(
      buildPremiumChanges(
        [
          { label: "dj", price: { first: "250" } },
          { label: "vault", price: { first: "90", after: "180" } },
          { label: "ownpaid", price: { first: "75" } },
          { label: "xn--qg8h", price: { first: "100" } },
        ],
        ownHoldOverrides,
        policy,
      ).error,
    ).toBe("protected_hold");

    // C. Punycode emoji entrance repair (`xn--qg8h`) uses visual length 1 tier renewal (NOT tier 8 or stale paid override renewal)!
    const emojiPolicy = makePolicy({
      entranceLabel: "xn--qg8h",
      entranceProtectionDrift: true,
      lengthPrices: [
        { length: 1, repeats: false, primaryPrice: E18("500"), annualRenewalPrice: E18("42") },
        ...makeDefaultLengthPrices().slice(1),
      ],
    });
    const emojiOverrides = makeOverrides({
      entranceLabel: "xn--qg8h",
      overrides: [
        {
          label: "xn--qg8h",
          displayLabel: "🌊",
          visibleLength: 1,
          hasPremiumPrice: true,
          primaryPrice: E18("999"),
          annualRenewalPrice: E18("999"), // stale paid override renewal MUST NOT be copied!
          isBlocked: false,
          reservedFor: null,
          isCommunityEntrance: true,
        },
      ],
    });
    expect(buildEntranceRepairChanges(emojiPolicy, emojiOverrides)).toEqual({
      premiums: [{ label: "xn--qg8h", price: { primary: "not_for_sale", renewal: E18("42") } }],
    });

    // D. Royalty-only edit on 7-tier repeating schedule sends ONLY royaltyBps (NO extra tiers tx)!
    const repeating7Policy = makePolicy({
      minFreeLabelLength: 7,
      royaltyBps: 250,
      lengthPrices: [
        ...makeDefaultLengthPrices().slice(0, 6),
        { length: 7, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: E18("3") },
      ],
    });
    const royaltyOnly = buildPriceChanges(
      [
        { first: "0", after: "3" }, // 8+
        { first: "0", after: "3" }, // 7
        { first: "5" },
        { first: "25" },
        { first: "25" },
        { first: "50", after: "100" },
        { first: "100", after: "200" },
        { first: "0", off: true },
      ],
      { discount: "0", royalty: "4" },
      repeating7Policy,
    );
    expect(royaltyOnly.error).toBeUndefined();
    expect(royaltyOnly.changes).toEqual({ royaltyBps: 400 });

    // E. Ambiguous comma "1,5" rejected (never parsed as 15)!
    expect(parseTokenAmountToAtomic("1,5", 18)).toBeNull();
    expect(parseTokenAmountToAtomic("10,00", 18)).toBeNull();
    expect(parseTokenAmountToAtomic("1,000.5", 18)).toBe("1000500000000000000000");

    // F. Stale overrides pin (`overrides.safeBlockHash !== policy.safeBlockHash`) keeps Premium/Reserved read-only!
    const fetchStaleOverrides = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "100", safeBlockHash: BLOCK_HASH }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostStale = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchStaleOverrides }),
      wallet: makeWallet().wallet,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "premium", tld: "harbor" },
    });
    expect([...hostStale.querySelectorAll("button")].some((b) => /^Save$/u.test(b.textContent ?? ""))).toBe(false);

    // G. Invalid royalty decimal (1.234) is rejected by PricePage (disabled Save + aria-invalid) and codec!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const fetchPrice = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostAlert = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPrice }),
      wallet: makeWallet().wallet,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    const royaltyField = hostAlert.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!;
    setInputValue(royaltyField, "1.234");
    await settle();
    expect(royaltyField.getAttribute("aria-invalid")).toBe("true");
    expect(findButtonByText(hostAlert, /^Save$/u).disabled).toBe(true);
  });

  test("14. Part B (#880 ed510755): PremiumName.by renders seller/other-wallet holds read-only, and operator releases own hold from ReservedNamesPage without wiping paid price", async () => {
    const previewBodies: OperatorWritePreviewRequest[] = [];
    const storage = createMemoryWriteStorage();
    const overridesWithHolds = makeOverrides({
      overrides: [
        ...makeOverrides().overrides,
        {
          label: "ownpaid",
          displayLabel: "ownpaid",
          visibleLength: 7,
          hasPremiumPrice: true,
          primaryPrice: E18("75"),
          annualRenewalPrice: E18("75"),
          isBlocked: false,
          reservedFor: OPERATOR_ADDR,
          isCommunityEntrance: false,
        },
        {
          label: "otherpaid",
          displayLabel: "otherpaid",
          visibleLength: 9,
          hasPremiumPrice: true,
          primaryPrice: E18("80"),
          annualRenewalPrice: E18("80"),
          isBlocked: false,
          reservedFor: OTHER_WALLET,
          isCommunityEntrance: false,
        },
      ],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(overridesWithHolds);
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodies.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady({ call: makeCall({ method: "setReservations" }) }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setReservations" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const { wallet } = makeWallet();
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "premium", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={client}
            wallet={wallet}
            writeStorage={storage}
            writeLock={createMemoryWriteLock()}
            view={view()}
            onViewChange={setView}
          />
        ),
        host,
      ),
    );
    await settle();

    // On PremiumNamesPage: `vault` ("For an auction") and `otherpaid` (short address) are read-only (NO button!),
    // while `dj` and `ownpaid` ARE editable buttons!
    expect(host.textContent).toContain("vault.harbor");
    expect(host.textContent).toContain("For an auction");
    expect(host.textContent).toContain("otherpaid.harbor");
    expect(host.textContent).toContain("0x7099…79C8");
    const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(buttons.some((text) => text.includes("dj.harbor"))).toBe(true);
    expect(buttons.some((text) => text.includes("ownpaid.harbor"))).toBe(true);
    expect(buttons.some((text) => text.includes("vault.harbor"))).toBe(false);
    expect(buttons.some((text) => text.includes("otherpaid.harbor"))).toBe(false);

    // Switch to ReservedNamesPage: `ownpaid` has a Remove button, while `vault` and `otherpaid` stay read-only in `held`!
    setView({ page: "reserved", tld: "harbor" });
    await settle();
    expect(host.querySelector('button[aria-label="Remove vault.harbor"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Remove otherpaid.harbor"]')).toBeNull();
    const removeOwn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove ownpaid.harbor"]')!;
    expect(removeOwn).toBeTruthy();
    removeOwn.click();
    await settle();

    findButtonByText(host, /^Save$/u).click();
    await settle();
    expect(previewBodies).toHaveLength(1);
    expect(previewBodies[0]?.changes).toEqual({
      reservations: [{ label: "ownpaid", claimant: null }],
    });
    expect(previewBodies[0]?.changes.premiums).toBeUndefined();
    expect(document.body.textContent).toContain("Saved");
  });

  test("15. Fix #2 #1: unsure phase after 2m without hash (onCheck safe-snapshot match -> done; never unlocks step 2; onAgain starts new preview & preserves old planId)", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let serverRoyaltyBps = 250;
    let serverSafeBlock = "100";
    let serverSafeHash = BLOCK_HASH;
    let previewCalls = 0;
    const resumeBodies: OperatorWriteResumeRequest[] = [];
    let walletCallIdx = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({
            royaltyBps: serverRoyaltyBps,
            safeBlockNumber: serverSafeBlock,
            safeBlockHash: serverSafeHash,
          }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({ safeBlockNumber: serverSafeBlock, safeBlockHash: serverSafeHash }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        return jsonResponse(
          makeReady({
            planId: previewCalls === 1 ? PLAN_ID : TX_HASH_1,
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeBodies.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // A. After 2m without hash -> shows unsure -> onCheck sees newer matching safe snapshot -> done!
    const walletA = makeWallet({
      sendCall: async () => ({ status: "ambiguous", reason: "closed" }),
    });
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const hostA = await mountPage({
      client,
      wallet: walletA.wallet,
      writeStorage: storage,
      writePollBaseMs: 60_000,
      unsureAfterMs: 120_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Saving…");

    // Advance 2 minutes -> transitions to `unsure` ("Not confirmed yet") without auto-sending!
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expect(walletA.sendSpy).toHaveBeenCalledTimes(1);

    // Server safe snapshot now reflects royaltyBps: 500 at block 101 -> click Check again -> done!
    serverRoyaltyBps = 500;
    serverSafeBlock = "101";
    serverSafeHash = TX_HASH_1;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Saved");
    expect(storage.getItem(writeStorageKey("harbor"))).toBeNull();

    // B. Unanswered wallet promise keeps Web Lock -> after 2m shows `unsure` -> `onAgain` starts a new attempt
    // while a late hash from the first wallet promise STILL delivers on the first `planId`!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    serverRoyaltyBps = 250;
    serverSafeBlock = "100";
    serverSafeHash = BLOCK_HASH;
    previewCalls = 0;
    resumeBodies.length = 0;
    let resolveFirstWallet!: (res: OperatorWalletSendResult) => void;
    let resolveSecondWallet!: (res: OperatorWalletSendResult) => void;

    const walletB = makeWallet({
      sendCall: () => {
        walletCallIdx += 1;
        if (walletCallIdx === 1) {
          return new Promise<OperatorWalletSendResult>((resolve) => {
            resolveFirstWallet = resolve;
          });
        }
        return new Promise<OperatorWalletSendResult>((resolve) => {
          resolveSecondWallet = resolve;
        });
      },
    });
    const hostB = await mountPage({
      client,
      wallet: walletB.wallet,
      writeStorage: storage,
      writePollBaseMs: 60_000,
      unsureAfterMs: 120_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostB.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "6");
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Confirm in your wallet");
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // Advance to a strictly newer safe block (101) and let calm unsure polling read it before Save again!
    serverSafeBlock = "101";
    serverSafeHash = TX_HASH_1;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    expect(previewCalls).toBe(2);

    // Late hash arrives from Attempt 1 -> Rule 6: lands in delivery-only list on Attempt 1's own `PLAN_ID` and is sent to write-resume!
    resolveFirstWallet({ status: "sent", transactionHash: TX_HASH_1 });
    await settle();
    expect(resumeBodies).toContainEqual({ planId: PLAN_ID, transactionHash: TX_HASH_1 });
    resolveSecondWallet({ status: "rejected" });
    await settle();
  });

  test("16. Fix #2 #2/#3/#4/#5: preserves submitted hash on 404/409/retirement, locks before switchChain, fails closed without lock or full-hash quota, delivers hash & clears 4001 lease after unmount, follower recovers after network error", async () => {
    // A. Preserve submitted hash on 409 snapshot_changed and 404 tld_not_found!
    const storagePreserve = createMemoryWriteStorage();
    let resumeMode: "409" | "404" = "409";
    const fetchPreserve = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        if (resumeMode === "409") {
          return jsonResponse({ status: "conflict", error: "snapshot_changed", planId: PLAN_ID }, 409);
        }
        return jsonResponse({ error: "tld_not_found" }, 404);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const host409 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPreserve }),
      wallet: makeWallet().wallet,
      writeStorage: storagePreserve,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host409.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host409, /^Save$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expectConflict(storagePreserve);

    // Same for 404 tld_not_found!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    storagePreserve.removeItem(writeStorageKey("harbor"));
    storagePreserve.removeItem(writeDeliveryQueueKey("harbor"));
    resumeMode = "404";
    const host404 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPreserve }),
      wallet: makeWallet().wallet,
      writeStorage: storagePreserve,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host404.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host404, /^Save$/u).click();
    await settle();
    expect(storagePreserve.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);

    // B. Fail closed when cross-tab lock is unavailable (`writeLock: null`) and when storage rejects full-hash quota!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const wNoLock = makeWallet();
    const hostNoLock = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPreserve }),
      wallet: wNoLock.wallet,
      writeStorage: createMemoryWriteStorage(),
      writeLock: null,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostNoLock.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostNoLock, /^Save$/u).click();
    await settle();
    expect(wNoLock.sendSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Couldn’t save");

    // Quota too small for full 66-char hash record -> fails closed BEFORE signing!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const tinyQuotaStorage: OperatorWriteStorage = {
      getItem: () => null,
      setItem: (_k, val) => {
        if (val.includes("f".repeat(64))) throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    const wTiny = makeWallet();
    const hostTiny = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPreserve }),
      wallet: wTiny.wallet,
      writeStorage: tinyQuotaStorage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostTiny.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostTiny, /^Save$/u).click();
    await settle();
    expect(wTiny.sendSpy).not.toHaveBeenCalled();

    // C. Post-unmount hash delivery AND post-unmount 4001 lease release!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const unmountStorage = createMemoryWriteStorage();
    const deliveredAfterUnmount: OperatorWriteResumeRequest[] = [];
    const fetchUnmount = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        deliveredAfterUnmount.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    let resolveUnmountWallet!: (res: OperatorWalletSendResult) => void;
    const wUnmount = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveUnmountWallet = resolve; }),
    });
    const hostUnmount = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchUnmount }),
      wallet: wUnmount.wallet,
      writeStorage: unmountStorage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostUnmount.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostUnmount, /^Save$/u).click();
    await settle();
    // Unmount component while wallet prompt is still open!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    // Wallet resolves with hash AFTER unmount -> MUST submit to write-resume, remove delivery on 200 ack,
    // AND reconcile the matching null-hash current record so remount stays in `saving` with its hash (NEVER `Save again`)!
    resolveUnmountWallet({ status: "sent", transactionHash: TX_HASH_1 });
    await settle();
    expect(deliveredAfterUnmount).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
    expect(readSave(unmountStorage).unacked).toEqual([]);
    expect(unmountStorage.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();
    expect(unmountStorage.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);

    // Remount with the actual storage BEFORE any manual cleanup -> stays saving with TX_HASH_1, never offers Save again!
    const hostRemountAfterUnmount = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchUnmount }),
      wallet: makeWallet().wallet,
      writeStorage: unmountStorage,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostRemountAfterUnmount, /Saving…/u).click();
    await settle();
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Save again");
    expect(deliveredAfterUnmount).toEqual([
      { planId: PLAN_ID, transactionHash: TX_HASH_1 },
      { planId: PLAN_ID, transactionHash: TX_HASH_1 },
    ]);
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();

    // Post-unmount definite 4001 refusal -> MUST clear owned wallet lease!
    unmountStorage.removeItem(writeStorageKey("harbor"));
    let resolveUnmountReject!: (res: OperatorWalletSendResult) => void;
    const wRejectUnmount = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveUnmountReject = resolve; }),
    });
    const hostReject = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchUnmount }),
      wallet: wRejectUnmount.wallet,
      writeStorage: unmountStorage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostReject.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostReject, /^Save$/u).click();
    await settle();
    expect(unmountStorage.getItem(writeStorageKey("harbor"))).toContain(PLAN_ID);
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    resolveUnmountReject({ status: "rejected" });
    await settle();
    expect(unmountStorage.getItem(writeStorageKey("harbor"))).toBeNull();

    // D. Storage write failure AFTER eth_sendTransaction returns a hash:
    // NEVER drops the hash and NEVER shows "Nothing was changed": keeps in memory, sends to write-resume, shows `saving`!
    let failWritesNow = false;
    const baseMem = createMemoryWriteStorage();
    const flakyAfterSendStorage: OperatorWriteStorage = {
      getItem: (k) => baseMem.getItem(k),
      setItem: (k, v) => {
        if (failWritesNow) throw new Error("QuotaExceededError");
        baseMem.setItem(k, v);
      },
      removeItem: (k) => baseMem.removeItem(k),
    };
    const flakyResumes: OperatorWriteResumeRequest[] = [];
    const fetchFlaky = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        flakyResumes.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const wFlaky = makeWallet({
      sendCall: async () => {
        failWritesNow = true;
        return { status: "sent", transactionHash: TX_HASH_1 };
      },
    });
    const hostFlaky = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchFlaky }),
      wallet: wFlaky.wallet,
      writeStorage: flakyAfterSendStorage,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostFlaky.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostFlaky, /^Save$/u).click();
    await settle();
    expect(flakyResumes).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
    expect(document.body.textContent).toContain("Saving…");
    expect(document.body.textContent).not.toContain("Nothing was changed.");
  });

  test("17. Fix #2 #6/#7/#8/#9/#10: canStillPrompt aborts before eth_sendTransaction, expiresAt re-fetches ready, mismatched pins auto-converge, duplicate canonical labels rejected, uniform 8+ tiers updated together, and minFreeLabelLength!=8 read-only", async () => {
    // A. `canStillPrompt` inside createEip1193OperatorWallet aborts BEFORE eth_sendTransaction!
    let stillAllowed = true;
    const ethSendSpy = vi.fn(async () => TX_HASH_1);
    const eipWallet = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") {
          stillAllowed = false; // User left while wallet read was in flight!
          return [OPERATOR_ADDR];
        }
        if (method === "eth_chainId") return "0x18c7";
        if (method === "eth_sendTransaction") return ethSendSpy();
        return null;
      },
    });
    const cancelled = await eipWallet.sendCall(makeCall(), { canStillPrompt: () => stillAllowed });
    expect(cancelled).toEqual({ status: "cancelled" });
    expect(ethSendSpy).not.toHaveBeenCalled();

    // B. Monotonic 45s freshness: a computer whose wall clock Date.now() is 3m fast STILL saves,
    // while a slow wallet read that crosses 45s monotonic elapsed time re-fetches a fresh ready!
    const freshCall = makeCall({ data: "0x99999999" });
    let resumeCount = 0;
    let monoMs = 1_000;
    const fetchExpiry = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        // Wall-clock expiresAt is 3 minutes behind client Date.now(), but fresh monotonically!
        return jsonResponse(makeReady({ expiresAt: 1_000, call: makeCall({ data: "0xdeadbeef" }) }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCount += 1;
        if (resumeCount === 1) {
          return jsonResponse(makeReady({ expiresAt: 1_000, call: freshCall }));
        }
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    let accountChecks = 0;
    const wExpiry: OperatorWalletSigner = {
      getAccount: vi.fn(async () => {
        accountChecks += 1;
        // First attempt takes 46s monotonically -> must refresh ready; second attempt is fresh!
        if (accountChecks === 1) monoMs += 46_000;
        return OPERATOR_ADDR;
      }),
      getChainId: vi.fn(async () => 6343),
      sendCall: vi.fn(async (_call: OperatorWriteCall) => ({ status: "sent", transactionHash: TX_HASH_1 }) as const),
    };
    const hostExpiry = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchExpiry, nowMs: () => 2_000_000 }),
      wallet: wExpiry,
      monotonicNowMs: () => monoMs,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostExpiry.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostExpiry, /^Save$/u).click();
    await settle(60);
    expect(wExpiry.sendCall).toHaveBeenCalledTimes(1);
    expect((wExpiry.sendCall as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual(freshCall);

    // C. Mismatched pins (policy at block 100, overrides at block 101) auto-converge via backoff retry!
    vi.useFakeTimers();
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let polCall = 0;
    const fetchConverge = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        polCall += 1;
        return jsonResponse(
          makePolicy(
            polCall === 1
              ? { safeBlockNumber: "100", safeBlockHash: BLOCK_HASH }
              : { safeBlockNumber: "101", safeBlockHash: TX_HASH_1 },
          ),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostConv = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchConverge }),
      wallet: makeWallet().wallet,
      writeStorage: createMemoryWriteStorage(),
      retryBaseMs: 100,
      maxRetryMs: 400,
      initialView: { page: "premium", tld: "harbor" },
    });
    // Initially mismatched -> read-only (no Save button)
    expect([...hostConv.querySelectorAll("button")].some((b) => /^Save$/u.test(b.textContent ?? ""))).toBe(false);
    // Backoff retries lagging policy -> converges at block 101 -> Save button appears!
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(polCall).toBe(2);
    expect([...hostConv.querySelectorAll("button")].some((b) => /^Save$/u.test(b.textContent ?? ""))).toBe(true);
    vi.useRealTimers();

    // D. Duplicate canonical labels (`dock` + `DOCK`, `dj` + `DJ`) rejected!
    expect(buildReservedChanges(["dock", "DOCK"], makeOverrides(), makePolicy()).error).toBe("duplicate_label");
    expect(
      buildPremiumChanges(
        [
          { label: "dj", price: { first: "250" } },
          { label: "DJ", price: { first: "300" } },
          { label: "vault", price: { first: "90", after: "180" } },
        ],
        makeOverrides(),
        makePolicy(),
      ).error,
    ).toBe("duplicate_label");

    // E. Uniform tiers 8..10 (`hasExtraTiers: true, distinctLongRenewals: false`) update ALL tiers >= 8 on 8+ edit!
    const uniform10Policy = makePolicy({
      hasExtraTiers: true,
      distinctLongRenewals: false,
      lengthPrices: [
        ...makeDefaultLengthPrices().slice(0, 7),
        { length: 8, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: E18("1") },
        { length: 9, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: E18("1") },
        { length: 10, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: E18("1") },
      ],
    });
    const builtUniform = buildPriceChanges(
      [
        { first: "0", after: "4" }, // 8+ renewal edited 1 -> 4
        { first: "5" },
        { first: "5" },
        { first: "25" },
        { first: "25" },
        { first: "50", after: "100" },
        { first: "100", after: "200" },
        { first: "0", off: true },
      ],
      { discount: "0", royalty: "2.5" },
      uniform10Policy,
    );
    expect(builtUniform.error).toBeUndefined();
    expect(builtUniform.changes?.tiers?.[7]?.renewal).toBe(E18("4"));
    expect(builtUniform.changes?.tiers?.[8]?.renewal).toBe(E18("4"));
    expect(builtUniform.changes?.tiers?.[9]?.renewal).toBe(E18("4"));

    // F. Non-standard `minFreeLabelLength: 7` keeps PricePage read-only!
    expect(isPricePolicyEditable(makePolicy({ minFreeLabelLength: 7 }))).toBe(false);
    expect(isPricePolicyEditable(makePolicy({ distinctLongRenewals: true }))).toBe(false);
    expect(isPricePolicyEditable(makePolicy())).toBe(true);
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const fetchMinFree7 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ minFreeLabelLength: 7 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostMin7 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchMinFree7 }),
      wallet: makeWallet().wallet,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    expect([...hostMin7.querySelectorAll("button")].some((b) => /^Save$/u.test(b.textContent ?? ""))).toBe(false);
  });

  test("18. R3 #1/#2/#3/#4: slow preview reconciles under lock, refcounted Web Lock survives late refusal & switch, same-planId attempts have distinct attemptIds, and completion retires only its own attemptId", async () => {
    // A. R3 #1: Tab B slow preview arrives AFTER Tab A submitted hash and freed lock -> Tab B reconciles under lock and NEVER prompts or overwrites!
    const storage1 = createMemoryWriteStorage();
    const lock1 = createMemoryWriteLock();
    let previewNum = 0;
    let resolveTabBPreview!: (res: Response) => void;
    const fetchSlowPreview = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewNum += 1;
        if (previewNum === 1) return jsonResponse(makeReady());
        return new Promise<Response>((resolve) => {
          resolveTabBPreview = resolve;
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const wA = makeWallet();
    const wB = makeWallet();
    const client1 = createOperatorNamesClient({ fetch: fetchSlowPreview });
    const hostA = await mountPage({
      client: client1,
      wallet: wA.wallet,
      writeStorage: storage1,
      writeLock: lock1,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    const hostB = await mountPage({
      client: client1,
      wallet: wB.wallet,
      writeStorage: storage1,
      writeLock: lock1,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    setInputValue(hostB.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    findButtonByText(hostB, /^Save$/u).click();
    await settle();
    // Tab A holds the save Web Lock through `saving`; Tab B waits on the lock without prompting!
    expect(wA.sendSpy).toHaveBeenCalledTimes(1);
    expect(await lock1.isHeld(writeStorageKey("harbor"))).toBe(true);
    expect(wB.sendSpy).not.toHaveBeenCalled();

    // Now Tab A closes (releasing the lock while TX_HASH_1 is in storage) -> Tab B acquires lock,
    // reads storage first (Rule 2), adopts TX_HASH_1 in `saving`, and NEVER prompts or overwrites!
    disposers[0]?.();
    await settle();
    expect(wB.sendSpy).not.toHaveBeenCalled();
    expect(storage1.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);

    // B. Rules 1, 4, 5, 6: Save again holds ONE save Web Lock across Attempt 1 late refusal, requires strictly newer safe block
    // (stays on `unsure` with ZERO preview on same block 100!) and distinct planId, late refusal does NOT disturb Attempt 2,
    // and completing Attempt 2 does NOT erase an unrelated delivery-queue hash!
    vi.useFakeTimers();
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storage2 = createMemoryWriteStorage();
    const lock2 = createMemoryWriteLock();
    const PLAN_ID_2 = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const TX_HASH_2 = "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    const TX_HASH_UNRELATED = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    // Pre-seed an unrelated unacknowledged hash in the legacy delivery queue that MUST NOT be wiped when Attempt 2 completes!
    storage2.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "unrelated-attempt",
          tld: "harbor",
          planId: "0x9999999999999999999999999999999999999999999999999999999999999999",
          stepIndex: 0,
          transactionHash: TX_HASH_UNRELATED,
          conflict: false,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let resolveAtt1!: (res: OperatorWalletSendResult) => void;
    let resolveAtt2!: (res: OperatorWalletSendResult) => void;
    let attCalls = 0;
    let previewCount2 = 0;
    let serverBlock2 = "100";
    let serverHash2 = BLOCK_HASH;
    let resumeComplete = false;
    const fetchSamePlan = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: serverBlock2, safeBlockHash: serverHash2 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: serverBlock2, safeBlockHash: serverHash2 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCount2 += 1;
        return jsonResponse(makeReady({ planId: previewCount2 === 1 ? PLAN_ID : PLAN_ID_2 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { planId?: string };
        if (body.planId === "0x9999999999999999999999999999999999999999999999999999999999999999") {
          return jsonResponse({ error: "source_unavailable" }, 503);
        }
        if (resumeComplete) {
          return jsonResponse({
            status: "complete",
            planId: PLAN_ID_2,
            completed: 1,
            effects: [{ method: "setRoyaltyBps" }],
            confirmed: [{ hashTx: TX_HASH_2 }],
          });
        }
        return jsonResponse({ status: "waiting", planId: PLAN_ID_2, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const wSame = makeWallet({
      sendCall: () => {
        attCalls += 1;
        return new Promise<OperatorWalletSendResult>((resolve) => {
          if (attCalls === 1) resolveAtt1 = resolve;
          else resolveAtt2 = resolve;
        });
      },
    });
    const hostSame = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchSamePlan }),
      wallet: wSame.wallet,
      writeStorage: storage2,
      writeLock: lock2,
      writePollBaseMs: 100,
      writeMaxPollMs: 400,
      unsureAfterMs: 120_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostSame.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostSame, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // Rule 4 & Clarification A: While still on block 100, Save again is disabled (onAgain=undefined) -> ZERO new preview!
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    expect(previewCount2).toBe(1);
    expect(document.body.textContent).toContain("Not confirmed yet");

    // Safe block advances to 101 -> calm unsure poll reads block 101 and enables Save again (still ZERO preview until clicked!).
    serverBlock2 = "101";
    serverHash2 = TX_HASH_1;
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(previewCount2).toBe(1);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    expect(previewCount2).toBe(2);
    expect(attCalls).toBe(2);

    // Rule 6: Attempt 1 late 4001 refusal changes NOTHING -> save's ONE Web Lock stays held for Attempt 2!
    resolveAtt1({ status: "rejected" });
    await settle();
    expect(await lock2.isHeld(writeStorageKey("harbor"))).toBe(true);

    // Attempt 2 returns TX_HASH_2 -> completes -> unrelated delivery-queue hash stays intact!
    resumeComplete = true;
    resolveAtt2({ status: "sent", transactionHash: TX_HASH_2 });
    await settle();
    expect(document.body.textContent).toContain("Saved");
    expect(readSave(storage2).unacked).toContainEqual(expect.objectContaining({ transactionHash: TX_HASH_UNRELATED }));
    expect(readSave(storage2).active).toBeNull();
    vi.useRealTimers();
  });

  test("19. R3 #5/#6/#7/#8: 409 conflict has zero replay loop, expiry during wallet reads aborts before send, pre-send cancel persists, stalled switch hits unsure at 2m, and late 4001 enables Try again", async () => {
    // A. R3 #5: 409 snapshot_changed marks status: "conflict" and causes ZERO auto-replay loop on list refresh!
    const storage5 = createMemoryWriteStorage();
    let resumeCalls5 = 0;
    const fetchConflictLoop = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls5 += 1;
        return jsonResponse({ status: "conflict", error: "snapshot_changed", planId: PLAN_ID }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const host5 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchConflictLoop }),
      wallet: makeWallet().wallet,
      writeStorage: storage5,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host5.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host5, /^Save$/u).click();
    await settle(60);
    // Bounded to EXACTLY 1 write-resume call (zero auto-replay loop after conflict refresh)!
    // The acknowledged conflict remains visible but is never re-delivered.
    expect(resumeCalls5).toBe(1);
    expect(document.body.textContent).toContain("Not confirmed yet");
    expectConflict(storage5);

    // B. R3 #6 + Fail B: Monotonic 45s freshness crossing during eth_accounts/eth_chainId aborts before eth_sendTransaction (and refreshes ready)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let monoExpMs = 1_000;
    let ethAcctCalls = 0;
    let sendTxCount = 0;
    let resumeExpCount = 0;
    const eipWalletExp = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") {
          ethAcctCalls += 1;
          // Second eth_accounts call is inside sendCall -> cross 45s monotonic threshold right before eth_sendTransaction!
          if (ethAcctCalls === 2) monoExpMs += 46_000;
          return [OPERATOR_ADDR];
        }
        if (method === "eth_chainId") return "0x18c7";
        if (method === "eth_sendTransaction") {
          sendTxCount += 1;
          return TX_HASH_1;
        }
        return null;
      },
    });
    const fetchExpMid = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        // Wall-clock expiresAt is in the past (clock skew!), ignored in favor of monotonic 45s window!
        return jsonResponse(makeReady({ expiresAt: 100 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeExpCount += 1;
        if (resumeExpCount === 1) return jsonResponse(makeReady({ expiresAt: 100 }));
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostExp = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchExpMid, nowMs: () => 2_000_000 }),
      wallet: eipWalletExp,
      monotonicNowMs: () => monoExpMs,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostExp.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostExp, /^Save$/u).click();
    await settle(60);
    // First attempt aborted before eth_sendTransaction due to 45s monotonic expiry, refreshed ready, then signed once!
    expect(resumeExpCount).toBe(2);
    expect(sendTxCount).toBe(1);

    // C. R3 #7/#8: Unanswered switchChain hits `unsure` after 2m; late 4001 refusal after 2m clears unsureStepIndex so Try again works!
    vi.useFakeTimers();
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let resolveSwitch!: () => void;
    let switchMode = true;
    let resolveLate4001!: (res: OperatorWalletSendResult) => void;
    let walletTryCount = 0;
    const wSwitchAndRetry: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => (switchMode ? 1 : 6343)),
      switchChain: vi.fn(() => new Promise<void>((resolve) => { resolveSwitch = resolve; })),
      sendCall: vi.fn(async () => {
        walletTryCount += 1;
        if (walletTryCount === 1) {
          return new Promise<OperatorWalletSendResult>((resolve) => {
            resolveLate4001 = resolve;
          });
        }
        return { status: "sent", transactionHash: TX_HASH_1 } as const;
      }),
    };
    const fetchRetry = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse(
          walletTryCount >= 2
            ? { status: "complete", planId: PLAN_ID, completed: 1, effects: [{ method: "setRoyaltyBps" }], confirmed: [{ hashTx: TX_HASH_1 }] }
            : makeReady(),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostStalled = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRetry }),
      wallet: wSwitchAndRetry,
      writeStorage: createMemoryWriteStorage(),
      unsureAfterMs: 120_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostStalled.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostStalled, /^Save$/u).click();
    await settle();
    // Stalled switchChain -> 2m timer transitions to `unsure`!
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    // Now test late 4001 refusal on a fresh mount -> clears unsureStepIndex so Try again works!
    switchMode = false;
    resolveSwitch();
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const hostLate = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRetry }),
      wallet: wSwitchAndRetry,
      writeStorage: createMemoryWriteStorage(),
      unsureAfterMs: 120_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostLate.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostLate, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    resolveLate4001({ status: "rejected" });
    await settle();
    expect(document.body.textContent).toContain("Not confirmed");
    // Clicking Try again MUST work (not no-op!) and complete!
    findButtonByText(document.body, /^Try again$/u).click();
    await settle(60);
    expect(walletTryCount).toBe(2);
    expect(document.body.textContent).toContain("Saved");
    vi.useRealTimers();
  });

  test("20. R3 #9/#10: Save again refuses changed enrollmentEpoch, Check again rejects same-height different-hash snapshot, and Check again reconciles mismatched 101/100 pins", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    let policyEpoch = 1;
    let policyBlock = "100";
    let policyHash = BLOCK_HASH;
    let overridesBlock = "100";
    let overridesHash = BLOCK_HASH;
    let previewCalls = 0;
    let overridesCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({
            enrollmentEpoch: policyEpoch,
            safeBlockNumber: policyBlock,
            safeBlockHash: policyHash,
            royaltyBps: 500,
          }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        overridesCalls += 1;
        return jsonResponse(
          makeOverrides({
            enrollmentEpoch: policyEpoch,
            safeBlockNumber: overridesBlock,
            safeBlockHash: overridesHash,
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        return jsonResponse(makeReady());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // Seed an unsure attempt from epoch 1, block 100
    storage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-epoch1", transactionHash: null })),
    );

    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchMock }),
      wallet: makeWallet().wallet,
      writeStorage: storage,
      retryBaseMs: 100,
      maxRetryMs: 400,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(host, /Saving…/u).click();
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // A. R3 #9 (Check again): same height 100 with different hash MUST NOT mark done!
    policyBlock = "100";
    policyHash = TX_HASH_1;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expect(document.body.textContent).not.toContain("Saved");

    // B. R3 #10: Check again with policy block 101 and overrides block 100 schedules pin-convergence retry on lagging overrides!
    policyBlock = "101";
    policyHash = TX_HASH_1;
    overridesBlock = "100";
    overridesHash = BLOCK_HASH;
    // Also test a premium mismatch so it doesn't complete yet, triggering pin convergence!
    const beforeOv = overridesCalls;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    // Advance backoff -> lagging overrides retries to converge with block 101!
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(overridesCalls).toBeGreaterThan(beforeOv + 1);

    // C. R3 #9 (Save again): changed enrollmentEpoch (1 -> 2) refuses and shows "Something changed" with ZERO preview!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    storage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-epoch1-b", transactionHash: null })),
    );
    policyEpoch = 2;
    overridesBlock = "101";
    overridesHash = TX_HASH_1;
    const hostEpoch = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchMock }),
      wallet: makeWallet().wallet,
      writeStorage: storage,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostEpoch, /Saving…/u).click();
    await settle(60);
    expect(previewCalls).toBe(0);
    expect(document.body.textContent).toContain("Something changed");
    vi.useRealTimers();
  });

  test("21. Rule 9: server expiresInSeconds caps monotonic window below 45s and unknown expiresInSeconds triggers refresh", async () => {
    let monoMs = 1_000;
    let resumeCalls = 0;
    const freshCall = makeCall({ data: "0x77777777" });
    const fetchRule9 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        // Missing expiresInSeconds -> unknown -> MUST refresh via write-resume!
        return jsonResponse(makeReady({ expiresInSeconds: undefined, call: makeCall({ data: "0x11111111" }) }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          // Server says only 10 seconds left -> bounded to 10s (smaller than 45s)!
          // Simulate 11s transit delay before response returns -> MUST refresh again!
          monoMs += 11_000;
          return jsonResponse(makeReady({ expiresInSeconds: 10, call: makeCall({ data: "0x22222222" }) }));
        }
        if (resumeCalls === 2) {
          return jsonResponse(makeReady({ expiresInSeconds: 60, call: freshCall }));
        }
        return jsonResponse({
          status: "complete",
          planId: PLAN_ID,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const w9 = makeWallet();
    const host9 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRule9 }),
      wallet: w9.wallet,
      monotonicNowMs: () => monoMs,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host9.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host9, /^Save$/u).click();
    await settle(60);

    expect(w9.sendSpy).toHaveBeenCalledTimes(1);
    expect(w9.sendSpy.mock.calls[0]?.[0]).toEqual(freshCall);
    expect(document.body.textContent).toContain("Saved");
  });

  test("22. Done closes the Saved dialog and unlocks the page so Save is usable again", async () => {
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const secondTxHash = "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    let royaltyBps = 250;
    let previewCalls = 0;
    const fetchDone = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy({ royaltyBps }));
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { changes?: { royaltyBps?: number } };
        if (typeof body.changes?.royaltyBps === "number") royaltyBps = body.changes.royaltyBps;
        return jsonResponse(makeReady({ planId: previewCalls === 1 ? PLAN_ID : secondPlanId }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({
          status: "complete",
          planId: previewCalls === 1 ? PLAN_ID : secondPlanId,
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }],
          confirmed: [{ hashTx: previewCalls === 1 ? TX_HASH_1 : secondTxHash }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const wallet = makeWallet();
    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchDone }),
      wallet: wallet.wallet,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });

    // First save -> completes with "Saved" dialog open.
    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle(60);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Saved");

    // Click Done -> dialog closes and page is unlocked.
    findButtonByText(document.body, /^Done$/u).click();
    await settle();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Saved");

    // Second edit -> Save button is enabled and completes a new save cleanly.
    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "6");
    await settle();
    const saveBtn = findButtonByText(host, /^Save$/u);
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    await settle(60);
    expect(previewCalls).toBe(2);
    expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Saved");
  });

  test("23. R4 #1: restored step-1 confirmNext acquires Web Lock, fails closed without Web Locks, and reconciles storage across two tabs", async () => {
    const sharedLock = createMemoryWriteLock();
    const sharedStorage = createMemoryWriteStorage();
    const step2Call = makeCall({ data: "0x22222222" });

    const makeStep2Fetch = () =>
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
        if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
        if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
        if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
        if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
          return jsonResponse(
            makeReady({
              completed: 1,
              effects: [{ method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
              call: step2Call,
            }),
          );
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

    // Seed a step-1 submitted hash so both Tab A and Tab B restore it and advance to phase "next".
    sharedStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ totalSteps: 2, transactionHash: TX_HASH_1 })),
    );

    let resolveWalletA!: (res: OperatorWalletSendResult) => void;
    const walletA = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveWalletA = resolve; }),
    });
    const walletB = makeWallet();

    const hostA = await mountPage({
      client: createOperatorNamesClient({ fetch: makeStep2Fetch() }),
      wallet: walletA.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLock,
      initialView: { page: "tld", tld: "harbor" },
    });
    // Both tabs restored the same step-1 hash before step-1 confirmation cleared storage.
    sharedStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ totalSteps: 2, transactionHash: TX_HASH_1 })),
    );
    const hostB = await mountPage({
      client: createOperatorNamesClient({ fetch: makeStep2Fetch() }),
      wallet: walletB.wallet,
      writeStorage: sharedStorage,
      writeLock: sharedLock,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);

    // Open step-2 prompt in Tab A and click Confirm -> acquires lock and opens wallet A!
    findButtonByText(hostA, /Confirm the next part/u).click();
    await settle();
    findButtonByText(document.body, /^Confirm$/u).click();
    await settle(40);
    expect(walletA.sendSpy).toHaveBeenCalledTimes(1);

    // While Tab A holds the lock for step 2, Tab B clicks Confirm -> MUST wait on lock, NEVER open wallet B!
    findButtonByText(hostB, /Confirm the next part/u).click();
    await settle();
    const confirmButtons = [...document.body.querySelectorAll("button")].filter((b) => /^Confirm$/u.test(b.textContent ?? ""));
    confirmButtons[confirmButtons.length - 1]!.click();
    await settle(40);
    expect(walletB.sendSpy).toHaveBeenCalledTimes(0);

    resolveWalletA({ status: "rejected" });
    await settle();

    // Without Web Locks, confirmNext MUST fail closed and NEVER open the wallet!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const noLockStorage = createMemoryWriteStorage();
    noLockStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ totalSteps: 2, transactionHash: TX_HASH_1 })),
    );
    const walletNoLock = makeWallet();
    const hostNoLock = await mountPage({
      client: createOperatorNamesClient({ fetch: makeStep2Fetch() }),
      wallet: walletNoLock.wallet,
      writeStorage: noLockStorage,
      writeLock: null,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    findButtonByText(hostNoLock, /Confirm the next part/u).click();
    await settle();
    findButtonByText(document.body, /^Confirm$/u).click();
    await settle(40);
    expect(walletNoLock.sendSpy).toHaveBeenCalledTimes(0);
  });

  test("24. R4 #2: Save again and Try again reconcile storage under newly acquired lock instead of overwriting Tab A's record", async () => {
    const sharedStorage = createMemoryWriteStorage();
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const tabAHash = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    let previewCalls = 0;
    const resumeBodies: OperatorWriteResumeRequest[] = [];

    const fetchR4_2 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        return jsonResponse(makeReady({ planId: secondPlanId }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeBodies.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({ status: "waiting", planId: secondPlanId, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // Tab B restores null attempt from block 100.
    sharedStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-old-100", transactionHash: null })),
    );
    const walletB = makeWallet();
    const hostB = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_2 }),
      wallet: walletB.wallet,
      writeStorage: sharedStorage,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostB, /Saving…/u).click();
    await settle();

    // Before Tab B clicks Save again, Tab A finishes a replacement and stores its submitted hash!
    sharedStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-tabA-101", planId: secondPlanId, transactionHash: tabAHash })),
    );

    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);

    // Tab B MUST reconcile Tab A's hash (switch to saving + resume Tab A's hash), ZERO preview, ZERO wallet prompt!
    expect(previewCalls).toBe(0);
    expect(walletB.sendSpy).toHaveBeenCalledTimes(0);
    expect(resumeBodies).toEqual([{ planId: secondPlanId, transactionHash: tabAHash }]);
    expect(sharedStorage.getItem(writeStorageKey("harbor"))).toContain(tabAHash);
  });

  test("25. R4 #3 + Clarification A: Save again is inert until newer block is read, closing sheet stops calm polling, and old 4001 is a no-op after Save again", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    let safeBlock = "100";
    let previewCalls = 0;
    let policyReads = 0;

    const fetchR4_3 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        policyReads += 1;
        return jsonResponse(makePolicy({ safeBlockNumber: safeBlock }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: safeBlock }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        return jsonResponse(makeReady({ planId: previewCalls === 1 ? PLAN_ID : secondPlanId }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    let resolveWallet1!: (res: OperatorWalletSendResult) => void;
    let sendCount = 0;
    const wallet = makeWallet({
      sendCall: () => {
        sendCount += 1;
        if (sendCount === 1) {
          return new Promise<OperatorWalletSendResult>((resolve) => { resolveWallet1 = resolve; });
        }
        return new Promise<OperatorWalletSendResult>(() => {});
      },
    });
    const lock = createMemoryWriteLock();
    const [view25, setView25] = createSignal<ManageTldsView>({ page: "prices", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    const client25 = createOperatorNamesClient({ fetch: fetchR4_3 });
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={client25}
            wallet={wallet.wallet}
            writeStorage={storage}
            writeLock={lock}
            writePollBaseMs={100}
            retryBaseMs={100}
            maxRetryMs={400}
            view={view25()}
            onViewChange={(next) => setView25(next)}
          />
        ),
        host,
      ),
    );
    await settle();

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();
    expect(wallet.sendSpy).toHaveBeenCalledTimes(1);

    // 2 minutes pass -> unsure at block 100.
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // Clicking Save again at block 100 is disabled (onAgain is undefined) -> ZERO new preview!
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    expect(previewCalls).toBe(1);

    // Closing the unsure sheet stops calm polling (prove zero extra policy reads!) and preserves the unsaved Price draft!
    const closeUnsureBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    if (closeUnsureBtn) closeUnsureBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    const policyReadsAfterClose = policyReads;
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!.value).toBe("5");
    safeBlock = "101";
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(policyReads).toBe(policyReadsAfterClose);
    expect(previewCalls).toBe(1);
    expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!.value).toBe("5");

    // Navigate to TLD page & reopen sheet -> calm poll reads block 101 -> Save again is now enabled -> old wallet 4001 is a complete NO-OP!
    setView25({ page: "tld", tld: "harbor" });
    await settle(40);
    findButtonByText(host, /Saving…/u).click();
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(previewCalls).toBe(2);
    expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
    resolveWallet1({ status: "rejected" });
    await settle();
    expect(await lock.isHeld(writeStorageKey("harbor"))).toBe(true);
    expect(storage.getItem(writeStorageKey("harbor"))).not.toBeNull();

    // R7 #3: Partial read (policy=unknown, overrides=101) + independent policy retry at 101 MUST keep the "5" royalty draft!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let policyMode25: "initial" | "unknown" | "block101" = "initial";
    let overridesBlock25 = "100";
    const fetchPartial25 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (policyMode25 === "unknown") {
          return jsonResponse(makePolicy({ authorityStatus: "unknown", lengthPrices: null, safeBlockNumber: null, safeBlockHash: null }));
        }
        if (policyMode25 === "block101") {
          return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: 250 }));
        }
        return jsonResponse(makePolicy({ safeBlockNumber: "100", safeBlockHash: BLOCK_HASH, royaltyBps: 250 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: overridesBlock25, safeBlockHash: overridesBlock25 === "101" ? TX_HASH_1 : BLOCK_HASH }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostPartial = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchPartial25 }),
      wallet: makeWallet({ sendCall: () => new Promise<OperatorWalletSendResult>(() => {}) }).wallet,
      writeStorage: createMemoryWriteStorage(),
      writePollBaseMs: 2_000,
      retryBaseMs: 500,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostPartial.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostPartial, /^Save$/u).click();
    await settle();
    // 2m passes -> unsure. Policy returns unknown while overrides succeeds at 101 -> triggers independent policy retry!
    policyMode25 = "unknown";
    overridesBlock25 = "101";
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(40);
    // Independent policy retry fires at 500ms and gets valid block 101 with server royalty 2.5% -> MUST NOT wipe "5" draft!
    policyMode25 = "block101";
    await vi.advanceTimersByTimeAsync(600);
    await settle(40);
    const closePartialBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    if (closePartialBtn) closePartialBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(hostPartial.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!.value).toBe("5");

    // R8 #4: Reserved names draft survives split read (policy=unknown, overrides=101 -> policy=101) without remounting!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let resPolicyMode: "initial" | "unknown" | "block101" = "initial";
    let resOverridesBlock = "100";
    const fetchResSplit = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (resPolicyMode === "unknown") {
          return jsonResponse(makePolicy({ authorityStatus: "unknown", lengthPrices: null, safeBlockNumber: null, safeBlockHash: null }));
        }
        if (resPolicyMode === "block101") {
          return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
        }
        return jsonResponse(makePolicy({ safeBlockNumber: "100", safeBlockHash: BLOCK_HASH }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            safeBlockNumber: resOverridesBlock,
            safeBlockHash: resOverridesBlock === "101" ? TX_HASH_1 : BLOCK_HASH,
            overrides: [
              {
                label: "ownhold",
                displayLabel: "ownhold",
                visibleLength: 7,
                hasPremiumPrice: false,
                primaryPrice: null,
                annualRenewalPrice: null,
                isBlocked: false,
                reservedFor: OPERATOR_ADDR,
                isCommunityEntrance: false,
              },
              {
                label: "gold",
                displayLabel: "gold",
                visibleLength: 4,
                hasPremiumPrice: true,
                primaryPrice: E18("50"),
                annualRenewalPrice: E18("50"),
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostResSplit = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchResSplit }),
      wallet: makeWallet({ sendCall: () => new Promise<OperatorWalletSendResult>(() => {}) }).wallet,
      writeStorage: createMemoryWriteStorage(),
      writePollBaseMs: 2_000,
      retryBaseMs: 500,
      initialView: { page: "reserved", tld: "harbor" },
    });
    hostResSplit.querySelector<HTMLButtonElement>('button[aria-label="Remove ownhold.harbor"]')!.click();
    await settle();
    findButtonByText(hostResSplit, /^Save$/u).click();
    await settle();
    resPolicyMode = "unknown";
    resOverridesBlock = "101";
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(40);
    resPolicyMode = "block101";
    await vi.advanceTimersByTimeAsync(600);
    await settle(40);
    const closeResBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    if (closeResBtn) closeResBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    // Removed row MUST stay removed (not reset to server data!) and Save MUST remain enabled!
    expect(hostResSplit.querySelector('button[aria-label="Remove ownhold.harbor"]')).toBeNull();
    expect(findButtonByText(hostResSplit, /^Save$/u).disabled).toBe(false);
    vi.useRealTimers();
  });

  test("26. R4 #4: stalled network switch rejecting after Save again started replacement is a no-op on replacement", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    const lock = createMemoryWriteLock();
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    let safeBlock = "100";
    let currentChain = 1;
    let previewCalls = 0;

    const fetchR4_4 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: safeBlock }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: safeBlock }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        return jsonResponse(makeReady({ planId: previewCalls === 1 ? PLAN_ID : secondPlanId }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    let rejectOldSwitch!: (err: unknown) => void;
    let sendCalls = 0;
    const wallet: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => currentChain),
      switchChain: vi.fn(() => new Promise<void>((_res, rej) => { rejectOldSwitch = rej; })),
      sendCall: vi.fn(() => {
        sendCalls += 1;
        return new Promise<OperatorWalletSendResult>(() => {});
      }),
    };

    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_4 }),
      wallet,
      writeStorage: storage,
      writeLock: lock,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();

    // Switch stalls for 2 minutes -> unsure.
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // User fixes chain manually; block advances to 101 -> calm unsure poll enables Save again -> replacement opens wallet!
    currentChain = 6343;
    safeBlock = "101";
    await vi.advanceTimersByTimeAsync(2_500);
    await settle();
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(sendCalls).toBe(1);
    expect(document.body.textContent).toContain("Confirm in your wallet");

    // Old switch finally rejects with 4001 -> MUST be a complete no-op on replacement (lock held, still in wallet)!
    rejectOldSwitch({ code: 4001, message: "User rejected" });
    await settle();
    expect(await lock.isHeld(writeStorageKey("harbor"))).toBe(true);
    expect(document.body.textContent).toContain("Confirm in your wallet");
    expect(document.body.textContent).not.toContain("Nothing was changed");
    vi.useRealTimers();
  });

  test("27. R4 #5: in-flight Check again is ignored after Save again starts, and late hash after Check again done goes only to delivery list", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const tabBAttempt = makeStoredAttempt({ attemptId: "att-tabB", planId: secondPlanId, transactionHash: null });
    let resolvePolicyCheck!: (res: Response) => void;
    let holdPolicyOnce = false;
    let royaltyOnChain = 250;
    let safeBlock = "100";
    const resumeBodies: OperatorWriteResumeRequest[] = [];

    const fetchR4_5 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (holdPolicyOnce) {
          holdPolicyOnce = false;
          return new Promise<Response>((resolve) => { resolvePolicyCheck = resolve; });
        }
        return jsonResponse(makePolicy({ safeBlockNumber: safeBlock, royaltyBps: royaltyOnChain }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: safeBlock }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(makeReady({ planId: PLAN_ID }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeBodies.push(JSON.parse(String(init?.body)) as OperatorWriteResumeRequest);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    let resolveWallet!: (res: OperatorWalletSendResult) => void;
    const wallet = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveWallet = resolve; }),
    });
    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_5 }),
      wallet: wallet.wallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // A. Advance to block 101 (unmatched royalty) so Save again is enabled; start Check again (held),
    // then press Save again before Check again resolves -> Check again result MUST be ignored!
    safeBlock = "101";
    await vi.advanceTimersByTimeAsync(2_500);
    await settle();
    holdPolicyOnce = true;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    resolvePolicyCheck(jsonResponse(makePolicy({ safeBlockNumber: "101", royaltyBps: 500 })));
    await settle();
    expect(document.body.textContent).not.toContain("Saved");

    // B. Fresh mount: Check again confirms Settings match on block 101 -> done; Tab B writes its record;
    // old wallet resolves with hash -> MUST go only to delivery list, NOT flip Saved -> Saving or overwrite Tab B!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageB = createMemoryWriteStorage();
    safeBlock = "100";
    royaltyOnChain = 250;
    let resolveWalletB!: (res: OperatorWalletSendResult) => void;
    const walletB = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveWalletB = resolve; }),
    });
    const hostB = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_5 }),
      wallet: walletB.wallet,
      writeStorage: storageB,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostB.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    safeBlock = "101";
    royaltyOnChain = 500;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle(40);
    expect(document.body.textContent).toContain("Saved");

    // Another tab stores its own attempt while Done dialog is still open.
    storageB.setItem(writeStorageKey("harbor"), JSON.stringify(tabBAttempt));

    // Old wallet finally returns TX_HASH_1 -> MUST go only to delivery list, NOT flip Saved -> Saving or overwrite Tab B!
    resolveWalletB({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    expect(document.body.textContent).toContain("Saved");
    expect(storageB.getItem(writeStorageKey("harbor"))).toContain("att-tabB");
    expect(resumeBodies.some((b) => b.transactionHash === TX_HASH_1)).toBe(true);
    vi.useRealTimers();
  });

  test("28. R4 #6: permanent 409 conflict survives reload as unsure without replay, and post-unmount 409 marks conflict", async () => {
    const storage = createMemoryWriteStorage();
    let resumeCalls = 0;

    const fetchConflict = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCalls += 1;
        return jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // A. Post-unmount late hash receiving 409 -> marks conflict: true in storage!
    let resolveUnmountWallet!: (res: OperatorWalletSendResult) => void;
    const w1 = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveUnmountWallet = resolve; }),
    });
    const host1 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchConflict }),
      wallet: w1.wallet,
      writeStorage: storage,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(host1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host1, /^Save$/u).click();
    await settle();
    // Unmount while wallet is open, then resolve with hash (WITHOUT deleting current record!) -> 409 records the conflict without queuing a replay.
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    resolveUnmountWallet({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    expect(resumeCalls).toBe(1);
    expectConflict(storage);

    // B. Remount / reload -> MUST surface `unsure` with ZERO automatic write-resume replay!
    const host2 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchConflict }),
      wallet: makeWallet().wallet,
      writeStorage: storage,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    expect(resumeCalls).toBe(1);
    findButtonByText(host2, /Saving…/u).click();
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
  });

  test("29. R4 #7: single non-resetting 2-minute deadline fires at 120s total after a 110s switch (not 230s)", async () => {
    vi.useFakeTimers();
    let monoMs = 10_000;
    let currentChain = 1;
    let resolveSwitch!: () => void;

    const fetchR4_7 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") return jsonResponse(makeReady());
      return jsonResponse({ error: "not_found" }, 404);
    });

    const wallet: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => currentChain),
      switchChain: vi.fn(() => new Promise<void>((resolve) => { resolveSwitch = resolve; })),
      sendCall: vi.fn(() => new Promise<OperatorWalletSendResult>(() => {})),
    };

    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_7 }),
      wallet,
      monotonicNowMs: () => monoMs,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });

    setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(host, /^Save$/u).click();
    await settle();

    // Switch takes 110 seconds, then succeeds and opens sendCall.
    monoMs += 110_000;
    await vi.advanceTimersByTimeAsync(110_000);
    currentChain = 6343;
    resolveSwitch();
    await settle(40);
    expect(wallet.sendCall).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Not confirmed yet");

    // Only 10 more seconds (120s total, NOT 230s!) -> MUST hit unsure!
    monoMs += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    vi.useRealTimers();
  });

  test("30. R4 #8 + R5 #5: transient 503 and failed overrides keep Save again disabled with visible alert until complete newer snapshot arrives", async () => {
    vi.useFakeTimers();
    const storage = createMemoryWriteStorage();
    const secondPlanId = "0x2222222222222222222222222222222222222222222222222222222222222222";
    let failPolicyNext = false;
    let failOverridesNext = false;
    let previewCalls = 0;
    const previewBodies: OperatorWritePreviewRequest[] = [];

    const fetchR4_8 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (failPolicyNext) {
          failPolicyNext = false;
          return jsonResponse({ error: "temporary_error" }, 503);
        }
        return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        if (failOverridesNext) {
          failOverridesNext = false;
          return jsonResponse({ error: "temporary_error" }, 503);
        }
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        previewBodies.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady({ planId: secondPlanId }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { planId?: string };
        if (body.planId === PLAN_ID) {
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
        }
        return jsonResponse({
          status: "complete",
          planId: secondPlanId,
          completed: 1,
          effects: [{ method: "setPremium" }],
          confirmed: [{ hashTx: TX_HASH_1 }],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // Seed a Reserved/Premium uncertain attempt at block 100 (requires BOTH policy & overrides pinned to 101!).
    storage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(
        makeStoredAttempt({
          attemptId: "att-uncertain",
          transactionHash: null,
          request: {
            review: {
              operator: OPERATOR_ADDR,
              enrollmentEpoch: 1,
              safeBlockNumber: "100",
              safeBlockHash: BLOCK_HASH,
            },
            changes: {
              premiums: [{ label: "gold", price: { primary: E18("50"), renewal: E18("50") } }],
            },
          },
          baseline: {
            premiums: [
              {
                label: "gold",
                hasPremiumPrice: false,
                primaryPrice: null,
                annualRenewalPrice: null,
                isBlocked: false,
                reservedFor: null,
              },
            ],
          },
        }),
      ),
    );
    const wallet = makeWallet();
    const host = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR4_8 }),
      wallet: wallet.wallet,
      writeStorage: storage,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });

    // 1. First calm poll hits 503 on policy -> Save again disabled, visible alert shown, uncertain record intact!
    failPolicyNext = true;
    findButtonByText(host, /Saving…/u).click();
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t check for updates");
    expect(previewCalls).toBe(0);
    expect(storage.getItem(writeStorageKey("harbor"))).toContain("att-uncertain");

    // 2. Second calm poll gets policy 101, but overrides fails 503 -> Save again MUST STILL stay disabled for premium/reserved edit!
    failOverridesNext = true;
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t check for updates");
    expect(previewCalls).toBe(0);

    // 3. Third calm poll gets BOTH policy 101 + overrides 101 -> alert clears, Save again enables!
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();

    // 4. R6 Rule 3: Manual Check again fails overrides 503 -> MUST invalidate cached review (disable Save again!) and resume bounded polling!
    failOverridesNext = true;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t check for updates");

    // Bounded poll recovers on next tick -> Save again enables again, replacement body uses block 101!
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(60);
    expect(previewCalls).toBe(1);
    expect(previewBodies[0]?.review.safeBlockNumber).toBe("101");
    expect(previewBodies[0]?.review.safeBlockHash).toBe(TX_HASH_1);
    expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Saved");
    vi.useRealTimers();
  });

  test("31. R5 #1/#2: held Check again never erases a hash arriving during check, and a restored conflict never deletes another tab's record", async () => {
    vi.useFakeTimers();

    // A. Held Check again across hash arrival with delivery offline -> hash record survives, NOT marked Saved!
    const storageA = createMemoryWriteStorage();
    let resolveHeldCheck!: (res: Response) => void;
    let holdPolicyForCheck = false;
    let resumeOffline = false;
    const fetchR5_1 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (holdPolicyForCheck) {
          holdPolicyForCheck = false;
          return new Promise<Response>((resolve) => { resolveHeldCheck = resolve; });
        }
        return jsonResponse(makePolicy({ safeBlockNumber: "100", royaltyBps: 250 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "100" }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        if (resumeOffline) throw new TypeError("offline");
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    let resolveWalletA!: (res: OperatorWalletSendResult) => void;
    const wA = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveWalletA = resolve; }),
    });
    const hostA = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR5_1 }),
      wallet: wA.wallet,
      writeStorage: storageA,
      writePollBaseMs: 60_000,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // Start Check again (held), then wallet returns TX_HASH_1 while delivery is offline!
    holdPolicyForCheck = true;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    resumeOffline = true;
    resolveWalletA({ status: "sent", transactionHash: TX_HASH_1 });
    await settle();
    expect(storageA.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);

    // Held Check again now resolves with matching settings -> MUST NOT erase TX_HASH_1 or report Saved!
    resolveHeldCheck(jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: 500 })));
    await settle(40);
    expect(storageA.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    expect(document.body.textContent).not.toContain("Saved");

    // B. Two tabs restore the same conflict -> Tab B stores a new attempt's hash -> Tab A Check again MUST NOT erase Tab B's hash!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const sharedStorage = createMemoryWriteStorage();
    const tabBHash = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const tabBPlan = "0x2222222222222222222222222222222222222222222222222222222222222222";
    sharedStorage.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-conflict-1",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: true,
          request: makeStoredAttempt().request,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    const reconciledPlans: string[] = [];
    const fetchR5_2 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: 500 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        reconciledPlans.push((JSON.parse(String(init?.body)) as OperatorWriteResumeRequest).planId);
        return jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostConflictTab = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR5_2 }),
      wallet: makeWallet().wallet,
      writeStorage: sharedStorage,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostConflictTab, /Saving…/u).click();
    await settle();

    // Tab B now has an active submitted transaction stored on the same TLD!
    sharedStorage.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-tabB-live", planId: tabBPlan, transactionHash: tabBHash })),
    );

    // Tab A clicks Check again -> resolves its OWN conflict delivery, NEVER deletes Tab B's current record!
    findButtonByText(document.body, /^Check again$/u).click();
    await settle(40);
    expect(document.body.textContent).toContain("Saved");
    expect(sharedStorage.getItem(writeStorageKey("harbor"))).toContain("att-tabB-live");
    expect(sharedStorage.getItem(writeStorageKey("harbor"))).toContain(tabBHash);
    expect(reconciledPlans).not.toContain(tabBPlan);
    expect(readSave(sharedStorage).unacked).toEqual([expect.objectContaining({ transactionHash: tabBHash })]);
    expect(sharedStorage.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();

    // C. R6 Rule 2: Conflict-only tab pressing Save again at block 102 MUST NOT overwrite Tab 1's unresolved null attempt at 101!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const sharedStorageC = createMemoryWriteStorage();
    sharedStorageC.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-conflict-old",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: true,
          request: makeStoredAttempt().request,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let previewCallsC = 0;
    const fetchConflictAgain = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "102", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCallsC += 1;
        return jsonResponse(makeReady({ planId: tabBPlan }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostConflictAgain = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchConflictAgain }),
      wallet: makeWallet().wallet,
      writeStorage: sharedStorageC,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostConflictAgain, /Saving…/u).click();
    await settle(40);
    // Tab 1 leaves an unresolved null-hash attempt at block 101 in shared storage!
    sharedStorageC.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(
        makeStoredAttempt({
          attemptId: "att-tab1-unresolved-101",
          planId: tabBPlan,
          checkedBlockNumber: "101",
          transactionHash: null,
        }),
      ),
    );
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(previewCallsC).toBe(0);
    expect(sharedStorageC.getItem(writeStorageKey("harbor"))).toContain("att-tab1-unresolved-101");

    // D. R6 Rule 2: Replacement preview returning `noop` clears supersededAttemptId so a later unrelated save works!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageNoop = createMemoryWriteStorage();
    storageNoop.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-superseded-noop", transactionHash: null })),
    );
    const fetchNoop = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse({ status: "noop", planId: tabBPlan, completed: 0, effects: [], confirmed: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostNoop = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchNoop }),
      wallet: makeWallet().wallet,
      writeStorage: storageNoop,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostNoop, /Saving…/u).click();
    await settle(40);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(document.body.textContent).toContain("Saved");
    expect(storageNoop.getItem(writeStorageKey("harbor"))).toBeNull();

    // E. Late hash from a disposed controller arriving during Check again on remount MUST switch to saving and preserve the hash!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageLateRemount = createMemoryWriteStorage();
    let resolveDisposedWallet!: (res: OperatorWalletSendResult) => void;
    let holdCheckPolicy = false;
    let resolveCheckPolicy!: (res: Response) => void;
    const fetchLateRemount = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        if (holdCheckPolicy) {
          holdCheckPolicy = false;
          return new Promise<Response>((resolve) => { resolveCheckPolicy = resolve; });
        }
        return jsonResponse(makePolicy({ safeBlockNumber: "100", royaltyBps: 250 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "source_unavailable" }, 503);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostFirst = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLateRemount }),
      wallet: makeWallet({
        sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveDisposedWallet = resolve; }),
      }).wallet,
      writeStorage: storageLateRemount,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostFirst.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostFirst, /^Save$/u).click();
    await settle();
    // Unmount BEFORE wallet answers, then remount (restores uncertainty).
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const hostSecond = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLateRemount }),
      wallet: makeWallet().wallet,
      writeStorage: storageLateRemount,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostSecond, /Saving…/u).click();
    await settle();
    // Start Check again (held), then disposed controller's wallet returns TX_HASH_1!
    holdCheckPolicy = true;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle();
    resolveDisposedWallet({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    // Held Check again returns matching settings -> MUST adopt TX_HASH_1 into saving, NEVER delete it or mark Saved!
    resolveCheckPolicy(jsonResponse(makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: 500 })));
    await settle(40);
    expect(storageLateRemount.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    expect(document.body.textContent).not.toContain("Saved");

    // F. Waiting tab sees conflict after first tab receives 409 -> shows unsure instead of returning to idle!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const sharedWaitStorage = createMemoryWriteStorage();
    const sharedWaitLock = createMemoryWriteLock();
    let resolveTab1Send!: (res: OperatorWalletSendResult) => void;
    const fetchWaitConflict = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostTab1 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchWaitConflict }),
      wallet: makeWallet({
        sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveTab1Send = resolve; }),
      }).wallet,
      writeStorage: sharedWaitStorage,
      writeLock: sharedWaitLock,
      initialView: { page: "prices", tld: "harbor" },
    });
    const hostTab2 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchWaitConflict }),
      wallet: makeWallet().wallet,
      writeStorage: sharedWaitStorage,
      writeLock: sharedWaitLock,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostTab1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    setInputValue(hostTab2.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostTab1, /^Save$/u).click();
    await settle();
    findButtonByText(hostTab2, /^Save$/u).click();
    await settle();
    // Tab 1 gets hash -> 409 conflict removes current record and releases lock -> Tab 2 waiter MUST show Not confirmed yet!
    resolveTab1Send({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    expect(document.body.textContent).toContain("Not confirmed yet");
    vi.useRealTimers();
  });

  test("32. R5 #3/#4: late successful switch after 2m never prompts/strands lock, and real adapter expiry refresh does not reset 2m deadline", async () => {
    vi.useFakeTimers();

    // A. Stalled switch resolves SUCCESSFULLY after 2m -> MUST NOT prompt a send, enter infinite Saving, or strand lock!
    const lockA = createMemoryWriteLock();
    let currentChain = 1;
    let resolveLateSwitch!: () => void;
    const sendSpyA = vi.fn(() => new Promise<OperatorWalletSendResult>(() => {}));
    const walletA: OperatorWalletSigner = {
      getAccount: vi.fn(async () => OPERATOR_ADDR),
      getChainId: vi.fn(async () => currentChain),
      switchChain: vi.fn(() => new Promise<void>((resolve) => { resolveLateSwitch = resolve; })),
      sendCall: sendSpyA,
    };
    const fetchR5_3 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") return jsonResponse(makeReady());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostA = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR5_3 }),
      wallet: walletA,
      writeStorage: createMemoryWriteStorage(),
      writeLock: lockA,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle();

    // 2m passes -> unsure AND pre-send lock released!
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expect(await lockA.isHeld(writeStorageKey("harbor"))).toBe(false);

    // Switch resolves successfully at 121s -> MUST be a NO-OP (stays on Not confirmed yet, zero send, lock free)!
    currentChain = 6343;
    resolveLateSwitch();
    await settle(40);
    expect(sendSpyA).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expect(await lockA.isHeld(writeStorageKey("harbor"))).toBe(false);

    // B. Real createEip1193OperatorWallet adapter: 46s wallet reads trigger freshness refresh -> unanswered send hits unsure at 120s total (NOT 166s)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let monoMs = 10_000;
    let ethAccountsReads = 0;
    let sendTxCount = 0;
    const realAdapterWallet = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") {
          ethAccountsReads += 1;
          // Second read is inside sendCall -> stalls 46s (crossing 45s freshness window)!
          if (ethAccountsReads === 2) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 46_000);
            });
          }
          return [OPERATOR_ADDR];
        }
        if (method === "eth_chainId") return "0x18c7"; // 6343
        if (method === "eth_sendTransaction") {
          sendTxCount += 1;
          return new Promise<string>(() => {}); // unanswered!
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const hostB = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR5_3 }),
      wallet: realAdapterWallet,
      monotonicNowMs: () => monoMs,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostB.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle();

    // Advance 46s -> real adapter read finishes, canStillPrompt sees expiry -> refreshes ready -> invokes eth_sendTransaction!
    monoMs += 46_000;
    await vi.advanceTimersByTimeAsync(46_000);
    await settle(60);
    expect(sendTxCount).toBe(1);
    expect(document.body.textContent).not.toContain("Not confirmed yet");

    // Advance remaining 74s (120s total, NOT 166s!) -> MUST hit Not confirmed yet!
    monoMs += 74_000;
    await vi.advanceTimersByTimeAsync(74_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");

    // C. R6 Rule 1: Real adapter final eth_accounts read held past 2m after a 110s switch -> NEVER calls eth_sendTransaction and releases lock!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let monoMsC = 20_000;
    let chainHexC = "0x1";
    let innerAccountCallsC = 0;
    let sendTxCountC = 0;
    let resolveInnerAccountsC!: (accounts: string[]) => void;
    let resolveSwitchC!: () => void;
    const lockC = createMemoryWriteLock();
    const adapterC = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") {
          innerAccountCallsC += 1;
          // 1st: outer before switch; 2nd: post-switch check; 3rd: outer after refresh; 4th: adapter's own pre-send check!
          if (innerAccountCallsC === 4) {
            return new Promise<string[]>((resolve) => { resolveInnerAccountsC = resolve; });
          }
          return [OPERATOR_ADDR];
        }
        if (method === "eth_chainId") return chainHexC;
        if (method === "wallet_switchEthereumChain") {
          return new Promise<void>((resolve) => { resolveSwitchC = resolve; });
        }
        if (method === "eth_sendTransaction") {
          sendTxCountC += 1;
          return TX_HASH_1;
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const hostC = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchR5_3 }),
      wallet: adapterC,
      monotonicNowMs: () => monoMsC,
      writeStorage: createMemoryWriteStorage(),
      writeLock: lockC,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostC.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostC, /^Save$/u).click();
    await settle();
    // Switch succeeds at 110s; refreshed ready finishes; adapter's own eth_accounts is held past 120s!
    monoMsC += 110_000;
    await vi.advanceTimersByTimeAsync(110_000);
    chainHexC = "0x18c7";
    resolveSwitchC();
    await settle(40);
    // Cross 120s while adapter's own eth_accounts is STILL pending -> unsure + lock released!
    monoMsC += 11_000;
    await vi.advanceTimersByTimeAsync(11_000);
    await settle();
    expect(document.body.textContent).toContain("Not confirmed yet");
    expect(await lockC.isHeld(writeStorageKey("harbor"))).toBe(false);
    // Adapter's eth_accounts finally resolves at 121s -> MUST NOT call eth_sendTransaction!
    resolveInnerAccountsC([OPERATOR_ADDR]);
    await settle(40);
    expect(sendTxCountC).toBe(0);
    expect(await lockC.isHeld(writeStorageKey("harbor"))).toBe(false);

    // D. R7 #2: Closing sheet during real adapter's held inner eth_accounts read removes the unsent reservation and lets next edit preview cleanly!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageD = createMemoryWriteStorage();
    const lockD = createMemoryWriteLock();
    let innerCallsD = 0;
    let resolveHeldReadD!: (accounts: string[]) => void;
    let sendTxD = 0;
    const previewBodiesD: OperatorWritePreviewRequest[] = [];
    const fetchD = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesD.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const adapterD = createEip1193OperatorWallet({
      request: async ({ method }) => {
        if (method === "eth_accounts") {
          innerCallsD += 1;
          if (innerCallsD === 2) {
            return new Promise<string[]>((resolve) => { resolveHeldReadD = resolve; });
          }
          return [OPERATOR_ADDR];
        }
        if (method === "eth_chainId") return "0x18c7";
        if (method === "eth_sendTransaction") {
          sendTxD += 1;
          return TX_HASH_1;
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const hostD = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchD }),
      wallet: adapterD,
      writeStorage: storageD,
      writeLock: lockD,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostD.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostD, /^Save$/u).click();
    await settle();
    // Close sheet BEFORE 2m while adapter's inner eth_accounts read is held -> unsent reservation MUST be deleted & lock released!
    const closeHeldBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    if (closeHeldBtn) closeHeldBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(storageD.getItem(writeStorageKey("harbor"))).toBeNull();
    expect(await lockD.isHeld(writeStorageKey("harbor"))).toBe(false);
    // Held read finishes -> cancels, zero send!
    resolveHeldReadD([OPERATOR_ADDR]);
    await settle();
    expect(sendTxD).toBe(0);
    // Save a NEW edit (royalty 7%) -> previews 700 bps (NOT the cancelled 500 bps)!
    setInputValue(hostD.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "7");
    await settle();
    findButtonByText(hostD, /^Save$/u).click();
    await settle(40);
    expect(previewBodiesD).toHaveLength(2);
    expect(previewBodiesD[1]?.changes.royaltyBps).toBe(700);
    vi.useRealTimers();
  });

  test("33. R5 #5/#6: 403 during unsure poll triggers forbidden, mounted 409 survives mid-flight unmount, and old retry timer never replays resolved item", async () => {
    vi.useFakeTimers();

    // A. 403 during unsure snapshot poll routes to onNotFound (forbidden) and stops polling!
    const storage403 = createMemoryWriteStorage();
    storage403.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(makeStoredAttempt({ attemptId: "att-403", transactionHash: null })),
    );
    let return403Next = false;
    let policy403Calls = 0;
    const onNotFound = vi.fn();
    const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        policy403Calls += 1;
        if (return403Next) return jsonResponse({ error: "forbidden" }, 403);
        return jsonResponse(makePolicy());
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      return jsonResponse({ error: "not_found" }, 404);
    });
    const host403 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetch403 }),
      wallet: makeWallet().wallet,
      writeStorage: storage403,
      writePollBaseMs: 100,
      onNotFound,
      initialView: { page: "tld", tld: "harbor" },
    });
    return403Next = true;
    findButtonByText(host403, /Saving…/u).click();
    await settle(40);
    expect(onNotFound).toHaveBeenCalledTimes(1);
    const callsAfter403 = policy403Calls;
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(policy403Calls).toBe(callsAfter403);

    // B. Mounted delivery worker receives 409 AFTER unmount mid-flight -> durable conflict: true persisted -> remount does NOT replay!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageDel = createMemoryWriteStorage();
    storageDel.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-inflight-409",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: false,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    storageDel.setItem(writeStorageKey("harbor"), JSON.stringify(makeStoredAttempt({
      attemptId: "att-inflight-409",
    })));
    let resolveInFlight409!: (res: Response) => void;
    let resumeCountB = 0;
    const fetchDel = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCountB += 1;
        return new Promise<Response>((resolve) => { resolveInFlight409 = resolve; });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchDel }),
      wallet: makeWallet().wallet,
      writeStorage: storageDel,
      initialView: { page: "tld", tld: "harbor" },
    });
    expect(resumeCountB).toBe(1);
    // Unmount WHILE mounted delivery request is in flight!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    // An acknowledged conflict must survive unmount.
    resolveInFlight409(jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409));
    await settle(40);
    expectConflict(storageDel);

    // Remount -> ZERO replay!
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchDel }),
      wallet: makeWallet().wallet,
      writeStorage: storageDel,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    expect(resumeCountB).toBe(1);

    // C. R8 #2: Post-unmount offline failure schedules 500ms timer; remount holds 2nd response past 500ms ->
    // old timer joins the SAME in-flight promise (STILL exact count 2, zero concurrent duplicate!), then 409 marks conflict!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageTimer = createMemoryWriteStorage();
    let resumeCountC = 0;
    let resolveWalletC!: (res: OperatorWalletSendResult) => void;
    let resolveSecondResumeC!: (res: Response) => void;
    const fetchTimer = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        resumeCountC += 1;
        if (resumeCountC === 1) throw new TypeError("offline");
        return new Promise<Response>((resolve) => { resolveSecondResumeC = resolve; });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const wC = makeWallet({
      sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveWalletC = resolve; }),
    });
    const hostC = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchTimer }),
      wallet: wC.wallet,
      writeStorage: storageTimer,
      writePollBaseMs: 500,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostC.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostC, /^Save$/u).click();
    await settle();
    // Unmount -> wallet resolves -> first post-unmount delivery fails offline and schedules 500ms retry timer!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    resolveWalletC({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    expect(resumeCountC).toBe(1);

    // Remount BEFORE 500ms -> starts 2nd POST (held); advance 500ms WHILE 2nd POST is still held -> MUST join same promise (still 2)!
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchTimer }),
      wallet: makeWallet().wallet,
      writeStorage: storageTimer,
      writePollBaseMs: 500,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    expect(resumeCountC).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    await settle(40);
    expect(resumeCountC).toBe(2);
    // Now resolve the held 2nd POST with 409 -> marks conflict: true & clears current record!
    resolveSecondResumeC(jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409));
    await settle(40);
    expectConflict(storageTimer);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(40);
    expect(resumeCountC).toBe(2);

    // E. R8 #1: Repeated leave/remount/leave while offline MUST NEVER delete an adopted unacknowledged hash!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageRepeatExit = createMemoryWriteStorage();
    let offlineExit = true;
    const fetchRepeatExit = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") return jsonResponse(makeReady());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        if (offlineExit) return new Promise<Response>(() => {});
        return jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostExit1 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRepeatExit }),
      wallet: makeWallet().wallet,
      writeStorage: storageRepeatExit,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostExit1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostExit1, /^Save$/u).click();
    await settle(40);
    expect(storageRepeatExit.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    // Leave 1 -> remount while offline -> Leave 2!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRepeatExit }),
      wallet: makeWallet().wallet,
      writeStorage: storageRepeatExit,
      initialView: { page: "list" },
    });
    await settle(40);
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    expect(storageRepeatExit.getItem(writeStorageKey("harbor"))).toContain(TX_HASH_1);
    offlineExit = false;

    // F. R8 #3: Delivery-only hash held across unmount + remount fails offline -> remounted controller propagates retry!
    const storageHandoff = createMemoryWriteStorage();
    storageHandoff.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-retry-handoff",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: false,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let rejectHeldDelivery!: (err: unknown) => void;
    const handoffCalls: OperatorWriteResumeRequest[] = [];
    const fetchHandoff = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        handoffCalls.push(JSON.parse(String(init?.body)));
        if (handoffCalls.length === 1) {
          return new Promise<Response>((_res, rej) => { rejectHeldDelivery = rej; });
        }
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchHandoff }),
      wallet: makeWallet().wallet,
      writeStorage: storageHandoff,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    expect(handoffCalls).toHaveLength(1);
    // Unmount while delivery POST 1 is held, then remount (joins the held promise!)
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchHandoff }),
      wallet: makeWallet().wallet,
      writeStorage: storageHandoff,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    expect(handoffCalls).toHaveLength(1);
    // Held POST 1 fails offline -> remounted controller MUST schedule retry and deliver POST 2!
    rejectHeldDelivery(new TypeError("offline"));
    await settle(40);
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    // Only the failed delivery repeats the hash. The acknowledged receipt gets a read by plan.
    expect(handoffCalls).toEqual([
      { planId: PLAN_ID, transactionHash: TX_HASH_1 },
      { planId: PLAN_ID, transactionHash: TX_HASH_1 },
      { planId: PLAN_ID },
    ]);
    expect(readSave(storageHandoff).unacked).toEqual([]);
    expect(storageHandoff.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();

    // D. R7 #1: Delayed 200 receipt_unconfirmed returning AFTER a 409 conflict MUST NEVER erase the marked conflict!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageRace = createMemoryWriteStorage();
    storageRace.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-race-conflict",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: false,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let resolveDelayed200!: (res: Response) => void;
    const fetchRace = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return new Promise<Response>((resolve) => { resolveDelayed200 = resolve; });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchRace }),
      wallet: makeWallet().wallet,
      writeStorage: storageRace,
      initialView: { page: "tld", tld: "harbor" },
    });
    // Another tab has already recorded a conflict for this exact delivery.
    storageRace.setItem(writeStorageKey("harbor"), JSON.stringify({
      active: { ...makeStoredAttempt({ attemptId: "att-race-conflict", transactionHash: TX_HASH_1 }), state: "conflict" },
      unacked: [],
    }));
    resolveDelayed200(jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200));
    await settle(40);
    expectConflict(storageRace);
    vi.useRealTimers();
  });

  test("34. Retry decisions: step checkedBlock floor, stale snapshot reread + refused replacement, and delivery kept on progress_changed / missing_hash / 503", async () => {
    vi.useFakeTimers();

    // A. Step-2 checkedBlock ("105") overrides initial review block ("100") as the retry floor!
    const storageA = createMemoryWriteStorage();
    let policyBlock = "105";
    let previewMode: "stale" | "permanent" | "ready" = "stale";
    let previewCalls = 0;
    const fetchA = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: policyBlock, safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: policyBlock, safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewCalls += 1;
        if (previewMode === "stale") {
          return jsonResponse({ status: "conflict", error: "snapshot_changed" }, 409);
        }
        if (previewMode === "permanent") {
          return jsonResponse({ status: "conflict", error: "protected_hold" }, 409);
        }
        return jsonResponse(makeReady({ planId: "0x2222222222222222222222222222222222222222222222222222222222222222" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    // Seed an uncertain step-2 attempt whose initial review was block 100, but step 2's checkedBlockNumber was 105!
    storageA.setItem(
      writeStorageKey("harbor"),
      JSON.stringify(
        makeStoredAttempt({
          attemptId: "att-step2-105",
          stepIndex: 1,
          totalSteps: 2,
          checkedBlockNumber: "105",
          transactionHash: null,
        }),
      ),
    );
    const originalStep = storageA.getItem(writeStorageKey("harbor"));
    const hostA = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchA }),
      wallet: makeWallet().wallet,
      writeStorage: storageA,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostA, /Saving…/u).click();
    await settle(40);
    // At block 105 (newer than initial 100, but NOT newer than step 2's checkedBlock 105!) -> Save again MUST stay disabled!
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);

    // Advance to block 106 -> Save again enables!
    policyBlock = "106";
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);

    // B1. Advancing safe head (409 snapshot_changed) on Save again -> re-enters unsure cleanly without queueing the old press!
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(previewCalls).toBe(1);
    expect(document.body.textContent).toContain("Not confirmed yet");
    // Advance timers -> NEVER auto-replays the old press!
    await vi.advanceTimersByTimeAsync(500);
    await settle(40);
    expect(previewCalls).toBe(1);

    // B2. A refusal of the replacement preview proves nothing about the earlier unanswered step.
    previewMode = "permanent";
    policyBlock = "107";
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(40);
    expect(document.body.textContent).toContain("Something changed");
    expect(previewCalls).toBe(2);
    expect(originalStep).toContain("att-step2-105");
    expect(storageA.getItem(writeStorageKey("harbor"))).toBe(originalStep);

    // C. Delivery MUST NOT drop entry on progress_changed, missing_transaction_hash, or 503; retires ONLY on genuine 200 receipt_unconfirmed!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageDel = createMemoryWriteStorage();
    storageDel.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-del-retry",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 0,
          transactionHash: TX_HASH_1,
          conflict: false,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let delCalls = 0;
    const fetchDel = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        delCalls += 1;
        if (delCalls === 1) return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "progress_changed" }, 200);
        if (delCalls === 2) return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "missing_transaction_hash" }, 202);
        if (delCalls === 3) return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 503);
        return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    await mountPage({
      client: createOperatorNamesClient({ fetch: fetchDel }),
      wallet: makeWallet().wallet,
      writeStorage: storageDel,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    // Call 1: progress_changed -> STILL in delivery queue!
    expect(delCalls).toBe(1);
    expect(readSave(storageDel).unacked).toContainEqual(expect.objectContaining({ transactionHash: TX_HASH_1 }));

    // Call 2: missing_transaction_hash -> STILL in delivery queue!
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    expect(delCalls).toBe(2);
    expect(readSave(storageDel).unacked).toContainEqual(expect.objectContaining({ transactionHash: TX_HASH_1 }));

    // Call 3: HTTP 503 -> STILL in delivery queue!
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    expect(delCalls).toBe(3);
    expect(readSave(storageDel).unacked).toContainEqual(expect.objectContaining({ transactionHash: TX_HASH_1 }));

    // Call 4: genuine HTTP 200 receipt_unconfirmed -> NOW retired!
    await vi.advanceTimersByTimeAsync(400);
    await settle(40);
    expect(delCalls).toBe(4);
    expect(readSave(storageDel).unacked).toEqual([]);
    expect(storageDel.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();

    // D. R7 #4: Second late hash enqueued while first delivery is in flight is serviced immediately after first finishes (no navigation)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageTwoLate = createMemoryWriteStorage();
    const plan2 = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const plan3 = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const hash2 = "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    let blockTwo = "100";
    let previewTwo = 0;
    let resolveFirstDelivery!: (res: Response) => void;
    const deliveredPlans: Array<{ planId: string; transactionHash?: string }> = [];
    const fetchTwoLate = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: blockTwo, safeBlockHash: blockTwo === "100" ? BLOCK_HASH : TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: blockTwo, safeBlockHash: blockTwo === "100" ? BLOCK_HASH : TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewTwo += 1;
        return jsonResponse(makeReady({ planId: previewTwo === 1 ? PLAN_ID : previewTwo === 2 ? plan2 : plan3 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { planId: string; transactionHash?: string };
        deliveredPlans.push(body);
        if (body.planId === PLAN_ID && body.transactionHash === TX_HASH_1) {
          return new Promise<Response>((resolve) => { resolveFirstDelivery = resolve; });
        }
        return jsonResponse({ status: "waiting", planId: body.planId, reason: "receipt_unconfirmed" }, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    let resolveW1!: (res: OperatorWalletSendResult) => void;
    let resolveW2!: (res: OperatorWalletSendResult) => void;
    let wCalls = 0;
    const wTwo = makeWallet({
      sendCall: () => {
        wCalls += 1;
        if (wCalls === 1) return new Promise<OperatorWalletSendResult>((resolve) => { resolveW1 = resolve; });
        if (wCalls === 2) return new Promise<OperatorWalletSendResult>((resolve) => { resolveW2 = resolve; });
        return new Promise<OperatorWalletSendResult>(() => {});
      },
    });
    const hostTwo = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchTwoLate }),
      wallet: wTwo.wallet,
      writeStorage: storageTwoLate,
      writePollBaseMs: 100,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostTwo.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostTwo, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    blockTwo = "101";
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    blockTwo = "102";
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    findButtonByText(document.body, /^Save again$/u).click();
    await settle();
    expect(wCalls).toBe(3);

    // Return hash 1 (delivery held in flight), then return hash 2 while delivery 1 is still in flight!
    resolveW1({ status: "sent", transactionHash: TX_HASH_1 });
    await settle();
    resolveW2({ status: "sent", transactionHash: hash2 });
    await settle();
    // Release delivery 1 -> delivery 2 MUST drain immediately right after without navigation!
    resolveFirstDelivery(jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" }, 200));
    await settle(40);
    expect(deliveredPlans).toContainEqual({ planId: PLAN_ID, transactionHash: TX_HASH_1 });
    expect(deliveredPlans).toContainEqual({ planId: plan2, transactionHash: hash2 });
    expect(readSave(storageTwoLate).unacked).toEqual([]);
    expect(storageTwoLate.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();

    // E. Second-step conflict delivery preserves checkedBlockNumber ("105") across reload -> block 101 stays disabled, block 106 enables!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageStep2Conflict = createMemoryWriteStorage();
    storageStep2Conflict.setItem(
      writeDeliveryQueueKey("harbor"),
      JSON.stringify([
        {
          attemptId: "att-step2-conflict",
          tld: "harbor",
          planId: PLAN_ID,
          stepIndex: 1,
          transactionHash: TX_HASH_1,
          conflict: true,
          checkedBlockNumber: "105",
          request: makeStoredAttempt().request,
          baseline: makeStoredAttempt().baseline,
        },
      ] satisfies OperatorPendingHashDelivery[]),
    );
    let step2Block = "101";
    const fetchStep2Conflict = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: step2Block, safeBlockHash: TX_HASH_1 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: step2Block, safeBlockHash: TX_HASH_1 }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostStep2Conflict = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchStep2Conflict }),
      wallet: makeWallet().wallet,
      writeStorage: storageStep2Conflict,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostStep2Conflict, /Saving…/u).click();
    await settle(40);
    // Block 101 > initial 100, but NOT > step 2's checkedBlockNumber 105 -> MUST stay disabled!
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    step2Block = "106";
    await vi.advanceTimersByTimeAsync(100);
    await settle(40);
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
    vi.useRealTimers();
  });

  test("35. R9: slow policy preserves operator hold, external block-101 change never rolls back, delayed step-1 confirmation restores next part, and resolved late 409 does not return on remount", async () => {
    vi.useFakeTimers();

    // A. Slow policy read arriving AFTER overrides on ReservedNamesPage MUST NOT turn operator hold into a deletion!
    let resolveSlowPolicy!: (res: Response) => void;
    const fetchSlowPol = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return new Promise<Response>((resolve) => { resolveSlowPolicy = resolve; });
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            overrides: [
              {
                label: "ownpaid",
                displayLabel: "ownpaid",
                visibleLength: 7,
                hasPremiumPrice: true,
                primaryPrice: E18("50"),
                annualRenewalPrice: E18("50"),
                isBlocked: false,
                reservedFor: OPERATOR_ADDR,
                isCommunityEntrance: false,
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostSlowPol = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchSlowPol }),
      wallet: makeWallet().wallet,
      writeStorage: createMemoryWriteStorage(),
      initialView: { page: "reserved", tld: "harbor" },
    });
    // Policy arrives AFTER overrides with operator = OPERATOR_ADDR!
    resolveSlowPolicy(jsonResponse(makePolicy({ entranceProtectionDrift: false })));
    await settle(40);
    // Operator hold MUST remain visible in Reserved and Save MUST stay disabled (zero spurious deletion)!
    expect(hostSlowPol.querySelector('button[aria-label="Remove ownpaid.harbor"]')).not.toBeNull();
    expect(findButtonByText(hostSlowPol, /^Save$/u).disabled).toBe(true);

    // B. Coherent block 101 with an external tier price change during unsure -> reject wallet, close refusal, press Save ->
    // MUST diff against original block-100 baseline (proposing ONLY royalty 500, NEVER rolling back the external tier change)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let extBlock = "100";
    let extTier2 = E18("100");
    const previewBodiesB: OperatorWritePreviewRequest[] = [];
    const fetchExt = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        const prices = makeDefaultLengthPrices().map((p) => (p.length === 2 ? { ...p, primaryPrice: extTier2 } : p));
        return jsonResponse(makePolicy({ safeBlockNumber: extBlock, safeBlockHash: extBlock === "101" ? TX_HASH_1 : BLOCK_HASH, lengthPrices: prices }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: extBlock, safeBlockHash: extBlock === "101" ? TX_HASH_1 : BLOCK_HASH }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesB.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        if (previewBodiesB.at(-1)?.review.safeBlockNumber !== extBlock) {
          return jsonResponse({ status: "conflict", error: "snapshot_changed", planId: PLAN_ID }, 409);
        }
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    let resolveWExt!: (res: OperatorWalletSendResult) => void;
    let wExtCalls = 0;
    const hostExt = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchExt }),
      wallet: makeWallet({
        sendCall: () => {
          wExtCalls += 1;
          if (wExtCalls === 1) return new Promise<OperatorWalletSendResult>((resolve) => { resolveWExt = resolve; });
          return new Promise<OperatorWalletSendResult>(() => {});
        },
      }).wallet,
      writeStorage: createMemoryWriteStorage(),
      writePollBaseMs: 100,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostExt.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostExt, /^Save$/u).click();
    await settle();
    // External tier-2 price changes from $100 -> $250 at block 101 while wallet is unanswered!
    extBlock = "101";
    extTier2 = E18("250");
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(40);
    // Reject original wallet, close refusal dialog, and press Save on the form!
    resolveWExt({ status: "rejected" });
    await settle();
    const closeRefusalBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    if (closeRefusalBtn) closeRefusalBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    findButtonByText(hostExt, /^Save$/u).click();
    await settle(40);
    expect(previewBodiesB).toHaveLength(2);
    expect(previewBodiesB[1]?.changes.royaltyBps).toBe(500);
    expect(previewBodiesB[1]?.changes.tiers).toBeUndefined();
    expect(previewBodiesB[1]?.review).toEqual({ ...makeStoredAttempt().request.review, safeBlockNumber: "101", safeBlockHash: TX_HASH_1 });
    expect(wExtCalls).toBe(2);

    // C. Delayed step-1 confirmation arriving AFTER unmount persists next-part continuation -> remount shows Confirm the next part (zero auto-prompt)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageNext = createMemoryWriteStorage();
    let resolveStep1Confirm!: (res: Response) => void;
    const fetchNextPart = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) return jsonResponse(makeOverrides());
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(
          makeReady({
            effects: [{ method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return new Promise<Response>((resolve) => { resolveStep1Confirm = resolve; });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostStep1 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchNextPart }),
      wallet: makeWallet().wallet,
      writeStorage: storageNext,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostStep1.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostStep1, /^Save$/u).click();
    await settle(40);
    // Unmount while step-1 resume POST is held, then confirm step 1 (completed: 1 of 2)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    resolveStep1Confirm(
      jsonResponse(
        makeReady({
          completed: 1,
          effects: [{ method: "setRoyaltyBps" }, { method: "setSalesEnabled" }],
          call: makeCall({ data: "0x22222222" }),
        }),
      ),
    );
    await settle(40);
    // Remount -> MUST show "Confirm the next part" banner and NEVER auto-prompt wallet!
    const wRemountNext = makeWallet();
    const hostRemountNext = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchNextPart }),
      wallet: wRemountNext.wallet,
      writeStorage: storageNext,
      initialView: { page: "tld", tld: "harbor" },
    });
    expect(findButtonByText(hostRemountNext, /Confirm the next part/u)).toBeTruthy();
    expect(wRemountNext.sendSpy).not.toHaveBeenCalled();

    // D. Late 409 for an adopted null attempt before Save again -> completing replacement retires that exact conflict (never returns on remount)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageLate409 = createMemoryWriteStorage();
    const replacementPlan = "0x2222222222222222222222222222222222222222222222222222222222222222";
    let late409Block = "100";
    let resolveOldW!: (res: OperatorWalletSendResult) => void;
    const fetchLate409 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ safeBlockNumber: late409Block, safeBlockHash: late409Block === "101" ? TX_HASH_1 : BLOCK_HASH }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: late409Block, safeBlockHash: late409Block === "101" ? TX_HASH_1 : BLOCK_HASH }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        return jsonResponse(makeReady({ planId: late409Block === "101" ? replacementPlan : PLAN_ID }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { planId?: string };
        if (body.planId === PLAN_ID) {
          return jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409);
        }
        return jsonResponse({ status: "complete", planId: replacementPlan, completed: 1, effects: [], confirmed: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostOrig = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLate409 }),
      wallet: makeWallet({
        sendCall: () => new Promise<OperatorWalletSendResult>((resolve) => { resolveOldW = resolve; }),
      }).wallet,
      writeStorage: storageLate409,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostOrig.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostOrig, /^Save$/u).click();
    await settle();
    // Unmount before wallet answers, remount (restores null attempt), then old wallet returns hash -> 409 conflict!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const hostRemount409 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLate409 }),
      wallet: makeWallet().wallet,
      writeStorage: storageLate409,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    resolveOldW({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(40);
    expectConflict(storageLate409);

    // Read newer block 101, open sheet, Save again, complete replacement -> exact conflict MUST be retired!
    late409Block = "101";
    findButtonByText(hostRemount409, /Saving…/u).click();
    await settle(40);
    findButtonByText(document.body, /^Save again$/u).click();
    await settle(60);
    expect(document.body.textContent).toContain("Saved");
    expect(readSave(storageLate409).unacked).toEqual([]);
    expect(storageLate409.getItem(writeDeliveryQueueKey("harbor"))).toBeNull();

    // Remount -> MUST NOT resurrect Not confirmed yet!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const hostClean = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLate409 }),
      wallet: makeWallet().wallet,
      writeStorage: storageLate409,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    expect(hostClean.textContent).not.toContain("Saving…");
    expect(document.body.textContent).not.toContain("Not confirmed yet");
    vi.useRealTimers();
  });

  test("36. Draft A. Saving a royalty preserves a newer edit through refresh", async () => {
    vi.useFakeTimers();

    // A. 5% -> 7% edit while 5% save is pending/unsure: Save shows alert naming pending royalty save,
    // preserves 7% draft, sends ZERO extra previews, and offers Open pending save as recoverable route.
    const previewBodiesA: OperatorWritePreviewRequest[] = [];
    let walletCallsA = 0;
    let landedA = false;
    let finishA!: (result: OperatorWalletSendResult) => void;
    const fetchA = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy(landedA ? { safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: 500 } : {}));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        const pin = landedA ? { safeBlockNumber: "101", safeBlockHash: TX_HASH_1 } : {};
        return jsonResponse(makeOverrides(pin));
      }
      if (url.endsWith("/write-resume")) {
        landedA = true;
        return jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesA.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostA = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchA }),
      wallet: makeWallet({
        sendCall: () => {
          walletCallsA += 1;
          return new Promise<OperatorWalletSendResult>((resolve) => { finishA = resolve; });
        },
      }).wallet,
      writeStorage: createMemoryWriteStorage(),
      writePollBaseMs: 100,
      initialView: { page: "prices", tld: "harbor" },
    });
    const royaltyInput = hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!;
    setInputValue(royaltyInput, "5");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(20);
    expect(document.body.textContent).toContain("Not confirmed yet");
    // Close unsure sheet, change Royalty to 7%, press Save!
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    setInputValue(royaltyInput, "7");
    await settle();
    findButtonByText(hostA, /^Save$/u).click();
    await settle(20);
    expect(previewBodiesA).toHaveLength(1);
    expect(previewBodiesA[0]?.changes.royaltyBps).toBe(500);
    expect(walletCallsA).toBe(1);
    expect(royaltyInput.value).toBe("7");
    const alertA = hostA.querySelector('[role="alert"]');
    expect(alertA?.textContent).toContain("royalty");
    expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).toBeNull();
    // Explicit recoverable route reopens original pending save!
    findButtonByText(hostA, /^Open pending save$/u).click();
    await settle();
    expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).not.toBeNull();
    expect(document.body.textContent).toContain("Not confirmed yet");

    finishA({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(60);
    findButtonByText(document.body, /^Done$/u).click();
    await settle();
    expect(hostA.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')?.value).toBe("7");
    expect(walletCallsA).toBe(1);
    findButtonByText(hostA, /^Save$/u).click();
    await settle();
    expect(previewBodiesA[1]).toEqual({
      review: { ...makeStoredAttempt().request.review, safeBlockNumber: "101", safeBlockHash: TX_HASH_1 },
      changes: { royaltyBps: 700 },
    });
    expect(walletCallsA).toBe(2);

  });

  test("36. Draft B. Saving Reserved preserves a newer Premium removal through refresh", async () => {
    vi.useFakeTimers();
    // B. Cross-form Save: Premium edit while Reserved removal is pending shows alert naming reserved names,
    // never silently reopens or submits the Reserved removal, preserves Premium draft, and keeps recoverable route.
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const previewBodiesB: OperatorWritePreviewRequest[] = [];
    let walletCallsB = 0;
    let landedB = false;
    let finishB!: (result: OperatorWalletSendResult) => void;
    const overridesB = makeOverrides({
      overrides: [
        ...makeOverrides().overrides,
        {
          label: "ownhold",
          displayLabel: "ownhold",
          visibleLength: 7,
          hasPremiumPrice: false,
          primaryPrice: null,
          annualRenewalPrice: null,
          isBlocked: false,
          reservedFor: OPERATOR_ADDR,
          isCommunityEntrance: false,
        },
      ],
    });
    const fetchB = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy(landedB ? { safeBlockNumber: "101", safeBlockHash: TX_HASH_1 } : {}));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        const pin = landedB ? { safeBlockNumber: "101", safeBlockHash: TX_HASH_1 } : {};
        return jsonResponse(makeOverrides({ ...overridesB, ...pin, overrides: overridesB.overrides.filter((o) => !landedB || o.label !== "ownhold") }));
      }
      if (url.endsWith("/write-resume")) {
        landedB = true;
        return jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesB.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const [viewB, setViewB] = createSignal<ManageTldsView>({ page: "reserved", tld: "harbor" });
    const hostB = document.createElement("div");
    document.body.appendChild(hostB);
    const clientB = createOperatorNamesClient({ fetch: fetchB });
    const walletB = makeWallet({
      sendCall: () => {
        walletCallsB += 1;
        return new Promise<OperatorWalletSendResult>((resolve) => { finishB = resolve; });
      },
    }).wallet;
    const storageB = createMemoryWriteStorage();
    const lockB = createMemoryWriteLock();
    disposers.push(
      render(
        () => (
          <ManageTldsPage
            client={clientB}
            wallet={walletB}
            writeStorage={storageB}
            writeLock={lockB}
            writePollBaseMs={100}
            view={viewB()}
          />
        ),
        hostB,
      ),
    );
    await settle(30);
    hostB.querySelector<HTMLButtonElement>('button[aria-label="Remove ownhold.harbor"]')!.click();
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(20);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    // Switch to Premium form, remove `dj.harbor`, press Save -> MUST NOT silently reopen Reserved removal!
    setViewB({ page: "premium", tld: "harbor" });
    await settle(30);
    findButtonByText(hostB, /dj\.harbor/u).click();
    await settle();
    findButtonByText(document.body, /^Remove$/u).click();
    await settle();
    findButtonByText(hostB, /^Save$/u).click();
    await settle(20);
    expect(previewBodiesB).toHaveLength(1);
    expect(previewBodiesB[0]?.changes.reservations).toEqual([{ label: "ownhold", claimant: null }]);
    expect(walletCallsB).toBe(1);
    expect(hostB.querySelector('[role="alert"]')?.textContent).toContain("reserved names");
    expect(hostB.textContent).not.toContain("dj.harbor");
    expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).toBeNull();
    findButtonByText(hostB, /^Open pending save$/u).click();
    await settle();
    expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).not.toBeNull();
    expect(document.body.textContent).toContain("Not confirmed yet");

    finishB({ status: "sent", transactionHash: TX_HASH_1 });
    await settle(60);
    findButtonByText(document.body, /^Done$/u).click();
    await settle();
    expect(hostB.textContent).not.toContain("dj.harbor");
    expect(walletCallsB).toBe(1);
    findButtonByText(hostB, /^Save$/u).click();
    await settle();
    expect(previewBodiesB[1]).toEqual({
      review: { ...makeStoredAttempt().request.review, safeBlockNumber: "101", safeBlockHash: TX_HASH_1 },
      changes: { premiums: [{ label: "dj", price: null }] },
    });
    expect(walletCallsB).toBe(2);

  });

  test("36. Draft C. Save again checks the original price and the applied edits", async () => {
    vi.useFakeTimers();
    // C. Paid Premium removed (`price: null`) at block 100 -> becomes reservation block (`isBlocked: true`) at block 101 ->
    // persisted baseline survives remount, transitions to Something changed, and NEVER sends `price: null` against the block!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageC = createMemoryWriteStorage();
    let blockC = "100";
    const previewBodiesC: OperatorWritePreviewRequest[] = [];
    let walletCallsC = 0;
    const fetchC = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({ safeBlockNumber: blockC, safeBlockHash: blockC === "101" ? TX_HASH_1 : BLOCK_HASH }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        const baseOv = makeOverrides({
          safeBlockNumber: blockC,
          safeBlockHash: blockC === "101" ? TX_HASH_1 : BLOCK_HASH,
        });
        const overrides =
          blockC === "101"
            ? baseOv.overrides.map((o) =>
                o.label === "dj"
                  ? { ...o, hasPremiumPrice: false, primaryPrice: null, annualRenewalPrice: null, isBlocked: true }
                  : o,
              )
            : baseOv.overrides;
        return jsonResponse({ ...baseOv, overrides });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesC.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostC1 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchC }),
      wallet: makeWallet({
        sendCall: () => {
          walletCallsC += 1;
          return new Promise<OperatorWalletSendResult>(() => {});
        },
      }).wallet,
      writeStorage: storageC,
      writePollBaseMs: 100,
      initialView: { page: "premium", tld: "harbor" },
    });
    findButtonByText(hostC1, /dj\.harbor/u).click();
    await settle();
    findButtonByText(document.body, /^Remove$/u).click();
    await settle();
    findButtonByText(hostC1, /^Save$/u).click();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(20);
    expect(previewBodiesC).toHaveLength(1);
    expect(previewBodiesC[0]?.changes.premiums).toEqual([{ label: "dj", price: null }]);
    // Unmount and remount at block 101 where `dj` became a reservation block!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    blockC = "101";
    const hostC2 = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchC }),
      wallet: makeWallet({
        sendCall: () => {
          walletCallsC += 1;
          return new Promise<OperatorWalletSendResult>(() => {});
        },
      }).wallet,
      writeStorage: storageC,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    await settle(40);
    // Open pending sheet (or it already transitioned to Something changed) -> MUST NEVER enable Save again or send preview!
    const savingBannerC = [...hostC2.querySelectorAll("button")].find((b) => /Saving…/u.test(b.textContent ?? ""));
    if (savingBannerC) {
      savingBannerC.click();
      await settle(40);
    }
    expect(document.body.textContent).toContain("Something changed");
    expect(previewBodiesC).toHaveLength(1);
    expect(walletCallsC).toBe(1);

    // D. Equivalent unchanged retry succeeds cleanly when paid premium is still unchanged at block 101.
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageD = createMemoryWriteStorage();
    let blockD = "100";
    const previewBodiesD: OperatorWritePreviewRequest[] = [];
    let walletCallsD = 0;
    const planD2 = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const fetchD = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({ safeBlockNumber: blockD, safeBlockHash: blockD === "101" ? TX_HASH_1 : BLOCK_HASH }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({ safeBlockNumber: blockD, safeBlockHash: blockD === "101" ? TX_HASH_1 : BLOCK_HASH }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesD.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady({ planId: blockD === "101" ? planD2 : PLAN_ID }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        return jsonResponse({ status: "complete", planId: planD2, completed: 1, effects: [], confirmed: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostD = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchD }),
      wallet: makeWallet({
        sendCall: () => {
          walletCallsD += 1;
          if (walletCallsD === 1) return new Promise<OperatorWalletSendResult>(() => {});
          return Promise.resolve({ status: "sent", transactionHash: TX_HASH_2 });
        },
      }).wallet,
      writeStorage: storageD,
      writePollBaseMs: 100,
      initialView: { page: "premium", tld: "harbor" },
    });
    findButtonByText(hostD, /dj\.harbor/u).click();
    await settle();
    findButtonByText(document.body, /^Remove$/u).click();
    await settle();
    findButtonByText(hostD, /^Save$/u).click();
    await settle();
    blockD = "101";
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(40);
    const saveAgainD = findButtonByText(document.body, /^Save again$/u);
    expect(saveAgainD.disabled).toBe(false);
    saveAgainD.click();
    await settle(60);
    expect(previewBodiesD).toHaveLength(2);
    expect(previewBodiesD[1]?.review.safeBlockNumber).toBe("101");
    expect(previewBodiesD[1]?.changes.premiums).toEqual([{ label: "dj", price: null }]);
    expect(walletCallsD).toBe(2);
    expect(document.body.textContent).toContain("Saved");

    // E. Legacy/unsupported stored record WITHOUT baseline NEVER enables Save again or sends a preview,
    // while read-only Check again still detects an already-applied change as Saved!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    const storageLegacy = createMemoryWriteStorage();
    const legacyAttempt = makeStoredAttempt({ attemptId: "att-legacy-no-baseline", transactionHash: null });
    delete (legacyAttempt as { baseline?: unknown }).baseline;
    storageLegacy.setItem(writeStorageKey("harbor"), JSON.stringify(legacyAttempt));
    let legacyRoyalty = 250;
    const legacyPreviews: OperatorWritePreviewRequest[] = [];
    const fetchLegacy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1, royaltyBps: legacyRoyalty }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ safeBlockNumber: "101", safeBlockHash: TX_HASH_1 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        legacyPreviews.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(makeReady());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostLegacy = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchLegacy }),
      wallet: makeWallet().wallet,
      writeStorage: storageLegacy,
      writePollBaseMs: 100,
      initialView: { page: "tld", tld: "harbor" },
    });
    findButtonByText(hostLegacy, /Saving…/u).click();
    await settle(40);
    // Block 101 is newer, but missing baseline -> Save again MUST stay disabled with ZERO preview!
    expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
    expect(legacyPreviews).toHaveLength(0);
    // Read-only Check again still proves Saved if the change landed on-chain!
    legacyRoyalty = 500;
    findButtonByText(document.body, /^Check again$/u).click();
    await settle(40);
    expect(document.body.textContent).toContain("Saved");
    expect(legacyPreviews).toHaveLength(0);

    // F. Ambiguous/closed wallet at block 15 -> same-step ready poll at block 17 MUST NOT raise stepCheckedBlock ->
    // after 2m unsure + Check again at block 17, Save again IS enabled and succeeds (never chases a moving target)!
    for (const d of disposers) d();
    disposers = [];
    document.body.replaceChildren();
    let blockF = "15";
    const planF2 = "0x4444444444444444444444444444444444444444444444444444444444444444";
    const previewBodiesF: OperatorWritePreviewRequest[] = [];
    let walletCallsF = 0;
    const fetchF = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({ safeBlockNumber: blockF, safeBlockHash: blockF === "17" ? TX_HASH_1 : BLOCK_HASH }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({ safeBlockNumber: blockF, safeBlockHash: blockF === "17" ? TX_HASH_1 : BLOCK_HASH }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-preview") {
        previewBodiesF.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
        return jsonResponse(
          makeReady({
            planId: blockF === "17" ? planF2 : PLAN_ID,
            checkedBlock: { number: blockF, hash: blockF === "17" ? TX_HASH_1 : BLOCK_HASH },
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/write-resume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { planId?: string; transactionHash?: string };
        if (body.planId === planF2 && body.transactionHash) {
          return jsonResponse({ status: "complete", planId: planF2, completed: 1, effects: [], confirmed: [] });
        }
        // Same-step ready reply at newer block 17 while polling after ambiguous wallet close!
        return jsonResponse(
          makeReady({
            planId: PLAN_ID,
            completed: 0,
            checkedBlock: { number: "17", hash: TX_HASH_1 },
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const hostF = await mountPage({
      client: createOperatorNamesClient({ fetch: fetchF }),
      wallet: makeWallet({
        sendCall: () => {
          walletCallsF += 1;
          if (walletCallsF === 1) return Promise.resolve({ status: "ambiguous", reason: "closed" });
          return Promise.resolve({ status: "sent", transactionHash: TX_HASH_2 });
        },
      }).wallet,
      writeStorage: createMemoryWriteStorage(),
      writePollBaseMs: 100,
      initialView: { page: "prices", tld: "harbor" },
    });
    setInputValue(hostF.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, "5");
    await settle();
    findButtonByText(hostF, /^Save$/u).click();
    await settle(30);
    // Advance safe head to 17 while same-step ready polling runs, then hit 2m unsure!
    blockF = "17";
    await vi.advanceTimersByTimeAsync(120_000);
    await settle(40);
    findButtonByText(document.body, /^Check again$/u).click();
    await settle(40);
    const saveAgainF = findButtonByText(document.body, /^Save again$/u);
    expect(saveAgainF.disabled).toBe(false);
    saveAgainF.click();
    await settle(60);
    expect(previewBodiesF).toHaveLength(2);
    expect(previewBodiesF[1]?.review.safeBlockNumber).toBe("17");
    expect(walletCallsF).toBe(2);
    expect(document.body.textContent).toContain("Saved");
    vi.useRealTimers();
  });

  describe("Review 10 recovery across settings editors", () => {
    const key = writeStorageKey("harbor");
    const queue = writeDeliveryQueueKey("harbor");
    const newer = { safeBlockNumber: "101", safeBlockHash: TX_HASH_1 };
    const unresolved = () => new Promise<OperatorWalletSendResult>(() => {});
    const blocked = {
      ...makeOverrides().overrides[0]!, label: "stage", displayLabel: "stage", annualRenewalPrice: E18("25"),
    };
    const mixed = {
      premiums: [
        { label: "stage", price: { primary: "not_for_sale", renewal: E18("25") } },
        { label: "admin", price: null },
      ],
    };
    function editor() {
      const writeStorage = createMemoryWriteStorage();
      const previews: OperatorWritePreviewRequest[] = [];
      const state = {
        policy: makePolicy(),
        readPolicy: undefined as (() => Promise<Response>) | undefined,
        overrides: makeOverrides(),
        preview: (): Response | Promise<Response> => jsonResponse(makeReady()),
        resume: async (_body: OperatorWriteResumeRequest) => jsonResponse({ error: "not_found" }, 404),
      };
      const client = createOperatorNamesClient({ fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/tlds")) return jsonResponse({ tlds: [makeSummary()] });
        if (url.endsWith("/claims-enabled")) return jsonResponse(makeClaims());
        if (url.endsWith("/policy")) return state.readPolicy?.() ?? jsonResponse(state.policy);
        if (url.includes("/overrides")) return jsonResponse(state.overrides);
        if (url.endsWith("/write-preview")) {
          previews.push(JSON.parse(String(init?.body)) as OperatorWritePreviewRequest);
          return state.preview();
        }
        if (url.endsWith("/write-resume")) return state.resume(JSON.parse(String(init?.body)));
        return jsonResponse({ error: "not_found" }, 404);
      } });
      const writeLock = createMemoryWriteLock();
      const mount = (signer: { wallet: OperatorWalletSigner }, page: "tld" | "prices" | "reserved" = "tld",
        storage: OperatorWriteStorage = writeStorage) =>
        mountPage({ client, writeStorage: storage, writeLock, wallet: signer.wallet, writePollBaseMs: 100,
          initialView: { page, tld: "harbor" } });
      return { state, writeStorage, writeLock, previews, mount };
    }

    async function saveRoyalty(host: HTMLElement, value = "5") {
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')!, value);
      await settle();
      findButtonByText(host, /^Save$/u).click();
      await settle();
    }

    test.each(["storage", "resume"])("Confirm cannot authorize a step advanced in %s", async (advance) => {
      const { state, writeStorage, mount } = editor();
      const effects = [{ method: "setPremiumPrices" }, { method: "clearPremiumPrices" }, { method: "releaseReservations" }];
      const attempt = makeStoredAttempt({
        awaitingNextPart: true, stepIndex: 1, totalSteps: 3,
        request: { review: makeStoredAttempt().request.review, changes: {
          ...mixed, reservations: [{ label: "hold", claimant: null }],
        } },
      });
      writeStorage.setItem(key, JSON.stringify(attempt));
      const signer = makeWallet({ sendCall: unresolved });
      const host = await mount(signer);
      findButtonByText(host, /Confirm the next part/u).click();
      await settle();
      expect(document.body.textContent).toContain("1 of 3 saved");
      if (advance === "storage") {
        writeStorage.setItem(key, JSON.stringify({ ...attempt, attemptId: "second", stepIndex: 2 }));
      }
      const call = makeCall({ method: "releaseReservations", data: "0x33333333" });
      state.resume = async () => jsonResponse(makeReady({ effects, completed: 2, call }));
      findButtonByText(document.body, /^Confirm$/u).click();
      await settle();
      expect(signer.sendSpy).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("2 of 3 saved");
      findButtonByText(document.body, /^Confirm$/u).click();
      await settle();
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
      expect(signer.sendSpy.mock.calls[0]?.[0]).toEqual(call);
    });

    test("an idle editor sees a standalone conflict before previewing the same change", async () => {
      const { writeStorage, previews, mount } = editor();
      const signer = makeWallet({ sendCall: unresolved });
      const host = await mount(signer, "prices");
      writeStorage.setItem(queue, JSON.stringify([{ ...makeStoredAttempt(), transactionHash: TX_HASH_1, conflict: true }]));
      await saveRoyalty(host);
      expect(previews).toEqual([]);
      expect(signer.sendSpy).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Not confirmed yet");
    });

    test.each(["existing", "late"])("an interrupted replacement retires the %s conflict after completion", async (origin) => {
      const { state, writeStorage, previews, mount } = editor();
      let release!: (response: Response) => void;
      state.resume = () => new Promise((resolve) => { release = resolve; });
      if (origin === "late") {
        await saveRoyalty(await mount(makeWallet(), "prices"));
        disposers.pop()!();
        release(jsonResponse({ status: "conflict", error: "hash_mismatch", planId: PLAN_ID }, 409));
        await settle();
      } else {
        writeStorage.setItem(queue, JSON.stringify([{ ...makeStoredAttempt(), transactionHash: TX_HASH_1, conflict: true }]));
      }
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
      const replacement = makeWallet();
      const restored = await mount(replacement);
      findButtonByText(restored, /Saving…/u).click();
      await settle();
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(previews.at(-1)).toEqual({ review: { ...makeStoredAttempt().request.review, ...newer }, changes: { royaltyBps: 500 } });
      expect(replacement.sendSpy).toHaveBeenCalledTimes(1);
      disposers.pop()!();
      release(jsonResponse({ status: "complete", planId: TX_HASH_2, completed: 1, effects: [], confirmed: [] }));
      await settle();
      expect(writeStorage.getItem(queue)).toBeNull();
      expect((await mount(makeWallet())).textContent).not.toContain("Saving…");
    });

    test("a refusal preserves the newer edit without rolling back an unrelated tier", async () => {
      vi.useFakeTimers();
      const { state, previews, mount } = editor();
      let reject!: (result: OperatorWalletSendResult) => void;
      const signer = makeWallet({ sendCall: () => new Promise((resolve) => { reject = resolve; }) });
      const host = await mount(signer, "prices");
      await saveRoyalty(host);
      state.policy = makePolicy({ ...newer, lengthPrices: makeDefaultLengthPrices().map((tier) =>
        tier.length === 2 ? { ...tier, primaryPrice: E18("250") } : tier) });
      state.overrides = makeOverrides(newer);
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      await saveRoyalty(host, "7");
      reject({ status: "rejected" });
      await settle();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')?.value).toBe("7");
      findButtonByText(host, /^Save$/u).click();
      await settle();
      expect(previews[1]).toEqual({ review: { ...makeStoredAttempt().request.review, ...newer }, changes: { royaltyBps: 700 } });
      expect(signer.sendSpy).toHaveBeenCalledTimes(2);
    });

    test.each([false, true])("Reserved preserves the intended removal after refresh (touched row changed: %s)", async (changed) => {
      vi.useFakeTimers();
      const { state, previews, mount } = editor();
      let reject!: (result: OperatorWalletSendResult) => void;
      const signer = makeWallet({ sendCall: () => new Promise((resolve) => { reject = resolve; }) });
      const host = await mount(signer, "reserved");
      host.querySelector<HTMLButtonElement>('button[aria-label="Remove admin.harbor"]')!.click();
      await settle();
      findButtonByText(host, /^Save$/u).click();
      await settle();
      state.policy = makePolicy(newer);
      state.overrides = makeOverrides({ ...newer, overrides: [
        ...makeOverrides().overrides.map((row) => changed && row.label === "admin"
          ? { ...row, isBlocked: false, primaryPrice: E18("80") } : row),
        blocked,
      ] });
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      reject({ status: "rejected" });
      await settle();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(host.querySelector('button[aria-label="Remove admin.harbor"]')).toBeNull();
      findButtonByText(host, /^Save$/u).click();
      await settle();
      if (changed) {
        expect(previews).toHaveLength(1);
        expect(signer.sendSpy).toHaveBeenCalledTimes(1);
        expect(host.textContent).toContain("Something changed");
      } else {
        expect(previews[1]).toEqual({
          review: { ...makeStoredAttempt().request.review, ...newer },
          changes: { premiums: [{ label: "admin", price: null }] },
        });
        expect(signer.sendSpy).toHaveBeenCalledTimes(2);
      }
    });

    test("a restored second step can retry just the unapplied royalty", async () => {
      vi.useFakeTimers();
      const { state, writeStorage, previews, mount } = editor();
      const tiers = makeDefaultLengthPrices().map((p) => p.length === 2 ? { ...p, primaryPrice: E18("125") } : p);
      const effects = [{ method: "setLengthPrices" }, { method: "setRoyaltyBps" }];
      const first = makeStoredAttempt({
        request: { review: makeStoredAttempt().request.review, changes: {
          tiers: tiers.map((p) => ({ primary: p.primaryPrice, renewal: p.annualRenewalPrice })), royaltyBps: 500,
        } },
        baseline: { tiers: makeDefaultLengthPrices(), royaltyBps: 250 },
        totalSteps: 2, transactionHash: TX_HASH_1,
      });
      writeStorage.setItem(key, JSON.stringify(first));
      state.resume = async () => jsonResponse(makeReady({ effects, completed: 1 }));
      await mount(makeWallet());
      disposers.pop()!();
      const signer = makeWallet({ sendCall: unresolved });
      const host = await mount(signer);
      findButtonByText(host, /Confirm the next part/u).click();
      await settle();
      expect(signer.sendSpy).not.toHaveBeenCalled();
      findButtonByText(document.body, /^Confirm$/u).click();
      await settle();
      state.policy = makePolicy({ ...newer, lengthPrices: tiers });
      state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(previews).toEqual([{ review: { ...first.request.review, ...newer }, changes: { royaltyBps: 500 } }]);
      expect(signer.sendSpy).toHaveBeenCalledTimes(2);
    });

    test.each(["royalty", "reserved", "mixed"])("poll reconciles applied %s edits before any retry", async (kind) => {
      const { state, writeStorage, previews, mount } = editor();
      const defaults = makeOverrides();
      const changes = kind === "royalty" ? { royaltyBps: 500 }
        : kind === "mixed" ? mixed : { premiums: mixed.premiums.slice(0, 1) };
      const attempt = makeStoredAttempt({
        request: { review: makeStoredAttempt().request.review, changes },
        baseline: { royaltyBps: 250, premiums: [
          { label: "stage", isBlocked: false, reservedFor: null, primaryPrice: null, annualRenewalPrice: null, hasPremiumPrice: false },
          defaults.overrides[0]!,
        ] },
      });
      writeStorage.setItem(key, JSON.stringify(attempt));
      state.policy = makePolicy({ ...newer, royaltyBps: 500 });
      state.overrides = makeOverrides({ ...newer, overrides: [...defaults.overrides, blocked] });
      state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
      const signer = makeWallet({ sendCall: unresolved });
      const host = await mount(signer);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      expect(previews).toEqual([]);
      expect(signer.sendSpy).not.toHaveBeenCalled();
      if (kind !== "mixed") {
        expect(document.body.textContent).toContain("Saved");
        expect(writeStorage.getItem(key)).toBeNull();
        return;
      }
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(previews).toEqual([{
        review: { ...attempt.request.review, ...newer }, changes: { premiums: [{ label: "admin", price: null }] },
      }]);
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
    });

    const conflict = (planId = PLAN_ID) => jsonResponse({ status: "conflict", error: "hash_mismatch", planId }, 409);
    const conflictA = { ...makeStoredAttempt(), transactionHash: TX_HASH_1, conflict: true };
    const thirdPlan = "0x" + "3".repeat(64);

    test.each(["mounted", "reload"])("replacement chain uses only the newest conflict (%s)", async (mode) => {
      const { state, writeStorage, previews, mount } = editor();
      writeStorage.setItem(queue, JSON.stringify([conflictA]));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: previews.length === 1 ? TX_HASH_2 : thirdPlan }));
      state.resume = async ({ planId }) => planId === thirdPlan
        ? jsonResponse({ status: "complete", planId, completed: 1, effects: [], confirmed: [] })
        : conflict(planId);
      const signer = makeWallet({ sendCall: async () => ({ status: "sent", transactionHash: TX_HASH_2 }) });
      const host = await mount(signer);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle(60);
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
      if (mode === "reload") {
        disposers.pop()!();
        const restored = await mount(signer);
        findButtonByText(restored, /Saving…/u).click();
        await settle();
      }
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
      state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2 });
      findButtonByText(document.body, /^Check again$/u).click();
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle(60);
      expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["101", "102"]);
      expect(signer.sendSpy).toHaveBeenCalledTimes(2);
      expect(document.body.textContent).toContain("Saved");
      disposers.pop()!();
      expect((await mount(signer)).textContent).not.toContain("Saving…");
    });

    test("replacement chain ends on terminal preview refusal and permits an independent edit", async () => {
      const { state, writeStorage, previews, mount } = editor();
      writeStorage.setItem(queue, JSON.stringify([conflictA]));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse({ status: "conflict", error: "protected_hold", planId: TX_HASH_2 }, 409);
      const signer = makeWallet({ sendCall: unresolved });
      const host = await mount(signer);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(document.body.textContent).toContain("Something changed");
      expect(signer.sendSpy).not.toHaveBeenCalled();
      disposers.pop()!();
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      await saveRoyalty(await mount(signer, "prices"), "7");
      expect(previews.map((p) => p.changes)).toEqual([{ royaltyBps: 500 }, { royaltyBps: 700 }]);
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
    });

    test.each(["conflict", "pending"])("replacement chain restores the %s predecessor on wallet decline", async (origin) => {
      const { state, writeStorage, mount } = editor();
      if (origin === "conflict") writeStorage.setItem(queue, JSON.stringify([conflictA]));
      else writeStorage.setItem(key, JSON.stringify(makeStoredAttempt()));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
      const signer = makeWallet({ sendCall: async () => ({ status: "rejected" }) });
      const host = await mount(signer);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
      disposers.pop()!();
      const restored = await mount(signer);
      findButtonByText(restored, /Saving…/u).click();
      await settle();
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
      expect(signer.sendSpy).toHaveBeenCalledTimes(1);
    });

    test.each(["preview", "decline", "after decline"])("replacement chain stops when the original wallet returns during %s", async (phase) => {
      vi.useFakeTimers();
      const { state, mount, previews, writeStorage } = editor();
      let first!: (result: OperatorWalletSendResult) => void;
      let second!: (result: OperatorWalletSendResult) => void;
      let ready!: (result: Response) => void;
      const signer = makeWallet({ sendCall: () => new Promise((resolve) => {
        if (previews.length === 1) first = resolve;
        else second = resolve;
      }) });
      await saveRoyalty(await mount(signer, "prices"));
      state.policy = makePolicy(newer);
      state.preview = () => phase === "preview" ? new Promise<Response>((resolve) => { ready = resolve; })
        : jsonResponse(makeReady({ planId: TX_HASH_2 }));
      state.resume = async () => jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" });
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      if (phase === "after decline") {
        second({ status: "rejected" });
        await settle();
      }
      first({ status: "sent", transactionHash: TX_HASH_1 });
      await settle();
      if (phase === "preview") ready(jsonResponse(makeReady({ planId: TX_HASH_2 })));
      else if (phase === "decline") second({ status: "rejected" });
      else findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(signer.sendSpy).toHaveBeenCalledTimes(phase === "preview" ? 1 : 2);
      expect(readSave(writeStorage).active).toMatchObject({ state: "confirming", planId: PLAN_ID, transactionHash: TX_HASH_1 });
      disposers.pop()!();
      const restored = await mount(signer);
      expect(restored.textContent).toContain("Saving…");
      expect(signer.sendSpy).toHaveBeenCalledTimes(phase === "preview" ? 1 : 2);
    });

    test("upgrade keeps the latest conflict, drains an older hash and never revives the earlier conflict", async () => {
      const { state, writeStorage, mount } = editor();
      const last = { ...conflictA, attemptId: "latest", planId: thirdPlan, checkedBlockNumber: "101" };
      const late = { ...conflictA, attemptId: "older", planId: TX_HASH_2, conflict: false };
      writeStorage.setItem(queue, JSON.stringify([conflictA, last, late]));
      state.policy = makePolicy(newer);
      const delivered: OperatorWriteResumeRequest[] = [];
      state.resume = async (body) => {
        delivered.push(body);
        return conflict(body.planId);
      };
      const signer = makeWallet();
      const host = await mount(signer);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      expect(delivered).toEqual([{ planId: TX_HASH_2, transactionHash: TX_HASH_1 }]);
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
      expect(readSave(writeStorage).active).toMatchObject({ state: "conflict", attemptId: "latest" });
      expectConflict(writeStorage);
      state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2, royaltyBps: 500 });
      findButtonByText(document.body, /^Check again$/u).click();
      await settle();
      expect(document.body.textContent).toContain("Saved");
      disposers.pop()!();
      expect((await mount(signer)).textContent).not.toContain("Saving…");
      expect(signer.sendSpy).not.toHaveBeenCalled();
    });

    test("a restored unanswered replacement checks its predecessor receipt without replaying either wallet", async () => {
      vi.useFakeTimers();
      const { state, writeStorage, mount, previews } = editor();
      const resumes: OperatorWriteResumeRequest[] = [];
      let first!: (result: OperatorWalletSendResult) => void;
      let second!: (result: OperatorWalletSendResult) => void;
      let settled = false;
      const wallet = makeWallet({ sendCall: () => new Promise((resolve) => {
        if (previews.length === 1) first = resolve;
        else second = resolve;
      }) });
      state.resume = async (body) => {
        resumes.push(body);
        if (body.planId === PLAN_ID && settled) {
          return jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] });
        }
        return jsonResponse({ status: "waiting", planId: body.planId,
          reason: body.planId === PLAN_ID || body.transactionHash ? "receipt_unconfirmed" : "missing_transaction_hash" });
      };
      await saveRoyalty(await mount(wallet, "prices"));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
      first({ status: "sent", transactionHash: TX_HASH_1 });
      await settle();
      expect(readSave(writeStorage).unacked).toEqual([]);
      disposers.pop()!();
      const host = await mount(wallet);
      findButtonByText(host, /Saving…/u).click();
      await settle();
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(true);
      expect(readSave(writeStorage).active?.planId).toBe(thirdPlan);
      settled = true;
      findButtonByText(document.body, /^Check again$/u).click();
      await settle(60);
      expect(resumes).toContainEqual({ planId: PLAN_ID });
      expect(readSave(writeStorage).active?.planId).toBe(thirdPlan);
      state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2, royaltyBps: 500 });
      findButtonByText(document.body, /^Check again$/u).click();
      await settle(60);
      expect(document.body.textContent).toContain("Saved");
      expect(writeStorage.getItem(key)).toBeNull();
      second({ status: "sent", transactionHash: TX_HASH_2 });
      await settle(60);
      expect(resumes).toContainEqual({ planId: thirdPlan, transactionHash: TX_HASH_2 });
      expect(readSave(writeStorage).active).toBeNull();
      expect(readSave(writeStorage).receipts).toEqual([
        expect.objectContaining({ planId: thirdPlan, transactionHash: TX_HASH_2 }),
      ]);
      disposers.pop()!();
      state.resume = async (body) => {
        resumes.push(body);
        return jsonResponse({ status: "complete", planId: thirdPlan, completed: 1, effects: [], confirmed: [] });
      };
      expect((await mount(wallet)).textContent).not.toContain("Saving…");
      expect(resumes.at(-1)).toEqual({ planId: thirdPlan });
      expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
      expect(writeStorage.getItem(key)).toBeNull();
    });

    test("a refused next part closes only that continuation and permits another save", async () => {
      const { state, writeStorage, mount, previews } = editor();
      const wallet = makeWallet({ sendCall: unresolved });
      const tiers = makeDefaultLengthPrices().map((p) => p.length === 2 ? { ...p, primaryPrice: E18("125") } : p);
      const effects = [{ method: "setLengthPrices" }, { method: "setRoyaltyBps" }];
      writeStorage.setItem(key, JSON.stringify(makeStoredAttempt({
        request: { review: makeStoredAttempt().request.review, changes: {
          tiers: tiers.map((p) => ({ primary: p.primaryPrice, renewal: p.annualRenewalPrice })), royaltyBps: 500,
        } },
        baseline: { tiers: makeDefaultLengthPrices(), royaltyBps: 250 },
        totalSteps: 2, transactionHash: TX_HASH_1,
      })));
      state.resume = async (body) => body.transactionHash ? jsonResponse(makeReady({ effects, completed: 1 }))
        : jsonResponse({ status: "conflict", error: "drift", planId: PLAN_ID }, 409);
      const host = await mount(wallet);
      findButtonByText(host, /Confirm the next part/u).click();
      await settle();
      state.policy = makePolicy({ ...newer, lengthPrices: tiers, royaltyBps: 300 });
      findButtonByText(document.body, /^Confirm$/u).click();
      await settle();
      expect(document.body.textContent).toContain("Something changed");
      expect(wallet.sendSpy).not.toHaveBeenCalled();
      disposers.pop()!();
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      await saveRoyalty(await mount(wallet, "prices"), "7");
      expect(previews).toEqual([{ review: { ...makeStoredAttempt().request.review, ...newer }, changes: { royaltyBps: 700 } }]);
      expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
    });

    test("a cleared block with its operator hold still present retries only that release", async () => {
      vi.useFakeTimers();
      const { state, mount, previews, writeStorage } = editor();
      const held = { ...blocked, reservedFor: OPERATOR_ADDR };
      state.overrides = makeOverrides({ overrides: [held] });
      const effects = [{ method: "clearPremiumPrices" }, { method: "releaseReservations" }];
      state.preview = () => jsonResponse(makeReady({ effects }));
      state.resume = async () => jsonResponse(makeReady({ effects, completed: 1 }));
      const wallet = makeWallet({ sendCall: async (call) => call.data === "0x12345678"
        ? { status: "sent", transactionHash: TX_HASH_1 } : unresolved() });
      const host = await mount(wallet, "reserved");
      host.querySelector<HTMLButtonElement>('button[aria-label="Remove stage.harbor"]')!.click();
      await settle();
      findButtonByText(host, /^Save$/u).click();
      await settle();
      const release = [{ label: "stage", claimant: null }];
      expect(previews[0]?.changes).toEqual({ premiums: [{ label: "stage", price: null }], reservations: release });
      state.resume = async () => jsonResponse(makeReady({ effects, completed: 1, call: makeCall({ data: "0x22222222" }) }));
      findButtonByText(document.body, /^Confirm$/u).click();
      await settle();
      state.policy = makePolicy(newer);
      state.overrides = makeOverrides({ ...newer, overrides: [{
        ...held, isBlocked: false, hasPremiumPrice: false, primaryPrice: null, annualRenewalPrice: null,
      }] });
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan, call: makeCall({ data: "0x22222222" }) }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(previews[1]).toEqual({ review: { ...makeStoredAttempt().request.review, ...newer }, changes: { reservations: release } });
      expect(wallet.sendSpy).toHaveBeenCalledTimes(3);
      expect(readSave(writeStorage).active?.baseline?.reservations).toEqual([
        { label: "stage", isBlocked: false, hasPremiumPrice: false, reservedFor: OPERATOR_ADDR },
      ]);
      disposers.pop()!();
      const next = { safeBlockNumber: "102", safeBlockHash: TX_HASH_2 };
      state.policy = makePolicy(next);
      state.overrides = makeOverrides({ ...next, overrides: state.overrides.overrides });
      const restored = await mount(wallet);
      findButtonByText(restored, /Saving…/u).click();
      await settle();
      expect(findButtonByText(document.body, /^Save again$/u).disabled).toBe(false);
      expect(wallet.sendSpy).toHaveBeenCalledTimes(3);
    });

    test.each([500, 600])("a restored confirmation advances a later royalty edit only on its own result (%i)", async (landed) => {
      const { state, writeStorage, mount, previews } = editor();
      let finish!: (response: Response) => void;
      state.resume = () => new Promise((resolve) => { finish = resolve; });
      await saveRoyalty(await mount(makeWallet(), "prices"));
      disposers.pop()!();
      const wallet = makeWallet({ sendCall: unresolved });
      const host = await mount(wallet, "prices");
      await saveRoyalty(host, "7");
      expect(previews).toHaveLength(1);
      state.policy = makePolicy({ ...newer, royaltyBps: landed });
      finish(jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] }));
      await settle(60);
      expect(writeStorage.getItem(key)).toBeNull();
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Royalty, percent"]')?.value).toBe("7");
      findButtonByText(host, /^Save$/u).click();
      await settle();
      if (landed === 500) {
        expect(previews[1]).toEqual({ review: { ...makeStoredAttempt().request.review, ...newer }, changes: { royaltyBps: 700 } });
        expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(host.textContent).toContain("Something changed");
        expect(previews).toHaveLength(1);
        expect(wallet.sendSpy).not.toHaveBeenCalled();
      }
    });

    test("a restored price increase cannot be undone by editing a different tier", async () => {
      const { state, mount, previews } = editor();
      let finish!: (response: Response) => void;
      state.resume = () => new Promise((resolve) => { finish = resolve; });
      const edit = async (host: HTMLElement, length: number, value: string) => {
        findButtonByText(host, new RegExp(length + " characters", "u")).click();
        await settle();
        setInputValue(document.body.querySelector<HTMLInputElement>('input[aria-label="First year, USDm"]')!, value);
        await settle();
        findButtonByText(document.body, /^Done$/u).click();
        await settle();
      };
      const first = await mount(makeWallet(), "prices");
      await edit(first, 2, "125");
      findButtonByText(first, /^Save$/u).click();
      await settle();
      expect(previews[0]?.changes.tiers?.[1]?.primary).toBe(E18("125"));
      disposers.pop()!();
      const wallet = makeWallet({ sendCall: unresolved });
      const host = await mount(wallet, "prices");
      await edit(host, 3, "60");
      state.policy = makePolicy({ ...newer, lengthPrices: makeDefaultLengthPrices().map((p) =>
        p.length === 2 ? { ...p, primaryPrice: E18("125") } : p) });
      finish(jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] }));
      await settle(60);
      findButtonByText(host, /^Save$/u).click();
      await settle();
      expect(previews.map((p) => p.changes.tiers?.[1]?.primary)).toEqual([E18("125")]);
      expect(host.textContent).toContain("Something changed");
      expect(findButtonByText(host, /3 characters/u).textContent).toContain("60");
      expect(wallet.sendSpy).not.toHaveBeenCalled();
    });

    test.each([
      "reload", "decline", "closed decline", "closed hash", "closed uncertain", "closed receipt", "other tab",
    ])("a refused replacement preview preserves the original wallet until its answer (%s)", async (answer) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, previews } = editor();
      let first!: (value: OperatorWalletSendResult) => void;
      const wallet = makeWallet({ sendCall: () => new Promise((resolve) => { first = resolve; }) });
      await saveRoyalty(await mount(wallet, "prices"));
      const original = readSave(writeStorage).active;
      expect(original).toMatchObject({ state: "pending_send", planId: PLAN_ID, baseline: { royaltyBps: 250 } });
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse({ status: "conflict", error: "authority_lapsed" }, 409);
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(document.body.textContent).toContain("Something changed");
      expect(previews).toHaveLength(2);
      if (answer === "reload") {
        disposers.pop()!();
        expect((await mount(wallet)).textContent).toContain("Saving…");
      } else if (answer !== "decline") {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await settle();
        expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).toBeNull();
      }
      expect(readSave(writeStorage).active).toEqual(original);
      if (answer.endsWith("decline")) {
        first({ status: "rejected" });
        await settle();
        expect(writeStorage.getItem(key)).toBeNull();
        disposers.pop()!();
        state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
        await saveRoyalty(await mount(wallet, "prices"), "7");
        expect(previews[2]?.changes).toEqual({ royaltyBps: 700 });
        expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
        return;
      }
      if (answer === "closed uncertain") {
        first({ status: "ambiguous", reason: "unknown" });
        await settle();
        expect(readSave(writeStorage).active).toEqual(original);
        expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
        return;
      }
      const other = { ...original, attemptId: "other", planId: thirdPlan, state: "delivering", transactionHash: TX_HASH_2 };
      const delivery = { attemptId: other.attemptId, planId: thirdPlan, tld: "harbor", stepIndex: 0, transactionHash: TX_HASH_2 };
      if (answer === "other tab") writeStorage.setItem(key, JSON.stringify({ active: other, unacked: [delivery] }));
      const resumes: OperatorWriteResumeRequest[] = [];
      state.resume = async (body) => {
        resumes.push(body);
        if (answer === "closed receipt" && body.transactionHash) {
          return jsonResponse({ status: "waiting", reason: "receipt_unconfirmed", planId: PLAN_ID });
        }
        return jsonResponse({ status: "complete", planId: PLAN_ID, completed: 1, effects: [], confirmed: [] });
      };
      first({ status: "sent", transactionHash: TX_HASH_1 });
      await settle(60);
      expect(resumes).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
      if (answer === "closed receipt") {
        expect(readSave(writeStorage).active).toMatchObject({ state: "confirming", transactionHash: TX_HASH_1 });
        await vi.advanceTimersByTimeAsync(100);
        await settle();
        expect(resumes).toEqual([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }, { planId: PLAN_ID }]);
      }
      if (answer === "other tab") {
        expect(readSave(writeStorage).active).toEqual(other);
        expect(readSave(writeStorage).unacked).toEqual([delivery]);
      } else {
        expect(writeStorage.getItem(key)).toBeNull();
      }
      expect(document.body.querySelector('[role="dialog"]:not([data-closed])')).toBeNull();
      expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
    });

    test.each([
      ["preview", "decline"], ["account", "decline"],
      ["preview", "missing"], ["account", "missing"],
      ["preview", "hash"], ["account", "hash"],
      ["preview", "dismiss"], ["account", "dismiss"],
      ["account", "changed receipt"],
    ])("Save again at the adapter boundary during %s with %s", async (stage, result) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, writeLock, previews } = editor();
      let resolveFirst!: (hash: string) => void;
      let rejectFirst!: (reason: unknown) => void;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const transactions: unknown[] = [];
      let accounts = 0;
      const wallet = createEip1193OperatorWallet({
        request: async ({ method, params }) => {
          if (method === "eth_accounts") {
            if (++accounts === 4 && stage === "account") await held;
            return [OPERATOR_ADDR];
          }
          if (method === "eth_chainId") return "0x18c7";
          if (method === "eth_sendTransaction") {
            transactions.push(params?.[0]);
            if (transactions.length === 1) {
              return new Promise<string>((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
            }
            return TX_HASH_2;
          }
          throw new Error(method);
        },
      });
      const resumes: OperatorWriteResumeRequest[] = [];
      state.resume = async (body) => {
        resumes.push(body);
        return jsonResponse({ status: "waiting", planId: body.planId, reason: "receipt_unconfirmed" });
      };
      await saveRoyalty(await mount({ wallet }, "prices"));
      state.policy = makePolicy(newer);
      state.preview = async () => {
        if (stage === "preview") await held;
        return jsonResponse(makeReady({ planId: thirdPlan, call: makeCall({ data: "0x22222222" }) }));
      };
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle(60);
      expect(previews.map((body) => body.review.safeBlockNumber)).toEqual(["100", "101"]);
      expect(accounts).toBe(stage === "preview" ? 2 : 4);
      expect(transactions).toHaveLength(1);
      expect(await writeLock.isHeld(key)).toBe(true);
      expect(readSave(writeStorage).active?.planId).toBe(stage === "preview" ? PLAN_ID : thirdPlan);
      if (result === "missing") {
        if (stage === "preview") writeStorage.removeItem(key);
        else {
          const record = JSON.parse(writeStorage.getItem(key)!);
          delete record.active.fallback;
          writeStorage.setItem(key, JSON.stringify(record));
        }
      }
      if (result === "dismiss") {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await settle();
        expect(await writeLock.isHeld(key)).toBe(false);
      }
      if (result === "hash") resolveFirst(TX_HASH_1);
      else rejectFirst({ code: 4001 });
      await settle(60);
      if (result === "changed receipt") {
        const record = JSON.parse(writeStorage.getItem(key)!);
        record.active.state = "confirming";
        record.active.transactionHash = TX_HASH_1;
        writeStorage.setItem(key, JSON.stringify(record));
      }
      release();
      await settle(80);
      if (result === "decline") {
        expect(transactions).toEqual([
          expect.objectContaining({ data: "0x12345678" }), expect.objectContaining({ data: "0x22222222" }),
        ]);
        expect(resumes).toEqual([{ planId: thirdPlan, transactionHash: TX_HASH_2 }]);
        expect(readSave(writeStorage).active).toMatchObject({ planId: thirdPlan, state: "confirming", transactionHash: TX_HASH_2 });
        expect(await writeLock.isHeld(key)).toBe(true);
      } else {
        expect(transactions).toHaveLength(1);
        if (result === "missing") expect(document.body.textContent).toMatch(/Couldn.t save|Something changed/u);
        if (result === "hash" || result === "changed receipt") {
          expect(readSave(writeStorage).active?.transactionHash).toBe(TX_HASH_1);
        }
      }
    });

    test.each(["declined", "fallback", "missing", "missing fallback"])(
      "a stale replacement preview respects the original wallet outcome (%s)", async (outcome) => {
        vi.useFakeTimers();
        const { state, mount, writeStorage, writeLock, previews } = editor();
        let rejectOriginal!: (reason: unknown) => void;
        let answerPreview!: (response: Response) => void;
        const transactions: unknown[] = [];
        const wallet = createEip1193OperatorWallet({
          request: async ({ method, params }) => {
            if (method === "eth_accounts") return [OPERATOR_ADDR];
            if (method === "eth_chainId") return "0x18c7";
            if (method === "eth_sendTransaction") {
              transactions.push(params?.[0]);
              if (transactions.length === 1) return new Promise<string>((_, reject) => { rejectOriginal = reject; });
              return TX_HASH_2;
            }
            throw new Error(method);
          },
        });
        const again = () => findButtonByText(document.body, /^Save again$/u);
        const fallback = outcome.endsWith("fallback");
        if (fallback) {
          const original = makeStoredAttempt();
          writeStorage.setItem(key, JSON.stringify({
            ...original, planId: TX_HASH_1,
            request: { ...original.request, review: { ...original.request.review, safeBlockNumber: "99" } },
          }));
          const host = await mount({ wallet });
          findButtonByText(host, /Saving…/u).click();
          await settle();
          again().click();
          await settle(60);
        } else {
          await saveRoyalty(await mount({ wallet }, "prices"));
        }
        state.policy = makePolicy(newer);
        state.preview = () => new Promise((resolve) => { answerPreview = resolve; });
        await vi.advanceTimersByTimeAsync(120_000);
        await settle();
        again().click();
        await settle(60);
        expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["100", "101"]);
        expect(transactions).toHaveLength(1);
        if (outcome === "missing") writeStorage.removeItem(key);
        rejectOriginal({ code: 4001 });
        await settle(60);
        if (fallback) expect(readSave(writeStorage).active?.planId).toBe(TX_HASH_1);
        else expect(writeStorage.getItem(key)).toBeNull();
        const latest = { safeBlockNumber: "102", safeBlockHash: TX_HASH_2 };
        state.policy = makePolicy(latest);
        state.preview = () => jsonResponse(makeReady({ planId: thirdPlan, call: makeCall({ data: "0x22222222" }) }));
        state.resume = async (body) => jsonResponse({ status: "waiting", planId: body.planId, reason: "receipt_unconfirmed" });
        answerPreview(jsonResponse({ status: "conflict", error: "snapshot_changed" }, 409));
        await settle(80);
        expect(await writeLock.isHeld(key)).toBe(true);
        expect(previews).toHaveLength(2);
        expect(transactions).toHaveLength(1);
        expect(again().disabled).toBe(false);
        if (outcome === "missing fallback") writeStorage.removeItem(key);
        again().click();
        await settle(80);
        if (outcome.startsWith("missing")) {
          expect(document.body.textContent).toContain("Something changed");
          expect(previews).toHaveLength(2);
          expect(transactions).toHaveLength(1);
          return;
        }
        expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["100", "101", "102"]);
        expect(previews[2]).toEqual({ review: { ...makeStoredAttempt().request.review, ...latest }, changes: { royaltyBps: 500 } });
        expect(transactions).toEqual([
          expect.objectContaining({ data: "0x12345678" }), expect.objectContaining({ data: "0x22222222" }),
        ]);
        expect(readSave(writeStorage).active).toMatchObject({ planId: thirdPlan, state: "confirming", transactionHash: TX_HASH_2 });
        expect(await writeLock.isHeld(key)).toBe(true);
      },
    );

    test.each([
      ["preview", "oldest"], ["preview", "newest"], ["account", "oldest"], ["account", "newest"],
      ["stale", "oldest"], ["stale", "newest"], ["reopen", "only"], ["another tab", "only"],
    ])("Save again compares declined prompts during %s, %s first", async (stage, order) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, writeLock, previews } = editor();
      const declines: Array<(reason: unknown) => void> = [];
      const calls: unknown[] = [];
      const count = order === "only" ? 1 : 2;
      let accounts = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const wallet = createEip1193OperatorWallet({
        request: async ({ method, params }) => {
          if (method === "eth_accounts") {
            if (++accounts === 6 && stage === "account") await held;
            return [OPERATOR_ADDR];
          }
          if (method === "eth_chainId") return "0x18c7";
          if (method === "eth_sendTransaction") {
            calls.push(params?.[0]);
            if (calls.length <= count) return new Promise<string>((_, reject) => { declines.push(reject); });
            return TX_HASH_2;
          }
          throw new Error(method);
        },
      });
      const again = () => findButtonByText(document.body, /^Save again$/u);
      await saveRoyalty(await mount({ wallet }, "prices"));
      state.policy = makePolicy(newer);
      if (count === 1) {
        disposers.pop()!();
        const storage = stage === "another tab" ? { ...writeStorage } : writeStorage;
        const host = await mount({ wallet }, "tld", storage);
        findButtonByText(host, /Saving…/u).click();
      } else {
        state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_1 }));
        await vi.advanceTimersByTimeAsync(120_000);
        await settle();
        again().click();
        await settle(60);
        state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2 });
        await vi.advanceTimersByTimeAsync(120_000);
      }
      await settle(60);
      expect(declines).toHaveLength(count);
      const ready = () => jsonResponse(makeReady({ planId: thirdPlan, call: makeCall({ data: "0x33333333" }) }));
      state.preview = async () => {
        if (stage !== "account") await held;
        return stage === "stale" ? jsonResponse({ status: "conflict", error: "snapshot_changed" }, 409) : ready();
      };
      state.resume = async (body) => jsonResponse({ status: "waiting", planId: body.planId, reason: "receipt_unconfirmed" });
      again().click();
      await settle(60);
      expect(previews).toHaveLength(count + 1);
      expect(accounts).toBe(stage === "account" ? 6 : count * 2);
      if (order === "newest") declines.reverse();
      for (const decline of declines) {
        decline({ code: 4001 });
        await settle();
      }
      expect(calls).toHaveLength(count);
      expect(await writeLock.isHeld(key)).toBe(true);
      if (stage === "stale") {
        state.policy = makePolicy({ safeBlockNumber: "103", safeBlockHash: thirdPlan });
        state.preview = ready;
      }
      release();
      await settle(80);
      if (stage === "another tab") {
        expect(calls).toHaveLength(1);
        expect(document.body.textContent).toMatch(/Couldn.t save|Something changed/u);
        expect(await writeLock.isHeld(key)).toBe(false);
        return;
      }
      if (stage === "stale") {
        expect(calls).toHaveLength(count);
        expect(again().disabled).toBe(false);
        again().click();
        await settle(80);
        expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["100", "101", "102", "103"]);
      }
      expect(calls).toHaveLength(count + 1);
      expect(calls.at(-1)).toMatchObject({ data: "0x33333333" });
      expect(readSave(writeStorage).active).toMatchObject({ state: "confirming", planId: thirdPlan, transactionHash: TX_HASH_2 });
      expect(await writeLock.isHeld(key)).toBe(true);
    });

    test.each(["decline", "missing", "missing with receipt", "detached receipt", "shorter chain"])(
      "reopening keeps the chain seen before the first policy read (%s)", async (outcome) => {
        vi.useFakeTimers();
        const { state, mount, writeStorage, writeLock, previews } = editor();
        const prompts: { resolve: (hash: string) => void; reject: (reason: unknown) => void }[] = [];
        const wallet = createEip1193OperatorWallet({
          request: async ({ method }) => {
            if (method === "eth_accounts") return [OPERATOR_ADDR];
            if (method === "eth_chainId") return "0x18c7";
            if (method === "eth_sendTransaction") {
              return new Promise<string>((resolve, reject) => { prompts.push({ resolve, reject }); });
            }
            throw new Error(method);
          },
        });
        const again = () => findButtonByText(document.body, /^Save again$/u);
        const removeFallback = () => {
          const record = JSON.parse(writeStorage.getItem(key)!);
          expect(record.active.fallback.planId).toBe(PLAN_ID);
          delete record.active.fallback;
          writeStorage.setItem(key, JSON.stringify(record));
        };
        await saveRoyalty(await mount({ wallet }, "prices"));
        state.policy = makePolicy(newer);
        if (outcome !== "decline") {
          state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_1 }));
          await vi.advanceTimersByTimeAsync(120_000);
          await settle();
          again().click();
          await settle(60);
          expect(prompts).toHaveLength(2);
          state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2 });
        }
        disposers.pop()!();
        await settle();
        // Isolate the receipt guard by adopting an already shortened chain.
        if (outcome === "detached receipt") removeFallback();
        const host = await mount({ wallet });
        let release!: (response: Response) => void;
        state.readPolicy = () => new Promise((resolve) => { release = resolve; });
        state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
        state.resume = async ({ planId }) => jsonResponse({ status: "waiting", planId, reason: "receipt_unconfirmed" });
        findButtonByText(host, /Saving…/u).click();
        await settle();
        expect(release).toBeTypeOf("function");
        if (outcome === "decline") {
          prompts[0]!.reject({ code: 4001 });
          await settle(60);
          expect(writeStorage.getItem(key)).toBeNull();
        } else if (outcome !== "detached receipt") removeFallback();
        state.readPolicy = undefined;
        release(jsonResponse(state.policy));
        await settle(60);
        expect(again().disabled).toBe(false);
        if (outcome.endsWith("receipt")) {
          prompts[0]!.resolve(TX_HASH_1);
          await settle(60);
          expect(readSave(writeStorage).receipts).toMatchObject([{ planId: PLAN_ID, transactionHash: TX_HASH_1 }]);
        }
        if (outcome !== "decline" && outcome !== "shorter chain") {
          prompts[1]!.reject({ code: 4001 });
          await settle(60);
          expect(readSave(writeStorage).active).toBeNull();
        }
        again().click();
        await settle(80);
        expect(prompts).toHaveLength(2);
        expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["100", "101"]);
        if (outcome === "decline") {
          expect(readSave(writeStorage).active?.planId).toBe(thirdPlan);
          expect(await writeLock.isHeld(key)).toBe(true);
        } else {
          expect(document.body.textContent).toContain("Something changed");
          expect(await writeLock.isHeld(key)).toBe(false);
          if (outcome.endsWith("receipt")) expect(readSave(writeStorage).receipts).toHaveLength(1);
        }
      },
    );

    test.each(["exact", "changed hash"])(
      "Check again resolves only the fallback seen before the first policy read (%s)", async (outcome) => {
        const { state, mount, writeStorage, previews } = editor();
        const wallet = makeWallet({ sendCall: unresolved });
        const prior = { ...makeStoredAttempt(), state: "confirming", transactionHash: TX_HASH_1 };
        const active = { ...makeStoredAttempt(), attemptId: "replacement", planId: TX_HASH_2,
          state: "pending_send", fallback: prior };
        writeStorage.setItem(key, JSON.stringify({ active, unacked: [], receipts: [] }));
        state.policy = makePolicy(newer);
        state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
        state.resume = async ({ planId }) => planId === PLAN_ID ? conflict(planId)
          : jsonResponse({ status: "waiting", planId, reason: "missing_transaction_hash" });
        const host = await mount(wallet);
        findButtonByText(host, /Saving…/u).click();
        await settle();
        const again = () => findButtonByText(document.body, /^Save again$/u);
        expect(again().disabled).toBe(true);
        if (outcome === "changed hash") {
          const record = JSON.parse(writeStorage.getItem(key)!);
          record.active.fallback.transactionHash = TX_HASH_2;
          writeStorage.setItem(key, JSON.stringify(record));
        }
        findButtonByText(document.body, /^Check again$/u).click();
        await settle(60);
        expect(readSave(writeStorage).active).toMatchObject({ planId: TX_HASH_2, fallback: { state: "conflict" } });
        expect(wallet.sendSpy).not.toHaveBeenCalled();
        expect(again().disabled).toBe(false);
        again().click();
        await settle(60);
        if (outcome === "exact") {
          expect(previews.map((p) => p.review.safeBlockNumber)).toEqual(["101"]);
          expect(wallet.sendSpy).toHaveBeenCalledTimes(1);
        } else {
          expect(previews).toEqual([]);
          expect(wallet.sendSpy).not.toHaveBeenCalled();
          expect(document.body.textContent).toContain("Something changed");
        }
      },
    );

    test.each(["policy", "acknowledged", "preview", "switch", "reservation", "account"])(
      "a detached hash blocks another send through delivery and settlement (%s)", async (stage) => {
        vi.useFakeTimers();
        const { state, mount, writeStorage, previews } = editor();
        const prompts: Array<(hash: string) => void> = [];
        let accounts = 0;
        let switches = 0;
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const wallet = createEip1193OperatorWallet({
          request: async ({ method }) => {
            if (method === "eth_accounts") {
              if (++accounts === 6 && stage === "account") await held;
              return [OPERATOR_ADDR];
            }
            if (method === "wallet_switchEthereumChain") { switches++; return null; }
            if (method === "eth_chainId") {
              if (accounts === 5 && (stage === "switch" || stage === "reservation")) {
                await held;
                if (stage === "switch") return "0x1";
              }
              return "0x18c7";
            }
            if (method === "eth_sendTransaction") return new Promise<string>((resolve) => { prompts.push(resolve); });
            throw new Error(method);
          },
        });
        const again = () => findButtonByText(document.body, /^Save again$/u);
        let acknowledge!: () => void;
        let settled = false;
        const reads: OperatorWriteResumeRequest[] = [];
        state.resume = async (body) => {
          reads.push(body);
          if (body.planId !== PLAN_ID || settled) return conflict(body.planId);
          if (body.transactionHash) await new Promise<void>((resolve) => { acknowledge = resolve; });
          return jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" });
        };
        await saveRoyalty(await mount({ wallet }, "prices"));
        state.policy = makePolicy(newer);
        state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
        await vi.advanceTimersByTimeAsync(120_000);
        await settle();
        again().click();
        await settle(60);
        prompts[1]!(TX_HASH_2);
        await settle(60);
        expect(readSave(writeStorage).active).toMatchObject({ state: "conflict", planId: TX_HASH_2 });
        disposers.pop()!();
        await settle();
        state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2 });
        const host = await mount({ wallet });
        const duringRead = stage === "policy" || stage === "acknowledged";
        if (duringRead) state.readPolicy = async () => { await held; return jsonResponse(state.policy); };
        state.preview = async () => {
          if (stage === "preview") await held;
          return jsonResponse(makeReady({ planId: thirdPlan }));
        };
        findButtonByText(host, /Saving…/u).click();
        await settle(60);
        if (!duringRead) {
          again().click();
          await settle(60);
          expect(previews).toHaveLength(3);
          expect(accounts).toBe(stage === "account" ? 6 : stage === "preview" ? 4 : 5);
        }
        prompts[0]!(TX_HASH_1);
        await settle(60);
        expect(readSave(writeStorage)).toMatchObject({ unacked: [{ planId: PLAN_ID, transactionHash: TX_HASH_1 }], receipts: [] });
        if (stage === "acknowledged") {
          acknowledge();
          await settle(60);
        }
        release();
        await settle(80);
        if (duringRead) again().click();
        await settle(60);
        expect(prompts).toHaveLength(2);
        expect(switches).toBe(0);
        expect(previews).toHaveLength(duringRead ? 2 : 3);
        if (!duringRead) expect(document.body.textContent).toContain("An earlier transaction is still pending");
        expect(again().disabled).toBe(true);
        if (stage !== "acknowledged") acknowledge();
        await settle(60);
        await vi.advanceTimersByTimeAsync(500);
        await settle(60);
        expect(readSave(writeStorage)).toMatchObject({ unacked: [], receipts: [{ planId: PLAN_ID, transactionHash: TX_HASH_1 }] });
        expect(again().disabled).toBe(true);
        expect(reads).toContainEqual({ planId: PLAN_ID });
        settled = true;
        await vi.advanceTimersByTimeAsync(3000);
        await settle(60);
        expect(reads.filter((body) => body.transactionHash === TX_HASH_1)).toHaveLength(1);
        expect(readSave(writeStorage)).toMatchObject({ active: { state: "conflict", planId: TX_HASH_2 }, receipts: [] });
        expect(prompts).toHaveLength(2);
        expect(again().disabled).toBe(false);
        again().click();
        await settle(60);
        expect(prompts).toHaveLength(3);
        expect(previews.at(-1)?.review.safeBlockNumber).toBe("102");
        expect(readSave(writeStorage).active?.planId).toBe(thirdPlan);
      },
    );

    test.each(["open", "reload"])("late fallback conflict after Check again permits a reviewed retry (%s)", async (mode) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, previews } = editor();
      const prompts: Array<(result: OperatorWalletSendResult) => void> = [];
      const wallet = makeWallet({ sendCall: () => new Promise((resolve) => { prompts.push(resolve); }) });
      state.resume = async ({ planId, transactionHash }) => planId !== PLAN_ID
        ? jsonResponse({ status: "waiting", planId, reason: "missing_transaction_hash" })
        : transactionHash ? jsonResponse({ status: "waiting", planId, reason: "receipt_unconfirmed" }) : conflict(planId);
      await saveRoyalty(await mount(wallet, "prices"));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: TX_HASH_2 }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      const again = () => findButtonByText(document.body, /^Save again$/u);
      again().click();
      await settle(60);
      prompts[0]!({ status: "sent", transactionHash: TX_HASH_1 });
      await settle(60);
      expect(readSave(writeStorage).active).toMatchObject({ planId: TX_HASH_2, fallback: { state: "confirming" } });
      state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2 });
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      if (mode === "reload") {
        disposers.pop()!();
        await settle();
        findButtonByText(await mount(wallet), /Saving…/u).click();
      } else await vi.advanceTimersByTimeAsync(120_000);
      await settle(60);
      expect(again().disabled).toBe(true);
      findButtonByText(document.body, /^Check again$/u).click();
      await settle(60);
      expect(readSave(writeStorage).active).toMatchObject({ planId: TX_HASH_2, fallback: { state: "conflict" } });
      expect(again().disabled).toBe(false);
      expect(prompts).toHaveLength(2);
      again().click();
      await settle(60);
      expect(previews.map((body) => body.review.safeBlockNumber)).toEqual(["100", "101", "102"]);
      expect(prompts).toHaveLength(3);
    });

    test.each([
      ["price", "undelivered"], ["price", "receipt"], ["repeat", "undelivered"], ["repeat", "receipt"],
      ["next", "undelivered"], ["next", "receipt"], ["next reload", "undelivered"], ["next reload", "receipt"],
      ["next overlap", "receipt"], ["next unknown", "undelivered"],
      ["new royalty", "receipt"], ["new royalty", "undelivered"],
      ["changed epoch", "receipt"], ["unknown prior", "undelivered"], ["same data", "receipt"],
    ])("detached settings evidence permits only independent calls (%s, %s)", async (action, evidence) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, previews } = editor();
      const next = action.startsWith("next");
      const prices = makeCall({ method: "setLengthPrices", data: "0x11111111" });
      const royalty = makeCall({ method: "setRoyaltyBps", data: "0x22222222" });
      const changedRoyalty = makeCall({ method: "setRoyaltyBps", data: "0x2222222200000007" });
      const effects = next ? [{ method: prices.method }, { method: royalty.method }] : [{ method: royalty.method }];
      const prompts: Array<(hash: string) => void> = [];
      const calls: unknown[] = [];
      const wallet = createEip1193OperatorWallet({
        request: async ({ method, params }) => {
          if (method === "eth_accounts") return [OPERATOR_ADDR];
          if (method === "eth_chainId") return "0x18c7";
          if (method === "eth_sendTransaction") {
            calls.push(params?.[0]);
            return new Promise<string>((resolve) => { prompts.push(resolve); });
          }
          throw new Error(method);
        },
      });
      const editPrice = async (host: HTMLElement) => {
        findButtonByText(host, /2 characters/u).click();
        await settle();
        setInputValue(document.body.querySelector<HTMLInputElement>('input[aria-label="First year, USDm"]')!, "125");
        await settle();
        findButtonByText(document.body, /^Done$/u).click();
        await settle();
      };
      const reads: OperatorWriteResumeRequest[] = [];
      state.preview = () => jsonResponse(makeReady({
        planId: previews.length === 1 ? PLAN_ID : TX_HASH_2, effects, call: next ? prices : royalty,
      }));
      state.resume = async (body) => {
        reads.push(body);
        if (body.planId === PLAN_ID) return evidence === "receipt"
          ? jsonResponse({ status: "waiting", planId: PLAN_ID, reason: "receipt_unconfirmed" })
          : jsonResponse({ error: "plan_not_found" }, 404);
        const confirmed = [{ hashTx: TX_HASH_2 }];
        if (!next) return jsonResponse({ status: "complete", planId: TX_HASH_2, completed: 1, effects, confirmed });
        const call = body.transactionHash ? royalty : action === "next overlap" ? prices :
          action === "next unknown" ? { ...royalty, data: "0x" } : royalty;
        return jsonResponse(makeReady({ planId: TX_HASH_2, effects, completed: 1, confirmed, call }));
      };
      const host = await mount({ wallet }, "prices");
      if (next) await editPrice(host);
      await saveRoyalty(host);
      state.policy = makePolicy(newer);
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle(60);
      expect(prompts).toHaveLength(2);
      prompts[1]!(TX_HASH_2);
      await settle(60);
      state.policy = makePolicy({ safeBlockNumber: "102", safeBlockHash: TX_HASH_2,
        ...(action === "changed epoch" ? { enrollmentEpoch: 2 } : {}),
        ...(next ? { lengthPrices: makeDefaultLengthPrices().map((p) =>
          p.length === 2 ? { ...p, primaryPrice: E18("125") } : p) } : { royaltyBps: action === "repeat" ? 250 : 500 }),
      });
      if (!next) {
        expect(document.body.textContent).toContain("Saved");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await settle();
      } else expect(readSave(writeStorage).active).toMatchObject({ state: "next_part", stepIndex: 1 });
      prompts[0]!(TX_HASH_1);
      await settle(60);
      const pending = () => {
        const saved = readSave(writeStorage);
        expect(evidence === "receipt" ? saved.receipts : saved.unacked).toMatchObject([
          { planId: PLAN_ID, transactionHash: TX_HASH_1 },
        ]);
      };
      pending();
      if (!next || action === "next reload") {
        disposers.pop()!();
        await settle();
        if (action === "unknown prior") {
          const legacy = JSON.parse(writeStorage.getItem(key)!);
          delete legacy.unacked[0].call;
          writeStorage.setItem(key, JSON.stringify(legacy));
        }
        const restored = await mount({ wallet }, next ? "tld" : "prices");
        if (next) findButtonByText(restored, /Confirm the next part/u).click();
        else {
          const call = action === "new royalty" ? changedRoyalty : action === "repeat" ? royalty :
            action === "same data" ? { ...prices, data: royalty.data } : prices;
          state.preview = () => jsonResponse(makeReady({ planId: thirdPlan, call, effects: [{ method: call.method }] }));
          if (action !== "repeat" && action !== "new royalty") {
            await editPrice(restored);
            findButtonByText(restored, /^Save$/u).click();
          } else await saveRoyalty(restored, action === "repeat" ? "5" : "7");
        }
        await settle(60);
      }
      if (next) {
        expect(prompts).toHaveLength(2);
        findButtonByText(document.body, /^Confirm$/u).click();
        await settle(60);
        expect(reads).toContainEqual({ planId: TX_HASH_2 });
      }
      pending();
      if (!["price", "new royalty", "next", "next reload"].includes(action)) {
        expect(prompts).toHaveLength(2);
        expect(document.body.textContent).toContain("Something changed");
      } else {
        expect(prompts).toHaveLength(3);
        expect(calls[2]).toMatchObject({ data: next ? royalty.data : action === "new royalty" ? changedRoyalty.data : prices.data });
        if (action === "price") expect(previews[2]?.changes.royaltyBps).toBeUndefined();
        if (action === "new royalty") expect(previews[2]?.changes).toEqual({ royaltyBps: 700 });
      }
    });

    test.each(["earlier", "current"])("two definitive wallet declines leave no pending save, %s first", async (order) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, previews } = editor();
      const prompts: Array<(value: OperatorWalletSendResult) => void> = [];
      const wallet = makeWallet({ sendCall: () => new Promise((resolve) => { prompts.push(resolve); }) });
      await saveRoyalty(await mount(wallet, "prices"));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      expect(prompts).toHaveLength(2);
      const first = order === "earlier" ? 0 : 1;
      prompts[first]!({ status: "rejected" });
      await settle();
      expect(readSave(writeStorage).active).toMatchObject({
        state: "pending_send", planId: first === 0 ? thirdPlan : PLAN_ID,
      });
      if (first === 0) expect(document.body.textContent).toContain("Confirm in your wallet");
      prompts[1 - first]!({ status: "rejected" });
      await settle();
      expect(writeStorage.getItem(key)).toBeNull();
      expect(document.body.textContent).not.toContain("Not confirmed yet");
      expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
      disposers.pop()!();
      const host = await mount(wallet, "prices");
      expect(host.textContent).not.toContain("Saving…");
      await saveRoyalty(host, "7");
      expect(previews.map((p) => p.changes.royaltyBps)).toEqual([500, 500, 700]);
      expect(wallet.sendSpy).toHaveBeenCalledTimes(3);
    });

    test.each([
      ["earlier", "earlier"], ["earlier", "current"], ["current", "earlier"], ["current", "current"],
    ])("two submitted wallets across reload, %s hash first and %s settles first", async (arrival, order) => {
      vi.useFakeTimers();
      const { state, mount, writeStorage, previews } = editor();
      const prompts: Array<(value: OperatorWalletSendResult) => void> = [];
      const wallet = makeWallet({ sendCall: () => new Promise((resolve) => { prompts.push(resolve); }) });
      const settled = new Set<string>();
      const reads: OperatorWriteResumeRequest[] = [];
      state.resume = async (body) => {
        reads.push(body);
        if (!settled.has(body.planId)) {
          return jsonResponse({ status: "waiting", planId: body.planId, reason: "receipt_unconfirmed" });
        }
        return body.planId === PLAN_ID ? conflict(PLAN_ID)
          : jsonResponse({ status: "complete", planId: thirdPlan, completed: 1, effects: [], confirmed: [] });
      };
      await saveRoyalty(await mount(wallet, "prices"));
      state.policy = makePolicy(newer);
      state.preview = () => jsonResponse(makeReady({ planId: thirdPlan }));
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      findButtonByText(document.body, /^Save again$/u).click();
      await settle();
      for (const index of arrival === "earlier" ? [0, 1] : [1, 0]) {
        prompts[index]!({ status: "sent", transactionHash: index === 0 ? TX_HASH_1 : TX_HASH_2 });
        await settle();
      }
      expect(readSave(writeStorage).active).toMatchObject({ state: "confirming", planId: thirdPlan, transactionHash: TX_HASH_2 });
      expect(readSave(writeStorage).unacked).toEqual([]);
      expect(readSave(writeStorage).receipts).toEqual([
        expect.objectContaining({ planId: PLAN_ID, transactionHash: TX_HASH_1, stepIndex: 0 }),
      ]);
      await vi.advanceTimersByTimeAsync(100);
      await settle();
      expect(reads.filter((body) => body.planId === PLAN_ID)).toEqual([
        { planId: PLAN_ID, transactionHash: TX_HASH_1 }, { planId: PLAN_ID },
      ]);
      disposers.pop()!();
      reads.length = 0;
      settled.add(order === "earlier" ? PLAN_ID : thirdPlan);
      const host = await mount(wallet);
      await settle(60);
      expect(reads).toContainEqual({ planId: PLAN_ID });
      expect(reads.some((body) => body.planId === thirdPlan)).toBe(true);
      if (order === "earlier") {
        expect(readSave(writeStorage).active).toMatchObject({ state: "confirming", planId: thirdPlan, transactionHash: TX_HASH_2 });
        expect(host.textContent).toContain("Saving…");
      } else {
        expect(readSave(writeStorage).active).toBeNull();
        expect(writeStorage.getItem(key)).toContain(TX_HASH_1);
        expect(host.textContent).not.toContain("Saving…");
      }
      disposers.pop()!();
      reads.length = 0;
      const last = order === "earlier" ? thirdPlan : PLAN_ID;
      settled.add(last);
      const restored = await mount(wallet);
      await settle(60);
      expect(reads.map((body) => body.planId)).toEqual([last]);
      expect(writeStorage.getItem(key)).toBeNull();
      expect(restored.textContent).not.toContain("Saving…");
      expect(wallet.sendSpy).toHaveBeenCalledTimes(2);
      expect(previews).toHaveLength(2);
    });
  });
});
