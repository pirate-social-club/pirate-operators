// Runs a fixture on the real ports 80 and 443 of a private network namespace, with
// the capability of the installed unit. The fixture is always an ordinary user, so
// everything that it creates belongs to that user from the start.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lchown, lstat, mkdtemp, rm } from "node:fs/promises";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const miniflareSyncWait = `--require=${fileURLToPath(new URL("../../harness/ci/miniflare-sync-wait.cjs", import.meta.url))}`;

/** Null only when an ordinary user may not make the namespace. As root, a missing
 * right fails the test, so the CI worker never loses this coverage. */
export async function lowPortNamespace(t: TestContext, timeout: number, phoneAddress = false) {
  const namespaces = ["--net", "--mount"];
  const identity: string[] = [];
  const env = { ...process.env };
  if (process.getuid!() === 0) {
    // The CI worker owns its private scratch, but the checkout belongs to the
    // runner. Set up the isolated network first, then run the fixture as that user.
    const { uid, gid } = await lstat(import.meta.dirname);
    assert(uid > 0 && gid > 0, "a non-root checkout owner is required");
    const scratch = await mkdtemp("/tmp/low-ports-");
    t.after(() => rm(scratch, { recursive: true, force: true }));
    // Still empty. No file inside ever changes its owner or mode.
    await lchown(scratch, uid, gid);
    env.TMPDIR = scratch;
    identity.push("--reuid=" + uid, "--regid=" + gid, "--clear-groups");
  } else {
    namespaces.push("--user", "--map-user=" + process.getuid!(), "--map-group=" + process.getgid!(), "--keep-caps");
    try {
      await execute("/usr/bin/unshare", [...namespaces, "/bin/sh", "-ec",
        "test -w /proc/sys/net/ipv4/ip_unprivileged_port_start && ip link set lo up && command -v setpriv"]);
    } catch {
      return null;
    }
  }
  /** The JSON that the fixture prints, under this unprivileged port floor. */
  return async (floor: number, fixture: string, ...args: string[]) => {
    // A selected service test runs its existing harness in the namespace.
    // The outer runner's IPC channel does not belong to the inner runner.
    if (fixture === "--test") delete env.NODE_TEST_CONTEXT;
    const child = await execute("/usr/bin/unshare", [...namespaces, "/bin/sh", "-ec", `
echo ${floor} > /proc/sys/net/ipv4/ip_unprivileged_port_start
ip link set lo up
${phoneAddress ? "ip addr add 192.0.2.1/32 dev lo" : ""}
exec /usr/bin/setpriv --inh-caps=-all,+net_bind_service --ambient-caps=-all,+net_bind_service "$@"`,
    "boot", ...identity, process.execPath, miniflareSyncWait, ...process.execArgv.filter(flag => !flag.startsWith("--test")), fixture, ...args,
    ], { env, timeout, maxBuffer: 2 ** 22 }).catch(error => {
      if (fixture === "--test") throw Error(error.stdout + error.stderr);
      throw error;
    });
    return fixture === "--test" ? child.stdout : JSON.parse(child.stdout);
  };
}
