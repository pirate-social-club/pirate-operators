import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { promisify } from "node:util";
import type {
  ProgramRestartNotice,
  ProgramRestartReason,
  WatchedProgram,
} from "../../packages/community-media/room.ts";

const execFileAsync = promisify(execFile);

/** Unexpected restarts within one hour before warning the owner. */
export const PROGRAM_RESTART_THRESHOLD = 3;
/** Window for counting restarts and for clearing a notice after a quiet hour. */
export const PROGRAM_QUIET_MS = 60 * 60_000;
/** Background systemd poll cadence; never called from a member's HTTP request. */
const SYSTEMCTL_POLL_MS = 60_000;
const SYSTEMCTL_TIMEOUT_MS = 2_000;
export const SYSTEMCTL_SHOW_PROPERTIES =
  "Id,LoadState,ActiveState,NRestarts,Result,ExecMainStartTimestampMonotonic,ActiveEnterTimestampMonotonic";

const WRITER_UNITS = ["pirate-writer-bee.service", "pirate-writer-proxy.service"] as const;

export interface SystemdUnitSample {
  readonly id: string;
  readonly loadState: string;
  readonly activeState: string;
  readonly nRestarts: number;
  readonly result: string;
  readonly startMonotonicUs: number;
}

/** Extract the running systemd service unit name from /proc/self/cgroup (v2 or v1). */
export function ownSystemdUnitFromCgroup(cgroupText: string): string | null {
  for (const line of cgroupText.split("\n")) {
    const match = /\/([A-Za-z0-9@._-]+\.service)$/.exec(line.trim());
    if (match) return match[1]!;
  }
  return null;
}

