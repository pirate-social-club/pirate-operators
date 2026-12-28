// The owner's client, the song menu and its windows over simulated HTTP.
// Nothing here may send a request twice, whatever happens to an answer.
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createOwnerTrivia } from "../src/live/trivia-owner.ts";
import { mountFixture } from "./trivia-screen-actions.ts";
import { triviaStandIn, TriviaSong } from "./trivia-unconfirmed.tsx";

const url = "https://genius.com/Harbor-lights-lyrics";
const first = "0x" + "2".repeat(64), second = "0x" + "3".repeat(64);
const labels = ["Add trivia", "Refresh trivia", "Check trivia", "Generating trivia…"];
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string) => [...dialog()!.querySelectorAll("button")].find(node =>
  (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label)!;
function key(node: Element, name = "Enter") {
  (node as HTMLElement).focus();
  const init = { key: name, bubbles: true, cancelable: true };
  node.dispatchEvent(new KeyboardEvent("keydown", init));
  (node.isConnected ? node : document).dispatchEvent(new KeyboardEvent("keyup", init));
}
const items = () => [...document.querySelectorAll('[role="menuitem"]')];
const item = (label: string) => items().find(node => node.textContent?.trim() === label);

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value() {} });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  history.replaceState(null, "", "/");
});

type Loss = "before" | "after" | "hold" | undefined;
async function show(start: Parameters<typeof triviaStandIn>[0] = {}, access: { status?: number; ready?: boolean } = {}) {
  const server = triviaStandIn(start);
  const net = { lose: undefined as Loss, lostReads: 0, status: access.status ?? 200, ready: access.ready ?? true,
    release: undefined as (() => void) | undefined, calls: [] as string[] };
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init = {}) => {
    const address = new URL(String(input), "https://community.invalid"), post = init.method === "POST";
    net.calls.push(address.pathname + address.search);
    expect(init).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    if (post) expect(new Headers(init.headers).get("x-csrf-token")).toBe("owner");
    if (net.status !== 200) return Response.json({ error: "not_found" }, { status: net.status });
    if (address.pathname === "/api/trivia") return Response.json({ ready: net.ready });
    const lose = net.lose;
    if (post || lose === "hold") net.lose = undefined;
    if (post && lose === "before") throw TypeError("Offline");
    if (!post && net.lostReads-- > 0) throw TypeError("Offline");
    const body = post ? JSON.parse(String(init.body)) : undefined;
    if (post) {
      expect(body).toMatchObject({ op: "generate", request: expect.stringMatching(/^[0-9a-f]{32}$/) });
      delete body.op;
    }
    const postId = address.pathname.split("/").at(-1)!;
    const answer = post ? await server.port.generate(postId, body)
      : await server.port.read(postId, address.searchParams.get("request") ?? undefined);
    if (post && lose === "after") throw TypeError("Offline");
    if (lose === "hold") await new Promise<void>(resolve => { net.release = resolve; });
    const { status, ...value } = answer;
    return Response.json(value, { status });
  }));
  const [csrf, setCsrf] = createSignal<string | undefined>("owner");
  const [postId, setPostId] = createSignal(first);
  const { node } = mountFixture(() => {
    const trivia = createOwnerTrivia({ owner: csrf, page: () => "song" });
    let target: { port: NonNullable<ReturnType<typeof trivia.song>>; postId: string } | undefined;
    // As on the song page: the same owner and song keep the same target.
    const current = () => {
      const port = trivia.song(), id = postId();
      if (!port) return target = undefined;
      return target?.port === port && target.postId === id ? target : target = { port, postId: id };
    };
    return <TriviaSong target={current()} />;
  });
  const menu = async () => {
    if (!items().length) key(node.querySelector('[aria-label="Post options"]')!);
    await vi.waitFor(() => expect(item("Edit song")).toBeTruthy());
    return items().map(entry => entry.textContent!.trim()).filter(label => labels.includes(label));
  };
  const close = async () => {
    key(document.activeElement ?? document.body, "Escape");
    await vi.waitFor(() => expect(items()).toEqual([]));
  };
  /** Waits until the menu offers exactly this. */
  const offers = async (...expected: string[]) => {
    await vi.waitFor(async () => {
      const found = await menu();
      if (String(found) !== String(expected)) await close();
      expect(found).toEqual(expected);
    }, { timeout: 5000 });
  };
  const choose = async (label: string) => { await offers(label); key(item(label)!); flush(); };
  const says = (text: string) => vi.waitFor(() => expect(node.querySelector('[role="status"]')?.textContent).toBe(text), { timeout: 5000 });
  const sends = () => (fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => init?.method === "POST").length;
  return { node, net, server, setCsrf, setPostId, menu, close, offers, choose, says, sends };
}

