// Linux lab only. Browser requests use the installed HTTPS site. The only
// simulated browser peer is the account iframe behind the live wallet SDK.
import assert from "node:assert/strict";
import { launchMountedBrowser } from "./mounted-player.ts";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { sha256, type Address, type Hex } from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";

const web = new URL("../../apps/web/", import.meta.url);
const wallet = "https://account.megaeth.com";
const frameUrl = wallet + "/?network=testnet&logging=error";

interface Input {
  origin: string;
  httpsPort: number;
  tlsCertPem: Buffer;
  title: string;
  lyrics: string;
  audio: Uint8Array;
  instrumental: Uint8Array;
  vocals: Uint8Array;
  controller: Address;
  signMessage(message: string): Promise<Hex>;
}
interface RequestInfo {
  url(): string;
  method(): string;
  postDataJSON(): Record<string, unknown>;
}
interface Reply {
  url(): string;
  request(): RequestInfo;
  status(): number;
  json(): Promise<Record<string, unknown>>;
}
interface Route {
  request(): RequestInfo;
  abort(): Promise<void>;
  continue(): Promise<void>;
  fulfill(response: { contentType: string; body: string | Buffer }): Promise<void>;
}
interface Source {
  page: { url(): string };
  frame: { url(): string; parentFrame(): unknown };
}

async function checkedMessage(input: Input, reply: Reply, message: unknown) {
  assert.equal(reply.status(), 200);
  assert.deepEqual(reply.request().postDataJSON(), { address: input.controller });
  const issued = await reply.json();
  assert.ok(typeof message === "string" && message === issued.message && issued.kind === undefined);
  const { nonce, issuedAt } = parseSiweMessage(message);
  assert.ok(nonce && /^[a-f0-9]{64}$/.test(nonce) && issuedAt);
  const expirationTime = new Date(issuedAt.getTime() + 300_000);
  assert.ok(issuedAt.getTime() <= Date.now() + 2_000 && Date.now() < expirationTime.getTime());
  const expected = createSiweMessage({
    address: input.controller, chainId: 6343, domain: new URL(input.origin).host,
    uri: input.origin, version: "1", nonce, issuedAt, expirationTime,
    statement: "Sign in to this community. This does not join, create a creator wallet or authorize spending.",
  });
  assert.ok(message === expected, "unexpected_community_sign_in_message");
  return input.signMessage(expected);
}

