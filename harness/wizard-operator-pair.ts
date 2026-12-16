#!/usr/bin/env node
/**
 * One attended rehearsal sitting in one fresh headed window on this desktop.
 *
 * It pairs a setup, fills the private fields, holds the wallet page while the
 * second full preflight runs, and then stops with Connect wallet enabled. The
 * owner alone works the setup tab from there. The tool holds before each
 * approval, and pairs the same tab once more after the service restart. Once
 * the Wizard reports setup finished, it opens a second tab on the rehearsal
 * site for the approved r2 drive, which ends after Enable Dance. It never
 * clicks Connect wallet, an approval or anything in a wallet.
 *
 * Usage: node harness/wizard-operator-pair.ts --origin http://127.0.0.1:PORT
 *
 * Pipe one private JSON object to stdin, from a secret source and not a saved
 * file. Its fields are in GUIDE.md. Questions arrive as hold events and are
 * answered with harness/wizard-operator-answer.ts, which can also show the
 * question that is waiting if this output is lost.
 *
 * Before ready, any stop closes the window and removes the profile. After
 * ready, only a recorded ending removes it. Losing the window, the output or
 * this process keeps the profile on disk. Its path is in profile.json in the
 * handoff directory. After ready, SIGINT and SIGHUP are ignored. SIGTERM closes
 * the window and keeps the profile.
 *
 * Exit codes are 0 for a recorded ending, 2 for invalid input, 3 for a stop
 * before ready, 4 when the profile was kept, and 1 when cleanup failed.
 *
 * Chromium runs with its sandbox. A desktop that cannot provide one is refused
 * as browser_unavailable before the pairing code is used.
 */
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { REHEARSAL_ORIGIN, type OwnerRehearsalOptions } from "./rehearsal-owner-attended-r2.ts";
import { validateExternalTmpdir, validateLoopbackOrigin } from "./wizard-driver-protocol.ts";
import { secondPairing } from "./wizard-operator-pair-again.ts";
import {
  bindOperatorBrowser,
  OperatorRefusal,
  type OperatorContext,
  type OperatorReason,
} from "./wizard-operator-pair-browser.ts";
import {
  parseOperatorInput,
  runOperatorPairFlow,
  type OperatorEvent,
  type OperatorInput,
} from "./wizard-operator-pair-flow.ts";
import { readBundle, secondPreflight } from "./wizard-operator-pair-preflight.ts";
import { operatorQuestions } from "./wizard-operator-pair-record.ts";
import { runSitting, type SittingContext } from "./wizard-operator-sitting.ts";

// The desktop session only. Other variables may hold credentials.
const BROWSER_ENV = ["PATH", "LANG", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS"];

async function launchBrowser(profile: string): Promise<OperatorContext & SittingContext> {
  let chromium;
  try {
    chromium = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test").chromium;
  } catch {
    throw new OperatorRefusal("browser_unavailable");
  }
  const env = Object.fromEntries(BROWSER_ENV.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  try {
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

export interface SittingInput {
  setup: OperatorInput;
  files: OwnerRehearsalOptions["files"];
  preflightBundle: string;
  /** This release has no learner review. The field states that on purpose. */
  tester: "on_hold";
  resumeDirectory?: string;
}

const TRACKS = ["mix", "vocals", "instrumental"] as const;

/** Setup is accepted only for the one site the approved drive is pinned to. */
export function parseSittingInput(raw: string): SittingInput {
  try {
    const { setup, files, preflightBundle, tester, resumeDirectory, ...rest } = JSON.parse(raw) as Record<string, any>;
    const path = (value: unknown) => typeof value === "string" && isAbsolute(value);
    if (Object.keys(rest).length > 0 || !path(preflightBundle) || tester !== "on_hold" || !files ||
        Object.keys(files).sort().join() !== [...TRACKS].sort().join() || !TRACKS.every((track) => path(files[track])) ||
        (resumeDirectory !== undefined && !path(resumeDirectory))) throw Error();
    const parsed = parseOperatorInput(JSON.stringify(setup));
    if ("https://" + parsed.domain !== REHEARSAL_ORIGIN || parsed.handoffDirectory === resumeDirectory) throw Error();
    return { setup: parsed, files, preflightBundle, tester, ...(resumeDirectory === undefined ? {} : { resumeDirectory }) };
  } catch {
    // Parser errors can quote the input.
    throw new OperatorRefusal("invalid_stdin");
  }
}

export interface OperatorPairOptions {
  origin: string;
  input: SittingInput;
  /** Resolves when the operator explicitly disposes of the window. */
  disposed: Promise<void>;
  emit: (event: OperatorEvent) => void;
  makeProfile: () => Promise<string>;
  launch?: typeof launchBrowser;
  evaluate?: Parameters<typeof secondPreflight>[0]["evaluate"];
  drive?: Parameters<typeof runSitting>[0]["drive"];
}

export async function runOperatorPair(options: OperatorPairOptions): Promise<number> {
  const { setup, files, preflightBundle, resumeDirectory } = options.input;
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
    await readBundle(preflightBundle, origin);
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
      runOperatorPairFlow({ origin, input: setup, session, emit, resumeDirectory,
        secondPreflight: secondPreflight({ origin, bundleFile: preflightBundle, ask, evaluate: options.evaluate }) }),
      ended,
    ]);
    if (!keep) {
      emit({ event: "blocked", step: "startup", reason: refused ?? "runtime_error" });
      return 3;
    }
    const sitting = runSitting({ context, session, communityName: setup.communityName, directory, files, ask,
      askForCode, pairing: secondPairing({ origin, context }), emit, drive: options.drive }).then(() => null, () => {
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
        stream.write(JSON.stringify({ schema: "pirate.wizard-operator-pair-event/4", ...event }) + "\n");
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
    if (argv.length !== 2 || argv[0] !== "--origin") throw Error();
    reason = "invalid_origin";
    const origin = validateLoopbackOrigin(argv[1]!);
    reason = "invalid_stdin";
    const input = parseSittingInput(await readPrivateStdin());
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
    const code = await runOperatorPair({ origin, input, disposed,
      makeProfile: () => mkdtemp(join(externalTmpdir, "pirate-wizard-operator-pair-")),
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
