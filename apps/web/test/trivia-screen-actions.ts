import { createRequire } from "node:module";
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, vi } from "vitest";
import type { ScreenHost } from "../../../test/fixtures/trivia-screen-contract.ts";

export const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

export async function setup() {
  // Load the Node 24 host under Node conditions, outside the browser module graph.
  const { openScreenHost }: { openScreenHost(): Promise<ScreenHost> } =
    createRequire(import.meta.url)("../../../test/fixtures/trivia-screen-host.ts");
  const host = await openScreenHost();
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected network"); }));
  cleanup.push(async () => {
    await host.close();
    expect(fetch).not.toHaveBeenCalled();
  });
  return host;
}

export function mountFixture(view: () => JSX.Element) {
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = render(view, root);
  const close = () => { if (root.isConnected) { dispose(); root.remove(); } };
  cleanup.push(close);
  return { node: root, close };
}

export function mount(view: () => JSX.Element) {
  return mountFixture(view).close;
}

export const content = () => document.querySelector("main")!;
export const wait = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 15 });
export const see = (label: string) => wait(() => expect(content().textContent).toContain(label));
export const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
export const button = (label: string) => [...(dialog() ?? content()).querySelectorAll("button")].find(el =>
  el.textContent?.trim() === label || el.getAttribute("aria-label") === label);
export async function click(label: string) {
  await wait(() => expect(button(label)?.disabled, label).toBe(false));
  button(label)!.click();
  flush();
}
export async function row(name: string) {
  const find = () => [...content().querySelectorAll("button")].find(el => el.textContent?.startsWith(name));
  await wait(() => expect(find(), name).toBeTruthy());
  find()!.click();
  flush();
}
export async function enter(text: string, selector = "input[type=password]") {
  const input = () => content().querySelector<HTMLInputElement>(selector);
  await wait(() => expect(input()?.disabled).toBe(false));
  input()!.value = text;
  input()!.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
function privateFields() {
  expect(document.body.textContent).not.toContain("fixture-");
  for (const input of document.querySelectorAll("input")) expect(input.value).not.toContain("fixture-");
  for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify(storage)).not.toContain("fixture-");
}

export async function connected() {
  await wait(() => {
    expect(button("Replace")?.disabled).toBe(false);
    expect(button("Disconnect")?.disabled).toBe(false);
    if (content().querySelector("input[inputmode=decimal]")) expect(button("Save")?.disabled).toBe(true);
    else expect(button("Save")).toBeUndefined();
    expect(button("Skip")).toBeUndefined();
    expect(content().textContent).not.toContain("Not saved");
  });
  privateFields();
}
export async function limitIs(value: string) {
  await wait(() => expect(content().querySelector<HTMLInputElement>("input[inputmode=decimal]")?.value).toBe(value));
}
export async function genius(token = "fixture-token") {
  await enter(token);
  expect(content().textContent).not.toMatch(/OpenRouter|Daily limit|Model/);
  await click("Save");
  await connected();
}
export async function router(key = "fixture-key") {
  await enter(key);
  expect(content().textContent).not.toContain("Genius");
  await click("Check");
  await see("Not saved");
  await see("Daily limit");
  expect(content().querySelector("input[type=password]")).toBeNull();
  privateFields();
  expect(content().textContent).not.toContain("Genius");
  expect(button("Save")?.disabled).toBe(true);
}
export async function choose() {
  await click("Model, Choose a model");
  await row("Studio low");
  await see("per question");
}
