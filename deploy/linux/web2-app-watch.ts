/** Notices that an application container stopped while its host service runs,
 * and asks for the same container to be started again. It only looks and waits.
 * Whether a start is allowed is decided by `repair`, behind the same checks as
 * every other start. An exited public listener needs repair even when the application still runs. */
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { OperationLease } from "./backend-state.ts";
import type { BootNameRecords } from "./web2-host-inspect-names.ts";
import type { ExplanationItem } from "./web2-host-inspect.ts";

const LOOK_MS = 2_000;
const FIRST_PAUSE_MS = 2_000;
/** After this many attempts in a row without a healthy hour the pause is long. */
const SHORT_PAUSES = 5;
const LONG_PAUSE_MS = 600_000;
const HEALTHY_MS = 3_600_000;
const IDLE_PAUSE_MS = 60_000;
/** So many automatic starts keep their files. A loop must not fill the disk. */
const KEPT_ROUNDS = 3;

export type AppRepair =
  | "started"
  /** It runs already, for example after `docker restart`. */
  | "running"
  /** Somebody used `docker stop`. It stays stopped until it is started. */
  | "stopped_by_hand"
  /** An activation stopped it and has not finished. That activation starts it. */
  | "activation_unfinished";
type Row = { actual: any };

/** Start time of a process, or null if it is gone. Every user may read it. */
export function startTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** Fixed codes only, so that no path or address reaches the journal. */
export function appFailureReason(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].find((value): value is string =>
    typeof value === "string" && value !== "ERR_ASSERTION" && /^(?:[a-z][a-z0-9_]{2,96}|E[A-Z0-9_]{2,30})$/.test(value))
    ?? "unrecognized_error";
}

export function logAppEvent(event: string, facts: object) {
  process.stderr.write(JSON.stringify({ event, ...facts }) + "\n");
}

/** The evidence of each automatic start: its own records and its own folder of
 * command output. Only what a round wrote itself is ever removed, and nothing
 * else names those files. */
export function createAppRounds(lease: OperationLease) {
  type Round = { files: string[]; directories: string[] };
  const rounds: Round[] = [];
  return {
    async begin() {
      while (rounds.length >= KEPT_ROUNDS) {
        const { files, directories } = rounds[0]!;
        for (const file of files) await rm(file, { force: true });
        for (const directory of directories) await rm(directory, { recursive: true, force: true });
        rounds.shift();
      }
      const round: Round = { files: [], directories: [] };
      rounds.push(round);
      const own: OperationLease = {
        ...lease,
        async record(phase, facts) {
          const reference = await lease.record(phase, facts);
          round.files.push(join(lease.directory, reference.relativePath));
          // A controller says where its output goes before it asks Docker anything.
          if (phase === "controller-evidence-directory") round.directories.push((facts as { directory: string }).directory);
          return reference;
        },
      };
      return own;
    },
  };
}

