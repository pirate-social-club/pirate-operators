// Rendered /operator-signing browser test with fake Penpal MOSS SDK through
// the real central site-evidence login, logout, and issuer verification path.
// Mock-only wallet and network; zero live RPC, servers, or real signing.
import { test, expect } from "@playwright/test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData, type Address, type Hex, type TypedDataDefinition } from "viem";
import { canonicalDigest, signRecord, verifyRecord } from "../../../deploy/linux/installed-records.ts";
import { verifyLoginOffline } from "../../../harness/login-verifier.ts";
import { hashJson } from "../../../packages/community/common.ts";
import {
  createSiteIssuer,
  siteEvidenceLoginRoute,
  siteEvidenceLogoutRoute,
  type SiteLogin,
  type SiteLoginRouteSource,
  type SiteRequest,
} from "../../../central/site-evidence/issuer.ts";
import { MOSS_WINDOW_PROTOCOL } from "../src/web2-moss-window.ts";
import {
  SITE_LOGIN_REQUEST_SCHEMA,
  SITE_LOGIN_SCOPE,
  siteLoginRequestDigest,
  type SiteLoginRequestData,
} from "../src/web2-site-login.ts";

const SIGNING_ORIGIN = "https://signing.fixture.example";
const SITE_ORIGIN = "https://community.example";
const AUDIENCE = "https://service.example";
const SOURCE_HEAD = "a".repeat(40);
const SHIPMENT_SHA = "b".repeat(64);

const pair = generateKeyPairSync("ed25519");
const key = pair.privateKey.export({ type: "pkcs8", format: "der" });
const trust = {
  keyId: "central-service",
  spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
};
const release = {
  network: "testnet",
  audience: AUDIENCE,
  sourceHead: SOURCE_HEAD,
  shipmentSha256: SHIPMENT_SHA,
  trust,
};

