// Reuse the live entry, including its separate early module and lazy routes.
// Only the named package gets a loader in front of those modules.
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "vite";
import { PROTOCOL_VERSION } from "../src/model.ts";
import { allocateBuildOutDir, listenerVersion } from "./build-listener.ts";
import { checkSource, refuseInheritedSource } from "./lib/clean-source.ts";
import { PACKING } from "./lib/car.ts";
import { digestAssets } from "./lib/listener-site.ts";
import { readAssets, memberBudget, type MemberInventory } from "./lib/member-bundle.ts";
import { sha256Hex, staticGraph, type ViteManifest } from "./lib/release.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export async function buildMemberBundle(input: { sourceCommit: string; outDir: string }) {
  const { sourceCommit } = input;
  const version = await listenerVersion(sourceCommit);
  const outDir = await allocateBuildOutDir(input.outDir);
  const client = join(outDir, "client");
  try {
    await build({
      configFile: join(root, "vite.live.config.ts"), root: join(root, "src/live"),
      logLevel: "warn", build: { outDir: client, emptyOutDir: false },
    });
    const manifest: ViteManifest = JSON.parse(await readFile(join(client, ".vite/manifest.json"), "utf8"));
    const graph = staticGraph(manifest, "index.html");
    const html = await readFile(join(client, "index.html"), "utf8");
    const early = html.match(/<script\b[^>]*\bsrc="(\/app\/assets\/early-reads-[^"]+\.js)"[^>]*>/);
    if (!early) throw new Error("member_early_script_missing");
    const hints: Record<string, string[]> = Object.fromEntries(Array.from(early[0].matchAll(/data-code-([a-z]+)="([^"]+)"/g),
      ([, name, files]) => [name, files.split(" ")]));
    if (!hints.home) throw new Error("member_home_missing");
    await rename(join(client, "app"), join(outDir, "app"));
    await rm(client, { recursive: true });
    await build({
      root, configFile: false, publicDir: false, logLevel: "warn",
      build: {
        outDir, emptyOutDir: false, target: "es2022", assetsDir: "app/assets",
        manifest: true, modulePreload: false,
        rolldownOptions: {
          input: [join(root, "src/member-page.ts"), join(root, "src/member-verify.ts")],
          preserveEntrySignatures: "strict",
        },
      },
    });
    const loader: ViteManifest = JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8"));
    const start = staticGraph(loader, "src/member-page.ts");
    const checker = staticGraph(loader, "src/member-verify.ts");
    if (checker.length !== 1) throw new Error("member_checker_must_be_standalone");
    await rm(join(outDir, ".vite"), { recursive: true });
    const files = await readAssets(outDir);
    // The live build supplies the same Home graph and early module to both
    // packages. Count each file once, charging only added files to the check.
    const ordinaryHome = new Set([...graph.map(chunk => "/" + chunk.file),
      ...hints.home.map(file => "/" + file), early[1]]);
    const inventory: MemberInventory = {
      schema: "pirate.member-bundle/1", sourceCommit, version, sourceTreeDirty: false,
      protocolVersions: [PROTOCOL_VERSION], packing: PACKING,
      loader: "/" + start[0].file, checker: "/" + checker[0].file, early: early[1], entry: "/" + graph[0].file, hints,
      styles: [...new Set(graph.flatMap(chunk => chunk.css ?? []))].map(file => "/" + file),
      initial: [...new Set([...start.map(chunk => "/" + chunk.file), ...ordinaryHome])],
      assets: digestAssets(files),
    };
    const budget = memberBudget(inventory, files);
    const homeGzipBytes = { address: 0, early: 0, app: 0, ordinary: 0 };
    for (const { path, gzipBytes } of budget.lines) {
      if (ordinaryHome.has(path)) {
        homeGzipBytes.ordinary += gzipBytes;
        if (path === inventory.early) homeGzipBytes.early += gzipBytes;
        else homeGzipBytes.app += gzipBytes;
      } else homeGzipBytes.address += gzipBytes;
    }
    const json = JSON.stringify(inventory, null, 2) + "\n";
    await writeFile(join(outDir, "inventory.json"), json);
    await build({
      root, configFile: false, publicDir: false, logLevel: "warn", ssr: { noExternal: true },
      build: {
        ssr: "scripts/pack-member.ts", outDir, emptyOutDir: false, target: "node24", minify: false,
        rolldownOptions: { output: { entryFileNames: "pack-member.mjs", codeSplitting: false } },
      },
    });
    for (const path of [outDir, join(outDir, "app")]) await chmod(path, 0o755);
    await chmod(join(outDir, "inventory.json"), 0o644);
    return { sourceCommit, version, homeGzipBytes, inventorySha256: sha256Hex(json),
      packerSha256: sha256Hex(await readFile(join(outDir, "pack-member.mjs"))),
      initialJsGzipBytes: budget.totalGzipBytes, withinBudget: budget.withinBudget,
      withCheckerJsLimitGzipBytes: budget.withChecker.limitGzipBytes,
      withCheckerJsGzipBytes: budget.withChecker.totalGzipBytes, withinBudgetWithChecker: budget.withChecker.withinBudget };
  } catch (error) {
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  refuseInheritedSource();
  const { values, tokens } = parseArgs({ tokens: true, options: {
    "source-commit": { type: "string" }, "out-dir": { type: "string" },
  } });
  const sourceCommit = values["source-commit"], outDir = values["out-dir"];
  if (!sourceCommit || !/^[0-9a-f]{40}$/.test(sourceCommit) || !outDir || tokens.length !== 2)
    throw new Error("member_build_inputs_required");
  checkSource(sourceCommit);
  const built = await buildMemberBundle({ sourceCommit, outDir });
  checkSource(sourceCommit);
  console.log(JSON.stringify(built));
  if (!built.withinBudgetWithChecker)
    throw new Error(`build_refused:member_home_with_checker_js_budget_exceeded:${built.withCheckerJsGzipBytes}>${built.withCheckerJsLimitGzipBytes}`);
}
