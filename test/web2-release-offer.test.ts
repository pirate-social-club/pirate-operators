// Offline contract tests for `harness/ci/build-release.sh offer`.
// Ways this can fail:
// 1. Release notes still link the stale host setup guide or give manual digest/checksum directions.
// 2. Release notes fail to point back to the repository README as the only supported install entry,
//    or fail to instruct installers to use only releases approved there.
// 3. Release notes embed digests that an editor of the release page could swap with the assets.
// 4. The offered asset list or `gh release create` flags drift from the seven verified files.
// 5. The summary pin block drops or alters any of the five README automation pins.
// 6. `offer` accepts a trial build, an existing tag, a non-main commit, a manifest mismatch,
//    a missing service-interface pin, or hosted/central source paths in bootstrap-body.json.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(import.meta.dirname, "..");
const BUILD_RELEASE_SCRIPT = join(REPO_ROOT, "harness/ci/build-release.sh");
const DOWNLOADER_PATH = join(REPO_ROOT, "deploy/linux/web2-upgrade-host/download.py");
const COMMIT = "1".repeat(40);
const SHORT = COMMIT.slice(0, 8);
const REPO = "example/fixture";

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

interface OfferFixtureOptions {
  trial?: boolean;
  mainCommit?: string;
  tagStatus?: number;
  installedReleasePath?: string;
  includeServiceInterface?: boolean;
  extraBootstrapSource?: string;
}

async function runOfflineOffer(t: TestContext, opts: OfferFixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "web2-release-offer-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = join(root, "bin");
  const payloadDir = join(root, "payload");
  const outDir = join(root, "out");
  const summaryPath = join(root, "summary.md");
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await mkdir(payloadDir, { recursive: true, mode: 0o700 });
  await mkdir(outDir, { recursive: true, mode: 0o700 });

  const mainCommit = opts.mainCommit ?? COMMIT;
  const tagStatus = opts.tagStatus ?? 2;

  const gitStub = join(binDir, "git");
  await writeFile(
    gitStub,
    `#!/bin/sh
case "$1" in
  rev-list) echo "${mainCommit}" ;;
  ls-remote) exit ${tagStatus} ;;
  *) exit 77 ;;
esac
`,
    { mode: 0o700 },
  );
  await chmod(gitStub, 0o700);

  const ghStub = join(binDir, "gh");
  await writeFile(
    ghStub,
    `#!/bin/bash
set -euo pipefail
if [[ "$1 $2" == "run download" && "$7" == "release-$COMMIT" ]]; then
  cp -r "$STUB_PAYLOAD" "$9"
elif [[ "$1 $2" == "release create" ]]; then
  printf '%s\\n' "$@" >"$STUB_OUT/gh-args.txt"
  args=("$@")
  for ((i = 0; i < \${#args[@]}; i++)); do
    if [[ "\${args[i]}" == "--notes-file" ]]; then
      notes_path="\${args[i + 1]}"
      cp "$notes_path" "$STUB_OUT/notes.md"
      cp -r "$STUB_PAYLOAD" "$(dirname "$notes_path")/again"
      break
    fi
  done
else
  exit 77
fi
`,
    { mode: 0o700 },
  );
  await chmod(ghStub, 0o700);

  const setupSha = sha256("setup");
  const table: Record<string, string> = {
    "source/harness/managed-install-host.ts": sha256("host"),
    "source/deploy/linux/web2-host-setup-cli.py": setupSha,
  };
  if (opts.includeServiceInterface !== false) {
    table["service-interface.json"] = sha256("contract");
  }
  if (opts.extraBootstrapSource) {
    table[`source/${opts.extraBootstrapSource}`] = sha256("unwanted");
  }

  const files: Record<string, Buffer> = {
    "release-primary.tar": Buffer.from("fixture-primary"),
    "image.tar": Buffer.from("fixture-image"),
    "web2-release-shipment-cli.py": Buffer.from("fixture-receiver"),
    "release-build-manifest.json": Buffer.from(
      JSON.stringify({
        sourceHead: COMMIT,
        oci: {
          installedReleasePath:
            opts.installedReleasePath ?? `/srv/pirate/releases/${SHORT}`,
        },
      }),
    ),
    "bootstrap-body.json": Buffer.from(JSON.stringify({ files: table })),
  };

  for (const [name, data] of Object.entries(files)) {
    await writeFile(join(payloadDir, name), data);
  }
  const shipmentBytes = Buffer.from(
    JSON.stringify({
      schema: "pirate.web2-release-shipment/1",
      files: Object.fromEntries(
        Object.entries(files).map(([name, data]) => [
          name,
          { sha256: sha256(data), size: data.length },
        ]),
      ),
    }),
  );
  await writeFile(join(payloadDir, "shipment.json"), shipmentBytes);
  const shipmentSha = sha256(shipmentBytes);

  const scriptArgs = [BUILD_RELEASE_SCRIPT, "offer", COMMIT];
  if (opts.trial) scriptArgs.push("--trial");

  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  try {
    const res = await execFileAsync("bash", scriptArgs, {
      cwd: REPO_ROOT,
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        COMMIT,
        GITHUB_RUN_ID: "1",
        GITHUB_REPOSITORY: REPO,
        RELEASE_DIGEST: shipmentSha,
        GITHUB_STEP_SUMMARY: summaryPath,
        TMPDIR: root,
        STUB_PAYLOAD: payloadDir,
        STUB_OUT: outDir,
      },
    });
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    exitCode = typeof e.code === "number" ? e.code : 1;
    stdout = e.stdout ?? "";
    stderr = e.stderr ?? "";
  }

  const ghArgsPath = join(outDir, "gh-args.txt");
  const notesPath = join(outDir, "notes.md");
  const ghCreated = await lstat(ghArgsPath).then(
    () => true,
    () => false,
  );
  const ghArgs = ghCreated
    ? (await readFile(ghArgsPath, "utf8")).trimEnd().split("\n")
    : null;
  const notes = ghCreated ? await readFile(notesPath, "utf8") : null;
  const summary = await readFile(summaryPath, "utf8").catch(() => "");

  return {
    exitCode,
    stdout,
    stderr,
    ghCreated,
    ghArgs,
    notes,
    summary,
    shipmentSha,
    setupSha,
    receiverSha: sha256(files["web2-release-shipment-cli.py"]!),
    downloadSha: sha256(await readFile(DOWNLOADER_PATH)),
  };
}

