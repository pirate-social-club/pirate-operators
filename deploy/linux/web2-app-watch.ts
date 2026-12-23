/** Notices that an application container stopped while its host service runs,
 * and asks for the same container to be started again. It only looks and waits.
 * Whether a start is allowed is decided by `repair`, behind the same checks as
 * every other start. Docker is asked nothing while the application runs. */
import { readFileSync } from "node:fs";
import type { BootNameRecords } from "./web2-host-inspect-names.ts";
import type { ExplanationItem } from "./web2-host-inspect.ts";

const LOOK_MS = 2_000;
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 60_000;
/** After this long without a new start the next pause is the short one again. */
const SETTLED_MS = 300_000;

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
function startTicks(pid: number): string | null {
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

export function createWeb2AppWatch(options: {
  /** Another operation runs, or the service is closing. */
  busy(): boolean;
  repair(): Promise<AppRepair>;
  /** Whether the application's own port accepts a connection. */
  answers(): Promise<boolean>;
  failed(reason: string): Promise<unknown>;
}) {
  let watched: Array<{ pid: number; ticks: string | null }> | undefined,
    looking = false,
    nextAt: number | undefined,
    pause = FIRST_PAUSE_MS,
    lastRepair = -Infinity,
    byHand = false,
    lastFailure: string | undefined;
  async function look() {
    if (looking || !watched || options.busy()) return;
    const now = performance.now();
    if (!byHand && watched.every(({ pid, ticks }) => ticks !== null && startTicks(pid) === ticks)) return;
    if (nextAt === undefined) {
      if (now - lastRepair > SETTLED_MS) pause = FIRST_PAUSE_MS;
      nextAt = now + pause;
    }
    if (now < nextAt) return;
    looking = true;
    const before = watched;
    try {
      if (byHand && !(await options.answers())) return;
      if (options.busy()) return;
      const outcome = await options.repair();
      lastFailure = undefined;
      const again = byHand;
      byHand = outcome === "stopped_by_hand";
      if (again && byHand || outcome === "activation_unfinished") nextAt = performance.now() + LONGEST_PAUSE_MS;
      // Docker says that it runs, but this host hides its process.
      else if (outcome === "running" && watched?.some(({ pid, ticks }) => ticks === null && before.some((old) => old.pid === pid))) {
        watched = undefined;
        logAppEvent("web2-app-not-watched", { reason: "application_process_not_visible" });
      }
    } catch (error) {
      nextAt = performance.now() + Math.min(pause * 2, LONGEST_PAUSE_MS);
      const reason = appFailureReason(error);
      // The same failure can repeat for hours. Say it once.
      if (reason !== lastFailure && !options.busy()) {
        logAppEvent("web2-app-restart-failed", { level: "error", reason });
        await options.failed(reason).catch(() => {});
      }
      lastFailure = reason;
    } finally {
      if (!byHand) {
        lastRepair = performance.now();
        pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
      }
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
      nextAt = undefined;
      byHand = false;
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
export function inspectAppRestarts(boots: readonly BootNameRecords[], explanations: ExplanationItem[]) {
  const boot = boots.find((row) => row.service !== "stopped");
  const rows = [...(boot?.app ?? [])].sort((a, b) => Number(a.sequence) - Number(b.sequence));
  const facts = (row: { facts: unknown } | undefined) => (row?.facts ?? {}) as Record<string, unknown>;
  const lastStop = rows.findLast((row) => row.phase === "web2-app-stopped");
  const last = rows.findLast((row) => row.phase !== "web2-app-restart-failed");
  const failure = rows.at(-1)?.phase === "web2-app-restart-failed" ? appFailureReason({ code: facts(rows.at(-1)).reason }) : null;
  const status = !boot ? "not_running" as const
    : boot.service === "unverified" ? "unknown" as const
    : last?.phase !== "web2-app-stopped" ? "no_open_stop" as const
    : facts(last).byHand === true ? "stopped_by_hand" as const : "restarting" as const;
  if (status === "stopped_by_hand" || status === "restarting") explanations.push({
    stage: "application", field: "application.status", code: `application_${status}`,
    explanation: status === "stopped_by_hand"
      ? "The application was stopped with docker stop, so the service leaves it stopped. Restart the service to start it."
      : `The application stopped by itself and the service keeps starting it again${failure ? ` (${failure})` : ""}. Read the journal of the service and the log of the container.`,
  });
  const { exitCode, outOfMemory } = facts(lastStop);
  return {
    status,
    restarts: rows.filter((row) => row.phase === "web2-app-started" && facts(row).byService === true).length,
    lastStop: lastStop ? {
      at: typeof lastStop.at === "number" ? lastStop.at : null,
      exitCode: typeof exitCode === "number" ? exitCode : null,
      outOfMemory: outOfMemory === true,
    } : null,
    failure,
  };
}
