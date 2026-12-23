/** One start checks the release files in the boot selector and again in the
 * service it starts. The service now takes over the selector's result. Ways this
 * could go wrong, written before the code:
 * - a file changed, replaced, added or removed between the two is not noticed,
 *   also when its size, mode and modification time are put back;
 * - a result for another release, or a damaged one, is accepted;
 * - the service trusts a result that came from a file instead of its parent;
 * - without a result the service starts unchecked;
 * - the result never arrives, and every file is read twice as before. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import {
  createInstalledArtifactVerificationScope, handOverVerifiedArtifacts, verifyWeb2BootstrapRelease,
  type Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const child = fileURLToPath(new URL("./fixtures/web2-start-file-check-child.ts", import.meta.url));

async function modes(root: string, mode: number) {
  await chmod(root, mode);
  for (const row of await readdir(root, { withFileTypes: true }))
    if (row.isDirectory()) await modes(join(root, row.name), mode);
}

async function releaseFixture(t: TestContext) {
  const base = await mkdtemp(join(await realpath(tmpdir()), "start-files-")), root = join(base, "release");
  t.after(async () => { await modes(root, 0o700).catch(() => {}); await rm(base, { recursive: true, force: true }); });
  const files: Record<string, string> = {}, sourceHashes: Record<string, string> = {};
  const put = async (path: string, body: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body, { mode: 0o444 });
    files[path] = sha(body);
    if (path.startsWith("source/")) sourceHashes[path.slice(7)] = sha(body);
  };
  for (const path of ["application.mjs", "queue.mjs", "maintenance.mjs", "database.worker.js", "bucket.worker.js",
    "object-entry.worker.js", "shared.worker.js", "zod.worker.js", "assets.worker.mjs", "asset-index.json",
    "egress-policy.worker.mjs", "deny.worker.mjs", "full-gateway.worker.mjs", "full-startup.worker.mjs",
    "selected-handler-observer.worker.mjs", "maintenance.bootstrap.mjs", "cold-reconcile.worker.mjs", "workerd",
    "workerd.capnp", "full-launch.mjs", "migration-plan.json", "wizard/index.html", "toolchain/node",
    "toolchain/node_modules/tsx/dist/loader.mjs", "source/backend.ts", "source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts", "source/deploy/linux/web2-local-installation.ts",
    "source/deploy/linux/web2-launch.ts", "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts", "source/packages/community/web2-native-business-binding.ts",
    "source/services/community-application.ts", "source/services/linux-community.ts"])
    await put(path, `// inert ${path}\n`);
  await put("source/package.json", '{"type":"module"}\n');
  await put("toolchain/node_modules/tsx/package.json", '{"name":"tsx","version":"4.20.6"}\n');
  await mkdir(join(root, "sql/empty"), { recursive: true });
  const release: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1", sourceHead: "1".repeat(40), sourceTree: "2".repeat(40),
    root, sourceRoot: join(root, "source"),
    execution: { node: "toolchain/node", nodeSha256: files["toolchain/node"]!, nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs", tsxVersion: "4.20.6", backend: "source/backend.ts" },
    files, sourceHashes, artifactDigest: "0x" + canonicalDigest(files), sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: "sha256:" + "3".repeat(64),
  };
  await modes(root, 0o555);
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "test", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const record = signRecord(release, trust, keys.privateKey.export({ format: "der", type: "pkcs8" }));
  const recordFile = join(base, "record.json");
  await writeFile(recordFile, JSON.stringify({ record, trust }));
  return { base, root, record, trust, recordFile };
}

/** Another process, started the way the selector starts the service. */
async function service(recordFile: string, handed: string | null | { file: string }) {
  const fd = handed !== null && typeof handed === "object" ? openSync(handed.file, "r") : undefined;
  const run = spawn(process.execPath, [child, recordFile], {
    env: { PATH: process.env.PATH, ...(handed === null ? {} : { PIRATE_WEB2_VERIFIED_PIPE: "3" }) },
    stdio: ["ignore", "ignore", "pipe", fd ?? "pipe"],
  });
  if (fd !== undefined) closeSync(fd);
  else (run.stdio[3] as import("node:stream").Writable).on("error", () => {}).end(typeof handed === "string" ? handed : "");
  let text = "";
  run.stderr!.on("data", (chunk) => { text += chunk; });
  const code = await new Promise<number | null>((resolve) => run.once("close", resolve));
  return { code, text, whole: text.split("\n").filter((x) => x.includes('"installed-artifact-verification"') && x.includes('"end"')).length };
}

