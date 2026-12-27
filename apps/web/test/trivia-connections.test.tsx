import { createRequire } from "node:module";
import { render, type JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { ScreenHost } from "../../../test/fixtures/trivia-screen-contract.ts";
import { ProviderSetup } from "../../community-wizard/src/setup/provider-setup.tsx";
import { Management } from "../src/shell/management/provider-management-fixture.tsx";
import type { OwnerProviders } from "../src/shell/management/provider-access.ts";

// Load the Node 24 host under Node conditions, outside the browser module graph.
const { openScreenHost }: { openScreenHost(): Promise<ScreenHost> } =
  createRequire(import.meta.url)("../../../test/fixtures/trivia-screen-host.ts");
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function setup() {
  const host = await openScreenHost();
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected network"); }));
  cleanup.push(async () => {
    await host.close();
    expect(fetch).not.toHaveBeenCalled();
  });
  return host;
}

function mount(view: () => JSX.Element) {
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = render(view, root);
  const close = () => { if (root.isConnected) { dispose(); root.remove(); } };
  cleanup.push(close);
  return close;
}

const content = () => document.querySelector("main")!;
const wait = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 15 });
const see = (label: string) => wait(() => expect(content().textContent).toContain(label));
const button = (label: string) => [...content().querySelectorAll("button")].find(el =>
  el.textContent?.trim() === label || el.getAttribute("aria-label") === label);
async function click(label: string) {
  await wait(() => expect(button(label)?.disabled, label).toBe(false));
  button(label)!.click();
  flush();
}
async function row(name: string) {
  const find = () => [...content().querySelectorAll("button")].find(el => el.textContent?.startsWith(name));
  await wait(() => expect(find(), name).toBeTruthy());
  find()!.click();
  flush();
}
async function enter(text: string, selector = "input[type=password]") {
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

async function genius(token = "fixture-token") {
  await enter(token);
  expect(content().textContent).not.toMatch(/OpenRouter|Daily limit|Model/);
  await click("Save");
  await see("Connected");
  privateFields();
}
async function router(key = "fixture-key") {
  await enter(key);
  expect(content().textContent).not.toContain("Genius");
  await click("Continue");
  await see("Daily limit");
  expect(content().querySelector("input[type=password]")).toBeNull();
  privateFields();
  expect(content().textContent).not.toContain("Genius");
  expect(button("Save")?.disabled).toBe(true);
}
async function choose() {
  await click("Model, Choose a model");
  await row("Studio low");
  await see("per question");
}

test.each(["Genius", "OpenRouter"])("save %s first in setup and read both back in owner Management", async first => {
  const host = await setup();
  const close = mount(() => <ProviderSetup providers={host.ports} onBack={vi.fn()} />);
  const second = first === "Genius" ? "OpenRouter" : "Genius";
  for (const name of [first, second]) {
    await row(name);
    if (name === "Genius") await genius();
    else {
      await router();
      await see("$1.00");
      await see("$6.20");
      await choose();
      await enter("0.05", "input[inputmode=decimal]");
      expect(button("Save")?.disabled).toBe(true);
      await enter("1.23", "input[inputmode=decimal]");
      await click("Save");
      await see("Connected");
    }
    if (name === first) expect((await host.read())[second === "Genius" ? "genius" : "openrouter"].saved).toBeNull();
    await click("Back");
  }
  close();
  await host.reopen();
  const saved = await host.read();
  expect(saved.genius.saved).toBe(true);
  expect(saved.openrouter.saved).toMatchObject({ model: "studio-low", dailyCents: 123 });
  const leave = mount(() => <Management providers={host.ports} />);
  await row("OpenRouter");
  await see("$1.23");
  await see("Studio low");
  expect(content().textContent).not.toContain("Genius");
  leave();
  mount(() => <Management providers={host.ports} start="genius" />);
  await see("Connected");
  expect(content().textContent).not.toMatch(/OpenRouter|Daily limit/);
  expect(host.calls).toEqual(first === "Genius" ? ["token", "key", "key"] : ["key", "key", "token"]);
});

test("skip, replace and disconnect affect only the selected connection", async () => {
  const host = await setup();
  const close = mount(() => <ProviderSetup providers={host.ports} onBack={vi.fn()} />);
  await row("Genius");
  await enter("fixture-unused");
  await click("Skip");
  await see("Settings");
  expect(host.calls).toEqual([]);
  await row("OpenRouter");
  await router();
  await click("Skip");
  await see("Settings");
  expect((await host.read()).openrouter.saved).toBeNull();
  await row("Genius");
  await genius();
  close();
  const exit = mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  await click("Save");
  await see("Connected");
  const before = await host.read();
  await click("Replace key");
  await router("fixture-new-key");
  await click("Skip");
  await see("Connected");
  expect(await host.read()).toEqual(before);
  await click("Replace key");
  await router("fixture-new-key");
  await click("Refresh models");
  await see("Enter the key again");
  await router("fixture-new-key");
  await choose();
  await click("Save");
  await see("Connected");
  expect((await host.read()).openrouter.generation).toBe(2);
  expect(host.state.lastKey).toBe("replacement");
  await click("Disconnect");
  await click("Cancel");
  await see("Connected");
  await click("Disconnect");
  await click("Disconnect OpenRouter");
  await see("OpenRouter key");
  const after = await host.read();
  expect(after.genius).toEqual(before.genius);
  expect(after.openrouter.saved).toBeNull();
  exit();
  mount(() => <Management providers={host.ports} start="genius" />);
  await click("Replace token");
  await enter("invalid");
  await click("Save");
  await see("not accepted");
  expect((await host.read()).genius).toEqual(before.genius);
  await genius("fixture-new-token");
  expect((await host.read()).genius.generation).toBe(2);
  await click("Disconnect");
  host.state.loseReply = true;
  await click("Disconnect Genius");
  await see("Client access token");
  expect((await host.read()).genius.saved).toBeNull();
  expect((await host.read()).openrouter).toEqual(after.openrouter);
});

test("smaller known credit gates setup, missing models and fresh prices require review", async () => {
  const host = await setup();
  const close = mount(() => <Management providers={host.ports} start="openrouter" />);
  for (const [balance, allowance] of [[99, 620], [900, 99], [null, null]]) {
    host.state.balance = balance;
    host.state.allowance = allowance;
    await router();
    await choose();
    expect(button("Save")?.disabled).toBe(true);
    expect((await host.read()).openrouter.saved).toBeNull();
    await click("Skip");
    await row("OpenRouter");
    await see("OpenRouter key");
  }
  host.state.allowance = 100;
  host.state.models = false;
  await router();
  await see("No compatible models");
  expect(button("Save")?.disabled).toBe(true);
  await click("Skip");
  await row("OpenRouter");
  host.state.models = true;
  await router();
  await choose();
  await see("About $0.22 per question");
  host.state.question = 23;
  await click("Save");
  await see("Review");
  await see("About $0.23 per question");
  expect((await host.read()).openrouter.saved).toBeNull();
  await click("Save");
  await see("Connected");
  const saved = (await host.read()).openrouter;
  host.state.models = false;
  await click("Edit model and limit");
  await see("No compatible models");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter).toEqual(saved);
  host.state.models = true;
  host.state.balance = 25;
  await click("Refresh models");
  await see("$0.25");
  await enter("2.00", "input[inputmode=decimal]");
  await click("Save");
  await see("Connected");
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(200);
  host.state.balance = null;
  host.state.allowance = null;
  await click("Edit model and limit");
  await see("Daily limit (USD)");
  await enter("1.65", "input[inputmode=decimal]");
  await click("Save");
  await see("$1.65");
  await click("Replace key");
  await router("fixture-new-key");
  await choose();
  expect(button("Save")?.disabled).toBe(true);
  close();
});

