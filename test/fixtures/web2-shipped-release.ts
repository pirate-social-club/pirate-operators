import { serviceFixture } from "./web2-service-interface.ts";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { songMigrations } from "./web2-song-migrations.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";
import { PINNED_WEB2_IMAGE_BASE, renderWeb2ImageRecipe } from "../../deploy/linux/web2-release-build.ts";
import { packWeb2ReleaseShipment } from "../../deploy/linux/web2-release-shipment.ts";
import { installationInputs, packageClosure }
  from "../../harness/linux-full-target/build-local-installation.ts";

const repo = join(import.meta.dirname, "../..");
const run = promisify(execFile);
type Files = Map<string, { from?: string; text?: string }>;

// Stream the archive. Staging tens of thousands of small files would be slow.
const ARCHIVE = `
import hashlib, io, json, sys, tarfile
folders, out = set(), {}
with tarfile.open(sys.argv[2], "x", format=tarfile.GNU_FORMAT) as tar:
    def add(name, mode, data=None):
        row = tarfile.TarInfo("release" + name)
        row.mode, row.type = mode, tarfile.DIRTYPE if data is None else tarfile.REGTYPE
        row.size = len(data or b"")
        tar.addfile(row, io.BytesIO(data or b""))
    add("", 0o555)
    for path, source, text in json.load(open(sys.argv[1])):
        parts = path.split("/")
        for i in range(1, len(parts)):
            folder = "/" + "/".join(parts[:i])
            if folder not in folders:
                folders.add(folder)
                add(folder, 0o555)
        data = open(source, "rb").read() if source else text.encode()
        run = path in ("workerd", "toolchain/node") or path.endswith("/bin/esbuild")
        mode = 0o400 if path == "source/backend.ts" else 0o555 if run else 0o444
        add("/" + path, mode, data)
        out[path] = [hashlib.sha256(data).hexdigest(), format(mode, "04o")]
json.dump(out, sys.stdout)
`;

async function walk(directory: string): Promise<string[]> {
  const rows = await readdir(join(repo, directory), { withFileTypes: true });
  return (await Promise.all(rows.map(row => {
    const path = join(directory, row.name);
    return row.name === "node_modules" ? [] : row.isDirectory() ? walk(path) : [path];
  }))).flat();
}

/** The operator source and packages that the real builder selects, with this
 * Node, without package type declarations and source maps. Only modules that
 * run after the Wizard starts are inert stand-ins. */
async function shippedFiles(outdir: string) {
  const files: Files = new Map(), signal = new AbortController().signal;
  const source = (await Promise.all(["packages", "services", "harness", "deploy/linux", "deploy/bee-writer", "apps/community-wizard/src",
    "apps/community-wizard/server"].map(walk))).flat().concat(["package.json", "package-lock.json", "tsconfig.json"]);
  const { seeds, files: imported } = await installationInputs(repo, "web2-first-song/1", await readFile(join(repo, "backend-production-web2.ts"), "utf8"), outdir, source);
  for (const path of imported) files.set("source/" + path, { from: join(repo, path) });
  // A linked node_modules directory belongs to another root.
  const modules = dirname(await realpath(join(repo, "node_modules")));
  const wizard = dirname(await realpath(join(repo, "apps/community-wizard/node_modules")));
  for (const row of [
    ...await packageClosure(seeds.map(s => ({ ...s, from: join(modules, relative(repo, s.from)) })), modules, "source", signal),
    ...await packageClosure([{ name: "tsx", from: wizard }], wizard, "toolchain", signal),
  ]) if (!/\.(map|d\.[cm]?ts)$/.test(row.output)) files.set(row.output, { from: row.source });
  files.set("toolchain/node", { from: process.execPath });
  files.set("source/backend.ts", { from: join(repo, "backend-production-web2.ts") });
  files.set("service-interface.json", { text: serviceFixture });
  for (const path of ["services/community-application.ts", "services/linux-community.ts"])
    files.set("source/" + path, { from: join(repo, path) });
  const inert = ["toolchain/ca-certificates.crt", "wizard/index.html", "workerd", "workerd.capnp",
    "application.mjs", "queue.mjs", "maintenance.mjs", "full-launch.mjs", "database.worker.js", "bucket.worker.js", "object-entry.worker.js",
    "shared.worker.js", "zod.worker.js", "assets.worker.mjs", "asset-index.json", "egress-policy.worker.mjs", "deny.worker.mjs",
    "full-gateway.worker.mjs", "full-startup.worker.mjs", "selected-handler-observer.worker.mjs", "maintenance.bootstrap.mjs",
    "cold-reconcile.worker.mjs"];
  for (const path of inert) files.set(path, { text: "// " + path + "\n" });
  const migrations = songMigrations();
  for (const row of migrations) files.set("sql/" + row.name, { text: row.sql });
  files.set("migration-plan.json", { text: JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations }) });
  return files;
}

const pin = async (path: string) => hash(await readFile(path));
async function put(path: string, value: unknown) {
  const data = JSON.stringify(value) + "\n";
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
  return hash(data);
}