test("Add trivia needs one song's URL, sends it once and reports the questions when the work ends", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const page = await show();
  await page.choose("Add trivia");
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  expect(button("Cancel")).toBeUndefined();
  const field = dialog()!.querySelector("input")!;
  const type = (value: string) => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  type("https://genius.com/artists/fixture");
  field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  flush();
  expect(dialog()!.textContent).toContain("Use the URL of one song on Genius.com.");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(button("Generate").disabled).toBe(true);
  type(url);
  const generate = button("Generate");
  generate.click();
  generate.click();
  flush();
  await page.says("Generating trivia");
  expect(dialog()).toBeNull();
  await page.offers("Generating trivia…");
  await page.close();
  page.server.finish("done", 2);
  await vi.advanceTimersByTimeAsync(5000);
  await page.says("2 questions added");
  await page.offers("Refresh trivia");
  expect(page.server.song).toMatchObject({ url, paid: [expect.any(String)] });
  expect(page.sends()).toBe(1);
});

test.each([
  ["done", 0, "No new annotations"], ["done", 1, "1 question added"],
  ["failed", undefined, "Couldn’t generate trivia. Try again."],
] as const)("work that ends as %s (%s) says so, and a closed message stays closed until then", async (state, added, text) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const page = await show({ linked: true });
  await page.choose("Refresh trivia");
  await page.says("Generating trivia");
  page.node.querySelector<HTMLElement>('[aria-label="Dismiss trivia message"]')!.click();
  flush();
  await vi.advanceTimersByTimeAsync(5000);
  expect(page.node.querySelector('[role="status"]')).toBeNull();
  page.server.finish(state, added);
  await vi.advanceTimersByTimeAsync(5000);
  await page.says(text);
});

test("an earlier result is not announced again when the song is opened later", async () => {
  const page = await show({ linked: true, state: "done", added: 3 });
  await page.offers("Refresh trivia");
  expect(page.node.querySelector('[role="status"]')).toBeNull();
  expect(dialog()).toBeNull();
});

for (const [name, lose] of [["before delivery", "before"], ["after dispatch", "after"], ["after completion", "after"]] as const) {
  test("a reply lost " + name + " is settled by reading alone", async () => {
    const page = await show({ linked: true });
    await page.offers("Refresh trivia");
    page.net.lose = lose;
    await page.choose("Refresh trivia");
    await page.says("Trivia may not have started");
    if (name === "after dispatch") page.server.finish("lost");
    if (name === "after completion") page.server.finish("done", 2);
    // While that is open, the menu offers nothing that could pay again.
    await page.choose("Check trivia");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("No confirmation yet. Checking won’t send it again."));
    page.net.lostReads = 1;
    button("Check status").click();
    flush();
    await vi.waitFor(() => expect(button("Check status").disabled).toBe(false));
    expect(dialog()!.textContent).toContain("Trivia may not have started");
    button("Check status").click();
    flush();
    if (name === "after dispatch") {
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("No new questions added"));
      expect(dialog()!.textContent).toContain("No answer from OpenRouter was saved. Credit may have been used.");
      const link = dialog()!.querySelector("a")!;
      expect(link.textContent?.trim()).toBe("See usage on OpenRouter");
      expect(link.href).toBe("https://openrouter.ai/activity");
      expect([...link.relList]).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
      key(dialog()!, "Escape");
      await vi.waitFor(() => expect(dialog()).toBeNull());
    } else {
      await page.says(name === "before delivery" ? "Couldn’t start. Try again." : "2 questions added");
      expect(dialog()).toBeNull();
    }
    await page.offers("Refresh trivia");
    expect(page.sends()).toBe(1);
    expect(page.server.song.paid).toHaveLength(name === "before delivery" ? 0 : 1);
    const request = JSON.parse(String((fetch as ReturnType<typeof vi.fn>).mock.calls.find(([, init]) => init?.method === "POST")![1].body)).request;
    expect(page.net.calls.filter(call => call.includes("?request=" + request))).toHaveLength(2);
  });
}

