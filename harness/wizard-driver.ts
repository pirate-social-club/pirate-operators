#!/usr/bin/env node
/**
 * Headed staging Wizard driver. Install the Wizard app dependencies and its Playwright Chromium.
 * Pipe private JSON with pairingCode and mode. Never use command arguments or shell history for inputs.
 * Fresh mode takes communityName, domain, filebaseKey, elevenLabsKey and optional telegram.skip or
 * telegram.botToken. The operating agent manages DNS externally. The owner approves native prompts.
 * Use a new private 0700 handoffDirectory. At each hold inspect STEP.json
 * there and atomically supply STEP-ready.json (0600) with the event checkpoint.
 * dns confirms the requested TXT and A records. enrollment and registration
 * add report from arm-service and disarm respectively. Reconcile and disarm on
 * interruption. Only delivery (exit 5) permits managed deploy. Stop both host
 * processes, verify lease release, deliver, then start agent before service.
 * Resume with a new pairingCode, mode resume, the same handoffDirectory, the
 * delivery checkpoint and reviewed managed commitment. delivery-ready.json
 * carries the stop handback, seal and delivery outputs, verified restart and
 * scope. health-ready.json echoes scope with the attach and health outputs.
 * See wizard-driver-handoff.ts for the operator attestations and field checks.
 * Returning mode takes only upgradeHandoff with confirmed=true and expectedCommunityId following
 * independent boot, identity, activation, session and post checks. Only a verified host without
 * practice support may use upgradeHandoff.expectPractice=false. It makes no setup changes.
 * Stop the foreground Wizard service on handback. A blocked result requires operator reconciliation.
 * Usage: node harness/wizard-driver.ts --origin http://127.0.0.1:PORT [--sound]
 * Private JSON input is read from stdin only. Outputs sanitized JSONL events to stdout.
 */
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_PROMPT_TIMEOUT_MS,
  buildDriverEvent,
  exitCodeForReason,
  parseDriverArgs,
  parseDriverInput,
  validateExternalTmpdir,
  validateLoopbackOrigin,
  type BlockedReason,
  type DriverEvent,
  type DriverInput,
  type PairedStateSnapshot,
} from "./wizard-driver-protocol.ts";
import { createDriverPostGate } from "./wizard-driver-post.ts";
import { runWizardDriverFlow, type DriverBrowserSession } from "./wizard-driver-flow.ts";
import { sendSanitizedNotification, type NotificationPayload } from "./wizard-driver-notify.ts";

interface PwLocator {
  count(): Promise<number>;
  first(): PwLocator;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  click(options?: { timeout?: number }): Promise<void>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
}

interface PwApiResponse {
  dispose(): Promise<void>;
  ok(): boolean;
  status(): number;
  headers(): Record<string, string>;
  json(): Promise<unknown>;
}

interface PwRoute {
  request(): { method(): string; url(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface PwResponse {
  ok(): boolean;
  status(): number;
  url(): string;
  request(): { method(): string };
}

interface PwPage {
  url(): string;
  isClosed(): boolean;
  waitForURL(
    predicate: (url: URL) => boolean,
    options: { timeout: number; waitUntil: "commit" },
  ): Promise<void>;
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }): Promise<unknown>;
  locator(selector: string): PwLocator;
  getByLabel(text: string): PwLocator;
  getByRole(
    role: "heading" | "button",
    options?: { level?: number; name?: string; exact?: boolean },
  ): PwLocator;
  waitForLoadState(state?: "domcontentloaded" | "load", options?: { timeout?: number }): Promise<void>;
  waitForResponse(predicate: (res: PwResponse) => boolean, options?: { timeout?: number }): Promise<PwResponse>;
  waitForEvent(event: "popup", options?: { timeout?: number }): Promise<PwPage>;
}

interface PwContext {
  pages(): PwPage[];
  newPage(): Promise<PwPage>;
  route(url: string, handler: (route: PwRoute) => Promise<void>): Promise<void>;
  request: {
    get(url: string, options?: { timeout?: number; maxRedirects: number }): Promise<PwApiResponse>;
    post(url: string, options: { timeout: number; maxRedirects: number; headers: Record<string, string>;
      data: Record<string, unknown> }): Promise<PwApiResponse>;
  };
  close(): Promise<void>;
}

interface PwChromium {
  launchPersistentContext(
    userDataDir: string,
    options: {
      headless: false;
      serviceWorkers: "block";
      env: NodeJS.ProcessEnv;
      viewport: { width: number; height: number };
    },
  ): Promise<PwContext>;
}

function emitEvent(event: DriverEvent) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

async function readPrivateStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("invalid_stdin");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 65536) throw new Error("invalid_stdin");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function loadWizardPlaywright(): PwChromium {
  const wizardPkg = fileURLToPath(new URL("../apps/community-wizard/package.json", import.meta.url));
  const req = createRequire(wizardPkg);
  try {
    return req("@playwright/test").chromium;
  } catch {
    throw new Error("browser_unavailable");
  }
}

