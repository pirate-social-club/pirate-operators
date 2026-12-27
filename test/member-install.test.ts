// A requested member page must never fall back to a listener, use an
// unapproved host, key or release, or lose its origins before registration.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";
import { dashKey, memberInstall } from "./fixtures/member-install.ts";
import { communityId } from "./fixtures/web2-host-ens.ts";

test("first named installation uses the approved member packer even with a leading dash", async t => {
  const f = await memberInstall(t, communityId);
  const { budget, phone, selected } = f;
  assert(dashKey.startsWith("-"));
  t.diagnostic(JSON.stringify(budget));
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
});

test("primary registration retains only approved page origins without hosted allocation", async t => {
  const run = await lowPortNamespace(t, 120000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/member-registration.ts")),
    ["closed", "pinned", "prepared", "reopened"]);
});
