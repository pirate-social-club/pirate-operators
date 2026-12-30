import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { promisify } from "node:util";
import type {
  ProgramRestartNotice,
  WatchedProgram,
} from "../../packages/community-media/room.ts";

const execFileAsync = promisify(execFile);

/** Restarts within one hour before warning the owner. */
export const PROGRAM_RESTART_THRESHOLD = 3;
/** Window for counting restarts and for clearing a notice after the last counted restart. */
export const PROGRAM_QUIET_MS = 60 * 60_000;
/** More than three minutes between two looks starts a fresh baseline with nothing counted. */
export const MAX_LOOK_GAP_MS = 3 * 60_000;
/** Background poll cadence; never called from a member's HTTP request. */
const POLL_MS = 60_000;
/** Hard wall-clock limit for the entire question (connect, headers, and body or child exit). */
export const QUERY_TIMEOUT_MS = 2_000;
export const SYSTEMCTL_SHOW_PROPERTIES =
  "Id,LoadState,ActiveState,NRestarts,ExecMainStartTimestampMonotonic,ActiveEnterTimestampMonotonic";

const WRITER_UNITS = ["pirate-writer-bee.service", "pirate-writer-proxy.service"] as const;

export interface SystemdUnitSample {
  readonly id: string;
  readonly loadState: string;
  readonly activeState: string;
  readonly nRestarts: number;
  readonly startMonotonicUs: number;
}

export interface ContainerStateSample {
  readonly startedAt: string;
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
    const execUs = Number.parseInt(map.get("ExecMainStartTimestampMonotonic") ?? "0", 10);
    const activeUs = Number.parseInt(map.get("ActiveEnterTimestampMonotonic") ?? "0", 10);
    const startMonotonicUs =
      Number.isFinite(execUs) && execUs > 0
        ? execUs
        : Number.isFinite(activeUs) && activeUs > 0
          ? activeUs
          : 0;
    out.push({
      id,
      loadState: map.get("LoadState") ?? "",
      activeState: map.get("ActiveState") ?? "",
      nRestarts: Number.isFinite(nRestarts) && nRestarts >= 0 ? nRestarts : 0,
      startMonotonicUs,
    });
  }
  return out;
}

async function querySystemctlUnits(
  units: readonly string[],
  signal: AbortSignal,
): Promise<SystemdUnitSample[]> {
  if (!units.length || signal.aborted) return [];
  const { stdout } = await execFileAsync(
    "/usr/bin/systemctl",
    ["show", `--property=${SYSTEMCTL_SHOW_PROPERTIES}`, ...units],
    {
      signal,
      timeout: QUERY_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    },
  );
  return parseSystemctlShow(stdout);
}

/** Read-only Docker Engine inspect over the existing host socket, bounded by a total
 * wall-clock deadline and cancelled immediately when `signal` aborts. */
export function inspectContainerReadOnly(
  socketPath: string,
  containerName: string,
  signal?: AbortSignal,
  timeoutMs = QUERY_TIMEOUT_MS,
): Promise<ContainerStateSample | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof httpRequest> | undefined;
    const done = (value: ContainerStateSample | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      req?.destroy();
      done(null);
    };
    const deadline = setTimeout(() => {
      req?.destroy();
      done(null);
    }, timeoutMs);
    deadline.unref();
    signal?.addEventListener("abort", onAbort, { once: true });

    req = httpRequest(
      {
        socketPath,
        agent: false,
        method: "GET",
        path: `/containers/${encodeURIComponent(containerName)}/json`,
        headers: { host: "localhost", connection: "close" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          done(null);
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 512 * 1024) {
            req?.destroy();
            done(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              State?: { StartedAt?: unknown };
            };
            const startedAt = parsed.State?.StartedAt;
            done(typeof startedAt === "string" && startedAt.length > 0 ? { startedAt } : null);
          } catch {
            done(null);
          }
        });
        res.on("error", () => done(null));
      },
    );
    req.on("error", () => done(null));
    req.end();
  });
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface ProgramEntry {
  restarts: number[];
  notice?: {
    since: number;
    day: string;
    lastRestartAt: number;
  };
}

interface UnitObservation {
  nRestarts: number;
  startMonotonicUs: number;
}

export interface ProgramWatch {
  pollNow(): Promise<void>;
  active(): ProgramRestartNotice[];
  close(): void;
}

/** Purely read-only observer that looks from outside once a minute and counts ONLY
 * differences between two consecutive looks (more than 3 minutes apart starts a new
 * baseline with nothing counted). Three restarts within one hour emit one notice per
 * program per UTC day, clearing one hour after the last counted restart.
 * Watches:
 *  - "site": application container StartedAt change via read-only Docker inspect
 *  - "storage_node": pirate-writer-bee.service & pirate-writer-proxy.service via
 *    `systemctl show` (NRestarts grew or start time changed) */
