// The real operator page and its real request code over a scripted server.
// Ways this page could fail, each covered below:
//  1. A community that did not opt in sees or requests anything new.
//  2. A lost open reply creates a second drawing, or a reload loses the first.
//  3. Two clicks in one tick send two requests.
//  4. A late reply from an older read replaces a newer state.
//  5. An old reading still offers Close after the seal deadline.
//  6. A sealed drawing offers a way to cancel or replace the seal.
//  7. A new drawing opens with less than 30 minutes of lead time, or a retry of
//     the same drawing is blocked because that lead has since run down.
//  8. The wrong account sees a drawing or an action.
//  9. An overview refresh changes the selected song on screen.
// 10. A low gas warning goes to the payout account, persists after a refill,
//     blocks recovery, or mistakes a failed estimate for an empty account.
// 11. The test drawing offers a manual conversion, which the service always
//     refuses there, or another mode loses it.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveRewardOperator } from "../src/live/reward-operator.tsx";

const minute = 60000,
  start = Date.UTC(2026, 11, 22, 12, 0, 0);
const overview = {
  offers: [], payments: [], ready: [], funding: [], unmatched: [],
  inventory: { received_atomic: "0", reserved_atomic: "0", paid_atomic: "0", cost_atomic: "0" },
  liabilities: { total: "0", unclaimed: "0", held: "0", accepted: "0" },
  payoutWallet: `0x${"44".repeat(20)}`, token: `0x${"33".repeat(20)}`,
  practiceOnly: true, decimals: 6, chainId: 6343, simulatedWinnings: false,
  rehearsal: null, observedBalanceAtomic: "0",
  songs: [{ songKey: "song_a", title: "First song" }, { songKey: "song_b", title: "Second song" }],
};
const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: start });
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Reply = { status?: number; body: unknown };
function server(state: Record<string, unknown>, extra: Record<string, unknown> = { managedDrawings: true }) {
  const s = {
    state, extra,
    reads: 0, delay: 0,
    paths: [] as string[],
    writes: [] as any[],
    audit: { complete: false, range: { through: "124" } } as { complete: boolean; range: { through: string } | null },
    read: null as null | (() => Reply | Promise<Reply>),
    older: (_after: string): Reply => { throw Error("Unexpected older songs"); },
    ready: (_after: string): Reply | Promise<Reply> => { throw Error("Unexpected ready claims"); },
    winners: (_after?: string): Reply => ({ body: { token: overview.token, decimals: 6, drawings: [], next: null } }),
    write: (_body: any): Reply | Promise<Reply> => ({ body: s.state }),
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    s.paths.push(path);
    let reply: Reply;
    if (path === "/api/operator/rewards") reply = { body: { ...overview, ...s.extra } };
    else if (path === "/api/operator/rewards/audit" && init.method === "POST") reply = { body: s.audit };
    else if (path === "/api/operator/rewards/funding" && init.method === "POST") {
      s.extra.inventory = { ...overview.inventory, received_atomic: "1000000" };
      reply = { body: {} };
    }
    else if (path.startsWith("/api/operator/rewards/songs?after=")) reply = s.older(path.split("=")[1]!);
    else if (path.startsWith("/api/operator/rewards/ready?after=")) reply = await s.ready(path.split("=")[1]!);
    else if (path === "/api/operator/rewards/payments" && init.method === "POST") {
      const payment = {
        paymentId: "prepared_1", accountId: "account_1", recipient: "wallet_1", sender: overview.payoutWallet,
        amountAtomic: "48250000", decimals: 6, state: "prepared", guardNonce: "7", attempts: [],
      };
      s.extra = { payments: [payment], ready: [credit(1, 51, "9750000")] };
      reply = { body: payment };
    }
    else if (path.startsWith("/api/operator/rewards/winners")) reply = s.winners(path.split("=")[1]);
    else if (path !== "/api/operator/rewards/drawings") throw Error(`Unexpected ${path}`);
    else if (init.method === "POST") {
      expect(new Headers(init.headers).get("x-csrf-token")).toBe("csrf_1");
      const body = JSON.parse(String(init.body));
      s.writes.push(body);
      reply = await s.write(body);
    } else {
      s.reads++;
      reply = s.read ? await s.read() : { body: s.state };
    }
    if (s.delay && (path === "/api/operator/rewards" || path.includes("/ready?")))
      await new Promise(resolve => setTimeout(resolve, s.delay));
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  });
  return s;
}
const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const settle = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
const local = (ms: number) =>
  new Date(ms - new Date(ms).getTimezoneOffset() * minute).toISOString().slice(0, 16);

async function page() {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <LiveRewardOperator csrf="csrf_1" onExit={() => {}} />, host);
  let mounted = true;
  const close = () => {
    if (!mounted) return;
    mounted = false;
    dispose();
    host.remove();
  };
  cleanups.push(close);
  await settle();
  const panel = () => host.querySelector<HTMLElement>("[data-reward-drawing]")!;
  const field = (label: string) =>
    [...panel().querySelectorAll("label")].find((l) => l.textContent?.trim().startsWith(label))!
      .querySelector<HTMLInputElement>("input, select")!;
  return {
    host, close, panel, field,
    text: () => panel().textContent ?? "",
    buttons: () => [...panel().querySelectorAll("button")].filter((b) => !b.disabled)
      .map((b) => b.textContent!.trim()),
    click(name: string) {
      const button = [...panel().querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
      expect(button, name).toBeTruthy();
      button!.click();
    },
    async type(label: string, value: string) {
      const input = field(label);
      input.value = value;
      input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      await settle();
    },
  };
}
const drawing = {
  offerId: "drawing_00000001", songKey: "song_b",
  opensAt: start - 60 * minute, cutoffAt: start + 10 * minute, sealBeforeMs: start + 40 * minute,
};

