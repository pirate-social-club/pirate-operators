import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { insist } from "../../packages/community/common.ts";
import { publicGateways } from "../../packages/community/ipfs.ts";
import { privateDirectory, syncDirectory } from "./backend-state.ts";
import { communityDanceRendererSocket } from "./community-release-path.ts";
import { verifyRecord } from "./installed-records.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import {
  DanceRendererSlowStart,
  purgeDirectoryContents,
  verifyPinnedFfmpegTools,
  type PinnedFfmpegObservation,
} from "./community-dance-renderer-service.ts";
import {
  fetchCommunityDanceRendererSocket,
  verifyCommunityDanceRendererSocket,
} from "./community-dance-renderer-socket.ts";
import {
  readCommunityDanceRendererConfig,
  runCommunityDanceRendererMain,
  type CommunityDanceRendererProcessConfig,
} from "./community-dance-renderer-main.ts";

// Retain static import reference so the installed backend closure always ships
// community-dance-renderer-main.ts alongside community-dance-renderer-bootstrap.ts.
void runCommunityDanceRendererMain;

const MAIN_ENTRYPOINT = fileURLToPath(
  new URL("./community-dance-renderer-main.ts", import.meta.url),
);

export interface CommunityPackageDanceRenderer {
  ffmpegPath?: string;
  ffprobePath?: string;
  renderTimeoutMs?: number;
  ipfsTimeoutMs?: number;
  ipfsGateways?: readonly string[];
}

export interface SupervisedDanceRenderer {
  readonly socketPath: string;
  readonly tempRoot: string;
  readonly audioCacheDir: string;
  readonly ffmpeg: PinnedFfmpegObservation;
  childPid(): number | null;
  restartCount(): number;
  waitForReady(timeoutMs?: number): Promise<PinnedFfmpegObservation>;
  close(): Promise<void>;
}

async function ensurePrivateDir(path: string) {
  await mkdir(path, { mode: 0o700, recursive: false }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(path);
}

async function writePrivateJsonAtomic(path: string, value: unknown) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const file = await open(
    tmp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(value, null, 2) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  await syncDirectory(dirname(path));
}

function killProcessGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* process already gone */
    }
  }
}

/** The configuration file a renderer was started with, or null for any other
 * process, including one that has exited. */
async function rendererConfiguration(id: string): Promise<string | null> {
  let argv: string[];
  try {
    if ((await lstat(`/proc/${id}`)).uid !== process.getuid!()) return null;
    argv = (await readFile(`/proc/${id}/cmdline`, "utf8")).split("\0");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw error;
  }
  // Every argument is terminated, so the last element is empty.
  const [entrypoint, configPath] = argv.slice(-3, -1);
  return configPath && basename(entrypoint!) === basename(MAIN_ENTRYPOINT)
    ? configPath
    : null;
}

/** Whether a renderer is certainly another installation's: it listens on one
 * socket only, and that one is in another directory. */
async function listensElsewhere(id: string, socket: string): Promise<boolean> {
  try {
    const held = new Set<string>();
    for (const fd of await readdir(`/proc/${id}/fd`)) {
      const target = await readlink(`/proc/${id}/fd/${fd}`).catch(() => "");
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode) held.add(inode);
    }
    const directories: string[] = [];
    for (const row of (
      await readFile(`/proc/${id}/net/unix`, "utf8")
    ).split("\n")) {
      // Flags 00010000 mark a listening socket.
      const [, inode, path] =
        /^\S+ \S+ \S+ 00010000 \S+ \S+ +(\d+) (\/.*)$/.exec(row) ?? [];
      if (inode && held.has(inode)) directories.push(dirname(path!));
    }
    return directories.length > 0 && !directories.includes(dirname(socket));
  } catch {
    return false;
  }
}

/** Renderers started to listen on this socket, and whether any other running
 * renderer might have been. */
async function danceRenderersOf(socket: string) {
  const pids: number[] = [];
  let uncertain = false;
  for (const id of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(id)) continue;
    const configPath = await rendererConfiguration(id);
    if (configPath === null) continue;
    try {
      const config = await readCommunityDanceRendererConfig(configPath);
      if (communityDanceRendererSocket(config.readbackKeyFile) === socket)
        pids.push(Number(id));
    } catch {
      if (
        !(await listensElsewhere(id, socket)) &&
        (await rendererConfiguration(id)) !== null
      )
        uncertain = true;
    }
  }
  return { pids, uncertain };
}

/** A supervisor that is killed outright leaves its detached renderer running,
 * beside the one the next supervisor starts. Only for the holder of the
 * installation's lease: every renderer for this socket is then abandoned,
 * including one the dead supervisor had restarted. Signals nothing until every
 * running renderer is known to be this installation's or another's. */
