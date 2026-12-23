import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { skipTelegramStep } from "./telegram-step.ts";

test("actual hosted Web2 enrollment installs before registration and resumes in the browser without an invitation", async ({
  page,
  context,
}, info) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  // The real native chain fixture consumes repository-owned compiled artifacts.
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin="https://signing.fixture.example";
  const f = await hostedWizardFixture({ holdRegistration: true, publishing: true, signingOrigin, preVerifyDns: false, scriptedInstallation: true, failFirstApply: true });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    // Controlled normal SDK iframe transport. No passkey/account emulator.
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    let cancel = true, changeAfterSign = false, accountChanged = false;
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
    await page.goto(f.origin + "/?setup=linux-web2");

    // The entry is the name screen beside the step list. An empty name
    // cannot continue.
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const stopped = page.locator("[data-reason]");
    // Each installed page is kept as evidence for comparison with Storybook.
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`installed-${name}.png`) });
    // Each step page at desktop width, both sides of the lg breakpoint and
    // phone width: headings, full review values, actions and the step list
    // inside the view with no horizontal scrolling, the rail from 1024 px,
    // and the same finished steps reachable at every width.
    const layout = async (name: string) => {
      const size = page.viewportSize();
      const steps = page.getByRole("navigation", { name: "Setup steps" }).getByRole("button");
      await page.setViewportSize({ width: 1440, height: 900 });
      expect(await page.evaluate(setupLayoutProblems, { rail: true }), `${name} at 1440`).toEqual([]);
      const desktopSteps = await steps.allTextContents();
      for (const [width, height, rail] of [[1024, 900, true], [1023, 900, false], [390, 844, false]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail }), `${name} at ${width}`).toEqual([]);
        expect(await steps.allTextContents(), `${name} finished steps at ${width}`).toEqual(desktopSteps);
        for (const step of await steps.all()) await expect(step).toBeInViewport({ ratio: 1 });
      }
      await page.screenshot({ path: info.outputPath(`installed-${name}-390.png`) });
      if (size) await page.setViewportSize(size);
    };
    await expect(heading("Name your community")).toBeVisible();
    await layout("name");
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    for (const label of ["Name", "Storage", "Addresses", "Speech", "Approve"])
      await expect(steps.getByText(label, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByText("Enter a name.", { exact: true })).toBeVisible();
    await shot("name-empty");
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // Storage comes first and has no way past it without an accepted key.
    await expect(heading("Connect storage")).toBeVisible();
    await layout("storage");
    const field = page.getByLabel("Filebase key");
    await expect(field).toHaveAttribute("type", "password");
    await field.fill("token-wrong");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy the IPFS RPC API key, not an S3 key.", { exact: true })).toBeVisible();
    await shot("key-rejected");
    f.filebase.accepted.set("token-alpha", 3);
    await field.fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Only the working Domain setup is offered until ENS and Handshake work.
    // Setup cannot continue until domain control is proven.
    await expect(heading("Addresses")).toBeVisible();
    await layout("addresses");
    await expect(page.getByText("Domain", { exact: true })).toBeVisible();
    await expect(page.getByText(/\.eth|Handshake/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();

    // The name stays a draft until dns-select submits it with the hostname.
    await page.getByRole("button", { name: "Add domain", exact: true }).click();
    await expect(heading("Add a domain")).toBeVisible();
    await layout("add-domain");
    await page.getByLabel("Domain").fill("songs");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByText("Enter a domain like songs.example.com.", { exact: true })).toBeVisible();
    await page.getByLabel("Domain").fill(f.communityHostname);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your domain")).toBeVisible();
    await layout("connect-domain");
    expect((await f.state()).dns?.selection?.name).toBe("Harbor Lights");
    const challenge = (await f.state()).dns!.challenge!;
    const txtCard = page.getByRole("region", { name: "TXT record" });
    await expect(txtCard).toContainText(challenge.value);
    await expect(txtCard.getByRole("button", { name: "Copy value" })).toBeVisible();
    // Nothing published yet, then a wrong value, then the right one.
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(page.getByText("Not found yet. It can take a few minutes.", { exact: true })).toBeVisible();
    f.dnsAnswers.txt.set(challenge.txtName, ["pirate-verify=previous-code"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(txtCard).toContainText("Doesn’t match. Copy this value again.");
    await shot("connect-domain-mismatch");
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set(f.communityHostname, ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Addresses")).toBeVisible();
    await expect(page.getByText(f.communityHostname, { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
    await shot("addresses-domain-added");

    // Editing the name from the step list: the draft is prefilled, and leaving
    // Addresses re-submits the same hostname, which keeps the verified proof.
    await steps.getByRole("button", { name: "Name", exact: true }).click();
    await expect(page.getByLabel("Community name")).toHaveValue("Harbor Lights");
    await page.getByLabel("Community name").fill("Harbor Nights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    // The saved key is kept. The new name leads back to Addresses, also after a reload.
    await expect(heading("Connect storage")).toBeVisible();
    await page.reload();
    await expect(heading("Addresses")).toBeVisible();
    await steps.getByRole("button", { name: "Storage", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Addresses")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect speech")).toBeVisible();
    const persisted = await f.state();
    expect(persisted.dns?.selection?.name).toBe("Harbor Nights");
    expect(persisted.dns?.control).toBe("verified");

    // Required community speech key step follows the address before wallet.
    await expect(heading("Connect speech")).toBeVisible();
    await layout("speech");
    const speechField = page.getByLabel("ElevenLabs key");
    await expect(speechField).toHaveAttribute("type", "password");
    await speechField.fill("sk_declined_speech");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy it again.", { exact: true })).toBeVisible();
    f.elevenlabs.accepted.add("sk_fixture_speech_main");
    await speechField.fill("sk_fixture_speech_main");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Connecting the wallet prepares enrollment with the server publisher; no
    // owner field, role checkbox or notice checkbox is shown.
    await expect(heading("Connect your wallet")).toBeVisible();
    await layout("connect-wallet");
    await shot("connect-wallet");
    await initiateWindow("Connect wallet");
    await expect(heading("Register your community")).toBeVisible();
    await expect(page.getByText("Approval 1 of 3", { exact: true })).toBeVisible();
    await expect(page.getByText("Registers your community, owned by your wallet.", { exact: true })).toBeVisible();
    await expect(page.getByText("Harbor Nights", { exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await layout("register-approve");
    expect(await f.preparationCount()).toBe(1);

    // A real hosted wizard restart mid-enrollment: the same original
    // preparation resumes without duplication and the credential state
    // survives redacted.
    await f.restart();
    // The restarted runner listens on a fresh loopback port; the pairing
    // cookie is host-scoped and still authenticates the new origin.
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Register your community")).toBeVisible();
    expect(await f.preparationCount()).toBe(1);
    const restartedState = await f.state();
    expect(restartedState.mediaStorage?.state).toBe("saved");
    expect(restartedState.mediaStorage?.generation).toBe(1);
    expect((await page.content()).includes("token-alpha")).toBe(false);

    await initiateWindow("Approve");
    await expect(page.getByText("Approval didn’t finish. Try again.", { exact: true })).toBeVisible();
    expect((await f.state()).controllerAuthorized).toBe(false);
    changeAfterSign=true;
    await initiateWindow("Approve");
    await expect(page.getByText("Approve with the wallet you connected.", { exact: true })).toBeVisible();
    await shot("wrong-wallet");
    expect((await f.state()).controllerAuthorized).toBe(false);
    accountChanged=false;
    await initiateWindow("Approve");

    // Preparing the install runs on its own; the install approval follows.
    await expect(heading("Install on this server")).toBeVisible();
    await expect(page.getByText("Approval 2 of 3", { exact: true })).toBeVisible();
    await expect(page.getByText("Installs your community on this server.", { exact: true })).toBeVisible();
    await layout("install-approve");
    await shot("install-approve");
    const broadcastsBeforeRegistration = f.broadcasts();
    await initiateWindow("Approve");
    expect(signedTypes.filter((type) => type === "InstallationPlan")).toHaveLength(1);
    // The first apply fails after the signing window closes.
    await expect.poll(async () => {
      const state = await f.state();
      return state.installationApproved && !state.busy;
    }).toBe(true);
    expect(f.broadcasts()).toBe(broadcastsBeforeRegistration);
    expect(f.applies()).toBe(1);
    // The apply's outcome is unknown. A reopen only observes: the host shows
    // the plan prepared, so setup stops, and a second reopen still sends no
    // install. Only Try again sends the approved install again, without a
    // second signature.
    f.dropRedeemReply();
    const notConfirmed = async () => {
      await expect(page.locator("[data-reason]")).toHaveAttribute("data-reason", "Install was not confirmed.");
      expect(f.applies()).toBe(1);
      expect(f.broadcasts()).toBe(broadcastsBeforeRegistration);
      expect((await f.state()).installationUnconfirmed).toBe(true);
    };
    await page.reload();
    await notConfirmed();
    // A legacy paired client reading installation-status while the host still
    // reports prepared must not clear installationUnconfirmed or cause reload
    // to re-send install before explicit Try again.
    const legacyStatus = await f.send("installation-status", {});
    expect(legacyStatus.observation?.state).toBe("prepared");
    expect(legacyStatus.installationUnconfirmed).toBe(true);
    await page.reload();
    await notConfirmed();
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => f.broadcasts()).toBe(broadcastsBeforeRegistration + 1);
    expect(f.applies()).toBe(2);
    // The redeem reached the service and only its reply was lost: a status
    // read finds the registration, and reopening sends no further redeem.
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(async () => (await f.state()).registrationRetryRequired).toBe(false);
    expect(f.redeemDeliveries()).toBe(1);
    await page.reload();
    await expect(heading("Registering your community")).toBeVisible();
    expect(f.redeemDeliveries()).toBe(1);
    expect(signedTypes.filter((type) => type === "InstallationPlan")).toHaveLength(1);
    await expect.poll(async () => (await f.state()).busy).toBe(false);

    // The pending registration is observed on this page with read-only
    // reconciles, with no further broadcast, until mining confirms it; no
    // reload is needed. No gas top-up is offered in this policy, and owner
    // publishing defaults to the connected wallet. A lost attachment reply
    // stops setup until the retained attachment reconciles.
    await expect(heading("Registering your community")).toBeVisible();
    const reconcilePosts = () =>
      requests.filter((r) => r.path === "/api/web2/reconcile" && r.method === "POST").length;
    const observed = reconcilePosts();
    await expect.poll(reconcilePosts, { timeout: 15000 }).toBeGreaterThanOrEqual(observed + 2);
    expect(f.broadcasts()).toBe(broadcastsBeforeRegistration + 1);
    f.loseAttachmentReply("before");
    await f.mine();
    await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15000 });
    expect(f.broadcasts()).toBe(broadcastsBeforeRegistration + 1);
    await expect(page.getByText("Approval 3 of 3", { exact: true })).toBeVisible();
    await expect(page.getByText("Lets this server publish your songs.", { exact: true })).toBeVisible();
    await layout("publish-approve");

    // Storage stays reachable from the step list after enrollment and
    // installation: rotating the key returns to the same approval without
    // redoing any step.
    await steps.getByRole("button", { name: "Storage", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    f.filebase.accepted.set("token-beta", 5);
    await page.getByLabel("Filebase key").fill("token-beta");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Turn on publishing")).toBeVisible();
    expect((await f.state()).mediaStorage?.generation).toBe(2);
    expect(await f.preparationCount()).toBe(1);
    await page.getByRole("button", { name: "Review limits" }).click();
    await initiateWindow("Approve");
    await expect(heading("Setup stopped")).toBeVisible();
    await shot("stopped");
    await expect(stopped).toHaveAttribute("data-reason", "The managed service has not confirmed this exact grant admission. Reconcile the retained attachment before retrying.");
    expect((await f.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(f.prepareInput.controller.toLowerCase());
    const acceptedBefore=JSON.parse(await readFile(f.signingJournal,"utf8")).accepted;
    expect(acceptedBefore).not.toBeNull();

    // At 390x844, reload reconciles the retained attachment, then attaches on
    // its own. Gate the attach POST to prove the wait stays in view while it
    // is in flight, then releases cleanly to live.
    await page.setViewportSize({ width: 390, height: 844 });
    let enteredAttach!: () => void;
    let releaseAttach!: () => void;
    const attachEntered = new Promise<void>((r) => {
      enteredAttach = r;
    });
    const attachGate = new Promise<void>((r) => {
      releaseAttach = r;
    });
    await page.route(
      "**/api/web2/publishing-attach",
      async (route) => {
        enteredAttach();
        await attachGate;
        await route.continue();
      },
      { times: 1 },
    );
    await page.reload();
    await attachEntered;
    await expect(heading("Turning on publishing")).toBeInViewport();
    await shot("activating-mobile");
    await expect(page.getByRole("button")).toHaveCount(0);
    releaseAttach();
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible();
    await shot("live-mobile");
    await expect(page.getByRole("link", { name: "Open community" })).toHaveAttribute("href", (await f.state()).selection!.origin);
    await page.setViewportSize({ width: 1280, height: 720 });
    expect(JSON.parse(await readFile(f.signingJournal,"utf8")).accepted).toEqual(acceptedBefore);
    expect(f.attachmentEffects()).toBe(1);
    expect(signedTypes).toEqual(["HostedEnrollment","HostedEnrollment","HostedEnrollment","InstallationPlan","OwnerPublishingAuthorization"]);
    const before = f.broadcasts();
    await page.reload();
    await expect(heading("Your community is live")).toBeVisible();
    expect(f.broadcasts()).toBe(before);

    // A lost reconcile reply while the server still awaits its hosted answer:
    // reads stay usable, a second mutation is refused, and the original
    // completes without another broadcast.
    const gate = f.holdNextStatus();
    let forwarded: Promise<unknown> = Promise.resolve();
    await page.route(
      "**/api/web2/reconcile",
      async (route) => {
        forwarded = route.fetch();
        void forwarded.catch(() => {});
        await gate.entered;
        await route.abort("failed");
      },
      { times: 1 },
    );
    const post = (action: string) =>
      page.evaluate(async (action) => {
        const state = await (await fetch("/api/web2/state", { cache: "no-store" })).json();
        const reply = await fetch("/api/web2/" + action, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Wizard-Token": state.csrf },
          body: JSON.stringify({ revision: state.view.revision }),
        }).catch(() => null);
        return reply ? reply.status : 0;
      }, action);
    expect(await post("reconcile")).toBe(0);
    await gate.entered;
    const during = await page.evaluate(async () => {
      const reply = await fetch("/api/web2/state", { cache: "no-store" });
      return { status: reply.status, busy: (await reply.json()).view.busy };
    });
    expect(during).toEqual({ status: 200, busy: true });
    expect(await post("reconcile")).not.toBe(200);
    gate.release();
    await forwarded;
    await expect.poll(async () => (await f.state()).busy).toBe(false);
    expect(f.broadcasts()).toBe(before);
    expect((await f.state()).observation?.state).toBe("running");
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    expect(
      requests.some((r) => r.path === "/api/web2/topup" && r.method === "POST"),
    ).toBe(false);
    expect(
      requests.some(
        (r) =>
          r.path.startsWith("/api/linux/namespace") ||
          r.path === "/api/secrets",
      ),
    ).toBe(false);
    await page.reload();
    await expect(heading("Your community is live")).toBeVisible();
    expect(await f.preparationCount()).toBe(1);
    expect(f.broadcasts()).toBe(before);
    await page.screenshot({
      path: info.outputPath("web2-automatic-registration.png"),
      fullPage: true,
    });
    await info.attach("public-enrollment.json", {
      body: JSON.stringify(await f.state()),
      contentType: "application/json",
    });
    await info.attach("requests.json", {
      body: JSON.stringify(requests),
      contentType: "application/json",
    });
    const artifact = await f.artifact("browser", await f.state());
    await info.attach("execution-evidence.json", {
      path: resolve(artifact),
      contentType: "application/json",
    });
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
