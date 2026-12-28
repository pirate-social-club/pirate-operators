import { createRequire } from "node:module";
import { createSignal, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { cleanup, mountFixture } from "./trivia-screen-actions.ts";
import { UnconfirmedSong, isolatedLink, type PendingCheck } from "./trivia-unconfirmed.tsx";

function key(node: Element, key = "Enter") {
  (node as HTMLElement).focus();
  // Release Enter before Escape so the menu shortcut sees a single key.
  const init = { key, bubbles: true, cancelable: true };
  node.dispatchEvent(new KeyboardEvent("keydown", init));
  (node.isConnected ? node : document).dispatchEvent(new KeyboardEvent("keyup", init));
}
const item = (label: string) => [...document.querySelectorAll('[role="menuitem"]')]
  .find(node => node.textContent?.trim() === label);

const target = { post: "post", revision: "a".repeat(64), request: "b".repeat(32), viewer: "controller" };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const check = () => Array.from(dialog()!.querySelectorAll("button")).find(btn => btn.textContent?.includes("Check status"))!;
function expectUsage() {
  const panel = dialog()!;
  expect(panel.textContent).toContain("No new questions added");
  expect(panel.textContent).toContain("No answer from OpenRouter was saved. Credit may have been used.");
  const link = panel.querySelector("a")!;
  expect(link.textContent).toBe("See usage on OpenRouter");
  expect(link.href).toBe("https://openrouter.ai/activity");
  expect(link.target).toBe("_blank");
  expect(link.relList.contains("noreferrer")).toBe(true);
  expect(link.relList.contains("noopener")).toBe(true);
  expect([...panel.querySelectorAll("button")].map(el => el.getAttribute("aria-label"))).toEqual(["Close"]);
}
function show(pending: PendingCheck) {
  const [current, change] = createSignal<PendingCheck | undefined>(pending);
  const { node } = mountFixture(() => <UnconfirmedSong owner={current()} />);
  const options = () => node.querySelector('[aria-label="Post options"]')!;
  async function open() {
    if (!("scrollIntoView" in Element.prototype)) {
      Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value() {} });
      cleanup.push(() => { Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });
    }
    key(options());
    await vi.waitFor(() => expect(item("Check trivia")).toBeTruthy());
    expect(item("Add trivia") || item("Refresh trivia") || item("Generating trivia…")).toBeFalsy();
    key(item("Check trivia")!);
    await vi.waitFor(() => expect(dialog()).toBeTruthy());
  }
  return { node, open, change, options };
}

