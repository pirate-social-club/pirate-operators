#!/usr/bin/env bash
set -euo pipefail
umask 077

runner_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

BASE_COMMIT="d8902ff027043094f072e2fcdd1850da7b98a3a2"
BASE_ARCHIVE_SHA256="0e126ac183444e2f6faf6f81c1109348aea3f96209255dc952596b17436a4c43"
OVERLAY_SHA256="1a665c26902eea0649cecae4b93cc25204a33ff4044ac2d1911fb10d70b01c73"
WORKER_SHA256="3f342ba632e5754e5a8bac8137a0cbe55dbb89021bcad9f756c41cc823b65cf0"
DORMANT_CONFIG_SHA256="b3b00828b3fc2bef8a8595374884c541ae37f9a8eb56cea0158adbbbd861a23e"
ROOT_LOCK_SHA256="2c257694e5ebf640b9eab2a8587b347681ab77585a3e16f8364747c589335702"
WEB_LOCK_SHA256="8d0ee26394bcf2ed343e54cceb39e517ce9f14dfed4c4a45ecf3c02229e12722"
WIZARD_LOCK_SHA256="cfd01a4ce346f812c4d48f387ff4cf9bb2fe786525cc826de18a31ba20752d4f"
R3_WORKER_SHA256="394eb8fa89df1e94e5d19c67fee5184a61ac26b59317142089f3a67a767bb057"
R3_CONFIG_SHA256="b2c9e185fef2b72f4ff9bf5eed4ed97d5986de1b00b898c3e750d86b4a907139"

usage() {
  cat >&2 <<'EOF'
usage: run-worker-successor-ci.sh --overlay PATH --dormant-config PATH --output-dir PATH [options]

required:
  --overlay PATH           source-overlay.tar.gz pinned by this script
  --dormant-config PATH    worker-dormant-configuration.unsigned.json pinned by this script
  --output-dir PATH        new empty directory for materialization, logs and receipts

options:
  --source-root PATH       Git checkout containing the pinned base object; default: cwd
  --base-archive PATH      local pinned base archive, for offline validation instead of git archive
  --dependency-mode MODE   ci or preinstalled; default: ci
  --dependency-root PATH   preinstalled dependency fixture root when MODE=preinstalled
  --r3-rollout PATH        protected R3 input directory; omit for public CI
EOF
  exit 2
}

need_file() {
  local path="$1" label="${2:-$1}"
  test -f "$path" || { echo "missing file: $label" >&2; exit 2; }
}

need_dir() {
  test -d "$1" || { echo "missing directory: $1" >&2; exit 2; }
}

check_sha256() {
  local expected="$1" path="$2" label="$3" actual
  need_file "$path" "$label"
  actual=$(sha256sum "$path" | cut -d' ' -f1)
  test "$actual" = "$expected" || {
    echo "$label sha256 mismatch: got $actual expected $expected" >&2
    exit 1
  }
}

link_dependency() {
  local source_root="$1" target_root="$2" relative="$3"
  need_dir "$source_root/$relative"
  mkdir -p "$target_root/$(dirname "$relative")"
  ln -s "$(cd "$source_root/$relative" && pwd -P)" "$target_root/$relative"
}

source_root=$PWD
base_archive=""
overlay=""
dormant_config=""
output_dir=""
dependency_mode="ci"
dependency_root=""
r3_rollout=${PIRATE_R3_ROLLOUT_INPUT:-}

while test $# -gt 0; do
  case "$1" in
    --source-root) source_root=${2:?}; shift 2 ;;
    --base-archive) base_archive=${2:?}; shift 2 ;;
    --overlay) overlay=${2:?}; shift 2 ;;
    --dormant-config) dormant_config=${2:?}; shift 2 ;;
    --output-dir) output_dir=${2:?}; shift 2 ;;
    --dependency-mode) dependency_mode=${2:?}; shift 2 ;;
    --dependency-root) dependency_root=${2:?}; shift 2 ;;
    --r3-rollout) r3_rollout=${2:?}; shift 2 ;;
    --help|-h) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

test -n "$overlay" && test -n "$dormant_config" && test -n "$output_dir" || usage
case "$dependency_mode" in ci|preinstalled) ;; *) echo "invalid dependency mode: $dependency_mode" >&2; exit 2 ;; esac

