import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { authorUnits, playbackUnits } from "../deploy/linux/private-live-service.ts";
import { authorPaths } from "../deploy/linux/web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { AUTHOR_SOURCE, authorFiles } from "../harness/linux-full-target/private-live-author-files.ts";
import { copyAuthorFiles, listedAuthorFiles } from "./fixtures/private-live-author-copy.ts";

const run = promisify(execFile), root = join(import.meta.dirname, "..");

test("setup installs private Live after a stop at any point and refuses anything changed", async () => {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "test/fixtures/web2-private-live-install.py"], { cwd: root, timeout: 100_000 });
  assert(JSON.parse(stdout).stops > 25, stdout);
});

test("author and reader load from a copy that holds only the listed files", async t => {
  // As root the units are written by the author's account, which must be able to read the copy, as in /opt.
  const folder = await mkdtemp(join(process.geteuid!() ? tmpdir() : "/var/tmp", "author-files-"));
  await chmod(folder, 0o755);
  t.after(() => rm(folder, { recursive: true, force: true }));
  const copy = join(folder, "copy"), { release, metafile, files } = await listedAuthorFiles(folder);
  assert(files.length > Object.keys(metafile.inputs).length && files.length < 3000, String(files.length));
  assert(files.includes(AUTHOR_SOURCE) && files.includes("source/packages/community-names/v4-registry-artifact.json") && files.includes("source/package.json"));
  assert(!files.some(path => path.startsWith("source/test/")));
  await copyAuthorFiles(release, copy, files.filter(path => path !== "toolchain/node"));
  const load = (source = AUTHOR_SOURCE) => run(process.execPath, ["-e", `await import(${JSON.stringify(join(copy, source))})`], { cwd: folder, env: {} });
  await load();
  await load("source/deploy/bee-writer/private-live-service.ts");
  await load("source/deploy/linux/private-live-installed.ts");
  // An upgrade lets this copy write its own units, and the reader then starts from root's copy.
  await mkdir(join(copy, "toolchain"), { recursive: true });
  await copyFile(process.execPath, join(copy, "toolchain/node"));
  const id = "site-1", state = "/srv/x/state", { root: installed, control } = authorPaths(id), pins = ["a".repeat(64), "b".repeat(64)] as const;
  const policy = { installationId: id, nativeRuntimeDirectory: "/run/x", graph: { releaseRoot: "/srv/x/one" }, target: { stateRoot: state,
    containers: [{ key: "application", user: "1000:1000", mounts: [{ source: control, target: control, readOnly: true }] }] },
    live: { enabled: true, paidOwner: "0x" + "1".repeat(40), privateWriter: {}, feedKeyFile: state + "/inputs/feed" },
  } as unknown as Web2RuntimeBindingPolicy;
  const render = (value: unknown) => run("/usr/bin/python3", ["-I", "-B", "-c", `
import json, sys
from pathlib import Path
sys.path.insert(0, "deploy/linux/web2-upgrade-host")
import live
print(json.dumps(live.units(Path(sys.argv[1]), json.loads(sys.argv[2]), *sys.argv[3:])))
`, copy, JSON.stringify(value), ...pins], { cwd: root });
  const pairs = JSON.parse((await render(policy)).stdout);
  assert.deepEqual(pairs, [playbackUnits(policy, pins[0], installed), authorUnits(policy, pins[1])]);
  assert(pairs[0].service.includes(` ${installed}/source/deploy/bee-writer/private-live-service.ts `) && !pairs[0].service.includes("/srv/x/one"));
  await assert.rejects(render({ ...policy, live: { enabled: false } }), /private_live_units_unknown/);
  // The copy has to stand alone. Without a listed file the author does not start.
  await rm(join(copy, "source/packages/community-names/v4-registry-artifact.json"));
  await assert.rejects(load(), /v4-registry-artifact/);
  await assert.rejects(authorFiles(release, metafile, path => path !== AUTHOR_SOURCE), /private_live_author_files_missing/);
});
