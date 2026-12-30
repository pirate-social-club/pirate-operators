import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, open, readdir, readFile, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { MAX_AUDIO_BYTES } from "../../packages/community/common.ts";
import { requireMedia, sha256 } from "../../packages/community-media/validation.ts";
import { privateDirectory } from "./backend-state.ts";

const exec = promisify(execFile);

export const PINNED_FFMPEG_MAJOR = 6;
export const PINNED_FFMPEG_MINOR = 1;
export const REQUIRED_FFMPEG_ENCODERS = ["libx264", "aac"] as const;

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;

export interface PinnedFfmpegObservation {
  ffmpegPath: string;
  ffprobePath: string;
  ffmpegVersion: string;
  ffprobeVersion: string;
  major: number;
  minor: number;
  encoders: readonly string[];
  verifiedAt: number;
}

export function parseFfmpegVersionLine(
  output: string,
  tool: "ffmpeg" | "ffprobe",
): { raw: string; major: number; minor: number } | null {
  const firstLine = output.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const prefix = new RegExp(`^${tool}\\s+version\\s+(\\S+)`);
  const match = prefix.exec(firstLine);
  if (!match?.[1]) return null;
  const raw = match[1];
  const semver = /^n?(\d+)\.(\d+)(?:\.\d+)?/.exec(raw);
  if (!semver?.[1] || !semver[2]) return null;
  const major = Number(semver[1]);
  const minor = Number(semver[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return { raw, major, minor };
}

const PROBE_TIMEOUT_MS = 5_000;

/** The renderer did not start in time, which a cold disk can cause. The same
 * start may succeed once the files it read are cached. */
export class DanceRendererSlowStart extends Error {}

async function probeTool(
  path: string,
  args: string[],
  maxBuffer: number,
  refusal: string,
): Promise<string> {
  try {
    const { stdout } = await exec(path, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer,
      killSignal: "SIGKILL",
    });
    return stdout;
  } catch (error) {
    // Node sets `killed` only when it ended the tool at the time limit.
    if ((error as { killed?: boolean }).killed === true)
      throw new DanceRendererSlowStart(
        `dance_renderer_probe_timeout:${[path, ...args].join(" ")}:${PROBE_TIMEOUT_MS}ms`,
      );
    throw new Error(
      `${refusal}:${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Verifies that pinned ffmpeg and ffprobe (6.1.x, identical version strings,
 * with libx264 and aac encoders) are installed on the host. Fails closed. */
export async function verifyPinnedFfmpegTools(options?: {
  ffmpegPath?: string;
  ffprobePath?: string;
}): Promise<PinnedFfmpegObservation> {
  const ffmpegPath = options?.ffmpegPath ?? "ffmpeg";
  const ffprobePath = options?.ffprobePath ?? "ffprobe";

  const ffmpegStdout = await probeTool(
    ffmpegPath,
    ["-version"],
    256 * 1024,
    `dance_renderer_ffmpeg_missing:${ffmpegPath}`,
  );
  const ffprobeStdout = await probeTool(
    ffprobePath,
    ["-version"],
    256 * 1024,
    `dance_renderer_ffprobe_missing:${ffprobePath}`,
  );

  const parsedFfmpeg = parseFfmpegVersionLine(ffmpegStdout, "ffmpeg");
  const parsedFfprobe = parseFfmpegVersionLine(ffprobeStdout, "ffprobe");
  if (!parsedFfmpeg) {
    throw new Error("dance_renderer_ffmpeg_version_unparseable");
  }
  if (!parsedFfprobe) {
    throw new Error("dance_renderer_ffprobe_version_unparseable");
  }
  if (parsedFfmpeg.raw !== parsedFfprobe.raw) {
    throw new Error(
      `dance_renderer_ffmpeg_ffprobe_version_mismatch:${parsedFfmpeg.raw}!=${parsedFfprobe.raw}`,
    );
  }
  if (
    parsedFfmpeg.major !== PINNED_FFMPEG_MAJOR ||
    parsedFfmpeg.minor !== PINNED_FFMPEG_MINOR
  ) {
    throw new Error(
      `dance_renderer_ffmpeg_version_unpinned:${parsedFfmpeg.raw}:expected_${PINNED_FFMPEG_MAJOR}.${PINNED_FFMPEG_MINOR}.x`,
    );
  }

  const encodersStdout = await probeTool(
    ffmpegPath,
    ["-hide_banner", "-encoders"],
    512 * 1024,
    "dance_renderer_ffmpeg_encoders_unreadable",
  );

  for (const encoder of REQUIRED_FFMPEG_ENCODERS) {
    const pattern = new RegExp(`^\\s*[A-Z.]{6}\\s+${encoder}\\b`, "m");
    if (!pattern.test(encodersStdout)) {
      throw new Error(`dance_renderer_ffmpeg_encoder_missing:${encoder}`);
    }
  }

  return {
    ffmpegPath,
    ffprobePath,
    ffmpegVersion: parsedFfmpeg.raw,
    ffprobeVersion: parsedFfprobe.raw,
    major: parsedFfmpeg.major,
    minor: parsedFfmpeg.minor,
    encoders: [...REQUIRED_FFMPEG_ENCODERS],
    verifiedAt: Date.now(),
  };
}

/** Removes all files and subdirectories inside a private working directory
 * without deleting the directory itself. Used on startup, restart, and shutdown. */
export async function purgeDirectoryContents(directory: string): Promise<void> {
  await privateDirectory(directory);
  const entries = await readdir(directory);
  for (const entry of entries) {
    await rm(join(directory, entry), { recursive: true, force: true });
  }
}

const DISK_ENTRY_RE = /^([0-9a-f]{64})\.audio$/;

export interface HostVerifiedAudioCache {
  has(audioSha256: string): Promise<boolean>;
  read(audioSha256: string): Promise<Uint8Array | null>;
  write(audioSha256: string, bytes: Uint8Array): Promise<void>;
  pin?(audioSha256: string): () => void;
}

/** Host-side sha256-keyed verified audio cache (memory LRU + bounded private 0700 disk).
 * Re-verifies SHA-256 on every read so corrupted bytes are never trusted. */
export function createHostVerifiedAudioCache(options: {
  directory?: string;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  maxDiskEntries?: number;
  maxDiskBytes?: number;
}): HostVerifiedAudioCache {
  const maxEntries = options.maxMemoryEntries ?? 16;
  const maxBytes = options.maxMemoryBytes ?? 128 * 1024 * 1024;
  const maxDiskEntries = options.maxDiskEntries ?? 64;
  const maxDiskBytes = options.maxDiskBytes ?? 512 * 1024 * 1024;
  const dir = options.directory;
  const memory = new Map<string, Uint8Array>();
  const disk = new Map<string, number>();
  const inUse = new Map<string, number>();
  const deferred = new Set<string>();
  let memoryBytes = 0, diskBytes = 0;
  const diskPath = (key: string) => join(dir!, `${key}.audio`);

  const dropDisk = (k: string) => { const p = disk.get(k); if (p !== undefined) { diskBytes -= p; disk.delete(k); } };
  const setDisk = (k: string, sz: number) => { dropDisk(k); disk.set(k, sz); diskBytes += sz; };
  const pruneDisk = async () => {
    if (!dir) return;
    deferred.clear();
    for (const [k, sz] of [...disk]) {
      if (disk.size <= maxDiskEntries && diskBytes <= maxDiskBytes) break;
      if (inUse.get(k)) { deferred.add(k); continue; }
      try { await rm(diskPath(k), { force: true }); } catch { continue; }
      disk.delete(k); diskBytes -= sz;
    }
  };
  const hold = (k: string) => inUse.set(k, (inUse.get(k) ?? 0) + 1);
  const release = (k: string) => {
    const n = (inUse.get(k) ?? 0) - 1;
    if (n > 0) inUse.set(k, n); else { inUse.delete(k); if (deferred.delete(k)) return pruneDisk(); }
  };
  const touchDisk = (k: string) => {
    const sz = disk.get(k);
    if (sz !== undefined) { disk.delete(k); disk.set(k, sz); const now = new Date(); return utimes(diskPath(k), now, now).catch(() => {}); }
  };
  const initDisk = async () => {
    await privateDirectory(dir!);
    const found: [string, number, number][] = [];
    for (const name of await readdir(dir!)) {
      if (name.startsWith(".tmp-")) { await rm(join(dir!, name), { force: true }).catch(() => {}); continue; }
      const m = DISK_ENTRY_RE.exec(name);
      const info = m && await lstat(join(dir!, name)).catch(() => null);
      if (m && info?.isFile()) found.push([m[1]!, info.size, info.mtimeMs]);
    }
    found.sort((a, b) => a[2] - b[2] || a[0].localeCompare(b[0]));
    for (const [k, sz] of found) setDisk(k, sz);
    await pruneDisk();
  };
  let diskInit: Promise<void> | null = dir ? initDisk() : null;
  diskInit?.catch(() => { diskInit = null; });
  const ready = () => (diskInit ??= initDisk());

  const remember = (key: string, bytes: Uint8Array) => {
    const existing = memory.get(key);
    if (existing) { memoryBytes -= existing.byteLength; memory.delete(key); }
    if (bytes.byteLength > maxBytes) return;
    memory.set(key, Uint8Array.from(bytes));
    memoryBytes += bytes.byteLength;
    while (memory.size > maxEntries || memoryBytes > maxBytes) {
      const oldest = memory.keys().next().value;
      if (!oldest) break;
      memoryBytes -= memory.get(oldest)?.byteLength ?? 0;
      memory.delete(oldest);
    }
  };

  return {
    pin(audioSha256: string) {
      if (!DIGEST_HEX_RE.test(audioSha256)) return () => {};
      let active = true;
      hold(audioSha256);
      return () => { if (active) { active = false; void release(audioSha256)?.catch(() => {}); } };
    },
    async has(audioSha256: string) {
      return (await this.read(audioSha256)) !== null;
    },
    async read(audioSha256: string) {
      if (!DIGEST_HEX_RE.test(audioSha256)) return null;
      hold(audioSha256);
      try {
        if (dir) await ready();
        const inMem = memory.get(audioSha256);
        if (inMem) {
          if ((await sha256(inMem)) === audioSha256) {
            memory.delete(audioSha256);
            memory.set(audioSha256, inMem);
            await touchDisk(audioSha256);
            return inMem.slice();
          }
          memoryBytes -= inMem.byteLength;
          memory.delete(audioSha256);
        }
        if (!dir) return null;
        try {
          await privateDirectory(dir);
          const raw = new Uint8Array(await readFile(diskPath(audioSha256)));
          if (raw.byteLength > 0 && raw.byteLength <= MAX_AUDIO_BYTES && (await sha256(raw)) === audioSha256) {
            remember(audioSha256, raw);
            setDisk(audioSha256, raw.byteLength);
            await touchDisk(audioSha256);
            return raw;
          }
          await rm(diskPath(audioSha256), { force: true });
          dropDisk(audioSha256);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") dropDisk(audioSha256);
          else if (await rm(diskPath(audioSha256), { force: true }).then(() => true, () => false)) dropDisk(audioSha256);
        }
        return null;
      } finally {
        await release(audioSha256);
      }
    },
    async write(audioSha256: string, bytes: Uint8Array) {
      requireMedia(
        DIGEST_HEX_RE.test(audioSha256) && bytes.byteLength > 0 &&
          bytes.byteLength <= MAX_AUDIO_BYTES && (await sha256(bytes)) === audioSha256,
        "media_song_audio_mismatch", 422,
      );
      remember(audioSha256, bytes);
      if (!dir) return;
      hold(audioSha256);
      try {
        await ready();
        await privateDirectory(dir);
        const tmp = join(dir, `.tmp-${audioSha256.slice(0, 12)}-${randomBytes(8).toString("hex")}`);
        const handle = await open(tmp, "wx", 0o600);
        try {
          try { await handle.writeFile(bytes); await handle.sync(); }
          finally { await handle.close(); }
          await rename(tmp, diskPath(audioSha256));
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
        setDisk(audioSha256, bytes.byteLength);
        await pruneDisk();
      } finally {
        await release(audioSha256);
      }
    },
  };
}
