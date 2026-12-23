// Throwaway experiment: does a shared SSH connection hold a child process open?
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
test("shared connection", { timeout: 200_000 }, async t => {
  const D = await mkdtemp(join(tmpdir(), "s-"));
  for (const k of ["host", "user"]) execFileSync("ssh-keygen", ["-qt", "ed25519", "-N", "", "-f", join(D, k)]);
  await writeFile(join(D, "auth"), await readFile(join(D, "user.pub")), { mode: 0o600 });
  await writeFile(join(D, "known"), "[127.0.0.1]:22922 " + (await readFile(join(D, "host.pub"), "utf8")));
  await writeFile(join(D, "conf"), `Port 22922\nListenAddress 127.0.0.1\nHostKey ${D}/host\nAuthorizedKeysFile ${D}/auth\nPidFile ${D}/pid\nUsePAM no\nPasswordAuthentication no\nStrictModes no\n`);
  const server = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(D, "conf")], { stdio: ["ignore", "ignore", "pipe"] });
  let log = ""; server.stderr.on("data", x => { log += x; }); t.after(() => { server.kill(); });
  await new Promise(r => setTimeout(r, 1000));
  const call = (share: boolean, name: string) => new Promise<void>(done => { const at = Date.now();
    execFile("/usr/bin/ssh", ["-F", "none", "-i", join(D, "user"), "-oUserKnownHostsFile=" + join(D, "known"), "-p", "22922", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
      "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oConnectTimeout=15", "-oServerAliveInterval=5", "-oServerAliveCountMax=3",
      ...(share ? ["-oControlMaster=auto", "-oControlPersist=20", "-oControlPath=" + join(D, "c-%C")] : []), "--", "127.0.0.1", "echo ok"],
      { timeout: 60_000 }, (e, out, err) => { t.diagnostic([name, Date.now() - at + "ms", e?.code ?? 0, out.trim(), err.trim().slice(0, 200)].join(" | ")); done(); }); });
  for (let i = 0; i < 3; i++) await call(false, "own " + i);
  for (let i = 0; i < 4; i++) await call(true, "shared " + i);
  // The server's side of every open connection dies. The next call must not hang.
  try { execFileSync("pkill", ["-f", "sshd: .*@notty"]); } catch {}
  await call(true, "after a cut"); await call(true, "after that");
  t.diagnostic(log.split("\n").slice(-12).join(" / ").slice(0, 1500));
});
