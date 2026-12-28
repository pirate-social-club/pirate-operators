// A disposable host issuer authorizes a page. Only the name lookup is simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { hostEnsName } from "../../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../../deploy/linux/web2-host-ens-setup.ts";
import { readSignedWeb2EnsMirrorAdmission } from "../../deploy/linux/web2-ens-mirror.ts";
import { ensHost } from "./web2-host-ens.ts";

export const pageOrigin = "https://site.eth.limo", ipv4 = "192.0.2.1";
export const dashKey = Buffer.alloc(32, 248).toString("base64url");
export async function memberInstall(t: Parameters<typeof ensHost>[0], communityId: string, publicKey = dashKey) {
  const f = await ensHost(t);
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const built = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { buildMemberBundle } from "./scripts/build-member-bundle.ts";
    console.log(JSON.stringify(await buildMemberBundle({ sourceCommit: process.argv[1], outDir: process.argv[2] })));
  `, sourceCommit, f.at("release/member")], { cwd: "apps/web", encoding: "utf8" });
  const budget = JSON.parse(built.trim().split("\n").at(-1)!);
  const { version, inventorySha256, packerSha256 } = budget;
  const files = { ...f.files, "member/inventory.json": inventorySha256, "member/pack-member.mjs": packerSha256 };
  const bootstrap = (entries: object) => writeFile(f.request.bootstrap, JSON.stringify({
    root: f.request.release, sourceHead: sourceCommit, files: entries,
  }));
  await bootstrap(files);
  const request = { ...f.request, communityId, hostname: "upstream.test", installationId: "test-host",
    ensName: "site.eth", hostnameMode: "hns-primary" as const };
  const phone = { publicKey, ipv4, revision: 2, origins: [pageOrigin] };
  const body = { schema: "pirate.member-install/1", installationId: request.installationId,
    canonicalOrigin: "https://" + request.hostname, expectedCommunityId: communityId,
    ens: request.ensName, phone, generation: 2, sourceCommit, version, inventorySha256, packerSha256 };
  const approve = async (change = {}) => signRecord({ ...body, ...change }, f.trust,
    await readFile(join(request.issuerDir, "issuer-ed25519.pkcs8.der")));
  const selected = { ...request, member: await approve() };
  let reads = 0;
  const prepare = (input = selected) => prepareHostEns(input, req => hostEnsName(req, async () => {
    reads++;
    return { kind: "none" };
  }));
  async function install() {
    const made = await prepare();
    assert.equal(made.state, "ready");
    const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile: made.admissionFile, optional: false,
      installationId: request.installationId, trust: f.trust, canonicalOrigin: body.canonicalOrigin });
    assert(admission);
    assert.equal(String(admission.receipt.schema), "pirate.member-offline-check/1");
    assert.equal(admission.receipt.expectedCommunityId, communityId);
    assert.equal(admission.receipt.sourceCommit, sourceCommit);
    const site = join(dirname(made.admissionFile), "page/site");
    const manifest = JSON.parse(await readFile(join(site, "app/release.json"), "utf8"));
    assert.equal(manifest.mode, "member");
    assert.equal(manifest.communityId, communityId);
    assert.equal(manifest.canonicalOrigin, body.canonicalOrigin);
    assert.equal(manifest.publicKey, publicKey);
    assert.equal(manifest.service, "https://" + ipv4);
    assert.equal(manifest.generation, 2);
    assert.equal(manifest.revision, 2);
    assert.equal(manifest.version, version);
    assert.equal(manifest.inventorySha256, inventorySha256);
    return { ...made, site, admission };
  }
  return { ...f, files, bootstrap, budget, phone, approve, selected, prepare, install, reads: () => reads };
}