test("stale checks cannot overwrite newer settings and a lost save reply resolves by receipt", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  host.state.now += 16 * 60_000;
  await click("Save");
  await see("Check again");
  expect((await host.read()).openrouter.saved).toBeNull();
  await router();
  await choose();
  await host.saveElsewhere();
  const current = await host.read();
  await click("Save");
  await see("Settings changed");
  expect(await host.read()).toEqual(current);
  await click("Edit model and limit");
  await see("Daily limit (USD)");
  await enter("1.50", "input[inputmode=decimal]");
  host.state.loseReply = true;
  await click("Save");
  await see("$1.50");
  expect((await host.read()).openrouter.generation).toBe(2);
});

test("absent and revoked owner capabilities expose no controls or follow-up save", async () => {
  const host = await setup();
  const [ports, setPorts] = createSignal<OwnerProviders>();
  mount(() => <Management providers={ports()} start="genius" />);
  expect(content().textContent).not.toContain("Genius");
  setPorts(host.ports);
  flush();
  await enter("fixture-token");
  host.state.pause = true;
  await click("Save");
  await wait(() => expect(host.calls).toEqual(["token"]));
  setPorts(undefined);
  flush();
  host.resume();
  await host.drain();
  expect(content().querySelector("input")).toBeNull();
  expect((await host.read()).genius.saved).toBeNull();
});

test("an unavailable read is distinct from a disconnected account, and Back cancels an unfinished check", async () => {
  const host = await setup();
  host.state.unavailable = true;
  mount(() => <ProviderSetup providers={host.ports} onBack={vi.fn()} />);
  await see("Unavailable");
  await row("Genius");
  await see("Check again");
  expect(content().querySelector("input")).toBeNull();
  host.state.unavailable = false;
  await click("Check again");
  await enter("fixture-token");
  host.state.pause = true;
  await click("Save");
  await wait(() => expect(host.calls).toEqual(["token"]));
  expect(content().querySelector<HTMLInputElement>("input")?.value ?? "").toBe("");
  await click("Back");
  await see("Settings");
  host.resume();
  await host.drain();
  expect((await host.read()).genius.saved).toBeNull();
});

