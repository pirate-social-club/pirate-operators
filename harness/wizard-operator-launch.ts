#!/usr/bin/env node
/**
 * One attended launch sitting in one fresh headed window on this desktop. The
 * guide is docs/self-hosting/wizard-operator-launch.md.
 *
 * It pairs a setup, fills the private fields, holds the wallet page while the
 * second full preflight runs, and then stops with Connect wallet enabled. The
 * owner alone works the setup tab from there. The tool holds before each
 * approval, and pairs the same tab once more after the service restart. Once
 * setup is finished, the publisher is funded and the main unit runs, it opens a
 * second tab on the launch site, where one song is posted after the owner signs
 * in. It never clicks Connect wallet, an approval or anything in a wallet.
 *
 * Usage: node harness/wizard-operator-launch.ts --origin http://127.0.0.1:PORT \
 *          --plan /abs/private/launch-plan.json --approval PLAN_SHA256
 *
 * --approval is the SHA-256 of the reviewed plan file, as sha256sum prints it.
 * The plan's fields are in wizard-operator-launch-plan.ts. The site, community,
 * publisher and installation come only from the signed host policy inside it.
 *
 * Pipe one private JSON object to stdin, from a secret source and not a saved
 * file: { "setup": { pairingCode, handoffDirectory, filebaseKey, elevenLabsKey },
 * "files": { mix, vocals, instrumental }, "preflightBundle", "tester": "on_hold" }.
 * All paths are absolute. Questions arrive as hold events and are answered with
 * harness/wizard-operator-answer.ts, which can also show the question that is
 * waiting if this output is lost.
 *
 * Only an untouched setup is accepted. There is no resume option, because a
 * saved setup can continue an approved installation as soon as it is paired.
 *
 * The ready event does not invite the owner. The operator finishes the checks in
 * the launch order first, and the reviewer gives every invitation.
 *
 * Before ready, any stop closes the window and removes the profile. After
 * ready, only a recorded ending removes it. Losing the window, the output or
 * this process keeps the profile on disk. Its path is in profile.json in the
 * handoff directory. After ready, SIGINT and SIGHUP are ignored. SIGTERM closes
 * the window and keeps the profile. Nothing can attach to a kept profile.
 *
 * Exit codes are 0 for a recorded ending, 2 for invalid input, 3 for a stop
 * before ready, 4 when the profile was kept, and 1 when cleanup failed.
 *
 * Chromium runs with its sandbox. A desktop that cannot provide one is refused
 * as browser_unavailable before the pairing code is used.
 */
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { OPERATOR_SESSION_TTL_MS } from "../deploy/linux/paired-operator-session.ts";
import { validateExternalTmpdir, validateLoopbackOrigin } from "./wizard-driver-protocol.ts";
import { LaunchStop, verifiedFiles, type LaunchDriveOptions } from "./wizard-operator-launch-drive.ts";
import { keepReviewedBundle, readLaunchPlan, type LaunchPlan } from "./wizard-operator-launch-plan.ts";
import { runLaunchSitting, type SittingContext } from "./wizard-operator-launch-sitting.ts";
import { secondPairing } from "./wizard-operator-pair-again.ts";
import {
  bindOperatorBrowser,
  OperatorRefusal,
  type OperatorContext,
  type OperatorReason,
  type OperatorSession,
} from "./wizard-operator-pair-browser.ts";
import {
  parseOperatorInput,
  runOperatorPairFlow,
  type OperatorEvent,
  type OperatorInput,
} from "./wizard-operator-pair-flow.ts";
import { readBundle, secondPreflight } from "./wizard-operator-pair-preflight.ts";
import { operatorQuestions } from "./wizard-operator-pair-record.ts";

