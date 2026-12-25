#!/usr/bin/env node
/** Standalone host process serving FFmpegMediaProcessor over the private
 * community-dance-renderer.sock Unix socket. Supervised by web2-service.ts. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { privateDirectory } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import {
  communityDanceRendererService,
  DEFAULT_AUDIO_IPFS_TIMEOUT_MS,
  purgeDirectoryContents,
  verifyPinnedFfmpegTools,
} from "./community-dance-renderer-service.ts";
import { listenCommunityDanceRenderer } from "./community-dance-renderer-socket.ts";
import { DEFAULT_RENDER_TIMEOUT_MS } from "../../packages/community-media/ffmpeg.ts";
import { MAX_MEDIA_BYTES } from "../../packages/community-media/validation.ts";

export interface CommunityDanceRendererProcessConfig {
  schema: "pirate.community-dance-renderer-config/1";
  readbackKeyFile: string;
  tempRoot: string;
  audioCacheDir: string;
  mediaObjectsDir?: string;
  ipfsGateways: string[];
  ffmpegPath?: string;
  ffprobePath?: string;
  renderTimeoutMs?: number;
  ipfsTimeoutMs?: number;
}

async function ensurePrivateDir(path: string) {
  await mkdir(path, { mode: 0o700, recursive: false }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(path);
}

export async function readCommunityDanceRendererConfig(configPath: string) {
  const cfg = await readPrivateJSON<CommunityDanceRendererProcessConfig>(
    configPath,
    256 * 1024,
  );
  assert(
    cfg.schema === "pirate.community-dance-renderer-config/1" &&
      cfg.readbackKeyFile.startsWith("/") &&
      cfg.tempRoot.startsWith("/") &&
      cfg.audioCacheDir.startsWith("/") &&
      (cfg.mediaObjectsDir === undefined || cfg.mediaObjectsDir.startsWith("/")) &&
      Array.isArray(cfg.ipfsGateways),
    "community_dance_renderer_config_invalid",
  );
  return cfg;
}

export async function runCommunityDanceRendererMain(configPath: string) {
  const cfg = await readCommunityDanceRendererConfig(configPath);

  const ffmpeg = await verifyPinnedFfmpegTools({
    ffmpegPath: cfg.ffmpegPath,
    ffprobePath: cfg.ffprobePath,
  });

  await ensurePrivateDir(cfg.tempRoot);
  await ensurePrivateDir(cfg.audioCacheDir);
  // Clean any temporary artifacts left behind by a prior crash or restart.
  await purgeDirectoryContents(cfg.tempRoot);

  const renderTimeoutMs = cfg.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const ipfsTimeoutMs = cfg.ipfsTimeoutMs ?? DEFAULT_AUDIO_IPFS_TIMEOUT_MS;

  const service = communityDanceRendererService({
    tempRoot: cfg.tempRoot,
    audioCacheDir: cfg.audioCacheDir,
    mediaObjectsDir: cfg.mediaObjectsDir,
    ffmpeg,
    ipfsGateways: cfg.ipfsGateways,
    renderTimeoutMs,
    ipfsTimeoutMs,
  });

  const listener = await listenCommunityDanceRenderer(
    cfg.readbackKeyFile,
    service.dispatch,
  );

  process.stderr.write(
    JSON.stringify({
      event: "community-dance-renderer-ready",
      pid: process.pid,
      socketPath: listener.socketPath,
      ffmpegVersion: ffmpeg.ffmpegVersion,
      ffprobeVersion: ffmpeg.ffprobeVersion,
      encoders: ffmpeg.encoders,
      maxConcurrent: 1,
      maxInputBytes: MAX_MEDIA_BYTES,
      renderTimeoutMs,
      at: Date.now(),
    }) + "\n",
  );

  let closing = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = () => {
    if (closing) return;
    closing = true;
    service.abortActive();
    void (async () => {
      try {
        await listener.close();
      } finally {
        await purgeDirectoryContents(cfg.tempRoot).catch(() => {});
        resolveDone();
      }
    })();
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  try {
    await done;
  } finally {
    process.removeListener("SIGTERM", shutdown);
    process.removeListener("SIGINT", shutdown);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert(
    process.argv.length === 3 && process.argv[2]?.startsWith("/"),
    "supply_private_dance_renderer_configuration",
  );
  await runCommunityDanceRendererMain(process.argv[2]!);
}
