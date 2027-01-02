// Regression coverage for CommunityAppShell mobile drawer error recovery:
// a render throw after the lazy drawer import resolves must clear on route
// change rather than keeping the error overlay mounted, allow reopening, and
// restore focus to the menu trigger when closed explicitly.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AppView } from "../src/shell/routing.ts";

let failNextRender = false;
let renderCount = 0;

vi.mock("../src/live/mobile-nav-drawer.tsx", () => ({
  MobileNavDrawer: (props: { open: boolean; onOpenChange: (open: boolean) => void }) => {
    renderCount += 1;
    if (failNextRender) {
      failNextRender = false;
      throw new Error("Simulated drawer render failure");
    }
    return (
      <div data-mock-drawer={props.open ? "open" : "closed"}>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          Dismiss drawer
        </button>
      </div>
    );
  },
}));

import { CommunityAppShell } from "../src/live/app-shell.tsx";

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  failNextRender = false;
  renderCount = 0;
  vi.restoreAllMocks();
});

function mountShell() {
  const [view, setView] = createSignal<AppView>("home");
  const [routeKey, setRouteKey] = createSignal("/#/");
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <CommunityAppShell
          name="Harbor Lights"
          communityId="harbor-lights"
          view={view()}
          routeKey={routeKey()}
          fullScreen={view() === "home"}
          walletPage={false}
          practiceOpen={false}
          signedIn={false}
          ready
          busy={false}
          canSignIn
          onSignIn={vi.fn()}
        >
          <p>Main content</p>
        </CommunityAppShell>
      ),
      host,
    ),
  );
  flush();
  return { host, setView, setRouteKey };
}

describe("CommunityAppShell mobile drawer error recovery", () => {
  test("dismisses drawer error overlay on route change and reopens cleanly", async () => {
    const { host, setView, setRouteKey } = mountShell();
    const trigger = () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]');
    expect(trigger()).not.toBeNull();

    // First open: import succeeds, then drawer throws during render.
    failNextRender = true;
    trigger()!.click();
    await vi.waitFor(() => {
      flush();
      expect(host.querySelector("[data-deferred-feature-error]")).not.toBeNull();
    });
    // Allow queued error microtask and cached loader resolution to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    flush();

    // Navigating to another route must unmount the error overlay completely.
    setView("songs");
    setRouteKey("/#/songs");
    await vi.waitFor(() => {
      flush();
      expect(trigger()!.getAttribute("aria-expanded")).toBe("false");
      expect(host.querySelector("[data-deferred-feature-error]")).toBeNull();
    });

    // Reopening on the new route must load and mount the drawer normally.
    trigger()!.click();
    await vi.waitFor(() => {
      flush();
      expect(host.querySelector('[data-mock-drawer="open"]')).not.toBeNull();
      expect(host.querySelector("[data-deferred-feature-error]")).toBeNull();
    });
    expect(renderCount).toBeGreaterThanOrEqual(2);
  });

  test("Close on drawer error overlay unmounts it and restores trigger focus", async () => {
    const { host } = mountShell();
    const trigger = () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]')!;

    failNextRender = true;
    trigger().click();
    await vi.waitFor(() => {
      flush();
      expect(host.querySelector("[data-deferred-feature-error]")).not.toBeNull();
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    flush();

    const close = [
      ...host.querySelectorAll<HTMLButtonElement>(
        "[data-deferred-feature-error] button",
      ),
    ].find((button) => button.textContent?.trim() === "Close");
    expect(close).toBeDefined();
    close!.click();
    await vi.waitFor(() => {
      flush();
      expect(host.querySelector("[data-deferred-feature-error]")).toBeNull();
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger());
    });
  });
});
