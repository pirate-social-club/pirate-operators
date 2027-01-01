import { test, expect, type Page, type Response as PlaywrightResponse } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { startPairedOperator } from "../../../deploy/linux/bootstrap-local-target.ts";
import {
  attachInteractivePairingTerminal,
  OPERATOR_SESSION_TTL_MS,
  PAIRING_CODE_TTL_MS,
} from "../../../deploy/linux/paired-operator-session.ts";
import { availablePorts } from "../../../test/fixtures/linux-web2-installation.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { createManualClock } from "../../../test/fixtures/wizard-pairing.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { goLive, openSettings, settingsRow } from "./web2-live.ts";

const savedStorageKey = "filebase_fixture_saved_key";

async function checkMobileAndDesktopLayout(page: Page, label: string) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(setupLayoutProblems, { rail: false }), `${label} at ${width}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

function createForwardingRuntime(
  targetOrigin: string,
  authorization: { authorize(request: IncomingMessage, action: "read" | "write"): Promise<void> },
) {
  const target = new URL(targetOrigin);
  const targetPort = Number(target.port);
  const server = createServer((req, res) => {
    void (async () => {
      const action = req.method === "GET" || req.method === "HEAD" ? "read" : "write";
      await authorization.authorize(req, action);
      const forwardedHeaders: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: target.host,
        cookie: "wizard_fixture=paired",
      };
      delete forwardedHeaders["x-pirate-private-forwarder"];
      if (forwardedHeaders.origin) {
        forwardedHeaders.origin = targetOrigin;
      }
      const upstream = httpRequest(
        {
          hostname: target.hostname,
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: forwardedHeaders,
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      });
      req.on("error", () => upstream.destroy());
      req.pipe(upstream);
    })().catch(() => {
      if (!res.headersSent) {
        res
          .writeHead(403, { "Content-Type": "application/json" })
          .end('{"error":"operator_authorization_required"}');
      } else {
        res.destroy();
      }
    });
  });

  return {
    server,
    listen(port: number) {
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function requestFreshCodeFromTty(
  input: PassThrough & { isTTY?: boolean },
  output: PassThrough & { isTTY?: boolean },
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for fresh pairing code in TTY output: ${buffer}`));
    }, 5_000);
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const match = buffer.match(/Fresh private pairing code [^:]+:\s*([A-Za-z0-9_-]+)\r?\n/);
      if (match?.[1]) {
        cleanup();
        resolve(match[1]);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      output.off("data", onData);
    };
    output.on("data", onData);
    input.write("pair\n");
  });
}

