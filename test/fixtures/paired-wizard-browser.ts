// Linux lab only. Start an isolated browser with no network access outside
// the loopback Wizard. Run the production signing assets and wallet SDK.
// Only the SDK's account iframe and the external providers are fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sha256, type Hex } from "viem";
import type { Web2ActionView } from "../../apps/community-wizard/server/web2-setup.ts";
import { mossSigningPurpose, signingWire } from "../../apps/community-wizard/src/web2-moss-window.ts";
import type { StagingCall, StagingControllerKey } from "../../harness/staging-controller.ts";
import { type pairStagingWizard, type StagingWizardScope, stagingRequests } from "../../harness/staging-wizard.ts";
import { validateLoopbackOrigin } from "../../harness/wizard-driver-protocol.ts";
import { canonical, hashJson } from "../../packages/community/common.ts";
import {
  OPERATOR_SIGNING_CLOSURE_SCHEMA, OPERATOR_SIGNING_CONTENT_SECURITY_POLICY, SUPPORTED_SIGNING_PURPOSES,
} from "../../packages/community-setup/operator-signing-preflight.ts";
import { hostedInstallationOrigin } from "../../services/hosted-origin-issuer.ts";
import signingService, { operatorSigningClosureSha256 } from "../../services/managed-publishing-worker.ts";

const pkg = new URL("../../apps/community-wizard/", import.meta.url);
const requireWizard = createRequire(new URL("package.json", pkg));
const wallet = "https://account.megaeth.com";
const helper = "https://signing.activation.invalid";

export async function buildWizard(dist: string) {
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("node_modules/vite/bin/vite.js", pkg)),
    "build", "--outDir", dist, "--emptyOutDir",
  ], { cwd: pkg, maxBuffer: 4 * 1024 * 1024 });
  const paths = ["index.html", "moss-signing.html", ...(await readdir(join(dist, "assets"))).sort().map(f => "assets/" + f)];
  const bytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const files = await Promise.all(paths.map(async path => {
    const source = join(dist, path);
    const body = Uint8Array.from(await readFile(source));
    bytes.set(path === "moss-signing.html" ? "/operator-signing" : "/" + path, body);
    return { path, source, sha256: sha256(body).slice(2) };
  }));
  const profile = {
    schema: OPERATOR_SIGNING_CLOSURE_SCHEMA, origin: helper,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    files: [...bytes].filter(([p]) => p !== "/index.html").map(([path, body]) => ({
      path, sha256: sha256(body), contentType: path.endsWith(".js") ? "text/javascript" :
        path.endsWith(".css") ? "text/css" : "text/html",
    })).sort((a, b) => a.path < b.path ? -1 : 1),
  };
  const digest = operatorSigningClosureSha256(profile);
  const transport: typeof fetch = async (url, init) => {
    const req = new Request(url, init);
    assert.equal(new URL(req.url).origin, helper);
    return signingService.fetch(req as Parameters<typeof signingService.fetch>[0], {
      MANAGED_PUBLISHING_PROFILE: "operator-signing-only",
      OPERATOR_SIGNING_PROFILE_JSON: canonical(profile),
      ASSETS: {
        async fetch(request: Request) {
          const body = bytes.get(new URL(request.url).pathname);
          return body ? new Response(body) : new Response(null, { status: 404 });
        },
      } as Fetcher,
    });
  };
  return { files, origin: helper, digest, transport };
}

interface Reply { url(): string; ok(): boolean; status(): number }
interface Route {
  request(): { url(): string; method(): string };
  abort(): Promise<void>;
  continue(): Promise<void>;
  fulfill(reply: { body: string | Buffer; status?: number; contentType?: string; headers?: Record<string, string> }): Promise<void>;
}
interface Binding {
  page: { url(): string; opener(): Promise<unknown>; mainFrame(): unknown };
  frame: { url(): string; parentFrame(): unknown };
}