export function createProgramWatch(options: {
  writerBeside: boolean;
  dockerSocket?: string;
  applicationContainer?: string;
  queryUnits?: (units: readonly string[], signal: AbortSignal) => Promise<SystemdUnitSample[]>;
  queryContainer?: (signal: AbortSignal) => Promise<ContainerStateSample | null>;
  now?: () => number;
  pollMs?: number;
}): ProgramWatch {
  const clock = options.now ?? Date.now;
  const queryUnits = options.queryUnits ?? querySystemctlUnits;
  const queryContainer =
    options.queryContainer ??
    (options.dockerSocket && options.applicationContainer
      ? (signal: AbortSignal) =>
          inspectContainerReadOnly(options.dockerSocket!, options.applicationContainer!, signal)
      : undefined);
  const unitsToPoll: readonly string[] = options.writerBeside ? WRITER_UNITS : [];

  const entries = new Map<WatchedProgram, ProgramEntry>();
  const unitMemory = new Map<string, UnitObservation>();
  let lastContainerStartedAt: string | undefined;
  let lastLookAt: number | undefined;
  let polling = false;
  let closed = false;
  const stop = new AbortController();

  const entryFor = (program: WatchedProgram): ProgramEntry => {
    let entry = entries.get(program);
    if (!entry) {
      entry = { restarts: [] };
      entries.set(program, entry);
    }
    return entry;
  };

  function recordRestart(program: WatchedProgram, at: number) {
    const entry = entryFor(program);
    const cutoff = at - PROGRAM_QUIET_MS;
    entry.restarts = entry.restarts.filter((t) => t > cutoff);
    entry.restarts.push(at);
    if (entry.restarts.length >= PROGRAM_RESTART_THRESHOLD) {
      const day = utcDay(at);
      const existing = entry.notice;
      if (existing && existing.day === day) {
        existing.lastRestartAt = Math.max(existing.lastRestartAt, at);
      } else {
        entry.notice = { since: at, day, lastRestartAt: at };
      }
    }
  }

  async function pollNow(): Promise<void> {
    if (closed || polling) return;
    if (!unitsToPoll.length && !queryContainer) return;
    polling = true;
    const pollSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(QUERY_TIMEOUT_MS)]);
    try {
      const [unitResult, containerResult] = await Promise.allSettled([
        unitsToPoll.length ? queryUnits(unitsToPoll, pollSignal) : Promise.resolve([]),
        queryContainer ? queryContainer(pollSignal) : Promise.resolve(null),
      ]);
      if (closed) return;
      const now = clock();
      const freshBaseline =
        lastLookAt === undefined || now < lastLookAt || now - lastLookAt > MAX_LOOK_GAP_MS;
      lastLookAt = now;

      if (freshBaseline) {
        unitMemory.clear();
        lastContainerStartedAt = undefined;
      }

      if (unitResult.status === "fulfilled") {
        for (const sample of unitResult.value) {
          if (sample.loadState !== "loaded") continue;
          if (!(WRITER_UNITS as readonly string[]).includes(sample.id)) continue;
          const prev = unitMemory.get(sample.id);
          if (prev) {
            if (sample.nRestarts > prev.nRestarts) {
              const delta = Math.min(sample.nRestarts - prev.nRestarts, PROGRAM_RESTART_THRESHOLD);
              for (let i = 0; i < delta; i++) recordRestart("storage_node", now);
            } else if (
              sample.startMonotonicUs > 0 &&
              prev.startMonotonicUs > 0 &&
              sample.startMonotonicUs !== prev.startMonotonicUs
            ) {
              recordRestart("storage_node", now);
            }
          }
          unitMemory.set(sample.id, {
            nRestarts: sample.nRestarts,
            startMonotonicUs: sample.startMonotonicUs,
          });
        }
      }

      if (containerResult.status === "fulfilled" && containerResult.value) {
        const { startedAt } = containerResult.value;
        if (lastContainerStartedAt !== undefined && startedAt !== lastContainerStartedAt) {
          recordRestart("site", now);
        }
        lastContainerStartedAt = startedAt;
      }
    } catch {
      // Never fail on an observation error.
    } finally {
      polling = false;
    }
  }

  function active(): ProgramRestartNotice[] {
    const now = clock();
    const out: ProgramRestartNotice[] = [];
    for (const [program, entry] of entries) {
      if (!entry.notice) continue;
      if (now - entry.notice.lastRestartAt >= PROGRAM_QUIET_MS) {
        entry.notice = undefined;
        entry.restarts = entry.restarts.filter((t) => now - t < PROGRAM_QUIET_MS);
        continue;
      }
      out.push({
        program,
        since: entry.notice.since,
        day: entry.notice.day,
      });
    }
    return out;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  const pollMs = options.pollMs ?? POLL_MS;
  if ((unitsToPoll.length || queryContainer) && pollMs > 0) {
    void pollNow();
    timer = setInterval(() => void pollNow(), pollMs);
    timer.unref();
  }

  return {
    pollNow,
    active,
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      stop.abort();
    },
  };
}
