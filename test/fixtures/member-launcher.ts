// Build in the checkout owner's disposable namespace. Stand in only for ENS
// readback and the host's already supplied selection and phone key.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { encodeIpnsContenthash } from "../../apps/community-wizard/server/ens-contenthash.ts";
import { encodeAbiParameters } from "viem";
import { dashKey, memberInstall } from "./member-install.ts";

export async function memberLayout(t: TestContext, root: string, hostname: string, communityId: string, hasKey: (url: string) => boolean) {
  const vector = JSON.parse(await readFile(join(import.meta.dirname, "phone-address.json"), "utf8"));
  const f = await memberInstall(t, communityId, vector.publicKey);
  const phone = { ...f.phone, origins: ["https://site.eth", ...f.phone.origins] };
  const body = { installationId: hostname.replaceAll(".", "-"), canonicalOrigin: "https://" + hostname, phone };
  const selected = await f.approve(body);
  const otherSite = await f.approve({ ...body, installationId: "other" });
  const otherKey = await f.approve({ ...body, phone: { ...phone, publicKey: dashKey } });
  const changed = await f.approve({ ...body, phone: { ...phone, origins: phone.origins.slice(1) } });
  await writeFile(join(root, "phone-fixture"), Buffer.from("302e020100300506032b657004220420" + vector.testSeedHex, "hex"),
    { mode: 0o600 });
  const budget = f.budget;
  assert(budget.homeGzipBytes.ordinary <= 155000 && budget.initialJsGzipBytes <= 165000 &&
    budget.withCheckerJsGzipBytes <= 175000);
  t.diagnostic(JSON.stringify({ ordinary: budget.homeGzipBytes.ordinary, member: budget.initialJsGzipBytes,
    checker: budget.withCheckerJsGzipBytes }));
  const ipns = CID.createV1(0x72, identity.digest(Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(7)]))).toString(base36);
  t.mock.method(globalThis, "fetch", async (request: Request) => {
    const { method, id } = await request.json() as { id: number; method: string };
    assert.equal(method, ["eth_chainId", "eth_getBlockByNumber", "eth_call"][id - 1]);
    const content = hasKey(request.url) ? encodeIpnsContenthash(ipns) : "0x";
    const result = id === 1 ? "0x1" : id === 2 ? { number: "0x1", hash: "0x" + "b".repeat(64) }
      : encodeAbiParameters([{ type: "bytes" }, { type: "address" }],
        [encodeAbiParameters([{ type: "bytes" }], [content]), "0x1111111111111111111111111111111111111111"]);
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return { ensKey: { label: "existing", ipns }, selected, otherSite, otherKey, changed, phone, files: f.files,
    release: f.request.release, sourceHead: budget.sourceCommit, issuer: f.request.issuerDir };
}
