// Behavioral component tests for Track Q2a: ManageTldsPage + createOperatorNamesClient.
// Exercises the real Solid component against simulated same-origin /api/pirate-names/operator/* responses
// using exact server wire shapes from services/pirate-operator-names-read-api.ts and
// services/pirate-operator-claims-api.ts.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ManageTldsPage,
  type ManageTldsPageProps,
} from "../src/shell/names/manage-tlds-page.tsx";
import {
  createOperatorNamesClient,
  type OperatorClaimsEnabledResponse,
  type OperatorTldRecordsResponse,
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

function makeRecords(overrides: Partial<OperatorTldRecordsResponse> = {}): OperatorTldRecordsResponse {
  return {
    tld: "harbor",
    displayTld: "harbor",
    recordsStatus: "ok",
    needsSwitch: false,
    confirmations: 12,
    records: [
      {
        type: "TXT",
        expected: "names-v5=chain:6343;registry:0xabc;controller:0xdef;holder:hs1qtest;nonce:1234",
        found: ["names-v5=chain:6343;registry:0xabc;controller:0xdef;holder:hs1qtest;nonce:1234"],
        status: "ok",
      },
      {
        type: "GLUE4",
        expected: "ns1.harbor. 203.0.113.7",
        found: ["ns1.harbor. 203.0.113.7"],
        status: "ok",
      },
      {
        type: "DS",
        expected: "41712 13 2 5d2190ab34cd56ef78a90b1c2d3e4f50",
        found: ["41712 13 2 5d2190ab34cd56ef78a90b1c2d3e4f50"],
        status: "ok",
      },
    ],
    ...overrides,
  };
}

async function settle(ticks = 6): Promise<void> {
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

describe("ManageTldsPage (Track Q2a)", () => {
  test("renders NoTld when active list is empty or only contains retired TLDs", async () => {
    const onAddTld = vi.fn();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        tlds: [makeSummary({ tld: "old", displayTld: "old", retired: true })],
      }),
    );
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, onAddTld });

    expect(host.textContent).toContain("Add a Handshake TLD first");
    expect(host.textContent).not.toContain(".old");
    findButtonByText(host, /^Add TLD$/u).click();
    expect(onAddTld).toHaveBeenCalledTimes(1);
  });

  test("403 renders normal not-found exit with no names shown and invokes onNotFound", async () => {
    const onNotFound = vi.fn();
    const fetchMock = vi.fn(async () => jsonResponse({ error: "forbidden" }, 403));
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, onNotFound });

    expect(onNotFound).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Page not found");
    expect(host.textContent).not.toContain(".harbor");
  });

  test("401 invokes onUnauthorized session recheck and shows first-load retry state", async () => {
    const onUnauthorized = vi.fn();
    const fetchMock = vi.fn(async () => jsonResponse({ error: "unauthenticated" }, 401));
    const client = createOperatorNamesClient({ fetch: fetchMock, onUnauthorized });
    const host = await mountPage({ client });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Couldn’t load usernames");
    expect(findButtonByText(host, /^Try again$/u)).toBeTruthy();
  });

  test("first-load error shows Try again and recovers when retried", async () => {
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return jsonResponse({ error: "operator_read_unavailable" }, 503);
      return jsonResponse({ tlds: [makeSummary()] });
    });
    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client });

    expect(host.textContent).toContain("Couldn’t load usernames");
    findButtonByText(host, /^Try again$/u).click();
    await settle();

    expect(host.textContent).toContain(".harbor");
    expect(host.textContent).toContain("42 claimed");
  });

  test("maps TLD states, unknown counts, omitted sales, and emoji wire/display forms accurately", async () => {
    const requestedUrls: string[] = [];
    const tlds: OperatorTldSummary[] = [
      makeSummary({
        tld: "xn--e28h",
        displayTld: "😀",
        claimsEnabled: true,
        salesEnabled: false, // Must be omitted in Q2a even when !== claimsEnabled
        recordsStatus: "ok",
        authorityStatus: "open",
        confirmations: 12,
        countsKnown: true,
        activeCount: 7,
      }),
      makeSummary({
        tld: "lights",
        displayTld: "lights",
        recordsStatus: "ok",
        authorityStatus: "open",
        confirmations: 2, // < 6 => confirming
        countsKnown: true,
        activeCount: 0,
      }),
      makeSummary({
        tld: "broken",
        displayTld: "broken",
        recordsStatus: "wrong",
        authorityStatus: "open",
        confirmations: 12,
        countsKnown: true,
        activeCount: 5,
      }),
      makeSummary({
        tld: "fog",
        displayTld: "fog",
        recordsStatus: "ok",
        authorityStatus: "unknown", // failed chain read => unknown, NEVER not-working
        confirmations: 12,
        countsKnown: false,
        activeCount: null, // => omit claimed ("Couldn’t check", never 0)
      }),
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds });
      }
      if (url === "/api/pirate-names/operator/tlds/xn--e28h/claims-enabled") {
        return jsonResponse(makeClaims({ tld: "xn--e28h", claimsEnabled: true, salesEnabled: false }));
      }
      if (url === "/api/pirate-names/operator/tlds/fog/claims-enabled") {
        return jsonResponse(
          makeClaims({ tld: "fog", claimsEnabled: true, salesEnabled: null, salesHeadAgreement: "unavailable" }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client });

    // List view checks
    expect(host.textContent).toContain(".😀");
    expect(host.textContent).not.toContain("xn--e28h");
    expect(host.textContent).toContain("Confirming");
    expect(host.textContent).toContain("Not working");
    expect(host.textContent).toContain("Couldn’t check");

    // Open emoji TLD -> requests use wire TLD `xn--e28h`, sales row is omitted
    findButtonByText(host, /^\.😀/u).click();
    await settle();
    expect(requestedUrls).toContain("/api/pirate-names/operator/tlds/xn--e28h/claims-enabled");
    expect(host.textContent).not.toContain("Paid names are off");
    expect(host.textContent).not.toContain("Paid names are on");
    expect(host.textContent).toContain("7");

    // Mount directly on `fog` -> unknown state (not "Not working") and "Couldn’t check" for claimed (never "0")
    dispose?.();
    document.body.replaceChildren();
    const fogHost = await mountPage({ client, initialView: { page: "tld", tld: "fog" } });
    expect(fogHost.textContent).toContain("Couldn’t check");
    expect(fogHost.textContent).not.toContain("Not working");
    const claimedRow = [...fogHost.querySelectorAll("li")].find((li) => li.textContent?.includes("Claimed"));
    expect(claimedRow?.textContent).toContain("Couldn’t check");
    expect(claimedRow?.textContent).not.toMatch(/Claimed\s*0/u);
  });

  test("maps Handshake record rows: matching ok, differing found, missing, and unexpected DS to remove", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ recordsStatus: "wrong" })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(
          makeRecords({
            recordsStatus: "wrong",
            records: [
              {
                type: "TXT",
                expected: "names-v5=ok-binding",
                found: ["names-v5=ok-binding"],
                status: "ok",
              },
              {
                type: "GLUE4",
                expected: "ns1.harbor. 203.0.113.7",
                found: ["ns1.harbor. 198.51.100.4"],
                status: "wrong",
              },
              {
                type: "NS",
                expected: "ns2.harbor.",
                found: [],
                status: "missing",
              },
              {
                type: "DS",
                expected: null,
                found: ["41712 13 2 deadbeef"],
                status: "wrong",
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, initialView: { page: "records", tld: "harbor" } });

    expect(host.textContent).toContain("The marked records are wrong.");
    // Matching TXT has no "Now" line and has Copy button
    expect(host.querySelector('button[aria-label="Copy TXT"]')).toBeTruthy();
    // Wrong GLUE4 shows expected value and "Now <found>"
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");
    expect(host.textContent).toContain("Now ns1.harbor. 198.51.100.4");
    expect(host.querySelector('button[aria-label="Copy GLUE4"]')).toBeTruthy();
    // Missing NS shows "Missing"
    expect(host.textContent).toContain("Missing");
    // Unexpected DS has no value to copy and shows "Remove this one"
    expect(host.textContent).toContain("41712 13 2 deadbeef");
    expect(host.textContent).toContain("Remove this one");
    expect(host.querySelector('button[aria-label="Copy DS"]')).toBeNull();
  });

  test("claim switch sends reviewedVersion + CSRF + same-origin, holds disabled in flight, and updates on 200", async () => {
    let serverClaims = false;
    let serverVersion = 1001;
    let resolvePost!: (response: Response) => void;
    const postCalls: { headers: Record<string, string>; credentials?: RequestCredentials; body: unknown }[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: serverClaims })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: serverClaims, version: serverVersion }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        const hdrs: Record<string, string> = {};
        new Headers(init.headers).forEach((value, key) => {
          hdrs[key.toLowerCase()] = value;
        });
        postCalls.push({
          headers: hdrs,
          credentials: init.credentials,
          body: JSON.parse(String(init.body)),
        });
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "csrf-secret-123" });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });

    const sw = findSwitch(host);
    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);

    // Click switch -> moves optimistically and stays disabled while in flight
    sw.click();
    await settle(2);
    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(true);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]!.credentials).toBe("same-origin");
    expect(postCalls[0]!.headers["x-csrf-token"]).toBe("csrf-secret-123");
    expect(postCalls[0]!.headers["content-type"]).toBe("application/json");
    expect(postCalls[0]!.body).toEqual({ claimsEnabled: true, reviewedVersion: 1001 });

    // Resolve POST 200 -> switch re-enables and stays on with refreshed version
    serverClaims = true;
    serverVersion = 1002;
    resolvePost(
      jsonResponse({
        claimsEnabled: true,
        changed: true,
        version: 1002,
        enrollmentEpoch: 1,
        salesEnabled: true,
        existingClaimsPreserved: true,
        auditId: "audit-1",
      }),
    );
    await settle(8);

    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  test("claim switch 409 version_changed refreshes and shows no alert when server value matches picked value", async () => {
    let serverClaims = false;
    let serverVersion = 2001;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: serverClaims })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: serverClaims, version: serverVersion }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        serverClaims = true;
        serverVersion = 2002;
        return jsonResponse({ error: "version_changed" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });
    const sw = findSwitch(host);
    sw.click();
    await settle(8);

    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  test("claim switch 409 authority_paused reverts to off and shows refusal alert", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 3001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "authority_paused" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });
    const sw = findSwitch(host);
    sw.click();
    await settle(8);

    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t turn on claiming.");
  });

  test("claim switch 409 heads_unsettled and 503 revert to server value and show save-failed alert", async () => {
    for (const [status, errorCode] of [
      [409, "heads_unsettled"],
      [503, "source_unavailable"],
    ] as const) {
      dispose?.();
      document.body.replaceChildren();
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/pirate-names/operator/tlds") {
          return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
        }
        if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
          return jsonResponse(makeClaims({ claimsEnabled: false, version: 4001 }));
        }
        if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
          return jsonResponse({ error: errorCode }, status);
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
      const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });
      const sw = findSwitch(host);
      sw.click();
      await settle(8);

      expect(sw.checked).toBe(false);
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");
    }
  });

  test("lost POST answer reads first without auto-reposting: matching -> done, non-matching -> revert + alert", async () => {
    // Case A: server committed before network dropped -> read shows picked value -> done with no alert, POST count === 1
    let serverClaims = false;
    let postCount = 0;
    const fetchMatch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: serverClaims })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: serverClaims, version: serverClaims ? 5002 : 5001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        postCount += 1;
        serverClaims = true;
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientA = createOperatorNamesClient({ fetch: fetchMatch, csrfToken: "tok" });
    const hostA = await mountPage({ client: clientA, initialView: { page: "tld", tld: "harbor" } });
    const swA = findSwitch(hostA);
    swA.click();
    await settle(10);

    expect(postCount).toBe(1);
    expect(swA.checked).toBe(true);
    expect(hostA.querySelector('[role="alert"]')).toBeNull();

    // Case B: server did not commit -> read shows old value -> revert + "Couldn’t save. Try again.", POST count === 1
    dispose?.();
    document.body.replaceChildren();
    let postCountB = 0;
    const fetchRevert = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 5001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        postCountB += 1;
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientB = createOperatorNamesClient({ fetch: fetchRevert, csrfToken: "tok" });
    const hostB = await mountPage({ client: clientB, initialView: { page: "tld", tld: "harbor" } });
    const swB = findSwitch(hostB);
    swB.click();
    await settle(10);

    expect(postCountB).toBe(1);
    expect(swB.checked).toBe(false);
    expect(hostB.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");
  });

  test("turning OFF succeeds even when chain/sales read is unavailable", async () => {
    let serverClaims = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({
              claimsEnabled: serverClaims,
              authorityStatus: "unknown",
              salesEnabled: null,
              countsKnown: false,
              activeCount: null,
            }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(
          makeClaims({
            claimsEnabled: serverClaims,
            salesEnabled: null,
            salesHeadAgreement: "unavailable",
            pricingState: "unknown",
            version: 6001,
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { claimsEnabled: boolean; reviewedVersion: number };
        expect(body).toEqual({ claimsEnabled: false, reviewedVersion: 6001 });
        serverClaims = false;
        return jsonResponse({
          claimsEnabled: false,
          changed: true,
          version: 6002,
          enrollmentEpoch: 1,
          salesEnabled: null,
          existingClaimsPreserved: true,
          auditId: "audit-off",
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });
    const sw = findSwitch(host);
    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(false);

    sw.click();
    await settle(8);

    expect(sw.checked).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  test("later read failure keeps displayed state, marks readOwed, retries with backoff, and recovers", async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        listCalls += 1;
        if (listCalls === 1) {
          return jsonResponse({ tlds: [makeSummary({ activeCount: 10 })] });
        }
        if (listCalls === 2) {
          return jsonResponse({ error: "operator_read_unavailable" }, 503);
        }
        return jsonResponse({ tlds: [makeSummary({ activeCount: 11 })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(makeRecords());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({
      client,
      initialView: { page: "records", tld: "harbor" },
      retryBaseMs: 100,
      maxRetryMs: 400,
    });

    // Initial records loaded
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");

    // Click Check -> fails (call #2), but displayed records stay visible and readOwed retries
    findButtonByText(host, /^Check$/u).click();
    await settle();
    expect(listCalls).toBe(2);
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");
    expect(host.textContent).not.toContain("Couldn’t load usernames");

    // Advance backoff timer -> retries (call #3) and succeeds
    await vi.advanceTimersByTimeAsync(120);
    await settle();
    expect(listCalls).toBe(3);
  });

  test("invalidated out-of-order read never overwrites newer state", async () => {
    let callNumber = 0;
    let resolveSlowRead!: (response: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        callNumber += 1;
        if (callNumber === 1) {
          return jsonResponse({ tlds: [makeSummary({ activeCount: 10 })] });
        }
        if (callNumber === 2) {
          // Slow read triggered when opening records
          return new Promise<Response>((resolve) => {
            resolveSlowRead = resolve;
          });
        }
        // Newer follow-up read
        return jsonResponse({ tlds: [makeSummary({ activeCount: 99 })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        const expectedText = callNumber === 2 ? "ns1.stale. 192.0.2.1" : "ns1.fresh. 203.0.113.9";
        return jsonResponse(
          makeRecords({
            records: [{ type: "GLUE4", expected: expectedText, found: [expectedText], status: "ok" }],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, initialView: { page: "records", tld: "harbor" } });
    expect(host.textContent).toContain("ns1.fresh. 203.0.113.9");

    // Start slow read (#2)
    findButtonByText(host, /^Check$/u).click();
    await settle(2);
    expect(callNumber).toBe(2);

    // Trigger invalidating read (#3) while #2 is still in flight
    findButtonByText(host, /^Check$/u).click();
    await settle(2);

    // Resolve slow read #2 with stale data -> must be dropped and trigger #3
    resolveSlowRead(jsonResponse({ tlds: [makeSummary({ activeCount: 1 })] }));
    await settle(10);

    expect(callNumber).toBe(3);
    expect(host.textContent).toContain("ns1.fresh. 203.0.113.9");
    expect(host.textContent).not.toContain("ns1.stale. 192.0.2.1");
  });
});
