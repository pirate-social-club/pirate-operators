import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeImageRecipe } from "../deploy/linux/complete-image-recipe.ts";
import { refuseRepeatedReleaseFiles } from "../deploy/linux/web2-release-build.ts";

// The image that the release is built on.
const { imageBase: pinnedBase } = JSON.parse(
  await readFile(new URL("../deploy/linux/backend-pins.json", import.meta.url), "utf8")) as { imageBase: string };
const installedReleasePath = "/opt/pirate-runtime-ca-test";
const source = [
  "const fs=require('node:fs');",
  "fs.accessSync('/etc/ssl',fs.constants.X_OK);",
  "fs.accessSync('/etc/ssl/certs',fs.constants.X_OK);",
  "fs.readFileSync('/etc/ssl/certs/ca-certificates.crt');",
].join("");

function docker(args: string[], options: { encoding?: BufferEncoding; timeout?: number; input?: Buffer } = {}) {
  return execFileSync("docker", args, {
    encoding: options.encoding ?? "utf8", timeout: options.timeout ?? 120_000,
    input: options.input, stdio: ["ignore", "pipe", "pipe"],
  }) as string;
}

const suppliedImage = process.env.PIRATE_TEST_IMAGE;
const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

test("the runtime image lets UID 1000 traverse the CA directories and read the bundle", {
  skip: !suppliedImage && !dockerAvailable ? "Docker is required for the runtime image probe" : false,
}, async () => {
  let scratch: string | undefined;
  let builtImage = "";
  let container = "";
  try {
    let image = suppliedImage;
    let node = suppliedImage ? `${process.env.PIRATE_TEST_RELEASE_ROOT}/toolchain/node` :
      `${installedReleasePath}/toolchain/node`;
    if (!image) {
      scratch = await mkdtemp(join(tmpdir(), "pirate-runtime-ca-test."));
      const release = join(scratch, "release");
      await mkdir(join(release, "toolchain"), { recursive: true });
      let roots: Buffer;
      try { roots = await readFile("/etc/ssl/certs/ca-certificates.crt"); }
      catch { roots = Buffer.from("disposable runtime CA probe\n"); }
      await writeFile(join(release, "toolchain/ca-certificates.crt"), roots);
      await symlink("/usr/local/bin/node", join(release, "toolchain/node"));
      await writeFile(join(scratch, "Dockerfile"), completeImageRecipe({
        imageBase: pinnedBase, uid: 1000, gid: 1000, installedReleasePath,
      }));
      builtImage = `pirate-runtime-ca-test:${process.pid}`;
      docker(["build", "--network=none", "--tag", builtImage, "--file",
        join(scratch, "Dockerfile"), scratch], { timeout: 600_000 });
      image = builtImage;
    }
    assert.ok(image && node.startsWith("/") && !node.includes(".."));
    container = docker([
      "container", "create", "--pull=never", "--network", "none", "--read-only",
      "--user", "1000:1000", "--entrypoint", node, image, "-e", source,
    ], { timeout: 30_000 }).trim();
    assert.match(container, /^[0-9a-f]{64}$/);
    docker(["container", "start", "--attach", container], { timeout: 30_000 });
  } finally {
    if (container) {
      try { docker(["container", "rm", "--force", container], { timeout: 30_000 }); }
      catch { /* preserve the probe failure; cleanup is best effort */ }
    }
    if (builtImage) {
      try { docker(["image", "rm", "--force", builtImage], { timeout: 30_000 }); }
      catch { /* preserve the probe failure; cleanup is best effort */ }
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
});

// Whether a step that only touches a file stores it again depends on the kernel
// of the build machine. The second image rewrites every file, which counts
// everywhere, so the refusal is tested on any machine.
test("the image holds the release files once, and one that repeats them is refused", {
  skip: !dockerAvailable ? "Docker is required to build the image" : false,
}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), "pirate-image-once-test."));
  const release = join(scratch, "release"), tag = `pirate-image-once-test:${process.pid}`;
  const images: string[] = [];
  try {
    await mkdir(join(release, "toolchain"), { recursive: true });
    for (const name of ["ca-certificates.crt", "large"])
      await writeFile(join(release, "toolchain", name), Buffer.alloc(4 * 1024 ** 2, name), { mode: 0o444 });
    for (const folder of [join(release, "toolchain"), release]) await chmod(folder, 0o555);
    const recipe = completeImageRecipe({ imageBase: pinnedBase, uid: 1000, gid: 1000, installedReleasePath });
    const history = async (name: string, dockerfile: string) => {
      await writeFile(join(scratch, name), dockerfile);
      docker(["build", "--network=none", "--tag", tag + name, "--file", join(scratch, name), scratch], { timeout: 600_000 });
      images.push(tag + name);
      return docker(["image", "history", "--no-trunc", "--human=false", "--format", "{{json .}}", tag + name]);
    };
    refuseRepeatedReleaseFiles(await history("once", recipe), installedReleasePath);
    const modes = docker(["run", "--rm", "--network", "none", "--entrypoint", "stat", tag + "once", "-c", "%a %u",
      installedReleasePath, installedReleasePath + "/toolchain", installedReleasePath + "/toolchain/large"]);
    assert.deepEqual(modes.trim().split("\n"), ["555 1000", "555 1000", "444 1000"]);
    const twice = recipe.replace("\nUSER ", `\nRUN touch ${installedReleasePath}/toolchain/large\nUSER `);
    const repeated = await history("twice", twice);
    assert.throws(() => refuseRepeatedReleaseFiles(repeated, installedReleasePath),
      { code: "web2_release_build_oci_files_repeated" });
  } finally {
    for (const image of images) {
      try { docker(["image", "rm", "--force", image], { timeout: 30_000 }); }
      catch { /* preserve the failure; cleanup is best effort */ }
    }
    for (const folder of [release, join(release, "toolchain")]) await chmod(folder, 0o700).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  }
});