async function openIsolatedPlaywrightSession(
  origin: string,
  externalTmpdir: string,
): Promise<DriverBrowserSession> {
  const chromium = loadWizardPlaywright();
  const profileDir = await mkdtemp(join(externalTmpdir, "pirate-wizard-driver-profile-"));
  let context: PwContext | undefined;
  let allowPairOnce = true;
  const gate = createDriverPostGate();
  let verify: ((view: Record<string, any>, action: string) => boolean) | undefined;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      serviceWorkers: "block",
      env: {
        ...process.env,
        HOME: profileDir,
        XDG_CACHE_HOME: join(profileDir, "cache"),
        XDG_CONFIG_HOME: join(profileDir, "config"),
        XDG_DATA_HOME: join(profileDir, "data"),
      },
      viewport: { width: 1280, height: 860 },
    });
    // Block all mutating POSTs (including mount auto-effects during /pair redirect)
    // except a single POST /pair, until the current checkpoint is verified.
    await context.route(`${origin}/**`, async (route) => {
      const method = route.request().method();
      const pathname = new URL(route.request().url()).pathname;
      if (method === "GET" || method === "HEAD") {
        await route.continue();
        return;
      }
      if (method === "POST" && pathname === "/pair" && allowPairOnce) {
        allowPairOnce = false;
        await route.continue();
        return;
      }
      if (method === "POST" && pathname.startsWith("/api/web2/") && route.request().url() === origin + pathname) {
        const action = pathname.slice("/api/web2/".length);
        const allowed = await gate.permit(action, async () => {
          const state = await session.readState();
          if (!state.ok) return false;
          const view = state.snapshot.view as Record<string, any>;
          if (view.busy !== false || view.registrationRetryRequired !== false ||
              view.installationUnconfirmed !== false || !verify?.(view, action)) return false;
          if (action !== "reconcile") return true;
          const ops = view.enrollment?.operations;
          return view.enrollmentStep === "settle" && Array.isArray(ops) && ops.length === 1 &&
            ops[0].kind === "registration" && ops[0].state === "dispatched" && !!ops[0].transactionHash;
        }).catch(() => false);
        if (allowed) return route.continue();
      }
      await route.abort("blockedbyclient");
    });

    const page = context.pages()[0] ?? (await context.newPage());

    const assertPageOrigin = () => {
      if (new URL(page.url()).origin !== origin) throw new Error("invalid_origin");
    };
    let signingOrigin: string | null = null;
    let prompt: PwPage | null = null;
    async function postCheckpoint(action: "installation-observe" | "publishing-prepare", snapshot: PairedStateSnapshot) {
      assertPageOrigin();
      const { revision, selection } = snapshot.view;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
          !/^[a-f0-9]{64}$/.test(snapshot.csrf)) return false;
      const data = action === "installation-observe" ? { revision } :
        { revision, ownerWallet: (selection as { controller: string }).controller, rolesReviewed: true };
      const response = await context!.request.post(origin + "/api/web2/" + action, {
        timeout: 180_000, maxRedirects: 0, data,
        headers: { Origin: origin, "Content-Type": "application/json", "X-Wizard-Token": snapshot.csrf },
      });
      try { return response.ok(); }
      finally { await response.dispose(); }
    }

    const session: DriverBrowserSession = {
      allowMutations(scope, check) {
        gate.set(scope);
        verify = check;
      },
      activationHeld: gate.activationHeld,
      observeInstallation: snapshot => postCheckpoint("installation-observe", snapshot),
      preparePublishing: snapshot => postCheckpoint("publishing-prepare", snapshot),
      async goto(url: string) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      },
      async hasPairingForm() {
        assertPageOrigin();
        if (page.url() !== origin + "/") return false;
        const inputCount = await page.locator('form[action="/pair"] input[name="code"]').count();
        const btnCount = await page.getByRole("button", { name: "Connect", exact: true }).count();
        return inputCount > 0 && btnCount > 0;
      },
      async submitPairingCode(code: string) {
        await page.locator('form[action="/pair"] input[name="code"]').first().fill(code, { timeout: 10_000 });
        await page.getByRole("button", { name: "Connect", exact: true }).first().click({ timeout: 10_000 });
        await page.waitForLoadState("domcontentloaded", { timeout: 15_000 });
        return !(await page.locator('form[action="/pair"] input[name="code"]').count());
      },
      async readState() {
        assertPageOrigin();
        const res = await context!.request.get(`${origin}/api/web2/state`, {
          timeout: 10_000,
          maxRedirects: 0,
        });
        try {
          if (!res.ok()) return { ok: false as const, status: res.status() };
          const body = (await res.json()) as Record<string, unknown>;
          if (
            body.available !== true ||
            typeof body.csrf !== "string" ||
            !body.view ||
            typeof body.view !== "object"
          ) {
            return { ok: false as const, status: 500 };
          }
          const view = body.view as Record<string, unknown>;
          if (view.schema !== "pirate.web2-wizard-view/1") return { ok: false as const, status: 500 };
          signingOrigin = typeof view.signingOrigin === "string" ? view.signingOrigin : null;
          const remRaw = res.headers()["x-pirate-session-remaining-seconds"];
          const sessionRemainingSeconds = remRaw && /^\d+$/.test(remRaw) ? Number(remRaw) : undefined;
          const snapshot: PairedStateSnapshot = {
            csrf: body.csrf,
            view: body.view as Record<string, unknown>,
            sessionRemainingSeconds,
          };
          return { ok: true as const, snapshot };
        } finally {
          await res.dispose();
        }
      },
      async currentHeading() {
        const heading = page.getByRole("heading", { level: 1 });
        if ((await heading.count()) === 0) return null;
        const text = await heading.first().textContent({ timeout: 5_000 });
        return text?.trim() ?? null;
      },
      async hasStoppedAlert() {
        return (await page.locator('[data-reason], [role="alert"]').count()) > 0;
      },
      async fillField(label: string, value: string) {
        assertPageOrigin();
        await page.getByLabel(label).first().fill(value, { timeout: 10_000 });
      },
      async clickButton(label: string) {
        await page.getByRole("button", { name: label, exact: true }).first().click({ timeout: 10_000 });
      },
      async clickButtonAndWaitAction(label: string, action: string, timeoutMs: number) {
        const expectedUrl = `${origin}/api/web2/${action}`;
        const [res] = await Promise.all([
          page.waitForResponse((res) => res.request().method() === "POST" && res.url() === expectedUrl, {
            timeout: timeoutMs,
          }),
          page.getByRole("button", { name: label, exact: true }).click({ timeout: 10_000 }),
        ]);
        return { ok: res.ok(), status: res.status() };
      },
      async clickButtonAndWaitPopup(label: string, timeoutMs: number) {
        if (!signingOrigin || !signingOrigin.startsWith("https://")) return false;
        const deadline = Date.now() + timeoutMs;
        const [popup] = await Promise.all([
          page.waitForEvent("popup", { timeout: timeoutMs }).catch(() => null),
          page.getByRole("button", { name: label, exact: true }).click({ timeout: 10_000 }),
        ]);
        if (!popup || popup.isClosed()) return false;
        try {
          await popup.waitForURL(
            (url) => url.origin === signingOrigin && url.pathname === "/operator-signing",
            { timeout: Math.max(1, deadline - Date.now()), waitUntil: "commit" },
          );
          prompt = popup;
          return !popup.isClosed();
        } catch {
          return false;
        }
      },
      promptClosed: () => prompt?.isClosed() ?? false,
      async close() {
        try {
          await context?.close();
        } finally {
          await rm(profileDir, { recursive: true, force: true });
        }
      },
    };
    return session;
  } catch (error) {
    try {
      await context?.close();
    } catch {
      // Ignore cleanup failure when launch itself failed.
    }
    await rm(profileDir, { recursive: true, force: true });
    throw error;
  }
}