test("a credit drop or a vanished model at confirmation cannot substitute or save", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  host.state.allowance = 99;
  await click("Save");
  await see("$0.99");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter.saved).toBeNull();
  await click("Refresh models");
  host.state.allowance = 100;
  await router();
  await choose();
  host.state.models = false;
  host.state.alternative = true;
  await click("Save");
  await see("Model unavailable");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter.saved).toBeNull();
});

test("an unconfirmed write permits readback only until a newer receipt arrives", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="genius" />);
  await enter("fixture-token");
  host.state.drop = true;
  await click("Save");
  await see("Change unconfirmed");
  expect(button("Save")).toBeUndefined();
  await click("Check again");
  await see("Change unconfirmed");
  expect((await host.read()).genius.saved).toBeNull();
  await host.saveElsewhere("genius");
  await click("Check again");
  await see("Settings changed");
  expect((await host.read()).genius.generation).toBe(1);
});

test("unmount during the fresh pricing check cannot save and denied access never returns credit", async () => {
  const host = await setup();
  const close = mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  host.state.pause = true;
  await click("Save");
  await wait(() => expect(host.calls).toEqual(["key", "key"]));
  close();
  host.resume();
  await host.drain();
  expect((await host.read()).openrouter.saved).toBeNull();
  host.state.authorized = false;
  await expect(host.ports.openrouter!.read()).rejects.toThrow("Owner access required");
  await expect(host.ports.openrouter!.open()).rejects.toThrow("Owner access required");
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await see("Unavailable");
  expect(content().textContent).not.toContain("$");
});

test("an offline check shows a recoverable error without keeping the entered secret", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="genius" />);
  host.state.offline = true;
  await enter("fixture-token");
  await click("Save");
  await see("Couldn’t check");
  expect(content().querySelector<HTMLInputElement>("input")!.value).toBe("");
  host.state.offline = false;
  host.state.loseReply = true;
  await genius();
  expect((await host.read()).genius.generation).toBe(1);
});

test("a late list response cannot undo the saved status in the sidebar", async () => {
  const host = await setup();
  const port = host.ports.genius!;
  const stale = await port.read();
  let release!: () => void;
  const response = new Promise<typeof stale>(resolve => { release = () => resolve(stale); });
  const ports = { genius: { ...port, read: () => response } };
  mount(() => <Management providers={ports} start="genius" />);
  await genius();
  release();
  await response;
  await Promise.resolve();
  flush();
  expect(document.querySelector("aside")!.textContent).toContain("GeniusConnected");
});

test("an offline refresh disables the expired offer until the saved key is checked again", async () => {
  const host = await setup();
  await host.saveElsewhere();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await click("Edit model and limit");
  await enter("1.75", "input[inputmode=decimal]");
  host.state.offline = true;
  await click("Refresh models");
  await see("Couldn’t refresh");
  expect(button("Save")?.disabled).toBe(true);
  host.state.offline = false;
  await click("Refresh models");
  await click("Save");
  await see("$1.75");
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(175);
});

test("a missing or invalid question price blocks a fresh save without persisting the key", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  host.state.question = undefined;
  await click("Save");
  await see("Refresh model pricing");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter.saved).toBeNull();
  await click("Refresh models");
  host.state.question = 0;
  await router();
  await click("Model, Choose a model");
  await row("Studio low");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter.saved).toBeNull();
});

test("a second handle can skip and close without cancelling the first pending replacement", async () => {
  const host = await setup();
  await host.saveElsewhere();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await click("Replace key");
  await router("fixture-new-key");
  await choose();
  const other = await host.ports.openrouter!.open();
  await other.act({ op: "check", generation: 1, secret: "fixture-key" });
  await other.act({ op: "skip", generation: 1 });
  await other.dispose();
  await click("Save");
  await see("Connected");
  expect(host.state.lastKey).toBe("replacement");
  expect((await host.read()).openrouter.generation).toBe(2);
});

test("leaving a connection directly for its sibling refreshes the status of the page just closed", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="genius" />);
  await see("Client access token");
  const sidebar = document.querySelector("aside")!;
  await wait(() => expect(sidebar.textContent).toContain("GeniusNot connected"));
  await host.saveElsewhere("genius");
  const routerPage = [...sidebar.querySelectorAll("button")].find(el => el.textContent?.startsWith("OpenRouter"))!;
  routerPage.click();
  flush();
  await see("OpenRouter key");
  await wait(() => expect(sidebar.textContent).toContain("GeniusConnected"));
});