invocation_cwd=$(pwd -P)
make_absolute() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$invocation_cwd" "$1" ;;
  esac
}
source_root=$(make_absolute "$source_root")
overlay=$(make_absolute "$overlay")
dormant_config=$(make_absolute "$dormant_config")
output_dir=$(make_absolute "$output_dir")
if test -n "$base_archive"; then base_archive=$(make_absolute "$base_archive"); fi
if test -n "$dependency_root"; then dependency_root=$(make_absolute "$dependency_root"); fi
if test -n "$r3_rollout"; then r3_rollout=$(make_absolute "$r3_rollout"); fi

for command_name in node npm tar sha256sum cut dirname mkdir ln forge; do
  command -v "$command_name" >/dev/null || { echo "missing command: $command_name" >&2; exit 2; }
done
node -e 'const major=Number(process.versions.node.split(".")[0]); if (major < 24) process.exit(1)'

check_sha256 "$OVERLAY_SHA256" "$overlay" "source overlay"
check_sha256 "$DORMANT_CONFIG_SHA256" "$dormant_config" "dormant configuration"
archive_mode="git-archive"
if test -n "$base_archive"; then
  archive_mode="supplied-archive"
  check_sha256 "$BASE_ARCHIVE_SHA256" "$base_archive" "base archive"
else
  command -v git >/dev/null || { echo "missing command: git" >&2; exit 2; }
  git -C "$source_root" cat-file -e "$BASE_COMMIT^{commit}"
fi
if test -n "$r3_rollout"; then
  check_sha256 "$R3_WORKER_SHA256" "$r3_rollout/worker.mjs" "protected R3 worker"
  check_sha256 "$R3_CONFIG_SHA256" "$r3_rollout/HOSTED-CONFIGURATION.private.json" "protected R3 configuration"
fi

if test -e "$output_dir"; then
  echo "output directory must not exist: $output_dir" >&2
  exit 2
fi
mkdir -p "$(dirname "$output_dir")"
mkdir "$output_dir"
materialized="$output_dir/materialized"
mkdir "$materialized"

if test -n "$base_archive"; then
  mkdir -p "$materialized/worker-source" "$materialized/integration/wizard-fixture"
  tar -xzf "$base_archive" -C "$materialized/worker-source" --strip-components=1
  tar -xzf "$base_archive" -C "$materialized/integration/wizard-fixture" --strip-components=1
else
  git -C "$source_root" archive --prefix=worker-source/ "$BASE_COMMIT" | tar -x -C "$materialized"
  git -C "$source_root" archive --prefix=integration/wizard-fixture/ "$BASE_COMMIT" | tar -x -C "$materialized"
fi
tar -xzf "$overlay" -C "$materialized"

worker_source="$materialized/worker-source"
wizard_fixture="$materialized/integration/wizard-fixture"
for required in \
  "$worker_source/services/hosted-community-worker.ts" \
  "$worker_source/.local/hosted-registration-tsconfig.json" \
  "$materialized/integration/run-integration.sh" \
  "$materialized/migration/run.sh" \
  "$materialized/migration/resource-collection/run.sh"; do
  need_file "$required"
done

check_sha256 "$ROOT_LOCK_SHA256" "$worker_source/package-lock.json" "root package lock"
check_sha256 "$WEB_LOCK_SHA256" "$worker_source/apps/web/package-lock.json" "web package lock"
check_sha256 "$WIZARD_LOCK_SHA256" "$worker_source/apps/community-wizard/package-lock.json" "wizard package lock"

if test "$dependency_mode" = ci; then
  (
    cd "$worker_source"
    npm ci --ignore-scripts >"$output_dir/npm-ci-root.log" 2>&1
    npm ci --ignore-scripts --prefix apps/web >"$output_dir/npm-ci-web.log" 2>&1
    npm ci --ignore-scripts --prefix apps/community-wizard >"$output_dir/npm-ci-wizard.log" 2>&1
  )
else
  test -n "$dependency_root" || { echo "--dependency-root is required in preinstalled mode" >&2; exit 2; }
  link_dependency "$dependency_root" "$worker_source" node_modules
  link_dependency "$dependency_root" "$worker_source" apps/web/node_modules
  link_dependency "$dependency_root" "$worker_source" apps/community-wizard/node_modules
fi

link_dependency "$worker_source" "$wizard_fixture" node_modules
link_dependency "$worker_source" "$wizard_fixture" apps/web/node_modules
link_dependency "$worker_source" "$wizard_fixture" apps/community-wizard/node_modules