export async function endAbandonedDanceRenderers(
  readbackKeyFile: string,
  waitMs = 5_000,
) {
  const socket = communityDanceRendererSocket(readbackKeyFile);
  for (let attempt = 0; ; attempt++) {
    const { pids, uncertain } = await danceRenderersOf(socket);
    if (pids.length === 0 && !uncertain) return;
    insist(
      attempt < waitMs / 100,
      uncertain
        ? "community_dance_renderer_ownership_uncertain"
        : "community_dance_renderer_abandoned",
      409,
    );
    if (!uncertain) for (const pid of pids) killProcessGroup(pid, "SIGKILL");
    await delay(100);
  }
}

async function pollRendererHealth(
  readbackKeyFile: string,
  timeoutMs: number,
  isChildAlive: () => boolean,
): Promise<PinnedFfmpegObservation> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (!isChildAlive()) {
      throw new DanceRendererSlowStart("community_dance_renderer_exited_before_ready");
    }
    try {
      const socketPath = await verifyCommunityDanceRendererSocket(readbackKeyFile);
      const response = await fetchCommunityDanceRendererSocket(
        socketPath,
        new Request("https://community-dance-renderer.internal/health", {
          method: "GET",
        }),
        3_000,
      );
      if (response.ok) {
        const body = (await response.json()) as {
          ok?: boolean;
          ffmpeg?: PinnedFfmpegObservation;
        };
        if (body.ok && body.ffmpeg?.ffmpegVersion) {
          return body.ffmpeg;
        }
      }
    } catch (error) {
      lastError = error;
    }
    await delay(50, undefined, { ref: false });
  }
  throw new DanceRendererSlowStart(
    `community_dance_renderer_ready_timeout:${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Spawns and supervises the standalone host community-dance-renderer process.
 * Verifies pinned ffmpeg/ffprobe before launch, cleans temp files on every
 * start/restart/close, and restarts automatically if the child dies mid-render. */
export async function superviseCommunityDanceRenderer(options: {
  stateRoot: string;
  readbackKeyFile: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  renderTimeoutMs?: number;
  ipfsTimeoutMs?: number;
  ipfsGateways?: readonly string[];
}): Promise<SupervisedDanceRenderer> {
  const ffmpeg = await verifyPinnedFfmpegTools({
    ffmpegPath: options.ffmpegPath,
    ffprobePath: options.ffprobePath,
  });

  const root = resolve(options.stateRoot);
  await privateDirectory(root);
  const serviceDir = resolve(root, "dance-renderer");
  const tempRoot = resolve(serviceDir, "tmp");
  const audioCacheDir = resolve(serviceDir, "audio-cache");
  await ensurePrivateDir(serviceDir);
  await ensurePrivateDir(tempRoot);
  await ensurePrivateDir(audioCacheDir);
  await purgeDirectoryContents(tempRoot);

  const configPath = join(serviceDir, "config.json");
  const config: CommunityDanceRendererProcessConfig = {
    schema: "pirate.community-dance-renderer-config/1",
    readbackKeyFile: options.readbackKeyFile,
    tempRoot,
    audioCacheDir,
    ipfsGateways: [...(options.ipfsGateways ?? publicGateways)],
    ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
    ...(options.ffprobePath ? { ffprobePath: options.ffprobePath } : {}),
    ...(options.renderTimeoutMs !== undefined
      ? { renderTimeoutMs: options.renderTimeoutMs }
      : {}),
    ...(options.ipfsTimeoutMs !== undefined
      ? { ipfsTimeoutMs: options.ipfsTimeoutMs }
      : {}),
  };
  await writePrivateJsonAtomic(configPath, config);

  let closing = false;
  let child: ChildProcess | null = null;
  let restarts = 0;
  let readyPromise: Promise<PinnedFfmpegObservation>;

  const rendererExecArgv = (execArgv: readonly string[]) => {
    const isTsxLoader = (value: string) =>
      value === "tsx" || /(?:^|\/)tsx(?:\/|$)/.test(value);
    const kept: string[] = [];
    for (let i = 0; i < execArgv.length; i++) {
      const arg = execArgv[i]!;
      if ((arg === "--import" || arg === "--loader") && i + 1 < execArgv.length) {
        if (isTsxLoader(execArgv[i + 1]!)) {
          i++;
          continue;
        }
        kept.push(arg, execArgv[++i]!);
        continue;
      }
      const eq = /^--(?:import|loader)=(.*)$/.exec(arg);
      if (eq && isTsxLoader(eq[1]!)) continue;
      kept.push(arg);
    }
    return kept;
  };

  const spawnChild = () => {
    // Node 24 executes TypeScript natively without tsx, avoiding a dedicated
    // esbuild daemon and tsx loader memory footprint while preserving any
    // explicit non-tsx preloads (such as test hooks).
    const proc = spawn(
      process.execPath,
      [...rendererExecArgv(process.execArgv), MAIN_ENTRYPOINT, configPath],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          TZ: "UTC",
          TMPDIR: tempRoot,
        },
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      },
    );
    child = proc;

    proc.once("exit", (code, signal) => {
      if (child === proc) child = null;
      if (closing) return;
      restarts++;
      process.stderr.write(
        JSON.stringify({
          event: "community-dance-renderer-restarting",
          previousCode: code,
          previousSignal: signal,
          restartCount: restarts,
          at: Date.now(),
        }) + "\n",
      );
      readyPromise = (async () => {
        await purgeDirectoryContents(tempRoot).catch(() => {});
        await delay(Math.min(1000, 100 * restarts), undefined, { ref: false });
        if (closing) throw new Error("community_dance_renderer_closing");
        const next = spawnChild();
        return pollRendererHealth(
          options.readbackKeyFile,
          15_000,
          () => child === next && next.exitCode === null && next.signalCode === null,
        );
      })();
      void readyPromise.catch(() => {});
    });

    return proc;
  };

  const initial = spawnChild();
  readyPromise = pollRendererHealth(
    options.readbackKeyFile,
    15_000,
    () => child === initial && initial.exitCode === null && initial.signalCode === null,
  );

  let verifiedFfmpeg: PinnedFfmpegObservation;
  let socketPath: string;
  try {
    verifiedFfmpeg = await readyPromise;
    socketPath = await verifyCommunityDanceRendererSocket(options.readbackKeyFile);
  } catch (error) {
    closing = true;
    const proc = child as ChildProcess | null;
    if (proc?.pid) killProcessGroup(proc.pid, "SIGKILL");
    await purgeDirectoryContents(tempRoot).catch(() => {});
    throw error;
  }

  return {
    socketPath,
    tempRoot,
    audioCacheDir,
    ffmpeg: verifiedFfmpeg,
    childPid: () => child?.pid ?? null,
    restartCount: () => restarts,
    async waitForReady(timeoutMs = 15_000) {
      assert(!closing, "community_dance_renderer_closed");
      return Promise.race([
        readyPromise,
        delay(timeoutMs, undefined, { ref: false }).then(() => {
          throw new Error("community_dance_renderer_ready_timeout");
        }),
      ]);
    },
    async close() {
      if (closing) return;
      closing = true;
      const proc = child;
      child = null;
      if (proc && proc.exitCode === null && proc.signalCode === null && proc.pid) {
        const exited = new Promise<void>((resolveExit) => {
          proc.once("exit", () => resolveExit());
        });
        killProcessGroup(proc.pid, "SIGTERM");
        const graceful = await Promise.race([
          exited.then(() => true),
          delay(5_000, false, { ref: false }),
        ]);
        if (!graceful && proc.exitCode === null && proc.signalCode === null && proc.pid) {
          killProcessGroup(proc.pid, "SIGKILL");
          await Promise.race([exited, delay(2_000, undefined, { ref: false })]);
        }
      }
      await purgeDirectoryContents(tempRoot).catch(() => {});
    },
  };
}

/** For a command that nothing starts again. A start has four time limits: 5 s
 * for each of three tool probes, and 15 s for the renderer to be ready. Five
 * attempts let a cold disk miss each of them once. */
export const ONE_SHOT_DANCE_RENDERER_START_ATTEMPTS = 5;

export interface DanceRendererStart {
  attempts?: number;
  signal?: AbortSignal;
}

/** Opens and supervises the host-side community-dance-renderer process bound
 * to the installation's private community-dance-renderer.sock Unix socket.
 * Makes one attempt unless told otherwise. Only a slow start, or a renderer
 * that ended before it was ready, is tried again: the renderer repeats the
 * probes, so it can end on one that its supervisor has just passed. */
export async function openInstalledCommunityDanceRenderer(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  danceRenderer: CommunityPackageDanceRenderer = {},
  start: DanceRendererStart = {},
): Promise<SupervisedDanceRenderer> {
  const policy = verifyRecord(binding.policy, binding.trust);
  const { installationId } = policy;
  insist(
    binding.lease.installationId === installationId,
    "community_dance_renderer_installation_changed",
    403,
  );
  insist(
    Boolean((policy.privatePractice ?? policy.privatePracticeTemplate)?.dance),
    "community_dance_renderer_policy_required",
    409,
  );
  const attempts = start.attempts ?? 1;
  for (let attempt = 1; ; attempt++) {
    // A renderer that a failed attempt killed can stay blocked on the same slow
    // disk well after the signal. Nothing else may start until it is gone.
    await endAbandonedDanceRenderers(
      policy.graph.readbackKeyFile,
      attempt === 1 ? 5_000 : 30_000,
    );
    try {
      return await superviseCommunityDanceRenderer({
        stateRoot,
        readbackKeyFile: policy.graph.readbackKeyFile,
        ...danceRenderer,
      });
    } catch (error) {
      if (
        !(error instanceof DanceRendererSlowStart) ||
        attempts <= 1 ||
        start.signal?.aborted
      )
        throw error;
      if (attempt >= attempts)
        throw new Error(
          `community_dance_renderer_start_attempts_exhausted:${attempts}:${error.message}`,
          { cause: error },
        );
      process.stderr.write(
        JSON.stringify({
          event: "community-dance-renderer-start-retrying",
          attempt,
          attempts,
          reason: error.message,
          at: Date.now(),
        }) + "\n",
      );
    }
  }
}
