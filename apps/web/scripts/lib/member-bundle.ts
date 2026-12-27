// The host knows the inventory digest, version and commit from its verified
// release. Community inputs are supplied at packing time, never by the service.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { addressBinary, addressBytes } from "../../../../packages/community/phone-address.ts";
import { namedHost } from "../../../../packages/community/named-host.ts";
import { PROTOCOL_VERSION } from "../../src/model.ts";
import { MOSS_ORIGIN } from "../../src/live/moss-frame-watch.ts";
import { PACKING, listFiles, packDirectory } from "./car.ts";
import type { BundlePins } from "./listener-bundle.ts";
import { digestAssets } from "./listener-site.ts";
import { gzipBytes, initialBudget, sha256Hex, type FileDigest } from "./release.ts";

export const MEMBER_HOME_JS_BUDGET_BYTES = 165_000;

export interface MemberInventory {
  schema: "pirate.member-bundle/1";
  version: string;
  sourceCommit: string;
  sourceTreeDirty: false;
  protocolVersions: number[];
  packing: typeof PACKING;
  loader: string;
  early: string;
  entry: string;
  hints: Record<string, string[]>;
  styles: string[];
  initial: string[];
  assets: FileDigest[];
}

interface MemberPage {
  communityId: string;
  canonicalOrigin: string;
  service: string;
  publicKey: string;
  generation: number;
  revision: number;
}

export async function readAssets(root: string) {
  const files = new Map<string, Buffer>();
  for (const path of await listFiles(join(root, "app")))
    files.set("/app/" + path, await readFile(join(root, "app", path)));
  return files;
}

export function memberBudget(inventory: MemberInventory, files: Map<string, Buffer>) {
  const { loader, early, entry, hints, styles, initial } = inventory;
  for (const path of [loader, early, entry, ...styles, ...Object.values(hints).flat().map(file => "/" + file)]) {
    if (!files.has(path)) throw new Error("member_asset_missing");
  }
  const budget = initialBudget(initial.map(path => {
    const file = files.get(path);
    if (!file) throw new Error("member_asset_missing");
    return { path, bytes: file.length, gzipBytes: gzipBytes(file) };
  }), MEMBER_HOME_JS_BUDGET_BYTES);
  if (!budget.withinBudget)
    throw new Error(`build_refused:member_home_js_budget_exceeded:${budget.totalGzipBytes}>${budget.limitGzipBytes}`);
  return budget;
}

async function readBundle(bundle: string, pins: BundlePins) {
  for (const path of ["", "app", "inventory.json", "pack-member.mjs"]) {
    const info = await lstat(join(bundle, path));
    if (info.mode & 0o022 || (path.includes(".") ? !info.isFile() : !info.isDirectory()))
      throw new Error("member_bundle_unsafe");
  }
  const bytes = await readFile(join(bundle, "inventory.json"));
  if (sha256Hex(bytes) !== pins.inventorySha256) throw new Error("member_inventory_mismatch");
  const inventory: MemberInventory = JSON.parse(bytes.toString());
  if (inventory.schema !== "pirate.member-bundle/1" || inventory.sourceTreeDirty !== false ||
      !/^[0-9a-f]{40}$/.test(pins.sourceCommit) || inventory.sourceCommit !== pins.sourceCommit ||
      inventory.version !== pins.version || !isDeepStrictEqual(inventory.packing, PACKING) ||
      !isDeepStrictEqual(inventory.protocolVersions, [PROTOCOL_VERSION]))
    throw new Error("member_bundle_mismatch");
  const files = await readAssets(bundle);
  if (!isDeepStrictEqual(inventory.assets, digestAssets(files))) throw new Error("member_assets_mismatch");
  return { inventory, files, budget: memberBudget(inventory, files) };
}