test("a community without managed drawings keeps the existing panel and requests nothing new", async () => {
  const s = server({}, {});
  const { host } = await page();
  expect(host.textContent).toContain("Attach purchased tickets");
  expect(host.querySelector("[data-reward-drawing]")).toBeNull();
  await settle(120000);
  expect(s.paths.filter((p) => p.endsWith("/drawings"))).toEqual([]);
});

const sender = `0x${"77".repeat(20)}`;
const idleWithGas = (remaining: number | null) => ({
  phase: "idle", next: "open", gas: { address: sender, remaining },
});

test("the operator sees a refill prompt only at 50 or fewer remaining drawings", async () => {
  const s = server(idleWithGas(740));
  const p = await page();
  expect(p.text()).not.toContain("740 drawings");
  expect(p.text()).not.toContain(sender);
  s.state = idleWithGas(50);
  await settle(15100);
  expect(p.text()).toContain("50 drawings");
  expect(p.text()).toContain("0.01 test ETH");
  expect(p.text()).toContain(sender);
  expect(p.text()).not.toContain(overview.payoutWallet);
  expect(p.buttons()).toEqual(["Open drawing"]);
  s.state = idleWithGas(1);
  await settle(15100);
  expect(p.text()).toContain("1 drawing.");
  s.state = idleWithGas(0);
  await settle(15100);
  expect(p.buttons()).toEqual([]);
  expect(p.text()).toContain("Add 0.01 test ETH");
  expect(p.text()).not.toContain("0 drawings");
  p.click("Open drawing");
  expect(s.writes).toEqual([]);
  s.state = idleWithGas(741);
  await settle(15100);
  expect(p.text()).not.toContain("741 drawings");
  expect(p.text()).not.toContain(sender);
  expect(p.buttons()).toEqual(["Open drawing"]);
});

test("an unavailable estimate never suggests a transfer and low gas leaves recovery available", async () => {
  const s = server(idleWithGas(null));
  const p = await page();
  expect(p.text()).not.toContain("Gas estimate");
  expect(p.text()).not.toContain("Add 0.01");
  s.state = { ...idleWithGas(0), phase: "blocked", next: "wait" };
  await settle(15100);
  expect(p.text()).toContain(sender);
  s.state = { ...s.state, next: "recover", offerId: drawing.offerId };
  await settle(15100);
  expect(p.buttons()).toHaveLength(1);
  expect(s.writes).toEqual([]);
});

test("invalid funding details never appear in a refill prompt", async () => {
  server({ ...idleWithGas(0), gas: { remaining: 0, address: "invalid" } });
  const p = await page();
  expect(p.text()).not.toContain("Add 0.01");
  expect(p.buttons()).toEqual(["Check again"]);
});

test("the operator opens, closes and settles with one step at a time", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  expect(p.host.textContent).not.toContain("Attach purchased tickets");
  expect(p.buttons()).toEqual(["Open drawing"]);
  const opensAt = start + 40 * minute, cutoffAt = start + 70 * minute, sealBeforeMs = start + 100 * minute;
  await p.type("Song", "song_b");
  await p.type("Entries open", local(opensAt));
  await p.type("Entries close", local(cutoffAt));
  s.write = (body) => {
    s.state = { phase: "opening", offerId: body.offerId, songKey: body.songKey, opensAt, cutoffAt,
      sealBeforeMs, next: "wait", retryAfterMs: 5000 };
    return { body: s.state };
  };
  p.click("Open drawing");
  await settle();
  expect(s.writes).toEqual([
    { action: "open", offerId: expect.stringMatching(/^[a-zA-Z0-9_-]{8,128}$/), songKey: "song_b", opensAt, cutoffAt },
  ]);
  const { offerId } = s.writes[0];
  expect(p.text()).toContain("Second song");
  expect(p.buttons()).toEqual([]);

  // The page follows the server at the pace it asks for.
  s.state = { ...s.state, phase: "open" };
  await settle(5100);
  expect(p.text()).toContain("Entries open at");
  await settle(71 * minute);
  expect(p.buttons()).toEqual([]); // The browser clock alone never offers Close.
  s.state = { ...s.state, next: "close" };
  await settle(5100);
  expect(p.buttons()).toEqual(["Close entries"]);

  s.write = (body) => {
    s.state = { ...s.state, phase: body.action === "close" ? "sealed" : "settled",
      next: body.action === "close" ? "wait" : "open" };
    return { body: s.state };
  };
  p.click("Close entries");
  await settle();
  expect(p.buttons()).toEqual([]);
  s.state = { ...s.state, next: "settle" };
  await settle(5100);
  expect(p.buttons()).toEqual(["Settle drawing"]);
  s.extra = { managedDrawings: true, offers: [{ offerId, songKey: "song_b", drawingId: "1", cutoffAt,
    opensAt, state: "no_prize", evidenceMode: "quicknet-6343" }] };
  p.click("Settle drawing");
  await settle();
  expect(p.text()).toContain("no prize");
  expect(p.buttons()).toEqual(["Open drawing"]);
  expect(s.writes.slice(1)).toEqual([{ action: "close", offerId }, { action: "settle", offerId }]);
  // Nothing about signing reaches the page.
  expect(p.text()).not.toMatch(/nonce|0x|hash|commitment/i);
});

test("a lost open reply is recovered from the server, also after a reload", async () => {
  const s = server({ phase: "idle", next: "open" });
  let p = await page();
  s.write = (body) => {
    const { action: _, ...terms } = body;
    s.state = { phase: "opening", ...terms, sealBeforeMs: terms.cutoffAt + 30 * minute, next: "open" };
    return lost();
  };
  p.click("Open drawing");
  await settle();
  expect(p.panel().querySelector("[role=alert]")).toBeNull();
  expect(p.buttons()).toEqual(["Continue opening"]);
  p.close();
  p = await page();
  expect(p.buttons()).toEqual(["Continue opening"]);

  // The lead has run down. The same drawing still continues with the same terms.
  await settle(45 * minute);
  s.write = () => ({ body: { ...s.state, next: "wait" } });
  p.click("Continue opening");
  await settle();
  expect(s.writes).toHaveLength(2);
  expect(s.writes[1]).toEqual(s.writes[0]);
});

