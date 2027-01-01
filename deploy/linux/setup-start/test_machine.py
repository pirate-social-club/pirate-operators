"""Exercise the host observer against file fixtures, without querying the host."""
from pathlib import Path
import runpy
from types import SimpleNamespace
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
SETUP = HERE.parent / "web2-host-setup"
cli = runpy.run_path(str(HERE.parent / "web2-host-setup-cli.py"))
Stop = cli["Stop"]
machine = runpy.run_path(str(SETUP / "machine.py"))
ATTENDED = "pirate-web2-attended.service"


class Observation(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.system, self.proc, self.groups = (self.base / name for name in ("system", "proc", "groups"))
        self.system.mkdir()
        self.setup = SimpleNamespace(h=self, fixed=dict(serviceUser="operator"),
                                     units=dict(web="pirate-web2-club.service", agent="pirate-web2-agent-club.service"),
                                     c=dict(ports=dict(inner=8790)))
        self.agent, self.web = self.setup.units["agent"], self.setup.units["web"]
        for unit in self.setup.units.values():
            (self.system / unit).write_text("unit")
        drop = self.system / (self.web+".d/site.conf")
        drop.parent.mkdir()
        drop.write_text("environment")
        self.drop = drop
        self.unit_rows = {}
        for unit, pid, argv in ((ATTENDED, 42, "/node /web"), (self.agent, 43, "/node /agent"), (self.web, 0, "/node /web")):
            self.unit_rows[unit] = dict(Id=unit, ActiveState="active" if pid else "inactive", LoadState="loaded",
                                        ExecStart="{ path=/node ; argv[]="+argv+" ; ignore_errors=no ; }",
                                        User="operator", MainPID=str(pid), NeedDaemonReload="no", Job="",
                                        ControlGroup="/system.slice/"+unit if pid else "",
                                        FragmentPath=str(self.system / unit), DropInPaths=str(drop) if unit == self.web else "")
            if pid:
                group = self.groups / unit
                group.mkdir(parents=True)
                (group / "cgroup.procs").write_text(str(pid))
                process = self.proc / str(pid)
                (process / "fd").mkdir(parents=True)
                (process / "exe").symlink_to("/node")
                (process / "cmdline").write_bytes(argv.replace(" ", "\0").encode()+b"\0")
                (process / "status").write_text("Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n")
        for index in (71, 72):
            (self.proc / "42/fd" / str(index)).symlink_to(f"socket:[{index}]")
        (self.proc / "net").mkdir()
        (self.proc / "net/tcp").write_text("header\n0: 0100007F:2255 peer 0A - - - 1000 - 71\n")
        (self.proc / "net/tcp6").write_text("header\n0: "+"0"*32+":01BB peer 0A - - - 1000 - 72\n")

    def root(self, args, **options):
        self.assertEqual(args[:2], ["/usr/bin/systemctl", "show"])
        return 0, "\n".join(k+"="+v for k, v in self.unit_rows[args[-1]].items())

    def observe(self):
        return machine["snapshot"](self.setup, self.proc, self.groups, lambda user: (1000, 1000))

    def test_holders(self):
        v = self.observe()
        self.assertEqual(v["unit"], ATTENDED)
        self.assertEqual(v["sockets"], [(443, "::", 72, [42]), (8789, "127.0.0.1", 71, [42])])
        (self.proc / "43/fd/9").symlink_to("socket:[72]")
        with self.assertRaises(Stop):
            self.observe()

    def test_different_effective_command_or_dropin(self):
        self.unit_rows[self.web]["DropInPaths"] = str(self.drop)+" /foreign"
        with self.assertRaises(Stop):
            self.observe()
        self.unit_rows[self.web]["DropInPaths"] = str(self.drop)
        (self.proc / "42/cmdline").write_bytes(b"/node\0/other\0")
        with self.assertRaises(Stop):
            self.observe()

    def test_inactive_and_foreign(self):
        self.unit_rows[ATTENDED].update(ActiveState="inactive", MainPID="0")
        with self.assertRaises(Stop):
            self.observe()


if __name__ == "__main__":
    unittest.main()
