// Never merge. Compare two pinned trees without changing either delivery guard.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

const sha = data => createHash("sha256").update(data).digest("hex");
const file = path => sha(readFileSync(path));
const root = process.cwd();
const report = (...fields) => writeSync(3, ["worker-pair-v1", ...fields].join(" ") + "\n");
const fixtures = [
  { schema: "pirate.managed-publishing-service/1", fixture: true },
  { schema: "pirate.shared-recognition-service/1", fixture: true },
];

// Independent expectations from the frozen guard and two prior candidate readings.
const expected = {
  publishing: {
    frozen: ["b21a6605df791e1f440e6e9128b44cb38d97170abf17c03431ab3b5ede960c15", "zst"],
    candidate: ["9f13a867257196ba538284091daf7ff2773f9ab6ff33af97eabce9a05183ddb0", "Jst"],
    graph: "76a197bc1d59a97e5cb30761d181ea09dca5db733b6f692e1f7fad1b3f8dab35",
  },
  recognition: {
    frozen: ["ff335d0b69a09e2bd3e1f37a1564c5159eaeca41ccf6e9cd4e3fe855e5bd66f3", "dpe"],
    candidate: ["95bdcd0c3c0c127764b17a82eb377de9a429c18c0a5e03392d436e29d112f51f", "tme"],
    graph: "604d3a97d6518e1bab6564b8d0133ee99a02a509b9a9236e07e10cc22fe16f03",
  },
};

let stage = "toolchain";
async function load(side) {
  process.chdir(join(root, side));
  const require = createRequire(resolve("package.json"));
  const compiler = require("esbuild");
  assert.equal(compiler.version, "0.28.2");
  const pkg = await import(resolve("harness/managed-package.ts"));
  const guard = await import(resolve("harness/managed-configuration-delivery.ts"));
  const prebundle = await import(resolve("harness/managed-worker-prebundle.ts"));
  const { canonical } = await import(resolve("packages/community/common.ts"));
  return {
    side, pkg, guard, prebundle, canonical, compiler,
    toolchain: {
      node: process.version, version: compiler.version, api: file(require.resolve("esbuild")),
      binary: file(require.resolve("@esbuild/linux-x64/bin/esbuild")),
      manifest: file("package.json"), lock: file("package-lock.json"),
      guard: file("harness/managed-configuration-delivery.ts"),
    },
  };
}

// Reuse the existing redactor on both trees. Incomplete output fails this job.
function graphFor(compareWorker, side, kind, entry, bundle) {
  const lines = [];
  const [{ contents, text }] = bundle.outputFiles;
  compareWorker({ diagnostic: line => lines.push(line) }, kind, entry, contents, text, bundle.metafile);
  const prefix = "worker-comparison-v1 " + kind;
  const parts = lines.slice(1, -1).map((line, i) => {
    const header = prefix + " part " + (i + 1) + "/" + (lines.length - 2) + " ";
    assert(line.startsWith(header));
    return line.slice(header.length);
  });
  const raw = gunzipSync(Buffer.from(parts.join(""), "base64url"));
  const graph = JSON.parse(raw);
  assert.equal(lines.at(-1), [prefix, "complete", graph.inputs.length, parts.length, sha(raw)].join(" "));
  assert.equal(graph.entry, sha(entry));
  assert.equal(graph.kind, kind);
  const all = new Map(graph.inputs.map(input => [input.id, input]));
  const reached = new Set([graph.entry]);
  for (const id of reached)
    for (const edge of all.get(id).imports)
      if (!edge.external) reached.add(edge.target);
  assert.equal(all.size, graph.inputs.length);
  assert.equal(reached.size, all.size);
  for (const line of lines) report(side, line);
  return { graph, digest: sha(raw), bytes: Buffer.from(contents), text };
}

