// Installed hosts verify this executable against the release before running it.
import { parseArgs } from "node:util";
import { packMemberBundle } from "./lib/member-bundle.ts";

const { values, tokens } = parseArgs({
  tokens: true,
  options: {
    bundle: { type: "string" },
    "inventory-sha256": { type: "string" },
    version: { type: "string" },
    "source-commit": { type: "string" },
    "canonical-origin": { type: "string" },
    "community-id": { type: "string" },
    service: { type: "string" },
    generation: { type: "string" },
    revision: { type: "string" },
    "public-key": { type: "string" },
    "out-dir": { type: "string" },
  },
});
function required(key: keyof typeof values) {
  const value = values[key];
  if (!value || tokens.length !== Object.keys(values).length) throw new Error("invalid_member_option:" + key);
  return value;
}
if (required("generation") !== "2") throw new Error("unsupported_member_generation");
const revision = values.revision ?? required("generation");
if (!/^[1-9][0-9]*$/.test(revision)) throw new Error("invalid_member_revision");
const receipt = await packMemberBundle(required("bundle"), required("out-dir"), {
  sourceCommit: required("source-commit"), inventorySha256: required("inventory-sha256"),
  version: required("version"),
}, {
  canonicalOrigin: required("canonical-origin"), communityId: required("community-id"),
  service: required("service"), generation: 2, revision: Number(revision), publicKey: required("public-key"),
});
console.log(JSON.stringify(receipt));
