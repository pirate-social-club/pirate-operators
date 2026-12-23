// Build the listener bundle for a release. Run from a clean apps/web checkout.
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "vite";
import {
  allocateBuildOutDir,
  buildListenerClient,
  listenerVersion,
} from "./build-listener.ts";
import { paths } from "../src/model.ts";
import { checkSource, refuseInheritedSource } from "./lib/clean-source.ts";
import {
  INVENTORY_FILE,
  PACKER_FILE,
  listenerInventory,
} from "./lib/listener-bundle.ts";
import { bootLoader, sha256Hex } from "./lib/release.ts";

const appRoot = fileURLToPath(new URL("..", import.meta.url));

/** The caller proves that the checkout is clean at sourceCommit. */
export async function buildListenerBundle(input: {
  readonly sourceCommit: string;
  readonly outDir: string;
}) {
  const { sourceCommit } = input;
  const version = await listenerVersion(sourceCommit);
  const outDir = await allocateBuildOutDir(input.outDir);
  try {
    return await writeBundle({ sourceCommit, version, outDir });
  } catch (error) {
    // This run created the directory. Half a bundle must not look like one.
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
}

async function writeBundle(input: {
  readonly sourceCommit: string;
  readonly version: string;
  readonly outDir: string;
}) {
  const { sourceCommit, version, outDir } = input;
  const clientDir = join(outDir, "client");
  const client = await buildListenerClient(clientDir);
  const inventory = listenerInventory({ version, sourceCommit, client });
  const files = new Map(client.assets).set(
    paths.boot,
    Buffer.from(bootLoader({ version, ...client })),
  );
  for (const [path, bytes] of files) {
    const target = join(outDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  await rm(clientDir, { recursive: true });
  const inventoryJson = JSON.stringify(inventory, null, 2) + "\n";
  await writeFile(join(outDir, INVENTORY_FILE), inventoryJson);

  // One file with the locked CAR libraries inside, so the host cannot resolve
  // a different version of them.
  await build({
    root: appRoot,
    configFile: false,
    publicDir: false,
    logLevel: "warn",
    ssr: { noExternal: true },
    build: {
      ssr: "scripts/pack-listener.ts",
      outDir,
      emptyOutDir: false,
      target: "node24",
      minify: false,
      rolldownOptions: {
        output: { entryFileNames: PACKER_FILE, codeSplitting: false },
      },
    },
  });
  // The packer refuses files that others can write to, whatever the umask.
  for (const path of [outDir, join(outDir, "app")]) await chmod(path, 0o755);
  await chmod(join(outDir, INVENTORY_FILE), 0o644);
  return {
    outDir,
    version,
    sourceCommit,
    inventorySha256: sha256Hex(inventoryJson),
    packerSha256: sha256Hex(await readFile(join(outDir, PACKER_FILE))),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  refuseInheritedSource();
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      "source-commit": { type: "string" },
      "out-dir": { type: "string" },
    },
  });
  if (tokens.length !== Object.keys(values).length)
    throw new Error("duplicate_option");
  const sourceCommit = values["source-commit"];
  const outDir = values["out-dir"];
  if (!sourceCommit || !/^[0-9a-f]{40}$/.test(sourceCommit))
    throw new Error("full_commit_required");
  if (!outDir) throw new Error("out_dir_required");
  checkSource(sourceCommit);
  const built = await buildListenerBundle({ sourceCommit, outDir });
  checkSource(sourceCommit);
  console.log(
    JSON.stringify({ schema: "pirate.listener-bundle-build/1", ...built }),
  );
}