function documentHtml(page: MemberPage, inventory: MemberInventory) {
  const { communityId, canonicalOrigin, service, publicKey, generation } = page;
  const name = new URL(canonicalOrigin);
  if (name.protocol !== "https:" || canonicalOrigin !== name.origin || !namedHost(name.hostname) || generation !== 2 || page.revision < generation)
    throw new Error("invalid_member_identity");
  addressBytes(communityId, page.revision, service, "0".repeat(64));
  addressBinary(publicKey, 32);
  const policy = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self'", "worker-src 'self' blob:",
    "img-src 'self' data: blob: " + service, "media-src 'self' blob: " + service,
    "connect-src 'self' " + service, "frame-src " + MOSS_ORIGIN,
  ].join("; ");
  const hints = Object.entries(inventory.hints).map(([key, value]) =>
    'data-code-' + key + '="' + value.join(" ") + '"').join(" ");
  return `<!doctype html>
<html lang="en" class="dark" data-community-id="${communityId}" data-community-origin="${canonicalOrigin}"
 data-community-service="${service}" data-member-generation="${generation}" data-address-revision="${page.revision}" data-address-key="${publicKey}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0a0a0a">
<link rel="icon" href="data:,">
<title>${name.host}</title>
<script id="member-loader" type="module" src="${inventory.loader}" data-entry="${inventory.entry}"
 data-early="${inventory.early}" data-styles="${inventory.styles.join(" ")}" ${hints}></script>
</head>
<body data-document-version="2">
<main id="member-status"><p>Checking ${name.host}…</p><button type="button">Reload page</button></main>
<div id="app"></div>
</body>
</html>
`;
}

const redirects = ["/wallet", "/verify/very", "/operator/rewards", "/posts/*", "/dance", "/dance/*"]
  .map(route => route + " /index.html 200\n").join("");

export async function packMemberBundle(bundle: string, out: string, pins: BundlePins, page: MemberPage) {
  const { inventory, files, budget } = await readBundle(bundle, pins);
  files.set("/index.html", Buffer.from(documentHtml(page, inventory)));
  files.set("/_redirects", Buffer.from(redirects));
  const release = JSON.stringify({
    schema: "pirate.web-release/1", mode: "member", ...page, ...pins, entry: inventory.entry,
    boot: inventory.loader, protocolVersions: inventory.protocolVersions, sourceTreeDirty: false,
    assets: digestAssets(files),
  }, null, 2) + "\n";
  files.set("/app/release.json", Buffer.from(release));
  await mkdir(out, { mode: 0o700 });
  try {
    const site = join(out, "site"), car = join(out, "car");
    for (const [path, body] of files) {
      const target = join(site, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, body, { flag: "wx" });
    }
    const packed = await packDirectory(site);
    await mkdir(car);
    await writeFile(join(car, "site.car"), packed.car);
    // Compare every file with the checked bytes, including the rendered
    // documents, and reproduce the CAR from disk before issuing the receipt.
    const paths = await listFiles(site);
    if (paths.length !== files.size) throw new Error("member_site_incomplete");
    for (const path of paths) {
      const expected = files.get("/" + path);
      if (!expected || !expected.equals(await readFile(join(site, path)))) throw new Error("member_site_mismatch");
    }
    const again = await packDirectory(site);
    const bytes = await readFile(join(car, "site.car"));
    if (packed.rootCid !== again.rootCid || !bytes.equals(again.car) ||
        sha256Hex(bytes) !== packed.carSha256) throw new Error("member_archive_mismatch");
    const receipt = {
      schema: "pirate.member-pack/1", ...page, ...pins, rootCid: packed.rootCid,
      packing: PACKING, fileCount: packed.fileCount, blockCount: packed.blockCount,
      carSha256: packed.carSha256, carBytes: bytes.length, releaseManifestSha256: sha256Hex(release),
      initialJsGzipBytes: budget.totalGzipBytes, withinBudget: budget.withinBudget,
    };
    await writeFile(join(out, "budget.json"), JSON.stringify(budget, null, 2) + "\n");
    await writeFile(join(car, "car.json"), JSON.stringify(receipt, null, 2) + "\n");
    return receipt;
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}