export function createWeb2AppWatch(options: {
  /** Another operation runs, or the service is closing. */
  busy(): boolean;
  ingressMissing?(): boolean;
  repair(): Promise<AppRepair>;
  /** Whether the application's own port accepts a connection. */
  answers(): Promise<boolean>;
  /** The watched process is gone. Called once for each watched lifetime, before
   * any repair and without waiting, even while another operation runs. */
  ended?(): void;
  now?: () => number;
}) {
  const clock = options.now ?? (() => performance.now());
  let watched: Array<{ pid: number; ticks: string | null }> | undefined,
    looking = false,
    nextAt: number | undefined,
    attempts = 0,
    runsSince = clock(),
    byHand = false,
    endedSeen = false,
    lastFailure: string | undefined;
  const pause = () => attempts < SHORT_PAUSES ? FIRST_PAUSE_MS * 2 ** attempts : LONG_PAUSE_MS;
  async function look() {
    if (!watched) return;
    const alive = watched.every(({ pid, ticks }) => ticks !== null && startTicks(pid) === ticks);
    if (!alive && !endedSeen) {
      endedSeen = true;
      options.ended?.();
    }
    if (looking || options.busy()) return;
    if (!byHand && !options.ingressMissing?.() && alive) return;
    if (nextAt === undefined) {
      if (clock() - runsSince >= HEALTHY_MS) attempts = 0;
      nextAt = clock() + pause();
    }
    if (clock() < nextAt) return;
    looking = true;
    const before = watched;
    try {
      if (byHand && !(await options.answers())) return;
      if (options.busy()) return;
      const outcome = await options.repair();
      const again = byHand;
      byHand = outcome === "stopped_by_hand";
      if (outcome === "activation_unfinished") {
        if (lastFailure !== outcome) logAppEvent("web2-app-not-watched", { reason: outcome });
        lastFailure = outcome;
        nextAt = clock() + IDLE_PAUSE_MS;
        return;
      }
      lastFailure = undefined;
      if (byHand) {
        if (again) nextAt = clock() + IDLE_PAUSE_MS;
        return;
      }
      attempts++;
      // Docker says that it runs, but this host hides its process.
      if (outcome === "running" && watched?.some(({ pid, ticks }) => ticks === null && before.some((old) => old.pid === pid))) {
        // The PID is hidden. Still notice an exit of our own listener.
        watched = options.ingressMissing ? [] : undefined;
        logAppEvent("web2-app-not-watched", { reason: "application_process_not_visible" });
      }
    } catch (error) {
      attempts++;
      nextAt = clock() + pause();
      const reason = appFailureReason(error);
      // The same failure can repeat for hours. Say it once.
      if (reason !== lastFailure && !options.busy()) logAppEvent("web2-app-restart-failed", { level: "error", reason });
      lastFailure = reason;
    } finally {
      looking = false;
    }
  }
  const timer = setInterval(() => void look(), LOOK_MS);
  timer.unref();
  return {
    /** These containers were just confirmed running and should stay so. */
    watch(rows: readonly Row[]) {
      watched = rows.map(({ actual }) => {
        const pid = Number(actual.State.Pid);
        return { pid, ticks: startTicks(pid) };
      });
      runsSince = clock();
      nextAt = undefined;
      byHand = false;
      endedSeen = false;
    },
    stop() {
      clearInterval(timer);
      watched = undefined;
    },
  };
}

const APP_RECORD_PHASES = ["web2-app-stopped", "web2-app-started", "web2-app-restart-failed"] as const;
export type AppRecordPhase = typeof APP_RECORD_PHASES[number];
export const isAppRecordPhase = (phase: unknown): phase is AppRecordPhase =>
  APP_RECORD_PHASES.some((known) => known === phase);

/** What the host inspection says about stops since the running service started. */
export function inspectAppRestarts(boots: readonly BootNameRecords[], activationUnfinished: boolean, explanations: ExplanationItem[]) {
  const boot = boots.find((row) => row.service !== "stopped");
  const rows = [...(boot?.app ?? [])].sort((a, b) => Number(a.sequence) - Number(b.sequence));
  const facts = (row: { facts: unknown } | undefined) => (row?.facts ?? {}) as Record<string, unknown>;
  const lastStop = rows.findLast((row) => row.phase === "web2-app-stopped");
  const last = rows.findLast((row) => row.phase !== "web2-app-restart-failed");
  const failure = rows.at(-1)?.phase === "web2-app-restart-failed" ? appFailureReason({ code: facts(rows.at(-1)).reason }) : null;
  const status = !boot ? "not_running" as const
    : boot.service === "unverified" ? "unknown" as const
    : activationUnfinished ? "activation_unfinished" as const
    : last?.phase !== "web2-app-stopped" ? "no_open_stop" as const
    : facts(last).byHand === true ? "stopped_by_hand" as const : "restarting" as const;
  if (status === "activation_unfinished") explanations.push({
    stage: "application", field: "application.status", code: "application_not_watched",
    explanation: "An activation has not finished. Until it does, the service does not start the application again if it stops. If no activation is under way, repeat it in the Wizard or restart the service, which goes on with it.",
  });
  if (status === "stopped_by_hand" || status === "restarting") explanations.push({
    stage: "application", field: "application.status", code: `application_${status}`,
    explanation: status === "stopped_by_hand"
      ? "The application was stopped with docker stop, so the service leaves it stopped. Restart the service to start it."
      : `The application stopped by itself and the service keeps starting it again${failure ? ` (${failure})` : ""}. Read the journal of the service and the log of the container.`,
  });
  const { exitCode, outOfMemory } = facts(lastStop);
  return {
    status,
    // Older records are removed, so each start carries the count so far.
    restarts: rows.reduce((most, row) => Math.max(most, Number(facts(row).restarts) || 0), 0),
    lastStop: lastStop ? {
      at: typeof lastStop.at === "number" ? lastStop.at : null,
      exitCode: typeof exitCode === "number" ? exitCode : null,
      outOfMemory: outOfMemory === true,
    } : null,
    failure,
  };
}
