// The two install sheets are display only, so these cover what a person can
// notice: their names and lines, the close control, focus and Escape.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { AddToHomeScreenSheet, NotificationsOffSheet } from "../src/shell/install-sheets.tsx";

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
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const labelled = (attribute: string) =>
  document.getElementById(dialog().getAttribute(attribute)!)!.textContent;
const escape = () =>
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

test("the home screen sheet gives the three iPhone steps and closes by button or Escape", async () => {
  const close = vi.fn();
  await mount(() => <AddToHomeScreenSheet onClose={close} />);
  expect(labelled("aria-labelledby")).toBe("Add to home screen");
  expect([...dialog().querySelectorAll("li")].map((step) => step.textContent)).toEqual([
    "1. Tap Share, or the three dots first",
    "2. Tap Add to Home Screen",
    "3. Open it from your home screen",
  ]);
  expect(names(dialog())).toEqual(["Close"]);
  expect(dialog().contains(document.activeElement)).toBe(true);
  dialog().querySelector("button")!.click();
  escape();
  await settle();
  expect(close).toHaveBeenCalledTimes(2);
});

test.each(["phone", "desktop"] as const)("the notifications-off sheet on %s says where to allow them", async (device) => {
  const close = vi.fn();
  await mount(() => <NotificationsOffSheet device={device} onClose={close} />);
  expect(labelled("aria-labelledby")).toBe("Notifications are off");
  expect(labelled("aria-describedby")).toBe("Allow notifications in your settings.");
  // One close control: a button at the foot of a phone sheet, the X on a computer.
  expect(names(dialog())).toEqual(["Close"]);
  expect(dialog().querySelector("button")!.textContent!.trim()).toBe(device === "phone" ? "Close" : "");
  dialog().querySelector("button")!.click();
  await settle();
  escape();
  await settle();
  expect(close.mock.calls.length).toBeGreaterThanOrEqual(2);
});