export interface RunWizardDriverOptions {
  origin: string;
  input: DriverInput;
  externalTmpdir: string;
  sound?: boolean;
  promptTimeoutMs?: number;
  stepTimeoutMs?: number;
  pollIntervalMs?: number;
  emit?: (event: DriverEvent) => void;
  notify?: (payload: NotificationPayload) => Promise<boolean>;
}

export async function runWizardDriver(options: RunWizardDriverOptions): Promise<number> {
  const emit = options.emit ?? emitEvent;
  const notify = options.notify ?? ((payload) => sendSanitizedNotification(payload));
  let browser: DriverBrowserSession | undefined;
  try {
    browser = await openIsolatedPlaywrightSession(
      validateLoopbackOrigin(options.origin),
      await validateExternalTmpdir(options.externalTmpdir),
    );
    const result = await runWizardDriverFlow({
      origin: options.origin,
      input: options.input,
      sound: options.sound ?? false,
      promptTimeoutMs: options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS,
      stepTimeoutMs: options.stepTimeoutMs ?? 960_000,
      pollIntervalMs: options.pollIntervalMs ?? 1_000,
      browser,
      emit,
      notify,
    });
    return result.exitCode;
  } catch (error) {
    const reason: BlockedReason =
      error instanceof Error && error.message === "browser_unavailable"
        ? "browser_unavailable"
        : "runtime_error";
    emit(buildDriverEvent({ event: "blocked", step: "startup", reason }));
    return exitCodeForReason(reason);
  } finally {
    await browser?.close();
  }
}

