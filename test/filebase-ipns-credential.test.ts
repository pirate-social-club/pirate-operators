// The IPNS name is published with the "Connect storage" key or a token file.
// Ways this can fail:
// 1. A damaged token file is skipped, and the shared storage key publishes.
// 2. The choice is made once at the start, so a new or damaged file is ignored.
// 3. A key of someone else in the same bucket is used, renamed or removed.
// 4. The owner saves the key of another bucket, and a second IPNS key appears
//    while the ENS name still points to the first.
// Filebase is a stand-in, and every key, name and token is invented.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { createWeb2EnsMirrorSetup } from "../apps/community-wizard/server/web2-ens-mirror.ts";
import type { CommunityMediaGeneration } from "../deploy/linux/community-media-storage.ts";
import { filebaseIpnsCredential } from "../deploy/linux/filebase-ipns-credential.ts";
import { h } from "./fixtures/web2-directory.ts";

const ipnsKey = (seed: number) =>
  CID.createV1(0x72, createDigest(0, Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(seed)]))).toString(base36);
const rootCid = CID.createV1(0x70, createDigest(0x12, new Uint8Array(32).fill(0x33))).toString();
const REFUSED = { code: "ens_mirror_credential_unavailable", status: 503 };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ipns-credential-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o700);
  const state = { token: "storage-one" as string | null, declined: false, held: true, lent: 0 };
  const storage = {
    async status() {
      return state.token === null ? null
        : { observation: { outcome: state.declined ? "declined" : "ok" } } as CommunityMediaGeneration;
    },
    async useToken<T>(action: (token: string) => Promise<T>): Promise<T> {
      if (state.token === null) throw new Error("media_storage_credential_missing");
      state.lent++;
      return action(state.token);
    },
  };
  const lease = { async assertHeld() { if (!state.held) throw new Error("operation_lease_lost"); } };
  return { directory, file: join(directory, "filebase-ipns.token"), state, lease, storage,
    credential: filebaseIpnsCredential(directory, lease, storage) };
}
const echo = async (token: string) => token;

test("without a token file the saved storage key publishes, and its state decides readiness", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.credential.isConfigured(), true);
  assert.equal(await f.credential.useIpnsToken(echo), "storage-one");
  f.state.token = "storage-two";
  assert.equal(await f.credential.useIpnsToken(echo), "storage-two", "a rotated key applies at once");
  await assert.rejects(f.credential.useIpnsToken(async () => { throw new Error("ens_ipns_quota_exceeded"); }),
    /ens_ipns_quota_exceeded/, "a reason from Filebase is not hidden");
  f.state.declined = true;
  assert.equal(await f.credential.isConfigured(), false);
  f.state.token = null;
  assert.equal(await f.credential.isConfigured(), false);
  await assert.rejects(f.credential.useIpnsToken(echo), REFUSED);
  await assert.rejects(filebaseIpnsCredential(f.directory, f.lease).useIpnsToken(echo), REFUSED, "no storage exists");
  Object.assign(f.state, { token: "storage-one", declined: false, held: false });
  assert.equal(await f.credential.isConfigured(), false);
  await assert.rejects(f.credential.useIpnsToken(echo), /operation_lease_lost/);
});

test("anything named like the token file outranks the storage key, and a damaged one never falls back", async (t) => {
  const f = await fixture(t), other = join(f.directory, "elsewhere");
  await writeFile(other, "linked-token", { mode: 0o600 });
  const place: Record<string, () => Promise<unknown>> = {
    empty: () => writeFile(f.file, "", { mode: 0o600 }),
    "readable by others": () => writeFile(f.file, "file-token", { mode: 0o644 }).then(() => chmod(f.file, 0o644)),
    "a symbolic link": () => symlink(other, f.file),
    "a dangling link": () => symlink(join(f.directory, "absent"), f.file),
    "a folder": () => mkdir(f.file, { mode: 0o700 }),
    "two lines": () => writeFile(f.file, "file-token\nsecond\n", { mode: 0o600 }),
    "too long": () => writeFile(f.file, "a".repeat(1026), { mode: 0o600 }),
    // The size of the longest token with a line break, but without one.
    "one byte too long": () => writeFile(f.file, "a".repeat(1025), { mode: 0o600 }),
  };
  for (const [fault, make] of Object.entries(place)) {
    // The same open credential sees each change, so nothing is remembered.
    assert.equal(await f.credential.useIpnsToken(echo), "storage-one");
    const lent = f.state.lent;
    await make();
    await assert.rejects(f.credential.useIpnsToken(echo), REFUSED, fault);
    // The Wizard reads metadata only, so it cannot see a wrong content.
    if (!["two lines", "one byte too long"].includes(fault)) assert.equal(await f.credential.isConfigured(), false, fault);
    assert.equal(f.state.lent, lent, fault + ": the storage key stays unused");
    await rm(f.file, { recursive: true });
  }
  await writeFile(f.file, "file-token\n", { mode: 0o600 });
  f.state.token = null;
  assert.equal(await f.credential.isConfigured(), true);
  assert.equal(await f.credential.useIpnsToken(echo), "file-token");
  await chmod(f.directory, 0o755);
  f.state.token = "storage-one";
  await assert.rejects(f.credential.useIpnsToken(echo), REFUSED, "an unsafe folder proves nothing about the file");
});

