// A paid order that no longer covers a replay must say so and give the host a
// new setup without a reload. A failed or incomplete reading must keep the old
// order on screen. Reusing the first request would return the released setup.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView } from "../src/api-contract.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LivePaymentPage } from "../src/live/live-payment-status.tsx";

const community = "0x" + "c".repeat(64), payer = "0x" + "2".repeat(40);
const purchase = "0x" + "6".repeat(64), handle = "7".repeat(64);
const released = /no longer covers a replay|storage ends too soon/i;
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  location.hash = "";
  vi.unstubAllGlobals();
});

function mount(view: () => JSX.Element) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view, host);
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  return {
    host, button,
    async see(check: () => unknown) {
      await vi.waitFor(() => { flush(); expect(check()).toBeTruthy(); });
    },
    async press(label: string) {
      await vi.waitFor(() => { flush(); expect(button(label)?.disabled).toBe(false); });
      button(label)!.click();
      flush();
    },
  };
}

// Only HTTP replies are simulated. The page, its checks and its client are real.
function server(phase: string) {
  const state = { phase, reserved: null as string | null, used: false, failed: false };
  const setups = new Map<string, { id: string; title: string }>();
  const funding = () => ({
    method: "contract", network: "Gnosis", community, amountDisplay: "6.0744323762749440 xBZZ",
    contractAddress: "0x45a1502382541cd610cc9068e88727426b696293", expiresAtMs: Date.now() + 120_000,
    phase: state.phase === "released" ? "released" : "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchase }],
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === "/api/live/active") return Response.json({ active: null });
    if (path === "/api/live/reserved-setup") {
      const open = state.used ? undefined : [...setups.values()].at(-1);
      return Response.json({ setupId: state.reserved, ...(open && !state.reserved
        ? { invitation: { title: open.title, reservationPath: "/api/live/setup/reserve/" + "1".repeat(64) } } : {}) });
    }
    if (path === "/api/live/setup") {
      const { requestId, title } = JSON.parse(String(init?.body)) as { requestId: string; title: string };
      const setup = setups.get(requestId) ?? { id: crypto.randomUUID(), title };
      setups.set(requestId, setup);
      state.used = false;
      return Response.json({ setup, reservationPath: "/api/live/setup/reserve/" + "1".repeat(64) });
    }
    if (path.endsWith("/payment-link")) return Response.json({ sponsorUrl: "/api/public/live-payment/" + handle });
    if (path.startsWith("/api/live/setup/")) {
      const setup = [...setups.values()].find(row => path.endsWith(row.id))!;
      return Response.json({ setup: { ...setup, communityId: community } });
    }
    if (path === "/api/public/live-payment/" + handle) return Response.json({ funding: funding() });
    if (path === "/api/live/payment-confirmation/" + handle) {
      if (state.failed) return Response.json({}, { status: 503 });
      if (state.phase === "released") { state.reserved = null; state.used = true; }
      return Response.json({ handle, chainId: 100, phase: state.phase, tx: purchase, validUntilMs: Date.now() + 60_000 });
    }
    throw new Error("unexpected request " + path);
  }));
  return { state, setups };
}

/** Coming back to the page asks the service at once. */
async function showAgain() {
  // Let a look already out come back first.
  await new Promise(resolve => setTimeout(resolve, 20));
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise(resolve => setTimeout(resolve, 20));
}

test("a released order explains itself and returns the host to a new setup", async () => {
  const { state, setups } = server("preparing");
  const page = mount(() => <LiveBroadcastMount csrf={() => "fixture-csrf"}
    host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />);
  const title = () => page.host.querySelector<HTMLInputElement>("input[maxlength]");
  await page.see(title);
  title()!.value = "Evening session";
  title()!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await page.press("Continue to payment");
  await page.see(() => page.button("Copy link"));
  state.reserved = [...setups.values()].at(-1)!.id;
  // Coming back from the payer's page is enough. Nothing has to be pressed.
  await showAgain();

  // The purchase is on record, so the page looks by itself. A failed read keeps it.
  state.failed = true;
  await page.see(() => /Getting storage ready/.test(page.host.textContent!));
  await showAgain();
  expect(title()).toBeNull();
  expect(page.host.textContent).toMatch(/Getting storage ready/);
  state.failed = false;
  await showAgain();
  await page.see(() => /Getting storage ready/.test(page.host.textContent!));
  expect(title()).toBeNull();
  expect(page.host.textContent).not.toMatch(released);

  state.phase = "released";
  await showAgain();
  await page.see(title);
  expect(page.host.textContent).toMatch(released);
  expect(page.host.textContent).not.toMatch(/Getting storage ready/);
  await page.press("Continue to payment");
  await page.see(() => page.button("Copy link"));
  expect(page.host.textContent).not.toMatch(released);
  expect(setups.size).toBe(2);
});

test("an invitation survives a reload with its title, can be left for another, and ends with its price", async () => {
  const { state, setups } = server("preparing");
  const open = () => mount(() => <LiveBroadcastMount csrf={() => "fixture-csrf"}
    host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />);
  let page = open();
  const title = () => page.host.querySelector<HTMLInputElement>("input[maxlength]");
  const name = (value: string) => {
    title()!.value = value;
    title()!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  await page.see(title);
  name("Evening session");
  await page.press("Continue to payment");
  await page.see(() => page.button("Copy link"));
  dispose!();

  page = open();
  await page.see(() => page.button("Copy link"));
  expect(page.host.textContent).toContain("Evening session");
  expect(setups.size).toBe(1);
  await page.press("Change title");
  await page.see(title);
  expect(title()!.value).toBe("Evening session");
  name("Night session");
  await page.press("Continue to payment");
  await page.see(() => page.button("Copy link"));
  expect(page.host.textContent).toContain("Night session");
  expect(setups.size).toBe(2);

  // Reserved while this page was out of sight, and never paid.
  state.used = true;
  await showAgain();
  await page.see(title);
  expect(title()!.value).toBe("Night session");
  expect(page.host.querySelector('[role="alert"]')).toBeTruthy();
  await page.press("Continue to payment");
  await page.see(() => page.button("Copy link"));
  expect(setups.size).toBe(3);
});

test("a sponsor sees why a released purchase cannot be used and is not asked to pay", async () => {
  const { state } = server("preparing");
  location.hash = "#/live-payment/" + handle;
  const session = { csrf: "fixture-csrf", mossAddress: payer } as unknown as CommunitySessionView;
  const page = mount(() => <LivePaymentPage route={location.hash} community={community} session={session}
    signIn={() => {}} leave={() => {}} />);
  await page.see(() => /Getting storage ready/.test(page.host.textContent!));
  state.phase = "released";
  await showAgain();
  await page.see(() => released.test(page.host.textContent!));
  dispose!();
  // The public link explains the same thing before anyone verifies again.
  const reopened = mount(() => <LivePaymentPage route={location.hash} community={community} session={null}
    signIn={() => {}} leave={() => {}} />);
  await reopened.see(() => released.test(reopened.host.textContent!));
  expect(reopened.host.querySelector("a")?.getAttribute("href")).toBe("https://gnosisscan.io/tx/" + purchase);
  expect(reopened.button("Sign in")).toBeUndefined();
});