async function measure(tree, compareWorker, dir) {
  const { side, pkg, prebundle, compiler } = tree;
  process.chdir(join(root, side));
  const bundles = [];
  const workers = {};
  const results = {};
  for (const { kind, entry } of pkg.MANAGED_WEB2_WORKER_ENTRIES) {
    stage = side + "-" + kind + "-compile";
    const built = await pkg.buildManagedWeb2WorkerBundle(entry);
    assert.equal(built.outputFiles.length, 1);
    const options = {
      entryPoints: [entry], bundle: true, write: false, platform: "browser",
      format: "esm", target: "es2024", external: ["node:*"], minify: true,
      metafile: true, logLevel: "silent", legalComments: "none",
    };
    const locked = await compiler.build({ ...options, absWorkingDir: process.cwd() });
    assert.deepEqual(built.outputFiles[0].contents, locked.outputFiles[0].contents);
    assert.deepEqual(built.metafile, locked.metafile);
    report(side, kind, "options", sha(JSON.stringify(options)));
    stage = side + "-" + kind + "-graph";
    results[kind] = graphFor(compareWorker, side, kind, entry, built);
    bundles.push(built);
    workers[kind] = results[kind].text;
  }

  stage = side + "-prebundle";
  const paths = await prebundle.workerSources(bundles);
  assert(paths.includes("harness/package-migrations.ts"));
  const path = join(dir, side + ".json");
  const { sha256 } = await prebundle.saveWorkerBuild(path, workers, paths);
  const loaded = await prebundle.loadWorkerBuild({ path, sha256 });
  assert.deepEqual(loaded.sources, prebundle.hashWorkerSources(paths));
  const sources = {};
  for (const name of paths) {
    assert.equal(loaded.sources[name], "0x" + file(name));
    sources[sha(name)] = loaded.sources[name];
  }
  for (const kind of Object.keys(expected)) {
    assert(results[kind].bytes.equals(Buffer.from(loaded[kind])));
    results[kind].prebuilt = loaded[kind];
  }
  report(side, "prebundle", paths.length, sha256, sha(JSON.stringify(sources)));
  return { results, sources };
}

// Label only known project changes. Never infer a source edit from minifier churn.
const groups = new Map();
function label(group, ...paths) {
  for (const path of paths) groups.set(sha(path + ".ts"), group);
}
label("localhost", "apps/community-wizard/src/web2-moss-window",
  "packages/community-setup/operator-signing-preflight");
label("member-origins", "packages/community/named-host", "packages/community/web2-config-manifest");
label("collector", "packages/recognition/collector-channel", "packages/recognition/collector-stream",
  "services/shared-recognition-collector", "services/shared-recognition-worker");
label("recognition", "services/shared-recognition-configuration", "services/shared-recognition-runtime",
  "services/shared-recognition-reservations", "packages/recognition/canonical-intent",
  "packages/recognition/canonical-protocol", "packages/recognition/catalog-provider",
  "packages/recognition/failed-enrollment", "packages/recognition/model",
  "packages/recognition/operator-recovery", "packages/recognition/reservation-store",
  "packages/recognition/store", "packages/recognition/worker");

function changes(before, after) {
  const delta = [];
  for (const id of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const left = before[id], right = after[id];
    if (isDeepStrictEqual(left, right)) continue;
    const group = (left ?? right).dependency ? "dependency" : (groups.get(id) ?? "other-project");
    const fields = !left ? ["added"] : !right ? ["removed"]
      : Object.keys(left).filter(key => !isDeepStrictEqual(left[key], right[key]));
    delta.push([id, group, fields, left ? left.emitted : "-", right ? right.emitted : "-"]);
  }
  return delta;
}

function compare(kind, left, right) {
  const a = left.bytes, b = right.bytes;
  const limit = Math.min(a.length, b.length);
  let prefix = 0, suffix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  while (suffix < limit - prefix && a.at(-suffix - 1) === b.at(-suffix - 1)) suffix++;
  const index = graph => Object.fromEntries(graph.inputs.map(input => [input.id, input]));
  const delta = changes(index(left.graph), index(right.graph));
  report(kind, "raw", JSON.stringify({
    equal: a.equals(b), prefix, suffix, frozen: a.length, candidate: b.length,
    outputImportsEqual: isDeepStrictEqual(left.graph.imports, right.graph.imports),
    exportsEqual: isDeepStrictEqual(left.graph.identity.exports, right.graph.identity.exports),
    changedInputs: delta.length,
  }));
  for (const row of delta) report(kind, "change", JSON.stringify(row));
}

const refused = { message: "reviewed_application_bundle_changed" };

// Only a test projection of the suffix already accepted for this frozen fixture.
// The unmodified product must still refuse every candidate, including prebuilt.
function preview(kind, text, binding, suffix) {
  const { frozen, candidate } = expected[kind];
  assert(sha(text) === candidate[0] && binding === candidate[1], "unexpected_candidate");
  const marker = "const application = " + frozen[1] + ";";
  assert.equal(suffix.split(marker).length, 2);
  return text + suffix.replace(marker, "const application = " + binding + ";");
}

