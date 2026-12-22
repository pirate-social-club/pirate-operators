// A listener bundle is the release-built half of the .eth page: compiled
// browser files, the packer and an inventory. The host adds only its web
// origin and community ID.
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseListenerConfig } from "../../src/listener/model.ts";
import { PROTOCOL_VERSION, paths } from "../../src/model.ts";
import { PACKING, listFiles } from "./car.ts";
import { verifyListenerArchive } from "./listener-archive.ts";
import {
  digestAssets,
  listenerBudget,
  packListenerSite,
  type ListenerClient,
} from "./listener-site.ts";
import { bootLoader, sha256Hex, type FileDigest } from "./release.ts";

export const BUNDLE_SCHEMA = "pirate.listener-bundle/1";
export const INVENTORY_FILE = "inventory.json";
export const PACKER_FILE = "pack-listener.mjs";

export interface ListenerInventory {
  readonly schema: typeof BUNDLE_SCHEMA;
  readonly version: string;
  readonly sourceCommit: string;
  readonly sourceTreeDirty: false;
  readonly protocolVersions: readonly number[];
  readonly packing: typeof PACKING;
  readonly entry: string;
  readonly preloads: readonly string[];
  readonly styles: readonly string[];
  /** Every site file under /app except release.json, boot loader included. */
  readonly assets: readonly FileDigest[];
}

/** Values the host takes from its signed release, never from the bundle. */
export interface BundlePins {
  readonly inventorySha256: string;
  readonly version: string;
  readonly sourceCommit: string;
}

export function listenerInventory(input: {
  readonly version: string;
  readonly sourceCommit: string;
  readonly client: ListenerClient;
}): ListenerInventory {
  const { version, sourceCommit, client } = input;
  const boot = bootLoader({ version, ...client });
  listenerBudget(client, boot);
  return {
    schema: BUNDLE_SCHEMA,
    version,
    sourceCommit,
    sourceTreeDirty: false,
    protocolVersions: [PROTOCOL_VERSION],
    packing: PACKING,
    entry: client.entry,
    preloads: client.preloads,
    styles: client.styles,
    assets: digestAssets(
      new Map(client.assets).set(paths.boot, Buffer.from(boot)),
    ),
  };
}

/** A link or a folder others can write to could swap files under the check. */
async function requireOwnBundle(bundleDir: string) {
  for (const [path, directory] of [
    [bundleDir, true],
    [join(bundleDir, "app"), true],
    [join(bundleDir, INVENTORY_FILE), false],
  ] as const) {
    const info = await lstat(path);
    if (directory ? !info.isDirectory() : !info.isFile())
      throw new Error("bundle_link_refused");
    if (info.mode & 0o022) throw new Error("bundle_writable_by_others");
  }
}

/** Read each file once and keep those bytes, so a checked file cannot change
 * before it is packed. */
async function readBundle(bundleDir: string, pins: BundlePins) {
  if (!/^[0-9a-f]{64}$/.test(pins.inventorySha256))
    throw new Error("inventory_digest_required");
  if (!/^[0-9a-f]{40}$/.test(pins.sourceCommit))
    throw new Error("full_commit_required");
  await requireOwnBundle(bundleDir);
  const inventoryBytes = await readFile(join(bundleDir, INVENTORY_FILE));
  if (sha256Hex(inventoryBytes) !== pins.inventorySha256)
    throw new Error("bundle_inventory_mismatch");
  const inventory = JSON.parse(inventoryBytes.toString()) as ListenerInventory;
  if (
    inventory.schema !== BUNDLE_SCHEMA ||
    inventory.version !== pins.version ||
    inventory.sourceCommit !== pins.sourceCommit ||
    inventory.sourceTreeDirty !== false ||
    !isDeepStrictEqual(inventory.protocolVersions, [PROTOCOL_VERSION]) ||
    !isDeepStrictEqual(inventory.packing, PACKING)
  )
    throw new Error("bundle_identity_mismatch");

  const assets = new Map<string, Uint8Array>();
  for (const file of await listFiles(join(bundleDir, "app")))
    assets.set(`/app/${file}`, await readFile(join(bundleDir, "app", file)));
  const { entry, preloads, styles } = inventory;
  const boot = bootLoader({
    version: inventory.version,
    entry,
    preloads,
    styles,
  });
  if (
    !isDeepStrictEqual(digestAssets(assets), inventory.assets) ||
    !Buffer.from(assets.get(paths.boot) ?? []).equals(Buffer.from(boot)) ||
    [entry, ...preloads, ...styles].some((path) => !assets.has(path))
  )
    throw new Error("bundle_assets_mismatch");
  assets.delete(paths.boot);
  return { inventory, client: { entry, preloads, styles, assets } };
}

/** Pack the .eth page for one community. Writes only to a new directory and
 * makes no network request. */
export async function packListenerBundle(input: {
  readonly bundleDir: string;
  readonly outDir: string;
  readonly pins: BundlePins;
  readonly canonicalOrigin: string;
  readonly expectedCommunityId: string;
}) {
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin: input.canonicalOrigin,
    expectedCommunityId: input.expectedCommunityId,
  });
  if (!config.expectedCommunityId) throw new Error("community_id_required");
  const { inventory, client } = await readBundle(input.bundleDir, input.pins);
  const { version, sourceCommit, entry, assets } = inventory;
  // Exclusive, so an existing folder or link is refused, and private.
  await mkdir(input.outDir, { mode: 0o700 });
  try {
    // The page title is always the web hostname. The host cannot choose one.
    const packed = await packListenerSite({
      outDir: input.outDir,
      config,
      version,
      sourceCommit,
      sourceTreeDirty: false,
      client,
    });
    // Packs the written site a second time and compares the bytes.
    const verified = await verifyListenerArchive(input.outDir, {
      canonicalOrigin: config.canonicalOrigin,
      expectedCommunityId: config.expectedCommunityId,
      sourceCommit,
      release: { version, entry, assets },
    });
    return {
      canonicalOrigin: config.canonicalOrigin,
      expectedCommunityId: config.expectedCommunityId,
      version,
      sourceCommit,
      inventorySha256: input.pins.inventorySha256,
      carBytes: packed.carRecord.carBytes,
      initialJsGzipBytes: packed.budget.totalGzipBytes,
      ...verified,
    };
  } catch (error) {
    // This run created the directory, so nothing else can be inside it.
    await rm(input.outDir, { recursive: true, force: true });
    throw error;
  }
}
