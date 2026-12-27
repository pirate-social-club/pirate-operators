import assert from "node:assert/strict";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { Read } from "./phone-reads.ts";

export interface MemberControls {
  closeMembers(): void;
  openMembers?(): void;
}

export async function poolRecovery(f: Awaited<ReturnType<typeof ingressFixture>>, read: Read,
  controls: MemberControls, status: () => Promise<{ phone?: { status: string; reason: string | null } }>) {
  const authority = f.ingress.upstreamCaFile, leaf = join(f.root, "server.crt");
  const original = await readFile(leaf);
  const segment = "/api/public/live/0x" + "ab".repeat(32) + "/segment-1.m4s";
  const proof = "/.well-known/pirate-address.json?nonce=" + "cd".repeat(32);
  let started: (() => void) | undefined, version = 0;
  f.setApplicationHandler((_req, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 8 });
    if (!started) return void res.end(String(version).repeat(8));
    res.write(String(version).repeat(4));
    started();
    started = undefined;
    // The rest is withheld. Discarding the old pool must end this response.
  });
  async function eventually(condition: () => Promise<boolean>, label: string) {
    for (let i = 0; i < 60; i++) {
      if (await condition()) return;
      await delay(40);
    }
    assert.fail(label);
  }
  async function complete() {
    await eventually(async () => {
      const response = await read(segment);
      if (response.status === 503) return false;
      assert.equal(response.status, 200);
      assert.equal(response.body, String(version).repeat(8));
      return true;
    }, "same launch did not resume");
    await eventually(async () => (await status()).phone?.status === "enabled", "still reported closed");
  }
  async function interrupt(change: () => Promise<void> | void, reason = "phone_upstream_unverified") {
    const ready = Promise.withResolvers<void>();
    started = ready.resolve;
    const pending = read(segment).catch((error: NodeJS.ErrnoException) => {
      assert.notEqual(error.code, "ABORT_ERR", "transfer hung until client deadline");
      return undefined;
    });
    await Promise.race([ready.promise, pending.then(() => assert.fail("no active piece"))]);
    version++;
    await change();
    const result = await pending;
    assert(!result || result.status === 502 || result.status === 503);
    await eventually(async () => {
      const state = (await status()).phone;
      return state?.status === "closed" && state.reason === reason;
    }, "closure not visible: " + reason);
  }

  await complete();
  await interrupt(() => writeFile(leaf, original));
  await complete();
  await interrupt(() => chmod(leaf, 0o400));
  await complete();
  const other = await readFile(join(f.root, "untrusted.pem"));
  const replacement = leaf + ".new";
  await writeFile(replacement, other, { mode: 0o600 });
  await interrupt(() => rename(replacement, leaf));
  const before = f.requests();
  assert.equal((await read(segment)).status, 503);
  assert.equal((await read(proof)).status, 503);
  await writeFile(leaf, original);
  assert.equal((await read(segment)).status, 503); // Still inside the retry interval.
  assert.equal(f.requests(), before);
  await complete();
  await interrupt(() => rename(authority, authority + ".away"));
  try {
    assert.equal((await read(segment)).status, 503);
    assert.equal((await read(proof)).status, 503);
  } finally { await rename(authority + ".away", authority); }
  await complete();
  const closed = async () => (await status()).phone?.reason === "phone_upstream_unverified";
  const enabled = async () => (await status()).phone?.status === "enabled";
  f.replaceUpstreamTrust(false);
  try {
    assert.ok([502, 503].includes((await read(segment)).status));
    await eventually(closed, "wrong running certificate did not close the route");
    await delay(1150);
    assert.equal((await read(proof)).status, 503);
    assert(await closed(), "local proof cleared the running certificate failure");
  } finally { f.replaceUpstreamTrust(true); }
  await eventually(enabled, "no recovery when the running certificate was restored");
  await complete();
  const beforeTouch = f.requests();
  await writeFile(leaf, original);
  await eventually(closed, "touch was not noticed");
  await eventually(enabled, "quiet site did not recover");
  assert.equal(f.requests(), beforeTouch);
  await interrupt(() => controls.closeMembers(), "phone_members_closed");
  await delay(1050);
  assert.equal((await read(segment)).status, 503);
  assert.equal((await read(proof)).status, 503);
  assert.equal((await status()).phone?.reason, "phone_members_closed");
  assert(controls.openMembers);
  controls.openMembers();
  await complete();
  assert.equal((await read(proof)).status, 200);
}