export async function connectBrowser(input: {
  origin: string; code: string; assets: Awaited<ReturnType<typeof buildWizard>>;
  scope: StagingWizardScope; key: StagingControllerKey; storage: string; speech: string;
  cleanups: Array<() => Promise<void>>;
  named?: Awaited<ReturnType<typeof import("./paired-named-origin.ts").pairedNamedOrigin>>;
  bot?: { credential: string; username: string };
}) {
  const origin = validateLoopbackOrigin(input.origin);
  const { named } = input;
  if (named) {
    assert.equal(named.scope.zone, "hosted.example");
    assert.equal(named.scope.installation.id, input.scope.installationId);
    assert.equal(input.scope.origin, hostedInstallationOrigin(named.scope));
    assert.equal(named.count(), 0);
  } else {
    assert.equal(input.scope.origin, "https://community.activation.example");
  }
  assert.equal(input.scope.policy.serviceOrigin, "https://registrar.activation.invalid");
  const signer = stagingRequests(input.scope, input.key);
  const { chromium } = requireWizard("playwright");
  const browser = await chromium.launch({
    headless: true, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const close = async () => { if (browser.isConnected()) await browser.close(); };
  input.cleanups.push(close);
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const opener = helper + "/operator-signing?openerOrigin=" + encodeURIComponent(origin);
  const api = origin + "/api/web2/";
  const state = async () => {
    const reply = await context.request.get(api + "state", { maxRedirects: 0 });
    assert.equal(reply.status(), 200);
    return await reply.json() as { view: Web2ActionView; csrf: string };
  };
  const operator: Awaited<ReturnType<typeof pairStagingWizard>> = {
    async state() { return (await state()).view; },
    // Only the premature activation refusal is requested directly. Every
    // successful operation must be sent by the page itself.
    async send(action, payload = {}) {
      assert.equal(action, "activation-prepare");
      const { view, csrf } = await state();
      assert.equal(view.publishing, null);
      const reply = await context.request.post(api + action, {
        maxRedirects: 0, headers: { origin, "x-wizard-token": csrf },
        data: { ...payload, revision: view.revision },
      });
      const result = await reply.json();
      if (!reply.ok()) {
        // The deliberate refusal from this second client advances the
        // journal. Prove a reload resumes publishing without signing again.
        assert.equal(result.code, "web2_publishing_attachment_required");
        assert.ok((await state()).view.revision > view.revision);
        await page.reload();
        await page.getByRole("heading", { name: "Turn on publishing", exact: true }).waitFor();
        throw Error(result.code);
      }
      return result.view;
    },
  };

  const penpal = await readFile(new URL("node_modules/penpal/dist/penpal.mjs", pkg), "utf8");
  const frameUrl = wallet + "/?network=testnet&logging=error";
  let unexpected = 0;
  await context.route("**/*", async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    const deny = () => { unexpected++; return route.abort(); };
    if (route.request().method() !== "GET") return deny();
    if (url.origin === helper) {
      const res = await input.assets.transport(url);
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    }
    if (url.href !== frameUrl && url.href !== wallet + "/penpal.mjs") return deny();
    if (url.pathname === "/penpal.mjs") return route.fulfill({ body: penpal, contentType: "text/javascript" });
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
      import { connect, WindowMessenger } from "/penpal.mjs";
      const account = () => ({ status:"connected", network:"testnet", address:${JSON.stringify(input.scope.controller)} });
      const connection = connect({ messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(helper)}]}),
        methods:{ status:account, connect:()=>window.fixtureApproval("connect"), signData:({data})=>window.fixtureApproval("typed",data),
          callContract:calls=>window.fixtureApproval("batch",calls) } });
      const remote = await connection.promise;
      await remote.ready();
    </script>` });
  });

  const signed: string[] = [];
  let opened = 0;
  type Relay = (calls: StagingCall[]) => Promise<Hex>;
  let relay: Relay | undefined;
  let sent: Hex | undefined;
  let failure: unknown;
  page.on("popup", () => { opened++; });
  await context.exposeBinding("fixtureApproval", async (source: Binding, kind: string, data: unknown) => {
    try {
      assert.equal(source.frame.url(), frameUrl);
      assert.equal(source.frame.parentFrame(), source.page.mainFrame());
      assert.equal(source.page.url(), opener);
      assert.ok((await source.page.opener()) === page);
      if (kind === "connect") return { status: "connected", network: "testnet", address: input.scope.controller };
      const view = await operator.state();
      if (named) {
        assert.equal(view.dns, null);
        assert.deepEqual(view.communityAddress, named.address);
        assert.deepEqual(view.supportedCommunityAddresses, [named.address.kind]);
        assert.equal(view.selection?.origin, named.origin);
        assert.equal(view.selection?.controller, input.scope.controller);
        assert.equal(named.count(), 1);
      }
      if (kind === "batch") {
        assert.ok(relay && !sent);
        const send = relay;
        relay = undefined;
        const { calls } = await signer.activation(view);
        assert.equal(canonical(data), canonical(calls.map(c => ({ address: c.target, data: c.data, value: "0" }))));
        sent = await send(calls);
        return { status: "approved", receipt: { transactionHash: sent } };
      }
      assert.equal(kind, "typed");
      const wire = signingWire(data);
      const purpose = mossSigningPurpose(wire, input.scope.controller);
      const expected = purpose === "enrollment" ? view.challenge :
        purpose === "installation-plan" ? view.installationChallenge : view.publishing?.typedData;
      assert.equal(hashJson(wire), hashJson(expected));
      assert.equal(purpose, ["enrollment", "installation-plan", "owner-authorization"][signed.length]);
      signed.push(purpose);
      return { status: "success", signature: await signer.sign(view, purpose) };
    } catch (err) {
      failure = err;
      return { status: "cancelled" };
    }
  });

  const responses = new Map<string, Reply>();
  const counts = new Map<string, number>();
  page.on("response", (r: Reply) => {
    if (!r.url().startsWith(api)) return;
    const action = r.url().slice(api.length);
    if (action === "state") return;
    counts.set(action, (counts.get(action) ?? 0) + 1);
    responses.set(action, r);
    console.log(JSON.stringify({ event: "paired-wizard-browser-action", action, status: r.status() }));
  });
  const observed = async (action: string) => {
    const deadline = Date.now() + 120_000;
    while (!responses.has(action)) {
      if (failure) throw failure;
      assert.equal(unexpected, 0, "unexpected_nonfixture_request");
      if (Date.now() > deadline || await page.getByRole("alert").first().isVisible()) {
        const heading = await page.getByRole("heading", { level: 1 }).first().textContent({ timeout: 2000 }).catch(() => "");
        throw Error("wizard_action_missing " + action + " at " + heading);
      }
      await new Promise(r => setTimeout(r, 100));
    }
    if (failure) throw failure;
    const reply = responses.get(action)!;
    assert.equal(reply.ok(), true, "wizard_" + action + "_refused_" + reply.status());
    assert.equal(counts.get(action), 1);
    // The SPA can navigate before Chromium will return the response body.
    // Read the authenticated server snapshot, including completed auto steps.
    return operator.state();
  };
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const click = async (action: string, button: string) => {
    await press(button);
    return observed(action);
  };
  await page.goto(origin);
  await page.getByLabel("Code").fill(input.code);
  await press("Connect");
  await page.waitForURL(origin + "/?setup=linux-web2");
  if (named) {
    await page.getByLabel("Community name").fill(input.scope.name);
    const identity = await click("identity-save", "Continue");
    assert.equal(identity.dns, null);
    assert.deepEqual(identity.supportedCommunityAddresses, [named.address.kind]);
  }
  await page.getByLabel("Filebase key").first().fill(input.storage);
  assert.equal((await click("storage-save", "Save")).mediaStorage?.state, "saved");
  if (named) {
    await page.getByRole("heading", { name: "Domains", exact: true }).waitFor();
    const ens = named.address.kind === "ens";
    const label = ens ? "ENS name" : "Handshake TLD";
    for (const name of ["Add Web2 domain", ens ? "Add Handshake TLD" : "Add ENS name"]) {
      assert.equal(await page.getByRole("button", { name, exact: true }).count(), 0);
    }
    await press("Add " + label);
    await page.getByLabel(label).fill(named.address.name);
    await press("Continue");
    await page.getByText(named.address.name, { exact: true }).waitFor();
    await page.getByText("Not verified yet").waitFor();
    assert.equal(named.count(), 0);
    await press("Continue");
  }
  await page.getByLabel("ElevenLabs key").first().fill(input.speech);
  assert.equal((await click("speech-save", "Save")).speechCredential?.state, "saved");
  await observed("signing-preflight");
  signer.ready(await operator.state());

  return {
    operator, observed, click, close,
    async activate(send: Relay) {
      assert.ok(!sent && !relay);
      relay = send;
      const view = await click("activation-confirm", "Approve");
      if (input.bot) {
        await page.getByRole("heading", { name: "Connect Telegram", exact: true }).waitFor();
        const field = page.getByLabel("Bot token");
        assert.equal(await field.getAttribute("type"), "password");
        await field.fill(input.bot.credential);
        const connected = await click("telegram-connect", "Save");
        assert.equal(connected.telegram?.state, "connected");
        assert.equal(connected.telegram?.username, "@" + input.bot.username);
        await page.getByRole("heading", { name: "Check your community", exact: true }).waitFor();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await page.getByRole("button", { name: new RegExp("^Telegram.*" + input.bot.username) }).waitFor();
        assert.ok(!(await page.content()).includes(input.bot.credential));
        await page.getByRole("button", { name: "Back", exact: true }).click();
      }
      await page.getByRole("heading", { name: "Check your community", exact: true }).waitFor();
      assert.equal(await page.getByRole("heading", { name: "Your community is live", exact: true }).count(), 0);
      if (failure) throw failure;
      assert.equal(unexpected, 0, "unexpected_nonfixture_request");
      assert.equal(opened, 5);
      assert.ok(sent);
      assert.equal(view.activation?.transactionHash, sent);
      assert.equal(view.activation?.confirmedOnChain, true);
      assert.equal(view.activation?.pending, false);
      assert.equal(view.activation?.live, true);
      assert.deepEqual(signed, ["enrollment", "installation-plan", "owner-authorization"]);
      const expected = [
        "storage-save", "speech-save", "signing-preflight", "prepare", "authorize", "installation-prepare",
        "install", "publishing-prepare", "publishing-authorize", "publishing-attach", "activation-prepare", "activation-confirm",
      ];
      if (named) expected.unshift("identity-save");
      if (input.bot) expected.push("telegram-connect");
      assert.deepEqual([...counts.keys()], expected);
      for (const action of expected) {
        // The public helper preflight can run again after a page reload.
        if (action === "signing-preflight" && counts.get(action) === 2) continue;
        assert.equal(counts.get(action), 1, action);
      }
      console.log(JSON.stringify({ event: "paired-wizard-browser-checkpoint", opened, signed, transactionHash: sent }));
      return { view, transactionHash: sent };
    },
  };
}
