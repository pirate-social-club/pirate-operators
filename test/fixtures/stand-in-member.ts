// A release's page for phones without the web build. The stand-in takes the real
// packer's options, and its archive names the server, so a moved page has another root.
// test/member-install.test.ts runs the real packer.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../../deploy/linux/backend-state.ts";

const PACKER = `import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
const at = name => process.argv[process.argv.indexOf("--" + name) + 1];
const publicKey = process.argv.find(word => word.startsWith("--public-key=")).slice(13);
const out = at("out-dir"), sha = value => createHash("sha256").update(value).digest();
const page = JSON.stringify({ communityId: at("community-id"), service: at("service"), revision: Number(at("revision")),
  publicKey, sourceCommit: at("source-commit") });
mkdirSync(out + "/car", { recursive: true, mode: 0o700 }); mkdirSync(out + "/site/app", { recursive: true });
writeFileSync(out + "/car/site.car", page); writeFileSync(out + "/site/app/release.json", page);
let bits = "", rootCid = "b";
for (const byte of [1, 0x70, 0x12, 32, ...sha(page)]) bits += byte.toString(2).padStart(8, "0");
while (bits) { rootCid += "abcdefghijklmnopqrstuvwxyz234567"[parseInt(bits.slice(0, 5).padEnd(5, "0"), 2)]; bits = bits.slice(5); }
console.log(JSON.stringify({ schema: "pirate.member-pack/1", communityId: at("community-id"), canonicalOrigin: at("canonical-origin"),
  version: at("version"), sourceCommit: at("source-commit"), inventorySha256: at("inventory-sha256"),
  generation: Number(at("generation")), revision: Number(at("revision")), publicKey, service: at("service"),
  withinBudget: true, withinBudgetWithChecker: true, rootCid, carSha256: sha(page).toString("hex"),
  releaseManifestSha256: sha(page).toString("hex") }));
`;

export async function standInMember(release: string, sourceCommit: string) {
  const version = "1.0.0+" + sourceCommit.slice(0, 8), folder = join(release, "member");
  const inventory = JSON.stringify({ schema: "pirate.member-bundle/1", version, sourceCommit, sourceTreeDirty: false });
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "inventory.json"), inventory);
  await writeFile(join(folder, "pack-member.mjs"), PACKER);
  return { sourceCommit, version, inventorySha256: hash(inventory), packerSha256: hash(PACKER) };
}
