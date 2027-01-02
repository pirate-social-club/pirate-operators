import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// A funded policy on one open page: registration and top-up confirmations are
// observed until consumed, the top-up mutation runs exactly once, and a reload
// with both consumed never tops up again. Session expiry while polling a busy
// server ends the session; a dropped read does not. Then each interrupted
// shape (missing recipient, unsent or dispatched top-up, unsent registration,
// zero recipients, refused or lost top-up reply, temporary observation
// failures and their limit, a 401 after a temporary failure, reverted operation) is read by a reloaded page and handled as its
// state needs.
test("funded enrollment observes registration and top-up to completion without a reload", async ({
  page,
  context,
}) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin="https://signing.fixture.example";
  const f = await hostedWizardFixture({ holdRegistration: true, publishing: true, signingOrigin, scriptedInstallation: true, fundedEnrollment: true });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    // Controlled normal SDK iframe transport. No passkey/account emulator.
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    let cancel = false, changeAfterSign = false, accountChanged = false;
    await context.exposeBinding("wizardFixtureAccount",()=>({status:"connected",network:"testnet",address:accountChanged?f.nominatedOwner:f.prepareInput.controller}));
    const signedTypes: string[] = [];
    await context.exposeBinding("wizardFixtureSign", async (_,typed: unknown) => {
      const data = typed as { primaryType: string };
      signedTypes.push(data.primaryType);
      if (cancel) { cancel = false; return { status: "cancelled" }; }
      const signature=await f.sign(typed);
      if(changeAfterSign){changeAfterSign=false;accountChanged=true;}
      return { status: "success", signature };
    });
    await context.route(signingOrigin+"/**",async route=>{
      const path=new URL(route.request().url()).pathname;
      const file=path==="/operator-signing"?"moss-signing.html":path.slice(1);
      if(!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))return route.fulfill({status:404});
      await route.fulfill({contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript",headers:{
        "referrer-policy":"strict-origin","x-content-type-options":"nosniff","cache-control":"no-store","x-frame-options":"DENY","cross-origin-opener-policy":"unsafe-none",
        "content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "permissions-policy":'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
      },body:await readFile("apps/community-wizard/dist/"+file)});
    });
    const initiateWindow=async(label:string)=>{
      const opening=page.waitForEvent("popup");
      await page.getByRole("button",{name:label,exact:true}).click();
      const popup=await opening;
      // The initiating Wizard action starts native MOSS directly. Both success
      // and native cancellation return through the same owned-window close.
      if(!popup.isClosed())await popup.waitForEvent("close");
    };
    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
        </script>` });
    });
    const requests: Array<{ path: string; method: string }> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/"))
        requests.push({ path: url.pathname, method: request.method() });
    });
    const posts = (action: string) =>
      requests.filter((r) => r.path === "/api/web2/" + action && r.method === "POST").length;
    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });

    // The service-admitted preparation carries an allowance, so the policy
    // funds initial gas after registration.
    await expect(heading("Register your community")).toBeVisible();
    expect((await f.state()).fundingAvailable).toBe(true);
    await initiateWindow("Approve");
    await expect(heading("Install on this server")).toBeVisible();
    const before = f.broadcasts();
    // Two redeem requests are lost before reaching the service. The runner
    // keeps the attempt ambiguous; the page reads status only and stops.
    // Reopening twice sends nothing; only Try again resumes the original
    // authorized registration, and exactly one reaches the service.
    f.loseRedeemBeforeDelivery(2);
    const statusReads = () => posts("registration-status");
    const unconfirmed = async (reads: number) => {
      await expect.poll(statusReads).toBe(reads);
      await expect(heading("Setup stopped")).toBeVisible();
      await expect(page.locator("[data-reason]")).toHaveAttribute("data-reason", "Registration was not confirmed.");
      expect(f.broadcasts()).toBe(before);
      expect(f.redeemDeliveries()).toBe(0);
      expect((await f.state()).registrationRetryRequired).toBe(true);
    };
    await initiateWindow("Approve");
    await unconfirmed(1);
    await page.reload();
    await unconfirmed(2);
    await page.reload();
    await unconfirmed(3);
    // An observational action over the running installation keeps the marker
    // and a competing effect action is refused; a reopen still only reads.
    const post = (action: string) =>
      page.evaluate(async (action) => {
        const state = await (await fetch("/api/web2/state", { cache: "no-store" })).json();
        const reply = await fetch("/api/web2/" + action, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Wizard-Token": state.csrf },
          body: JSON.stringify({ revision: state.view.revision }),
        });
        return reply.status;
      }, action);
    expect(await post("installation-status")).toBe(200);
    expect(await post("installation-prepare")).toBe(409);
    await page.reload();
    await unconfirmed(4);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await unconfirmed(5);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => f.redeemDeliveries()).toBe(1);

    // The installation redeems the registration; its confirmation is observed
    // on this page with read-only reconciles, never another broadcast.
    await expect.poll(() => f.broadcasts()).toBe(before + 1);
    await expect(heading("Registering your community")).toBeVisible();
    const reconciles = posts("reconcile");
    await expect.poll(() => posts("reconcile"), { timeout: 15000 }).toBeGreaterThanOrEqual(reconciles + 2);
    expect(f.broadcasts()).toBe(before + 1);
    expect(posts("topup")).toBe(0);

    // A reload while the server awaits a hosted answer polls read-only state.
    // A dropped read is transient; an ended pairing ends the session and stops
    // polling.
    const gate = f.holdNextStatus();
    await gate.entered;
    let stateReads = 0;
    await page.route("**/api/web2/state", async (route) => {
      stateReads++;
      if (stateReads === 1) return route.fallback();
      if (stateReads === 2) return route.abort("failed");
      if (stateReads === 3) return route.fallback();
      return route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"pairing_required"}' });
    });
    await page.reload();
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(() => stateReads, { timeout: 10000 }).toBeGreaterThanOrEqual(3);
    await expect(heading("Registering your community")).toBeVisible();
    await expect(heading("Setup session ended")).toBeVisible({ timeout: 10000 });
    const readsAtEnd = stateReads;
    await page.waitForTimeout(4000);
    expect(stateReads).toBe(readsAtEnd);
    await page.unroute("**/api/web2/state");
    gate.release();
    await expect.poll(async () => (await f.state()).busy).toBe(false);

    // Confirmation without a reload: mining settles the registration, the
    // policy top-up runs exactly once, and its own confirmation is observed.
    // The funding service really broadcasts but its acknowledgement to the
    // runner is lost, so the runner answers 200 with phase "unknown": the page
    // reads enrollment status, finds the sent top-ups and observes them,
    // without stopping or resending.
    await page.reload();
    await expect(heading("Registering your community")).toBeVisible();
    const topupReplies: string[] = [];
    // Read on its way to the page: the browser may already have let go of a
    // body it delivered.
    await page.route("**/api/web2/topup", async (route) => {
      const response = await route.fetch();
      const { view } = (await response.json()) as { view?: { phase?: string } };
      topupReplies.push(`${response.status()} ${view?.phase}`);
      await route.fulfill({ response });
    });
    f.dropTopupReply();
    // Inclusion lets setup read its registration. The paid step must
    // keep observing until safe without attempting a top-up prematurely.
    await f.holdSafe();
    await f.mine();
    await expect.poll(async () => (await f.state()).enrollment?.operations[0]?.state, { timeout: 15000 }).toBe("consumed");
    await expect(heading("Registering your community")).toBeVisible();
    const settlementReads = () => statusReads() + posts("reconcile");
    const confirming = settlementReads();
    await expect.poll(settlementReads, { timeout: 15000 }).toBeGreaterThan(confirming);
    expect(posts("topup")).toBe(0);
    expect(f.broadcasts()).toBe(before + 1);
    f.releaseSafe();
    // One top-up request funds each recipient with its own transaction.
    const recipients = (await f.state()).recipients.length;
    expect(recipients).toBeGreaterThan(0);
    await expect.poll(() => posts("topup"), { timeout: 15000 }).toBe(1);
    // Playwright's default assertion timeout (5s) is too tight here: the request
    // is counted when sent, but its reply waits for the real funding handler.
    // The fixture then throws in place of the acknowledgement, which the hosted
    // client reports at once as unknown; its 60s deadline does not elapse.
    await expect.poll(() => topupReplies, { timeout: 15000 }).toEqual(["200 unknown"]);
    await page.unroute("**/api/web2/topup");
    // A refused top-up stops setup; report the server's reason if so.
    await expect
      .poll(async () => {
        const reason = await page.locator("[data-reason]").getAttribute("data-reason", { timeout: 100 }).catch(() => null);
        return reason ? `stopped: ${reason}` : f.broadcasts();
      })
      .toBe(before + 1 + recipients);
    await expect(heading("Registering your community")).toBeVisible();
    await expect(heading("Setup stopped")).toHaveCount(0);
    await f.mine();
    await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15000 });
    expect(posts("topup")).toBe(1);
    const ops = (await f.state()).enrollment!.operations.map((op) => [op.kind, op.state]);
    expect(ops).toEqual([["registration", "consumed"], ...Array(recipients).fill(["topup", "consumed"])]);

    // The allowance flag survives consumption; entering again must not top up.
    await page.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    expect((await f.state()).fundingAvailable).toBe(true);
    expect(posts("topup")).toBe(1);
    expect(f.broadcasts()).toBe(before + 1 + recipients);

    // Recovery shapes after an interruption, each read by a reloaded page.
    // Only the page's first state read is rewritten; its mutations reach the
    // real server, which resumes each operation and skips consumed ones.
    type Op = { kind: string; state: string };
    // Without a registration row the server also says whether the registrar is
    // open, so a reply that hides the row must say it too.
    const rewriteNextState = (change: (ops: Op[]) => Op[], times = 1) =>
      page.route(
        "**/api/web2/state",
        async (route) => {
          const reply = await route.fetch();
          const body = await reply.json();
          body.view.enrollment.operations = change(body.view.enrollment.operations);
          if (!body.view.enrollment.operations.some((op: Op) => op.kind === "registration"))
            body.view.registrationService = "open";
          await route.fulfill({ response: reply, json: body });
        },
        { times },
      );
    const replyWith = (action: string, change: (ops: Op[]) => Op[]) =>
      page.route(
        "**/api/web2/" + action,
        async (route) => {
          const reply = await route.fetch();
          const body = await reply.json();
          body.view.enrollment.operations = change(body.view.enrollment.operations);
          await route.fulfill({ response: reply, json: body });
        },
        { times: 1 },
      );
    const quietFor = async (ms: number) => {
      const count = requests.filter((r) => r.method === "POST").length;
      await page.waitForTimeout(ms);
      expect(requests.filter((r) => r.method === "POST").length).toBe(count);
    };
    const settled = () => expect(heading("Turn on publishing")).toBeVisible({ timeout: 15000 });
    const broadcasts = f.broadcasts();

    // A recipient without a top-up (interrupted between recipients): the
    // top-up mutation runs once and setup continues.
    let topupPosts = posts("topup");
    await rewriteNextState((ops) => ops.slice(0, -1));
    await page.reload();
    await settled();
    expect(posts("topup")).toBe(topupPosts + 1);

    // An unsent top-up (signed, never broadcast): the mutation runs once.
    topupPosts = posts("topup");
    await rewriteNextState((ops) => ops.map((op, i) => (i === ops.length - 1 ? { ...op, state: "signed" } : op)));
    await page.reload();
    await settled();
    expect(posts("topup")).toBe(topupPosts + 1);

    // If the mutation leaves a recipient unfunded, setup stops instead of
    // retrying on a timer; Try again re-reads state and, with the recipient
    // still unfunded, runs it once more.
    topupPosts = posts("topup");
    await rewriteNextState((ops) => ops.slice(0, -1), 2);
    await replyWith("topup", (ops) => ops.slice(0, -1));
    await page.reload();
    await expect(heading("Setup stopped")).toBeVisible();
    await expect(page.locator("[data-reason]")).toHaveAttribute("data-reason", "Network fees didn’t arrive.");
    expect(posts("topup")).toBe(topupPosts + 1);
    await quietFor(4000);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await settled();
    expect(posts("topup")).toBe(topupPosts + 2);

    // A dispatched top-up is only observed: reconcile, never the mutation.
    topupPosts = posts("topup");
    const reconcilePosts = posts("reconcile");
    await rewriteNextState((ops) => ops.map((op, i) => (i === ops.length - 1 ? { ...op, state: "dispatched" } : op)));
    await page.reload();
    await settled();
    expect(posts("topup")).toBe(topupPosts);
    expect(posts("reconcile")).toBe(reconcilePosts + 1);

    // An unsent registration is sent again with redeem, once.
    const redeemPosts = posts("redeem");
    await rewriteNextState((ops) => ops.map((op) => (op.kind === "registration" ? { ...op, state: "planned" } : op)));
    await page.reload();
    await settled();
    expect(posts("redeem")).toBe(redeemPosts + 1);

    // An allowance with zero expected recipients (both policy amounts zero)
    // needs no funding: setup continues without a top-up.
    topupPosts = posts("topup");
    await page.route(
      "**/api/web2/state",
      async (route) => {
        const reply = await route.fetch();
        const body = await reply.json();
        body.view.recipients = [];
        body.view.enrollment.operations = body.view.enrollment.operations.filter((op: Op) => op.kind !== "topup");
        await route.fulfill({ response: reply, json: body });
      },
      { times: 1 },
    );
    await page.reload();
    await settled();
    expect(posts("topup")).toBe(topupPosts);

    // A refused top-up with no effect: the page reads enrollment status once,
    // never resends, and stops. Try again resends only while status still
    // shows the recipient unfunded.
    topupPosts = posts("topup");
    let statusChecks = posts("reconcile");
    await rewriteNextState((ops) => ops.slice(0, -1), 99);
    await page.route(
      "**/api/web2/topup",
      (route) => route.fulfill({ status: 503, json: { code: "hosted_request_refused", error: "refused" } }),
      { times: 1 },
    );
    await replyWith("reconcile", (ops) => ops.slice(0, -1));
    await page.reload();
    await expect(heading("Setup stopped")).toBeVisible();
    expect(posts("topup")).toBe(topupPosts + 1);
    expect(posts("reconcile")).toBe(statusChecks + 1);
    await quietFor(4000);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await settled();
    expect(posts("topup")).toBe(topupPosts + 2);
    await page.unroute("**/api/web2/state");

    // A top-up whose reply is lost after the service sent it: the status read
    // shows every recipient funded, so setup continues without a resend.
    topupPosts = posts("topup");
    statusChecks = posts("reconcile");
    await rewriteNextState((ops) => ops.slice(0, -1));
    await page.route(
      "**/api/web2/topup",
      async (route) => {
        await route.fetch();
        await route.fulfill({ status: 503, json: { code: "hosted_acknowledgement_unknown", error: "unknown" } });
      },
      { times: 1 },
    );
    await page.reload();
    await settled();
    expect(posts("topup")).toBe(topupPosts + 1);
    expect(posts("reconcile")).toBe(statusChecks + 1);
    await expect(heading("Setup stopped")).toHaveCount(0);

    // Observation rides out temporary (503) failures, such as a receipt not
    // yet at the safe block, and still never sends the mutation.
    topupPosts = posts("topup");
    statusChecks = posts("reconcile");
    // The page re-reads state after each temporary failure: keep it dispatched
    // for the load and both re-reads, so only the third observation settles.
    await rewriteNextState((ops) => ops.map((op, i) => (i === ops.length - 1 ? { ...op, state: "dispatched" } : op)), 3);
    await page.route(
      "**/api/web2/reconcile",
      (route) => route.fulfill({ status: 503, json: { code: "hosted_request_refused", error: "not final" } }),
      { times: 2 },
    );
    await page.reload();
    await settled();
    expect(posts("reconcile")).toBe(statusChecks + 3);
    expect(posts("topup")).toBe(topupPosts);

    // The tolerance is bounded: a sixth consecutive 503 stops setup, and the
    // mutation is still never sent.
    topupPosts = posts("topup");
    statusChecks = posts("reconcile");
    await rewriteNextState((ops) => ops.map((op, i) => (i === ops.length - 1 ? { ...op, state: "dispatched" } : op)), 99);
    await page.route(
      "**/api/web2/reconcile",
      (route) => route.fulfill({ status: 503, json: { code: "hosted_request_refused", error: "not final" } }),
      { times: 6 },
    );
    await page.reload();
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 30000 });
    expect(posts("reconcile")).toBe(statusChecks + 6);
    expect(posts("topup")).toBe(topupPosts);
    await page.unroute("**/api/web2/state");
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await settled();

    // A temporary observation failure followed by an ended pairing ends the
    // session rather than reporting a lost connection.
    let reads = 0;
    await page.route("**/api/web2/state", async (route) => {
      reads++;
      if (reads > 1) return route.fulfill({ status: 401, json: { error: "pairing_required" } });
      const reply = await route.fetch();
      const body = await reply.json();
      const ops = body.view.enrollment.operations as Op[];
      body.view.enrollment.operations = ops.map((op, i) => (i === ops.length - 1 ? { ...op, state: "dispatched" } : op));
      await route.fulfill({ response: reply, json: body });
    });
    await page.route(
      "**/api/web2/reconcile",
      (route) => route.fulfill({ status: 503, json: { code: "hosted_request_refused", error: "not final" } }),
      { times: 1 },
    );
    await page.reload();
    await expect(heading("Setup session ended")).toBeVisible();
    await page.unroute("**/api/web2/state");
    await page.reload();
    await settled();

    // An unknown reply to the first registration reconcile carries no
    // registration row. Another reconcile would redeem rather than read
    // status, so the page sends none: it stops, and only Try again sends one.
    const reconcilesBeforeUnknown = posts("reconcile");
    await rewriteNextState(() => []);
    await page.route(
      "**/api/web2/reconcile",
      async (route) => {
        const reply = await route.fetch();
        const body = await reply.json();
        body.view.phase = "unknown";
        body.view.enrollment.operations = [];
        body.view.registrationService = "open";
        await route.fulfill({ response: reply, json: body });
      },
      { times: 1 },
    );
    await page.reload();
    await expect(heading("Setup stopped")).toBeVisible();
    await expect(page.locator("[data-reason]")).toHaveAttribute("data-reason", "Registration did not start.");
    expect(posts("reconcile")).toBe(reconcilesBeforeUnknown + 1);
    await quietFor(4000);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await settled();

    // A reverted operation is final: no Try again and no further requests.
    await page.route("**/api/web2/state", async (route) => {
      const reply = await route.fetch();
      const body = await reply.json();
      body.view.enrollment.operations = body.view.enrollment.operations.map((op: Op, i: number) =>
        i === body.view.enrollment.operations.length - 1 ? { ...op, state: "reverted" } : op,
      );
      await route.fulfill({ response: reply, json: body });
    });
    await page.reload();
    await expect(heading("Setup can’t continue")).toBeVisible();
    await expect(page.getByText("A transaction failed. Setup can’t retry it. Check the setup log on this server before continuing.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);
    await quietFor(4000);
    await page.unroute("**/api/web2/state");

    // None of the recovery shapes broadcast anything new.
    expect(f.broadcasts()).toBe(broadcasts);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
