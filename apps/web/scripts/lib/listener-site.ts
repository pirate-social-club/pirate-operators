// Assemble and pack one listener site from compiled browser files. No Vite,
// Git or package.json here: the installed host runs this code too.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ListenerEntranceConfig } from "../../src/listener/model.ts";
import { PROTOCOL_VERSION, paths } from "../../src/model.ts";
import { PACKING, packDirectory } from "./car.ts";
import { LISTENER_REDIRECTS, listenerDocuments } from "./listener-documents.ts";
import {
  bootLoader,
  gzipBytes,
  initialBudget,
  sha256Hex,
  type FileDigest,
} from "./release.ts";

export interface ListenerClient {
  readonly entry: string;
  readonly preloads: readonly string[];
  readonly styles: readonly string[];
  /** Compiled files by site path, without the boot loader. */
  readonly assets: ReadonlyMap<string, Uint8Array>;
}

export function digestAssets(
  assets: ReadonlyMap<string, Uint8Array>,
): FileDigest[] {
  return [...assets]
    .map(([path, bytes]) => ({
      path,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
    }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

/** The boot loader and every file the browser loads before first use. */
export function listenerBudget(client: ListenerClient, boot: string) {
  const budget = initialBudget(
    [paths.boot, client.entry, ...client.preloads].map((path) => {
      const bytes =
        path === paths.boot ? Buffer.from(boot) : client.assets.get(path);
      if (!bytes) throw new Error(`build_refused:asset_missing:${path}`);
      return { path, bytes: bytes.byteLength, gzipBytes: gzipBytes(bytes) };
    }),
  );
  if (!budget.withinBudget)
    throw new Error(
      `build_refused:initial_js_budget_exceeded:${budget.totalGzipBytes}>${budget.limitGzipBytes}`,
    );
  return budget;
}

export async function packListenerSite(input: {
  /** An existing directory that only this run writes to. */
  readonly outDir: string;
  readonly config: ListenerEntranceConfig;
  readonly siteTitle?: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly sourceTreeDirty: boolean;
  readonly client: ListenerClient;
}) {
  const { outDir, config, version, sourceCommit, client } = input;
  const siteDir = join(outDir, "site");
  const carDir = join(outDir, "car");
  const writeSite = async (path: string, body: string | Uint8Array) => {
    const target = join(siteDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  };

  const boot = bootLoader({ version, ...client });
  const budget = listenerBudget(client, boot);
  const assets = new Map(client.assets).set(paths.boot, Buffer.from(boot));
  for (const [path, bytes] of assets) await writeSite(path, bytes);

  const { policy, index, notFound } = listenerDocuments(
    config,
    input.siteTitle,
  );
  await writeSite("/index.html", index);
  await writeSite("/not-found/index.html", notFound);
  await writeSite("/_redirects", LISTENER_REDIRECTS);

  const identity = {
    mode: "listener" as const,
    canonicalOrigin: config.canonicalOrigin,
    ...(config.expectedCommunityId !== undefined
      ? { expectedCommunityId: config.expectedCommunityId }
      : {}),
  };
  const release = {
    schema: "pirate.web-release/1",
    ...identity,
    version,
    sourceCommit,
    sourceTreeDirty: input.sourceTreeDirty,
    protocolVersions: [PROTOCOL_VERSION],
    entry: client.entry,
    boot: paths.boot,
    assets: digestAssets(assets),
  };
  const releaseJson = JSON.stringify(release, null, 2) + "\n";
  await writeSite("/app/release.json", releaseJson);
  await writeFile(
    join(outDir, "budget.json"),
    JSON.stringify(budget, null, 2) + "\n",
  );

  const packed = await packDirectory(siteDir);
  await mkdir(carDir, { recursive: true });
  await writeFile(join(carDir, "site.car"), packed.car);
  const carRecord = {
    schema: "pirate.web-car/1",
    ...identity,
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
  return { outDir, siteDir, carDir, carRecord, budget, policy };
}
