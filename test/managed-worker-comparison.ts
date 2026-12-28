import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { version, type Metafile } from "esbuild";
import { canonical } from "../packages/community/common.ts";
import type { ManagedWeb2WorkerKind } from "../harness/managed-package.ts";

const sha = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

function source(path: string, bytes?: number) {
  assert(
    /^(apps|deploy|packages|services|node_modules|harness)\//.test(path) ||
      path === "package.json" || path === "package-lock.json",
  );
  assert(!path.split("/").includes("..") && realpathSync(path) === resolve(path));
  const data = readFileSync(path);
  if (bytes !== undefined) assert(data.length === bytes);
  return sha(data);
}

// Accept only the final minified local export list, checked against esbuild.
function bindings(text: string, names: string[]) {
  const list = /^export\{([^{}]+)\};?\s*$/.exec(text.slice(text.lastIndexOf("export{")));
  assert(list);
  const pairs = list[1]!.split(",").map((item) => {
    const pair = /^([a-zA-Z_$][\w$]*)(?: as ([a-zA-Z_$][\w$]*))?$/.exec(item);
    assert(pair);
    return { local: pair[1]!, name: pair[2] ?? pair[1]! };
  });
  assert.deepEqual(pairs.map(({ name }) => name).sort(), [...names].sort());
  const defaults = pairs.filter(({ name }) => name === "default");
  assert(defaults.length === 1);
  return { defaultBinding: defaults[0]!.local, exports: pairs };
}

function edge(item: { path: string; original?: string; kind: string; external?: boolean }) {
  return {
    target: sha(item.path),
    original: item.original === undefined ? null : sha(item.original),
    kind: item.kind,
    external: item.external ?? false,
    metadata: sha(canonical(item)),
  };
}

export function compareWorker(
  t: TestContext,
  kind: ManagedWeb2WorkerKind,
  entry: string,
  contents: Uint8Array,
  original: string,
  meta: Metafile,
) {
  const prefix = `worker-comparison-v1 ${kind}`;
  try {
    const [output] = Object.values(meta.outputs);
    assert(Object.keys(meta.outputs).length === 1 && output?.entryPoint === entry);
    assert(output.bytes === contents.length && sha(contents) === sha(original));
    const identity = {
      original: "0x" + sha(contents),
      bytes: contents.length,
      ...bindings(original, output.exports),
    };
    t.diagnostic(`${prefix} identity ${canonical(identity)}`);

    const paths = Object.keys(meta.inputs).sort();
    assert(Object.hasOwn(meta.inputs, entry));
    assert(Object.keys(output.inputs).every((path) => Object.hasOwn(meta.inputs, path)));
    const inputs = paths.map((path) => {
      const input = meta.inputs[path]!;
      return {
        id: sha(path),
        source: source(path, input.bytes),
        dependency: path.includes("node_modules/"),
        bytes: input.bytes,
        emitted: output.inputs[path]?.bytesInOutput ?? null,
        format: input.format ?? null,
        imports: input.imports.map(edge),
        metadata: sha(canonical(input)),
      };
    });
    const graph = canonical({
      kind, identity, entry: sha(entry), inputs, imports: output.imports.map(edge),
      metafile: sha(canonical(meta)), node: process.version, esbuild: version,
      manifest: source("package.json"), lock: source("package-lock.json"),
      builder: source("harness/managed-package.ts"),
      guard: source("harness/managed-configuration-delivery.ts"),
    });

    // Only the redacted graph enters the log. Hash the JSON before compression.
    const parts = gzipSync(graph).toString("base64url").match(/.{1,3000}/g)!;
    for (const [index, part] of parts.entries())
      t.diagnostic(`${prefix} part ${index + 1}/${parts.length} ${part}`);
    t.diagnostic(`${prefix} complete ${inputs.length} ${parts.length} ${sha(graph)}`);
  } catch {
    // No paths or exception text. Always let the real delivery guard run.
    t.diagnostic(`${prefix} incomplete`);
  }
}
