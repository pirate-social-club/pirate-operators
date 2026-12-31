// A session reads the primary approval on one thread and verifies it again only
// when its bytes differ. So those bytes must cover all that the approval needs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { issue } from "./fixtures/primary-service-key.ts";
const { acceptPrimaryApproval, primaryAdmission, primaryAdmissionBytes } = await import("../deploy/linux/primary-admission.ts");
const { collectorPlace } = await import("./fixtures/web2-collector-place.ts");

test("whatever closes the primary approval also changes its bytes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "collector-approval-"))), origin = "https://song.hns-test";
  const { ingress, entrance, close } = await collectorPlace(root, { origin, installationId: "approval", durableScope: "a".repeat(64),
    answering: () => { throw Error("unused"); } });
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  const id = (digit: string) => "0x" + digit.repeat(64);
  const ids = { communityId: id("1"), installationId: id("2"), enrollmentId: id("3") };
  assert(ingress.tls.kind === "hns-primary" && ingress.tls.placement);
  const approval = { schema: "pirate.hns-primary-approval/1", origin, ...ids, ...ingress.tls.placement,
    spkiSha256: entrance.allowedSpkiSha256[0], issuedAt: 1700000000 };
  assert.throws(() => primaryAdmissionBytes(ingress), { code: "ENOENT" });
  await acceptPrimaryApproval(ingress, ids, issue({ ...approval, sequence: 1 }));
  const open = () => primaryAdmission(ingress, ids, true);
  const before = primaryAdmissionBytes(ingress);
  const same = () => {
    try { return primaryAdmissionBytes(ingress).every((bytes, i) => bytes.equals(before[i]!)); } catch { return false; }
  };
  assert.deepEqual([await open(), same()], [null, true]);
  const wizard = join(dirname(ingress.configurationFile), "wizard");
  const paths = ["primary-approval.json", "primary-approval-1.json", "primary-approval-1.done"].map(name => join(wizard, name));
  for (const path of [...paths, entrance.tlsCertFile]) {
    const bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from(" ")]));
    assert(await open(), path);
    assert(!same(), path);
    if (path !== entrance.tlsCertFile) {
      await rm(path);
      assert(await open(), path);
      assert(!same(), path);
    }
    await writeFile(path, bytes, { mode: 0o600 });
    assert.deepEqual([await open(), same()], [null, true], path);
  }
  // A newer numbered approval ends the old one, also before it is complete.
  await writeFile(join(wizard, "primary-approval-2.json"), "{}", { mode: 0o600 });
  assert(await open());
  assert(!same());
});
