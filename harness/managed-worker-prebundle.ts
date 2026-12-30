// A release build can ship these two static Workers. Community configuration,
// service signatures and the selected deployment dependencies stay per install.
import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createJSON, hash, rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateBytes } from "../deploy/linux/installed-records.ts";
import { exact, hashText, insist, object } from "../packages/community/common.ts";
import { ownedModuleGraph } from "./owned-module-graph.ts";

const schema = "pirate.managed-worker-prebundle/1";
export const collectorEntry = "services/managed-recognition-entry.ts";
const collectorSources = [collectorEntry, "services/recognition-mailbox.ts", "services/recognition-revision-route.ts",
  "packages/recognition/collector-selection.ts"];
const buildInputs = ["package.json", "package-lock.json"];
export type WorkerBuildPin = Readonly<{ path: string; sha256: string }>;

export async function workerSources(bundles: readonly { metafile?: { inputs: object } }[]) {
  return [...new Set([
    ...buildInputs,
    ...await ownedModuleGraph("harness/managed-package.ts"),
    ...bundles.flatMap(b => Object.keys(b.metafile!.inputs).filter(p => !p.includes("node_modules/"))),
  ])].sort();
}

// A prebundle can refer to hundreds of inputs. Bound the number of open
// files here as well as in the deployment dependency verifier.
export function hashWorkerSources(paths: string[]) {
  return Object.fromEntries(paths.map(p => [p, hashText(readFileSync(p, "utf8"))]));
}

export async function saveWorkerBuild(path: string, workers: { publishing: string; recognition: string },
  sources: string[], collector = false) {
  insist(path === resolve(path) && path.endsWith(".json"), "install_prebundle_output_required");
  const sourceHashes = hashWorkerSources(sources);
  return createJSON(dirname(path), basename(path, ".json"), { schema, workers, sourceHashes,
    ...(collector ? { recognitionEntry: collectorEntry } : {}) });
}

export async function loadWorkerBuild(pin: WorkerBuildPin, collector = false) {
  const { path, sha256 } = pin;
  const bytes = await readPrivateBytes(path, 16 * 1024 ** 2);
  insist(rawDigest(sha256) && hash(bytes) === sha256, "install_prebundle_changed");
  const build = object(JSON.parse(bytes.toString("utf8")));
  insist(collector ? build.recognitionEntry === collectorEntry : !Object.hasOwn(build, "recognitionEntry"),
    "install_prebundle_entry_changed");
  exact(build, ["schema", "workers", "sourceHashes", ...(collector ? ["recognitionEntry"] : [])]);
  const workers = object(build.workers), sources = object(build.sourceHashes);
  exact(workers, ["publishing", "recognition"]);
  const { publishing, recognition } = workers;
  insist(build.schema === schema && typeof publishing === "string" && typeof recognition === "string", "install_prebundle_changed");
  for (const path of [...buildInputs, "harness/managed-package.ts", "harness/managed-configuration-delivery.ts",
    "services/managed-publishing-worker.ts", "services/shared-recognition-worker.ts", ...(collector ? collectorSources : [])])
    insist(Object.hasOwn(sources, path), "install_prebundle_source_changed");
  const paths = Object.keys(sources);
  for (const path of paths) {
    const owned = /^(apps|deploy|packages|services|harness)\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:ts|json|tsx|mjs)$/.test(path)
      && !path.includes("node_modules/");
    insist((owned || buildInputs.includes(path)) && await realpath(path) === resolve(path), "install_prebundle_source_changed");
  }
  // Check every supplied input against the tools before registration.
  // Packaging repeats the comparison after the signed records are ready.
  const current = hashWorkerSources(paths);
  for (const path of paths) insist(current[path] === sources[path], "install_prebundle_source_changed");
  return { publishing, recognition, sources };
}