test("an open that never arrived retries as the same drawing, and changed terms are a new one", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  await p.type("Entries open", local(start + 31 * minute));
  s.write = lost;
  p.click("Open drawing");
  await settle();
  expect(p.panel().querySelector("[role=alert]")!.textContent).toContain("Check your connection.");
  await settle(5 * minute);
  p.click("Open drawing");
  await settle();
  expect(s.writes).toHaveLength(2);
  expect(s.writes[1]).toEqual(s.writes[0]);
  await p.type("Entries open", local(start + 50 * minute));
  p.click("Open drawing");
  await settle();
  expect(s.writes[2].offerId).not.toBe(s.writes[0].offerId);
});

test("a request without any reply ends, and the page asks the server what happened", async () => {
  const s = server({ ...drawing, phase: "open", next: "close" });
  const p = await page();
  vi.stubGlobal("AbortSignal", Object.assign(Object.create(AbortSignal), {
    timeout: (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    },
  }));
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    if (init.method !== "POST") return answer(path, init);
    s.state = { ...drawing, phase: "sealing", next: "wait" };
    return new Promise((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  });
  p.click("Close entries");
  await settle();
  expect(p.buttons()).toEqual([]);
  await settle(61000);
  expect(p.text()).toContain("Sealing the entries");
});

test("two clicks in one tick send one request", async () => {
  const s = server({ ...drawing, phase: "open", next: "close" });
  const p = await page();
  let finish = (_: Reply) => {};
  s.write = () => new Promise<Reply>((resolve) => { finish = resolve; });
  p.click("Close entries");
  p.click("Close entries");
  await settle();
  expect(p.buttons()).toEqual([]);
  finish({ body: { ...drawing, phase: "sealed", next: "wait" } });
  await settle();
  expect(s.writes).toEqual([{ action: "close", offerId: drawing.offerId }]);
  expect(p.text()).toContain("Entries are closed. Waiting for the result.");
});

test("an older read cannot replace the state after an action", async () => {
  const s = server({ ...drawing, phase: "open", next: "close", retryAfterMs: 2000 });
  const p = await page();
  let finish = (_: Reply) => {};
  s.read = () => new Promise<Reply>((resolve) => { finish = resolve; });
  await settle(2100); // A poll is now waiting.
  s.write = () => ({ body: { ...drawing, phase: "sealed", next: "wait" } });
  p.click("Close entries");
  await settle();
  finish({ body: { ...drawing, phase: "open", next: "close" } });
  await settle();
  expect(p.buttons()).toEqual([]);
  expect(p.text()).toContain("Entries are closed. Waiting for the result.");
});

test("Close is withdrawn at the seal deadline until the server answers again", async () => {
  const s = server({ ...drawing, phase: "open", next: "close", sealBeforeMs: start + 5000, cutoffAt: start - minute,
    retryAfterMs: 60000 });
  const p = await page();
  expect(p.buttons()).toEqual(["Close entries"]);
  s.read = lost;
  await settle(6100);
  expect(p.buttons()).toEqual(["Check again"]);
  expect(p.text()).toContain("Couldn’t load the drawing");
  s.read = null;
  s.state = { ...s.state, phase: "missed", next: "recover" };
  p.click("Check again");
  await settle();
  expect(p.buttons()).toEqual(["Record missed drawing"]);
  s.write = () => ({ body: { ...s.state, next: "open" } });
  p.click("Record missed drawing");
  await settle();
  expect(s.writes).toEqual([{ action: "recover", offerId: drawing.offerId }]);
  expect(p.text()).toContain("pays nobody");
  expect(p.buttons()).toEqual(["Open drawing"]);
});

test("a sealed drawing offers nothing except its settlement", async () => {
  const s = server({ ...drawing, phase: "sealed", next: "wait", retryAfterMs: 2000 });
  const p = await page();
  for (const next of ["wait", "recover", "close", "open"]) {
    s.state = { ...s.state, next };
    await settle(2100);
    expect(p.buttons(), next).toEqual([]);
  }
  s.state = { ...s.state, next: "settle" };
  await settle(2100);
  expect(p.buttons()).toEqual(["Settle drawing"]);
  // Past its time and still sealed: the site has no random value yet.
  expect(p.text()).toContain("The drawing is waiting for the random value.");
  s.write = () => ({ status: 503, body: { error: "reward_relay_unavailable" } });
  p.click("Settle drawing");
  await settle();
  expect(p.text()).toContain("No public source has given the random value yet.");
  expect(p.buttons()).toEqual(["Settle drawing"]);
});

test("a new drawing needs 30 minutes of lead and a later closing time", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  await p.type("Entries open", local(start + 29 * minute));
  p.click("Open drawing");
  await settle();
  expect(p.text()).toContain("at least 30 minutes from now");
  await p.type("Entries open", local(start + 40 * minute));
  await p.type("Entries close", local(start + 40 * minute));
  p.click("Open drawing");
  await settle();
  expect(p.text()).toContain("must close after they open");
  expect(s.writes).toEqual([]);
});

test("a server refusal explains the reason and keeps the form", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  s.write = () => ({ status: 409, body: { error: "reward_duplicate_group_draw" } });
  p.click("Open drawing");
  await settle();
  expect(p.panel().querySelector("[role=alert]")!.textContent).toContain("Choose another closing time");
  expect(p.buttons()).toEqual(["Open drawing"]);
});

test("the wrong account sees no drawing and no action, before or during one", async () => {
  const s = server({ ...drawing, phase: "open", next: "close" });
  const p = await page();
  expect(p.text()).toContain("Second song");
  s.write = () => ({ status: 403, body: { error: "reward_operator_required" } });
  s.read = () => ({ status: 403, body: { error: "reward_operator_required" } });
  p.click("Close entries");
  await settle();
  expect(p.text()).toContain("Sign in with the operator account");
  expect(p.text()).not.toContain("Second song");
  expect(p.buttons()).toEqual(["Check again"]);
  const reads = s.reads;
  await settle(5 * minute);
  expect(s.reads).toBe(reads);
});

