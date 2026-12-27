import { createRequire } from "node:module";
import { TextEncoder as NodeTextEncoder } from "node:util";
import { createSignal, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { cleanup, mountFixture } from "./trivia-screen-actions.ts";
import { key, item } from "./trivia-song-actions.tsx";
import { UnconfirmedSong, isolatedLink, type PendingCheck } from "./trivia-unconfirmed.tsx";

const target = { post: "post", revision: "a".repeat(64), request: "b".repeat(32), viewer: "controller" };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const check = () => Array.from(dialog()!.querySelectorAll("button")).find(btn => btn.textContent?.includes("Check again"))!;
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
    await vi.waitFor(() => expect(check()).toBeTruthy());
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
  test("Check again and close after a lost reply " + lost, async () => {
    // jsdom encodes into its window's Uint8Array. The Node UnixFS importer
    // validates chunks against Node's constructor when preparing the song.
    vi.stubGlobal("TextEncoder", NodeTextEncoder);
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
    expect(dialog()!.textContent).toContain(pending.kind === "request" ? "Request not confirmed" : "Result not confirmed");
    check().click();
    flush();
    if (lost === "after completion") {
      await vi.waitFor(() => expect(page.node.textContent).toContain("2 questions added"));
      expect(dialog()).toBeNull();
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
  expect(page.node.textContent).toContain("Request not confirmed");
  expect(dialog()).toBeNull();
  await page.open();
  while (replies.length > 1) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Request not confirmed");
  }
  check().click();
  await vi.waitFor(() => expect(page.node.textContent).toContain("No new annotations"));
  expect(dialog()).toBeNull();
});

for (const cause of ["close", "viewer", "revision", "revoked"] as const) {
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
    else page.change({ ...first, [cause]: cause === "viewer" ? "next" : "2".repeat(64) });
    await vi.waitFor(() => expect(dialog()).toBeNull());
    answer({ status: 200, request: target.request, revision: target.revision, state: "done", added: 2 });
    await Promise.resolve();
    flush();
    expect(page.node.textContent).not.toContain("questions added");
    if (cause !== "revoked") await page.open();
    else {
      key(page.options());
      await vi.waitFor(() => expect(item("Public record")).toBeTruthy());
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
    expect(dialog()!.textContent).toContain("Result not confirmed");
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
  for (const title of ["Request not confirmed", "Result not confirmed"]) {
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
  expect(page.node.textContent).toContain("Result not confirmed");
  await page.open();
  expect(dialog()!.textContent).toContain("This may have used OpenRouter credit.");
  expect(read).not.toHaveBeenCalled();
});

test("a terminal uncertain answer survives contradictions, a held edit and an absent receipt", async () => {
  const exact = { status: 200, request: target.request, revision: target.revision };
  const replies = [
    { ...exact, state: "uncertain" }, { ...exact, state: "done", added: 2 }, { ...exact, state: "running" },
    { ...exact, state: "failed" }, { status: 403 }, { status: 200, revision: "e".repeat(64), state: "held" },
    { status: 200, revision: "e".repeat(64), state: "none" }, { status: 403 },
  ];
  const read = vi.fn<PendingCheck["read"]>(async () => replies.shift());
  const page = show({ ...target, read, kind: "request" });
  await page.open();
  for (let i = 0; i < 6; i++) {
    check().click();
    flush();
    await vi.waitFor(() => expect(check().disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Result not confirmed");
  }
  expect(read.mock.calls.slice(5)).toEqual([["post"], ["post"]]);
  check().click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  key(page.options());
  await vi.waitFor(() => expect(item("Public record")).toBeTruthy());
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
