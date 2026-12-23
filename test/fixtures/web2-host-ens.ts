// A host that prepares an ENS name. The packer is a stand-in that takes the real
// one's options, so apps/web's own tests prove the page itself.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { hash } from "../../deploy/linux/backend-state.ts";
import { initWeb2HostIssuer } from "../../deploy/linux/web2-host-issuer.ts";
import { h } from "./web2-directory.ts";

export const hostname = "a.community.example", installationId = "a-community-example";
export const sourceHead = "a".repeat(40), communityId = h("b");

/** Takes the real packer's options and gives its answer. It logs each run. */
const PACKER = `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
const at = name => process.argv[process.argv.indexOf("--" + name) + 1];
appendFileSync(new URL("../packed.log", import.meta.url), at("expected-community-id") + "\\n");
mkdirSync(at("out-dir"), { mode: 0o700 }); mkdirSync(at("out-dir") + "/car");
writeFileSync(at("out-dir") + "/car/site.car", "invented archive");
console.log(JSON.stringify({ schema: "pirate.listener-pack/1", canonicalOrigin: at("canonical-origin"), expectedCommunityId: at("expected-community-id"),
  version: at("version"), sourceCommit: at("source-commit"), inventorySha256: at("inventory-sha256"),
  rootCid: "ROOT", carSha256: "CAR", releaseManifestSha256: "${"d".repeat(64)}" }));
`;

/** A host with its real issuer key and a release that carries a page. */
export async function ensHost(t: { after(done: () => Promise<void>): void }) {
  const base = await mkdtemp(join(tmpdir(), "ens-host-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const at = (path: string) => join(base, path);
  await mkdir(at("release/listener"), { recursive: true });
  for (const name of ["keys", "keys/ens", "state"]) await mkdir(at(name), { mode: 0o700 });
  const rootCid = CID.createV1(0x70, await sha256.digest(new TextEncoder().encode("invented archive"))).toString();
  const packer = PACKER.replace('"ROOT"', JSON.stringify(rootCid))
    .replace('"CAR"', JSON.stringify(createHash("sha256").update("invented archive").digest("hex")));
  const inventory = JSON.stringify({ schema: "pirate.listener-bundle/1", version: "1.0.0", sourceCommit: sourceHead });
  await writeFile(at("release/listener/pack-listener.mjs"), packer);
  await writeFile(at("release/listener/inventory.json"), inventory);
  const { trust } = await initWeb2HostIssuer({ issuerDir: at("keys/issuer"), keyId: "host", excludeRoots: [at("state")] });
  const bootstrap = (files: Record<string, string>, head = sourceHead) =>
    writeFile(at("bootstrap.json"), JSON.stringify({ root: at("release"), sourceHead: head, files }), { mode: 0o600 });
  const files = { "listener/inventory.json": hash(inventory), "listener/pack-listener.mjs": hash(packer) };
  await bootstrap(files);
  const request = { installationId, hostname, ensName: "community-test.eth", communityId, release: at("release"), bootstrap: at("bootstrap.json"),
    issuerDir: at("keys/issuer"), directory: at("keys/ens") };
  const packed = () => readFile(at("release/packed.log"), "utf8").then(text => text.trim().split("\n").length, () => 0);
  return { at, trust, rootCid, packer, files, bootstrap, request, packed };
}