export async function runWizardDriverCli(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseDriverArgs(argv);
  } catch (error) {
    const reason: BlockedReason =
      error instanceof Error && error.message === "invalid_origin" ? "invalid_origin" : "invalid_arguments";
    emitEvent(buildDriverEvent({ event: "blocked", step: "startup", reason }));
    return exitCodeForReason(reason);
  }

  let input: DriverInput;
  try {
    input = parseDriverInput(await readPrivateStdin());
  } catch {
    emitEvent(buildDriverEvent({ event: "blocked", step: "startup", reason: "invalid_stdin" }));
    return exitCodeForReason("invalid_stdin");
  }

  let externalTmpdir: string;
  try {
    externalTmpdir = await validateExternalTmpdir(process.env.TMPDIR);
  } catch {
    emitEvent(buildDriverEvent({ event: "blocked", step: "startup", reason: "invalid_tmpdir" }));
    return exitCodeForReason("invalid_tmpdir");
  }

  emitEvent(buildDriverEvent({ event: "progress", step: "startup", classification: input.mode }));
  return runWizardDriver({
    origin: options.origin,
    input,
    externalTmpdir,
    sound: options.sound,
    promptTimeoutMs: options.promptTimeoutMs,
    stepTimeoutMs: options.stepTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
  });
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  // Playwright debug traces can contain field values.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  try {
    process.exitCode = await runWizardDriverCli(process.argv.slice(2));
  } catch {
    emitEvent(buildDriverEvent({ event: "blocked", step: "startup", reason: "runtime_error" }));
    process.exitCode = 1;
  }
}
