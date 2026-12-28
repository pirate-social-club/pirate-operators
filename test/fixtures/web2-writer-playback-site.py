"""The writer's installed program, run as processes of its own on folders of this test.

    web2-writer-playback-site.py drive BASE
    web2-writer-playback-site.py writer BASE PROGRAM WHILE_LOCKED ARGUMENTS...

`drive` prints one JSON row for each command that it ran. `writer` is one such command: the real
install-writer.py with its real choices, lock, files and refusals. Only the root folder, accounts, programs,
disk and systemd are stood in for. WHILE_LOCKED lists commands that run while this one holds the lock.
"""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

SITE, IP = "site.example", "192.0.2.1"
SOURCE = Path(__file__).resolve().parents[2] / "deploy/bee-writer"
TOOLS = ("/usr/sbin/nft", "/usr/sbin/mkfs.ext4", "/usr/bin/fallocate")


def picture(base):
    """Everything that a write would change, times and inodes included, and what systemd was asked to do."""
    rows = {}
    for folder in (base / "server", base / "machine"):
        for path in (folder, *sorted(folder.rglob("*"))):
            i = path.lstat()
            rows[str(path)] = (i.st_ino, i.st_mode, i.st_uid, i.st_gid, i.st_nlink, i.st_mtime_ns, i.st_ctime_ns,
                               path.read_bytes() if path.is_file() else None)
    return rows