function readOwnSystemdUnit(): string | null {
  try {
    return ownSystemdUnitFromCgroup(readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    return null;
  }
}

/** Parse one or more unit blocks emitted by `systemctl show --property=... <units...>`. */
export function parseSystemctlShow(stdout: string): SystemdUnitSample[] {
  const blocks = stdout.trim().split(/\n\s*\n/);
  const out: SystemdUnitSample[] = [];
  for (const block of blocks) {
    const map = new Map<string, string>();
    for (const rawLine of block.split("\n")) {
      const eq = rawLine.indexOf("=");
      if (eq <= 0) continue;
      map.set(rawLine.slice(0, eq).trim(), rawLine.slice(eq + 1).trim());
    }
    const id = map.get("Id");
    if (!id) continue;
    const nRestarts = Number.parseInt(map.get("NRestarts") ?? "0", 10);
    const activeUs = Number.parseInt(map.get("ActiveEnterTimestampMonotonic") ?? "0", 10);
    const execUs = Number.parseInt(map.get("ExecMainStartTimestampMonotonic") ?? "0", 10);
    const startMonotonicUs = Number.isFinite(activeUs) && activeUs > 0
      ? activeUs
      : Number.isFinite(execUs) && execUs > 0
        ? execUs
        : 0;
    out.push({
      id,
      loadState: map.get("LoadState") ?? "",
      activeState: map.get("ActiveState") ?? "",
      nRestarts: Number.isFinite(nRestarts) && nRestarts >= 0 ? nRestarts : 0,
      result: map.get("Result") ?? "",
      startMonotonicUs,
    });
  }
  return out;
}

async function querySystemctlUnits(units: readonly string[]): Promise<SystemdUnitSample[]> {
  if (!units.length) return [];
  const { stdout } = await execFileAsync(
    "/usr/bin/systemctl",
    ["show", `--property=${SYSTEMCTL_SHOW_PROPERTIES}`, ...units],
    {
      timeout: SYSTEMCTL_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    },
  );
  return parseSystemctlShow(stdout);
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface ProgramEntry {
  restarts: number[];
  notice?: {
    reason: ProgramRestartReason;
    since: number;
    day: string;
    lastEventAt: number;
  };
}

interface UnitObservation {
  nRestarts: number;
  result: string;
}

export interface ProgramWatch {
  recordRestart(program: WatchedProgram, options?: { oom?: boolean }): void;
  pollNow(): Promise<void>;
  active(): ProgramRestartNotice[];
  close(): void;
}

/** Tracks repeated unexpected restarts (>= 3 in 1h) and OOM kills across the site's
 * host programs. Planned stops, updates, rollbacks, and reboots never count.
 * All systemd queries run on a background timer with a strict timeout, never in a request. */
export function createProgramWatch(options: {
  writerBeside: boolean;
  ownUnit?: string | null;
  queryUnits?: (units: readonly string[]) => Promise<SystemdUnitSample[]>;
  now?: () => number;
  uptimeMs?: () => number;
  pollMs?: number;
}): ProgramWatch {
  const clock = options.now ?? Date.now;
  const hostUptimeMs = options.uptimeMs ?? (() => Math.floor(uptime() * 1000));
  const ownUnit = options.ownUnit !== undefined ? options.ownUnit : readOwnSystemdUnit();
  const queryUnits = options.queryUnits ?? querySystemctlUnits;
  const unitsToPoll: string[] = [
    ...(ownUnit ? [ownUnit] : []),
    ...(options.writerBeside ? [...WRITER_UNITS] : []),
  ];

  const entries = new Map<WatchedProgram, ProgramEntry>();
  const unitMemory = new Map<string, UnitObservation>();
  let polling = false;
  let closed = false;

  const entryFor = (program: WatchedProgram): ProgramEntry => {
    let entry = entries.get(program);
    if (!entry) {
      entry = { restarts: [] };
      entries.set(program, entry);
    }
    return entry;
  };

  function activate(
    program: WatchedProgram,
    reason: ProgramRestartReason,
    eventAt: number,
  ) {
    const entry = entryFor(program);
    const day = utcDay(eventAt);
    const existing = entry.notice;
    if (existing && existing.day === day) {
      existing.lastEventAt = Math.max(existing.lastEventAt, eventAt);
      if (reason === "oom") existing.reason = "oom";
      return;
    }
    entry.notice = {
      reason,
      since: eventAt,
      day,
      lastEventAt: eventAt,
    };
  }

  function recordRestart(program: WatchedProgram, opts?: { oom?: boolean }) {
    const now = clock();
    const entry = entryFor(program);
    const cutoff = now - PROGRAM_QUIET_MS;
    entry.restarts = entry.restarts.filter((at) => at > cutoff);
    entry.restarts.push(now);
    if (opts?.oom) {
      activate(program, "oom", now);
    } else if (entry.restarts.length >= PROGRAM_RESTART_THRESHOLD) {
      activate(program, "restarting", now);
    }
  }

  function wallClockFromMonotonic(startMonotonicUs: number, now: number): number {
    if (startMonotonicUs <= 0) return now;
    const ageMs = Math.max(0, hostUptimeMs() - Math.floor(startMonotonicUs / 1000));
    return Math.max(1, now - ageMs);
  }

  async function pollNow(): Promise<void> {
    if (closed || polling || !unitsToPoll.length) return;
    polling = true;
    try {
      const samples = await queryUnits(unitsToPoll);
      const now = clock();
      for (const sample of samples) {
        if (sample.loadState !== "loaded") continue;
        const program: WatchedProgram | null =
          ownUnit && sample.id === ownUnit
            ? "site"
            : (WRITER_UNITS as readonly string[]).includes(sample.id)
              ? "storage_node"
              : null;
        if (!program) continue;

        const lastStartAt = wallClockFromMonotonic(sample.startMonotonicUs, now);
        const recent = now - lastStartAt < PROGRAM_QUIET_MS;
        const prev = unitMemory.get(sample.id);

        if (ownUnit && sample.id === ownUnit) {
          // web2-service.ts loses in-memory state when killed, so read its own
          // unit's NRestarts and Result directly from systemd. Planned stops,
          // updates, and reboots reset NRestarts to 0 and Result to success.
          if (sample.result === "oom-kill" && recent) {
            activate("site", "oom", lastStartAt);
          } else if (sample.nRestarts >= PROGRAM_RESTART_THRESHOLD && recent) {
            activate("site", "restarting", lastStartAt);
          }
          unitMemory.set(sample.id, { nRestarts: sample.nRestarts, result: sample.result });
          continue;
        }

        if (!prev) {
          if (sample.result === "oom-kill" && recent) {
            activate(program, "oom", lastStartAt);
          } else if (sample.nRestarts >= PROGRAM_RESTART_THRESHOLD && recent) {
            activate(program, "restarting", lastStartAt);
          }
        } else {
          const delta = sample.nRestarts - prev.nRestarts;
          if (sample.result === "oom-kill" && prev.result !== "oom-kill") {
            recordRestart(program, { oom: true });
          } else if (delta > 0) {
            const count = Math.min(delta, PROGRAM_RESTART_THRESHOLD);
            for (let i = 0; i < count; i++) {
              recordRestart(program, { oom: sample.result === "oom-kill" });
            }
          }
          // delta < 0 means a planned stop/start, update, or reboot reset NRestarts: ignore.
        }
        unitMemory.set(sample.id, { nRestarts: sample.nRestarts, result: sample.result });
      }
    } catch {
      // If systemctl is absent, refused, or times out: show nothing and fail nothing.
    } finally {
      polling = false;
    }
  }

  function active(): ProgramRestartNotice[] {
    const now = clock();
    const out: ProgramRestartNotice[] = [];
    for (const [program, entry] of entries) {
      if (!entry.notice) continue;
      if (now - entry.notice.lastEventAt >= PROGRAM_QUIET_MS) {
        entry.notice = undefined;
        entry.restarts = entry.restarts.filter((at) => now - at < PROGRAM_QUIET_MS);
        continue;
      }
      out.push({
        program,
        reason: entry.notice.reason,
        since: entry.notice.since,
        day: entry.notice.day,
      });
    }
    return out;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  const pollMs = options.pollMs ?? SYSTEMCTL_POLL_MS;
  if (unitsToPoll.length && pollMs > 0) {
    void pollNow();
    timer = setInterval(() => void pollNow(), pollMs);
    timer.unref();
  }

  return {
    recordRestart,
    pollNow,
    active,
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
