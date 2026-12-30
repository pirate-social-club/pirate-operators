// The "Prove you're human" sheet is display only, so its test covers what a
// person can notice: the dialog's name, what is announced, the line, the offered actions
// on each device, where focus goes, Escape, and Arabic.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import {
  VerifySheet,
  type VerifyDevice,
  type VerifyState,
} from "../src/verification/verify-sheet.tsx";
import type { LocaleCode } from "../src/locale.ts";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

// The focus trap moves focus after the next paint.
async function settle() {
  for (let round = 0; round < 3; round += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    flush();
  }
}

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const title = () => document.getElementById(sheet().getAttribute("aria-labelledby")!)!.textContent;
const status = () => sheet().querySelector<HTMLElement>('[aria-live="polite"]')!;
/** The line a person hears: it interrupts when the check failed. */
const announced = () => {
  const failure = sheet().querySelector<HTMLElement>('[aria-live="assertive"]')!;
  return failure.textContent ? failure : status();
};
const buttons = () => [...sheet().querySelectorAll<HTMLButtonElement>("button")];
const names = () => buttons().map((button) => button.getAttribute("aria-label") ?? button.textContent!.trim());
const button = (name: string) => buttons()[names().indexOf(name)]!;
const code = () => sheet().querySelector("img")?.getAttribute("alt") ?? null;

async function open(device: VerifyDevice, initial: VerifyState = { step: "start" }, locale?: LocaleCode) {
  const calls = {
    choose: vi.fn(), openApp: vi.fn(), back: vi.fn(), cancel: vi.fn(), retry: vi.fn(), close: vi.fn(),
  };
  const [state, setState] = createSignal<VerifyState>(initial, { ownedWrite: true });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <VerifySheet state={state()} device={device} locale={locale} qrSrc="/code.svg"
      onChoose={calls.choose} onOpenApp={calls.openApp} onBack={calls.back}
      onCancel={calls.cancel} onRetry={calls.retry} onClose={calls.close} />
  ), host);
  await settle();
  return {
    calls,
    show: async (next: VerifyState) => {
      setState(next);
      await settle();
    },
  };
}

const startLine = "You need this to withdraw, vote or comment.";
const choices = ["Scan your palm", "Scan your passport or ID"];
const human = "Prove you’re human";
const palm = "Scan your palm";
const palmLine = "You must prove you’re a unique human.";
const palmCode = "QR code for the Very.org app";
const idCode = "QR code to scan your passport or ID";

const linked = "It’s linked to another account.";

test.each<[VerifyDevice, string, VerifyState, string, string, string[], string | null]>([
  ["desktop", "start", { step: "start" }, human, startLine, [...choices, "Close"], null],
  ["iphone", "start", { step: "start" }, human, startLine, choices, null],
  ["android", "start", { step: "start" }, human, startLine, choices, null],
  ["desktop", "palm", { step: "scan", method: "palm" }, palm, palmLine, ["Back", "Close"], palmCode],
  ["iphone", "palm", { step: "scan", method: "palm" }, palm, palmLine, ["Open Very.org app", "Back"], null],
  ["android", "palm", { step: "scan", method: "palm" }, palm, palmLine, ["Open Very.org app", "Back"], null],
  ["desktop", "passport or ID", { step: "scan", method: "id" }, human, "Scan with your phone. Have your passport or ID ready.", ["Back", "Close"], idCode],
  ["iphone", "passport or ID", { step: "scan", method: "id" }, human, "Have your passport or ID ready.", ["Continue", "Back"], null],
  ["android", "passport or ID", { step: "scan", method: "id" }, human, "Have your passport or ID ready.", ["Open ZKPassport", "Back"], null],
  ["iphone", "waiting for Very.org", { step: "waiting", method: "palm" }, "Waiting for Very.org", "", ["Cancel"], null],
  ["desktop", "waiting for ZKPassport", { step: "waiting", method: "id" }, "Waiting for ZKPassport", "", ["Cancel", "Close"], null],
  ["iphone", "could not check", { step: "unchecked" }, "Couldn’t check", "", ["Try again", "Back"], null],
  ["iphone", "timed out", { step: "expired" }, "Scan timed out", "", ["Try again", "Back"], null],
  ["desktop", "expired", { step: "expired" }, "Code expired", "", ["Try again", "Back", "Close"], null],
  ["iphone", "palm linked", { step: "linked", method: "palm" }, "Palm already used", linked, ["Close"], null],
  ["iphone", "ID linked", { step: "linked", method: "id" }, "ID already used", linked, ["Close"], null],
  // The button, and the X of every computer dialog.
  ["desktop", "palm linked", { step: "linked", method: "palm" }, "Palm already used", linked, ["Close", "Close"], null],
])("%s %s names the dialog, announces it, says at most one line and offers its actions", async (device, _label, state, heading, line, actions, qr) => {
  await open(device, state);
  expect(title()).toBe(heading);
  expect(announced().textContent).toBe(heading);
  const described = sheet().getAttribute("aria-describedby");
  expect((described && document.getElementById(described)?.textContent) || "").toBe(line);
  expect(names()).toEqual(actions);
  expect(code()).toBe(qr);
});