export async function publishBrowserSong(input: Input) {
  const { origin, controller } = input;
  assert.match(origin, /^https:\/\/(?:community\.activation|c-[0-9a-f]{40}\.hosted)\.example$/);
  assert.match(controller, /^0x[0-9a-f]{40}$/);
  const penpal = await readFile(new URL("node_modules/penpal/dist/penpal.mjs", web));
  const browser = await launchMountedBrowser(input);
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const replies = new Map<string, Reply[]>();
    const stages = new Set<string>();
    let uploadFailure: string | undefined;
    page.on("response", (reply: Reply) => {
      if (!reply.url().startsWith(origin + "/api/")) return;
      const key = reply.request().method() + " " + new URL(reply.url()).pathname;
      const list = replies.get(key) ?? [];
      const step = new URL(reply.url()).pathname.split("/")[2];
      if (step && ["auth", "session", "uploads", "jobs"].includes(step)) {
        const mark = reply.request().method() + " " + step + " " + reply.status();
        if (!stages.has(mark)) console.log(JSON.stringify({ event: "paired-browser-post-step", mark }));
        stages.add(mark);
        if ((step === "uploads" || step === "jobs") && reply.status() >= 400) uploadFailure = mark;
      }
      list.push(reply);
      replies.set(key, list);
    });
    const once = (key: string, status: number) => {
      const list = replies.get(key) ?? [];
      assert.equal(list.length, 1, key);
      assert.equal(list[0]!.status(), status, key);
      return list[0]!;
    };

    let signed = false, unexpected = 0;
    let refused: unknown;
    await context.exposeBinding("signCommunityLogin", async (source: Source, message: unknown) => {
      try {
        assert.ok(source.page === page && source.frame.parentFrame() === page.mainFrame());
        assert.equal(source.frame.url(), frameUrl);
        assert.equal(source.page.url(), origin + "/#/community");
        assert.ok(!signed, "repeated_community_login_signature");
        signed = true;
        const signature = await checkedMessage(input, once("POST /api/auth/challenge", 200), message);
        return { status: "success", signature };
      } catch (error) {
        refused = error;
        return { status: "cancelled" };
      }
    });
    await context.route("**/*", async (route: Route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === origin) return route.continue();
      if (request.method() === "GET" && url.href === wallet + "/penpal.mjs")
        return route.fulfill({ contentType: "text/javascript", body: penpal });
      if (request.method() === "GET" && url.href === frameUrl)
        return route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
          import { connect, WindowMessenger } from "/penpal.mjs";
          const account = () => ({ status:"connected", network:"testnet", address:${JSON.stringify(controller)} });
          const connection = connect({
            messenger:new WindowMessenger({remoteWindow:parent, allowedOrigins:[${JSON.stringify(origin)}]}),
            methods:{ status:account, connect:account,
              signMessage:value=>window.signCommunityLogin(typeof value === "string" ? value : value?.message) }
          });
          const remote = await connection.promise;
          await remote.ready();
        </script>` });
      unexpected++;
      return route.abort();
    });

    assert.equal((await page.goto(origin, { waitUntil: "domcontentloaded" }))?.status(), 200);
    await page.locator('[data-video-feed="ready"]').getByRole("button", { name: "Browse songs" }).click();
    await page.waitForURL(origin + "/#/community");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Sign in").first().click();
    const post = button("Post").first();
    const deadline = Date.now() + 45_000;
    while (!(await post.isVisible())) {
      if (refused) throw refused;
      assert.equal(unexpected, 0, "unexpected_community_request");
      assert.ok(Date.now() < deadline, "community_sign_in_did_not_reach_post");
      await delay(100);
    }
    assert.ok(signed);
    once("POST /api/auth/verify", 200);
    const sessionReply = replies.get("GET /api/session")?.at(-1);
    assert.ok(sessionReply && sessionReply.status() === 200);
    const session = await sessionReply.json();
    assert.ok(session?.authenticated === true && session.publisher === true && session.mossAddress === controller);
    console.log(JSON.stringify({ event: "paired-browser-sign-in", controller, publisher: true }));
    await post.click();
    const composer = page.getByRole("main", { name: "Create a post", exact: true });
    const mp3 = (name: string, bytes: Uint8Array) => ({
      name: name + ".mp3", mimeType: "audio/mpeg", buffer: Buffer.from(bytes),
    });
    // Video-enabled communities open the media chooser before the Song step.
    await composer.locator('input[aria-label="Choose a song file"],input[aria-label="Upload audio"]')
      .setInputFiles(mp3("master", input.audio));
    await composer.locator("#song-stem-instrumental").setInputFiles(mp3("instrumental", input.instrumental));
    await composer.locator("#song-stem-vocals").setInputFiles(mp3("vocals", input.vocals));
    await composer.locator("#song-track-title").fill(input.title);
    await composer.locator("#song-lyrics").fill(input.lyrics);
    await composer.getByRole("button", { name: "Next", exact: true }).click();
    const review = composer.getByRole("heading", { name: "Review", exact: true });
    const reviewDeadline = Date.now() + 60_000;
    while (!(await review.isVisible())) {
      assert.equal(uploadFailure, undefined);
      assert.equal(unexpected, 0, "unexpected_community_request");
      assert.ok(Date.now() < reviewDeadline, "song_upload_did_not_reach_review");
      await delay(150);
    }
    const reserve = once("POST /api/uploads", 201);
    const sent = reserve.request().postDataJSON();
    assert.equal(sent.title, input.title);
    assert.equal(sent.lyrics, input.lyrics);
    assert.equal(sent.audioSha256, sha256(input.audio));
    assert.equal(sent.audioBytes, input.audio.byteLength);
    const { submissionId, postId } = await reserve.json();
    assert.ok(typeof submissionId === "string" && /^[a-f0-9-]{36}$/.test(submissionId));
    assert.ok(typeof postId === "string" && /^0x[a-f0-9]{64}$/.test(postId));
    const path = "/api/uploads/" + submissionId;
    once("PUT " + path + "/audio", 200);
    for (const slot of ["instrumental", "vocals"] as const) {
      const stem = once("POST " + path + "/stems/" + slot, 201);
      assert.deepEqual(stem.request().postDataJSON(), { sha256: sha256(input[slot]), byteLength: input[slot].byteLength });
      once("PUT " + path + "/stems/" + slot, 200);
    }
    await composer.getByRole("button", { name: "Post", exact: true }).click();
    const link = page.getByRole("link", { name: "View song", exact: true }).first();
    const resume = button("Check and resume").first();
    let resumedFromUncertain = 0;
    const end = Date.now() + 90_000;
    while (!(await link.isVisible())) {
      assert.equal(unexpected, 0, "unexpected_community_request");
      assert.equal(uploadFailure, undefined);
      assert.ok(Date.now() < end, "song_did_not_reach_published");
      if (await resume.isVisible() && await resume.isEnabled()) {
        assert.ok(resumedFromUncertain < 3, "song_remained_uncertain");
        await Promise.all([
          page.waitForResponse((r: Reply) => r.request().method() === "POST" &&
            r.url().startsWith(origin + "/api/jobs/") && r.url().endsWith("/resume") && r.status() === 200),
          resume.click(),
        ]);
        resumedFromUncertain++;
      }
      await delay(250);
    }
    const sealed = await once("POST " + path + "/seal", 202).json();
    assert.equal(uploadFailure, undefined);
    assert.equal(sealed.postId, postId);
    const jobId = sealed.jobId;
    assert.ok(typeof jobId === "string" && jobId.length > 0);
    const lastJob = replies.get("GET /api/jobs/" + encodeURIComponent(jobId))?.at(-1);
    assert.ok(lastJob && lastJob.status() === 200);
    const job = await lastJob.json();
    assert.ok(job?.phase === "published" && job.postId === postId && job.submissionId === submissionId);
    assert.equal(await link.getAttribute("href"), "/#song-" + postId);
    assert.equal(unexpected, 0, "unexpected_community_request");
    console.log(JSON.stringify({ event: "paired-browser-song-uploaded", postId, stems: 2, resumedFromUncertain }));
    return { postId: postId as Hex, resumedFromUncertain };
  } finally {
    await browser.close();
  }
}
