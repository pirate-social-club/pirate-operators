"""Ubuntu's own updates against setup and the upgrade command, on a real server:
its systemd, its apt-daily-upgrade.service and its needrestart. Run as root by
test/web2-system-updates.test.ts, and only on a server that may be thrown away.

The two units of the site are the ones that a release renders. Only the programs in
them are stand-ins, and they note when they start.
usage: web2-system-updates-host.py NODE
"""
import json
import os
from pathlib import Path
import pwd
import shutil
import signal
import subprocess
import sys
import time
import unittest

LINUX, NODE = Path(__file__).resolve().parents[2] / "deploy/linux", sys.argv.pop(1)
sys.path.insert(0, str(LINUX / "web2-upgrade-host"))
import updates  # noqa: E402
from units import agent_unit, web_unit  # noqa: E402
sys.path.insert(0, str(LINUX.parent / "bee-writer"))
import one_server  # noqa: E402

ROOT, SYSTEM = Path("/opt/pirate-updates-test"), Path("/etc/systemd/system")
SITE = "agent-site-1"  # As for agent.site.1: its own unit looks like the key agent of another site.
AGENT, WEB = f"pirate-web2-agent-{SITE}.service", f"pirate-web2-{SITE}.service"
ATTENDED, UPGRADE = "pirate-web2-attended.service", f"community-upgrade-{SITE}.service"
DAILY = "apt-daily-upgrade.service"
RULES = updates.Updates().rules / f"50-pirate-web2-{SITE}.conf"
WRITER = ("pirate-writer-bee.service", "pirate-writer-proxy.service", "pirate-live@1-0-0.service", "pirate-live-author@1-0-0.service")
WRITER_RULES = RULES.with_name(one_server.RULES_FILE)
# needrestart takes the first rule that fits, in no fixed order. This one fits nothing
# of ours, and keeps the test away from the other services of this machine.
OTHERS = RULES.with_name("10-only-this-test.conf")
APT = Path("/etc/apt/apt.conf.d/99-updates-test")
PROGRAM = """
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const agent = process.argv[1].includes("agent");
if (agent) await new Promise((done) => setTimeout(done, 1000));  // The real one checks its release first.
appendFileSync("%s/started", (agent ? "agent" : "web") + "\\n");
if (agent) execFileSync("systemd-notify", ["--ready"]);
setInterval(() => {}, 1000);
""" % ROOT
# The real setup program in its own process, as an administrator starts it.
SETUP = """
import importlib.util, sys, time
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
h = m.Host()
h.hold_updates()
print("held", flush=True)
if sys.argv[2:] == ["ask"]: print(h.ask(""), flush=True)
time.sleep(600)
"""


def run(*argv, check=True, **options):
    return subprocess.run([str(a) for a in argv], check=check, stdout=subprocess.PIPE, text=True, **options).stdout.strip()


def show(unit, name):
    return run("systemctl", "show", "--value", "--property=" + name, unit)


def wait(what, seconds=30):
    end = time.monotonic() + seconds
    while not what():
        if time.monotonic() > end:
            raise AssertionError("waited too long")
        time.sleep(0.1)


