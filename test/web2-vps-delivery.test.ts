// A transitive import, a bundled actor or a build-only source inventory can
// reintroduce the hosted deployment even when no Worker is an entry point.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { installationInputs } from "../harness/linux-full-target/build-local-installation.ts";
import { assertVpsInput, checkApplication } from "../harness/linux-full-target/vps-inputs.ts";
import { operatorCommands, workerEntries } from "../harness/linux-full-target/operator-tools.ts";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const hosted = [
  ...operatorCommands, ...workerEntries, "harness/managed-configuration-delivery.ts",
  "services/hosted-community-enrollment.ts", "services/managed-recognition-entry.ts",
  "services/shared-recognition-collector.ts", "services/recognition-mailbox.ts",
  "apps/managed-moderation/alchemy.run.ts", "central/another-service.ts",
  "harness/linux-full-target/operator-tools.ts", "deploy/linux/web2-release-build-cli.ts",
];

test("the VPS closure retains the installed backend, late commands and runtime assets only", async () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root }).toString().split("\0");
  const backend = await readFile(join(root, "backend-production-web2.ts"), "utf8");
  const select = (code: string, paths = tracked) => installationInputs(root, "web2-first-song/1", code, "analysis", paths);
  const { files, seeds } = await select(backend);
  for (const path of [
    "deploy/linux/web2-ens-mirror-admission-issuer.ts", "deploy/linux/web2-production-bootstrap.ts", "deploy/linux/web2-upgrade-host-facts.ts",
    "deploy/linux/web2-upgrade-approval-cli.ts", "deploy/linux/web2-upgrade-host/switch.py",
    "deploy/linux/web2-host-setup/attended.py", "deploy/linux/web2-reconcile-pin.ts",
    "deploy/linux/community-dance-renderer-main.ts", "deploy/linux/web2-drawing-key.ts",
    "deploy/bee-writer/private-live-peer.ts", "deploy/bee-writer/install-writer.py",
    "packages/community-names/v4-registry-artifact.json", "packages/community-setup/primary-registrar.ts",
    "harness/managed-install-host.ts", "deploy/linux/web2-launch.ts", "package-lock.json",
  ]) assert(files.includes(path), path);
  assert(seeds.some(s => s.name === "viem"));
  assert(!seeds.some(s => ["alchemy", "@alchemy.run/cloudflare", "esbuild", "miniflare"].includes(s.name)));
  for (const path of hosted) {
    assert(!files.includes(path), path);
    assert.throws(() => assertVpsInput(path), /vps_input_refused/);
  }
  await assert.rejects(select('import "./services/managed-recognition-entry.ts";'), /vps_input_refused/);
  await assert.rejects(select(backend, tracked.filter(p => !p.endsWith("/v4-registry-artifact.json"))), /vps_input_untracked/);
});

test("the Linux application omits the hosted collector even through the shared revision route", async () => {
  const result = await build({ absWorkingDir: root, entryPoints: ["services/linux-community.ts"], bundle: true,
    write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"], minify: true,
    metafile: true, legalComments: "none" });
  await checkApplication(root, result.outputFiles[0]!.contents);
  for (const output of Object.values(result.metafile.outputs))
    for (const path of hosted) assert(!output.inputs[path]?.bytesInOutput, path);
});