async function checkWrapper(tree, kind, result, frozenSuffix, dir) {
  const { side, canonical, guard } = tree;
  const { text, prebuilt, graph } = result;
  const { defaultBinding, exports } = graph.identity;
  assert.deepEqual([sha(result.bytes), defaultBinding], expected[kind][side]);
  const prepare = source => guard.preparedDeliveryModule(source, kind, ...fixtures);
  assert.throws(() => prepare(text + "\n"), refused);
  const config = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(fixtures[0]) };
  if (kind === "recognition") config.RECOGNITION_CONFIGURATION_JSON = canonical(fixtures[1]);
  const digest = "0x" + sha(canonical(config));
  let wrapped;
  if (side === "frozen") {
    const delivery = prepare(text);
    assert.deepEqual(prepare(prebuilt), delivery);
    assert.equal(delivery.digest, digest);
    wrapped = delivery.text;
  } else {
    assert.throws(() => prepare(text), refused);
    assert.throws(() => prepare(prebuilt), refused);
    assert.equal(result.digest, expected[kind].graph);
    const project = (source, local) => preview(kind, source, local, frozenSuffix);
    assert.throws(() => project(text + "\n", defaultBinding), /unexpected_candidate/);
    assert.throws(() => project(text, expected[kind].frozen[1]), /unexpected_candidate/);
    wrapped = project(text, defaultBinding);
    assert.equal(project(prebuilt, defaultBinding), wrapped);
  }
  assert(wrapped.startsWith(text));
  const path = join(dir, side + "-" + kind + ".mjs");
  writeFileSync(path, wrapped, { mode: 0o600, flag: "wx" });
  const loaded = await import(path);
  assert.deepEqual(Object.keys(loaded).sort(), exports.map(item => item.name).sort());
  for (const event of ["fetch", "scheduled", "queue"]) {
    assert.equal(typeof loaded.default[event], "function");
    const invoke = env => loaded.default[event](undefined, env);
    assert.throws(() => invoke({}), { message: "managed_configuration_delivery_mismatch" });
    for (const key of Object.keys(config))
      assert.throws(() => invoke({ MANAGED_CONFIGURATION_DIGEST: digest, [key]: "" }),
        { message: "ambiguous_managed_configuration_delivery" });
  }
  report(side, kind, side === "frozen" ? "fixture" : "refused-test-projection",
    Buffer.byteLength(wrapped), sha(wrapped), digest);
  return wrapped.slice(text.length);
}

async function run(dir) {
  assert.equal(process.version, "v24.22.3");
  const frozen = await load("frozen");
  const candidate = await load("candidate");
  assert.deepEqual(candidate.toolchain, frozen.toolchain);
  assert.deepEqual(candidate.pkg.MANAGED_WEB2_WORKER_ENTRIES, frozen.pkg.MANAGED_WEB2_WORKER_ENTRIES);
  report("toolchain", JSON.stringify(candidate.toolchain));
  const { compareWorker } = await import(resolve("test/managed-worker-comparison.ts"));
  const left = await measure(frozen, compareWorker, dir);
  const right = await measure(candidate, compareWorker, dir);
  stage = "comparison";
  for (const kind of Object.keys(expected)) compare(kind, left.results[kind], right.results[kind]);
  const maps = JSON.stringify([left.sources, right.sources]);
  const parts = gzipSync(maps).toString("base64url").match(/.{1,3000}/g);
  parts.forEach((part, i) => report("sources", i + 1 + "/" + parts.length, part));
  report("sources", "complete", parts.length, sha(maps));
  for (const id of new Set([...Object.keys(left.sources), ...Object.keys(right.sources)]))
    if (left.sources[id] !== right.sources[id])
      report("source-change", id, left.sources[id] ?? "-", right.sources[id] ?? "-");

  const suffixes = {};
  for (const [tree, measured] of [[frozen, left], [candidate, right]]) {
    process.chdir(join(root, tree.side));
    for (const kind of Object.keys(expected)) {
      stage = tree.side + "-" + kind + "-wrapper";
      const result = measured.results[kind];
      suffixes[kind] = await checkWrapper(tree, kind, result, suffixes[kind], dir);
    }
    stage = tree.side + "-combined";
    const combined = tree.pkg.buildManagedWeb2DeliveryModules(...fixtures);
    if (tree === candidate) await assert.rejects(combined, refused);
    else {
      const { deliveryModules } = await combined;
      for (const [i, { kind }] of tree.pkg.MANAGED_WEB2_WORKER_ENTRIES.entries())
        assert.equal(deliveryModules[i].text, left.results[kind].text + suffixes[kind]);
    }
  }
}

try {
  const dir = mkdtempSync(join(tmpdir(), "worker-pair-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  report("complete", "candidate-delivery-refused");
} catch {
  report("incomplete", stage);
  process.exitCode = 1;
}
