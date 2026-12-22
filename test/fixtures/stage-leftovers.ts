import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STAGE_MARKER = ".pirate-stage-marker.json";

export function stageMarker(directory: string, kind: string, change: object = {}) {
  return JSON.stringify({ schema: "pirate.stage-marker/1", kind, directory, owner: process.getuid!(), pid: 1, createdAt: 1, ...change });
}

/** Folders beside a stage that no cleanup may touch. Each one fails exactly one
 * of the rules, and all but the first two carry some marker. `outside` holds
 * the targets of the links. Returns the names and a check that all are intact. */
export function plantForeignStages(parent: string, outside: string, prefix: string, kind: string) {
  const folder = (at: string, marker?: string, mode = 0o600) => {
    mkdirSync(at, { mode: 0o700 });
    writeFileSync(join(at, "keep"), "kept");
    if (marker === undefined) return;
    writeFileSync(join(at, STAGE_MARKER), marker);
    chmodSync(join(at, STAGE_MARKER), mode);
  };
  const names = ["unmarked", "copied", "other-kind", "other-schema", "other-owner", "extra-field", "readable", "not-json",
    "linked-marker", "hard-linked-marker", "link"].map(name => prefix + name);
  const at = (name: string) => join(parent, prefix + name), good = (name: string, change = {}) => stageMarker(prefix + name, kind, change);
  mkdirSync(outside, { mode: 0o700 });
  folder(at("unmarked"));
  folder(at("copied"), stageMarker(prefix + "another", kind));
  folder(at("other-kind"), good("other-kind", { kind: "something-else" }));
  folder(at("other-schema"), good("other-schema", { schema: "pirate.stage-marker/2" }));
  folder(at("other-owner"), good("other-owner", { owner: process.getuid!() + 1 }));
  folder(at("extra-field"), good("extra-field", { more: 1 }));
  folder(at("readable"), good("readable"), 0o644);
  folder(at("not-json"), "{");
  folder(at("linked-marker"));
  writeFileSync(join(outside, "marker"), good("linked-marker"), { mode: 0o600 });
  symlinkSync(join(outside, "marker"), join(at("linked-marker"), STAGE_MARKER));
  folder(at("hard-linked-marker"));
  writeFileSync(join(outside, "second"), good("hard-linked-marker"), { mode: 0o600 });
  linkSync(join(outside, "second"), join(at("hard-linked-marker"), STAGE_MARKER));
  // A link whose target would pass if the link were followed.
  folder(join(outside, "target"), good("link"));
  symlinkSync(join(outside, "target"), at("link"));
  // A sound marker does not help a folder with another name.
  folder(join(parent, "foreign"), stageMarker("foreign", kind));
  names.push("foreign");

  const rows = () => [...names.map(name => join(parent, name)), join(outside, "target")].map(path =>
    [path, lstatSync(path).ino, lstatSync(path).mode, readdirSync(path).sort(), readFileSync(join(path, "keep"), "utf8")]);
  const before = rows();
  return { names, assertIntact: () => assert.deepEqual(rows(), before) };
}