const INSTALLER_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Local installer fixture</title></head><body>
<button id="send" type="button">Open signing window</button>
<pre id="out"></pre>
<script>
const out = document.querySelector('#out');
window.__nextRequest = null;
window.__lastResponse = null;
document.querySelector('#send').onclick = () => {
  const req = window.__nextRequest;
  const signingOrigin = window.__signingOrigin;
  const url = signingOrigin + '/operator-signing?openerOrigin=' + encodeURIComponent(window.location.origin);
  const popup = window.open(url, '_blank', 'popup,width=520,height=760');
  window.__popup = popup;
  let sent = false;
  let done = false;
  const onMessage = (event) => {
    if (done || event.source !== popup || event.origin !== signingOrigin) return;
    const v = event.data;
    if (v?.protocol !== '${MOSS_WINDOW_PROTOCOL}') return;
    if (v.kind === 'ready' && !sent) {
      sent = true;
      popup.postMessage(req, signingOrigin);
      return;
    }
    if (sent && v.kind === 'response' && v.channel === req.channel) {
      done = true;
      window.removeEventListener('message', onMessage);
      window.__lastResponse = v;
      out.textContent = JSON.stringify(v);
      popup.close();
    }
  };
  window.addEventListener('message', onMessage);
};
</script></body></html>`;

test("rendered /operator-signing window completes site-login, renewal, logout, Wizard continuity, and refuses tampered requests", async ({ page, context }, info) => {
  test.setTimeout(90_000);
  const controllerAccount = privateKeyToAccount(generatePrivateKey());
  const otherAccount = privateKeyToAccount(generatePrivateKey());
  const controller = controllerAccount.address.toLowerCase() as Address;

  const installerServer = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(INSTALLER_HTML);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => installerServer.listen(0, "127.0.0.1", resolve));
  const { port } = installerServer.address() as AddressInfo;
  const openerOrigin = `http://localhost:${port}`;

  let signMessageCalls = 0;
  let switchAfterSign = false;
  let switchedAccount = false;
  let holdSign = false;
  let releaseSign: () => void = () => {};

  try {
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    await context.exposeBinding("fixtureConnect", async (_, req?: { address?: string }) => {
      const addr = switchedAccount ? otherAccount.address : controllerAccount.address;
      if (req?.address && req.address.toLowerCase() !== addr.toLowerCase()) {
        return { status: "connected", network: "testnet", address: addr };
      }
      return { status: "connected", network: "testnet", address: addr };
    });
    await context.exposeBinding("fixtureSignMessage", async (_, message: string) => {
      signMessageCalls++;
      if (holdSign) {
        await new Promise<void>((resolve) => {
          releaseSign = resolve;
        });
      }
      const signature = await controllerAccount.signMessage({ message });
      if (switchAfterSign) switchedAccount = true;
      return { status: "success", signature };
    });
    await context.exposeBinding("fixtureSignData", async (_, data: unknown) => {
      const typed = data as TypedDataDefinition;
      const signature = await controllerAccount.signTypedData(typed);
      return { status: "success", signature };
    });

    await context.route(SIGNING_ORIGIN + "/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
      if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) {
        return route.fulfill({ status: 404 });
      }
      await route.fulfill({
        contentType: file.endsWith(".html")
          ? "text/html"
          : file.endsWith(".css")
            ? "text/css"
            : "text/javascript",
        headers: {
          "referrer-policy": "strict-origin",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "cross-origin-opener-policy": "unsafe-none",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "permissions-policy":
            'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
        },
        body: await readFile(new URL("../dist/" + file, import.meta.url)),
      });
    });

    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        return route.fulfill({ contentType: "text/javascript", body: penpal });
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script type="module">
          import { connect, WindowMessenger } from '/fixture-penpal.mjs';
          const account = { status: 'connected', network: 'testnet', address: ${JSON.stringify(controllerAccount.address)} };
          const c = connect({
            messenger: new WindowMessenger({ remoteWindow: parent, allowedOrigins: [${JSON.stringify(SIGNING_ORIGIN)}] }),
            methods: {
              status: () => account,
              connect: (req) => window.fixtureConnect(req),
              signMessage: (msg) => window.fixtureSignMessage(msg),
              signData: ({ data }) => window.fixtureSignData(data),
            },
          });
          const remote = await c.promise;
          await remote.ready();
        </script>`,
      });
    });

    await page.goto(openerOrigin + "/");

    async function invokeWindow(requestPayload: Record<string, unknown>, options?: { keepOpen?: boolean }) {
      await page.evaluate(
        ({ req, signingOrigin }) => {
          (window as unknown as { __nextRequest: unknown; __signingOrigin: string; __lastResponse: unknown }).__nextRequest = req;
          (window as unknown as { __signingOrigin: string }).__signingOrigin = signingOrigin;
          (window as unknown as { __lastResponse: unknown }).__lastResponse = null;
        },
        { req: requestPayload, signingOrigin: SIGNING_ORIGIN },
      );
      const popupPromise = page.waitForEvent("popup");
      await page.locator("#send").click();
      const popup = await popupPromise;
      if (options?.keepOpen) return { popup, response: null as Record<string, unknown> | null };
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __lastResponse: unknown }).__lastResponse))
        .not.toBeNull();
      const response = (await page.evaluate(
        () => (window as unknown as { __lastResponse: Record<string, unknown> }).__lastResponse,
      )) as Record<string, unknown>;
      return { popup, response };
    }

    const stored = new Map<string, SiteLogin & { origin: string; revoked: boolean }>();
    const source: SiteLoginRouteSource = {
      release,
      verifyLogin: verifyLoginOffline,
      async saveLogin(record) {
        stored.set(record.requestSha256, { ...record, revoked: false });
      },
      async readLogin(requestSha256) {
        const row = stored.get(requestSha256);
        return row && !row.revoked ? row : null;
      },
      async readLoginState(requestSha256) {
        return stored.get(requestSha256) ?? null;
      },
      async revokeLogin(requestSha256) {
        const row = stored.get(requestSha256);
        if (row) stored.set(requestSha256, { ...row, revoked: true });
      },
    };

    const siteRequest: SiteRequest = {
      schema: "pirate.web2-site-request/1",
      chainId: 6343,
      audience: AUDIENCE,
      nonce: randomBytes(32).toString("hex"),
      origin: SITE_ORIGIN,
      hostnameMode: "web2",
      installationId: randomBytes(16).toString("hex"),
      shipmentSha256: SHIPMENT_SHA,
      uid: 1000,
      service: `${AUDIENCE}/install/v1/${SOURCE_HEAD}`,
      draft: {
        hostname: "community.example",
        serverIpv4: "93.184.216.34",
        features: ["telegram"],
        comments: false,
      },
    };
    const requestSha256 = canonicalDigest(siteRequest);

    // 1. First-time login: visible origin shown while waiting, then verified by real siteEvidenceLoginRoute + createSiteIssuer.
    holdSign = true;
    const ch1 = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const loginData: SiteLoginRequestData = {
      schema: SITE_LOGIN_REQUEST_SCHEMA,
      scope: SITE_LOGIN_SCOPE,
      action: "login",
      stage: "draft",
      origin: SITE_ORIGIN,
      requestSha256,
      nonce: siteRequest.nonce,
    };
    const loginReq = {
      protocol: MOSS_WINDOW_PROTOCOL,
      kind: "request",
      channel: ch1,
      requestDigest: siteLoginRequestDigest({
        channel: ch1,
        openerOrigin,
        signingOrigin: SIGNING_ORIGIN,
        expectedController: null,
        data: loginData,
      }),
      purpose: "site-login",
      expectedController: null,
      network: "testnet",
      data: loginData,
    };
    const held = await invokeWindow(loginReq, { keepOpen: true });
    await expect(held.popup.locator("#status")).toHaveText(`Confirm sign-in for ${SITE_ORIGIN} in MOSS…`);
    await expect(held.popup.locator("pre")).toHaveCount(0);
    await expect(held.popup.getByRole("button")).toHaveCount(1);
    await expect.poll(() => signMessageCalls).toBe(1);
    holdSign = false;
    releaseSign();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __lastResponse: unknown }).__lastResponse))
      .not.toBeNull();
    const loginResp = (await page.evaluate(
      () => (window as unknown as { __lastResponse: Record<string, unknown> }).__lastResponse,
    )) as Record<string, unknown>;
    expect(loginResp.status).toBe("signed");
    expect(loginResp.address).toBe(controller);
    expect(loginResp.expiresAt).toBe((loginResp.issuedAt as number) + 300);

    const centralLogin = await siteEvidenceLoginRoute(
      new Request(`${AUDIENCE}/v1/site-evidence/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-site-login/1",
          request: siteRequest,
          controller: loginResp.address,
          issuedAt: loginResp.issuedAt,
          expiresAt: loginResp.expiresAt,
          signature: loginResp.signature,
        }),
      }),
      source,
    );
    expect(centralLogin.status).toBe(200);
    const challenges = (await centralLogin.json()) as {
      dns: { value: string };
      http: { value: string };
      https: { value: string };
    };

    // 2. Wait 1.1s so renewal has strictly greater integer issuedAt, then renew in pending stage.
    await page.waitForTimeout(1100);
    const ch2 = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const renewData: SiteLoginRequestData = { ...loginData, stage: "pending" };
    const { response: renewResp } = await invokeWindow({
      protocol: MOSS_WINDOW_PROTOCOL,
      kind: "request",
      channel: ch2,
      requestDigest: siteLoginRequestDigest({
        channel: ch2,
        openerOrigin,
        signingOrigin: SIGNING_ORIGIN,
        expectedController: controller,
        data: renewData,
      }),
      purpose: "site-login",
      expectedController: controller,
      network: "testnet",
      data: renewData,
    });
    expect(renewResp!.status).toBe("signed");
    expect(renewResp!.address).toBe(controller);
    const centralRenew = await siteEvidenceLoginRoute(
      new Request(`${AUDIENCE}/v1/site-evidence/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-site-login/1",
          request: siteRequest,
          controller: renewResp!.address,
          issuedAt: renewResp!.issuedAt,
          expiresAt: renewResp!.expiresAt,
          signature: renewResp!.signature,
        }),
      }),
      source,
    );
    expect(centralRenew.status).toBe(200);

    const nowSec = Math.floor(Date.now() / 1000);
    const issue = createSiteIssuer(release, {
      currentLogin: async (id) => source.readLogin(id),
      verifyLogin: verifyLoginOffline,
      dns: async (id) =>
        id === requestSha256
          ? {
              requestSha256,
              hostname: siteRequest.draft.hostname,
              observedAt: nowSec,
              expiresAt: nowSec + 120,
              addresses: [siteRequest.draft.serverIpv4],
              txt: challenges.dns.value,
            }
          : null,
      reachability: async (id) =>
        id === requestSha256
          ? {
              requestSha256,
              hostname: siteRequest.draft.hostname,
              observedAt: nowSec,
              expiresAt: nowSec + 120,
              peerIpv4: siteRequest.draft.serverIpv4,
              http: challenges.http.value,
              https: challenges.https.value,
            }
          : null,
      sign: (body) => signRecord(body, trust, key),
    });
    const evidence = verifyRecord(await issue(siteRequest), trust);
    expect(evidence.controller).toBe(controller);

    // 3. Same controller succeeds on Wizard EIP-712 OwnerPublishingAuthorization through the exact same /operator-signing page.
    const typedData: TypedDataDefinition = {
      domain: {
        name: "Pirate Owner Publishing Authorization",
        version: "2",
        chainId: 6343,
        verifyingContract: "0x1111111111111111111111111111111111111111",
      },
      primaryType: "OwnerPublishingAuthorization",
      types: {
        OwnerPublishingAuthorization: [
          { name: "schema", type: "string" },
          { name: "communityId", type: "bytes32" },
          { name: "ownerWallet", type: "address" },
          { name: "policyVersion", type: "string" },
          { name: "policySha256", type: "bytes32" },
          { name: "validFrom", type: "uint64" },
          { name: "expiresAt", type: "uint64" },
        ],
      },
      message: {
        schema: "pirate.owner-publishing-authorization/2",
        communityId: ("0x" + "11".repeat(32)) as Hex,
        ownerWallet: controller,
        policyVersion: "v1",
        policySha256: ("0x" + "22".repeat(32)) as Hex,
        validFrom: String(nowSec),
        expiresAt: String(nowSec + 86400),
      },
    };
    const chWizard = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const { response: wizardResp } = await invokeWindow({
      protocol: MOSS_WINDOW_PROTOCOL,
      kind: "request",
      channel: chWizard,
      requestDigest: hashJson(typedData),
      purpose: "owner-authorization",
      expectedController: controller,
      network: "testnet",
      data: typedData,
    });
    expect(wizardResp!.status).toBe("signed");
    expect(
      await verifyTypedData({
        ...typedData,
        message: {
          ...typedData.message,
          validFrom: BigInt(nowSec),
          expiresAt: BigInt(nowSec + 86400),
        },
        address: controllerAccount.address,
        signature: wizardResp!.signature as Hex,
      }),
    ).toBe(true);

    // 4. Signed logout shows visible origin and revokes login in real siteEvidenceLogoutRoute.
    holdSign = true;
    const ch3 = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const logoutData: SiteLoginRequestData = {
      schema: SITE_LOGIN_REQUEST_SCHEMA,
      scope: SITE_LOGIN_SCOPE,
      action: "logout",
      stage: "draft",
      origin: SITE_ORIGIN,
      requestSha256,
    };
    const heldLogout = await invokeWindow(
      {
        protocol: MOSS_WINDOW_PROTOCOL,
        kind: "request",
        channel: ch3,
        requestDigest: siteLoginRequestDigest({
          channel: ch3,
          openerOrigin,
          signingOrigin: SIGNING_ORIGIN,
          expectedController: controller,
          data: logoutData,
        }),
        purpose: "site-login",
        expectedController: controller,
        network: "testnet",
        data: logoutData,
      },
      { keepOpen: true },
    );
    await expect(heldLogout.popup.locator("#status")).toHaveText(`Confirm sign-out for ${SITE_ORIGIN} in MOSS…`);
    holdSign = false;
    releaseSign();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __lastResponse: unknown }).__lastResponse))
      .not.toBeNull();
    const logoutResp = (await page.evaluate(
      () => (window as unknown as { __lastResponse: Record<string, unknown> }).__lastResponse,
    )) as Record<string, unknown>;
    expect(logoutResp.status).toBe("signed");
    const centralLogout = await siteEvidenceLogoutRoute(
      new Request(`${AUDIENCE}/v1/site-evidence/logout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: "pirate.web2-site-logout/1",
          requestSha256,
          controller: logoutResp.address,
          issuedAt: logoutResp.issuedAt,
          signature: logoutResp.signature,
        }),
      }),
      source,
    );
    expect(centralLogout.status).toBe(200);
    expect(await source.readLogin(requestSha256)).toBeNull();

    // 5. Negative: tampered request (raw message field) fails closed in the rendered popup without calling signMessage.
    const callsBeforeTampered = signMessageCalls;
    const chBad = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const badPopup = await invokeWindow(
      {
        protocol: MOSS_WINDOW_PROTOCOL,
        kind: "request",
        channel: chBad,
        requestDigest: ("0x" + "ef".repeat(32)) as Hex,
        purpose: "site-login",
        expectedController: null,
        network: "testnet",
        data: { ...loginData, message: "Sign arbitrary string" },
      },
      { keepOpen: true },
    );
    await expect(badPopup.popup.locator("#status")).toContainText("unavailable");
    expect(signMessageCalls).toBe(callsBeforeTampered);
    await badPopup.popup.close();

    // 6. Negative: Cancel during pending signMessage returns cancelled and drops late callback.
    holdSign = true;
    const chCancel = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const cancelHeld = await invokeWindow(
      {
        protocol: MOSS_WINDOW_PROTOCOL,
        kind: "request",
        channel: chCancel,
        requestDigest: siteLoginRequestDigest({
          channel: chCancel,
          openerOrigin,
          signingOrigin: SIGNING_ORIGIN,
          expectedController: null,
          data: loginData,
        }),
        purpose: "site-login",
        expectedController: null,
        network: "testnet",
        data: loginData,
      },
      { keepOpen: true },
    );
    await expect(cancelHeld.popup.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
    await cancelHeld.popup.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __lastResponse: Record<string, unknown> | null }).__lastResponse?.status))
      .toBe("cancelled");
    holdSign = false;
    releaseSign();

    // 7. Negative: account change after signMessage returns web2_wallet_account_changed.
    switchAfterSign = true;
    const chSwitch = ("0x" + randomBytes(32).toString("hex")) as Hex;
    const { response: switchResp } = await invokeWindow({
      protocol: MOSS_WINDOW_PROTOCOL,
      kind: "request",
      channel: chSwitch,
      requestDigest: siteLoginRequestDigest({
        channel: chSwitch,
        openerOrigin,
        signingOrigin: SIGNING_ORIGIN,
        expectedController: controller,
        data: loginData,
      }),
      purpose: "site-login",
      expectedController: controller,
      network: "testnet",
      data: loginData,
    });
    expect(switchResp!.status).toBe("error");
    expect(switchResp!.code).toBe("web2_wallet_account_changed");

    await info.attach("site-login-browser-evidence.json", {
      body: JSON.stringify({
        controller,
        siteOrigin: SITE_ORIGIN,
        firstLoginVerifiedByCentral: true,
        renewalVerifiedByCentral: true,
        siteEvidenceIssued: true,
        sameControllerWizardTypedDataVerified: true,
        logoutVerifiedByCentral: true,
        tamperedRequestRefused: true,
        cancelRefusedLateCallback: true,
        postSignAccountChangeRefused: true,
        scope: "offline rendered /operator-signing popup with fake Penpal MOSS SDK and real central verifier",
      }),
      contentType: "application/json",
    });
  } finally {
    await new Promise<void>((resolve) => installerServer.close(() => resolve()));
  }
});
