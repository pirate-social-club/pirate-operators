// The connection to the server, with a real SSH server. How it could fail:
// 1. A question waits until the shared connection ends, not until its answer.
// 2. The connection dies between two questions, and the next one hangs or fails.
// 3. The shared connection stays open after the program has ended, or another run uses it.
// 4. The step that changes the server uses a connection that may be dead.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { sharedConnection } from "../harness/launch-break-terminal.ts";

const sshd = "/usr/sbin/sshd", missing = await readdir("/usr/sbin").then(names => names.includes("sshd") ? false : "needs " + sshd);
// The root shards run under sudo, which passes on TEST_SHARD but not CI.
const required = process.env.CI || process.env.TEST_SHARD;

test("questions share one connection, survive its loss, and the change of the server has its own", { skip: required ? false : missing, timeout: 60_000 }, async t => {
  // A socket path may have about 100 letters.
  const dir = await mkdtemp("/tmp/ssh-"), at = (name: string) => join(dir, name);
  const port = await new Promise<number>(done => { const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  }); });
  for (const key of ["host", "user"]) execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-f", at(key)]);
  await writeFile(at("auth"), await readFile(at("user.pub")), { mode: 0o600 });
  await writeFile(at("known"), `[127.0.0.1]:${port} ` + await readFile(at("host.pub"), "utf8"));
  await writeFile(at("sshd"), `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${at("host")}\nAuthorizedKeysFile ${at("auth")}\nPidFile none\nUsePAM no\nPasswordAuthentication no\nStrictModes no\n`);
  // As root, as in the root shards, sshd wants this folder. Its service makes it at
  // a start, and it may be missing where that has not run. An existing one stays.
  if (process.getuid!() === 0) {
    const made = await mkdir("/run/sshd", { mode: 0o755 }).then(() => true, error => { if (error.code !== "EEXIST") throw error; return false; });
    if (made) t.after(() => rmdir("/run/sshd"));
  }
  const server = spawn(sshd, ["-D", "-e", "-f", at("sshd")], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  server.stderr.on("data", part => { log += part; });
  const own = ["-F", "none", "-i", at("user"), "-oUserKnownHostsFile=" + at("known"), "-p", String(port)];
  const run = (runtime: string) => sharedConnection([...own, "--", "127.0.0.1"], runtime);
  const other = run(dir);
  let shared = run(dir);
  const connections = () => log.split("Accepted publickey").length - 1;
  const ask = (action: string) => new Promise<{ code: unknown; out: string }>(done => {
    execFile("/usr/bin/ssh", [...own, ...shared.options(action), "--", "127.0.0.1", "echo $PPID"], { timeout: 20_000 },
      (error, out) => done({ code: error?.code ?? 0, out: out.trim() }));
  });
  t.after(async () => { shared.end(); other.end(); server.kill(); await rm(dir, { recursive: true, force: true }); });
  for (let i = 0; !log.includes("Server listening"); i++) { assert(i < 50, log); await new Promise(done => setTimeout(done, 100)); }

  const first = await ask("registration");
  assert.equal(first.code, 0, log);
  assert.deepEqual(await ask("records"), first);
  assert.equal(connections(), 1);
  const change = await ask("stage");
  assert.equal(change.code, 0);
  assert.notEqual(change.out, first.out);
  assert.equal(connections(), 2);

  // The server's side of the shared connection is killed.
  process.kill(Number(first.out), "SIGKILL");
  const later = await ask("receipt");
  assert.equal(later.code, 0);
  assert.notEqual(later.out, first.out);
  assert.equal(connections(), 3);

  const folders = async () => (await readdir(dir)).filter(name => name.startsWith("pirate-"));
  assert.equal((await folders()).length, 2);
  for (const name of await folders()) assert.equal((await stat(join(dir, name))).mode & 0o777, 0o700);
  shared.end();
  other.end();
  assert.deepEqual(await folders(), []);
  // The server's side is gone as well, and a question after the end connects anew.
  for (let i = 0; ; i++) {
    try { process.kill(Number(later.out), 0); } catch { break; }
    assert(i < 50, "still open");
    await new Promise(done => setTimeout(done, 50));
  }
  assert.equal((await ask("records")).code, 0);
  assert.equal(connections(), 4);

  // Another run has its own, and a folder that others can enter is never used.
  shared = run(dir);
  await ask("records");
  assert.equal(connections(), 5);
  shared.end();
  shared = run("/tmp");
  assert(shared.options("records").includes("-oControlPath=none"));
});
