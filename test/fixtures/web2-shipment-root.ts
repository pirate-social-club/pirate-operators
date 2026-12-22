import assert from "node:assert/strict";
import { lstatSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Hosted shards run as root in a checkout under the runner's private home.
// Use the original caller or checkout owner so child processes can read it.
export function checkoutAccount() {
  const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
  const checkout = lstatSync(dirname(dirname(import.meta.dirname)));
  return [caller, checkout].find(({ uid, gid }) =>
    Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0
  ) ?? { uid: 65534, gid: 65534 };
}

export function shipmentRoot() {
  let parent = tmpdir();
  if (process.getuid!() === 0) {
    const account = checkoutAccount();
    process.setgroups!([]);
    process.setgid!(account.gid);
    process.setuid!(account.uid);
    assert.equal(process.getuid!(), account.uid);
    assert.equal(process.getgid!(), account.gid);
    // The hosted shard owns a private, dotted mktemp directory. Create a
    // private sibling without changing permissions on either parent.
    if (parent.includes(".") && process.env.TEST_SHARD &&
        process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/pirate-root-tests.")) {
      parent = dirname(parent);
    }
  }
  assert(process.getuid!() > 0 && process.getgid!() > 0);
  assert.equal(process.geteuid!(), process.getuid!());
  assert.equal(process.getegid!(), process.getgid!());
  assert.match(parent, /^\/[A-Za-z0-9_/-]*$/, "shipment requires a dot-free temporary parent");
  return mkdtempSync(join(parent, "s-"));
}
