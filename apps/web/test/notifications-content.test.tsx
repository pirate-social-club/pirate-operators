// The planned Notifications rows are display only, so these cover what a person
// can notice: which rows and states show, their names, what is announced and
// where focus goes. The live page must not change.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { NotificationsPage } from "../src/shell/notifications-page.tsx";
import { NotificationsContent, type NotificationsView } from "../src/shell/notifications-content.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

async function settle() {
  for (let round = 0; round < 3; round += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    flush();
  }
}

async function mount(view: () => unknown) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view as () => never, host);
  await settle();
  return host;
}

const names = (root: ParentNode) =>
  [...root.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent!.trim());

test("the live page still says there is nothing yet, and offers no action", async () => {
  const host = await mount(() => <NotificationsPage />);
  expect(host.querySelector("main")!.textContent).toBe("NotificationsNothing yet");
  expect(host.querySelector('[data-status-glyph="calm"]')).not.toBeNull();
  expect(names(host)).toEqual([]);
});

test("to-do rows are buttons named by their label, and each opens its own thing", async () => {
  const opened: string[] = [];
  const host = await mount(() => (
    <NotificationsContent view={{
      status: "ready",
      todos: [
        { kind: "prove-human", onOpen: () => opened.push("human") },
        { kind: "add-to-home-screen", onOpen: () => opened.push("home") },
      ],
      results: [],
    }} />
  ));
  expect(names(host)).toEqual(["Prove you're human", "Add to home screen"]);
  for (const button of host.querySelectorAll("button")) button.click();
  expect(opened).toEqual(["human", "home"]);
  // A new member with things to do is not told there is nothing.
  expect(host.textContent).not.toContain("Nothing yet");
});

test("results read as a list with their age, and an unread one says so in words", async () => {
  const host = await mount(() => (
    <NotificationsContent view={{
      status: "ready",
      todos: [{ kind: "turn-on-notifications", onOpen: () => {} }],
      results: [
        { id: "a", tone: "won", text: "You won 12 USDC", age: "1h", unread: true },
        { id: "b", tone: "passed", text: "Your dance passed", age: "2h" },
      ],
    }} />
  ));
  expect(names(host)).toEqual(["Turn on notifications"]);
  const rows = [...host.querySelectorAll('ul[aria-label="Activity"] > li')].map((row) => row.textContent);
  expect(rows).toEqual(["You won 12 USDC1hNew", "Your dance passed2h"]);
});

test("a real problem has a red cross and not passing has a calm mark", async () => {
  const host = await mount(() => (
    <NotificationsContent view={{
      status: "ready",
      todos: [],
      results: [
        { id: "a", tone: "not-passed", text: "Your dance didn't pass", age: "1d" },
        { id: "b", tone: "problem", text: "Your video couldn't be posted", age: "2d" },
      ],
    }} />
  ));
  const marks = [...host.querySelectorAll("[data-result-mark]")].map((mark) => mark.getAttribute("data-result-mark"));
  expect(marks).toEqual(["calm", "failed"]);
});

test("nothing to do and no results says there is nothing yet", async () => {
  const host = await mount(() => <NotificationsContent view={{ status: "ready", todos: [], results: [] }} />);
  expect(host.textContent).toBe("Nothing yet");
  expect(host.querySelector('[data-status-glyph="calm"]')).not.toBeNull();
});

test("loading and failure are announced, and Try again keeps the keyboard on the page", async () => {
  const [view, setView] = createSignal<NotificationsView>({ status: "loading" }, { ownedWrite: true });
  const retry = vi.fn(() => setView({ status: "loading" }));
  const host = await mount(() => <NotificationsContent view={view()} />);
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toBe("Loading...");
  // A list loads as rows with no words on screen.
  expect(host.querySelector("[data-list-skeleton]")).not.toBeNull();
  setView({ status: "failed", onRetry: retry });
  await settle();
  expect(host.querySelector("[data-list-skeleton]")).toBeNull();
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t load notificationsTry again");
  expect(host.querySelector('[data-status-glyph="failed"]')).not.toBeNull();
  expect(status.textContent).toBe("");
  const button = host.querySelector("button")!;
  button.focus();
  button.click();
  await settle();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="status"]')).toBe(status);
  expect(status.textContent).toBe("Loading...");
  expect(host.contains(document.activeElement)).toBe(true);
});
