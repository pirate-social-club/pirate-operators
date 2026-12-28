import { createRequire } from "node:module";
import { createSignal, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { ProviderSetup } from "./trivia-setup.mjs";
import { Management } from "../src/shell/management/provider-management-fixture.tsx";
import type { OwnerProviders } from "../src/shell/management/provider-access.ts";

import { cleanup, setup, mount, content, dialog, wait, see, button, click, row, enter, connected, limitIs, genius, router, choose } from "./trivia-screen-actions.ts";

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
      await connected();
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
  await connected();
  await see("••••••••-key");
  await limitIs("1.23");
  await see("Studio low");
  expect(content().textContent).not.toContain("Genius");
  leave();
  mount(() => <Management providers={host.ports} start="genius" />);
  await connected();
  await see("••••••••oken");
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
  await connected();
  const before = await host.read();
  await click("Replace");
  expect(button("Skip")).toBeUndefined();
  await wait(() => expect(button("Check")?.disabled).toBe(true));
  await router("fixture-new-key-9c1e");
  await see("••••••••9c1e");
  expect(content().querySelector('[aria-label="Checked key, ends in 9c1e"]')).not.toBeNull();
  expect(button("Replace")).toBeUndefined();
  expect((await host.read()).openrouter).toEqual(before.openrouter);
  await click("Keep the saved key");
  await connected();
  await see("••••••••-key");
  expect(await host.read()).toEqual(before);
  await click("Replace");
  await router("fixture-new-key");
  await click("Refresh");
  await see("Enter the key again");
  await router("fixture-new-key-9c1e");
  await choose();
  await click("Save");
  await connected();
  expect((await host.read()).openrouter.generation).toBe(2);
  await see("••••••••9c1e");
  expect(host.state.lastKey).toBe("replacement");
  const trigger = button("Disconnect")!;
  trigger.focus();
  await click("Disconnect");
  await wait(() => expect(dialog()?.textContent).toContain("Disconnect OpenRouter?"));
  expect(content().textContent).toContain("Credit at last save");
  await wait(() => expect(document.activeElement).toBe(button("Cancel")));
  await click("Cancel");
  await connected();
  await wait(() => expect(document.activeElement).toBe(trigger));
  expect(document.body.textContent).not.toContain("Disconnect OpenRouter?");
  await click("Disconnect");
  await wait(() => expect(dialog()).toBeTruthy());
  await click("Disconnect");
  await wait(() => expect(content().querySelector("input[type=password]")).toBeTruthy());
  await see("OpenRouter key");
  const after = await host.read();
  expect(after.genius).toEqual(before.genius);
  expect(after.openrouter.saved).toBeNull();
  exit();
  mount(() => <Management providers={host.ports} start="genius" />);
  await click("Replace");
  await enter("fixture-unused");
  await click("Keep the saved key");
  await connected();
  await see("••••••••oken");
  await click("Replace");
  await enter("invalid");
  await click("Save");
  await see("Genius didn’t accept this token.");
  expect(content().querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  expect((await host.read()).genius).toEqual(before.genius);
  host.state.loseReply = true;
  await genius("fixture-new-token-x7Qd");
  await see("••••••••x7Qd");
  expect((await host.read()).genius.generation).toBe(2);
  await click("Disconnect");
  host.state.loseReply = true;
  await wait(() => expect(dialog()).toBeTruthy());
  await click("Disconnect");
  await wait(() => expect(content().querySelector("input[type=password]")).toBeTruthy());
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
    expect(button("Skip")).toBeUndefined();
    await click("Clear checked key");
    await see("OpenRouter key");
  }
  host.state.allowance = 100;
  host.state.models = false;
  await router();
  await see("No compatible models");
  expect(button("Save")?.disabled).toBe(true);
  await click("Clear checked key");
  host.state.models = true;
  await router();
  await choose();
  await see("About $0.22 per question");
  host.state.question = 23;
  await click("Save");
  await see("Review");
  await see("About $0.23 per question");
  await see("••••••••-key");
  await see("Checked. Not saved.");
  expect((await host.read()).openrouter.saved).toBeNull();
  await click("Save");
  await connected();
  await see("••••••••-key");
  const saved = (await host.read()).openrouter;
  host.state.models = false;
  await click("Refresh");
  await see("No compatible models");
  expect(button("Save")?.disabled).toBe(true);
  expect((await host.read()).openrouter).toEqual(saved);
  host.state.models = true;
  host.state.balance = 25;
  await click("Refresh");
  await see("$0.25");
  await enter("2.00", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(200);
  host.state.balance = null;
  host.state.allowance = null;
  await click("Refresh");
  await see("Daily limit (USD)");
  await enter("1.65", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  await limitIs("1.65");
  await click("Replace");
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
  expect(content().textContent).not.toContain("-key");
  expect((await host.read()).openrouter.saved).toBeNull();
  await router();
  await choose();
  await host.saveElsewhere();
  const current = await host.read();
  await click("Save");
  await see("Settings changed");
  expect(await host.read()).toEqual(current);
  await click("Refresh");
  await see("Daily limit (USD)");
  await enter("1.50", "input[inputmode=decimal]");
  host.state.loseReply = true;
  await click("Save");
  await connected();
  await limitIs("1.50");
  expect((await host.read()).openrouter.generation).toBe(2);
});

test("absent and revoked owner capabilities expose no controls or follow-up save", async () => {
  const host = await setup();
  const [ports, setPorts] = createSignal<OwnerProviders>();
  mount(() => <Management providers={ports()} />);
  expect(content().textContent).not.toContain("Genius");
  setPorts(host.ports);
  flush();
  await row("Genius");
  await enter("fixture-token");
  host.state.pause = true;
  await click("Save");
  await wait(() => expect(host.calls).toEqual(["token"]));
  setPorts({ openrouter: host.ports.openrouter! });
  flush();
  await see("OpenRouter");
  expect(content().textContent).not.toContain("Genius");
  host.resume();
  await host.drain();
  setPorts(host.ports);
  flush();
  await see("Genius");
  await see("OpenRouter");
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
  await click("Refresh");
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
  await see("Couldn’t reach Genius. Paste the token again.");
  await wait(() => expect(document.activeElement).toBe(content().querySelector("input")));
  expect(content().querySelector("input")?.getAttribute("aria-invalid")).not.toBe("true");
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
  await enter("1.75", "input[inputmode=decimal]");
  host.state.offline = true;
  await click("Refresh");
  await see("Couldn’t refresh");
  await see("Credit at last save");
  expect(button("Save")?.disabled).toBe(true);
  host.state.offline = false;
  await click("Refresh");
  await click("Save");
  await connected();
  await limitIs("1.75");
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
  await click("Refresh");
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
  await click("Replace");
  await router("fixture-new-key");
  await choose();
  const other = await host.ports.openrouter!.open();
  await other.act({ op: "check", generation: 1, secret: "fixture-key" });
  await other.act({ op: "skip", generation: 1 });
  await other.dispose();
  await click("Save");
  await connected();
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


test("closing the list before the deferred label read prevents a call on the retired port", async () => {
  const host = await setup();
  const read = vi.fn(host.ports.genius!.read);
  const providers = { genius: { ...host.ports.genius!, read } };
  const list = () => mount(() => <ProviderSetup providers={providers} onBack={vi.fn()} />);
  const close = list();
  flush();
  close();
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  list();
  await see("Not connected");
  expect(read).toHaveBeenCalledTimes(1);
});

test("revoking only the open setup port restores the other row and its saved status", async () => {
  const host = await setup();
  await host.saveElsewhere("openrouter");
  const [ports, replace] = createSignal<OwnerProviders>(host.ports);
  mount(() => <ProviderSetup providers={ports()} onBack={vi.fn()} />);
  await row("Genius");
  await see("Client access token");
  replace({ openrouter: host.ports.openrouter! });
  flush();
  await see("Connected");
  expect(content().textContent).not.toContain("Genius");
  replace(host.ports);
  flush();
  await see("Settings");
  expect(content().querySelector("input[type=password]")).toBeNull();
});

test("inline preferences review a higher price before saving and preserve the confirmed suffix", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await router();
  await choose();
  await click("Save");
  await connected();
  const before = await host.read();
  const label = content().textContent!;
  expect(label.indexOf("••••••••-key")).toBeGreaterThan(-1);
  expect(label.indexOf("Left on this key")).toBeGreaterThan(label.indexOf("••••••••-key"));
  expect(label.indexOf("Model")).toBeGreaterThan(label.indexOf("Account balance"));
  expect(label.indexOf("Daily limit")).toBeGreaterThan(label.indexOf("Model"));
  await enter("1.50", "input[inputmode=decimal]");
  await enter("1", "input[inputmode=decimal]");
  expect(button("Save")?.disabled).toBe(true);
  await enter("1.50", "input[inputmode=decimal]");
  host.state.question = 32;
  const save = button("Save")!;
  const calls = host.calls.length;
  save.focus();
  host.state.pause = true;
  try {
    await click("Save");
    await wait(() => expect(host.calls.length).toBeGreaterThan(calls));
    expect(save.disabled).toBe(true);
    // A browser may move focus to the body while the control is disabled.
    save.blur();
  } finally { host.state.pause = false; host.resume(); }
  await see("Review");
  await wait(() => expect(document.activeElement).toBe(save));
  await see("About $0.32 per question");
  expect(await host.read()).toEqual(before);
  await click("Save");
  await connected();
  await limitIs("1.50");
  await see("••••••••-key");
  expect((await host.read()).openrouter.generation).toBe(2);
});

test("without a safe ending the saved field shows only the mask and still permits replacement", async () => {
  const host = await setup();
  await host.saveElsewhere("genius");
  for (const ending of [undefined, "fixture-unsafe", "bad!"]) {
    const port = host.ports.genius!;
    const genius = { ...port, async open() {
      const session = await port.open();
      return { ...session, read: async () => ({ ...await session.read(), ending }) };
    } };
    const close = mount(() => <Management providers={{ genius }} start="genius" />);
    await connected();
    await see("••••••••");
    expect(content().textContent).not.toContain("bad!");
    await click("Replace");
    await wait(() => expect(content().querySelector<HTMLInputElement>("input[type=password]")?.value).toBe(""));
    close();
  }
});

test("a maximum increase and a later expired edit cannot silently consume confirmation", async () => {
  const host = await setup();
  await host.saveElsewhere();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await connected();
  const before = await host.read();
  host.state.price = 90;
  await enter("1.70", "input[inputmode=decimal]");
  await click("Save");
  await see("Review");
  await see("$0.90");
  expect(await host.read()).toEqual(before);
  host.state.now += 16 * 60_000;
  await click("Save");
  await see("expired");
  expect(button("Save")?.disabled).toBe(true);
  await limitIs("1.70");
  expect(await host.read()).toEqual(before);
  await click("Refresh");
  await click("Save");
  await connected();
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(170);
});

test("checking a replacement locks the saved controls and X restores the original receipt", async () => {
  const host = await setup();
  await host.saveElsewhere();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  const before = await host.read();
  await click("Replace");
  await see("Credit at last save");
  expect(content().textContent).not.toContain("Saved key settings");
  expect(button("Model, Studio low")?.disabled).toBe(true);
  expect(button("Refresh")?.disabled).toBe(true);
  expect(button("Disconnect")?.disabled).toBe(true);
  expect(content().querySelector<HTMLInputElement>("input[inputmode=decimal]")?.disabled).toBe(true);
  await enter("fixture-key");
  const calls = host.calls.length;
  host.state.pause = true;
  try {
    await click("Check");
    await wait(() => expect(host.calls.length).toBeGreaterThan(calls));
    expect(button("Keep the saved key")?.disabled).toBe(true);
  } finally { host.resume(); }
  await see("Not saved");
  expect(button("Disconnect")?.disabled).toBe(true);
  expect(button("Replace")).toBeUndefined();
  await click("Keep the saved key");
  await connected();
  await click("Replace");
  await wait(() => expect(content().querySelector<HTMLInputElement>("input[type=password]")?.value).toBe(""));
  expect(button("Check")?.disabled).toBe(true);
  await click("Keep the saved key");
  await connected();
  expect(await host.read()).toEqual(before);
});

test("a saved key rejection keeps its controls, a price drop saves, revocation retires the edit", async () => {
  const host = await setup();
  await host.saveElsewhere();
  const before = await host.read();
  const [ports, grant] = createSignal<OwnerProviders>(host.ports);
  mount(() => <Management providers={ports()} start="openrouter" />);
  host.state.rejectKey = true;
  await click("Refresh");
  await see("OpenRouter didn’t accept the saved key.");
  await see("Credit at last save");
  await connected();
  expect(await host.read()).toEqual(before);
  host.state.rejectKey = false;
  await click("Refresh");
  await enter("1.40", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  host.state.price = 60;
  await enter("1.60", "input[inputmode=decimal]");
  await click("Save");
  await connected();
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(160);
  await enter("1.70", "input[inputmode=decimal]");
  grant({ genius: host.ports.genius! });
  flush();
  await see("Genius");
  expect(content().textContent).not.toMatch(/credit|balance|daily limit/i);
  expect(button("Save")).toBeUndefined();
  expect((await host.read()).openrouter.saved?.dailyCents).toBe(160);
});

test("unavailable or invalid pricing during an inline edit requires an explicit new selection", async () => {
  const host = await setup();
  await host.saveElsewhere();
  const before = await host.read();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await enter("2", "input[inputmode=decimal]");
  host.state.price = -1;
  await click("Save");
  await see("Review");
  expect(content().textContent).not.toContain("Up to");
  expect(button("Save")?.disabled).toBe(true);
  host.state.models = false;
  host.state.alternative = true;
  await click("Refresh");
  await see("Model unavailable");
  expect(button("Save")?.disabled).toBe(true);
  expect(await host.read()).toEqual(before);
  await click("Model, Choose a model");
  await row("Studio alternate");
  await click("Refresh");
  await wait(() => expect(button("Model, Studio alternate")?.disabled).toBe(false));
  await limitIs("2");
  await click("Save");
  await connected();
  expect((await host.read()).openrouter.saved?.model).toBe("studio-other");
});

test("only setup can skip and cancelling the disconnect question preserves the saved key", async () => {
  const host = await setup();
  mount(() => <ProviderSetup providers={host.ports} onBack={vi.fn()} />);
  await row("Genius");
  await genius();
  expect(button("Save")).toBeUndefined();
  await click("Disconnect");
  await wait(() => expect(dialog()?.textContent).toContain("Disconnect Genius?"));
  expect(content().textContent).toContain("Client access token");
  await click("Cancel");
  await connected();
  expect((await host.read()).genius.generation).toBe(1);
});

test("a checked first key has one way to clear it, and a refused or offline key has no hint", async () => {
  const host = await setup();
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await enter("invalid-secret-8ddd");
  expect(button("Skip")).toBeUndefined();
  await click("Check");
  await see("OpenRouter didn’t accept this key.");
  expect(content().textContent).not.toContain("8ddd");
  expect(content().querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  host.state.offline = true;
  await enter("fixture-new-key-9c1e");
  await click("Check");
  await see("Couldn’t reach OpenRouter. Paste the key again.");
  const input = content().querySelector("input")!;
  expect(input.getAttribute("aria-describedby")).toBe(content().querySelector('[role="alert"]')?.id);
  expect(input.getAttribute("aria-invalid")).not.toBe("true");
  expect(content().textContent).not.toContain("9c1e");
  host.state.offline = false;
  await router("fixture-new-key-9c1e");
  await see("••••••••9c1e");
  expect(button("Replace")).toBeUndefined();
  expect(button("Skip")).toBeUndefined();
  await click("Clear checked key");
  await wait(() => expect(content().querySelector<HTMLInputElement>("input[type=password]")?.value).toBe(""));
  expect(content().textContent).not.toContain("9c1e");
  expect((await host.read()).openrouter.saved).toBeNull();
});


test("Escape cannot cancel a disconnect that has been sent", async () => {
  const host = await setup();
  await host.saveElsewhere("genius");
  const port = host.ports.genius!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const delayed = { ...port, async open() {
    const session = await port.open();
    return { ...session, async act(body: Parameters<typeof session.act>[0]) {
      if (body.op === "disconnect") await held;
      return session.act(body);
    } };
  } };
  mount(() => <ProviderSetup providers={{ genius: delayed }} onBack={vi.fn()} />);
  await row("Genius");
  await connected();
  await click("Disconnect");
  await wait(() => expect(dialog()?.textContent).toContain("Disconnect Genius?"));
  await click("Disconnect");
  try {
    dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await wait(() => expect(dialog()?.textContent).toContain("Disconnect Genius?"));
    expect(button("Disconnect")?.disabled).toBe(true);
    expect(button("Cancel")?.disabled).toBe(true);
    expect(button("Replace")).toBeUndefined();
  } finally { release(); }
  await wait(() => expect(content().querySelector("input[type=password]")).toBeTruthy());
  await see("Client access token");
  expect((await host.read()).genius.saved).toBeNull();
});

test("leaving a disconnect question clears the heading and cancels no other service", async () => {
  const host = await setup();
  await host.saveElsewhere("genius");
  mount(() => <Management providers={host.ports} start="genius" />);
  await connected();
  await click("Disconnect");
  await wait(() => expect(document.body.textContent).toContain("Disconnect Genius?"));
  const buttons = document.querySelectorAll("aside button");
  const select = (name: string) => {
    [...buttons].find(el => el.textContent?.startsWith(name))!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();
  };
  select("Genius");
  await connected();
  expect(document.body.textContent).not.toContain("Disconnect Genius?");
  await click("Disconnect");
  await wait(() => expect(document.body.textContent).toContain("Disconnect Genius?"));
  select("OpenRouter");
  flush();
  await see("OpenRouter key");
  expect(document.body.textContent).not.toContain("Disconnect Genius?");
  expect((await host.read()).genius.saved).toBe(true);
});

test("the page saves through the private dispatcher, and a transfer leaves neither controls nor credit on it", async () => {
  // As in trivia-unconfirmed.test.tsx, UnixFS must recognize Node's bytes.
  vi.stubGlobal("Uint8Array", new TextEncoder().encode().constructor);
  const { privateFixture } = createRequire(import.meta.url)("../../../test/fixtures/trivia-private-host.ts") as {
    privateFixture(t: { after(fn: () => Promise<void>): void }, connected: boolean): Promise<{
      ports: Required<OwnerProviders>; state: { owner: string; controllerRevision: bigint };
    }>;
  };
  const host = await privateFixture({ after(fn) { cleanup.push(fn); } }, false);
  mount(() => <Management providers={host.ports} start="openrouter" />);
  await enter("simulated-input");
  await click("Check");
  await see("Not saved");
  expect((await host.ports.openrouter.read()).saved).toBeNull();
  await click("Model, Choose a model");
  await row("Simulated");
  await click("Save");
  await connected();
  expect((await host.ports.openrouter.read()).saved).toMatchObject({ model: "simulator", dailyCents: 100 });
  expect((await host.ports.genius.read()).saved).toBeNull();
  await see("$5.00");
  host.state.owner = "successor";
  host.state.controllerRevision++;
  await click("Replace");
  await see("Unavailable");
  expect(button("Save")).toBeUndefined();
  expect(content().querySelector("input")).toBeNull();
  expect(content().textContent).not.toContain("$");
});
