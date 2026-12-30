import { render } from "@solidjs/web";
import userEvent from "@testing-library/user-event";
import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ClaimHandleFlow, createMemberClaimSession } from "../src/shell/names/claim-handle-flow.tsx";
import { HandlesPage } from "../src/shell/names/handles-page.tsx";
import {
  createMemberNamesClient,
  type MemberHoldingItemV5,
  type MemberHoldingsViewV5,
  type MemberNameClaimView,
  type MemberNameMineView,
  type MemberNameQuoteView,
  type MemberNameTldsView,
} from "../src/shell/names/member-names-client.ts";
import { nameDay, nameText } from "../src/shell/names/names-locale.ts";

const RECIPIENT = "0x1111111111111111111111111111111111111111";
const RENEWAL_TOKEN = "0x2222222222222222222222222222222222222222";
const BLOCK_HASH = "0x" + "ab".repeat(32);
const REQUEST_ID = "0x" + "12".repeat(32);
const REQUEST_HASH = "0x" + "34".repeat(32);
const TX_HASH = "0x" + "56".repeat(32);
const NOW_MS = Date.UTC(2026, 11, 30, 12, 0, 0);

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeQuote(overrides: Partial<MemberNameQuoteView> = {}): MemberNameQuoteView {
  const tld = overrides.tld ?? "harbor";
  const label = overrides.label ?? "nightowl";
  return {
    schema: "pirate.v4-name-quote/1",
    tld,
    label,
    name: `${label}.${tld}`,
    shownName: overrides.shownName ?? `${label}.${tld}`,
    eligible: overrides.eligible ?? true,
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
    generation: "1",
    initialPriceAtomic: "0",
    renewalToken: RENEWAL_TOKEN,
    annualRenewalPriceAtomic: "0",
    royaltyBps: 500,
    minFreeLabelLength: 8,
    namespaceClaimsRemaining: "100",
    scopeClaimsRemaining: "10",
    blockNumber: "1000",
    blockHash: BLOCK_HASH,
    ...overrides,
  };
}

function makeClaim(overrides: Partial<MemberNameClaimView> = {}): MemberNameClaimView {
  const tld = overrides.tld ?? "harbor";
  const label = overrides.label ?? "nightowl";
  const state = overrides.state ?? "pending";
  return {
    schema: "pirate.v4-name-claim/1",
    requestId: REQUEST_ID,
    requestHash: REQUEST_HASH,
    tld,
    label,
    name: `${label}.${tld}`,
    shownName: overrides.shownName ?? `${label}.${tld}`,
    recipient: RECIPIENT,
    state,
    ...(state === "pending" ? { transactionHash: TX_HASH } : {}),
    ...(state === "consumed"
      ? {
          transactionHash: TX_HASH,
          receipt: {
            tokenId: "42",
            generation: "1",
            expiry: String(Math.floor(Date.UTC(2027, 11, 30) / 1000)),
            annualRenewalPriceAtomic: "0",
            royaltyBps: 500,
            renewalToken: RENEWAL_TOKEN,
            blockNumber: "1001",
            blockHash: BLOCK_HASH,
            transactionHash: TX_HASH,
          },
        }
      : {}),
    automaticReissueAllowed: false,
    ...overrides,
  };
}

function makeHolding(overrides: Partial<MemberHoldingItemV5> = {}): MemberHoldingItemV5 {
  const tld = overrides.tld ?? "harbor";
  const label = overrides.label ?? "nightowl";
  return {
    tld,
    label,
    name: `${label}.${tld}`,
    shownName: overrides.shownName ?? `${label}.${tld}`,
    tokenId: "1",
    generation: "1",
    owner: RECIPIENT,
    recordVersion: "1",
    status: "active",
    expiresAt: String(Math.floor(Date.UTC(2027, 11, 28) / 1000)),
    graceEndsAt: String(Math.floor(Date.UTC(2028, 0, 27) / 1000)),
    renewable: true,
    selectable: true,
    mintedKind: "free",
    isChosen: false,
    ...overrides,
  };
}

function makeHoldings(
  holdings: readonly MemberHoldingItemV5[],
  overrides: Partial<MemberHoldingsViewV5> = {},
): MemberHoldingsViewV5 {
  const chosen = holdings.find((item) => item.isChosen) ?? null;
  const revision = overrides.selectionRevision ?? 3;
  return {
    schema: "pirate.v5-member-holdings/1",
    indexUpToDate: true,
    indexedBlockNumber: "1005",
    wallets: [RECIPIENT],
    selectionRevision: revision,
    primary: chosen
      ? {
          tld: chosen.tld,
          label: chosen.label,
          name: chosen.name,
          shownName: chosen.shownName,
          tokenId: chosen.tokenId,
          generation: chosen.generation,
          expectedRecordVersion: chosen.recordVersion,
          chosenWallet: chosen.owner,
          selectionRevision: revision,
          chosenAtMs: NOW_MS,
        }
      : null,
    holdings,
    ...overrides,
  };
}

function createTransport(
  handler: (req: RecordedRequest, signal?: AbortSignal) => Promise<Response> | Response,
) {
  const requests: RecordedRequest[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const rec: RecordedRequest = {
      url,
      method,
      credentials: init?.credentials,
      headers,
      body,
    };
    requests.push(rec);
    return handler(rec, init?.signal ?? undefined);
  };
  return { fetchMock, requests };
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === text,
  );
}

const disposers: (() => void)[] = [];

beforeEach(() => {
  history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ClaimHandleFlow", () => {
  test("maps all NameAnswer.kind states, counts graphemes via Intl.Segmenter, and prevents stale quote overwrite", async () => {
    let resolveSlowQuote!: (res: Response) => void;
    let resolveRetryQuote = false;
    const tlds: MemberNameTldsView["tlds"] = [
      { tld: "harbor", claimsEnabled: true, order: 0 },
      { tld: "lights", claimsEnabled: false, order: 1 },
      { tld: "tide", claimsEnabled: true, order: 2 },
    ];
    const mine: MemberNameMineView = {
      schema: "pirate.v4-name-mine/1",
      tld: "harbor",
      claim: null,
      tlds: [
        { tld: "harbor", claimsEnabled: true, claim: null },
        { tld: "lights", claimsEnabled: false, claim: null },
        { tld: "tide", claimsEnabled: true, claim: makeClaim({ tld: "tide", label: "existing1", state: "consumed" }) },
      ],
    };

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse(mine);
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        const tld = parsed.searchParams.get("tld") ?? "";
        const label = parsed.searchParams.get("label") ?? "";
        if (label === "slowname") {
          return new Promise<Response>((resolve) => {
            resolveSlowQuote = resolve;
          });
        }
        if (label === "retryname") {
          if (!resolveRetryQuote) {
            return jsonResponse({ error: "unavailable" }, 503);
          }
          return jsonResponse(makeQuote({ tld, label, eligible: true }));
        }
        if (label === "takenname") {
          return jsonResponse(makeQuote({ tld, label, eligible: false, reason: "name_taken" }));
        }
        if (label === "reserved1") {
          return jsonResponse(makeQuote({ tld, label, eligible: false, reason: "name_reserved" }));
        }
        if (label === "notfree11") {
          return jsonResponse(makeQuote({ tld, label, eligible: false, reason: "not_free" }));
        }
        if (label === "closedtld") {
          return jsonResponse(makeQuote({ tld, label, eligible: false, reason: "claims_closed" }));
        }
        if (label === "budgetout") {
          return jsonResponse(makeQuote({ tld, label, eligible: false, reason: "budget_exhausted" }));
        }
        if (label === "🌊bademoji") {
          return jsonResponse({ error: "invalid_label" }, 422);
        }
        if (label === "paidrenew") {
          return jsonResponse(
            makeQuote({
              tld,
              label,
              eligible: true,
              annualRenewalPriceAtomic: "1500000",
              paymentTokenDecimals: 6,
            }),
          );
        }
        if (label === "nodecimal") {
          return jsonResponse(
            makeQuote({
              tld,
              label,
              eligible: true,
              annualRenewalPriceAtomic: "1500000",
            }),
          );
        }
        return jsonResponse(
          makeQuote({
            tld,
            label: label === "🌊nightowl" ? "xn--nightowl-9565g" : label,
            shownName: `${label}.${tld}`,
            eligible: true,
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-token-1",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={tlds}
            mine={mine}
            quoteDebounceMs={0}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    const statusText = () => document.body.querySelector("[role='status']")?.textContent?.trim();

    // empty
    expect(statusText()).toBe(nameText("hint", {}, "en"));
    expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(true);

    // invalid char
    setInputValue(input, "ab!");
    expect(statusText()).toBe(nameText("invalid", {}, "en"));

    // hyphens (leading, trailing, pos 3-4)
    setInputValue(input, "-nightowl");
    expect(statusText()).toBe(nameText("hyphens", {}, "en"));
    setInputValue(input, "nightowl-");
    expect(statusText()).toBe(nameText("hyphens", {}, "en"));
    setInputValue(input, "ab--cdef");
    expect(statusText()).toBe(nameText("hyphens", {}, "en"));

    // ZWJ emoji rejected locally -> emoji
    setInputValue(input, "👨‍👩‍👧");
    expect(statusText()).toBe(nameText("emoji", {}, "en"));

    // Intl.Segmenter grapheme counting: 4 emojis have UTF-16 .length === 8, but only 4 visual chars -> short
    setInputValue(input, "🌊🌊🌊🌊");
    expect(statusText()).toBe(nameText("short", {}, "en"));
    expect(requests.filter((r) => r.url.includes("quote"))).toHaveLength(0);

    // 8 visual chars with 1 emoji + 7 ASCII -> queries /quote and becomes available
    setInputValue(input, "🌊nightowl");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("freeLine", {}, "en"));
    });
    // Paused and used TLDs are marked accurately and disabled
    expect(document.body.textContent).toContain(nameText("markPaused", {}, "en"));
    expect(document.body.textContent).toContain(nameText("markUsed", {}, "en"));

    // Server-rejected emoji (422 invalid_label) -> emoji
    setInputValue(input, "🌊bademoji");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("emoji", {}, "en"));
    });

    // name_taken, name_reserved, not_free, claims_closed, budget_exhausted
    setInputValue(input, "takenname");
    await vi.waitFor(() => expect(statusText()).toBe(nameText("taken", {}, "en")));

    setInputValue(input, "reserved1");
    await vi.waitFor(() => expect(statusText()).toBe(nameText("reserved", {}, "en")));

    setInputValue(input, "notfree11");
    await vi.waitFor(() => expect(statusText()).toBe(nameText("short", {}, "en")));

    setInputValue(input, "closedtld");
    await vi.waitFor(() => expect(statusText()).toBe(nameText("paused", { tld: ".harbor" }, "en")));

    setInputValue(input, "budgetout");
    await vi.waitFor(() => expect(statusText()).toBe(nameText("paused", { tld: ".harbor" }, "en")));

    // Verified non-zero renewal price with paymentTokenDecimals formats properly
    setInputValue(input, "paidrenew");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("thenPerYear", { first: "Free", after: "$1.5" }, "en"));
    });

    // Non-zero renewal price without paymentTokenDecimals MUST NOT assume 6 decimals -> unchecked
    setInputValue(input, "nodecimal");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("unchecked", {}, "en"));
    });

    // Network error -> unchecked, Try again retries -> available
    setInputValue(input, "retryname");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("unchecked", {}, "en"));
    });
    resolveRetryQuote = true;
    buttonByText(document.body, nameText("tryAgain", {}, "en"))?.click();
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("freeLine", {}, "en"));
    });

    // Stale quote race protection: slowname stays checking, then wavemaker resolves available,
    // then slowname resolves taken -> MUST NOT overwrite wavemaker's available answer.
    setInputValue(input, "slowname");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("checking", {}, "en"));
    });
    setInputValue(input, "wavemaker");
    await vi.waitFor(() => {
      expect(statusText()).toBe(nameText("freeLine", {}, "en"));
    });
    resolveSlowQuote(jsonResponse(makeQuote({ tld: "harbor", label: "slowname", eligible: false, reason: "name_taken" })));
    await Promise.resolve();
    await Promise.resolve();
    expect(statusText()).toBe(nameText("freeLine", {}, "en"));
  });

  test("locks double submit, sends exact quote bounds + CSRF, transitions waiting -> slow -> indexUpToDate gate -> done", async () => {
    vi.useFakeTimers();
    let claimPollCount = 0;
    let holdingsPollCount = 0;
    const onClaimed = vi.fn();

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(
          makeQuote({
            tld: "harbor",
            label: "nightowl",
            eligible: true,
            annualRenewalPriceAtomic: "0",
            renewalToken: RENEWAL_TOKEN,
            royaltyBps: 750,
          }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(makeClaim({ state: "pending" }), 202);
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        claimPollCount += 1;
        return jsonResponse(makeClaim({ state: claimPollCount >= 2 ? "consumed" : "pending" }));
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsPollCount += 1;
        const indexed = holdingsPollCount >= 2;
        return jsonResponse(
          makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: indexed }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-secret-99",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null }}
            quoteDebounceMs={0}
            pollIntervalMs={15_000}
            slowAfterMs={20_000}
            onClaimed={onClaimed}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']")!;
    setInputValue(input, "nightowl");
    await vi.advanceTimersByTimeAsync(10);
    flush();

    const submitBtn = buttonByText(document.body, nameText("claim", {}, "en"))!;
    expect(submitBtn.disabled).toBe(false);

    expect(document.getElementById(submitBtn.getAttribute("aria-describedby")!)?.textContent)
      .toContain("public profile");

    // Synchronous double-click lock: only ONE POST /claims may fire.
    submitBtn.click();
    submitBtn.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    const claimPosts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(claimPosts).toHaveLength(1);
    expect(claimPosts[0]!.credentials).toBe("same-origin");
    expect(claimPosts[0]!.headers["x-csrf-token"]).toBe("csrf-secret-99");
    expect(claimPosts[0]!.headers["content-type"]).toBe("application/json");
    expect(claimPosts[0]!.body).toMatchObject({
      tld: "harbor",
      label: "nightowl",
      maxAnnualRenewalPriceAtomic: "0",
      renewalToken: RENEWAL_TOKEN,
      maxRoyaltyBps: 750,
      selectAsPrimary: true,
    });
    expect(typeof (claimPosts[0]!.body as Record<string, unknown>).idempotencyKey).toBe("string");
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));

    // First poll at 15s is still pending; at 20s switches to slow
    await vi.advanceTimersByTimeAsync(20_000);
    flush();
    expect(document.body.textContent).toContain(nameText("stillClaiming", {}, "en"));
    expect(buttonByText(document.body, nameText("next", {}, "en"))).toBeTruthy();

    // Second claim poll at 30s returns consumed -> first holdings poll has indexUpToDate: false -> NOT done yet!
    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(claimPollCount).toBe(2);
    expect(holdingsPollCount).toBe(1);
    expect(onClaimed).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(nameText("ready", {}, "en"));

    // Second holdings poll at 45s returns indexUpToDate: true -> done + onClaimed fired!
    await vi.advanceTimersByTimeAsync(15_000);
    flush();
    expect(holdingsPollCount).toBe(2);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(onClaimed).toHaveBeenCalledTimes(1);
  });

  test("resumes an existing pending claim from /mine in waiting without showing a second form, and recovers from expired-unconsumed", async () => {
    let statusState: "pending" | "expired-unconsumed" = "pending";
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ state: statusState, label: "resumed1", shownName: "resumed1.harbor" }),
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        return jsonResponse(makeClaim({ state: statusState, label: "resumed1", shownName: "resumed1.harbor" }));
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ label: "resumed1", eligible: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-token-2",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{
              schema: "pirate.v4-name-mine/1",
              tld: "harbor",
              claim: makeClaim({ state: "pending", label: "resumed1", shownName: "resumed1.harbor" }),
            }}
            pollIntervalMs={20}
            quoteDebounceMs={0}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    // Immediately shows waiting for the pending name, NOT the claim form
    expect(document.body.querySelector("input[aria-label='Handle']")).toBeNull();
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));
    expect(document.body.textContent).toContain("resumed1.harbor");

    // Transition to expired-unconsumed -> failed -> Try again returns to form
    statusState = "expired-unconsumed";
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    });
    buttonByText(document.body, nameText("tryAgain", {}, "en"))?.click();
    await vi.waitFor(() => {
      expect(document.body.querySelector("input[aria-label='Handle']")).toBeTruthy();
    });
  });

  test("lost POST /claims answer where claim already settled on /mine ends in done without failing", async () => {
    let postDone = false;
    const onClaimed = vi.fn();

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: postDone ? makeClaim({ state: "consumed" }) : null,
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postDone = true;
        throw new TypeError("network lost");
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-lost-1", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClaimed={onClaimed}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    expect(requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims")).toHaveLength(1);
    expect(onClaimed).toHaveBeenCalledTimes(1);
  });

  test("lost POST /claims answer with empty /mine retries with the exact same idempotencyKey and ends in done", async () => {
    let postAttempt = 0;
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postAttempt += 1;
        if (postAttempt === 1) return jsonResponse({ error: "gateway_timeout" }, 504);
        return jsonResponse(makeClaim({ state: "consumed" }), 200);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-retry-1", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(posts).toHaveLength(2);
    const key1 = (posts[0]!.body as Record<string, unknown>).idempotencyKey;
    const key2 = (posts[1]!.body as Record<string, unknown>).idempotencyKey;
    expect(key1).toBe(key2);
  });

  test("lost first POST -> empty /mine -> 409 already_claimed on same-key replay resolves to done", async () => {
    let postCount = 0;
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        // First /mine on open and after lost first POST are empty; after 409 replay, /mine has the consumed claim.
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: postCount >= 2 ? makeClaim({ state: "consumed" }) : null,
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postCount += 1;
        if (postCount === 1) throw new TypeError("network drop on first POST");
        return jsonResponse({ error: "already_claimed" }, 409);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-409-1", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(posts).toHaveLength(2);
    expect((posts[0]!.body as Record<string, unknown>).idempotencyKey).toBe(
      (posts[1]!.body as Record<string, unknown>).idempotencyKey,
    );
  });

  test("clear 4xx refusal (name_taken) shows failed and Try again returns to form", async () => {
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse({ error: "name_taken" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-taken-1", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en")));
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();
    await vi.waitFor(() => expect(document.body.querySelector("input[aria-label='Handle']")).toBeTruthy());
  });

  test("displays shownTld for an emoji TLD while sending wire tld in requests", async () => {
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "xn--g6h", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        const tld = parsed.searchParams.get("tld") ?? "";
        const label = parsed.searchParams.get("label") ?? "";
        return jsonResponse(
          makeQuote({
            tld,
            label: label === "🌊nightowl" ? "xn--nightowl-9565g" : label,
            shownName: `${label}.🌊`,
            eligible: true,
          }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(
          makeClaim({
            tld: "xn--g6h",
            label: "xn--nightowl-9565g",
            shownName: "🌊nightowl.🌊",
            state: "consumed",
          }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          makeHoldings(
            [makeHolding({ tld: "xn--g6h", label: "xn--nightowl-9565g", shownName: "🌊nightowl.🌊", isChosen: true })],
            { indexUpToDate: true },
          ),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-emoji-tld", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "xn--g6h", shownTld: "🌊", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    // Shows readable emoji TLD, never raw xn--g6h
    expect(document.body.textContent).toContain(".🌊");
    expect(document.body.textContent).not.toContain("xn--g6h");

    setInputValue(input, "🌊nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    const quoteReq = requests.find((r) => r.url.startsWith("/api/pirate-names/quote"));
    expect(quoteReq?.url).toContain("tld=xn--g6h");

    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).toContain("🌊nightowl.🌊");
    expect(document.body.textContent).not.toContain("xn--g6h");

    const postReq = requests.find((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect((postReq?.body as Record<string, unknown>).tld).toBe("xn--g6h");
  });

  test("waits past an older indexUpToDate holdings block until receipt block/holding lands", async () => {
    let holdingsCalls = 0;
    const onClaimed = vi.fn();
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(makeClaim({ state: "consumed" }));
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsCalls += 1;
        if (holdingsCalls === 1) {
          // Older block (1000 < receipt block 1001) without the new holding, even though indexUpToDate is true
          return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
        }
        return jsonResponse(
          makeHoldings([makeHolding({ tokenId: "42", isChosen: true })], {
            indexUpToDate: true,
            indexedBlockNumber: "1001",
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-block-gate", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={15}
            onClaimed={onClaimed}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(holdingsCalls).toBe(2);
    expect(onClaimed).toHaveBeenCalledTimes(1);
  });

  test("refreshes /mine after expired-unconsumed so Try again can quote and submit a fresh claim", async () => {
    const expiredId = "0x" + "99".repeat(32);
    const freshId = "0x" + "77".repeat(32);
    let currentClaim: MemberNameClaimView = makeClaim({
      requestId: expiredId,
      label: "oldclaim1",
      shownName: "oldclaim1.harbor",
      state: "pending",
    });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: currentClaim });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(expiredId)}`) {
        currentClaim = makeClaim({
          requestId: expiredId,
          label: "oldclaim1",
          shownName: "oldclaim1.harbor",
          state: "expired-unconsumed",
        });
        return jsonResponse(currentClaim);
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        const label = parsed.searchParams.get("label") ?? "";
        return jsonResponse(makeQuote({ tld: "harbor", label, eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        const body = req.body as { label: string };
        currentClaim = makeClaim({ requestId: freshId, label: body.label, shownName: `${body.label}.harbor`, state: "consumed" });
        return jsonResponse(currentClaim);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ label: "freshone1", shownName: "freshone1.harbor", isChosen: true })]));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-exp-retry", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: currentClaim }}
            quoteDebounceMs={0}
            pollIntervalMs={15}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en")));
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "freshone1");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).toContain("freshone1.harbor");
  });

  test("ignores prior expired-unconsumed requestId on lost POST for same label and retries with same idempotencyKey", async () => {
    const priorExpiredId = "0x" + "88".repeat(32);
    const freshId = "0x" + "66".repeat(32);
    let postAttempts = 0;

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ requestId: priorExpiredId, label: "nightowl", state: "expired-unconsumed" }),
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postAttempts += 1;
        if (postAttempts === 1) throw new TypeError("network drop");
        return jsonResponse(makeClaim({ requestId: freshId, label: "nightowl", state: "consumed" }));
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })]));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-prior-exp", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(posts).toHaveLength(2);
    expect((posts[0]!.body as Record<string, unknown>).idempotencyKey).toBe(
      (posts[1]!.body as Record<string, unknown>).idempotencyKey,
    );
  });

  test("fails closed when opening /mine check returns 503 and recovers cleanly on Try again", async () => {
    let failMine = true;
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        if (failMine) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-fail-closed", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null }}
            quoteDebounceMs={0}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => {
      expect(document.body.querySelector("[role='status']")?.textContent?.trim()).toBe(nameText("unchecked", {}, "en"));
    });
    expect(buttonByText(document.body, nameText("claim", {}, "en"))).toBeUndefined();
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);

    failMine = false;
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();
    await vi.waitFor(() => {
      expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false);
    });
  });

  test("lost first POST -> empty /mine -> 429 and unknown 4xx on same-key replay reconcile to done", async () => {
    let postCount = 0;
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: postCount >= 3 ? makeClaim({ state: "consumed" }) : null,
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postCount += 1;
        if (postCount === 1) throw new TypeError("lost first POST");
        if (postCount === 2) return jsonResponse({ error: "rate_limited" }, 429);
        return jsonResponse({ error: "transient_proxy_code" }, 418);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })]));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-429", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(posts).toHaveLength(3);
    const key0 = (posts[0]!.body as Record<string, unknown>).idempotencyKey;
    expect((posts[1]!.body as Record<string, unknown>).idempotencyKey).toBe(key0);
    expect((posts[2]!.body as Record<string, unknown>).idempotencyKey).toBe(key0);
  });

  test("records expired-unconsumed requestId synchronously even when expiry /mine refresh fails 503, then replays same key on fresh lost POST", async () => {
    const expiredId = "0x" + "aa".repeat(32);
    const freshId = "0x" + "bb".repeat(32);
    let phaseStage: "initial" | "expired_503" | "fresh_lost" = "initial";
    let freshPostCount = 0;

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        if (phaseStage === "initial") {
          return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
        }
        if (phaseStage === "expired_503") {
          // Transient 503 once; retry confirms expired-unconsumed on /mine
          phaseStage = "fresh_lost";
          return jsonResponse({ error: "unavailable" }, 503);
        }
        // During fresh_lost, /mine still returns the earlier expired requestId
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ requestId: expiredId, label: "nightowl", state: "expired-unconsumed" }),
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        if (phaseStage === "initial") {
          return jsonResponse(makeClaim({ requestId: expiredId, label: "nightowl", state: "pending" }), 202);
        }
        freshPostCount += 1;
        phaseStage = "fresh_lost";
        if (freshPostCount === 1) throw new TypeError("lost fresh POST");
        return jsonResponse(makeClaim({ requestId: freshId, label: "nightowl", state: "consumed" }), 200);
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(expiredId)}`) {
        phaseStage = "expired_503";
        return jsonResponse(makeClaim({ requestId: expiredId, label: "nightowl", state: "expired-unconsumed" }));
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })]));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-sync-exp", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    // First claim expires while expiry /mine refresh returns 503
    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en")));
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();

    // Re-quote and submit fresh claim for the exact same label; first fresh POST loses answer
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    // Client MUST ignore the earlier expiredId on /mine, replay the SAME fresh idempotencyKey, and reach done
    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
    expect(posts).toHaveLength(3);
    const freshKey1 = (posts[1]!.body as Record<string, unknown>).idempotencyKey;
    const freshKey2 = (posts[2]!.body as Record<string, unknown>).idempotencyKey;
    expect(freshKey1).toBe(freshKey2);
  });

  test("resumes pending emoji-TLD claim from /mine showing readable emoji label and TLD", async () => {
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        return jsonResponse(
          makeClaim({
            tld: "xn--g6h",
            label: "xn--nightowl-9565g",
            shownName: "🌊nightowl.🌊",
            state: "pending",
          }),
        );
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-emoji-resume", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "xn--g6h", shownTld: "🌊", claimsEnabled: true, order: 0 }]}
            mine={{
              schema: "pirate.v4-name-mine/1",
              tld: "xn--g6h",
              claim: makeClaim({
                tld: "xn--g6h",
                label: "xn--nightowl-9565g",
                shownName: "🌊nightowl.🌊",
                state: "pending",
              }),
            }}
            pollIntervalMs={50}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    expect(document.body.textContent).toContain("🌊nightowl.🌊");
    expect(document.body.textContent).not.toContain("xn--g6h");
    expect(document.body.textContent).not.toContain("xn--nightowl-9565g");
  });
});