test.each(["uncertain", "held"] as const)("%s work can only be checked, and stays so until the server knows more", async state => {
  const page = await show({ linked: true, state });
  await page.choose("Check trivia");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("The result wasn’t confirmed. Credit may have been used."));
  button("Check status").click();
  flush();
  await vi.waitFor(() => expect(button("Check status").disabled).toBe(false));
  expect(dialog()!.textContent).toContain("Trivia may not have finished");
  page.server.finish("done", 2);
  button("Check status").click();
  await page.says("2 questions added");
  expect(dialog()).toBeNull();
  expect(page.sends()).toBe(0);
});

test.each(["close", "song", "owner"])("an answer that comes after a change of %s is ignored", async change => {
  const page = await show({ linked: true, state: "uncertain" });
  await page.choose("Check trivia");
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  page.server.finish("done", 2);
  page.net.lose = "hold";
  button("Check status").click();
  button("Check status").click();
  flush();
  await vi.waitFor(() => expect(page.net.release).toBeTruthy());
  expect(dialog()!.querySelector("svg.animate-spin")).toBeTruthy();
  page.server.finish("uncertain");
  if (change === "close") key(dialog()!, "Escape");
  else if (change === "song") page.setPostId(second);
  else page.setCsrf(undefined);
  flush();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  page.net.release!();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(page.node.textContent).not.toContain("questions added");
  await page.offers(...(change === "owner" ? [] : ["Check trivia"]));
  expect(page.sends()).toBe(0);
});

test.each([
  [{ status: 409, error: "trivia_daily_limit" }, "Daily limit reached"],
  [{ status: 409, error: "trivia_song_changed" }, "Couldn’t start. Try again."],
])("a refusal (%o) starts nothing and leaves the action in place", async (refuse, text) => {
  const page = await show({ linked: true });
  page.server.song.refuse = refuse;
  await page.choose("Refresh trivia");
  await page.says(text);
  await page.offers("Refresh trivia");
  expect(page.server.song.paid).toEqual([]);
});

test("losing the owner's access takes the action and its window away", async () => {
  const page = await show({ linked: true, state: "uncertain" });
  await page.choose("Check trivia");
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  page.net.status = 403;
  button("Check status").click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  await page.offers();
});

test.each([[404, true], [403, true], [200, false]])("nothing shows and no song is read when the service answers %s, ready %s", async (status, ready) => {
  const page = await show({ linked: true }, { status, ready });
  await vi.waitFor(() => expect(page.net.calls).toEqual(["/api/trivia"]));
  await page.offers();
  page.setPostId(second);
  flush();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(page.net.calls).toEqual(["/api/trivia"]);
});

test("the action, its window and its message follow Arabic", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const page = await show({ state: "uncertain", linked: true });
  await page.menu();
  await vi.waitFor(async () => {
    const found = items().at(-2)!;
    if (!/[\u0600-\u06ff]/.test(found.textContent!)) { await page.close(); await page.menu(); }
    expect(items().at(-2)!.textContent).toMatch(/[\u0600-\u06ff]/);
  }, { timeout: 5000 });
  key(items().at(-2)!);
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  expect(dialog()!.getAttribute("dir")).toBe("rtl");
  expect(dialog()!.textContent).not.toMatch(/Trivia|Check/);
});