// This fixture is loaded by Node only. It uses the actual private dispatcher,
// SQLite and simulated writer. The page receives only its receipt reader.
interface Host {
  prepare(): Promise<{ request: string; revision: string; url: string }>;
  request(body?: object, post?: string): Promise<{ state: string; request?: string; revision?: string }>;
  reopen(): Promise<unknown>;
  ledger(): { jobs: number; cents: number };
  state: { calls: number; fail: boolean };
  f: { requests: string[] };
  host(): { wake(): Promise<unknown> };
}
for (const lost of ["before delivery", "after dispatch", "after completion"] as const) {
  test("Check status and close after a lost reply " + lost, async () => {
    // Vitest installs the window's Uint8Array but keeps Node's TextEncoder.
    // UnixFS must recognize the encoder's bytes as a chunk in this test.
    vi.stubGlobal("Uint8Array", new TextEncoder().encode().constructor);
    const { privateFixture } = createRequire(import.meta.url)("../../../test/fixtures/trivia-private-host.ts") as {
      privateFixture(t: { after(fn: () => Promise<void>): void }): Promise<Host>;
    };
    const server = await privateFixture({ after(fn) { cleanup.push(fn); } });
    const intent = await server.prepare();
    const { request, revision } = intent;
    if (lost !== "before delivery") {
      await server.request({ ...intent, op: "admit" });
      server.state.fail = lost === "after dispatch";
      await server.host().wake();
    }
    await server.reopen();
    const effects = () => ({ ...server.ledger(), calls: server.state.calls, sends: server.f.requests.length });
    const before = effects();
    expect(before.jobs).toBe(lost === "before delivery" ? 0 : 1);
    expect(before.cents).toBe(lost === "before delivery" ? 0 : 34);
    const read = vi.fn<PendingCheck["read"]>((post, command) => server.request(command, post));
    const pending: PendingCheck = { ...target, request, revision, read,
      kind: lost === "after dispatch" ? "result" : "request" };
    const page = show(pending);
    expect(dialog()).toBeNull();
    let editor: PendingCheck | undefined = pending;
    const link = isolatedLink(() => editor);
    expect(link.save(pending, "https://genius.com/songs/987")).toBe(true);
    expect(link.value()).toBe("https://genius.com/songs/987");
    editor = undefined;
    expect(link.value()).toBeUndefined();
    expect(link.save(pending, "https://genius.com/songs/111")).toBe(false);
    expect(read).not.toHaveBeenCalled();
    await page.open();
    expect(dialog()!.textContent).toContain(pending.kind === "request" ? "Trivia may not have started" : "Trivia may not have finished");
    expect(dialog()!.querySelector("a")).toBeNull();
    expect(dialog()!.textContent).toContain(pending.kind === "request"
      ? "No confirmation yet. Checking won’t send it again."
      : "The result wasn’t confirmed. Credit may have been used.");
    check().click();
    flush();
    if (lost === "after completion") {
      await vi.waitFor(() => expect(page.node.textContent).toContain("2 questions added"));
      expect(dialog()).toBeNull();
    } else if (lost === "after dispatch") {
      await vi.waitFor(expectUsage);
      key(dialog()!, "Escape");
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await page.open();
      expectUsage();
      expect(read).toHaveBeenCalledTimes(1);
      expect(await server.request({ op: "receipt", request, revision })).toMatchObject({ state: "uncertain", request, revision });
      expect((await server.request()).request).toBe(request);
    } else {
      await vi.waitFor(() => expect(check().disabled).toBe(false));
      key(dialog()!, "Escape");
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await page.open();
      check().click();
      flush();
      await vi.waitFor(() => expect(check().disabled).toBe(false));
      expect(dialog()!.textContent).not.toMatch(/Try again|Generate/);
      expect(read).toHaveBeenCalledTimes(2);
      expect((await server.request()).request).toBe(request);
    }
    for (const args of read.mock.calls) expect(args).toEqual(["post", { op: "receipt", request, revision }]);
    expect(effects()).toEqual(before);
  });
}

test("a read can settle only its own request and revision, never downgrade a possible dispatch or infer a failure", async () => {
  const done = { state: "done", request: target.request, revision: target.revision, added: 0 };
  const replies = [
    undefined, { ...done, revision: "c".repeat(64) }, { ...done, request: "d".repeat(32) },
    { ...done, added: -1 }, { ...done, added: undefined }, { ...done, added: "0" }, { ...done, added: 0.5 },
    { ...done, state: "unconfirmed" }, { ...done, state: "held" }, done,
  ];
  const read = vi.fn(async () => {
    const reply = replies.shift();
    if (!reply) throw Error("offline");
    return { status: 200, ...reply };
  });
  const page = show({ ...target, read, kind: "request", notify: true });
  expect(page.node.textContent).toContain("Trivia may not have started");
  expect(dialog()).toBeNull();
  await page.open();
  while (replies.length > 1) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Trivia may not have started");
  }
  check().click();
  await vi.waitFor(() => expect(page.node.textContent).toContain("No new annotations"));
  expect(dialog()).toBeNull();
});

for (const cause of ["close", "viewer", "post", "request", "revision", "revoked"] as const) {
  test("a late receipt is ignored after " + cause, async () => {
    let answer!: (reply: object) => void;
    const read = vi.fn(() => new Promise<object>(resolve => { answer = resolve; }));
    const first: PendingCheck = { ...target, read, kind: "result" };
    const page = show(first);
    await page.open();
    const button = check();
    button.click();
    button.click();
    flush();
    expect(dialog()!.querySelector("svg.animate-spin")).toBeTruthy();
    if (cause === "close") key(dialog()!, "Escape");
    else if (cause === "revoked") page.change(undefined);
    else {
      const changed = { viewer: "next", post: "next-post", revision: "2".repeat(64), request: "3".repeat(32) };
      page.change({ ...first, [cause]: changed[cause] });
    }
    await vi.waitFor(() => expect(dialog()).toBeNull());
    answer({ status: 200, request: target.request, revision: target.revision, state: "done", added: 2 });
    await Promise.resolve();
    flush();
    expect(page.node.textContent).not.toContain("questions added");
    if (cause !== "revoked") await page.open();
    else {
      key(page.options());
      await vi.waitFor(() => expect(item("Copy IPFS CID")).toBeTruthy());
      expect(item("Check trivia")).toBeFalsy();
    }
    expect(read).toHaveBeenCalledTimes(1);
  });
}