describe("Offline VPS release offer contract", () => {
  it("renders README-only release notes without stale setup or manual digest directions, and keeps all seven assets and five summary pins", async (t) => {
    const result = await runOfflineOffer(t);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.equal(result.ghCreated, true);
    assert.match(result.stdout, /it can be downloaded/);

    const notes = result.notes!;
    assert.match(
      notes,
      new RegExp(`A release for a test network, built from ${COMMIT} after its checks passed\\.`),
    );
    assert.match(
      notes,
      new RegExp(
        `\\[repository README\\]\\(https://github\\.com/${REPO}/blob/main/README\\.md\\)`,
      ),
    );
    assert.match(notes, /only supported install entry/i);
    assert.match(notes, /only releases approved there/i);
    assert.doesNotMatch(notes, /host-setup\.md|host setup/i);
    assert.doesNotMatch(notes, /checksum|digest|sha256|SHIPMENT_SHA256|DOWNLOAD_SHA256|RECEIVER_SHA256|SETUP_SHA256/i);
    for (const pin of [
      result.shipmentSha,
      result.setupSha,
      result.receiverSha,
      result.downloadSha,
    ]) {
      assert(!notes.includes(pin), `release note must not embed digest ${pin}`);
    }

    const args = result.ghArgs!;
    assert.deepEqual(args.slice(0, 11), [
      "release",
      "create",
      `release-${COMMIT}`,
      "--repo",
      REPO,
      "--target",
      COMMIT,
      "--prerelease",
      "--latest=false",
      "--title",
      `Release ${SHORT}`,
    ]);
    const notesFlagIdx = args.indexOf("--notes-file");
    assert.equal(notesFlagIdx, 11);
    const assetNames = args.slice(notesFlagIdx + 2).map((p) => basename(p)).sort();
    assert.deepEqual(assetNames, [
      "bootstrap-body.json",
      "image.tar",
      "release-build-manifest.json",
      "release-download.py",
      "release-primary.tar",
      "shipment.json",
      "web2-release-shipment-cli.py",
    ]);

    const pins = Object.fromEntries(
      result.summary
        .split("\n")
        .filter((line) => line.startsWith("    "))
        .map((line) => line.trim().split("=", 2) as [string, string]),
    );
    assert.deepEqual(pins, {
      COMMIT,
      SHIPMENT_SHA256: result.shipmentSha,
      DOWNLOAD_SHA256: result.downloadSha,
      RECEIVER_SHA256: result.receiverSha,
      SETUP_SHA256: result.setupSha,
    });
  });

  it("refuses trial builds, non-main commits, existing tags, and mismatched release manifests before calling gh release create", async (t) => {
    const trial = await runOfflineOffer(t, { trial: true });
    assert.equal(trial.exitCode, 1);
    assert.match(trial.stderr, /a trial is never offered/);
    assert.equal(trial.ghCreated, false);

    const nonMain = await runOfflineOffer(t, { mainCommit: "2".repeat(40) });
    assert.equal(nonMain.exitCode, 1);
    assert.match(nonMain.stderr, /not a first-parent commit of main/);
    assert.equal(nonMain.ghCreated, false);

    const existingTag = await runOfflineOffer(t, { tagStatus: 0 });
    assert.equal(existingTag.exitCode, 1);
    assert.match(existingTag.stderr, /exists already/);
    assert.equal(existingTag.ghCreated, false);

    const badManifest = await runOfflineOffer(t, {
      installedReleasePath: "/srv/pirate/releases/wrong",
    });
    assert.equal(badManifest.exitCode, 1);
    assert.equal(badManifest.ghCreated, false);
  });

  it("refuses missing service-interface pin and disallowed hosted or central source entries in bootstrap-body.json", async (t) => {
    const missing = await runOfflineOffer(t, { includeServiceInterface: false });
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stdout, /false/);
    assert.equal(missing.ghCreated, false);

    for (const disallowed of [
      "central/other.ts",
      "apps/managed-moderation/index.ts",
      "harness/managed-configuration-delivery.ts",
      "services/hosted-community-enrollment.ts",
      "services/managed-publishing-worker.ts",
      "services/managed-recognition-entry.ts",
      "services/shared-recognition-worker.ts",
      "services/recognition-mailbox.ts",
    ]) {
      const blocked = await runOfflineOffer(t, {
        extraBootstrapSource: disallowed,
      });
      assert.equal(blocked.exitCode, 1, `expected rejection for ${disallowed}`);
      assert.match(blocked.stdout, /false/);
      assert.equal(blocked.ghCreated, false, `gh release create ran for ${disallowed}`);
    }
  });
});
