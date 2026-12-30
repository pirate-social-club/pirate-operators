// Behavioral component tests for Track Q2a: ManageTldsPage + createOperatorNamesClient.
// Exercises the real Solid component against simulated same-origin /api/pirate-names/operator/* responses
// using exact server wire shapes from services/pirate-operator-names-read-api.ts and
// services/pirate-operator-claims-api.ts.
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
  deriveOperatorTldState,
  toListTldStatus,
  toRecordsRowStatus,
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

  test("maps TLD states with unknown priority, recordsStatus+confirmations, unknown counts, omitted sales, and emoji forms", async () => {
    // Pure state priority checks:
    // 1. toRecordsRowStatus depends ONLY on recordsStatus + confirmations (never overridden by authorityStatus)
    expect(toRecordsRowStatus({ recordsStatus: "ok", confirmations: 12 })).toBe("working");
    expect(toRecordsRowStatus({ recordsStatus: "missing", confirmations: 12 })).toBe("not-working");
    expect(toRecordsRowStatus({ recordsStatus: "unknown", confirmations: 12 })).toBe("unknown");
    expect(toRecordsRowStatus({ recordsStatus: "ok", confirmations: 2 })).toBe("confirming");
    // 2. toListTldStatus checks confirmed failures (wrong/missing records OR paused/expired authority) BEFORE unknown
    expect(toListTldStatus({ recordsStatus: "missing", authorityStatus: "unknown", confirmations: 12 })).toBe(
      "not-working",
    );
    expect(toListTldStatus({ recordsStatus: "unknown", authorityStatus: "paused", confirmations: 12 })).toBe(
      "not-working",
    );
    expect(toListTldStatus({ recordsStatus: "ok", authorityStatus: "paused", confirmations: 12 })).toBe("not-working");
    expect(toListTldStatus({ recordsStatus: "ok", authorityStatus: "expired", confirmations: 12 })).toBe("not-working");
    // 3. When no confirmed failure is present, unknown records or failed chain read => "unknown", NEVER "not-working"
    expect(toListTldStatus({ recordsStatus: "ok", authorityStatus: "unknown", confirmations: 12 })).toBe("unknown");
    expect(toListTldStatus({ recordsStatus: "unknown", authorityStatus: "open", confirmations: 12 })).toBe("unknown");
    expect(deriveOperatorTldState({ recordsStatus: "ok", confirmations: 12 })).toBe("working");

    const requestedUrls: string[] = [];
    const fogSummary = makeSummary({
      tld: "fog",
      displayTld: "fog",
      recordsStatus: "ok",
      authorityStatus: "unknown", // failed chain read => list is unknown (NEVER not-working), records row stays Correct
      confirmations: 12,
      countsKnown: false,
      activeCount: null, // => omit claimed ("Couldn’t check", never 0)
    });
    const tlds: OperatorTldSummary[] = [
      makeSummary({
        tld: "xn--e28h",
        displayTld: "😀",
        claimsEnabled: true,
        salesEnabled: false, // Must be omitted in Q2a even when !== claimsEnabled
        recordsStatus: "ok",
        authorityStatus: "paused", // OK records remain "working"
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
      fogSummary,
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds });
      }
      if (url === "/api/pirate-names/operator/tlds/fog") {
        return jsonResponse(fogSummary);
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

    // Open emoji TLD (authorityStatus: "paused", recordsStatus: "ok") ->
    // requests use wire TLD `xn--e28h`, sales row is omitted, detail shows "Claiming is paused." and Correct records row
    findButtonByText(host, /^\.😀/u).click();
    await settle();
    expect(requestedUrls).toContain("/api/pirate-names/operator/tlds/xn--e28h/claims-enabled");
    expect(host.textContent).not.toContain("Paid names are off");
    expect(host.textContent).not.toContain("Paid names are on");
    expect(host.textContent).toContain("7");
    expect(host.textContent).toContain("Claiming is paused.");
    expect(host.querySelector('[aria-label="Correct"]')).toBeTruthy();

    // Mount directly on `fog` -> OK records still show Correct even when authorityStatus is unknown,
    // and Claimed shows "Couldn’t check" (never "0")
    dispose?.();
    document.body.replaceChildren();
    const fogHost = await mountPage({ client, initialView: { page: "tld", tld: "fog" } });
    expect(fogHost.querySelector('[aria-label="Correct"]')).toBeTruthy();
    expect(fogHost.textContent).not.toContain("Not working");
    const claimedRow = [...fogHost.querySelectorAll("li")].find((li) => li.textContent?.includes("Claimed"));
    expect(claimedRow?.textContent).toContain("Couldn’t check");
    expect(claimedRow?.textContent).not.toMatch(/Claimed\s*0/u);
  });

  test("maps Handshake record rows: matching ok, differing found, missing, confirmed extra DS, and never removes unknown DS", async () => {
    // Part A: confirmed extra DS (status === "wrong", expected === null) -> shows "Remove this one"
    const fetchWrong = vi.fn(async (input: RequestInfo | URL) => {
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

    const clientWrong = createOperatorNamesClient({ fetch: fetchWrong });
    const hostWrong = await mountPage({ client: clientWrong, initialView: { page: "records", tld: "harbor" } });

    expect(hostWrong.textContent).toContain("The marked records are wrong.");
    expect(hostWrong.querySelector('button[aria-label="Copy TXT"]')).toBeTruthy();
    expect(hostWrong.textContent).toContain("ns1.harbor. 203.0.113.7");
    expect(hostWrong.textContent).toContain("Now ns1.harbor. 198.51.100.4");
    expect(hostWrong.querySelector('button[aria-label="Copy GLUE4"]')).toBeTruthy();
    expect(hostWrong.textContent).toContain("Missing");
    expect(hostWrong.textContent).toContain("41712 13 2 deadbeef");
    expect(hostWrong.textContent).toContain("Remove this one");
    expect(hostWrong.querySelector('button[aria-label="Copy DS"]')).toBeNull();

    // Part B: unknown DS (status === "unknown", expected === null, found non-empty) -> MUST NOT advise "Remove this one"
    dispose?.();
    document.body.replaceChildren();
    const fetchUnknown = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ recordsStatus: "unknown" })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(
          makeRecords({
            recordsStatus: "unknown",
            records: [
              {
                type: "TXT",
                expected: "names-v5=ok-binding",
                found: ["names-v5=ok-binding"],
                status: "ok",
              },
              {
                type: "DS",
                expected: null,
                found: ["41712 13 2 livekey"],
                status: "unknown",
              },
            ],
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientUnknown = createOperatorNamesClient({ fetch: fetchUnknown });
    const hostUnknown = await mountPage({ client: clientUnknown, initialView: { page: "records", tld: "harbor" } });
    expect(hostUnknown.textContent).toContain("Couldn’t check the records.");
    expect(hostUnknown.textContent).toContain("41712 13 2 livekey");
    expect(hostUnknown.textContent).not.toContain("Not ready yet");
    expect(hostUnknown.textContent).not.toContain("Remove this one");
    expect(hostUnknown.querySelector('button[aria-label="Copy DS"]')).toBeNull();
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

    sw.click();
    await settle(4);
    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(true);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]!.credentials).toBe("same-origin");
    expect(postCalls[0]!.headers["x-csrf-token"]).toBe("csrf-secret-123");
    expect(postCalls[0]!.headers["content-type"]).toBe("application/json");
    expect(postCalls[0]!.body).toEqual({ claimsEnabled: true, reviewedVersion: 1001 });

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
    await settle();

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
    await settle();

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
    await settle();

    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t turn on claiming.");
  });

  test("claim switch 409 heads_unsettled reverts immediately; 503 is treated as lost answer (saved -> no alert, unsaved -> revert + alert)", async () => {
    // 409 heads_unsettled -> immediate revert + "Couldn’t save. Try again."
    const fetchUnsettled = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 4001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "heads_unsettled" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientUnsettled = createOperatorNamesClient({ fetch: fetchUnsettled, csrfToken: "tok" });
    const hostUnsettled = await mountPage({ client: clientUnsettled, initialView: { page: "tld", tld: "harbor" } });
    const swUnsettled = findSwitch(hostUnsettled);
    swUnsettled.click();
    await settle();
    expect(swUnsettled.checked).toBe(false);
    expect(hostUnsettled.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");

    // 503 where save DID land before proxy timeout -> reads first, matches picked value, NO alert, never double-posts
    dispose?.();
    document.body.replaceChildren();
    let serverClaims = false;
    let postCount = 0;
    const fetch503Saved = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: serverClaims })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: serverClaims, version: serverClaims ? 4002 : 4001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        postCount += 1;
        serverClaims = true;
        return jsonResponse({ error: "claim_service_unavailable" }, 503);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client503Saved = createOperatorNamesClient({ fetch: fetch503Saved, csrfToken: "tok" });
    const host503Saved = await mountPage({ client: client503Saved, initialView: { page: "tld", tld: "harbor" } });
    const sw503Saved = findSwitch(host503Saved);
    sw503Saved.click();
    await settle();
    expect(postCount).toBe(1);
    expect(sw503Saved.checked).toBe(true);
    expect(host503Saved.querySelector('[role="alert"]')).toBeNull();

    // 503 where save did NOT land -> reads first, reverts + "Couldn’t save. Try again."
    dispose?.();
    document.body.replaceChildren();
    const fetch503Unsaved = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 4001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "claim_service_unavailable" }, 503);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client503Unsaved = createOperatorNamesClient({ fetch: fetch503Unsaved, csrfToken: "tok" });
    const host503Unsaved = await mountPage({ client: client503Unsaved, initialView: { page: "tld", tld: "harbor" } });
    const sw503Unsaved = findSwitch(host503Unsaved);
    sw503Unsaved.click();
    await settle();
    expect(sw503Unsaved.checked).toBe(false);
    expect(host503Unsaved.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");
  });

  test("lost POST answer reads first without auto-reposting: matching -> done, non-matching -> revert + alert", async () => {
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
    await settle();

    expect(postCount).toBe(1);
    expect(swA.checked).toBe(true);
    expect(hostA.querySelector('[role="alert"]')).toBeNull();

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
    await settle();

    expect(postCountB).toBe(1);
    expect(swB.checked).toBe(false);
    expect(hostB.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");
  });

  test("stalled response body after immediate headers aborts at timeoutMs, releases reader, and never double-posts", async () => {
    vi.useFakeTimers();
    let postCount = 0;
    let getCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        getCount += 1;
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 7001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        postCount += 1;
        // Immediate 200 headers, body never arrives
        return {
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        } as unknown as Response;
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok", timeoutMs: 200 });
    const host = await mountPage({ client, initialView: { page: "tld", tld: "harbor" } });
    const sw = findSwitch(host);
    expect(getCount).toBe(1);

    sw.click();
    await settle(6);
    expect(postCount).toBe(1);
    expect(sw.disabled).toBe(true);

    // Advance past timeoutMs -> stalled body aborts cleanly, reads fresh state, never sends a second POST
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    expect(postCount).toBe(1);
    expect(getCount).toBeGreaterThanOrEqual(2);
    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save. Try again.");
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
    await settle();

    expect(sw.checked).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  test("selected TLD retiring on refresh returns cleanly to remaining active TLD list without blanking", async () => {
    let harborRetired = false;
    const onViewChange = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", retired: harborRetired }),
            makeSummary({ tld: "lights", displayTld: "lights", retired: false, activeCount: 9 }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims({ tld: "harbor" }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(makeRecords({ tld: "harbor", displayTld: "harbor" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, onViewChange });

    // Navigate from list -> harbor detail -> harbor records
    findButtonByText(host, /^\.harbor/u).click();
    await settle();
    findButtonByText(host, /Handshake records/u).click();
    await settle();
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");

    // Harbor retires; click Check -> cleanly returns to active list showing .lights (never blank)
    harborRetired = true;
    findButtonByText(host, /^Check$/u).click();
    await settle();

    expect(host.textContent).toContain(".lights");
    expect(host.textContent).not.toContain(".harbor");
    expect(onViewChange).toHaveBeenLastCalledWith({ page: "list" });
  });

  test("mixed 503 + 403 sibling reads and 403 csrf_failed POST both clear data and exit to not-found", async () => {
    // Case A: mixed 503 (records) + 403 (claims-enabled) during records refresh -> 403 wins, clears names
    const onNotFoundA = vi.fn();
    let refreshAttempt = 0;
    const fetchMixed = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        refreshAttempt += 1;
        return jsonResponse({ tlds: [makeSummary()] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        if (refreshAttempt >= 2) {
          // Resolves slightly after 503
          await Promise.resolve();
          return jsonResponse({ error: "forbidden" }, 403);
        }
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        if (refreshAttempt >= 2) {
          return jsonResponse({ error: "operator_read_unavailable" }, 503);
        }
        return jsonResponse(makeRecords());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientA = createOperatorNamesClient({ fetch: fetchMixed });
    const hostA = await mountPage({
      client: clientA,
      initialView: { page: "records", tld: "harbor" },
      onNotFound: onNotFoundA,
    });
    expect(hostA.textContent).toContain("ns1.harbor. 203.0.113.7");

    findButtonByText(hostA, /^Check$/u).click();
    await settle();
    expect(onNotFoundA).toHaveBeenCalledTimes(1);
    expect(hostA.textContent).toContain("Page not found");
    expect(hostA.textContent).not.toContain("ns1.harbor");

    // Case B: POST /claims-enabled returns 403 csrf_failed -> clears data and exits to not-found
    dispose?.();
    document.body.replaceChildren();
    const onNotFoundB = vi.fn();
    const fetchCsrf = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 8001 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "csrf_failed" }, 403);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientB = createOperatorNamesClient({ fetch: fetchCsrf, csrfToken: "bad" });
    const hostB = await mountPage({
      client: clientB,
      initialTld: "harbor",
      onNotFound: onNotFoundB,
    });
    findSwitch(hostB).click();
    await settle();

    expect(onNotFoundB).toHaveBeenCalledTimes(1);
    expect(hostB.textContent).toContain("Page not found");
    expect(hostB.textContent).not.toContain("Members can claim");
  });

  test("later read failure keeps displayed state, marks readOwed, retries with growing backoff, and recovers", async () => {
    vi.useFakeTimers();
    let getCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        getCalls += 1;
        if (getCalls === 1) {
          return jsonResponse({ tlds: [makeSummary({ activeCount: 10 })] });
        }
        if (getCalls === 2 || getCalls === 3) {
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

    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");

    // Click Check -> fails (call #2), displayed records stay visible and readOwed schedules 100ms pause
    findButtonByText(host, /^Check$/u).click();
    await settle();
    expect(getCalls).toBe(2);
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");
    expect(host.textContent).not.toContain("Couldn’t load usernames");

    // First backoff (100ms) -> call #3 fails, schedules growing 200ms pause
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(getCalls).toBe(3);

    // At +100ms (still before 200ms) -> no premature retry
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(getCalls).toBe(3);

    // At +200ms total -> call #4 succeeds and clears readOwed
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(getCalls).toBe(4);
  });

  test("invalidated out-of-order read never renders stale data even while replacement run is still pending", async () => {
    let callNumber = 0;
    let resolveSlowRead!: (response: Response) => void;
    let resolveReplacementRead!: (response: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        callNumber += 1;
        if (callNumber === 1) {
          return jsonResponse({ tlds: [makeSummary({ activeCount: 10 })] });
        }
        if (callNumber === 2) {
          return new Promise<Response>((resolve) => {
            resolveSlowRead = resolve;
          });
        }
        return new Promise<Response>((resolve) => {
          resolveReplacementRead = resolve;
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        const expectedText =
          callNumber === 1
            ? "ns1.initial. 203.0.113.1"
            : callNumber === 2
              ? "ns1.stale. 192.0.2.1"
              : "ns1.fresh. 203.0.113.9";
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
    expect(host.textContent).toContain("ns1.initial. 203.0.113.1");

    // Start slow read (#2)
    findButtonByText(host, /^Check$/u).click();
    await settle(4);
    expect(callNumber).toBe(2);

    // Trigger invalidating read (#3) while #2 is still in flight
    findButtonByText(host, /^Check$/u).click();
    await settle(4);

    // Resolve slow read #2 with stale data while #3 is STILL pending -> stale data MUST NOT appear
    resolveSlowRead(jsonResponse({ tlds: [makeSummary({ activeCount: 1 })] }));
    await settle();
    expect(callNumber).toBe(3);
    expect(host.textContent).toContain("ns1.initial. 203.0.113.1");
    expect(host.textContent).not.toContain("ns1.stale. 192.0.2.1");

    // Now resolve replacement #3 -> fresh data renders cleanly
    resolveReplacementRead(jsonResponse({ tlds: [makeSummary({ activeCount: 99 })] }));
    await settle();
    expect(host.textContent).toContain("ns1.fresh. 203.0.113.9");
    expect(host.textContent).not.toContain("ns1.stale. 192.0.2.1");
  });

  test("navigating to Handshake records right after toggling does not abort the in-flight claim-switch POST", async () => {
    let serverClaims = true;
    let postAborted = false;
    let resolvePost!: (response: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: serverClaims })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: serverClaims, version: serverClaims ? 1101 : 1102 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(makeRecords());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        init.signal?.addEventListener("abort", () => {
          postAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const [view, setView] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => <ManageTldsPage client={client} view={view()} onViewChange={setView} />,
      host,
    );
    await settle();

    // Toggle switch off, then immediately tap Handshake records while POST is in flight
    findSwitch(host).click();
    await settle(4);
    findButtonByText(host, /Handshake records/u).click();
    await settle();
    expect(postAborted).toBe(false);
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");

    // Let POST finish while on records page
    serverClaims = false;
    resolvePost(
      jsonResponse({
        claimsEnabled: false,
        changed: true,
        version: 1102,
        enrollmentEpoch: 1,
        salesEnabled: true,
        existingClaimsPreserved: true,
      }),
    );
    await settle();
    expect(postAborted).toBe(false);

    // Navigate back to TLD page -> shows saved off state
    setView({ page: "tld", tld: "harbor" });
    await settle();
    expect(findSwitch(host).checked).toBe(false);
  });

  test("controlled view works inside ManagementShell so Back navigates records -> TLD -> list", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ tld: "harbor", displayTld: "harbor" })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(makeRecords());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const USERNAMES = "usernames" as ManagementSection;
    const GROUPS = [{ label: "Community", items: [{ id: USERNAMES, label: "Usernames" }] }] as const;
    const client = createOperatorNamesClient({ fetch: fetchMock });

    const [view, setView] = createSignal<ManageTldsView>({ page: "list" });
    const back = () => {
      const current = view();
      if (current.page === "records") setView({ page: "tld", tld: current.tld });
      else if (current.page === "tld") setView({ page: "list" });
    };

    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => (
        <ManagementShell
          communityId="harbor-collective"
          communityName="Harbor Collective"
          groups={GROUPS}
          active={USERNAMES}
          title={
            view().page === "list"
              ? undefined
              : view().page === "records"
                ? "Handshake records"
                : `.${(view() as { readonly tld: string }).tld}`
          }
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

    // List -> TLD -> Records
    findButtonByText(host, /^\.harbor/u).click();
    await settle();
    expect(view()).toEqual({ page: "tld", tld: "harbor" });
    findButtonByText(host, /Handshake records/u).click();
    await settle();
    expect(view()).toEqual({ page: "records", tld: "harbor" });

    // ManagementShell Back button: Records -> TLD -> List
    const backButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
    expect(backButton()).toBeTruthy();
    backButton()!.click();
    await settle();
    expect(view()).toEqual({ page: "tld", tld: "harbor" });
    expect(findSwitch(host)).toBeTruthy();

    backButton()!.click();
    await settle();
    expect(view()).toEqual({ page: "list" });
    expect(host.textContent).toContain(".harbor");
  });

  test("records page shows Loading until first answer, Couldn’t check the records after failed read, and busy state while checking", async () => {
    let recordsCall = 0;
    let resolvePendingRecords!: (response: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary()] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        recordsCall += 1;
        return new Promise<Response>((resolve) => {
          resolvePendingRecords = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client });

    // Open TLD -> open Handshake records -> shows "Loading…" while first records read is pending
    findButtonByText(host, /^\.harbor/u).click();
    await settle();
    findButtonByText(host, /Handshake records/u).click();
    await settle(6);
    expect(recordsCall).toBe(1);
    expect(host.textContent).toContain("Loading…");
    expect(host.querySelector('ul[aria-label="Handshake records"]')).toBeNull();

    // First records read fails -> shows "Couldn’t check the records." and Check button (never an empty list)
    resolvePendingRecords(jsonResponse({ error: "operator_read_unavailable" }, 503));
    await settle();
    expect(host.textContent).toContain("Couldn’t check the records.");
    expect(host.querySelector('ul[aria-label="Handshake records"]')).toBeNull();

    // Click Check -> button enters busy state ("Checking…", disabled, aria-busy="true") while running
    const checkBtn = findButtonByText(host, /^Check$/u);
    checkBtn.click();
    await settle();
    expect(recordsCall).toBe(2);
    const busyBtn = findButtonByText(host, /^Checking…$/u);
    expect(busyBtn.disabled).toBe(true);
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");

    // Resolve Check -> records render cleanly
    resolvePendingRecords(jsonResponse(makeRecords()));
    await settle();
    expect(host.textContent).toContain("ns1.harbor. 203.0.113.7");
    expect(host.textContent).not.toContain("Checking…");
  });

  test("403 headers with stalled body exit immediately without lost-answer recovery, and 403 sibling immediately aborts hanging sibling", async () => {
    // Part A: POST returns 403 headers with a body that never resolves -> exits immediately to not-found, no follow-up GET
    const onNotFoundPost = vi.fn();
    let getAfterPost = 0;
    let postSent = false;
    const fetchStalled403Post = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (postSent && init?.method === "GET") getAfterPost += 1;
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ claimsEnabled: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ claimsEnabled: false, version: 9101 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        postSent = true;
        return {
          ok: false,
          status: 403,
          text: () => new Promise<string>(() => {}),
        } as unknown as Response;
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientPost = createOperatorNamesClient({ fetch: fetchStalled403Post, csrfToken: "tok", timeoutMs: 10_000 });
    const hostPost = await mountPage({ client: clientPost, initialTld: "harbor", onNotFound: onNotFoundPost });
    findSwitch(hostPost).click();
    await settle();
    expect(onNotFoundPost).toHaveBeenCalledTimes(1);
    expect(getAfterPost).toBe(0);
    expect(hostPost.textContent).toContain("Page not found");

    // Part B: one sibling returns 403 while another sibling hangs -> immediately aborts hanging sibling and exits to not-found
    dispose?.();
    document.body.replaceChildren();
    const onNotFoundSibling = vi.fn();
    let recordsAborted = false;
    let attempt = 0;
    const fetchHangingSibling = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        attempt += 1;
        return jsonResponse({ tlds: [makeSummary()] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        if (attempt >= 2) {
          return jsonResponse({ error: "forbidden" }, 403);
        }
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        if (attempt >= 2) {
          return new Promise<Response>(() => {
            init?.signal?.addEventListener("abort", () => {
              recordsAborted = true;
            });
          });
        }
        return jsonResponse(makeRecords());
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientSibling = createOperatorNamesClient({ fetch: fetchHangingSibling, timeoutMs: 10_000 });
    const hostSibling = await mountPage({
      client: clientSibling,
      initialView: { page: "records", tld: "harbor" },
      onNotFound: onNotFoundSibling,
    });
    expect(hostSibling.textContent).toContain("ns1.harbor. 203.0.113.7");

    findButtonByText(hostSibling, /^Check$/u).click();
    await settle();
    expect(recordsAborted).toBe(true);
    expect(onNotFoundSibling).toHaveBeenCalledTimes(1);
    expect(hostSibling.textContent).toContain("Page not found");
    expect(hostSibling.textContent).not.toContain("ns1.harbor");
  });

  test("direct entry on retired or missing TLD (in list or mid-read 409/404) transitions cleanly to list or NoTld", async () => {
    // Part A: retired in listTlds -> returns to remaining active list
    const onViewChangeRetired = vi.fn();
    const fetchRetired = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", retired: true }),
            makeSummary({ tld: "lights", displayTld: "lights", retired: false, activeCount: 3 }),
          ],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientRetired = createOperatorNamesClient({ fetch: fetchRetired });
    const hostRetired = await mountPage({
      client: clientRetired,
      initialView: { page: "tld", tld: "harbor" },
      onViewChange: onViewChangeRetired,
    });
    expect(hostRetired.textContent).toContain(".lights");
    expect(hostRetired.textContent).not.toContain(".harbor");
    expect(onViewChangeRetired).toHaveBeenLastCalledWith({ page: "list" });

    // Part B: retires between listTlds and claims-enabled (409 tld_retired) with no other active TLDs -> NoTld
    dispose?.();
    document.body.replaceChildren();
    const onViewChangeMidRead = vi.fn();
    const fetchMidRead = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ tld: "harbor", retired: false })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse({ error: "tld_retired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientMidRead = createOperatorNamesClient({ fetch: fetchMidRead });
    const hostMidRead = await mountPage({
      client: clientMidRead,
      initialView: { page: "tld", tld: "harbor" },
      onViewChange: onViewChangeMidRead,
    });
    expect(hostMidRead.textContent).toContain("Add a Handshake TLD first");
    expect(onViewChangeMidRead).toHaveBeenLastCalledWith({ page: "list" });

    // Part C: 404 tld_not_found mid-read -> drops missing TLD and shows remaining active list
    dispose?.();
    document.body.replaceChildren();
    const onViewChangeMissing = vi.fn();
    const fetchMissing = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "ghost", displayTld: "ghost" }),
            makeSummary({ tld: "lights", displayTld: "lights", activeCount: 3 }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/ghost/claims-enabled") {
        return jsonResponse({ error: "tld_not_found" }, 404);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientMissing = createOperatorNamesClient({ fetch: fetchMissing });
    const hostMissing = await mountPage({
      client: clientMissing,
      initialView: { page: "tld", tld: "ghost" },
      onViewChange: onViewChangeMissing,
    });
    expect(hostMissing.textContent).toContain(".lights");
    expect(hostMissing.textContent).not.toContain(".ghost");
    expect(onViewChangeMissing).toHaveBeenLastCalledWith({ page: "list" });
  });

  test("200 records response with empty records array and recordsStatus unknown shows unavailable check state instead of empty list", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({ tlds: [makeSummary({ recordsStatus: "unknown" })] });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims());
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(makeRecords({ records: [], recordsStatus: "unknown" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const host = await mountPage({ client, initialView: { page: "records", tld: "harbor" } });

    expect(host.textContent).toContain("Couldn’t check the records.");
    expect(host.querySelector('ul[aria-label="Handshake records"]')).toBeNull();
    expect(findButtonByText(host, /^Check$/u)).toBeTruthy();
  });

  test("disables TLD B switch while TLD A claim-switch POST is in flight, then re-enables once settled", async () => {
    let resolvePostA!: (response: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: false }),
            makeSummary({ tld: "lights", displayTld: "lights", claimsEnabled: true }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: false, version: 1201 }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "lights", claimsEnabled: true, version: 1301 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolvePostA = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const [view, setView] = createSignal<ManageTldsView>({ page: "list" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();

    // Open harbor and start slow POST
    findButtonByText(host, /^\.harbor/u).click();
    await settle();
    findSwitch(host).click();
    await settle(4);

    // Navigate to lights while harbor's POST is still in flight -> lights's switch MUST be disabled
    setView({ page: "tld", tld: "lights" });
    await settle();
    expect(findSwitch(host).disabled).toBe(true);

    // Settle harbor's POST -> lights's switch becomes usable again
    resolvePostA(
      jsonResponse({
        claimsEnabled: true,
        changed: true,
        version: 1202,
        enrollmentEpoch: 1,
        salesEnabled: true,
        existingClaimsPreserved: true,
      }),
    );
    await settle();
    expect(findSwitch(host).disabled).toBe(false);
  });

  test("controlled navigation from TLD A records to TLD B records never displays TLD A records while loading or on failure", async () => {
    let resolveLights!: (response: Response) => void;
    let listCall = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        listCall += 1;
        if (listCall === 1) {
          return jsonResponse({
            tlds: [
              makeSummary({ tld: "harbor", displayTld: "harbor" }),
              makeSummary({ tld: "lights", displayTld: "lights" }),
            ],
          });
        }
        return new Promise<Response>((resolve) => {
          resolveLights = resolve;
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled") {
        return jsonResponse(makeClaims({ tld: "harbor" }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/records") {
        return jsonResponse(
          makeRecords({
            tld: "harbor",
            displayTld: "harbor",
            records: [{ type: "GLUE4", expected: "ns1.harbor-only. 203.0.113.7", found: ["ns1.harbor-only. 203.0.113.7"], status: "ok" }],
          }),
        );
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" || url === "/api/pirate-names/operator/tlds/lights/records") {
        return jsonResponse({ error: "operator_read_unavailable" }, 503);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock });
    const [view, setView] = createSignal<ManageTldsView>({ page: "records", tld: "harbor" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={client} view={view()} onViewChange={setView} />, host);
    await settle();
    expect(host.textContent).toContain("ns1.harbor-only. 203.0.113.7");

    // Switch controlled view to lights while lights read is pending -> harbor records MUST disappear immediately
    setView({ page: "records", tld: "lights" });
    await settle(6);
    expect(host.textContent).toContain("Loading…");
    expect(host.textContent).not.toContain("ns1.harbor-only");

    // Lights read fails -> shows "Couldn’t check the records." and STILL never shows harbor records
    resolveLights(jsonResponse({ error: "operator_read_unavailable" }, 503));
    await settle();
    expect(host.textContent).toContain("Couldn’t check the records.");
    expect(host.textContent).not.toContain("ns1.harbor-only");
  });

  test("overlapping POST 403 aborts pending list GET, prevents subsequent claims/records GETs, and invokes onNotFound once", async () => {
    const onNotFound = vi.fn();
    let listCallCount = 0;
    let listAborted = false;
    let post403Sent = false;
    let requestsAfter403 = 0;
    let resolvePendingList!: (response: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (post403Sent) {
        requestsAfter403 += 1;
      }
      if (url === "/api/pirate-names/operator/tlds") {
        listCallCount += 1;
        if (listCallCount === 1) {
          return jsonResponse({ tlds: [makeSummary({ tld: "harbor", claimsEnabled: false })] });
        }
        return new Promise<Response>((resolve) => {
          resolvePendingList = resolve;
          init?.signal?.addEventListener("abort", () => {
            listAborted = true;
          });
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: false, version: 1501 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        post403Sent = true;
        return jsonResponse({ error: "forbidden" }, 403);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createOperatorNamesClient({ fetch: fetchMock, csrfToken: "tok" });
    const [view, setView] = createSignal<ManageTldsView>({ page: "list" });
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(
      () => <ManageTldsPage client={client} view={view()} onViewChange={setView} onNotFound={onNotFound} />,
      host,
    );
    await settle();

    // Open harbor -> triggers listCallCount === 2 which hangs; seed gives us harbor switch,
    // wait for harbor claims-enabled? First let call 2 succeed so claims version is loaded,
    // then start call 3 (pending list GET) overlapping with POST 403!
    findButtonByText(host, /^\.harbor/u).click();
    await settle(4);
    resolvePendingList(jsonResponse({ tlds: [makeSummary({ tld: "harbor", claimsEnabled: false })] }));
    await settle();

    // Now trigger another list GET (call 3) by switching to list & back? Even simpler:
    // toggle switch (POST 403) while a pending list GET (call 3) is active via controlled view!
    setView({ page: "records", tld: "harbor" });
    await settle(4);
    setView({ page: "tld", tld: "harbor" });
    await settle(4);
    expect(listCallCount).toBeGreaterThanOrEqual(3);

    // Click switch -> POST returns 403 while call 3's GET /tlds is still pending
    findSwitch(host).click();
    await settle();

    expect(listAborted).toBe(true);
    expect(onNotFound).toHaveBeenCalledTimes(1);

    // Even if the pending GET /tlds resolves after 403, ZERO subsequent claims/records GETs are issued
    resolvePendingList(jsonResponse({ tlds: [makeSummary({ tld: "harbor", claimsEnabled: false })] }));
    await settle();

    expect(requestsAfter403).toBe(0);
    expect(onNotFound).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Page not found");
  });

  test("POST 409 tld_retired and 404 tld_not_found immediately remove the gone TLD even if follow-up list read fails, while preserving navigation to another TLD", async () => {
    // Part A: POST 409 tld_retired with failing 503 follow-up list read -> returns to list with only .lights (no harbor switch)
    let listCallsA = 0;
    const onViewChangeA = vi.fn();
    const fetchRetired = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        listCallsA += 1;
        if (listCallsA >= 2) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: false }),
            makeSummary({ tld: "lights", displayTld: "lights", claimsEnabled: true, activeCount: 5 }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: false, version: 1601 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "tld_retired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientA = createOperatorNamesClient({ fetch: fetchRetired, csrfToken: "tok" });
    const hostA = await mountPage({
      client: clientA,
      initialView: { page: "tld", tld: "harbor" },
      onViewChange: onViewChangeA,
    });
    findSwitch(hostA).click();
    await settle();

    expect(onViewChangeA).toHaveBeenLastCalledWith({ page: "list" });
    expect(hostA.textContent).toContain(".lights");
    expect(hostA.textContent).not.toContain(".harbor");
    expect(hostA.querySelector('input[aria-label="Members can claim"]')).toBeNull();

    // Part B: POST 404 tld_not_found on the sole TLD with failing 503 follow-up list read -> immediately shows NoTld
    dispose?.();
    document.body.replaceChildren();
    let listCallsB = 0;
    const onViewChangeB = vi.fn();
    const fetchMissing = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        listCallsB += 1;
        if (listCallsB >= 2) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse({
          tlds: [makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: false })],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: false, version: 1701 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return jsonResponse({ error: "tld_not_found" }, 404);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientB = createOperatorNamesClient({ fetch: fetchMissing, csrfToken: "tok" });
    const hostB = await mountPage({
      client: clientB,
      initialView: { page: "tld", tld: "harbor" },
      onViewChange: onViewChangeB,
    });
    findSwitch(hostB).click();
    await settle();

    expect(onViewChangeB).toHaveBeenLastCalledWith({ page: "list" });
    expect(hostB.textContent).toContain("Add a Handshake TLD first");
    expect(hostB.querySelector('input[aria-label="Members can claim"]')).toBeNull();

    // Part C: User navigates to .lights while harbor's POST is in flight, then harbor POST returns 409 tld_retired ->
    // preserves navigation on .lights, re-enables .lights switch, and removes harbor from list state
    dispose?.();
    document.body.replaceChildren();
    let listCallsC = 0;
    let resolveHarborPost!: (response: Response) => void;
    const fetchMoved = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/pirate-names/operator/tlds") {
        listCallsC += 1;
        if (listCallsC >= 3) return jsonResponse({ error: "operator_read_unavailable" }, 503);
        return jsonResponse({
          tlds: [
            makeSummary({ tld: "harbor", displayTld: "harbor", claimsEnabled: false }),
            makeSummary({ tld: "lights", displayTld: "lights", claimsEnabled: true, activeCount: 18 }),
          ],
        });
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "harbor", claimsEnabled: false, version: 1801 }));
      }
      if (url === "/api/pirate-names/operator/tlds/lights/claims-enabled" && init?.method === "GET") {
        return jsonResponse(makeClaims({ tld: "lights", claimsEnabled: true, version: 1901 }));
      }
      if (url === "/api/pirate-names/operator/tlds/harbor/claims-enabled" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveHarborPost = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const clientC = createOperatorNamesClient({ fetch: fetchMoved, csrfToken: "tok" });
    const [viewC, setViewC] = createSignal<ManageTldsView>({ page: "tld", tld: "harbor" });
    const hostC = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <ManageTldsPage client={clientC} view={viewC()} onViewChange={setViewC} />, hostC);
    await settle();

    // Start harbor POST, then navigate to lights while POST is in flight
    findSwitch(hostC).click();
    await settle(4);
    setViewC({ page: "tld", tld: "lights" });
    await settle();
    expect(findSwitch(hostC).disabled).toBe(true);

    // Harbor POST returns 409 tld_retired -> stays on lights and re-enables lights switch
    resolveHarborPost(jsonResponse({ error: "tld_retired" }, 409));
    await settle();
    expect(viewC()).toEqual({ page: "tld", tld: "lights" });
    expect(hostC.textContent).toContain("18");
    expect(findSwitch(hostC).disabled).toBe(false);
  });
});
