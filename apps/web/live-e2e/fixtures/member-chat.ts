import { chromium, expect, type Page } from "@playwright/test";

interface Visit {
  port: number;
  pageOrigin: string;
  service: string;
  host: string;
  member: string;
  communityId: string;
  canonicalOrigin: string;
  authority: string;
  metadata: string;
  shared: string;
  action: string;
  avatar: string;
  room: string;
  ready(): boolean;
}

export async function visitChat(v: Visit) {
  const { pageOrigin, service, metadata, shared, room, action } = v;
  const browser = await chromium.launch({ channel: "chrome", args: [
    "--host-resolver-rules=MAP " + new URL(pageOrigin).hostname + " 127.0.0.1:" + v.port,
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  ] });
  const scope = JSON.stringify([pageOrigin, v.communityId, v.canonicalOrigin, 2, v.authority]);
  const privateReads: Page[] = [], wrong: string[] = [], writes: string[] = [];
  const pictures = new Set<Page>();
  const received = new Map<Page, string[]>();
  let index: Buffer;
  const open = async (token?: string) => {
    const page = await browser.newPage({ ignoreHTTPSErrors: true, serviceWorkers: "block" });
    page.setDefaultTimeout(15000);
    if (token) await page.addInitScript(({ scope, token }) => {
      sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 43200000 }));
      sessionStorage.setItem("pirate.named-member.token", token);
    }, { scope, token });
    // This static test gateway serves index only at /. Emulate its clean-link
    // rewrite. All requests to the service go through the real TLS entrance.
    if (token !== v.host) await page.route(pageOrigin + room, route =>
      route.fulfill({ contentType: "text/html", body: index }));
    page.on("pageerror", error => console.error("Page error", error.message));
    received.set(page, []);
    page.on("request", request => {
      const { origin, pathname } = new URL(request.url());
      if (origin === pageOrigin && pathname.startsWith("/api/")) wrong.push(pathname);
      if (origin !== service) return;
      if (pathname === v.avatar) pictures.add(page);
      if (pathname.startsWith("/api/named/")) privateReads.push(page);
      if (pathname === action && request.method() === "POST") writes.push(request.postData()!);
      if (pathname === shared || pathname === metadata)
        received.get(page)!.push(request.headers()["x-live-chat"] ?? "none");
    });
    page.on("response", r => {
      if (r.status() >= 400 && r.url().includes("/live")) console.error(new URL(r.url()).pathname, r.status());
    });
    return page;
  };
  const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
  const input = (page: Page) => page.locator('input[name="live-chat"]');
  const playing = async (page: Page) => {
    const position = () => page.locator("[data-live-watch] video").evaluate((el: HTMLVideoElement) => el.currentTime);
    await expect.poll(position, { timeout: 20000 }).toBeGreaterThan(0.5);
  };
  const windowAt = async (page: Page, path: string, cursor = "start") => {
    const response = await page.request.get(service + path, {
      headers: { origin: pageOrigin, connection: "close", "x-live-chat": cursor },
    });
    expect(response.status()).toBe(200);
    return (await response.json()).chat as { cursor: string; reset: boolean;
      messages: { id: string; text: string; isHost: boolean }[] };
  };
  try {
    const host = await open(v.host), guest = await open(), member = await open(v.member);
    const openingPage = await host.goto(pageOrigin + "/#/publish");
    index = await openingPage!.body();
    await host.getByLabel("Live title").fill("Evening session");
    await button(host, "Continue").click();
    await button(host, "Go live").click();
    const preflight = async (path: string, origin = pageOrigin) => host.request.fetch(service + path, {
      method: "OPTIONS", headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "x-live-chat" },
    });
    const statuses = await Promise.all([metadata, shared].map(async path => (await preflight(path)).status()));
    console.log("Named chat preflights", statuses);
    await expect.poll(v.ready, { timeout: 30000 }).toBe(true);
    await Promise.all([guest, member].map(async page => {
      await page.goto(pageOrigin + room);
      await playing(page);
      expect(privateReads.includes(page)).toBe(false);
    }));
    console.log("Playing, host, guest, member cursors", [...received.values()]);
    expect(statuses).toEqual([204, 204]);
    for (const path of [metadata + "/live.m3u8", "/api/feed", metadata + "?other=1"]) {
      expect((await preflight(path)).ok()).toBe(false);
      expect((await host.request.get(service + path, { headers: { origin: pageOrigin, "x-live-chat": "start" } })).ok()).toBe(false);
    }
    expect((await preflight(shared, "https://elsewhere.invalid")).ok()).toBe(false);
    for (const value of ["start, start", "bad", "a".repeat(81)])
      expect((await host.request.get(service + shared, { headers: { origin: pageOrigin, "x-live-chat": value } })).status()).toBe(403);
    const headers = { origin: pageOrigin, "x-live-chat": "start", "content-type": "application/json" };
    expect((await guest.request.post(service + action, { headers, data: "{}" })).status()).toBe(403);
    expect((await host.request.post(service + action, { headers: { ...headers, authorization: "Bearer " + v.host },
      data: " ".repeat(2049) })).status()).toBe(413);
    for (const page of [host, guest, member]) expect(received.get(page)).toContain("start");
    await expect(button(guest, "Sign in to chat")).toBeVisible();
    await button(member, "Sign in to chat").click();
    await expect(input(member)).toBeVisible({ timeout: 15000 });
    await input(host).fill("Opening");
    await button(host, "Send").click();
    await expect(input(host)).toHaveValue("");
    const rows = (page: Page) => page.getByRole("log", { name: "Chat" }).locator("[data-live-chat-message]");
    for (const page of [guest, member]) await expect(rows(page)).toHaveText([/Opening/], { timeout: 15000 });
    const opening = await windowAt(guest, shared);
    expect(opening.messages).toMatchObject([{ text: "Opening", isHost: true }]);
    await input(member).fill("  Here  ");
    await button(member, "Send").click();
    await expect(input(member)).toHaveAttribute("aria-invalid", "true", { timeout: 12000 });
    await expect(rows(guest)).toHaveText([/Opening/, /Here/], { timeout: 15000 });
    const accepted = await windowAt(guest, shared, opening.cursor);
    expect(accepted.messages).toMatchObject([{ text: "Here", isHost: false }]);
    // Simulate a persisted Back transition on the same document. A fresh
    // session response must have been applied before the user presses Send.
    const stored = () => member.evaluate(() => sessionStorage.getItem("pirate.named-member.scope"));
    const prior = await stored();
    expect(prior).toBeTruthy();
    const confirmation = member.waitForResponse(service + "/api/named/session");
    await member.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    expect((await confirmation).status()).toBe(200);
    await expect.poll(stored).not.toBe(prior);
    expect(await stored()).toBeTruthy();
    await expect(input(member)).toHaveValue("  Here  ");
    // Wait through the next player poll, beyond the author's rate limit.
    const reads = received.get(guest)!.length;
    await expect.poll(() => received.get(guest)!.length).toBeGreaterThan(reads);
    expect(writes).toHaveLength(2);
    await button(member, "Send").click();
    await expect(input(member)).toHaveValue("");
    expect(writes).toHaveLength(3);
    expect(JSON.parse(writes[1]!).text).toBe("Here");
    const delta = await windowAt(host, metadata, opening.cursor);
    const restored = {
      sameRequest: writes[2] === writes[1],
      storedMessages: delta.messages.length,
      sameMessage: delta.messages[0]?.id === accepted.messages[0]!.id,
      servicePictures: pictures.size,
      staticPicture: wrong.includes(v.avatar),
    };
    console.log("Manual retry after confirmed Back and host avatar", restored);
    expect(restored).toEqual({ sameRequest: true, storedMessages: 1, sameMessage: true, servicePictures: 3, staticPicture: false });
    expect(delta.reset).toBe(false);
    expect(delta.messages).toMatchObject([{ text: "Here", isHost: false }]);
    expect(delta.cursor).not.toBe(opening.cursor);
    const full = await windowAt(guest, shared);
    expect(full.messages).toEqual([...opening.messages, ...delta.messages]);
    expect(await windowAt(member, metadata, full.cursor)).toEqual({ cursor: delta.cursor, messages: [], reset: false });
    for (const page of [host, guest, member]) {
      await expect(rows(page)).toHaveText([/Opening/, /Here/], { timeout: 15000 });
      const picture = rows(page).first().locator("img");
      await expect(picture).toHaveAttribute("src", /^blob:/);
      await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
      await expect.poll(() => received.get(page)!.some(value => value.includes("."))).toBe(true);
    }
    // Simulate the browser's opaque refusal after a successful poll. Bare
    // reads and media must still cross the real entrance on this same page.
    const before = received.get(guest)!.length;
    await guest.evaluate(() => {
      const send = window.fetch;
      window.fetch = (url, init) => new Headers(init?.headers).has("x-live-chat")
        ? Promise.reject(new TypeError("declined chat preflight")) : send(url, init);
    });
    await expect.poll(() => received.get(guest)!.slice(before).includes("none"), { timeout: 10000 }).toBe(true);
    await expect(button(guest, "Sign in to chat")).toHaveCount(0);
    const position = () => guest.locator("[data-live-watch] video").evaluate((el: HTMLVideoElement) => el.currentTime);
    const at = await position();
    await expect.poll(position, { timeout: 10000 }).toBeGreaterThan(at + 0.5);
    await button(host, "End live").click();
    await host.getByRole("dialog", { name: "End live?" }).getByRole("button", { name: "End live", exact: true }).click();
    for (const page of [guest, member]) await expect(page.locator("[data-live-watch]"))
      .toHaveAttribute("data-live-broadcast-state", "ended", { timeout: 30000 });
    await expect(input(member)).toHaveCount(0, { timeout: 15000 });
    await guest.reload();
    await expect(guest.getByLabel("Watch replay")).toBeVisible({ timeout: 15000 });
    await playing(guest);
    expect(await windowAt(guest, shared)).toBeUndefined();
    expect(privateReads.includes(guest)).toBe(false);
    expect(wrong).toEqual([]);
    return restored;
  } catch (error) {
    for (const page of received.keys()) console.error((await page.locator("body").innerText().catch(() => "")).slice(-400));
    throw error;
  } finally { await browser.close(); }
}
