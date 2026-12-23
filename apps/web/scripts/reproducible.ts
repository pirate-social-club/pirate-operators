// Contract row D1: two clean builds of one committed tree must produce the
// same release manifest, CAR bytes and root CID.
//
// Usage: node scripts/reproducible.ts [commit]   (default HEAD)
// Each build runs in its own temporary directory from `git archive`, with
// root and web `npm ci` from committed lockfiles, so untracked files and
// the local node_modules cannot influence the result. Needs registry access
// (or a warm npm cache) for the locked installs in each build.
import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const app = fileURLToPath(new URL("..", import.meta.url));
const runSync = (cmd: string, args: string[], cwd: string) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 << 20,
  }).trim();
const runAsync = async (
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
) => {
  const { stdout } = await execFile(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  return stdout.trim();
};

const repo = runSync("git", ["rev-parse", "--show-toplevel"], app);
const commit = runSync(
  "git",
  ["rev-parse", `${process.argv[2] ?? "HEAD"}^{commit}`],
  repo,
);
const prefix = runSync("git", ["rev-parse", "--show-prefix"], app).replace(
  /\/$/,
  "",
);

interface Result {
  rootCid: string;
  carSha256: string;
  releaseSha256: string;
  snapshotSha256: string;
  initialJsGzipBytes: number;
  listenerInventorySha256: string;
  listenerPackerSha256: string;
}

async function runCleanBuild(attempt: number): Promise<Result> {
  const dir = await mkdtemp(join(tmpdir(), `web-repro-${attempt}-`));
  try {
    await runAsync(
      "sh",
      ["-c", `git -C "$0" archive "$1" | tar -x -C "$2"`, repo, commit, dir],
      dir,
    );
    await runAsync(
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
      dir,
    );
    const cwd = join(dir, prefix);
    await runAsync(
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
      cwd,
    );
    await runAsync("node", ["scripts/build.ts"], cwd, {
      ...process.env,
      SOURCE_COMMIT: commit,
    });
    // The .eth bundle must not depend on the folder it is built in either.
    const bundle = JSON.parse(
      await runAsync(
        "node",
        [
          "--input-type=module",
          "-e",
          `import { buildListenerBundle } from "./scripts/build-listener-bundle.ts";
           console.log(JSON.stringify(await buildListenerBundle({ sourceCommit: ${JSON.stringify(commit)}, outDir: "dist/listener-bundle" })));`,
        ],
        cwd,
      ),
    ) as { inventorySha256: string; packerSha256: string };
    const sha = async (path: string) =>
      createHash("sha256")
        .update(await readFile(join(cwd, path)))
        .digest("hex");
    const car = JSON.parse(
      await readFile(join(cwd, "dist/car/car.json"), "utf8"),
    ) as { rootCid: string; carSha256: string };
    const budget = JSON.parse(
      await readFile(join(cwd, "dist/budget.json"), "utf8"),
    ) as { totalGzipBytes: number };
    return {
      rootCid: car.rootCid,
      carSha256: car.carSha256,
      releaseSha256: await sha("dist/site/app/release.json"),
      snapshotSha256: await sha("dist/site/public/snapshot.json"),
      initialJsGzipBytes: budget.totalGzipBytes,
      listenerInventorySha256: bundle.inventorySha256,
      listenerPackerSha256: bundle.packerSha256,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const results = await Promise.all([runCleanBuild(1), runCleanBuild(2)]);

const same = JSON.stringify(results[0]) === JSON.stringify(results[1]);
console.log(
  JSON.stringify({ commit, reproducible: same, builds: results }, null, 2),
);
if (!same) process.exit(1);