test("each action reports to its own callback", async () => {
  const ui = await open("iphone");
  button("Scan your palm").click();
  button("Scan your passport or ID").click();
  expect(ui.calls.choose.mock.calls).toEqual([["palm"], ["id"]]);
  await ui.show({ step: "scan", method: "id" });
  button("Continue").click();
  button("Back").click();
  expect(ui.calls.openApp.mock.calls).toEqual([["id"]]);
  expect(ui.calls.back).toHaveBeenCalledTimes(1);
  await ui.show({ step: "waiting", method: "id" });
  button("Cancel").click();
  expect(ui.calls.cancel).toHaveBeenCalledTimes(1);
  await ui.show({ step: "expired" });
  button("Try again").click();
  expect(ui.calls.retry).toHaveBeenCalledTimes(1);
  await ui.show({ step: "linked", method: "palm" });
  button("Close").click();
  expect(ui.calls.close).toHaveBeenCalledTimes(1);
});

test.each<VerifyDevice>(["desktop", "iphone"])("Escape asks to close on %s", async (device) => {
  const ui = await open(device);
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  expect(ui.calls.close).toHaveBeenCalledTimes(1);
});

test.each<VerifyDevice>(["desktop", "iphone"])("focus stays in the sheet as steps change on %s", async (device) => {
  const ui = await open(device);
  expect(document.activeElement).toBe(button("Scan your palm"));
  const line = status();
  await ui.show({ step: "scan", method: "palm" });
  expect(document.activeElement).toBe(buttons()[0]);
  await ui.show({ step: "waiting", method: "palm" });
  expect(document.activeElement).toBe(button("Cancel"));
  await ui.show({ step: "unchecked" });
  expect(document.activeElement).toBe(button("Try again"));
  // A failure is an alert, heard once: the status region goes quiet.
  expect(announced().getAttribute("aria-live")).toBe("assertive");
  expect(announced().textContent).toBe("Couldn’t check");
  expect(status().textContent).toBe("");
  // The same status region carries every other line, so each change is announced.
  await ui.show({ step: "start" });
  expect(status()).toBe(line);
  expect(announced()).toBe(line);
  expect(line.textContent).toBe(human);
});

test("Arabic reads right to left in Arabic", async () => {
  const ui = await open("desktop", { step: "start" }, "ar");
  expect(title()).toBe("أثبت أنك إنسان");
  expect(announced().closest("[lang]")!.getAttribute("lang")).toBe("ar");
  expect(sheet().getAttribute("dir")).toBe("rtl");
  expect(names()).toEqual(["امسح راحة يدك", "امسح جواز سفرك أو هويتك", "إغلاق"]);
  await ui.show({ step: "waiting", method: "palm" });
  expect(announced().textContent).toBe("في انتظار Very.org");
});

test.each([
  ["en", "Scan with another phone", "Open Very.org app", palmCode],
  ["ar", "امسح بهاتف آخر", "افتح تطبيق Very.org", "رمز QR لتطبيق Very.org"],
] as const)("phone palm scan offers a second-phone code option (%s)", async (locale, otherLabel, openLabel, qrAlt) => {
  const showCode = vi.fn();
  const [showing, setShowing] = createSignal(false, { ownedWrite: true });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <VerifySheet state={{ step: "scan", method: "palm" }} device="iphone" locale={locale} qrSrc="/code.svg"
      showingCode={showing()} onShowCode={showCode}
      onChoose={vi.fn()} onOpenApp={vi.fn()} onBack={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()} onClose={vi.fn()} />
  ), host);
  await settle();
  expect(names()).toContain(openLabel);
  expect(names()).toContain(otherLabel);
  expect(code()).toBeNull();
  button(otherLabel).click();
  expect(showCode).toHaveBeenCalledTimes(1);
  setShowing(true);
  await settle();
  expect(code()).toBe(qrAlt);
  expect(names()).not.toContain(openLabel);
  expect(names()).not.toContain(otherLabel);
});