def ask(base, name, args, program=None, locked=()):
    """Run one command. The row says how it ended and whether it changed anything at all."""
    before = picture(base)
    done = subprocess.run([sys.executable, "-I", "-B", __file__, "writer", str(base), str(program or base / "server/opt/pirate-writer"),
                           json.dumps(locked), *map(str, args)], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    lines = (done.stdout or done.stderr).splitlines()
    try:
        said = json.loads(lines[-1])
    except (IndexError, ValueError):
        raise AssertionError(f"{name}: {done.stderr}") from None
    return dict(name=name, exit=done.returncode, said=said.get("error") or said.get("status") or "reserved",
                unchanged=picture(base) == before)


def writer(base, program, locked, *args):
    sys.path.insert(0, program)
    import one_server
    machine, me = base / "machine", (os.geteuid(), os.getegid())

    def meanwhile():
        rows = [ask(base, *command) for command in json.loads(locked)]
        if rows:
            (base / "meanwhile.json").write_text(json.dumps(rows))

    def stand_in(real):
        class Local(real):
            author = service = me[0]

            def check(self): pass
            def account(self, name): return me
            def room(self, path): return 100 * one_server.GIB
            def memory(self): return 8 * one_server.GIB
            def mounted(self): return (machine / "mounted").exists()
            def make_disk(self, path): Path(path).write_bytes(b"disk")
            def check_settings(self, argv, ids): pass
            def ask(self, path): return None

            def initialize_node(self, argv, password):
                (self.data / "keys").mkdir(mode=0o700)
                for name in ("swarm.key", "libp2p_v2.key", "pss.key"):
                    (self.data / "keys" / name).write_text(json.dumps({"address": "7" * 40}))
                    (self.data / "keys" / name).chmod(0o600)

            def systemctl(self, *args, allow=(0,), seconds=120):
                if args[0] == "is-active":
                    return "active" if (machine / args[1]).exists() else "inactive"
                with open(machine / "asked", "a") as f:
                    f.write(" ".join(args) + "\n")
                if args[0] == "start":
                    (machine / "mounted").touch()
                if args[0] == "restart":
                    (machine / args[1]).touch()
                    if args[1] == one_server.PROXY + ".service":
                        meanwhile()
                return ""

            def listening(self, port):
                return {1633: "pirate-writer-bee.service", 17633: "pirate-writer-proxy.service"}.get(port) in os.listdir(machine)
        return Local

    real_command, real_pending, real_exists = one_server.command, one_server.PlaybackReservation.pending, os.path.exists

    def command(args, host, setup, load):
        main = setup.main.__globals__  # The running program, whose own names the plain installer uses.
        main["Host"] = lambda: stand_in(type(host))(base / "server")
        main["PROGRAMS"].update({name: hashlib.sha256(name.encode()).hexdigest() for name in main["PROGRAMS"]})
        return real_command(args, main["Host"](), setup, load)

    def pending(self):
        data = real_pending(self)
        meanwhile()  # The reservation has seen an unused writer and has saved nothing yet.
        return data
    one_server.command, one_server.PlaybackReservation.pending = command, pending
    os.path.exists = lambda path: str(path) in TOOLS or real_exists(path)
    sys.argv = ["install-writer.py", *args]
    runpy.run_path(str(Path(program) / "install-writer.py"), run_name="__main__")


class Server:
    """One new server with an installed writer that waits for its site, and both rights delivered."""
    def __init__(self, base, name):
        self.base, self.rows = base / name, []
        root = self.base / "server"
        self.etc, self.state = root / "etc/pirate-writer", root / "var/lib/pirate-writer-setup"
        author, reader = root / "var/lib/pirate-live-author/site-example", root / "site/private-playback"
        payload = self.base / "payload"
        for folder in (author, reader, root / "etc/systemd/system", root / "opt", self.base / "machine", payload):
            folder.mkdir(parents=True)
        for file in ("bee", "node", "bee-proxy.mjs", "viewer-pieces.mjs"):
            (payload / file).write_text(file)
        choices = self.base / "choices.json"
        choices.write_text(json.dumps(dict(writerHost="writer.example", gatewayHost="gateway.example",
                                           gnosisRpcUrl="https://rpc.example/fixture", site=SITE, lineMbit=500)))
        self.install = ("install", [choices, payload], SOURCE)
        self.ask(*self.install)
        for folder, right in ((author, "fixture-service-"), (reader, "fixture-playback-")):
            (folder / "token").write_text(right * 3)
        (self.etc / "playback-probe.json").write_text(json.dumps(dict(probeReference="5" * 64, probeSha256="6" * 64)))
        (self.etc / "playback-probe.json").chmod(0o644)
        self.reserve = ("reserve", ["--reserve-playback", SITE, IP, root / "site"])

    def site(self, name="site", owner="a", **change):
        entry = self.base / (name + ".json")
        entry.write_text(json.dumps(dict(site=SITE, origin="https://" + SITE, serviceIP=IP, serviceHash="3" * 64,
                                         feedOwner="0x" + owner * 40, **change)))
        return name, ["--site", entry]

    def ask(self, name, args, program=None, locked=()):
        locked = [[given, list(map(str, words)), *map(str, rest)] for given, words, *rest in locked]
        self.rows.append(ask(self.base, name, args, program, locked))
        if locked:
            met = self.base / "meanwhile.json"
            self.rows += [{**row, "name": f"{row['name']} during {name}"} for row in json.loads(met.read_bytes())]
            met.unlink()

    def admitted(self):
        """The rows that the installer keeps and the ones that the proxy was started with."""
        kept = [self.etc / "sites.json", self.etc / "public.json"]
        rows = [json.loads(file.read_bytes()) if file.exists() else None for file in kept]
        return [rows[0], rows[1] and rows[1]["sites"]]


def drive(base):
    os.umask(0o077)
    out = {}

    s = Server(base, "ordinary")
    s.ask(*s.site(), locked=[s.site("other", "b"), s.reserve, s.install])
    out["first"] = s.admitted()
    s.ask(*s.site("again", "b"))
    out["again"] = s.admitted()
    s.ask(*s.reserve)
    s.ask(*s.site("invalid", extra="1"))
    s.ask(*s.install)
    (s.etc / "sites.json").unlink()  # The way back that --status names.
    s.ask(*s.site("restored", "b"))
    out["restored"], out["ordinary"] = s.admitted(), s.rows

    s = Server(base, "reserved")
    s.ask(*s.reserve, locked=[s.site(), s.install])
    pair = s.state / "playback-pair.json"
    reserved = pair.read_bytes()
    s.ask(*s.site("after"))
    s.ask(*s.reserve)
    assert pair.read_bytes() == reserved
    pair.write_text("{")
    s.ask(*s.site("damaged"))
    pair.unlink()
    (s.state / "playback-bound.json").write_text(json.dumps({**json.loads(reserved), "feedOwner": "0x" + "a" * 40}))
    s.ask(*s.site("bound"))
    out["reserved"], out["never"] = s.rows, s.admitted()

    # No binding exists yet, so this test writes what one would leave: the ordinary row with a sixth field.
    s = Server(base, "playback")
    s.ask(*s.site())
    sites, public = s.etc / "sites.json", s.etc / "public.json"
    old = public.read_bytes()
    row = {**json.loads(sites.read_bytes())[0], "playbackHash": "4" * 64}
    sites.write_text(json.dumps([row]))
    s.ask(*s.site("row before proxy", "b"))
    s.ask(*s.install)
    assert public.read_bytes() != old
    out["playback"] = s.admitted()
    s.ask(*s.site("row and proxy", "b"))
    kept = sites.read_bytes()
    sites.unlink()
    s.ask(*s.site("proxy only", "b"))
    sites.write_bytes(kept[:-9])
    s.ask(*s.site("unreadable", "b"))
    out["six"] = s.rows
    print(json.dumps(out))


if __name__ == "__main__":
    role, base, *rest = sys.argv[1:]
    drive(Path(base)) if role == "drive" else writer(Path(base), *rest)