(
  cd "$worker_source"
  npm run typecheck >"$output_dir/root-typecheck.log" 2>&1
  node_modules/.bin/tsc -p .local/hosted-registration-tsconfig.json >"$output_dir/worker-targeted-typecheck.log" 2>&1
  node_modules/.bin/esbuild services/hosted-community-worker.ts \
    --bundle --platform=browser --format=esm --target=es2024 \
    '--external:node:*' --minify --legal-comments=none \
    --outfile="$output_dir/worker-candidate.mjs" >"$output_dir/worker-esbuild.log" 2>&1
)
check_sha256 "$WORKER_SHA256" "$output_dir/worker-candidate.mjs" "Worker candidate"

(
  cd "$wizard_fixture"
  forge build >"$output_dir/wizard-forge-build.log" 2>&1
  npm run build --prefix apps/community-wizard >"$output_dir/wizard-asset-build.log" 2>&1
)
cp "$output_dir/worker-candidate.mjs" "$materialized/integration/worker-candidate.mjs"
(
  cd "$materialized/integration"
  if test "${GITHUB_ACTIONS:-}" = "true" && test "${RUNNER_ENVIRONMENT:-}" = "github-hosted"; then
    "$runner_dir/run-worker-successor-github-netns.sh" "$materialized/integration" >"$output_dir/integration-run.log" 2>&1
  else
    ./run-integration.sh >"$output_dir/integration-run.log" 2>&1
  fi
)
node - "$materialized/integration" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[2];
const tap = fs.readFileSync(path.join(dir, "qualified-wizard-tests.tap"), "utf8");
const mounted = JSON.parse(fs.readFileSync(path.join(dir, "wizard-mounted-successor.json"), "utf8"));
const retry = JSON.parse(fs.readFileSync(path.join(dir, "wizard-approval-retry.json"), "utf8"));
if (!tap.includes("ℹ tests 2") || !tap.includes("ℹ pass 2") || !tap.includes("ℹ fail 0")) process.exit(1);
if (mounted.sha256 !== "0x3f342ba632e5754e5a8bac8137a0cbe55dbb89021bcad9f756c41cc823b65cf0") process.exit(1);
if (retry.wizardBase !== "d8902ff027043094f072e2fcdd1850da7b98a3a2" || retry.broadcasts !== 1 || retry.samePreparedAndSignedOriginal !== true) process.exit(1);
NODE

migration_status="not_run_protected_r3_input_absent"
if test -n "$r3_rollout"; then
  (
    cd "$materialized/migration"
    ./run.sh "$worker_source" "$r3_rollout" >"$output_dir/migration-run.log" 2>&1
  )
  node - "$materialized/migration/rehearsal.json" <<'NODE'
const fs = require("node:fs");
const x = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (x.ledgerCounts?.checkpoint !== 2 || x.ledgerCounts?.after0003 !== 3 || x.ledgerCounts?.afterReplay !== 3) process.exit(1);
if (x.controls?.migrationReplayApplications !== 0 || x.controls?.alchemyReconciledCommittedReplyLossWithoutReapply !== true) process.exit(1);
NODE
  migration_status="passed_with_protected_input_not_copied"
else
  node - "$output_dir/migration-skipped.json" <<'NODE'
const fs = require("node:fs");
fs.writeFileSync(process.argv[2], JSON.stringify({
  status: "not_run_protected_r3_input_absent",
  reason: "the R3 worker and configuration remain in protected local custody and are not public CI artifacts"
}, null, 2) + "\n");
NODE
fi

