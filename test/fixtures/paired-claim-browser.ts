// Mounted lab only. The learner resumes an existing session. Only the native
// Very handoff is local. The installed wallet owns every read, poll and claim.
import assert from "node:assert/strict";
import { formatUnits } from "viem";
import type { RewardCredit, RewardWalletView, VerificationIntent } from "../../packages/rewards/contracts.ts";
import { launchMountedBrowser } from "./mounted-player.ts";

interface Activities {
  telegramSongLink: string;
  firstLyric: string;
  title: string;
  postId: string;
  communityId: string;
  lessonId: string;
  reviewId: string;
  verdict: string;
}
interface Route {
  request(): { url(): string; method(): string };
  continue(): Promise<void>;
  abort(): Promise<void>;
}
interface Reply {
  url(): string;
  status(): number;
  json(): Promise<unknown>;
}

export async function claimBrowserReward(input: {
  origin: string; httpsPort: number; tlsCertPem: Buffer;
  learner: { cookie: string; wallet: string; accountId: string };
  credit: RewardCredit;
  completeVerySession(launchUrl: string): void;
}) {
  const { origin, learner, credit } = input;
  const cookie = /^__Host-community_session=([a-f0-9]{64})$/.exec(learner.cookie);
  assert.ok(cookie && credit.account_id === learner.accountId && credit.claim.status === "unclaimed");
  assert.ok(/^[a-zA-Z0-9_-]{8,128}$/.test(credit.credit_id));
  const wallet = origin + "/wallet";
  const claim = origin + "/api/rewards/credits/" + credit.credit_id + "/claim";
  const open = origin + "/api/rewards/claim-verification-intents";
  const poll = origin + "/api/rewards/verification-intents/";
  const browser = await launchMountedBrowser(input);
  const close = async () => { await browser.close(); };
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.addCookies([{
      name: "__Host-community_session", value: cookie[1]!, url: origin,
      secure: true, httpOnly: true, sameSite: "Lax",
    }]);
    let blocked = 0, claims = 0, intents = 0, polls = 0;
    let writable = true;
    await context.route("**/*", (route: Route) => {
      const req = route.request(), url = req.url();
      if (req.method() === "GET" && new URL(url).origin === origin) return route.continue();
      if (writable && req.method() === "POST") {
        if (url === claim && ++claims <= 2) return route.continue();
        if (url === open && ++intents === 1) return route.continue();
        if (url.startsWith(poll) && /^[0-9a-f-]{36}\/complete$/.test(url.slice(poll.length))) {
          polls++;
          return route.continue();
        }
      }
      blocked++;
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(18_000);
    let unexpectedResponses = 0;
    page.on("response", (r: Reply) => {
      // The optional .pirate proxy is disabled in this installation. The
      // signed-in shell checks for it on each new activity page.
      if (r.status() === 404 && r.url() === origin + "/api/pirate-names/mine") return;
      if (r.status() >= 400) {
        unexpectedResponses++;
        // Log route segments only. Never include a query, wallet, identifier or response body.
        const area = new URL(r.url()).pathname.split("/").slice(1, 5)
          .map(part => /^[a-z.-]{1,24}$/.test(part) ? part : "_").join("/");
        console.log(JSON.stringify({ event: "paired-browser-read-error", area, status: r.status() }));
      }
    });
    // Keep native launch links inside this lab, including the hidden auto-click.
    await page.addInitScript(() => {
      document.addEventListener("click", (event) => {
        const link = event.target instanceof Element ? event.target.closest("a") : null;
        if (link?.protocol === "veros:") event.preventDefault();
      }, true);
    });
    const pool = page.getByRole("group", { name: "Pool winnings", exact: true });
    const button = pool.getByRole("button", { name: "Claim", exact: true });
    const visible = (label: string) => pool.getByText(label, { exact: true }).waitFor({ state: "visible" });
    const reply = async <T>(matches: (url: string) => boolean): Promise<T> => {
      const response: Reply = await page.waitForResponse((r: Reply) => matches(r.url()));
      assert.equal(response.status(), 200, "paired_wallet_response_failed");
      return await response.json() as T;
    };
    async function load(paymentId?: string) {
      const [view, list, response] = await Promise.all([
        reply<RewardWalletView & { accountId: string }>((url) => url === origin + "/api/rewards/wallet"),
        reply<{ accountId: string; items: RewardCredit[] }>((url) => url === origin + "/api/rewards/credits?limit=100"),
        paymentId ? page.reload({ waitUntil: "domcontentloaded" }) : page.goto(wallet, { waitUntil: "domcontentloaded" }),
      ]);
      assert.equal(response?.status(), 200);
      assert.ok(view.accountId === learner.accountId && view.address === learner.wallet && view.operator === false);
      assert.ok(view.drawings.some(d => d.offerId === credit.offer_id && d.state === "settled" && d.qualified === true));
      assert.ok(list.accountId === learner.accountId && list.items.length === 1);
      const row = list.items[0]!;
      assert.ok(row.account_id === learner.accountId && row.credit_id === credit.credit_id &&
        row.offer_id === credit.offer_id && row.amount_atomic === credit.amount_atomic);
      assert.ok(row.claim.status === (paymentId ? "accepted" : "unclaimed") && row.payment_id === (paymentId ?? null));
      assert.ok(row.claim.payout_status === "awaiting_payment" && row.paid_atomic === "0");
      await visible(formatUnits(BigInt(credit.amount_atomic), credit.token_decimals) + " test USDm");
    }
    async function claimed() {
      await visible("Claimed");
      await visible("Waiting to be paid. The community pays each prize by hand.");
      assert.equal(await button.count(), 0);
      assert.ok(page.url() === wallet && claims === 2 && intents === 1 && blocked === 0);
    }
    type Claim = { outcome: string; credit: RewardCredit };
    async function readActivities(take: Activities) {
      const { telegramSongLink, title, postId, communityId, lessonId, reviewId, verdict } = take;
      const navigate = async (url: string) => {
        const response = await page.goto(url, { waitUntil: "domcontentloaded" });
        assert.equal(response?.status(), 200);
        assert.ok(response.url() === url.split("#")[0]);
      };
      assert.ok(telegramSongLink === origin + "/#song-" + postId);
      await navigate(telegramSongLink);
      await page.getByRole("heading", { name: title, level: 1, exact: true }).waitFor();
      const nav = page.getByRole("navigation", { name: "Song activities", exact: true });
      const study = nav.getByRole("link", { name: "Study", exact: true });
      const sing = nav.getByRole("link", { name: "Karaoke", exact: true });
      await study.waitFor();
      await sing.waitFor();
      const studyHref = await study.getAttribute("href");
      const singHref = await sing.getAttribute("href");
      assert.ok(studyHref && singHref);
      const lesson = new URL(studyHref, origin);
      const karaoke = new URL(singHref, origin);
      assert.ok(lesson.origin === origin && lesson.searchParams.get("study") === postId);
      assert.ok(karaoke.origin === origin && karaoke.searchParams.get("sing") === postId);
      const instrumental = origin + "/api/karaoke/posts/" + postId + "/instrumental";
      const [stem] = await Promise.all([
        page.waitForResponse((response: Reply) => response.url() === instrumental),
        sing.click(),
      ]);
      assert.ok(stem.status() === 200 || stem.status() === 206);
      const headers = await stem.allHeaders();
      assert.equal(headers["content-type"], "audio/mpeg");
      assert.equal(headers["cache-control"], "private, no-store");
      const practice = page.locator(".live-karaoke-overlay");
      // The Start button can appear while the backing track is still loading.
      await page.waitForFunction((expected: string) => {
        const track = document.querySelector<HTMLAudioElement>(".live-karaoke-overlay audio");
        if (track?.error) throw Error("paired_instrumental_error_" + track.error.code);
        return track?.currentSrc === expected && track.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
      }, instrumental);
      const duration = await practice.locator("audio").evaluate((track: HTMLAudioElement) => track.duration);
      assert.ok(duration > 29 && duration < 31);
      const cue = practice.getByRole("paragraph").filter({ hasText: take.firstLyric }).first();
      await cue.waitFor({ state: "visible" });
      const start = practice.getByRole("button", { name: "Start", exact: true });
      await start.waitFor({ state: "visible" });
      assert.ok(await start.isEnabled());
      console.log(JSON.stringify({ event: "paired-browser-karaoke", postId, duration, status: stem.status() }));
      console.log(JSON.stringify({ event: "paired-telegram-link-opened", postId }));

      // Use the saved lesson. Starting a fresh lesson here could mask loss of history.
      lesson.searchParams.set("lesson", lessonId);
      const [saved] = await Promise.all([
        reply<{ lessonId: string; status: string; progress: { total: number; firstPassCorrect: number } }>(
          url => url === origin + "/api/study/lessons/" + encodeURIComponent(lessonId)),
        navigate(lesson.href),
      ]);
      assert.equal(saved.lessonId, lessonId);
      assert.equal(saved.status, "completed");
      assert.ok(saved.progress.total > 1 && saved.progress.firstPassCorrect === saved.progress.total);
      const overlay = page.locator(".live-study-overlay");
      await overlay.locator("[data-activity-results]")
        .getByText(saved.progress.total + "/" + saved.progress.total, { exact: true }).waitFor();
      assert.equal(await overlay.getByRole("button", { name: "Record", exact: true }).count(), 0);
      console.log(JSON.stringify({ event: "paired-browser-lesson", postId, lines: saved.progress.total }));

      const id = encodeURIComponent(reviewId);
      const [review] = await Promise.all([
        reply<{ reviewId: string; canonical?: { transactionHash: string; verdict: string; finality: string } }>(
          url => url === origin + "/api/dance/reviews/" + id),
        navigate(origin + "/dance/" + encodeURIComponent(communityId) + "/reviews/" + id),
      ]);
      assert.ok(review.reviewId === reviewId && review.canonical?.transactionHash === verdict);
      assert.equal(review.canonical.verdict, "pass");
      assert.equal(review.canonical.finality, "safe");
      await page.getByRole("heading", { name: "Passed", exact: true }).waitFor();
      await page.getByText("Your video stays private.", { exact: true }).waitFor();
      assert.equal(blocked, 0);
      assert.equal(unexpectedResponses, 0, "paired_learner_http_error");
      console.log(JSON.stringify({ event: "paired-browser-dance", postId, verdict, visibility: "private" }));
    }
    await load();
    await pool.getByText(/^Claim by /).waitFor({ state: "visible" });
    console.log(JSON.stringify({ event: "paired-browser-credit", state: "unclaimed" }));
    // The sheet names the amount and the wallet before anything is claimed.
    await button.click();
    const sheet = page.getByRole("dialog", {
      name: "Claim " + formatUnits(BigInt(credit.amount_atomic), credit.token_decimals) + " test USDm", exact: true,
    });
    await sheet.getByText(/^Pays to .+’s wallet\.$/).waitFor({ state: "visible" });
    assert.ok(claims === 0 && intents === 0);
    // This browser is a computer: Claim itself asks for the QR code.
    const [first, intent, pending] = await Promise.all([
      reply<Claim>(url => url === claim),
      reply<VerificationIntent>(url => url === open),
      reply<VerificationIntent>(url => url.startsWith(poll)),
      sheet.getByRole("button", { name: "Claim", exact: true }).click(),
    ]);
    assert.ok(first.outcome === "verification_missing" && first.credit.credit_id === credit.credit_id);
    assert.ok(intent.state === "pending" && intent.launch_url && pending.intent_id === intent.intent_id && pending.state === "pending");
    const panel = page.locator("[data-very-verifier-panel]");
    await panel.getByAltText("Scan with Very to verify this claim", { exact: true }).waitFor({ state: "visible" });
    // The QR code is the only way on, with no app link.
    assert.equal(await panel.getByRole("link").count(), 0);
    assert.ok(/^veros:\/\/verify\?sessionId=sim_very_sess_[0-9]+&key=[^&]+&action=verify$/.test(intent.launch_url));
    // A pending reply may already be in flight when the simulated scan completes.
    // Observe the client’s polls. Do not submit an extra poll or claim from here.
    async function verifiedIntent(id: string) {
      for (let i = 0; i < 5; i++) {
        const next = await reply<VerificationIntent>(url => url === poll + id + "/complete");
        assert.ok(next.intent_id === id);
        if (next.state === "verified") return next;
        assert.equal(next.state, "pending");
      }
      throw new Error("paired_wallet_verification_still_pending");
    }
    input.completeVerySession(intent.launch_url);
    const [verified, accepted] = await Promise.all([
      verifiedIntent(intent.intent_id),
      reply<Claim>(url => url === claim),
    ]);
    writable = false;
    assert.ok(verified.intent_id === intent.intent_id && verified.state === "verified");
    assert.ok(accepted.outcome === "accepted" && accepted.credit.credit_id === credit.credit_id &&
      accepted.credit.account_id === learner.accountId && accepted.credit.claim.status === "accepted");
    assert.ok(polls >= 2);
    await claimed();
    console.log(JSON.stringify({ event: "paired-browser-credit", state: "accepted" }));
    return {
      close,
      async reload(paymentId: string, take: Activities) {
        assert.ok(paymentId);
        await load(paymentId);
        await claimed();
        console.log(JSON.stringify({
          event: "paired-wallet-claim-recovered", postId: take.postId, claims, intents, simulated: true,
          payment: "awaiting_payment", paid: "0",
        }));
        await readActivities(take);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
