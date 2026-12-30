// Behavioral unit + mounted Solid component tests for Track Q2b:
// Read-Only Prices, Premium Names, and Reserved Names in Manage.
// Exercises exact server wire shapes from services/pirate-operator-policy-api.ts,
// packages/community-names/operator-policy-read.ts, and packages/community-names/operator-policy-index.ts.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ManagementShell, type ManagementSection } from "../src/shell/management/management-shell.tsx";
import {
  ManageTldsPage,
  type ManageTldsPageProps,
  type ManageTldsView,
} from "../src/shell/names/manage-tlds-page.tsx";
import {
  createOperatorNamesClient,
  formatRoyaltyPercent,
  formatShortAddress,
  formatTokenAmount,
  mapOperatorOverridesToScreen,
  mapOperatorPolicyToScreen,
  type OperatorClaimsEnabledResponse,
  type OperatorLengthPrice,
  type OperatorOverridesResponse,
  type OperatorPolicyResponse,
  type OperatorTldSummary,
} from "../src/shell/names/operator-names-client.ts";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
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

const E18 = (whole: string) => `${whole}${"0".repeat(18)}`;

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
    entranceLabel: "club",
    safeBlockNumber: "100",
    safeBlockHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
    entranceLabel: "club",
    safeBlockNumber: "100",
    safeBlockHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    indexedBlockNumber: "100",
    overrideEpoch: "1",
    paymentTokenDecimals: 18,
    indexUpToDate: true,
    snapshotReady: true,
    countsKnown: true,
    pricedCount: 2,
    reservedCount: 4,
    sellers: ["0x5555555555555555555555555555555555555555"],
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
        reservedFor: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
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
        reservedFor: "0x5555555555555555555555555555555555555555",
        isCommunityEntrance: false,
      },
    ],
    nextCursor: null,
    ...overrides,
  };
}

async function settle(ticks = 25): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    flush();
  }
}

async function mountPage(props: ManageTldsPageProps): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <ManageTldsPage {...props} />, host);
  await settle();
  return host;
}

function findButtonByText(root: HTMLElement, pattern: RegExp): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find((node) => pattern.test(node.textContent ?? ""));
  if (!button) throw new Error(`Button matching ${pattern} not found in:\n${root.textContent}`);
  return button;
}

function findSwitch(root: HTMLElement, label = "Members can claim"): HTMLInputElement {
  const input = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`Switch "${label}" not found in:\n${root.innerHTML}`);
  return input;
}

