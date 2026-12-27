// Build as the checkout owner, as the browser does. Building as root here
// would leave Vite's temporary folder inaccessible to other tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { hostEnsName } from "../../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../../deploy/linux/web2-host-ens-setup.ts";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dashKey, memberInstall } from "./member-install.ts";
import { communityId } from "./web2-host-ens.ts";

const cleanup: (() => Promise<void>)[] = [];
try {
  const f = await memberInstall({ after(fn) { cleanup.push(fn); } }, communityId);
  const { budget, phone, selected } = f;
  assert(dashKey.startsWith("-"));

  assert(budget.homeGzipBytes.ordinary <= 155000 && budget.initialJsGzipBytes <= 165000 &&
    budget.withCheckerJsGzipBytes <= 175000);
  const made = await f.install();
  assert.equal((await f.install()).rootCid, made.rootCid);
  assert.equal(await f.packed(), 0);
  const before = await readdir(f.request.directory);
  const reads = f.reads();
  for (const change of [{ installationId: "different" }, { expectedCommunityId: "0x" + "1".repeat(64) },
    { canonicalOrigin: "https://different.test" }, { ens: "different.eth" }, { phone: null },
    { phone: { ...phone, publicKey: "" } }, { phone: { ...phone, revision: 1 } },
    { phone: { ...phone, ipv4: "127.0.0.1" } }, { phone: { ...phone, origins: ["https://different.eth.limo"] } },
    { generation: 1 }, { version: "different" }, { sourceCommit: "0".repeat(40) },
    { inventorySha256: "0".repeat(64) }, { packerSha256: "0".repeat(64) }])
    await assert.rejects(f.prepare({ ...selected, member: await f.approve(change) }), JSON.stringify(change));
  await assert.rejects(f.prepare({ ...selected, member: { ...selected.member, signature: "" } }));
  await assert.rejects(f.prepare(JSON.parse(JSON.stringify({ ...selected, member: undefined }))));
  await assert.rejects(f.prepare(JSON.parse(JSON.stringify({ ...selected, hostnameMode: undefined }))));
  await f.bootstrap({ ...f.files, "member/inventory.json": undefined });
  await assert.rejects(f.prepare());
  await f.bootstrap(f.files);
  for (const name of ["inventory.json", "pack-member.mjs"]) {
    const path = f.at("release/member/" + name), bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from("\n")]));
    await assert.rejects(f.prepare());
    await writeFile(path, bytes);
  }
  assert.equal(f.reads(), reads, "invalid inputs must stop before name lookup");
  assert.deepEqual(await readdir(f.request.directory), before);
  assert.equal(await f.packed(), 0);
  // With both packers present, omitting the member selection still makes
  // the ordinary release's checked, read-only listener.
  await rename(f.at("release/listener"), f.at("stand-in"));
  const built = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { buildListenerBundle } from "./scripts/build-listener-bundle.ts";
    console.log(JSON.stringify(await buildListenerBundle({ sourceCommit: process.argv[1], outDir: process.argv[2] })));
  `, budget.sourceCommit, f.at("release/listener")], { cwd: "apps/web", encoding: "utf8" });
  const listener = JSON.parse(built.trim().split("\n").at(-1)!);
  await f.bootstrap({ ...f.files, "listener/inventory.json": listener.inventorySha256,
    "listener/pack-listener.mjs": listener.packerSha256 });
  const ordinary = await prepareHostEns(f.request, input => hostEnsName(input, async () => ({ kind: "none" })));
  assert.equal(ordinary.state, "ready");
  assert.notEqual(ordinary.rootCid, made.rootCid);
  const dir = dirname(ordinary.admissionFile);
  assert.equal(JSON.parse(await readFile(ordinary.admissionFile, "utf8")).body.receipt.schema, "pirate.listener-offline-check/1");
  const listenerBudget = JSON.parse(await readFile(join(dir, "page/budget.json"), "utf8"));
  assert(listenerBudget.totalGzipBytes <= 100000);
  process.stdout.write(JSON.stringify({ rootCid: made.rootCid, budget, listenerBytes: listenerBudget.totalGzipBytes }));
} finally {
  for (const remove of cleanup) await remove();
}