class Updates(unittest.TestCase):
    def setUp(self):
        for timer in ("apt-daily.timer", "apt-daily-upgrade.timer"):
            run("systemctl", "stop", timer)
        wait(lambda: show(DAILY, "ActiveState") in ("inactive", "failed"), 600)
        APT.write_text('APT::Periodic::Enable "0";\n')  # The service takes its lock and then has nothing to do.
        self.addCleanup(APT.unlink)

    def start_setup(self, *way):
        child = subprocess.Popen(["/usr/bin/python3", "-I", "-B", "-c", SETUP, str(LINUX / "web2-host-setup-cli.py"), *way],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.stdin.close)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        return child

    def test_no_update_begins_while_setup_works_and_a_kill_lets_it_go(self):
        setup = self.start_setup()
        self.assertEqual(setup.stdout.readline(), "held\n")
        run("systemctl", "start", "--no-block", DAILY)
        wait(lambda: show(DAILY, "ActiveState") == "activating" and int(show(DAILY, "MainPID")) > 0)
        time.sleep(3)
        self.assertEqual(show(DAILY, "ActiveState"), "activating")  # It waits and does not fail.
        setup.send_signal(signal.SIGKILL)
        wait(lambda: show(DAILY, "ActiveState") == "inactive")
        self.assertEqual(show(DAILY, "Result"), "success")

    def test_updates_go_on_while_setup_waits_for_a_typed_answer(self):
        setup = self.start_setup("ask")
        self.assertEqual(setup.stdout.readline(), "held\n")
        run("systemctl", "start", DAILY, timeout=30)  # Returns only when the update is done.
        self.assertEqual(show(DAILY, "Result"), "success")
        setup.stdin.write("the commitment\n")
        setup.stdin.flush()
        self.assertEqual(setup.stdout.readline(), "the commitment\n")
        run("systemctl", "start", "--no-block", DAILY)
        time.sleep(3)
        self.assertEqual(show(DAILY, "ActiveState"), "activating")
        setup.kill()
        wait(lambda: show(DAILY, "ActiveState") == "inactive")

    def test_setup_waits_for_a_running_update(self):
        # The lock as apt.systemd.daily takes it, then the one that every other use of APT has.
        for command in (["flock", "/var/lib/apt/daily_lock", "sleep", "4"],
                        ["/usr/bin/python3", "-c", "import fcntl, time; f = open('/var/lib/dpkg/lock-frontend', 'r+'); fcntl.lockf(f, fcntl.LOCK_EX); time.sleep(4)"]):
            with self.subTest(command=command[0]), subprocess.Popen(command) as update:
                time.sleep(1)
                setup = self.start_setup()
                self.assertEqual(json.loads(setup.stdout.readline())["status"], "waiting_for_system_update")
                self.assertIsNone(update.poll())
                self.assertEqual(setup.stdout.readline(), "held\n")
                self.assertIsNotNone(update.poll())
                setup.kill()
                setup.wait()

    def replace_a_library(self):
        """What needrestart looks for: a running program whose file was replaced."""
        node = ROOT / "toolchain/node"
        shutil.copy(node, node.with_name("new"))
        os.replace(node.with_name("new"), node)

    def test_what_an_update_restarts_comes_back_in_order_and_the_rest_is_left_alone(self):
        user = pwd.getpwnam("nobody").pw_name
        self.addCleanup(shutil.rmtree, ROOT)
        for path in ("toolchain/node_modules/tsx/dist", "source/deploy/linux"):
            (ROOT / path).mkdir(parents=True)
        shutil.copy(NODE, ROOT / "toolchain/node")
        (ROOT / "toolchain/node_modules/tsx/dist/loader.mjs").touch()
        for name in ("web2-host-agent-cli.ts", "web2-service-boot.ts"):
            (ROOT / "source/deploy/linux" / name).write_text(PROGRAM)
        (ROOT / "started").touch()
        (ROOT / "started").chmod(0o666)
        texts = {AGENT: agent_unit(SITE, user, str(ROOT), "/none.json"), WEB: web_unit(SITE, user, str(ROOT), "/none.json")}
        for unit, text in texts.items():
            (SYSTEM / unit).write_text(text)
            self.addCleanup(run, "systemctl", "daemon-reload")
            self.addCleanup((SYSTEM / unit).unlink)
            self.addCleanup(run, "systemctl", "stop", unit)
        run("systemctl", "daemon-reload")
        run("systemctl", "start", WEB)  # It brings the agent.
        for unit in (ATTENDED, UPGRADE, *WRITER):
            run("systemd-run", "--unit=" + unit, ROOT / "toolchain/node", "-e", "setInterval(() => {}, 1000)")
            self.addCleanup(run, "systemctl", "stop", unit)
        units = (AGENT, WEB, ATTENDED, UPGRADE, *WRITER)
        OTHERS.write_text('$nrconf{override_rc}->{qr(^(?!pirate-web2-|pirate-writer-|pirate-live|community-upgrade-))} = 0;\n')
        self.addCleanup(OTHERS.unlink)
        self.addCleanup(RULES.unlink, missing_ok=True)
        self.addCleanup(WRITER_RULES.unlink, missing_ok=True)

        def update():
            """The services that needrestart restarted, and what started in which order."""
            before = {unit: show(unit, "MainPID") for unit in units}
            (ROOT / "started").write_text("")
            self.replace_a_library()
            print(run("/usr/sbin/needrestart", "-m", "u", "-r", "a", stderr=subprocess.STDOUT), file=sys.stderr)
            time.sleep(8)  # A unit that failed would start again after 5 seconds.
            self.assertEqual({unit: show(unit, "ActiveState") for unit in units}, dict.fromkeys(units, "active"))
            self.assertEqual([show(unit, "NRestarts") for unit in (AGENT, WEB)], ["0", "0"])
            return {unit for unit in units if show(unit, "MainPID") != before[unit]}, (ROOT / "started").read_text().split()

        # Without the rules it takes them all. That is the fault, and shows that this test would see it.
        RULES.unlink(missing_ok=True)
        restarted, order = update()
        self.assertEqual(restarted, set(units))
        self.assertEqual(order[-1], "web")
        self.assertIn("agent", order)
        updates.Updates().write_rules(SITE)
        WRITER_RULES.write_text(one_server.RULES)
        self.assertEqual(update(), ({AGENT}, ["agent"]))
        # An administrator, or an update without the rules, restarts both at once. systemctl
        # asks for one after the other. With the site first, this stand-in, which stops at once,
        # can be back on the old agent before the agent is asked to stop, and nothing is wrong.
        (ROOT / "started").write_text("")
        run("systemctl", "restart", AGENT, WEB)
        wait(lambda: len((ROOT / "started").read_text().split()) == 2)
        self.assertEqual((ROOT / "started").read_text().split(), ["agent", "web"])

    def test_the_writer_gets_the_small_share_where_it_competes_with_the_site(self):
        """Weights count only between neighbours. The site and Docker run in system.slice."""
        file, site = SYSTEM / one_server.SLICE, "pirate-web2-share-test.service"
        file.write_text(one_server.SLICE_UNIT)
        self.addCleanup(run, "systemctl", "daemon-reload")
        self.addCleanup(file.unlink)
        self.addCleanup(run, "systemctl", "stop", one_server.SLICE)
        run("systemctl", "daemon-reload")
        for unit, limits in ((site, ""), (WRITER[0], one_server.LIMITS)):
            run("systemd-run", "--unit=" + unit, *("--property=" + row for row in limits.splitlines()), "/usr/bin/sleep", "600")
            self.addCleanup(run, "systemctl", "stop", unit)
        ours, theirs = (Path(show(unit, "ControlGroup")).parts for unit in (site, WRITER[0]))
        level = next(i for i, (a, b) in enumerate(zip(ours, theirs)) if a != b)
        share = lambda parts, name: int(Path("/sys/fs/cgroup", *parts[1:level + 1], name).read_text().split()[-1])
        for name in ("cpu.weight", "io.weight"):
            self.assertEqual((share(ours, name), share(theirs, name)), (100, 20), name)

    def test_the_server_starts_without_the_boot_mounts_as_the_guide_writes_them(self):
        """What systemd makes of /etc/fstab at each start."""
        image = "LABEL=root / ext4 defaults 0 1\nLABEL=BOOT /boot ext4 defaults 0 2\nLABEL=UEFI /boot/efi vfat umask=0077 0 1\n"
        safe = ",nofail,x-systemd.device-timeout=10s"
        ROOT.mkdir()
        self.addCleanup(shutil.rmtree, ROOT)
        for text, needed in ((image, True), (image.replace("ext4 defaults 0 2", f"ext4 defaults{safe} 0 2").replace("0077", "0077" + safe), False)):
            (ROOT / "etc").mkdir(exist_ok=True)
            (ROOT / "etc/fstab").write_text(text)
            out = ROOT / f"units-{needed}"
            out.mkdir()
            run("/usr/lib/systemd/system-generators/systemd-fstab-generator", out, out, out, env={**os.environ, "SYSTEMD_FSTAB": str(ROOT / "etc/fstab")})
            for unit in ("boot.mount", "boot-efi.mount"):
                self.assertTrue((out / unit).is_file())
                self.assertEqual(os.path.lexists(out / "local-fs.target.requires" / unit), needed, unit)
            self.assertEqual(updates.Updates(ROOT).boot_mounts(), ["/boot", "/boot/efi"] if needed else [])


unittest.main()