test("an edited song with no current receipt can only be inspected, never sent the stale request again", async () => {
  const current = { status: 200, revision: "e".repeat(64), state: "none" };
  const replies = [{ status: 403 }, current, { ...current, state: "running", request: "f".repeat(32) }];
  const read = vi.fn<PendingCheck["read"]>(async () => replies.shift());
  const page = show({ ...target, read, kind: "request" });
  await page.open();
  for (let i = 0; i < 2; i++) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Trivia may not have finished");
  }
  expect(read.mock.calls).toEqual([
    ["post", { op: "receipt", revision: target.revision, request: target.request }], ["post"], ["post"],
  ]);
  expect(document.body.textContent).not.toContain(target.request);
});

test("an unidentified hold requires proof before treating the request as unadmitted", async () => {
  const held = { status: 200, state: "held", revision: target.revision };
  const replies = [{ ...held, hold: "c".repeat(64) }, { ...held, hold: "unknown" }];
  const read = vi.fn<PendingCheck["read"]>(async () => replies.shift());
  const page = show({ ...target, request: undefined, read, kind: "request" });
  await page.open();
  for (const title of ["Trivia may not have started", "Trivia may not have finished"]) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain(title);
    expect(document.body.textContent).not.toContain("c".repeat(64));
  }
  expect(read.mock.calls).toEqual([["post"], ["post"]]);
});

test("a terminal dispatch always warns about possible credit use", async () => {
  const read = vi.fn(async () => null);
  const page = show({ ...target, read, kind: "request", uncertain: true, notify: true });
  expect(page.node.textContent).toContain("No new questions added");
  await page.open();
  expectUsage();
  expect(read).not.toHaveBeenCalled();
});

test("a terminal uncertain answer prevents further reads even on stale clicks and reopen", async () => {
  const exact = { status: 200, request: target.request, revision: target.revision };
  const read = vi.fn<PendingCheck["read"]>()
    .mockResolvedValueOnce({ ...exact, state: "uncertain" })
    .mockResolvedValue({ ...exact, state: "done", added: 2 });
  const page = show({ ...target, read, kind: "request" });
  await page.open();
  const previous = check();
  previous.click();
  await vi.waitFor(expectUsage);
  previous.click();
  key(dialog()!, "Escape");
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await page.open();
  expectUsage();
  expect(read).toHaveBeenCalledTimes(1);
  expect(page.node.textContent).not.toContain("2 questions added");
});

test("a held edit retires the receipt and a denied inspection removes the action", async () => {
  const changed = { status: 200, revision: "e".repeat(64) };
  const replies = [{ status: 403 }, { ...changed, state: "held" }, { ...changed, state: "none" }, { status: 403 }];
  const read = vi.fn<PendingCheck["read"]>(async () => replies.shift());
  const page = show({ ...target, read, kind: "result" });
  await page.open();
  for (let i = 0; i < 2; i++) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Trivia may not have finished");
  }
  expect(read.mock.calls.slice(1)).toEqual([["post"], ["post"]]);
  check().click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  key(page.options());
  await vi.waitFor(() => expect(item("Copy IPFS CID")).toBeTruthy());
  expect(item("Check trivia")).toBeFalsy();
});

for (const [state, text] of [["running", "Generating trivia"], ["failed", "Couldn’t generate trivia. Try again."]]) {
  test("a confirmed " + state + " answer closes the window", async () => {
    const read = vi.fn(async () => ({ status: 200, request: target.request, revision: target.revision, state }));
    const page = show({ ...target, read, kind: "result" });
    await page.open();
    check().click();
    await vi.waitFor(() => expect(page.node.textContent).toContain(text));
    expect(dialog()).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });
}