test("an unreadable status offers no action", async () => {
  server({ phase: "open", next: "close" }); // No drawing identity or times.
  const p = await page();
  expect(p.buttons()).toEqual(["Check again"]);
});

test("the drawing shows the exact window and keeps the first song across an audit", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  const opensAt = start + 45 * minute, cutoffAt = start + 70 * minute;
  await p.type("Entries open", local(opensAt));
  await p.type("Entries close", local(cutoffAt));
  s.extra.songs = [{ songKey: "new", title: "New song" }, ...overview.songs];
  const audit = [...p.host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Audit outgoing transfers")!;
  audit.click();
  await settle();
  expect(p.field("Song").value).toBe("song_a");
  const terms = p.panel().querySelector("output")?.textContent;
  expect(terms).toContain("First song");
  for (const at of [opensAt, cutoffAt]) expect(terms).toContain(local(at).replace("T", " "));
  expect(terms).toContain("UTC");
  p.click("Open drawing");
  await settle();
  expect(s.writes).toEqual([expect.objectContaining({ action: "open", songKey: "song_a", opensAt, cutoffAt })]);
});

test.each(["Entries open", "Entries close"])("an invalid year in %s clears the drawing preview and blocks opening", async label => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  const preview = () => p.panel().querySelector("output")?.textContent?.trim();
  const valid = p.field(label).value;
  expect(preview()).toContain("First song");
  await p.type(label, "20260-12-26T15:15");
  expect(preview()).toBe("");
  expect(p.buttons()).not.toContain("Open drawing");
  p.click("Open drawing");
  await settle();
  expect(s.writes).toHaveLength(0);
  await p.type(label, valid);
  expect(preview()).toContain(valid.replace("T", " "));
  expect(p.buttons()).toContain("Open drawing");
});