/** Pack the six-file shipment with the stock packer. Build and image evidence is simulated. */
export async function packShippedRelease(root: string, release: string, plans: string) {
  const at = (...parts: string[]) => join(root, ...parts);
  for (const name of ["first", "second", "result", "save"]) await mkdir(at(name), { recursive: true, mode: 0o700 });
  const selected = [...await shippedFiles(at("analysis"))].map(([path, row]) => [path, row.from, row.text]);
  await writeFile(at("files.json"), JSON.stringify(selected.sort(([x], [y]) => x! < y! ? -1 : 1)));
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", ARCHIVE, at("files.json"), at("result/release-primary.tar")],
    { maxBuffer: 64 * 1024 ** 2 });
  await chmod(at("result/release-primary.tar"), 0o600);
  const archive = await pin(at("result/release-primary.tar"));
  const packedFiles = Object.entries(JSON.parse(stdout) as Record<string, [string, string]>);
  const files = Object.fromEntries(packedFiles.map(([path, [digest]]) => [path, digest]));
  const modes = Object.fromEntries(packedFiles.map(([path, [, mode]]) => [path, mode]));
  const sourceHashes = Object.fromEntries(Object.entries(files)
    .filter(([p]) => p.startsWith("source/") && !p.split("/").includes("node_modules")).map(([p, d]) => [p.slice(7), d]));
  const tar = async (folder: string, target: string, ...names: string[]) => {
    await run("/usr/bin/tar", ["--format=gnu", "--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--mtime=@0",
      "-cf", target, "-C", folder, ...names]);
    await chmod(target, 0o600);
    return pin(target);
  };
  await copyFile(at("result/release-primary.tar"), at("result/release-paired.tar"), constants.COPYFILE_EXCL);
  const imageConfig = { User: "1000:1000", Entrypoint: [join(release, "toolchain/node")],
    Cmd: [join(release, "full-launch.mjs"), join(plans, "web2-launch.json")] };
  const imageId = "sha256:" + await put(at("save/config.json"), { os: "linux", architecture: "amd64", config: imageConfig });
  await writeFile(at("save/layer.tar"), "inert layer");
  await put(at("save/manifest.json"), [{ Config: "config.json", RepoTags: null, Layers: ["layer.tar"] }]);
  const imageSha256 = await tar(at("save"), at("image.tar"), "manifest.json", "config.json", "layer.tar");
  const identity = { sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), profile: "web2-first-song/1" };
  const execution = { node: "toolchain/node", nodeSha256: files["toolchain/node"], nodeVersion: "v24.18.1",
    loader: "toolchain/node_modules/tsx/dist/loader.mjs", tsxVersion: "4.20.6", backend: "source/backend.ts" };
  const inventory = async (folder: string) => {
    const inventorySha256 = await put(join(folder, "build-inputs.json"), { ...identity, node: { path: folder, sha256: execution.nodeSha256 } });
    await put(join(folder, "built-artifacts.json"), { inventorySha256, files, sourceHashes, execution, output: join(folder, "release"),
      releaseSchema: "pirate.complete-linux-web2-release/1", dockerExecuted: false, qualification: "UNRUN" });
    return inventorySha256;
  };
  const recipe = { imageBase: PINNED_WEB2_IMAGE_BASE, uid: 1000, gid: 1000, installedReleasePath: release, planDirectory: plans };
  const manifestSha256 = await put(at("result/release-build-manifest.json"), {
    schema: "pirate.linux-web2-release-build-manifest/1", ...identity,
    artifactDigest: "0x" + canonicalDigest(files), sourceDigest: "0x" + canonicalDigest(sourceHashes),
    fileModesDigest: canonicalDigest(modes), migrationPlanSha256: files["migration-plan.json"],
    lockfiles: { root: files["source/package-lock.json"], web: hash("web"), communityWizard: hash("wizard") },
    reproducibleBuild: {
      primaryOperationId: "one", pairedOperationId: "two", rawInventorySha256Identical: false,
      primaryRawInventorySha256: await inventory(at("first")), pairedRawInventorySha256: await inventory(at("second")),
      normalizedBuildInputsIdentical: true, normalizedBuildInputsDigest: hash("paired"),
      archiveBytesIdentical: true, primaryArchiveSha256: archive, pairedArchiveSha256: archive, fileCount: Object.keys(files).length,
    },
    oci: { ...recipe, mode: "build-and-smoke", executed: true, caSmokePassed: true, imageId,
      qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED", dockerfileSha256: hash(renderWeb2ImageRecipe(recipe)) },
  });
  await put(at("pack.json"), { primary: at("first"), paired: at("second"), result: at("result"), output: at("shipment"),
    imageTar: at("image.tar"), imageSha256, manifestSha256, sourceHead: identity.sourceHead, sourceTree: identity.sourceTree,
    receiverSha256: await pin(join(repo, "deploy/linux/web2-release-shipment-cli.py")) });
  return { shipment: at("shipment"), packed: await packWeb2ReleaseShipment(at("pack.json")) as
    Awaited<ReturnType<typeof packWeb2ReleaseShipment>> & { setupSha256: string } };
}