async function handOver(f: Awaited<ReturnType<typeof releaseFixture>>) {
  const scope = createInstalledArtifactVerificationScope();
  await verifyWeb2BootstrapRelease(f.record, f.trust, scope);
  return handOverVerifiedArtifacts(scope);
}

test("the service takes over the selector's check of an unchanged release and otherwise reads every file", { timeout: 60_000 }, async (t) => {
  const f = await releaseFixture(t), handed = await handOver(f);
  const same = await service(f.recordFile, handed);
  assert.deepEqual([same.code, same.whole], [0, 0], same.text);
  assert.match(same.text, /"outcome":"unchanged"/);
  for (const none of [null, "", "[]", JSON.stringify([["a".repeat(64), "b".repeat(64)]])]) {
    const alone = await service(f.recordFile, none);
    assert.deepEqual([alone.code, alone.whole], [0, 1], alone.text);
  }
  assert.notEqual((await service(f.recordFile, "[[1,2]]")).code, 0);
  const file = join(f.base, "handed.json");
  writeFileSync(file, handed);
  assert.notEqual((await service(f.recordFile, { file })).code, 0, "a result from a file is refused");
});

test("a release that changed after the selector's check still stops the service", { timeout: 60_000 }, async (t) => {
  const f = await releaseFixture(t), path = join(f.root, "application.mjs");
  const body = "// inert application.mjs\n", evil = "// INERT application.mjs\n", old = await stat(path);
  const steps: Array<[string, () => Promise<void>, () => Promise<void>]> = [
    ["changed in place, all visible times restored", async () => {
      await chmod(path, 0o600); await writeFile(path, evil); await utimes(path, old.atime, old.mtime); await chmod(path, 0o444);
    }, async () => { await chmod(path, 0o600); await writeFile(path, body); await chmod(path, 0o444); }],
    ["replaced by another file", async () => {
      await chmod(f.root, 0o700); await writeFile(path + ".new", evil, { mode: 0o444 }); await rename(path + ".new", path); await chmod(f.root, 0o555);
    }, async () => { await chmod(path, 0o600); await writeFile(path, body); await chmod(path, 0o444); }],
    ["one file more", async () => {
      await chmod(join(f.root, "wizard"), 0o700); await writeFile(join(f.root, "wizard/extra.js"), "", { mode: 0o444 }); await chmod(join(f.root, "wizard"), 0o555);
    }, async () => { await chmod(join(f.root, "wizard"), 0o700); await unlink(join(f.root, "wizard/extra.js")); await chmod(join(f.root, "wizard"), 0o555); }],
    ["one file less", async () => { await chmod(f.root, 0o700); await rename(path, join(f.base, "away")); await chmod(f.root, 0o555); },
      async () => { await chmod(f.root, 0o700); await rename(join(f.base, "away"), path); await chmod(f.root, 0o555); }],
  ];
  for (const [name, change, undo] of steps) {
    const handed = await handOver(f);
    await change();
    const run = await service(f.recordFile, handed);
    assert.notEqual(run.code, 0, name);
    assert.match(run.text, /"outcome":"changed"/, name);
    assert.match(run.text, /"outcome":"refused"/, name);
    await undo();
  }
  // Touched but the same bytes: everything is read again, and the start goes on.
  const handed = await handOver(f);
  await chmod(path, 0o400); await chmod(path, 0o444);
  const touched = await service(f.recordFile, handed);
  assert.deepEqual([touched.code, touched.whole], [0, 1], touched.text);
});