(
  cd "$materialized/migration/resource-collection"
  ./run.sh \
    --module "$output_dir/worker-candidate.mjs" \
    --module-sha256 "$WORKER_SHA256" \
    --configuration "$dormant_config" \
    --configuration-sha256 "$DORMANT_CONFIG_SHA256" \
    >"$output_dir/resource-collection.json" 2>"$output_dir/resource-collection.err"
  ./run.sh \
    >"$output_dir/resource-collection-canary.json" 2>"$output_dir/resource-collection-canary.err"
)
node - "$output_dir/resource-collection.json" "$output_dir/resource-collection-canary.json" <<'NODE'
const fs = require("node:fs");
const x = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const canary = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
if (x.input !== "digest-pinned-mount") process.exit(1);
if (x.workerModuleSha256 !== "3f342ba632e5754e5a8bac8137a0cbe55dbb89021bcad9f756c41cc823b65cf0") process.exit(1);
if (x.configurationSha256 !== "0xb3b00828b3fc2bef8a8595374884c541ae37f9a8eb56cea0158adbbbd861a23e") process.exit(1);
if (!Array.isArray(x.signerBindings) || x.signerBindings.length !== 0) process.exit(1);
if (!Array.isArray(x.actions) || x.actions.length !== 0) process.exit(1);
if (canary.input !== "inert-canary") process.exit(1);
if (canary.workerModuleSha256 !== "3c4fb7c99bed6fdad8add87dfbf051757d5d992f4441b262a69360c695085b9a") process.exit(1);
if (canary.configurationSha256 !== "0x07f7697e6f803476234be681469eedbbca5a667d0f5ef4a612e86d38b96aff77") process.exit(1);
if (!Array.isArray(canary.signerBindings) || canary.signerBindings.length !== 0) process.exit(1);
if (!Array.isArray(canary.actions) || canary.actions.length !== 0) process.exit(1);
if (!Array.isArray(canary.negativeControls) || canary.negativeControls.length !== 6) process.exit(1);
for (const control of ["wrong_worker_digest", "wrong_configuration_digest", "legacy_two_entry_configuration",
  "noncanonical_configuration", "superseded_release_digest_configuration", "changed_0003_bytes"]) {
  if (!canary.negativeControls.includes(control)) process.exit(1);
}
NODE

MIGRATION_STATUS="$migration_status" OUTPUT_DIR="$output_dir" ARCHIVE_MODE="$archive_mode" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const out = process.env.OUTPUT_DIR;
const suppliedArchive = process.env.ARCHIVE_MODE === "supplied-archive";
const receipt = {
  status: "passed",
  scope: {
    assertion: "exact-source reconstruction and fixture replay only",
    exactSourceReconstruction: true,
    fixtureReplay: true,
    liveProviderQualification: false,
    stagingQualification: false,
    deploymentAuthorization: false
  },
  hostedReleaseAnchor: {
    reviewedExactCommit: "d8902ff027043094f072e2fcdd1850da7b98a3a2",
    independentChecksums: {
      sourceOverlaySha256: "1a665c26902eea0649cecae4b93cc25204a33ff4044ac2d1911fb10d70b01c73",
      workerSha256: "3f342ba632e5754e5a8bac8137a0cbe55dbb89021bcad9f756c41cc823b65cf0",
      dormantConfigurationSha256: "b3b00828b3fc2bef8a8595374884c541ae37f9a8eb56cea0158adbbbd861a23e",
      rootPackageLockSha256: "2c257694e5ebf640b9eab2a8587b347681ab77585a3e16f8364747c589335702",
      webPackageLockSha256: "8d0ee26394bcf2ed343e54cceb39e517ce9f14dfed4c4a45ecf3c02229e12722",
      wizardPackageLockSha256: "cfd01a4ce346f812c4d48f387ff4cf9bb2fe786525cc826de18a31ba20752d4f"
    }
  },
  baseArchive: {
    mode: process.env.ARCHIVE_MODE,
    sha256: suppliedArchive ? "0e126ac183444e2f6faf6f81c1109348aea3f96209255dc952596b17436a4c43" : null,
    characterization: suppliedArchive
      ? "digest of the externally supplied archive used for local validation"
      : "no fixed archive digest; archive bytes are generated with git archive from the reviewed exact commit"
  },
  baseCommit: "d8902ff027043094f072e2fcdd1850da7b98a3a2",
  overlaySha256: "1a665c26902eea0649cecae4b93cc25204a33ff4044ac2d1911fb10d70b01c73",
  workerSha256: "3f342ba632e5754e5a8bac8137a0cbe55dbb89021bcad9f756c41cc823b65cf0",
  dormantConfigurationSha256: "b3b00828b3fc2bef8a8595374884c541ae37f9a8eb56cea0158adbbbd861a23e",
  migrationStatus: process.env.MIGRATION_STATUS,
  evidence: {
    worker: "worker-candidate.mjs",
    rootTypecheck: "root-typecheck.log",
    targetedTypecheck: "worker-targeted-typecheck.log",
    integrationTap: "materialized/integration/qualified-wizard-tests.tap",
    mountedWizard: "materialized/integration/wizard-mounted-successor.json",
    approvalRetry: "materialized/integration/wizard-approval-retry.json",
    resourceCollection: "resource-collection.json"
  }
};
fs.writeFileSync(path.join(out, "qualification.json"), JSON.stringify(receipt, null, 2) + "\n");
NODE

echo "worker successor exact-source qualification passed: $output_dir/qualification.json"