test("only the site's own key is created and used, and another bucket's key cannot replace it", async (t) => {
  const f = await fixture(t), label = "pirate-a-community-example";
  const car = new TextEncoder().encode("invented archive"), carSha256 = createHash("sha256").update(car).digest("hex");
  const origin = "https://a.community.example", communityId = h("a");
  const foreign = [{ Name: "self", Id: ipnsKey(1) }, { Name: "live-name", Id: ipnsKey(2) }];
  /** Each storage key opens one bucket with its own keys. */
  const buckets: Record<string, { keys: { Name: string; Id: string }[]; pinned: boolean; target: string }> = {
    "storage-one": { keys: structuredClone(foreign), pinned: false, target: "" },
    "storage-two": { keys: structuredClone(foreign), pinned: false, target: "" },
  };
  const calls: string[] = [];
  let failPublish = true;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    assert.equal(url.origin, "https://rpc.filebase.io");
    const token = request.headers.get("authorization")!.replace("Bearer ", ""), bucket = buckets[token]!;
    const action = url.pathname.replace("/api/v0/", ""), arg = url.searchParams.get("arg");
    calls.push([token, action, action === "key/gen" ? arg : url.searchParams.get("key")].filter(Boolean).join(" "));
    if (action === "key/list") return Response.json({ Keys: bucket.keys });
    if (action === "key/gen") {
      bucket.keys.push({ Name: arg!, Id: ipnsKey(7) });
      return Response.json({ Name: arg, Id: ipnsKey(7) });
    }
    if (action === "pin/ls")
      return bucket.pinned ? Response.json({ Keys: { [rootCid]: { Type: "recursive" } } })
        : Response.json({ Message: `path '${rootCid}' is not pinned`, Code: 0, Type: "error" }, { status: 500 });
    if (action === "dag/import") {
      bucket.pinned = true;
      return new Response(JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } }) + "\n");
    }
    if (action === "name/publish") {
      if (failPublish) return new Response("unavailable", { status: 503 });
      bucket.target = arg!;
      return Response.json({ Name: ipnsKey(7), Value: arg });
    }
    if (action === "name/resolve")
      return bucket.target ? Response.json({ Path: bucket.target }) : new Response("no name", { status: 500 });
    throw new Error("the publisher must not call " + action);
  };
  const setup = await createWeb2EnsMirrorSetup({
    directory: f.directory, ipnsCredential: f.credential,
    checkedListener: { loadCar: async () => car, receipt: { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin,
      expectedCommunityId: communityId, sourceCommit: "a".repeat(40), rootCid, carSha256, releaseManifestSha256: "d".repeat(64) } },
    ensConfig: { rpcUrl: "https://ens-rpc.example", keyLabel: label, allowCreate: true },
    mirrorAdmission: { checkAdmission: async () => ({ state: "admitted" }) },
    fetcher, clock: () => 1_765_000_000,
  });
  const selection = { communityId, origin };
  await setup.act("ens-select", { ens: "community-test.eth" }, selection);
  const publish = () => setup.act("ens-publish", { confirmPublish: true, expectedEns: "community-test.eth",
    expectedRootCid: rootCid, expectedCarSha256: carSha256 }, selection);

  // The key exists after a failed publication, and the site remembers it.
  assert.equal((await publish()).state, "unavailable");
  assert.deepEqual(calls.filter(call => call.includes("key/gen")), [`storage-one key/gen ${label}`]);

  // The owner then saves the key of another bucket. Nothing is written there.
  f.state.token = "storage-two";
  calls.length = 0;
  const refused = await publish();
  assert.equal(refused.state, "unavailable");
  assert.equal("errorCode" in refused && refused.errorCode, "ens_mirror_ipns_key_missing");
  assert.deepEqual(calls, ["storage-two key/list"]);
  // Even the right label is refused when it holds a different key.
  buckets["storage-two"]!.keys.push({ Name: label, Id: ipnsKey(8) });
  calls.length = 0;
  const conflict = await publish();
  assert.equal("errorCode" in conflict && conflict.errorCode, "ens_mirror_ipns_key_custody_conflict");
  assert.deepEqual(calls, ["storage-two key/list"]);

  f.state.token = "storage-one";
  failPublish = false;
  calls.length = 0;
  assert.equal((await publish()).state, "published");
  assert.equal(calls.some(call => call.includes("key/gen")), false, "the first key is used again");
  assert.deepEqual(calls.filter(call => call.includes("name/publish")), [`storage-one name/publish ${label}`]);
  for (const bucket of Object.values(buckets)) assert.deepEqual(bucket.keys.slice(0, 2), foreign);
});