async function assertClean403HtmlRecovery(
  page: Page,
  response: PlaywrightResponse,
  label: string,
  title = "Pairing code required",
) {
  expect(response.status(), `${label} HTTP status`).toBe(403);
  const headers = response.headers();
  expect(headers["content-type"], `${label} content-type`).toBe("text/html; charset=utf-8");
  expect(headers["cache-control"], `${label} cache-control`).toBe("no-store");
  expect(headers["referrer-policy"], `${label} referrer-policy`).toBe("same-origin");
  expect(
    Object.keys(headers).filter((name) => name.toLowerCase().startsWith("x-pirate-session-")),
    `${label} must not expose session headers`,
  ).toEqual([]);
  await expect(
    page.getByRole("heading", { level: 1, name: title, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Open pairing page", exact: true })).toHaveAttribute(
    "href",
    "/",
  );
  const bodyText = await page.locator("body").innerText();
  expect(bodyText, `${label} must not render raw JSON`).not.toContain(
    "operator_authorization_required",
  );
  await checkMobileAndDesktopLayout(page, label);
}

test.describe("Paired operator expiry and re-pair without site restart", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("recovers from 24-hour expired pairing code and 30-day session expiry against one continuous running install", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await page.clock.install();

    const nonceDirectory = await mkdtemp(join(tmpdir(), "wizard-pairing-browser-"));
    const f = await hostedWizardFixture({
      publishing: true,
      scriptedInstallation: true,
      telegram: false,
    });
    let paired: Awaited<ReturnType<typeof startPairedOperator>> | undefined;
    let detachTerminal: (() => void) | undefined;
    let terminalStopped = false;

    try {
      f.filebase.accepted.set(savedStorageKey, 3);
      await f.send("storage-save", {
        token: savedStorageKey,
        requestId: "b".repeat(32),
        baseGeneration: null,
      });
      await goLive(f);

      const appliesBefore = f.applies();
      const broadcastsBefore = f.broadcasts();

      const { clock, advance } = createManualClock();
      const [frontPort, innerPort] = await availablePorts(2) as [number, number];
      const pairingSecret = randomBytes(32);
      const initialCode = pairingSecret.toString("base64url");
      const issuedCodes = [initialCode];

      paired = await startPairedOperator({
        installationId: "web2-pairing-expiry-repair",
        frontPort,
        innerPort,
        setup: "linux-web2",
        pairingSecret,
        pairingNonceDirectory: nonceDirectory,
        clock,
        assertHeld: async () => {},
        createRuntime: async (authorization) => createForwardingRuntime(f.origin, authorization),
      });

      const ttyInput = new PassThrough() as PassThrough & { isTTY?: boolean };
      const ttyOutput = new PassThrough() as PassThrough & { isTTY?: boolean };
      ttyInput.isTTY = true;
      ttyOutput.isTTY = true;
      detachTerminal = attachInteractivePairingTerminal({
        input: ttyInput,
        output: ttyOutput,
        isStopped: () => terminalStopped,
        reissuePairing: () => paired!.reissuePairing(),
        onError: (error) => {
          throw error;
        },
      });

      const observedRequests: string[] = [];
      const apiReplies: string[] = [];
      page.on("request", (req) => {
        if (req.url().startsWith(paired!.origin)) {
          observedRequests.push(`${req.method()} ${new URL(req.url()).pathname}`);
        }
      });
      page.on("response", async (response) => {
        if (new URL(response.url()).pathname.startsWith("/api/web2/")) {
          apiReplies.push(await response.text().catch(() => ""));
        }
      });

      const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const openPairingLink = () => page.getByRole("link", { name: "Open pairing page", exact: true });
      const storageSection = page.locator("main");
      const session = page.locator("[data-session-remaining]");
      const daysLeft = async () => Number(await session.getAttribute("data-session-remaining")) / 86_400;

      // 1. Expired pairing code (>24 h) returns clean 403 HTML recovery page and recovers via TTY pair.
      await page.goto(paired.origin + "/");
      await expect(page.getByLabel("Code")).toBeVisible();
      await expect(button("Connect")).toBeVisible();

      advance(PAIRING_CODE_TTL_MS);
      await page.getByLabel("Code").fill(initialCode);
      const [expiredSubmitResponse] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/pair" && res.request().method() === "POST",
        ),
        button("Connect").click(),
      ]);
      await assertClean403HtmlRecovery(page, expiredSubmitResponse, "expired-pair-submit", "Code expired");

      // Clicking Open pairing page before typing pair keeps showing the clean 403 HTML recovery page.
      const [beforeFirstReissueResponse] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/" && res.request().method() === "GET",
        ),
        openPairingLink().click(),
      ]);
      await assertClean403HtmlRecovery(page, beforeFirstReissueResponse, "before-first-reissue", "Code expired");

      // Reissue via the private foreground TTY, re-open pairing form, and connect.
      const freshCode1 = await requestFreshCodeFromTty(ttyInput, ttyOutput);
      issuedCodes.push(freshCode1);
      await openPairingLink().click();
      await expect(page.getByLabel("Code")).toBeVisible();
      await page.getByLabel("Code").fill(freshCode1);
      await button("Connect").click();

      await expect(page).toHaveURL(paired.origin + "/?setup=linux-web2");
      await expect(heading("Check your community")).toBeVisible();
      await openSettings(page);
      await settingsRow(page, "Storage").click();
      await expect(storageSection).toContainText("Connected");
      await expect.poll(daysLeft).toBeCloseTo(30, 1);
      expect(f.applies()).toBe(appliesBefore);
      expect(f.broadcasts()).toBe(broadcastsBefore);

      // Capture the first paired session cookie before 30-day expiry.
      const cookiesBeforeExpiry = await context.cookies(paired.origin);
      const oldSessionCookie = cookiesBeforeExpiry.find(
        (cookie) => cookie.name === "pirate_operator_session",
      );
      expect(oldSessionCookie).toBeDefined();
      const oldCookieHeader = `${oldSessionCookie!.name}=${oldSessionCookie!.value}`;

      // 2. 30-day operator session expiry + re-pair against the same running install.
      // Playwright's clock cannot jump more than 2147483647 ms, about 24.8 days, at once.
      const half = OPERATOR_SESSION_TTL_MS / 2;
      advance(half);
      await page.clock.fastForward(half);
      await expect.poll(daysLeft).toBeCloseTo(15, 1);
      const requestsBeforeExpiry = observedRequests.length;
      advance(half);
      await page.clock.fastForward(half);

      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Reload to reconnect. If your session has expired, use a fresh setup link from this server.", { exact: true })).toBeVisible();
      await expect(button("Reload")).toBeVisible();
      await expect(session).toHaveCount(0);
      expect(observedRequests.length).toBe(requestsBeforeExpiry);
      await checkMobileAndDesktopLayout(page, "session-ended-after-30d");

      // Clicking Reload before typing pair returns the clean 403 HTML recovery page.
      const [expiredReloadResponse] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/" && res.request().method() === "GET",
        ),
        button("Reload").click(),
      ]);
      await assertClean403HtmlRecovery(page, expiredReloadResponse, "reload-before-second-reissue");

      // Old cookie against /api/web2/state must return clean 403 JSON.
      const expiredApiResponse = await fetch(paired.origin + "/api/web2/state", {
        headers: { Cookie: oldCookieHeader },
        signal: AbortSignal.timeout(5_000),
      });
      expect(expiredApiResponse.status).toBe(403);
      expect(expiredApiResponse.headers.get("content-type")).toBe("application/json");
      expect(await expiredApiResponse.text()).toBe('{"error":"operator_authorization_required"}');
      for (const name of expiredApiResponse.headers.keys()) {
        expect(name.toLowerCase().startsWith("x-pirate-session-")).toBe(false);
      }

      // Reissue on the same running TTY and re-pair back into the same live install.
      const freshCode2 = await requestFreshCodeFromTty(ttyInput, ttyOutput);
      issuedCodes.push(freshCode2);
      await openPairingLink().click();
      // This is also the page after a restart of the service. It must say what happened.
      await expect(page.getByText("your setup is saved")).toBeVisible();
      await expect(page.getByText("Ask the administrator of this server for it.")).toBeVisible();
      await expect(page.getByLabel("Code")).toBeVisible();
      await page.getByLabel("Code").fill(freshCode2);
      await button("Connect").click();

      await expect(page).toHaveURL(paired.origin + "/?setup=linux-web2");
      await expect(heading("Check your community")).toBeVisible();
      await openSettings(page);
      await expect.poll(daysLeft).toBeCloseTo(30, 1);
      await settingsRow(page, "Storage").click();
      await expect(storageSection).toContainText("Connected");

      // Confirm live storage checks still work after re-pair without restarting the install.
      f.filebase.accepted.set(savedStorageKey, 5);
      await storageSection.getByRole("button", { name: "Check again", exact: true }).click();
      await expect.poll(async () => (await f.state()).mediaStorage?.observation).toMatchObject({ outcome: "ok", pinCount: 5 });
      expect(f.applies()).toBe(appliesBefore);
      expect(f.broadcasts()).toBe(broadcastsBefore);
      await checkMobileAndDesktopLayout(page, "repaired-live-with-storage");

      // Verify zero pairing codes or storage keys leaked into DOM, browser storage, URL, or API state.
      const browserStorage = await page.evaluate(() =>
        JSON.stringify([{ ...sessionStorage }, { ...localStorage }, location.href]),
      );
      const inspected = [
        await page.content(),
        browserStorage,
        JSON.stringify(await f.state()),
        ...apiReplies,
      ].join("\n");
      for (const sensitive of [savedStorageKey, ...issuedCodes]) {
        expect(inspected.includes(sensitive)).toBe(false);
      }
    } finally {
      terminalStopped = true;
      detachTerminal?.();
      await Promise.allSettled([
        paired?.close(),
        f.close(),
        rm(nonceDirectory, { recursive: true, force: true }),
      ]);
    }
  });
});
