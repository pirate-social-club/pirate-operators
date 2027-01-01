import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { installationEntryPoints, installationInputs, isShippedSource } from "../harness/linux-full-target/build-local-installation.ts";

const run = promisify(execFile);

test("Web2 release entrypoints import without invoking the CLIs under the Wizard tsx loader", async t => {
  const root = join(import.meta.dirname, "..");
  const release = await mkdtemp(join(tmpdir(), "web2-import-"));
  t.after(() => rm(release, { recursive: true, force: true }));
  // Exercise installed paths using checkout dependencies without building an image.
  const tracked = (await run("git", ["ls-files", "-z"], { cwd: root })).stdout.split("\0");
  const backend = join(root, "backend-production-web2.ts");
  const { entries, files } = await installationInputs(root, "web2-first-song/1",
    await readFile(backend, "utf8"), join(release, "analysis"), tracked);
  for (const path of files) {
    const target = join(release, "source", path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(root, path), target);
  }
  await copyFile(backend, join(release, "source/backend.ts"));
  await symlink(join(root, "node_modules"), join(release, "source/node_modules"));
  for (const file of ["install-writer.py", "one_server.py", "writer_binding.py", "viewer-pieces.mjs", "bee-proxy.mjs"])
    assert(isShippedSource("deploy/bee-writer/" + file), file);
  const loader = "toolchain/loader.mjs";
  await symlink(join(root, "apps/community-wizard/node_modules/tsx/dist"), join(release, "toolchain"));

  await run(process.execPath, ["--import", join(release, loader), "--input-type=module",
    "-e", 'await import("./source/backend.ts")'], { cwd: release, timeout: 60_000 });
  assert.deepEqual(entries.map(e => e.source).sort(), [
    "deploy/bee-writer/private-live-author.ts",
    "deploy/bee-writer/private-live-service.ts",
    "deploy/linux/docker-image-identity.ts",
    "deploy/linux/web2-community-copy-cli.ts",
    "deploy/linux/web2-host-agent-cli.ts",
    "deploy/linux/web2-host-compose-cli.ts",
    "deploy/linux/web2-host-inspect-cli.ts",
    "deploy/linux/web2-host-issuer-cli.ts",
    "deploy/linux/web2-host-names-cli.ts",
    "deploy/linux/web2-host-provision-cli.ts",
    "deploy/linux/web2-host-session-cli.ts",
    "deploy/linux/web2-host-successor-issuer.ts",
    "deploy/linux/web2-lifetime-preflight.ts",
    "deploy/linux/web2-managed-delivery-cli.ts",
    "deploy/linux/web2-provisioning-preflight.ts",
    "deploy/linux/web2-service-boot.ts",
    "deploy/linux/web2-service.ts",
    "deploy/linux/web2-setup-activation-cli.ts",
    "deploy/linux/web2-upgrade-cli.ts",
    "deploy/linux/web2-upgrade-prepare-cli.ts",
  ]);
  assert.equal(new Set(entries.map(e => e.name)).size, entries.length);
  for (const entry of entries) {
    const { stdout } = await run(process.execPath, entry.importArgs(release, loader), {
      cwd: release, timeout: 60_000,
    });
    assert.equal(stdout, "", entry.source);
  }

  // A missing installed CLI must fail even with the checkout available.
  for (const filename of ["web2-host-agent-cli.ts", "web2-host-successor-issuer.ts"]) {
    const entry = entries.find(e => e.source === "deploy/linux/" + filename)!;
    await unlink(join(release, "source", entry.source));
    await assert.rejects(run(process.execPath, entry.importArgs(release, loader), {
      cwd: root, timeout: 60_000,
    }), /ERR_MODULE_NOT_FOUND/);
  }
});

test("importing the delivery command leaves the caller's file creation mask alone", async () => {
  const original = process.umask(0o027);
  try {
    await import("../deploy/linux/web2-managed-delivery-cli.ts");
    assert.equal(process.umask(), 0o027);
  } finally {
    process.umask(original);
  }
});

test("the default Linux installation retains only its original entrypoint", () => {
  assert.deepEqual(installationEntryPoints(undefined).map(e => e.source), ["deploy/linux/local-install-main.ts"]);
});