describe("Track Q2b pure formatters and mappers", () => {
  test("formats atomic amounts via BigInt only without float rounding, trimming trailing zeros", () => {
    expect(formatTokenAmount("0", 18)).toBe("0");
    expect(formatTokenAmount("25000000000000000000", 18)).toBe("25");
    expect(formatTokenAmount("25500000000000000000", 18)).toBe("25.5");
    expect(formatTokenAmount("1000000000000000000000000", 18)).toBe("1000000");
    // Exact 18-digit fraction that float64 would round!
    expect(formatTokenAmount("123456789012345678", 18)).toBe("0.123456789012345678");
    expect(formatTokenAmount("1000000000000000000000001", 18)).toBe("1000000.000000000000000001");
    expect(formatTokenAmount("25000000", 6)).toBe("25");
    expect(formatTokenAmount("42", 0)).toBe("42");

    // Null or out-of-bounds decimals (outside 0..18) -> null (never show wrong/blank amounts)
    expect(formatTokenAmount("25000000000000000000", null)).toBeNull();
    expect(formatTokenAmount("25000000000000000000", -1)).toBeNull();
    expect(formatTokenAmount("25000000000000000000", 18.5)).toBeNull();
    expect(formatTokenAmount("25000000000000000000", 19)).toBeNull();
    expect(formatTokenAmount("not_for_sale", 18)).toBeNull();
  });

  test("formats royaltyBps with exact integer math and shortens EVM addresses", () => {
    expect(formatRoyaltyPercent(0)).toBe("0");
    expect(formatRoyaltyPercent(250)).toBe("2.5");
    expect(formatRoyaltyPercent(500)).toBe("5");
    expect(formatRoyaltyPercent(25)).toBe("0.25");
    expect(formatRoyaltyPercent(205)).toBe("2.05");
    expect(formatRoyaltyPercent(10_000)).toBe("100");
    expect(formatRoyaltyPercent(null)).toBeNull();
    expect(formatRoyaltyPercent(-1)).toBeNull();
    expect(formatRoyaltyPercent(10_001)).toBeNull();

    expect(formatShortAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")).toBe("0x7099…79C8");
  });

  test("maps policy in reversed 8+..1 order, handles not_for_sale, Varies, omitted equal after, and null decimals", () => {
    const mapped = mapOperatorPolicyToScreen(makePolicy());
    expect(mapped).not.toBeNull();
    expect(mapped!.percents).toEqual({ discount: "0", royalty: "2.5" });
    expect(mapped!.priceSummary).toBe("Free–$100");
    expect(mapped!.prices).toEqual([
      { first: "0", after: "1" }, // 8+: primaryPrice not_for_sale is NOT Off!
      { first: "5" }, // 7: annual === primary -> omits after
      { first: "5" }, // 6
      { first: "25" }, // 5
      { first: "25" }, // 4
      { first: "50", after: "100" }, // 3
      { first: "100", after: "200" }, // 2
      { first: "0", off: true }, // 1: not_for_sale -> Off
    ]);

    // minFreeLabelLength === 7 -> lengths >= 7 (both 8+ and 7) are Free + renewal even when primaryPrice is not_for_sale
    const minFree7 = mapOperatorPolicyToScreen(
      makePolicy({
        minFreeLabelLength: 7,
        lengthPrices: makeDefaultLengthPrices().map((tier) =>
          tier.length === 7 ? { ...tier, primaryPrice: "not_for_sale", annualRenewalPrice: E18("3") } : tier,
        ),
      }),
    );
    expect(minFree7).not.toBeNull();
    expect(minFree7!.prices[0]).toEqual({ first: "0", after: "1" });
    expect(minFree7!.prices[1]).toEqual({ first: "0", after: "3" });
    expect(minFree7!.prices[2]).toEqual({ first: "5" });
    expect(minFree7!.priceSummary).toBe("Free–$100");

    // minFreeLabelLength > 8 -> 8+ row is Varies and shorter rows keep their prices
    const minFree9 = mapOperatorPolicyToScreen(makePolicy({ minFreeLabelLength: 9 }));
    expect(minFree9).not.toBeNull();
    expect(minFree9!.prices[0]).toEqual({ first: "0", varies: true });
    expect(minFree9!.prices[1]).toEqual({ first: "5" });
    expect(minFree9!.prices[7]).toEqual({ first: "0", off: true });
    expect(minFree9!.priceSummary).toBe("Varies");

    // minFreeLabelLength === null -> no prices ("Couldn’t check")
    expect(mapOperatorPolicyToScreen(makePolicy({ minFreeLabelLength: null }))).toBeNull();

    // distinctLongRenewals: true -> Varies on first row and priceSummary
    const distinctLong = mapOperatorPolicyToScreen(makePolicy({ distinctLongRenewals: true }));
    expect(distinctLong!.prices[0]).toEqual({ first: "0", varies: true });
    expect(distinctLong!.priceSummary).toBe("Varies");

    // Fewer than 8 tiers WITHOUT repeats: true -> Varies on first row
    const shortTiers = mapOperatorPolicyToScreen(
      makePolicy({ lengthPrices: makeDefaultLengthPrices().slice(0, 7) }),
    );
    expect(shortTiers!.prices[0]).toEqual({ first: "0", varies: true });
    expect(shortTiers!.priceSummary).toBe("Varies");

    // 7-tier schedule with repeats: true on tier 7 and minFreeLabelLength: 7 ($3 renewal) ->
    // BOTH 7-char and 8+ rows show Free + $3 renewal, and summary is NOT Varies!
    const repeating7 = mapOperatorPolicyToScreen(
      makePolicy({
        minFreeLabelLength: 7,
        lengthPrices: [
          ...makeDefaultLengthPrices().slice(0, 6),
          { length: 7, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: E18("3") },
        ],
      }),
    );
    expect(repeating7).not.toBeNull();
    expect(repeating7!.prices[0]).toEqual({ first: "0", after: "3" });
    expect(repeating7!.prices[1]).toEqual({ first: "0", after: "3" });
    expect(repeating7!.priceSummary).toBe("Free–$100");
    expect(repeating7!.priceSummary).not.toBe("Varies");

    // 6-tier schedule with repeats: true on tier 6 and minFreeLabelLength: 8 ->
    // 7-char row uses tier 6's primary+renewal, 8+ row uses tier 6's renewal, summary is NOT Varies!
    const repeating6 = mapOperatorPolicyToScreen(
      makePolicy({
        minFreeLabelLength: 8,
        lengthPrices: [
          ...makeDefaultLengthPrices().slice(0, 5),
          { length: 6, repeats: true, primaryPrice: E18("5"), annualRenewalPrice: E18("2") },
        ],
      }),
    );
    expect(repeating6).not.toBeNull();
    expect(repeating6!.prices[0]).toEqual({ first: "0", after: "2" });
    expect(repeating6!.prices[1]).toEqual({ first: "5", after: "2" });
    expect(repeating6!.prices[2]).toEqual({ first: "5", after: "2" });
    expect(repeating6!.priceSummary).toBe("Free–$100");
    expect(repeating6!.priceSummary).not.toBe("Varies");

    // paymentTokenDecimals: null -> null (no amounts shown at all!)
    expect(mapOperatorPolicyToScreen(makePolicy({ paymentTokenDecimals: null }))).toBeNull();
  });

  test("classifies overrides: entrance once, dual price+reservedFor in both lists, sellers case-insensitive, countsKnown false -> undefined", () => {
    const mapped = mapOperatorOverridesToScreen(
      makeOverrides({
        // Uppercase seller address to verify case-insensitive matching
        sellers: ["0x5555555555555555555555555555555555555555".toUpperCase()],
      }),
    );
    expect(mapped.own).toBe("club");
    expect(mapped.premium).toEqual([
      { label: "dj", price: { first: "250" } },
      { label: "vault", price: { first: "90", after: "180" } },
    ]);
    // Entrance `club` is NOT in reserved or held!
    expect(mapped.reserved).toEqual(["admin"]);
    // `vault` has BOTH a price AND reservedFor -> appears in BOTH premium and held!
    expect(mapped.held).toEqual([
      { label: "nightowl", by: "0x7099…79C8" },
      { label: "vault", by: "For an auction" },
    ]);
    expect(mapped.pricedCount).toBe(2);
    expect(mapped.reservedCount).toBe(4);

    // countsKnown: false -> undefined (never 0!)
    const unknownCounts = mapOperatorOverridesToScreen(
      makeOverrides({ countsKnown: false, pricedCount: 0, reservedCount: 0 }),
    );
    expect(unknownCounts.pricedCount).toBeUndefined();
    expect(unknownCounts.reservedCount).toBeUndefined();

    // paymentTokenDecimals: null with priced overrides -> premium is null ("Couldn’t check")
    const nullDecimals = mapOperatorOverridesToScreen(makeOverrides({ paymentTokenDecimals: null }));
    expect(nullDecimals.premium).toBeNull();
  });
});

describe("ManageTldsPage (Track Q2b read-only prices, premium, and reserved names)", () => {
  test("renders TldPage with price range, counts, read-only salesEnabled mismatch without button, and navigates to read-only Price/Premium/Reserved pages + Back", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: true, salesEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims({ claimsEnabled: true, salesEnabled: false }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({
            salesEnabled: false,
            lengthPrices: [
              { length: 1, repeats: false, primaryPrice: E18("1000000"), annualRenewalPrice: E18("1000000") },
              ...makeDefaultLengthPrices().slice(1),
            ],
          }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const USERNAMES = "usernames" as ManagementSection;
    const GROUPS = [{ label: "Community", items: [{ id: USERNAMES, label: "Usernames" }] }] as const;
    const client = createOperatorNamesClient({ fetch: fetchMock });

    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const back = () => {
      const current = view();
      if (current.page === "tld" || current.page === "list") setView({ page: "list" });
      else setView({ page: "tld", tld: current.tld });
    };

    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => (
        <ManagementShell
          communityId="harbor-collective"
          communityName="Harbor Collective"
          groups={GROUPS}
          active={USERNAMES}
          title={view().page === "list" ? undefined : view().page === "tld" ? ".harbor" : view().page}
          onSection={() => setView({ page: "list" })}
          onBack={back}
          onExit={() => {}}
        >
          <ManageTldsPage client={client} view={view()} onViewChange={setView} />
        </ManagementShell>
      ),
      host,
    );
    await settle();

    // TldPage shows salesEnabled mismatch WITHOUT button, price range with $1,000,000, counts, and no Gift row
    expect(host.textContent).toContain("Paid names are off");
    expect(host.querySelector("button")?.textContent).not.toContain("Turn on");
    expect([...host.querySelectorAll("button")].some((b) => /Turn on|Turn off/u.test(b.textContent ?? ""))).toBe(false);
    expect(host.textContent).not.toContain("Gift a name");
    expect(host.textContent).toContain("Free–$1,000,000");

    // Open Price page -> read-only rows in reversed order, exact BigInt $1,000,000, 2.5% royalty, no coin discount, no inputs/Save
    findButtonByText(host, /^Price/u).click();
    await settle();
    expect(view()).toEqual({ page: "prices", tld: "harbor" });
    const priceItems = [...host.querySelectorAll('ul[aria-label="Prices in USDm"] > li')].map((li) => li.textContent);
    expect(priceItems[0]).toContain("8 or more characters");
    expect(priceItems[0]).toContain("Free");
    expect(priceItems[0]).toContain("then $1");
    expect(priceItems[7]).toContain("1 character");
    expect(priceItems[7]).toContain("$1,000,000");
    expect(priceItems[7]).not.toContain("then");
    expect(host.textContent).toContain("2.5%");
    expect(host.textContent).not.toContain("Discount with");
    expect(host.querySelector("input")).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => /Save|Add/u.test(b.textContent ?? ""))).toBe(false);

    // ManagementShell Back returns to TldPage
    host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
    await settle();
    expect(view()).toEqual({ page: "tld", tld: "harbor" });

    // Open Premium names -> read-only rows, both dj and vault (dual price+reservedFor), no inputs/Add/Save
    findButtonByText(host, /^Premium names/u).click();
    await settle();
    expect(view()).toEqual({ page: "premium", tld: "harbor" });
    expect(host.textContent).toContain("dj.harbor");
    expect(host.textContent).toContain("$250");
    expect(host.textContent).toContain("vault.harbor");
    expect(host.textContent).toContain("$90");
    expect(host.textContent).toContain("then $180");
    expect(host.querySelector("input")).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => /Save|Add name/u.test(b.textContent ?? ""))).toBe(false);

    // Back -> open Reserved names -> club.harbor ONCE as Your address, admin.harbor, nightowl (short address), vault (For an auction)
    host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
    await settle();
    findButtonByText(host, /^Reserved names/u).click();
    await settle();
    expect(view()).toEqual({ page: "reserved", tld: "harbor" });
    const reservedItems = [...host.querySelectorAll('ul[aria-label="Reserved names"] > li')].map((li) => li.textContent ?? "");
    expect(reservedItems.filter((text) => text.includes("club.harbor"))).toHaveLength(1);
    expect(reservedItems[0]).toContain("club.harbor");
    expect(reservedItems[0]).toContain("Your address");
    expect(reservedItems.some((text) => text.includes("admin.harbor"))).toBe(true);
    expect(reservedItems.some((text) => text.includes("nightowl.harbor") && text.includes("0x7099…79C8"))).toBe(true);
    expect(reservedItems.some((text) => text.includes("vault.harbor") && text.includes("For an auction"))).toBe(true);
    expect(host.querySelector("input")).toBeNull();
    expect(host.querySelector('button[aria-label^="Remove "]')).toBeNull();
  });

  test("paginates overrides with limit=100 and restarts from page 1 on 409 snapshot_changed without mixing blocks", async () => {
    const requestedUrls: string[] = [];
    let attempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary()] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/overrides?limit=100") {
        attempt += 1;
        if (attempt === 1) {
          // Block 100 page 1 -> has stale label `oldblock` that MUST NOT appear after restart
          return jsonResponse(
            makeOverrides({
              safeBlockNumber: "100",
              safeBlockHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
              pricedCount: 2,
              reservedCount: 1,
              overrides: [
                {
                  label: "oldblock",
                  displayLabel: "oldblock",
                  visibleLength: 8,
                  hasPremiumPrice: true,
                  primaryPrice: E18("77"),
                  annualRenewalPrice: E18("77"),
                  isBlocked: false,
                  reservedFor: null,
                  isCommunityEntrance: false,
                },
              ],
              nextCursor: "cursor-b100-p2",
            }),
          );
        }
        // Block 101 page 1
        return jsonResponse(
          makeOverrides({
            safeBlockNumber: "101",
            safeBlockHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
            pricedCount: 2,
            reservedCount: 1,
            overrides: [
              {
                label: "alpha",
                displayLabel: "alpha",
                visibleLength: 5,
                hasPremiumPrice: true,
                primaryPrice: E18("10"),
                annualRenewalPrice: E18("10"),
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
            nextCursor: "cursor-b101-p2",
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/overrides?limit=100&cursor=cursor-b100-p2") {
        return jsonResponse({ error: "snapshot_changed" }, 409);
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/overrides?limit=100&cursor=cursor-b101-p2") {
        return jsonResponse(
          makeOverrides({
            safeBlockNumber: "101",
            safeBlockHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
            pricedCount: 2,
            reservedCount: 1,
            overrides: [
              {
                label: "beta",
                displayLabel: "beta",
                visibleLength: 4,
                hasPremiumPrice: true,
                primaryPrice: E18("20"),
                annualRenewalPrice: E18("20"),
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
            nextCursor: null,
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, initialView: { page: "premium", tld: "harbor" } });
    await settle(60);

    expect(host.textContent).toContain("alpha.harbor");
    expect(host.textContent).toContain("beta.harbor");
    expect(host.textContent).not.toContain("oldblock.harbor");
    expect(requestedUrls.filter((u) => u.includes("/overrides?limit=100"))).toHaveLength(4);
  });

  test("handles paymentTokenDecimals: null with Couldn’t check and zero amounts shown on Price and Premium pages", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary()] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(makePolicy({ paymentTokenDecimals: null }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(makeOverrides({ paymentTokenDecimals: null }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "prices", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();

    expect(host.textContent).toContain("Couldn’t check");
    expect(host.textContent).not.toContain("$");
    expect(findButtonByText(host, /^Try again$/u)).toBeTruthy();

    setView({ page: "premium", tld: "harbor" });
    await settle();
    expect(host.textContent).toContain("Couldn’t check");
    expect(host.textContent).not.toContain("dj.harbor");
    expect(host.textContent).not.toContain("$");
    expect(findButtonByText(host, /^Try again$/u)).toBeTruthy();
  });

  test("handles snapshotReady: false fresh (indexedBlockNumber set -> Checking… + retry, null -> Couldn’t check) and after good data (keeps shown + retries)", async () => {
    vi.useFakeTimers();

    // Case A: fresh with indexedBlockNumber !== null -> shows Checking…, retries with backoff, then renders data
    let overridesCallA = 0;
    const fetchCatchingUp = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        overridesCallA += 1;
        if (overridesCallA === 1) {
          return jsonResponse(
            makeOverrides({
              snapshotReady: false,
              countsKnown: false,
              pricedCount: null,
              reservedCount: null,
              indexedBlockNumber: "95",
              overrides: [],
            }),
          );
        }
        return jsonResponse(makeOverrides());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientA = createOperatorNamesClient({ fetch: fetchCatchingUp });
    const hostA = await mountPage({
      client: clientA,
      initialView: { page: "premium", tld: "harbor" },
      retryBaseMs: 100,
      maxRetryMs: 400,
    });
    expect(hostA.textContent).toContain("Checking…");
    expect(overridesCallA).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(overridesCallA).toBe(2);
    expect(hostA.textContent).toContain("dj.harbor");

    // Case B: fresh with indexedBlockNumber === null -> shows Couldn’t check with Try again button
    dispose?.();
    document.body.replaceChildren();
    const fetchNotStarted = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            snapshotReady: false,
            countsKnown: false,
            pricedCount: null,
            reservedCount: null,
            indexedBlockNumber: null,
            overrides: [],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientB = createOperatorNamesClient({ fetch: fetchNotStarted });
    const hostB = await mountPage({ client: clientB, initialView: { page: "premium", tld: "harbor" } });
    expect(hostB.textContent).toContain("Couldn’t check");
    expect(findButtonByText(hostB, /^Try again$/u)).toBeTruthy();

    // Case C: snapshotReady: false AFTER a good reading for the same TLD -> keeps good data shown and retries
    dispose?.();
    document.body.replaceChildren();
    let overridesCallC = 0;
    const fetchAfterGood = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        overridesCallC += 1;
        if (overridesCallC === 1) {
          return jsonResponse(makeOverrides());
        }
        if (overridesCallC === 2) {
          return jsonResponse(
            makeOverrides({
              snapshotReady: false,
              countsKnown: false,
              pricedCount: null,
              reservedCount: null,
              indexedBlockNumber: "100",
              overrides: [],
            }),
          );
        }
        return jsonResponse(
          makeOverrides({
            pricedCount: 1,
            overrides: [
              {
                label: "fresh",
                displayLabel: "fresh",
                visibleLength: 5,
                hasPremiumPrice: true,
                primaryPrice: E18("300"),
                annualRenewalPrice: E18("300"),
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientC = createOperatorNamesClient({ fetch: fetchAfterGood });
    const [viewC, setViewC] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const hostC = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => <ManageTldsPage client={clientC} view={viewC()} onViewChange={setViewC} retryBaseMs={100} maxRetryMs={400} />,
      hostC,
    );
    await settle();
    expect(overridesCallC).toBe(1);

    // Navigate to premium (same TLD) -> call #2 returns snapshotReady: false, MUST keep dj.harbor visible and retry!
    setViewC({ page: "premium", tld: "harbor" });
    await settle();
    expect(overridesCallC).toBe(2);
    expect(hostC.textContent).toContain("dj.harbor");
    expect(hostC.textContent).not.toContain("Couldn’t check");

    // Advance retry timer -> call #3 returns updated list with fresh.harbor
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(overridesCallC).toBe(3);
    expect(hostC.textContent).toContain("fresh.harbor");
  });

  test("failing or hanging policy/overrides NEVER blocks or hides the claiming switch, and TLD A data NEVER leaks to TLD B", async () => {
    let serverClaims = false;
    let resolveLateHarborPolicy!: (response: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: serverClaims }),
            makeSummary({ tld: "lights", displayTld: "lights", claimsEnabled: true }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: serverClaims, version: 2001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "lights", claimsEnabled: true, version: 3001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        serverClaims = true;
        return jsonResponse({
          claimsEnabled: true,
          changed: true,
          version: 2002,
          enrollmentEpoch: 1,
          salesEnabled: true,
          existingClaimsPreserved: true,
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return new Promise<Response>((resolve) => {
          resolveLateHarborPolicy = resolve;
        });
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse({ error: "operator_read_unavailable" }, 503);
      }
      if (url === "/api/pirate-names/operator/tlds/lights/policy") {
        return jsonResponse({ error: "operator_read_unavailable" }, 503);
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/lights/overrides")) {
        return jsonResponse({ error: "operator_read_unavailable" }, 503);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();

    // Policy is hanging and overrides failed 503, yet claiming switch is visible, enabled, and works!
    const sw = findSwitch(host);
    expect(sw.disabled).toBe(false);
    expect(sw.checked).toBe(false);
    sw.click();
    await settle();
    expect(sw.checked).toBe(true);

    // Switch to lights while harbor policy is still pending; then resolve late harbor policy ->
    // harbor's price MUST NEVER appear under lights!
    setView({ page: "tld", tld: "lights" });
    await settle();
    resolveLateHarborPolicy(jsonResponse(makePolicy()));
    await settle();

    expect(host.textContent).not.toContain("Free–$100");
    const priceRow = [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Price"));
    expect(priceRow?.textContent).toContain("Couldn’t check");
  });

  test("renders Couldn’t check (never 0) on TldPage when countsKnown is false, and No premium names when premium list is empty", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") return jsonResponse(makePolicy());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            countsKnown: false,
            pricedCount: 0,
            reservedCount: 0,
            overrides: [],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();

    const premiumRow = [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Premium names"));
    const reservedRow = [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Reserved names"));
    expect(premiumRow?.textContent).toContain("Couldn’t check");
    expect(premiumRow?.textContent).not.toMatch(/Premium names\s*0/u);
    expect(reservedRow?.textContent).toContain("Couldn’t check");
    expect(reservedRow?.textContent).not.toMatch(/Reserved names\s*0/u);

    setView({ page: "premium", tld: "harbor" });
    await settle();
    expect(host.textContent).toContain("No premium names");
  });

  test("403 on policy or overrides cancels all active reads and exits to not-found once; retired TLD returns to list", async () => {
    // Part A: 403 on policy aborts hanging overrides and invokes onNotFound once
    const onNotFound = vi.fn();
    let overridesAborted = false;
    const fetch403 = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse({ error: "forbidden" }, 403);
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return new Promise<Response>(() => {
          init?.signal?.addEventListener("abort", () => {
            overridesAborted = true;
          });
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client403 = createOperatorNamesClient({ fetch: fetch403 });
    const host403 = await mountPage({
      client: client403,
      initialView: { page: "tld", tld: "harbor" },
      onNotFound,
    });
    expect(overridesAborted).toBe(true);
    expect(onNotFound).toHaveBeenCalledTimes(1);
    expect(host403.textContent).toContain("Page not found");

    // Part B: 200 retired: true on overrides drops TLD and returns cleanly to list
    dispose?.();
    document.body.replaceChildren();
    const onViewChange = vi.fn();
    let harborRetired = false;
    const fetchRetired = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", retired: harborRetired }),
            makeSummary({ tld: "lights", displayTld: "lights", activeCount: 5 }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        harborRetired = true;
        return jsonResponse(makeOverrides({ retired: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientRetired = createOperatorNamesClient({ fetch: fetchRetired });
    const hostRetired = await mountPage({
      client: clientRetired,
      initialView: { page: "premium", tld: "harbor" },
      onViewChange,
    });
    expect(onViewChange).toHaveBeenLastCalledWith({ page: "list" });
    expect(hostRetired.textContent).toContain(".lights");
    expect(hostRetired.textContent).not.toContain(".harbor");
  });

  test("good policy and overrides followed by 503 or 200-null-chain keep good reading and auto-retry with growing pauses", async () => {
    vi.useFakeTimers();
    let policyCall = 0;
    let overridesCall = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        policyCall += 1;
        if (policyCall === 1) return jsonResponse(makePolicy({ royaltyBps: 250 }));
        if (policyCall === 2) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        if (policyCall === 3) {
          return jsonResponse(
            makePolicy({
              authorityStatus: "unknown",
              lengthPrices: null,
              paymentTokenDecimals: null,
              royaltyBps: null,
              minFreeLabelLength: null,
            }),
          );
        }
        return jsonResponse(makePolicy({ royaltyBps: 500 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        overridesCall += 1;
        if (overridesCall === 1) return jsonResponse(makeOverrides());
        if (overridesCall === 2) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse(
          makeOverrides({
            pricedCount: 1,
            overrides: [
              {
                label: "recovered",
                displayLabel: "recovered",
                visibleLength: 9,
                hasPremiumPrice: true,
                primaryPrice: E18("75"),
                annualRenewalPrice: E18("75"),
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => <ManageTldsPage client={client} view={view()} onViewChange={setView} retryBaseMs={100} maxRetryMs={400} />,
      host,
    );
    await settle();
    expect(policyCall).toBe(1);
    expect(overridesCall).toBe(1);

    // Open Price -> call #2 fails 503: keeps 2.5% good policy shown and schedules 100ms retry
    setView({ page: "prices", tld: "harbor" });
    await settle();
    expect(policyCall).toBe(2);
    expect(host.textContent).toContain("2.5%");
    expect(host.textContent).not.toContain("Couldn’t check");

    // 100ms retry -> call #3 returns 200 with null chain fields: STILL keeps 2.5% good policy shown and schedules 200ms retry
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(policyCall).toBe(3);
    expect(host.textContent).toContain("2.5%");
    expect(host.textContent).not.toContain("Couldn’t check");

    // At +100ms (before 200ms growing pause) -> no premature retry
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(policyCall).toBe(3);

    // At +200ms -> call #4 recovers with 5%
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(policyCall).toBe(4);
    expect(host.textContent).toContain("5%");

    // Open Premium -> call #2 fails 503: keeps dj.harbor good overrides shown and auto-retries at 100ms
    setView({ page: "premium", tld: "harbor" });
    await settle();
    expect(overridesCall).toBe(2);
    expect(host.textContent).toContain("dj.harbor");
    expect(host.textContent).not.toContain("Couldn’t check");

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(overridesCall).toBe(3);
    expect(host.textContent).toContain("recovered.harbor");
  });

  test("initial policy and overrides failures show Couldn’t check with Try again while auto-retrying until recovery", async () => {
    vi.useFakeTimers();
    let policyCall = 0;
    let overridesCall = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        policyCall += 1;
        if (policyCall === 1) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse(makePolicy({ royaltyBps: 250 }));
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        overridesCall += 1;
        if (overridesCall === 1) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse(makeOverrides());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "prices", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => <ManageTldsPage client={client} view={view()} onViewChange={setView} retryBaseMs={100} maxRetryMs={400} />,
      host,
    );
    await settle();

    // Initial policy failure shows Couldn’t check + Try again
    expect(policyCall).toBe(1);
    expect(host.textContent).toContain("Couldn’t check");
    expect(findButtonByText(host, /^Try again$/u)).toBeTruthy();

    // Auto-retry after 100ms recovers without user clicking Try again
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(policyCall).toBe(2);
    expect(host.textContent).toContain("2.5%");

    // Switch to premium -> initial overrides failure shows Couldn’t check + Try again, then auto-retries
    setView({ page: "premium", tld: "harbor" });
    await settle();
    expect(overridesCall).toBe(1);
    expect(host.textContent).toContain("Couldn’t check");
    expect(findButtonByText(host, /^Try again$/u)).toBeTruthy();

    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(overridesCall).toBe(2);
    expect(host.textContent).toContain("dj.harbor");
  });

  test("omits Your address and renders No reserved names when entrance is absent or unprotected", async () => {
    // Part A: no entranceLabel and empty overrides
    const fetchNone = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            entranceLabel: null,
            pricedCount: 0,
            reservedCount: 0,
            overrides: [],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientNone = createOperatorNamesClient({ fetch: fetchNone });
    const hostNone = await mountPage({ client: clientNone, initialView: { page: "reserved", tld: "harbor" } });
    expect(hostNone.textContent).toContain("No reserved names");
    expect(hostNone.textContent).not.toContain("Your address");
    expect(hostNone.textContent).not.toContain(".harbor");

    // Part B: configured entranceLabel "club" is NOT in overrides (unprotected) -> still NO Your address row!
    dispose?.();
    document.body.replaceChildren();
    const fetchUnprotected = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            entranceLabel: "club",
            pricedCount: 0,
            reservedCount: 0,
            overrides: [],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientUnprotected = createOperatorNamesClient({ fetch: fetchUnprotected });
    const hostUnprotected = await mountPage({
      client: clientUnprotected,
      initialView: { page: "reserved", tld: "harbor" },
    });
    expect(hostUnprotected.textContent).toContain("No reserved names");
    expect(hostUnprotected.textContent).not.toContain("Your address");
    expect(hostUnprotected.textContent).not.toContain("club.harbor");
  });

  test("renders distinct 18-decimal renewal line (25 vs 25.000000000000000001) on both PricePage and PremiumNamesPage", async () => {
    const primary25 = "25000000000000000000";
    const renewal25Plus1Wei = "25000000000000000001";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return jsonResponse(
          makePolicy({
            lengthPrices: makeDefaultLengthPrices().map((tier) =>
              tier.length === 4
                ? { ...tier, primaryPrice: primary25, annualRenewalPrice: renewal25Plus1Wei }
                : tier,
            ),
          }),
        );
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return jsonResponse(
          makeOverrides({
            pricedCount: 1,
            reservedCount: 0,
            overrides: [
              {
                label: "precise",
                displayLabel: "precise",
                visibleLength: 7,
                hasPremiumPrice: true,
                primaryPrice: primary25,
                annualRenewalPrice: renewal25Plus1Wei,
                isBlocked: false,
                reservedFor: null,
                isCommunityEntrance: false,
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "prices", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();

    const row4 = [...host.querySelectorAll('ul[aria-label="Prices in USDm"] > li')].find((li) =>
      li.textContent?.includes("4 characters"),
    );
    expect(row4?.textContent).toContain("$25");
    expect(row4?.textContent).toContain("then $25.000000000000000001");

    setView({ page: "premium", tld: "harbor" });
    await settle();
    expect(host.textContent).toContain("precise.harbor");
    expect(host.textContent).toContain("$25");
    expect(host.textContent).toContain("then $25.000000000000000001");
  });

  test("shows Checking… on TldPage while initial policy and overrides reads are in flight, then shows values", async () => {
    let resolvePolicy!: (response: Response) => void;
    let resolveOverrides!: (response: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") return jsonResponse({ tlds: [makeSummary()] });
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") return jsonResponse(makeClaims());
      if (url === "/api/pirate-names/operator/tlds/harbor/policy") {
        return new Promise<Response>((resolve) => {
          resolvePolicy = resolve;
        });
      }
      if (url.startsWith("/api/pirate-names/operator/tlds/harbor/overrides")) {
        return new Promise<Response>((resolve) => {
          resolveOverrides = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });

    const priceRow = () => [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Price"));
    const premiumRow = () => [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Premium names"));
    const reservedRow = () => [...host.querySelectorAll("li")].find((li) => li.textContent?.includes("Reserved names"));

    expect(priceRow()?.textContent).toContain("Checking…");
    expect(premiumRow()?.textContent).toContain("Checking…");
    expect(reservedRow()?.textContent).toContain("Checking…");
    expect(host.textContent).not.toContain("Couldn’t check");

    resolvePolicy(jsonResponse(makePolicy()));
    await settle();
    expect(priceRow()?.textContent).toContain("Free–$100");
    expect(premiumRow()?.textContent).toContain("Checking…");
    expect(reservedRow()?.textContent).toContain("Checking…");

    resolveOverrides(jsonResponse(makeOverrides()));
    await settle();
    expect(premiumRow()?.textContent).toContain("2");
    expect(reservedRow()?.textContent).toContain("4");
  });
});
