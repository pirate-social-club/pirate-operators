// Build a deterministic UnixFS v1 CAR for the signed-out HNS/ENS listener entrance.
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import {
  listenerContentSecurityPolicy,
  parseListenerConfig,
  type ListenerEntranceConfig,
} from "../src/listener/model.ts";
import { PROTOCOL_VERSION, paths } from "../src/model.ts";
import { PACKING, listFiles, packDirectory } from "./lib/car.ts";
import {
  bootLoader,
  gzipBytes,
  initialBudget,
  sha256Hex,
  staticGraph,
  type FileDigest,
  type ViteManifest,
} from "./lib/release.ts";

const appRoot = fileURLToPath(new URL("..", import.meta.url));

export const LISTENER_REDIRECTS =
  "# Subdomain and DNSLink gateway fallback.\n/* /not-found/index.html 404\n";

function escapeText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttribute(value: string) {
  return escapeText(value).replace(/"/g, "&quot;");
}

function listenerDocumentHtml(input: {
  readonly config: ListenerEntranceConfig;
  readonly policy: string;
  readonly title: string;
  readonly page: "community" | "not-found";
  readonly indexable: boolean;
}): string {
  const canonicalUrl = `${input.config.canonicalOrigin}/`;
  const configJson = JSON.stringify(input.config).replace(/</g, "\\u003c");
  const metaRows = input.indexable
    ? [
        `<link rel="canonical" href="${escapeAttribute(canonicalUrl)}">`,
        `<meta property="og:type" content="website">`,
        `<meta property="og:title" content="${escapeAttribute(input.title)}">`,
        `<meta property="og:url" content="${escapeAttribute(canonicalUrl)}">`,
      ]
    : [`<meta name="robots" content="noindex">`];
  return [
    "<!doctype html>",
    `<html lang="en" dir="ltr" class="dark">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`,
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(input.policy)}">`,
    `<meta name="referrer" content="no-referrer">`,
    `<title>${escapeText(input.title)}</title>`,
    ...metaRows,
    `<script id="pirate-listener-config" type="application/json">${configJson}</script>`,
    `<script type="module" src="${paths.boot}"></script>`,
    "</head>",
    `<body data-page="${input.page}">`,
    `<div id="app"></div>`,
    `<noscript><p>JavaScript is required to load live community posts from ${escapeText(input.config.canonicalOrigin)}.</p></noscript>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function listenerDocuments(
  config: ListenerEntranceConfig,
  siteTitle?: string,
) {
  const policy = listenerContentSecurityPolicy(config.canonicalOrigin);
  const host = new URL(config.canonicalOrigin).host;
  return {
    policy,
    index: listenerDocumentHtml({
      config,
      policy,
      title: siteTitle ?? host,
      page: "community",
      indexable: true,
    }),
    notFound: listenerDocumentHtml({
      config,
      policy,
      title: `Page not found · ${host}`,
      page: "not-found",
      indexable: false,
    }),
  };
}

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

  const pkg = JSON.parse(
    await readFile(join(appRoot, "package.json"), "utf8"),
  ) as { version: string };
  const version = `${pkg.version}+${sourceCommit.slice(0, 8)}`;

  const outDir = await allocateBuildOutDir(options.outDir, appRoot);
  const clientOutDir = join(outDir, "client");
  const siteDir = join(outDir, "site");
  const carDir = join(outDir, "car");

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
  const boot = bootLoader({ version, entry, preloads, styles });

  const writeSite = async (relPath: string, body: string | Uint8Array) => {
    const clean = relPath.replace(/^\/+/, "");
    const target = join(siteDir, clean);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  };

  await cp(join(clientOutDir, "app"), join(siteDir, "app"), {
    recursive: true,
  });
  await writeSite(paths.boot, boot);

  const { policy, index, notFound } = listenerDocuments(
    config,
    options.siteTitle,
  );
  await writeSite("/index.html", index);
  await writeSite("/not-found/index.html", notFound);
  await writeSite("/_redirects", LISTENER_REDIRECTS);

  const digest = async (
    relativePaths: readonly string[],
  ): Promise<FileDigest[]> =>
    Promise.all(
      relativePaths.map(async (rel) => {
        const bytes = await readFile(join(siteDir, rel));
        return {
          path: `/${rel}`,
          bytes: bytes.byteLength,
          sha256: sha256Hex(bytes),
        };
      }),
    );

  const allSiteFiles = await listFiles(siteDir);
  const releaseAssetPaths = allSiteFiles.filter((p) => p.startsWith("app/"));
  const release = {
    schema: "pirate.web-release/1",
    mode: "listener" as const,
    canonicalOrigin: config.canonicalOrigin,
    ...(config.expectedCommunityId !== undefined
      ? { expectedCommunityId: config.expectedCommunityId }
      : {}),
    version,
    sourceCommit,
    sourceTreeDirty,
    protocolVersions: [PROTOCOL_VERSION],
    entry,
    boot: paths.boot,
    assets: await digest(releaseAssetPaths),
  };
  const releaseJson = JSON.stringify(release, null, 2) + "\n";
  await writeSite("/app/release.json", releaseJson);

  const budgetLines = [
    {
      path: paths.boot,
      bytes: Buffer.byteLength(boot),
      gzipBytes: gzipBytes(boot),
    },
    ...(await Promise.all(
      graph.map(async (chunk) => {
        const bytes = await readFile(join(siteDir, chunk.file));
        return {
          path: `/${chunk.file}`,
          bytes: bytes.byteLength,
          gzipBytes: gzipBytes(bytes),
        };
      }),
    )),
  ];
  const budget = initialBudget(budgetLines);
  if (!budget.withinBudget) {
    throw new Error(
      `build_refused:initial_js_budget_exceeded:${budget.totalGzipBytes}>${budget.limitGzipBytes}`,
    );
  }
  await writeFile(
    join(outDir, "budget.json"),
    JSON.stringify(budget, null, 2) + "\n",
  );

  const packed = await packDirectory(siteDir);
  await mkdir(carDir, { recursive: true });
  await writeFile(join(carDir, "site.car"), packed.car);
  const carRecord = {
    schema: "pirate.web-car/1",
    mode: "listener" as const,
    canonicalOrigin: config.canonicalOrigin,
    ...(config.expectedCommunityId !== undefined
      ? { expectedCommunityId: config.expectedCommunityId }
      : {}),
    rootCid: packed.rootCid,
    carSha256: packed.carSha256,
    carBytes: packed.car.byteLength,
    blockCount: packed.blockCount,
    fileCount: packed.fileCount,
    packing: PACKING,
    release: version,
    sourceCommit,
    releaseManifestSha256: sha256Hex(releaseJson),
  };
  await writeFile(
    join(carDir, "car.json"),
    JSON.stringify(carRecord, null, 2) + "\n",
  );

  return {
    outDir,
    siteDir,
    carDir,
    carRecord,
    budget,
    policy,
  };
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