// The desktop session only. Other variables may hold credentials.
const BROWSER_ENV = ["PATH", "LANG", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS"];

/**
 * Both provider keys are typed into this window. Chromium must not offer to save
 * or check them, or cover the page with that prompt. Refuses a used profile.
 */
async function disablePasswordPrompts(profile: string) {
  await mkdir(join(profile, "Default"), { mode: 0o700 });
  await writeFile(join(profile, "Default", "Preferences"), JSON.stringify({
    credentials_enable_service: false,
    profile: { password_manager_enabled: false, password_manager_leak_detection: false },
  }), { mode: 0o600, flag: "wx" });
}

async function launchBrowser(profile: string): Promise<OperatorContext & SittingContext> {
  let chromium;
  try {
    chromium = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test").chromium;
  } catch {
    throw new OperatorRefusal("browser_unavailable");
  }
  const env = Object.fromEntries(BROWSER_ENV.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  try {
    await disablePasswordPrompts(profile);
    return await chromium.launchPersistentContext(profile, {
      headless: false,
      // Playwright disables the sandbox unless asked. Never fall back without it.
      chromiumSandbox: true,
      serviceWorkers: "block",
      viewport: null,
      // This process owns disposal and decides whether the profile is kept.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      env: { ...env, HOME: profile, XDG_CACHE_HOME: join(profile, "cache"),
        XDG_CONFIG_HOME: join(profile, "config"), XDG_DATA_HOME: join(profile, "data") },
    });
  } catch {
    throw new OperatorRefusal("browser_unavailable");
  }
}

export interface LaunchInput {
  setup: OperatorInput;
  files: LaunchDriveOptions["files"];
  preflightBundle: string;
  /** This release has no learner review. The field states that on purpose. */
  tester: "on_hold";
}

const PRIVATE_FIELDS = ["pairingCode", "handoffDirectory", "filebaseKey", "elevenLabsKey"];
const TRACKS = ["mix", "vocals", "instrumental"] as const;
const hasExactly = (value: object, fields: readonly string[]) => Object.keys(value).sort().join() === [...fields].sort().join();

/** The private input holds no name or address. Those are added here from the verified plan. */
export function parseLaunchInput(raw: string, plan: LaunchPlan): LaunchInput {
  try {
    const { setup, files, preflightBundle, tester, ...rest } = JSON.parse(raw) as Record<string, any>;
    const path = (value: unknown) => typeof value === "string" && isAbsolute(value);
    if (Object.keys(rest).length > 0 || !path(preflightBundle) || tester !== "on_hold" || !files || !setup ||
        !hasExactly(files, TRACKS) || !TRACKS.every((track) => path(files[track])) || !hasExactly(setup, PRIVATE_FIELDS))
      throw Error();
    const { communityName, domain, signingOrigin } = plan;
    const parsed = parseOperatorInput(JSON.stringify({ ...setup, communityName, domain, signingOrigin }));
    if (parsed.domain !== domain || parsed.communityName !== communityName) throw Error();
    return { setup: parsed, files, preflightBundle, tester };
  } catch {
    // Parser errors can quote the input.
    throw new OperatorRefusal("invalid_stdin");
  }
}

/**
 * The setup flow reads the host right after pairing, before it enters the name
 * or a key. A host with another publisher than the signed one stops there. The
 * host shows its community and installation only after Connect.
 */
function forSignedPublisher(session: OperatorSession, publisher: string): OperatorSession {
  return {
    ...session,
    async readState() {
      const read = await session.readState();
      if (read.ok && (read.snapshot.view as Record<string, any>).serverPublisher?.address !== publisher)
        throw new OperatorRefusal("identity_mismatch");
      return read;
    },
  };
}

export interface OperatorLaunchOptions {
  origin: string;
  plan: LaunchPlan;
  input: LaunchInput;
  /** Resolves when the operator explicitly disposes of the window. */
  disposed: Promise<void>;
  emit: (event: OperatorEvent) => void;
  makeProfile: () => Promise<string>;
  launch?: typeof launchBrowser;
  evaluate?: Parameters<typeof secondPreflight>[0]["evaluate"];
  drive?: Parameters<typeof runLaunchSitting>[0]["drive"];
}

export async function runOperatorLaunch(options: OperatorLaunchOptions): Promise<number> {
  const { plan } = options;
  const { setup, files, preflightBundle } = options.input;
  const directory = setup.handoffDirectory;
  let finished = false;
  // From ready on the profile can hold the only copy of the owner's work.
  let keep = false;
  const emit = (event: OperatorEvent) => {
    if (finished) return;
    if (event.event === "ready") keep = true;
    finished = event.event === "blocked" || event.event === "kept" || event.event === "closed";
    options.emit(event);
  };
  const asking = new AbortController();
  let profile: string | undefined;
  let context: (OperatorContext & SittingContext) | undefined;
  try {
    const origin = validateLoopbackOrigin(options.origin);
    // A wrong bundle would otherwise stop the run only at the wallet page.
    const bundleFile = await keepReviewedBundle(preflightBundle, plan, origin, directory);
    await readBundle(bundleFile, origin);
    // A wrong song would otherwise stop the run only after all four approvals. The drive checks again before it uploads.
    await verifiedFiles(plan.song, files).catch((error) => {
      throw new OperatorRefusal(error instanceof LaunchStop && error.code === "file_not_mp3"
        ? "song_files_not_mp3" : "song_files_mismatch");
    });
    profile = await options.makeProfile();
    await createJSON(directory, "profile", { path: profile })
      .catch(() => { throw new OperatorRefusal("handoff_unverified"); });
    context = await (options.launch ?? launchBrowser)(profile);
    const opened = context;
    const ended = Promise.race([
      options.disposed.then((): OperatorReason => "disposed"),
      new Promise<OperatorReason>((done) => opened.on("close", () => done("window_closed"))),
    ]);
    const session = await bindOperatorBrowser(origin, context);
    const { ask, askForCode } = operatorQuestions({ directory, emit, signal: asking.signal });
    const refused = await Promise.race([
      runOperatorPairFlow({ origin, input: setup, session: forSignedPublisher(session, plan.publisher), emit,
        // The DNS hold has no deadline of its own. It can wait as long as the paired session lasts,
        // and the stock check refuses an answer that comes after the domain challenge has expired.
        handoffTimeoutMs: OPERATOR_SESSION_TTL_MS,
        secondPreflight: secondPreflight({ origin, bundleFile, ask, evaluate: options.evaluate }) }),
      ended,
    ]);
    if (!keep) {
      emit({ event: "blocked", step: "startup", reason: refused ?? "runtime_error" });
      return 3;
    }
    const sitting = runLaunchSitting({ plan, context, session, directory, files, ask, askForCode,
      pairing: secondPairing({ origin, context }), emit, drive: options.drive }).then(() => null, () => {
        // Not even the final question can be recorded. Only the window can end this.
        if (!asking.signal.aborted) emit({ event: "recheck", step: "finish", reason: "handoff_unverified" });
        return ended;
      });
    const lost = refused ?? (await Promise.race([sitting, ended]));
    if (lost) {
      emit({ event: "kept", step: "sitting", reason: lost });
      return 4;
    }
    keep = false;
    emit({ event: "closed", step: "finish" });
    return 0;
  } catch (error) {
    const reason = error instanceof OperatorRefusal ? error.reason : "runtime_error";
    emit(keep ? { event: "kept", step: "sitting", reason } : { event: "blocked", step: "startup", reason });
    return keep ? 4 : 3;
  } finally {
    asking.abort();
    await context?.close().catch(() => {});
    if (profile && !keep) await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function readPrivateStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new OperatorRefusal("invalid_stdin");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 65_536) throw new OperatorRefusal("invalid_stdin");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Writes events until the reader is lost or one terminal event has been written. */
export function operatorOutput(stream: Writable) {
  let lost = false;
  let ended = false;
  let onLost!: () => void;
  const closed = new Promise<void>((done) => { onLost = done; });
  const fail = () => {
    lost = true;
    onLost();
  };
  // EPIPE arrives as an event. Unhandled, it would end the process before cleanup.
  stream.on("error", fail);
  return {
    closed,
    isLost: () => lost,
    print(event: OperatorEvent) {
      if (lost || ended) return;
      ended = event.event === "blocked" || event.event === "kept" || event.event === "closed";
      try {
        stream.write(JSON.stringify({ schema: "pirate.wizard-operator-launch-event/1", ...event }) + "\n");
      } catch {
        fail();
      }
    },
  };
}

async function main(argv: string[]): Promise<number> {
  const output = operatorOutput(process.stdout);
  let reason: OperatorReason = "invalid_arguments";
  try {
    const [originFlag, rawOrigin, planFlag, planFile, approvalFlag, approval] = argv;
    if (argv.length !== 6 || originFlag !== "--origin" || planFlag !== "--plan" || approvalFlag !== "--approval" ||
        !isAbsolute(planFile!) || !/^[0-9a-f]{64}$/.test(approval!)) throw Error();
    reason = "invalid_origin";
    const origin = validateLoopbackOrigin(rawOrigin!);
    // The plan is checked before any private input is read.
    reason = "identity_mismatch";
    const plan = await readLaunchPlan(planFile!, approval!);
    reason = "invalid_stdin";
    const input = parseLaunchInput(await readPrivateStdin(), plan);
    reason = "invalid_tmpdir";
    const externalTmpdir = await validateExternalTmpdir(process.env.TMPDIR);
    let ready = false;
    const disposed = new Promise<void>((done) => {
      const beforeReady = () => { if (!ready) done(); };
      process.on("SIGTERM", () => done());
      process.on("SIGINT", beforeReady);
      process.on("SIGHUP", beforeReady);
      void output.closed.then(beforeReady);
    });
    reason = "runtime_error";
    const code = await runOperatorLaunch({ origin, plan, input, disposed,
      makeProfile: () => mkdtemp(join(externalTmpdir, "pirate-wizard-operator-launch-")),
      emit(event) {
        if (event.event === "ready") ready = true;
        output.print(event);
      } });
    return output.isLost() && !ready ? 3 : code;
  } catch {
    output.print({ event: "blocked", step: "startup", reason });
    return reason === "runtime_error" ? 1 : 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Playwright debug traces can contain field values.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  // A disposal during a hold leaves its timer pending, so exit explicitly.
  process.exit(await main(process.argv.slice(2)));
}
