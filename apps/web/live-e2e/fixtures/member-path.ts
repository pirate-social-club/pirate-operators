// The root integration runner supplies the isolated network, pinned Caddy,
// application and media. Only the external wallet frame is intercepted.
import { chromium, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

interface Visit {
  pageOrigin: string;
  service: string;
  port: number;
  address: string;
  sign(message: string): Promise<string>;
  song: Buffer;
  video: Buffer;
  outage: Promise<number>;
  publishSong(job: string, submission: string): Promise<void>;
  publishVideo(id: string): Promise<void>;
}

export async function wallet(page: Page, visit: Pick<Visit, "sign" | "address" | "pageOrigin">) {
  const penpal = await readFile(new URL("../../node_modules/penpal/dist/penpal.mjs", import.meta.url));
  await page.exposeFunction("signLogin", visit.sign);
  await page.route("https://account.megaeth.com/**", route => {
    if (new URL(route.request().url()).pathname === "/penpal.mjs")
      return route.fulfill({ contentType: "text/javascript", body: penpal });
    return route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <button hidden>Sign in to community</button>
      <script type="module">
        import { connect, WindowMessenger } from "/penpal.mjs";
        const button = document.querySelector("button");
        const status = () => ({ status: "connected", network: "testnet", address: "${visit.address}" });
        const app = await connect({
          messenger: new WindowMessenger({remoteWindow: window.parent, allowedOrigins: ["${visit.pageOrigin}"]}),
          methods: { status, connect: status, async signMessage(input) {
            button.hidden = false;
            await app.show();
            await new Promise(resolve => button.onclick = () => resolve());
            button.hidden = true;
            await app.hide();
            return { status: "success", signature: await window.signLogin(typeof input === "string" ? input : input.message) };
          }}
        }).promise;
        await app.ready();
      </script>` });
  });
}

async function playAndSeek(page: Page, kind: "audio" | "video", seconds: number) {
  const player = page.locator(kind + "[src]").first();
  await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime), { timeout: 15000 }).toBeGreaterThan(0);
  const target = await player.evaluate((el: HTMLMediaElement, jump) => {
    const target = el.currentTime + jump;
    if (el.paused || target >= el.duration) throw Error("no room to seek during playback");
    el.currentTime = target;
    return target;
  }, seconds);
  const position = () => player.evaluate((el: HTMLMediaElement) =>
    el.paused || el.seeking || el.error ? 0 : el.currentTime);
  await expect.poll(position, { timeout: 15000 }).toBeGreaterThan(target + 0.25);
  return position();
}

export async function visitMember(visit: Visit) {
  const { pageOrigin, service, port } = visit;
  const browser = await chromium.launch({ channel: "chrome", args: [
    "--host-resolver-rules=MAP " + new URL(pageOrigin).hostname + " 127.0.0.1:" + port,
  ] });
  const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
    ignoreHTTPSErrors: true, serviceWorkers: "block" });
  page.setDefaultTimeout(20000);
  const posts = { songs: 0, videos: 0 };
  const transfers = new Set<string>();
  const audioParts: [number, number][] = [];
  let seals = 0;
  let proofs = 0, refusals = 0;
  // The closed entrance responds before CORS. Chrome can hide that 503
  // from the page while still reporting the HTTP status on the wire.
  const network = await page.context().newCDPSession(page);
  const serviceReads = new Set<string>();
  network.on("Network.requestWillBeSent", ({ requestId, request }) => {
    if (request.url.startsWith(service + "/")) serviceReads.add(requestId);
  });
  network.on("Network.responseReceivedExtraInfo", ({ requestId, statusCode }) => {
    if (serviceReads.delete(requestId) && statusCode === 503) refusals++;
  });
  await network.send("Network.enable");
  const events: string[] = [];
  page.on("pageerror", error => console.error("Page error", error.message));
  page.on("response", response => {
    const { origin, pathname } = new URL(response.url());
    if (origin !== service) return;
    const method = response.request().method();
    events.push(method + " " + pathname + " " + response.status());
    if (method === "PUT" && pathname.endsWith("/audio") && response.ok()) {
      const [transfer, offset] = (response.request().headers()["x-pirate-upload"] ?? "").split(" ");
      transfers.add(transfer);
      audioParts.push([Number(offset), response.status()]);
    }
    if (method === "POST" && pathname.endsWith("/seal")) seals++;
    if (pathname === "/.well-known/pirate-address.json" && response.ok()) proofs++;
    if (method === "POST" && pathname === "/api/named/actions/uploads") posts.songs++;
    if (method === "POST" && pathname === "/api/named/actions/media") posts.videos++;
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
  const post = (path: string, timeout = 25000) => page.waitForResponse(r =>
    r.url() === service + path && r.request().method() === "POST", { timeout });
  try {
    await wallet(page, visit);
    // Exercise a separate cover edit before the composer reads the new
    // reservation. All requests and receipts pass through the real entrance.
    await page.addInitScript(service => {
      const send = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const reply = await send(input, init);
        if (init?.method !== "POST" || reply.url !== service + "/api/named/actions/uploads" || !reply.ok) return reply;
        const { submissionId } = await reply.clone().json();
        const url = reply.url + "/" + submissionId;
        const authorization = new Headers(init.headers).get("authorization")!;
        const canvas = document.createElement("canvas");
        const body = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), "image/jpeg"));
        const part = crypto.randomUUID() + " 0 " + body.size;
        const write = (revision: string, remove = false) => send(url + "/artwork", {
          method: remove ? "DELETE" : "PUT", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
          headers: { authorization, "x-pirate-song-revision": revision,
            ...(!remove && { "content-type": body.type, "x-pirate-upload": part }) },
          body: remove ? undefined : body,
        });
        // Discard the first receipt. A different revision cannot borrow it.
        await (await write("initial")).arrayBuffer();
        const replay = await (await write("initial")).json();
        const stale = await write(crypto.randomUUID());
        const same = await (await write(replay.revision)).json();
        const removed = await (await write(replay.revision, true)).json();
        document.documentElement.dataset.coverChanges = JSON.stringify({ replay, stale: stale.status, same, removed });
        return reply;
      };
    }, service);
    await page.goto(pageOrigin);
    await page.locator('[data-video-feed="ready"]').waitFor();
    expect(events[0]).toBe("GET /.well-known/pirate-address.json 200");
    expect(events).toContain("GET /api/public/community 200");
    expect(events).toContain("GET /api/media/feed 200");
    // The opening community response carries songs. The separate feed
    // request comes on the first refresh.
    await expect.poll(() => events.includes("GET /api/feed 200"), { timeout: 30000 }).toBe(true);
    await button("Sign in").tap();
    await page.frameLocator('iframe[src^="https://account.megaeth.com"]').getByRole("button").tap();
    await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible({ timeout: 15000 });
    const title = "Night crossing";
    await page.goto(pageOrigin + "/#/publish");
    const file = { name: "crossing.mp3", mimeType: "audio/mpeg", buffer: visit.song };
    const picker = page.getByLabel("Choose a song file");
    const audio = page.getByLabel("Upload audio", { exact: true });
    await picker.or(audio).first().waitFor({ state: "attached" });
    if (await picker.count()) await picker.setInputFiles(file);
    await audio.setInputFiles(file);
    await page.locator("#song-stem-instrumental").setInputFiles({ ...file, name: "instrumental.mp3" });
    await page.locator("#song-stem-vocals").setInputFiles({ ...file, name: "vocals.mp3" });
    await page.locator("#song-track-title").fill(title);
    await page.locator("#song-lyrics").fill("Across the water");
    await page.getByLabel("Artist", { exact: true }).fill("Fixture group");
    const artistSaved = page.waitForResponse(r => r.url().endsWith("/artist") && r.request().method() === "PUT");
    const reserved = post("/api/named/actions/uploads");
    await button("Post").tap();
    const { submissionId, postId } = await (await reserved).json();
    expect(submissionId).toBeTruthy();
    expect(postId).toBeTruthy();
    const artist = await artistSaved;
    const seal = await post("/api/named/actions/uploads/" + submissionId + "/seal", 90000);
    expect(seal.status()).toBe(202);
    const changes = JSON.parse((await page.locator("html").getAttribute("data-cover-changes"))!);
    expect(changes.replay.artwork.sha256).toMatch(/^0x[0-9a-f]{64}$/);
    expect(changes.stale).toBe(409);
    expect(changes.same).toEqual(changes.replay);
    expect(changes.removed.artwork).toBeNull();
    expect(changes.removed.revision).not.toBe(changes.replay.revision);
    expect(artist.request().headers()["x-pirate-song-revision"]).toBe(changes.removed.revision);
    const choice = await artist.json();
    expect(choice.artist).toBe("Fixture group");
    expect(choice.revision).toBeTruthy();
    expect(seal.request().headers()["x-pirate-song-revision"]).toBe(choice.revision);
    expect(seals).toBe(1);
    expect(posts.songs).toBe(1);
    expect(transfers.size).toBe(1);
    expect(audioParts).toEqual([[0, 204], [2 * 1024 * 1024, 200]]);
    const { jobId } = await seal.json();
    expect(jobId).toBeTruthy();
    const outageMs = await visit.outage;
    await visit.publishSong(jobId, submissionId);
    // Reconcile the stored job against the public feed and leave the
    // finished song screen before opening the composer for a video.
    await page.reload();
    const published = page.locator('[data-posted-song-status="published"]');
    await expect(published.getByRole("link", { name: "View song" })).toHaveAttribute(
      "href", "/#song-" + postId, { timeout: 30000 });
    await published.locator("[data-posted-song-close]").tap();
    await published.waitFor({ state: "detached" });
    await page.goto(pageOrigin + "/#/community");
    await button("Play " + title).tap();
    const played = await playAndSeek(page, "audio", 10);
    const owner = page.waitForResponse(r => r.url() === service + "/api/named/actions/profile/owner" &&
      r.request().method() === "GET" && r.ok());
    await page.goto(pageOrigin + "/#song-" + postId);
    await page.reload();
    await owner;
    await button("Post options").tap();
    await page.getByRole("menuitem", { name: "Make a video", exact: true }).tap();
    await page.getByRole("dialog", { name: "Start", exact: true }).getByRole("button", { name: "Next", exact: true }).tap();
    const chooser = page.waitForEvent("filechooser");
    await button("Upload a video").tap();
    await (await chooser).setFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer: visit.video });
    const reservedClip = post("/api/named/actions/media");
    const uploaded = page.waitForResponse(r => r.url().endsWith("/upload") && r.request().method() === "PUT", { timeout: 60000 });
    await button("Post").tap();
    const { id } = await (await reservedClip).json();
    expect(id).toBeTruthy();
    expect((await uploaded).ok()).toBe(true);
    await visit.publishVideo(id);
    await page.goto(pageOrigin + "/");
    await page.reload();
    await expect(page.locator("[data-feed-song]").first()).toContainText(title, { timeout: 20000 });
    await page.goto(pageOrigin + "/#/community");
    await page.reload();
    const clip = page.locator('[data-media-post="' + id + '"] video');
    await clip.waitFor();
    if (await clip.evaluate((el: HTMLVideoElement) => el.paused))
      await page.locator("[data-media-post]").filter({ has: page.locator("video") }).first()
        .getByRole("button", { name: "Play " + title, exact: true }).tap();
    const video = await playAndSeek(page, "video", 2);
    await page.goto(pageOrigin + "/#/settings");
    await page.reload();
    const logout = post("/api/named/logout");
    await button("Sign out").tap();
    expect((await logout).ok()).toBe(true);
    await page.reload();
    await button("Sign in").waitFor();
    expect(new URL(page.url()).origin).toBe(pageOrigin);
    return { proofs, refusals, posts, seals, audioParts, outageMs, audio: played, video, signedOut: true };
  } catch (error) {
    console.error({ audioParts, transfers: transfers.size, seals, posts }, events.slice(-35), await page.locator("body").innerText({ timeout: 1000 }).catch(() => ""));
    throw error;
  } finally { await browser.close(); }
}
