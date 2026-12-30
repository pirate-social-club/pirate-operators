// The host knows the inventory digest, version and commit from its verified
// release. Community inputs are supplied at packing time, never by the service.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { addressBinary, addressBytes } from "../../../../packages/community/phone-address.ts";
import { namedHost } from "../../../../packages/community/named-host.ts";
import { encodeProfilePng } from "../../../../packages/community-profile/png.ts";
import { web2Privacy, web2Terms } from "../../../../services/web2-policy-pages.ts";
import { PROTOCOL_VERSION } from "../../src/model.ts";
import { MOSS_ORIGIN } from "../../src/live/moss-frame-watch.ts";
import { PACKING, listFiles, packDirectory } from "./car.ts";
import type { BundlePins } from "./listener-bundle.ts";
import { digestAssets } from "./listener-site.ts";
import { gzipBytes, initialBudget, sha256Hex, type FileDigest } from "./release.ts";

export const MEMBER_HOME_JS_BUDGET_BYTES = 165_000;
// The first limit covers what most members download before Home opens.
// Only older browsers without native Ed25519 load the checker once.
// It adds about 50 ms at 1.6 Mbit/s plus one request.
export const MEMBER_HOME_WITH_CHECKER_JS_BUDGET_BYTES = 175_000;

export interface MemberInventory {
  schema: "pirate.member-bundle/1";
  version: string;
  sourceCommit: string;
  sourceTreeDirty: false;
  protocolVersions: number[];
  packing: typeof PACKING;
  loader: string;
  checker: string;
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
  for (const path of [loader, inventory.checker, early, entry, ...styles, ...Object.values(hints).flat().map(file => "/" + file)]) {
    if (!files.has(path)) throw new Error("member_asset_missing");
  }
  const budget = initialBudget(initial.map(path => {
    const file = files.get(path);
    if (!file) throw new Error("member_asset_missing");
    return { path, bytes: file.length, gzipBytes: gzipBytes(file) };
  }), MEMBER_HOME_JS_BUDGET_BYTES);
  if (!budget.withinBudget)
    throw new Error(`build_refused:member_home_js_budget_exceeded:${budget.totalGzipBytes}>${budget.limitGzipBytes}`);
  // A phone without native Ed25519 needs the checker before Home can run.
  const checker = files.get(inventory.checker)!;
  const withChecker = initialBudget([...budget.lines, {
    path: inventory.checker, bytes: checker.length, gzipBytes: gzipBytes(checker),
  }], MEMBER_HOME_WITH_CHECKER_JS_BUDGET_BYTES);
  return { ...budget, withChecker };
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

// Static version of HomeWaiting and FeedSkeleton. No client code or external
// stylesheet has to run before the first frame.
const waiting = `<style>
#member-status{position:fixed;inset:0;background:#0a0a0a;color:white;display:grid;place-items:center;font:1rem system-ui;text-align:center}
#member-status [data-feed-skeleton]{box-sizing:border-box;width:100%;height:100%;display:flex;align-items:end;justify-content:space-between;padding:1rem 1rem calc(5rem + env(safe-area-inset-bottom,0px))}
#member-status [data-feed-skeleton]>div{display:grid;gap:1rem}
#member-status [data-feed-skeleton]>div:first-child{width:15rem;max-width:65%;gap:.75rem}
#member-status [hidden]{display:none}
#member-delay{position:absolute;inset:0;display:grid;place-content:center;background:#0a0a0a;visibility:hidden;animation:member-delay 0s 10s forwards}
#member-delay a{color:inherit;padding:1rem}
@keyframes member-delay{to{visibility:visible}}
#member-status i{background:#222;height:.75rem;border-radius:8px}
#member-status [data-feed-skeleton]>div:last-child i{width:2.75rem;height:2.75rem;border-radius:50%}
@media(min-width:768px){#member-status [data-feed-skeleton]{height:min(90vh,800px);width:min(50.625vh,450px)}}
@media(prefers-reduced-motion:no-preference){#member-status i{animation:member-pulse 2s ease-in-out infinite}}
@keyframes member-pulse{50%{opacity:.5}}
</style>`;

function escapeHtml(text: string) {
  return text.replace(/[&<>"]/g, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;");
}

function drawNeutralIcon(size: number, maskable: boolean) {
  const pixels = Buffer.alloc(size * size * 4, 255);
  const scale = maskable ? 0.8 : 1;
  for (let row = 0; row < size; row++)
    for (let column = 0; column < size; column++) {
      const x = ((column + 0.5) / size - 0.5) / scale + 0.5;
      const y = ((row + 0.5) / size - 0.5) / scale + 0.5;
      const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      let shade = 10;
      if (inside) {
        const distance = Math.hypot(x - 0.5, y - 0.5);
        const within = (radius: number) => Math.min(1, Math.max(0, (radius - distance) * 180 + 0.5));
        shade = Math.round(10 + 235 * (within(0.34) - within(0.26) + within(0.13)));
      }
      pixels.set([shade, shade, shade], (row * size + column) * 4);
    }
  return encodeProfilePng({ width: size, height: size, pixels });
}

const installIcons = [
  { path: "/app/icon-192.png", size: 192, purpose: "any" as const },
  { path: "/app/icon-512.png", size: 512, purpose: "any" as const },
  { path: "/app/icon-maskable-512.png", size: 512, purpose: "maskable" as const },
  { path: "/app/apple-touch-icon.png", size: 180 },
] as const;

function webManifest(host: string) {
  return JSON.stringify({
    id: "/",
    name: host,
    short_name: host,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0a0a0a",
    theme_color: "#0a0a0a",
    icons: installIcons.flatMap((icon) =>
      "purpose" in icon
        ? [{ src: icon.path, sizes: `${icon.size}x${icon.size}`, type: "image/png", purpose: icon.purpose }]
        : []),
  });
}

function policyHtml(title: "Terms" | "Privacy", text: string, host: string) {
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; style-src 'unsafe-inline'; img-src 'self'";
  return `<!doctype html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0a0a0a">
<link rel="icon" href="/app/icon-192.png" type="image/png">
<title>${title} — ${escapeHtml(host)}</title>
<style>
body{margin:0;background:#0a0a0a;color:#f5f5f5;font:1rem/1.6 system-ui,sans-serif}
main{max-width:42rem;margin:0 auto;padding:calc(1.25rem + env(safe-area-inset-top,0px)) 1.25rem calc(2rem + env(safe-area-inset-bottom,0px))}
nav{margin-bottom:1.25rem}
a{color:#f5f5f5;text-underline-offset:4px}
h1{font-size:1.5rem;margin:0 0 1rem}
article{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
</head>
<body>
<main>
<nav><a href="/">Back</a></nav>
<h1>${title}</h1>
<article>${escapeHtml(text)}</article>
</main>
</body>
</html>
`;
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
    "manifest-src 'self'", "img-src 'self' data: blob: " + service, "media-src 'self' blob: " + service,
    "connect-src 'self' " + service + " " + service.replace("https:", "wss:") + "/attempt", "frame-src " + MOSS_ORIGIN,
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
<link rel="manifest" href="/app/app.webmanifest">
<link rel="apple-touch-icon" href="/app/apple-touch-icon.png">
<link rel="icon" href="/app/icon-192.png" type="image/png">
<title>${name.host}</title>
${waiting}
<link rel="preconnect" href="${service}" crossorigin="anonymous">
${inventory.initial.map(path => `<link rel="modulepreload" href="${path}" crossorigin="anonymous">`).join("\n")}
${inventory.styles.map(path => `<link rel="preload" href="${path}" as="style">`).join("\n")}
<script id="member-loader" type="module" fetchpriority="high" src="${inventory.loader}" data-entry="${inventory.entry}"
 data-checker="${inventory.checker}" data-early="${inventory.early}" data-styles="${inventory.styles.join(" ")}" ${hints}></script>
</head>
<body data-document-version="2">
<main id="member-status" data-video-feed="loading" aria-busy="true">
<div role="status" aria-label="Loading" data-feed-skeleton>
<div aria-hidden="true"><i style="width:45%"></i><i style="width:90%"></i><i style="width:70%"></i></div>
<div aria-hidden="true"><i></i><i></i><i></i><i></i></div>
</div>
<div id="member-delay"><p>This page is taking longer than usual. Reload it in your browser.</p><a href="/">Open Home</a></div>
<div hidden role="alert"><p></p><button type="button">Reload page</button></div>
</main>
<div id="app"></div>
</body>
</html>
`;
}

const redirects = [
  "/terms /terms.html 200\n",
  "/privacy /privacy.html 200\n",
  ...["/wallet", "/verify/very", "/operator/rewards", "/posts/*", "/dance", "/dance/*"]
    .map(route => route + " /index.html 200\n"),
].join("");

export async function packMemberBundle(bundle: string, out: string, pins: BundlePins, page: MemberPage) {
  const { inventory, files, budget } = await readBundle(bundle, pins);
  const host = new URL(page.canonicalOrigin).host;
  files.set("/index.html", Buffer.from(documentHtml(page, inventory)));
  files.set("/terms.html", Buffer.from(policyHtml("Terms", web2Terms, host)));
  files.set("/privacy.html", Buffer.from(policyHtml("Privacy", web2Privacy, host)));
  files.set("/app/app.webmanifest", Buffer.from(webManifest(host)));
  for (const icon of installIcons)
    files.set(icon.path, drawNeutralIcon(icon.size, "purpose" in icon && icon.purpose === "maskable"));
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
      withCheckerJsLimitGzipBytes: budget.withChecker.limitGzipBytes,
      withCheckerJsGzipBytes: budget.withChecker.totalGzipBytes, withinBudgetWithChecker: budget.withChecker.withinBudget,
    };
    await writeFile(join(out, "budget.json"), JSON.stringify(budget, null, 2) + "\n");
    await writeFile(join(car, "car.json"), JSON.stringify(receipt, null, 2) + "\n");
    return receipt;
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}
