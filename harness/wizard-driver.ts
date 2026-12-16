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
} from "./wizard-driver-protocol.ts";
import { bindWizardBrowser, type PwContext } from "./wizard-driver-browser.ts";
import { runWizardDriverFlow, type DriverBrowserSession } from "./wizard-driver-flow.ts";
import { sendSanitizedNotification, type NotificationPayload } from "./wizard-driver-notify.ts";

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
    return await bindWizardBrowser(origin, context, async () => {
      try {
        await context?.close();
      } finally {
        await rm(profileDir, { recursive: true, force: true });
      }
    });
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
