// Pack the .eth page on the installed host. The release ships this file
// compiled with its CAR libraries, so it needs only Node.
import { parseArgs } from "node:util";
import { packListenerBundle } from "./lib/listener-bundle.ts";

const { values, tokens } = parseArgs({
  tokens: true,
  options: {
    bundle: { type: "string" },
    "inventory-sha256": { type: "string" },
    version: { type: "string" },
    "source-commit": { type: "string" },
    "canonical-origin": { type: "string" },
    "expected-community-id": { type: "string" },
    "out-dir": { type: "string" },
  },
});
if (tokens.length !== Object.keys(values).length)
  throw new Error("duplicate_option");
const required = (name: keyof typeof values) => {
  const value = values[name];
  if (!value) throw new Error(`option_required:${name}`);
  return value;
};
const receipt = await packListenerBundle({
  bundleDir: required("bundle"),
  outDir: required("out-dir"),
  pins: {
    inventorySha256: required("inventory-sha256"),
    version: required("version"),
    sourceCommit: required("source-commit"),
  },
  canonicalOrigin: required("canonical-origin"),
  expectedCommunityId: required("expected-community-id"),
});
console.log(
  JSON.stringify({ schema: "pirate.listener-pack/1", ...receipt }),
);
