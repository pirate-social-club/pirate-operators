// The writer's installer against a disk that stops after every write. It needs an
// empty /tmp and only the loopback device, so it runs in namespaces of its own.
// The cases with the real Bee and Caddy stay with run-installer-offline.sh.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const writer = join(import.meta.dirname, "../deploy/bee-writer"), run = promisify(execFile);
// The draft checks choose this test through these paths when one of the files changes.
for (const part of ["../deploy/bee-writer/install-writer.py", "../deploy/bee-writer/one_server.py", "../deploy/bee-writer/writer_binding.py",
  "../deploy/bee-writer/test_install_writer.py", "../deploy/bee-writer/bee-proxy.mjs", "../deploy/bee-writer/viewer-pieces.mjs",
  "../deploy/linux/web2-host-setup/room.py"]) accessSync(join(import.meta.dirname, part));
const SCRIPT = `
  mount -t tmpfs tmpfs /mnt; mkdir /mnt/w /mnt/s
  mount --bind "$1" /mnt/w; mount --bind "$1/../linux/web2-host-setup" /mnt/s
  mount -t tmpfs -o size=640m tmpfs /tmp; mkdir -p /tmp/package /tmp/linux/web2-host-setup /tmp/tools
  mount --bind /mnt/w /tmp/package; mount --bind /mnt/s /tmp/linux/web2-host-setup
  ip link set lo up; cd /tmp
  exec env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/tmp /usr/bin/python3 -B /tmp/package/test_install_writer.py "$2" 2>&1`;

for (const group of ["MarkerTable", "Interruptions", "WholeInstallation", "BesideSite"])
  test(`the writer's installer: ${group}`, { timeout: 110_000 }, async t => {
    const user = process.getuid!() ? ["--user", "--map-root-user"] : [];
    const out = await run("unshare", [...user, "--mount", "--net", "bash", "-ec", SCRIPT, "installer", writer, group],
      { maxBuffer: 1 << 26 }).then(o => o.stdout, (e: { stdout: string }) => assert.fail(e.stdout.slice(-6000)));
    const done = /^Ran ([1-9][0-9]*) tests? in \S+\n\n(OK.*)$/m.exec(out);
    assert(done, out.slice(-3000));
    t.diagnostic(`${done[1]} cases, ${done[2]}`);
  });