test("a time zone change after editing cannot move the displayed drawing window", async () => {
  const s = server({ phase: "idle", next: "open" });
  try {
    vi.stubEnv("TZ", "UTC");
    const p = await page();
    await p.type("Entries open", "2026-12-22T16:10");
    await p.type("Entries close", "2026-12-22T17:20");
    const shown = p.panel().querySelector("output")!.textContent;
    expect(shown).toContain("16:10 UTC");
    expect(shown).toContain("17:20 UTC");
    vi.stubEnv("TZ", "Etc/GMT-2");
    expect(new Date(start).getTimezoneOffset()).toBe(-120);
    await p.type("Song", "song_b");
    expect(p.panel().querySelector("output")!.textContent).toBe(shown!.replace("First song", "Second song"));
    p.click("Open drawing");
    await settle();
    expect(s.writes).toEqual([expect.objectContaining({
      songKey: "song_b", opensAt: Date.UTC(2026, 11, 22, 16, 10), cutoffAt: Date.UTC(2026, 11, 22, 17, 20),
    })]);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each(["en", "ar"])("audit shows progress, completion and an empty inventory in %s", async lang => {
  const before = location.href;
  history.replaceState(null, "", "?lang=" + lang);
  try {
    const s = server({}, {});
    const { host } = await page();
    const audit = [...host.querySelectorAll("button")].find(b =>
      b.textContent?.trim() === (lang === "ar" ? "تدقيق التحويلات الصادرة" : "Audit outgoing transfers"))!;
    audit.click();
    await settle();
    expect(host.textContent).toContain(lang === "ar" ? "124. كرّر التدقيق." : "124. Run the audit again.");
    s.audit = { complete: true, range: { through: "205" } };
    audit.click();
    await settle();
    expect(host.textContent).toContain(lang === "ar" ? "اكتمل التدقيق حتى الكتلة 205" : "Caught up through block 205");
    s.audit.range = null;
    audit.click();
    await settle();
    expect(host.textContent).toContain(lang === "ar" ? "لا توجد إيداعات مسجلة." : "No deposits recorded.");
    expect(host.textContent).not.toContain("205");
  } finally {
    history.replaceState(null, "", before);
  }
});

test("a quiet refresh keeps the audit result but recording a deposit clears it", async () => {
  const s = server({}, { liabilities: { ...overview.liabilities, total: "1000000", unclaimed: "1000000" } });
  s.audit = { complete: true, range: null };
  const { host } = await page();
  const click = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!.click();
  click("Audit outgoing transfers");
  await settle(15100);
  expect(host.textContent).toContain("No deposits recorded.");
  const input = [...host.querySelectorAll("label")].find(l => l.textContent?.includes("Incoming prize token transaction"))!.querySelector("input")!;
  input.value = "0x" + "ab".repeat(32);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  click("Verify incoming funds");
  await settle();
  expect(host.textContent).toContain("Received: $1.00");
  expect(host.textContent).not.toContain("No deposits recorded.");
});

// The last claim can be accepted between the ready list and the liabilities read.
test.each(["unclaimed", "held", "accepted"])("a later %s prize claim appears without another drawing or a click", async state => {
  const s = server({}, { liabilities: { ...overview.liabilities, [state]: "1000000", total: "1000000" } });
  const { host } = await page();
  expect(host.textContent).toContain("No verified claims");
  s.extra = { ready: [{ account_id: "winner", wallet: "winner_wallet", credit_id: "prize", amount_atomic: "1000000" }] };
  s.winners = () => winnersPage([won("a1", "ready")]);
  await settle(15100);
  expect(host.textContent).toContain("winner_wallet");
  expect(winnersCard(host).rows()).toEqual([expect.stringContaining("a1$1.00Ready")]);
  await settle(30000);
  expect(s.paths.filter(path => path === "/api/operator/rewards")).toHaveLength(2);
});

test("an overview refresh keeps the song and times the operator chose", async () => {
  server({ phase: "idle", next: "open" }, {
    managedDrawings: true,
    offers: [{ offerId: "older_drawing_1", songKey: "song_a", drawingId: "1", cutoffAt: start, opensAt: 0,
      state: "open", evidenceMode: "quicknet-6343" }], // An open record makes the overview poll.
  });
  const p = await page();
  await p.type("Song", "song_b");
  await p.type("Entries close", local(start + 300 * minute));
  await settle(16000);
  expect(p.field("Song").value).toBe("song_b");
  expect(p.field("Entries close").value).toBe(local(start + 300 * minute));
});

test("a refused continuation that has not advanced the opening reports the refusal", async () => {
  const s = server({ ...drawing, phase: "opening", next: "open" });
  s.write = () => ({ status: 409, body: { error: "reward_duplicate_group_draw" } });
  const p = await page();
  p.click("Continue opening");
  await settle();
  expect(s.writes).toHaveLength(1);
  expect(p.panel().querySelector("[role=alert]")?.textContent).toContain("Choose another closing time");
});

test("blocked before the first drawing is visible and rereads without sending", async () => {
  const s = server({ phase: "blocked", next: "wait", retryAfterMs: 5000 });
  const p = await page();
  expect(p.text()).toContain("The drawing can’t continue yet.");
  expect(p.buttons()).toEqual([]);
  s.state = { phase: "idle", next: "open" };
  await settle(5100);
  expect(p.buttons()).toEqual(["Open drawing"]);
  expect(s.writes).toEqual([]);
});

test("blocked by an on-chain seal tells the operator that new drawings wait for the server operator in EN and AR", async () => {
  const s = server({ ...drawing, phase: "blocked", next: "wait", reason: "seal_on_chain", retryAfterMs: 5000 });
  const p = await page();
  expect(p.text()).toContain("already has a seal");
  expect(p.text()).toContain("New drawings wait until your server operator resolves it.");
  expect(p.buttons()).toEqual([]);
  expect(s.writes).toEqual([]);

  p.close();
  try {
    history.replaceState(null, "", "/?lang=ar");
    const ar = await page();
    const statusEl = ar.panel().querySelector("[role=status]")!;
    expect(statusEl.textContent).toContain("تحمل السلسلة ختماً لهذا السحب بالفعل");
    expect(statusEl.textContent).toContain("مشغّل الخادم");
    expect(statusEl.getAttribute("dir")).toBe("rtl");
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("fee ceiling refusal names 0.03 gwei for opening and 0.3 gwei with deadline for sealing in EN and AR", async () => {
  const s = server({ phase: "idle", next: "open" });
  s.write = () => ({ status: 503, body: { error: "drawing_fee_ceiling" } });
  try {
    const p = await page();
    p.click("Open drawing");
    await settle();
    expect(p.panel().querySelector("[role=alert]")!.textContent).toContain("0.03 gwei");

    p.close();
    history.replaceState(null, "", "/?lang=ar");
    const arOpen = await page();
    arOpen.click("افتح السحب");
    await settle();
    expect(arOpen.panel().querySelector("[role=alert]")!.textContent).toContain("0.03 gwei");
    expect(arOpen.panel().querySelector("[role=alert]")!.getAttribute("dir")).toBe("rtl");
    arOpen.close();

    history.replaceState(null, "", "/");
    s.state = { ...drawing, phase: "sealing", next: "recover" };
    const pSeal = await page();
    pSeal.click("Continue sealing");
    await settle();
    const sealAlert = pSeal.panel().querySelector("[role=alert]")!.textContent!;
    expect(sealAlert).toContain("0.3 gwei");
    expect(sealAlert).toContain("pays nobody and the prize stays with the community");

    pSeal.close();
    history.replaceState(null, "", "/?lang=ar");
    const arSeal = await page();
    arSeal.click("Continue sealing");
    await settle();
    const arSealAlert = arSeal.panel().querySelector("[role=alert]")!;
    expect(arSealAlert.textContent).toContain("0.3 gwei");
    expect(arSealAlert.textContent).toContain("تبقى الجائزة لدى المجتمع");
    expect(arSealAlert.getAttribute("dir")).toBe("rtl");
    arSeal.close();

    // Opening replacement names opening, not seal.
    history.replaceState(null, "", "/");
    s.state = { ...drawing, phase: "opening", next: "recover" };
    const pOpenRep = await page();
    pOpenRep.click("Continue opening");
    await settle();
    expect(pOpenRep.panel().querySelector("[role=alert]")!.textContent).toContain("drawing opening is waiting");
    pOpenRep.close();

    history.replaceState(null, "", "/?lang=ar");
    const arOpenRep = await page();
    arOpenRep.click("Continue opening");
    await settle();
    expect(arOpenRep.panel().querySelector("[role=alert]")!.textContent).toContain("ينتظر فتح السحب");
    arOpenRep.close();

    // Past the seal deadline: both opening and sealing use the post-deadline finishing notice, with no past date.
    history.replaceState(null, "", "/");
    vi.setSystemTime(drawing.sealBeforeMs + minute);
    s.state = { ...drawing, phase: "opening", next: "recover" };
    const pOverdueOpen = await page();
    pOverdueOpen.click("Continue opening");
    await settle();
    expect(pOverdueOpen.panel().querySelector("[role=alert]")!.textContent).toContain("finishing this drawing is waiting");
    pOverdueOpen.close();

    history.replaceState(null, "", "/?lang=ar");
    const arOverdueOpen = await page();
    arOverdueOpen.click("Continue opening");
    await settle();
    expect(arOverdueOpen.panel().querySelector("[role=alert]")!.textContent).toContain("ينتظر إنهاء هذا السحب");
    arOverdueOpen.close();

    history.replaceState(null, "", "/");
    s.state = { ...drawing, phase: "sealing", next: "recover" };
    const pMiss = await page();
    expect(pMiss.panel().querySelector("[role=status]")!.textContent).toContain("The seal deadline passed. Checking the chain for the result.");
    pMiss.click("Continue sealing");
    await settle();
    const missAlert = pMiss.panel().querySelector("[role=alert]")!.textContent!;
    expect(missAlert).toContain("finishing this drawing is waiting");
    expect(missAlert).toContain("If no seal went through in time");
    expect(missAlert).not.toContain("must go through before");
    pMiss.close();

    history.replaceState(null, "", "/?lang=ar");
    const arMiss = await page();
    expect(arMiss.panel().querySelector("[role=status]")!.textContent).toContain("فات موعد الختم. جارٍ التحقق من النتيجة على السلسلة.");
    arMiss.click("Continue sealing");
    await settle();
    expect(arMiss.panel().querySelector("[role=alert]")!.textContent).toContain("ينتظر إنهاء هذا السحب");
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("a stale opening form rereads before accepting the click", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  s.state = { ...drawing, phase: "open", next: "wait" };
  vi.setSystemTime(start + 2 * minute);
  p.click("Open drawing");
  await settle();
  expect(s.reads).toBeGreaterThan(1);
  expect(p.buttons()).toEqual([]);
  expect(s.writes).toEqual([]);
});

test("routine service progress needs no clicks after opening", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  s.write = (body) => {
    s.state = { ...drawing, ...body, sealBeforeMs: body.cutoffAt + 30 * minute,
      phase: "opening", next: "wait", retryAfterMs: 5000 };
    return { body: s.state };
  };
  p.click("Open drawing");
  await settle();
  expect(s.writes).toHaveLength(1);
  for (const phase of ["open", "sealing", "sealed", "settled"]) {
    s.state = { ...s.state, phase, next: phase === "settled" ? "open" : "wait" };
    await settle(5100);
    expect(p.buttons()).toEqual(phase === "settled" ? ["Open drawing"] : []);
  }
  expect(p.text()).toContain("settled");
  expect(s.writes).toHaveLength(1);
});

test("the gas refusal identifies the drawing account and preserves the next step", async () => {
  const s = server({ phase: "idle", next: "open" });
  const p = await page();
  s.write = () => ({ status: 503, body: { error: "drawing_balance_low" } });
  p.click("Open drawing");
  await settle();
  expect(p.panel().querySelector("[role=alert]")!.textContent).toContain("Add money for fees");
  expect(p.buttons()).toEqual(["Open drawing"]);
  expect(s.writes).toHaveLength(1);
});

test("the operator can choose a song behind the newest ones, and a new song does not take it away", async () => {
  const s = server({ phase: "idle", next: "open" }, { managedDrawings: true, songsEnd: "post_b" });
  s.older = (after) => ({ body: after === "post_b"
    ? { songs: [{ songKey: "song_c", title: "Third song" }], next: "post_c" }
    : { songs: [{ songKey: "song_d", title: "Fourth song" }], next: null } });
  const p = await page();
  const titles = () => [...p.field("Song").querySelectorAll("option")].map((option) => option.textContent!.trim());
  await vi.waitFor(() => expect(titles()).toEqual(["First song", "Second song", "Third song", "Fourth song"]));
  await p.type("Song", "song_d");
  await p.type("Entries open", local(start + 60 * minute));
  await p.type("Entries close", local(start + 120 * minute));
  p.click("Open drawing");
  await settle();
  expect(s.writes.map((body) => body.songKey)).toEqual(["song_d"]);
  expect(s.paths.filter((path) => path.includes("/songs?"))).toHaveLength(2);
});

test("the operator sees 500 ready claims at once, opens the ones behind them, and keeps them open", async () => {
  const claim = (n: number) => ({ account_id: `singer_${n}`, wallet: `wallet_${n}`,
    credit_id: `credit_${n}`, amount_atomic: "100000" });
  const s = server({ phase: "idle", next: "open" }, {
    managedDrawings: true, ready: [claim(1), claim(2)], readyNext: "singer_2.credit_2",
    offers: [{ offerId: "offer_1", songKey: "song_a", state: "open", cutoffAt: start + 60 * minute, opensAt: start,
      ticketIds: [], drawingId: "1", entries: null }],
  });
  const asked: string[] = [];
  let answers = true;
  s.ready = (after) => {
    asked.push(after);
    return answers ? { body: { ready: [claim(3)], next: null } } : { status: 503, body: { error: "unavailable" } };
  };
  const { host } = await page();
  const more = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Show more");
  const wallets = () => host.textContent!.match(/wallet_\d/g);
  expect(wallets()).toEqual(["wallet_1", "wallet_2"]);
  expect(asked).toEqual([]);
  more()!.click();
  await settle();
  expect(wallets()).toEqual(["wallet_1", "wallet_2", "wallet_3"]);
  expect(more()).toBeUndefined();
  // The page reads itself again every 15 seconds. A page that fails can be asked for again.
  await settle(15100);
  expect(wallets()).toEqual(["wallet_1", "wallet_2", "wallet_3"]);
  answers = false;
  await settle(15100);
  expect(wallets()).toEqual(["wallet_1", "wallet_2"]);
  expect(more()).toBeTruthy();
  expect(new Set(asked)).toEqual(new Set(["singer_2.credit_2"]));
});

// Ready claims can stall under a shared deadline, lose the cursor on a short
// page or a failed read, or bring paid rows back after a newer overview.
// A winner may cross both the payment limit and a page boundary.
const credit = (account: number, number = 1, amount = "1000000") => ({
  account_id: `account_${account}`, wallet: `wallet_${account}`,
  credit_id: `credit_${account}_${String(number).padStart(3, "0")}`, amount_atomic: amount,
});
const cursor = (account: number, number = 1) => `account_${account}.credit_${account}_${String(number).padStart(3, "0")}`;
const button = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const wallets = (host: HTMLElement) => host.textContent!.match(/wallet_\d/g);
const pendingClaims = { liabilities: { ...overview.liabilities, total: "3000000", accepted: "3000000" } };

test("Show more reaches a third page when each read takes six seconds", async () => {
  const s = server({}, { ...pendingClaims, ready: [credit(1)], readyNext: cursor(1) });
  s.delay = 6000;
  s.ready = (after) => after === cursor(1)
    ? { body: { ready: [credit(2)], next: cursor(2) } }
    : { body: { ready: [credit(3)], next: null } };
  const { host } = await page();
  await settle(6000);
  button(host, "Show more")!.click();
  await settle(6050);
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2"]);
  button(host, "Show more")!.click();
  await settle(6050);
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2", "wallet_3"]);
  expect(button(host, "Show more")).toBeUndefined();
  expect(s.paths.filter(p => p === "/api/operator/rewards" || p.includes("/ready?"))).toEqual([
    "/api/operator/rewards", `/api/operator/rewards/ready?after=${cursor(1)}`,
    `/api/operator/rewards/ready?after=${cursor(2)}`,
  ]);
  // The timer starts another read at 30 seconds. That full chain takes 18 seconds.
  await settle(30000);
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2", "wallet_3"]);
  expect(s.paths.filter(p => p.includes("/ready?"))).toHaveLength(4);
});

test("a timed out page retries the same cursor once and its late reply is ignored", async () => {
  const s = server({}, { ready: [credit(1)], readyNext: cursor(1) });
  let finish = (_: Reply) => {};
  const asked: string[] = [];
  s.ready = (after) => {
    asked.push(after);
    if (asked.length === 1) return new Promise<Reply>(resolve => { finish = resolve; });
    return { body: { ready: [credit(3)], next: null } };
  };
  const { host } = await page();
  const more = () => button(host, "Show more")!;
  more().click();
  more().click();
  await settle(14900);
  expect(more().disabled).toBe(true);
  expect(button(host, "Prepare payment")!.disabled).toBe(true);
  await settle(200);
  expect(more().disabled).toBe(false);
  expect(wallets(host)).toEqual(["wallet_1"]);
  more().click();
  await settle();
  finish({ body: { ready: [credit(2)], next: cursor(2) } });
  await settle();
  expect(asked).toEqual([cursor(1), cursor(1)]);
  expect(wallets(host)).toEqual(["wallet_1", "wallet_3"]);
  expect(button(host, "Show more")).toBeUndefined();
});

test("a failed or overlapping continuation leaves the verified prefix and cursor available", async () => {
  const s = server({}, { ready: [credit(1)], readyNext: cursor(1) });
  const asked: string[] = [];
  s.ready = (after) => {
    asked.push(after);
    if (asked.length === 1) return { body: { ready: [credit(2)], next: cursor(2) } };
    if (asked.length === 2) return { status: 503, body: { error: "unavailable" } };
    if (asked.length === 3) return { body: { ready: [credit(2), credit(3)], next: null } };
    return { body: { ready: [credit(3)], next: null } };
  };
  const { host } = await page();
  for (let i = 0; i < 3; i++) {
    button(host, "Show more")!.click();
    await settle();
    expect(wallets(host)).toEqual(["wallet_1", "wallet_2"]);
  }
  button(host, "Show more")!.click();
  await settle();
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2", "wallet_3"]);
  expect(asked).toEqual([cursor(1), cursor(2), cursor(2), cursor(2)]);
});

test("an older automatic read cannot replace a shifted page or restore a paid claim", async () => {
  const s = server({}, { ...pendingClaims, ready: [credit(1)], readyNext: cursor(1) });
  let finish = (_: Reply) => {};
  const asked: string[] = [];
  s.ready = (after) => {
    asked.push(after);
    if (asked.length === 2) return new Promise<Reply>(resolve => { finish = resolve; });
    return { body: { ready: [credit(after === cursor(1) ? 2 : 3)], next: null } };
  };
  const { host } = await page();
  button(host, "Show more")!.click();
  await settle(15100);
  expect(asked).toEqual([cursor(1), cursor(1)]);
  // The same first page should not collapse the queue while the next is pending.
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2"]);
  s.extra = { ...pendingClaims, ready: [credit(2)], readyNext: cursor(2) };
  button(host, "Refresh records")!.click();
  await settle();
  expect(wallets(host)).toEqual(["wallet_2", "wallet_3"]);
  finish({ body: { ready: [credit(2)], next: null } });
  await settle();
  expect(wallets(host)).toEqual(["wallet_2", "wallet_3"]);
  s.extra = { ready: [credit(3)], readyNext: null };
  await settle(15100);
  expect(wallets(host)).toEqual(["wallet_3"]);
  expect(button(host, "Show more")).toBeUndefined();
});

test("the next batch previews only the first 50 credits and review uses the prepared amount", async () => {
  const ready = Array.from({ length: 49 }, (_, i) => credit(1, i + 1));
  ready.push(credit(1, 50, "250000"), credit(1, 51, "9750000"));
  const s = server({}, { ready });
  const { host } = await page();
  expect(host.textContent).toContain("$49.25 across 50 credits");
  expect(host.textContent).toContain("Next batch");
  expect(host.textContent).toContain("Additional loaded credits");
  expect(host.textContent).toContain("$9.75 across 1 credit");
  expect(host.textContent).not.toContain("$59.00");
  button(host, "Prepare payment")!.click();
  await settle();
  expect(host.textContent).toMatch(/Review payment\s*\$48\.25/);
  expect(button(host, "Approve in wallet")).toBeDefined();
  expect(host.textContent).toContain("$9.75 across 1 credit");
  expect(host.textContent).not.toContain("Additional loaded credits");
  await settle(15100);
  expect(s.paths.filter(p => p.includes("/payments"))).toEqual(["/api/operator/rewards/payments"]);
});

test("a winner can have more credits beyond the cursor and the next batch stays the same", async () => {
  const ready = Array.from({ length: 500 }, (_, i) => credit(1, i + 1));
  const s = server({}, { ready, readyNext: cursor(1, 500) });
  s.ready = () => ({ body: { ready: [credit(1, 501, "500000"), credit(2)], next: null } });
  const { host } = await page();
  expect(host.textContent).toContain("$50.00 across 50 credits");
  expect(host.textContent).toContain("$450.00 across 450 credits");
  expect(host.textContent).toContain("More credits may be available for this winner.");
  button(host, "Show more")!.click();
  await settle();
  expect(wallets(host)).toEqual(["wallet_1", "wallet_2"]);
  expect(host.textContent).toContain("$50.00 across 50 credits");
  expect(host.textContent).toContain("$450.50 across 451 credits");
  expect(host.textContent).not.toContain("More credits may be available");
});

test("exactly 50 credits show one batch in the selected locale", async () => {
  const before = location.href;
  history.replaceState(null, "", "?lang=ar");
  cleanups.push(() => history.replaceState(null, "", before));
  server({}, { ready: Array.from({ length: 50 }, (_, i) => credit(1, i + 1)) });
  const { host } = await page();
  const translated = [...host.querySelectorAll('[lang="ar"][dir="rtl"]')].map(el => el.textContent).join(" ");
  expect(translated).toContain("الدفعة التالية");
  expect(translated).toContain("$50.00");
  expect(translated).not.toContain("أرصدة إضافية");
});

// Ways the list of winners could fail on this page:
//  1. It cannot be read, and takes the payments with it or passes for "no winners".
//  2. A drawing over two pages is shown twice, or loses its first page.
//  3. A payment changes a prize and the list keeps the old state.
const won = (id: string, state: string) =>
  ({ id, name: null, wallet: `0x00…${id}`, amountAtomic: "1000000", state, claimBy: null });
const winnersPage = (winners: unknown[], next: string | null = null): Reply => ({ body: {
  token: overview.token, decimals: 6, next,
  drawings: [{ offerId: "drawing_1", songTitle: "First song", drawnAt: start, winners }],
} });
const winnersCard = (host: HTMLElement) => {
  const card = host.querySelector<HTMLElement>("[data-reward-winners]")!;
  return {
    text: () => card.textContent ?? "",
    rows: () => [...card.querySelectorAll("li")].map((row) => row.textContent),
    drawings: () => card.querySelectorAll("section").length,
    click: (name: string) =>
      [...card.querySelectorAll("button")].find((button) => button.textContent?.trim() === name)!.click(),
  };
};

test("winners that cannot be read leave the payments, and are read again", async () => {
  const s = server({}, {});
  s.winners = () => ({ status: 503, body: { error: "community_unavailable" } });
  const { host } = await page();
  const card = winnersCard(host);
  expect(card.text()).toContain("Couldn’t load the winners.");
  expect(card.text()).not.toContain("No winners yet.");
  expect(host.textContent).toContain("Ready claims");
  s.winners = () => winnersPage([won("a1", "ready")]);
  card.click("Try again");
  await settle();
  expect(card.rows()).toEqual(["0x00…a1$1.00Ready"].map((row) => expect.stringContaining(row)));
  expect(card.text()).not.toContain("Couldn’t load");
});

test("a drawing over two pages is one list, and a refresh brings the new states", async () => {
  const s = server({}, {});
  let paid = false;
  s.winners = (after) => after
    ? winnersPage([won("b2", "ready")])
    : winnersPage([won("a1", paid ? "paid" : "ready")], "1.drawing_1.credit_a1");
  const { host } = await page();
  const card = winnersCard(host);
  expect(card.rows()).toHaveLength(1);
  card.click("Show more");
  await settle();
  expect(card.drawings()).toBe(1);
  expect(card.rows()).toHaveLength(2);
  paid = true;
  [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Refresh records")!.click();
  await settle();
  // What can be paid stands first.
  expect(card.rows()).toEqual([expect.stringContaining("b2$1.00Ready"), expect.stringContaining("a1$1.00Paid")]);
});

test.each([["", "Finish payment"], ["?lang=ar", "أكمل الدفع"]])(
  "an open payment stands first and leads to the recorded payments (%s)", async (search, words) => {
    const before = location.href;
    history.replaceState(null, "", location.pathname + search);
    try {
      const s = server({}, {});
      s.winners = () => winnersPage([won("a1", "ready"), won("b2", "finish")]);
      const { host } = await page();
      const card = winnersCard(host);
      expect(card.rows()).toEqual([expect.stringContaining("b2$1.00" + words), expect.stringContaining("a1$1.00Ready")]);
      card.click(words);
      expect(document.activeElement?.textContent?.trim()).toBe("Recorded payments");
    } finally {
      history.replaceState(null, "", before);
    }
  });

test("a refresh that fails says so above the rows it leaves", async () => {
  const s = server({}, {});
  s.winners = () => winnersPage([won("a1", "ready")]);
  const { host } = await page();
  const card = winnersCard(host);
  s.winners = () => ({ status: 503, body: { error: "community_unavailable" } });
  [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Refresh records")!.click();
  await settle();
  expect(card.rows()).toHaveLength(1);
  expect(card.text().indexOf("Couldn’t load the winners.")).toBeLessThan(card.text().indexOf("First song"));
  expect(card.text()).toContain("Couldn’t load the winners.");
});

test("only a profile without the test drawing offers a manual conversion", async () => {
  const s = server({ phase: "idle", next: "open" }, { managedDrawings: true, mode: "quicknet-6343" });
  const sources = (host: HTMLElement) => {
    const select = [...host.querySelectorAll("label")].find((l) => l.textContent?.trim().startsWith("Source"))!
      .querySelector("select")!;
    return { select, names: [...select.options].map((option) => option.text) };
  };
  const drawn = await page();
  expect(sources(drawn.host).names).toEqual(["Prefunded reserve"]);
  expect(sources(drawn.host).select.value).toBe("prefunding");
  expect(drawn.host.textContent).not.toContain("Base source transaction");
  drawn.close();

  s.extra = {};
  const other = await page();
  const { select, names } = sources(other.host);
  expect(names).toEqual(["Prefunded reserve", "Manual conversion"]);
  select.value = "conversion";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  for (const label of ["Base source transaction", "USDC input, dollars", "USDC conversion fee, dollars"])
    expect(other.host.textContent).toContain(label);
});