describe("HandlesPage", () => {
  test.each([
    "late", "selected", "empty", "pending", "sent",
    "pause-pending", "pause-switch", "pause-reopen", "pause-idle",
    "pause-type", "pause-return", "return", "idle-later", "idle-signed",
    "unselected", "pause-late", "pause-clear", "pause-clear-explicit", "pause-stale", "expired",
  ] as const)(
    "an open handle survives TLD retirement or pause during catch-up (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const explicit = scenario === "selected" || scenario === "pause-clear-explicit";
      const harbor = { tld: "harbor", claimsEnabled: true, order: explicit ? 2 : 0 };
      const lights = { tld: "lights", claimsEnabled: true, order: 1 };
      const pause = scenario.startsWith("pause-");
      const unrelated = scenario === "pending" || scenario === "pause-pending" || scenario === "pause-idle";
      let changed = false;
      let reopened = false;
      let laterPending = false;
      let expired = false;
      const signed = makeClaim({ tld: "lights", label: "wavecrest", requestId: "0x" + "78".repeat(32) });
      let release!: () => void;
      const { fetchMock, requests } = createTransport((req) => {
        const url = new URL(req.url, "https://community.example");
        const tlds = pause ? [
          { ...harbor, claimsEnabled: !changed || reopened },
          { ...lights, claimsEnabled: scenario !== "pause-switch" || changed },
        ] : !changed || reopened ? [harbor, lights]
          : scenario === "unselected" ? [harbor] : scenario === "empty" ? [] : [lights];
        if (url.pathname.endsWith("/tlds")) return jsonResponse({ schema: "pirate.v4-name-tlds/1", tlds });
        if (url.pathname.endsWith("/mine")) {
          if (scenario === "expired" || (scenario === "pause-stale" && changed)) {
            const first = reopened ? makeClaim({ transactionHash: null })
              : scenario === "pause-stale" ? makeClaim({ state: "superseded" })
              : expired ? makeClaim({ state: "expired-unconsumed" }) : makeClaim();
            return jsonResponse({
              schema: "pirate.v4-name-mine/1", tld: "harbor", claim: first,
              tlds: [{ ...tlds[0], claim: first }, { ...lights, claim: reopened ? signed : null }],
            });
          }
          const claim = (changed && unrelated) || laterPending
            ? makeClaim({ tld: "lights", label: "wavecrest", transactionHash: scenario === "idle-signed" ? TX_HASH : null })
            : null;
          return jsonResponse({
            schema: "pirate.v4-name-mine/1", tld: tlds[0]?.tld ?? "", claim: tlds[0]?.tld === "lights" ? claim : null,
            tlds: tlds.map((entry) => ({ ...entry, claim: entry.tld === "lights" ? claim : null })),
          });
        }
        if (url.pathname.endsWith("/holdings")) return jsonResponse(makeHoldings([], { indexUpToDate: false }));
        if (url.pathname.endsWith("/quote")) {
          const tld = url.searchParams.get("tld")!;
          const quote = makeQuote({ tld, royaltyBps: reopened ? 700 : changed ? 600 : 500 });
          if (tld === "lights" && ((scenario === "late" && !changed) || (scenario === "pause-late" && !reopened))) {
            return new Promise<Response>((resolve) => { release = () => resolve(jsonResponse(quote)); });
          }
          return jsonResponse(quote);
        }
        if (url.pathname.endsWith("/claims")) return jsonResponse(makeClaim({ tld: (req.body as { tld: string }).tld }));
        if (url.pathname.endsWith(signed.requestId)) return jsonResponse(signed);
        if (url.pathname.endsWith(REQUEST_ID)) {
          if (scenario === "expired") {
            expired = true;
            return jsonResponse(makeClaim({ state: "expired-unconsumed" }));
          }
          return jsonResponse(scenario === "idle-signed" ? makeClaim({ tld: "lights", label: "wavecrest" }) : makeClaim());
        }
        return jsonResponse({ error: "not_found" }, 404);
      });
      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(
        () => <HandlesPage client={client} market="https://market.example" onBack={() => {}} pollIntervalMs={1000} quoteDebounceMs={0} />,
        host,
      ));
      const advance = async (ms = 10) => {
        await vi.advanceTimersByTimeAsync(ms);
        flush();
      };
      const radios = () => document.body.querySelectorAll<HTMLInputElement>("input[type='radio']");
      const input = () => document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      const submit = () => buttonByText(document.body, nameText("claim", {}, "en"));
      const posts = () => requests.filter((req) => req.method === "POST");
      await advance();
      if (scenario !== "expired") {
        buttonByText(host, nameText("add", {}, "en"))!.click();
        await advance();
      }
      if (scenario === "pause-stale" || scenario === "expired") {
        changed = scenario === "pause-stale";
        await advance(1100);
        if (scenario === "expired") expect(expired).toBe(true);
        else expect(input()?.value).toBe("");
        reopened = true;
        await advance(3100);
        expect(posts()).toHaveLength(0);
        expect(requests.some((req) => req.url.includes(signed.requestId))).toBe(true);
        return;
      }
      const quotes = (tld: string) => requests.filter((req) => req.url.includes("/quote?tld=" + tld + "&"));
      if (scenario === "pause-type" || scenario === "pause-late") {
        changed = true;
        await advance(1100);
        setInputValue(input()!, "nightowl");
        await advance();
        expect(quotes("lights")).toHaveLength(1);
        reopened = true;
        laterPending = scenario === "pause-type";
        await advance(2100);
        if (scenario === "pause-late") {
          release();
          await advance();
          expect(radios()[1].checked).toBe(false);
        }
        expect(input()?.value).toBe("nightowl");
        expect(posts()).toHaveLength(0);
        expect(quotes("harbor")).toHaveLength(1);
        expect(radios()[0].disabled).toBe(false);
        expect(radios()[0].checked).toBe(false);
        expect(submit()?.disabled).toBe(true);
        if (scenario === "pause-late") {
          radios()[1].click();
          await advance();
          expect(posts()).toHaveLength(0);
          submit()!.click();
          await advance();
          expect(posts()).toHaveLength(1);
          expect(posts()[0].body).toMatchObject({ tld: "lights", maxRoyaltyBps: 700 });
        }
        return;
      }
      if (scenario === "pause-idle" || scenario === "idle-later" || scenario === "idle-signed") {
        changed = true;
        if (scenario !== "pause-idle") {
          await advance(1100);
          expect(input()?.value).toBe("");
          laterPending = true;
        }
        await advance(2100);
        if (scenario === "idle-signed") {
          expect(requests.some((req) => req.url.includes(REQUEST_ID))).toBe(true);
          expect(posts()).toHaveLength(0);
          expect(document.body.textContent).toContain("wavecrest.lights");
          return;
        }
        expect(posts()).toHaveLength(1);
        expect(posts()[0].url).toContain(REQUEST_ID + "/resume");
        return;
      }
      setInputValue(input()!, "nightowl");
      await advance();
      if (explicit) {
        radios()[1].click();
        flush();
      }
      const chosen = radios()[explicit ? 1 : 0];
      expect(chosen.checked).toBe(true);
      expect(chosen.closest("label")?.textContent).toContain("nightowl.harbor");
      expect(submit()?.disabled).toBe(false);
      if (scenario === "sent") submit()!.click();
      changed = true;
      await advance(2100);
      if (scenario === "unselected") {
        expect(submit()?.disabled).toBe(false);
        reopened = true;
        await advance(2100);
        expect(radios()[0].checked).toBe(true);
        radios()[1].click();
        await advance();
        expect(posts()).toHaveLength(0);
        submit()!.click();
        await advance();
        expect(posts()).toHaveLength(1);
        expect(posts()[0].body).toMatchObject({ tld: "lights", maxRoyaltyBps: 700 });
        expect(quotes("lights")).toHaveLength(2);
        return;
      }
      if (scenario === "sent") {
        expect(document.body.textContent).toContain("nightowl.harbor");
        expect(requests.some((req) => req.url.includes(REQUEST_ID))).toBe(true);
        expect(posts()).toHaveLength(1);
        return;
      }
      expect(input()?.value).toBe("nightowl");
      expect(document.body.querySelector("form [role='status']")?.textContent).toContain(
        pause ? nameText("paused", { tld: ".harbor" }, "en") : ".harbor is no longer available",
      );
      expect(submit()?.disabled).toBe(true);
      expect(posts()).toHaveLength(0);
      expect(radios()).toHaveLength(pause ? 2 : scenario === "empty" ? 0 : 1);
      if (scenario === "empty") return;
      if (scenario === "pause-clear" || scenario === "pause-clear-explicit") {
        setInputValue(input()!, "");
        laterPending = true;
        await advance(2100);
        if (explicit) {
          expect(posts()).toHaveLength(0);
          expect(input()?.value).toBe("");
        } else {
          expect(posts()).toHaveLength(1);
          expect(posts()[0].url).toContain(REQUEST_ID + "/resume");
        }
        return;
      }
      const alternative = radios()[pause ? 1 : 0];
      expect(alternative.checked).toBe(false);
      if (unrelated) {
        expect(alternative.disabled).toBe(true);
        expect(requests.some((req) => req.url.includes(REQUEST_ID))).toBe(false);
        return;
      }
      if (scenario === "late") release();
      await advance();
      if (scenario === "pause-return" || scenario === "return") {
        alternative.click();
        await advance();
        expect(submit()?.disabled).toBe(false);
        reopened = true;
        await advance(2100);
        expect(input()?.value).toBe("nightowl");
        expect(quotes("harbor")).toHaveLength(2);
        expect(radios()[0].disabled).toBe(false);
        expect(radios()[1].checked).toBe(true);
        expect(posts()).toHaveLength(0);
        radios()[0].click();
        await advance();
        expect(posts()).toHaveLength(0);
        submit()!.click();
        await advance();
        expect(posts()).toHaveLength(1);
        expect(posts()[0].body).toMatchObject({ tld: "harbor", label: "nightowl", maxRoyaltyBps: 700 });
        return;
      }
      if (scenario === "pause-switch") {
        expect(quotes("harbor")).toHaveLength(1);
        expect(quotes("lights")).toHaveLength(1);
      }
      if (scenario === "pause-reopen") {
        expect(quotes("lights")).toHaveLength(2);
        reopened = true;
        await advance(2100);
        expect(quotes("harbor")).toHaveLength(2);
        expect(radios()[0].checked).toBe(false);
        expect(input()?.value).toBe("nightowl");
      }
      expect(submit()?.disabled).toBe(true);
      radios()[scenario === "pause-switch" ? 1 : 0].click();
      await advance();
      expect(posts()).toHaveLength(0);
      expect(submit()?.disabled).toBe(false);
      submit()!.click();
      await advance();
      expect(posts()).toHaveLength(1);
      expect(posts()[0].body).toMatchObject({
        tld: reopened ? "harbor" : "lights", label: "nightowl", maxRoyaltyBps: reopened ? 700 : 600,
      });
    },
  );

  test.each([
    "subset", "opening", "one", "resume", "signed", "gone", "edit", "explicit", "retry-quote", "working-quote",
    "retry-proof", "retry-proof-failure",
  ] as const)(
    "an open handle survives TLD changes across completed refreshes (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const opening = scenario === "opening" || scenario === "one";
      let rows = opening ? ["harbor"] : scenario === "subset" ? ["harbor", "lights", "tide"] : ["harbor", "lights"];
      let paused = false;
      let settled = false;
      let royaltyBps = 500;
      let consumed: MemberNameClaimView | null = null;
      const needsProof = scenario === "retry-proof" || scenario === "retry-proof-failure";
      let proofReads = 0;
      let pending = false;
      let hold = false;
      let release!: () => void;
      const signed = makeClaim({ tld: "lights", label: "wavecrest" });
      const { fetchMock, requests } = createTransport((req) => {
        const url = new URL(req.url, "https://community.example");
        const tlds = rows.map((tld, order) => ({ tld, order, claimsEnabled: tld !== "harbor" || !paused }));
        if (url.pathname.endsWith("/tlds")) return jsonResponse({ schema: "pirate.v4-name-tlds/1", tlds });
        if (url.pathname.endsWith("/mine")) {
          let claim = !pending ? null : scenario === "signed" ? signed : { ...signed, transactionHash: null };
          if (needsProof && consumed) {
            proofReads += 1;
            if (proofReads === 4 && scenario === "retry-proof-failure") return jsonResponse({ error: "unavailable" }, 503);
            const predecessor = { tld: "lights", requestId: "0x" + "89".repeat(32) };
            claim = proofReads === 2
              ? makeClaim({ ...predecessor, state: "pending", transactionHash: null })
              : makeClaim({ ...predecessor, state: "superseded" });
          }
          const result = jsonResponse({
            schema: "pirate.v4-name-mine/1", tld: rows[0] ?? "", claim: rows[0] === "lights" ? claim : consumed,
            tlds: tlds.map((entry) => ({ ...entry, claim: entry.tld === "lights" ? claim : consumed })),
          });
          if (hold) return new Promise<Response>((resolve) => { release = () => resolve(result); });
          return result;
        }
        if (url.pathname.endsWith("/holdings")) {
          if (proofReads >= 3) return jsonResponse(makeHoldings([makeHolding({ label: "wavecrest", tokenId: "42" })]));
          return jsonResponse(makeHoldings([], { indexUpToDate: settled }));
        }
        if (url.pathname.endsWith("/quote")) {
          const tld = url.searchParams.get("tld")!;
          if (tld === "lights" && (((scenario === "retry-quote" || needsProof) && quotes(tld).length === 2) ||
            (scenario === "working-quote" && quotes(tld).length === 1))) {
            return jsonResponse({ error: "unavailable" }, 503);
          }
          return jsonResponse(makeQuote({ tld, label: url.searchParams.get("label")!, royaltyBps }));
        }
        if (url.pathname.endsWith("/claims")) return jsonResponse(makeClaim({ tld: (req.body as { tld: string }).tld }));
        if (url.pathname.includes(REQUEST_ID)) return jsonResponse(signed);
        return jsonResponse({ error: "not_found" }, 404);
      });
      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(
        () => <HandlesPage client={client} market="https://market.example" onBack={() => {}} pollIntervalMs={1000} quoteDebounceMs={0} />,
        host,
      ));
      const advance = async (ms = 10) => {
        await vi.advanceTimersByTimeAsync(ms);
        flush();
      };
      const input = () => document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      const radios = () => document.body.querySelectorAll<HTMLInputElement>("form input[type='radio']");
      const submit = () => buttonByText(document.body, nameText("claim", {}, "en"));
      const posts = () => requests.filter((req) => req.method === "POST");
      const reads = () => requests.filter((req) => req.url.endsWith("/mine")).length;
      const quotes = (tld: string) => requests.filter((req) => req.url.includes("/quote?tld=" + tld + "&"));
      await advance();
      if (opening) rows = [];
      buttonByText(host, nameText("add", {}, "en"))!.click();
      await advance();
      if (scenario === "retry-quote" || scenario === "working-quote" || needsProof) {
        setInputValue(input()!, "nightowl");
        await advance();
        expect(radios()[0].checked).toBe(true);
        expect(submit()?.disabled).toBe(false);
        if (scenario === "working-quote") {
          expect(radios()[1].disabled).toBe(true);
          expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))).toBeUndefined();
          return;
        }
        expect(radios()[1].disabled).toBe(false);
        consumed = makeClaim({ state: "consumed", label: "wavecrest" });
        await advance(3100);
        expect(quotes("lights")).toHaveLength(2);
        expect(radios()[0].disabled).toBe(true);
        expect(radios()[1].disabled).toBe(true);
        const retry = buttonByText(document.body, nameText("tryAgain", {}, "en"));
        expect(retry?.disabled).toBe(false);
        if (needsProof) expect(proofReads).toBe(3);
        const before = reads();
        retry!.click();
        await advance();
        expect(reads()).toBe(before + (needsProof ? 1 : 0));
        expect(input()?.value).toBe("nightowl");
        if (scenario === "retry-proof-failure") {
          await advance(4100);
          expect(proofReads).toBe(4);
          expect(quotes("lights")).toHaveLength(2);
          expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))?.disabled).toBe(false);
          expect(posts()).toHaveLength(0);
          return;
        }
        expect(radios()[1].disabled).toBe(false);
        expect(submit()?.disabled).toBe(false);
        await advance(2100);
        if (needsProof) expect(proofReads).toBe(4);
        expect(quotes("harbor")).toHaveLength(1);
        expect(quotes("lights")).toHaveLength(3);
        expect(posts()).toHaveLength(0);
        return;
      }
      if (opening || scenario === "subset") {
        setInputValue(input()!, "nightowl");
        await advance();
        if (scenario === "subset") {
          rows = ["lights", "tide"];
          await advance(1100);
          expect(quotes("lights")).toHaveLength(2);
        } else {
          expect(quotes("harbor")).toHaveLength(0);
        }
        rows = scenario === "opening" ? ["harbor", "lights"] : ["lights"];
        royaltyBps = 600;
        await advance(2100);
        expect(input()?.value).toBe("nightowl");
        expect(radios()).toHaveLength(rows.length);
        expect(radios()[0].disabled).toBe(false);
        expect(radios()[0].checked).toBe(false);
        expect(submit()?.disabled).toBe(true);
        if (scenario === "opening") {
          expect(quotes("harbor")).toHaveLength(1);
          expect(quotes("lights")).toHaveLength(1);
          pending = true;
          await advance(2100);
          expect(posts()).toHaveLength(0);
          expect(input()?.value).toBe("nightowl");
          expect(radios()[1].disabled).toBe(true);
        }
        radios()[0].click();
        await advance();
        expect(posts()).toHaveLength(0);
        submit()!.click();
        await advance();
        expect(posts()).toHaveLength(1);
        expect(posts()[0].body).toMatchObject({ label: "nightowl", tld: rows[0], maxRoyaltyBps: 600 });
        if (scenario === "subset") expect(quotes("lights")).toHaveLength(3);
        return;
      }

      if (scenario === "explicit") {
        setInputValue(input()!, "nightowl");
        await advance();
        radios()[1].click();
        await advance();
        radios()[0].click();
        await advance();
      } else {
        paused = true;
        await advance(1100);
        setInputValue(input()!, "nightowl");
        await advance();
      }
      paused = false;
      pending = settled = true;
      await advance(2100);
      expect(input()?.value).toBe("nightowl");
      expect(posts()).toHaveLength(0);
      const before = reads();
      if (scenario === "gone") pending = false;
      hold = scenario === "edit";
      setInputValue(input()!, "");
      await advance();
      expect(reads()).toBe(before + (scenario === "explicit" ? 0 : 1));
      if (scenario === "edit") {
        setInputValue(input()!, "newlabel");
        release();
      }
      await advance(4100);
      expect(reads()).toBe(before + (scenario === "explicit" ? 0 : 1));
      if (scenario === "resume") {
        expect(posts()).toHaveLength(1);
        expect(posts()[0].url).toContain(REQUEST_ID + "/resume");
      } else {
        expect(posts()).toHaveLength(0);
      }
      if (scenario === "resume" || scenario === "signed") {
        expect(requests.some((req) => req.method === "GET" && req.url.includes(REQUEST_ID))).toBe(true);
        expect(document.body.textContent).toContain("wavecrest.lights");
      } else {
        expect(input()?.value).toBe(scenario === "edit" ? "newlabel" : "");
        expect(requests.some((req) => req.url.includes(REQUEST_ID))).toBe(false);
      }
    },
  );

  describe("clear public handle", () => {
    const first = makeHolding({ isChosen: true });
    const second = makeHolding({ label: "wavecrest", tokenId: "2" });
    const owned = [{ ...first, isChosen: false }, second];
    const cleared = makeHoldings(owned, { selectionRevision: 4 });
    const changed = makeHoldings([owned[0]!, { ...second, isChosen: true }], { selectionRevision: 4 });

    function page(pending = false) {
      let holdings = makeHoldings([first, second]);
      let unavailable = false;
      let claim: MemberNameClaimView | null = pending ? makeClaim({ tld: "lights" }) : null;
      let expired: MemberNameClaimView | null = null;
      let answer!: (res: Response) => void;
      let lose!: () => void;
      const { fetchMock, requests } = createTransport(({ url, method }) => {
        if (url.endsWith("/tlds")) return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }, { tld: "lights", claimsEnabled: true, order: 1 }],
        });
        if (url.endsWith("/mine")) return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "lights", claim });
        if (url.endsWith("/holdings")) return unavailable ? jsonResponse({}, 503) : jsonResponse(holdings);
        if (url.endsWith(REQUEST_ID)) return jsonResponse(expired ?? claim);
        if (method === "POST" && url.endsWith("/resume?tld=lights")) {
          claim = makeClaim({ tld: "lights" });
          return jsonResponse(claim);
        }
        if (method === "PUT") return jsonResponse({
          schema: "pirate.v5-primary-handle/1", primary: changed.primary, selectionRevision: 4,
        });
        if (method === "DELETE") return new Promise<Response>((resolve, reject) => {
          answer = resolve;
          lose = () => reject(new TypeError("lost reply"));
        });
        return jsonResponse({}, 404);
      });
      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-clear", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      const mount = () => disposers.push(render(() =>
        <HandlesPage client={client} market="#market" onBack={() => {}} pollIntervalMs={20} lostPutBackoffMs={[30]} />, host));
      mount();
      return {
        host,
        reload() { disposers.pop()!(); mount(); },
        choice: () => [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")].map((input) => input.checked),
        clear: () => buttonByText(host, "Clear public handle"),
        writes: () => requests.filter((req) => req.method !== "GET"),
        reads: () => requests.filter((req) => req.url.endsWith("/holdings")).length,
        show(view: MemberHoldingsViewV5) { holdings = view; unavailable = false; },
        failReads() { unavailable = true; },
        polls: () => requests.filter((req) => req.url.endsWith(REQUEST_ID)),
        signed() { claim = makeClaim({ tld: "lights" }); },
        expireWithSuccessor() {
          expired = makeClaim({ tld: "lights", state: "expired-unconsumed", transactionHash: TX_HASH });
          claim = makeClaim({
            tld: "lights", label: "wavecrest", requestId: "0x" + "7b".repeat(32),
            requestHash: "0x" + "8c".repeat(32), transactionHash: null,
          });
        },
        unsigned() { claim = makeClaim({ tld: "lights", transactionHash: null }); },
        settleClaim() { claim = makeClaim({ tld: "lights", state: "consumed" }); },
        success() { answer(jsonResponse({ schema: "pirate.v5-primary-handle/1", primary: null, selectionRevision: 4 })); },
        conflict() { answer(jsonResponse({ error: "selection_conflict" }, 409)); },
        lose() { lose(); },
      };
    }

    test("Enter clears only the displayed revision, preserves ownership and survives reload", async () => {
      const user = userEvent.setup();
      const ui = page();
      await vi.waitFor(() => expect(ui.choice()).toEqual([true, false]));
      expect(ui.host.textContent).toContain("public profile");
      const clear = ui.clear()!;
      expect(clear).toBeTruthy();
      expect(document.getElementById(clear.getAttribute("aria-describedby")!)?.textContent).toContain("keep");
      clear.focus();
      await user.keyboard("{Enter}");
      clear.click();
      expect(ui.writes()).toEqual([expect.objectContaining({
        method: "DELETE", url: "/api/pirate-names/primary", credentials: "same-origin",
        headers: expect.objectContaining({ "x-csrf-token": "csrf-clear" }),
        body: { expectedSelectionRevision: 3 },
      })]);
      ui.failReads();
      ui.success();
      await vi.waitFor(() => expect(ui.reads()).toBeGreaterThan(1));
      expect(ui.choice()).toEqual([true, false]);
      expect(ui.host.textContent).toContain("Checking");
      ui.show(cleared);
      await vi.waitFor(() => expect(ui.choice()).toEqual([false, false]));
      expect(ui.host.textContent).toContain("Public handle cleared");
      ui.reload();
      await vi.waitFor(() => expect(ui.choice()).toEqual([false, false]));
      expect(ui.host.textContent).toContain(first.shownName);
      expect(ui.host.textContent).toContain(second.shownName);
      expect(ui.clear()).toBeUndefined();
      expect(ui.writes()).toHaveLength(1);
    });

    test.each(["conflict", "lost", "acknowledged", "unchanged"] as const)("reads back after %s without reissuing DELETE", async (outcome) => {
      vi.useFakeTimers();
      const ui = page();
      const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
      await tick(1);
      expect(ui.clear()).toBeTruthy();
      ui.clear()!.click();
      if (outcome === "conflict") {
        ui.show(changed);
        ui.conflict();
      } else {
        if (outcome !== "unchanged") ui.show(makeHoldings(owned, { selectionRevision: 3 }));
        if (outcome === "acknowledged") ui.success();
        else ui.lose();
      }
      await tick(40);
      expect(ui.host.querySelector("[role=alert]")).toBeTruthy();
      expect(ui.host.textContent).not.toContain("Public handle cleared");
      if (outcome === "lost" || outcome === "acknowledged") {
        ui.show({ ...cleared, indexUpToDate: false });
        await tick(25);
        expect(ui.host.textContent).not.toContain("Public handle cleared");
        ui.show(cleared);
        await tick(25);
        if (outcome === "acknowledged") {
          expect(ui.host.querySelector("[role=alert]")).toBeNull();
          expect(ui.host.textContent).toContain("Public handle cleared");
        } else {
          expect(ui.host.querySelector("[role=alert]")?.textContent).toContain("Couldn’t confirm");
          expect(ui.host.textContent).not.toContain("Public handle cleared");
        }
        expect(ui.choice()).toEqual([false, false]);
      } else {
        expect(ui.choice()).toEqual(outcome === "conflict" ? [false, true] : [true, false]);
      }
      await tick(300);
      const reads = ui.reads();
      await tick(300);
      expect(ui.reads()).toBe(reads);
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE"]);
    });

    test.each(["lost conflict", "later revision"] as const)("unmarked holdings cannot prove a clear after a %s", async (scenario) => {
      vi.useFakeTimers();
      const ui = page();
      const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
      await tick(1);
      ui.clear()!.click();
      const selectionRevision = scenario === "lost conflict" ? 4 : 5;
      // The newer choice can be hidden until the indexed holder catches up.
      ui.show({ ...cleared, selectionRevision });
      if (scenario === "lost conflict") ui.lose();
      else ui.success();
      await tick(1);
      expect(ui.host.textContent).not.toContain("Public handle cleared");
      await tick(75);
      expect(ui.host.querySelector("[role=alert]")?.textContent).toContain("Couldn’t confirm");
      ui.show({ ...changed, selectionRevision, primary: { ...changed.primary!, selectionRevision } });
      await tick(40);
      expect(ui.choice()).toEqual([false, true]);
      expect(ui.host.textContent).not.toContain("Public handle cleared");
      const reads = ui.reads();
      await tick(300);
      expect(ui.reads()).toBe(reads);
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE"]);
    });

    test.each(["click", "Enter"] as const)("Refresh handles via %s leaves a newly discovered unsigned claim idle", async (action) => {
      vi.useFakeTimers();
      const ui = page();
      const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
      await tick(1);
      ui.clear()!.click();
      ui.show(changed);
      ui.conflict();
      await tick(40);
      const before = ui.reads();
      ui.unsigned();
      const button = buttonByText(ui.host, "Refresh handles")!;
      if (action === "click") button.click();
      else {
        button.focus();
        await userEvent.setup({ delay: null }).keyboard("{Enter}");
      }
      await tick(100);
      expect(ui.reads()).toBe(before + 1);
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE"]);

      // Opening the claim sheet still revalidates the unsigned row and starts recovery.
      buttonByText(ui.host, "Add handle")!.click();
      await tick(45);
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE", "POST"]);
      expect(ui.writes()[1]!.url).toBe(`/api/pirate-names/claims/${REQUEST_ID}/resume?tld=lights`);
    });

    test.each(["refresh", "clear", "switch"] as const)(
      "%s cannot start polling a signed claim or resume its distinct unsigned successor after expiry",
      async (action) => {
        vi.useFakeTimers();
        const ui = page();
        const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
        await tick(1);
        if (action === "refresh") {
          ui.clear()!.click();
          ui.show(changed);
          ui.conflict();
          await tick(40);
        }
        const before = ui.reads();
        ui.signed();
        if (action === "refresh") buttonByText(ui.host, "Refresh handles")!.click();
        else if (action === "switch") {
          ui.host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click();
          ui.show(changed);
        } else {
          ui.clear()!.click();
          ui.show(cleared);
          ui.success();
        }
        await tick(1);
        expect(ui.reads()).toBe(before + 1);
        ui.expireWithSuccessor();
        await tick(21);
        await tick(60);
        expect(ui.writes().filter((req) => req.method === "POST").map((req) => req.url)).toEqual([]);
        expect(ui.polls()).toHaveLength(0);
        expect(ui.writes().map((req) => req.method)).toEqual([action === "switch" ? "PUT" : "DELETE"]);
      },
    );

    test("Add handle starts signed recovery after a read-only refresh left the claim idle", async () => {
      vi.useFakeTimers();
      const ui = page();
      const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
      await tick(1);
      ui.clear()!.click();
      ui.show(changed);
      ui.conflict();
      await tick(40);
      ui.signed();
      buttonByText(ui.host, "Refresh handles")!.click();
      await tick(45);
      expect(ui.polls()).toHaveLength(0);
      buttonByText(ui.host, "Add handle")!.click();
      await tick(25);
      expect(ui.polls()).toHaveLength(1);
      expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE"]);
    });

    test.each(["clear", "late clear", "switch", "switch retry"] as const)(
      "%s readback never starts an unsigned resume when the pending row first appears",
      async (action) => {
        vi.useFakeTimers();
        const ui = page();
        const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
        await tick(1);
        const switching = action.startsWith("switch");
        if (switching) {
          ui.host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click();
          if (action === "switch retry") {
            ui.failReads();
            await tick(5);
          }
          ui.show(changed);
        } else {
          ui.clear()!.click();
          if (action === "late clear") {
            ui.lose();
            await tick(40);
          } else {
            ui.success();
          }
          ui.show(cleared);
        }
        const before = ui.reads();
        ui.unsigned();
        await tick(300);
        expect(ui.reads()).toBeGreaterThan(before);
        expect(ui.choice()).toEqual([false, switching]);
        expect(ui.writes().map((req) => req.method)).toEqual([switching ? "PUT" : "DELETE"]);
      },
    );

    test("a delayed claim and newer selection survive an older clear reply", async () => {
      vi.useFakeTimers();
      const ui = page(true);
      await vi.advanceTimersByTimeAsync(5);
      flush();
      expect(ui.clear()).toBeTruthy();
      ui.clear()!.click();
      ui.settleClaim();
      ui.show(makeHoldings([...owned, makeHolding({ tld: "lights", tokenId: "42", isChosen: true })], { selectionRevision: 5 }));
      await vi.advanceTimersByTimeAsync(60);
      flush();
      expect(ui.host.textContent).toContain("nightowl.lights");
      ui.success();
      await vi.advanceTimersByTimeAsync(80);
      flush();
      expect(ui.choice()).toEqual([false, false, true]);
      expect(ui.host.textContent).not.toContain("Public handle cleared");
      expect(ui.writes().map((req) => req.method)).toEqual(["DELETE"]);
    });
  });

  test("handles loading, failure/reload, primary switch, 409 conflict with notKept, grace rows, omitted Renew, and hidden onAdd", async () => {
    let failInitial = true;
    let conflictPrimary = false;
    let currentHoldings = makeHoldings(
      [
        makeHolding({
          tld: "harbor",
          label: "xn--nightowl-9565g",
          shownName: "🌊nightowl.harbor",
          isChosen: true,
          expiresAt: String(Math.floor(Date.UTC(2027, 11, 28) / 1000)),
        }),
        makeHolding({
          tld: "lights",
          label: "nightowl",
          shownName: "nightowl.lights",
          isChosen: false,
          expiresAt: String(Math.floor(Date.UTC(2027, 0, 10) / 1000)),
        }),
        makeHolding({
          tld: "harbor",
          label: "expired1",
          shownName: "expired1.harbor",
          status: "grace",
          selectable: false,
          isChosen: false,
          expiresAt: String(Math.floor(Date.UTC(2026, 11, 20) / 1000)),
          graceEndsAt: String(Math.floor(Date.UTC(2027, 0, 19) / 1000)),
        }),
      ],
      { selectionRevision: 7 },
    );

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        // Must NEVER include wallet/address/wallets query params
        expect(parsed.search).toBe("");
        if (failInitial) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse(currentHoldings);
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }),
          tlds: [
            { tld: "harbor", claimsEnabled: true, claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }) },
            { tld: "lights", claimsEnabled: true, claim: makeClaim({ tld: "lights", label: "nightowl", state: "consumed" }) },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        if (conflictPrimary) {
          currentHoldings = makeHoldings(
            currentHoldings.holdings.map((h) => ({
              ...h,
              isChosen: h.shownName === "nightowl.lights",
            })),
            { selectionRevision: 9 },
          );
          return jsonResponse({ error: "selection_revision_conflict" }, 409);
        }
        const body = req.body as { tld: string; label: string; expectedSelectionRevision: number };
        const updated = currentHoldings.holdings.map((h) => ({
          ...h,
          isChosen: h.tld === body.tld && h.label === body.label,
        }));
        currentHoldings = makeHoldings(updated, { selectionRevision: body.expectedSelectionRevision + 1 });
        return jsonResponse({
          schema: "pirate.v5-primary-handle/1",
          selectionRevision: currentHoldings.selectionRevision,
          primary: currentHoldings.primary,
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-handles-1",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} />, host),
    );

    // Failed state on initial error -> Try again reloads
    await vi.waitFor(() => {
      expect(host.textContent).toContain(nameText("loadFailed", {}, "en"));
    });
    failInitial = false;
    buttonByText(host, nameText("tryAgain", {}, "en"))?.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("🌊nightowl.harbor");
    });

    // Renew button MUST NOT render in Q1
    expect(buttonByText(host, nameText("renew", {}, "en"))).toBeUndefined();
    // Add handle MUST be hidden since both TLDs have consumed free claims
    expect(host.textContent).not.toContain(nameText("add", {}, "en"));

    // Dates formatted via nameDay, grace row disabled
    expect(host.textContent).toContain(
      nameText("expiresOn", { date: nameDay(Date.UTC(2027, 11, 28), true, "en") }, "en"),
    );
    expect(host.textContent).toContain(
      nameText("expired", { date: nameDay(Date.UTC(2027, 0, 19), false, "en") }, "en"),
    );

    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(radios).toHaveLength(3);
    expect(radios[0]!.checked).toBe(true);
    expect(radios[2]!.disabled).toBe(true);

    // Switch shown name to nightowl.lights
    radios[1]!.click();
    await vi.waitFor(() => {
      const puts = requests.filter((r) => r.method === "PUT" && r.url === "/api/pirate-names/primary");
      expect(puts).toHaveLength(1);
      expect(puts[0]!.credentials).toBe("same-origin");
      expect(puts[0]!.headers["x-csrf-token"]).toBe("csrf-handles-1");
      expect(puts[0]!.body).toEqual({
        tld: "lights",
        label: "nightowl",
        expectedSelectionRevision: 7,
      });
    });
    // Wait for the PUT response microtasks + finally(switching = false) to settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    flush();
    const updatedRadios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(updatedRadios[1]!.checked).toBe(true);
    expect(host.querySelector("[role='alert']")).toBeNull();

    // 409 conflict where server kept nightowl.lights restores mark to nightowl.lights and sets notKept alert
    conflictPrimary = true;
    updatedRadios[0]!.click();
    await vi.waitFor(() => {
      expect(host.querySelector("[role='alert']")?.textContent?.trim()).toBe(nameText("showFailed", {}, "en"));
    });
    const afterConflictRadios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(afterConflictRadios[1]!.checked).toBe(true);
  });

  test("renders HandlesPage and ClaimHandleFlow in Arabic (?lang=ar) with RTL direction and Arabic dates", async () => {
    history.replaceState(null, "", "?lang=ar");

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          makeHoldings([
            makeHolding({
              tld: "harbor",
              label: "nightowl",
              shownName: "nightowl.harbor",
              isChosen: true,
              expiresAt: String(Math.floor(Date.UTC(2027, 11, 28) / 1000)),
            }),
          ]),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }),
          tlds: [
            { tld: "harbor", claimsEnabled: true, claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }) },
            { tld: "lights", claimsEnabled: true, claim: null },
          ],
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-ar-1",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} quoteDebounceMs={0} />,
        host,
      ),
    );

    await vi.waitFor(() => {
      expect(host.textContent).toContain("nightowl.harbor");
    });

    const rtlRoot = host.querySelector<HTMLElement>("[dir='rtl'][lang='ar']");
    expect(rtlRoot).toBeTruthy();
    expect(host.textContent).toContain(nameText("handles", {}, "ar"));
    expect(host.textContent).toContain(nameDay(Date.UTC(2027, 11, 28), true, "ar"));
    expect(host.textContent).toContain(nameText("add", {}, "ar"));
    expect(host.textContent).not.toContain("Handles");
    expect(host.textContent).not.toContain("Add handle");

    expect(host.textContent).toContain("ملفك الشخصي العام");
    expect(buttonByText(host, "إلغاء اختيار الاسم العام")).toBeTruthy();

    // Open claim sheet in Arabic
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(nameText("add", {}, "ar")),
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(nameText("choose", {}, "ar"));
    });
    expect(document.body.textContent).toContain(nameText("hint", {}, "ar"));
    expect(document.body.textContent).not.toContain("Choose your handle");
    expect(document.querySelector("form")?.textContent).toContain("ملفك الشخصي العام");
  });

  test("closing sheet in slow keeps polling, reopening shows waiting for that name, and settlement updates Handles without reload", async () => {
    vi.useFakeTimers();
    let settled = false;
    let currentHoldings = makeHoldings([]);
    let currentMine: MemberNameMineView = {
      schema: "pirate.v4-name-mine/1",
      tld: "harbor",
      claim: null,
      tlds: [{ tld: "harbor", claimsEnabled: true, claim: null }],
    };

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(currentHoldings);
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse(currentMine);
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        currentMine = {
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ state: "pending" }),
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: makeClaim({ state: "pending" }) }],
        };
        return jsonResponse(makeClaim({ state: "pending" }), 202);
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        if (settled) {
          const consumed = makeClaim({ state: "consumed" });
          currentMine = {
            schema: "pirate.v4-name-mine/1",
            tld: "harbor",
            claim: consumed,
            tlds: [{ tld: "harbor", claimsEnabled: true, claim: consumed }],
          };
          currentHoldings = makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true });
          return jsonResponse(consumed);
        }
        return jsonResponse(makeClaim({ state: "pending" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-slow-bg",
      nowMs: () => NOW_MS,
    });

    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            quoteDebounceMs={0}
            pollIntervalMs={5_000}
            slowAfterMs={20_000}
          />
        ),
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();

    // Open Add handle sheet
    const openAdd = () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes(nameText("add", {}, "en")),
      );
      expect(btn).toBeTruthy();
      btn!.click();
      flush();
    };
    openAdd();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    const input = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']")!;
    setInputValue(input, "nightowl");
    await vi.advanceTimersByTimeAsync(10);
    flush();

    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(20_000);
    flush();
    expect(document.body.textContent).toContain(nameText("stillClaiming", {}, "en"));

    // Close the sheet via Continue while in slow
    buttonByText(document.body, nameText("next", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    // Reopen Add handle before settlement: MUST show waiting/slow for nightowl.harbor, NOT an empty form
    openAdd();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(document.body.querySelector("input[aria-label='Handle']")).toBeNull();
    expect(document.body.textContent).toContain("nightowl.harbor");
    expect(document.body.textContent).toContain(nameText("stillClaiming", {}, "en"));

    // Close again, then let the claim settle in the background without any page reload
    buttonByText(document.body, nameText("next", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    settled = true;
    await vi.advanceTimersByTimeAsync(10_000);
    flush();

    // List now shows nightowl.harbor as chosen, and Add handle is hidden since harbor is used!
    expect(host.textContent).toContain("nightowl.harbor");
    const radio = host.querySelector<HTMLInputElement>("input[type='radio']");
    expect(radio?.checked).toBe(true);
    expect(host.textContent).not.toContain(nameText("add", {}, "en"));
  });

  test("accepts valid empty no-TLD /mine and /tlds and hides Add handle", async () => {
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([]));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({ schema: "pirate.v4-name-tlds/1", tlds: [] });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "", claim: null, tlds: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-empty", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} />, host),
    );

    await vi.waitFor(() => {
      expect(host.textContent).toContain(nameText("none", {}, "en"));
    });
    expect(host.textContent).not.toContain(nameText("add", {}, "en"));
    expect(host.textContent).not.toContain(nameText("loadFailed", {}, "en"));
  });

  test("delayed PUT /primary response after background claim completion does not wipe out the newly claimed handle", async () => {
    let resolveDelayedPut!: (res: Response) => void;
    let claimSettled = false;

    const existingA = makeHolding({ tld: "harbor", label: "existinga", shownName: "existinga.harbor", tokenId: "1", isChosen: true });
    const existingB = makeHolding({ tld: "harbor", label: "existingb", shownName: "existingb.harbor", tokenId: "2", isChosen: false });
    const newClaimed = makeHolding({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", tokenId: "42", isChosen: true });

    let currentHoldings = makeHoldings([existingA, existingB], { indexedBlockNumber: "1000", selectionRevision: 2 });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(currentHoldings);
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "lights",
          claim: claimSettled
            ? makeClaim({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", state: "consumed" })
            : makeClaim({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", state: "pending" }),
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        if (claimSettled) {
          return jsonResponse(makeClaim({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", state: "consumed" }));
        }
        return jsonResponse(makeClaim({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", state: "pending" }));
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        return new Promise<Response>((resolve) => {
          resolveDelayedPut = resolve;
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-order", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("existinga.harbor"));

    // Start primary switch to existingb.harbor (delayed in flight)
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();
    await vi.waitFor(() => expect(resolveDelayedPut).toBeTypeOf("function"));

    // While PUT is still in flight, background claim settles at block 1001 with newclaim1.lights
    claimSettled = true;
    currentHoldings = makeHoldings(
      [
        { ...existingA, isChosen: false },
        { ...existingB, isChosen: false },
        newClaimed,
      ],
      { indexedBlockNumber: "1001", selectionRevision: 4 },
    );
    await vi.waitFor(() => expect(host.textContent).toContain("newclaim1.lights"));

    // Now the older delayed PUT /primary resolves -> MUST NOT wipe out newclaim1.lights!
    resolveDelayedPut(
      jsonResponse({
        schema: "pirate.v5-primary-handle/1",
        selectionRevision: 3,
        primary: {
          tld: "harbor",
          label: "existingb",
          name: "existingb.harbor",
          shownName: "existingb.harbor",
          tokenId: "2",
          generation: "1",
          expectedRecordVersion: "1",
          chosenWallet: RECIPIENT,
          selectionRevision: 3,
          chosenAtMs: NOW_MS,
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 30));
    flush();
    expect(host.textContent).toContain("newclaim1.lights");
  });

  test("lost PUT /primary answer where reloaded /holdings shows picked name as chosen clears notKept with zero alert", async () => {
    let putCalled = false;
    let holdingsReads = 0;
    const h1 = makeHolding({ tld: "harbor", label: "firstone", shownName: "firstone.harbor", tokenId: "1", isChosen: true });
    const h2 = makeHolding({ tld: "lights", label: "secondone", shownName: "secondone.lights", tokenId: "2", isChosen: false });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        return jsonResponse(
          makeHoldings(
            putCalled
              ? [{ ...h1, isChosen: false }, { ...h2, isChosen: true }]
              : [h1, h2],
            { selectionRevision: putCalled ? 4 : 3 },
          ),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        putCalled = true;
        throw new TypeError("lost primary response");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-lost-put", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} />, host),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("secondone.lights"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    await vi.waitFor(() => {
      expect(putCalled).toBe(true);
      expect(holdingsReads).toBe(2);
      const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      expect(updated[1]!.checked).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    flush();
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  test("reads /mine sequentially BEFORE /holdings inside refresh() (never parallel)", async () => {
    const events: string[] = [];
    const { fetchMock } = createTransport(async (req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        events.push("mine:start");
        await new Promise((resolve) => setTimeout(resolve, 15));
        events.push("mine:end");
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        events.push("holdings:start");
        events.push("holdings:end");
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })]));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-seq", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} />, host),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("nightowl.harbor"));
    expect(events).toEqual(["mine:start", "mine:end", "holdings:start", "holdings:end"]);
  });

  test("invalidated earlier refresh() is dropped and queued follow-up converges to authoritative server state", async () => {
    let resolveStaleRefreshHoldings!: (res: Response) => void;
    let holdingsCalls = 0;

    const hA = makeHolding({ tld: "harbor", label: "existinga", shownName: "existinga.harbor", tokenId: "1", isChosen: true });
    const hB = makeHolding({ tld: "harbor", label: "existingb", shownName: "existingb.harbor", tokenId: "2", isChosen: false });
    const hNew = makeHolding({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", tokenId: "42", isChosen: false });

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsCalls += 1;
        if (holdingsCalls === 1) {
          // Initial load: block 1000, rev 2, hA chosen
          return jsonResponse(makeHoldings([hA, hB], { indexedBlockNumber: "1000", selectionRevision: 2 }));
        }
        if (holdingsCalls === 2) {
          // Claim-consumed refresh: held in flight while member switches primary to hB!
          return new Promise<Response>((resolve) => {
            resolveStaleRefreshHoldings = resolve;
          });
        }
        // Queued follow-up refresh: authoritative block 1001, rev 3, hB chosen, hNew present
        return jsonResponse(
          makeHoldings(
            [{ ...hA, isChosen: false }, { ...hB, isChosen: true }, hNew],
            { indexedBlockNumber: "1001", selectionRevision: 3 },
          ),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        const settled = holdingsCalls >= 2;
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "lights",
          claim: makeClaim({
            tld: "lights",
            label: "newclaim1",
            shownName: "newclaim1.lights",
            state: settled ? "consumed" : "pending",
          }),
          tlds: [
            { tld: "harbor", claimsEnabled: true, claim: makeClaim({ tld: "harbor", label: "existinga", state: "consumed" }) },
            {
              tld: "lights",
              claimsEnabled: true,
              claim: makeClaim({
                tld: "lights",
                label: "newclaim1",
                shownName: "newclaim1.lights",
                state: settled ? "consumed" : "pending",
              }),
            },
          ],
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        return jsonResponse(
          makeClaim({ tld: "lights", label: "newclaim1", shownName: "newclaim1.lights", state: "consumed" }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        const body = req.body as { tld: string; label: string; expectedSelectionRevision: number };
        return jsonResponse({
          schema: "pirate.v5-primary-handle/1",
          selectionRevision: body.expectedSelectionRevision + 1,
          primary: {
            tld: body.tld,
            label: body.label,
            name: `${body.label}.${body.tld}`,
            shownName: `${body.label}.${body.tld}`,
            tokenId: body.label === "existingb" ? "2" : "1",
            generation: "1",
            expectedRecordVersion: "1",
            chosenWallet: RECIPIENT,
            selectionRevision: body.expectedSelectionRevision + 1,
            chosenAtMs: NOW_MS,
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-one-reader", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={10} />,
        host,
      ),
    );

    // Wait for the claim-consumed refresh() to be in flight
    await vi.waitFor(() => expect(resolveStaleRefreshHoldings).toBeTypeOf("function"));

    // Member switches primary to existingb.harbor while claim-consumed refresh() is in flight:
    // invalidates the in-flight refresh(), queues ONE follow-up, and waits until nothing is owed before PUT!
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    // Release the invalidated run with stale rev 2 (hA chosen) -> MUST be dropped, then follow-up runs and converges!
    resolveStaleRefreshHoldings(
      jsonResponse(makeHoldings([hA, hB, hNew], { indexedBlockNumber: "1001", selectionRevision: 2 })),
    );

    await vi.waitFor(() => {
      expect(host.textContent).toContain("newclaim1.lights");
      expect(holdingsCalls).toBe(3);
    });
    const finalRadios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(finalRadios[1]!.checked).toBe(true);
    expect(host.querySelector("[role='alert']")).toBeNull();
    expect(host.textContent).not.toContain(nameText("add", {}, "en"));

    // Next switch sends authoritative expectedSelectionRevision: 3 (not rolled back to 2!)
    finalRadios[0]!.click();
    await vi.waitFor(() => {
      const puts = requests.filter((r) => r.method === "PUT" && r.url === "/api/pirate-names/primary");
      expect(puts).toHaveLength(1);
      expect((puts[0]!.body as Record<string, unknown>).expectedSelectionRevision).toBe(3);
    });
  });

  test("lost PUT /primary rechecks with bounded backoff when immediate read still shows old revision, then confirms without notKept", async () => {
    let holdingsReads = 0;
    const h1 = makeHolding({ tld: "harbor", label: "firstone", shownName: "firstone.harbor", tokenId: "1", isChosen: true });
    const h2 = makeHolding({ tld: "lights", label: "secondone", shownName: "secondone.lights", tokenId: "2", isChosen: false });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads <= 2) {
          // Read 1 (initial) and Read 2 (immediate recheck after lost PUT) still show old rev 3
          return jsonResponse(makeHoldings([h1, h2], { selectionRevision: 3 }));
        }
        // Read 3 (bounded backoff recheck) confirms server committed h2 at rev 4
        return jsonResponse(
          makeHoldings([{ ...h1, isChosen: false }, { ...h2, isChosen: true }], { selectionRevision: 4 }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        throw new TypeError("lost primary response");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-recheck", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            pollIntervalMs={15}
            lostPutBackoffMs={[10, 20]}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("secondone.lights"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    await vi.waitFor(() => {
      expect(holdingsReads).toBe(3);
      const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      expect(updated[1]!.checked).toBe(true);
    });
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  test("transferred-away consumed claim stops catch-up polling once indexedBlockNumber >= receipt.blockNumber", async () => {
    let holdingsReads = 0;
    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads === 1) {
          // Trailing block 1000 (< receipt block 1001)
          return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
        }
        // Caught up to block 1001, but token was transferred away (not in wallet)
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1001" }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }),
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-xfer", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(holdingsReads).toBe(2));
    // Wait several poll intervals to verify catch-up polling stopped cleanly!
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(holdingsReads).toBe(2);
  });

  test("resumes holdings catch-up on initial mount when /mine has a consumed claim trailing the indexed block", async () => {
    let holdingsReads = 0;
    const claimed = makeHolding({
      tld: "harbor",
      label: "nightowl",
      shownName: "nightowl.harbor",
      tokenId: "42",
      isChosen: true,
    });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads === 1) {
          // Initial holdings: indexUpToDate: true at block 1000, BEFORE consumed receipt block 1001
          return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
        }
        return jsonResponse(makeHoldings([claimed], { indexUpToDate: true, indexedBlockNumber: "1001" }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }),
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-catchup", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    // Automatically catches up and shows nightowl.harbor without reloading
    await vi.waitFor(() => expect(host.textContent).toContain("nightowl.harbor"));
    expect(holdingsReads).toBe(2);
  });

  test("claimed handle transferred away before indexing closes the sheet cleanly without ready or failure text", async () => {
    const onClose = vi.fn();
    let holdingsReads = 0;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(makeClaim({ state: "consumed" }), 200);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        // Caught up to receipt block 1001, but token is no longer in member's holdings (transferred away)
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1001" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-xfer-sheet", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={onClose}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(document.body.textContent).not.toContain(nameText("ready", {}, "en"));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    expect(holdingsReads).toBe(1);
  });

  test("PUT /primary 200 followed by another choice on refresh updates mark with zero failure alert", async () => {
    let putDone = false;
    const h1 = makeHolding({ tld: "harbor", label: "firstone", shownName: "firstone.harbor", tokenId: "1", isChosen: true });
    const h2 = makeHolding({ tld: "lights", label: "secondone", shownName: "secondone.lights", tokenId: "2", isChosen: false });
    const h3 = makeHolding({ tld: "tide", label: "thirdone", shownName: "thirdone.tide", tokenId: "3", isChosen: false });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        // After PUT 200 for h2, another device chose h3 at rev 5
        return jsonResponse(
          makeHoldings(
            putDone
              ? [{ ...h1, isChosen: false }, { ...h2, isChosen: false }, { ...h3, isChosen: true }]
              : [h1, h2, h3],
            { selectionRevision: putDone ? 5 : 3 },
          ),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        putDone = true;
        return jsonResponse({
          schema: "pirate.v5-primary-handle/1",
          selectionRevision: 4,
          primary: {
            tld: "lights",
            label: "secondone",
            name: "secondone.lights",
            shownName: "secondone.lights",
            tokenId: "2",
            generation: "1",
            expectedRecordVersion: "1",
            chosenWallet: RECIPIENT,
            selectionRevision: 4,
            chosenAtMs: NOW_MS,
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-200-other", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(() => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} />, host),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("thirdone.tide"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    await vi.waitFor(() => {
      const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      expect(updated[2]!.checked).toBe(true);
    });
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  test.each(["accepted", "missed"] as const)(
    "mounted HandlesPage keeps lost-POST recovery alive across a 503 refresh failure (%s POST)",
    async (mode) => {
      let postCount = 0;
      let recoveryHoldingsFailures = 0;
      let claimAcceptedOnServer = false;

      const { fetchMock, requests } = createTransport((req) => {
        const parsed = new URL(req.url, "https://community.example");
        if (parsed.pathname === "/api/pirate-names/tlds") {
          return jsonResponse({
            schema: "pirate.v4-name-tlds/1",
            tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/mine") {
          return jsonResponse({
            schema: "pirate.v4-name-mine/1",
            tld: "harbor",
            claim: claimAcceptedOnServer ? makeClaim({ state: "consumed" }) : null,
          });
        }
        if (parsed.pathname === "/api/pirate-names/holdings") {
          // Fail the FIRST recovery refresh after the lost POST with 503
          if (postCount === 1 && recoveryHoldingsFailures === 0) {
            recoveryHoldingsFailures += 1;
            return jsonResponse({ error: "unavailable" }, 503);
          }
          return jsonResponse(
            claimAcceptedOnServer
              ? makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" })
              : makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }),
          );
        }
        if (parsed.pathname === "/api/pirate-names/quote") {
          return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
        }
        if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
          postCount += 1;
          if (postCount === 1) {
            if (mode === "accepted") claimAcceptedOnServer = true;
            throw new TypeError("lost POST answer");
          }
          claimAcceptedOnServer = true;
          return jsonResponse(makeClaim({ state: "consumed" }), 200);
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-lost-503", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(
        render(
          () => (
            <HandlesPage
              client={client}
              market="https://opensea.io"
              onBack={() => {}}
              quoteDebounceMs={0}
              pollIntervalMs={15}
            />
          ),
          host,
        ),
      );

      await vi.waitFor(() => expect(host.textContent).toContain(nameText("add", {}, "en")));
      const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes(nameText("add", {}, "en")),
      )!;
      addBtn.click();

      const input = await vi.waitFor(() => {
        const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
        expect(el).toBeTruthy();
        return el!;
      });
      setInputValue(input, "nightowl");
      await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
      buttonByText(document.body, nameText("claim", {}, "en"))!.click();

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
        expect(host.textContent).toContain("nightowl.harbor");
      });
      expect(recoveryHoldingsFailures).toBe(1);
      const posts = requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims");
      if (mode === "accepted") {
        expect(posts).toHaveLength(1);
      } else {
        expect(posts).toHaveLength(2);
        expect((posts[0]!.body as Record<string, unknown>).idempotencyKey).toBe(
          (posts[1]!.body as Record<string, unknown>).idempotencyKey,
        );
      }
    },
  );

  test("preserves consumed-claim catch-up timer across a transient 503 refresh failure", async () => {
    let holdingsReads = 0;
    const claimed = makeHolding({ tld: "harbor", label: "nightowl", shownName: "nightowl.harbor", tokenId: "42", isChosen: true });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads === 1) {
          return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
        }
        if (holdingsReads === 2) {
          // Transient 503 during catch-up
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse(makeHoldings([claimed], { indexUpToDate: true, indexedBlockNumber: "1001" }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ tld: "harbor", label: "nightowl", state: "consumed" }),
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-cu-503", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("nightowl.harbor"));
    expect(holdingsReads).toBe(3);
  });

  test.each(["next PUT", "Enter on refresh"] as const)("PUT /primary 200 followed by failed /mine refresh recovers authoritative revision 4 before %s", async (action) => {
    let putCount = 0;
    let failMineOnce = false;
    const h1 = makeHolding({ tld: "harbor", label: "firstone", shownName: "firstone.harbor", tokenId: "1", isChosen: true });
    const h2 = makeHolding({ tld: "lights", label: "secondone", shownName: "secondone.lights", tokenId: "2", isChosen: false });

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        if (putCount === 0) {
          return jsonResponse(makeHoldings([h1, h2], { selectionRevision: 3 }));
        }
        if (putCount === 1) {
          return jsonResponse(makeHoldings([{ ...h1, isChosen: false }, { ...h2, isChosen: true }], { selectionRevision: 4 }));
        }
        return jsonResponse(makeHoldings([{ ...h1, isChosen: true }, { ...h2, isChosen: false }], { selectionRevision: 5 }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        if (failMineOnce) {
          failMineOnce = false;
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        putCount += 1;
        const body = req.body as { tld: string; label: string; expectedSelectionRevision: number };
        if (putCount === 1) {
          failMineOnce = true;
        }
        return jsonResponse({
          schema: "pirate.v5-primary-handle/1",
          selectionRevision: body.expectedSelectionRevision + 1,
          primary: {
            tld: body.tld,
            label: body.label,
            name: `${body.label}.${body.tld}`,
            shownName: `${body.label}.${body.tld}`,
            tokenId: body.label === "secondone" ? "2" : "1",
            generation: "1",
            expectedRecordVersion: "1",
            chosenWallet: RECIPIENT,
            selectionRevision: body.expectedSelectionRevision + 1,
            chosenAtMs: NOW_MS,
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-rev4", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={500} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("secondone.lights"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];

    // Switch 1: PUT 200 (rev 3 -> 4), follow-up /mine fails once with 503
    radios[1]!.click();
    await vi.waitFor(() => expect(putCount).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 25));
    flush();

    if (action === "Enter on refresh") {
      const user = userEvent.setup();
      const refresh = buttonByText(host, "Refresh handles");
      const button = refresh ?? buttonByText(host, "Clear public handle")!;
      button.focus();
      await user.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(requests.filter((req) => req.url.endsWith("/mine"))).toHaveLength(3);
        expect(buttonByText(host, "Clear public handle")?.disabled).toBe(false);
      }, { timeout: 200 });
      expect(button).toBe(refresh);
      expect(host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.checked).toBe(true);
      expect(requests.filter((req) => req.method !== "GET").map((req) => req.method)).toEqual(["PUT"]);
      return;
    }

    // Switch 2 immediately after: MUST refresh authoritative rev 4 first, then send expectedSelectionRevision: 4!
    const radiosAfter1 = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radiosAfter1[0]!.click();
    await vi.waitFor(() => {
      const puts = requests.filter((r) => r.method === "PUT" && r.url === "/api/pirate-names/primary");
      expect(puts).toHaveLength(2);
      expect((puts[1]!.body as Record<string, unknown>).expectedSelectionRevision).toBe(4);
    });
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  test("lost PUT /primary confirmed by intervening sheet refresh during backoff shows zero failure alert even if final backoff read fails", async () => {
    let holdingsReads = 0;
    const h1 = makeHolding({ tld: "harbor", label: "firstone", shownName: "firstone.harbor", tokenId: "1", isChosen: true });
    const h2 = makeHolding({ tld: "lights", label: "secondone", shownName: "secondone.lights", tokenId: "2", isChosen: false });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads === 1 || holdingsReads === 2) {
          // Initial load (1) and immediate lost-PUT recheck (2) still show old rev 3
          return jsonResponse(makeHoldings([h1, h2], { selectionRevision: 3 }));
        }
        if (holdingsReads === 3) {
          // Intervening refresh from opening the Claim sheet confirms h2 at rev 4!
          return jsonResponse(
            makeHoldings([{ ...h1, isChosen: false }, { ...h2, isChosen: true }], { selectionRevision: 4 }),
          );
        }
        // Any subsequent backoff read fails with 503
        return jsonResponse({ error: "unavailable" }, 503);
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        throw new TypeError("lost primary response");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-intervene", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            lostPutBackoffMs={[60]}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("secondone.lights"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    // Wait for immediate lost-PUT recheck (read 2) to finish while still in 60ms backoff pause
    await vi.waitFor(() => expect(holdingsReads).toBe(2));

    // Intervening refresh via opening the Claim sheet confirms h2 (read 3)
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    await vi.waitFor(() => expect(holdingsReads).toBe(3));

    // Wait past the 60ms backoff window: MUST settle with h2 checked and ZERO alert!
    await new Promise((resolve) => setTimeout(resolve, 90));
    flush();
    const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(updated[1]!.checked).toBe(true);
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  test("stale holdings wait for a completed claim on TLD A cannot stop or mark a different pending claim on TLD B as ready", async () => {
    let resolveHoldingsA!: (res: Response) => void;
    const reqA = "0x" + "1c".repeat(32);
    const reqB = "0x" + "2d".repeat(32);
    let claimBPolls = 0;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(makeClaim({ requestId: reqA, tld: "harbor", label: "nameone1", state: "consumed" }));
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return new Promise<Response>((resolve) => {
          resolveHoldingsA = resolve;
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(reqB)}`) {
        claimBPolls += 1;
        return jsonResponse(makeClaim({ requestId: reqB, tld: "lights", label: "nametwo2", state: "pending" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-gen", nowMs: () => NOW_MS });
    const session = createMemberClaimSession({ client, pollIntervalMs: 15 });
    disposers.push(() => session.dispose());

    // Start claim A -> consumed -> waitForIndexedHoldings is in flight for A
    session.submit(
      {
        idempotencyKey: "key-claim-a-00000001",
        tld: "harbor",
        label: "nameone1",
        maxAnnualRenewalPriceAtomic: "0",
        renewalToken: RENEWAL_TOKEN,
        maxRoyaltyBps: 500,
        selectAsPrimary: true,
      },
      "nameone1",
    );
    await vi.waitFor(() => expect(resolveHoldingsA).toBeTypeOf("function"));

    // Now session switches to pending claim B on TLD lights
    session.resumePending(
      makeClaim({ requestId: reqB, tld: "lights", label: "nametwo2", shownName: "nametwo2.lights", state: "pending" }),
      [
        { tld: "harbor", claimsEnabled: true, order: 0 },
        { tld: "lights", claimsEnabled: true, order: 1 },
      ],
    );

    // Resolve stale holdings wait for A -> MUST NOT stop B's poll or mark B as done!
    resolveHoldingsA(
      jsonResponse(
        makeHoldings([makeHolding({ tld: "harbor", label: "nameone1", tokenId: "42", isChosen: true })], {
          indexUpToDate: true,
          indexedBlockNumber: "1001",
        }),
      ),
    );

    await vi.waitFor(() => expect(claimBPolls).toBeGreaterThanOrEqual(2));
    expect(session.phase()).toBe("waiting");
    expect(session.activeDisplay()).toEqual({ label: "nametwo2", tld: "lights" });
  });

  test("changed-terms 409 (renewal_price_changed) fails cleanly to Try again instead of replaying obsolete bounds", async () => {
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse({ error: "renewal_price_changed" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-terms", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en")));
    expect(requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims")).toHaveLength(1);
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();
    await vi.waitFor(() => expect(document.body.querySelector("input[aria-label='Handle']")).toBeTruthy());
  });

  test("reopening Add handle after a background claim completed in slow shows a fresh form instead of stale ready", async () => {
    vi.useFakeTimers();
    let settled = false;
    const claimA = makeClaim({ tld: "harbor", label: "nightowl", shownName: "nightowl.harbor", state: "consumed" });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          settled
            ? makeHoldings([makeHolding({ tld: "harbor", label: "nightowl", isChosen: true })], { indexUpToDate: true })
            : makeHoldings([], { indexUpToDate: true }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [
            { tld: "harbor", claimsEnabled: true, order: 0 },
            { tld: "lights", claimsEnabled: true, order: 1 },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: settled ? claimA : null,
          tlds: [
            { tld: "harbor", claimsEnabled: true, claim: settled ? claimA : null },
            { tld: "lights", claimsEnabled: true, claim: null },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        const tld = parsed.searchParams.get("tld") ?? "harbor";
        const label = parsed.searchParams.get("label") ?? "nightowl";
        return jsonResponse(makeQuote({ tld, label, eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse(makeClaim({ state: "pending" }), 202);
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}`) {
        return jsonResponse(settled ? claimA : makeClaim({ state: "pending" }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-bg-done", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            quoteDebounceMs={0}
            pollIntervalMs={5_000}
            slowAfterMs={20_000}
          />
        ),
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();

    const clickAdd = () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes(nameText("add", {}, "en")),
      )!;
      btn.click();
      flush();
    };

    // Start claim on harbor, wait until slow, close sheet
    clickAdd();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    setInputValue(document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']")!, "nightowl");
    await vi.advanceTimersByTimeAsync(10);
    flush();
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(20_000);
    flush();
    buttonByText(document.body, nameText("next", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    // Let claim settle in background while sheet is closed (sets session phase to 'done')
    settled = true;
    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(host.textContent).toContain("nightowl.harbor");

    // Reopen Add handle for lights -> MUST show fresh form, NOT stale "Your handle is ready"!
    clickAdd();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(document.body.querySelector("input[aria-label='Handle']")).toBeTruthy();
    expect(document.body.textContent).not.toContain(nameText("ready", {}, "en"));
  });

  test("unlisted readable 4xx refusal checks /mine once and fails cleanly without looping when no claim exists", async () => {
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        return jsonResponse({ error: "unlisted_special_rule" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-unlisted", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en")));
    expect(requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims")).toHaveLength(1);
    expect(requests.filter((r) => r.url === "/api/pirate-names/mine")).toHaveLength(2);
  });

  test("pollStatus 404 when TLD is retired mid-poll ends cleanly so Add handle remains usable for remaining TLDs", async () => {
    let retired = false;
    const retiredReqId = "0x" + "5e".repeat(32);

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([], { indexUpToDate: true }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: retired
            ? [{ tld: "lights", claimsEnabled: true, order: 1 }]
            : [
                { tld: "harbor", claimsEnabled: true, order: 0 },
                { tld: "lights", claimsEnabled: true, order: 1 },
              ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: retired ? "lights" : "harbor",
          claim: retired ? null : makeClaim({ requestId: retiredReqId, tld: "harbor", label: "nightowl", state: "pending" }),
          tlds: retired
            ? [{ tld: "lights", claimsEnabled: true, claim: null }]
            : [
                {
                  tld: "harbor",
                  claimsEnabled: true,
                  claim: makeClaim({ requestId: retiredReqId, tld: "harbor", label: "nightowl", state: "pending" }),
                },
                { tld: "lights", claimsEnabled: true, claim: null },
              ],
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(retiredReqId)}`) {
        retired = true;
        return jsonResponse({ error: "not_found" }, 404);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-retire", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    // Wait for poll 404 -> refresh sees harbor retired -> Add handle opens fresh form for lights!
    await vi.waitFor(() => expect(retired).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 35));
    flush();

    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    expect(addBtn).toBeTruthy();
    addBtn.click();

    await vi.waitFor(() => {
      expect(document.body.querySelector("input[aria-label='Handle']")).toBeTruthy();
      expect(document.body.textContent).toContain(".lights");
    });
  });

  test("replay 409 claims_closed after prior lost POST checks /mine once and completes when first POST succeeded", async () => {
    let postCount = 0;
    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        // After lost first POST, /mine is briefly empty; by the time replay gets 409 claims_closed, /mine has the consumed claim!
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: postCount >= 2 ? makeClaim({ state: "consumed" }) : null,
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postCount += 1;
        if (postCount === 1) throw new TypeError("lost first POST");
        return jsonResponse({ error: "claims_closed" }, 409);
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-replay-409", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            quoteDebounceMs={0}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");
    await vi.waitFor(() => expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false));
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    expect(requests.filter((r) => r.method === "POST" && r.url === "/api/pirate-names/claims")).toHaveLength(2);
  });

  test("pollStatus expired-unconsumed follows server re-signed replacement requestId on /mine instead of failing", async () => {
    const oldReqId = "0x" + "6a".repeat(32);
    const newReqId = "0x" + "7b".repeat(32);

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        // Server already re-signed a replacement claim with newReqId for the same (harbor, nightowl)
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ requestId: newReqId, tld: "harbor", label: "nightowl", state: "consumed" }),
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(oldReqId)}`) {
        return jsonResponse(
          makeClaim({ requestId: oldReqId, tld: "harbor", label: "nightowl", state: "expired-unconsumed" }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-resign", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{
              schema: "pirate.v4-name-mine/1",
              tld: "harbor",
              claim: makeClaim({ requestId: oldReqId, tld: "harbor", label: "nightowl", state: "pending" }),
            }}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
  });

  test("keeps TLD 1 selected while its quote is still checking even when TLD 2 resolves faster", async () => {
    let resolveHarborQuote!: (res: Response) => void;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: null,
          tlds: [
            { tld: "harbor", claimsEnabled: true, claim: null },
            { tld: "lights", claimsEnabled: true, claim: null },
          ],
        });
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        const tld = parsed.searchParams.get("tld") ?? "";
        const label = parsed.searchParams.get("label") ?? "";
        if (tld === "harbor") {
          return new Promise<Response>((resolve) => {
            resolveHarborQuote = resolve;
          });
        }
        return jsonResponse(makeQuote({ tld, label, eligible: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-stay-tld1", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[
              { tld: "harbor", claimsEnabled: true, order: 0 },
              { tld: "lights", claimsEnabled: true, order: 1 },
            ]}
            quoteDebounceMs={0}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    const input = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
      expect(el).toBeTruthy();
      return el!;
    });
    setInputValue(input, "nightowl");

    // lights resolves immediately as available while harbor is still checking -> MUST NOT jump to lights!
    await vi.waitFor(() => expect(resolveHarborQuote).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    flush();
    const radiosWhileChecking = [...document.body.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(radiosWhileChecking[1]!.checked).toBe(false);

    // Now harbor resolves as available -> harbor stays selected!
    resolveHarborQuote(jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true })));
    await vi.waitFor(() => {
      const radios = [...document.body.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      expect(radios[0]!.checked).toBe(true);
      expect(radios[1]!.checked).toBe(false);
    });
  });

  test("pollStatus expired-unconsumed retries /mine after a transient 503 and follows the consumed replacement claim", async () => {
    const oldReqId = "0x" + "8c".repeat(32);
    const newReqId = "0x" + "9d".repeat(32);
    let mineReads = 0;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/mine") {
        mineReads += 1;
        if (mineReads === 1) {
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: makeClaim({ requestId: newReqId, tld: "harbor", label: "nightowl", state: "consumed" }),
        });
      }
      if (parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(oldReqId)}`) {
        return jsonResponse(
          makeClaim({ requestId: oldReqId, tld: "harbor", label: "nightowl", state: "expired-unconsumed" }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true }));
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-exp-503-retry", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <ClaimHandleFlow
            open
            client={client}
            tlds={[{ tld: "harbor", claimsEnabled: true, order: 0 }]}
            mine={{
              schema: "pirate.v4-name-mine/1",
              tld: "harbor",
              claim: makeClaim({ requestId: oldReqId, tld: "harbor", label: "nightowl", state: "pending" }),
            }}
            pollIntervalMs={10}
            onClose={() => {}}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain(nameText("ready", {}, "en")));
    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    expect(mineReads).toBe(2);
  });

  test("rechecks automatically when holdings indexUpToDate is false with empty /mine and clears stale transferred-away mark", async () => {
    let holdingsReads = 0;
    const staleHolding = makeHolding({
      tld: "harbor",
      label: "movedaway",
      shownName: "movedaway.harbor",
      tokenId: "99",
      isChosen: true,
    });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        if (holdingsReads === 1) {
          // Indexer behind: stale chosen holding with indexUpToDate: false
          return jsonResponse(makeHoldings([staleHolding], { indexUpToDate: false, indexedBlockNumber: "1000" }));
        }
        // Indexer caught up: token is gone and indexUpToDate: true
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1001" }));
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-stale-idx", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    // Automatically rechecks without user action and clears the stale transferred-away holding
    await vi.waitFor(() => {
      expect(holdingsReads).toBe(2);
      expect(host.textContent).not.toContain("movedaway.harbor");
    });
    expect(host.querySelectorAll("input[type='radio']")).toHaveLength(0);
    // Stops polling once indexUpToDate becomes true
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(holdingsReads).toBe(2);
  });

  test("automatic late read after lost-PUT backoff clears notKept and marks B when server commits late, and stops after 8 reads when unchanged", async () => {
    // Part 1: server commits choice B (rev 4) on the next automatic late read after backoff exhausted
    {
      let holdingsReads = 0;
      let commitLate = false;
      const hA = makeHolding({ tld: "harbor", label: "choicea1", shownName: "choicea1.harbor", tokenId: "1", isChosen: true });
      const hB = makeHolding({ tld: "lights", label: "choiceb2", shownName: "choiceb2.lights", tokenId: "2", isChosen: false });

      const { fetchMock, requests } = createTransport((req) => {
        const parsed = new URL(req.url, "https://community.example");
        if (parsed.pathname === "/api/pirate-names/holdings") {
          holdingsReads += 1;
          if (!commitLate) {
            return jsonResponse(makeHoldings([hA, hB], { selectionRevision: 3 }));
          }
          return jsonResponse(
            makeHoldings([{ ...hA, isChosen: false }, { ...hB, isChosen: true }], { selectionRevision: 4 }),
          );
        }
        if (parsed.pathname === "/api/pirate-names/tlds") {
          return jsonResponse({
            schema: "pirate.v4-name-tlds/1",
            tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/mine") {
          return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
        }
        if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
          throw new TypeError("lost PUT response");
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-late-commit", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      const dispose = render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            pollIntervalMs={20}
            lostPutBackoffMs={[10]}
          />
        ),
        host,
      );
      disposers.push(dispose);

      await vi.waitFor(() => expect(host.textContent).toContain("choiceb2.lights"));
      const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      radios[1]!.click();

      // Backoff exhausts -> alert + rollback to A appear first
      await vi.waitFor(() => {
        expect(host.querySelector("[role='alert']")?.textContent?.trim()).toBe(nameText("showFailed", {}, "en"));
        const rolledBack = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
        expect(rolledBack[0]!.checked).toBe(true);
      });
      const readsBeforeLateCommit = holdingsReads;
      commitLate = true;
      // Next automatic late read sees rev 4 (choice B) -> B becomes marked and alert clears with NO user click or second PUT!
      await vi.waitFor(() => {
        expect(holdingsReads).toBeGreaterThan(readsBeforeLateCommit);
        expect(host.querySelector("[role='alert']")).toBeNull();
        const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
        expect(updated[1]!.checked).toBe(true);
      });
      expect(requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      dispose();
      host.remove();
    }

    // Part 2: revision stays at 3 forever -> lateReads stops cleanly after exactly 8 automatic late reads
    {
      let holdingsReads = 0;
      const hA = makeHolding({ tld: "harbor", label: "choicea1", shownName: "choicea1.harbor", tokenId: "1", isChosen: true });
      const hB = makeHolding({ tld: "lights", label: "choiceb2", shownName: "choiceb2.lights", tokenId: "2", isChosen: false });

      const { fetchMock } = createTransport((req) => {
        const parsed = new URL(req.url, "https://community.example");
        if (parsed.pathname === "/api/pirate-names/holdings") {
          holdingsReads += 1;
          return jsonResponse(makeHoldings([hA, hB], { selectionRevision: 3 }));
        }
        if (parsed.pathname === "/api/pirate-names/tlds") {
          return jsonResponse({
            schema: "pirate.v4-name-tlds/1",
            tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/mine") {
          return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
        }
        if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
          throw new TypeError("lost PUT response");
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-late-cap", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(
        render(
          () => (
            <HandlesPage
              client={client}
              market="https://opensea.io"
              onBack={() => {}}
              pollIntervalMs={5}
              lostPutBackoffMs={[5]}
            />
          ),
          host,
        ),
      );

      await vi.waitFor(() => expect(host.textContent).toContain("choiceb2.lights"));
      const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      radios[1]!.click();

      // 1 (initial) + 1 (immediate) + 1 (backoff) + 8 (late reads) = 11 total holdings reads, then stops!
      await vi.waitFor(() => expect(holdingsReads).toBe(11));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(holdingsReads).toBe(11);
      expect(host.querySelector("[role='alert']")?.textContent?.trim()).toBe(nameText("showFailed", {}, "en"));
    }
  });

  test("503 failure on the 8th late read does not burn lateReads and recovers to B once service returns", async () => {
    let holdingsReads = 0;
    const hA = makeHolding({ tld: "harbor", label: "choicea1", shownName: "choicea1.harbor", tokenId: "1", isChosen: true });
    const hB = makeHolding({ tld: "lights", label: "choiceb2", shownName: "choiceb2.lights", tokenId: "2", isChosen: false });

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/holdings") {
        holdingsReads += 1;
        // 1 (initial) + 1 (immediate) + 1 (backoff) + 7 (unchanged late reads) = reads 1..10 at rev 3 (choice A)
        if (holdingsReads <= 10) {
          return jsonResponse(makeHoldings([hA, hB], { selectionRevision: 3 }));
        }
        // Read 11 (8th late read) fails with transient 503
        if (holdingsReads === 11) {
          return jsonResponse({ error: "unavailable" }, 503);
        }
        // Read 12 (retried 8th late read) returns rev 4 with choice B saved!
        return jsonResponse(
          makeHoldings([{ ...hA, isChosen: false }, { ...hB, isChosen: true }], { selectionRevision: 4 }),
        );
      }
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld: "harbor", claim: null });
      }
      if (parsed.pathname === "/api/pirate-names/primary" && req.method === "PUT") {
        throw new TypeError("lost PUT response");
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf-late-503", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            pollIntervalMs={5}
            lostPutBackoffMs={[5]}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("choiceb2.lights"));
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    radios[1]!.click();

    await vi.waitFor(() => {
      expect(holdingsReads).toBe(12);
      expect(host.querySelector("[role='alert']")).toBeNull();
      const updated = [...host.querySelectorAll<HTMLInputElement>("input[type='radio']")];
      expect(updated[1]!.checked).toBe(true);
    });
    expect(requests.filter((r) => r.method === "PUT")).toHaveLength(1);
  });

  test("reopens unsigned pending claim with POST .../resume backoff on 503, preserves slow timer, switches to GET /status, and settles done", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let statusPolls = 0;
    let currentClaim: MemberNameClaimView = makeClaim({
      state: "pending",
      transactionHash: null,
    });

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: currentClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          currentClaim.state === "consumed"
            ? makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" })
            : makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }),
        );
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        if (resumeAttempts === 1) {
          return jsonResponse({ error: "unavailable" }, 503);
        }
        currentClaim = makeClaim({ state: "pending", transactionHash: TX_HASH });
        return jsonResponse(currentClaim, 200);
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
        req.method === "GET"
      ) {
        statusPolls += 1;
        if (statusPolls >= 2) {
          currentClaim = makeClaim({ state: "consumed" });
        }
        return jsonResponse(currentClaim, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-resume-1",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            pollIntervalMs={1000}
            slowAfterMs={2000}
          />
        ),
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();

    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    flush();
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));

    // t = 1000ms: 1st POST .../resume fires with ?tld=harbor and CSRF header -> 503 -> refreshes /mine
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(1);
    const firstResume = requests.find(
      (r) => r.method === "POST" && r.url.includes(`/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume`),
    )!;
    expect(firstResume.url).toBe(`/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume?tld=harbor`);
    expect(firstResume.credentials).toBe("same-origin");
    expect(firstResume.headers["x-csrf-token"]).toBe("csrf-resume-1");

    // t = 2000ms: slow timer fires (not reset by 503 retry); 2nd resume still backed off (2000ms delay)
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(document.body.textContent).toContain(nameText("stillClaiming", {}, "en"));
    expect(resumeAttempts).toBe(1);

    // t = 3000ms: 2nd POST .../resume fires -> returns transactionHash -> switches immediately to GET /status
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(2);
    expect(statusPolls).toBe(0);

    // t = 4000ms: 1st GET /status returns pending (with transactionHash), zero further POST .../resume
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(statusPolls).toBe(1);
    expect(resumeAttempts).toBe(2);

    // t = 5000ms: 2nd GET /status returns consumed -> indexed holdings -> done
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(statusPolls).toBe(2);
    expect(resumeAttempts).toBe(2);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(host.textContent).toContain("nightowl.harbor");
  });

  test("lost POST .../resume reply refreshes /mine, sees transactionHash, switches to GET /status without duplicate POST, and settles done", async () => {
    let resumeAttempts = 0;
    let statusPolls = 0;
    let currentClaim: MemberNameClaimView = makeClaim({
      state: "pending",
      transactionHash: null,
    });

    const { fetchMock, requests } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: currentClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          currentClaim.state === "consumed"
            ? makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" })
            : makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }),
        );
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        // Server actually signed the tx, but the HTTP reply is lost
        currentClaim = makeClaim({ state: "pending", transactionHash: TX_HASH });
        throw new TypeError("lost resume reply");
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
        req.method === "GET"
      ) {
        statusPolls += 1;
        currentClaim = makeClaim({ state: "consumed" });
        return jsonResponse(currentClaim, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-resume-lost",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("nightowl.harbor"));
    expect(resumeAttempts).toBe(1);
    expect(statusPolls).toBe(1);
    const resumePosts = requests.filter(
      (r) => r.method === "POST" && r.url.includes("/resume"),
    );
    expect(resumePosts).toHaveLength(1);
  });

  test.each(["signed", "consumed"] as const)(
    "concurrent tab /mine flip to %s while unsigned resume timer is pending cancels further POST .../resume and completes cleanly",
    async (flipMode) => {
      vi.useFakeTimers();
      let resumeAttempts = 0;
      let statusPolls = 0;
      let mineReads = 0;
      let currentClaim: MemberNameClaimView = makeClaim({
        state: "pending",
        transactionHash: null,
      });

      const { fetchMock } = createTransport((req) => {
        const parsed = new URL(req.url, "https://community.example");
        if (parsed.pathname === "/api/pirate-names/tlds") {
          return jsonResponse({
            schema: "pirate.v4-name-tlds/1",
            tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/mine") {
          mineReads += 1;
          // Read 1 (initial) & Read 2 (after 503): still unsigned pending.
          // Read 3 (catch-up refresh while 2000ms backoff resume timer is pending): concurrent tab updated it!
          if (mineReads >= 3 && currentClaim.state === "pending" && currentClaim.transactionHash === null) {
            currentClaim =
              flipMode === "signed"
                ? makeClaim({ state: "pending", transactionHash: TX_HASH })
                : makeClaim({ state: "consumed" });
          }
          return jsonResponse({
            schema: "pirate.v4-name-mine/1",
            tld: "harbor",
            claim: currentClaim,
            tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/holdings") {
          if (currentClaim.state === "consumed") {
            return jsonResponse(
              makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" }),
            );
          }
          // Trailing index keeps HandlesPage catch-up refresh scheduled at pollIntervalMs (1000ms)
          return jsonResponse(makeHoldings([], { indexUpToDate: false, indexedBlockNumber: "1000" }));
        }
        if (
          parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
          req.method === "POST"
        ) {
          resumeAttempts += 1;
          return jsonResponse({ error: "unavailable" }, 503);
        }
        if (
          parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
          req.method === "GET"
        ) {
          statusPolls += 1;
          currentClaim = makeClaim({ state: "consumed" });
          return jsonResponse(currentClaim, 200);
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createMemberNamesClient({
        fetch: fetchMock,
        csrfToken: () => "csrf-resume-concurrent",
        nowMs: () => NOW_MS,
      });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(
        render(
          () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
          host,
        ),
      );

      // t = 0: initial load (mineReads = 1), resume #1 scheduled for t = 1000ms
      await vi.advanceTimersByTimeAsync(10);
      flush();
      expect(mineReads).toBe(1);
      expect(resumeAttempts).toBe(0);

      // t = 1000ms: resume #1 returns 503 -> refresh (mineReads = 2) -> resume #2 scheduled for t = 3000ms (2000ms backoff)
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      expect(resumeAttempts).toBe(1);
      expect(mineReads).toBe(2);

      // t = 2000ms: catch-up refresh (mineReads = 3) observes concurrent tab's flip BEFORE t = 3000ms resume timer!
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      expect(mineReads).toBeGreaterThanOrEqual(3);

      // Advance past t = 3000ms: resume #2 MUST have been cancelled, and claim settles cleanly
      await vi.advanceTimersByTimeAsync(2000);
      flush();
      expect(resumeAttempts).toBe(1);
      if (flipMode === "signed") {
        expect(statusPolls).toBe(1);
      } else {
        expect(statusPolls).toBe(0);
      }
      expect(host.textContent).toContain("nightowl.harbor");
      expect(host.querySelector("[role='alert']")).toBeNull();
    },
  );

  const mountPolicyChange = async (
    outcome: "superseded" | "pending" | "signed" | "consumed" | "newer" | "budget_exhausted" | "lost"
      | "delayed" | "later" | "lost-pending" | "lost-retry" | "edit" | "held",
    onSubmit = false,
  ) => {
    vi.useFakeTimers();
    const nextId = "0x" + "78".repeat(32);
    const superseded = makeClaim({ state: "superseded" });
    let lostReply = false;
    let recoveryReads = 0;
    let releaseHoldings: (() => void) | undefined;
    let claim: MemberNameClaimView | null = null;
    let changed = false;
    const openTlds = () => [
      ...(changed && outcome === "later" ? [{ tld: "lights", claimsEnabled: true, order: 0 }] : []),
      { tld: "harbor", claimsEnabled: true, order: 1 },
    ];
    const edit = {
      pending: false,
      delayHoldings: false,
      release: () => {},
    };
    let finishPost!: (result: "lost" | "pending" | "signed" | "consumed" | "expired-unconsumed") => void;
    const policyChanged = () => {
      changed = true;
      if (outcome === "signed") claim = makeClaim();
      else if (outcome === "consumed") claim = makeClaim({ requestId: nextId, state: "consumed" });
      else if (outcome === "newer") claim = makeClaim({ requestId: nextId, transactionHash: null });
      else if (outcome !== "pending") claim = superseded;
      return jsonResponse({ error: "policy_changed" }, 409);
    };
    const { fetchMock, requests } = createTransport((req) => {
      const path = req.url.split("?")[0];
      if (path === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: openTlds(),
        });
      }
      if (path === "/api/pirate-names/mine") {
        if (outcome === "edit" && changed && claim?.state !== "consumed") {
          claim = edit.pending ? makeClaim({ transactionHash: null }) : superseded;
        }
        // A policy lookup outage briefly hides supersession before the fresh POST settles.
        let perTld = changed && outcome !== "pending" && outcome !== "edit" && outcome !== "held" ? superseded : claim;
        if (lostReply && (outcome === "lost-pending" || outcome === "lost-retry")) {
          recoveryReads += 1;
          if (recoveryReads === 1) claim = makeClaim({ transactionHash: null });
          else if (outcome === "lost-pending") claim = makeClaim({ requestId: nextId, state: "consumed" });
          else if (claim?.state === "pending") claim = superseded;
          perTld = claim;
        }
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim,
          tlds: openTlds().map((entry) => ({ ...entry, claim: entry.tld === "harbor" ? perTld : null })),
        });
      }
      if (path === "/api/pirate-names/holdings") {
        if (outcome === "held" && !claim) return jsonResponse(makeHoldings([], { indexUpToDate: false }));
        if (edit.delayHoldings) {
          edit.delayHoldings = false;
          return new Promise<Response>((resolve) => {
            edit.release = () => resolve(jsonResponse(makeHoldings([], { indexUpToDate: false })));
          });
        }
        if (outcome === "delayed" && changed && !releaseHoldings) {
          return new Promise<Response>((resolve) => {
            releaseHoldings = () => resolve(jsonResponse(makeHoldings([])));
          });
        }
        return jsonResponse(makeHoldings(claim?.state === "consumed" ? [makeHolding({ label: claim.label })] : []));
      }
      if (path === "/api/pirate-names/quote") {
        const params = new URLSearchParams(req.url.split("?")[1]);
        return jsonResponse(makeQuote({ tld: params.get("tld")!, label: params.get("label")!, royaltyBps: changed ? 600 : 500 }));
      }
      if (path === "/api/pirate-names/claims") {
        if (!claim && outcome === "held") {
          // Catch-up sees the persisted request before the submitting tab gets a reply.
          changed = true;
          claim = superseded;
          return new Promise<Response>((resolve, reject) => {
            finishPost = (result) => {
              if (result === "lost") {
                claim = makeClaim({ transactionHash: null });
                reject(new TypeError("lost claim reply"));
              } else {
                claim = result === "pending" ? makeClaim({ transactionHash: null })
                  : result === "signed" ? makeClaim() : makeClaim({ state: result });
                resolve(jsonResponse(claim));
              }
            };
          });
        }
        if (!claim) {
          claim = makeClaim({ transactionHash: null });
          return onSubmit ? policyChanged() : jsonResponse({ error: "service_unavailable" }, 503);
        }
        if (outcome === "budget_exhausted") return jsonResponse({ error: outcome }, 409);
        if (outcome.startsWith("lost") && !lostReply) {
          lostReply = true;
          throw new TypeError("lost fresh claim reply");
        }
        claim = makeClaim({ requestId: nextId, state: "consumed", label: (req.body as { label: string }).label });
        return jsonResponse(claim);
      }
      if (path === `/api/pirate-names/claims/${REQUEST_ID}/resume`) return policyChanged();
      if (path === `/api/pirate-names/claims/${REQUEST_ID}` || path === `/api/pirate-names/claims/${nextId}/resume`) {
        claim = makeClaim({ requestId: claim!.requestId, state: "consumed" });
        return jsonResponse(claim);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf", nowMs: () => NOW_MS });
    const advance = async (ms = 10) => {
      await vi.advanceTimersByTimeAsync(ms);
      flush();
    };
    const open = async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const dispose = render(
        () => <HandlesPage client={client} market="https://market.example" onBack={() => {}} pollIntervalMs={1000} quoteDebounceMs={0} />,
        host,
      );
      disposers.push(dispose);
      await advance();
      const add = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(nameText("add", {}, "en")));
      if (outcome === "delayed" && claim) {
        await advance(1000);
        expect(releaseHoldings).toBeDefined();
      }
      add!.click();
      flush();
      await advance();
    };
    const input = () => document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
    const click = async (key: "claim" | "tryAgain") => {
      const button = buttonByText(document.body, nameText(key, {}, "en"));
      expect(button?.disabled).toBe(false);
      button!.click();
      flush();
      await advance();
    };
    const posts = () => requests.filter((r) => r.method === "POST" && r.url.endsWith("/claims"));
    const quotes = () => requests.filter((r) => r.url.includes("/quote?"));
    const resumes = () => requests.filter((r) => r.url.includes("/resume"));
    await open();
    setInputValue(input()!, "nightowl");
    await advance();
    await click("claim");
    if (!onSubmit) {
      // Reload while the grant is unavailable. Only /mine knows the pending label now.
      disposers.pop()!();
      document.body.replaceChildren();
      await open();
      if (outcome === "edit") edit.delayHoldings = true;
      await advance(1000);
    }
    return {
      advance, click, input, posts, quotes, resumes, requests, nextId, open, releaseHoldings, edit,
      finishPost, restoreProof: () => { claim = superseded; },
    };
  };

  test.each(["superseded", "budget_exhausted"] as const)(
    "after a grant outage and policy_changed on resume, Try again quotes once and waits for a new click (%s)",
    async (outcome) => {
      const page = await mountPolicyChange(outcome);
      expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
      expect(page.quotes()).toHaveLength(1);
      await page.click("tryAgain");
      await page.advance(5000);
      expect(page.input()?.value).toBe("nightowl");
      expect(page.quotes()).toHaveLength(2);
      expect(page.posts()).toHaveLength(1);
      expect(page.resumes()).toHaveLength(1);
      await page.click("claim");
      await page.advance(5000);
      expect(page.posts()).toHaveLength(2);
      const [first, second] = page.posts().map((r) => r.body as { idempotencyKey: string });
      expect(second.idempotencyKey).toBeTruthy();
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(second).toMatchObject({ label: "nightowl", maxRoyaltyBps: 600 });
      expect(page.resumes()).toHaveLength(1);
      expect(page.quotes()).toHaveLength(2);
      expect(document.body.textContent).toContain(nameText(outcome === "superseded" ? "ready" : "claimFailed", {}, "en"));
    },
  );

  test.each(["lost", "pending", "signed", "consumed", "expired-unconsumed"] as const)(
    "catch-up proves supersession before the initial POST settles (%s)",
    async (result) => {
      const page = await mountPolicyChange("held", true);
      const reads = () => page.requests.filter((r) => r.url.endsWith("/mine")).length;
      const beforeCatchUp = reads();
      await page.advance(1000);
      expect(reads()).toBe(beforeCatchUp + 1);
      expect(page.requests.at(-1)?.url).toMatch(/\/holdings$/);
      page.finishPost(result);
      await page.advance(5000);
      expect(page.resumes()).toHaveLength(0);
      expect(page.posts()).toHaveLength(1);
      expect(page.quotes()).toHaveLength(1);
      if (result === "signed" || result === "consumed") {
        expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
        expect(page.requests.filter((r) => r.url.endsWith(REQUEST_ID))).toHaveLength(result === "signed" ? 1 : 0);
        return;
      }
      expect(reads()).toBe(beforeCatchUp + (result === "pending" ? 1 : 2));
      expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
      if (result === "expired-unconsumed") return;
      page.restoreProof();
      await page.click("tryAgain");
      await page.advance(5000);
      expect(page.input()?.value).toBe("nightowl");
      expect(page.quotes()).toHaveLength(2);
      expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false);
      expect(page.posts()).toHaveLength(1);
      expect(page.resumes()).toHaveLength(0);
    },
  );

  test("catch-up preserves an edited label when the superseded predecessor briefly reads pending", async () => {
    const page = await mountPolicyChange("edit", true);
    page.edit.delayHoldings = true;
    await page.click("tryAgain");
    setInputValue(page.input()!, "wavecrest");
    page.edit.release();
    await page.advance();
    const editedQuotes = () => page.quotes().filter((r) => r.url.includes("label=wavecrest"));
    const reads = () => page.requests.filter((r) => r.url.endsWith("/mine")).length;
    expect(editedQuotes()).toHaveLength(1);

    page.edit.pending = true;
    const beforeCatchUp = reads();
    await page.advance(5000);
    expect(page.resumes()).toHaveLength(0);
    expect(reads()).toBe(beforeCatchUp + 1);
    expect(page.input()?.value).toBe("wavecrest");
    expect(buttonByText(document.body, nameText("claim", {}, "en"))).toBeUndefined();

    // A deliberate recheck during the outage must stay blocked without polling.
    await page.click("tryAgain");
    await page.advance(5000);
    expect(reads()).toBe(beforeCatchUp + 2);
    expect(page.input()?.value).toBe("wavecrest");
    expect(editedQuotes()).toHaveLength(1);
    expect(page.resumes()).toHaveLength(0);
    expect(page.posts()).toHaveLength(1);

    page.edit.pending = false;
    await page.click("tryAgain");
    await page.advance(5000);
    expect(reads()).toBe(beforeCatchUp + 3);
    expect(editedQuotes()).toHaveLength(2);
    expect(page.posts()).toHaveLength(1);
    await page.click("claim");
    expect(page.posts()).toHaveLength(2);
    expect(page.posts()[1].body).toMatchObject({ label: "wavecrest", tld: "harbor", maxRoyaltyBps: 600 });
    expect(page.resumes()).toHaveLength(0);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
  });

  test.each(["nightowl", "wavecrest"])(
    "retry before holdings settle keeps a reloaded or edited handle available for recheck (%s)",
    async (label) => {
      const page = await mountPolicyChange("edit");
      expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
      page.edit.pending = true;
      await page.click("tryAgain");
      if (label !== "nightowl") setInputValue(page.input()!, label);
      page.edit.release();
      await page.advance(5000);
      expect(page.input()?.value).toBe(label);
      expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))?.disabled).toBe(false);
      expect(page.quotes()).toHaveLength(1);

      page.edit.pending = false;
      await page.click("tryAgain");
      await page.advance(5000);
      expect(page.input()?.value).toBe(label);
      expect(page.quotes()).toHaveLength(2);
      const params = new URLSearchParams(page.quotes()[1].url.split("?")[1]);
      expect(params.get("tld")).toBe("harbor");
      expect(params.get("label")).toBe(label);
      expect(page.resumes()).toHaveLength(1);
      expect(page.posts()).toHaveLength(1);
      await page.click("claim");
      expect(page.posts()).toHaveLength(2);
      expect(page.posts()[1].body).toMatchObject({ tld: "harbor", label });
      const keys = page.posts().map((r) => (r.body as { idempotencyKey: string }).idempotencyKey);
      expect(keys[1]).toBeTruthy();
      expect(keys[1]).not.toBe(keys[0]);
      expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    },
  );

  test("an emoji handle on an emoji TLD stays editable after pending proof recovers", async () => {
    vi.useFakeTimers();
    const tld = "xn--qg8h";
    const wire = { tld, label: "xn--nightowl-ex15g", shownName: "🌊nightowl.🌊" };
    let claim: MemberNameClaimView | null = null;
    let readsAfterRefusal = 0;
    const { fetchMock, requests } = createTransport((req) => {
      const [path, query] = req.url.split("?");
      if (path.endsWith("/tlds")) {
        return jsonResponse({ schema: "pirate.v4-name-tlds/1", tlds: [{ tld, shownTld: "🌊", claimsEnabled: true, order: 0 }] });
      }
      if (path.endsWith("/mine")) {
        if (claim?.state === "pending" && ++readsAfterRefusal === 2) {
          claim = makeClaim({ ...wire, state: "superseded" });
        }
        return jsonResponse({ schema: "pirate.v4-name-mine/1", tld, claim });
      }
      if (path.endsWith("/holdings")) {
        return jsonResponse(makeHoldings(claim?.state === "consumed" ? [makeHolding(wire)] : [], {
          indexUpToDate: claim?.state !== "pending",
        }));
      }
      if (path.endsWith("/quote")) {
        if (new URLSearchParams(query).get("label") !== "🌊nightowl") return jsonResponse({ error: "invalid_label" }, 422);
        return jsonResponse(makeQuote(wire));
      }
      if (path.endsWith("/claims")) {
        if (!claim) {
          claim = makeClaim({ ...wire, transactionHash: null });
          return jsonResponse({ error: "policy_changed" }, 409);
        }
        claim = makeClaim({ ...wire, requestId: "0x" + "78".repeat(32), state: "consumed" });
        return jsonResponse(claim);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf", nowMs: () => NOW_MS });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(render(
      () => <HandlesPage client={client} market="https://market.example" onBack={() => {}} pollIntervalMs={1000} quoteDebounceMs={0} />,
      host,
    ));
    const advance = async (ms = 10) => {
      flush();
      await vi.advanceTimersByTimeAsync(ms);
      flush();
    };
    await advance();
    [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(nameText("add", {}, "en")))!.click();
    await advance();
    const input = () => document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']");
    setInputValue(input()!, "🌊nightowl");
    await advance();
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await advance(1500);
    expect(readsAfterRefusal).toBe(2);
    expect(document.body.textContent).not.toContain("xn--");
    buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();
    await advance(3000);
    expect(input()?.value).toBe("🌊nightowl");
    expect(requests.filter((r) => r.url.includes("/quote?"))).toHaveLength(2);
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await advance();
    const posts = requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toMatchObject({ tld, label: wire.label });
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(document.body.textContent).toContain(wire.shownName);
  });

  test("opening during delayed holdings never resumes a request already seen as superseded", async () => {
    const page = await mountPolicyChange("delayed");
    expect(page.resumes()).toHaveLength(1);
    page.releaseHoldings!();
    await page.advance(5000);
    expect(page.input()?.value).toBe("nightowl");
    expect(page.quotes()).toHaveLength(2);
    expect(page.posts()).toHaveLength(1);
    expect(page.resumes()).toHaveLength(1);
  });

  test("a lost fresh POST rechecks the account when the prior request briefly reads unsigned pending", async () => {
    const page = await mountPolicyChange("lost-pending");
    await page.click("tryAgain");
    await page.click("claim");
    const recovery = page.requests.slice(page.requests.indexOf(page.posts()[1]) + 1);
    expect(recovery.filter((r) => r.url.endsWith("/mine"))).toHaveLength(1);
    await page.advance(5000);
    expect(page.resumes()).toHaveLength(1);
    expect(page.posts()).toHaveLength(2);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
  });

  test.each(["consumed", "absent", "refused", "refused-pending"] as const)(
    "a pending first TLD cannot interrupt recovery of the selected second TLD (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const tlds = ["harbor", "lights"].map((tld, order) => ({ tld, order, claimsEnabled: true }));
      const second = makeClaim({ tld: "lights", requestId: "0x" + "78".repeat(32), state: "consumed" });
      const refused = outcome === "refused" || outcome === "refused-pending";
      const superseded = makeClaim({ tld: "lights", requestId: "0x" + "89".repeat(32), state: "superseded" });
      let releaseHoldings: (() => void) | undefined;
      let posts = 0;
      const settled = () => posts > 1 || (posts === 1 && outcome === "consumed");
      let recoveryReads = 0;
      let holdingsReads = 0;
      const { fetchMock, requests } = createTransport((req) => {
        const [path, query] = req.url.split("?");
        if (path.endsWith("/tlds")) return jsonResponse({ schema: "pirate.v4-name-tlds/1", tlds });
        if (path.endsWith("/mine")) {
          const catchUpPending = outcome === "refused-pending" && holdingsReads >= 2;
          const first = catchUpPending || (posts && ++recoveryReads === 1)
            ? makeClaim({ transactionHash: null })
            : makeClaim({ state: "superseded" });
          const selected = settled() ? second : refused && posts ? superseded : null;
          return jsonResponse({
            schema: "pirate.v4-name-mine/1",
            tld: "harbor",
            claim: first,
            tlds: [{ ...tlds[0], claim: first }, { ...tlds[1], claim: selected }],
          });
        }
        if (path.endsWith("/holdings")) {
          holdingsReads += 1;
          if (outcome === "refused-pending" && holdingsReads === 2) {
            return jsonResponse(makeHoldings([], { indexUpToDate: false }));
          }
          if (refused && posts === 1 && !releaseHoldings) {
            return new Promise<Response>((resolve) => {
              releaseHoldings = () => resolve(jsonResponse(makeHoldings([], { indexUpToDate: false })));
            });
          }
          return jsonResponse(makeHoldings(settled() ? [makeHolding({ tld: "lights" })] : []));
        }
        if (path.endsWith("/quote")) {
          const tld = new URLSearchParams(query).get("tld")!;
          return jsonResponse(makeQuote({ tld, royaltyBps: posts ? 600 : 500 }));
        }
        if (path.endsWith("/claims")) {
          if (++posts === 1) {
            if (refused) return jsonResponse({ error: "policy_changed" }, 409);
            throw new TypeError("lost reply on second TLD");
          }
          return jsonResponse(second);
        }
        if (path.endsWith("/resume")) return jsonResponse({ error: "policy_changed" }, 409);
        return jsonResponse({ error: "not_found" }, 404);
      });
      const client = createMemberNamesClient({ fetch: fetchMock, csrfToken: () => "csrf", nowMs: () => NOW_MS });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(
        () => <HandlesPage client={client} market="https://market.example" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ));
      await vi.advanceTimersByTimeAsync(10);
      flush();
      [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(nameText("add", {}, "en")))!.click();
      flush();
      await vi.advanceTimersByTimeAsync(10);
      flush();
      const choices = document.body.querySelectorAll<HTMLInputElement>("input[type='radio']");
      expect(choices[0].checked).toBe(true);
      choices[1].click();
      flush();
      if (outcome === "refused-pending") {
        // A returns as unsigned during catch-up, before the member submits B.
        await vi.advanceTimersByTimeAsync(2500);
        flush();
        expect(holdingsReads).toBeGreaterThanOrEqual(3);
        expect(requests.filter((r) => r.url.includes("/resume"))).toHaveLength(0);
        expect(document.body.querySelectorAll<HTMLInputElement>("input[type='radio']")[1]?.checked).toBe(true);
        expect(buttonByText(document.body, nameText("claim", {}, "en"))?.disabled).toBe(false);
      }
      buttonByText(document.body, nameText("claim", {}, "en"))!.click();
      flush();
      if (refused) {
        // /mine settles first. Then holdings arrives behind the index and triggers another refresh.
        await vi.advanceTimersByTimeAsync(10);
        flush();
        expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
        releaseHoldings!();
        await vi.advanceTimersByTimeAsync(3000);
        flush();
        expect(requests.filter((r) => r.url.includes("/resume"))).toHaveLength(0);
        expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
        const quotes = () => requests.filter((r) => r.url.includes("/quote?tld=lights&"));
        expect(quotes()).toHaveLength(1);
        buttonByText(document.body, nameText("tryAgain", {}, "en"))!.click();
        flush();
        await vi.advanceTimersByTimeAsync(3000);
        flush();
        expect(document.body.querySelectorAll<HTMLInputElement>("input[type='radio']")[1]?.checked).toBe(true);
        expect(quotes()).toHaveLength(2);
        expect(posts).toBe(1);
        buttonByText(document.body, nameText("claim", {}, "en"))!.click();
        flush();
      }
      await vi.advanceTimersByTimeAsync(5000);
      flush();
      const submissions = requests.filter((r) => r.url.endsWith("/claims"));
      expect(submissions[0].body).toMatchObject({ label: "nightowl", tld: "lights", idempotencyKey: expect.any(String) });
      expect(requests.filter((r) => r.url.includes("/resume"))).toHaveLength(0);
      expect(submissions).toHaveLength(outcome === "consumed" ? 1 : 2);
      if (outcome === "absent") expect(submissions[1].body).toEqual(submissions[0].body);
      if (refused) {
        expect(submissions[1].body).toMatchObject({ tld: "lights", label: "nightowl", maxRoyaltyBps: 600 });
        const keys = submissions.map((r) => (r.body as { idempotencyKey: string }).idempotencyKey);
        expect(keys[1]).toBeTruthy();
        expect(keys[1]).not.toBe(keys[0]);
      }
      expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
      expect(document.body.textContent).toContain("nightowl.lights");
    },
  );

  test("reload restores the sole superseded choice on the second open TLD and waits for a click", async () => {
    const page = await mountPolicyChange("later", true);
    disposers.pop()!();
    document.body.replaceChildren();
    await page.open();
    await page.advance(5000);
    expect(page.input()?.value).toBe("nightowl");
    const radios = document.body.querySelectorAll<HTMLInputElement>("input[type='radio']");
    expect(radios[1].checked).toBe(true);
    expect(page.quotes().slice(1).filter((r) => r.url.includes("tld=harbor"))).toHaveLength(1);
    expect(page.resumes()).toHaveLength(0);
    expect(page.posts()).toHaveLength(1);
    await page.click("claim");
    expect(page.posts()[1].body).toMatchObject({ tld: "harbor", label: "nightowl", maxRoyaltyBps: 600 });
  });

  test.each(["lost", "lost-retry"] as const)("a lost fresh POST retries its own key when /mine shows the superseded request (%s)", async (outcome) => {
    const page = await mountPolicyChange(outcome);
    await page.click("tryAgain");
    await page.click("claim");
    await page.advance(5000);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    const keys = page.posts().map((r) => (r.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[1]);
    expect(page.resumes()).toHaveLength(1);
  });

  test.each([true, false])("policy_changed with pending /mine never unlocks a fresh key (initial POST %s)", async (onSubmit) => {
    const page = await mountPolicyChange("pending", onSubmit);
    await page.advance(5000);
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    expect(page.resumes()).toHaveLength(onSubmit ? 0 : 1);
    await page.click("tryAgain");
    await page.advance(5000);
    expect(page.input()).toBeNull();
    expect(page.quotes()).toHaveLength(1);
    expect(page.posts()).toHaveLength(1);
  });

  test.each(["signed", "consumed", "newer"] as const)(
    "a %s account claim wins over a superseded row during policy_changed refresh",
    async (winner) => {
      const page = await mountPolicyChange(winner);
      await page.advance(5000);
      expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
      expect(page.posts()).toHaveLength(1);
      expect(page.quotes()).toHaveLength(1);
      expect(page.resumes()).toHaveLength(winner === "newer" ? 2 : 1);
      if (winner === "newer") expect(page.resumes()[1].url).toContain(page.nextId);
      if (winner === "signed") expect(page.requests.some((r) => r.url.endsWith(REQUEST_ID))).toBe(true);
    },
  );

  test("a newer unsigned account claim wins on the initial policy_changed refresh", async () => {
    const page = await mountPolicyChange("newer", true);
    await page.advance(5000);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(page.resumes()).toHaveLength(1);
    expect(page.resumes()[0].url).toContain(page.nextId);
    expect(page.posts()).toHaveLength(1);
  });

  test("policy_changed on submit leaves a superseded handle available after reload without resuming", async () => {
    const page = await mountPolicyChange("superseded", true);
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    disposers.pop()!();
    document.body.replaceChildren();
    await page.open();
    await page.advance(5000);
    expect(page.input()?.value).toBe("nightowl");
    expect(page.quotes()).toHaveLength(2);
    expect(page.posts()).toHaveLength(1);
    expect(page.resumes()).toHaveLength(0);
  });

  test("terminal 409 refusal on POST .../resume checks /mine once and transitions cleanly to failed without looping", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let mineReads = 0;
    const unsignedClaim = makeClaim({ state: "pending", transactionHash: null });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        mineReads += 1;
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: unsignedClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: unsignedClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        return jsonResponse({ error: "submit_window_expired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-resume-409",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    flush();
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));

    // t = 1000ms: POST .../resume returns 409 -> checks /mine once -> transitions cleanly to failed
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))).toBeTruthy();

    // Advance several poll intervals to prove it does NOT loop forever
    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(resumeAttempts).toBe(1);
    expect(mineReads).toBe(2);
  });

  test("terminal 409 refusal on POST .../resume decides from healthy /mine and reaches Try again without looping even when /holdings returns 503", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let holdings503s = 0;
    const unsignedClaim = makeClaim({ state: "pending", transactionHash: null });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: unsignedClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: unsignedClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        if (resumeAttempts >= 1) {
          holdings503s += 1;
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        return jsonResponse({ error: "submit_window_expired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-resume-409-holdings-503",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    flush();
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));

    // t = 1000ms: POST .../resume returns 409 -> /mine succeeds, /holdings fails 503 -> still transitions cleanly to failed!
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(holdings503s).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))).toBeTruthy();

    // Advance several poll intervals: stays failed with zero additional resume POSTs
    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(resumeAttempts).toBe(1);
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
  });

  test("delayed initial POST /claims returning older unsigned view after signed /mine snapshot switches directly to GET /status with zero resume POST", async () => {
    vi.useFakeTimers();
    let resolveInitialPost!: (res: Response) => void;
    let postStarted = false;
    let resumeAttempts = 0;
    let statusPolls = 0;
    let currentClaim: MemberNameClaimView | null = null;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        if (postStarted && currentClaim === null) {
          // Concurrent catch-up observes the signed pending claim while initial POST /claims is still in flight
          currentClaim = makeClaim({ state: "pending", transactionHash: TX_HASH });
        }
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: currentClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        if (currentClaim?.state === "consumed") {
          return jsonResponse(
            makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" }),
          );
        }
        // Trailing index keeps catch-up refresh active while initial POST is delayed
        return jsonResponse(makeHoldings([], { indexUpToDate: false, indexedBlockNumber: "1000" }));
      }
      if (parsed.pathname === "/api/pirate-names/quote") {
        return jsonResponse(makeQuote({ tld: "harbor", label: "nightowl", eligible: true }));
      }
      if (parsed.pathname === "/api/pirate-names/claims" && req.method === "POST") {
        postStarted = true;
        return new Promise<Response>((resolve) => {
          resolveInitialPost = resolve;
        });
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        return jsonResponse(makeClaim({ state: "pending", transactionHash: TX_HASH }), 200);
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
        req.method === "GET"
      ) {
        statusPolls += 1;
        currentClaim = makeClaim({ state: "consumed" });
        return jsonResponse(currentClaim, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-delayed-post",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <HandlesPage
            client={client}
            market="https://opensea.io"
            onBack={() => {}}
            quoteDebounceMs={0}
            pollIntervalMs={1000}
          />
        ),
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();

    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();

    const input = document.body.querySelector<HTMLInputElement>("input[aria-label='Handle']")!;
    setInputValue(input, "nightowl");
    await vi.advanceTimersByTimeAsync(10);
    flush();

    buttonByText(document.body, nameText("claim", {}, "en"))!.click();
    await vi.advanceTimersByTimeAsync(10);
    flush();
    expect(postStarted).toBe(true);

    // Catch-up refresh runs while initial POST /claims is still in flight and observes signed claim
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect((currentClaim as MemberNameClaimView | null)?.transactionHash).toBe(TX_HASH);

    // Delayed initial POST /claims now resolves with an older unsigned view for the same requestId
    resolveInitialPost(jsonResponse(makeClaim({ state: "pending", transactionHash: null }), 202));
    await vi.advanceTimersByTimeAsync(10);
    flush();

    // Switches directly to GET /status with ZERO POST .../resume
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(0);
    expect(statusPolls).toBe(1);
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(host.textContent).toContain("nightowl.harbor");
  });

  test.each(["signed", "consumed"] as const)(
    "concurrent tab /mine flip to %s suppresses pending unsigned resume timer before delayed /holdings finishes",
    async (flipMode) => {
      vi.useFakeTimers();
      let resumeAttempts = 0;
      let statusPolls = 0;
      let mineReads = 0;
      let resolveDelayedHoldings: ((res: Response) => void) | null = null;
      let currentClaim: MemberNameClaimView = makeClaim({
        state: "pending",
        transactionHash: null,
      });

      const { fetchMock } = createTransport((req) => {
        const parsed = new URL(req.url, "https://community.example");
        if (parsed.pathname === "/api/pirate-names/tlds") {
          return jsonResponse({
            schema: "pirate.v4-name-tlds/1",
            tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/mine") {
          mineReads += 1;
          if (mineReads >= 3 && currentClaim.state === "pending" && currentClaim.transactionHash === null) {
            currentClaim =
              flipMode === "signed"
                ? makeClaim({ state: "pending", transactionHash: TX_HASH })
                : makeClaim({ state: "consumed" });
          }
          return jsonResponse({
            schema: "pirate.v4-name-mine/1",
            tld: "harbor",
            claim: currentClaim,
            tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
          });
        }
        if (parsed.pathname === "/api/pirate-names/holdings") {
          if (mineReads === 3 && !resolveDelayedHoldings) {
            // Delay /holdings past the pending t = 3000ms unsigned resume timer
            return new Promise<Response>((resolve) => {
              resolveDelayedHoldings = resolve;
            });
          }
          if (currentClaim.state === "consumed") {
            return jsonResponse(
              makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" }),
            );
          }
          return jsonResponse(makeHoldings([], { indexUpToDate: false, indexedBlockNumber: "1000" }));
        }
        if (
          parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
          req.method === "POST"
        ) {
          resumeAttempts += 1;
          return jsonResponse({ error: "unavailable" }, 503);
        }
        if (
          parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
          req.method === "GET"
        ) {
          statusPolls += 1;
          currentClaim = makeClaim({ state: "consumed" });
          return jsonResponse(currentClaim, 200);
        }
        return jsonResponse({ error: "not_found" }, 404);
      });

      const client = createMemberNamesClient({
        fetch: fetchMock,
        csrfToken: () => "csrf-resume-delayed-holdings",
        nowMs: () => NOW_MS,
      });
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(
        render(
          () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
          host,
        ),
      );

      // t = 0: initial load (mineReads = 1)
      await vi.advanceTimersByTimeAsync(10);
      flush();

      // t = 1000ms: resume #1 returns 503 -> refresh (mineReads = 2) -> resume #2 scheduled for t = 3000ms
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      expect(resumeAttempts).toBe(1);

      // t = 2000ms: catch-up /mine resolves with flipMode, while /holdings is held open past t = 3000ms!
      await vi.advanceTimersByTimeAsync(1000);
      flush();
      expect(mineReads).toBe(3);
      expect(resolveDelayedHoldings).not.toBeNull();

      // Advance past t = 3000ms while /holdings is STILL in flight: resume #2 MUST already be suppressed!
      await vi.advanceTimersByTimeAsync(1500);
      flush();
      expect(resumeAttempts).toBe(1);
      // Not marked done before indexed /holdings resolves
      expect(host.textContent).not.toContain("nightowl.harbor");

      // Release delayed /holdings -> finishes cleanly
      resolveDelayedHoldings!(
        jsonResponse(
          currentClaim.state === "consumed"
            ? makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" })
            : makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }),
        ),
      );
      await vi.advanceTimersByTimeAsync(1500);
      flush();
      expect(resumeAttempts).toBe(1);
      if (flipMode === "signed") {
        expect(statusPolls).toBe(1);
      } else {
        expect(statusPolls).toBe(0);
      }
      expect(host.textContent).toContain("nightowl.harbor");
    },
  );

  test("reopens unsigned pending claim when /mine wire JSON omits transactionHash completely -> calls POST .../resume and settles done", async () => {
    let resumeAttempts = 0;
    let statusPolls = 0;
    const { transactionHash: _omitted, ...omittedTxPending } = makeClaim({ state: "pending" });
    expect(Object.prototype.hasOwnProperty.call(omittedTxPending, "transactionHash")).toBe(false);
    let currentWireClaim: Record<string, unknown> = omittedTxPending as unknown as Record<string, unknown>;

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: currentWireClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentWireClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(
          currentWireClaim.state === "consumed"
            ? makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" })
            : makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }),
        );
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        const signed = makeClaim({ state: "pending", transactionHash: TX_HASH });
        currentWireClaim = signed as unknown as Record<string, unknown>;
        return jsonResponse(signed, 200);
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
        req.method === "GET"
      ) {
        statusPolls += 1;
        const consumed = makeClaim({ state: "consumed" });
        currentWireClaim = consumed as unknown as Record<string, unknown>;
        return jsonResponse(consumed, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-omitted-tx",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={15} />,
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain("nightowl.harbor"));
    expect(resumeAttempts).toBe(1);
    expect(statusPolls).toBe(1);
  });

  test("slow /tlds held open across 3s resume timer boundary does not delay observeMine suppression -> asserts only 1 resume POST", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let statusPolls = 0;
    let mineReads = 0;
    let tldsCalls = 0;
    let resolveDelayedTlds: ((res: Response) => void) | null = null;
    let currentClaim: MemberNameClaimView = makeClaim({
      state: "pending",
      transactionHash: null,
    });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        tldsCalls += 1;
        if (tldsCalls === 3 && !resolveDelayedTlds) {
          // Hold /tlds open across the pending t = 3000ms unsigned resume timer!
          return new Promise<Response>((resolve) => {
            resolveDelayedTlds = resolve;
          });
        }
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        mineReads += 1;
        if (mineReads >= 3 && currentClaim.state === "pending" && !currentClaim.transactionHash) {
          currentClaim = makeClaim({ state: "pending", transactionHash: TX_HASH });
        }
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: currentClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: currentClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        if (currentClaim.state === "consumed") {
          return jsonResponse(
            makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" }),
          );
        }
        return jsonResponse(makeHoldings([], { indexUpToDate: false, indexedBlockNumber: "1000" }));
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        return jsonResponse({ error: "unavailable" }, 503);
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}` &&
        req.method === "GET"
      ) {
        statusPolls += 1;
        currentClaim = makeClaim({ state: "consumed" });
        return jsonResponse(currentClaim, 200);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-slow-tlds",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ),
    );

    // t = 0: initial load (mineReads = 1, tldsCalls = 1)
    await vi.advanceTimersByTimeAsync(10);
    flush();

    // t = 1000ms: resume #1 returns 503 -> refresh (mineReads = 2, tldsCalls = 2) -> resume #2 scheduled for t = 3000ms
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(1);

    // t = 2000ms: catch-up /mine resolves immediately with TX_HASH while /tlds #3 is held open!
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(mineReads).toBe(3);
    expect(resolveDelayedTlds).not.toBeNull();

    // Advance past t = 3000ms while /tlds is STILL held open: resume #2 MUST already be suppressed!
    await vi.advanceTimersByTimeAsync(1500);
    flush();
    expect(resumeAttempts).toBe(1);
    expect(statusPolls).toBe(1);

    // Release delayed /tlds -> completes cleanly
    resolveDelayedTlds!(
      jsonResponse({
        schema: "pirate.v4-name-tlds/1",
        tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
      }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    flush();
    expect(resumeAttempts).toBe(1);
    expect(host.textContent).toContain("nightowl.harbor");
  });

  test("terminal 409 refusal on POST .../resume settles to Try again cleanly even when /tlds fails 503", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let tlds503s = 0;
    const unsignedClaim = makeClaim({ state: "pending", transactionHash: null });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        if (resumeAttempts >= 1) {
          tlds503s += 1;
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim: unsignedClaim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim: unsignedClaim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        return jsonResponse(makeHoldings([], { indexUpToDate: true, indexedBlockNumber: "1000" }));
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        return jsonResponse({ error: "submit_window_expired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-409-tlds-503",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ),
    );

    await vi.advanceTimersByTimeAsync(10);
    flush();
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    flush();

    // t = 1000ms: POST .../resume returns 409 -> /tlds fails 503, /mine succeeds -> settles cleanly to Try again!
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(tlds503s).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).toContain(nameText("claimFailed", {}, "en"));
    expect(buttonByText(document.body, nameText("tryAgain", {}, "en"))).toBeTruthy();

    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(resumeAttempts).toBe(1);
  });

  test("stale delayed unsigned /mine from an earlier failed-/tlds refresh cannot trigger 409 failure before newer consumed /mine settles ready", async () => {
    vi.useFakeTimers();
    let resumeAttempts = 0;
    let mineCalls = 0;
    let tldsCalls = 0;
    let resolveStaleMine: ((res: Response) => void) | null = null;
    const unsignedClaim = makeClaim({ state: "pending", transactionHash: null });
    const consumedClaim = makeClaim({ state: "consumed" });

    const { fetchMock } = createTransport((req) => {
      const parsed = new URL(req.url, "https://community.example");
      if (parsed.pathname === "/api/pirate-names/tlds") {
        tldsCalls += 1;
        if (tldsCalls === 3) {
          // Run #3 /tlds fails 503 immediately while its sibling /mine #3 is still in flight
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse({
          schema: "pirate.v4-name-tlds/1",
          tlds: [{ tld: "harbor", claimsEnabled: true, order: 0 }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/mine") {
        mineCalls += 1;
        if (mineCalls === 3) {
          // Delay stale unsigned /mine #3 until after 409 resume starts run #4
          return new Promise<Response>((resolve) => {
            resolveStaleMine = resolve;
          });
        }
        const claim = mineCalls >= 4 ? consumedClaim : unsignedClaim;
        return jsonResponse({
          schema: "pirate.v4-name-mine/1",
          tld: "harbor",
          claim,
          tlds: [{ tld: "harbor", claimsEnabled: true, claim }],
        });
      }
      if (parsed.pathname === "/api/pirate-names/holdings") {
        if (mineCalls >= 4) {
          return jsonResponse(
            makeHoldings([makeHolding({ isChosen: true })], { indexUpToDate: true, indexedBlockNumber: "1001" }),
          );
        }
        return jsonResponse(makeHoldings([], { indexUpToDate: false, indexedBlockNumber: "1000" }));
      }
      if (
        parsed.pathname === `/api/pirate-names/claims/${encodeURIComponent(REQUEST_ID)}/resume` &&
        req.method === "POST"
      ) {
        resumeAttempts += 1;
        if (resumeAttempts === 1) {
          return jsonResponse({ error: "unavailable" }, 503);
        }
        return jsonResponse({ error: "submit_window_expired" }, 409);
      }
      return jsonResponse({ error: "not_found" }, 404);
    });

    const client = createMemberNamesClient({
      fetch: fetchMock,
      csrfToken: () => "csrf-stale-mine-409",
      nowMs: () => NOW_MS,
    });
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => <HandlesPage client={client} market="https://opensea.io" onBack={() => {}} pollIntervalMs={1000} />,
        host,
      ),
    );

    // t = 0: initial load (mineCalls = 1, tldsCalls = 1)
    await vi.advanceTimersByTimeAsync(10);
    flush();
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(nameText("add", {}, "en")),
    )!;
    addBtn.click();
    flush();
    expect(document.body.textContent).toContain(nameText("claiming", {}, "en"));

    // t = 1000ms: resume #1 returns 503 -> refresh #2 (mineCalls = 2, tldsCalls = 2) -> resume #2 at t = 3000ms
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(1);

    // t = 2000ms: catch-up refresh #3 starts: /tlds #3 fails 503, /mine #3 stays pending
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(tldsCalls).toBe(3);
    expect(mineCalls).toBe(3);
    expect(resolveStaleMine).not.toBeNull();

    // t = 3000ms: resume #2 returns 409 -> invalidates run #3 & queues run #4
    await vi.advanceTimersByTimeAsync(1000);
    flush();
    expect(resumeAttempts).toBe(2);

    // Resolve stale unsigned /mine #3 BEFORE run #4 runs: must NOT trigger fail(false)!
    resolveStaleMine!(
      jsonResponse({
        schema: "pirate.v4-name-mine/1",
        tld: "harbor",
        claim: unsignedClaim,
        tlds: [{ tld: "harbor", claimsEnabled: true, claim: unsignedClaim }],
      }),
    );
    await vi.advanceTimersByTimeAsync(100);
    flush();

    expect(document.body.textContent).not.toContain(nameText("claimFailed", {}, "en"));
    expect(document.body.textContent).toContain(nameText("ready", {}, "en"));
    expect(host.textContent).toContain("nightowl.harbor");
  });
});
