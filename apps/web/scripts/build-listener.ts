// Build a deterministic UnixFS v1 CAR for the signed-out HNS/ENS listener entrance.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { parseListenerConfig } from "../src/listener/model.ts";
import { listFiles } from "./lib/car.ts";
import {
  LISTENER_REDIRECTS,
  listenerDocuments,
} from "./lib/listener-documents.ts";
import { packListenerSite, type ListenerClient } from "./lib/listener-site.ts";
import { staticGraph, type ViteManifest } from "./lib/release.ts";

const appRoot = fileURLToPath(new URL("..", import.meta.url));

export { LISTENER_REDIRECTS, listenerDocuments };

export interface BuildListenerOptions {
  readonly canonicalOrigin: string;
  readonly expectedCommunityId?: string;
  readonly outDir?: string;
  readonly siteTitle?: string;
  readonly sourceCommit?: string;
}

export function resolveListenerProvenance(input: {
  readonly overrideCommit?: string;
  readonly gitHead?: string;
  readonly gitStatusPorcelain?: string;
}): { readonly sourceCommit: string; readonly sourceTreeDirty: boolean } {
  const sourceCommit = input.overrideCommit ?? input.gitHead;
  if (!sourceCommit) throw new Error("build_refused:source_commit_unknown");
  const worktreeDirty =
    input.gitStatusPorcelain === undefined || input.gitStatusPorcelain !== "";
  const commitMismatch =
    input.overrideCommit !== undefined &&
    (input.gitHead === undefined || input.overrideCommit !== input.gitHead);
  return {
    sourceCommit,
    sourceTreeDirty: worktreeDirty || commitMismatch,
  };
}

export async function allocateBuildOutDir(
  requestedOutDir?: string,
  baseDir = appRoot,
): Promise<string> {
  if (requestedOutDir !== undefined) {
    const target = resolve(baseDir, requestedOutDir);
    await mkdir(dirname(target), { recursive: true });
    try {
      await mkdir(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`build_refused:out_dir_exists:${target}`);
      }
      throw error;
    }
    return target;
  }
  const parent = join(baseDir, "dist/listener");
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, "build-"));
}

/** Compile the browser client. Its files name no origin or community. */
export async function buildListenerClient(
  clientOutDir: string,
): Promise<ListenerClient> {
  await build({
    root: appRoot,
    configFile: join(appRoot, "vite.listener.config.ts"),
    logLevel: "warn",
    build: {
      outDir: clientOutDir,
      emptyOutDir: false,
    },
  });

  const manifest = JSON.parse(
    await readFile(join(clientOutDir, ".vite/manifest.json"), "utf8"),
  ) as ViteManifest;
  const entryKey = "src/listener/entry.tsx";
  const graph = staticGraph(manifest, entryKey);
  const entry = `/${graph[0]!.file}`;
  const preloads = graph.slice(1).map((chunk) => `/${chunk.file}`);
  const styles = [...new Set(graph.flatMap((chunk) => chunk.css ?? []))].map(
    (file) => `/${file}`,
  );
  const assets = new Map<string, Uint8Array>();
  for (const file of await listFiles(join(clientOutDir, "app")))
    assets.set(`/app/${file}`, await readFile(join(clientOutDir, "app", file)));
  return { entry, preloads, styles, assets };
}

export async function listenerVersion(sourceCommit: string): Promise<string> {
  const pkg = JSON.parse(
    await readFile(join(appRoot, "package.json"), "utf8"),
  ) as { version: string };
  return `${pkg.version}+${sourceCommit.slice(0, 8)}`;
}

export async function buildListenerRelease(options: BuildListenerOptions) {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin: options.canonicalOrigin,
    ...(options.expectedCommunityId !== undefined
      ? { expectedCommunityId: options.expectedCommunityId }
      : {}),
  });

  const git = (...args: string[]) => {
    try {
      return execFileSync("git", args, {
        cwd: appRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return undefined;
    }
  };
  const { sourceCommit, sourceTreeDirty } = resolveListenerProvenance({
    overrideCommit: options.sourceCommit ?? process.env.SOURCE_COMMIT,
    gitHead: git("rev-parse", "HEAD"),
    gitStatusPorcelain: git("status", "--porcelain"),
  });

  const version = await listenerVersion(sourceCommit);
  const outDir = await allocateBuildOutDir(options.outDir, appRoot);

  const client = await buildListenerClient(join(outDir, "client"));
  return packListenerSite({
    outDir,
    config,
    siteTitle: options.siteTitle,
    version,
    sourceCommit,
    sourceTreeDirty,
    client,
  });
}

function parseCliArgs(argv: readonly string[]): BuildListenerOptions {
  let canonicalOrigin = process.env.CANONICAL_ORIGIN;
  let expectedCommunityId = process.env.EXPECTED_COMMUNITY_ID;
  let outDir = process.env.LISTENER_OUT_DIR;
  let siteTitle = process.env.LISTENER_SITE_TITLE;
  let sourceCommit = process.env.SOURCE_COMMIT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--canonical-origin" && next) {
      canonicalOrigin = next;
      i++;
    } else if (arg === "--expected-community-id" && next) {
      expectedCommunityId = next;
      i++;
    } else if (arg === "--out-dir" && next) {
      outDir = next;
      i++;
    } else if (arg === "--site-title" && next) {
      siteTitle = next;
      i++;
    } else if (arg === "--source-commit" && next) {
      sourceCommit = next;
      i++;
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }
  if (!canonicalOrigin)
    throw new Error("build_refused:canonical_origin_required");
  return {
    canonicalOrigin,
    ...(expectedCommunityId !== undefined ? { expectedCommunityId } : {}),
    ...(outDir ? { outDir } : {}),
    ...(siteTitle ? { siteTitle } : {}),
    ...(sourceCommit ? { sourceCommit } : {}),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const result = await buildListenerRelease(
    parseCliArgs(process.argv.slice(2)),
  );
  console.log(
    JSON.stringify({
      canonicalOrigin: result.carRecord.canonicalOrigin,
      version: result.carRecord.release,
      sourceCommit: result.carRecord.sourceCommit,
      outDir: result.outDir,
      rootCid: result.carRecord.rootCid,
      carSha256: result.carRecord.carSha256,
      carBytes: result.carRecord.carBytes,
      initialJsGzipBytes: result.budget.totalGzipBytes,
      limitGzipBytes: result.budget.limitGzipBytes,
    }),
  );
}
