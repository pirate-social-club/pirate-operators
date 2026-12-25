import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { MAX_AUDIO_BYTES } from "../../packages/community/common.ts";
import { RENDERER_AUDIO_CACHE_BYTES } from "../../packages/community-media/room.ts";
import { requireMedia, sha256 } from "../../packages/community-media/validation.ts";
import { privateDirectory } from "./backend-state.ts";

const exec = promisify(execFile);

export const PINNED_FFMPEG_MAJOR = 6;
export const PINNED_FFMPEG_MINOR = 1;
export const REQUIRED_FFMPEG_ENCODERS = ["libx264", "aac"] as const;

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;
const AUDIO_CACHE_FILE_RE = /^[0-9a-f]{64}\.audio$/;
const BLOB_ID_RE = /^[0-9a-f]{1,128}$/;

/** Checks read-only whether the community server's local R2 object store still
 * holds a SHA-256-verified copy of this song audio (under `public-ipfs/v1/` or
 * `staging/`). Fails closed (returns false) on any missing dir, SQLite error,
 * or digest mismatch so the renderer never drops the last local copy. */
export async function serverHasVerifiedSongAudio(
  mediaObjectsDir: string,
  audioSha256: string,
  expectedSize: number,
): Promise<boolean> {
  if (
    !DIGEST_HEX_RE.test(audioSha256) ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize <= 0
  ) {
    return false;
  }
  try {
    const indexDir = join(mediaObjectsDir, "miniflare-R2BucketObject");
    const indexEntries = await readdir(indexDir, { withFileTypes: true }).catch(
      () => [],
    );
    const sqliteFiles = indexEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
      .map((entry) => join(indexDir, entry.name));
    if (!sqliteFiles.length) return false;

    const topEntries = await readdir(mediaObjectsDir, {
      withFileTypes: true,
    }).catch(() => []);
    const blobDirs: string[] = [];
    for (const entry of topEntries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "blobs") {
        blobDirs.push(join(mediaObjectsDir, "blobs"));
      } else if (entry.name !== "miniflare-R2BucketObject") {
        blobDirs.push(join(mediaObjectsDir, entry.name, "blobs"));
      }
    }
    if (!blobDirs.length) return false;

    const candidateBlobs = new Set<string>();
    const ipfsPattern = `public-ipfs/v1/%/0x${audioSha256}`;
    for (const sqlitePath of sqliteFiles) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(sqlitePath, { readOnly: true, timeout: 1_000 });
        const hasTable =
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_mf_objects'",
            )
            .get() !== undefined;
        if (!hasTable) continue;
        const rows = db
          .prepare(
            `SELECT blob_id FROM _mf_objects
             WHERE blob_id IS NOT NULL AND size = ?
               AND (key LIKE ? OR key LIKE 'staging/%')`,
          )
          .all(expectedSize, ipfsPattern) as { blob_id?: unknown }[];
        for (const row of rows) {
          const blobId = typeof row.blob_id === "string" ? row.blob_id : "";
          if (BLOB_ID_RE.test(blobId)) candidateBlobs.add(blobId);
        }
      } catch {
        /* Fail closed across unreadable stores. */
      } finally {
        db?.close();
      }
    }

    for (const blobId of candidateBlobs) {
      for (const blobDir of blobDirs) {
        try {
          const raw = new Uint8Array(await readFile(join(blobDir, blobId)));
          if (
            raw.byteLength === expectedSize &&
            (await sha256(raw)) === audioSha256
          ) {
            return true;
          }
        } catch {
          /* Try other blob directories or candidate blobs. */
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function pruneDiskAudioCache(
  directory: string,
  maxDiskBytes: number,
  keepFile: string,
  canPruneFile?: (audioSha256: string, size: number) => Promise<boolean>,
) {
  // Never drop a renderer sound file unless we can positively confirm the
  // server still holds its own verified copy of that song.
  if (!canPruneFile) return;
  const entries = await readdir(directory).catch(() => [] as string[]);
  const files: { name: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const name of entries) {
    if (!AUDIO_CACHE_FILE_RE.test(name)) continue;
    try {
      const info = await stat(join(directory, name));
      if (!info.isFile()) continue;
      files.push({ name, size: info.size, mtimeMs: info.mtimeMs });
      total += info.size;
    } catch {
      /* Removed concurrently. */
    }
  }
  if (total <= maxDiskBytes) return;
  files.sort(
    (a, b) =>
      (a.name === keepFile ? 1 : 0) - (b.name === keepFile ? 1 : 0) ||
      a.mtimeMs - b.mtimeMs ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  for (const file of files) {
    if (total <= maxDiskBytes || file.name === keepFile) break;
    const digest = file.name.slice(0, 64);
    let allowed = false;
    try {
      allowed = await canPruneFile(digest, file.size);
    } catch {
      allowed = false;
    }
    if (!allowed) continue;
    await rm(join(directory, file.name), { force: true }).catch(() => {});
    total -= file.size;
  }
}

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

export interface HostVerifiedAudioCache {
  has(audioSha256: string): Promise<boolean>;
  read(audioSha256: string): Promise<Uint8Array | null>;
  write(audioSha256: string, bytes: Uint8Array): Promise<void>;
}

/** Host-side sha256-keyed verified audio cache (memory LRU + bounded private
 * 0700 disk LRU capped at RENDERER_AUDIO_CACHE_BYTES). Re-verifies SHA-256 on
 * every read so corrupted bytes are never trusted. */
export function createHostVerifiedAudioCache(options: {
  directory?: string;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  maxDiskBytes?: number;
  mediaObjectsDir?: string;
  canPruneFile?: (audioSha256: string, size: number) => Promise<boolean>;
  now?: () => number;
}): HostVerifiedAudioCache {
  const maxEntries = options.maxMemoryEntries ?? 16;
  const maxBytes = options.maxMemoryBytes ?? 128 * 1024 * 1024;
  const maxDiskBytes = options.maxDiskBytes ?? RENDERER_AUDIO_CACHE_BYTES;
  const now = options.now ?? Date.now;
  const canPruneFile =
    options.canPruneFile ??
    (options.mediaObjectsDir
      ? (digest: string, size: number) =>
          serverHasVerifiedSongAudio(options.mediaObjectsDir!, digest, size)
      : undefined);
  const memory = new Map<string, Uint8Array>();
  let memoryBytes = 0;

  const remember = (key: string, bytes: Uint8Array) => {
    const existing = memory.get(key);
    if (existing) {
      memoryBytes -= existing.byteLength;
      memory.delete(key);
    }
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

  const diskPath = (key: string) => join(options.directory!, `${key}.audio`);
  const touchDisk = async (key: string) => {
    if (!options.directory) return;
    const at = new Date(now());
    await utimes(diskPath(key), at, at).catch(() => {});
  };

  return {
    async has(audioSha256: string) {
      return (await this.read(audioSha256)) !== null;
    },
    async read(audioSha256: string) {
      if (!DIGEST_HEX_RE.test(audioSha256)) return null;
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
      if (!options.directory) return null;
      try {
        await privateDirectory(options.directory);
        const raw = new Uint8Array(await readFile(diskPath(audioSha256)));
        if (
          raw.byteLength > 0 &&
          raw.byteLength <= MAX_AUDIO_BYTES &&
          (await sha256(raw)) === audioSha256
        ) {
          remember(audioSha256, raw);
          await touchDisk(audioSha256);
          return raw;
        }
        await rm(diskPath(audioSha256), { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          await rm(diskPath(audioSha256), { force: true }).catch(() => {});
        }
      }
      return null;
    },
    async write(audioSha256: string, bytes: Uint8Array) {
      requireMedia(
        DIGEST_HEX_RE.test(audioSha256) &&
          bytes.byteLength > 0 &&
          bytes.byteLength <= MAX_AUDIO_BYTES &&
          (await sha256(bytes)) === audioSha256,
        "media_song_audio_mismatch",
        422,
      );
      remember(audioSha256, bytes);
      if (!options.directory || bytes.byteLength > maxDiskBytes) return;
      await privateDirectory(options.directory);
      const target = diskPath(audioSha256);
      const tmp = join(
        options.directory,
        `.tmp-${audioSha256.slice(0, 12)}-${randomBytes(8).toString("hex")}`,
      );
      const handle = await open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await rename(tmp, target);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      if (options.now) {
        const at = new Date(now());
        await utimes(target, at, at).catch(() => {});
      }
      await pruneDiskAudioCache(
        options.directory,
        maxDiskBytes,
        `${audioSha256}.audio`,
        canPruneFile,
      );
    },
  };
}
